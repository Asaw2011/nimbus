<script lang="ts">
  // stars from the OTHER pages, so a must-answer on one flow doesn't get lost
  // while you're on another. click to jump there, x to unstar.
  import { store } from "../model/round.svelte";
  import type { Cell } from "../model/types";

  let {
    hereId,
    bottom = false,
    onjump,
  }: { hereId: string | null; bottom?: boolean; onjump: (sheetId: string, row: number, col: number) => void } = $props();

  // Impact ! marks ride along with stars: both mean "don't lose this".
  type Kind = "starred" | "impact";
  type Star = { key: string; kind: Kind; sheetId: string; page: string; row: number; col: number; speech: string; text: string; cell: Cell };
  const KINDS: Kind[] = ["starred", "impact"];

  const stars = $derived.by(() => {
    const r = store.round;
    if (!r) return [] as Star[];
    const speeches = r.template.speeches;
    const out: Star[] = [];
    for (const s of r.sheets) {
      if (s.id === hereId) continue;
      s.rows.forEach((row, ri) => {
        row.cells.forEach((cell, ci) => {
          for (const kind of KINDS) if (cell.marks?.[kind]) {
            out.push({ key: `${s.id}:${row.id}:${ci}:${kind}`, kind, sheetId: s.id, page: s.title || "(untitled)", row: ri, col: ci, speech: speeches[ci]?.abbr ?? "", text: cell.text, cell });
          }
          // block parts carry their own answer tiles, those can be starred too
          for (const it of cell.items ?? []) {
            for (const [sid, a] of Object.entries(it.answers ?? {})) {
              const col = speeches.findIndex((sp) => sp.id === sid);
              for (const kind of KINDS) if (a.marks?.[kind]) out.push({ key: `${s.id}:${it.id}:${sid}:${kind}`, kind, sheetId: s.id, page: s.title || "(untitled)", row: ri, col: col < 0 ? ci : col, speech: speeches[col]?.abbr ?? "", text: a.text, cell: a });
            }
          }
        });
      });
    }
    return out;
  });

  let open = $state(true);

  // Too many chips to fit: they scroll sideways (wheel or trackpad), and the
  // cut-off edge fades instead of showing a scrollbar over the chips.
  let chipsEl = $state<HTMLDivElement | null>(null);
  let fadeL = $state(false);
  let fadeR = $state(false);
  function measureFade() {
    const el = chipsEl;
    if (!el) return;
    fadeL = el.scrollLeft > 2;
    fadeR = el.scrollLeft + el.clientWidth < el.scrollWidth - 2;
  }
  function onWheel(e: WheelEvent) {
    // ctrl+wheel is a pinch / zoom, not a scroll.
    if (!chipsEl || e.ctrlKey || Math.abs(e.deltaX) > Math.abs(e.deltaY)) return;
    chipsEl.scrollLeft += e.deltaY;
  }
  $effect(() => {
    const el = chipsEl;
    void stars.length;
    if (!el) return;
    const ro = new ResizeObserver(measureFade);
    ro.observe(el);
    for (const c of el.children) ro.observe(c);
    return () => ro.disconnect();
  });
  const nStar = $derived(stars.filter((s) => s.kind === "starred").length);
  const nImpact = $derived(stars.length - nStar);

  function unstar(st: Star) {
    store.mutate(() => {
      if (st.cell.marks) st.cell.marks[st.kind] = false;
    });
  }
</script>

{#if stars.length}
  <div class="starred" class:bottom role="region" aria-label="Starred on other pages">
    <button class="toggle" onclick={() => (open = !open)} title={open ? "Hide" : "Show"}>
      {#if nStar}<span class="star">★</span> {nStar} starred{/if}{#if nStar && nImpact}{" · "}{/if}{#if nImpact}<span class="imp">!</span> {nImpact} {nImpact === 1 ? "impact" : "impacts"}{/if} on other pages <span class="caret">{open ? "▾" : "▸"}</span>
    </button>
    {#if open}
      <div class="chips" class:fade-l={fadeL} class:fade-r={fadeR} bind:this={chipsEl} onscroll={measureFade} onwheel={onWheel}>
        {#each stars as st (st.key)}
          <span class="chip">
            <button class="go" class:impact={st.kind === "impact"} onclick={() => onjump(st.sheetId, st.row, st.col)} title="Go to {st.page}{st.speech ? ` · ${st.speech}` : ''}">
              {#if st.kind === "impact"}<span class="imp">!</span>{/if}<b>{st.page}</b>{#if st.speech}<span class="sp">{st.speech}</span>{/if}
              <span class="txt">{st.text.trim() || "(empty cell)"}</span>
            </button>
            <button class="x" onclick={() => unstar(st)} title={st.kind === "impact" ? "Remove" : "Remove"}>×</button>
          </span>
        {/each}
      </div>
    {/if}
  </div>
{/if}

<style>
  .starred {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 4px 10px;
    background: color-mix(in srgb, #e3a008 9%, var(--panel));
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
    min-width: 0;
    font-size: 12px;
  }
  .starred.bottom {
    border-bottom: none;
    border-top: 1px solid var(--border);
  }
  .toggle {
    background: none;
    border: none;
    padding: 2px 0;
    color: var(--text);
    font: inherit;
    font-weight: 600;
    cursor: pointer;
    white-space: nowrap;
    flex-shrink: 0;
  }
  .star { color: #e3a008; }
  .imp { color: var(--mark-impact, #e8792b); font-weight: 900; }
  .caret { color: var(--text-dim); }
  .chips {
    display: flex;
    gap: 6px;
    overflow-x: auto;
    min-width: 0;
    scrollbar-width: none;
    --l: 0px;
    --r: 0px;
    mask-image: linear-gradient(to right, transparent, #000 var(--l), #000 calc(100% - var(--r)), transparent);
  }
  .chips::-webkit-scrollbar { display: none; }
  .chips.fade-l { --l: 28px; }
  .chips.fade-r { --r: 28px; }
  .chip {
    display: inline-flex;
    align-items: center;
    flex-shrink: 0;
    max-width: 320px;
    border: 1px solid color-mix(in srgb, #e3a008 45%, var(--border));
    border-radius: 999px;
    background: var(--panel);
  }
  .go {
    display: inline-flex;
    align-items: center;
    gap: 6px;
    min-width: 0;
    background: none;
    border: none;
    padding: 2px 4px 2px 10px;
    font: inherit;
    color: var(--text);
    cursor: pointer;
  }
  .go:hover .txt { text-decoration: underline; }
  .go b { font-weight: 600; white-space: nowrap; }
  .sp { color: var(--text-dim); font-size: 11px; white-space: nowrap; }
  .txt { overflow: hidden; text-overflow: ellipsis; white-space: nowrap; min-width: 0; }
  .x {
    background: none;
    border: none;
    color: var(--text-dim);
    cursor: pointer;
    padding: 0 8px 0 2px;
    font-size: 14px;
    line-height: 1;
  }
  .x:hover { color: var(--text); }
</style>
