<script lang="ts">
  import { isOtherLane, laneAbbr, laneLabel, sourceCol, type Row, type Sheet } from "../model/types";
  import { store } from "../model/round.svelte";
  import { settings } from "../model/settings.svelte";
  import { matchesAny, combosLabel } from "../model/keymap";
  import { answerNumbers, spanHeading } from "../model/lineup.svelte";
  import { smartKit } from "$lib/smart/kit.svelte";
  import GridCell from "./GridCell.svelte";
  import { guard } from "../model/crash";
  import { nodeChip, type DocNode } from "../docx/parse";

  let {
    sheet,
    spread = false,
  }: {
    sheet: Sheet;
    spread?: boolean;
  } = $props();

  const speeches = $derived(store.round?.template.speeches ?? []);
  const isMac = typeof navigator !== "undefined" && /Mac/i.test(navigator.platform);
  /** The visible width of the flow, so the tip bar fits the screen rather
   *  than the full (horizontally scrolling) width of every column. */
  let viewW = $state(0);
  $effect(() => {
    const el = scroller;
    if (!el || !showAnsTip) return;
    const ro = new ResizeObserver(() => (viewW = el.clientWidth));
    ro.observe(el);
    return () => ro.disconnect();
  });
  /** The one-time answer-numbers tip: only on a page that has a numbered column. */
  const showAnsTip = $derived(
    !spread && settings.answerNumbers && !settings.answerNumbersTipSeen && !!store.round &&
      answerNumbers.numberedCols(store.round, sheet).length > 0,
  );
  /** The "Now answering" chip's tooltip, with the user's own keys. */
  const ansKeysTip = $derived(
    `Your next answer gets this number, then it moves on by itself. ‹ › to skip around (${combosLabel(settings.keymap.answerPrev, isMac)} / ${combosLabel(settings.keymap.answerNext, isMac)}), + to group.`,
  );
  // Off-case pages start at the 1NC, overviews at the block - like the
  // prototype sheets in a Verbatim flow template. No wasted columns.
  // In spread view every sheet renders the full range so speech columns
  // align vertically across all visible flows; pre-start cells are dead.
  const colStart = $derived(spread ? 0 : sheet.startCol);
  // A sheet can pin its own column order (PF contention sheets do). Ignored in
  // spread so every flow still lines its speech columns up vertically. Values
  // are real template indices, so everything downstream addresses cells the same.
  const customCols = $derived.by(() => {
    if (spread || !sheet.cols) return null;
    const idx = new Map(speeches.map((s, i) => [s.id, i]));
    return sheet.cols
      .map((id) => idx.get(id))
      .filter((c): c is number => c !== undefined);
  });
  // Either lane can be collapsed to declutter. Purely a view filter - the cells
  // still exist and still export; only the rendering skips them.
  const visibleSpeeches = $derived(
    (customCols
      ? customCols.map((c) => speeches[c])
      : speeches.slice(colStart)
    ).filter((s) => !store.isLaneHidden(s.id)),
  );
  // Color follows the SPEECH, not the page: aff columns blue, neg columns
  // red on every sheet - like flowing with two pens. Template-driven, so it
  // works for Policy, LD, and PF (either speaking order) automatically.
  // Columns stretch to fill the window; scroll horizontally only when the
  // window is narrower than nCols × colMinWidth.
  const colTemplate = $derived(
    `repeat(${visibleSpeeches.length}, minmax(${settings.colMinWidth}px, 1fr))`,
  );
  // The column indices each row renders. One shared array beats `.slice()` per
  // row - that allocated a copy of every row's cells on every grid render.
  // Real column indices, in render order. Derived from the SAME filter as the
  // headers rather than `colStart + k`, which silently desynced from them the
  // moment a lane was hidden - the headers would shift left while the cells
  // stayed put.
  const colIdx = $derived.by(() => {
    const cols = customCols
      ? customCols.filter((c) => !store.isLaneHidden(speeches[c].id))
      : speeches
          .map((_, c) => c)
          .filter((c) => c >= colStart && !store.isLaneHidden(speeches[c].id));
    if (settings.myLaneSide !== "right") return cols;
    // ⚠ RENDER ORDER ONLY. The values in `cols` are real template indices and
    // stay real - everything downstream (the cell lookup, `sourceCol`, the
    // "AT:" walk, `sheet.startCol`) keeps addressing columns by those numbers.
    // Only the order they are drawn in changes, which is what keeps session 9's
    // rule intact: a view setting must not change what the speech doc exports.
    //
    // Lanes of a group are adjacent, so this swaps within each group's slot
    // rather than sorting globally - a sort would be free to move columns that
    // have nothing to do with lanes.
    const out = cols.slice();
    for (let i = 0; i < out.length - 1; i++) {
      const a = speeches[out[i]];
      const b = speeches[out[i + 1]];
      if (!a?.laneGroup || a.laneGroup !== b?.laneGroup) continue;
      // Put MY lane second. `laneHere`, never lane 0 - the whole point is that
      // "mine" differs between the two partners.
      if (a.lane === store.laneHere) {
        out[i] = out[i + 1];
        out[i + 1] = cols[i];
      }
      i++; // this pair is settled
    }
    return out;
  });

  /**
   * How many grid rows one flow row needs.
   *
   * One, as it always was - unless a block is expanded somewhere in the row.
   * Then each of its parts gets a track of its own (plus a last track for the
   * block's "+ response" button), and the block and the column answering it
   * both lay themselves out against those tracks with `subgrid`. That is what
   * makes an answer tile start exactly level with the part it answers, with no
   * measuring and no height-syncing between two sibling components.
   *
   * Two expanded blocks in one row simply take the larger count; each pair
   * still lines up with itself, because both sides of a pair place their
   * children from track 2 onward in the same order.
   */
  function rowTracks(row: Row): number {
    let parts = 0;
    for (const c of colIdx) {
      const cell = row.cells[c];
      if (cell?.expanded && cell.items?.length) {
        parts = Math.max(parts, cell.items.length + 1);
      }
    }
    return 1 + parts;
  }

  // Rename a speech column: double-click its header to edit the label (e.g. LD's
  // "NR" -> "2NR", or PF's "Pro Reb" -> whatever you call it). Templates are
  // presets, so this just renames the speech on this round and it persists.
  //
  // ⚠ Keyed on the REAL column index from `colIdx`, never a loop position. With
  // a partner lane hidden the two disagree, and a loop-position key would rename
  // whatever column happened to sit at that spot.
  let editingCol = $state<number | null>(null);
  let editText = $state("");
  function startRenameHeader(col: number, current: string) {
    editingCol = col;
    editText = current;
  }
  function commitRenameHeader() {
    if (editingCol !== null) {
      store.renameSpeech(editingCol, editText);
      editingCol = null;
    }
  }
  // Where each column's block-answer mirror reads from. Normally the column to
  // the left; a partner lane points past its sibling at the speech both lanes
  // answer. Computed once per template rather than per cell - every rendered
  // cell asks for it.
  const srcCol = $derived.by(() => {
    const t = store.round?.template;
    const out: number[] = [];
    for (let c = 0; c < speeches.length; c++) {
      out[c] = t ? sourceCol(t, c) : c - 1;
    }
    return out;
  });

  /**
   * For each column in one row, the column holding the open block whose parts it
   * carries - the nearest one to its LEFT, or -1.
   *
   * ⚠ Not `srcCol`. A part of a block isn't answered once and finished: the
   * answer gets answered, and that gets answered, out to the last speech. So
   * every column after a block carries that block's parts, not just the one
   * column that directly answers it. A block carries nobody else's parts - it
   * is busy laying out its own.
   */
  function blockColFor(row: Row): number[] {
    const out: number[] = [];
    let open = -1;
    for (const c of colIdx) {
      const cell = row.cells[c];
      const isBlock = !!cell?.expanded && !!cell.items?.length;
      out[c] = isBlock ? -1 : open;
      if (isBlock) open = c;
    }
    return out;
  }

  let scroller: HTMLDivElement | undefined = $state();
  let dropTargetCell = $state<{ r: number; c: number } | null>(null);

  // ---- Doc Search drag bridge ------------------------------------------
  // Blocks dragged from DocSearch carry a 'text/nimbus-block' MIME type.
  // Drop onto any cell: the header + full card go into the FLOW cell only.
  // Dropping never touches the speech doc - cards reach the doc only via the
  // explicit "Cell → Doc" / "Send to Doc" actions (you might be flowing an
  // opponent's cards and don't want them landing in your speech).

  function isBlockDrag(e: DragEvent): boolean {
    const t = e.dataTransfer?.types;
    return !!t && (t.includes("text/nimbus-block") || t.includes("text/nimbus-quickcard"));
  }

  function ondragover_grid(e: DragEvent) {
    if (!isBlockDrag(e)) return;
    e.preventDefault();
    if (e.dataTransfer) e.dataTransfer.dropEffect = "copy";
    const cell = cellAt(e as unknown as MouseEvent);
    dropTargetCell = cell;
  }

  function ondragleave_grid(e: DragEvent) {
    // Only clear if leaving the grid entirely
    if (!(e.currentTarget as HTMLElement).contains(e.relatedTarget as Node)) {
      dropTargetCell = null;
    }
  }

  function ondrop_grid(e: DragEvent) {
    if (!isBlockDrag(e)) return;
    e.preventDefault();
    dropTargetCell = null;
    // A quick card carries a structured flow form → build the same cell (chip +
    // items) a real card produces, not flat text.
    const qc = e.dataTransfer?.getData("text/nimbus-quickcard");
    if (qc) {
      const rc = cellAt(e as unknown as MouseEvent);
      if (!rc) return;
      let flow: { header?: string; chip?: string; card?: unknown; items?: { text: string; kind: "card" | "response"; chip?: string; card?: unknown }[] };
      try { flow = JSON.parse(qc); } catch { return; }
      store.mutate((round) => {
        const s = round.sheets.find((x) => x.id === sheet.id);
        if (!s) return;
        store.ensureRows(rc.r, s);
        const dc = s.rows[rc.r].cells[rc.c];
        dc.text = flow.header ?? "";
        if (flow.chip) dc.chip = flow.chip; else delete dc.chip;
        if (flow.card) dc.card = flow.card; else delete dc.card;
        if (flow.items?.length) {
          dc.items = flow.items.map((i) => ({ id: crypto.randomUUID(), text: i.text, kind: i.kind, chip: i.chip, card: i.card }));
          dc.expanded = false; // collapsed by default; expand with the ▸

        } else {
          delete dc.items;
          delete dc.expanded;
        }
      });
      store.cursor = { row: rc.r, col: rc.c };
      return;
    }
    const raw = e.dataTransfer?.getData("text/nimbus-block");
    if (!raw) return;
    let payload: { header: string; fullCard: string; node?: DocNode; smartFile?: string; searchFile?: string; searchMtime?: number };
    try { payload = JSON.parse(raw); } catch { return; }
    const cell = cellAt(e as unknown as MouseEvent);
    if (!cell) return;
    const { r, c } = cell;
    const node = payload.node;
    // From the Smart tray: the same cell a click there builds, with the exact
    // CardMirror copy, so the block keeps its tables when it goes to the doc.
    if (node && payload.smartFile) {
      const sheetId = sheet.id;
      void smartKit.insertAt(sheetId, r, c, node, payload.smartFile).then((ok) => {
        if (ok && store.activeSheetId === sheetId) store.cursor = { row: r, col: c };
      });
      return;
    }
    // From Ctrl+K search: the same, reading the exact copy from the file.
    if (node && payload.searchFile && "__TAURI_INTERNALS__" in window) {
      const sheetId = sheet.id;
      void smartKit.insertFromLibrary(sheetId, r, c, node, payload.searchFile, payload.searchMtime).then((ok) => {
        if (ok && store.activeSheetId === sheetId) store.cursor = { row: r, col: c };
      });
      return;
    }
    const chip = node ? nodeChip(node) : undefined;
    // A dragged block/hat carries its cards in `node.children`. This path used to
    // write only the header and throw them away, so dropping a block gave you a
    // bare title with its cards invisible and unreachable - while inserting the
    // SAME node with Enter in Doc Search built the expandable multi-item cell.
    // Mirror insertNode()'s cardsUnder() walk so both routes agree.
    const cards: DocNode[] = [];
    const walk = (ns: DocNode[] | undefined) => {
      for (const n of ns ?? []) {
        if (n.level >= 4 || n.isAnalytic) cards.push(n);
        else walk(n.children);
      }
    };
    if (node) walk(node.children);
    store.mutate((round) => {
      const s = round.sheets.find((s) => s.id === sheet.id);
      if (!s) return;
      store.ensureRows(r, s);
      const dc = s.rows[r].cells[c];
      dc.text = payload.header;
      // Clear on absence too: dropping onto a filled cell used to leave the old
      // cell's chip/card/items behind, mixing two arguments into one cell.
      if (chip) dc.chip = chip; else delete dc.chip;
      if (node) dc.card = node; else delete dc.card;
      if (cards.length) {
        dc.items = cards.map((n) => ({
          id: crypto.randomUUID(),
          text: n.text,
          kind: "card" as const,
          chip: nodeChip(n),
          card: n,
        }));
        dc.expanded = false; // collapsed by default; expand with the ▸
      } else {
        delete dc.items;
        delete dc.expanded;
      }
    });
    store.cursor = { row: r, col: c };
  }

  // Unlimited paper: keep the sheet at least a viewport tall, keep blank rows
  // below the last used row, and grow further as the user scrolls down.
  $effect(() => {
    // Track row/cell text so the buffer grows as you fill the sheet.
    const rows = sheet.rows;
    guard("Grid.ensureRows", () => {
      // findLastIndex + a non-allocating blank test: this runs on every edit to
      // a trailing cell, and `.trim()` per cell allocated a string per scan.
      const lastUsed = rows.findLastIndex((r) => r.cells.some(hasText));
      const viewportRows = scroller ? Math.ceil(scroller.clientHeight / 27) : 30;
      store.ensureRows(Math.max(lastUsed + 3, viewportRows), sheet);
    });
  });

  /** Non-blank cell text, without allocating a trimmed copy. */
  function hasText(c: { text?: string } | undefined): boolean {
    const t = c?.text;
    if (!t) return false;
    for (let i = 0; i < t.length; i++) if (t.charCodeAt(i) > 32) return true;
    return false;
  }

  function onscroll() {
    if (!scroller) return;
    const nearBottom =
      scroller.scrollTop + scroller.clientHeight > scroller.scrollHeight - 300;
    if (nearBottom) store.ensureRows(sheet.rows.length + 20, sheet);
    // Fades are pure scroll math (no layout read) so they track the scroll
    // exactly; the star scan measures every starred cell, so it's throttled.
    updateFades();
    scheduleStarScan();
  }

  // ---- off-screen cues (main flow only) ----
  let moreAbove = $state(false);
  let moreBelow = $state(false);
  let starsAbove = $state(0);
  let starsBelow = $state(0);

  function updateFades() {
    if (!scroller || spread) return;
    moreAbove = scroller.scrollTop > 4;
    moreBelow =
      scroller.scrollTop + scroller.clientHeight < scroller.scrollHeight - 4;
  }

  // The star scan calls getBoundingClientRect per starred cell, each forcing a
  // layout flush. Running it on every scroll event was the grid's scroll jank;
  // at most one scan per frame-ish interval is plenty for a counter pill.
  let starTimer: ReturnType<typeof setTimeout> | null = null;
  function scheduleStarScan() {
    if (starTimer || spread) return;
    starTimer = setTimeout(() => {
      starTimer = null;
      updateStars();
    }, 60);
  }

  function updateStars() {
    if (!scroller || spread) return;
    const stars = scroller.querySelectorAll(".cell.starred");
    if (stars.length === 0) {
      starsAbove = 0;
      starsBelow = 0;
      return;
    }
    const srect = scroller.getBoundingClientRect();
    let above = 0;
    let below = 0;
    for (const el of stars) {
      const r = el.getBoundingClientRect();
      if (r.bottom < srect.top + 2) above++;
      else if (r.top > srect.bottom - 2) below++;
    }
    starsAbove = above;
    starsBelow = below;
  }

  function updateCues() {
    updateFades();
    updateStars();
  }

  /** Scroll to the nearest off-screen starred cell in the given direction. */
  function scrollToStar(dir: -1 | 1) {
    if (!scroller) return;
    const srect = scroller.getBoundingClientRect();
    let best: Element | null = null;
    let bestDist = Infinity;
    for (const el of scroller.querySelectorAll(".cell.starred")) {
      const r = el.getBoundingClientRect();
      const off = dir < 0 ? r.bottom < srect.top + 2 : r.top > srect.bottom - 2;
      if (!off) continue;
      const dist = dir < 0 ? srect.top - r.bottom : r.top - srect.bottom;
      if (dist < bestDist) { bestDist = dist; best = el; }
    }
    best?.scrollIntoView({ behavior: "smooth", block: "center" });
  }

  // Recompute cues whenever the sheet content changes or on first paint. Runs
  // off a timeout rather than a rAF so it can't be starved while the pane isn't
  // being composited, and so it lands after the DOM has the new rows.
  $effect(() => {
    void sheet.rows.length;
    if (spread) return;
    const t = setTimeout(updateCues, 0);
    return () => clearTimeout(t);
  });

  $effect(() => () => {
    if (starTimer) clearTimeout(starTimer);
  });

  // ---- Excel-style range selection ---------------------------------------
  // Drag across cells to highlight a block; drag from inside a highlighted
  // block to move it. Single click stays a normal text edit.
  let drag = $state<{
    mode: "select" | "move";
    startR: number;
    startC: number;
    moved: boolean;
  } | null>(null);

  function cellAt(e: MouseEvent): { r: number; c: number } | null {
    const el = (e.target as HTMLElement).closest<HTMLElement>("[data-r]");
    if (!el) return null;
    return { r: Number(el.dataset.r), c: Number(el.dataset.c) };
  }

  function onmousedown(e: MouseEvent) {
    if (e.button !== 0) return;
    const rc = cellAt(e);
    if (!rc) return;
    // Shift+click: extend/create a selection from the cursor.
    if (e.shiftKey && store.cursor && store.activeSheetId === sheet.id) {
      e.preventDefault();
      store.selection = {
        anchor: { ...store.cursor },
        focus: { row: rc.r, col: rc.c },
      };
      return;
    }
    const insideSelection =
      store.activeSheetId === sheet.id &&
      store.hasMultiSelection &&
      store.inSelection(rc.r, rc.c);
    drag = {
      mode: insideSelection ? "move" : "select",
      startR: rc.r,
      startC: rc.c,
      moved: false,
    };
    // Starting a move must not enter text editing.
    if (insideSelection) e.preventDefault();
  }

  function onmousemove(e: MouseEvent) {
    if (!drag || !(e.buttons & 1)) return;
    const rc = cellAt(e);
    if (!rc) return;
    if (rc.r !== drag.startR || rc.c !== drag.startC) drag.moved = true;
    if (drag.mode === "select" && drag.moved) {
      e.preventDefault();
      store.activeSheetId = sheet.id;
      store.selectAll = false;
      store.selection = {
        anchor: { row: drag.startR, col: drag.startC },
        focus: { row: rc.r, col: rc.c },
      };
      (document.activeElement as HTMLElement | null)?.blur?.();
    }
  }

  function onmouseup(e: MouseEvent) {
    if (!drag) return;
    const rc = cellAt(e);
    if (drag.mode === "move" && drag.moved && rc) {
      store.moveSelection(rc.r - drag.startR, rc.c - drag.startC);
    } else if (!drag.moved) {
      // Plain click: back to normal editing.
      store.selection = null;
    }
    drag = null;
  }

  // ---- auto-scroll while range-selecting past an edge (like Word / Excel) --
  // Dragging a selection up onto the column headers (or above the grid), or to
  // the bottom / side edge, scrolls the flow and keeps extending the selection
  // to the cell at that edge. Window-level while a drag is on: the pointer is
  // usually OUTSIDE the grid when this matters, where the grid's own
  // mousemove never fires.
  const EDGE = 14; // px inside the bottom/side edges that also scroll
  let lastPt: { x: number; y: number } | null = null;
  let autoRaf = 0;

  /** The box that actually scrolls: the grid itself, or (spread view) the
   *  nearest scrollable ancestor. */
  function scrollBox(): HTMLElement | null {
    for (let el: HTMLElement | null = scroller ?? null; el; el = el.parentElement) {
      const oy = getComputedStyle(el).overflowY;
      if ((oy === "auto" || oy === "scroll") && el.scrollHeight > el.clientHeight) return el;
    }
    return scroller ?? null;
  }

  function stopAutoScroll() {
    if (autoRaf) cancelAnimationFrame(autoRaf);
    autoRaf = 0;
    lastPt = null;
  }

  function autoScrollTick() {
    autoRaf = 0;
    const box = scrollBox();
    if (!drag || drag.mode !== "select" || !lastPt || !box || !scroller) return;
    const rect = box.getBoundingClientRect();
    // The sticky header row covers the top of the grid's own scroller: the
    // cell area starts under it, and the header itself is the "above" zone.
    const headers = box === scroller ? scroller.querySelector<HTMLElement>(".headers") : null;
    const top = rect.top + (headers?.offsetHeight ?? 0);
    const bottom = rect.top + box.clientHeight;
    const left = rect.left;
    const right = rect.left + box.clientWidth;
    const { x, y } = lastPt;
    // Faster the further past the edge, like Word. px per frame.
    // On the header row: ~10 rows/s. 30px above the grid: ~40 rows/s.
    const speed = (past: number) => Math.min(36, 2 + past * 0.3);
    // Inner edge bands only count once the drag has really started, so a
    // click on the last visible row doesn't creep the page.
    const band = drag.moved ? EDGE : 0;
    let dy = 0;
    let dx = 0;
    if (y < top) dy = -speed(top - y);
    else if (y > bottom - band) dy = speed(y - (bottom - band));
    if (x < left + band) dx = -speed(left + band - x);
    else if (x > right - band) dx = speed(x - (right - band));
    if (!dx && !dy) return;
    const beforeTop = box.scrollTop;
    const beforeLeft = box.scrollLeft;
    box.scrollBy(dx, dy);
    // Extend the selection to the cell now under the (clamped) pointer.
    const cx = Math.min(Math.max(x, left + 2), right - 2);
    const cy = Math.min(Math.max(y, top + 2), bottom - 2);
    const el = document.elementFromPoint(cx, cy)?.closest<HTMLElement>("[data-r]");
    if (el && scroller.contains(el)) {
      const r = Number(el.dataset.r);
      const c = Number(el.dataset.c);
      if (r !== drag.startR || c !== drag.startC) drag.moved = true;
      if (drag.moved) {
        store.activeSheetId = sheet.id;
        store.selectAll = false;
        store.selection = {
          anchor: { row: drag.startR, col: drag.startC },
          focus: { row: r, col: c },
        };
        (document.activeElement as HTMLElement | null)?.blur?.();
      }
    }
    // Keep going while it can still move; stop at the ends.
    if (box.scrollTop !== beforeTop || box.scrollLeft !== beforeLeft) {
      autoRaf = requestAnimationFrame(autoScrollTick);
    }
  }

  function onWindowDragMove(e: MouseEvent) {
    if (!drag || drag.mode !== "select" || !(e.buttons & 1)) {
      stopAutoScroll();
      return;
    }
    lastPt = { x: e.clientX, y: e.clientY };
    if (!autoRaf) autoRaf = requestAnimationFrame(autoScrollTick);
  }

  function onWindowMouseUp(e: MouseEvent) {
    stopAutoScroll();
    // Released outside the grid (typical after dragging up past the headers):
    // the grid's own mouseup never fires, so end the drag here. The selection
    // stays. Inside the grid, `onmouseup` already handled it.
    if (drag && !(scroller && scroller.contains(e.target as Node))) drag = null;
  }

  $effect(() => {
    if (!drag) return;
    window.addEventListener("mousemove", onWindowDragMove);
    window.addEventListener("mouseup", onWindowMouseUp);
    return () => {
      window.removeEventListener("mousemove", onWindowDragMove);
      window.removeEventListener("mouseup", onWindowMouseUp);
      stopAutoScroll();
    };
  });

  /** Keyboard ops on a multi-cell selection (editor is blurred then). */
  function onSelectionKeys(e: KeyboardEvent) {
    if (store.activeSheetId !== sheet.id || !store.hasMultiSelection) return;
    const km = settings.keymap;
    if (e.key === "Backspace" || e.key === "Delete") {
      e.preventDefault();
      store.clearSelectedCells();
    } else if (e.key === "Escape") {
      store.selection = null;
    } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "c" && !e.shiftKey) {
      e.preventDefault();
      const tsv = store.selectionTsv();
      store.copiedTsv = tsv;
      void navigator.clipboard.writeText(tsv);
    } else if (matchesAny(e, km.markDropped)) {
      e.preventDefault();
      store.applyToSelection((c) => {
        const m = (c.marks ??= {});
        m.dropped = !m.dropped;
      });
    } else if (matchesAny(e, km.markStarred)) {
      e.preventDefault();
      store.applyToSelection((c) => {
        const m = (c.marks ??= {});
        m.starred = !m.starred;
      });
    } else if (matchesAny(e, km.markImpact)) {
      e.preventDefault();
      store.applyToSelection((c) => {
        const m = (c.marks ??= {});
        m.impact = !m.impact;
      });
    } else if (matchesAny(e, km.markAnalytic)) {
      e.preventDefault();
      store.applyToSelection((c) => {
        const m = (c.marks ??= {});
        m.evidence = m.evidence === "analytic" ? undefined : "analytic";
      });
    } else if (matchesAny(e, km.markCard)) {
      e.preventDefault();
      store.applyToSelection((c) => {
        const m = (c.marks ??= {});
        m.evidence = m.evidence === "card" ? undefined : "card";
      });
    }
  }
</script>

<svelte:window onkeydown={onSelectionKeys} />

<div class="grid-wrap">
{#if !spread}
  <div class="edge-fade top" class:on={moreAbove}></div>
  <div class="edge-fade bottom" class:on={moreBelow}></div>
  {#if starsAbove > 0}
    <button class="star-pill top" onclick={() => scrollToStar(-1)} title="Scroll to the nearest starred argument above">★ {starsAbove} above ↑</button>
  {/if}
  {#if starsBelow > 0}
    <button class="star-pill bottom" onclick={() => scrollToStar(1)} title="Scroll to the nearest starred argument below">★ {starsBelow} below ↓</button>
  {/if}
{/if}
<!-- svelte-ignore a11y_no_static_element_interactions -->
<div
  class="grid-scroll"
  data-tour="grid"
  class:dragging={drag !== null && drag.moved}
  bind:this={scroller}
  {onscroll}
  {onmousedown}
  {onmousemove}
  {onmouseup}
  ondragover={ondragover_grid}
  ondragleave={ondragleave_grid}
  ondrop={ondrop_grid}
>
  <div class="headers" data-tour="headers" style="grid-template-columns: {colTemplate}">
    {#each colIdx as c (speeches[c].id)}
      {@const speech = speeches[c]}
      {@const otherLane = isOtherLane(speech, store.laneHere)}
      {@const abbrHere = laneAbbr(speech, store.laneHere)}
      <!-- Lane collapse lives on the lane itself, not the ribbon: with more than
           one split speech on a flow, a single toolbar button cannot say WHICH
           lane it means. `restores` is the group's other lane already being
           hidden, in which case this header is the only way back. -->
      {@const restores = !!speech.laneGroup
        && speeches.some((s) => s.laneGroup === speech.laneGroup && store.isLaneHidden(s.id))}
      <div
        class="header"
        class:aff={speech.side === "aff"}
        class:neg={speech.side === "neg"}
        class:dead={c < sheet.startCol}
        class:lane={!!speech.laneGroup}
        class:mylane={speech.laneGroup ? speech.lane === store.laneHere : false}
        class:editing={editingCol === c}
        title={editingCol === c
          ? ""
          : speech.laneGroup
            ? `${laneLabel(speech, store.laneHere)} (double-click to rename)`
            : `${laneLabel(speech, store.laneHere)} (double-click to rename)`}
        ondblclick={() => startRenameHeader(c, abbrHere)}
      >
        {#if editingCol === c}
          <!-- svelte-ignore a11y_autofocus -->
          <input
            class="header-rename"
            bind:value={editText}
            autofocus
            onblur={commitRenameHeader}
            onkeydown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") { e.preventDefault(); commitRenameHeader(); }
              else if (e.key === "Escape") { editingCol = null; }
            }}
          />
        {:else}
          {abbrHere}
          {#if speech.laneGroup}
            <button
              class="lane-hide"
              class:restoring={restores}
              title={restores
                ? "Bring the other column back"
                : `Collapse ${otherLane ? "your partner's" : "your"} column - view only, it changes nothing you send to the doc`}
              onclick={(e) => { e.stopPropagation(); store.toggleLane(speech.id); }}
            >{restores ? "⇥" : "⇤"}</button>
          {/if}
          {@const ansPrefix = store.round ? answerNumbers.prefix(store.round, c, sheet) : null}
          {#if ansPrefix && store.round}
            {@const cur = answerNumbers.current(store.round, sheet, c)}
            {@const gaps = answerNumbers.missing(sheet, c)}
            <!-- svelte-ignore a11y_no_static_element_interactions -->
            <span class="ans-ctr" title={ansKeysTip} ondblclick={(e) => e.stopPropagation()}>
              <button onclick={(e) => { e.stopPropagation(); store.round && answerNumbers.step(store.round, sheet, c, "prev"); }} aria-label="Previous argument">‹</button>
              <b>{spanHeading(ansPrefix, cur)}</b>
              <button onclick={(e) => { e.stopPropagation(); store.round && answerNumbers.step(store.round, sheet, c, "next"); }} aria-label="Next argument">›</button>
              <button onclick={(e) => { e.stopPropagation(); store.round && answerNumbers.step(store.round, sheet, c, cur.b > cur.a ? "ungroup" : "group"); }}
                title={cur.b > cur.a ? "Un-group the last one" : "Also answer the next one (group, e.g. 2-3)"}>{cur.b > cur.a ? "−" : "+"}</button>
              {#if gaps.length}
                <span class="ans-gap" title="No answer is numbered {gaps.join(', ')} yet - skipped on purpose, or missed?">⚠{gaps.length > 2 ? `${gaps.length}` : gaps.join(",")}</span>
              {/if}
            </span>
          {:else if c >= sheet.startCol && answerNumbers.needsSide(store.round, c, sheet)}
            <!-- The round doesn't say which side you're on: one click on the
                 speech you give tells it. -->
            <button
              class="ans-ctr ask"
              ondblclick={(e) => e.stopPropagation()}
              onclick={(e) => { e.stopPropagation(); const sd = speech.side; if (store.round && (sd === "aff" || sd === "neg")) answerNumbers.pickSide(store.round, sd); }}
              title="Answer numbers: click if you give this speech, and your answers here get numbered"
            ># mine</button>
          {/if}
        {/if}
      </div>
    {/each}
    {#if showAnsTip}
      <!-- Shown once, the first time a numbered column appears: the two things
           nobody would guess - the badge is clickable, and "No number" exists.
           Part of the sticky header row, so it pushes the flow down instead of
           covering anything, and can't be clipped at a window edge. -->
      <div class="ans-tip" role="note" style={viewW ? `width: ${viewW}px` : ""}>
        <span><b>Answer numbers:</b> each answer you add gets the next number. <b>Click a number</b> to group it with the one before or after, slide it up or down, or mark it <b>No number</b> for an overview.</span>
        <button onclick={() => { settings.answerNumbersTipSeen = true; settings.save(); }}>Got it</button>
      </div>
    {/if}
  </div>
  {#each sheet.rows as row, r (row.id)}
    {@const tracks = rowTracks(row)}
    {@const blockCols = blockColFor(row)}
    <div
      class="row"
      style="grid-template-columns: {colTemplate}; grid-template-rows: repeat({tracks}, auto)"
    >
      {#each colIdx as c (c)}
        {#if c < sheet.startCol}
          <div class="dead-cell"></div>
        {:else if row.cells[c]}
          <GridCell
            cell={row.cells[c]}
            row={r}
            col={c}
            sheetId={sheet.id}
            side={speeches[c]?.side ?? "neutral"}
            isLabel={r === 0 && c === sheet.startCol}
            blockCell={blockCols[c] >= sheet.startCol ? row.cells[blockCols[c]] : undefined}
            blockCol={blockCols[c]}
            firstAnswerCol={blockCols[c] >= 0 && srcCol[c] === blockCols[c]}
            speechId={speeches[c]?.id ?? ""}
            isLastCol={c === speeches.length - 1}
            dropTarget={dropTargetCell?.r === r && dropTargetCell?.c === c}
          />
        {/if}
      {/each}
    </div>
  {/each}
</div>
</div>

<style>
  .grid-wrap {
    flex: 1;
    min-height: 0;
    position: relative;
    display: flex;
    flex-direction: column;
  }
  .grid-scroll {
    flex: 1;
    overflow: auto;
  }
  .edge-fade {
    position: absolute;
    left: 0;
    right: 0;
    height: 22px;
    pointer-events: none;
    opacity: 0;
    transition: opacity 0.15s;
    z-index: 3;
  }
  .edge-fade.on { opacity: 1; }
  .edge-fade.top {
    top: 0;
    background: linear-gradient(to bottom, var(--bg), transparent);
  }
  .edge-fade.bottom {
    bottom: 0;
    background: linear-gradient(to top, var(--bg), transparent);
  }
  .star-pill {
    position: absolute;
    left: 50%;
    transform: translateX(-50%);
    z-index: 4;
    background: var(--star, #d4a017);
    color: #1a1a1a;
    border: none;
    border-radius: 999px;
    padding: 3px 12px;
    font-size: 11px;
    font-weight: 700;
    cursor: pointer;
    box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28);
    animation: star-pulse 1.6s ease-in-out infinite;
  }
  .star-pill.top { top: 6px; }
  .star-pill.bottom { bottom: 6px; }
  @keyframes star-pulse {
    0%, 100% { box-shadow: 0 2px 8px rgba(0, 0, 0, 0.28); }
    50% { box-shadow: 0 2px 14px rgba(212, 160, 23, 0.7); }
  }
  .grid-scroll.dragging,
  .grid-scroll.dragging :global(*) {
    user-select: none;
    -webkit-user-select: none;
    cursor: cell;
  }
  .headers {
    display: grid;
    position: sticky;
    top: 0;
    z-index: 2;
    background: var(--bg);
    border-bottom: 1px solid var(--border);
  }
  .header {
    box-sizing: border-box;
    padding: 5px 8px;
    font-size: 12px;
    font-weight: 600;
    letter-spacing: 0.04em;
    color: var(--text-dim);
    border-right: 1px solid var(--grid-line);
    text-align: center;
  }
  .header.aff {
    color: var(--aff);
  }
  .header.neg {
    color: var(--neg);
  }
  .header.dead {
    opacity: 0.25;
  }
  /* A partner lane is dimmed so the pair reads as one speech split in two,
     and the lane that is YOURS is the one at full strength - at a glance you
     can tell which side of the split you should be typing in. The lanes keep
     their speech's aff/neg colour; only the weight changes. */
  .header.lane {
    opacity: 0.55;
    font-weight: 500;
  }
  .header.lane.mylane {
    opacity: 1;
    font-weight: 700;
  }
  .lane-hide {
    background: none;
    border: none;
    color: inherit;
    cursor: pointer;
    font-size: 11px;
    padding: 0 2px;
    opacity: 0;
  }
  .header.lane:hover .lane-hide {
    opacity: 0.8;
  }
  /* Answer numbers' "Now answering" chip. Inline after the speech name so the
     header keeps its one-line height; it wraps under the name only on a
     column too narrow for both. */
  .ans-ctr {
    display: inline-flex;
    align-items: center;
    gap: 1px;
    margin-left: 6px;
    padding: 0 3px;
    border: 1px solid currentColor;
    border-radius: 4px;
    font-size: 12px;
    font-weight: 700;
    letter-spacing: 0;
    line-height: 1.4;
    vertical-align: middle;
    white-space: nowrap;
  }
  .ans-ctr b {
    padding: 0 2px;
  }
  .ans-ctr button {
    background: none;
    border: none;
    color: inherit;
    cursor: pointer;
    font: inherit;
    padding: 0 5px;
    border-radius: 3px;
  }
  .ans-ctr button:hover {
    background: color-mix(in srgb, currentColor 18%, transparent);
  }
  .ans-ctr.ask {
    background: none;
    color: inherit;
    cursor: pointer;
    opacity: 0.7;
  }
  /* A full-width row of the sticky header grid. */
  .ans-tip {
    grid-column: 1 / -1;
    /* Stays in view while the columns scroll sideways under it. */
    position: sticky;
    left: 0;
    justify-self: start;
    box-sizing: border-box;
    display: flex;
    align-items: center;
    gap: 10px;
    padding: 6px 10px;
    border-top: 1px solid var(--border);
    background: color-mix(in srgb, var(--accent) 10%, var(--bg));
    color: var(--text);
    font-size: 12px;
    line-height: 1.4;
  }
  .ans-tip span {
    flex: 1;
  }
  .ans-tip button {
    flex: none;
    border: none;
    border-radius: 5px;
    padding: 3px 12px;
    background: var(--accent);
    color: var(--bg);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
  }
  .ans-gap {
    color: #c77d00;
    padding-left: 2px;
    cursor: help;
  }
  /* While renaming, the input fills the header cell - a lane's dimming must not
     wash out the field you're typing in, so opacity is reset here too. */
  .header.editing {
    padding: 0;
    opacity: 1;
  }
  .header-rename {
    width: 100%;
    box-sizing: border-box;
    padding: 4px 6px;
    font: inherit;
    font-weight: 600;
    letter-spacing: 0.04em;
    text-align: center;
    color: var(--text);
    background: var(--input-bg, #fff);
    border: 1px solid var(--blue, #4b94ed);
    border-radius: 3px;
    outline: none;
  }
  .dead-cell {
    box-sizing: border-box;
    /* Rows can carry several tracks now (see rowTracks). Anything that isn't
       laying itself out against them spans the lot, exactly as it looked when
       every row had a single track. */
    grid-row: 1 / -1;
    border-right: 1px solid var(--grid-line);
    border-bottom: 1px solid var(--grid-line);
    background: repeating-linear-gradient(
      -45deg,
      transparent,
      transparent 5px,
      var(--grid-line) 5px,
      var(--grid-line) 6px
    );
    opacity: 0.35;
    min-height: 26px;
  }
  .row {
    display: grid;
    align-items: stretch;
  }
</style>
