// Read-mode plugin (CardMirror's approach). While it is on the doc is also
// LOCKED: at the podium a stray key or palm must not change your cards. Only
// transactions marked allowInRead() get through - cards you send in on purpose,
// and the "Marked 7:32" reading marker.
// When on, every run inside a card
// body / cite paragraph that has NO "read" marker - highlight (spoken),
// underline (the cut), emphasis, or cite - is decorated hidden. What's left is
// exactly the read-aloud text, flowing inline. Robust regardless of font size.

import { Plugin, PluginKey, type EditorState, type Transaction } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import type { Node as PMNode } from "prosemirror-model";
import { isRed } from "./cardTools";
import { changedRange } from "$lib/cardmirror/editor/transaction-utils";

export const readModeKey = new PluginKey<ReadState>("readMode");

interface ReadState {
  on: boolean;
  decos: DecorationSet;
  /** Top-level nodes already done. Nodes never change in place, so an edited
   *  card is a new node and gets done again. */
  done: WeakSet<PMNode>;
}

/** Cards on each side of the screen that are done ahead of time, so they're
 *  ready before you scroll to them. */
const AHEAD = 30;

const ALLOW = "readModeAllow";
/** Let this edit through while read mode has the doc locked. */
export function allowInRead(tr: Transaction): Transaction {
  return tr.setMeta(ALLOW, true);
}

export const isReading = (state: EditorState) => !!readModeKey.getState(state)?.on;

// Marks that mean "this text is read aloud". Read mode shows ONLY the
// highlighted (spoken) text - not underlined-only or emphasized-only runs.
// The cite line (cite_mark) stays so you can read the source.
const READ_MARKS = new Set(["highlight", "cite_mark"]);
// Only hide runs inside these evidence containers (never headings).
const BODY_NODES = new Set(["card_body", "cite_paragraph"]);

function spaceWidget(): HTMLElement {
  const s = document.createElement("span");
  s.textContent = " ";
  s.className = "pmd-rm-sep";
  return s;
}

/** Do the top-level nodes [a, b) that aren't done yet. Turning read mode on in
 *  a 5-million-character file used to do every card at once (~0.8 s); now it
 *  does the ones around you and the rest as you scroll to them. */
function extend(doc: PMNode, decos: DecorationSet, done: WeakSet<PMNode>, a: number, b: number): DecorationSet {
  a = Math.max(0, a);
  b = Math.min(doc.childCount, b);
  const add: Decoration[] = [];
  let pos = 0;
  for (let i = 0; i < a; i++) pos += doc.child(i).nodeSize;
  for (let i = a; i < b; i++) {
    const n = doc.child(i);
    if (!done.has(n)) {
      done.add(n);
      // The one-space gap rule carries across bodies: a card starts "after a
      // gap" exactly when some body comes before it.
      let gap = false;
      for (let k = i - 1; k >= 0 && !gap; k--) if (hasBody(doc.child(k))) gap = true;
      add.push(...decosIn(doc, pos, pos + n.nodeSize, gap));
    }
    pos += n.nodeSize;
  }
  return add.length ? decos.add(doc, add) : decos;
}

/** Does this node hold an evidence body anywhere inside it? */
function hasBody(n: PMNode): boolean {
  if (BODY_NODES.has(n.type.name)) return true;
  if (n.isTextblock || n.isLeaf) return false;
  let found = false;
  n.forEach((c) => { if (!found && hasBody(c)) found = true; });
  return found;
}

/** After an edit while reading (a marker, a card sent in): redo only the cards
 *  the edit touched, not the whole doc - on a huge file that was a half-second
 *  freeze at the podium every time you pressed Space. */
function patchDecos(prev: DecorationSet, tr: Transaction, done: WeakSet<PMNode>): DecorationSet {
  const doc = tr.doc;
  const changed = changedRange([tr]);
  let decos = prev.map(tr.mapping, doc);
  if (!changed) return decos;
  const a = doc.resolve(Math.max(0, Math.min(changed.from, doc.content.size)));
  const b = doc.resolve(Math.max(0, Math.min(changed.to, doc.content.size)));
  const ia = a.index(0);
  const ib = Math.min(doc.childCount, b.depth >= 1 ? b.index(0) + 1 : b.index(0));
  let from = 0;
  for (let i = 0; i < ia; i++) from += doc.child(i).nodeSize;
  let to = from;
  for (let i = ia; i < ib; i++) to += doc.child(i).nodeSize;
  // The one-space gap rule carries across bodies: the zone starts "after a
  // gap" exactly when some body comes before it.
  let gap = false;
  for (let i = ia - 1; i >= 0 && !gap; i--) if (hasBody(doc.child(i))) gap = true;
  const old = decos.find(from, to).filter((d) => d.from >= from && d.to <= to);
  decos = decos.remove(old).add(doc, decosIn(doc, from, to, gap));
  for (let i = ia; i < ib; i++) done.add(doc.child(i));
  return decos;
}

function decosIn(doc: PMNode, rangeFrom: number, rangeTo: number, startGap: boolean): Decoration[] {
  const decos: Decoration[] = [];
  // Walk each evidence body and decide, run by run, what's read aloud. A run is
  // SHOWN only if it carries a read marker (highlight / cite) AND has a real
  // (non-whitespace) character - a highlighted space renders as an empty box or
  // "_" dash otherwise. Everything else is hidden. To keep the shown words from
  // jamming together we drop exactly ONE space where a hidden GROUP was, not one
  // per hidden run (that produced huge gaps through long stretches of cut text).
  // ONE space is dropped wherever hidden content - a run, or a whole body -
  // separates two surviving words. `pendingGap` persists ACROSS bodies (there is
  // no per-body CSS spacer any more; this plugin is the sole spacing authority),
  // so no matter how many hidden runs or fully-hidden paragraphs sit between two
  // read-aloud words, they end up exactly one space apart - never a big gap.
  let pendingGap = startGap;
  doc.nodesBetween(rangeFrom, rangeTo, (node, pos) => {
    if (!BODY_NODES.has(node.type.name)) return true;
    let childPos = pos + 1; // first inline child position
    let anyShown = false; // did this body contribute any read-aloud word?
    node.forEach((child) => {
      const from = childPos;
      childPos += child.nodeSize;
      if (!child.isText) return;
      // Red text is Verbatim's "I stopped here" marker, so it stays up too.
      const isRead = child.marks.some((m) => READ_MARKS.has(m.type.name)) || isRed(child.marks);
      const blank = !child.text || child.text.trim() === "";
      if (isRead && !blank) {
        // Shown word. If hidden content preceded it, insert one separating space.
        if (pendingGap) {
          // All alike, so one moved by an edit needs no new key.
          decos.push(Decoration.widget(from, spaceWidget, { side: -1, key: "pmd-rm-sep" }));
          pendingGap = false;
        }
        anyShown = true;
      } else {
        decos.push(Decoration.inline(from, from + child.nodeSize, { class: "pmd-rm-hide" }));
        pendingGap = true;
      }
    });
    // A body with no read-aloud word is removed entirely (its structure adds
    // nothing). Either way, a body boundary counts as a gap, so the next
    // surviving word gets a single separating space.
    if (!anyShown) {
      decos.push(Decoration.node(pos, pos + node.nodeSize, { class: "pmd-rm-hide" }));
    }
    pendingGap = true;
    return false; // handled this body's inline content
  });
  return decos;
}

export function readModePlugin() {
  return new Plugin<ReadState>({
    key: readModeKey,
    state: {
      init: () => ({ on: false, decos: DecorationSet.empty, done: new WeakSet() }),
      apply(tr, prev) {
        const meta = tr.getMeta(readModeKey) as { on?: boolean; near?: number; span?: [number, number] } | undefined;
        if (meta?.span && prev.on) {
          const decos = extend(tr.doc, prev.decos, prev.done, meta.span[0], meta.span[1]);
          return decos === prev.decos ? prev : { ...prev, decos };
        }
        const on = typeof meta?.on === "boolean" ? meta.on : prev.on;
        if (meta && typeof meta.on === "boolean") {
          if (!on) return { on, decos: DecorationSet.empty, done: new WeakSet() };
          const done = new WeakSet<PMNode>();
          const near = meta.near ?? tr.doc.resolve(tr.selection.from).index(0);
          return { on, done, decos: extend(tr.doc, DecorationSet.empty, done, near - AHEAD, near + AHEAD) };
        }
        if (on && tr.docChanged) return { ...prev, decos: patchDecos(prev.decos, tr, prev.done) };
        return on && tr.docChanged ? { ...prev, decos: prev.decos.map(tr.mapping, tr.doc) } : prev;
      },
    },
    // The backstop: whatever path an edit takes (typing, cut, spellcheck, an
    // input method), it doesn't land while reading.
    filterTransaction(tr, state) {
      if (!tr.docChanged || !isReading(state)) return true;
      // A follow-up from another plugin (absorbPlugin) goes with its parent.
      const parent = tr.getMeta("appendedTransaction") as Transaction | undefined;
      return !!tr.getMeta(ALLOW) || !!parent?.getMeta(ALLOW);
    },
    // As you scroll, do the cards coming into view (and AHEAD more each side).
    view(v) {
      const box = v.dom.closest(".doc-scroll");
      let timer: ReturnType<typeof setTimeout> | null = null;
      const check = () => {
        timer = null;
        if (!isReading(v.state) || !v.dom.isConnected || !v.dom.offsetParent) return;
        const kids = v.dom.children;
        const doc = v.state.doc;
        if (!box || kids.length !== doc.childCount) return;
        const pane = box.getBoundingClientRect();
        const firstBelow = (y: number) => {
          let lo = 0, hi = kids.length;
          while (lo < hi) {
            const mid = (lo + hi) >> 1;
            if (kids[mid].getBoundingClientRect().bottom < y) lo = mid + 1;
            else hi = mid;
          }
          return lo;
        };
        const a = firstBelow(pane.top) - AHEAD;
        const b = firstBelow(pane.bottom) + AHEAD;
        const st = readModeKey.getState(v.state)!;
        let need = false;
        for (let i = Math.max(0, a); i < Math.min(doc.childCount, b) && !need; i++) if (!st.done.has(doc.child(i))) need = true;
        if (need) v.dispatch(v.state.tr.setMeta(readModeKey, { span: [a, b] }).setMeta("addToHistory", false));
      };
      const onScroll = () => { if (!timer) timer = setTimeout(check, 50); };
      box?.addEventListener("scroll", onScroll, { passive: true });
      return {
        update(_v, prevState) {
          if (isReading(v.state) && (!isReading(prevState) || v.state.doc !== prevState.doc)) onScroll();
        },
        destroy() {
          if (timer) clearTimeout(timer);
          box?.removeEventListener("scroll", onScroll);
        },
      };
    },
    props: {
      handleTextInput: (view) => isReading(view.state),
      handlePaste: (view) => isReading(view.state),
      handleDrop: (view) => isReading(view.state),
      handleDOMEvents: {
        cut: (view, e) => {
          if (!isReading(view.state)) return false;
          e.preventDefault();
          return true;
        },
      },
      decorations(state) {
        return readModeKey.getState(state)?.decos ?? DecorationSet.empty;
      },
    },
  });
}
