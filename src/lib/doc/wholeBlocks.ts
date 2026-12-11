// Putting a saved or copied stretch of doc back in with its formatting intact.
//
// A selection that starts inside a heading comes out of ProseMirror "open" at
// that end, and an open heading pours its words into whatever line the cursor is
// on: the first block of a quick card lost its Block style and landed as plain
// text, while everything after it was fine. So anything made of whole headings
// and cards goes in as whole blocks instead.

import { Fragment, type Node as PMNode, type Slice } from "prosemirror-model";
import { TextSelection, type EditorState, type Transaction } from "prosemirror-state";

const HEADS = new Set(["pocket", "hat", "block"]);
const UNITS = new Set(["card", "analytic_unit"]);

/** The blocks of `slice` if it should go in as whole blocks, else null: a few
 *  words from inside one paragraph or heading still go in as just words. */
export function wholeBlocks(slice: Slice): PMNode[] | null {
  const nodes: PMNode[] = [];
  slice.content.forEach((n) => nodes.push(n));
  const first = nodes[0];
  if (!first || !nodes.some((n) => HEADS.has(n.type.name) || UNITS.has(n.type.name))) return null;
  // Words from one heading, or lines from inside one card.
  if (nodes.length === 1 && slice.openStart > 0 && (HEADS.has(first.type.name) || first.childCount === 1 || !first.type.validContent(first.content))) return null;
  // A card cut off above its tag isn't a card: its lines go in as plain lines.
  const out: PMNode[] = [];
  for (const n of nodes) {
    if (UNITS.has(n.type.name) && !n.type.validContent(n.content)) {
      n.forEach((line) => {
        out.push(line.isTextblock ? n.type.schema.nodes.paragraph.create(null, line.content) : line);
      });
    } else out.push(n);
  }
  return out;
}

/** Insert whole blocks at the cursor: in place of an empty line, else on their
 *  own after the paragraph or card the cursor is in. */
export function insertBlocks(state: EditorState, nodes: PMNode[]): Transaction {
  const tr = state.tr;
  if (!state.selection.empty) tr.deleteSelection();
  const at = tr.selection.$from;
  const frag = Fragment.fromArray(nodes);
  let pos = at.pos;
  if (at.depth > 0) {
    const top = at.node(1);
    const atStart = at.depth === 1 && at.parentOffset === 0;
    if (top.isTextblock && !top.content.size) {
      pos = at.before(1);
      tr.delete(pos, at.after(1));
    } else pos = atStart ? at.before(1) : at.after(1);
  }
  tr.insert(pos, frag);
  return tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(pos + frag.size, tr.doc.content.size)), -1));
}
