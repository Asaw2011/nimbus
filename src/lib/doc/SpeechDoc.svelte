<script module lang="ts">
  /** Where you were in each doc: the card at the top of the pane and how far
   *  into it. Module-level, so it survives closing and reopening the pane. An
   *  index, not a scroll distance: off-screen cards are only estimated heights,
   *  so a pixel offset lands somewhere else every time. */
  interface Place { index: number; offset: number }
  const places = new Map<string, Place>();
  /** The outline as you left it in each doc: what's folded, and the last of
   *  P / H / B / A you picked. */
  const outlines = new Map<string, { folded: Set<string>; level: number }>();
</script>

<script lang="ts">
  import { onDestroy, untrack } from "svelte";
  import { EditorState, Selection as PMSelection, TextSelection, type Command, type Transaction } from "prosemirror-state";
  import { EditorView } from "prosemirror-view";
  import { toggleMark, setBlockType, baseKeymap, chainCommands } from "prosemirror-commands";
  // CardMirror's authoritative tag/analytic boundary editing (ported from
  // ant981228/cardmirror src/editor/tag-keymap.ts) - Backspace/Delete/Enter.
  import {
    backspaceAtTagStart, deleteAtTagEnd, backspaceAtFirstBodyStart,
    deleteAtContainerEnd, enterMidTag, enterAtTagEnd, enterInHeading,
  } from "$lib/cardmirror/editor/tag-keymap";
  import {
    keepCursorInLeadingBlockOnBlockedMerge, blockBackspaceNodeSelect, blockDeleteNodeSelect,
  } from "$lib/cardmirror/editor/boundary-cursor-keymap";
  // Core editing normalizer (ARCHITECTURE §14.3): a paragraph typed right after
  // a card is auto-absorbed into it as a card_body, so bodies stay bound to
  // their card instead of clumping loose at doc level. A heading breaks the zone.
  import { absorbPlugin } from "$lib/cardmirror/editor/absorb-plugin";
  import { condenseMerge, uncondense } from "$lib/cardmirror/editor/condense";
  import { createReference } from "$lib/cardmirror/editor/create-reference";
  import { keymap } from "prosemirror-keymap";
  import { history, undo, redo } from "prosemirror-history";
  import { DOMSerializer, Fragment, Slice, Node as PMNodeClass, type Node as PMNode } from "prosemirror-model";
  import type { DocNode, DocRun } from "$lib/docx/parse";
  import { doing, mark as markJob } from "$lib/model/activity";
  import { cardmirrorSchema as schema, nodesFromDocNode } from "$lib/cardmirror/adapter";
  import { allowInRead, isReading, readModeKey, readModePlugin } from "./readMode";
  import {
    childPos, headingJump, markerTr, moveUnit, sectionEnd, shrinkTr, spokenAtCursor, spokenInDoc,
    isRed, toggleHighlightTr, topLevelRank, wordAtCursor,
  } from "./cardTools";
  import { HEADING_TYPE_NAMES, newHeadingId } from "$lib/cardmirror/schema/ids";
  import { searchPlugin, searchKey, findMatches, replaceAllTr, type FindOpts, type SearchMeta, type Span } from "./docSearch";
  import { docJSONText } from "./docText";
  import { spellHerePlugin } from "./spellHere";
  import { numberingPlugin, computeNumbering, glyph, cardsInScope, setRoleTr, toggleRestartTr, bakeNumbers } from "./numbering";
  import { copyPreviousCite } from "./prevCite";
  import type { RawJSON } from "$lib/model/blobs";
  import { docShare } from "./share/hub.svelte";
  import { peerCursorPlugin, peerCursorTr } from "./share/peerCursors";
  import { Guest, SHARE_META, diffSteps, type Cur, type Party, type Target } from "./share/sync";
  import { insertBlocks, wholeBlocks } from "./wholeBlocks";
  import { copyHtml, copyOpsToClipboard } from "./cmClipboard";
  import { settings } from "$lib/model/settings.svelte";
  import { store } from "$lib/model/round.svelte";
  import { matchesAny, comboLabel, combosLabel, type ActionId } from "$lib/model/keymap";
  import { pinchZoom } from "$lib/util/pinch";
  import { fitRows, rowCount, setStep } from "$lib/util/fitbar";
  import { fitInView } from "$lib/util/fitInView";
  import QuickCards from "./QuickCards.svelte";
  import "$lib/cardmirror/cardmirror.css";
  import "./docSkins.css";

  /** One line for the flow (doc → flow, Alt+Z). */
  type FlowLine = { text: string; kind: "card" | "analytic" | null };

  let {
    onchange = null,
    initialDoc = null,
    docId = null,
    docName = "",
    onpopout = null,
    onexpand = null,
    expanded = false,
    poppedOut = false,
    onTilde = null,
    onTildeCursor = null,
    onToFlow = null,
    onsaved = null,
  }: {
    onchange?: (() => void) | null;
    initialDoc?: unknown;
    /** Identifies which doc is loaded. When it changes, the editor swaps to that
     *  doc's cached state (preserving its undo history) instead of remounting. */
    docId?: string | null;
    /** The doc's display name - used for Export / Send filenames. */
    docName?: string;
    onpopout?: (() => void) | null;
    onexpand?: (() => void) | null;
    expanded?: boolean;
    poppedOut?: boolean;
    /** When set, pressing ` / ~ sends the current card/selection here (used by
     *  source docs to "send to speech"). Fixed key - not rebindable. */
    onTilde?: ((cmNodes: unknown[]) => void) | null;
    /** Like onTilde, but sends to the speech doc AT ITS CURSOR rather than the
     *  end. Bound to the rebindable `sendToSpeechCursor` action. */
    onTildeCursor?: ((cmNodes: unknown[]) => void) | null;
    /** Doc → flow (Alt+Z): the tag(s) you're on, as flow lines. */
    onToFlow?: ((lines: FlowLine[]) => void) | null;
    /** The doc was saved as a .docx called `name`: its tab takes that name. */
    onsaved?: ((docId: string, name: string) => void) | null;
  } = $props();

  // Shared by the pinch action and the Ctrl +/-/0 keyboard fallback so both
  // drive the doc's zoom identically.
  const docZoomOpts = {
    get: () => settings.docZoom,
    set: (z: number) => settings.setDocZoomLive(z),
    commit: () => settings.save(),
  };

  let mountEl = $state<HTMLDivElement>();
  let view: EditorView | null = null;
  let mounted = false;
  // Ticks on every transaction so toolbar active-states recompute on cursor move.
  let selTick = $state(0);

  // ── Heading outline (collapsible nav tree, like CardMirror) ──────
  /** `key` is the heading's stable UUID (`id` attr - see schema/ids.ts), NOT its
   *  document position: positions shift on every keystroke, so a collapse set
   *  keyed by them came apart the moment you typed above a collapsed heading and
   *  the whole tree sprang open. `pos` is still carried for scroll-to. */
  interface OutlineItem { key: string; pos: number; level: number; text: string; num?: string; }
  let outline = $state.raw<OutlineItem[]>([]);
  let showOutline = $state(
    typeof localStorage === "undefined" || localStorage.getItem("doc.outline") !== "off",
  );
  let collapsedOutline = $state<Set<string>>(new Set());
  let outlineLevel = $state(0);

  // Visible outline honouring collapsed ancestors, with a hasKids flag.
  const visibleOutline = $derived.by(() => {
    const res: (OutlineItem & { hasKids: boolean })[] = [];
    let hideLevel = Infinity;
    outline.forEach((it, i) => {
      if (it.level > hideLevel) return; // hidden under a collapsed ancestor
      hideLevel = Infinity;
      const next = outline[i + 1];
      const hasKids = !!next && next.level > it.level;
      res.push({ ...it, hasKids });
      if (collapsedOutline.has(it.key)) hideLevel = it.level;
    });
    return res;
  });

  /** The heading you're in: the last one at or above the cursor that's showing. */
  const currentKey = $derived.by(() => {
    void selTick;
    if (!view) return "";
    const at = view.state.selection.from;
    let key = "";
    for (const it of visibleOutline) {
      if (it.pos > at) break;
      key = it.key;
    }
    return key;
  });
  // Keep it in sight as you move through the doc.
  $effect(() => {
    if (!currentKey || !outlineEl) return;
    const row = outlineEl.querySelector<HTMLElement>(".outline-row.cur");
    if (!row) return;
    const box = outlineEl.getBoundingClientRect();
    const r = row.getBoundingClientRect();
    const head = (outlineEl.querySelector(".outline-head") as HTMLElement | null)?.offsetHeight ?? 0;
    if (r.top < box.top + head || r.bottom > box.bottom) row.scrollIntoView({ block: "nearest" });
  });

  /** Heading search, in the outline's own header. */
  let outlineFind = $state<string | null>(null);
  let outlineFindEl = $state<HTMLInputElement>();
  const outlineMatches = $derived.by(() => {
    const q = outlineFind?.trim().toLowerCase();
    if (!q) return null;
    return outline.filter((it) => it.text.toLowerCase().includes(q)).map((it) => ({ ...it, hasKids: false }));
  });
  /** A one-letter search can match thousands of headings; draw the first few
   *  hundred and say how many more there are. */
  const OUTLINE_FIND_SHOW = 300;
  function openOutlineFind() {
    outlineFind = outlineFind == null ? "" : null;
    if (outlineFind != null) setTimeout(() => outlineFindEl?.focus(), 0);
  }
  function outlineFindKey(e: KeyboardEvent) {
    if (e.key === "Escape") {
      e.preventDefault();
      outlineFind = null;
      view?.focus();
    } else if (e.key === "Enter" && outlineMatches?.length) {
      e.preventDefault();
      scrollToPos(outlineMatches[0].pos);
    }
  }

  // ── drag in the outline: move a heading with everything under it ──────
  // Like CardMirror's nav pane: a pocket, hat or block carries its whole
  // section; a card or analytic moves alone. It can land only between rows of
  // its own level or higher (a block never lands between two cards), or at the
  // end. Hold Ctrl (or Alt) when you let go to copy instead. One undo step.
  interface Slot { el: HTMLElement; index: number; }
  let drag = $state<{ ranges: [number, number][]; level: number; y0: number; on: boolean; at: Slot | null; copy: boolean } | null>(null);
  let dropY = $state(0);
  let dragSlots: Slot[] = [];
  let dragClickBlock = false;
  let dragScroll = 0;
  let dragRaf = 0;
  let dragLastY = 0;

  function outlineDown(e: PointerEvent, item: OutlineItem) {
    if (e.button !== 0 || outlineMatches || readMode || !view) return;
    const doc = view.state.doc;
    if (item.pos >= doc.content.size) return;
    // A picked row drags every picked row with it.
    const group = picked.has(item.key) && picked.size > 1 ? pickedItems : [item];
    const ranges = rangesOf(group);
    if (!ranges.length) return;
    const level = Math.min(...group.map((it) => it.level));
    drag = { ranges, level, y0: e.clientY, on: false, at: null, copy: false };
    window.addEventListener("pointermove", outlineDragMove);
    window.addEventListener("pointerup", outlineDragUp);
    window.addEventListener("keydown", outlineDragKey, true);
  }
  function startOutlineDrag() {
    if (!drag || !view || !outlineEl) return;
    const doc = view.state.doc;
    const rows = outlineEl.querySelectorAll<HTMLElement>(".outline-row");
    const items = visibleOutline;
    dragSlots = [];
    for (let k = 0; k < rows.length && k < items.length; k++) {
      const it = items[k];
      if (it.level > drag.level || it.pos >= doc.content.size) continue;
      const index = doc.resolve(it.pos).index(0);
      if (drag.ranges.some(([a, b]) => index > a && index < b)) continue; // not inside itself
      dragSlots.push({ el: rows[k], index });
    }
    drag.on = true;
    document.body.classList.add("outline-dragging");
    dragRaf = requestAnimationFrame(dragTick);
  }
  /** The slot nearest the pointer; the last one also stands for "the end". */
  function nearestSlot(y: number): { slot: Slot | null } {
    if (!outlineEl) return { slot: null };
    let best: Slot | null = null;
    let bestD = Infinity;
    for (const s of dragSlots) {
      const r = s.el.getBoundingClientRect();
      const d = Math.abs(y - r.top);
      if (d < bestD) { bestD = d; best = s; }
    }
    // Below the last row: the end of the doc.
    const rows = outlineEl.querySelectorAll<HTMLElement>(".outline-row");
    const last = rows[rows.length - 1];
    if (last) {
      const bottom = last.getBoundingClientRect().bottom;
      if (Math.abs(y - bottom) < bestD) best = { el: last, index: view!.state.doc.childCount };
    }
    return { slot: best };
  }
  function outlineDragMove(e: PointerEvent) {
    if (!drag) return;
    if (!drag.on) {
      if (Math.abs(e.clientY - drag.y0) < 5) return;
      startOutlineDrag();
    }
    dragLastY = e.clientY;
    drag.copy = e.ctrlKey || e.altKey;
    placeDrop();
    // Near the top or bottom edge, the outline scrolls.
    const box = outlineEl!.getBoundingClientRect();
    const edge = 28;
    dragScroll = e.clientY < box.top + edge ? -1 : e.clientY > box.bottom - edge ? 1 : 0;
  }
  function placeDrop() {
    if (!drag || !outlineEl) return;
    const { slot } = nearestSlot(dragLastY);
    drag.at = slot;
    // From the row itself, so it lines up under any zoom.
    if (slot) dropY = slot.el.offsetTop + (slot.index === view!.state.doc.childCount ? slot.el.offsetHeight : 0);
  }
  function dragTick() {
    if (!drag?.on) return;
    if (dragScroll && outlineEl) {
      outlineEl.scrollTop += dragScroll * 12;
      placeDrop();
    }
    dragRaf = requestAnimationFrame(dragTick);
  }
  function endOutlineDrag() {
    window.removeEventListener("pointermove", outlineDragMove);
    window.removeEventListener("pointerup", outlineDragUp);
    window.removeEventListener("keydown", outlineDragKey, true);
    cancelAnimationFrame(dragRaf);
    document.body.classList.remove("outline-dragging");
    dragScroll = 0;
    dragSlots = [];
    drag = null;
  }
  function outlineDragKey(e: KeyboardEvent) {
    if (e.key === "Escape" && drag) {
      e.preventDefault();
      e.stopPropagation();
      if (drag.on) dragClickBlock = true;
      endOutlineDrag();
    }
  }
  function outlineDragUp(e: PointerEvent) {
    const d = drag;
    if (!d) return;
    if (d.on) {
      dragClickBlock = true;
      setTimeout(() => (dragClickBlock = false), 0);
      if (d.at) moveRanges(d.ranges, d.at.index, e.ctrlKey || e.altKey);
    }
    endOutlineDrag();
  }
  /** Fresh ids on every heading in a copy, so the outline can tell them apart. */
  function freshIds(frag: Fragment): Fragment {
    const out: PMNode[] = [];
    frag.forEach((n) => {
      if (n.isText) { out.push(n); return; }
      const attrs = HEADING_TYPE_NAMES.has(n.type.name) ? { ...n.attrs, id: newHeadingId() } : n.attrs;
      out.push(n.type.create(attrs, freshIds(n.content), n.marks));
    });
    return Fragment.from(out);
  }
  /** Top-level index ranges [a, b) of these rows' sections, in doc order,
   *  with overlaps (a block inside a picked hat) merged. */
  function rangesOf(items: OutlineItem[]): [number, number][] {
    if (!view) return [];
    const doc = view.state.doc;
    const rs: [number, number][] = [];
    for (const it of items) {
      if (it.pos >= doc.content.size) continue;
      const i = doc.resolve(it.pos).index(0);
      rs.push([i, sectionEnd(doc, i)]);
    }
    rs.sort((x, y) => x[0] - y[0]);
    const out: [number, number][] = [];
    for (const r of rs) {
      const last = out[out.length - 1];
      if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]);
      else out.push([r[0], r[1]]);
    }
    return out;
  }
  /** The nodes in these ranges, as one fragment. */
  function rangeContent(doc: PMNode, ranges: [number, number][]): Fragment {
    let frag = Fragment.empty;
    for (const [a, b] of ranges) frag = frag.append(doc.slice(childPos(doc, a), childPos(doc, b)).content);
    return frag;
  }
  /** Move (or copy) the sections in `ranges` to sit before top-level node `at`.
   *  One undo step. */
  function moveRanges(ranges: [number, number][], at: number, copy: boolean) {
    if (!view || !ranges.length) return;
    const doc = view.state.doc;
    if (!copy && ranges.length === 1 && at >= ranges[0][0] && at <= ranges[0][1]) return; // onto itself
    if (!copy && ranges.some(([a, b]) => at > a && at < b)) return;
    const where = childPos(doc, at);
    const content = rangeContent(doc, ranges);
    const tr = view.state.tr;
    let start: number;
    if (copy) {
      tr.insert(where, freshIds(content));
      start = where;
    } else {
      for (let k = ranges.length - 1; k >= 0; k--) tr.delete(childPos(doc, ranges[k][0]), childPos(doc, ranges[k][1]));
      start = tr.mapping.map(where, -1);
      tr.insert(start, content);
    }
    tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(start + 1, tr.doc.content.size))));
    view.dispatch(tr);
    view.focus();
    scheduleOutline();
    const index = view.state.doc.resolve(start).index(0);
    goToPlace({ index, offset: HEADROOM });
  }

  // ── picking rows: Ctrl-click adds one, Shift-click a run ─────────
  let picked = $state<Set<string>>(new Set());
  let pickAnchor = "";
  /** Picked rows still in the outline, in doc order. */
  const pickedItems = $derived(picked.size ? outline.filter((it) => picked.has(it.key)) : []);
  function outlineClick(e: MouseEvent, item: OutlineItem) {
    if (dragClickBlock) return;
    const list = outlineMatches?.slice(0, OUTLINE_FIND_SHOW) ?? visibleOutline;
    if (e.shiftKey && pickAnchor) {
      const a = list.findIndex((it) => it.key === pickAnchor);
      const b = list.findIndex((it) => it.key === item.key);
      if (a >= 0 && b >= 0) {
        const [lo, hi] = a < b ? [a, b] : [b, a];
        picked = new Set(list.slice(lo, hi + 1).map((it) => it.key));
        return;
      }
    }
    if (e.ctrlKey || e.metaKey) {
      const next = new Set(picked);
      // The first Ctrl-click keeps the row you were on, like a file list.
      if (!next.size && pickAnchor && pickAnchor !== item.key && list.some((it) => it.key === pickAnchor)) next.add(pickAnchor);
      if (next.has(item.key)) next.delete(item.key); else next.add(item.key);
      picked = next;
      pickAnchor = item.key;
      return;
    }
    picked = new Set();
    pickAnchor = item.key;
    scrollToPos(item.pos);
  }

  // ── right-click a heading: act on it and everything under it ──────
  let ctx = $state<{ x: number; y: number; items: OutlineItem[] } | null>(null);
  function outlineMenu(e: MouseEvent, item: OutlineItem) {
    e.preventDefault();
    if (readMode || !view) return;
    if (!picked.has(item.key)) { picked = new Set([item.key]); pickAnchor = item.key; }
    const items = pickedItems.length ? pickedItems : [item];
    // fitInView slides it back on screen and caps its height to the window.
    ctx = { x: e.clientX, y: e.clientY, items };
  }
  function closeCtx() { ctx = null; }
  const ctxCards = $derived(ctx ? ctx.items.filter((it) => it.level === 4) : []);
  const ctxWhat = $derived(!ctx ? "" : ctx.items.length > 1 ? `${ctx.items.length} sections` : ctx.items[0].level === 4 ? "card" : "section");
  /** Put whole sections on the clipboard the way CardMirror does, so they
   *  paste back as headings and cards (here, in CardMirror, or in Word). */
  async function copySections(items: OutlineItem[]): Promise<boolean> {
    if (!view) return false;
    const frag = rangeContent(view.state.doc, rangesOf(items));
    if (!frag.size) return false;
    const box = document.createElement("div");
    box.setAttribute("data-pm-slice", "0 0 []");
    box.appendChild(DOMSerializer.fromSchema(schema).serializeFragment(frag));
    const text: string[] = [];
    frag.forEach((n) => text.push(n.textBetween(0, n.content.size, "\n")));
    return copyHtml(box.outerHTML, text.join("\n"));
  }
  function deleteSections(items: OutlineItem[]) {
    if (!view) return;
    const ranges = rangesOf(items);
    if (!ranges.length) return;
    const doc = view.state.doc;
    const tr = view.state.tr;
    for (let k = ranges.length - 1; k >= 0; k--) tr.delete(childPos(doc, ranges[k][0]), childPos(doc, ranges[k][1]));
    view.dispatch(tr);
    picked = new Set();
    scheduleOutline();
    const n = ranges.reduce((s, [a, b]) => s + b - a, 0);
    flash(`Deleted ${items.length > 1 ? items.length + " sections" : "it"} (${n.toLocaleString()} paragraph${n === 1 ? "" : "s"})`, true);
  }
  async function ctxDo(what: "copy" | "cut" | "delete" | "dup" | "select" | "num" | "sub" | "level" | "open" | "close") {
    const c = ctx;
    ctx = null;
    if (!c || !view) return;
    const items = c.items;
    if (what === "copy" || what === "cut") {
      const ok = await copySections(items);
      if (!ok) { flash("Couldn't copy - try again"); return; }
      if (what === "cut") deleteSections(items);
      else flash(items.length > 1 ? `Copied ${items.length} sections` : "Copied");
    } else if (what === "delete") deleteSections(items);
    else if (what === "dup") {
      const ranges = rangesOf(items);
      moveRanges(ranges, ranges[ranges.length - 1][1], true);
    } else if (what === "select") {
      const ranges = rangesOf(items);
      const doc = view.state.doc;
      const a = childPos(doc, ranges[0][0]);
      const b = childPos(doc, ranges[ranges.length - 1][1]);
      view.dispatch(view.state.tr.setSelection(TextSelection.between(doc.resolve(a), doc.resolve(b))));
      view.focus();
    } else if (what === "num" || what === "sub") {
      const tr = setRoleTr(view.state, ctxCards.map((it) => it.pos), what === "num" ? "number" : "sub");
      if (tr) view.dispatch(tr);
    } else if (what === "level") collapseOutlineTo(items[0].level);
    else {
      // Open or fold everything under it.
      const next = new Set(collapsedOutline);
      const doc = view.state.doc;
      for (const [a, b] of rangesOf(items)) {
        const from = childPos(doc, a), to = childPos(doc, b);
        outline.forEach((it, i) => {
          const kid = outline[i + 1];
          if (it.pos < from || it.pos >= to || !kid || kid.level <= it.level) return;
          if (what === "open") next.delete(it.key); else next.add(it.key);
        });
      }
      collapsedOutline = next;
    }
  }
  function outlineKey(e: KeyboardEvent) {
    if (outlineFind != null && e.target === outlineFindEl) return;
    const items = pickedItems;
    if (e.key === "Escape" && picked.size) { e.preventDefault(); picked = new Set(); return; }
    if (!items.length || readMode) return;
    const mod = e.ctrlKey || e.metaKey;
    if (e.key === "Delete" || e.key === "Backspace") { e.preventDefault(); deleteSections(items); }
    else if (mod && e.key.toLowerCase() === "c") { e.preventDefault(); ctx = { x: 0, y: 0, items }; void ctxDo("copy"); }
    else if (mod && e.key.toLowerCase() === "x") { e.preventDefault(); ctx = { x: 0, y: 0, items }; void ctxDo("cut"); }
  }

  // ── find matches per outline row ────────────────────────────────
  /** How many find matches sit under each row you can see (up to the next
   *  row), so a folded hat still says it has hits. */
  const hitCounts = $derived.by(() => {
    void selTick;
    void searchCount;
    const out = new Map<string, number>();
    if (!view || !searchOpen || outlineMatches) return out;
    const ms = searchKey.getState(view.state)?.matches;
    if (!ms?.length) return out;
    const rows = visibleOutline;
    const lb = (pos: number) => {
      let lo = 0, hi = ms.length;
      while (lo < hi) { const mid = (lo + hi) >> 1; if (ms[mid].from < pos) lo = mid + 1; else hi = mid; }
      return lo;
    };
    for (let i = 0; i < rows.length; i++) {
      const n = lb(rows[i + 1]?.pos ?? Infinity) - lb(rows[i].pos);
      if (n) out.set(rows[i].key, n);
    }
    return out;
  });

  function toggleOutline(key: string) {
    const next = new Set(collapsedOutline);
    if (next.has(key)) next.delete(key); else next.add(key);
    collapsedOutline = next;
  }

  // ── Resizable outline rail ───────────────────────────────────────
  // The nav width is user-draggable and remembered, so the page (the actual
  // paper) gets exactly as much room as you want. Clamped so it can go quite
  // slim without vanishing, and can't swallow the page.
  const OUTLINE_MIN = 84;
  const OUTLINE_MAX = 340;
  function loadOutlineWidth(): number {
    const saved = Number(
      typeof localStorage !== "undefined" ? localStorage.getItem("doc.outlineWidth") : "",
    );
    return saved >= OUTLINE_MIN && saved <= OUTLINE_MAX ? saved : 140;
  }
  let outlineWidth = $state(loadOutlineWidth());
  // In a narrow pane the outline gets out of the way by itself: docked beside
  // the page it would leave the cards too thin to read. ☰ then opens it OVER
  // the page, and it closes again once you pick a heading.
  let bodyWidth = $state(0);
  let outlineOver = $state(false);
  const PAGE_MIN = 330;
  const outlineFits = $derived(!bodyWidth || bodyWidth - outlineWidth >= PAGE_MIN);
  const outlineShown = $derived(outlineFits ? showOutline : outlineOver);
  function toggleOutlinePane() {
    if (!outlineFits) { outlineOver = !outlineOver; return; }
    showOutline = !showOutline;
    try { localStorage.setItem("doc.outline", showOutline ? "on" : "off"); } catch { /* not remembered */ }
  }
  $effect(() => { if (outlineFits) outlineOver = false; });
  let outlineEl = $state<HTMLElement>();
  let resizingOutline = $state(false);
  function startOutlineResize(e: PointerEvent) {
    resizingOutline = true;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
    e.preventDefault();
  }
  function onOutlineResizeMove(e: PointerEvent) {
    if (!resizingOutline || !outlineEl) return;
    const left = outlineEl.getBoundingClientRect().left;
    outlineWidth = Math.min(OUTLINE_MAX, Math.max(OUTLINE_MIN, e.clientX - left));
  }
  function stopOutlineResize() {
    if (!resizingOutline) return;
    resizingOutline = false;
    if (typeof localStorage !== "undefined")
      localStorage.setItem("doc.outlineWidth", String(Math.round(outlineWidth)));
  }
  /** Level the outline is collapsed to when a document opens: Hat. A real file
   *  has hundreds of blocks and cards, and a fully expanded tree (the old
   *  default) is unreadable - pockets + hats is what you actually navigate by.
   *  Applied on open only, so it never re-collapses what you expand while working. */
  const OUTLINE_OPEN_LEVEL = 2;
  const OUTLINE_ALL = 9;

  function restoreOutline(id: string | null) {
    const was = id ? outlines.get(id) : undefined;
    if (!was) { collapseOutlineTo(OUTLINE_OPEN_LEVEL); return; }
    collapsedOutline = was.folded;
    outlineLevel = was.level;
  }

  // Collapse the whole outline to a given level (Pocket=1 / Hat=2 / Block=3).
  function collapseOutlineTo(level: number) {
    outlineLevel = level;
    const next = new Set<string>();
    outline.forEach((it, i) => {
      const child = outline[i + 1];
      if (it.level >= level && child && child.level > it.level) next.add(it.key);
    });
    collapsedOutline = next;
  }
  const HEADING_LEVEL: Record<string, number> = {
    pocket: 1, hat: 2, block: 3, card: 4, tag: 4, analytic: 4, analytic_unit: 4,
  };

  // The outline only feeds the sidebar, so it can lag typing slightly. Coalesce
  // bursts of keystrokes into one rebuild instead of walking the whole doc each.
  let outlineTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleOutline() {
    if (outlineTimer) clearTimeout(outlineTimer);
    outlineTimer = setTimeout(() => doing("speech_doc", rebuildOutline), 200);
  }

  function rebuildOutline() {
    if (outlineTimer) { clearTimeout(outlineTimer); outlineTimer = null; }
    if (!view) return;
    const items: OutlineItem[] = [];
    // Heading nodes carry a UUID `id` attr that survives edits; fall back to the
    // position only if one is somehow missing, so a null id can never collapse
    // several headings under one shared key.
    const keyOf = (node: PMNode, pos: number) =>
      (node.attrs?.id as string | null) ?? `@${pos}`;
    const nums = computeNumbering(view.state.doc);
    view.state.doc.descendants((node, pos) => {
      const lvl = HEADING_LEVEL[node.type.name];
      if (lvl !== undefined) {
        // A card / analytic_unit is a wrapper whose first child is the heading
        // (tag / analytic). Use that child's text and DON'T descend - otherwise
        // the inner heading (also level 4) would push a second, doubled item.
        if (node.type.name === "card" || node.type.name === "analytic_unit") {
          const head = node.firstChild;
          const text = head ? head.textContent.trim() : "";
          // Skip still-empty headings - don't clutter the outline with
          // "(untitled)" the instant you make a tag/analytic. It appears once
          // you type its text. The id lives on the head (tag/analytic), not the
          // wrapper, so key off that.
          const l = nums.get(pos);
          if (text) items.push({ key: keyOf(head!, pos), pos, level: lvl, text, num: l ? glyph(l) : undefined });
          return false;
        }
        const text = node.textContent.trim();
        if (text) items.push({ key: keyOf(node, pos), pos, level: lvl, text });
      }
      // Never walk the letters inside a paragraph: headings are blocks, and a
      // 5-million-character file has hundreds of thousands of text runs.
      return node.isTextblock ? false : undefined;
    });
    const filled = !outline.length && items.length > 0;
    outline = items;
    // A shared doc opens empty and fills in a moment later.
    if (filled && mounted) collapseOutlineTo(outlineLevel || OUTLINE_OPEN_LEVEL);
    spokenWords = spokenInDoc(view.state.doc);
  }

  // ── read-time estimate (words read aloud ÷ each reader's wpm) ──────
  let spokenWords = $state(0);

  /** The card (or selection) you're on, so you can see what one card costs. */
  const here = $derived.by(() => {
    void selTick;
    return view ? spokenAtCursor(view.state) : null;
  });

  /** "42:30" from a word count and a words-per-minute pace. */
  function readTime(words: number, wpm: number): string {
    const secs = wpm > 0 ? Math.round((words / wpm) * 60) : 0;
    const m = Math.floor(secs / 60);
    const s = secs % 60;
    return `${m}:${s.toString().padStart(2, "0")}`;
  }

  function scrollToPos(pos: number) {
    if (!view) return;
    const { state } = view;
    // Stale entry (doc shrank/changed out from under the outline) → resync the
    // outline so it stops listing things that aren't in the doc anymore.
    if (pos >= state.doc.content.size) { rebuildOutline(); return; }
    outlineOver = false;
    const clamped = Math.min(pos + 1, state.doc.content.size);
    try {
      // Don't use PM's scrollIntoView - its minimal scroll lands the target at
      // the BOTTOM edge. The heading goes to the TOP of the pane instead,
      // with a little room above it, the way CardMirror's outline jumps work.
      view.dispatch(state.tr.setSelection(TextSelection.near(state.doc.resolve(clamped))));
      view.focus();
      goToPlace({ index: state.doc.resolve(pos).index(0), offset: HEADROOM });
    } catch { rebuildOutline(); }
  }

  /** Space left above a heading you jump to, so it isn't jammed against the top. */
  const HEADROOM = 26;

  // ── keeping your place ───────────────────────────────────────────
  /** The card at the top of the pane right now. */
  function currentPlace(): Place | null {
    const box = view?.dom.closest(".doc-scroll");
    if (!view || !box || !box.clientHeight) return null;
    const top = box.getBoundingClientRect().top;
    const kids = view.dom.children;
    let lo = 0;
    let hi = kids.length - 1;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (kids[mid].getBoundingClientRect().bottom > top + 1) hi = mid; else lo = mid + 1;
    }
    return kids[lo] ? { index: lo, offset: kids[lo].getBoundingClientRect().top - top } : null;
  }

  let placeTimer: ReturnType<typeof setTimeout> | null = null;
  function stopPlacing() {
    if (placeTimer) clearTimeout(placeTimer);
    placeTimer = null;
  }
  /** Put top-level child `index` at `offset` from the top of the pane.
   *
   *  Off-screen cards are placeholders with an estimated height (see "Off-screen
   *  cards" in cardmirror.css), and the real ones are only drawn once they come
   *  near the screen, which moves everything below them. So: aim, let the browser
   *  draw, look again. Your own scroll or keypress calls it off. */
  function goToPlace(p: Place) {
    stopPlacing();
    const aim = (): boolean => {
      const box = view?.dom.closest(".doc-scroll") as HTMLElement | null;
      const el = view?.dom.children[p.index];
      if (!box || !el) return true;
      for (let i = 0; i < 4; i++) {
        const off = el.getBoundingClientRect().top - box.getBoundingClientRect().top - p.offset;
        if (Math.abs(off) < 2) return i === 0;
        const was = box.scrollTop;
        box.scrollTop += off / settings.docZoom;
        if (box.scrollTop === was) return true; // already at the end of the doc
      }
      return false;
    };
    aim();
    let settled = 0;
    let tries = 0;
    const again = () => {
      settled = aim() ? settled + 1 : 0;
      placeTimer = settled < 3 && ++tries < 14 ? setTimeout(again, 40) : null;
    };
    placeTimer = setTimeout(again, 20);
  }
  function savePlace() {
    if (!currentDocId) return;
    outlines.set(currentDocId, { folded: collapsedOutline, level: outlineLevel });
    const p = currentPlace();
    if (p) places.set(currentDocId, p);
  }
  function restorePlace(id: string | null) {
    const p = (id && places.get(id)) || null;
    if (p) goToPlace(p);
    else { stopPlacing(); view?.dom.closest(".doc-scroll")?.scrollTo(0, 0); }
  }

  // Per-doc EditorState cache so switching tabs and coming back keeps that doc's
  // full undo history - remounting the editor would throw the history away.
  // Capped: each entry holds a whole document PLUS its undo stack, so an
  // unbounded map meant memory grew for every doc opened all tournament.
  const STATE_CACHE_MAX = 8;
  const stateCache = new Map<string, EditorState>();
  let currentDocId: string | null = null;

  /** Cache a doc's state, evicting the least-recently-used (never the open one). */
  function cacheState(id: string, state: EditorState) {
    stateCache.delete(id);
    stateCache.set(id, state);
    for (const key of stateCache.keys()) {
      if (stateCache.size <= STATE_CACHE_MAX) break;
      if (key !== currentDocId && key !== id) stateCache.delete(key);
    }
  }

  // Docs you switched away from stay alive, hidden, so coming back to one is
  // instant instead of redrawing it (a 5-million-character file took ~0.3 s).
  // CardMirror keeps a live view per open doc the same way. Capped for memory.
  const PARK_MAX = 3;
  const parked = new Map<string, EditorView>();

  /** A doc that isn't on screen: its cached state, or its hidden view's. */
  function hiddenState(id: string): EditorState | undefined {
    return stateCache.get(id) ?? parked.get(id)?.state;
  }
  /** New state for a doc that isn't on screen; its hidden view follows. */
  function setHidden(id: string, state: EditorState) {
    stateCache.set(id, state);
    const pv = parked.get(id);
    if (pv && pv.state !== state) pv.updateState(state);
  }
  function dropParked(id: string) {
    const pv = parked.get(id);
    if (!pv) return;
    parked.delete(id);
    const holder = pv.dom.parentElement;
    pv.destroy();
    holder?.remove();
  }
  /** Put the doc on screen away, keeping it ready. */
  function park(id: string, v: EditorView) {
    (v.dom.parentElement as HTMLElement).hidden = true;
    parked.delete(id);
    parked.set(id, v);
    for (const key of [...parked.keys()]) {
      if (parked.size <= PARK_MAX) break;
      dropParked(key);
    }
  }

  // ── sharing with your partner (share/) ───────────────────────────
  /** The shares our docs are tied to right now, by doc id. */
  const tied = new Map<string, { party: Party; target: Target }>();

  /** Make an edit in one of our docs, whether or not it's the one showing. */
  function dispatchTo(id: string, tr: Transaction) {
    if (view && id === currentDocId) { view.dispatch(allowInRead(tr)); return; }
    const base = hiddenState(id);
    if (!base) return;
    const { state, transactions } = base.applyTransaction(allowInRead(tr));
    setHidden(id, state);
    const party = tied.get(id)?.party;
    if (!party || !transactions.some((t) => t.docChanged)) return;
    party.local(transactions, state.doc);
    docShare.saveSoon(id);
  }

  function showPeer(id: string, who: string, cur: Cur | null) {
    if (view && id === currentDocId) {
      view.dispatch(peerCursorTr(view.state, who, cur ? { ...cur, name: docShare.partner } : null));
    }
  }

  /** Tie every shared doc we hold to its share. From then on the doc on screen,
   *  the share and your partner's copy are one doc. */
  function tieShares() {
    for (const [id, t] of [...tied]) {
      if (docShare.parties.get(id) === t.party) continue;
      t.party.detach(t.target);
      tied.delete(id);
      if (view && id === currentDocId) view.dispatch(peerCursorTr(view.state, "", null));
    }
    for (const [id, party] of docShare.parties) {
      if (tied.has(id)) continue;
      const open = !!view && id === currentDocId;
      const state = open ? view!.state : hiddenState(id);
      if (!state) continue; // never opened here: the share looks after it alone
      if (!state.doc.eq(party.doc)) {
        if (open && state.doc.textContent.trim()) {
          // Typed here before the share was picked up again: that's an edit.
          const mine = diffSteps(party.doc, state.doc);
          party.edit((tr) => { for (const s of mine) tr.step(s); });
        }
        // Either way the editor must hold the very doc the share does.
        const fresh = buildState(party.doc);
        if (open) stateCache.set(id, fresh);
        else setHidden(id, fresh);
        if (open) {
          view!.updateState(fresh);
          if (readMode) setReadMode(true);
          scheduleOutline();
        }
      }
      const target: Target = {
        state: () => (view && id === currentDocId ? view.state : hiddenState(id)),
        dispatch: (tr) => dispatchTo(id, tr),
        cursor: (who, cur) => showPeer(id, who, cur),
      };
      tied.set(id, { party, target });
      party.attach(target);
    }
  }
  $effect(() => {
    void docShare.version;
    if (mountEl) untrack(tieShares);
  });

  /** Build a fresh EditorState (with its own history) from doc JSON. */
  function buildState(json: unknown): EditorState {
    const doc = json instanceof PMNodeClass ? json : json
      ? (() => {
          try { return doing("speech_doc", () => schema.nodeFromJSON(json)); } catch { return undefined; }
        })()
      : undefined;
    return EditorState.create({
      schema,
      doc,
      plugins: [
        absorbPlugin,
        readModePlugin(),
        searchPlugin(),
        peerCursorPlugin(),
        spellHerePlugin(),
        numberingPlugin(),
        history(),
        keymap({ "Mod-z": undo, "Mod-y": redo, "Mod-Shift-z": redo }),
        // Backspace on an EMPTY heading/tag actually removes it (base Backspace
        // leaves empty pockets/hats/blocks/tags stuck as un-deletable boxes).
        // CardMirror's tag/analytic boundary rules (Backspace/Delete/Enter),
        // ported verbatim from ant981228/cardmirror so the doc EDITS exactly
        // like CardMirror, not just looks like it. Each command returns false
        // for cases it doesn't own, so the chain falls through to the next rule
        // and finally to baseKeymap.
        //
        // Order matters and is deliberate:
        //   backspaceEmptyBlock    - ours, first: an EMPTY heading/tag is removed
        //                            outright rather than converted. It bails on
        //                            `content.size !== 0`, so it never competes
        //                            with the two rules below.
        //   backspaceHeadingToBody - ours: start of a NON-empty pocket/hat/block
        //                            becomes body text.
        //   then CardMirror's tag rules, which own tags *inside* cards.
        keymap({
          Backspace: chainCommands(
            backspaceEmptyBlock,
            backspaceHeadingToBody,
            backspaceAtTagStart,
            backspaceAtFirstBodyStart,
            keepCursorInLeadingBlockOnBlockedMerge,
            blockBackspaceNodeSelect,
          ),
          Delete: chainCommands(
            backspaceEmptyBlock,
            deleteAtTagEnd,
            deleteAtContainerEnd,
            keepCursorInLeadingBlockOnBlockedMerge,
            blockDeleteNodeSelect,
          ),
          Enter: chainCommands(enterMidTag, enterAtTagEnd, enterInHeading),
        }),
        keymap(baseKeymap),
      ],
    });
  }

  /** A ProseMirror view for one doc, in its own holder inside the page. Only
   *  the one in `view` is on screen; the others are kept hidden, ready. */
  function makeView(state: EditorState): EditorView {
    const holder = document.createElement("div");
    holder.className = "doc-view";
    mountEl!.appendChild(holder);
    return new EditorView(holder, {
      state,
      // Writing-checker extensions (Grammarly) read every word of a page they
      // can edit. A whole speech doc is megabytes of cards: in the web
      // version, dropping in a 2 MB file hung Chrome for minutes while
      // Grammarly worked through it (2026-12-14). The desktop app has no
      // extensions; this only matters in a browser.
      attributes: { "data-gramm": "false", "data-gramm_editor": "false", "data-enable-grammarly": "false" },
      // Your partner's doc is on its way: no typing into the blank before it.
      editable: () => {
        const p = currentDocId ? docShare.parties.get(currentDocId) : undefined;
        return !(p instanceof Guest && p.blank);
      },
      // All doc shortcuts route through settings.keymap (configurable in
      // Settings → keybinds → "Speech doc"), read live so rebinds take effect
      // immediately. Runs before the base keymap so it can override ⌘←/⌘↑/etc.
      handleKeyDown: (_v, e) => docKeydown(e),
      // A copied block with its cards keeps its first heading (see wholeBlocks).
      handlePaste: (v, _e, slice) => {
        const blocks = slice.openStart > 0 ? wholeBlocks(slice) : null;
        if (!blocks || isReading(v.state)) return false;
        v.dispatch(insertBlocks(v.state, blocks).scrollIntoView().setMeta("paste", true));
        return true;
      },
      // NOTE: no "---" → em dash conversion here (removed deliberately). "---"
      // is the Verbatim separator debate docs are written in - 1NC---K,
      // OFF---PTX, Adv---Costs - and our own importer keys off it
      // (cleanSectionTitle / isOffContainer in docx/parse.ts). Auto-converting
      // it fought the convention and stopped a typed tag from round-tripping
      // back through import. The grid's oninput drops it for the same reason.
      // Focusing the doc claims it as the active surface, so the flow ribbon's
      // text controls (B / I / color / size) act on the doc.
      handleDOMEvents: {
        focus: () => { store.activeSurface = "doc"; syncDocSelSize(); return false; },
        // macOS "smart dashes" (System Settings → Keyboard → Text Input) rewrites
        // "--"/"---" into a single em/en dash INSIDE the webview, before the app
        // ever sees the keystrokes. Debate docs are written with literal "---" as
        // the Verbatim separator (Plan---1AC, 1NC---K, Adv---Costs) and our own
        // importer keys off it, so that substitution silently corrupts every tag.
        // The OS delivers it as a cancelable insertReplacementText beforeinput;
        // cancel the ones whose replacement is an em/en dash so the hyphens the
        // user actually typed survive. (Real typed em dashes are unaffected - they
        // arrive as normal insertText, not a replacement.)
        beforeinput: (_v, e) => {
          const ie = e as InputEvent;
          if (ie.inputType === "insertReplacementText" && /[–—]/.test(ie.data ?? "")) {
            e.preventDefault();
            return true;
          }
          return false;
        },
      },
      dispatchTransaction(this: EditorView, tr: Transaction) {
        const v = this;
        // A doc kept hidden: nothing on screen to update.
        if (v !== view) { v.updateState(v.state.applyTransaction(tr).state); return; }
        const party = currentDocId ? tied.get(currentDocId)?.party : undefined;
        doing("speech_doc", () => {
          const { state, transactions } = v.state.applyTransaction(tr);
          v.updateState(state);
          party?.local(transactions, state.doc);
        });
        if (party && (tr.selectionSet || tr.docChanged)) {
          const { anchor, head } = v.state.selection;
          party.setCursor(anchor, head, !!tr.getMeta(SHARE_META));
        }
        // Bump so toolbar active-states (which read view.state) re-render as the
        // cursor/selection moves.
        // Only when something the toolbar shows could have changed: a find
        // highlight moving on scroll, or the partner cursor, does not count.
        if (tr.selectionSet || tr.docChanged || tr.storedMarksSet) selTick++;
        if (tr.selectionSet || tr.docChanged) syncDocSelSize();
        if (tr.docChanged) {
          // Both were running on EVERY keystroke and walking / serializing the
          // whole doc - the lag on big docs. The outline rebuild is now
          // debounced, and the parent serializes lazily inside its own save
          // debounce (onchange is just a "something changed" ping).
          scheduleOutline();
          onchange?.();
        }
      },
    });
  }

  $effect(() => {
    if (!mountEl || mounted) return;
    mounted = true;

    const state = buildState((docId && docShare.parties.get(docId)?.doc) || initialDoc);
    currentDocId = docId;
    if (docId) cacheState(docId, state);

    markJob("speech_doc"); // drawing the doc
    view = makeView(state);
    tieShares();
    rebuildOutline();
    restoreOutline(docId);
    if (import.meta.env.DEV) (window as unknown as { __sdView?: EditorView }).__sdView = view;
    view.focus();
    restorePlace(docId);
  });

  // Switching tabs changes docId. Swap the editor to that doc's state - its
  // cached state (undo history intact) if we've edited it this session, else a
  // fresh one from the loaded content. No remount, so history survives.
  $effect(() => {
    const id = docId;
    if (!view || !mounted || id === currentDocId) return;
    savePlace();
    const old = view;
    if (currentDocId) {
      cacheState(currentDocId, old.state);
      park(currentDocId, old);
    } else {
      const holder = old.dom.parentElement;
      old.destroy();
      holder?.remove();
    }
    const ready = id ? parked.get(id) : undefined;
    currentDocId = id;
    if (ready && id) {
      parked.delete(id);
      (ready.dom.parentElement as HTMLElement).hidden = false;
      view = ready;
    } else {
      const next = (id && stateCache.get(id)) || buildState((id && docShare.parties.get(id)?.doc) || initialDoc);
      view = doing("speech_doc", () => makeView(next));
    }
    if (id) cacheState(id, view.state);
    if (import.meta.env.DEV) (window as unknown as { __sdView?: EditorView }).__sdView = view;
    selTick++;
    tieShares();
    rebuildOutline();
    restoreOutline(id); // this doc's own, not the last one's
    syncDocSelSize();
    // Read mode is this pane's setting, but each doc's state carries its own
    // copy: without this the button said "on" over a doc showing everything.
    if (isReading(view.state) !== readMode) setReadMode(readMode);
    const party = id ? tied.get(id)?.party : undefined;
    if (id && party) for (const [who, cur] of party.cursors) showPeer(id, who, cur);
    view.focus();
    restorePlace(id);
  });

  /** Drop a non-active doc's cached editor state so the next switch to it
   *  rebuilds from its (updated) blob - used after a background send-to-speech
   *  appends to a docked-but-not-shown doc. */
  export function invalidateCache(id: string): void {
    if (id !== currentDocId) { stateCache.delete(id); dropParked(id); }
  }

  /** Serialise the current document to JSON (for pop-out handoff / persistence). */
  /** The doc as text to save: only the cards that changed get re-encoded. */
  export function getDocSave(): RawJSON | null {
    return doing("speech_doc", () => (view ? docShare.packedText(currentDocId) ?? docJSONText(view.state.doc) : null));
  }

  export function getDocJSON(): unknown {
    return doing("speech_doc", () => (view ? docShare.packed(currentDocId) ?? view.state.doc.toJSON() : null));
  }

  /** The doc on screen, to start sharing it. */
  export function getDoc(): PMNode | null {
    return view?.state.doc ?? null;
  }

  /** Label of a top-level node (tag/analytic heading text, else its own text). */
  function nodeLabel(node: PMNode): string {
    return (
      node.type.name === "card" || node.type.name === "analytic_unit"
        ? node.firstChild?.textContent ?? ""
        : node.textContent
    ).trim();
  }

  /** Reorder the doc's top-level nodes to match the flow's row order. `order`
   *  maps a node label → its flow position; unknown labels (things typed
   *  straight into the doc) keep their relative order at the end. Called after a
   *  send so cards land in the right order no matter which order you sent them. */
  export function reorderByFlow(order: Record<string, number>) {
    if (!view) return;
    const top: { node: PMNode; key: number; i: number }[] = [];
    view.state.doc.forEach((node, _offset, index) => {
      const key = order[nodeLabel(node)] ?? Number.MAX_SAFE_INTEGER;
      top.push({ node, key, i: index });
    });
    const sorted = [...top].sort((a, b) => a.key - b.key || a.i - b.i);
    // Move only what is out of place. Rewriting the whole doc would wipe out
    // whatever a partner is typing in it at that moment.
    const now = [...top];
    const tr = view.state.tr;
    let pos = 0;
    for (let i = 0; i < sorted.length; i++) {
      const node = sorted[i].node;
      if (now[i] !== sorted[i]) {
        const j = now.indexOf(sorted[i]);
        let from = pos;
        for (let n = i; n < j; n++) from += now[n].node.nodeSize;
        tr.delete(from, from + node.nodeSize).insert(pos, node);
        now.splice(i, 0, ...now.splice(j, 1));
      }
      pos += node.nodeSize;
    }
    if (tr.docChanged) view.dispatch(allowInRead(tr));
  }

  // ── ribbon → doc text actions (used when the doc is the active surface) ──
  // (read mode's lock turns all of these away)
  export function toggleBold() { mark("bold"); }
  export function toggleItalic() { mark("italic"); }

  /** Base size (pt) for the block the cursor is in - headings size by type, body
   *  is 11pt - used when a run carries no explicit font_size mark. */
  function baseSizeForSelection(): number {
    if (!view) return 11;
    const dt = settings.docTypography;
    const at = view.state.selection.$from;
    for (let d = at.depth; d >= 0; d--) {
      switch (at.node(d).type.name) {
        case "pocket": return dt.sizePocket;
        case "hat": return dt.sizeHat;
        case "block": return dt.sizeBlock;
        case "tag": return dt.sizeTag;
        case "cite":
        case "cite_paragraph": return dt.sizeCite;
      }
    }
    return 11;
  }

  /** Effective font size (pt) of the current selection: an explicit font_size
   *  mark if present, else the block's base size. */
  function effectiveDocFontSize(): number {
    if (!view) return 11;
    // Runs inside a reactive effect, so it must NEVER throw - a throw here
    // aborts Svelte's render flush and freezes the whole doc UI (dead tabs,
    // can't switch/set the speech doc). Clamp every position into the current
    // doc (a fresh/empty or just-swapped doc can leave the selection out of
    // range for a tick) and swallow anything unexpected.
    try {
      const fs = schema.marks.font_size;
      const size = view.state.doc.content.size;
      const { from, to, empty } = view.state.selection;
      const a = Math.max(0, Math.min(empty ? from - 1 : from, size));
      const b = Math.max(a, Math.min(Math.max(a + 1, to), size));
      if (a >= b) return baseSizeForSelection();
      let hp: number | null = null;
      view.state.doc.nodesBetween(a, b, (node) => {
        if (hp !== null) return false;
        if (node.isText) {
          const m = node.marks.find((x) => x.type === fs);
          if (m) hp = Number(m.attrs.halfPoints);
        }
        return true;
      });
      return hp != null ? hp / 2 : baseSizeForSelection();
    } catch {
      return 11;
    }
  }

  function syncDocSelSize() {
    store.docSelSize = Math.round(effectiveDocFontSize());
  }

  /** ⁠Ribbon − / + : resize ONLY the selected text (per-run font_size mark). */
  export function bumpDocFontSize(delta: number) {
    if (!view) return;
    const { from, to, empty } = view.state.selection;
    if (empty) return; // need a selection to resize
    const fs = schema.marks.font_size;
    const next = Math.max(6, Math.min(48, effectiveDocFontSize() + delta));
    let tr = view.state.tr.removeMark(from, to, fs);
    tr = tr.addMark(from, to, fs.create({ halfPoints: Math.round(next * 2) }));
    view.dispatch(tr);
    view.focus();
    syncDocSelSize();
  }
  /** Set (or clear, when null) the selection's text color. `hex` may include #. */
  export function setDocColor(hex: string | null) {
    if (!view) return;
    const m = schema.marks.font_color;
    const { from, to, empty } = view.state.selection;
    if (empty) { view.focus(); return; }
    if (hex) {
      const color = hex.replace(/^#/, "").toLowerCase();
      if (/^[0-9a-f]{6}$/.test(color)) view.dispatch(view.state.tr.addMark(from, to, m.create({ color })));
    } else {
      view.dispatch(view.state.tr.removeMark(from, to, m));
    }
    view.focus();
  }

  // ── quick cards (capture / insert reusable snippets) ─────────────
  /**
   * One paragraph's inline content → DocRun[], the INVERSE of the adapter's
   * `bodyMarks`/`headingMarks`.
   *
   * ⚠ This is where a quick card's formatting lives. `pmToDocNode` used to
   * return `runs: []` and `bodyRuns: []` unconditionally and read only
   * `.textContent`, so every quick card captured came back as flat text -
   * dragging or clicking one onto the flow dropped the underlining (the cut),
   * the highlighting, emphasis and the cite style, and sending that cell on to
   * the speech doc or CardMirror emitted an unmarked card. Reported from a real
   * round. Keep this in step with `bodyMarks` in `cardmirror/adapter.ts`: any
   * mark added there needs its inverse here or it is silently lost.
   */
  function pmRuns(para: PMNode): DocRun[] {
    const runs: DocRun[] = [];
    para.forEach((child) => {
      if (!child.isText || !child.text) return;
      const run: DocRun = { text: child.text };
      for (const m of child.marks) {
        switch (m.type.name) {
          case "highlight": run.hl = m.attrs.color; break;
          // ⚠ BOTH underline marks. CardMirror stores underline two ways - the
          // named `underline_mark` (card bodies) and a direct <u>
          // `underline_direct` (HEADINGS) - see toggleUnderline below. Handling
          // only the named one silently loses the underlining on every tag and
          // heading, which is most of what a quick card is.
          case "underline_mark":
          case "underline_direct": run.u = true; break;
          case "emphasis_mark": run.emph = true; break;
          case "cite_mark": run.cite = true; break;
          case "bold": run.b = true; break;
          case "italic": run.i = true; break;
          case "font_size": {
            const hp = Number(m.attrs.halfPoints);
            if (Number.isFinite(hp)) {
              run.sz = hp;
              // Matches the adapter's own threshold for "condensed / unread".
              if (hp < 22) run.sm = true;
            }
            break;
          }
        }
      }
      runs.push(run);
    });
    return runs;
  }

  /** A DocNode built from a PM card/analytic_unit node (for send-to-doc from the
   *  flow later). Image bytes still don't survive this path; formatting does. */
  function pmToDocNode(node: PMNode): unknown {
    const isAnalytic = node.type.name === "analytic_unit";
    const headNode = node.firstChild;
    const head = headNode?.textContent.trim() ?? "";
    const body: string[] = [];
    const bodyRuns: DocRun[][] = [];
    node.forEach((child, _o, i) => {
      if (i === 0) return;
      body.push(child.textContent);
      bodyRuns.push(pmRuns(child));
    });
    return {
      level: 4,
      isAnalytic,
      text: head,
      runs: headNode ? pmRuns(headNode) : [],
      children: [],
      body,
      bodyRuns,
    };
  }

  /** Build the flow-cell form of the selection so a dragged quick card lands as
   *  a real structured cell (chip + items), not flat text. */
  function buildFlowRep(slice: import("prosemirror-model").Slice): {
    header: string;
    chip?: string;
    card?: unknown;
    items?: { text: string; kind: "card" | "response"; chip?: string; card?: unknown }[];
  } {
    const CHIP: Record<string, string> = { pocket: "POC", hat: "HAT", block: "BLK", tag: "TAG" };
    // Heading level, so a heading kept as an item still carries a real node and
    // can be sent to the doc rather than arriving as bare text.
    const LEVEL: Record<string, number> = { pocket: 1, hat: 2, block: 3, tag: 4 };
    let header = "";
    let chip = "";
    const items: { text: string; kind: "card" | "response"; chip?: string; card?: unknown }[] = [];
    slice.content.forEach((node) => {
      const t = node.type.name;
      const txt = node.textContent.trim();
      if (CHIP[t]) {
        // ⚠ The FIRST heading names the capture; every later one is kept as a
        // part of it. This used to be `CHIP[t] && !header`, with no other branch
        // for a heading - so selecting two blocks put the first one's title on
        // the cell and quietly demoted the second to a typed "response", losing
        // its BLK chip and its node. Anything highlighted comes back.
        if (!header) {
          header = txt;
          chip = CHIP[t];
          return;
        }
        if (txt) {
          items.push({
            text: txt,
            kind: "card",
            chip: CHIP[t],
            // ⚠ Real runs, not `[]` - a heading carries its own underlining and
            // highlighting, and hardcoding empty runs threw them away. Same bug
            // as pmToDocNode had; see pmRuns.
            card: { level: LEVEL[t] ?? 3, isAnalytic: false, text: txt, runs: pmRuns(node), children: [], body: [], bodyRuns: [] },
          });
        }
        return;
      }
      if (t === "card") {
        items.push({ text: node.firstChild?.textContent.trim() ?? "", kind: "card", chip: "CARD", card: pmToDocNode(node) });
      } else if (t === "analytic_unit") {
        items.push({ text: node.firstChild?.textContent.trim() ?? "", kind: "card", chip: "ANL", card: pmToDocNode(node) });
      } else if (txt) {
        items.push({ text: txt, kind: "response" });
      }
    });
    // A lone card with no surrounding heading → a plain carded cell.
    if (!header && items.length === 1 && items[0].kind === "card") {
      return { header: items[0].text, chip: items[0].chip, card: items[0].card };
    }
    return { header: header || items[0]?.text || "", chip: chip || undefined, items: items.length ? items : undefined };
  }

  /** Capture the current selection as a quick-card payload, or null if empty. */
  export function captureQuickCard(): { contentJson: unknown; name: string; preview: string; flow: ReturnType<typeof buildFlowRep> } | null {
    if (!view) return null;
    const sel = view.state.selection;
    if (sel.empty) return null;
    let slice = sel.content();
    // One heading, start to end: keep it a heading, not just its words.
    if (slice.content.childCount === 1 && slice.openStart === 1 && slice.openEnd === 1 &&
        ["pocket", "hat", "block"].includes(slice.content.firstChild!.type.name) &&
        sel.$from.parentOffset === 0 && sel.$to.parentOffset === sel.$to.parent.content.size) {
      slice = new Slice(slice.content, 0, 0);
    }
    // Default name: the smallest enclosing heading/tag, else the selected text.
    let name = "";
    const at = sel.$from;
    for (let d = at.depth; d >= 0; d--) {
      const n = at.node(d);
      if (n.type.name === "card" || n.type.name === "analytic_unit") {
        name = n.firstChild?.textContent.trim() ?? "";
        break;
      }
      if (["tag", "pocket", "hat", "block", "analytic", "undertag"].includes(n.type.name)) {
        name = n.textContent.trim();
        break;
      }
    }
    const preview = view.state.doc.textBetween(sel.from, sel.to, " ", " ").trim();
    if (!name) name = preview.slice(0, 60);
    return { contentJson: slice.toJSON(), name, preview, flow: buildFlowRep(slice) };
  }

  /** Insert a saved quick card's content at the cursor. */
  export function insertQuickCard(contentJson: unknown) {
    if (!view) return;
    try {
      const slice = Slice.fromJSON(schema, contentJson as never);
      const blocks = wholeBlocks(slice);
      const tr = blocks ? insertBlocks(view.state, blocks) : view.state.tr.replaceSelection(slice);
      view.dispatch(allowInRead(tr.scrollIntoView()));
      view.focus();
    } catch (err) {
      console.error("insertQuickCard failed", err);
    }
  }

  /** Put a saved quick card on the clipboard, formatting and all. */
  async function copyQuickCard(contentJson: unknown): Promise<boolean> {
    try {
      const slice = Slice.fromJSON(schema, contentJson as never);
      const blocks = wholeBlocks(slice);
      if (blocks) return await copyOpsToClipboard(blocks.map((n) => ({ cm: n.toJSON() })));
      const { dom, text } = view!.serializeForClipboard(slice);
      return await copyHtml(dom.innerHTML, text);
    } catch (err) {
      console.error("copyQuickCard failed", err);
      return false;
    }
  }

  /** Remove the first top-level card/heading whose label matches `text`. */
  export function removeByText(text: string) {
    if (!view || !text.trim()) return;
    const target = text.trim();
    const { state } = view;
    let foundPos = -1;
    let foundSize = 0;
    state.doc.forEach((node, offset) => {
      if (foundPos >= 0) return;
      const label =
        node.type.name === "card" || node.type.name === "analytic_unit"
          ? node.firstChild?.textContent ?? ""
          : node.textContent;
      if (label.trim() === target) { foundPos = offset; foundSize = node.nodeSize; }
    });
    if (foundPos >= 0) view.dispatch(allowInRead(state.tr.delete(foundPos, foundPos + foundSize)));
  }

  onDestroy(() => {
    savePlace();
    for (const t of tied.values()) t.party.detach(t.target);
    tied.clear();
    stopPlacing();
    clearTimeout(noticeTimer);
    for (const id of [...parked.keys()]) dropParked(id);
    view?.destroy();
    view = null;
    mounted = false;
  });

  // ── inserting ──────────────────────────────────────────────────

  function insertAtEnd(nodes: ReturnType<typeof schema.nodes.card.create>[]) {
    if (!view || nodes.length === 0) return;
    const { state } = view;
    view.dispatch(allowInRead(state.tr.insert(state.doc.content.size, nodes).scrollIntoView()));
  }

  /** Rich insert from Doc Search / drag - full CardMirror card structure. */
  export function appendNode(node: DocNode) {
    try {
      insertAtEnd(nodesFromDocNode(node));
    } catch (err) {
      console.error("appendNode failed, falling back to plain text", err);
      // Fallback: flatten to a plain card so the insert never silently fails.
      const lines: string[] = [];
      const walk = (n: DocNode) => {
        n.body.forEach((l) => lines.push(l));
        n.children.forEach(walk);
      };
      walk(node);
      appendCard(node.text, lines.join("\n"));
    }
  }

  /** Plain-string card (from the "→ Doc" ribbon button / cell text). */
  export function appendCard(header: string, fullCard: string) {
    if (!view) return;
    const lines = fullCard.split("\n").map((l) => l.trim()).filter((l) => l && l !== header);
    const tag = schema.nodes.tag.create(null, header ? [schema.text(header)] : []);
    const bodies = lines.map((line) => schema.nodes.card_body.create(null, [schema.text(line)]));
    insertAtEnd([schema.nodes.card.create(null, [tag, ...bodies])]);
  }

  export function appendBlocks(lines: string[]) {
    const nodes = lines
      .filter((l) => l.trim())
      .map((line) => schema.nodes.block.create(null, [schema.text(line)]));
    insertAtEnd(nodes);
  }

  export function insertAtCursor(header: string, fullCard: string) {
    if (!view) return;
    const lines = fullCard.split("\n").map((l) => l.trim()).filter((l) => l && l !== header);
    const tag = schema.nodes.tag.create(null, header ? [schema.text(header)] : []);
    const bodies = lines.map((line) => schema.nodes.card_body.create(null, [schema.text(line)]));
    const card = schema.nodes.card.create(null, [tag, ...bodies]);
    view.dispatch(allowInRead(view.state.tr.replaceSelectionWith(card).scrollIntoView()));
  }

  // ── toolbar ────────────────────────────────────────────────────

  function mark(name: string, attrs?: Record<string, unknown>) {
    if (!view) return;
    const m = schema.marks[name];
    if (m) onWord(() => toggleMark(m, attrs)(view!.state, view!.dispatch));
    view.focus();
  }

  /** Run a mark command on the word the cursor is inside when nothing is
   *  selected (Verbatim's F8 / F9 / F10), then put the cursor back. At a word's
   *  edge it still applies to what you type next. */
  function onWord(run: () => void) {
    const word = view && wordAtCursor(view.state);
    if (!view || !word) { run(); return; }
    const at = view.state.selection.from;
    const select = (from: number, to: number) =>
      view!.dispatch(view!.state.tr.setSelection(TextSelection.create(view!.state.doc, from, to)));
    select(word.from, word.to);
    run();
    select(at, at);
  }

  function setBlock(type: string) {
    if (!view) return;
    ensureLine();
    if (type === "analytic") { makeAnalytic(); return; }
    if (type === "tag") { makeCard(); return; }
    // Pocket/Hat/Block are top-level headings that a card / analytic_unit's
    // (isolating) content spec forbids, so plain setBlockType silently fails
    // when the cursor sits inside one - the "can't write a block under a card"
    // bug. setStructure handles both the normal and the locked-inside cases.
    if (type === "pocket" || type === "hat" || type === "block") { setStructure(type); return; }
    // "Body" is illegal inside a card/analytic_unit, so it needs the same
    // escape hatch - otherwise the button silently does nothing and you're
    // stuck in tag formatting with no way back to plain text.
    if (type === "paragraph") { setBody(); return; }
    const nt = schema.nodes[type];
    if (nt) setBlockType(nt)(view.state, view.dispatch);
    view.focus();
  }

  /** A brand-new doc has no lines at all, so there is nothing for Pocket, Tag
   *  or Analytic to turn into a heading until you type. Give it its empty first
   *  line, with the cursor in it. (A normal edit, so a shared doc gets it too.) */
  function ensureLine() {
    if (!view || view.state.doc.childCount > 0) return;
    const tr = view.state.tr.insert(0, schema.nodes.paragraph.create());
    tr.setSelection(TextSelection.create(tr.doc, 1));
    view.dispatch(tr);
  }

  /** "Body" - plain, unformatted text wherever the cursor is.
   *  At the doc level that's a paragraph. Inside a card / analytic_unit a
   *  paragraph is illegal (the content spec forbids it), so: a non-head line
   *  becomes the unit's own body paragraph, and the HEAD line unwraps the whole
   *  unit back into plain paragraphs - "this isn't a card after all". */
  function setBody() {
    if (!view) return;
    const { state } = view;
    if (setBlockType(schema.nodes.paragraph)(state, view.dispatch)) { view.focus(); return; }
    const rpos = state.selection.$from;
    let unitDepth = -1;
    for (let d = rpos.depth; d >= 1; d--) {
      const n = rpos.node(d).type.name;
      if (n === "card" || n === "analytic_unit") { unitDepth = d; break; }
    }
    if (unitDepth < 0) { view.focus(); return; }
    if (rpos.index(unitDepth) > 0) {
      // A cite/undertag line inside the unit → the unit's plain body type.
      setBlockType(schema.nodes.card_body)(state, view.dispatch);
      view.focus();
      return;
    }
    try {
      const unit = rpos.node(unitDepth);
      const unitFrom = rpos.before(unitDepth);
      const unitTo = rpos.after(unitDepth);
      const paras: PMNode[] = [];
      unit.forEach((child) => {
        // Textblocks (tag/analytic/card_body/cite/undertag) flatten to
        // paragraphs; anything else (a table) is kept as-is.
        paras.push(child.isTextblock ? schema.nodes.paragraph.create(null, child.content) : child);
      });
      if (!paras.length) paras.push(schema.nodes.paragraph.create());
      const tr = state.tr.replaceWith(unitFrom, unitTo, Fragment.fromArray(paras));
      tr.setSelection(TextSelection.near(tr.doc.resolve(unitFrom + 1)));
      view.dispatch(tr.scrollIntoView());
    } catch (err) {
      console.error("setBody unwrap failed", err);
    }
    view.focus();
  }

  /** Apply a top-level heading style (pocket/hat/block). When the cursor is at
   *  the doc level, this is just setBlockType. When it's trapped inside a card
   *  or analytic_unit - whose content can't hold a heading - lift the current
   *  line OUT into a new heading placed right after that unit, so the button
   *  always does something instead of quietly failing. */
  function setStructure(type: string) {
    if (!view) return;
    const nt = schema.nodes[type];
    if (!nt) return;
    const { state } = view;
    // Normal path: a directly-convertible block (top-level paragraph/cite/heading).
    if (setBlockType(nt)(state, view.dispatch)) { view.focus(); return; }
    // Locked inside an isolating card / analytic_unit - extract instead.
    const rpos = state.selection.$from;
    let unitDepth = -1;
    for (let d = rpos.depth; d >= 1; d--) {
      const name = rpos.node(d).type.name;
      if (name === "card" || name === "analytic_unit") { unitDepth = d; break; }
    }
    if (unitDepth < 0) { view.focus(); return; } // some other lock - no-op, as before
    try {
      const unit = rpos.node(unitDepth);
      const unitFrom = rpos.before(unitDepth);
      const unitTo = rpos.after(unitDepth);
      const lineIndex = rpos.index(unitDepth);
      // Index 0 is the required tag/analytic head - never remove it (that would
      // orphan the card's body). Only body lines get pulled out.
      const onHead = lineIndex === 0;
      const headingText = onHead ? "" : rpos.parent.textContent;
      const heading = nt.create(
        { id: crypto.randomUUID() },
        headingText ? [schema.text(headingText)] : undefined,
      );
      const kept: PMNode[] = [];
      unit.forEach((child, _o, i) => { if (onHead || i !== lineIndex) kept.push(child); });
      const newUnit = unit.copy(Fragment.fromArray(kept));
      const tr = state.tr.replaceWith(unitFrom, unitTo, Fragment.fromArray([newUnit, heading]));
      const headingInner = Math.min(unitFrom + newUnit.nodeSize + 1, tr.doc.content.size);
      tr.setSelection(TextSelection.near(tr.doc.resolve(headingInner)));
      view.dispatch(tr.scrollIntoView());
      view.focus();
    } catch (err) {
      console.error("setStructure extract failed", err);
      view.focus();
    }
  }

  // A tag lives inside a card; an analytic inside an analytic_unit.
  function makeCard() { makeUnit("card"); }
  function makeAnalytic() { makeUnit("analytic_unit"); }

  /** The card / analytic_unit form of a TOP-LEVEL node, keeping its inline
   *  content (highlighting, underlines, sizes) instead of flattening to plain
   *  text. Anything that isn't a unit or a textblock (a table) is left alone. */
  function asUnit(node: PMNode, unitType: "card" | "analytic_unit"): PMNode {
    const headType = unitType === "card" ? "tag" : "analytic";
    if (node.type.name === unitType) return node; // already that kind
    const head = (content: Fragment) =>
      schema.nodes[headType].create({ id: crypto.randomUUID() }, content);
    if (node.type.name === "card" || node.type.name === "analytic_unit") {
      // Swap only the head node's type - card and analytic_unit share the same
      // body content spec, so the evidence underneath carries over untouched.
      const kids: PMNode[] = [head(node.firstChild?.content ?? Fragment.empty)];
      node.forEach((child, _o, i) => { if (i !== 0) kids.push(child); });
      return schema.nodes[unitType].create(node.attrs, Fragment.fromArray(kids));
    }
    if (node.isTextblock) return schema.nodes[unitType].create(null, [head(node.content)]);
    return node;
  }

  /** Turn the selection into card(s) (tag head) or analytic_unit(s).
   *
   *  - A selection spanning several top-level nodes converts EVERY one of them,
   *    so "highlight the whole block of tags → Analytic" does what it looks like
   *    (it used to convert only the first).
   *  - A cursor/selection inside one node: at the doc level the line is replaced
   *    in place; on a unit's HEAD line the whole unit converts (tag ⇄ analytic);
   *    on a body line inside an isolating unit - where nesting is illegal and a
   *    plain replace would THROW - the line is extracted into a new sibling unit. */
  function makeUnit(unitType: "card" | "analytic_unit") {
    if (!view) return;
    const headType = unitType === "card" ? "tag" : "analytic";
    const { state } = view;
    const sel = state.selection;
    try {
      // ── multi-node selection → convert each top-level node it touches ──
      if (!sel.empty) {
        const touched: { node: PMNode; start: number; end: number }[] = [];
        state.doc.forEach((node, offset) => {
          const end = offset + node.nodeSize;
          if (end > sel.from && offset < sel.to) touched.push({ node, start: offset, end });
        });
        if (touched.length > 1) {
          const frag = Fragment.fromArray(touched.map((t) => asUnit(t.node, unitType)));
          const from = touched[0].start;
          const tr = state.tr.replaceWith(from, touched[touched.length - 1].end, frag);
          // Keep the same span selected so you can chain another action on it.
          const size = tr.doc.content.size;
          const a = tr.doc.resolve(Math.min(from + 1, size));
          const b = tr.doc.resolve(Math.max(0, Math.min(from + frag.size - 1, size)));
          tr.setSelection(TextSelection.between(a, b));
          view.dispatch(tr.scrollIntoView());
          view.focus();
          return;
        }
      }

      const rpos = sel.$from;
      let unitDepth = -1;
      for (let d = rpos.depth; d >= 1; d--) {
        const name = rpos.node(d).type.name;
        if (name === "card" || name === "analytic_unit") { unitDepth = d; break; }
      }

      if (unitDepth < 0) {
        // Top-level line - replace it in place.
        const from = rpos.before();
        const to = rpos.after();
        const tr = state.tr.replaceWith(from, to, asUnit(rpos.parent, unitType));
        tr.setSelection(TextSelection.near(tr.doc.resolve(from + 2)));
        view.dispatch(tr.scrollIntoView());
        view.focus();
        return;
      }
      // Already inside a card/analytic_unit.
      const lineIndex = rpos.index(unitDepth);
      const unit = rpos.node(unitDepth);
      const unitFrom = rpos.before(unitDepth);
      const unitTo = rpos.after(unitDepth);
      if (lineIndex === 0) {
        if (unit.type.name === unitType) { view.focus(); return; } // already that kind
        const tr = state.tr.replaceWith(unitFrom, unitTo, asUnit(unit, unitType));
        tr.setSelection(TextSelection.near(tr.doc.resolve(unitFrom + 2)));
        view.dispatch(tr.scrollIntoView());
        view.focus();
        return;
      }
      const head = schema.nodes[headType].create({ id: crypto.randomUUID() }, rpos.parent.content);
      const kept: PMNode[] = [];
      unit.forEach((child, _o, i) => { if (i !== lineIndex) kept.push(child); });
      const keptUnit = unit.copy(Fragment.fromArray(kept));
      const newUnit = schema.nodes[unitType].create(null, [head]);
      const tr = state.tr.replaceWith(unitFrom, unitTo, Fragment.fromArray([keptUnit, newUnit]));
      const headInner = Math.min(unitFrom + keptUnit.nodeSize + 2, tr.doc.content.size);
      tr.setSelection(TextSelection.near(tr.doc.resolve(headInner)));
      view.dispatch(tr.scrollIntoView());
      view.focus();
    } catch (err) {
      console.error(`makeUnit(${unitType}) failed`, err);
      view.focus();
    }
  }

  // Textblocks where CardMirror represents underline as a direct <u> rather
  // than the named "Underline" character style (see its named-style normalizer).
  const STRUCTURAL_BLOCKS = new Set(["tag", "analytic", "pocket", "hat", "block", "undertag"]);

  function inStructuralBlock(): boolean {
    if (!view) return false;
    const at = view.state.selection.$from;
    for (let d = at.depth; d >= 0; d--) {
      if (STRUCTURAL_BLOCKS.has(at.node(d).type.name)) return true;
    }
    return false;
  }

  /** True when the selection carries EITHER underline representation. */
  function underlineActive(_tick?: number): boolean {
    if (!view) return false;
    const sel = view.state.selection;
    const has = (m: (typeof schema.marks)[string] | undefined) => {
      if (!m || !view) return false;
      if (sel.empty) return !!m.isInSet(view.state.storedMarks ?? sel.$from.marks());
      return view.state.doc.rangeHasMark(sel.from, sel.to, m);
    };
    return has(schema.marks.underline_mark) || has(schema.marks.underline_direct);
  }

  /**
   * Underline toggle that can always turn itself back OFF.
   *
   * CardMirror stores underline two ways - the named `underline_mark` (body)
   * and a direct `<u>` `underline_direct` (headings) - and its normalizer
   * plugin, which keeps them from coexisting, isn't part of this editor. The
   * browser's native ⌘U removes only the direct one, so text that picked up
   * both stayed underlined with no way to clear it. Clearing BOTH whenever
   * either is present makes the toggle honest; applying the one that matches
   * the block keeps .docx round-trip correct.
   */
  function toggleUnderline() {
    if (!view) return;
    const um = schema.marks.underline_mark;
    const ud = schema.marks.underline_direct;
    const sel = view.state.selection;
    if (underlineActive()) {
      if (sel.empty) {
        let marks = view.state.storedMarks ?? sel.$from.marks();
        if (um) marks = um.removeFromSet(marks);
        if (ud) marks = ud.removeFromSet(marks);
        view.dispatch(view.state.tr.setStoredMarks(marks));
      } else {
        let tr = view.state.tr;
        if (um) tr = tr.removeMark(sel.from, sel.to, um);
        if (ud) tr = tr.removeMark(sel.from, sel.to, ud);
        view.dispatch(tr);
      }
    } else {
      const target = inStructuralBlock() ? ud : um;
      if (target) toggleMark(target)(view.state, view.dispatch);
    }
    view.focus();
  }

  function markActive(name: string, _tick?: number): boolean {
    if (!view) return false;
    const m = schema.marks[name];
    if (!m) return false;
    const sel = view.state.selection;
    if (sel.empty) return !!m.isInSet(view.state.storedMarks ?? sel.$from.marks());
    return view.state.doc.rangeHasMark(sel.from, sel.to, m);
  }

  function setHighlight(color: string) {
    if (!view) return;
    const m = schema.marks.highlight;
    if (color === "none") {
      // Clear highlight in the selection.
      const { from, to } = view.state.selection;
      view.dispatch(view.state.tr.removeMark(from, to, m));
    } else {
      // Force-apply the chosen colour (not toggle) so switching colours works.
      const { from, to } = view.state.selection;
      view.dispatch(view.state.tr.addMark(from, to, m.create({ color })));
    }
    view.focus();
  }

  const HL_COLORS = [
    { name: "yellow", css: "#ffff00" },
    { name: "green", css: "#00ff00" },
    { name: "cyan", css: "#00ffff" },
    { name: "magenta", css: "#ff00ff" },
    { name: "blue", css: "#4d7bff" },
    { name: "lightGray", css: "#c0c0c0" },
  ];

  /** The color F11 and the Highlight button use: the last one you picked. */
  let hlColor = $state(
    (typeof localStorage !== "undefined" && localStorage.getItem("doc.hlColor")) || "yellow",
  );
  const hlCss = $derived(HL_COLORS.find((c) => c.name === hlColor)?.css ?? "#ffff00");
  function pickHighlight(color: string) {
    hlColor = color;
    try { localStorage.setItem("doc.hlColor", color); } catch { /* not remembered */ }
    pop = null;
    setHighlight(color);
  }
  /** F11: on, and off again if the whole selection already has this color. */
  function toggleHighlight() {
    if (!view) return;
    const tr = toggleHighlightTr(view.state, hlColor);
    if (tr) view.dispatch(tr);
    else flash("Select the words to highlight first");
    view.focus();
  }

  // ── toolbar: labeled structure + read-marking buttons (CardMirror layout) ──
  // `action` ties
  // each button to a configurable keybind in settings.
  const STYLES: { type: string; label: string; action: ActionId }[] = [
    { type: "pocket", label: "Pocket", action: "docPocket" },
    { type: "hat", label: "Hat", action: "docHat" },
    { type: "block", label: "Block", action: "docBlock" },
    { type: "tag", label: "Tag", action: "docTag" },
    { type: "analytic", label: "Analytic", action: "docAnalytic" },
    { type: "undertag", label: "Undertag", action: "docUndertag" },
  ];
  const READ_MARKS: { mark: string; label: string; action: ActionId }[] = [
    { mark: "cite_mark", label: "Cite", action: "docCite" },
    { mark: "underline_mark", label: "Underline", action: "docUnderline" },
    { mark: "emphasis_mark", label: "Emphasis", action: "docEmphasis" },
  ];

  // ── toolbar fit ─────────────────────────────────────────────────
  // Measured rather than guessed from a width. Each step gives up the least
  // useful thing next; what leaves the bar is in the ⋯ menu.
  //   1 key names on the buttons   2 the row of highlight colors (the ▾ has them)
  //   3 words beside Maximize / Pop out   4 Export, and the word "Quick"
  //   5 B I S   6 Undertag, Clear, Send   7 Maximize, Pop out   8 smaller letters
  // ONE row is worth the first four (nothing there is lost, it all lives in a
  // menu or keeps its icon): a second row that is half empty is wasted space.
  // Past that, two rows, packed from the left.
  const BAR_STEPS = 8;
  const ONE_ROW_STEPS = 4;
  let twoRows = $state(false);
  let rootEl = $state<HTMLDivElement>();
  let barEl = $state<HTMLDivElement>();
  let step = $state(0);
  let fitTimer: ReturnType<typeof setTimeout> | undefined;
  function fit() {
    if (!rootEl || !barEl?.offsetWidth) return;
    barEl.classList.remove("two");
    for (let n = 0; n <= ONE_ROW_STEPS; n++) {
      setStep(rootEl, n, BAR_STEPS);
      if (rowCount(barEl) <= 1 && barEl.scrollWidth <= barEl.clientWidth) { step = n; twoRows = false; return; }
    }
    barEl.classList.add("two");
    step = fitRows(rootEl, barEl, BAR_STEPS, 2);
    twoRows = true;
  }
  // ⚠ setTimeout, not requestAnimationFrame: rAF never fires in a window that
  // isn't drawing, and the bar must be right the moment it is shown again.
  function scheduleFit() {
    clearTimeout(fitTimer);
    fitTimer = setTimeout(fit, 0);
  }
  $effect(() => {
    if (!barEl) return;
    fit();
    const ro = new ResizeObserver(scheduleFit);
    ro.observe(barEl);
    void document.fonts?.ready.then(scheduleFit);
    return () => { ro.disconnect(); clearTimeout(fitTimer); };
  });
  $effect(() => {
    // Anything that changes a button's width.
    void settings.compactDoc; void settings.toolbarStyle; void settings.keymap; void expanded; void poppedOut;
    scheduleFit();
  });

  /** A menu opens under its button, kept inside the pane. */
  let popX = $state(0);
  function togglePop(which: "hl" | "more", e: MouseEvent) {
    const b = e.currentTarget as HTMLElement;
    popX = b.getBoundingClientRect().left - (barEl?.getBoundingClientRect().left ?? 0);
    pop = pop === which ? null : which;
    fitPop();
  }
  /** How tall a toolbar menu may be: the room between the toolbar and the
   *  bottom of this pane, measured. (It was the window's height less a guess,
   *  so in a short pane - split screen, or the doc under the flow - the end of
   *  the ⋯ menu hung below the pane, cut off where no scrolling could reach.) */
  let popMaxH = $state(400);
  function fitPop() {
    if (!rootEl || !barEl) return;
    const root = rootEl.getBoundingClientRect();
    const bar = barEl.getBoundingClientRect();
    const scale = rootEl.offsetHeight ? root.height / rootEl.offsetHeight : 1;
    popMaxH = Math.max(80, Math.floor((root.bottom - bar.bottom) / (scale || 1)) - 10);
  }
  $effect(() => {
    if (!pop) return;
    window.addEventListener("resize", fitPop);
    return () => window.removeEventListener("resize", fitPop);
  });
  function fromMenu(fn: () => void) { pop = null; fn(); }

  // ── CardMirror card tools (condense, reference, links) ─────────
  /** Run a CardMirror command on the doc; say so when it had nothing to do. */
  function runCm(cmd: Command, nothing: string) {
    if (!view) return;
    if (isReading(view.state)) { flash("Turn off read mode first"); return; }
    if (!cmd(view.state, view.dispatch)) flash(nothing);
    view.focus();
  }
  /** Squash the card into one paragraph, with small ¶ marks where the breaks
   *  were, so Uncondense can put them back. */
  const condenseCard = () =>
    runCm(condenseMerge({ withPilcrows: true, headingMode: "respect" }), "Put the cursor in a card (or select text) to condense");
  const uncondenseCard = () => runCm(uncondense(), "Nothing condensed here");
  const prevCite = () => runCm(copyPreviousCite(), "No cite above to copy");
  /** Number the card you're in (or every card you've selected); again to undo. */
  function numberCards(role: "number" | "sub") {
    if (!view) return;
    const tr = setRoleTr(view.state, cardsInScope(view.state), role);
    if (!tr) { flash("Put the cursor in a card first"); return; }
    view.dispatch(tr);
    view.focus();
  }
  function restartNumbering() {
    if (!view) return;
    const r = toggleRestartTr(view.state);
    if (!r) { flash("Put the cursor in a card or block first"); return; }
    view.dispatch(r.tr);
    flash(r.what);
    view.focus();
  }
  const removeLinks: Command = (state, dispatch) => {
    const link = schema.marks.link;
    const { empty, from: a, to: b } = state.selection;
    const from = empty ? 0 : a, to = empty ? state.doc.content.size : b;
    if (!state.doc.rangeHasMark(from, to, link)) return false;
    dispatch?.(state.tr.removeMark(from, to, link));
    return true;
  };
  /** Point size of a run: its own size if set, else its paragraph style's. */
  function ptOf(node: PMNode | null, parent: PMNode): number {
    const size = node?.marks.find((m) => m.type.name === "font_size");
    if (size) return Number(size.attrs.halfPoints) / 2;
    return ({ pocket: 26, hat: 22, block: 16, tag: 13, analytic: 13, undertag: 11 } as Record<string, number>)[parent.type.name] ?? 11;
  }
  /** CardMirror's Create Reference: the selected lines of a card, small and
   *  gray-shaded under a <<CITE FOR REFERENCE>> line, on the clipboard. */
  async function copyReference() {
    if (!view) return;
    const r = await createReference(view.state, ptOf, {
      includeHeading: true, delimiter: "<<", includeCite: true, customHeading: "",
      headingBold: false, headingItalic: false, headingEmphasized: false, headingUnderlined: false,
      shrink: true, shrinkPt: 3, highlightMode: "shading", useGray50: false,
    });
    flash(r === "copied" ? "Reference copied - paste it where you want it"
      : r === "invalid-selection" ? "Select some lines of one card first" : "Couldn't copy - try again");
  }

  /** "Pocket (Ctrl+1 / F4)" */
  function tip(label: string, action: ActionId): string {
    const keys = settings.keymap[action];
    return keys?.length ? `${label} (${combosLabel(keys, settings.isMac)})` : label;
  }

  /** The current key label for an action (first binding), for toolbar hints.
   *  Reads settings so the toolbar updates the instant you rebind in Settings. */
  function keyHint(action: ActionId): string {
    const b = settings.keymap[action]?.[0];
    return b ? comboLabel(b, settings.isMac) : "";
  }

  /** Backspace at the very START of a NON-empty Pocket / Hat / Block turns it
   *  back into ordinary body text. Without this, backspacing out of the front of
   *  a heading did nothing at all - the only way to undo a mis-styled heading was
   *  to find the style buttons. Deliberately scoped to the three container
   *  headings: tags and analytics have their own boundary rules.
   *
   *  Runs AFTER backspaceEmptyBlock in the chain, which is what you want - that
   *  one only fires on an EMPTY block (it bails on `content.size !== 0`), so the
   *  two never contend: empty heading → removed, typed-in heading → body text. */
  function backspaceHeadingToBody(
    state: EditorState,
    dispatch?: (tr: Transaction) => void,
  ): boolean {
    const sel = state.selection;
    if (!(sel instanceof TextSelection) || !sel.empty) return false;
    const at = sel.$from;
    if (at.parentOffset !== 0) return false;
    if (!["pocket", "hat", "block"].includes(at.parent.type.name)) return false;
    return setBlockType(schema.nodes.paragraph)(state, dispatch);
  }

  /** Backspace/Delete on an EMPTY heading/tag removes it. Base Backspace can't:
   *  an empty pocket/hat/block renders as a stuck box, and an empty tag as an
   *  un-deletable "(untitled)" card. Returns false for non-empty blocks so
   *  normal character deletion is untouched. */
  function backspaceEmptyBlock(
    state: EditorState,
    dispatch?: (tr: Transaction) => void,
  ): boolean {
    const sel = state.selection;
    if (!(sel instanceof TextSelection) || !sel.empty) return false;
    const at = sel.$from;
    // Only act at the very start of a completely empty block.
    if (at.parentOffset !== 0 || at.parent.content.size !== 0) return false;
    if (at.parent.type === schema.nodes.paragraph) return false; // let base handle

    // 1) Empty heading (pocket/hat/block/analytic/undertag) → plain paragraph,
    //    so the box disappears and it becomes a normal, deletable line.
    if (setBlockType(schema.nodes.paragraph)(state, dispatch)) return true;

    // 2) Empty tag inside a card / analytic_unit that is ITSELF entirely empty
    //    → delete the whole stub node (never destroys a card with real body).
    for (let d = at.depth - 1; d >= 0; d--) {
      const node = at.node(d);
      if (node.type.name === "card" || node.type.name === "analytic_unit") {
        if (node.textContent.trim() !== "") return false; // has real content - keep it
        if (dispatch) {
          dispatch(state.tr.delete(at.before(d), at.after(d)).scrollIntoView());
        }
        return true;
      }
    }
    return false;
  }

  /**
   * Capture what `~` sends to the speech doc, as CardMirror node JSON:
   * - an explicit text selection → exactly what's selected;
   * - the cursor on a HEADING (pocket/hat/block) → that heading plus everything
   *   beneath it, up to (not including) the next heading at the same-or-shallower
   *   level - i.e. the whole hat, or the whole block, and nothing else;
   * - the cursor on a single card/analytic (or loose body) → just that one node.
   */
  function captureForTilde(): unknown[] {
    if (!view) return [];
    try {
      const sel = view.state.selection;
      if (!sel.empty) {
        const out: unknown[] = [];
        sel.content().content.forEach((n) => out.push(n.toJSON()));
        return out;
      }
      if (sel.$from.depth === 0) return [];
      const doc = view.state.doc;
      const anchorIdx = sel.$from.index(0);
      const anchor = doc.child(anchorIdx);
      const rank = topLevelRank(anchor.type.name);
      // A card/analytic unit or a loose body node → send only that node.
      if (rank === undefined || rank >= 4) return [anchor.toJSON()];
      // A heading → send it plus every following node deeper than it, stopping
      // at the next sibling heading of the same or a shallower level.
      const out: unknown[] = [anchor.toJSON()];
      for (let i = anchorIdx + 1; i < doc.childCount; i++) {
        const child = doc.child(i);
        const r = topLevelRank(child.type.name);
        if (r !== undefined && r <= rank) break;
        out.push(child.toJSON());
      }
      return out;
    } catch (err) {
      console.error("captureForTilde failed", err);
      return [];
    }
  }

  /**
   * Doc → flow: what Alt+Z sends. A selection inside one line → exactly that
   * text. Otherwise every top-level node the cursor/selection touches: a card
   * → its tag plus the author from its cite ("[Smith 24]"), an analytic → its
   * text, a heading or body line → its text. Empty lines are skipped.
   */
  function captureForFlow(): FlowLine[] {
    if (!view) return [];
    const state = view.state;
    const sel = state.selection;
    const kindOf = (n: PMNode | null | undefined): FlowLine["kind"] =>
      n?.type.name === "card" ? "card" : n?.type.name === "analytic_unit" ? "analytic" : null;
    const clean = (s: string) => s.replace(/\s+/g, " ").trim();
    if (!sel.empty && sel.$from.sameParent(sel.$to)) {
      const text = clean(state.doc.textBetween(sel.from, sel.to, " "));
      return text ? [{ text, kind: sel.$from.depth ? kindOf(sel.$from.node(1)) : null }] : [];
    }
    const out: FlowLine[] = [];
    const from = sel.from;
    const to = Math.max(sel.to, sel.from + 1);
    state.doc.forEach((node, pos) => {
      if (pos + node.nodeSize <= from || pos >= to) return;
      const kind = kindOf(node);
      let text = clean(kind ? (node.firstChild?.textContent ?? "") : node.textContent);
      if (kind === "card") {
        let cite = "";
        node.descendants((d) => {
          if (cite) return false;
          if (d.isText && d.marks.some((m) => m.type.name === "cite_mark")) cite = clean(d.text ?? "");
          return true;
        });
        if (cite && cite.length <= 40) text = text ? `${text} [${cite}]` : cite;
      }
      if (text) out.push({ text, kind });
    });
    return out;
  }

  /** Insert CardMirror node JSON at the cursor (after the current top-level
   *  node), keeping images. Used by "send to speech" and at-cursor sends. */
  export function insertCMAtCursor(nodes: unknown[]) {
    if (!view || !nodes.length) return;
    try {
      nodes.forEach(stripBlankRunMarks);
      insertPMAtCursor(nodes.map((j) => schema.nodeFromJSON(j as never)));
    } catch (err) {
      console.error("insertCMAtCursor failed", err);
    }
  }

  /** Insert CardMirror node JSON at the CURSOR of a doc that may be a background
   *  tab (not currently shown). Targets that doc's cached editor state so the
   *  cards land where its cursor last was. Returns the updated content JSON to
   *  persist, or null if there's no cached state (the doc was never opened this
   *  session) - the caller should then fall back to appending at the end. */
  export function insertCMAtCachedCursor(id: string, nodes: unknown[]): unknown | null {
    if (!view || !nodes.length) return null;
    if (id === currentDocId) { insertCMAtCursor(nodes); return getDocJSON(); }
    const base = hiddenState(id);
    if (!base) return null;
    try {
      nodes.forEach(stripBlankRunMarks);
      const tr = insertHere(base, nodes.map((j) => schema.nodeFromJSON(j as never)));
      dispatchTo(id, tr);
      return docShare.packed(id) ?? hiddenState(id)!.doc.toJSON();
    } catch (err) {
      console.error("insertCMAtCachedCursor failed", err);
      return null;
    }
  }

  /** Send to a doc that hasn't been opened yet this session (so it has no
   *  editor to insert into): load it as one, add the cards at its end as an
   *  ordinary edit, and keep it. Opening the doc then shows that same editor,
   *  so Ctrl+Z takes the cards back out. (Written straight into the saved file
   *  instead, the send could never be undone.) Returns the content to save. */
  export function insertCMIntoStored(id: string, content: unknown, nodes: unknown[]): unknown | null {
    if (!view || !nodes.length || id === currentDocId) return null;
    try {
      nodes.forEach(stripBlankRunMarks);
      const base = buildState(content);
      const at = base.apply(base.tr.setSelection(PMSelection.atEnd(base.doc)));
      const tr = insertHere(at, nodes.map((j) => schema.nodeFromJSON(j as never)));
      cacheState(id, at.apply(tr));
      return hiddenState(id)!.doc.toJSON();
    } catch (err) {
      console.error("insertCMIntoStored failed", err);
      return null;
    }
  }

  /** Insert a DocNode (adapter path) at the cursor. */
  export function insertNodeAtCursor(node: DocNode) {
    if (!view) return;
    try {
      insertPMAtCursor(nodesFromDocNode(node));
    } catch (err) {
      console.error("insertNodeAtCursor failed", err);
    }
  }

  /** Insert top-level PM nodes after the current node, and move the cursor past
   *  them so successive inserts stack in order. */
  function insertPMAtCursor(pm: PMNode[]) {
    if (!view || !pm.length) return;
    view.dispatch(allowInRead(insertHere(view.state, pm).scrollIntoView()));
    view.focus();
  }

  /** Where sent cards go: right after the line the cursor is on. If that line
   *  is an empty one, they take its place, so no blank gap is left above them.
   *  The cursor then sits at the END of the last one sent, so the next send
   *  lands right after it (it used to jump into the heading below, and the
   *  next cards went under that heading instead). */
  function insertHere(state: EditorState, pm: PMNode[]): Transaction {
    const frag = Fragment.fromArray(pm);
    const sel = state.selection;
    const at = sel.$from;
    let from = at.depth > 0 ? at.after(1) : sel.from;
    let to = from;
    if (at.depth > 0) {
      const line = at.node(1);
      if (line.type.name === "paragraph" && line.content.size === 0) { from = at.before(1); to = at.after(1); }
    }
    const tr = state.tr.replaceWith(from, to, frag);
    const end = Math.min(from + frag.size, tr.doc.content.size);
    tr.setSelection(TextSelection.near(tr.doc.resolve(end), -1));
    return tr;
  }

  /** Route a doc keydown through the configurable keymap. Returns true (and lets
   *  ProseMirror preventDefault) when the event matched a doc action. */
  function docKeydown(e: KeyboardEvent): boolean {
    stopPlacing(); // you're moving: stop steering the scroll
    const rk = settings.keymap;
    if (matchesAny(e, rk.docReadMode)) { setReadMode(!readMode); return true; }
    if (matchesAny(e, rk.docPrevHeading)) return jump(-1);
    if (matchesAny(e, rk.docNextHeading)) return jump(1);
    if (matchesAny(e, rk.docMarker)) { dropMarker(); return true; }
    // Zoom keybinds act on the surface you're in - in the doc they zoom the
    // PAGE, not the flow. Same rebindable actions the flow uses, and the
    // keyboard fallback for a touchpad pinch the webview never forwards.
    if (matchesAny(e, settings.keymap.zoomReset)) { e.preventDefault(); settings.docZoomReset(); return true; }
    if (matchesAny(e, settings.keymap.zoomIn)) { e.preventDefault(); settings.docZoomIn(); return true; }
    if (matchesAny(e, settings.keymap.zoomOut)) { e.preventDefault(); settings.docZoomOut(); return true; }
    // FIXED (unchangeable) - ` / ~ sends the current card/selection to the
    // speech doc at the cursor, like CardMirror/Verbatim "send to speech".
    if (onTilde && (e.key === "`" || e.key === "~") && !e.metaKey && !e.ctrlKey && !e.altKey) {
      onTilde(captureForTilde());
      return true;
    }
    // Rebindable variant - send to the speech doc AT ITS CURSOR (` = end).
    if (onTildeCursor && matchesAny(e, settings.keymap.sendToSpeechCursor)) {
      onTildeCursor(captureForTilde());
      return true;
    }
    // Doc → flow (Alt+Z): the tag you're on goes into the selected flow cell.
    if (matchesAny(e, settings.keymap.docSaveAs)) { openSaveAs(); return true; }
    if (onToFlow && matchesAny(e, settings.keymap.sendLineToFlow)) {
      onToFlow(captureForFlow());
      return true;
    }
    // Read mode: everything above still works. Below here is editing, so it
    // doesn't. Space or Enter marks where you stopped.
    if (readMode) {
      if (matchesAny(e, rk.docFind)) { openSearch(); return true; }
      const mod = e.metaKey || e.ctrlKey;
      if (!mod && !e.altKey && (e.key === " " || e.key === "Enter")) { dropMarker(); return true; }
      if (mod && !e.shiftKey && /^[ac]$/i.test(e.key)) return false; // select all, copy
      return !/^(Arrow|Page|Home|End|Escape|Shift|Control|Alt|Meta)/.test(e.key);
    }
    // Undo/redo - handled explicitly here (this runs before every other keymap)
    // so the doc always undoes its OWN history, never the flow's, regardless of
    // plugin ordering or which surface the window's key handler thinks is active.
    if ((e.metaKey || e.ctrlKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (k === "z" && !e.shiftKey) { if (view) undo(view.state, view.dispatch); return true; }
      if ((k === "z" && e.shiftKey) || k === "y") { if (view) redo(view.state, view.dispatch); return true; }
      // ⌘/Ctrl+U must be OURS. Left to the browser it applies a native <u>,
      // a second underline representation our toggle can't see - which is how
      // text ended up permanently underlined with no way to switch it off.
      if (k === "u") { toggleUnderline(); return true; }
    }
    const km = settings.keymap;
    const hit = (fn: () => void) => { fn(); return true; };
    if (matchesAny(e, km.docBody)) return hit(() => setBlock("paragraph"));
    if (matchesAny(e, km.docPocket)) return hit(() => setBlock("pocket"));
    if (matchesAny(e, km.docHat)) return hit(() => setBlock("hat"));
    if (matchesAny(e, km.docBlock)) return hit(() => setBlock("block"));
    if (matchesAny(e, km.docTag)) return hit(() => setBlock("tag"));
    if (matchesAny(e, km.docAnalytic)) return hit(() => setBlock("analytic"));
    if (matchesAny(e, km.docUndertag)) return hit(() => setBlock("undertag"));
    if (matchesAny(e, km.docCite)) return hit(() => mark("cite_mark"));
    if (matchesAny(e, km.docEmphasis)) return hit(() => mark("emphasis_mark"));
    if (matchesAny(e, km.docUnderline)) return hit(() => onWord(toggleUnderline));
    if (matchesAny(e, km.docClearFormat)) return hit(() => onWord(clearMarks));
    if (matchesAny(e, km.docBold)) return hit(() => mark("bold"));
    if (matchesAny(e, km.docItalic)) return hit(() => mark("italic"));
    if (matchesAny(e, km.docFind)) return hit(() => openSearch());
    if (matchesAny(e, km.docReplace)) return hit(() => openSearch(true));
    if (matchesAny(e, km.docCondense)) return hit(condenseCard);
    if (matchesAny(e, km.docUncondense)) return hit(uncondenseCard);
    if (matchesAny(e, km.docPrevCite)) return hit(prevCite);
    if (matchesAny(e, km.docQuickCards)) return hit(() => (quickOpen = true));
    if (matchesAny(e, km.docHighlight)) return hit(toggleHighlight);
    if (matchesAny(e, km.docShrink)) return hit(() => shrink(false));
    if (matchesAny(e, km.docRegrow)) return hit(() => shrink(true));
    if (matchesAny(e, km.docMoveUp)) return hit(() => moveCard(-1));
    if (matchesAny(e, km.docMoveDown)) return hit(() => moveCard(1));
    return false;
  }

  function jump(dir: -1 | 1): boolean {
    const pos = view && headingJump(view.state, dir);
    if (pos != null) scrollToPos(pos);
    return true;
  }
  function dropMarker() {
    const tr = view && markerTr(view.state);
    if (view && tr) view.dispatch(allowInRead(tr));
    view?.focus();
  }
  function shrink(regrow: boolean) {
    if (!view) return;
    const tr = shrinkTr(view.state, regrow);
    if (tr) view.dispatch(tr);
    else flash("No unread text here to shrink");
    view.focus();
  }
  function moveCard(dir: -1 | 1) {
    if (!view) return;
    const tr = moveUnit(view.state, dir);
    if (tr) view.dispatch(tr.scrollIntoView());
    view.focus();
  }

  // The active heading style at the cursor - for button highlighting. A tag /
  // analytic lives inside a card / analytic_unit, so walk the ancestor chain.
  // `_tick` is unused but, passed from the template, makes the call re-run when
  // the selection changes (Svelte tracks the reactive read at the call site).
  function blockActive(type: string, _tick?: number): boolean {
    if (!view) return false;
    const resolved = view.state.selection.$from;
    for (let d = resolved.depth; d >= 0; d--) {
      if (resolved.node(d).type.name === type) return true;
    }
    return false;
  }

  /** ⌘← - strip all read/format marks from the selection (CardMirror "Clear"). */
  function clearMarks() {
    if (!view) return;
    const { from, to, empty } = view.state.selection;
    if (empty) { view.focus(); return; }
    let tr = view.state.tr;
    for (const n of ["emphasis_mark", "cite_mark", "underline_mark", "underline_direct", "bold", "italic", "strikethrough", "highlight"]) {
      if (schema.marks[n]) tr = tr.removeMark(from, to, schema.marks[n]);
    }
    view.dispatch(tr);
    view.focus();
  }

  // ── find-in-doc (⌘F) ───────────────────────────────────────────
  let searchOpen = $state(false);
  let searchQuery = $state("");
  let searchCount = $state(0);
  let searchIndex = $state(0);
  let searchCapped = $state(false);
  let searchInputEl = $state<HTMLInputElement>();
  // Options, as in CardMirror / Word.
  let findCase = $state(false);
  let findWord = $state(false);
  /** "Only in the selection": the stretch you had selected, kept up to date
   *  through edits by the search plugin. */
  let findIn = $state<Span | null>(null);
  let replaceOpen = $state(false);
  let replaceText = $state("");
  let replaceInputEl = $state<HTMLInputElement>();

  function findOpts(): FindOpts {
    return { caseSensitive: findCase, wholeWord: findWord, within: findIn };
  }
  function openSearch(replace = false) {
    searchOpen = true;
    if (replace) replaceOpen = true;
    queueMicrotask(() => {
      const el = replace && searchQuery ? replaceInputEl : searchInputEl;
      el?.focus();
      el?.select();
    });
    if (searchQuery) { searchFresh = true; runSearch(0); }
  }
  function toggleFindOpt(which: "case" | "word" | "sel") {
    if (which === "case") findCase = !findCase;
    else if (which === "word") findWord = !findWord;
    else if (findIn) findIn = null;
    else {
      const sel = view?.state.selection;
      if (!sel || sel.empty) { flash("Select the part of the doc to search first"); return; }
      findIn = { from: sel.from, to: sel.to };
    }
    if (searchQuery.trim()) runSearch(0);
    searchInputEl?.focus();
  }
  /** Lowest index whose match starts at or after pos. */
  function matchAfter(pos: number): number {
    const ms = searchKey.getState(view!.state)?.matches ?? [];
    let lo = 0, hi = ms.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (ms[mid].from < pos) lo = mid + 1; else hi = mid; }
    return lo;
  }
  /** Replace the match you're on and go to the next one. */
  function replaceOne() {
    if (!view) return;
    if (readMode) { flash("Turn off read mode to replace"); return; }
    const st = searchKey.getState(view.state);
    if (searchTimer || !st?.query || st.query !== searchQuery || !st.matches.length) { runSearch(0); return; }
    const m = st.matches[st.index];
    if (!m) return;
    const tr = view.state.tr;
    if (replaceText) tr.insertText(replaceText, m.from, m.to);
    else tr.delete(m.from, m.to);
    const end = tr.mapping.map(m.to);
    view.dispatch(tr);
    searchFresh = false;
    const left = searchKey.getState(view.state)?.matches.length ?? 0;
    if (!left) { searchCount = 0; searchIndex = 0; flash("That was the last one"); return; }
    goToMatch({}, matchAfter(end));
  }
  function replaceAll() {
    if (!view || !searchQuery.trim()) return;
    if (readMode) { flash("Turn off read mode to replace"); return; }
    const opts = { ...findOpts(), within: searchKey.getState(view.state)?.opts.within ?? findIn };
    const r = replaceAllTr(view.state, searchQuery, opts, replaceText);
    if (!r) { flash("Nothing to replace"); return; }
    view.dispatch(r.tr);
    flash(`Replaced ${r.count.toLocaleString()}`, true);
    runSearch(0);
  }
  function onReplaceKey(e: KeyboardEvent) {
    if (e.key === "Enter") { e.preventDefault(); if (e.ctrlKey || e.metaKey) replaceAll(); else replaceOne(); }
    else if (e.key === "Escape") { e.preventDefault(); closeSearch(); }
  }
  function closeSearch() {
    searchOpen = false;
    findIn = null;
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
    if (view) view.dispatch(view.state.tr.setMeta(searchKey, { query: "" } satisfies SearchMeta));
    searchCount = 0;
    view?.focus();
  }
  /** Short queries match a huge number of places, so wait a moment longer for
   *  the next letter before searching (CardMirror's timings). */
  let searchTimer: ReturnType<typeof setTimeout> | null = null;
  let searchPending = $state(false);
  function onSearchInput() {
    searchFresh = true;
    if (searchTimer) clearTimeout(searchTimer);
    searchTimer = null;
    const n = searchQuery.trim().length;
    if (!n) { runSearch(0); return; }
    const wait = n === 1 ? 400 : n === 2 ? 250 : n === 3 ? 150 : 60;
    searchPending = true;
    searchTimer = setTimeout(() => { searchTimer = null; runSearch(0); }, wait);
  }

  /** The part of the doc on screen, give or take a couple of cards: the only
   *  place find draws its highlights. */
  function screenSpan(): Span {
    const v = view!;
    const doc = v.state.doc;
    const kids = v.dom.children;
    const box = v.dom.closest(".doc-scroll");
    if (!box || kids.length !== doc.childCount || !doc.childCount) {
      const at = v.state.selection.from;
      return { from: Math.max(0, at - 30000), to: Math.min(doc.content.size, at + 30000) };
    }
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
    const a = Math.max(0, firstBelow(pane.top) - 2);
    const b = Math.min(doc.childCount, firstBelow(pane.bottom) + 3);
    let pos = 0, from = 0, to = doc.content.size;
    for (let i = 0; i < doc.childCount; i++) {
      if (i === a) from = pos;
      pos += doc.child(i).nodeSize;
      if (i === b - 1) { to = pos; break; }
    }
    return { from, to };
  }
  /** As you scroll with find open, the highlights follow the screen. */
  let winTimer: ReturnType<typeof setTimeout> | null = null;
  function onDocScroll() {
    if (!searchOpen || winTimer || !view) return;
    winTimer = setTimeout(() => {
      winTimer = null;
      if (!view || !searchOpen) return;
      const st = searchKey.getState(view.state);
      if (!st?.query || !st.matches.length) return;
      const win = screenSpan();
      if (win.from === st.win.from && win.to === st.win.to) return;
      view.dispatch(view.state.tr.setMeta(searchKey, { win } satisfies SearchMeta).setMeta("addToHistory", false));
    }, 60);
  }
  /** Scroll the doc so `pos` is comfortably on screen.
   *
   *  ProseMirror's own `tr.scrollIntoView()` can't do this for find: while the
   *  find bar is open the DOM selection lives in the SEARCH INPUT, so PM starts
   *  its scroll-parent walk from that input - which is a sibling of the doc's
   *  scroller, not inside it - and nothing scrolls at all. */
  function scrollPosIntoView(pos: number) {
    const box = view?.dom.closest(".doc-scroll");
    if (!view || !box) return;
    const index = view.state.doc.resolve(pos).index(0);
    const card = view.dom.children[index];
    if (!card) return;
    // Prefer the rendered highlight's own rect - it's the exact thing the user
    // is looking for.
    const hit = view.dom.querySelector(".doc-find.current") ?? card;
    const r = hit.getBoundingClientRect();
    const pane = box.getBoundingClientRect();
    const margin = Math.min(120, pane.height / 3);
    if (r.top >= pane.top + margin && r.bottom <= pane.bottom - margin) return;
    // The card goes wherever puts the hit a third of the way down.
    goToPlace({ index, offset: margin - (r.top - card.getBoundingClientRect().top) });
  }

  /** Find the current query and land on match `index`. */
  function runSearch(index: number) {
    if (!view) return;
    if (searchTimer) { clearTimeout(searchTimer); searchTimer = null; }
    searchPending = false;
    // "In selection" follows your edits: take the plugin's up-to-date copy.
    const within = findIn ? (searchKey.getState(view.state)?.opts.within ?? findIn) : null;
    findIn = within;
    const opts = { ...findOpts(), within };
    const { matches, capped } = findMatches(view.state.doc, searchQuery, null, undefined, opts);
    goToMatch({ query: searchQuery, matches, capped, opts }, index);
  }
  /** Land on match `index` (wrapping), in one transaction: no rescan. */
  function goToMatch(meta: SearchMeta, index: number) {
    if (!view) return;
    const st = searchKey.getState(view.state);
    const matches = meta.matches ?? st?.matches ?? [];
    const n = matches.length;
    const i = n ? ((index % n) + n) % n : 0;
    const m = matches[i];
    const tr = view.state.tr;
    if (m) tr.setSelection(TextSelection.create(view.state.doc, m.from, m.to));
    tr.setMeta(searchKey, { ...meta, index: i, win: screenSpan() } satisfies SearchMeta);
    tr.setMeta("addToHistory", false);
    view.dispatch(tr);
    const now = searchKey.getState(view.state);
    searchCount = now?.matches.length ?? 0;
    searchCapped = !!now?.capped;
    searchIndex = now?.index ?? 0;
    // PM updates the DOM synchronously in updateState, so the "current" match
    // decoration already exists - scroll now rather than from a rAF, which
    // never fires while the pane/window isn't compositing (a background or
    // popped-out doc would silently never scroll).
    if (m) scrollPosIntoView(m.from);
  }
  /** True while the current query hasn't been navigated yet - so the FIRST
   *  Enter lands on match 1 (the thing you just searched for) instead of
   *  skipping to match 2, which typing-ahead had already selected. */
  let searchFresh = true;
  function stepSearch(dir: number) {
    // Enter before the pause ran out: search now.
    if (searchTimer || searchCount === 0 || searchKey.getState(view!.state)?.query !== searchQuery) {
      searchFresh = false;
      runSearch(0);
      return;
    }
    if (searchFresh && dir > 0) {
      searchFresh = false;
      goToMatch({}, searchIndex); // stay on the first hit, just take me there
      return;
    }
    searchFresh = false;
    goToMatch({}, searchIndex + dir);
  }
  function onSearchKey(e: KeyboardEvent) {
    if (e.key === "Enter") { e.preventDefault(); stepSearch(e.shiftKey ? -1 : 1); }
    else if (e.key === "Escape") { e.preventDefault(); closeSearch(); }
    else if (e.altKey && e.key.toLowerCase() === "c") { e.preventDefault(); toggleFindOpt("case"); }
    else if (e.altKey && e.key.toLowerCase() === "w") { e.preventDefault(); toggleFindOpt("word"); }
    else if (e.altKey && e.key.toLowerCase() === "l") { e.preventDefault(); toggleFindOpt("sel"); }
    else if ((e.ctrlKey || e.metaKey) && e.key.toLowerCase() === "h") { e.preventDefault(); replaceOpen = true; queueMicrotask(() => replaceInputEl?.focus()); }
  }

  // ── standardize highlighting (CardMirror uniHighlight) ─────────
  // Rewrite every highlighted run to one color (or strip all when target=null),
  // optionally leaving one "exception" color untouched.
  /** Which toolbar menu is open. */
  let pop = $state<"hl" | "more" | null>(null);
  let stdExcept = $state<string>(""); // "" = no exception

  function standardizeHighlight(target: string | null) {
    if (!view) return;
    const hl = schema.marks.highlight;
    let tr = view.state.tr;
    // Marks don't change node sizes, so original positions stay valid.
    view.state.doc.descendants((node, pos) => {
      if (!node.isText) return true;
      const m = node.marks.find((mk) => mk.type === hl);
      if (!m) return true;
      if (stdExcept && String(m.attrs.color) === stdExcept) return true; // keep exception
      const from = pos;
      const to = pos + node.nodeSize;
      tr = tr.removeMark(from, to, hl);
      if (target) tr = tr.addMark(from, to, hl.create({ color: target }));
      return true;
    });
    if (tr.docChanged) view.dispatch(tr.scrollIntoView());
    pop = null;
    view.focus();
  }

  let readMode = $state(false);
  /** A line in the status bar, with an optional Undo. */
  let notice = $state<{ text: string; undo: boolean } | null>(null);
  let noticeTimer: ReturnType<typeof setTimeout> | undefined;
  function flash(text: string, canUndo = false) {
    notice = { text, undo: canUndo };
    clearTimeout(noticeTimer);
    noticeTimer = setTimeout(() => (notice = null), canUndo ? 8000 : 2500);
  }
  function undoNotice() {
    if (view) undo(view.state, view.dispatch);
    notice = null;
    view?.focus();
  }
  let quickOpen = $state(false);

  // Drop analytics (own analysis) before export: whole analytic_units, and
  // any analytic heading inside a card. Mirrors CardMirror's stripAnalytics.
  function stripAnalytics(doc: PMNode): PMNode {
    const out: PMNode[] = [];
    doc.forEach((child) => {
      if (child.type.name === "analytic_unit") return;
      if (child.type.name === "card") {
        const kids: PMNode[] = [];
        child.forEach((c) => { if (c.type.name !== "analytic") kids.push(c); });
        out.push(child.copy(Fragment.fromArray(kids)));
      } else {
        out.push(child);
      }
    });
    return schema.node("doc", null, Fragment.fromArray(out));
  }

  // ── Save As (Ctrl+Shift+S), CardMirror's panel ─────────────────
  let saveOpen = $state(false);
  let saveName = $state("");
  let saveNameEl = $state<HTMLInputElement>();
  let saveMsg = $state("");
  export function openSaveAs() {
    saveName = safeDocName();
    saveMsg = "";
    saveOpen = true;
    queueMicrotask(() => { saveNameEl?.focus(); saveNameEl?.select(); });
  }
  /** The doc pane clips what is inside it, so the panel goes up to the window,
   *  taking the doc's colors with it. */
  function toWindow(node: HTMLElement) {
    const from = rootEl ? getComputedStyle(rootEl) : null;
    for (const v of ["--panel", "--bg", "--text", "--text-dim", "--border", "--accent"]) {
      const val = from?.getPropertyValue(v);
      if (val) node.style.setProperty(v, val);
    }
    node.ownerDocument.body.appendChild(node);
    return { destroy() { node.remove(); } };
  }
  function closeSaveAs() {
    saveOpen = false;
    view?.focus();
  }
  /** A card you marked in read mode: it has the red "Marked" text in it. */
  function isMarked(card: PMNode): boolean {
    let yes = false;
    card.descendants((n) => {
      if (yes) return false;
      if (n.isText && isRed(n.marks)) yes = true;
      return !yes;
    });
    return yes;
  }
  /** Only the cards you marked, in order, with nothing else around them. */
  function markedOnly(doc: PMNode): PMNode | null {
    const out: PMNode[] = [];
    doc.forEach((n) => { if (n.type.name === "card" && isMarked(n)) out.push(n); });
    return out.length ? schema.node("doc", null, Fragment.fromArray(out)) : null;
  }
  function saveAs(kind: "all" | "send" | "marked") {
    if (!view) return;
    // Numbers first, from the whole doc, so a copy that drops cards keeps the
    // numbers you read them by.
    const full = bakeNumbers(view.state.doc);
    let doc: PMNode | null = full;
    if (kind === "send") doc = stripAnalytics(full);
    else if (kind === "marked") {
      doc = markedOnly(full);
      if (!doc) { saveMsg = "No marked cards yet. In read mode, Space marks where you stopped."; return; }
    }
    let name = saveName.trim().replace(/\.docx$/i, "") || safeDocName();
    // Left as the doc's own name, the copies say what they are.
    if (name === safeDocName() && kind !== "all") name = (kind === "send" ? "SEND_" : "MARKED_") + name;
    saveOpen = false;
    void saveDocx(doc, `${name.replace(/[\\/:*?"<>|]+/g, "_")}.docx`);
  }
  function saveKey(e: KeyboardEvent) {
    if (e.key === "Escape") { e.preventDefault(); e.stopPropagation(); closeSaveAs(); }
    else if (e.key === "Enter" && e.target === saveNameEl) { e.preventDefault(); saveAs("all"); }
  }

  /** Empty the whole document (for a clean re-send). */
  export function clearDoc() {
    if (!view) return;
    const empty = schema.nodes.doc.create(null, [schema.nodes.paragraph.create()]);
    view.dispatch(view.state.tr.replaceWith(0, view.state.doc.content.size, empty.content));
    flash("Cleared the doc", true);
  }

  function setReadMode(on: boolean) {
    // Hiding the unread text moves everything: stay on the card you were on.
    const place = currentPlace();
    readMode = on;
    pop = null;
    if (!view) return;
    const v = view;
    doing("speech_doc", () => v.dispatch(v.state.tr.setMeta(readModeKey, { on, near: place?.index })));
    v.focus();
    if (place) goToPlace({ index: place.index, offset: place.offset < -40 ? 0 : place.offset });
  }

  /** Save a document to .docx via CardMirror's own toDocx (perfect round-trip)
   *  through the OS save dialog (or a browser download in web builds). */
  async function saveDocx(doc: PMNode, defaultName: string) {
    if (!view) return;
    const id = docId; // you can switch tabs while the save dialog is up
    let savedAs = defaultName;
    try {
      const { toDocx } = await import("$lib/cardmirror");
      const bytes = await toDocx(bakeNumbers(doc));
      if ("__TAURI_INTERNALS__" in window) {
        const { save } = await import("@tauri-apps/plugin-dialog");
        const path = await save({
          defaultPath: defaultName,
          filters: [{ name: "Word Document", extensions: ["docx"] }],
        });
        if (!path) return;
        const { invoke } = await import("$lib/model/ipc");
        await invoke("write_binary_file", { path, bytes: Array.from(bytes) });
        savedAs = path.split(/[\\/]/).pop() || defaultName;
      } else {
        const blob = new Blob([bytes as BlobPart], {
          type: "application/vnd.openxmlformats-officedocument.wordprocessingml.document",
        });
        const url = URL.createObjectURL(blob);
        const a = document.createElement("a");
        a.href = url; a.download = defaultName; a.click();
        URL.revokeObjectURL(url);
      }
      flash("Saved ✓");
      // A copy's own prefix isn't part of the name, or the next copy would be
      // SEND_SEND_.
      const name = savedAs.replace(/\.docx$/i, "").replace(/^(SEND|MARKED)_/, "").trim();
      if (id && name && name !== safeDocName()) onsaved?.(id, name);
    } catch (err) {
      flash("Export failed");
      console.error(err);
    }
  }

  /** Send = the speech doc for the round: analytics (your own analysis) are
   *  stripped, like CardMirror's includeAnalytics:false. */
  function sendDoc() {
    if (!view) return;
    void saveDocx(stripAnalytics(view.state.doc), `SEND_${safeDocName()}.docx`);
  }

  /** Export = a plain .docx of exactly what's here, analytics and all. */
  function exportDoc() {
    if (!view) return;
    void saveDocx(view.state.doc, `${safeDocName()}.docx`);
  }

  /** The doc's name, made safe for a filename (falls back to "Untitled"). */
  function safeDocName(): string {
    const n = (docName || "").trim() || "Untitled";
    return n.replace(/[\\/:*?"<>|]+/g, "_").replace(/\s+/g, " ").trim();
  }

  /** Insert CardMirror-schema nodes (from fromDocx) directly at the doc end. */
  // A whitespace-only text run must never carry a *visible* character mark
  // (emphasis box / cite / underline) - it renders as an empty box or a stray
  // "_ _" gap. Strip those marks from blank runs before insert; keep highlight
  // (a highlighted space is invisible and harmless, and preserves spacing).
  function stripBlankRunMarks(node: unknown): void {
    const o = node as { type?: string; text?: string; marks?: { type: string }[]; content?: unknown[] };
    if (o.type === "text" && o.marks && !(o.text ?? "").trim()) {
      o.marks = o.marks.filter(
        (m) => m.type !== "emphasis_mark" && m.type !== "cite_mark" &&
               m.type !== "underline_mark" && m.type !== "bold",
      );
    }
    if (Array.isArray(o.content)) o.content.forEach(stripBlankRunMarks);
  }

  // ── cite on hover (CardMirror's floating author label) ───────────
  // Hovering a card shows its cite - the bold "Snyder 09" - pinned to the right
  // edge, level with the line under the pointer.
  //
  // Read straight off the DOM, deliberately NOT as a ProseMirror decoration: a
  // decoration set would have to be recomputed across the whole document on every
  // transaction for something only ever needed under the pointer. It also never
  // writes into the editor's own DOM - PM's DOMObserver watches attributes, so
  // stamping one onto a card would dirty that node on every hover.
  //
  // `pointerover` (not `pointermove`) fires exactly when the pointer crosses into
  // a new element, which is precisely when the label has to move.
  let citeHover = $state<{ text: string; top: number } | null>(null);
  let citeUnit: HTMLElement | null = null; // card the label is describing
  let citeLine: HTMLElement | null = null; // line it's level with
  let citeText = "";

  /** A card's cite: the bold cite run, else a whole cite paragraph. "" when the
   *  card has no cite at all (hand-typed cards, analytics) - no label then. */
  function citeOf(unit: HTMLElement): string {
    const el = unit.querySelector(".pmd-cite") ?? unit.querySelector(".pmd-cite-para");
    const t = (el?.textContent ?? "").replace(/\s+/g, " ").trim();
    return t.length > 60 ? t.slice(0, 59) + "…" : t;
  }

  /** Vertical offset of `el` within `root` (which must be positioned). Walks the
   *  offsetParent chain rather than using rects: `.doc-scroll` carries the doc
   *  zoom, so getBoundingClientRect reports zoomed pixels while the label - a
   *  child of that same zoomed box - is positioned in unzoomed ones. */
  function offsetWithin(el: HTMLElement, root: HTMLElement): number {
    let y = 0;
    let n: HTMLElement | null = el;
    while (n && n !== root) {
      y += n.offsetTop;
      n = n.offsetParent as HTMLElement | null;
    }
    return y;
  }

  // ── drag cards on the page (a grip in the margin, like Falcon's) ─────
  // Hover a card or heading and a grip shows at its left. Drag it: a card
  // moves alone, a pocket / hat / block takes everything under it, and it
  // lands only where the outline drag would let it. Ctrl as you let go copies;
  // Esc cancels; one Ctrl+Z undoes.
  let grip = $state<{ top: number; h: number; index: number } | null>(null);
  let pageDrag = $state<{ ranges: [number, number][]; rank: number; y0: number; on: boolean; at: number | null; copy: boolean } | null>(null);
  let pageDropY = $state(0);
  let gripRaf = 0;
  let gripEvt: PointerEvent | null = null;
  let pageRaf = 0;
  let pageScroll = 0;
  let pageLastY = 0;

  function onPagePointerMove(e: PointerEvent) {
    if (pageDrag || readMode || !view) return;
    gripEvt = e;
    if (!gripRaf) gripRaf = requestAnimationFrame(placeGrip);
  }
  function placeGrip() {
    gripRaf = 0;
    const e = gripEvt;
    if (!e || !view || readMode) { grip = null; return; }
    const t = e.target as HTMLElement | null;
    if (!t || t.closest?.(".card-grip")) return;
    let el: Element | null = t;
    while (el && el.parentElement !== view.dom) el = el.parentElement;
    if (!el) return; // in the margin, on the way to the grip: leave it be
    const doc = view.state.doc;
    let index: number;
    try { index = doc.resolve(view.posAtDOM(el, 0)).index(0); } catch { return; }
    if (index >= doc.childCount || topLevelRank(doc.child(index).type.name) === undefined) { grip = null; return; }
    const scroller = view.dom.closest(".doc-scroll") as HTMLElement | null;
    if (!scroller) return;
    // Level with the heading line (a card's tag), not the whole card.
    const line = ((el as HTMLElement).firstElementChild as HTMLElement | null) ?? (el as HTMLElement);
    const h = Math.max(14, Math.min(line.offsetHeight || 20, 30));
    grip = { top: offsetWithin(el as HTMLElement, scroller), h, index };
  }
  function leavePage() {
    clearCiteHover();
    if (!pageDrag) grip = null;
  }
  function gripDown(e: PointerEvent) {
    if (!grip || !view || e.button !== 0 || readMode) return;
    e.preventDefault();
    e.stopPropagation();
    const doc = view.state.doc;
    const i = grip.index;
    if (i >= doc.childCount) return;
    const rank = topLevelRank(doc.child(i).type.name);
    if (rank === undefined) return;
    pageDrag = { ranges: [[i, sectionEnd(doc, i)]], rank, y0: e.clientY, on: false, at: null, copy: false };
    window.addEventListener("pointermove", pageDragMove);
    window.addEventListener("pointerup", pageDragUp);
    window.addEventListener("keydown", pageDragKey, true);
  }
  function pageDragMove(e: PointerEvent) {
    const d = pageDrag;
    if (!d || !view) return;
    if (!d.on) {
      if (Math.abs(e.clientY - d.y0) < 4) return;
      d.on = true;
      document.body.classList.add("outline-dragging");
      pageRaf = requestAnimationFrame(pageTick);
    }
    pageLastY = e.clientY;
    d.copy = e.ctrlKey || e.altKey;
    placePageDrop();
    const box = view.dom.closest(".doc-scroll")!.getBoundingClientRect();
    const edge = 40;
    pageScroll = e.clientY < box.top + edge ? -1 : e.clientY > box.bottom - edge ? 1 : 0;
  }
  /** The nearest place the dragged thing may land, by pixels. */
  function placePageDrop() {
    const d = pageDrag;
    if (!d || !view) return;
    const doc = view.state.doc;
    const kids = view.dom.children;
    const scroller = view.dom.closest(".doc-scroll") as HTMLElement | null;
    if (!scroller || kids.length !== doc.childCount || !kids.length) return;
    const y = pageLastY;
    let lo = 0, hi = kids.length;
    while (lo < hi) { const mid = (lo + hi) >> 1; if (kids[mid].getBoundingClientRect().bottom < y) lo = mid + 1; else hi = mid; }
    let cand = lo;
    if (cand < kids.length) {
      const r = kids[cand].getBoundingClientRect();
      if (y > (r.top + r.bottom) / 2) cand++;
    }
    const ok = (k: number) =>
      k === doc.childCount ||
      ((topLevelRank(doc.child(k).type.name) ?? 9) <= d.rank && !d.ranges.some(([a, b]) => k > a && k < b));
    const yOf = (k: number) => k >= kids.length ? kids[kids.length - 1].getBoundingClientRect().bottom : kids[k].getBoundingClientRect().top;
    let best: number | null = null;
    let bestD = Infinity;
    for (let k = cand; k <= doc.childCount && k < cand + 5000; k++) {
      if (!ok(k)) continue;
      bestD = Math.abs(yOf(k) - y); best = k; break;
    }
    for (let k = cand - 1; k >= 0 && k > cand - 5000; k--) {
      if (!ok(k)) continue;
      if (Math.abs(yOf(k) - y) < bestD) best = k;
      break;
    }
    d.at = best;
    if (best == null) return;
    if (best >= kids.length) {
      const last = kids[kids.length - 1] as HTMLElement;
      pageDropY = offsetWithin(last, scroller) + last.offsetHeight;
    } else pageDropY = offsetWithin(kids[best] as HTMLElement, scroller);
  }
  function pageTick() {
    if (!pageDrag?.on) return;
    const scroller = view?.dom.closest(".doc-scroll");
    if (pageScroll && scroller) { scroller.scrollTop += pageScroll * 14; placePageDrop(); }
    pageRaf = requestAnimationFrame(pageTick);
  }
  function endPageDrag() {
    window.removeEventListener("pointermove", pageDragMove);
    window.removeEventListener("pointerup", pageDragUp);
    window.removeEventListener("keydown", pageDragKey, true);
    cancelAnimationFrame(pageRaf);
    document.body.classList.remove("outline-dragging");
    pageScroll = 0;
    pageDrag = null;
    grip = null;
  }
  function pageDragKey(e: KeyboardEvent) {
    if (e.key === "Escape" && pageDrag) { e.preventDefault(); e.stopPropagation(); endPageDrag(); }
  }
  function pageDragUp(e: PointerEvent) {
    const d = pageDrag;
    if (d?.on && d.at != null) moveRanges(d.ranges, d.at, e.ctrlKey || e.altKey);
    endPageDrag();
  }

  function onDocPointerOver(e: PointerEvent) {
    const scroller = e.currentTarget as HTMLElement;
    const t = e.target as HTMLElement | null;
    const unit = t?.closest?.(".pmd-card, .pmd-analytic-unit") as HTMLElement | null;
    if (!unit) { clearCiteHover(); return; }
    const line = (t!.closest(".pmd-card > *, .pmd-analytic-unit > *") ??
      unit.firstElementChild) as HTMLElement | null;
    if (unit === citeUnit && line === citeLine) return; // nothing actually moved
    // Only re-read the cite when the card changes; only measure when the line does.
    if (unit !== citeUnit) { citeUnit = unit; citeText = citeOf(unit); }
    citeLine = line;
    citeHover = citeText && line
      ? { text: citeText, top: offsetWithin(line, scroller) }
      : null;
  }

  function clearCiteHover() {
    citeUnit = null;
    citeLine = null;
    citeText = "";
    citeHover = null;
  }

  export function appendCMNodes(jsonNodes: unknown[]) {
    if (!view || jsonNodes.length === 0) return;
    try {
      jsonNodes.forEach(stripBlankRunMarks);
      const nodes = jsonNodes.map((j) => schema.nodeFromJSON(j));
      view.dispatch(allowInRead(view.state.tr.insert(view.state.doc.content.size, nodes).scrollIntoView()));
    } catch (err) {
      console.error("appendCMNodes failed", err);
    }
  }
</script>

<div
  bind:this={rootEl}
  class="speech-doc pmd-document"
  class:compact={settings.compactDoc}
  class:trad={settings.toolbarStyle !== "simple"}
  class:retro={settings.toolbarStyle === "retro"}
  class:pmd-read-mode={readMode}
  class:pmd-emphasis-box={settings.docTypography.emphasisBox}
  class:pmd-emphasis-bold={settings.docTypography.emphasisBold}
  class:pmd-emphasis-italic={settings.docTypography.emphasisItalic}
  class:pmd-no-pocket-box={!settings.docTypography.pocketBox}
  class:pmd-underline-bold={settings.docTypography.underlineBold}
  class:pmd-undertag-italic={settings.docTypography.undertagItalic}
  class:pmd-undertag-bold={settings.docTypography.undertagBold}
  style="
    --pmd-emphasis-box-size: {settings.docTypography.emphasisBoxSize}pt;
    --pmd-pocket-box-size: {settings.docTypography.pocketBoxSize}pt;
    --pmd-size-pocket: {settings.docTypography.sizePocket}pt;
    --pmd-size-hat: {settings.docTypography.sizeHat}pt;
    --pmd-size-block: {settings.docTypography.sizeBlock}pt;
    --pmd-size-tag: {settings.docTypography.sizeTag}pt;
    --pmd-size-cite: {settings.docTypography.sizeCite}pt;
    --pmd-color-analytic: {settings.docTypography.colorAnalytic};
    --pmd-color-undertag: {settings.docTypography.colorUndertag};
  "
>
  {#if readMode}
    <!-- Reading: the cards get the room, and nothing here can change them. -->
    <div class="doc-toolbar reading">
      <button class="tb-btn read active" onclick={() => setReadMode(false)} title={tip("Leave read mode", "docReadMode")}>✓ Reading</button>
      <button class="tb-btn" onclick={dropMarker} title="Mark where you stopped (Space, Enter or {keyHint('docMarker')})">Mark</button>
      <span class="lock" title="Typing can't change your cards while you read">Locked</span>
      <div class="tb-group end">
        <button class="tb-btn icon" class:active={searchOpen} onclick={() => openSearch()} title={tip("Find in doc", "docFind")}>⌕</button>
        <button class="tb-btn icon" class:active={outlineShown} onclick={toggleOutlinePane} title="Outline">☰</button>
      </div>
    </div>
  {:else}
  <div class="doc-toolbar" class:two={twoRows} bind:this={barEl}>
    <!-- structure styles (Pocket/Hat/Block/Tag/Analytic/Undertag), like CardMirror -->
    <div class="tb-group seg">
      {#each STYLES as s}
        <button
          class="pill"
          class:g6={s.type === "undertag"}
          class:active={blockActive(s.type, selTick)}
          onclick={() => setBlock(s.type)}
          title={tip(s.label, s.action)}
        ><span class="nm nm-{s.type}">{s.label}</span><span class="k">{keyHint(s.action)}</span></button>
      {/each}
      <button
        class="pill"
        class:active={blockActive("paragraph", selTick) || blockActive("card_body", selTick)}
        onclick={() => setBlock("paragraph")}
        title={tip("Body", "docBody")}
      >Body<span class="k">{keyHint("docBody")}</span></button>
    </div>
    <!-- read markings -->
    <div class="tb-group seg">
      {#each READ_MARKS as m}
        <button
          class="pill"
          class:active={m.mark === "underline_mark" ? underlineActive(selTick) : markActive(m.mark, selTick)}
          onclick={() => (m.mark === "underline_mark" ? onWord(toggleUnderline) : mark(m.mark))}
          title={tip(m.label, m.action)}
        ><span class="nm nm-{m.mark}">{m.label}</span><span class="k">{keyHint(m.action)}</span></button>
      {/each}
      <span class="hl-split">
        <button class="pill hl" class:active={markActive("highlight", selTick)} onclick={toggleHighlight} title={tip("Highlight", "docHighlight")} aria-label="Highlight">
          <span class="hl-ink" style="background:{hlCss}"></span><span class="k">{keyHint("docHighlight")}</span>
        </button>
        <button class="pill hl-more" class:active={pop === "hl"} onclick={(e) => togglePop("hl", e)} title="Highlight colors" aria-label="Highlight colors">▾</button>
      </span>
      <span class="hl-row g2">
        {#each HL_COLORS as c}
          <button class="hl-swatch" style="background:{c.css}" onclick={() => pickHighlight(c.name)} title="Highlight {c.name}" aria-label="Highlight {c.name}"></button>
        {/each}
        <button class="hl-swatch clear" onclick={() => setHighlight("none")} title="Clear highlight">⌀</button>
      </span>
      <button class="pill g6" onclick={() => onWord(clearMarks)} title={tip("Clear formatting", "docClearFormat")}>Clear<span class="k">{keyHint("docClearFormat")}</span></button>
    </div>
    <div class="tb-group g5">
      <button class="tb-btn" class:active={markActive("bold", selTick)} onclick={() => mark("bold")} title={tip("Bold", "docBold")}><b>B</b></button>
      <button class="tb-btn" class:active={markActive("italic", selTick)} onclick={() => mark("italic")} title={tip("Italic", "docItalic")}><i>I</i></button>
      <button class="tb-btn" class:active={markActive("strikethrough", selTick)} onclick={() => mark("strikethrough")} title="Strikethrough"><s>S</s></button>
    </div>
    <div class="tb-group end">
      <button class="tb-btn" class:active={quickOpen} onclick={() => (quickOpen = true)} title={tip("Quick cards", "docQuickCards")}><span class="star">★</span><span class="g4"> Quick</span></button>
      <button class="tb-btn g4" onclick={exportDoc} title="Save as .docx (keeps analytics)">Export</button>
      <button class="tb-btn g6" onclick={sendDoc} title="Save a .docx to send (no analytics)">Send</button>
      {#if onexpand}
        <button class="tb-btn g7" onclick={onexpand} title={expanded ? "Shrink to side panel" : "Maximize"}>{expanded ? "⇥" : "⤢"}<span class="g3"> {expanded ? "Shrink" : "Maximize"}</span></button>
      {/if}
      {#if onpopout}
        <button class="tb-btn g7" onclick={onpopout} title={poppedOut ? "Dock" : "Pop out to a window"}>{poppedOut ? "⤓" : "⇱"}<span class="g3"> {poppedOut ? "Dock" : "Pop out"}</span></button>
      {/if}
      <button class="tb-btn read" onclick={() => setReadMode(true)} title={tip("Read mode: only what you say out loud, and locked", "docReadMode")}>Read</button>
      <button class="tb-btn icon" class:active={searchOpen} onclick={() => openSearch()} title={tip("Find in doc", "docFind")}>⌕</button>
      <button class="tb-btn icon" class:active={outlineShown} onclick={toggleOutlinePane} title="Outline">☰</button>
      <button class="tb-btn icon" class:active={pop === "more"} onclick={(e) => togglePop("more", e)} title="More" aria-label="More">⋯</button>
    </div>

    {#if pop}
      <div class="pop-backdrop" role="presentation" onclick={() => (pop = null)}></div>
    {/if}
    {#if pop === "hl"}
      <div class="pop" style="--x: {popX}px; --w: 226px; --maxh: {popMaxH}px">
        <div class="pop-row">
          {#each HL_COLORS as c}
            <button class="hl-swatch big" class:sel={hlColor === c.name} style="background:{c.css}" onclick={() => pickHighlight(c.name)} title="Highlight {c.name}" aria-label="Highlight {c.name}"></button>
          {/each}
          <button class="hl-swatch big clear" onclick={() => { pop = null; setHighlight("none"); }} title="Clear highlight">⌀</button>
        </div>
        <div class="pop-title">Change every highlight in the doc to</div>
        <div class="pop-row">
          {#each HL_COLORS as c}
            <button class="hl-swatch" style="background:{c.css}" onclick={() => standardizeHighlight(c.name)} title="Make all highlights {c.name}{stdExcept ? ` (except ${stdExcept})` : ''}" aria-label="Make all highlights {c.name}"></button>
          {/each}
          <button class="std-strip" onclick={() => standardizeHighlight(null)} title="Remove all highlighting{stdExcept ? ` (except ${stdExcept})` : ''}">None</button>
        </div>
        <div class="pop-title">but leave this color alone</div>
        <div class="pop-row">
          {#each HL_COLORS as c}
            <button class="hl-swatch" class:sel={stdExcept === c.name} style="background:{c.css}" onclick={() => (stdExcept = stdExcept === c.name ? "" : c.name)} title="Keep {c.name}" aria-label="Keep {c.name}"></button>
          {/each}
          <button class="std-strip" class:sel={stdExcept === ""} onclick={() => (stdExcept = "")}>Off</button>
        </div>
      </div>
    {:else if pop === "more"}
      {#snippet item(label: string, run: () => void, action: ActionId | null = null)}
        <button class="menu-item" onclick={() => fromMenu(run)}><span>{label}</span>{#if action}<span class="k">{keyHint(action)}</span>{/if}</button>
      {/snippet}
      <div class="pop menu" style="--x: {popX}px; --w: 226px; --maxh: {popMaxH}px">
        {#if step >= 6}
          {@render item("Undertag", () => setBlock("undertag"), "docUndertag")}
          {@render item("Clear formatting", () => onWord(clearMarks), "docClearFormat")}
        {/if}
        {#if step >= 5}
          {@render item("Bold", () => mark("bold"), "docBold")}
          {@render item("Italic", () => mark("italic"), "docItalic")}
          {@render item("Strikethrough", () => mark("strikethrough"))}
        {/if}
        {#if step >= 5}<div class="menu-sep"></div>{/if}
        {@render item("Shrink unread text", () => shrink(false), "docShrink")}
        {@render item("Unread text back to full size", () => shrink(true), "docRegrow")}
        {@render item("Move card up", () => moveCard(-1), "docMoveUp")}
        {@render item("Move card down", () => moveCard(1), "docMoveDown")}
        {@render item("Condense card", condenseCard, "docCondense")}
        {@render item("Uncondense card", uncondenseCard, "docUncondense")}
        {@render item("Copy as reference", copyReference)}
        {@render item("Remove links", () => runCm(removeLinks, "No links here"))}
        {@render item("Copy previous cite", prevCite, "docPrevCite")}
        <div class="menu-sep"></div>
        {@render item("Number card (1.)", () => numberCards("number"))}
        {@render item("Sub-number card (a)", () => numberCards("sub"))}
        {@render item("Restart numbering here", restartNumbering)}
        <div class="menu-sep"></div>
        {@render item("Save as…", openSaveAs, "docSaveAs")}
        {#if step >= 4}
          {@render item("★ Quick cards", () => (quickOpen = true), "docQuickCards")}
          {@render item("Export as .docx", exportDoc)}
        {/if}
        {#if step >= 6}{@render item("Send .docx (no analytics)", sendDoc)}{/if}
        {#if step >= 7}
          {#if onexpand}{@render item(expanded ? "Shrink to side panel" : "Maximize", onexpand)}{/if}
          {#if onpopout}{@render item(poppedOut ? "Dock" : "Pop out to a window", onpopout)}{/if}
        {/if}
        {@render item("Clear doc", clearDoc)}
      </div>
    {/if}
  </div>
  {/if}

  {#if searchOpen}
    <div class="doc-find-bar">
      <span class="find-icon">⌕</span>
      <input
        bind:this={searchInputEl}
        bind:value={searchQuery}
        class="find-input"
        placeholder="Find in doc…"
        spellcheck="false"
        oninput={onSearchInput}
        onkeydown={onSearchKey}
      />
      <span class="find-count">{searchCount ? `${(searchIndex + 1).toLocaleString()}/${searchCount.toLocaleString()}${searchCapped ? "+" : ""}` : (searchQuery && !searchPending ? "0/0" : "")}</span>
      <span class="find-opts" role="group" aria-label="Find options">
        <button class="find-btn opt" class:on={findCase} onclick={() => toggleFindOpt("case")} title="Match case (Alt+C)" aria-pressed={findCase}>Aa</button>
        <button class="find-btn opt" class:on={findWord} onclick={() => toggleFindOpt("word")} title="Whole words only (Alt+W)" aria-pressed={findWord}><u>ab</u></button>
        <button class="find-btn opt" class:on={!!findIn} onclick={() => toggleFindOpt("sel")} title={findIn ? "Searching only the selection - click to search everything (Alt+L)" : "Only in the selected text (Alt+L)"} aria-pressed={!!findIn}>
          <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><path d="M2 4h12M2 8h8M2 12h12" stroke="currentColor" stroke-width="1.6" stroke-linecap="round"/></svg>
        </button>
      </span>
      <span class="find-nav">
        <button class="find-btn" onclick={() => stepSearch(-1)} title="Previous ({settings.isMac ? '⇧↵' : 'Shift+Enter'})" disabled={!searchCount}>↑</button>
        <button class="find-btn" onclick={() => stepSearch(1)} title="Next ({settings.isMac ? '↵' : 'Enter'})" disabled={!searchCount}>↓</button>
        <button class="find-btn" class:on={replaceOpen} onclick={() => { replaceOpen = !replaceOpen; if (replaceOpen) queueMicrotask(() => replaceInputEl?.focus()); }} title={tip("Replace", "docReplace")} aria-pressed={replaceOpen}>⇄</button>
        <button class="find-btn close" onclick={closeSearch} title="Close (Esc)">×</button>
      </span>
      {#if replaceOpen}
        <span class="find-replace">
          <input
            bind:this={replaceInputEl}
            bind:value={replaceText}
            class="find-input"
            placeholder="Replace with…"
            spellcheck="false"
            onkeydown={onReplaceKey}
          />
          <button class="find-wide" onclick={replaceOne} disabled={!searchQuery.trim()} title="Replace this one and go to the next (Enter)">Replace</button>
          <button class="find-wide" onclick={replaceAll} disabled={!searchQuery.trim()} title="Replace every match - one undo (Ctrl+Enter)">All</button>
        </span>
      {/if}
    </div>
  {/if}

  <!-- svelte-ignore a11y_no_static_element_interactions -->
  <div class="doc-body" bind:clientWidth={bodyWidth} onpointermove={onOutlineResizeMove} onpointerup={stopOutlineResize}>
    {#if outlineShown}
      {#if !outlineFits}
        <div class="outline-backdrop" role="presentation" onclick={() => (outlineOver = false)}></div>
      {/if}
      <!-- svelte-ignore a11y_no_noninteractive_element_interactions -->
      <aside class="outline" class:over={!outlineFits} class:dragging={drag?.on} bind:this={outlineEl} onkeydown={outlineKey} style="width: {outlineFits ? outlineWidth : Math.max(outlineWidth, 200)}px">
        <div class="outline-head">
          <span class="outline-levels" role="group" aria-label="Show headings down to">
            <button class:on={outlineLevel === 1} title="Collapse to Pocket" onclick={() => collapseOutlineTo(1)}>P</button>
            <button class:on={outlineLevel === 2} title="Collapse to Hat" onclick={() => collapseOutlineTo(2)}>H</button>
            <button class:on={outlineLevel === 3} title="Collapse to Block" onclick={() => collapseOutlineTo(3)}>B</button>
            <button class:on={outlineLevel === OUTLINE_ALL} title="Expand all" onclick={() => collapseOutlineTo(OUTLINE_ALL)}>A</button>
          </span>
          <button class="outline-find-btn" class:on={outlineFind != null} onclick={openOutlineFind} title="Search headings" aria-label="Search headings">
            <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden="true"><circle cx="6.8" cy="6.8" r="4.6" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="M10.3 10.3 14 14" stroke="currentColor" stroke-width="1.7" stroke-linecap="round"/></svg>
          </button>
          {#if outlineFind != null}
            <input
              class="outline-find"
              bind:this={outlineFindEl}
              bind:value={outlineFind}
              placeholder="Search headings"
              spellcheck="false"
              onkeydown={outlineFindKey}
            />
          {/if}
        </div>
        {#if outline.length === 0}
          <div class="outline-empty">No headings yet.</div>
        {:else if outlineMatches && !outlineMatches.length}
          <div class="outline-empty">No heading has that.</div>
        {:else}
          {#each outlineMatches?.slice(0, OUTLINE_FIND_SHOW) ?? visibleOutline as item (item.key)}
            <div class="outline-row lvl{item.level}" class:cur={item.key === currentKey} class:picked={picked.has(item.key)} oncontextmenu={(e) => outlineMenu(e, item)} role="treeitem" aria-selected={picked.has(item.key)} tabindex="-1">
              {#if item.hasKids}
                <button class="outline-arrow" class:open={!collapsedOutline.has(item.key)} onclick={() => toggleOutline(item.key)} aria-label={collapsedOutline.has(item.key) ? "Expand" : "Collapse"}>▸</button>
              {:else}
                <span class="outline-arrow ghost"></span>
              {/if}
              <button
                class="outline-item"
                onpointerdown={(e) => outlineDown(e, item)}
                onclick={(e) => outlineClick(e, item)}
                title={item.text}
              >{#if item.num}<span class="outline-num">{item.num}</span>{/if}{item.text}</button>
              {#if hitCounts.get(item.key)}<span class="outline-hits" title="Find matches here">{hitCounts.get(item.key)! > 999 ? "999+" : hitCounts.get(item.key)}</span>{/if}
            </div>
          {/each}
          {#if drag?.on && drag.at}
            <div class="outline-drop" class:copy={drag.copy} style="top: {dropY}px"></div>
          {/if}
          {#if outlineMatches && outlineMatches.length > OUTLINE_FIND_SHOW}
            <div class="outline-empty">{(outlineMatches.length - OUTLINE_FIND_SHOW).toLocaleString()} more - keep typing</div>
          {/if}
        {/if}
      </aside>
      {#if ctx}
        <div class="pop-backdrop" role="presentation" onclick={closeCtx} oncontextmenu={(e) => { e.preventDefault(); closeCtx(); }}></div>
        <div class="ctx-menu" style="left: {ctx.x}px; top: {ctx.y}px" role="menu" use:fitInView={{ shift: true }}>
          <div class="ctx-title">{ctx.items.length > 1 ? `${ctx.items.length} picked` : ctx.items[0].text}</div>
          <button class="menu-item" onclick={() => ctxDo("copy")}><span>Copy {ctxWhat}</span><span class="k">Ctrl+C</span></button>
          <button class="menu-item" onclick={() => ctxDo("cut")}><span>Cut {ctxWhat}</span><span class="k">Ctrl+X</span></button>
          <button class="menu-item" onclick={() => ctxDo("dup")}><span>Duplicate</span></button>
          <button class="menu-item" onclick={() => ctxDo("delete")}><span>Delete {ctxWhat}</span><span class="k">Del</span></button>
          <div class="menu-sep"></div>
          <button class="menu-item" onclick={() => ctxDo("select")}><span>Select in doc</span></button>
          {#if ctxCards.length}
            <button class="menu-item" onclick={() => ctxDo("num")}><span>Number {ctxCards.length > 1 ? "cards" : "card"} (1.)</span></button>
            <button class="menu-item" onclick={() => ctxDo("sub")}><span>Sub-number {ctxCards.length > 1 ? "cards" : "card"} (a)</span></button>
          {/if}
          {#if ctx.items.some((it) => it.level < 4)}
            <div class="menu-sep"></div>
            <button class="menu-item" onclick={() => ctxDo("open")}><span>Expand all under it</span></button>
            <button class="menu-item" onclick={() => ctxDo("close")}><span>Collapse all under it</span></button>
            <button class="menu-item" onclick={() => ctxDo("level")}><span>Show only {["", "pockets", "pockets and hats", "down to blocks"][ctx.items[0].level] ?? "everything"}</span></button>
          {/if}
        </div>
      {/if}
      {#if outlineFits}<div
        class="outline-divider"
        class:dragging={resizingOutline}
        onpointerdown={startOutlineResize}
        role="separator"
        aria-orientation="vertical"
        title="Drag to resize"
      ></div>{/if}
    {/if}
    <div
      class="doc-scroll"
      style="zoom: {settings.docZoom}"
      use:pinchZoom={docZoomOpts}
      onpointerover={onDocPointerOver}
      onpointermove={onPagePointerMove}
      onpointerleave={leavePage}
      onscroll={onDocScroll}
      onpointerdown={stopPlacing}
      onwheel={stopPlacing}
    >
      <div class="doc-page" bind:this={mountEl}></div>
      {#if grip && !readMode && !pageDrag?.on}
        <div
          class="card-grip"
          style="top: {grip.top}px; height: {grip.h}px"
          onpointerdown={gripDown}
          title="Drag to move it (hold Ctrl as you let go to copy)"
          role="button"
          tabindex="-1"
          aria-label="Drag to move"
        ></div>
      {/if}
      {#if pageDrag?.on && pageDrag.at != null}
        <div class="page-drop" class:copy={pageDrag.copy} style="top: {pageDropY}px"></div>
      {/if}
      {#if citeHover}
        <span class="cite-hover" style="top: {citeHover.top}px">{citeHover.text}</span>
      {/if}
    </div>
  </div>

  <div class="doc-status">
    {#if notice}
      <span class="notice">{notice.text}{#if notice.undo}<button onclick={undoNotice}>Undo</button>{/if}</span>
    {/if}
    <span class="st" title="Words read aloud: tags, analytics and highlighting"><b>{spokenWords.toLocaleString()}</b> words</span>
    {#each settings.readers as r (r.name)}
      <span class="st" title="Time to read the whole doc at {r.wpm} words a minute"><span class="rt-name">{r.name}</span> {readTime(spokenWords, r.wpm)}</span>
    {/each}
    {#if here}
      <span class="here" title="{here.words.toLocaleString()} words read aloud here">{here.label} {settings.readers.length ? settings.readers.map((r) => readTime(here.words, r.wpm)).join(" / ") : here.words + " words"}</span>
    {/if}
    <button class="doc-zoom" onclick={() => settings.docZoomReset()} title="Doc zoom (click to reset)">{Math.round(settings.docZoom * 100)}%</button>
  </div>

  {#if saveOpen}
    <div use:toWindow>
    <div class="save-backdrop" role="presentation" onclick={closeSaveAs}></div>
    <div class="save-panel" role="dialog" aria-modal="true" aria-label="Save as" tabindex="-1" onkeydown={saveKey}>
      <div class="save-head">
        <span>Save as Word (.docx)</span>
        <button class="save-x" onclick={closeSaveAs} title="Close (Esc)" aria-label="Close">×</button>
      </div>
      <label class="save-label" for="save-name">Name</label>
      <div class="save-name">
        <input id="save-name" bind:this={saveNameEl} bind:value={saveName} spellcheck="false" />
        <span>.docx</span>
      </div>
      <div class="save-label">Save</div>
      <div class="save-opts">
        <button class="save-opt" onclick={() => saveAs("all")}>
          <b>As-Is</b><span>Everything in the doc. (Enter)</span>
        </button>
        <button class="save-opt" onclick={() => saveAs("send")}>
          <b>Send Doc</b><span>Without your analytics.</span>
        </button>
        <button class="save-opt" onclick={() => saveAs("marked")}>
          <b>Marked Doc</b><span>Only the cards you marked.</span>
        </button>
      </div>
      {#if saveMsg}<div class="save-msg">{saveMsg}</div>{/if}
      <div class="save-foot"><button class="save-cancel" onclick={closeSaveAs}>Cancel</button></div>
    </div>
    </div>
  {/if}

  {#if quickOpen}
    <QuickCards
      oncapture={captureQuickCard}
      oninsert={insertQuickCard}
      oncopy={copyQuickCard}
      onclose={() => { quickOpen = false; view?.focus(); }}
    />
  {/if}
</div>

<style>
  .speech-doc {
    position: relative;
    display: flex;
    flex-direction: column;
    height: 100%;
    background: var(--bg);
    border-left: 1px solid var(--border);
    overflow: hidden;
  }
  /* Two rows at most (see BAR_STEPS). Groups wrap inside themselves before
     anything could ever be cut off, so the bar never clips and never scrolls. */
  .doc-toolbar {
    position: relative;
    z-index: 20;
    display: flex;
    align-items: center;
    flex-wrap: wrap;
    gap: 4px 10px;
    padding: 5px 8px;
    border-bottom: 1px solid var(--border);
    background: var(--panel);
    flex-shrink: 0;
  }
  .doc-toolbar.reading { gap: 4px 6px; padding: 3px 8px; }
  .tb-group { display: flex; flex-wrap: wrap; align-items: center; gap: 3px; min-width: 0; }
  .tb-group.end { margin-left: auto; justify-content: flex-end; }
  /* On two rows the tools follow straight on, not pushed to the far side. */
  .doc-toolbar.two .tb-group.end { margin-left: 0; justify-content: flex-start; }
  /* One joined strip per set of styles, instead of a box around every button. */
  .tb-group.seg {
    gap: 1px;
    padding: 2px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
  }
  .tb-group.seg .pill { height: 23px; background: transparent; border-color: transparent; }
  .tb-group.seg .pill:hover { background: color-mix(in srgb, var(--accent) 11%, var(--bg)); border-color: transparent; }
  .tb-group.seg .pill.active {
    background: color-mix(in srgb, var(--accent) 22%, var(--bg));
    border-color: color-mix(in srgb, var(--accent) 55%, transparent);
  }
  .tb-group.seg .hl-split + .hl-row, .tb-group.seg .pill.g6 { margin-left: 2px; }
  .lock { font-size: 11px; color: var(--text-dim); }
  .pill {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    white-space: nowrap;
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 5px;
    padding: 0 8px;
    height: 25px;
    box-sizing: border-box;
    font-size: 12px;
    font-family: inherit;
    line-height: 1;
    cursor: pointer;
  }
  .pill:hover { border-color: var(--accent); }
  .pill.active { background: color-mix(in srgb, var(--accent) 20%, var(--bg)); border-color: var(--accent); }
  .pill .k { font-size: 10px; color: var(--text-dim); }
  .pill.active .k { color: color-mix(in srgb, var(--accent) 60%, var(--text)); }
  .hl-split { display: inline-flex; }
  .pill.hl { border-radius: 5px 0 0 5px; padding: 0 6px; }
  .pill.hl-more { border-radius: 0 5px 5px 0; border-left: none; padding: 0 4px; font-size: 9px; }
  .hl-ink { width: 15px; height: 13px; border-radius: 2px; box-shadow: inset 0 0 0 1px rgba(0, 0, 0, 0.18); }
  .hl-row { display: inline-flex; align-items: center; gap: 3px; }
  /* Compact (Settings → Appearance → "Compact doc toolbar") */
  .speech-doc.compact .doc-toolbar { padding: 3px 6px; gap: 3px 8px; }
  .speech-doc.compact .tb-group { gap: 2px; }
  .speech-doc.compact .pill { height: 21px; padding: 0 6px; font-size: 11px; gap: 4px; }
  .speech-doc.compact .tb-group.seg { padding: 1px; }
  .speech-doc.compact .tb-group.seg .pill { height: 20px; }
  .speech-doc.compact .pill.hl { padding: 0 5px; }
  .speech-doc.compact .pill.hl-more { padding: 0 3px; font-size: 8px; }
  .speech-doc.compact .pill .k { font-size: 9px; }
  .speech-doc.compact .tb-btn { height: 21px; padding: 0 6px; font-size: 11px; min-width: 22px; }
  .speech-doc.compact .tb-btn.icon { min-width: 20px; padding: 0 3px; font-size: 13px; }
  .speech-doc.compact .hl-swatch:not(.big) { width: 15px; height: 15px; }
  .speech-doc.compact .doc-status { font-size: 10px; padding: 1px 8px; }
  .speech-doc.compact .outline-head { padding: 5px 6px; }
  .speech-doc.compact .outline-levels button { width: 19px; height: 19px; font-size: 10px; }
  .speech-doc.compact .outline-item { padding: 2px 6px 2px 1px; }
  .speech-doc.compact .outline-row.lvl2 { padding-left: 9px; }
  .speech-doc.compact .outline-row.lvl3 { padding-left: 16px; }
  .speech-doc.compact .outline-row.lvl4 { padding-left: 23px; }
  .speech-doc.compact .doc-page { padding: 8px 12px; }
  /* What each step gives up. The classes go on .speech-doc from fitRows(), so
     they are global names here; keep these after the sizes above. */
  .speech-doc:global(.s1) .pill .k,
  .speech-doc:global(.s2) .g2,
  .speech-doc:global(.s3) .g3,
  .speech-doc:global(.s4) .g4,
  .speech-doc:global(.s5) .g5,
  .speech-doc:global(.s6) .g6,
  .speech-doc:global(.s7) .g7 { display: none; }
  .speech-doc:global(.s8) .pill { padding: 0 4px; font-size: 10.5px; }
  .speech-doc:global(.s8) .tb-btn { padding: 0 4px; min-width: 0; }
  /* Toolbar menus, pinned inside the pane whatever its width. */
  .pop-backdrop { position: fixed; inset: 0; z-index: 40; }
  .pop {
    position: absolute;
    z-index: 41;
    top: 100%;
    margin-top: 3px;
    width: min(var(--w), calc(100% - 12px));
    left: clamp(6px, var(--x), max(6px, calc(100% - var(--w) - 6px)));
    box-sizing: border-box;
    max-height: var(--maxh, 400px);
    overflow-y: auto;
    overscroll-behavior: contain; /* the wheel scrolls the menu, never the pane behind it */
    padding: 8px 10px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 7px;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.25);
  }
  .pop.menu { padding: 4px; }
  .pop-row { display: flex; flex-wrap: wrap; align-items: center; gap: 5px; }
  .pop-title { margin: 9px 0 4px; font-size: 11px; color: var(--text-dim); }
  .menu-item {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 12px;
    width: 100%;
    padding: 5px 8px;
    border: none;
    border-radius: 5px;
    background: none;
    color: var(--text);
    font-family: inherit;
    font-size: 12px;
    text-align: left;
    cursor: pointer;
  }
  .menu-item:hover { background: color-mix(in srgb, var(--accent) 14%, var(--panel)); }
  .menu-item .k { font-size: 10px; color: var(--text-dim); white-space: nowrap; }
  .menu-sep { height: 1px; margin: 4px 6px; background: var(--border); }
  /* Find-in-doc bar */
  .doc-find-bar {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 5px 6px;
    padding: 5px 10px;
    border-bottom: 1px solid var(--border);
    background: var(--panel);
    flex-shrink: 0;
  }
  .find-icon { color: var(--text-dim); font-size: 14px; }
  .find-input {
    flex: 1 1 110px;
    min-width: 80px;
    max-width: 320px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 5px;
    color: var(--text);
    padding: 4px 8px;
    font-size: 13px;
    font-family: inherit;
    outline: none;
  }
  .find-input:focus { border-color: var(--accent); }
  .find-count { font-size: 11px; color: var(--text-dim); min-width: 34px; }
  .find-btn {
    background: var(--bg); border: 1px solid var(--border); color: var(--text);
    border-radius: 4px; width: 24px; height: 24px; cursor: pointer; font-size: 13px;
    display: inline-flex; align-items: center; justify-content: center;
  }
  .find-btn:hover:not(:disabled) { border-color: var(--accent); }
  .find-btn:disabled { opacity: 0.4; cursor: default; }
  .find-btn.close { font-size: 16px; }
  .find-btn.on { background: color-mix(in srgb, var(--accent) 22%, var(--bg)); border-color: var(--accent); }
  .find-btn.opt { font-size: 11px; font-weight: 600; }
  .find-btn.opt u { text-decoration-thickness: 1px; }
  .find-opts, .find-nav { display: inline-flex; gap: 3px; }
  .find-replace { display: flex; align-items: center; gap: 5px; flex: 1 1 100%; }
  .find-wide {
    background: var(--bg); border: 1px solid var(--border); color: var(--text);
    border-radius: 4px; height: 24px; padding: 0 9px; cursor: pointer; font-size: 12px; font-family: inherit;
  }
  .find-wide:hover:not(:disabled) { border-color: var(--accent); }
  .find-wide:disabled { opacity: 0.4; cursor: default; }
  /* Match highlights (decorations from the search plugin) */
  .doc-page :global(.doc-find) { background: rgba(255, 213, 0, 0.45); border-radius: 2px; }
  .doc-page :global(.doc-find.current) { background: #ff9f1a; color: #000; }
  .tb-btn {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    white-space: pre;
    box-sizing: border-box;
    height: 25px;
    background: none;
    border: 1px solid transparent;
    color: var(--text);
    border-radius: 5px;
    padding: 0 7px;
    font-size: 12px;
    line-height: 1;
    cursor: pointer;
    min-width: 26px;
    font-family: inherit;
  }
  .tb-btn:hover { background: var(--bg); border-color: var(--border); }
  .tb-btn.active { background: var(--accent); color: #fff; border-color: var(--accent); }
  .tb-btn.icon { font-size: 14px; }
  .tb-btn.read { border-color: var(--border); background: var(--bg); }
  .tb-btn.read.active { background: #2e8b57; border-color: #2e8b57; color: #fff; }
  /* Read times. A slim line under the page, so they never cost toolbar room. */
  .doc-status {
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 0 8px;
    padding: 3px 12px;
    border-top: 1px solid var(--border);
    background: var(--panel);
    color: var(--text-dim);
    font-size: 11px;
    line-height: 1.5;
    flex-shrink: 0;
  }
  .doc-status b { color: var(--text); font-weight: 600; }
  .st + .st::before { content: "·"; margin-right: 8px; opacity: 0.55; }
  .doc-status .here { margin-left: auto; color: var(--text); font-variant-numeric: tabular-nums; }
  .doc-zoom {
    margin-left: auto; padding: 0; background: none; border: none; color: var(--text-dim);
    font: inherit; font-variant-numeric: tabular-nums; cursor: pointer;
  }
  .here + .doc-zoom { margin-left: 0; }
  .doc-zoom:hover { color: var(--text); }
  .rt-name { color: var(--text); font-weight: 600; }
  .notice { color: var(--text); font-weight: 600; }
  .notice button {
    margin-left: 6px; padding: 0; background: none; border: none;
    color: var(--accent); font: inherit; text-decoration: underline; cursor: pointer;
  }
  .hl-swatch {
    width: 18px;
    height: 18px;
    border: 1px solid var(--border);
    border-radius: 3px;
    cursor: pointer;
    padding: 0;
  }
  .hl-swatch:hover { outline: 1.5px solid var(--accent); }
  .hl-swatch.sel { outline: 2px solid var(--accent); outline-offset: 1px; }
  .hl-swatch.big { width: 22px; height: 22px; }
  .std-strip {
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 4px;
    font-size: 11px;
    padding: 2px 7px;
    cursor: pointer;
    font-family: inherit;
  }
  .std-strip.sel { border-color: var(--accent); color: var(--accent); }
  .std-strip:hover { border-color: var(--accent); }
  .hl-swatch.clear {
    background: var(--bg) !important;
    color: var(--text-dim);
    font-size: 11px;
    display: inline-flex;
    align-items: center;
    justify-content: center;
  }
  .doc-body {
    position: relative;
    flex: 1;
    display: flex;
    min-height: 0;
    overflow: hidden;
  }
  .outline {
    position: relative;
    width: 140px;
    flex-shrink: 0;
    overflow-y: auto;
    background: var(--panel);
    padding: 0 0 8px;
    container-type: inline-size;
  }
  /* Slim scrollbars: the Windows ones with arrows are as wide as a column of text. */
  .outline, .doc-scroll {
    scrollbar-width: thin;
    scrollbar-color: color-mix(in srgb, var(--text-dim) 45%, transparent) transparent;
  }
  /* Too narrow to sit beside the page: it opens over it. */
  .outline.over {
    position: absolute;
    z-index: 11;
    inset: 0 auto 0 0;
    max-width: 85%;
    border-right: 1px solid var(--border);
    box-shadow: 4px 0 18px rgba(0, 0, 0, 0.22);
  }
  .outline-backdrop { position: absolute; inset: 0; z-index: 10; }
  /* Dragged very narrow: smaller level buttons, so they still fit beside search. */
  @container (max-width: 132px) {
    .speech-doc .outline .outline-head { padding: 6px 4px; gap: 3px; }
    .speech-doc .outline .outline-levels button { width: 16px; }
    .speech-doc .outline .outline-find-btn { width: 20px; }
  }
  @container (max-width: 96px) {
    .speech-doc .outline .outline-levels { gap: 0; }
    .speech-doc .outline .outline-levels button { width: 14px; }
  }
  /* Draggable seam between the outline rail and the page - set the rail to any
     width you like; it's remembered. Thin, with a grip so it reads as grabbable. */
  .outline-divider {
    width: 5px;
    margin: 0 -2px;
    z-index: 3;
    flex-shrink: 0;
    cursor: col-resize;
    position: relative;
  }
  /* A hairline that thickens when grabbed. */
  .outline-divider::after {
    content: "";
    position: absolute;
    inset: 0 2px;
    background: var(--border);
    transition: background 0.15s, inset 0.15s;
  }
  .outline-divider::before {
    content: "";
    position: absolute;
    z-index: 1;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: 3px;
    height: 26px;
    border-radius: 3px;
    background: color-mix(in srgb, var(--text-dim) 60%, var(--panel));
  }
  .outline-divider:hover::after,
  .outline-divider.dragging::after { inset: 0 1px; background: var(--accent); }
  .outline-divider:hover::before,
  .outline-divider.dragging::before { background: var(--accent); }
  /* The outline's own header: levels on the left, search on the right. Stays put
     while the headings scroll under it. */
  .outline-head {
    position: sticky;
    top: 0;
    z-index: 2;
    display: flex;
    flex-wrap: wrap;
    align-items: center;
    gap: 6px;
    padding: 7px 8px;
    margin-bottom: 4px;
    background: var(--panel);
    border-bottom: 1px solid var(--border);
  }
  .outline-levels {
    display: flex;
    flex-shrink: 0;
    padding: 1px;
    gap: 1px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 7px;
  }
  .outline-levels button {
    width: 22px; height: 21px; padding: 0;
    background: none; border: none; border-radius: 5px;
    color: var(--text-dim); font: 700 11px/1 inherit; font-family: inherit;
    cursor: pointer;
  }
  .outline-levels button:hover { color: var(--text); background: color-mix(in srgb, var(--accent) 12%, var(--bg)); }
  .outline-levels button.on { color: #fff; background: var(--accent); }
  .outline-find-btn {
    margin-left: auto;
    display: inline-flex; align-items: center; justify-content: center;
    width: 24px; height: 24px; padding: 0;
    background: none; border: 1px solid transparent; border-radius: 6px;
    color: var(--text-dim); cursor: pointer;
  }
  .outline-find-btn:hover { color: var(--text); background: color-mix(in srgb, var(--accent) 12%, var(--panel)); }
  .outline-find-btn.on { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 50%, transparent); }
  .outline-find {
    flex: 1 0 100%;
    min-width: 0;
    box-sizing: border-box;
    padding: 4px 8px;
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    color: var(--text);
    font: inherit;
    font-size: 12px;
    outline: none;
  }
  .outline-find:focus { border-color: var(--accent); }
  .outline-empty { font-size: 11.5px; color: var(--text-dim); padding: 6px 12px; }
  .outline-row {
    display: flex;
    align-items: center;
    margin: 0 5px;
    border-radius: 5px;
    /* Thousands of rows in a big file: the ones out of sight skip layout and paint. */
    content-visibility: auto;
    contain-intrinsic-size: auto 23px;
  }
  .outline-row:hover { background: color-mix(in srgb, var(--accent) 10%, var(--panel)); }
  /* The heading you're in. */
  .outline-row.cur {
    background: color-mix(in srgb, var(--accent) 20%, var(--panel));
    box-shadow: inset 2px 0 var(--accent);
  }
  .outline-row.lvl1 { padding-left: 1px; }
  .outline-row.lvl2 { padding-left: 10px; }
  .outline-row.lvl3 { padding-left: 19px; }
  .outline-row.lvl4 { padding-left: 28px; }
  .outline-arrow {
    background: none; border: none; color: var(--text-dim); cursor: pointer;
    width: 14px; height: 16px; font-size: 9px; padding: 0; flex-shrink: 0;
    opacity: 0.75; transition: transform 0.12s;
  }
  .outline-arrow.open { transform: rotate(90deg); }
  .outline-arrow:hover { opacity: 1; color: var(--text); }
  .outline-arrow.ghost { cursor: default; }
  .outline-item {
    flex: 1;
    min-width: 0;
    text-align: left;
    background: none;
    border: none;
    color: var(--text);
    font-family: inherit;
    font-size: 12px;
    line-height: 1.35;
    padding: 3px 7px 3px 1px;
    cursor: pointer;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  .outline-row.lvl1 .outline-item { font-weight: 700; font-size: 12.5px; }
  .outline-row.lvl2 .outline-item { font-weight: 600; }
  .outline-row.lvl3 .outline-item { font-weight: 500; }
  .outline-row.lvl4 .outline-item { color: var(--text-dim); font-size: 11.5px; }
  .outline-row.cur .outline-item { color: var(--text); }
  /* Dragging a heading: where it will land. */
  .outline-drop {
    position: absolute;
    left: 6px;
    right: 6px;
    height: 0;
    border-top: 2px solid var(--accent);
    transform: translateY(-1px);
    pointer-events: none;
    z-index: 3;
  }
  .outline-drop::before {
    content: "";
    position: absolute;
    left: -3px;
    top: -5px;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--accent);
  }
  .outline-drop.copy { border-top-style: dashed; }
  /* Rows you've Ctrl/Shift-clicked. */
  .outline-row.picked { background: color-mix(in srgb, var(--accent) 32%, var(--panel)); }
  .outline-row.picked .outline-item { color: var(--text); }
  .outline-num { font-weight: 700; margin-right: 4px; color: var(--accent); }
  .outline-hits {
    flex-shrink: 0;
    margin-right: 5px;
    padding: 0 5px;
    border-radius: 8px;
    background: rgba(255, 213, 0, 0.55);
    color: #000;
    font-size: 10px;
    line-height: 15px;
    font-variant-numeric: tabular-nums;
  }
  .ctx-menu {
    position: fixed;
    z-index: 41;
    width: 210px;
    padding: 4px;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 7px;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.25);
  }
  .ctx-title {
    padding: 4px 8px 5px;
    font-size: 11px;
    color: var(--text-dim);
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
  }
  /* Card numbers (drawn, not typed), as in CardMirror. */
  .doc-page :global(.pmd-card-number) {
    display: inline-block;
    margin-right: 0.4em;
    font-weight: 600;
    font-variant-numeric: tabular-nums;
    user-select: none;
  }
  .outline.dragging .outline-row:hover { background: none; }
  :global(body.outline-dragging) { cursor: grabbing; user-select: none; }
  :global(body.outline-dragging) .outline-item { cursor: grabbing; }
  /* Full-bleed editor (like CardMirror) - no floating "paper" page, the text
     fills the whole panel edge to edge, top to bottom. */
  .doc-scroll {
    flex: 1;
    overflow-y: auto;
    background: #fff;
    padding: 0;
    /* Containing block for the hover cite label below. */
    position: relative;
  }
  /* Save As panel (Ctrl+Shift+S). */
  .save-backdrop { position: fixed; inset: 0; z-index: 60; background: rgba(0, 0, 0, 0.35); }
  .save-panel {
    position: fixed;
    z-index: 61;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: min(420px, calc(100vw - 24px));
    box-sizing: border-box;
    padding: 14px 16px 12px;
    background: var(--panel);
    color: var(--text);
    border: 1px solid var(--border);
    border-radius: 10px;
    box-shadow: 0 12px 40px rgba(0, 0, 0, 0.4);
  }
  .save-head { display: flex; align-items: center; justify-content: space-between; font-size: 15px; font-weight: 700; margin-bottom: 10px; }
  .save-x { background: none; border: none; color: var(--text-dim); font-size: 20px; cursor: pointer; line-height: 1; }
  .save-x:hover { color: var(--text); }
  .save-label { display: block; margin: 10px 0 5px; font-size: 10.5px; font-weight: 700; letter-spacing: 0.06em; text-transform: uppercase; color: var(--text-dim); }
  .save-name {
    display: flex; align-items: center;
    border: 1px solid var(--border); border-radius: 6px; background: var(--bg); padding: 0 8px;
  }
  .save-name:focus-within { border-color: var(--accent); }
  .save-name input { flex: 1; min-width: 0; border: none; outline: none; background: none; color: var(--text); font: inherit; font-size: 13.5px; padding: 6px 0; }
  .save-name span { color: var(--text-dim); font-size: 13px; }
  .save-opts { display: grid; grid-template-columns: repeat(auto-fit, minmax(112px, 1fr)); gap: 8px; }
  .save-opt {
    display: flex; flex-direction: column; align-items: flex-start; gap: 4px;
    padding: 9px 10px; text-align: left; cursor: pointer;
    background: var(--bg); color: var(--text);
    border: 1px solid var(--border); border-radius: 7px; font-family: inherit;
  }
  .save-opt:hover, .save-opt:focus-visible { border-color: var(--accent); background: color-mix(in srgb, var(--accent) 10%, var(--bg)); outline: none; }
  .save-opt b { font-size: 13px; }
  .save-opt span { font-size: 11px; color: var(--text-dim); line-height: 1.3; }
  .save-msg { margin-top: 10px; font-size: 12px; color: #e0a030; }
  .save-foot { display: flex; justify-content: flex-end; margin-top: 12px; }
  .save-cancel {
    background: var(--bg); color: var(--text); border: 1px solid var(--border);
    border-radius: 6px; padding: 5px 14px; cursor: pointer; font-family: inherit; font-size: 12.5px;
  }
  .save-cancel:hover { border-color: var(--accent); }
  /* Page drag: the grip in the left margin, and where the card will land. */
  .card-grip {
    position: absolute;
    left: 2px;
    width: 11px;
    z-index: 6;
    border-radius: 3px;
    cursor: grab;
    opacity: 0.45;
    background-image: radial-gradient(circle, #7a7a7a 1.1px, transparent 1.3px);
    background-size: 5px 5px;
    background-position: center;
  }
  .card-grip:hover { opacity: 1; background-color: rgba(26, 111, 212, 0.12); }
  .page-drop {
    position: absolute;
    left: 6px;
    right: 6px;
    height: 0;
    border-top: 3px solid #1a6fd4;
    transform: translateY(-1px);
    pointer-events: none;
    z-index: 6;
  }
  .page-drop.copy { border-top-style: dashed; }
  /* The hovered card's cite, at the right edge and level with the line under the
     pointer. Informational only - it must never take a click or a caret. */
  .cite-hover {
    position: absolute;
    right: 6px;
    max-width: 45%;
    pointer-events: none;
    user-select: none;
    z-index: 5;
    padding: 0 7px;
    border-radius: 999px;
    background: var(--panel);
    border: 1px solid var(--border);
    color: var(--text-dim);
    font-family: inherit;
    font-size: 11px;
    font-weight: 600;
    line-height: 17px;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    box-shadow: 0 1px 4px rgba(0, 0, 0, 0.12);
  }
  :global([data-theme="dark"]) .doc-scroll { background: #1c1c1c; }
  :global([data-theme="slate"]) .doc-scroll { background: #2b3038; }
  .doc-page {
    max-width: none;
    margin: 0;
    background: #fff;
    padding: 10px 16px;
    box-shadow: none;
    min-height: 100%;
    box-sizing: border-box;
    /* The doc/editing surface follows the default font (Calibri by default). */
    font-family: var(--doc-font, "Calibri", "Segoe UI", Arial, sans-serif);
  }
  :global([data-theme="dark"]) .doc-page { background: #1c1c1c; }
  :global([data-theme="slate"]) .doc-page { background: #2b3038; }
  .doc-page :global(.doc-view) { min-height: 100%; display: flex; flex-direction: column; }
  .doc-page :global(.doc-view[hidden]) { display: none; }
  .doc-page :global(.ProseMirror) { flex: 1; min-height: 100%; caret-color: #1a6fd4; }
  :global([data-theme="dark"]) .doc-page :global(.ProseMirror),
  :global([data-theme="slate"]) .doc-page :global(.ProseMirror) { caret-color: #4a9eff; }
</style>
