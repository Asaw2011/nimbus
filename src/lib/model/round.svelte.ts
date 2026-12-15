// Reactive round store (Svelte 5 runes) with snapshot-based undo/redo and
// debounced persistence. All mutations go through `mutate()` so history and
// autosave can never be bypassed.

import type { ArgRef, Cell, CellItem, Round, Sheet, Side, Speech, SpeechTemplate } from "./types";
import { INITIAL_ROWS, defaultStartCol, makeRow, makeSheet, pfContentionCols, uid } from "./types";
import { saveRoundJson } from "./persist";
import { settings } from "./settings.svelte";
import { doing, mark } from "./activity";

const HISTORY_LIMIT = 300;
const SAVE_DEBOUNCE_MS = 400;

/**
 * Ceiling on the memory the undo + redo stacks may hold, in CHARACTERS of
 * stored JSON.
 *
 * ⚠ A step count is the wrong axis and 300 of them was a real freeze. History
 * snapshots hold the WHOLE round, so their cost is set by the flow, not by how
 * many steps you took: a measured 2.4 MB round × 300 steps is ~1.4 GB of live
 * strings once V8 stores them as UTF-16, which is enough to put WebView2 into
 * continuous major GC. That is the "app freezes for a few seconds while
 * flowing" report.
 *
 * A byte budget self-tunes instead. A big flow keeps fewer steps (~30 on that
 * 2.4 MB round); an ordinary one is nowhere near the limit and keeps the full
 * 300, because small snapshots cost nothing. 75M chars ≈ 150 MB in memory.
 *
 * ⚠ Both stacks are counted together, since redo holds the same size objects
 * and a long undo-then-redo run would otherwise double the real figure.
 */
const HISTORY_BUDGET_CHARS = 75_000_000;

/**
 * One undo/redo step.
 *
 * ⚠ The ⌘J argument bank is stored SEPARATELY from the round, and that is a
 * memory decision, not a tidiness one. On a real flow the bank was 1.10 MB of a
 * 2.4 MB round - 45% of every snapshot - and it is imported reference material
 * that typing in the grid never touches, so serializing it again for every
 * keystroke-session was copying the same megabyte hundreds of times.
 *
 * Keeping it as its own string lets every step that did not change the bank
 * share ONE string (see {@link RoundStore.bankSnapshot}): strings are immutable
 * in JS, so 300 entries pointing at the same one cost a single copy.
 *
 * ⚠ It is a stored snapshot, NOT a live reference. Undoing `clearBank()` or
 * `removeArg()` has to bring the old bank back, so the entry has to hold what
 * the bank WAS - re-attaching whatever the bank happens to be at restore time
 * would make emptying it permanent.
 */
interface HistoryEntry {
  /** The round, trimmed, without `cards`. */
  round: string;
  /** The `cards` bank as it stood, or "" when the round had none. */
  bank: string;
}

/** Grid cursor within the active sheet. */
export interface Cursor {
  row: number;
  col: number;
}

/**
 * One part-of-a-block's cell in one speech.
 *
 * `row`/`col` locate the BLOCK (the cell the part lives in) and `item` the part;
 * `speech` is the id of the column the tile is drawn in, which is what the
 * answer is stored under. `primary` marks the first column answering the block -
 * the only one allowed to absorb a pre-tiles `responses` list.
 */
export interface AnswerRef {
  row: number;
  col: number;
  item: string;
  speech: string;
  primary?: boolean;
}

/** A document's parked view state and history while another is on screen. */
interface DocCtx {
  undo: HistoryEntry[];
  redo: HistoryEntry[];
  cursor: Cursor | null;
  activeSheetId: string | null;
}

class RoundStore {
  round = $state<Round | null>(null);
  activeSheetId = $state<string | null>(null);
  cursor = $state<Cursor | null>(null);
  /** Which surface was focused last - so the ribbon's text controls act on the
   *  flow grid or the speech doc, whichever you were just editing. */
  activeSurface = $state<"flow" | "doc">("flow");
  /** Set for one tick while a doc action moves the flow cursor: the newly
   *  active cell must not steal keyboard focus from the doc. Not reactive. */
  holdFocus = false;
  /** Font size (pt) of the doc's current selection - shown in the ribbon while
   *  the doc is the active surface. Updated by SpeechDoc. */
  docSelSize = $state(11);
  /**
   * Excel-style "the whole cell is selected" state: true right after a single
   * click on a cell, so Delete clears it and typing replaces it. A second click
   * (or typing) drops into caret editing. Cleared by keyboard navigation.
   */
  selectAll = $state(false);
  /** Excel-style range selection on the active sheet (anchor→focus corners). */
  selection = $state<{ anchor: Cursor; focus: Cursor } | null>(null);
  /**
   * The last range of cells copied out of Nimbus, as the TSV put on the
   * clipboard. A paste of exactly this text came from Nimbus and spreads back
   * over cells; any other multi-line paste is outside text and goes in one
   * cell unless `settings.pasteSplitsCells`. Not reactive, not saved.
   */
  copiedTsv = "";
  /**
   * Which partner lane is yours on a split speech. Always 0 while flowing
   * solo - you own the flow, so you own the first lane. A live partner session
   * sets it to 1 on the client that joined.
   *
   * ⚠ This is a property of the SESSION, not of a document. Read
   * {@link laneHere} instead anywhere the answer is "which column on screen is
   * mine" - see the note there.
   */
  myLane = $state(0);
  /**
   * Other rounds open at the same time - your partner's flow in a
   * separate-flows session. Only {@link round} is rendered; a mirror becomes
   * the rendered one via {@link switchDoc}, which swaps them over.
   */
  mirrors = $state<Round[]>([]);
  /**
   * Ids of rounds you do NOT own.
   *
   * ⚠ Load-bearing. A foreign round must never be written to a file path on
   * this machine - that is how one client ends up autosaving another's flow
   * over its own file, which is the 2026-08-24 shape. `autosaveToFile` refuses
   * on this, on top of the fact that a mirror carries no `filePath`.
   */
  private foreign = new Set<string>();
  /**
   * Per-round view state and history. Undo stacks are per DOCUMENT: sharing one
   * stack across two open flows would let an undo on your page restore a
   * snapshot of your partner's.
   */
  private ctx = new Map<string, DocCtx>();
  /**
   * Lane columns collapsed out of view, by SPEECH ID. Session-only and PURELY
   * VISUAL - it must never change what the doc export produces, or the same
   * flow would emit different speech docs depending on a view toggle.
   * `argBeingAnswered` reads {@link laneHere}, never this.
   *
   * ⚠ Either lane collapses - yours as readily as your partner's. It used to be
   * one boolean meaning "hide whichever lane isn't mine", which could not
   * express "collapse my own and give their column the room".
   */
  hiddenLanes = $state<string[]>([]);

  isLaneHidden(id: string): boolean {
    return this.hiddenLanes.includes(id);
  }

  /** Lanes of `id`'s group that are still on screen. */
  private visibleSiblings(sp: Speech): Speech[] {
    return (this.round?.template.speeches ?? []).filter(
      (s) => s.laneGroup === sp.laneGroup && !this.isLaneHidden(s.id),
    );
  }

  /**
   * Collapse this lane, or bring the group's hidden lanes back.
   *
   * ⚠ Refuses to hide a group's LAST visible lane. Hiding every lane of a group
   * would take its headers off screen with them, leaving nothing to click to
   * get any of it back - the column would be unreachable for the rest of the
   * session. One lane always stays, and its header is what restores the other.
   */
  toggleLane(id: string): void {
    const speeches = this.round?.template.speeches ?? [];
    const sp = speeches.find((s) => s.id === id);
    if (!sp?.laneGroup) return;
    const hiddenInGroup = speeches.filter(
      (s) => s.laneGroup === sp.laneGroup && this.isLaneHidden(s.id),
    );
    if (hiddenInGroup.length) {
      const back = new Set(hiddenInGroup.map((s) => s.id));
      this.hiddenLanes = this.hiddenLanes.filter((x) => !back.has(x));
      return;
    }
    if (this.visibleSiblings(sp).length <= 1) return;
    this.hiddenLanes = [...this.hiddenLanes, id];
  }
  /**
   * The answer tile the caret is in, if any - `col` is the BLOCK's column and
   * `item` the part being answered.
   *
   * ⚠ Exists so the card/analytic buttons and their keybinds can act on a tile
   * without going anywhere near cell key routing, which has two parked bugs in
   * it. The grid cursor is left exactly where it was: this is read FIRST by
   * those few actions and is otherwise inert. Cleared on blur.
   */
  focusedAnswer = $state<AnswerRef | null>(null);

  /**
   * Which lane is yours in the document currently ON SCREEN.
   *
   * ⚠ Not the same question as {@link myLane}. Lane numbers belong to the flow
   * they were created in: `splitForSide` always makes lane 0 "You" and lane 1
   * "Partner" from the point of view of whoever created that round. So on a
   * partner's mirrored flow the numbering is THEIRS - they are lane 0, you are
   * lane 1 - and a session-level `myLane` of 0 points the hide toggle, the
   * "mylane" highlight and the "AT:" left-walk at your own column instead of
   * theirs.
   *
   * Reproduced live in a separate-flows session: on the guest, viewing the
   * host's flow, ⇤ hid "Neg Block · Partner" - the guest's own lane - and left
   * the host's standing. A foreign round is always someone else's, so on one
   * of those you are always the second lane.
   */
  get laneHere(): number {
    if (this.isForeign(this.round?.id)) return 1;
    // ⚠ WHICH LANE IS MINE IS A FACT ABOUT THIS COPY OF THIS FLOW, not about
    // whether a session happens to be running.
    //
    // `myLane` is session state: set to 1 exactly once, when a guest adopts a
    // snapshot, and reset to 0 by `leave()` and by every app start. So the
    // moment a guest left a session - or simply reopened their own flow the
    // next day - their column was labelled "Partner" and the host's "You", and
    // they had to type in the one marked "Partner". Reported by a partner and
    // initially dismissed, because it never happens to whoever HOSTS: the host
    // is lane 0, so the reset value is accidentally correct for them.
    //
    // Same shape as the lane-label, cursor and AT: bugs before it: a POSITION
    // held somewhere that outlives its meaning, where an IDENTITY was needed.
    // The round records the lane its owner holds, so it survives leaving,
    // reopening and restarting.
    const own = this.round?.ownLane;
    return own === 0 || own === 1 ? own : this.myLane;
  }

  /**
   * Record which lane belongs to whoever is reading this copy of the flow.
   *
   * ⚠ Local to this machine and stripped from anything sent, like `filePath`.
   * It is the one field on a Round whose correct value DIFFERS per client, so
   * syncing it would push one partner's point of view onto the other - the
   * mistake `laneAbbr` exists to avoid.
   */
  setOwnLane(lane: number): void {
    if (!this.round) return;
    if (this.round.ownLane === lane) return;
    this.applyRemote((r) => {
      r.ownLane = lane;
    });
  }

  /** Memoized normalized selection rectangle. Every visible cell asks whether
   *  it's in range (twice) on every drag frame, so this must not recompute
   *  per-cell - as a plain getter it allocated a rect for each of them. */
  private rect = $derived.by(() => {
    const s = this.selection;
    if (!s) return null;
    return {
      r0: Math.min(s.anchor.row, s.focus.row),
      r1: Math.max(s.anchor.row, s.focus.row),
      c0: Math.min(s.anchor.col, s.focus.col),
      c1: Math.max(s.anchor.col, s.focus.col),
    };
  });

  private undoStack: HistoryEntry[] = [];
  private redoStack: HistoryEntry[] = [];
  /** Running total of `round` JSON held by both stacks, in characters. */
  private historyChars = 0;
  /** The bank array the last snapshot serialized, and the string it produced.
   *  See {@link bankSnapshot} - this is what makes an unchanged bank cost one
   *  copy across the whole history instead of one per step. */
  private lastBankRef: ArgRef[] | undefined | null = null;
  private lastBankJson = "";
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  /** True while a text-edit session is coalescing keystrokes into one undo step. */
  private textSessionOpen = false;
  /** True while a batch (macro) runs - inner mutations skip history pushes. */
  private suppressHistory = false;

  // ---- lifecycle ----------------------------------------------------------

  /**
   * Set by {@link newRound} when the caller wants the round's file created
   * lazily: a brand-new round is not written anywhere (no file, no app-data
   * copy) until something is actually done in it, so opening "New flow" and
   * backing straight out doesn't leave an empty "New Round" behind. Fired once,
   * on the first change, then cleared. Null for every loaded round.
   */
  private onFirstEdit: ((round: Round) => void) | null = null;

  /** id of the guided tour's practice round - never written anywhere. */
  scratchId = "";

  /** True for a round made by {@link newRound} that nothing has been done in. */
  get untouched(): boolean {
    return this.onFirstEdit !== null;
  }

  newRound(
    template: SpeechTemplate,
    name = "Untitled Round",
    mySide?: Side,
    onFirstEdit?: (round: Round) => void,
  ): void {
    // Rounds start with no sheets: the round home page is the landing view,
    // and pages are created from its buttons (advantages, off-case, etc.).
    const round: Round = {
      id: uid(),
      name,
      tournament: "",
      opponent: "",
      judges: "",
      affTeam: "",
      negTeam: "",
      template,
      sheets: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
      ...(mySide ? { mySide } : {}),
    };
    this.round = round;
    this.activeSheetId = null;
    this.cursor = null;
    this.resetHistory();
    this.onFirstEdit = onFirstEdit ?? null;
  }

  loadRound(round: Round): void {
    mark("opening_flow"); // drawing it comes next
    this.onFirstEdit = null;
    this.round = round;
    this.activeSheetId = round.sheets[0]?.id ?? null;
    this.cursor = { row: 0, col: 0 };
    this.selectAll = false;
    this.resetHistory();
  }

  // ---- mutation core ------------------------------------------------------

  /**
   * Run a mutation with history + autosave. `coalesceText` keeps consecutive
   * typing in one undo step instead of one per keystroke.
   */
  mutate(fn: (round: Round) => void, opts?: { coalesceText?: boolean }): void {
    if (!this.round) return;
    const coalesce = opts?.coalesceText ?? false;
    if (!this.suppressHistory && (!coalesce || !this.textSessionOpen)) {
      this.pushHistory();
    }
    if (!this.suppressHistory) this.textSessionOpen = coalesce;
    const hook = this.localEditHook;
    const before = hook?.before(this.round);
    fn(this.round);
    if (hook && before !== undefined) hook.after(this.round, before);
    this.round.updatedAt = Date.now();
    this.scheduleSave();
  }

  /**
   * Runs around every LOCAL edit (`mutate`, `runBatch`) - never around a
   * partner's (`applyRemote`) or undo/redo - so whatever it adds lands in the
   * same undo step as the edit itself. Used by answer numbers to stamp a cell
   * the moment it is filled. `before` returning undefined skips `after`.
   */
  localEditHook: { before(round: Round): unknown; after(round: Round, before: unknown): void } | null = null;

  /** Call when focus leaves a cell so the next keystroke starts a new undo step. */
  endTextSession(): void {
    this.textSessionOpen = false;
  }

  // ---- multiple open documents --------------------------------------------

  /** Every open round, active first. Drives the document switcher. */
  get docs(): Round[] {
    return this.round ? [this.round, ...this.mirrors] : [...this.mirrors];
  }

  /** True when this round belongs to your partner, not to you. */
  isForeign(id: string | undefined): boolean {
    return !!id && this.foreign.has(id);
  }

  /**
   * Open a round alongside the current one - your partner's flow.
   *
   * ⚠ `filePath` is stripped. A mirror is a copy of a document that lives on
   * SOMEONE ELSE'S disk; keeping their path would point our autosave at a file
   * we have no business writing.
   */
  addMirror(round: Round, foreign = true): void {
    if (!round?.id || round.id === this.round?.id) return;
    delete round.filePath;
    if (foreign) this.foreign.add(round.id);
    const at = this.mirrors.findIndex((m) => m.id === round.id);
    if (at >= 0) this.mirrors[at] = round;
    else this.mirrors.push(round);
  }

  removeMirror(id: string): void {
    this.mirrors = this.mirrors.filter((m) => m.id !== id);
    this.foreign.delete(id);
    this.ctx.delete(id);
  }

  /**
   * Put a document you own back on screen, if the one being rendered is your
   * partner's.
   *
   * ⚠ Call this BEFORE {@link clearMirrors} when a session ends. `clearMirrors`
   * closes the partner's flow, but "closing" it cannot unrender it while it is
   * the round on screen - your own flow is sitting in `mirrors` and gets wiped
   * instead, leaving you looking at a document that is no longer open, with no
   * switcher to get back. Nothing is lost (your flow is still in app data), but
   * it is a bad place to land after clicking Leave.
   *
   * A no-op when you are already on your own flow, which includes every shared
   * session - an adopted round is yours to edit, not a mirror.
   */
  returnToOwnDoc(): void {
    if (!this.isForeign(this.round?.id)) return;
    const mine = this.mirrors.find((m) => !this.isForeign(m.id));
    if (mine) this.switchDoc(mine.id);
  }

  /** Close every mirror - used when a session ends. Your own round is kept. */
  clearMirrors(): void {
    for (const m of this.mirrors) {
      this.foreign.delete(m.id);
      this.ctx.delete(m.id);
    }
    this.mirrors = [];
  }

  /** Any open round by id, whether or not it is the one being rendered. */
  docById(id: string): Round | null {
    if (this.round?.id === id) return this.round;
    return this.mirrors.find((m) => m.id === id) ?? null;
  }

  /**
   * Render a different open document. The one on screen swaps into `mirrors`
   * and the target swaps out, each carrying its own cursor, sheet and history
   * so the two never blend.
   */
  switchDoc(id: string): void {
    if (!this.round || this.round.id === id) return;
    const target = this.mirrors.find((m) => m.id === id);
    if (!target) return;
    // Park the current document's view state and history under its own id.
    this.ctx.set(this.round.id, {
      undo: this.undoStack,
      redo: this.redoStack,
      cursor: this.cursor,
      activeSheetId: this.activeSheetId,
    });
    const outgoing = this.round;
    this.mirrors = this.mirrors.map((m) => (m.id === id ? outgoing : m));
    this.round = target;

    const saved = this.ctx.get(id);
    this.undoStack = saved?.undo ?? [];
    this.redoStack = saved?.redo ?? [];
    // The budget travels with the stacks. Recomputed rather than parked
    // alongside them because the two must not be able to disagree - a total
    // carried over from the other document would evict this one's history.
    this.historyChars =
      this.undoStack.reduce((n, e) => n + e.round.length, 0) +
      this.redoStack.reduce((n, e) => n + e.round.length, 0);
    // The incoming document has its own bank; the cached string belongs to the
    // one being parked.
    this.lastBankRef = null;
    this.lastBankJson = "";
    this.textSessionOpen = false;
    this.selection = null;
    this.selectAll = false;
    this.activeSheetId =
      saved?.activeSheetId && target.sheets.some((s) => s.id === saved.activeSheetId)
        ? saved.activeSheetId
        : (target.sheets[0]?.id ?? null);
    const sheet = target.sheets.find((s) => s.id === this.activeSheetId);
    this.cursor = saved?.cursor ?? (sheet ? { row: 0, col: sheet.startCol } : null);
  }

  /**
   * Apply a partner's change to one open document, whichever it is.
   *
   * The rendered round goes through {@link applyRemote} so it autosaves and
   * stays out of your undo stack. A mirror isn't reactive state, so it is
   * mutated directly and persisted here - otherwise their flow would only be
   * written to disk on the occasions you happened to be looking at it.
   */
  applyRemoteToDoc(id: string, fn: (round: Round) => void): boolean {
    if (this.round?.id === id) {
      this.applyRemote(fn);
      return true;
    }
    const mirror = this.mirrors.find((m) => m.id === id);
    if (!mirror) return false;
    fn(mirror);
    mirror.updatedAt = Date.now();
    void saveRoundJson(mirror.id, JSON.stringify(trimPadding(mirror)));
    return true;
  }

  /**
   * Forget undo history.
   *
   * Called when a partner's change lands during a live session. Snapshots hold
   * the WHOLE round, so undoing to one taken before their edit would restore a
   * round that never contained their work and silently delete it. Dropping the
   * history costs you undo; keeping it would cost them their flow.
   */
  dropHistory(): void {
    this.resetHistory();
    this.textSessionOpen = false;
  }

  /**
   * Empty both stacks and the accounting that goes with them.
   *
   * ⚠ One place, called from everywhere history is discarded. `historyChars`
   * and the cached bank string are only correct if they are cleared with the
   * stacks - a stale total would evict real history on the next push, and a
   * stale bank reference would attach the previous round's ⌘J bank to the
   * first snapshot of the new one.
   */
  private resetHistory(): void {
    this.undoStack = [];
    this.redoStack = [];
    this.historyChars = 0;
    this.lastBankRef = null;
    this.lastBankJson = "";
  }

  /**
   * Apply a remote partner's change: no history push (their edits shouldn't
   * enter your undo stack as separate steps), still autosaves.
   */
  applyRemote(fn: (round: Round) => void): void {
    if (!this.round) return;
    this.suppressHistory = true;
    try {
      fn(this.round);
    } finally {
      this.suppressHistory = false;
    }
    this.round.updatedAt = Date.now();
    this.scheduleSave();
  }

  /**
   * Doc → flow (Alt+Z in the doc): write each line into the cursor's column,
   * starting at the cursor and skipping cells that already hold something, so
   * it never overwrites. Marks each as card/analytic, then parks the cursor on
   * the next row so the next press carries on down. One undo step. Returns how
   * many lines landed, or -1 when there's no flow cell to aim at.
   */
  linesToFlow(lines: { text: string; kind: "card" | "analytic" | null }[]): number {
    const sheet = this.activeSheet;
    const cur = this.cursor;
    if (!this.round || !sheet || !cur) return -1;
    const col = cur.col;
    let r = cur.row;
    let n = 0;
    const empty = (row: number) => {
      const c = sheet.rows[row]?.cells[col];
      return !!c && !c.text?.trim() && !c.items?.length && !c.card && !c.cmNode;
    };
    this.runBatch(() => {
      for (const line of lines) {
        while (r < sheet.rows.length && !empty(r)) r++;
        if (r >= sheet.rows.length) sheet.rows = [...sheet.rows, makeRow(this.nCols)];
        const cell = sheet.rows[r].cells[col];
        cell.text = line.text;
        if (line.kind) (cell.marks ??= {}).evidence = line.kind;
        r++;
        n++;
      }
      // Always a row to land on next, inside the same undo step.
      if (r >= sheet.rows.length) sheet.rows = [...sheet.rows, makeRow(this.nCols)];
      this.round!.updatedAt = Date.now();
    });
    // Move the flow cursor WITHOUT the cell taking focus from the doc (see
    // GridCell's focus effect). Cleared after the effects have run.
    this.holdFocus = true;
    this.cursor = { row: r, col };
    setTimeout(() => (this.holdFocus = false), 0);
    return n;
  }

  /** Run several mutations (e.g. a macro) as one undo step. */
  runBatch(fn: () => void): void {
    if (!this.round) return;
    this.textSessionOpen = false;
    this.pushHistory();
    this.suppressHistory = true;
    const hook = this.localEditHook;
    const before = hook?.before(this.round);
    try {
      fn();
    } finally {
      this.suppressHistory = false;
      this.textSessionOpen = false;
    }
    // Some batches (paste, drag-move) write cells directly, not via mutate.
    if (hook && before !== undefined && this.round) hook.after(this.round, before);
    // A batch used to rely on its inner mutations to schedule the save; some
    // callers mutate the round directly inside fn(), so schedule here too.
    this.scheduleSave();
  }

  /**
   * The ⌘J bank as a string, reusing the last one when it has not changed.
   *
   * Every bank mutator (`addCards`, `addArg`, `updateArg`, `removeArg`,
   * `clearBank`) builds a NEW array and assigns it, so an identity check is a
   * sound "did this change" test - and on the overwhelmingly common path
   * (typing in the grid, which never touches the bank) it costs one reference
   * comparison instead of serializing a megabyte.
   */
  private bankSnapshot(): string {
    const bank = this.round?.cards;
    if (bank === this.lastBankRef) return this.lastBankJson;
    this.lastBankRef = bank;
    this.lastBankJson = bank?.length ? JSON.stringify(bank) : "";
    return this.lastBankJson;
  }

  /** Serialize the round for history: trimmed, and without the bank. */
  private historySnapshot(): HistoryEntry {
    const bank = this.bankSnapshot();
    const trimmed = trimPadding(this.round!);
    // Drop `cards` for the serialize only - `trimPadding` already returns a
    // fresh shallow object, so deleting the key here cannot touch the round.
    delete (trimmed as Partial<Round>).cards;
    return { round: JSON.stringify(trimmed), bank };
  }

  /** Put a history entry back, re-attaching the bank it was taken with. */
  private restoreSnapshot(e: HistoryEntry): void {
    mark("undo"); // the whole flow redraws from the restored copy
    const round = doing("undo", () => JSON.parse(e.round) as Round);
    if (e.bank) round.cards = JSON.parse(e.bank) as ArgRef[];
    // A restored bank is a brand-new array, so the next snapshot must
    // re-serialize rather than reuse the string cached against the old one.
    this.lastBankRef = null;
    this.round = round;
  }

  /**
   * Evict the oldest steps until both stacks fit {@link HISTORY_BUDGET_CHARS}.
   *
   * Oldest-first: the step you are most likely to want back is the one you just
   * took. Redo is only trimmed once undo is down to a single step, so a long
   * undo run can still be walked forward again.
   *
   * ⚠ The budget counts the ROUND strings only. Bank strings are shared between
   * every step that did not change the bank, so charging each entry for one
   * would over-count the same megabyte hundreds of times and evict history that
   * costs nothing.
   */
  private trimHistory(): void {
    if (this.undoStack.length > HISTORY_LIMIT) {
      this.historyChars -= this.undoStack.shift()!.round.length;
    }
    while (this.historyChars > HISTORY_BUDGET_CHARS && this.undoStack.length > 1) {
      this.historyChars -= this.undoStack.shift()!.round.length;
    }
    while (this.historyChars > HISTORY_BUDGET_CHARS && this.redoStack.length > 0) {
      this.historyChars -= this.redoStack.shift()!.round.length;
    }
  }

  private pushHistory(): void {
    if (!this.round) return;
    // Blank trailing rows are regenerated on demand, so keeping them in
    // history snapshots of a scrolled-around round is pure memory cost.
    const e = doing("undo", () => this.historySnapshot());
    this.undoStack.push(e);
    this.historyChars += e.round.length;
    for (const r of this.redoStack) this.historyChars -= r.round.length;
    this.redoStack = [];
    this.trimHistory();
  }

  undo(): void {
    if (!this.round || this.undoStack.length === 0) return;
    const paper = this.paperLevel();
    const e = this.historySnapshot();
    this.redoStack.push(e);
    this.historyChars += e.round.length;
    const prev = this.undoStack.pop()!;
    this.historyChars -= prev.round.length;
    this.restoreSnapshot(prev);
    this.trimHistory();
    this.afterTimeTravel(paper);
  }

  redo(): void {
    if (!this.round || this.redoStack.length === 0) return;
    const paper = this.paperLevel();
    const e = this.historySnapshot();
    this.undoStack.push(e);
    this.historyChars += e.round.length;
    const next = this.redoStack.pop()!;
    this.historyChars -= next.round.length;
    this.restoreSnapshot(next);
    this.trimHistory();
    this.afterTimeTravel(paper);
  }

  /** How much blank paper each sheet currently has. History snapshots are
   *  stored trimmed, so this is restored afterwards - otherwise undoing while
   *  scrolled down into empty rows would shrink the sheet under you. */
  private paperLevel(): Map<string, number> {
    return new Map((this.round?.sheets ?? []).map((s) => [s.id, s.rows.length]));
  }

  /** Undo/redo swaps in a whole different round object, so the cursor and the
   *  active sheet can point at things that no longer exist - e.g. undoing an
   *  "add sheet" left activeSheetId dangling and the grid blank with no way back
   *  except clicking a tab. Re-anchor both to something real. */
  private afterTimeTravel(paper?: Map<string, number>): void {
    this.textSessionOpen = false;
    const sheets = this.round?.sheets ?? [];
    // Put back the blank paper the snapshot didn't store.
    if (paper) {
      for (const s of sheets) {
        const want = paper.get(s.id) ?? 0;
        if (want > s.rows.length) this.ensureRows(want - 1, s);
      }
    }
    if (!sheets.some((s) => s.id === this.activeSheetId)) {
      this.activeSheetId = sheets[0]?.id ?? null;
      this.selection = null;
    }
    const sheet = this.activeSheet;
    if (!sheet) {
      this.cursor = null;
    } else if (this.cursor) {
      this.cursor = {
        row: Math.min(this.cursor.row, Math.max(0, sheet.rows.length - 1)),
        col: Math.max(sheet.startCol, Math.min(this.cursor.col, this.nCols - 1)),
      };
    } else {
      // Redoing back into a sheet that undo had removed: without this the grid
      // has no cursor at all and arrow keys / marks silently do nothing.
      this.cursor = { row: 0, col: sheet.startCol };
    }
    this.scheduleSave();
  }

  /** True whenever there are edits not yet flushed to disk. */
  private dirty = false;

  private scheduleSave(): void {
    // ⚠ `updatedAt` is bumped HERE, not only in `mutate()`.
    //
    // It used to be set by `mutate()` and `applyRemote()` alone, which left
    // three paths that change real content and persist it without ever moving
    // the stamp: `runBatch()` (when the batch mutates the round directly),
    // `renameSpeech()` and `addCards()`. Two consequences, one of them latent
    // for a long time:
    //
    //  - `openPath` decides which copy is newer by comparing `updatedAt` (never
    //    mtime - see the 2026-08-24 invariants). A round whose only change was
    //    a renamed speech column looked UNCHANGED to that comparison and could
    //    lose to a staler file.
    //  - Partner sync now skips the diff for a document whose stamp has not
    //    moved, and a change that never bumps it would simply never be sent.
    //
    // Making the stamp mean "something asked to be saved" puts it at one choke
    // point instead of N call sites that have to remember.
    if (this.round) this.round.updatedAt = Date.now();
    if (this.onFirstEdit && this.round) {
      const create = this.onFirstEdit;
      this.onFirstEdit = null;
      create(this.round);
    }
    this.dirty = true;
    if (this.saveTimer) clearTimeout(this.saveTimer);
    this.saveTimer = setTimeout(() => {
      void this.saveNow();
    }, SAVE_DEBOUNCE_MS);
  }

  /** Write the current round to app-data immediately (e.g. before quitting). */
  async saveNow(): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!this.round) return;
    // Nothing has been done in this new round - don't write it anywhere.
    if (this.onFirstEdit) return;
    if (this.round.id === this.scratchId) return;
    const { id } = this.round;
    // Serialize BEFORE clearing `dirty` and before awaiting, so an edit that
    // lands mid-write re-dirties and gets its own flush.
    const r = this.round;
    const json = doing("saving", () => JSON.stringify(trimPadding(r)));
    this.dirty = false;
    await saveRoundJson(id, json);
  }

  /** Flush only if there are unsaved edits - cheap to call from a heartbeat
   *  or on window blur / hide / pagehide, so a crash or sleep can't lose work. */
  async autosaveIfDirty(): Promise<void> {
    if (this.dirty && this.round) await this.saveNow();
  }

  /** Rename a speech's column label (its short header, e.g. "NR" -> "2NR" or
   *  "Negative Rebuttal"). Templates are presets, not constraints, so this edits
   *  the round in place and persists on the normal save debounce. */
  renameSpeech(col: number, abbr: string): void {
    const sp = this.round?.template.speeches[col];
    if (!sp) return;
    const next = abbr.trim();
    if (!next || next === sp.abbr) return;
    sp.abbr = next;
    this.scheduleSave();
  }

  // ---- lookup -------------------------------------------------------------

  get activeSheet(): Sheet | null {
    return this.round?.sheets.find((s) => s.id === this.activeSheetId) ?? null;
  }

  get nCols(): number {
    return this.round?.template.speeches.length ?? 0;
  }

  // ---- sheet ops ----------------------------------------------------------

  addSheet(title: string, kind: Sheet["kind"] = "custom"): string {
    const startCol = this.round
      ? defaultStartCol(this.round.template, kind)
      : 0;
    const sheet = makeSheet(title, this.nCols, kind, startCol, settings.startRows);
    // PF contention sheets carry only their own side's columns, in debate order
    const cols = this.round ? pfContentionCols(this.round.template, kind) : null;
    if (cols) sheet.cols = cols;
    this.mutate((r) => r.sheets.push(sheet));
    this.activeSheetId = sheet.id;
    this.cursor = { row: 0, col: startCol };
    return sheet.id;
  }

  deleteSheet(sheetId: string): void {
    this.mutate((r) => {
      r.sheets = r.sheets.filter((s) => s.id !== sheetId);
    });
    if (this.activeSheetId === sheetId) {
      this.activeSheetId = this.round?.sheets[0]?.id ?? null;
    }
  }

  renameSheet(sheetId: string, title: string): void {
    this.mutate((r) => {
      const s = r.sheets.find((s) => s.id === sheetId);
      if (s) s.title = title;
    });
  }

  /** Reorder sheets (drag & drop) - the 2AC often answers in a different order than the 1NC read. */
  reorderSheet(sheetId: string, targetIndex: number): void {
    if (!this.round) return;
    const i = this.round.sheets.findIndex((s) => s.id === sheetId);
    const j = Math.max(0, Math.min(this.round.sheets.length - 1, targetIndex));
    if (i < 0 || i === j) return;
    this.mutate((r) => {
      const [s] = r.sheets.splice(i, 1);
      r.sheets.splice(j, 0, s);
    });
  }

  setSheetColor(sheetId: string, color: string | null): void {
    this.mutate((r) => {
      const s = r.sheets.find((s) => s.id === sheetId);
      if (!s) return;
      if (color) s.color = color;
      else delete s.color;
    });
  }

  // ---- grid ops -----------------------------------------------------------

  /** `underlines`: the editor's underlined ranges for this text. Omitted by a
   *  caller that only knows the text - then a changed text drops them, since
   *  old ranges would land on the wrong characters. */
  setCell(row: number, col: number, text: string, underlines?: [number, number][]): void {
    const sheet = this.activeSheet;
    if (!sheet?.rows[row]?.cells[col]) return;
    this.mutate(
      () => {
        const cell = sheet.rows[row].cells[col];
        const was = cell.text ?? "";
        if (underlines) {
          if (underlines.length) cell.underlines = underlines;
          else delete cell.underlines;
        } else if (cell.underlines && cell.text !== text) {
          delete cell.underlines;
        }
        cell.text = text;
        // A banked author only stays bold while its exact substring survives in
        // the text - edit it away and the bold signal drops with it.
        if (cell.author && !text.includes(cell.author)) delete cell.author;
        // Typing over an inserted card drops its source-type chip + stored card.
        if (!text.trim()) {
          delete cell.chip;
          delete cell.card;
        }
        // LABEL cell: the first cell of the sheet's start column names the
        // sheet, so offs auto-label as you flow the 1NC. The title tracks the
        // cell exactly - clearing the cell clears the name too.
        //
        // ⚠ Only when the cell's text CHANGED. A new page is named in the New
        // flow dialog while this cell is still empty, and the cursor lands on
        // it; Enter committing that untouched empty cell wiped the name, so
        // every page came out "(untitled)" (2026-12-14).
        if (row === 0 && col === sheet.startCol && text !== was) {
          sheet.title = text.trim();
        }
      },
      { coalesceText: true },
    );
  }

  // ---- argument bank (cards + analytics) ----------------------------------

  /** Bank arguments from an imported doc; dedupe by author+tag. Tags AND
   *  analytics are both banked - each is an argument someone made. */
  addCards(args: ArgRef[]): void {
    if (!this.round || args.length === 0) return;
    // Build a plain array and assign it back once. Pushing onto a captured
    // reference of a $state array doesn't update the proxy's length signal, so
    // the cards silently never landed in the bank - reassign instead.
    const bank = this.round.cards ? [...this.round.cards] : [];
    const key = (c: ArgRef) => (c.author ?? "") + "::" + c.tag;
    const seen = new Set(bank.map(key));
    for (const c of args) {
      if (!c.tag?.trim()) continue; // an argument needs text; author is optional
      if (seen.has(key(c))) continue;
      seen.add(key(c));
      bank.push(c);
    }
    this.round.cards = bank;
    this.scheduleSave();
  }

  /** Banked arguments matching the query by author OR argument text. Empty
   *  query returns the whole bank (so the lookup shows something immediately).
   *  Arguments whose text is already on the active sheet rank first. */
  argMatches(query: string): ArgRef[] {
    const bank = this.round?.cards ?? [];
    const q = query.trim().toLowerCase();
    const hits = q
      ? bank.filter(
          (c) =>
            (c.author ? c.author.toLowerCase().includes(q) : false) ||
            c.tag.toLowerCase().includes(q),
        )
      : bank.slice();
    if (hits.length === 0) return hits;
    // Rank once per candidate, not inside the comparator: the "already on this
    // sheet" test scans a sheet-sized string, and running it from sort() meant
    // O(n log n) of those scans on every keystroke in the lookup.
    const sheetText = (this.activeSheet?.rows ?? [])
      .flatMap((r) => r.cells.map((c) => c.text.toLowerCase()))
      .join("   ");
    return hits
      .map((c) => ({
        c,
        // 0 sorts first - arguments already on the sheet lead the list.
        rank: sheetText.includes(c.tag.toLowerCase().slice(0, 20)) ? 0 : 1,
      }))
      .sort((a, b) => a.rank - b.rank)
      // No cap. This used to .slice(0, 12), which silently hid all but the first
      // dozen of a real imported bank - an in-round dead end, since the card you
      // wanted was usually past it and no amount of scrolling could reach it.
      // The dropdown scrolls (and keeps the selection in view), so length is its
      // problem, not ours. Sort is stable, so equal-rank items keep bank order.
      .map((h) => h.c);
  }

  /**
   * Insert a banked argument into a cell.
   * - Analytic -> its text, marked as an analytic (green ink).
   * - Card, full -> "Author tag"; the author is recorded so it renders bold.
   * - Card, not full -> just the author (bold). Card ink is NOT forced; the
   *   bold author is the "this is a card" signal (keeps the speech side color).
   */
  setCellFromArg(row: number, col: number, arg: ArgRef, full: boolean, prefix = ""): void {
    const sheet = this.activeSheet;
    const cell = sheet?.rows[row]?.cells[col];
    if (!cell) return;
    this.mutate(() => {
      // Keep any text that was already in the cell when the bank opened; only
      // the transient search query is replaced by the picked card.
      const pre = prefix.trim() ? prefix.replace(/\s+$/, "") + " " : "";
      if (arg.analytic || !arg.author) {
        cell.text = pre + arg.tag;
        delete cell.author;
        if (arg.analytic) (cell.marks ??= {}).evidence = "analytic";
      } else {
        cell.text = pre + (full ? arg.author + " " + arg.tag : arg.author);
        cell.author = arg.author;
        // Symmetric with the analytic branch above: a banked argument WITH an
        // author is by definition a carded one (collectArguments only banks it
        // as a card when it has one), so mark the evidence kind here too and
        // let it show the card ink. Scoped to this cell, like every other mark.
        (cell.marks ??= {}).evidence = "card";
      }
      // Carry the full card behind the cell so "Send to Doc" / "Cell → Doc" can
      // send the real substance later. This does NOT auto-add it to the doc.
      if (arg.card) cell.card = arg.card;
      else delete cell.card;
    });
  }

  /** Fill a cell from a quick-card's flow form (a dragged/clicked quick card),
   *  building the SAME structured cell - chip + expandable items - a real card
   *  produces, rather than flat text. */
  setCellFromFlow(
    row: number,
    col: number,
    flow: { header: string; chip?: string; card?: unknown; items?: { text: string; kind: "card" | "response"; chip?: string; card?: unknown }[] },
  ): void {
    const cell = this.cellAt(row, col);
    if (!cell) return;
    this.mutate(() => {
      cell.text = flow.header ?? "";
      if (flow.chip) cell.chip = flow.chip; else delete cell.chip;
      if (flow.card) cell.card = flow.card; else delete cell.card;
      if (flow.items?.length) {
        cell.items = flow.items.map((i) => ({ id: uid(), text: i.text, kind: i.kind, chip: i.chip, card: i.card }));
        cell.expanded = false; // collapsed by default; expand with the ▸
      } else {
        delete cell.items;
        delete cell.expanded;
      }
    });
  }

  // ---- multi-item cells (a block's cards + your own responses) -------------

  private cellAt(row: number, col: number): Cell | null {
    return this.activeSheet?.rows[row]?.cells[col] ?? null;
  }

  /** Put a set of sub-items into a cell (from a block insert), collapsed by
   *  default - the cell shows the block header; expand with the ▸ to see cards. */
  setCellItems(row: number, col: number, header: string, items: CellItem[]): void {
    const cell = this.cellAt(row, col);
    if (!cell) return;
    this.mutate(() => {
      cell.text = header;
      cell.items = items;
      cell.expanded = false;
    });
  }

  /** Insert one sub-item (e.g. a typed response); returns its id. `at` is the
   *  index to insert before - omit (or pass past the end) to append. */
  addCellItem(row: number, col: number, kind: CellItem["kind"], text = "", at?: number): string {
    const cell = this.cellAt(row, col);
    if (!cell) return "";
    const id = uid();
    this.mutate(() => {
      const items = (cell.items ??= []);
      const i = at == null ? items.length : Math.max(0, Math.min(at, items.length));
      items.splice(i, 0, { id, text, kind });
      cell.expanded = true;
    });
    return id;
  }

  updateCellItem(row: number, col: number, id: string, text: string): void {
    const cell = this.cellAt(row, col);
    const item = cell?.items?.find((i) => i.id === id);
    if (!item) return;
    this.mutate(() => { item.text = text; }, { coalesceText: true });
  }

  // ---- per-item responses (answer each part of a block individually) -------
  // Stored on the item so they collapse with it. Arrays are reassigned (not
  // pushed onto a captured ref) so the $state length signal updates.

  addItemResponse(row: number, col: number, id: string): number {
    const cell = this.cellAt(row, col);
    const item = cell?.items?.find((i) => i.id === id);
    if (!item) return -1;
    const idx = item.responses?.length ?? 0;
    this.mutate(() => { item.responses = [...(item.responses ?? []), ""]; });
    return idx;
  }

  updateItemResponse(row: number, col: number, id: string, idx: number, text: string): void {
    const cell = this.cellAt(row, col);
    const item = cell?.items?.find((i) => i.id === id);
    if (!item?.responses || idx < 0 || idx >= item.responses.length) return;
    this.mutate(() => {
      item.responses = item.responses!.map((r, j) => (j === idx ? text : r));
    }, { coalesceText: true });
  }

  removeItemResponse(row: number, col: number, id: string, idx: number): void {
    const cell = this.cellAt(row, col);
    const item = cell?.items?.find((i) => i.id === id);
    if (!item?.responses) return;
    this.mutate(() => {
      const next = item.responses!.filter((_, j) => j !== idx);
      if (next.length) item.responses = next;
      else delete item.responses;
    });
  }

  // ---- per-part answer tiles ----------------------------------------------
  // A real flow cell per part of a block PER SPEECH, stored ON the part so the
  // whole chain collapses, moves and saves with it. An {@link AnswerRef}'s `col`
  // is the BLOCK's column - never the column the tile is drawn in, which is what
  // `speech` identifies.

  /**
   * Run a mutation against one part's cell in one speech, creating it if needed.
   *
   * ⚠ `ref.primary` marks the first column that answers the block, and is the
   * ONLY place a legacy `responses` list is converted. The conversion happens on
   * the first EDIT rather than on load: rewriting every old flow the moment it
   * was opened would touch files the user only meant to read.
   */
  private editAnswer(
    ref: AnswerRef,
    fn: (answer: Cell) => void,
    opts?: { coalesceText?: boolean },
  ): void {
    const cell = this.cellAt(ref.row, ref.col);
    const item = cell?.items?.find((i) => i.id === ref.item);
    if (!item) return;
    this.mutate(() => {
      const answers = (item.answers ??= {});
      if (!answers[ref.speech]) {
        const legacy = ref.primary
          ? (item.responses ?? []).map((r) => r.trim()).filter(Boolean)
          : [];
        answers[ref.speech] = { text: legacy.join(" / ") };
        if (ref.primary) delete item.responses;
      }
      fn(answers[ref.speech]);
    }, opts);
  }

  setAnswerText(ref: AnswerRef, text: string): void {
    this.editAnswer(ref, (a) => { a.text = text; }, { coalesceText: true });
  }

  /** Tag a part's answer as analytic or card; same tag again clears it. */
  toggleAnswerEvidence(ref: AnswerRef, kind: "analytic" | "card"): void {
    this.editAnswer(ref, (a) => {
      const marks = (a.marks ??= {});
      marks.evidence = marks.evidence === kind ? undefined : kind;
    });
  }

  toggleAnswerMark(ref: AnswerRef, mark: "dropped" | "starred" | "impact"): void {
    this.editAnswer(ref, (a) => {
      const marks = (a.marks ??= {});
      marks[mark] = !marks[mark];
    });
  }

  removeCellItem(row: number, col: number, id: string): void {
    const cell = this.cellAt(row, col);
    if (!cell?.items) return;
    this.mutate(() => {
      cell.items = cell.items!.filter((i) => i.id !== id);
      // Last sub-item gone → this is no longer a card block; shed the block
      // scaffolding (chip/source) so the cell reads as a plain cell again.
      if (cell.items.length === 0) {
        delete cell.items;
        delete cell.expanded;
        delete cell.chip;
        delete cell.card;
      }
    });
  }

  /** Drop the whole card block: sub-items, expand state, chip and source. The
   *  header text stays (clear it separately if you want a fully empty cell). */
  clearCellItems(row: number, col: number): void {
    const cell = this.cellAt(row, col);
    if (!cell?.items) return;
    this.mutate(() => {
      delete cell.items;
      delete cell.expanded;
      delete cell.chip;
      delete cell.card;
    });
  }

  /** Wipe an ENTIRE cell - header text, chip, card, marks, items, everything -
   *  back to a blank cell. */
  clearCell(row: number, col: number): void {
    const cell = this.cellAt(row, col);
    if (!cell) return;
    this.mutate(() => {
      cell.text = "";
      delete cell.items;
      delete cell.expanded;
      delete cell.marks;
      delete cell.ext;
      delete cell.chip;
      delete cell.card;
      delete cell.cmNode;
      delete cell.author;
      delete cell.answerNo;
    });
  }

  /** The whole argument bank, for the manager UI. */
  get bank(): ArgRef[] {
    return this.round?.cards ?? [];
  }

  /** Edit a banked argument's tag/author in place. */
  updateArg(index: number, patch: { tag?: string; author?: string }): void {
    if (!this.round?.cards?.[index]) return;
    this.mutate((round) => {
      const next = [...(round.cards ?? [])];
      const cur = { ...next[index] };
      if (patch.tag !== undefined) cur.tag = patch.tag;
      if (patch.author !== undefined) {
        const a = patch.author.trim();
        if (a) cur.author = a; else delete cur.author;
      }
      next[index] = cur;
      round.cards = next;
    });
  }

  /** Remove one banked argument. */
  removeArg(index: number): void {
    if (!this.round?.cards?.[index]) return;
    this.mutate((round) => {
      round.cards = (round.cards ?? []).filter((_, i) => i !== index);
    });
  }

  /** Manually add a banked argument (bank editing). */
  addArg(tag: string, author?: string): void {
    if (!this.round || !tag.trim()) return;
    const a = author?.trim();
    this.mutate((round) => {
      round.cards = [...(round.cards ?? []), { tag: tag.trim(), author: a || undefined }];
    });
  }

  /** Empty the whole bank. */
  clearBank(): void {
    if (!this.round) return;
    this.mutate((round) => {
      round.cards = [];
    });
  }

  /** Jump the cursor to the nearest cell WITH content above (-1) or below (+1)
   *  in the current column - Excel's ⌘/Ctrl+↑/↓ "jump to the data", for pulling
   *  context off a nearby cell without arrowing through the blank paper between.
   *  Purely a cursor move: no mutation, so it costs no undo step. No-op if there
   *  is nothing filled that way. */
  jumpToFilled(dir: 1 | -1): void {
    const sheet = this.activeSheet;
    if (!sheet || !this.cursor) return;
    const { row, col } = this.cursor;
    const filled = (r: number) => {
      const c = sheet.rows[r]?.cells[col];
      return !!(c && (c.text?.trim() || c.items?.length));
    };
    for (let r = row + dir; r >= 0 && r < sheet.rows.length; r += dir) {
      if (filled(r)) { this.cursor = { row: r, col }; return; }
    }
  }

  /** Fast-travel the cursor up/down by `n` rows (PgUp/PgDn), clamped to the
   *  sheet. Pure cursor move - no mutation, so it costs no undo step. */
  jumpRows(dir: 1 | -1, n: number): void {
    const sheet = this.activeSheet;
    if (!sheet || !this.cursor) return;
    const { row, col } = this.cursor;
    const target = Math.max(0, Math.min(row + dir * n, sheet.rows.length - 1));
    if (target !== row) this.cursor = { row: target, col };
  }

  toggleCellExpanded(row: number, col: number): void {
    const cell = this.cellAt(row, col);
    if (!cell?.items?.length) return;
    this.mutate(() => { cell.expanded = !cell.expanded; });
  }

  /**
   * Extend argument: arrow from the current cell to the same row in the next
   * speech of the same side (2AC → 1AR, 1NC → Block), cursor follows.
   */
  extendCell(row: number, col: number): void {
    const sheet = this.activeSheet;
    if (!sheet || !this.round) return;
    const speeches = this.round.template.speeches;
    const side = speeches[col]?.side;
    let target = -1;
    for (let j = col + 1; j < speeches.length; j++) {
      if (side === "neutral" || speeches[j].side === side) {
        target = j;
        break;
      }
    }
    if (target < 0) return;
    // Extending INTO a split speech lands in the lane you own rather than
    // whichever lane happens to sit leftmost - an extension is your own note,
    // so it belongs on your side of the split. Extending FROM one lane to the
    // next speech is unaffected: that target isn't a lane.
    const group = speeches[target].laneGroup;
    if (group && speeches[col].laneGroup !== group) {
      const mine = speeches.findIndex(
        (s) => s.laneGroup === group && s.lane === this.myLane,
      );
      if (mine >= 0) target = mine;
    }
    this.mutate(() => {
      const cell = sheet.rows[row]?.cells[target];
      if (cell) cell.ext = true;
    });
    this.cursor = { row, col: target };
  }

  /**
   * Answer this argument: jump to the next OPPOSING speech on the same row and
   * record that the cell you land on is a reply to the one you came from.
   *
   * The mirror image of {@link extendCell}, which walks to your own next
   * speech. The recorded link is what lets the doc export write the right
   * "AT: …" header instead of guessing from whatever sits to the left - which
   * on a split speech is your partner's lane, not yours.
   */
  replyToCell(row: number, col: number): void {
    const sheet = this.activeSheet;
    if (!sheet || !this.round) return;
    const speeches = this.round.template.speeches;
    const from = speeches[col];
    if (!from) return;
    let target = -1;
    for (let j = col + 1; j < speeches.length; j++) {
      if (from.side === "neutral" || speeches[j].side !== from.side) {
        target = j;
        break;
      }
    }
    if (target < 0) return;
    // Landing on a split speech puts you in your own lane, same as extending.
    const group = speeches[target].laneGroup;
    if (group && from.laneGroup !== group) {
      const mine = speeches.findIndex(
        (s) => s.laneGroup === group && s.lane === this.myLane,
      );
      if (mine >= 0) target = mine;
    }
    this.mutate(() => {
      const cell = sheet.rows[row]?.cells[target];
      if (cell) cell.repliesTo = from.id;
    });
    this.cursor = { row, col: target };
  }

  toggleMark(row: number, col: number, mark: "dropped" | "starred" | "impact"): void {
    const sheet = this.activeSheet;
    const cell = sheet?.rows[row]?.cells[col];
    if (!cell) return;
    this.mutate(() => {
      const marks = (cell.marks ??= {});
      marks[mark] = !marks[mark];
    });
  }

  /** Tag a cell as analytic or card; same tag again clears it. */
  toggleEvidence(row: number, col: number, kind: "analytic" | "card"): void {
    const sheet = this.activeSheet;
    const cell = sheet?.rows[row]?.cells[col];
    if (!cell) return;
    this.mutate(() => {
      const marks = (cell.marks ??= {});
      marks.evidence = marks.evidence === kind ? undefined : kind;
    });
  }

  /** Insert a blank row; `at` is the new row's index. Shifts rows below down. */
  insertRow(at: number): void {
    const sheet = this.activeSheet;
    if (!sheet) return;
    const row = makeRow(this.nCols);
    this.mutate(() => sheet.rows.splice(at, 0, row));
  }

  deleteRow(at: number): void {
    const sheet = this.activeSheet;
    if (!sheet || sheet.rows.length <= 1) return;
    this.mutate(() => sheet.rows.splice(at, 1));
    if (this.cursor && this.cursor.row >= sheet.rows.length) {
      this.cursor = { row: sheet.rows.length - 1, col: this.cursor.col };
    }
  }

  /** Grow a sheet so `row` exists - paper never runs out. */
  ensureRows(row: number, sheet = this.activeSheet): void {
    if (!sheet || row < sheet.rows.length) return;
    const missing = row - sheet.rows.length + 1;
    const nCols = this.nCols;
    // Not undoable on purpose: growing blank paper isn't an edit.
    sheet.rows.push(...Array.from({ length: missing }, () => makeRow(nCols)));
    this.scheduleSave();
  }

  // ---- range selection ----------------------------------------------------

  /** Normalized selection rectangle, or null. */
  get selRect(): { r0: number; r1: number; c0: number; c1: number } | null {
    return this.rect;
  }

  get hasMultiSelection(): boolean {
    const r = this.selRect;
    return r !== null && (r.r0 !== r.r1 || r.c0 !== r.c1);
  }

  inSelection(row: number, col: number): boolean {
    const r = this.selRect;
    return r !== null && row >= r.r0 && row <= r.r1 && col >= r.c0 && col <= r.c1;
  }

  /** Extend the selection focus (shift+arrow / drag). */
  extendSelection(dRow: number, dCol: number): void {
    const sheet = this.activeSheet;
    if (!sheet) return;
    const base = this.selection ?? {
      anchor: this.cursor ?? { row: 0, col: sheet.startCol },
      focus: this.cursor ?? { row: 0, col: sheet.startCol },
    };
    const row = Math.max(0, base.focus.row + dRow);
    const col = Math.max(
      sheet.startCol,
      Math.min(this.nCols - 1, base.focus.col + dCol),
    );
    this.ensureRows(row, sheet);
    this.selection = { anchor: base.anchor, focus: { row, col } };
  }

  /** Run a callback on every selected cell, as one undo step. */
  applyToSelection(fn: (cell: Round["sheets"][number]["rows"][number]["cells"][number]) => void): void {
    const sheet = this.activeSheet;
    const rect = this.selRect;
    if (!sheet || !rect) return;
    this.mutate(() => {
      for (let r = rect.r0; r <= Math.min(rect.r1, sheet.rows.length - 1); r++) {
        for (let c = rect.c0; c <= rect.c1; c++) {
          const cell = sheet.rows[r]?.cells[c];
          if (cell) fn(cell);
        }
      }
    });
  }

  /**
   * Apply to the answer tile you are typing in, else the multi-selection if
   * there is one, else the cursor cell.
   *
   * ⚠ The tile comes first, and ONLY when there is no range selected. A tile
   * has the caret but the grid cursor still sits on the cell around it, so
   * without this the Analytic and Card buttons would mark the whole answering
   * column's cell while you were typing inside one tile of it. Dragging out a
   * range is a deliberate act on cells and still wins.
   */
  applyToTargets(
    fn: (cell: Round["sheets"][number]["rows"][number]["cells"][number]) => void,
  ): void {
    if (this.hasMultiSelection) {
      this.applyToSelection(fn);
      return;
    }
    const tile = this.focusedAnswer;
    if (tile) {
      this.editAnswer(tile, fn);
      return;
    }
    const sheet = this.activeSheet;
    const cur = this.cursor;
    const cell = cur && sheet?.rows[cur.row]?.cells[cur.col];
    if (cell) this.mutate(() => fn(cell));
  }

  /** Clear text + marks of all selected cells (Excel Delete). */
  clearSelectedCells(): void {
    this.applyToSelection((cell) => {
      cell.text = "";
      delete cell.marks;
      delete cell.ext;
      delete cell.chip;
      delete cell.card;
      // Also drop imported block contents (cards + responses), not just the
      // flowed header text - a Delete on the selection clears the whole cell.
      delete cell.items;
      delete cell.expanded;
      delete cell.cmNode;
      delete cell.author;
      delete cell.answerNo;
    });
  }

  /**
   * Paste a 2D block of text starting at (startRow, startCol), spreading into
   * cells to the right and down like Excel. Grows rows as needed; never spills
   * past the last speech column. One undo step. Returns the block's extent.
   */
  pasteBlock(startRow: number, startCol: number, rows: string[][]): void {
    const sheet = this.activeSheet;
    if (!sheet || rows.length === 0) return;
    const nCols = this.nCols;
    this.runBatch(() => {
      rows.forEach((cols, r) => {
        const tr = startRow + r;
        this.ensureRows(tr, sheet);
        cols.forEach((text, c) => {
          const tc = startCol + c;
          if (tc >= nCols) return; // don't overflow past the last speech column
          const cell = sheet.rows[tr]?.cells[tc];
          if (cell) cell.text = text;
        });
      });
    });
    // Select the pasted block so it reads like Excel.
    const lastRow = startRow + rows.length - 1;
    const lastCol = Math.min(
      nCols - 1,
      startCol + Math.max(...rows.map((r) => r.length)) - 1,
    );
    this.selection = {
      anchor: { row: startRow, col: startCol },
      focus: { row: lastRow, col: lastCol },
    };
    this.cursor = { row: startRow, col: startCol };
  }

  /** Selected block as TSV for the clipboard. */
  selectionTsv(): string {
    const sheet = this.activeSheet;
    const rect = this.selRect;
    if (!sheet || !rect) return "";
    const lines: string[] = [];
    for (let r = rect.r0; r <= rect.r1; r++) {
      const cols: string[] = [];
      for (let c = rect.c0; c <= rect.c1; c++) {
        cols.push(sheet.rows[r]?.cells[c]?.text ?? "");
      }
      lines.push(cols.join("\t"));
    }
    return lines.join("\n");
  }

  /** Drag-move the selected block by a row/col offset (Excel drag). */
  moveSelection(dRow: number, dCol: number): void {
    const sheet = this.activeSheet;
    const rect = this.selRect;
    if (!sheet || !rect) return;
    const minCol = sheet.startCol;
    dCol = Math.max(minCol - rect.c0, Math.min(this.nCols - 1 - rect.c1, dCol));
    dRow = Math.max(-rect.r0, dRow);
    if (dRow === 0 && dCol === 0) return;
    this.runBatch(() => {
      this.ensureRows(rect.r1 + dRow, sheet);
      // Lift the block, clear the source, drop at the offset.
      const block = new Map<string, Round["sheets"][number]["rows"][number]["cells"][number]>();
      for (let r = rect.r0; r <= rect.r1; r++) {
        for (let c = rect.c0; c <= rect.c1; c++) {
          const cell = sheet.rows[r]?.cells[c];
          if (cell) {
            block.set(`${r - rect.r0}:${c - rect.c0}`, structuredClone($state.snapshot(cell)));
            // Clear the WHOLE source cell. Only text/marks/ext used to be lifted,
            // so dragging a cell that held an imported card block left the block
            // behind as a headerless orphan while the destination got bare text.
            cell.text = "";
            delete cell.marks;
            delete cell.ext;
            delete cell.items;
            delete cell.expanded;
            delete cell.chip;
            delete cell.card;
            delete cell.cmNode;
            delete cell.author;
            delete cell.answerNo;
          }
        }
      }
      for (const [key, cell] of block) {
        const [dr, dc] = key.split(":").map(Number);
        const target = sheet.rows[rect.r0 + dRow + dr]?.cells[rect.c0 + dCol + dc];
        if (target) {
          target.text = cell.text;
          if (cell.marks) {
            // Drop the custom per-cell ink so the cell takes the destination
            // column's aff/neg color. Card/analytic + dropped/star marks carry.
            delete cell.marks.color;
            target.marks = cell.marks;
          } else delete target.marks;
          if (cell.ext) target.ext = cell.ext;
          else delete target.ext;
          // Everything else the cell carries moves with it: the sub-items of an
          // imported block, its source-type chip, the stored card/CardMirror
          // node behind "Send to Doc", and the banked author that renders bold.
          if (cell.items) target.items = cell.items;
          else delete target.items;
          if (cell.expanded !== undefined) target.expanded = cell.expanded;
          else delete target.expanded;
          if (cell.chip) target.chip = cell.chip;
          else delete target.chip;
          if (cell.card) target.card = cell.card;
          else delete target.card;
          if (cell.cmNode) target.cmNode = cell.cmNode;
          else delete target.cmNode;
          if (cell.author) target.author = cell.author;
          else delete target.author;
          if (cell.answerNo) target.answerNo = cell.answerNo;
          else delete target.answerNo;
        }
      }
    });
    this.selection = {
      anchor: { row: rect.r0 + dRow, col: rect.c0 + dCol },
      focus: { row: rect.r1 + dRow, col: rect.c1 + dCol },
    };
    this.cursor = { row: rect.r0 + dRow, col: rect.c0 + dCol };
  }

  /** Move the cursor, clamped to the sheet's visible columns; grows rows on demand. */
  moveCursor(dRow: number, dCol: number): void {
    const sheet = this.activeSheet;
    if (!sheet || !this.cursor) return;
    const minCol = sheet.startCol;
    const col = Math.max(
      minCol,
      Math.min(this.nCols - 1, this.cursor.col + dCol),
    );
    const row = Math.max(0, this.cursor.row + dRow);
    this.ensureRows(row);
    this.cursor = { row, col };
    // Keyboard movement is edit-flow, not a fresh whole-cell selection.
    this.selectAll = false;
  }
}

/** True for a cell holding nothing at all - no text and no marks/items/source. */
function cellIsBlank(cell: Cell | undefined): boolean {
  if (!cell) return true;
  if ((cell.text ?? "") !== "") return false;
  return (
    !cell.items?.length &&
    !cell.marks &&
    !cell.ext &&
    !cell.chip &&
    !cell.card &&
    !cell.cmNode &&
    !cell.author
  );
}

/**
 * A shallow copy of the round with each sheet's trailing BLANK rows dropped.
 *
 * "Unlimited paper" grows a sheet every time you scroll to its bottom, and those
 * blank rows used to persist forever - so a long session left thousands of empty
 * rows in the round, in every autosave and every undo snapshot. The padding is
 * regenerated on demand by Grid's ensureRows effect, so it never needs storing.
 * Only spines are copied (no deep clone), so this is cheap enough for the hot path.
 */
function trimPadding(round: Round): Round {
  return {
    ...round,
    sheets: round.sheets.map((sheet) => {
      let n = sheet.rows.length;
      while (n > 1 && sheet.rows[n - 1].cells.every(cellIsBlank)) n--;
      return n === sheet.rows.length ? sheet : { ...sheet, rows: sheet.rows.slice(0, n) };
    }),
  };
}

/** Normalize saves from older app versions (missing fields, tree model). */
export function migrateLegacyRound(raw: Record<string, unknown>): Round {
  const round = raw as unknown as Round;
  round.judges ??= "";
  round.affTeam ??= "";
  round.negTeam ??= "";
  for (const s of round.sheets) s.startCol ??= 0;
  const legacySheets = round.sheets as unknown as Array<
    Sheet & { roots?: LegacyCell[] }
  >;
  if (!legacySheets.some((s) => s.roots)) return round;
  const nCols = round.template.speeches.length;
  round.sheets = legacySheets.map((s) => {
    if (!s.roots) return s;
    const sheet = makeSheet(s.title, nCols, s.kind, 0);
    sheet.id = s.id;
    let next = 0;
    for (const root of s.roots) {
      next = placeLegacy(sheet, root, next, nCols) + 1;
    }
    while (sheet.rows.length < INITIAL_ROWS) sheet.rows.push(makeRow(nCols));
    return sheet;
  });
  return round;
}

interface LegacyCell {
  text: string;
  column: number;
  children: LegacyCell[];
  marks?: Round["sheets"][number]["rows"][number]["cells"][number]["marks"];
}

function placeLegacy(
  sheet: Sheet,
  cell: LegacyCell,
  rowIdx: number,
  nCols: number,
): number {
  while (sheet.rows.length <= rowIdx) sheet.rows.push(makeRow(nCols));
  const col = Math.min(cell.column, nCols - 1);
  sheet.rows[rowIdx].cells[col] = { text: cell.text, marks: cell.marks };
  let last = rowIdx;
  cell.children.forEach((child, i) => {
    last = placeLegacy(sheet, child, i === 0 ? rowIdx : last + 1, nCols);
  });
  return last;
}

export const store = new RoundStore();
