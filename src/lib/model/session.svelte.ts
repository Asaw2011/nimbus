// Partner flowing: two people, one flow, over a Supabase Realtime broadcast
// channel. See `realtime.ts` for the transport.
//
// ── The rules this file exists to keep ──────────────────────────────────────
//
// 1. SOLO FLOWING IS UNTOUCHED. Nothing here runs until you start or join a
//    session. With no session there is no diff loop, no socket, no listener.
//
// 2. EACH PARTNER WRITES THEIR OWN FILE, ALWAYS. Two clients autosaving one
//    Dropbox file is the exact shape of the 2026-08-24 data loss. A session
//    syncs CONTENT between two local copies; it never shares a path.
//
// 3. DELTAS ARE KEYED ON ROW ID, NEVER ROW INDEX. The moment either side
//    inserts a row every index below it shifts, and an index-addressed edit
//    would land on the wrong argument.
//
// 4. THE FLOW IS NEVER STORED SERVER-SIDE. A channel is a relay. Nothing about
//    a round is persisted by Supabase.
//
// ── Known limitation, deliberate ───────────────────────────────────────────
//
// Undo is snapshot-based (`pushHistory` stringifies the WHOLE round), so an
// undo taken after your partner typed would restore a snapshot that predates
// their work and silently delete it. Until undo is rewritten to inverse
// patches, receiving a remote change CLEARS THE UNDO STACK. Undo is therefore
// short-lived during a live session. That is a real cost, chosen over the
// alternative, which is destroying your partner's flow.

import { store } from "./round.svelte";
import { auth } from "./auth.svelte";
import { openChannel, makeRoomCode, normalizeCode, type Channel, type PresencePeer } from "./realtime";
import { loadBlobCached, saveBlob } from "./blobs";
import { doing } from "./activity";
import type { Cell, Round, Sheet, SheetKind } from "./types";

/** Where the last room is remembered, so reopening a flow can offer it back. */
const RESUME_BLOB = "partner-resume";
/**
 * How long a room stays worth offering.
 *
 * A tournament day, not a week: the point is walking back into the round you
 * were just in, and an offer to rejoin something from yesterday is noise at
 * best and confusing at worst.
 */
const RESUME_TTL_MS = 8 * 60 * 60 * 1000;

/**
 * The room a flow was last shared in.
 *
 * ⚠ A HINT, NEVER AN ACTION. Nothing in here reconnects on its own. Sync must
 * not run without an explicit act, and it must never reach the launch path -
 * so this is only ever read to draw a button, and `resume()` is only ever
 * reached from a click. Two reasons that matters beyond the rule: a shared
 * session arrives as "adopt", which REPLACES the joiner's flow, so a silent
 * reconnect could overwrite work you had just reopened; and rejoining announces
 * you to whoever is in that room.
 */
interface ResumeHint {
  code: string;
  mode: SessionMode;
  role: "host" | "guest";
  /** The flow it was attached to - the offer only appears on that flow. */
  roundId: string;
  at: number;
}

/** Diff cadence. Fast enough to feel live, slow enough that a burst of typing
 *  is one message rather than one per keystroke. */
const DIFF_MS = 250;
/** Snapshot chunk size. Comfortably under any realtime payload limit, so a big
 *  flow transfers without us having to know what that limit is. */
const CHUNK_CHARS = 48_000;
/**
 * Biggest delta batch we will put in one broadcast frame.
 *
 * ⚠ The relay drops an oversized frame and the SENDER IS NOT TOLD. A browser
 * `ws.send()` does not throw on a large payload - it buffers it and the server
 * rejects it - so the send reports success, the shadow advances, and the edits
 * in that frame are recorded as delivered forever. That is how importing a 1NC
 * could leave a partner with none of the off-case pages and nothing to re-send
 * them, twice, in real tournaments.
 *
 * Same budget the snapshot path has always chunked at, which is the one size
 * here with a long record of actually getting through.
 */
const FRAME_CHARS = 48_000;
/** A peer that hasn't been heard from in this long is treated as gone. Presence
 *  leave events proved slow to arrive, so this is the authority, not presence. */
const PEER_TIMEOUT_MS = 20_000;
/**
 * Silence from the partner, in ms, after which a live link reads as lagging.
 * Two missed pings plus slack: one late ping is normal jitter, two is not.
 */
const LAG_MS = 11_000;
/**
 * "Minimized" (grey) promises the partner is still connected. It needs proof:
 * a message from them within this long. Since 1.7.7 a backgrounded Nimbus keeps
 * pinging every 5s, so this only matters for a partner whose computer still
 * slows its timers (older macOS, older Nimbus): about one ping a minute, plus
 * slack. Past it, we no longer claim they are connected - see `peerAsleep`.
 * (It used to be up to 150s - the relay's ghost sweep - of "minimized" for a
 * laptop that had already died.)
 */
const AWAY_PROOF_MS = 75_000;
/** How often `lagging` is re-evaluated while live. */
const HEALTH_MS = 1_000;
const PING_MS = 5_000;
/** How often a guest re-asks to be let in while it waits. */
const JOIN_RETRY_MS = 3_000;

// ---- delta protocol --------------------------------------------------------

export type Delta =
  | { t: "cell"; s: string; r: string; c: number; v: Cell }
  | { t: "rowins"; s: string; id: string; at: number }
  | { t: "rowdel"; s: string; r: string }
  | { t: "sheetadd"; at: number; sheet: Sheet }
  | { t: "sheetdel"; s: string }
  | { t: "sheetmeta"; s: string; title: string; kind: SheetKind; startCol: number; color?: string }
  | { t: "meta"; k: "name" | "tournament" | "opponent" | "judges" | "affTeam" | "negTeam"; v: string }
  /**
   * One slice of a cell too big to send in a single frame.
   *
   * ⚠ Needed because a CELL is not divisible any other way. An expanded block
   * with a dozen cards in it is one cell, and real ones measure 384KB and 507KB
   * - past what the relay accepts, so they were being dropped in silence while
   * every smaller cell around them arrived. The off-case page looked like it had
   * synced, with the biggest card in it missing.
   *
   * An older build has no case for this in `applyDelta`'s switch and ignores it,
   * which is exactly what it does with these cells today - so a mixed pair is no
   * worse off than before, and a matched pair is fixed.
   */
  | { t: "cellpart"; s: string; r: string; c: number; id: string; i: number; n: number; part: string };

/** Shadow of the last state we published, as `sheet|row|col -> JSON`, plus the
 *  structure we compared against. Rebuilt on every diff pass. */
interface Shadow {
  cells: Map<string, string>;
  rows: Map<string, string[]>;
  sheetMeta: Map<string, string>;
  sheetOrder: string[];
  /** Set by `resendEverything`: the next diff re-sends every sheet's structure
   *  (skeleton, meta, every row) as well as its cells. Never carried forward. */
  resend?: boolean;
  /** With `resend`: the cells as we had last sent them, before the resend
   *  cleared them - the only evidence that a BLANK cell is a deletion. */
  resendWas?: Map<string, string>;
}

/** Nothing in it - what a skeleton cell, or one whose text was deleted, is. */
function cellBlank(cell: Cell): boolean {
  return !(cell.text?.trim() || cell.items?.length || cell.card || cell.cmNode);
}

function emptyShadow(): Shadow {
  return { cells: new Map(), rows: new Map(), sheetMeta: new Map(), sheetOrder: [] };
}

function metaKey(s: Sheet): string {
  return JSON.stringify({ t: s.title, k: s.kind, c: s.startCol, col: s.color });
}

/**
 * A sheet's structure with none of its content: same id, title, kind, column
 * and the same rows BY ID, but every cell blank.
 *
 * This is what a new sheet travels as. The row ids have to be real - the whole
 * delta protocol addresses cells by row id, so a skeleton with invented ids
 * would leave every following cell delta landing nowhere. The cells themselves
 * follow one at a time through the ordinary path.
 *
 * Column COUNT is preserved too: `applyDelta` bounds-checks `d.c` against
 * `row.cells.length` and silently drops anything past the end, so a skeleton
 * with too few columns would quietly lose the right-hand speeches.
 */
function skeletonOf(sheet: Sheet): Sheet {
  return {
    ...$state.snapshot(sheet),
    rows: sheet.rows.map((r) => ({
      id: r.id,
      cells: r.cells.map(() => ({ text: "" })),
    })),
  } as Sheet;
}

/**
 * Everything that changed between `prev` and the round as it is now.
 *
 * ⚠ `round` may be a LIVE `$state` proxy - `publish()` passes one deliberately,
 * to avoid deep-cloning megabytes on every tick. Reading a proxy is fine and
 * `JSON.stringify` works on one, but `structuredClone` THROWS on a `$state`
 * proxy, so anything that leaves this function inside a delta is taken with
 * `$state.snapshot` instead. It is a no-op on the plain objects the other
 * callers pass in.
 */
function diffRound(round: Round, prev: Shadow): { deltas: Delta[]; next: Shadow } {
  const next = emptyShadow();
  const deltas: Delta[] = [];

  next.sheetOrder = round.sheets.map((s) => s.id);
  const seen = new Set<string>();

  round.sheets.forEach((sheet, si) => {
    seen.add(sheet.id);
    const rowIds = sheet.rows.map((r) => r.id);
    next.rows.set(sheet.id, rowIds);
    const mk = metaKey(sheet);
    next.sheetMeta.set(sheet.id, mk);

    const hadSheet = prev.sheetMeta.has(sheet.id);
    // ⚠ A RESEND HAS TO CARRY THE SHEETS, NOT JUST THE CELLS.
    //
    // `resendEverything` (a partner rejoining, or reopening a flow that was
    // closed on their end) used to re-send cells only. But while they were
    // away, the sheets we added still went out and were recorded as delivered -
    // so on the way back every cell of a page they never received was dropped
    // on arrival (applyDelta finds no sheet to put it on) and nothing would
    // ever send the page again. Reported from a tournament: the 1NC's off-case
    // pages never reached the partner, even after they reconnected, and new
    // pages made while their flow was closed were gone when they reopened it.
    //
    // So a resend ships every sheet's skeleton (ignored by a peer that already
    // has it), its current meta (a rename made while they were away), and an
    // insert for every row (ignored for row ids they already hold). Same delta
    // types as ever, so an older build applies them too.
    const resend = !!prev.resend;
    if (!hadSheet || resend) {
      // ⚠ A NEW SHEET SHIPS AS A SKELETON, NOT WHOLE.
      //
      // It used to ship complete, on the assumption that a sheet "is small at
      // creation". That is true when you press ＋, and false in the case that
      // matters: importing a 1NC creates a sheet ALREADY FULL of cards. Measured
      // on real rounds, those sheets serialize to 124KB, 357KB, 595KB - one was
      // 1.29 MB - in a SINGLE broadcast frame, well past what the relay accepts.
      //
      // And the failure was silent in the worst way. `ws.send()` does not throw
      // on an oversized payload; it buffers it and the SERVER drops it. So the
      // send reported success, the shadow advanced, the sheet was recorded as
      // delivered - and no later diff would ever mention it again. Your partner
      // simply never got the off-case pages and had to rebuild them by hand.
      //
      // Sending the structure only, and letting the ordinary per-cell path carry
      // the contents, keeps every frame bounded by one cell instead of one sheet.
      deltas.push({ t: "sheetadd", at: si, sheet: skeletonOf(sheet) });
      // Deliberately NOT recording the cells in `next` and NOT returning early:
      // falling through to the cell loop below is what emits them. Marking them
      // as already-sent here is precisely the bug above.
    }
    // Only for a sheet they already had - the skeleton just carried all of this.
    // On a resend, always: a peer that already had the sheet ignores the
    // skeleton, so the meta is the only way a rename reaches it.
    if ((hadSheet && prev.sheetMeta.get(sheet.id) !== mk) || resend) {
      deltas.push({
        t: "sheetmeta", s: sheet.id, title: sheet.title, kind: sheet.kind,
        startCol: sheet.startCol, color: sheet.color,
      });
    }

    // Rows, by id. Removals first so insert indices refer to the new shape.
    const before = prev.rows.get(sheet.id) ?? [];
    const beforeSet = new Set(before);
    const nowSet = new Set(rowIds);
    for (const id of before) if (!nowSet.has(id)) deltas.push({ t: "rowdel", s: sheet.id, r: id });
    // ⚠ Not for a brand-new sheet: its rows travel inside the skeleton, so
    // emitting inserts here would add one `rowins` per row of an imported 1NC.
    //
    // `beforeSet` stays EMPTY for a new sheet on purpose, and is a different
    // question from this one - it means "rows the peer already had", which is
    // what decides whether a BLANK cell has to be sent. On a new sheet a blank
    // cell is already blank on the far side and sending it is pure noise; on an
    // existing row, blank means the text was deleted and must travel.
    if (resend) {
      // Every row: a peer that already has the sheet ignores the skeleton, so
      // rows added while they were away can only arrive this way.
      rowIds.forEach((id, i) => deltas.push({ t: "rowins", s: sheet.id, id, at: i }));
    } else if (hadSheet) {
      rowIds.forEach((id, i) => {
        if (!beforeSet.has(id)) deltas.push({ t: "rowins", s: sheet.id, id, at: i });
      });
    }

    // Cells, by (row id, column).
    for (const row of sheet.rows) {
      row.cells.forEach((cell, ci) => {
        const key = `${sheet.id}|${row.id}|${ci}`;
        const json = JSON.stringify(cell);
        next.cells.set(key, json);
        // ⚠ A RESEND MUST NOT SEND A BLANK THAT WAS NEVER A DELETION.
        //
        // It used to resend every cell, blanks included - and a blank landing
        // on your partner's side WIPES whatever they typed there while they
        // were offline (a cell blank on your side because you never touched
        // it). A blank only goes out when we had last sent that cell with
        // something in it, i.e. it really was deleted. Cost: text you delete
        // while THEY are away (you still connected) can stay on their side.
        // Stale text they can see and delete beats their typing vanishing.
        if (resend && prev.cells.get(key) === undefined && cellBlank(cell)) {
          const was = prev.resendWas?.get(key);
          if (!was || cellBlank(JSON.parse(was) as Cell)) return;
        }
        // A row that was just inserted arrives empty on the far side, so only
        // emit a cell for it when it actually has something in it.
        if (prev.cells.get(key) !== json && (beforeSet.has(row.id) || json !== "{}")) {
          deltas.push({ t: "cell", s: sheet.id, r: row.id, c: ci, v: $state.snapshot(cell) as Cell });
        }
      });
    }
  });

  for (const id of prev.sheetOrder) if (!seen.has(id)) deltas.push({ t: "sheetdel", s: id });

  // ⚠ `rfd` is deliberately NOT here and must not be added. Judge feedback is
  // each partner's own notes - see the note in `sendSnapshot`. Everything in
  // this list is a shared fact about the round (who judged, who you hit, the
  // team names), which is why those DO travel.
  const metaKeys = ["name", "tournament", "opponent", "judges", "affTeam", "negTeam"] as const;
  for (const k of metaKeys) {
    const cur = String(round[k] ?? "");
    if (prev.sheetMeta.get(`@${k}`) !== cur) deltas.push({ t: "meta", k, v: cur });
    next.sheetMeta.set(`@${k}`, cur);
  }

  return { deltas, next };
}

/**
 * After re-seeding a shadow from the whole document, put back everything of
 * OURS that had not been sent yet, so the next diff still sends it.
 *
 * ⚠ THE SHADOW MUST NOT LIE — the receive-side route.
 *
 * Applying their change re-seeds the shadow from the document, so their edit
 * isn't diffed straight back to them. But the document also holds OUR edits
 * from since the last 250ms tick, and the re-seed recorded those as delivered
 * too. With both partners typing (lanes), whatever you typed in a cell just
 * before one of their frames landed never went out — usually the end of the
 * cell, since the next keystroke would have resent the whole of it. Found by
 * the two-lane test for the Cloudflare relay; it happened on Supabase too.
 *
 * `next` is the fresh shadow (mutated here), `old` the shadow before their
 * change, `pending` our unsent deltas diffed against `old` BEFORE it landed,
 * `theirs` what they sent. A cell they overwrote is left alone: both sides now
 * hold their value. Returns true if anything was put back.
 */
function keepUnsent(next: Shadow, old: Shadow, pending: Delta[], theirs: Delta[]): boolean {
  if (!pending.length) return false;
  const touched = new Set<string>();
  const touchedMeta = new Set<string>();
  for (const d of theirs) {
    if (d.t === "cell" || d.t === "cellpart") touched.add(`${d.s}|${d.r}|${d.c}`);
    else if (d.t === "sheetmeta") touchedMeta.add(d.s);
    else if (d.t === "meta") touchedMeta.add(`@${d.k}`);
  }
  const unset = (m: Map<string, string>, key: string, was: string | undefined) => {
    if (was === undefined) m.delete(key);
    else m.set(key, was);
  };
  let kept = false;
  for (const d of pending) {
    switch (d.t) {
      case "cell": {
        const key = `${d.s}|${d.r}|${d.c}`;
        if (touched.has(key)) break;
        unset(next.cells, key, old.cells.get(key));
        kept = true;
        break;
      }
      case "rowins": {
        // Not theirs yet: forget the row, and its contents, so both re-send.
        const rows = next.rows.get(d.s);
        if (rows) next.rows.set(d.s, rows.filter((id) => id !== d.id));
        for (const key of [...next.cells.keys()]) if (key.startsWith(`${d.s}|${d.id}|`) && !touched.has(key)) next.cells.delete(key);
        kept = true;
        break;
      }
      case "rowdel": {
        // Still theirs: remember the row so its removal is sent again.
        const rows = next.rows.get(d.s);
        if (rows && !rows.includes(d.r)) next.rows.set(d.s, [...rows, d.r]);
        kept = true;
        break;
      }
      case "sheetadd": {
        const id = d.sheet.id;
        next.sheetMeta.delete(id);
        next.rows.delete(id);
        // Not the cells they just sent: echoing one back (a rejoin resend
        // re-sends every sheet) could undo what they typed since.
        for (const key of [...next.cells.keys()]) if (key.startsWith(`${id}|`) && !touched.has(key)) next.cells.delete(key);
        kept = true;
        break;
      }
      case "sheetdel":
        if (!next.sheetOrder.includes(d.s)) next.sheetOrder = [...next.sheetOrder, d.s];
        kept = true;
        break;
      case "sheetmeta":
        if (touchedMeta.has(d.s)) break;
        unset(next.sheetMeta, d.s, old.sheetMeta.get(d.s));
        kept = true;
        break;
      case "meta":
        if (touchedMeta.has(`@${d.k}`)) break;
        unset(next.sheetMeta, `@${d.k}`, old.sheetMeta.get(`@${d.k}`));
        kept = true;
        break;
    }
  }
  return kept;
}

/**
 * Apply a delta from the other side.
 *
 * Deliberately TOLERANT: anything that refers to a sheet or row we don't have
 * is skipped rather than throwing. The two sides can briefly disagree during a
 * reconnect, and a thrown error inside the apply loop would strand the rest of
 * the batch - losing edits that were perfectly applicable.
 */
function applyDelta(round: Round, d: Delta): void {
  const sheetOf = (id: string) => round.sheets.find((s) => s.id === id);
  switch (d.t) {
    case "cell": {
      const sheet = sheetOf(d.s);
      const row = sheet?.rows.find((r) => r.id === d.r);
      if (!row || d.c < 0 || d.c >= row.cells.length) return;
      row.cells[d.c] = d.v;
      return;
    }
    case "rowins": {
      const sheet = sheetOf(d.s);
      if (!sheet || sheet.rows.some((r) => r.id === d.id)) return;
      const nCols = round.template.speeches.length;
      const at = Math.max(0, Math.min(d.at, sheet.rows.length));
      sheet.rows.splice(at, 0, {
        id: d.id,
        cells: Array.from({ length: nCols }, () => ({ text: "" })),
      });
      return;
    }
    case "rowdel": {
      const sheet = sheetOf(d.s);
      if (!sheet) return;
      const i = sheet.rows.findIndex((r) => r.id === d.r);
      if (i >= 0) sheet.rows.splice(i, 1);
      return;
    }
    case "sheetadd": {
      if (sheetOf(d.sheet.id)) return;
      round.sheets.splice(Math.max(0, Math.min(d.at, round.sheets.length)), 0, d.sheet);
      return;
    }
    case "sheetdel": {
      const i = round.sheets.findIndex((s) => s.id === d.s);
      if (i >= 0) round.sheets.splice(i, 1);
      return;
    }
    case "sheetmeta": {
      const sheet = sheetOf(d.s);
      if (!sheet) return;
      sheet.title = d.title;
      sheet.kind = d.kind;
      sheet.startCol = d.startCol;
      if (d.color === undefined) delete sheet.color;
      else sheet.color = d.color;
      return;
    }
    case "cellpart": {
      // Buffer until every slice is in, then apply it as an ordinary cell.
      // Held outside the round so a half-arrived cell never renders.
      const parts = cellParts.get(d.id) ?? new Array<string>(d.n).fill("");
      cellParts.set(d.id, parts);
      if (d.i >= 0 && d.i < d.n) parts[d.i] = d.part;
      if (parts.some((p) => p === "")) return;
      cellParts.delete(d.id);
      let cell: Cell;
      try {
        cell = JSON.parse(parts.join("")) as Cell;
      } catch {
        // A corrupt reassembly is dropped rather than written - the next diff
        // of that cell will send it again.
        return;
      }
      applyDelta(round, { t: "cell", s: d.s, r: d.r, c: d.c, v: cell });
      return;
    }
    case "meta":
      round[d.k] = d.v;
      return;
  }
}

/**
 * Slices of oversized cells still arriving, by transfer id.
 *
 * ⚠ Module level, not per-round: the parts of one cell can span several frames
 * and must survive between `applyDelta` calls. Entries are removed as soon as a
 * cell completes; an abandoned transfer (the sender reconnected mid-way) is a
 * few KB that the next full diff supersedes anyway.
 */
const cellParts = new Map<string, string[]>();

// ---- session ---------------------------------------------------------------

export type SessionStatus =
  | "off"
  | "hosting"      // waiting for a partner
  | "joining"      // sent hello, waiting to be let in
  | "connected"
  | "reconnecting"
  | "error";

export interface JoinRequest {
  clientId: string;
  email: string;
  /**
   * Already in this room from before: a partner who stayed connected while
   * the host closed Nimbus (or a tab) and rejoined. Their flow is live, so
   * letting them back in merges cells both ways instead of sending a snapshot
   * that would replace what they typed meanwhile.
   */
  back?: boolean;
}

/**
 * How the two flows relate.
 *
 * - `shared`   - ONE flow, both of you on it, split into partner lanes.
 * - `separate` - TWO flows, one each, both open and both EDITABLE. You can drop
 *                a block onto your partner's page while they're flowing it.
 */
export type SessionMode = "shared" | "separate";

/**
 * Where your partner is working, as broadcast.
 *
 * Position only. This is a presence hint, not part of the flow - it is never
 * persisted, never enters a delta, and never touches undo.
 */
export interface PeerCursor {
  doc: string;
  sheet: string;
  row: number;
  col: number;
  /** True while they are actively typing, so a marker can read differently
   *  from a cursor merely parked somewhere. */
  typing: boolean;
  at: number;
}

class SessionStore {
  status = $state<SessionStatus>("off");
  code = $state("");
  mode = $state<SessionMode>("shared");
  role = $state<"host" | "guest" | null>(null);
  /** In a separate-flows session, the round id your partner owns. */
  peerDocId = $state("");
  /** The partner's email once connected. */
  peerEmail = $state("");
  peerOnline = $state(false);
  error = $state("");
  /** A partner asking to be let in. The host approves explicitly - the code
   *  alone is not enough to get into someone's flow. */
  pending = $state<JoinRequest | null>(null);
  /** Edits waiting on the socket. Surfaced so a stalled sync is visible. */
  queued = $state(0);
  /** True once we know edits were dropped rather than queued. The flows may
   *  differ from here on, and the only honest fix is a fresh session. */
  desynced = $state(false);
  /** Where your partner is right now. Null when they're gone or idle. */
  peerCursor = $state<PeerCursor | null>(null);
  /**
   * Live, but struggling: the socket is reconnecting, edits are sitting in the
   * outbox, or the partner has gone quiet for longer than a ping or two. The
   * partner button blinks amber on this - between "all good" and "not
   * connected", which is where a slow tournament network actually lives.
   */
  lagging = $state(false);
  /**
   * The partner's Nimbus says its window is hidden (minimized, or behind
   * CardMirror on a Mac Space). A hidden window's timers are throttled to about
   * once a minute, so its pings slow down too - silence from it means nothing.
   * Sent in their ping; a build without it never sets this.
   */
  peerHidden = $state(false);
  /** The transport's presence list still holds the partner's connection. */
  peerPresent = $state(false);
  /**
   * Our side is healthy and the partner is still connected, just quiet:
   * minimized, giving a speech in another app. The button goes grey, never
   * amber or red - people mid-round were reading "offline" as lost work.
   *
   * ⚠ Display only. Nothing that sends, applies or decides "delivered" reads it.
   */
  peerAway = $state(false);
  /**
   * The partner's Nimbus said it was going into the background and then dropped
   * off (or went silent past AWAY_PROOF_MS). The honest reading is neither
   * "connected" nor "lost": they are NOT connected right now, and everything
   * flowed here reaches them the moment they open Nimbus again (the rejoin
   * resends it). Before 1.7.7 this showed red "offline", which people read as
   * their partner's work being gone.
   *
   * ⚠ Display only, like `peerAway`.
   */
  peerAsleep = $state(false);

  /** Presence has listed the partner at least once, so its absence means
   *  something. Supabase presence can be absent entirely; then it's ignored. */
  private presenceSeen = false;
  private ch: Channel | null = null;
  /** Shared speech docs (doc/share/hub.svelte.ts) ride this connection. They
   *  keep their own versions and resend what's missed, so a message that can't
   *  go now is dropped, never queued to land late. */
  docSink: ((p: Record<string, unknown>) => void) | null = null;
  docLeaving: (() => void) | null = null;
  sendDoc(payload: Record<string, unknown>): boolean {
    return this.ch?.broadcast("doc", { ...payload, from: this.clientId }, false) ?? false;
  }
  private clientId = crypto.randomUUID();
  /** One shadow per open document - a separate-flows session diffs both. */
  private shadows = new Map<string, Shadow>();
  /**
   * `updatedAt` of each document as of the last diff we actually delivered.
   *
   * Lets an idle tick cost one number comparison instead of a deep clone and a
   * full re-serialize of every cell. Cleared - never merely updated - by
   * anything that makes the shadow lie about what the peer holds, because the
   * stamp is a shortcut past the diff and a stale entry would suppress it.
   */
  private published = new Map<string, number>();
  /**
   * Documents we were sent changes for and could not apply, because the flow
   * was not open here at the time.
   *
   * Emptied by asking the peer to resend that flow in full, once it is open
   * again. Held rather than acted on immediately because the ask is pointless
   * until there is somewhere for the answer to land.
   */
  private missed = new Set<string>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private ping: ReturnType<typeof setInterval> | null = null;
  private health: ReturnType<typeof setInterval> | null = null;
  private lastHeard = 0;
  /** True while we are writing a remote change, so the diff loop doesn't
   *  immediately echo it back as if it were ours. */
  private applying = false;
  private inbound = new Map<string, string[]>();
  /** The round id YOU own in this session. */
  private myDocId = "";
  /** Re-asks to be let in while we sit in "joining". */
  private joinRetry: ReturnType<typeof setInterval> | null = null;
  /** Clients the host has already admitted. A repeat hello from one of these
   *  means they never got the flow, so we resend rather than re-prompting. */
  private admitted = new Set<string>();
  /** Turned away; presence must not keep re-asking about them. */
  private declined = new Set<string>();
  /** Guard so the guest answers the host's mirror with its own flow exactly
   *  once, even if the snapshot is re-sent after a reconnect. */
  private sentMine = false;

  get active(): boolean {
    return this.status !== "off";
  }

  // ---- lifecycle ----------------------------------------------------------

  /** Start a session and become lane 0. Returns the code to read out. */
  /**
   * Start hosting. `code` re-opens a specific room instead of making a new one,
   * which is what resuming needs - a fresh code would leave the partner
   * knocking on a room number that no longer exists.
   */
  host(mode: SessionMode = "shared", code?: string): string {
    if (!store.round) return "";
    this.reset();
    this.mode = mode;
    this.code = code ?? makeRoomCode();
    this.role = "host";
    this.status = "hosting";
    store.myLane = 0;
    this.open();
    this.remember();
    return this.code;
  }

  // ---- resuming a room -----------------------------------------------------

  /** Remember the room against the flow it is attached to. */
  private remember(): void {
    const roundId = store.round?.id;
    if (!roundId || !this.code || !this.role) return;
    const hint: ResumeHint = {
      code: this.code,
      mode: this.mode,
      role: this.role,
      roundId,
      at: Date.now(),
    };
    this.hint = hint;
    void saveBlob(RESUME_BLOB, hint);
  }

  /** In-memory mirror of the stored hint, so the UI needn't hit disk. */
  private hint = $state<ResumeHint | null>(
    typeof window === "undefined" ? null : loadBlobCached<ResumeHint>(RESUME_BLOB),
  );

  /**
   * The room this flow can be put back into, or null.
   *
   * ⚠ Deliberately narrow. It has to be THIS flow, recent, and there must be no
   * session already running - otherwise the panel would offer to rejoin a room
   * you are sitting in.
   */
  get resumable(): ResumeHint | null {
    if (this.active) return null;
    const h = this.hint;
    if (!h?.code || !h.roundId) return null;
    if (h.roundId !== store.round?.id) return null;
    if (Date.now() - (h.at ?? 0) > RESUME_TTL_MS) return null;
    return h;
  }

  /**
   * Put this flow back in its room. Only ever called from a click.
   *
   * Runs the ordinary host/join paths rather than anything bespoke, so the
   * pairing, approval and snapshot rules are exactly the ones already proven -
   * this is a shortcut for typing the code, not a second way in. A dead room
   * therefore fails the way a wrong code fails.
   *
   * ⚠ The host re-opens the SAME code. Guests keep knocking every few seconds
   * while they wait, so a host who restarts is found again without anyone
   * re-reading a code aloud. The guest is still approved by hand: that prompt
   * is what stops a stranger walking into the room.
   */
  resume(): void {
    const h = this.resumable;
    if (!h) return;
    if (h.role === "host") this.host(h.mode, h.code);
    else this.join(h.code);
  }

  /** Forget the room - used when a session is ended on purpose. */
  private forget(): void {
    this.hint = null;
    void saveBlob(RESUME_BLOB, null);
  }

  // ---- keeping the cursor on its row ---------------------------------------

  /**
   * The row the cursor is on, BY ID.
   *
   * Row ids are the one thing an insert above cannot change - everything else
   * about a row's position is a number that renumbers underneath you. The whole
   * sync layer already keys cells on row id for the same reason; the cursor was
   * the one place still trusting an index.
   */
  private cursorAnchor(): { sheetId: string; rowId: string; col: number } | null {
    const c = store.cursor;
    const sheetId = store.activeSheetId;
    if (!c || !sheetId) return null;
    const sheet = store.round?.sheets.find((s) => s.id === sheetId);
    const rowId = sheet?.rows[c.row]?.id;
    return rowId ? { sheetId, rowId, col: c.col } : null;
  }

  /**
   * Move the cursor to wherever that row ended up.
   *
   * Deltas apply synchronously, so nothing of the user's can interleave - the
   * only thing that moved the row was their change. If the row is GONE (they
   * deleted the one you were on) the cursor is left alone: dropping it
   * somewhere arbitrary mid-typing would be its own version of this bug.
   */
  private restoreCursor(a: { sheetId: string; rowId: string; col: number } | null): void {
    if (!a || !store.cursor) return;
    const sheet = store.round?.sheets.find((s) => s.id === a.sheetId);
    if (!sheet) return;
    const now = sheet.rows.findIndex((r) => r.id === a.rowId);
    if (now >= 0 && now !== store.cursor.row) store.cursor = { row: now, col: a.col };
  }

  /** Join a partner's session as lane 1. */
  join(raw: string): void {
    const code = normalizeCode(raw);
    if (code.length !== 6) {
      this.error = "A room code is 6 characters.";
      return;
    }
    this.reset();
    this.code = code;
    this.role = "guest";
    this.status = "joining";
    this.open();
    this.remember();
    this.sayHello();
    // Ask again on a timer. Covers a hello lost before the channel finished
    // joining AND, more importantly, a snapshot that was sent while this
    // window was in the background and never arrived - without this the guest
    // sat on "Waiting for your partner to let you in" forever with no way out.
    this.joinRetry = setInterval(() => {
      if (this.status !== "joining") return this.stopJoinRetry();
      this.ch?.ensureFresh();
      this.sayHello();
    }, JOIN_RETRY_MS);
  }

  private sayHello(): void {
    this.ch?.broadcast("hello", {
      clientId: this.clientId,
      email: auth.email,
      // Still waiting to be admitted, so we definitely have not got the flow.
      needSnapshot: true,
    });
  }

  private stopJoinRetry(): void {
    if (this.joinRetry) clearInterval(this.joinRetry);
    this.joinRetry = null;
  }

  /**
   * The host lets a waiting partner in.
   *
   * SHARED: hand over the flow; they adopt it as theirs.
   * SEPARATE: hand over a COPY to sit beside their own, and ask for theirs
   * back. Neither side gives up the flow it already had.
   */
  accept(): void {
    const req = this.pending;
    if (!req || this.role !== "host" || !store.round) return;
    this.pending = null;
    this.admitted.add(req.clientId);
    this.peerEmail = req.email;
    this.myDocId = store.round.id;
    if (req.back && this.mode === "shared") {
      // Their flow is already this one. Go live, then trade cells both ways:
      // our hello makes them resend theirs (what they typed while we were
      // gone), and resendEverything sends ours. Nothing is replaced.
      this.goLive();
      this.ch?.broadcast("hello", { clientId: this.clientId, email: auth.email, rejoin: true, needSnapshot: false });
      this.resendEverything();
      return;
    }
    this.sendSnapshot(req.clientId, this.mode === "separate" ? "mirror" : "adopt");
    this.goLive();
  }

  decline(): void {
    const req = this.pending;
    this.pending = null;
    if (req) {
      this.declined.add(req.clientId);
      this.ch?.broadcast("declined", { to: req.clientId });
    }
  }

  /** End the session. The flow stays exactly as it is, on both sides. */
  /**
   * End the session on purpose.
   *
   * ⚠ Forgets the room, so "End session" means ended - no offer to rejoin it
   * afterwards. That is the whole distinction the resume hint turns on: closing
   * Nimbus, or stepping out of the flow, leaves the room on offer; pressing
   * this says you are done with it.
   */
  leave(): void {
    this.docLeaving?.(); // while there is still a connection to say so on
    this.ch?.broadcast("bye", { clientId: this.clientId });
    this.forget();
    this.reset();
  }

  private reset(): void {
    if (this.timer) clearInterval(this.timer);
    if (this.ping) clearInterval(this.ping);
    if (this.health) clearInterval(this.health);
    this.timer = this.ping = this.health = null;
    this.stopJoinRetry();
    this.admitted.clear();
    this.declined.clear();
    if (typeof document !== "undefined") {
      document.removeEventListener("visibilitychange", this.flush);
      window.removeEventListener("blur", this.flush);
      window.removeEventListener("pagehide", this.flush);
    }
    this.ch?.close();
    this.ch = null;
    this.shadows.clear();
    this.published.clear();
    this.missed.clear();
    this.inbound.clear();
    // Close the partner's flow. It is still saved in app data under its own
    // id, so it stays reachable from the dashboard - this just stops rendering
    // a document whose owner is no longer connected.
    //
    // ⚠ Order matters. If their flow is the one on screen, clearing the mirrors
    // first would wipe YOUR flow (which is the mirror at that moment) and leave
    // you stranded on theirs with no switcher. Swap back to your own first.
    store.returnToOwnDoc();
    store.clearMirrors();
    this.mode = "shared";
    this.peerDocId = "";
    this.myDocId = "";
    this.sentMine = false;
    this.status = "off";
    this.code = "";
    this.role = null;
    this.peerEmail = "";
    this.peerOnline = false;
    this.pending = null;
    this.queued = 0;
    this.lagging = false;
    this.peerHidden = false;
    this.peerPresent = false;
    this.peerAway = false;
    this.peerAsleep = false;
    this.presenceSeen = false;
    this.desynced = false;
    this.peerCursor = null;
    this.sentCursor = "";
    this.error = "";
    store.myLane = 0;
  }

  private open(): void {
    // ⚠ These go on HERE, not in goLive(). A guest waiting to be let in is the
    // most fragile moment in the whole flow: its window is behind the host's
    // while they click approve, so its timers are throttled and its socket can
    // go stale - and with no listener attached it had no way back. That is the
    // "stuck on Waiting for your partner to let you in" hang.
    if (typeof document !== "undefined") {
      document.addEventListener("visibilitychange", this.flush);
      window.addEventListener("blur", this.flush);
      window.addEventListener("pagehide", this.flush);
    }
    this.ch = openChannel(
      `nimbus-flow-${this.code}`,
      this.clientId,
      { email: auth.email, role: this.role },
      {
        /**
         * The relay refused this account, publicly and privately.
         *
         * ⚠ Today this can only mean the project is misconfigured. Once partner
         * flowing is subscriber-only it is the normal "you don't have this"
         * path, which is why it ends the session with a message rather than
         * retrying: a paywall that presents as a connection which never comes
         * up is worse than one that says no.
         *
         * Nothing local is touched. The flow on screen, the file it came from
         * and the rest of the app carry on exactly as they were.
         */
        onRejected: () => {
          // ⚠ Order matters: reset() clears `error`, so the message goes on
          // afterwards or it never reaches the panel.
          this.reset();
          this.error =
            "Partner flowing isn't available on this account. Everything else in Nimbus works as normal.";
        },
        onStatus: (s) => {
          if (s === "reconnecting" && this.status === "connected") this.status = "reconnecting";
          if (s === "joined" && this.status === "reconnecting") {
            this.status = "connected";
            // Announce we're back. `needSnapshot` is only true if we genuinely
            // lost the flow (app restart) - otherwise a snapshot would land on
            // top of whatever we typed while offline and delete it.
            this.ch?.broadcast("hello", {
              clientId: this.clientId,
              email: auth.email,
              rejoin: true,
              needSnapshot: !store.round,
            });
            // Edits queued during the outage go out now; if the queue
            // overflowed we can no longer promise the two sides agree.
            if (this.ch?.overflowed) this.desynced = true;
          }
        },
        onMessage: (event, payload) => doing("partner_sync", () => this.onMessage(event, payload)),
        onPresence: (peers: PresencePeer[]) => {
          const others = peers.filter((p) => p.key !== this.clientId);
          this.peerPresent = others.length > 0;
          if (others.length) this.presenceSeen = true;
          if (others.length && !this.peerEmail) {
            this.peerEmail = String(others[0].meta.email ?? "your partner");
          }
          // A host who rejoined finds their partner still in the room. A
          // partner who never left sends no hello (nothing told them we were
          // gone), so without this both sides waited forever: "Waiting for
          // them to join" here, "connected" there (2026-12-14, web tab that
          // froze and was reopened; the same happens when a desktop host
          // restarts). Works with partners on older builds too: all they need
          // is the hello that accept() sends. Still asked, never automatic:
          // the prompt is what keeps a stranger with the code out.
          if (this.role === "host" && this.status === "hosting" && !this.pending) {
            const g = others.find((p) => p.meta.role === "guest" && !this.declined.has(p.key));
            if (g) this.pending = { clientId: g.key, email: String(g.meta.email ?? "your partner"), back: true };
          }
        },
      },
      // Identifies this client to the relay. Nothing checks it yet; see the note
      // on Channel's `getToken`.
      () => auth.freshAccessToken(),
    );
  }

  /**
   * Push pending edits out NOW, regardless of where the diff timer is.
   *
   * ⚠ Browsers throttle `setInterval` to about once a minute in a hidden tab,
   * and a minimised Tauri window is a hidden tab. Without this the moment you
   * alt-tab away your edits stop reaching your partner until you come back -
   * reproduced exactly that way while building this. Receiving is unaffected,
   * since incoming websocket frames are event-driven and never throttled.
   *
   * Bound once so it can be removed again; `autosaveToFile` hooks the same
   * events for the same reason.
   */
  private flush = (): void => {
    // Coming back from hidden is the moment to find out whether the connection
    // survived being backgrounded - while hidden, our own timers were throttled
    // and the server may have dropped us without the socket noticing.
    this.ch?.ensureFresh();
    this.publish();
    // Tell the partner straight away when we go hidden (or come back), so
    // their button says "minimized" instead of counting our slowed pings as
    // trouble. AFTER publish, so a delta flushed here can't land after it.
    if (this.status === "connected") this.sendPing();
  };

  private sendPing(): void {
    this.ch?.broadcast("ping", {
      clientId: this.clientId,
      hidden: typeof document !== "undefined" && document.hidden,
    });
  }

  private goLive(): void {
    this.stopJoinRetry();
    this.status = "connected";
    this.peerOnline = true;
    this.lastHeard = Date.now();
    // Seed a shadow per open document so going live doesn't immediately
    // republish everything as "changes".
    this.reseed();
    this.timer = setInterval(() => doing("partner_sync", () => this.publish()), DIFF_MS);
    this.ping = setInterval(() => {
      this.ch?.ensureFresh();
      this.sendPing();
      this.queued = this.ch?.pending ?? 0;
      if (this.peerOnline && Date.now() - this.lastHeard > PEER_TIMEOUT_MS) {
        // A marker for someone who has gone quiet is worse than none - it
        // says they are somewhere they may have left minutes ago.
        this.peerCursor = null;
        // But quiet is not gone: a minimized partner is still connected, and
        // marking them offline mid-speech is what made people panic.
        if (!this.peerAway) this.peerOnline = false;
      }
    }, PING_MS);
    if (this.health) clearInterval(this.health);
    this.health = setInterval(() => this.checkHealth(), HEALTH_MS);
  }

  /** Re-derive `lagging`. Cheap - a few comparisons - so it runs every second
   *  rather than on the 5s ping, which would make a hiccup slow to show. */
  private checkHealth(): void {
    this.queued = this.ch?.pending ?? 0;
    const silent = Date.now() - this.lastHeard;
    const connected = this.status === "connected";
    // Trouble on OUR side: amber, as before.
    const ours = this.status === "reconnecting" || (connected && this.queued > 0);
    // Still there? Presence is the transport's own view of their socket, which
    // stays open while their timers crawl. Without presence (it never listed
    // them) fall back to their own word that they are hidden.
    const there = this.presenceSeen ? this.peerPresent : this.peerHidden;
    // Grey "minimized" = still connected, so it needs recent proof (1.7.7).
    const heard = silent <= AWAY_PROOF_MS;
    this.peerAway =
      connected && !ours && there && heard && (this.peerHidden || silent > LAG_MS);
    // Their last word was "going into the background", and now they're gone or
    // unheard: asleep, not lost. A partner who was VISIBLE and vanished is not
    // this - that stays amber, then red.
    this.peerAsleep = connected && !ours && this.peerHidden && !this.peerAway;
    this.lagging =
      ours || (connected && this.peerOnline && silent > LAG_MS && !this.peerAway && !this.peerAsleep);
  }

  // ---- publishing ---------------------------------------------------------

  /** Every document this session is responsible for syncing. In a shared
   *  session that is just the one flow; in a separate session it is yours AND
   *  the mirror of your partner's, because you can both edit both. */
  private syncedDocs(): Round[] {
    if (this.mode === "shared") return store.round ? [store.round] : [];
    return store.docs.filter((d) => d.id === this.myDocId || d.id === this.peerDocId);
  }

  /**
   * Make the next diff resend everything we hold: every sheet's structure
   * (skeleton, meta, rows - ignored where they already have it) and every
   * cell, on the next tick, in one batch.
   *
   * ⚠ It used to resend cells only, on the belief that the far side already
   * had every sheet. It doesn't when a sheet went out while they were away -
   * those cells then had nowhere to land. See `resend` in diffRound.
   *
   * ⚠ Deliberately not a snapshot. `loadRound` would replace what they typed
   * while they were away; cell deltas land alongside it.
   */
  private resendEverything(): void {
    for (const doc of this.syncedDocs()) {
      const fresh = diffRound($state.snapshot(doc) as Round, emptyShadow()).next;
      // What we had sent, so the diff can tell a deletion from a never-filled
      // blank (see diffRound). A resend already pending keeps ITS record.
      const old = this.shadows.get(doc.id);
      fresh.resendWas = old?.resend ? old.resendWas : old?.cells;
      fresh.cells.clear();
      // Rows stay in the shadow so blank cells (text deleted while they were
      // away) still go out; `resend` makes the diff re-send the sheets and
      // rows themselves - see diffRound.
      fresh.resend = true;
      this.shadows.set(doc.id, fresh);
    }
    // ⚠ Must clear, or the resend never happens. The whole point here is to
    // re-emit cells the round itself has NOT changed since, so the `updatedAt`
    // shortcut in `publish()` would skip the very tick this exists to cause.
    this.published.clear();
  }

  /** Re-seed shadows so nothing already in hand is diffed out as a change. */
  private reseed(): void {
    this.shadows.clear();
    this.published.clear();
    for (const d of this.syncedDocs()) {
      this.shadows.set(d.id, diffRound($state.snapshot(d) as Round, emptyShadow()).next);
    }
  }

  /**
   * Ask the peer to re-send any flow whose changes we had to drop.
   *
   * Runs on the existing diff tick rather than its own timer, and only once the
   * flow is actually open - asking while it is still closed would get an answer
   * with nowhere to land, exactly the situation we are recovering from.
   *
   * The answer is `resendEverything()` on their side: cells only, never a
   * snapshot, so it merges with whatever is here instead of replacing it.
   */
  private requestMissed(): void {
    if (!this.missed.size) return;
    for (const docId of [...this.missed]) {
      if (!store.docById(docId)) continue; // still not open - keep waiting
      this.missed.delete(docId);
      this.ch?.broadcast("catchup", { from: this.clientId, doc: docId });
    }
  }

  private publish(): void {
    if (this.applying || this.status === "off") return;
    this.requestMissed();
    for (const doc of this.syncedDocs()) {
      // ⚠ THE IDLE TICK IS THE COMMON ONE - skip it entirely.
      //
      // Diffing meant deep-cloning the whole round ($state.snapshot) and
      // re-serializing every cell to ask "did anything change?". Measured on a
      // real 2.4 MB flow that is ~17ms of clone plus ~7ms of diff, four times a
      // second, forever - including while you are listening to the other team
      // and touching nothing. Five cells in that flow are over 50KB and one is
      // 507KB; all of them were being re-stringified 4x/second to be told they
      // were identical.
      //
      // `updatedAt` now moves on every path that persists a change (it is set
      // in `scheduleSave`, the one choke point), so an unmoved stamp means
      // there is provably nothing to send.
      const stamp = doc.updatedAt ?? 0;
      if (this.published.get(doc.id) === stamp) continue;
      const { deltas, next } = diffRound(doc, this.shadows.get(doc.id) ?? emptyShadow());
      if (!deltas.length) {
        this.shadows.set(doc.id, next);
        this.published.set(doc.id, stamp);
        continue;
      }
      // Usually one message per document per batch, so a burst of typing is one
      // frame - but split when the batch is too big for the relay to accept.
      // `doc` is what lets the far side put these on the right flow; without it
      // an edit to your partner's page would land on your own.
      const sent = this.sendDeltas(doc.id, deltas);
      // ⚠ THE SHADOW IS "WHAT THEY HAVE", NOT "WHAT I LAST LOOKED AT".
      //
      // It used to advance every tick whether or not the frame went anywhere,
      // so anything composed while the socket was down was diffed out exactly
      // once and then considered delivered forever. Drop your wifi for a few
      // seconds, import a 1NC, come back: the import was queued, the queue
      // overflowed (a 1NC is a sheet plus hundreds of cells, against a 500
      // message cap), the frames were discarded - and because the shadow had
      // already moved past them, no later diff would ever mention that sheet
      // again. Your partner never saw it and never could. Reported from a real
      // round, and it looked like a one-way connection rather than data loss.
      //
      // Leaving the shadow put while a send fails makes the recovery automatic
      // instead: it stays pinned at the last state they actually received, so
      // the first tick after reconnecting diffs everything that happened in
      // between and sends it in one go. Nothing to queue, nothing to overflow,
      // nothing to replay in order.
      // ⚠ The guard advances ONLY with the shadow, for the same reason the
      // shadow only advances on a frame that reached the wire: marking a
      // document "published" after a failed send would stop the next tick even
      // looking at it, and the edits composed while the socket was down would
      // never be diffed again.
      if (sent) {
        this.shadows.set(doc.id, next);
        this.published.set(doc.id, stamp);
      }
    }
    this.queued = this.ch?.pending ?? 0;
    this.publishCursor();
  }

  /**
   * Put a batch of deltas on the wire, split so no frame is too big to accept.
   *
   * ⚠ Returns true ONLY if every frame reached the wire. A partial success must
   * read as a failure, because the caller uses this to decide whether to advance
   * the shadow - and advancing it after frame 3 of 5 failed would record frames
   * 4 and 5 as delivered and never mention them again. Re-sending a few deltas
   * the peer already has is harmless: applying a cell it already holds is a
   * no-op, and `sheetadd` is ignored when the sheet exists.
   */
  private sendDeltas(docId: string, deltas: Delta[]): boolean {
    const frames: Delta[][] = [];
    let cur: Delta[] = [];
    let curChars = 0;
    for (const d of deltas) {
      const n = JSON.stringify(d).length;
      if (n > FRAME_CHARS) {
        if (cur.length) { frames.push(cur); cur = []; curChars = 0; }
        // A cell is the one delta that can still be split - and the one that
        // actually gets this big. Slice it; the far side reassembles.
        if (d.t === "cell") {
          const json = JSON.stringify(d.v);
          const id = crypto.randomUUID();
          const total = Math.ceil(json.length / FRAME_CHARS);
          for (let i = 0; i < total; i++) {
            frames.push([{
              t: "cellpart", s: d.s, r: d.r, c: d.c, id, i, n: total,
              part: json.slice(i * FRAME_CHARS, (i + 1) * FRAME_CHARS),
            }]);
          }
        } else {
          // Nothing else should reach this size - a skeleton `sheetadd` is
          // structure only. Send it alone so it cannot take a batch down too.
          frames.push([d]);
        }
        continue;
      }
      if (curChars + n > FRAME_CHARS && cur.length) {
        frames.push(cur);
        cur = [];
        curChars = 0;
      }
      cur.push(d);
      curChars += n;
    }
    if (cur.length) frames.push(cur);

    let all = true;
    for (const f of frames) {
      const ok = this.ch?.broadcast("delta", { from: this.clientId, doc: docId, deltas: f }, false) ?? false;
      if (!ok) all = false;
    }
    return all;
  }

  /** Last position we announced, so a parked cursor costs no messages. */
  private sentCursor = "";

  /**
   * Tell your partner where you are, on the same 250ms tick as the diff.
   *
   * Deliberately not its own timer and not per-keystroke: a cursor is worth a
   * few bytes four times a second at most, and only when it actually moved.
   */
  private publishCursor(): void {
    const c = store.cursor;
    const doc = store.round?.id ?? "";
    const sheet = store.activeSheetId ?? "";
    if (!doc || !sheet || !c) return;
    // "Typing" is inferred from the round having changed a moment ago - enough
    // to tell writing from parking, with no extra plumbing through the editor.
    const typing = Date.now() - (store.round?.updatedAt ?? 0) < 1200;
    const key = doc + "|" + sheet + "|" + c.row + "|" + c.col + "|" + typing;
    if (key === this.sentCursor) return;
    this.sentCursor = key;
    this.ch?.broadcast("cursor", {
      from: this.clientId, doc, sheet, row: c.row, col: c.col, typing,
    });
  }

  // ---- receiving ----------------------------------------------------------

  private onMessage(event: string, payload: unknown): void {
    const p = (payload ?? {}) as Record<string, unknown>;
    if (p.clientId === this.clientId || p.from === this.clientId) return;
    this.lastHeard = Date.now();
    this.peerOnline = true;

    switch (event) {
      case "hello": {
        // ⚠ THEY MISSED EVERYTHING WE SENT WHILE THEY WERE AWAY.
        //
        // Broadcast is fire-and-forget through a relay: a send that succeeds
        // means the relay took it, NOT that our partner received it. So while
        // they were disconnected our sends kept "succeeding", our shadow kept
        // advancing, and every one of those edits is now recorded as delivered
        // to somebody who never saw it. Nothing would ever mention them again.
        //
        // Their own edits come back on their side (our shadow of them is only
        // advanced by frames that actually left), so this is the other half of
        // that: when anyone announces a rejoin, resend our content in full.
        //
        // Not a snapshot - a snapshot calls loadRound() over the top of
        // whatever they typed while the wifi was down, which is the destructive
        // path session 9 removed. This resends CELLS only, leaving their
        // offline work to merge normally.
        //
        // Before the role check on purpose: a host can reconnect too, and the
        // guest is the only one who can resend to them.
        if (p.rejoin) this.resendEverything();
        if (this.role !== "host") return;
        const req = { clientId: String(p.clientId ?? ""), email: String(p.email ?? "a partner") };
        if (!req.clientId) return;
        // Already let in? Then this hello means they never got the flow -
        // resend it instead of asking us to approve them a second time.
        if (this.admitted.has(req.clientId)) {
          if (p.needSnapshot) {
            this.sendSnapshot(req.clientId, this.mode === "separate" ? "mirror" : "adopt");
          }
          return;
        }
        if (p.rejoin && this.status !== "hosting") {
          // ⚠ A reconnect must NOT be answered with a snapshot unless they
          // actually lost the flow. Re-sending it unconditionally made the
          // rejoining side call loadRound() over the top of everything they
          // typed while the wifi was down - verified destroying an offline
          // edit. Their queued deltas replay on their own; only somebody who
          // restarted the app and has no round needs the flow again.
          if (p.needSnapshot) this.sendSnapshot(req.clientId);
          return;
        }
        // A partner who still has the flow (a reconnect, not a first join)
        // is let back in by merging, not by replacing their flow.
        this.pending = p.rejoin === true && p.needSnapshot === false ? { ...req, back: true } : req;
        return;
      }
      case "declined":
        if (p.to === this.clientId) {
          this.error = "Your partner declined the request.";
          this.reset();
          this.status = "error";
        }
        return;
      case "snap":
        this.onSnapshotChunk(p);
        return;
      case "catchup": {
        // They missed changes to a flow while it was closed on their end.
        // Re-send our content in full: the same machinery a rejoin uses, and
        // deliberately cells rather than a snapshot, so it merges with whatever
        // they have rather than replacing it.
        this.resendEverything();
        return;
      }
      case "delta": {
        const deltas = p.deltas as Delta[] | undefined;
        if (!Array.isArray(deltas)) return;
        // Which flow is this about? A shared session has only one, so an older
        // peer that sends no `doc` still works.
        const docId = String(p.doc ?? store.round?.id ?? "");
        if (!docId) return;
        // ⚠ Which ROW the cursor is on, captured BEFORE their change lands.
        //
        // store.cursor is an INDEX, and a row inserted above you renumbers
        // every row below it. Nothing was re-pointing the cursor, so the index
        // you were sitting on quietly came to mean the row ABOVE the one you
        // were typing in - and because GridCell focuses whichever cell matches
        // the cursor, your caret was dragged into it mid-word and the rest of
        // your sentence went into your partner's freshly inserted row, mixed in
        // with whatever was already there. Every time they pressed Enter above
        // you. Reported from a real round, and it corrupts live typing, so the
        // anchor is by row id - the one thing an insert cannot renumber.
        const anchor = this.cursorAnchor();
        // What of OURS hasn't gone out yet — taken BEFORE their change lands,
        // so the re-seed below can't swallow it. See `keepUnsent`. Skipped when
        // the stamp says nothing changed since our last send (the usual case
        // while only they are typing); the live document is diffed directly,
        // which reads the proxy without cloning it.
        const oldShadow = this.shadows.get(docId);
        const before = store.docById(docId);
        const unsent =
          oldShadow && before && this.published.get(docId) !== (before.updatedAt ?? 0)
            ? diffRound(before, oldShadow).deltas
            : [];
        this.applying = true;
        try {
          const landed = store.applyRemoteToDoc(docId, (r) => {
            for (const d of deltas) applyDelta(r, d);
          });
          // ⚠ See the file header. Snapshot undo would restore a whole round
          // from before their edit and delete it. Until undo is patch-based,
          // a remote change ends your undo history - but ONLY for the document
          // that actually changed. An edit to their page must not cost you the
          // undo history of your own.
          if (landed && docId === store.round?.id) store.dropHistory();
          // ⚠ A DELTA THAT COULD NOT LAND IS LOST WORK, NOT A NO-OP.
          //
          // `applyRemoteToDoc` returns false when that flow is not open here -
          // which happens the moment you open a different flow from the
          // dashboard while a session is running. Their edits kept arriving,
          // found no document to land on, and were dropped in silence; on their
          // side the frame had reached the wire, so the shadow advanced and
          // those cells were recorded as delivered forever. Going back to the
          // flow did not help, because nothing would ever mention them again.
          // Reported from a real round after someone flowed into the wrong
          // flow and switched back.
          //
          // We cannot apply it (the round is not in memory to apply it TO), so
          // the honest move is to admit we missed it and ask for it again.
          if (!landed) this.missed.add(docId);
        } finally {
          this.applying = false;
          // Put the cursor back on the row it was on, at its NEW index.
          this.restoreCursor(anchor);
          // Re-seed so their change isn't diffed back out as ours next tick.
          const doc = store.docById(docId);
          if (doc) {
            const next = diffRound($state.snapshot(doc) as Round, emptyShadow()).next;
            const kept = oldShadow ? keepUnsent(next, oldShadow, unsent, deltas) : false;
            // ⚠ A resend still waiting for the next tick must survive the
            // re-seed: right after a rejoin their frames arrive too, and losing
            // the flag here would drop exactly the sheets it exists to resend.
            const resendPending = !!oldShadow?.resend;
            if (resendPending) {
              next.resend = true;
              next.resendWas = oldShadow!.resendWas;
            }
            this.shadows.set(docId, next);
            // With nothing of ours pending, the shadow now matches the document
            // exactly, so there is nothing to send - and applying their change
            // bumped `updatedAt`, which would otherwise make the next tick do a
            // full diff to discover that. Recording the stamp alongside the
            // shadow keeps the two saying the same thing.
            // ⚠ But NOT when `keepUnsent` put something back: the stamp would
            // make the next tick skip the diff, and the edit it just saved from
            // the re-seed would sit unsent until something else changed.
            if (kept || resendPending) this.published.delete(docId);
            else this.published.set(docId, doc.updatedAt ?? 0);
          }
        }
        return;
      }
      case "cursor": {
        const doc = String(p.doc ?? "");
        const sheet = String(p.sheet ?? "");
        if (!doc || !sheet) return;
        this.peerHidden = false; // moving their cursor = their window is up
        this.peerCursor = {
          doc, sheet,
          row: Number(p.row ?? 0),
          col: Number(p.col ?? 0),
          typing: !!p.typing,
          at: Date.now(),
        };
        return;
      }
      case "doc":
        this.docSink?.(p);
        return;
      case "bye":
        this.peerOnline = false;
        this.peerHidden = false;
        this.peerAway = false;
        this.peerAsleep = false;
        this.peerCursor = null;
        return;
      case "ping":
        // Older builds send no `hidden`, which reads as "not hidden".
        this.peerHidden = p.hidden === true;
        return;
    }
  }

  // ---- snapshot transfer --------------------------------------------------

  /**
   * Ship a whole round in chunks. A real flow can be megabytes, and chunking
   * means we never have to know the server's payload ceiling.
   *
   * `kind` says what the far side should DO with it:
   *  - `adopt`  - this becomes your flow (shared session; replaces your screen)
   *  - `mirror` - open it alongside your own, editable, owned by me
   */
  private sendSnapshot(to: string, kind: "adopt" | "mirror" = "adopt", round?: Round): void {
    const src = round ?? store.round;
    if (!src) return;
    const payload = $state.snapshot(src) as Round;
    // ⚠ JUDGE FEEDBACK IS PER PARTNER AND NEVER TRAVELS.
    //
    // You and your partner hear the same RFD and write down different things -
    // what you each took from it is your own note, not shared state. Deltas
    // already never carry `rfd` (it is not in the delta protocol; see the
    // `meta` keys), so during a session the two copies already diverge
    // correctly. The snapshot was the one path that copied one person's
    // feedback onto the other, at the moment of joining.
    //
    // Everything ABOUT the round stays shared: judge names, opponent, teams and
    // the flow itself all still sync, because those are facts about the round
    // rather than somebody's notes on it.
    delete payload.rfd;
    // ⚠ And which lane is MINE is mine. It is the one field whose correct value
    // differs per machine, so sending it would tell my partner that my column
    // is theirs - the exact confusion `laneAbbr` resolves at render time.
    delete payload.ownLane;
    const json = JSON.stringify(payload);
    const total = Math.max(1, Math.ceil(json.length / CHUNK_CHARS));
    const id = crypto.randomUUID();
    for (let i = 0; i < total; i++) {
      this.ch?.broadcast("snap", {
        from: this.clientId, email: auth.email, to, id, i, total, kind,
        mode: this.mode,
        docId: src.id,
        part: json.slice(i * CHUNK_CHARS, (i + 1) * CHUNK_CHARS),
      });
    }
  }

  private onSnapshotChunk(p: Record<string, unknown>): void {
    if (p.to !== this.clientId) return;
    const id = String(p.id ?? "");
    const total = Number(p.total ?? 0);
    const i = Number(p.i ?? -1);
    if (!id || total <= 0 || i < 0) return;
    let parts = this.inbound.get(id);
    if (!parts) {
      parts = new Array(total).fill("");
      this.inbound.set(id, parts);
    }
    parts[i] = String(p.part ?? "");
    if (parts.some((x) => x === "")) return;

    const json = parts.join("");
    this.inbound.delete(id);
    let round: Round;
    try {
      round = JSON.parse(json) as Round;
    } catch {
      this.error = "The flow your partner sent didn't arrive intact. Ask them to re-invite you.";
      return;
    }
    // ⚠ Their file path is THEIRS. Clearing it is what stops two clients
    // autosaving one file - the shape of the 2026-08-24 data loss. `addMirror`
    // strips it too; both paths do it because it is the one rule here that
    // cannot be allowed to slip.
    delete round.filePath;
    // ⚠ Judge feedback is stripped on BOTH sides, not just on send.
    //
    // `sendSnapshot` already drops it, but every build up to 1.2.8 puts `rfd`
    // in the snapshot, and partners update at different times - so a guest on
    // this build joining a host on an older one would still inherit their
    // notes. The receiving side is the one that can actually enforce the rule,
    // which is why `filePath` has always been cleared here too. Whatever this
    // round's feedback should be is decided below, from what WE already had.
    delete round.rfd;
    // Unconditional for the same reason `rfd` is: a partner on an older build
    // still sends it, and theirs says lane 0 is the owner's - which on this
    // machine is exactly backwards. The correct value is set below, from what
    // WE are in this session, not from what they think.
    delete round.ownLane;
    this.peerEmail = String(p.email ?? "") || this.peerEmail || "your partner";

    if (p.kind === "mirror") {
      // SEPARATE flows. Their page opens beside ours; ours is untouched. Send
      // ours back so they get the same pairing from their side.
      this.mode = "separate";
      this.peerDocId = round.id;
      this.myDocId = store.round?.id ?? "";
      store.addMirror(round);
      const alreadyLive = this.status === "connected";
      if (!alreadyLive) this.goLive();
      else this.reseed();
      // The guest answers the host's mirror with its own flow, once.
      if (this.role === "guest" && store.round && !this.sentMine) {
        this.sentMine = true;
        this.sendSnapshot(String(p.from ?? ""), "mirror", store.round);
      }
      return;
    }

    // SHARED flow: their round becomes ours, and we take lane 1.
    //
    // ⚠ KEEP OUR OWN JUDGE FEEDBACK ACROSS THE ADOPT, BY ROUND ID.
    //
    // An adopt REPLACES the flow on screen, and a rejoin after an app restart
    // re-sends the snapshot - so without this, typing up the RFD and then
    // reconnecting would silently erase it. Keyed on the round's identity, not
    // on the fact that a snapshot arrived: if this is the same flow we were
    // already in, the feedback we wrote about it is still ours to keep; if it
    // is a different flow, our notes belonged to the old one and do not follow
    // us onto someone else's round.
    const mine = store.round;
    const keepRfd = mine && mine.id === round.id ? mine.rfd : undefined;
    if (keepRfd) round.rfd = $state.snapshot(keepRfd) as typeof keepRfd;
    this.mode = "shared";
    this.myDocId = round.id;
    store.loadRound(round);
    store.myLane = 1;
    // ⚠ Write it onto the flow, not just the session. `myLane` is wiped by
    // `leave()` and by every app start, which is what left a guest's own column
    // labelled "Partner" the next time they opened it. Recorded here so the
    // answer survives the session that produced it.
    store.setOwnLane(1);
    this.goLive();
  }
}

export const session = new SessionStore();
