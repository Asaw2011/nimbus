<script lang="ts">
  // The home screen's format picker: the format's name, and a small menu of the
  // others. Our own menu rather than a <select>, whose popup is drawn by the OS
  // and looks nothing like the rest of the screen.
  import { fitInView } from "$lib/util/fitInView";
  import Icon from "./Icon.svelte";

  let { choices, value, onpick }: {
    choices: { id: string; name: string; custom: boolean }[];
    value: string;
    onpick: (id: string) => void;
  } = $props();

  let open = $state(false);
  /** The row the arrow keys or mouse are on. */
  let active = $state(0);
  let root = $state<HTMLDivElement>();
  let menu = $state<HTMLDivElement>();
  const current = $derived(choices.find((c) => c.id === value));

  function show() {
    active = Math.max(0, choices.findIndex((c) => c.id === value));
    open = true;
  }
  function pick(id: string) {
    open = false;
    if (id !== value) onpick(id);
  }
  function step(to: number) {
    active = (to + choices.length) % choices.length;
    menu?.children[active]?.scrollIntoView({ block: "nearest" });
  }

  // Focus stays on the button, so these work the moment it opens. While it is
  // open no key reaches the home screen's own shortcuts.
  function onKey(e: KeyboardEvent) {
    if (!open) {
      if (e.key === "ArrowDown" || e.key === "ArrowUp") {
        e.preventDefault();
        show();
      }
      return;
    }
    if (e.key === "Tab") {
      open = false;
      return;
    }
    e.stopPropagation();
    switch (e.key) {
      case "ArrowDown": step(active + 1); break;
      case "ArrowUp": step(active - 1); break;
      case "Home": step(0); break;
      case "End": step(choices.length - 1); break;
      case "Enter":
      case " ": pick(choices[active].id); break;
      case "Escape": open = false; break;
      default: return;
    }
    e.preventDefault();
  }
</script>

<svelte:window
  onpointerdown={(e) => { if (open && !root?.contains(e.target as Node)) open = false; }}
  onblur={() => (open = false)}
/>

<div class="picker" bind:this={root}>
  <button
    class="trigger"
    class:open
    role="combobox"
    aria-label="Format for the new flow"
    aria-haspopup="listbox"
    aria-expanded={open}
    aria-controls="format-menu"
    aria-activedescendant={open ? `format-opt-${active}` : undefined}
    onclick={() => (open ? (open = false) : show())}
    onkeydown={onKey}
  >{current?.name ?? "Format"}<span class="chev"><Icon name="chevron" size="14" /></span></button>
  {#if open}
    <div class="menu" id="format-menu" role="listbox" aria-label="Format" bind:this={menu} use:fitInView={{ shift: true }}>
      {#each choices as c, i (c.id)}
        <!-- svelte-ignore a11y_click_events_have_key_events -->
        <div
          class="opt"
          class:active={i === active}
          class:sel={c.id === value}
          id="format-opt-{i}"
          role="option"
          tabindex="-1"
          aria-selected={c.id === value}
          onmousedown={(e) => e.preventDefault() /* keep focus on the button */}
          onpointermove={() => (active = i)}
          onclick={() => pick(c.id)}
        >
          <span class="name">{c.name}</span>
          {#if c.custom}<span class="tag">Custom</span>{/if}
        </div>
      {/each}
    </div>
  {/if}
</div>

<style>
  .picker { position: relative; display: flex; justify-content: center; }
  .trigger {
    display: inline-flex; align-items: center; gap: 4px;
    padding: 5px 9px 5px 12px; border: none; border-radius: 8px; background: none;
    color: var(--text); font-size: 14px; font-weight: 650; font-family: inherit;
    cursor: pointer; transition: color 0.12s, background 0.12s;
  }
  .trigger:hover, .trigger:focus-visible, .trigger.open {
    outline: none; color: var(--accent);
    background: color-mix(in srgb, var(--accent) 7%, transparent);
  }
  .chev { display: inline-flex; opacity: 0.6; transform: rotate(90deg); transition: transform 0.15s ease; }
  .open .chev { transform: rotate(-90deg); }

  .menu {
    position: absolute; z-index: 10; top: calc(100% + 6px); left: 50%; margin-left: -110px;
    width: 220px; box-sizing: border-box; padding: 5px; overflow-y: auto;
    background: var(--panel); border: 1px solid var(--border); border-radius: 12px;
    box-shadow: 0 14px 36px -14px color-mix(in srgb, #000 40%, transparent);
    animation: menu-in 0.12s ease-out;
  }
  @keyframes menu-in { from { opacity: 0; } to { opacity: 1; } }
  @media (prefers-reduced-motion: reduce) { .menu { animation: none; } }
  .opt {
    display: flex; align-items: center; gap: 8px;
    padding: 8px 11px; border-radius: 8px; cursor: pointer; user-select: none;
    color: var(--text); font-size: 13.5px; line-height: 1.3;
  }
  .opt.active { background: color-mix(in srgb, var(--accent) 9%, transparent); }
  .opt.sel { color: var(--accent); font-weight: 650; }
  .name { flex: 1; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .tag { font-size: 11px; font-weight: 500; color: var(--text-dim); }
</style>
