// In-document find (Ctrl+F), built to stay instant on a 5-million-character file.
//
// What used to freeze: every keystroke in the find box drew a highlight for EVERY
// match in the doc ("a" in a big 2AC file = 344,000 of them, an 11 s freeze), and
// typing in the doc with find open rescanned the whole doc each key.
//
// Now (the way CardMirror's find works, plus one step further):
//  - matches are found once per query, capped at FIND_CAP (shown as "10000+");
//  - only the matches near what you are looking at get drawn: the component
//    tells the plugin which part of the doc is on screen (`win`), and the
//    current match is always drawn, wherever it is;
//  - stepping to the next match changes one index, it never rescans;
//  - an edit maps the matches through the change and rescans only the cards it
//    touched.

import { Plugin, PluginKey, type EditorState, type Transaction } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";
import { Fragment, type Node as PMNode } from "prosemirror-model";
import { changedRange } from "$lib/cardmirror/editor/transaction-utils";

export interface Match { from: number; to: number; }
export interface Span { from: number; to: number; }

/** Past this many, the count shows "N+" and no more are collected. */
export const FIND_CAP = 10000;

/** Find options. `within`: only matches inside this stretch (the selection
 *  you had when you turned "in selection" on), carried along through edits. */
export interface FindOpts { caseSensitive?: boolean; wholeWord?: boolean; within?: Span | null; }

interface SearchState {
  query: string;
  opts: FindOpts;
  matches: Match[];
  capped: boolean;
  index: number;
  /** The part of the doc on screen; only matches inside it are drawn. */
  win: Span;
  decos: DecorationSet;
}

/** Meta the component sends. `matches` comes with a new query (found by
 *  `findMatches` before the dispatch, so the selection can go in the same tr). */
export interface SearchMeta {
  query?: string;
  matches?: Match[];
  capped?: boolean;
  index?: number;
  win?: Span;
  opts?: FindOpts;
}

export const searchKey = new PluginKey<SearchState>("docSearch");

/** Case-insensitive plain-text matches, with real doc positions, in doc order.
 *  Matches never cross a paragraph. `range` limits the scan to the textblocks in
 *  it (used after an edit). */
export function findMatches(
  doc: PMNode,
  query: string,
  range: Span | null = null,
  cap = FIND_CAP,
  opts: FindOpts = {},
): { matches: Match[]; capped: boolean } {
  const matches: Match[] = [];
  const cs = !!opts.caseSensitive;
  const q = cs ? query : query.toLowerCase();
  if (!q.trim()) return { matches, capped: false };
  const within = opts.within;
  if (within) {
    const from = Math.max(range?.from ?? 0, within.from);
    const to = Math.min(range?.to ?? doc.content.size, within.to);
    if (to <= from) return { matches, capped: false };
    range = { from, to };
  }
  let capped = false;
  const visit = (node: PMNode, pos: number): boolean => {
    if (capped) return false;
    if (!node.isTextblock) return true;
    // A one-character stand-in for inline atoms keeps text offsets equal to doc
    // positions; U+0000 can't be in a query, so no match spans one.
    const raw = node.textBetween(0, node.content.size, undefined, "\u0000");
    const text = cs ? raw : raw.toLowerCase();
    let i = text.indexOf(q);
    while (i !== -1) {
      const from = pos + 1 + i, to = from + q.length;
      const whole = !opts.wholeWord || (!WORD.test(text[i - 1] ?? "") && !WORD.test(text[i + q.length] ?? ""));
      if (whole && (!within || (from >= within.from && to <= within.to))) {
        if (matches.length >= cap) { capped = true; return false; }
        matches.push({ from, to });
        i = text.indexOf(q, i + q.length);
      } else {
        i = text.indexOf(q, i + 1);
      }
    }
    return false;
  };
  if (range) doc.nodesBetween(range.from, range.to, visit);
  else doc.descendants(visit);
  return { matches, capped };
}

const WORD = /[\p{L}\p{N}_'’]/u;

/** First match index with `from >= pos`. */
function lowerBound(matches: Match[], pos: number): number {
  let lo = 0, hi = matches.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (matches[mid].from < pos) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/** Decorations for the matches in the window, plus the current one. A few
 *  hundred at most, however many matches there are. */
function decoSet(doc: PMNode, matches: Match[], index: number, win: Span): DecorationSet {
  if (!matches.length) return DecorationSet.empty;
  const decos: Decoration[] = [];
  const end = Math.min(matches.length, lowerBound(matches, win.to));
  for (let i = lowerBound(matches, win.from); i < end; i++) {
    const m = matches[i];
    decos.push(Decoration.inline(m.from, m.to, { class: i === index ? "doc-find current" : "doc-find" }));
  }
  const cur = matches[index];
  if (cur && (cur.from < win.from || cur.from >= win.to)) {
    decos.push(Decoration.inline(cur.from, cur.to, { class: "doc-find current" }));
  }
  return DecorationSet.create(doc, decos);
}

const EMPTY: SearchState = {
  query: "",
  opts: {},
  matches: [],
  capped: false,
  index: 0,
  win: { from: 0, to: 0 },
  decos: DecorationSet.empty,
};

/** The whole top-level nodes around [from, to]. */
function topLevel(doc: PMNode, from: number, to: number): Span {
  const a = doc.resolve(Math.max(0, Math.min(from, doc.content.size)));
  const b = doc.resolve(Math.max(0, Math.min(to, doc.content.size)));
  return { from: a.depth >= 1 ? a.before(1) : 0, to: b.depth >= 1 ? b.after(1) : doc.content.size };
}

/** After an edit: move every match with the change and rescan only the cards
 *  the edit touched. O(edited card), not O(doc). */
function afterEdit(tr: Transaction, prev: SearchState, doc: PMNode): SearchState {
  const changed = changedRange([tr]);
  const w = prev.opts.within;
  const opts = w ? { ...prev.opts, within: { from: tr.mapping.map(w.from, -1), to: tr.mapping.map(w.to, 1) } } : prev.opts;
  prev = { ...prev, opts };
  const win = { from: tr.mapping.map(prev.win.from, -1), to: tr.mapping.map(prev.win.to, 1) };
  if (!changed) return { ...prev, win, decos: decoSet(doc, prev.matches, prev.index, win) };
  const zone = topLevel(doc, changed.from, changed.to);
  const before: Match[] = [];
  const after: Match[] = [];
  for (const m of prev.matches) {
    const r = tr.mapping.mapResult(m.from, 1);
    if (r.deleted) continue;
    const from = r.pos;
    const to = tr.mapping.map(m.to, -1);
    if (to <= from) continue;
    if (from < zone.to && to > zone.from) continue; // re-found below if it's still there
    (from < zone.from ? before : after).push(from === m.from && to === m.to ? m : { from, to });
  }
  const fresh = findMatches(doc, prev.query, zone, Infinity, opts).matches;
  const matches = before.concat(fresh, after);
  // Keep your place on the match you were on.
  let index = 0;
  const cur = prev.matches[prev.index];
  if (cur) {
    const at = tr.mapping.map(cur.from, 1);
    index = Math.min(lowerBound(matches, at), Math.max(0, matches.length - 1));
  }
  return { ...prev, matches, index, win, decos: decoSet(doc, matches, index, win) };
}

export function searchPlugin() {
  return new Plugin<SearchState>({
    key: searchKey,
    state: {
      init: () => EMPTY,
      apply(tr, prev, _old, newState) {
        const meta = tr.getMeta(searchKey) as SearchMeta | undefined;
        if (meta) {
          const doc = newState.doc;
          if (meta.query !== undefined && !meta.query.trim()) return EMPTY;
          let opts = meta.opts ?? prev.opts;
          const fresh = (meta.query !== undefined && meta.query !== prev.query) || !!meta.opts;
          const query = meta.query ?? prev.query;
          let matches = prev.matches;
          let capped = prev.capped;
          if (meta.matches) { matches = meta.matches; capped = !!meta.capped; }
          else if (fresh || (meta.query !== undefined && tr.docChanged)) {
            ({ matches, capped } = findMatches(doc, query, null, FIND_CAP, opts));
          } else if (tr.docChanged && query) {
            const moved = afterEdit(tr, prev, doc);
            matches = moved.matches;
            if (!meta.opts) opts = moved.opts;
          }
          const want = meta.index ?? prev.index;
          const index = matches.length ? ((want % matches.length) + matches.length) % matches.length : 0;
          const win = meta.win ?? (tr.docChanged
            ? { from: tr.mapping.map(prev.win.from, -1), to: tr.mapping.map(prev.win.to, 1) }
            : prev.win);
          return { query, opts, matches, capped, index, win, decos: decoSet(doc, matches, index, win) };
        }
        if (tr.docChanged && prev.query) return afterEdit(tr, prev, newState.doc);
        return prev;
      },
    },
    props: {
      decorations(state) {
        return searchKey.getState(state)?.decos;
      },
    },
  });
}

/** Replace every match in one undo step. Each card (top-level node) with
 *  matches is rebuilt once and swapped in as one change, not one edit per
 *  match: 45,000 replacements in a 5-million-character file stay quick. The new
 *  text takes the formatting of the first letter it replaces. */
export function replaceAllTr(state: EditorState, query: string, opts: FindOpts, rep: string): { tr: Transaction; count: number } | null {
  const { matches } = findMatches(state.doc, query, null, Infinity, opts);
  if (!matches.length) return null;
  const doc = state.doc;
  const schema = state.schema;
  // Rebuild one textblock (content starting at `start`) with its matches replaced.
  const redo = (node: PMNode, start: number, ms: Match[]): PMNode => {
    const parts: PMNode[] = [];
    let last = 0;
    for (const m of ms) {
      const a = m.from - start, b = m.to - start;
      node.content.cut(last, a).forEach((n) => parts.push(n));
      if (rep) parts.push(schema.text(rep, node.childAfter(a).node?.marks ?? []));
      last = b;
    }
    node.content.cut(last).forEach((n) => parts.push(n));
    return node.copy(Fragment.fromArray(parts));
  };
  // Walk a node, replacing inside the textblocks that have matches.
  let mi = 0;
  const walk = (node: PMNode, pos: number): PMNode => {
    const end = pos + node.nodeSize;
    if (mi >= matches.length || matches[mi].from >= end) return node;
    if (node.isTextblock) {
      const ms: Match[] = [];
      while (mi < matches.length && matches[mi].from < end) ms.push(matches[mi++]);
      return redo(node, pos + 1, ms);
    }
    const kids: PMNode[] = [];
    node.forEach((c, off) => kids.push(walk(c, pos + 1 + off)));
    return node.copy(Fragment.fromArray(kids));
  };
  const swaps: { from: number; to: number; node: PMNode }[] = [];
  doc.forEach((child, pos) => {
    if (mi >= matches.length || matches[mi].from >= pos + child.nodeSize) return;
    swaps.push({ from: pos, to: pos + child.nodeSize, node: walk(child, pos) });
  });
  const tr = state.tr;
  for (let k = swaps.length - 1; k >= 0; k--) tr.replaceWith(swaps[k].from, swaps[k].to, swaps[k].node);
  return { tr, count: matches.length };
}
