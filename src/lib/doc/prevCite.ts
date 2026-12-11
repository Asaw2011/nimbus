// Copy Previous Cite (Verbatim / CardMirror Alt+F8): put the cite of the card
// above at the cursor, for cutting a second card from the same article.
// Ported from CardMirror 1.18.2 src/editor/ribbon-commands.ts
// (copyPreviousCite), PolyForm Noncommercial.

import { Fragment, type Node as PMNode, type ResolvedPos } from "prosemirror-model";
import { Selection, TextSelection, type Command } from "prosemirror-state";

/** The cites to copy: ones earlier in the cursor's own card, else the nearest
 *  card (or run of loose cites) above. */
function findPreviousCites(doc: PMNode, $from: ResolvedPos): PMNode[] {
  let cardDepth = -1;
  for (let d = $from.depth; d >= 0; d--) {
    if ($from.node(d).type.name === "card") { cardDepth = d; break; }
  }
  if (cardDepth >= 0) {
    const card = $from.node(cardDepth);
    let childStart = $from.before(cardDepth) + 1;
    const here: PMNode[] = [];
    card.forEach((child) => {
      const childEnd = childStart + child.nodeSize;
      if (child.type.name === "cite_paragraph" && childEnd <= $from.pos) here.push(child);
      childStart = childEnd;
    });
    if (here.length) return here;
  }
  const limit = cardDepth >= 0 ? $from.before(cardDepth) : $from.pos;
  let best: PMNode[] = [];
  let group: PMNode[] = [];
  let pos = 0;
  doc.forEach((child) => {
    const end = pos + child.nodeSize;
    pos = end;
    if (end > limit) return;
    const t = child.type.name;
    if (t === "cite_paragraph") { group.push(child); return; }
    if (group.length) { best = group; group = []; }
    if (t === "card") {
      const found: PMNode[] = [];
      child.forEach((g) => { if (g.type.name === "cite_paragraph") found.push(g); });
      if (found.length) best = found;
    }
  });
  if (group.length) best = group;
  return best;
}

const REPLACE_IF_EMPTY = new Set(["paragraph", "card_body", "cite_paragraph", "undertag"]);

/** Fill an empty body line; at the very start of one, go before it; else after
 *  the cursor's line. */
function whereTo($from: ResolvedPos): { from: number; to: number } {
  if ($from.depth < 1) return { from: 0, to: 0 };
  const para = $from.parent;
  const d = $from.depth;
  if (REPLACE_IF_EMPTY.has(para.type.name) && /^\s*$/.test(para.textContent)) {
    return { from: $from.before(d), to: $from.after(d) };
  }
  if (REPLACE_IF_EMPTY.has(para.type.name) && $from.parentOffset === 0) {
    const at = $from.before(d);
    return { from: at, to: at };
  }
  const at = $from.after(d);
  return { from: at, to: at };
}

export function copyPreviousCite(): Command {
  return (state, dispatch) => {
    const $from = state.doc.resolve(state.selection.from);
    const cites = findPreviousCites(state.doc, $from);
    if (!cites.length) return false;
    if (!dispatch) return true;
    const dest = whereTo($from);
    const content = Fragment.fromArray(cites.map((c) => c.copy(c.content)));
    const cursor = dest.from + content.size - 1;
    let tr = state.tr.replaceWith(dest.from, dest.to, content);
    try { tr = tr.setSelection(TextSelection.create(tr.doc, cursor)); }
    catch { tr = tr.setSelection(Selection.near(tr.doc.resolve(cursor))); }
    dispatch(tr.scrollIntoView());
    return true;
  };
}
