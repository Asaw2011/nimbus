// Sharing a speech doc with your partner: who is sharing what, and getting the
// messages there. How two copies stay the same is sync.ts.
//
// Everything rides the partner flow's own connection as one more kind of
// broadcast ("doc"), so there is nothing new on the server and nothing stored
// on it, and a partner on an older Nimbus simply never sees it.
//
// A shared doc can be open in three places, and this passes messages between
// them: the main window, your partner's Nimbus, and a popped-out doc window.
// Only the main window has the connection, so a popped-out doc is one more
// guest, talking through it.
//
// Each person keeps their own copy, saved as their own doc, whatever happens to
// the session.

import { tick, untrack } from "svelte";
import type { Node as PMNode } from "prosemirror-model";
import { cardmirrorSchema as schema } from "$lib/cardmirror/adapter";
import { auth } from "$lib/model/auth.svelte";
import { session } from "$lib/model/session.svelte";
import { docBridge, loadDocContent, saveDocContent } from "../docBridge.svelte";
import { docFlushers, docsStore, flushDocs } from "../docs.svelte";
import { Guest, Owner, PROTO, type Msg, type Party, type PartyHooks, type ShareStamp } from "./sync";
import { docJSONText } from "../docText";
import type { RawJSON } from "$lib/model/blobs";

const CHUNK = 48_000; // same as the flow's own snapshots
const inTauri = typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;

/** About a share rather than its contents. `c` is who sent it. */
type HubMsg = { sh: string; c: string } & (
  | { k: "offer"; nm: string; who: string; p: number }
  | { k: "seen" }
  | { k: "no" }
  /** Sharing is over, for both. */
  | { k: "end" }
);
type Wire = Msg | HubMsg;
/** Popped-out window → main window, beside the shared docs' own messages. */
type Ask =
  | { ask: "state" }
  | { ask: "share"; docId: string; sh: string; e: string; nm: string; doc: unknown }
  | { ask: "stop"; docId: string }
  | { ask: "keep"; name: string; doc: unknown };
/** Main window → popped-out windows. */
interface HubState { state: true; up: boolean; who: string; info: Record<string, ShareInfo> }

export interface Offer { sh: string; name: string; who: string; tooNew: boolean }
/** What the Share button says about one doc. */
export interface ShareInfo {
  /** asking: offered, no answer yet. on: in step. waiting: they're away. */
  state: "asking" | "on" | "waiting";
  /** Their Nimbus hasn't even acknowledged the offer. */
  silent: boolean;
}

/** "sam.lee@school.org" → "Sam" */
export function firstName(email: string): string {
  const raw = (email || "").split("@")[0].split(/[._]/)[0];
  return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : "your partner";
}
const capital = (s: string) => s.charAt(0).toUpperCase() + s.slice(1);
const newId = () => crypto.randomUUID().replace(/-/g, "").slice(0, 16);

/** A saved doc, plus where it stood in the share (see sync.ts ShareStamp). The
 *  stamp sits in the same file, so the two can't disagree after a crash. */
function pack(doc: PMNode, stamp: ShareStamp): unknown {
  return { ...(doc.toJSON() as object), share: stamp };
}
function readDoc(json: unknown): PMNode {
  try { if (json) return schema.nodeFromJSON(json as never); } catch { /* start blank */ }
  return schema.topNodeType.createAndFill()!;
}
const stampOf = (json: unknown): ShareStamp | null => (json as { share?: ShareStamp } | null)?.share ?? null;

class DocShareHub {
  /** Docs being shared in THIS window, by doc id. */
  readonly parties = new Map<string, Party>();
  /** Goes up whenever `parties` changes, for effects to watch. */
  version = $state(0);
  info = $state<Record<string, ShareInfo>>({});
  offers = $state<Offer[]>([]);
  /** A line for the person, shown for a few seconds. */
  notice = $state("");
  /** A popped-out window's view of the main window's session. */
  private remote = $state({ up: false, who: "" });
  private isWindow = false;
  private started = false;
  private noticeTimer: ReturnType<typeof setTimeout> | undefined;
  private inbound = new Map<string, string[]>();
  private saves = new Map<string, ReturnType<typeof setTimeout>>();
  /** Session code each party belongs to. */
  private rooms = new Map<string, string>();
  private seen = new Set<string>();
  /** Docs on their way into their own window. */
  private leaving = new Set<string>();
  private toWindows: ((m: Wire | HubState) => void) | null = null;
  private toMain: ((m: Wire | Ask) => void) | null = null;

  /** A partner is connected, so there's someone to share with. */
  get canShare(): boolean {
    return this.isWindow ? this.remote.up : session.status === "connected";
  }
  get partner(): string {
    return this.isWindow ? this.remote.who : firstName(session.peerEmail);
  }

  private say(text: string): void {
    this.notice = capital(text);
    clearTimeout(this.noticeTimer);
    this.noticeTimer = setTimeout(() => (this.notice = ""), 7000);
  }

  // ── the main window ───────────────────────────────────────────────────────

  start(): void {
    if (this.started) return;
    this.started = true;
    session.docSink = (p) => this.fromNet(p);
    session.docLeaving = () => this.endAll();
    docFlushers.add(() => this.flushSaves());
    $effect.root(() => {
      // Up, back up, or the partner just came back.
      $effect(() => {
        if (session.status === "connected" && session.peerOnline) void tick().then(() => this.connected());
      });
      $effect(() => {
        void session.status; void session.peerOnline; void session.peerEmail;
        untrack(() => {
          if (session.status === "off" && this.offers.length) this.offers = [];
          this.refresh();
        });
      });
      // The doc list arrived, or a popped-out window was closed by its own X.
      $effect(() => {
        void docsStore.docs;
        void docBridge.poppedOutIds;
        const t = setTimeout(() => void this.resume(), 500);
        return () => clearTimeout(t);
      });
    });
    if (inTauri) void this.openToWindows();
  }

  private async openToWindows(): Promise<void> {
    const { emit, listen } = await import("@tauri-apps/api/event");
    this.toWindows = (m) => { if (docBridge.poppedOutIds.length) void emit("nimbus:doc-in", m); };
    await listen<Wire | Ask>("nimbus:doc-out", (e) => {
      const m = e.payload;
      if (!("ask" in m)) this.route(m, "win");
      else if (m.ask === "state") void emit("nimbus:doc-in", this.stateMsg());
      else if (m.ask === "share") this.share(m.docId, m.nm, readDoc(m.doc), { sh: m.sh, e: m.e });
      else if (m.ask === "stop") this.stop(m.docId);
      else docsStore.keepCopy(m.name, m.doc);
    });
  }
  private stateMsg(): HubState {
    return { state: true, up: this.canShare, who: this.partner, info: $state.snapshot(this.info) };
  }

  private connected(): void {
    for (const [id, p] of [...this.parties]) {
      if (this.rooms.get(id) !== session.code) { this.forget(id); continue; } // another session's
      p.hello();
      if (this.info[id]?.state === "asking") this.offer(p);
    }
    void this.resume();
  }

  /** Pick up docs that were being shared in this room before a restart, a
   *  change of flow, or a closed window. */
  private async resume(): Promise<void> {
    if (this.isWindow || session.status !== "connected") return;
    const due = docsStore.docs.filter((d) => d.share && !this.parties.has(d.id) && !this.leaving.has(d.id));
    if (!due.length) return;
    await flushDocs();
    for (const d of due) {
      if (d.share!.room !== session.code) { docsStore.setShare(d.id, null); continue; }
      if (docBridge.isPoppedOut(d.id) && d.share!.role === "guest") continue;
      this.adopt(d.id, await loadDocContent(d.id));
    }
  }

  /** Follow a share this doc already belongs to, from its saved content. */
  adopt(docId: string, content: unknown): void {
    const d = docsStore.docs.find((x) => x.id === docId);
    if (!d?.share || this.parties.has(docId) || session.status !== "connected" || d.share.room !== session.code) return;
    const doc = readDoc(content);
    const { sh, role, asking } = d.share;
    const p = role === "owner"
      ? new Owner(sh, newId(), doc, d.name, this.hooks(docId))
      : new Guest(sh, newId(), doc, d.name, this.hooks(docId), stampOf(content), firstName(auth.email));
    if (asking) this.info[docId] = { state: "asking", silent: false };
    this.add(docId, p);
    p.hello();
    if (asking) this.offer(p);
  }

  /** Offer a doc to your partner. `as`: a popped-out window is asking. */
  share(docId: string, name: string, doc: PMNode, as?: { sh: string; e: string }): void {
    if (this.parties.has(docId) || !this.canShare) return;
    const sh = as?.sh ?? newId();
    if (this.isWindow) {
      const e = newId();
      this.toMain?.({ ask: "share", docId, sh, e, nm: name, doc: doc.toJSON() });
      this.info[docId] = { state: "asking", silent: false };
      const p = new Guest(sh, newId(), doc, name, this.hooks(docId), { sh, e, v: 0, clean: true }, "");
      this.add(docId, p);
      p.hello();
      return;
    }
    const p = new Owner(sh, newId(), doc, name, this.hooks(docId));
    if (as) p.epoch = as.e;
    this.info[docId] = { state: "asking", silent: false };
    docsStore.setShare(docId, { sh, role: "owner", room: session.code, asking: true });
    this.add(docId, p);
    this.offer(p);
  }

  private offer(p: Party): void {
    this.toNet({ k: "offer", sh: p.sh, c: p.cid, nm: p.name, who: auth.email ? firstName(auth.email) : "", p: PROTO });
    // No sign of life: an older Nimbus doesn't know what an offer is.
    setTimeout(() => {
      for (const [id, q] of this.parties) {
        const i = this.info[id];
        if (q === p && i?.state === "asking" && !this.seen.has(p.sh)) this.info[id] = { ...i, silent: true };
      }
      this.toWindows?.(this.stateMsg());
    }, 6000);
  }

  /** Take up an offer, into the doc `docId` (which must be blank). */
  accept(o: Offer, docId: string): void {
    this.offers = this.offers.filter((x) => x.sh !== o.sh);
    docsStore.setShare(docId, { sh: o.sh, role: "guest", room: session.code });
    this.add(docId, new Guest(o.sh, newId(), readDoc(null), o.name, this.hooks(docId), null, firstName(auth.email), true));
    this.parties.get(docId)!.hello();
  }
  decline(o: Offer): void {
    this.offers = this.offers.filter((x) => x.sh !== o.sh);
    this.toNet({ k: "no", sh: o.sh, c: "" });
  }

  /** Stop sharing this doc, for both. Everyone keeps their copy. */
  stop(docId: string, quiet = false): void {
    if (this.isWindow) {
      this.parties.get(docId)?.flush();
      this.toMain?.({ ask: "stop", docId });
      this.drop(docId);
      return;
    }
    const p = this.parties.get(docId);
    const sh = p?.sh ?? docsStore.docs.find((d) => d.id === docId)?.share?.sh;
    if (!sh) return;
    p?.flush();
    this.toNet({ k: "end", sh, c: "" });
    this.toWindows?.({ k: "end", sh, c: "self" });
    this.forget(docId);
    if (!quiet) this.say("Stopped sharing. You each keep your copy.");
  }
  private endAll(): void {
    for (const id of [...this.parties.keys()]) this.stop(id, true);
    for (const d of docsStore.docs) if (d.share) this.stop(d.id, true);
  }

  /** The doc is about to open in its own window, which follows the share itself.
   *  Resolves once our last edits are safely with the other side (or saved). */
  async release(docId: string): Promise<void> {
    const p = this.parties.get(docId);
    if (!p) return;
    this.leaving.add(docId);
    setTimeout(() => this.leaving.delete(docId), 6000);
    p.flush();
    await this.settle(p);
    await this.saveNow(docId);
    if (p instanceof Guest) {
      p.leave();
      this.parties.delete(docId);
      this.version++;
    }
  }
  /** Wait a moment for the owner to number our last edits. */
  private async settle(p: Party): Promise<void> {
    for (let i = 0; i < 30 && p instanceof Guest && p.waiting; i++) await new Promise((r) => setTimeout(r, 40));
  }

  // ── a popped-out window ───────────────────────────────────────────────────

  async startWindow(docId: string, name: string, content: unknown, shared: boolean): Promise<void> {
    this.isWindow = true;
    if (!inTauri) return;
    const { emit, listen } = await import("@tauri-apps/api/event");
    this.toMain = (m) => void emit("nimbus:doc-out", m);
    await listen<Wire | HubState>("nimbus:doc-in", (e) => {
      const m = e.payload;
      if (!("state" in m)) { this.route(m, "net"); return; }
      const back = m.up && !this.remote.up;
      this.remote = { up: m.up, who: m.who };
      const mine = m.info[docId];
      if (mine && this.parties.has(docId)) this.info[docId] = mine;
      else this.refresh();
      if (back) for (const p of this.parties.values()) p.hello();
    });
    const stamp = shared ? stampOf(content) : null;
    if (stamp) {
      const p = new Guest(stamp.sh, newId(), readDoc(content), name, this.hooks(docId), stamp, "");
      this.add(docId, p);
      p.hello();
    }
    this.toMain({ ask: "state" });
  }
  /** The window is closing: last edits out first. */
  async endWindow(): Promise<void> {
    for (const p of this.parties.values()) { p.flush(); await this.settle(p); p.leave(); }
  }

  // ── both ──────────────────────────────────────────────────────────────────

  private hooks(docId: string): PartyHooks {
    return {
      send: (m) => this.route(m, "self"),
      onHeadlessChange: () => this.saveSoon(docId),
      onStatus: () => this.refresh(),
      onLost: (before) => {
        if (!before.textContent.trim()) return;
        const name = `${docsStore.docs.find((d) => d.id === docId)?.name ?? this.parties.get(docId)?.name ?? "Speech"} (your version)`;
        if (this.isWindow) this.toMain?.({ ask: "keep", name, doc: before.toJSON() });
        else docsStore.keepCopy(name, before.toJSON());
        this.say("You both changed the same spot. Your version is saved under Closed.");
      },
    };
  }

  private add(docId: string, p: Party): void {
    this.parties.set(docId, p);
    this.rooms.set(docId, session.code);
    this.version++;
    this.refresh();
  }
  private drop(docId: string): void {
    this.parties.get(docId)?.close();
    this.parties.delete(docId);
    this.rooms.delete(docId);
    delete this.info[docId];
    this.version++;
  }
  /** Not shared any more: our copy is saved as an ordinary doc. */
  private forget(docId: string): void {
    const doc = this.parties.get(docId)?.doc;
    this.drop(docId);
    docsStore.setShare(docId, null);
    if (doc) this.save(docId, doc.toJSON());
  }

  private refresh(): void {
    const up = this.canShare && (this.isWindow || session.peerOnline);
    for (const [id, p] of this.parties) {
      const here = this.info[id];
      let state: ShareInfo["state"];
      if (p instanceof Owner) {
        const joined = [...p.guests.keys()].some((g) => !p.own.has(g));
        state = joined ? (up ? "on" : "waiting") : here?.state === "asking" ? "asking" : "waiting";
        const s = docsStore.docs.find((d) => d.id === id)?.share;
        if (joined && s?.asking) docsStore.setShare(id, { sh: s.sh, role: s.role, room: s.room });
      } else {
        // In a window, "asking" is cleared by what the main window says.
        state = this.isWindow && here?.state === "asking" ? "asking" : p instanceof Guest && p.joined && up ? "on" : "waiting";
      }
      if (here?.state !== state) this.info[id] = { state, silent: false };
    }
    this.toWindows?.(this.stateMsg());
  }

  /** A message from one of the places a shared doc can be, on to the others. */
  private route(m: Wire, from: "self" | "win" | "net"): void {
    const here = [...this.parties].filter(([, p]) => p.sh === m.sh);
    const owner = here.map(([, p]) => p).find((p) => p instanceof Owner) as Owner | undefined;
    if (from === "win" && m.k === "join") owner?.own.add(m.c);
    if (this.isWindow) {
      if (from === "self") this.toMain?.(m);
    } else if (from === "self") {
      const to = "to" in m ? m.to : undefined;
      const own = !!to && !!owner?.own.has(to);
      if (!own) this.toNet(m);
      if (own || !to) this.toWindows?.(m);
    } else if (!owner || m.k === "end" || m.k === "no") {
      // With the owner here, the rest is for the owner alone, who answers all.
      if (from === "win") this.toNet(m);
      else this.toWindows?.(m);
    }
    if (from === "self") return;

    switch (m.k) {
      case "offer": {
        if (from !== "net" || this.isWindow) return;
        this.toNet({ k: "seen", sh: m.sh, c: "" });
        if (here.length) { here[0][1].hello(); return; }
        if (docsStore.docs.some((d) => d.share?.sh === m.sh)) { void this.resume(); return; }
        const o = { sh: m.sh, name: m.nm || "Speech", who: m.who || this.partner, tooNew: m.p > PROTO };
        this.offers = [...this.offers.filter((x) => x.sh !== m.sh), o];
        return;
      }
      case "seen":
        this.seen.add(m.sh);
        return;
      case "no":
      case "end": {
        this.offers = this.offers.filter((x) => x.sh !== m.sh);
        let any = false;
        for (const [id, p] of here) {
          if (m.k === "no" && !this.isWindow && !(p instanceof Owner)) continue;
          if (this.isWindow) { const doc = p.doc; this.drop(id); this.save(id, doc.toJSON()); } else this.forget(id);
          any = true;
        }
        if (!this.isWindow) {
          for (const d of docsStore.docs) if (d.share?.sh === m.sh) { docsStore.setShare(d.id, null); any = true; }
        }
        if (any && m.c !== "self") {
          this.say(m.k === "no" ? `${this.partner} didn't open the doc.` : `${this.partner} stopped sharing. Your copy stays here.`);
        }
        return;
      }
      default:
        for (const [, p] of here) p.receive(m);
    }
  }

  private toNet(m: Wire): void {
    const raw = JSON.stringify(m);
    if (raw.length <= CHUNK) { session.sendDoc({ m }); return; }
    const id = newId();
    const n = Math.ceil(raw.length / CHUNK);
    for (let i = 0; i < n; i++) session.sendDoc({ id, i, n, part: raw.slice(i * CHUNK, (i + 1) * CHUNK) });
  }
  private fromNet(p: Record<string, unknown>): void {
    if (p.m) { this.route(p.m as Wire, "net"); return; }
    const id = String(p.id ?? "");
    const n = Number(p.n ?? 0);
    const i = Number(p.i ?? -1);
    if (!id || !(n > 0 && n < 5000) || !(i >= 0 && i < n)) return;
    const parts = this.inbound.get(id) ?? new Array<string>(n).fill("");
    parts[i] = String(p.part ?? "");
    this.inbound.delete(id);
    if (parts.some((x) => !x)) {
      this.inbound.set(id, parts);
      // A piece that never comes: the sender is asked again, so drop old ones.
      if (this.inbound.size > 8) this.inbound.delete(this.inbound.keys().next().value!);
      return;
    }
    let m: Wire;
    try { m = JSON.parse(parts.join("")) as Wire; } catch (err) { console.error("[share]", err); return; }
    this.route(m, "net");
  }

  // ── content ───────────────────────────────────────────────────────────────

  /** What to save for a doc that is being shared; null = not shared. */
  packed(docId: string | null): unknown | null {
    const p = docId ? this.parties.get(docId) : undefined;
    return p ? pack(p.doc, p.stamp()) : null;
  }
  /** The same, as text to save (only changed cards re-encoded). */
  packedText(docId: string | null): RawJSON | null {
    const p = docId ? this.parties.get(docId) : undefined;
    return p ? docJSONText(p.doc, { share: p.stamp() }) : null;
  }
  /** Save a shared doc nobody is looking at (the open editor saves itself). */
  saveSoon(docId: string): void {
    if (this.isWindow) return;
    clearTimeout(this.saves.get(docId));
    this.saves.set(docId, setTimeout(() => void this.saveNow(docId), 700));
  }
  private saveNow(docId: string): Promise<void> {
    clearTimeout(this.saves.get(docId));
    this.saves.delete(docId);
    const json = this.packedText(docId);
    return json ? this.save(docId, json) : Promise.resolve();
  }
  private save(docId: string, json: unknown): Promise<void> {
    // A popped-out window saves its own doc.
    return !this.isWindow && docBridge.isPoppedOut(docId) ? Promise.resolve() : saveDocContent(docId, json);
  }
  private async flushSaves(): Promise<void> {
    await Promise.all([...this.saves.keys()].map((id) => this.saveNow(id)));
  }

  /** Add cards to a shared doc that isn't the open one; false = not shared. */
  append(docId: string, nodes: unknown[]): boolean {
    const p = this.parties.get(docId);
    if (!p) return false;
    const blocks = nodes.map((j) => schema.nodeFromJSON(j as never));
    p.edit((tr) => tr.insert(tr.doc.content.size, blocks));
    this.saveSoon(docId);
    return true;
  }
}

export const docShare = new DocShareHub();
