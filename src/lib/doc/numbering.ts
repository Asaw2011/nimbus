// Card numbering, CardMirror's way (src/editor/numbering*.ts, PolyForm
// Noncommercial; the counting rules are ported, the plugin is ours).
//
// Only the skeleton is stored, on the card: `numRole` ("number" = 1, 2, 3 /
// "sub" = a, b, c under the last number / "none") and `numRestart`. Blocks
// carry `numRestart` too, true by default: each block starts its own count
// unless it's set to continue from the one above. The numbers themselves are
// drawn, never typed, so moving or deleting a card renumbers the rest.
// On .docx export they are frozen into the tag text (Nimbus's exporter has no
// Word numbering), so the file reads the same as the doc.

import { Plugin, PluginKey, type EditorState, type Transaction } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import type { Node as PMNode, Slice } from "prosemirror-model";
import { AttrStep } from "prosemirror-transform";

export type NumRole = "none" | "number" | "sub";
export interface NumberLabel { kind: "number" | "sub"; text: string; }

/** 1 → a, 26 → z, 27 → aa */
function toLetters(n: number): string {
  let s = "";
  for (let x = n; x > 0; x = Math.floor((x - 1) / 26)) s = String.fromCharCode(97 + ((x - 1) % 26)) + s;
  return s || "a";
}

export const roleOf = (n: PMNode): NumRole => {
  const r = n.attrs.numRole;
  return r === "number" || r === "sub" ? r : "none";
};

/** "3." / "b)" */
export const glyph = (l: NumberLabel) => (l.kind === "number" ? `${l.text}.` : `${l.text})`);

/** Every numbered card's label, by the card's position. One pass over the
 *  top-level nodes: pockets and hats start a fresh count, a block does too
 *  unless it continues, a restart card starts over at itself. */
export function computeNumbering(doc: PMNode): Map<number, NumberLabel> {
  const out = new Map<number, NumberLabel>();
  let num = 0, sub = 0;
  doc.forEach((node, pos) => {
    switch (node.type.name) {
      case "pocket":
      case "hat":
        num = sub = 0;
        return;
      case "block":
        if (node.attrs.numRestart !== false) num = sub = 0;
        return;
      case "card":
      case "analytic_unit": {
        if (node.attrs.numRestart === true) num = sub = 0;
        const role = roleOf(node);
        if (role === "number") { num++; sub = 0; out.set(pos, { kind: "number", text: String(num) }); }
        else if (role === "sub") { sub++; out.set(pos, { kind: "sub", text: toLetters(sub) }); }
      }
    }
  });
  return out;
}

/** Quick check, so docs with no numbers never pay for a rebuild. */
function anyNumbered(doc: PMNode): boolean {
  let yes = false;
  doc.forEach((n) => { if (!yes && roleOf(n) !== "none") yes = true; });
  return yes;
}

interface NumState { decos: DecorationSet; sig: string; }
export const numberingKey = new PluginKey<NumState>("cardNumbering");

function build(doc: PMNode): NumState {
  if (!anyNumbered(doc)) return { decos: DecorationSet.empty, sig: "" };
  const labels = computeNumbering(doc);
  const decos: Decoration[] = [];
  const sig: string[] = [];
  for (const [pos, l] of labels) {
    const text = glyph(l);
    sig.push(text);
    decos.push(Decoration.widget(pos + 2, () => {
      const span = document.createElement("span");
      span.className = "pmd-card-number" + (l.kind === "sub" ? " pmd-card-number-sub" : "");
      span.textContent = text;
      span.contentEditable = "false";
      span.setAttribute("aria-hidden", "true");
      return span;
    }, { side: -1, key: `cnum:${text}`, ignoreSelection: true }));
  }
  return { decos: DecorationSet.create(doc, decos), sig: sig.join(" ") };
}

export function numberingPlugin() {
  return new Plugin<NumState>({
    key: numberingKey,
    state: {
      init: (_c, state) => build(state.doc),
      apply(tr, prev, _old, state) {
        if (!tr.docChanged) return prev;
        // Typing inside a card changes no number: just move the glyphs along.
        if (!prev.sig && !touchesSkeleton(tr)) return prev;
        const next = build(state.doc);
        if (next.sig === prev.sig) return { decos: prev.decos.map(tr.mapping, tr.doc), sig: prev.sig };
        return next;
      },
    },
    props: { decorations: (state) => numberingKey.getState(state)?.decos },
  });
}

/** Could this edit have added a numbered card where there were none? Only by
 *  changing node attrs or inserting whole nodes. */
function touchesSkeleton(tr: Transaction): boolean {
  return tr.steps.some((s) => {
    if (s instanceof AttrStep) return true;
    const slice = (s as { slice?: Slice }).slice;
    if (!slice) return false;
    let block = false;
    slice.content.forEach((n) => { if (!n.isText) block = true; });
    return block;
  });
}

/** The cards an action applies to: every card/analytic the selection touches,
 *  or the one the cursor is in. Positions of top-level nodes. */
export function cardsInScope(state: EditorState): number[] {
  const { from, to } = state.selection;
  const out: number[] = [];
  state.doc.nodesBetween(from, Math.max(to, from + 1), (n, pos) => {
    if (n.type.name === "card" || n.type.name === "analytic_unit") out.push(pos);
    return false;
  });
  return out;
}

/** Number (or sub-number) the cards; if they all already are, take it off. */
export function setRoleTr(state: EditorState, positions: number[], role: "number" | "sub"): Transaction | null {
  const cards = positions.map((p) => ({ p, n: state.doc.nodeAt(p) })).filter((c) => c.n && "numRole" in c.n.attrs);
  if (!cards.length) return null;
  const off = cards.every((c) => roleOf(c.n!) === role);
  const tr = state.tr;
  for (const { p, n } of cards) tr.setNodeMarkup(p, null, { ...n!.attrs, numRole: off ? "none" : role });
  return tr;
}

/** On a card: start the count over here (or not). On a block: carry the count
 *  on from the block above (or start fresh again). */
export function toggleRestartTr(state: EditorState): { tr: Transaction; what: string } | null {
  const $p = state.selection.$from;
  if ($p.depth < 1) return null;
  const pos = $p.before(1);
  const n = state.doc.nodeAt(pos);
  if (!n || !("numRestart" in n.attrs)) return null;
  const was = n.attrs.numRestart;
  const tr = state.tr.setNodeMarkup(pos, null, { ...n.attrs, numRestart: !was });
  const what = n.type.name === "block"
    ? (was !== false ? "Numbering continues from the block above" : "Numbering starts over in this block")
    : (!was ? "Numbering starts over at this card" : "Numbering no longer starts over here");
  return { tr, what };
}

/** A copy of the doc with each number typed into its tag ("3. Tag"), and the
 *  roles cleared so nothing numbers it twice. For export. */
export function bakeNumbers(doc: PMNode): PMNode {
  if (!anyNumbered(doc)) return doc;
  const labels = computeNumbering(doc);
  const kids: PMNode[] = [];
  doc.forEach((n, pos) => {
    const l = labels.get(pos);
    if (!l) { kids.push(roleOf(n) === "none" ? n : n.type.create({ ...n.attrs, numRole: "none" }, n.content, n.marks)); return; }
    const head = n.firstChild!;
    const text = doc.type.schema.text(glyph(l) + " ");
    const newHead = head.type.create(head.attrs, head.content.size ? [text, ...contentOf(head)] : [text], head.marks);
    kids.push(n.type.create({ ...n.attrs, numRole: "none" }, n.content.replaceChild(0, newHead), n.marks));
  });
  return doc.type.create(doc.attrs, kids, doc.marks);
}
const contentOf = (n: PMNode) => { const a: PMNode[] = []; n.forEach((c) => a.push(c)); return a; };
