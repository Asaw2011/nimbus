// Editing commands for the speech doc that act on whole cards and sections:
// shrink, highlight toggle, move a card, jump between headings, reading marker.
//
// Pure functions of an EditorState that return a transaction (or a position),
// so SpeechDoc.svelte only decides when to run them. The BEHAVIOR follows
// Verbatim and CardMirror, because that is what debaters' hands know.

import { TextSelection, type EditorState, type Transaction } from "prosemirror-state";
import type { Mark, Node as PMNode } from "prosemirror-model";
import { schema } from "$lib/cardmirror";

/** Section depth of a TOP-LEVEL node: pocket < hat < block < card. Cards and
 *  analytics are self-contained (4). Anything else is loose body text: it
 *  belongs to the heading above it and has no section of its own. */
export function topLevelRank(name: string): number | undefined {
  switch (name) {
    case "pocket": return 1;
    case "hat": return 2;
    case "block": return 3;
    case "card":
    case "analytic_unit": return 4;
    default: return undefined;
  }
}

const rankAt = (doc: PMNode, i: number) => topLevelRank(doc.child(i).type.name);

/** Index just past the section that starts at top-level child `i`: a card or a
 *  loose line is one node, a heading runs to the next heading of its own level
 *  or a bigger one. */
export function sectionEnd(doc: PMNode, i: number): number {
  const rank = rankAt(doc, i);
  if (rank === undefined || rank >= 4) return i + 1;
  let end = i + 1;
  for (; end < doc.childCount; end++) {
    const r = rankAt(doc, end);
    if (r !== undefined && r <= rank) break;
  }
  return end;
}

/** Document position where top-level child `i` starts. */
export function childPos(doc: PMNode, i: number): number {
  let p = 0;
  for (let k = 0; k < i; k++) p += doc.child(k).nodeSize;
  return p;
}

/** The top-level child the cursor is in. */
function cursorIndex(state: EditorState): number {
  return Math.min(state.selection.$from.index(0), state.doc.childCount - 1);
}

// ── move a card / section ───────────────────────────────────────────

/**
 * Slide the card (or the whole section, on a heading) the cursor is in past its
 * neighbour. At the edge of a section it crosses into the next one over.
 */
export function moveUnit(state: EditorState, dir: -1 | 1): Transaction | null {
  const { doc } = state;
  const start = cursorIndex(state);
  if (start < 0) return null;
  const rank = rankAt(doc, start) ?? 4;
  const end = sectionEnd(doc, start);

  let a: number, b: number, c: number; // swap [a,b) with [b,c)
  if (dir < 0) {
    if (start === 0) return null;
    let t = start - 1;
    while (t > 0 && (rankAt(doc, t) ?? 9) > rank) t--;
    [a, b, c] = [t, start, end];
  } else {
    if (end >= doc.childCount) return null;
    [a, b, c] = [start, end, rankAt(doc, end) === rank ? sectionEnd(doc, end) : end + 1];
  }

  const kids = (from: number, to: number) => {
    const out: PMNode[] = [];
    for (let i = from; i < to; i++) out.push(doc.child(i));
    return out;
  };
  const first = kids(a, b);
  const second = kids(b, c);
  const size = (ns: PMNode[]) => ns.reduce((n, x) => n + x.nodeSize, 0);
  const from = childPos(doc, a);
  const tr = state.tr.replaceWith(from, from + size(first) + size(second), [...second, ...first]);
  // The cursor rides along with what moved.
  const oldStart = childPos(doc, start);
  const newStart = dir < 0 ? from : from + size(second);
  const at = Math.min(newStart + (state.selection.from - oldStart), tr.doc.content.size);
  return tr.setSelection(TextSelection.near(tr.doc.resolve(at)));
}

// ── jump between headings ───────────────────────────────────────────

/** Start of the next / previous pocket, hat, block or card. Going up from the
 *  middle of a card goes to its own tag first. */
export function headingJump(state: EditorState, dir: -1 | 1): number | null {
  const { doc, selection } = state;
  const here = cursorIndex(state);
  if (dir < 0) {
    const pos = childPos(doc, Math.max(here, 0));
    const $f = selection.$from;
    const inBody = $f.depth > 1 && $f.index(1) > 0;
    if (inBody && rankAt(doc, here) !== undefined) return pos;
  }
  for (let i = here + dir; i >= 0 && i < doc.childCount; i += dir) {
    if (rankAt(doc, i) !== undefined) return childPos(doc, i);
  }
  return null;
}

// ── the word at the cursor ──────────────────────────────────────────

const WORD = /[\p{L}\p{N}\u2019'_-]/u;

/** The word the cursor is INSIDE (letters on both sides), else null - at a
 *  word's edge you are about to type, and the mark should wait for that. */
export function wordAtCursor(state: EditorState): { from: number; to: number } | null {
  const { $from, empty } = state.selection;
  if (!empty || !$from.parent.isTextblock) return null;
  const text = $from.parent.textBetween(0, $from.parent.content.size, "\n", "\n");
  let a = $from.parentOffset;
  let b = a;
  if (!WORD.test(text[a - 1] ?? "") || !WORD.test(text[b] ?? "")) return null;
  while (a > 0 && WORD.test(text[a - 1])) a--;
  while (b < text.length && WORD.test(text[b])) b++;
  const base = $from.start();
  return { from: base + a, to: base + b };
}

// ── highlight ───────────────────────────────────────────────────────

/** Toggle `color` over the selection: off when all of it already has it. */
export function toggleHighlightTr(state: EditorState, color: string): Transaction | null {
  const { from, to, empty } = state.selection;
  if (empty) return null;
  const hl = schema.marks.highlight;
  let any = false;
  let all = true;
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isText) return true;
    const part = node.text!.slice(Math.max(0, from - pos), to - pos);
    if (!part.trim()) return false;
    any = true;
    if (!node.marks.some((m) => m.type === hl && m.attrs.color === color)) all = false;
    return false;
  });
  return any && all
    ? state.tr.removeMark(from, to, hl)
    : state.tr.addMark(from, to, hl.create({ color }));
}

// ── shrink ──────────────────────────────────────────────────────────

/** Half-point sizes Shrink steps through; after the last it is full size again. */
const SHRINK = [16, 14, 12, 10, 8];
const READ = new Set(["underline_mark", "underline_direct", "emphasis_mark", "highlight", "cite_mark"]);
/** "[Table Omitted]" and friends stay full size: they tell a reader what's missing. */
const OMISSION = /[[<][^\]>]*omitted[^\]>]*[\]>]/gi;

/** The unread stretches of a card body: not underlined, boxed, highlighted or
 *  cited, outside tags and the cite line. */
function unreadRuns(state: EditorState): { from: number; to: number; size: number | null }[] {
  const { doc, selection } = state;
  let from = selection.from;
  let to = selection.to;
  if (selection.empty) {
    const i = cursorIndex(state);
    from = childPos(doc, i);
    to = from + doc.child(i).nodeSize;
  }
  const out: { from: number; to: number; size: number | null }[] = [];
  doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isTextblock) return true;
    if (node.type.name !== "card_body" && node.type.name !== "paragraph") return false;
    let hasCite = false;
    node.forEach((c) => { if (c.marks.some((m) => m.type.name === "cite_mark")) hasCite = true; });
    if (hasCite) return false;
    node.forEach((c, off) => {
      if (!c.isText || c.marks.some((m) => READ.has(m.type.name))) return;
      const size = c.marks.find((m) => m.type.name === "font_size");
      const hp = size ? Number(size.attrs.halfPoints) : null;
      const base = pos + 1 + off;
      const push = (a: number, b: number) => {
        const f = Math.max(base + a, from);
        const t = Math.min(base + b, to);
        if (t > f) out.push({ from: f, to: t, size: hp });
      };
      let last = 0;
      for (const m of c.text!.matchAll(OMISSION)) { push(last, m.index); last = m.index + m[0].length; }
      push(last, c.text!.length);
    });
    return false;
  });
  return out;
}

/** Step the card's unread text one size down, or (`regrow`) back to full size. */
export function shrinkTr(state: EditorState, regrow: boolean): Transaction | null {
  const runs = unreadRuns(state);
  if (!runs.length) return null;
  const biggest = Math.max(...runs.map((r) => r.size ?? 22));
  const next = regrow ? undefined : SHRINK.find((s) => s < biggest);
  const type = schema.marks.font_size;
  let tr = state.tr;
  for (const r of runs) {
    tr = tr.removeMark(r.from, r.to, type);
    if (next) tr = tr.addMark(r.from, r.to, type.create({ halfPoints: next }));
  }
  return tr.docChanged ? tr : null;
}

// ── reading marker ("Marked 7:32") ──────────────────────────────────

const RED = "ff0000";
const MARKER_TEXT = /^ ?Marked( \d{1,2}:\d{2})? ?$/;

/** Red text: Verbatim's "I stopped here" convention, so read mode shows it. */
export const isRed = (marks: readonly Mark[]) =>
  marks.some((m) => m.type.name === "font_color" && String(m.attrs.color).replace("#", "").toLowerCase() === RED);

/** Drop a marker at the cursor, replacing any other in this card. On a marker
 *  already there, take it out. */
export function markerTr(state: EditorState, now = new Date()): Transaction | null {
  const { doc, selection } = state;
  if (!selection.$from.parent.isTextblock) return null;
  const i = cursorIndex(state);
  const from = childPos(doc, i);
  const old: { from: number; to: number }[] = [];
  doc.nodesBetween(from, from + doc.child(i).nodeSize, (n, pos) => {
    if (n.isText && isRed(n.marks) && MARKER_TEXT.test(n.text!)) old.push({ from: pos, to: pos + n.nodeSize });
    return true;
  });
  const at = selection.from;
  const onOne = old.some((m) => at >= m.from && at <= m.to);
  const tr = state.tr;
  for (const m of old.reverse()) tr.delete(m.from, m.to);
  if (!onOne) {
    const time = `${now.getHours() % 12 || 12}:${String(now.getMinutes()).padStart(2, "0")}`;
    const text = ` Marked ${time} `;
    const p = tr.mapping.map(at);
    tr.insert(p, schema.text(text, [schema.marks.font_color.create({ color: RED })]));
    tr.setSelection(TextSelection.create(tr.doc, p + text.length));
  }
  return tr.setStoredMarks([]);
}

// ── words read aloud ────────────────────────────────────────────────

/** Words in a string. Counted by hand: splitting built an array of every word
 *  for each text node of the doc. */
function wc(s: string): number {
  let n = 0;
  let inWord = false;
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    // What /\S/ treats as space among what turns up in .docx text.
    const ws = c <= 32 || c === 0xa0 || (c >= 0x2000 && c <= 0x200a) || c === 0x2028 ||
      c === 0x2029 || c === 0x202f || c === 0x205f || c === 0x3000 || c === 0xfeff;
    if (!ws && !inWord) n++;
    inWord = !ws;
  }
  return n;
}

const spokenHead = (n: PMNode) => n.type.name === "tag" || n.type.name === "analytic";
const isHighlighted = (n: PMNode) =>
  n.marks.some((m) => m.type.name === "highlight" || m.type.name === "shading");

/** Per top-level node. ProseMirror keeps an untouched node's identity across
 *  edits, so a keystroke recounts one card instead of the whole file. */
const spokenCache = new WeakMap<PMNode, number>();

/** Words that get read aloud in one node: tags, analytics and highlighting. */
export function spokenInNode(node: PMNode): number {
  const known = spokenCache.get(node);
  if (known !== undefined) return known;
  let words = 0;
  const walk = (n: PMNode, spoken: boolean) => {
    const on = spoken || spokenHead(n);
    if (n.isText) { if (on || isHighlighted(n)) words += wc(n.text ?? ""); return; }
    n.forEach((c) => walk(c, on));
  };
  walk(node, false);
  spokenCache.set(node, words);
  return words;
}

export function spokenInDoc(doc: PMNode): number {
  let words = 0;
  doc.forEach((n) => { words += spokenInNode(n); });
  return words;
}

/** Words read aloud in what you're on: the selection, else the card or block
 *  the cursor is in. Null on a bigger heading or loose text. */
export function spokenAtCursor(state: EditorState): { label: string; words: number } | null {
  const { doc, selection } = state;
  if (!doc.childCount) return null;
  if (!selection.empty) {
    let words = 0;
    const { from, to } = selection;
    doc.nodesBetween(from, to, (n, pos, parent) => {
      if (!n.isText) return true;
      if ((parent && spokenHead(parent)) || isHighlighted(n)) words += wc(n.text!.slice(Math.max(0, from - pos), to - pos));
      return false;
    });
    return { label: "Selected", words };
  }
  const i = cursorIndex(state);
  const name = doc.child(i).type.name;
  if (name === "card") return { label: "Card", words: spokenInNode(doc.child(i)) };
  if (name === "analytic_unit") return { label: "Analytic", words: spokenInNode(doc.child(i)) };
  if (name !== "block") return null;
  let words = 0;
  for (let k = i, end = sectionEnd(doc, i); k < end; k++) words += spokenInNode(doc.child(k));
  return { label: "Block", words };
}
