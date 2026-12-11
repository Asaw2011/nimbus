// Two people in one speech doc: the sync itself. No UI and no network in here,
// so it can be tested on its own (see hub.svelte.ts for both).
//
// The person who shares is the OWNER. Every edit by anyone gets a place in the
// owner's numbered list of steps, and everyone applies that list in order, so
// everyone ends up with the same doc. The other side is a GUEST: their edits
// show on their own screen at once, go to the owner, and come back with a
// number. Edits that crossed on the way are moved to where they now belong
// ("rebased"), which is what prosemirror-collab does; rebaseSteps below is that
// algorithm. The one difference: the owner rebases a late batch itself rather
// than sending it back, so two people typing at once never hold each other up.
//
// Messages may be lost, repeated or out of order (the Supabase fallback reorders
// bursts), so each carries its version: a gap is noticed and asked for again,
// and a repeat is recognised by its sequence number.
//
// ⚠ Nothing here may drop somebody's work in silence. Text that can't be placed
// any more (its card was deleted while you were offline) is handed to onLost.

import { Step, Transform, type StepMap } from "prosemirror-transform";
import { TextSelection, type EditorState, type Transaction } from "prosemirror-state";
import { Node as PMNode, type Schema } from "prosemirror-model";

/** Set on a transaction that brings in the other side's edits: "owner" or
 *  "guest" = the side APPLYING it. absorbPlugin reads it. */
export const SHARE_META = "shareRemote";

/** Raise when messages change in a way an older build can't read. */
export const PROTO = 1;

/** One step in the owner's list: the step, who made it, their number for it. */
interface Entry { j: unknown; c: string; s: number }
export interface Cur { a: number; h: number }
type Acks = Record<string, number>;

export type Msg = {
  /** which share, and the sender's id within it */
  sh: string; c: string;
  /** only for this party */
  to?: string;
} & (
  /** guest → owner: I have version `v` of run `e`; catch me up (-1 = send it all) */
  | { k: "join"; e: string; v: number; nm: string }
  /** owner → guest: the whole doc (`bad`: an edit of yours couldn't be read) */
  | { k: "snap"; e: string; v: number; /** oldest version the list goes back to */ o: number; doc: unknown; a: Acks; bad?: boolean; own?: boolean }
  /** guest → owner: my edits, made on version `v` */
  | { k: "up"; e: string; v: number; b: Entry[]; cur?: Cur }
  /** owner → everyone: the list from `v` on */
  | { k: "st"; e: string; v: number; b: Entry[]; a: Acks; z: number; cur?: Cur; own?: boolean }
  | { k: "cur"; e: string; v: number; cur: Cur }
  /** owner: fingerprint of version `v` */
  | { k: "chk"; e: string; v: number; f: number }
  /** owner: I'm here, at `v` */
  | { k: "hi"; e: string; v: number; nm: string }
  | { k: "bye" }
);
type Body<T> = T extends unknown ? Omit<T, "sh" | "c"> : never;
export type MsgBody = Body<Msg>;

/** The open editor, when there is one. */
export interface Target {
  state(): EditorState | null | undefined;
  /** Apply it and report back through local(), the same as any other edit. */
  dispatch(tr: Transaction): void;
  /** Draw the other person's cursor, in this doc's positions (null = gone). */
  cursor?(who: string, cur: Cur | null): void;
}

export interface PartyHooks {
  send(m: Msg): void;
  /** The doc changed with no editor open to notice: save it. */
  onHeadlessChange?(): void;
  onStatus?(): void;
  /** Work that could not be placed. `before` is the doc as it was. */
  onLost?(before: PMNode): void;
}

/** What is saved beside the doc, so reopening it can catch up, not start over. */
export interface ShareStamp { sh: string; e: string; v: number; clean: boolean }

/** Left out of prosemirror-transform's types; prosemirror-collab uses it too. */
type Mirrored = Transform["mapping"] & { setMirror(n: number, m: number): void };

interface Pending { step: Step; inverted: Step; s: number }

const SEND_EVERY = 45;
const RESEND_AFTER = 2500;
/** The owner says where the list is this often, so a lost last edit is noticed. */
const BEAT = 8000;
const DOCS_KEPT = 400;
const LOG_KEPT = 6000;

/** Take `steps` off, apply `over`, and put them back where they now belong.
 *  Those numbered `settled` or lower stay off: `over` has the owner's version. */
function rebaseSteps(steps: readonly Pending[], over: readonly Step[], tr: Transform, settled = 0): Pending[] {
  const base = tr.steps.length; // the owner's transform starts with these very steps
  for (let i = steps.length - 1; i >= 0; i--) tr.step(steps[i].inverted);
  for (const o of over) tr.step(o);
  const out: Pending[] = [];
  for (let i = 0, from = base + steps.length; i < steps.length; i++) {
    const mapped = steps[i].s <= settled ? null : steps[i].step.map(tr.mapping.slice(from));
    from--;
    if (mapped && fits(tr, mapped)) {
      (tr.mapping as Mirrored).setMirror(from, tr.steps.length - 1);
      out.push({ step: mapped, inverted: mapped.invert(tr.docs[tr.docs.length - 1]), s: steps[i].s });
    }
  }
  return out;
}

function fits(tr: Transform, step: Step): boolean {
  try { return !tr.maybeStep(step).failed; } catch { return false; } // points past the end
}

/** The change that turns `a` into `b`, touching only the part that differs. */
export function diffSteps(a: PMNode, b: PMNode): Step[] {
  const start = a.content.findDiffStart(b.content);
  if (start == null) return [];
  let { a: endA, b: endB } = a.content.findDiffEnd(b.content)!;
  const overlap = start - Math.min(endA, endB);
  if (overlap > 0) { endA += overlap; endB += overlap; }
  const tr = new Transform(a);
  try {
    tr.replace(start, endA, b.slice(start, endB));
    if (tr.doc.eq(b)) return tr.steps;
  } catch { /* an awkward cut: replace the lot */ }
  return new Transform(a).replaceWith(0, a.content.size, b.content).steps;
}

/** Characters of text a step puts in. */
function textIn(step: Step): number {
  const slice = (step as unknown as { slice?: { content: { textBetween(a: number, b: number): string; size: number } } }).slice;
  return slice ? slice.content.textBetween(0, slice.content.size).trim().length : 0;
}

// ── fingerprint ─────────────────────────────────────────────────────────────
// Nodes never change in place, so each one's is worked out once and kept.
const prints = new WeakMap<PMNode, number>();
function mix(h: number, s: string): number {
  for (let i = 0; i < s.length; i++) h = Math.imul(h ^ s.charCodeAt(i), 16777619);
  return h >>> 0;
}
export function fingerprint(node: PMNode): number {
  const known = prints.get(node);
  if (known !== undefined) return known;
  let h = mix(2166136261, node.type.name + JSON.stringify(node.attrs));
  for (const m of node.marks) h = mix(h, m.type.name + JSON.stringify(m.attrs));
  if (node.isText) h = mix(h, node.text ?? "");
  node.forEach((c) => { h = Math.imul(h ^ fingerprint(c), 16777619) >>> 0; });
  prints.set(node, h);
  return h;
}

function clampSel(doc: PMNode, p: number): number {
  return Math.max(0, Math.min(p, doc.content.size));
}

// ── shared by both sides ────────────────────────────────────────────────────

export abstract class Party {
  abstract readonly role: "owner" | "guest";
  readonly schema: Schema;
  epoch = "";
  version = 0;
  closed = false;
  /** Everyone else's cursor, kept so an editor opened later can show them. */
  readonly cursors = new Map<string, Cur>();
  protected target: Target | null = null;
  protected myCur: Cur | null = null;
  protected curDirty = false;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private lastOut = 0;

  constructor(readonly sh: string, readonly cid: string, public doc: PMNode, public name: string, protected hooks: PartyHooks) {
    this.schema = doc.type.schema;
  }

  attach(t: Target): void {
    this.target = t;
    for (const [who, c] of this.cursors) t.cursor?.(who, c);
  }
  detach(t: Target): void {
    if (this.target === t) this.target = null;
  }

  abstract receive(m: Msg): void;
  /** The connection is back (or just came up). */
  abstract hello(): void;
  abstract stamp(): ShareStamp;
  protected abstract recordLocal(step: Step, before: PMNode, after: PMNode): void;
  protected abstract flushNow(): void;

  protected post(body: MsgBody): void {
    if (!this.closed) this.hooks.send({ ...body, sh: this.sh, c: this.cid } as Msg);
  }

  /** Every edit the editor makes comes through here, ours and theirs. */
  local(trs: readonly Transaction[], doc: PMNode): void {
    let any = false;
    for (const t of trs) {
      if (!t.docChanged || t.getMeta(SHARE_META)) continue;
      t.steps.forEach((s, i) => this.recordLocal(s, t.docs[i], t.docs[i + 1] ?? t.doc));
      any = true;
    }
    this.doc = doc;
    if (any) this.queue();
  }

  /** An edit from outside an editor (a card sent to a doc that isn't showing). */
  edit(fn: (tr: Transform) => void): void {
    const st = this.target?.state();
    if (st) {
      const tr = st.tr;
      fn(tr);
      if (tr.docChanged) this.target!.dispatch(tr);
      return;
    }
    const tr = new Transform(this.doc);
    fn(tr);
    if (!tr.steps.length) return;
    tr.steps.forEach((s, i) => this.recordLocal(s, tr.docs[i], tr.docs[i + 1] ?? tr.doc));
    this.doc = tr.doc;
    this.queue();
    this.hooks.onHeadlessChange?.();
  }

  /** `carried`: their edit moved it, not you, so there's nothing to tell them. */
  setCursor(a: number, h: number, carried = false): void {
    if (this.myCur?.a === a && this.myCur.h === h) return;
    this.myCur = { a, h };
    if (carried) return;
    this.curDirty = true;
    this.queue();
  }

  /** Send soon: at once if we've been quiet, else on the next beat. */
  protected queue(): void {
    if (this.timer || this.closed) return;
    const wait = Math.max(0, this.lastOut + SEND_EVERY - Date.now());
    this.timer = setTimeout(() => { this.timer = null; this.flush(); }, wait);
  }
  flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    if (this.closed) return;
    this.lastOut = Date.now();
    this.flushNow();
  }

  /** A transform to build their edits on: the editor's own, or a bare one. */
  protected begin(): { tr: Transform; state: EditorState | null } {
    const state = this.target?.state() ?? null;
    return state ? { tr: state.tr, state } : { tr: new Transform(this.doc), state: null };
  }
  protected commit(tr: Transform, state: EditorState | null, rebased: number): void {
    if (!tr.steps.length) return;
    if (!state) {
      this.doc = tr.doc;
      this.hooks.onHeadlessChange?.();
      return;
    }
    const t = tr as Transaction;
    const sel = state.selection;
    // Them typing right where your cursor is must not carry it along.
    if (sel instanceof TextSelection) {
      const at = (p: number) => t.doc.resolve(clampSel(t.doc, t.mapping.map(p, -1)));
      t.setSelection(TextSelection.between(at(sel.anchor), at(sel.head), 1));
    }
    // Ctrl+B with nothing selected, then they type: your bold still holds.
    if (state.storedMarks) t.setStoredMarks(state.storedMarks);
    if (this.role === "guest") t.setMeta("rebased", rebased);
    t.setMeta("addToHistory", false);
    t.setMeta(SHARE_META, this.role);
    this.target!.dispatch(t);
  }

  protected showCursor(who: string, cur: Cur | null): void {
    if (cur) this.cursors.set(who, cur);
    else this.cursors.delete(who);
    this.target?.cursor?.(who, cur);
  }

  /** Close this end and say so, with the last edits out first. */
  leave(): void {
    this.flush();
    this.post({ k: "bye" });
    this.close();
  }
  close(): void {
    if (this.closed) return;
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    for (const who of [...this.cursors.keys()]) this.showCursor(who, null);
    this.closed = true;
    this.target = null;
  }
}

// ── owner ───────────────────────────────────────────────────────────────────

export class Owner extends Party {
  readonly role = "owner" as const;
  /** Guests who have joined: id → name. */
  readonly guests = new Map<string, string>();
  /** The guests that are our own popped-out window, not another person. */
  readonly own = new Set<string>();
  private log: Entry[] = [];
  private steps: Step[] = [];
  /** Version of log[0]. */
  private logFrom = 0;
  private docs = new Map<number, PMNode>();
  private acks: Acks = {};
  private sent = 0;
  private mySeq = 0;
  private acksDirty = false;
  private chkTimer: ReturnType<typeof setTimeout> | null = null;
  private beat = setInterval(() => { if (this.guests.size) this.hello(); }, BEAT);

  constructor(sh: string, cid: string, doc: PMNode, name: string, hooks: PartyHooks) {
    super(sh, cid, doc, name, hooks);
    this.epoch = cid;
    this.docs.set(0, doc);
  }

  private push(step: Step, after: PMNode, c: string, s: number): void {
    this.log.push({ j: step.toJSON(), c, s });
    this.steps.push(step);
    this.version++;
    this.docs.set(this.version, after);
    this.docs.delete(this.version - DOCS_KEPT);
    if (this.log.length > LOG_KEPT) {
      const cut = this.log.length - LOG_KEPT / 2;
      this.log.splice(0, cut);
      this.steps.splice(0, cut);
      this.logFrom += cut;
    }
  }

  protected recordLocal(step: Step, _before: PMNode, after: PMNode): void {
    this.push(step, after, this.cid, ++this.mySeq);
  }

  private since(v: number): Body<Extract<Msg, { k: "st" }>> {
    return {
      k: "st", e: this.epoch, v, b: this.log.slice(v - this.logFrom), a: { ...this.acks },
      z: this.doc.content.size, ...(this.myCur ? { cur: this.myCur } : {}),
    };
  }

  protected flushNow(): void {
    const news = this.version > this.sent || this.acksDirty;
    if (news && this.guests.size) this.post(this.since(Math.max(this.sent, this.logFrom)));
    else if (this.curDirty && this.myCur && this.guests.size) {
      this.post({ k: "cur", e: this.epoch, v: this.version, cur: this.myCur });
    }
    this.curDirty = false;
    this.acksDirty = false;
    this.sent = this.version;
    if (news) {
      if (this.chkTimer) clearTimeout(this.chkTimer);
      this.chkTimer = setTimeout(() => {
        this.chkTimer = null;
        if (this.guests.size) this.post({ k: "chk", e: this.epoch, v: this.version, f: fingerprint(this.doc) });
      }, 3000);
    }
  }

  hello(): void {
    this.post({ k: "hi", e: this.epoch, v: this.version, nm: this.name });
  }

  /** Our own window's cursor is ours; anyone else's is drawn, there too. */
  private guestCursor(c: string, cur: Cur): void {
    if (this.own.has(c)) { this.setCursor(cur.a, cur.h); return; }
    this.showCursor(c, cur);
    for (const to of this.own) this.post({ k: "cur", to, e: this.epoch, v: this.version, cur });
  }

  private catchUp(c: string, e: string, v: number, bad = false): void {
    const own = this.own.has(c) ? { own: true } : {};
    if (!bad && e === this.epoch && v >= this.logFrom && v <= this.version) {
      this.post({ ...this.since(v), to: c, ...own });
      return;
    }
    this.post({ k: "snap", to: c, e: this.epoch, v: this.version, o: this.logFrom, doc: this.doc.toJSON(), a: { ...this.acks }, ...(bad ? { bad } : {}), ...own });
  }

  receive(m: Msg): void {
    if (this.closed || m.c === this.cid) return;
    switch (m.k) {
      case "join":
        this.flush(); // so the list and what was sent agree from here on
        this.guests.set(m.c, m.nm);
        this.catchUp(m.c, m.e, m.v);
        this.hooks.onStatus?.();
        return;
      case "bye":
        this.guests.delete(m.c);
        this.own.delete(m.c);
        this.showCursor(m.c, null);
        this.hooks.onStatus?.();
        return;
      case "cur": {
        if (m.e !== this.epoch || m.v < this.logFrom || m.v > this.version) return;
        const maps = this.steps.slice(m.v - this.logFrom).map((s) => s.getMap());
        this.guestCursor(m.c, mapCur(m.cur, maps));
        return;
      }
      case "up":
        this.take(m);
        return;
    }
  }

  private take(m: Extract<Msg, { k: "up" }>): void {
    if (!this.guests.has(m.c)) { // we restarted the list or they timed out
      this.guests.set(m.c, "");
      this.hooks.onStatus?.();
    }
    const seen = this.acks[m.c] ?? 0;
    const base = m.e === this.epoch ? this.docs.get(m.v) : undefined;
    // Already have it, or too far back to place: they catch up and resend.
    if (!base || !m.b.length || m.b[0].s <= seen) { this.catchUp(m.c, m.e, m.v); return; }

    const tr0 = new Transform(base);
    let mine: Pending[];
    try {
      mine = m.b.map((en) => {
        const step = Step.fromJSON(this.schema, en.j as never);
        const inverted = step.invert(tr0.doc);
        tr0.step(step);
        return { step, inverted, s: en.s };
      });
      const over = this.steps.slice(m.v - this.logFrom);
      if (over.length) mine = rebaseSteps(mine, over, tr0);
    } catch (err) {
      console.warn("[share] a partner's edit didn't fit; resending the doc", err);
      this.acks[m.c] = m.b[m.b.length - 1].s; // never try these again
      this.catchUp(m.c, "", -1, true);
      return;
    }
    const { tr, state } = this.begin();
    for (const p of mine) {
      tr.step(p.step);
      this.push(p.step, tr.doc, m.c, p.s);
    }
    this.acks[m.c] = m.b[m.b.length - 1].s;
    this.acksDirty = true;
    this.commit(tr, state, 0); // may add tidy-ups of its own (absorbPlugin)
    this.flush(); // they're waiting on this one
    if (m.cur) {
      const maps = tr0.mapping.slice(m.b.length);
      const doc = this.doc;
      this.guestCursor(m.c, { a: clampSel(doc, maps.map(m.cur.a)), h: clampSel(doc, maps.map(m.cur.h)) });
    }
  }

  stamp(): ShareStamp {
    return { sh: this.sh, e: this.epoch, v: this.version, clean: true };
  }

  close(): void {
    if (this.chkTimer) clearTimeout(this.chkTimer);
    clearInterval(this.beat);
    super.close();
  }
}

function mapCur(cur: Cur, maps: readonly StepMap[]): Cur {
  let { a, h } = cur;
  for (const m of maps) { a = m.map(a); h = m.map(h); }
  return { a, h };
}

// ── guest ───────────────────────────────────────────────────────────────────

export class Guest extends Party {
  readonly role = "guest" as const;
  /** We have the owner's doc and are following along. */
  joined = false;
  /** Edits the owner hasn't numbered yet. */
  private mine: Pending[] = [];
  private seq = 0;
  private inflight = 0;
  private inflightAt = 0;
  private resend: ReturnType<typeof setTimeout> | null = null;
  private ask: ReturnType<typeof setTimeout> | null = null;
  private early: Extract<Msg, { k: "st" }>[] = [];
  private maps: StepMap[] = [];
  private ownerCur: { v: number; cur: Cur } | null = null;
  private ownerId = "";
  /** We're the owner's own popped-out window: their cursor is ours, and the
   *  partner's is passed on to us. */
  private mirror = false;
  private forced = 0;

  /** `stamp`: what was saved with `doc`; null = it never belonged to the share.
   *  `blank`: nothing in it worth keeping. */
  constructor(sh: string, cid: string, doc: PMNode, name: string, hooks: PartyHooks, stamp: ShareStamp | null, private me: string, blank = false) {
    super(sh, cid, doc, name, hooks);
    this.unsure = !blank && !(stamp?.clean && stamp.sh === sh);
    if (stamp?.clean && stamp.sh === sh) { this.epoch = stamp.e; this.version = stamp.v; }
    else this.version = -1;
  }
  /** Our copy may hold edits nobody else has: keep it if theirs differs. */
  private unsure: boolean;

  get waiting(): number { return this.mine.length; }
  /** Still empty, waiting for the owner's doc: nothing to type into yet. */
  get blank(): boolean { return this.version < 0 && !this.unsure; }

  protected recordLocal(step: Step, before: PMNode): void {
    this.mine.push({ step, inverted: step.invert(before), s: ++this.seq });
  }

  hello(): void {
    this.inflight = 0;
    this.post({ k: "join", e: this.epoch, v: this.version, nm: this.me });
    if (this.resend) clearTimeout(this.resend);
    this.resend = setTimeout(() => {
      this.resend = null;
      if (!this.joined) this.hello();
      else if (this.mine.length) { this.inflight = 0; this.flush(); }
    }, this.joined ? 4000 : 1500);
  }

  /** Something doesn't add up: get the whole doc again. Our unsent edits stay. */
  private startOver(why: string): void {
    console.warn("[share] resync:", why);
    this.joined = false;
    this.early = [];
    this.epoch = "";
    this.version = -1;
    // A whole doc each time, so ease off if it keeps happening.
    const wait = Math.min(20_000, this.forced++ * 1500);
    if (this.resend) clearTimeout(this.resend);
    this.resend = null;
    if (!wait) this.hello();
    else this.resend = setTimeout(() => { this.resend = null; this.hello(); }, wait);
  }

  protected flushNow(): void {
    if (!this.joined) return;
    if (this.mine.length && !this.inflight) {
      this.inflight = this.mine[this.mine.length - 1].s;
      this.inflightAt = Date.now();
      this.post({
        k: "up", e: this.epoch, v: this.version,
        b: this.mine.map((p) => ({ j: p.step.toJSON(), c: this.cid, s: p.s })),
        ...(this.myCur ? { cur: this.myCur } : {}),
      });
      this.curDirty = false;
      this.watch();
    } else if (this.curDirty && this.myCur && !this.mine.length) {
      this.post({ k: "cur", e: this.epoch, v: this.version, cur: this.myCur });
      this.curDirty = false;
    }
  }

  /** No answer (a lost message): send the batch again. Same numbers, so the
   *  owner can tell if the first one did arrive. */
  private watch(): void {
    if (this.resend) clearTimeout(this.resend);
    this.resend = setTimeout(() => {
      this.resend = null;
      if (!this.inflight || this.closed) return;
      if (Date.now() - this.inflightAt < RESEND_AFTER - 50) { this.watch(); return; }
      this.inflight = 0;
      this.flush();
    }, RESEND_AFTER);
  }

  receive(m: Msg): void {
    if (this.closed || m.c === this.cid || (m.to && m.to !== this.cid)) return;
    if (m.to && (m.k === "st" || m.k === "snap")) this.mirror = !!m.own;
    switch (m.k) {
      case "hi":
        this.ownerId = m.c;
        this.name = m.nm || this.name;
        if (!this.joined || m.e !== this.epoch || m.v > this.version) this.hello();
        return;
      case "snap":
        this.ownerId = m.c;
        // Already following along (it answers an earlier ask): the steps
        // themselves are better, as a whole doc can't say who typed what.
        if (this.joined && m.e === this.epoch && this.version >= m.o && !m.bad) {
          if (m.v > this.version) this.hello();
          return;
        }
        this.adopt(m);
        return;
      case "st":
        this.ownerId = m.c;
        if (m.e !== this.epoch) return;
        this.follow(m);
        return;
      case "cur":
        if (m.c === this.ownerId && m.e === this.epoch && this.mirror === !!m.to) { this.ownerCur = { v: m.v, cur: m.cur }; this.placeOwner(); }
        return;
      case "chk":
        if (this.joined && m.e === this.epoch && m.v === this.version && !this.mine.length && m.f !== fingerprint(this.doc)) {
          this.startOver("fingerprints differ");
        }
        return;
      case "bye":
        if (m.c === this.ownerId) { this.showCursor(m.c, null); this.joined = false; this.hooks.onStatus?.(); }
        return;
    }
  }

  private placeOwner(): void {
    const oc = this.ownerCur;
    if (!oc || oc.v > this.version) return; // ahead of us: waits for its steps
    const back = this.version - oc.v;
    if (back > this.maps.length) return;
    const cur = mapCur(oc.cur, [...this.maps.slice(this.maps.length - back), ...this.mine.map((p) => p.step.getMap())]);
    this.showCursor(this.ownerId, { a: clampSel(this.doc, cur.a), h: clampSel(this.doc, cur.h) });
  }

  /** Bring in the owner's steps, moving our unsent edits over them. `settled`:
   *  the owner has dealt with our edits up to this number (what they made of them
   *  is in `over`). `placed`: text of ours that `over` holds. */
  private applyTheirs(over: readonly Step[], copyIfTextGoes = false, settled = 0, placed = 0): void {
    if (!over.length && !settled) return;
    const before = this.doc;
    const held = this.mine;
    const { tr, state } = this.begin();
    const next = rebaseSteps(held, over, tr, settled);
    // ⚠ Set first: dispatching runs local(), and an edit made there goes on top.
    this.mine = next;
    for (const o of over) this.maps.push(o.getMap());
    if (this.maps.length > 600) this.maps.splice(0, this.maps.length - 300);
    const kept = new Set(next.map((p) => p.s));
    const lost = held.reduce((n, p) => (kept.has(p.s) ? n : n + textIn(p.step)), 0);
    this.commit(tr, state, held.length);
    if (lost - placed > 12 || copyIfTextGoes) this.hooks.onLost?.(before);
  }

  private adopt(m: Extract<Msg, { k: "snap" }>): void {
    let theirs: PMNode;
    try {
      theirs = PMNode.fromJSON(this.schema, m.doc as never);
      theirs.check();
    } catch (err) {
      console.error("[share] couldn't read the shared doc", err);
      return;
    }
    // Ours that the owner already has are in there.
    const ack = m.a[this.cid] ?? 0;
    while (this.mine.length && this.mine[0].s <= ack) this.mine.shift();
    const base = new Transform(this.doc);
    for (let i = this.mine.length - 1; i >= 0; i--) base.step(this.mine[i].inverted);
    const over = diffSteps(base.doc, theirs);
    // A restarted owner can be a moment behind what we last saw from them.
    const restarted = !!this.epoch && this.epoch !== m.e;
    const textGoes = !!m.bad || over.length > 0 && (this.unsure || (restarted && over.some((s) => cutsText(s, base.doc))));
    this.epoch = m.e;
    this.inflight = 0;
    this.version = m.v; // first: the editor unlocks on it (see blank)
    this.applyTheirs(over, textGoes);
    this.maps = [];
    this.unsure = false;
    this.ready();
  }

  private follow(m: Extract<Msg, { k: "st" }>): void {
    if (m.v > this.version) {
      this.early.push(m);
      if (!this.ask) {
        this.ask = setTimeout(() => {
          this.ask = null;
          if (this.early.length) { this.early = []; this.hello(); }
        }, 250);
      }
      return;
    }
    const skip = this.version - m.v;
    if (skip <= m.b.length) {
      const ack = m.a[this.cid] ?? 0;
      try {
        this.walk(m.b.slice(skip), ack);
      } catch (err) {
        console.warn(err);
        this.startOver("a step didn't apply");
        return;
      }
      this.version = m.v + m.b.length;
      if (ack >= this.inflight) this.inflight = 0;
      if (!this.mine.length && this.doc.content.size !== m.z) { this.startOver("sizes differ"); return; }
      if (m.cur && !this.mirror) this.ownerCur = { v: this.version, cur: m.cur };
    }
    if (m.to) this.inflight = 0; // an answer to us: whatever we sent before is settled
    this.ready();
  }

  /** Go through new entries in order. Ours normally sit exactly where we already
   *  show them, so confirming one changes nothing on screen. */
  private walk(todo: readonly Entry[], ack: number): void {
    let run: Step[] = [];
    const land = () => { const r = run; run = []; this.applyTheirs(r); };
    for (let i = 0; i < todo.length; i++) {
      const en = todo[i];
      if (en.c !== this.cid) {
        run.push(Step.fromJSON(this.schema, en.j as never));
        continue;
      }
      land();
      const own = this.mine[0];
      if (own && own.s === en.s && JSON.stringify(own.step.toJSON()) === JSON.stringify(en.j)) {
        this.mine.shift();
        this.maps.push(own.step.getMap());
        continue;
      }
      // The owner placed ours somewhere else (a close collision). Theirs counts.
      const rest = todo.slice(i);
      const steps = rest.map((e) => Step.fromJSON(this.schema, e.j as never));
      const placed = rest.reduce((n, e, k) => (e.c === this.cid ? n + textIn(steps[k]) : n), 0);
      this.applyTheirs(steps, false, ack, placed);
      return;
    }
    land();
    // Had nowhere to go on the owner's side: it goes here too.
    if (this.mine.length && this.mine[0].s <= ack) this.applyTheirs([], false, ack);
  }

  private ready(): void {
    const was = this.joined;
    this.joined = true;
    if (!this.inflight && this.resend) { clearTimeout(this.resend); this.resend = null; }
    this.unsure = false;
    this.placeOwner();
    const next = this.early.filter((e) => e.v <= this.version);
    if (next.length) {
      this.early = this.early.filter((e) => e.v > this.version);
      for (const e of next) if (e.e === this.epoch) this.follow(e);
    }
    if (!was) this.hooks.onStatus?.();
    if (this.mine.length && !this.inflight) this.flush();
  }

  stamp(): ShareStamp {
    return { sh: this.sh, e: this.epoch, v: this.version, clean: this.version >= 0 && !this.mine.length };
  }

  close(): void {
    if (this.resend) clearTimeout(this.resend);
    if (this.ask) clearTimeout(this.ask);
    super.close();
  }
}

/** Does this step delete any text from `doc`? */
function cutsText(step: Step, doc: PMNode): boolean {
  let cut = false;
  step.getMap().forEach((from, to) => {
    if (to > from && doc.textBetween(Math.max(0, from), Math.min(to, doc.content.size), " ").trim()) cut = true;
  });
  return cut;
}
