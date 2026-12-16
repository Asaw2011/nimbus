<script lang="ts">
  import { untrack } from "svelte";
  import { settings } from "../model/settings.svelte";
  import type { ActionId, Combo } from "../model/keymap";
  import { ACTION_GROUPS, actionLabel, comboFromEvent, comboLabel, combosLabel } from "../model/keymap";
  import { THEMES, TAB_SIZES, DEFAULT_DOC_TYPOGRAPHY, clampPrepMinutes, type DocTypography } from "../model/settings.svelte";
  import { loadSnippets, saveSnippets } from "../model/snippets";
  import { validateMacroCode } from "../model/macros";
  import { exportSettings, importSettings } from "../model/backup";
  import { uid } from "../model/types";
  import { checkForUpdate, type UpdateInfo } from "../updater";
  import { auth } from "../model/auth.svelte";
  import { forgetPending, statsPreview } from "../telemetry/telemetry";
  import { diagnosticsText } from "../model/diagnostics";
  import { builtinTemplates } from "../model/templates";
  import { fileIndex } from "../search/file-index.svelte";
  import LibraryMarks from "$lib/search/LibraryMarks.svelte";
  import WebLibrary from "$lib/web/WebLibrary.svelte";
  import { isWeb } from "$lib/platform";
  import { cloud } from "$lib/web/cloud.svelte";
  import {
    BUILTIN_SOUNDS,
    DEFAULT_SOUND,
    normalizeSound,
    playAlarm,
    importSound,
    deleteSound,
    type StopAlarm,
  } from "../model/timerSound";
  import { eventAccel } from "./timerWindow.svelte";

  let { onclose, initialTab }: { onclose: () => void; initialTab?: string } = $props();

  /** Which event's timer presets are being edited - starts on the open round's. */
  let presetFmt = $state<"policy" | "ld" | "pf">(settings.timerFormat);
  const FMT_NAMES = [
    { id: "policy", label: "Policy" },
    { id: "ld", label: "LD" },
    { id: "pf", label: "PF" },
  ] as const;

  // ---- timer alarm ----------------------------------------------------------
  let soundInput = $state<HTMLInputElement>();
  let soundError = $state("");
  let alarmPlaying = $state(false);
  let stopPreview: StopAlarm = () => {};

  async function previewAlarm() {
    if (alarmPlaying) {
      stopPreview();
      alarmPlaying = false;
      return;
    }
    alarmPlaying = true;
    const stop = await playAlarm(settings.timerSound, settings.timerVolume);
    stopPreview = stop;
    // The alarm loops until stopped; the preview plays about two cycles.
    setTimeout(() => {
      stop();
      if (stopPreview === stop) alarmPlaying = false;
    }, 5000);
  }

  async function onSoundFile(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    input.value = ""; // so picking the same file again still fires
    if (!file) return;
    soundError = "";
    try {
      const s = await importSound(file);
      settings.timerCustomSounds = [...settings.timerCustomSounds, s];
      settings.timerSound = `custom:${s.id}`;
      settings.save();
    } catch (err) {
      soundError = err instanceof Error ? err.message : "Couldn't import that sound.";
    }
  }

  type TimerKey = "timerKeyToggle" | "timerKeyReset";
  let capturingKey = $state<TimerKey | null>(null);

  function captureTimerKey(e: KeyboardEvent, key: TimerKey) {
    if (capturingKey !== key) return;
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") { capturingKey = null; return; }
    const accel = eventAccel(e);
    if (!accel) return; // still holding modifiers, or a key with no modifier
    settings[key] = accel;
    settings.save();
    capturingKey = null;
  }

  function prettyAccel(a: string): string {
    return a.replace(/Control/g, "Ctrl").replace(/Super/g, settings.isMac ? "⌘" : "Win").replace(/\+/g, " + ");
  }

  function removeCurrentSound() {
    const id = settings.timerSound.slice(7);
    settings.timerCustomSounds = settings.timerCustomSounds.filter((s) => s.id !== id);
    settings.timerSound = DEFAULT_SOUND;
    settings.save();
    void deleteSound(id);
  }

  let rebinding = $state<ActionId | null>(null);
  let rebindingMacro = $state<string | null>(null);
  /** Captured combo waiting for the user to confirm a conflict. */
  let conflict = $state<{
    combo: Combo;
    existing: string;
    action: ActionId | null;
    macroId: string | null;
  } | null>(null);
  let snippets = $state(loadSnippets());
  let newTrigger = $state("");
  let newExpansion = $state("");

  // Settings are split into tabs (CardMirror-style) instead of one long scroll.
  const TABS = [
    { id: "appearance", label: "Appearance" },
    { id: "timers", label: "Timers & prep" },
    { id: "formats", label: "Flow & formats" },
    { id: "editing", label: "Editing" },
    { id: "keyboard", label: "Keyboard" },
    { id: "library", label: "Library" },
    { id: "help", label: "Help" },
    { id: "experimental", label: "Experimental" },
    { id: "backup", label: "Backup & privacy" },
  ] as const;

  // Search across every tab. While there's a query we render all sections (see
  // the `q ||` guards) and a post-render pass hides the ones that don't match.
  let query = $state("");
  const q = $derived(query.trim().toLowerCase());
  let scrollEl: HTMLDivElement | null = $state(null);
  let matchCount = $state(0);
  $effect(() => {
    const needle = q;
    const root = scrollEl;
    if (!root) return;
    const sections = root.querySelectorAll("section");
    let shown = 0;
    for (const s of sections) {
      const hit = !needle || (s.textContent ?? "").toLowerCase().includes(needle);
      (s as HTMLElement).style.display = hit ? "" : "none";
      if (hit && needle) shown++;
    }
    matchCount = shown;
  });
  // The panel remounts each time it opens, so reading the prop once at mount is
  // exactly right - untrack keeps it out of the reactive graph (and quiet).
  let tab = $state<(typeof TABS)[number]["id"]>(
    untrack(() =>
      TABS.some((t) => t.id === initialTab) ? (initialTab as (typeof TABS)[number]["id"]) : "appearance",
    ),
  );

  // Speech-format (template) editor: rename a built-in format's speeches for all
  // new rounds, and pick which format new flows start with.
  const FORMAT_TEMPLATES = builtinTemplates();
  let fmtIdx = $state(settings.defaultTemplate);
  const speechAbbr = (format: number, j: number, fallback: string) =>
    settings.templateAbbrs[format]?.[j] ?? fallback;

  // Every format a new flow can use (built-ins + custom), reactive so edits show
  // up immediately in the pickers below.
  const templateChoices = $derived(settings.templateChoices());
  // Which custom format is open in the column editor, if any.
  let editingCustomId = $state<string | null>(null);
  const editingCustom = $derived(
    settings.customTemplates.find((t) => t.id === editingCustomId) ?? null,
  );
  const SIDES: { id: "aff" | "neg" | "neutral"; label: string }[] = [
    { id: "aff", label: "Aff" },
    { id: "neg", label: "Neg" },
    { id: "neutral", label: "Neutral" },
  ];
  function newCustomFormat() {
    editingCustomId = settings.addCustomTemplate("My Format");
  }
  function duplicateSelected() {
    editingCustomId = settings.duplicateAsCustom(settings.selectedTemplateId);
  }

  // Speech-doc style editor helpers.
  function patchDoc(patch: Partial<DocTypography>) {
    settings.docTypography = { ...settings.docTypography, ...patch };
    settings.save();
  }
  function resetDocStyle() {
    settings.docTypography = { ...DEFAULT_DOC_TYPOGRAPHY };
    settings.save();
  }
  // Heading-size and toggle rows are data-driven to keep the template compact.
  const DOC_SIZES: { key: keyof DocTypography; label: string }[] = [
    { key: "sizePocket", label: "Pocket" },
    { key: "sizeHat", label: "Hat" },
    { key: "sizeBlock", label: "Block" },
    { key: "sizeTag", label: "Tag" },
    { key: "sizeCite", label: "Cite" },
  ];
  const DOC_TOGGLES: { key: keyof DocTypography; label: string }[] = [
    { key: "emphasisBox", label: "Emphasis: boxed" },
    { key: "emphasisBold", label: "Emphasis: bold" },
    { key: "emphasisItalic", label: "Emphasis: italic" },
    { key: "pocketBox", label: "Pocket: boxed" },
    { key: "underlineBold", label: "Underline: bold" },
    { key: "undertagItalic", label: "Undertag: italic" },
    { key: "undertagBold", label: "Undertag: bold" },
  ];

  // Macro code editor state (macros are plain JavaScript using the flow API)
  let macroName = $state("");
  let macroCode = $state("");
  let editingMacroId = $state<string | null>(null);
  let updateStatus = $state("");
  let checkingUpdate = $state(false);
  /** "See exactly what's sent" - the stats queue as JSON, or null when hidden. */
  let statsShown = $state<string | null>(null);
  /** Copy the local crash/freeze log (diagnostics.ts) for the user to send us. */
  let diagStatus = $state("");
  async function copyDiagnostics() {
    try {
      await navigator.clipboard.writeText(await diagnosticsText());
      diagStatus = "Copied to clipboard.";
    } catch {
      diagStatus = "Couldn't copy. The log is in Nimbus's app-data folder: config/crash-log.json";
    }
  }
  async function doCheckUpdate() {
    checkingUpdate = true;
    updateStatus = "Checking…";
    try {
      const u = await checkForUpdate();
      updateStatus = u
        ? u.important
          ? `Important update: version ${u.version} is available. ${u.important} Restart Nimbus to install it.`
          : `Version ${u.version} is available. Restart Nimbus to install it.`
        : "Nimbus is up to date.";
    } catch {
      updateStatus = "Couldn't check for updates. Check your internet connection and try again.";
    } finally {
      checkingUpdate = false;
    }
  }

  // Web: cloud saves + a sign-out that leaves nothing behind on a shared computer.
  let signOutMsg = $state("");
  async function doSyncNow() {
    await cloud.syncNow();
  }
  async function doSignOut() {
    if (!isWeb()) return void auth.signOut();
    if (!cloud.live) {
      // No cloud copy yet: signing out erases this browser's copy, which is
      // the only one. Erasing is still right on a shared school computer.
      const go = confirm(
        "Cloud saves aren't switched on yet, so your flows and speech docs are only in this browser.\n\n" +
          "Signing out ERASES them from this browser, so the next person on this computer can't see them.\n\nSign out and erase?",
      );
      if (go && (await cloud.signOutAndWipe(true))) location.reload();
      return;
    }
    signOutMsg = "Saving to the cloud before signing out…";
    const done = await cloud.signOutAndWipe();
    if (done) return location.reload();
    signOutMsg = "";
    const go = confirm(
      `${cloud.pending} recent ${cloud.pending === 1 ? "change hasn't" : "changes haven't"} reached the cloud yet ` +
        "(no internet?). Signing out now erases them from this browser.\n\nSign out anyway?",
    );
    if (go && (await cloud.signOutAndWipe(true))) location.reload();
  }

  // Search library
  let libraryToast = $state("");
  function flashLibraryToast(msg: string) {
    libraryToast = msg;
    setTimeout(() => (libraryToast = ""), 2500);
  }
  async function addLibraryFolder() {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const { open } = await import("@tauri-apps/plugin-dialog");
    const path = await open({ directory: true, multiple: false, title: "Choose a folder to index" });
    if (!path || typeof path !== "string") return;
    const label = path.split("/").at(-1) ?? path;
    const added = settings.addLibraryRoot(path, label);
    if (!added) {
      flashLibraryToast("That folder is already in your library.");
      return;
    }
    // Trigger rescan immediately after adding
    void fileIndex.scan();
  }
  const syntaxError = $derived(
    macroCode.trim() ? validateMacroCode(macroCode) : null,
  );
  const codeValid = $derived(macroCode.trim() !== "" && syntaxError === null);

  function onRebindKey(e: KeyboardEvent) {
    e.preventDefault();
    e.stopPropagation();
    if (e.key === "Escape") {
      rebinding = null;
      rebindingMacro = null;
      return;
    }
    const combo = comboFromEvent(e);
    if (!combo) return;
    // Conflict check: warn if these keys are already bound to something.
    const existing = settings.findBinding(combo);
    if (existing) {
      conflict = {
        combo,
        existing,
        action: rebinding,
        macroId: rebindingMacro,
      };
      rebinding = null;
      rebindingMacro = null;
      return;
    }
    commitBind(combo, rebinding, rebindingMacro);
    rebinding = null;
    rebindingMacro = null;
  }

  function commitBind(
    combo: Combo,
    action: ActionId | null,
    macroId: string | null,
  ) {
    if (action) settings.addBind(action, combo);
    else if (macroId) settings.rebindMacro(macroId, combo);
  }

  function confirmConflict() {
    if (!conflict) return;
    commitBind(conflict.combo, conflict.action, conflict.macroId);
    conflict = null;
  }

  function editMacro(id: string) {
    const m = settings.macros.find((m) => m.id === id);
    if (!m) return;
    editingMacroId = id;
    macroName = m.name;
    macroCode = m.code;
  }

  function cancelEdit() {
    editingMacroId = null;
    macroName = "";
    macroCode = "";
  }

  function saveMacro() {
    if (!macroName.trim() || !codeValid) return;
    if (editingMacroId) {
      settings.updateMacro(editingMacroId, {
        name: macroName.trim(),
        code: macroCode,
      });
    } else {
      settings.addMacro({
        id: uid(),
        name: macroName.trim(),
        combo: null,
        code: macroCode,
      });
    }
    cancelEdit();
  }

  // Backup / restore
  let backupStatus = $state("");

  async function doExport() {
    try {
      const path = await exportSettings();
      backupStatus = `Exported to ${path}`;
    } catch (e) {
      backupStatus = `Export failed: ${e instanceof Error ? e.message : e}`;
    }
  }

  function doImport(e: Event) {
    const input = e.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file) return;
    const reader = new FileReader();
    reader.onload = () => {
      const err = importSettings(String(reader.result ?? ""));
      backupStatus = err ?? "Imported. Keybinds, macros, snippets, and colors applied.";
      if (!err) snippets = { ...loadSnippets() };
    };
    reader.readAsText(file);
    input.value = "";
  }

  function addSnippet() {
    if (!newTrigger.trim() || !newExpansion) return;
    snippets = { ...snippets, [newTrigger.trim()]: newExpansion };
    saveSnippets(snippets);
    newTrigger = "";
    newExpansion = "";
  }

  function removeSnippet(trigger: string) {
    const { [trigger]: _, ...rest } = snippets;
    snippets = rest;
    saveSnippets(snippets);
  }
</script>

<svelte:window onkeydown={rebinding || rebindingMacro ? onRebindKey : undefined} />

<div
  class="backdrop"
  data-tour-panel="settings"
  onclick={onclose}
  onkeydown={(e) => e.key === "Escape" && onclose()}
  role="presentation"
>
  <div
    class="panel"
    onclick={(e) => e.stopPropagation()}
    onkeydown={(e) => {
      // While assigning a bind, capture the keys here (the panel would
      // otherwise swallow them before the window handler sees them).
      if (rebinding || rebindingMacro) onRebindKey(e);
      else e.stopPropagation();
    }}
    role="dialog"
    tabindex="-1"
  >
    <div class="head">
      <h2>Settings</h2>
      <div class="search">
        <input
          type="search"
          placeholder="Search settings…"
          bind:value={query}
          onkeydown={(e) => { if (e.key === "Escape" && query) { e.stopPropagation(); query = ""; } }}
        />
      </div>
      <button class="close" onclick={onclose}>×</button>
    </div>

    <div class="layout">
      <nav class="tabbar" class:searching={q}>
        {#each TABS as t (t.id)}
          <button class="tab" class:active={tab === t.id} onclick={() => (tab = t.id)}>{t.label}</button>
        {/each}
      </nav>

      <div class="scroll" bind:this={scrollEl}>
    {#if q && matchCount === 0}
      <p class="no-matches">No settings match “{query}”.</p>
    {/if}
    {#if q || tab === "appearance"}
    <section>
      <h3>Theme &amp; colors</h3>
      <div class="row theme-row">
        Theme
        <div class="swatches">
          {#each THEMES as t (t.id)}
            <button
              class="theme-swatch"
              class:on={settings.theme === t.id}
              style="background: {t.bg}"
              title={t.label}
              onclick={() => { settings.theme = t.id; settings.save(); }}
            >
              <span class="theme-name" class:dark={t.id === 'dark'}>{t.label}</span>
            </button>
          {/each}
        </div>
      </div>
      <label class="row">
        Sheet tabs
        <div class="seg">
          <button
            class:on={settings.tabsPosition === "top"}
            onclick={() => { settings.tabsPosition = "top"; settings.save(); }}
          >Top</button>
          <button
            class:on={settings.tabsPosition === "bottom"}
            onclick={() => { settings.tabsPosition = "bottom"; settings.save(); }}
          >Bottom</button>
        </div>
      </label>
      <label class="row">
        Tab size
        <div class="seg">
          {#each TAB_SIZES as t (t.id)}
            <button
              class:on={settings.tabSize === t.id}
              onclick={() => { settings.tabSize = t.id; settings.save(); }}
            >{t.label}</button>
          {/each}
        </div>
      </label>
      <p class="hint">Smaller tabs leave more of the window for the flow.</p>
      <label class="row">
        My column
        <div class="seg">
          <button
            class:on={settings.myLaneSide === "left"}
            onclick={() => { settings.myLaneSide = "left"; settings.save(); }}
          >Left</button>
          <button
            class:on={settings.myLaneSide === "right"}
            onclick={() => { settings.myLaneSide = "right"; settings.save(); }}
          >Right</button>
        </div>
      </label>
      <p class="hint">
        Where your column goes when a speech is split with your partner. Only
        affects your view.
      </p>
      <div class="row">
        <span>Colors</span>
        <div class="color-group">
          <label class="color-chip">
            <input type="color"
              value={settings.affColor || (settings.theme === "dark" ? "#7fb5ff" : "#1a6fd4")}
              oninput={(e) => { settings.affColor = e.currentTarget.value; settings.save(); }} />
            <span>Aff</span>
          </label>
          <label class="color-chip">
            <input type="color"
              value={settings.negColor || (settings.theme === "dark" ? "#ff9a7f" : "#c8442a")}
              oninput={(e) => { settings.negColor = e.currentTarget.value; settings.save(); }} />
            <span>Neg</span>
          </label>
          <label class="color-chip">
            <input type="color"
              value={settings.analyticColor || (settings.theme === "dark" ? "#5fd98a" : "#1e8e4a")}
              oninput={(e) => { settings.analyticColor = e.currentTarget.value; settings.save(); }} />
            <span>Analytic</span>
          </label>
          <label class="color-chip">
            <input type="color"
              value={settings.cardColor || (settings.theme === "dark" ? "#c792ea" : "#7c4dbe")}
              oninput={(e) => { settings.cardColor = e.currentTarget.value; settings.save(); }} />
            <span>Card</span>
          </label>
          {#if settings.affColor || settings.negColor || settings.analyticColor || settings.cardColor}
            <button class="color-reset" onclick={() => { settings.affColor = settings.negColor = settings.analyticColor = settings.cardColor = ""; settings.save(); }}>Reset</button>
          {/if}
        </div>
      </div>
      <label class="row">
        Min column width
        <span class="inline">
          <input
            type="range"
            min="100"
            max="320"
            step="10"
            value={settings.colMinWidth}
            oninput={(e) => { settings.colMinWidth = Number(e.currentTarget.value); settings.save(); }}
          />
          {settings.colMinWidth}px
        </span>
      </label>
      <label class="row">
        Row height
        <span class="inline">
          <input
            type="range"
            min="20"
            max="60"
            step="2"
            value={settings.rowHeight}
            oninput={(e) => { settings.rowHeight = Number(e.currentTarget.value); settings.save(); }}
          />
          {settings.rowHeight}px
        </span>
      </label>
      <label class="row">
        Font size
        <span class="inline">
          <input
            type="range"
            min="10"
            max="22"
            step="1"
            value={settings.fontSize}
            oninput={(e) => { settings.fontSize = Number(e.currentTarget.value); settings.save(); }}
          />
          {settings.fontSize}px
        </span>
      </label>
      <label class="row">
        Default font
        <select
          value={settings.fontFamily}
          onchange={(e) => { settings.fontFamily = e.currentTarget.value; settings.save(); }}
        >
          <option value="">System</option>
          <option value="Calibri, sans-serif">Calibri</option>
          <option value="Lexend, sans-serif">Lexend</option>
          <option value="Arial, sans-serif">Arial</option>
          <option value="Georgia, serif">Georgia</option>
          <option value="'Times New Roman', serif">Times</option>
          <option value="ui-monospace, Menlo, monospace">Mono</option>
        </select>
      </label>
      <label class="row">
        <span>Toolbar style<br /><small class="sub">Simple: words. Traditional: icons. Retro: icons, classic Windows look.</small></span>
        <div class="seg">
          <button
            class:on={settings.toolbarStyle === "simple"}
            onclick={() => { settings.toolbarStyle = "simple"; settings.save(); }}
          >Simple</button>
          <button
            class:on={settings.toolbarStyle === "traditional"}
            onclick={() => { settings.toolbarStyle = "traditional"; settings.save(); }}
          >Traditional</button>
          <button
            class:on={settings.toolbarStyle === "retro"}
            onclick={() => { settings.toolbarStyle = "retro"; settings.save(); }}
          >Retro</button>
        </div>
      </label>
      <label class="row">
        <span>Compact doc toolbar<br /><small class="sub">Smaller speech doc toolbar and outline</small></span>
        <input
          type="checkbox"
          checked={settings.compactDoc}
          onchange={(e) => { settings.compactDoc = e.currentTarget.checked; settings.save(); }}
        />
      </label>
      <label class="row">
        Default save format
        <div class="seg">
          <button
            class:on={settings.defaultSaveFormat === "nimbus"}
            onclick={() => { settings.defaultSaveFormat = "nimbus"; settings.save(); }}
          >Nimbus</button>
          <button
            class:on={settings.defaultSaveFormat === "xlsx"}
            onclick={() => { settings.defaultSaveFormat = "xlsx"; settings.save(); }}
          >Excel</button>
        </div>
      </label>
    </section>

    {/if}

    {#if q || tab === "formats"}
    <section>
      <h3>New flows</h3>
      <p class="hint">Format and starting size for new flows.</p>
      <label class="row">
        Default format
        <select value={settings.selectedTemplateId} onchange={(e) => settings.selectTemplate(e.currentTarget.value)}>
          {#each templateChoices as c (c.id)}<option value={c.id}>{c.name}{c.custom ? " (custom)" : ""}</option>{/each}
        </select>
      </label>
      <label class="row">
        Starting rows
        <span class="inline">
          <input
            type="range" min="4" max="80" step="1"
            value={settings.startRows}
            oninput={(e) => settings.setStartRows(Number(e.currentTarget.value))}
          />
          {settings.startRows}
        </span>
      </label>
      <p class="hint">Sheets add rows as you go.</p>
      <label class="row">
        <span>Auto-name imported pages<br /><small class="sub">Name each page by its content (K, T, Cap K) instead of the doc's heading.</small></span>
        <input
          type="checkbox"
          checked={settings.autoNameSheets}
          onchange={(e) => { settings.autoNameSheets = e.currentTarget.checked; settings.save(); }}
        />
      </label>
    </section>

    <section>
      <h3>Custom formats</h3>
      <p class="hint">
        Make a format with your own columns. Start blank or duplicate the
        selected format, then choose it under Default format.
      </p>
      <div class="backup-row" style="margin-bottom: 10px;">
        <button class="chip" onclick={newCustomFormat}>+ New blank format</button>
        <button class="chip" onclick={duplicateSelected}>Duplicate selected</button>
      </div>

      {#if settings.customTemplates.length === 0}
        <p class="hint" style="margin-top: 2px;">No custom formats yet.</p>
      {/if}

      {#each settings.customTemplates as t (t.id)}
        {@const inUse = settings.selectedTemplateId === `custom:${t.id}`}
        <div class="cfmt" class:in-use={inUse}>
          <div class="cfmt-head">
            <input
              class="cfmt-name"
              value={t.name}
              onchange={(e) => settings.renameCustomTemplate(t.id, e.currentTarget.value)}
            />
            <span class="cfmt-count">{t.speeches.length} column{t.speeches.length === 1 ? "" : "s"}</span>
            {#if inUse}
              <span class="use-badge" title="New flows use this format">✓ In use</span>
            {:else}
              <button class="chip use-btn" title="Use this format for new flows"
                onclick={() => settings.selectTemplate(`custom:${t.id}`)}>Use</button>
            {/if}
            <button class="chip" onclick={() => (editingCustomId = editingCustomId === t.id ? null : t.id)}>
              {editingCustomId === t.id ? "Done" : "Edit columns"}
            </button>
            <button class="icon danger" title="Delete this format"
              onclick={() => { if (editingCustomId === t.id) editingCustomId = null; settings.deleteCustomTemplate(t.id); }}>×</button>
          </div>

          {#if editingCustomId === t.id && editingCustom}
            <div class="cols">
              {#each editingCustom.speeches as sp, j (sp.id)}
                <div class="col-row">
                  <span class="col-num">{j + 1}</span>
                  <input
                    class="col-abbr"
                    value={sp.abbr}
                    placeholder="Header"
                    title="Column header (shown on the flow)"
                    onchange={(e) => settings.updateTemplateColumn(t.id, sp.id, { abbr: e.currentTarget.value })}
                  />
                  <input
                    class="col-label"
                    value={sp.label}
                    placeholder="Full name (optional)"
                    onchange={(e) => settings.updateTemplateColumn(t.id, sp.id, { label: e.currentTarget.value })}
                  />
                  <div class="seg col-side">
                    {#each SIDES as s (s.id)}
                      <button
                        class:on={sp.side === s.id}
                        title="Side (colors the column)"
                        onclick={() => settings.updateTemplateColumn(t.id, sp.id, { side: s.id })}
                      >{s.label}</button>
                    {/each}
                  </div>
                  <button class="col-move" title="Move left" disabled={j === 0}
                    onclick={() => settings.moveTemplateColumn(t.id, sp.id, -1)}>◀</button>
                  <button class="col-move" title="Move right" disabled={j === editingCustom.speeches.length - 1}
                    onclick={() => settings.moveTemplateColumn(t.id, sp.id, 1)}>▶</button>
                  <button class="col-del" title="Remove column" disabled={editingCustom.speeches.length <= 1}
                    onclick={() => settings.removeTemplateColumn(t.id, sp.id)}>×</button>
                </div>
              {/each}
            </div>
            <div class="add-cols">
              <span class="hint" style="margin:0;">Add column:</span>
              <button class="chip" onclick={() => settings.addTemplateColumn(t.id, "aff")}>+ Aff</button>
              <button class="chip" onclick={() => settings.addTemplateColumn(t.id, "neg")}>+ Neg</button>
              <button class="chip" onclick={() => settings.addTemplateColumn(t.id, "neutral")}>+ Neutral</button>
            </div>
          {/if}
        </div>
      {/each}
    </section>

    <section>
      <h3>Built-in speech names</h3>
      <p class="hint">Rename the columns of a built-in format for new rounds.</p>
      <label class="row">
        Edit speeches for
        <select value={fmtIdx} onchange={(e) => (fmtIdx = Number(e.currentTarget.value))}>
          {#each FORMAT_TEMPLATES as t, i (t.id)}<option value={i}>{t.name}</option>{/each}
        </select>
      </label>
      <div class="speech-edit">
        {#each FORMAT_TEMPLATES[fmtIdx].speeches as sp, j (sp.id)}
          <label class="speech-row">
            <span class="speech-full">{sp.label}</span>
            <input
              class="speech-input"
              value={speechAbbr(fmtIdx, j, sp.abbr)}
              placeholder={sp.abbr}
              onchange={(e) => settings.setSpeechAbbr(fmtIdx, j, e.currentTarget.value)}
            />
          </label>
        {/each}
      </div>
    </section>

    <section>
      <h3>Answer headers</h3>
      <p class="hint">
        Answers you send with <kbd>~</kbd> get a header like <b>AT: Jiang '25---1AR</b>,
        ending with the current speech. Choose how answers in the neg block end.
      </p>
      <label class="row">
        Neg block answers end with
        <select
          value={settings.blockAtSuffix}
          onchange={(e) => { settings.blockAtSuffix = e.currentTarget.value as "2NC" | "1NR" | "none"; settings.save(); }}
        >
          <option value="2NC">2NC</option>
          <option value="1NR">1NR</option>
          <option value="none">Nothing</option>
        </select>
      </label>
    </section>
    {/if}

    {#if q || tab === "keyboard"}
    <!-- The row count sits in the label of the keybind that uses it. Both
         directions share one number. -->
    {#snippet countLabel(before: string, after: string, value: number, set: (n: number) => void)}
      <span class="count-label">
        {before}
        <input
          type="number"
          min="2"
          max="50"
          {value}
          aria-label="{before} how many {after}"
          title="How many rows (2 to 50)"
          onchange={(e) => {
            const el = e.currentTarget;
            set(el.valueAsNumber);
            // Out of range snaps back to the nearest allowed number.
            el.value = String(before === "Insert" ? settings.bulkRows : settings.jumpRows);
          }}
        />
        {after}
      </span>
    {/snippet}
    <section>
      <h3>Keybinds</h3>
      <p class="hint">
        Click +, then press the new keys. Esc cancels. Enter, Tab and the arrow
        keys can't be changed.
      </p>
      {#each ACTION_GROUPS as group (group.title)}
        <div class="kb-group-title">{group.title}</div>
        {#each group.actions as action (action)}
          <div class="row">
            {#if action === "insertRow3Below"}
              {@render countLabel("Insert", "rows below", settings.bulkRows, (n) => settings.setBulkRows(n))}
            {:else if action === "insertRow3Above"}
              {@render countLabel("Insert", "rows above", settings.bulkRows, (n) => settings.setBulkRows(n))}
            {:else if action === "jumpRowsUp"}
              {@render countLabel("Jump up", "rows", settings.jumpRows, (n) => settings.setJumpRows(n))}
            {:else if action === "jumpRowsDown"}
              {@render countLabel("Jump down", "rows", settings.jumpRows, (n) => settings.setJumpRows(n))}
            {:else}
              {actionLabel(action, settings.bulkRows, settings.jumpRows)}
            {/if}
            <span class="binds">
              {#each settings.keymap[action] ?? [] as combo, bi (bi)}
                <span class="bind-chip">
                  {comboLabel(combo, settings.isMac)}
                  <button
                    class="bind-x"
                    title="Remove this binding"
                    onclick={() => settings.removeBind(action, bi)}
                  >×</button>
                </span>
              {/each}
              <button
                class="bind add"
                class:listening={rebinding === action}
                title="Add a binding"
                onclick={() => { rebinding = action; rebindingMacro = null; conflict = null; }}
              >
                {rebinding === action ? "press keys…" : "+"}
              </button>
            </span>
          </div>
        {/each}
      {/each}
      {#if conflict}
        <div class="conflict">
          <span>
            <kbd>{comboLabel(conflict.combo, settings.isMac)}</kbd> is already
            bound to <strong>{conflict.existing}</strong>.
          </span>
          <span class="conflict-actions">
            <button class="chip" onclick={confirmConflict}>Bind anyway</button>
            <button class="chip" onclick={() => (conflict = null)}>Cancel</button>
          </span>
        </div>
      {/if}
      <div class="keymap-actions">
        <button class="reset" onclick={() => settings.resetKeymap()}>Reset to defaults</button>
        <button class="reset" onclick={() => settings.clearAllBinds()}>Clear all binds</button>
      </div>
    </section>
    {/if}

    {#if q || tab === "editing"}
    <section>
      <h3>Pasting</h3>
      <label class="row">
        <span>Split pasted text into cells<br /><small class="sub">Put each line of text pasted from outside Nimbus in its own row.</small></span>
        <input
          type="checkbox"
          checked={settings.pasteSplitsCells}
          onchange={(e) => { settings.pasteSplitsCells = e.currentTarget.checked; settings.save(); }}
        />
      </label>
    </section>

    <section>
      <h3>Macros</h3>
      <p class="hint">
        Macros are JavaScript that runs at the cursor using the <code>flow</code>
        API. Each run undoes as one step.
      </p>
      {#each settings.macros as m (m.id)}
        <div class="row">
          <span class="macro-desc"><strong>{m.name}</strong>
            <code class="code-preview">{m.code.replace(/\/\/[^\n]*\n?/g, "").replace(/\n+/g, " ").trim().slice(0, 48)}</code>
          </span>
          <span class="inline">
            {#if m.combo && rebindingMacro !== m.id}
              <span class="bind-chip">
                {comboLabel(m.combo, settings.isMac)}
                <button
                  class="bind-x"
                  title="Remove this binding"
                  onclick={() => settings.rebindMacro(m.id, null)}
                >×</button>
              </span>
            {:else}
              <button
                class="bind"
                class:listening={rebindingMacro === m.id}
                onclick={() => { rebindingMacro = m.id; rebinding = null; conflict = null; }}
              >
                {rebindingMacro === m.id ? "press keys…" : "bind"}
              </button>
            {/if}
            <button class="icon" title="Edit macro code" onclick={() => editMacro(m.id)}>✎</button>
            <button class="icon danger" title="Delete macro" onclick={() => settings.deleteMacro(m.id)}>×</button>
          </span>
        </div>
      {/each}

      <div class="macro-builder">
        <div class="builder-head">
          {editingMacroId ? "Editing macro" : "New macro"}
          {#if editingMacroId}
            <button class="chip" onclick={cancelEdit}>cancel</button>
          {/if}
        </div>
        <input placeholder="Macro name" bind:value={macroName} />
        <textarea
          class="code"
          rows="8"
          spellcheck="false"
          placeholder={'// Example:\nflow.type("AT: ");\nflow.insertBelow(4);\nflow.down();'}
          bind:value={macroCode}
        ></textarea>
        {#if macroCode.trim() && syntaxError}
          <div class="parse-error">Syntax error: {syntaxError}</div>
        {/if}
        <button
          class="chip save-macro"
          disabled={!macroName.trim() || !codeValid}
          onclick={saveMacro}
        >
          {editingMacroId ? "Save changes" : "Save macro"}
        </button>

        <details class="guide">
          <summary>flow API guide</summary>
          <p class="hint">
            Macros are standard JavaScript. Use the <code>flow</code> object to
            work with the sheet:
          </p>
          <table>
            <tbody>
              <tr><td><code>flow.type(text)</code></td><td>type text into the current cell (appends)</td></tr>
              <tr><td><code>flow.setText(text)</code> / <code>flow.getText()</code></td><td>replace / read the current cell</td></tr>
              <tr><td><code>flow.clear()</code></td><td>empty the current cell</td></tr>
              <tr><td><code>flow.insertBelow(n)</code> / <code>flow.insertAbove(n)</code></td><td>insert n blank rows</td></tr>
              <tr><td><code>flow.deleteRow()</code></td><td>delete the current row</td></tr>
              <tr><td><code>flow.down(n)</code> <code>.up(n)</code> <code>.left(n)</code> <code>.right(n)</code></td><td>move the cursor (n optional)</td></tr>
              <tr><td><code>flow.goto(row, col)</code> / <code>flow.cursor()</code></td><td>jump to a cell / get {'{row, col}'}</td></tr>
              <tr><td><code>flow.bottom()</code></td><td>last filled row in this column (−1 if none)</td></tr>
              <tr><td><code>flow.dropped()</code> · <code>flow.star()</code></td><td>toggle marks on the current cell</td></tr>
              <tr><td><code>flow.analytic()</code> · <code>flow.card()</code></td><td>tag as analytic / card (colors ink)</td></tr>
              <tr><td><code>flow.rowCount()</code> <code>flow.colCount()</code> <code>flow.sheetName()</code></td><td>sheet info</td></tr>
            </tbody>
          </table>
          <p class="hint">Example: number 4 answers down the column.</p>
          <pre class="code">{`for (let i = 1; i <= 4; i++) {
  flow.type(i + ") ");
  flow.down();
}`}</pre>
          <p class="hint">
            Errors are logged to the console (View → Developer Tools). After
            saving, click the macro's bind button to assign keys.
          </p>
        </details>
      </div>
    </section>

    <section>
      <h3>Abbreviations</h3>
      <p class="hint">Type a trigger followed by a space to expand it while flowing.</p>
      {#each Object.entries(snippets) as [trigger, expansion] (trigger)}
        <div class="row">
          <span><code>{trigger}</code> → {expansion}</span>
          <button class="icon danger" onclick={() => removeSnippet(trigger)}>×</button>
        </div>
      {/each}
      <div class="snippet-add">
        <input placeholder="trigger (e.g. da/)" bind:value={newTrigger} />
        <input
          placeholder="expansion"
          bind:value={newExpansion}
          onkeydown={(e) => e.key === "Enter" && addSnippet()}
        />
        <button class="chip" onclick={addSnippet}>Add</button>
      </div>
    </section>
    {/if}

    {#if q || tab === "backup"}
    <section>
      <h3>Backup</h3>
      <p class="hint">
        Settings save automatically. Export them to move to another computer
        or keep a copy.
      </p>
      <div class="backup-row">
        <button class="chip" onclick={doExport}>Export settings</button>
        <label class="chip file-btn">
          Import settings…
          <input type="file" accept=".json,application/json" onchange={doImport} />
        </label>
      </div>
      {#if backupStatus}
        <p class="backup-status">{backupStatus}</p>
      {/if}
    </section>
    {/if}

    {#if q || tab === "library"}
    <section>
      <h3>Search library</h3>
      {#if isWeb()}
      <p class="hint">
        Add your prep files. Nimbus indexes the .docx and .cmir files for Doc Search
        ({combosLabel(settings.keymap.openDocSearch, settings.isMac)}), right here in your browser.
      </p>
      <WebLibrary />
      {#if settings.libraryRoots.length > 0}<LibraryMarks />{/if}
      {:else}
      <p class="hint">
        Add your prep folders. Nimbus indexes the .docx and .cmir files in them
        for Doc Search ({combosLabel(settings.keymap.openDocSearch, settings.isMac)}).
      </p>
      <div class="backup-row">
        <button class="chip" onclick={addLibraryFolder}>+ Add folder</button>
        {#if fileIndex.scanning}
          <span class="lib-status">Scanning…</span>
        {:else if fileIndex.files.length > 0}
          <span class="lib-status">{fileIndex.files.length} {fileIndex.files.length === 1 ? "file" : "files"} indexed</span>
        {/if}
      </div>
      {#if libraryToast}
        <p class="backup-status">{libraryToast}</p>
      {/if}
      {#if fileIndex.error}
        <p class="backup-status lib-err">{fileIndex.error}</p>
      {/if}
      {#each settings.libraryRoots as root (root.id)}
        <div class="lib-root">
          <label class="lib-toggle">
            <input
              type="checkbox"
              checked={root.enabled}
              onchange={(e) => {
                settings.updateLibraryRoot(root.id, { enabled: (e.currentTarget as HTMLInputElement).checked });
                void fileIndex.scan();
              }}
            />
          </label>
          <div class="lib-info">
            <input
              class="lib-label"
              value={root.label}
              oninput={(e) =>
                settings.updateLibraryRoot(root.id, { label: (e.currentTarget as HTMLInputElement).value })}
            />
            <span class="lib-path">{root.path}</span>
          </div>
          <button
            class="lib-remove"
            onclick={() => {
              settings.removeLibraryRoot(root.id);
              void fileIndex.scan();
            }}
            title="Remove"
          >×</button>
        </div>
      {/each}
      {#if settings.libraryRoots.length === 0}
        <p class="hint" style="margin-top: 6px">No folders added yet.</p>
      {:else}
        <LibraryMarks />
      {/if}
      {/if}
    </section>
    {/if}

    {#if q || tab === "timers"}
    <section>
      <h3>Readers &amp; read time</h3>
      <p class="hint">
        Read time counts tags, analytics and highlighted words at each reader's
        words per minute. Add a reader for each person.
      </p>
      <div class="readers">
        {#each settings.readers as r, i (i)}
          <div class="reader-row">
            <input
              class="reader-name"
              value={r.name}
              placeholder="Reader name"
              oninput={(e) => { settings.readers[i].name = e.currentTarget.value; settings.save(); }}
            />
            <input
              class="reader-wpm"
              type="number" min="1" max="1200"
              value={r.wpm}
              oninput={(e) => { settings.readers[i].wpm = Math.max(1, Math.round(Number(e.currentTarget.value)) || 1); settings.save(); }}
            />
            <span class="reader-unit">wpm</span>
            <button class="reader-del" title="Remove this reader" aria-label="Remove reader"
              onclick={() => { settings.readers = settings.readers.filter((_, j) => j !== i); settings.save(); }}>×</button>
          </div>
        {/each}
      </div>
      <button class="add-reader"
        onclick={() => { settings.readers = [...settings.readers, { name: `Reader ${settings.readers.length + 1}`, wpm: 200 }]; settings.save(); }}
      >+ Add reader</button>
    </section>
    <section>
      <h3>Timer presets</h3>
      <p class="hint">
        The five countdown buttons on the timer, in <code>m:ss</code>. Each event
        has its own set.
      </p>
      <div class="inline" style="margin-bottom: 6px">
        {#each FMT_NAMES as f (f.id)}
          <button class="add-reader" class:rebinding={presetFmt === f.id} onclick={() => (presetFmt = f.id)}>{f.label}</button>
        {/each}
      </div>
      <div class="readers">
        {#each settings.presetsFor(presetFmt) as p, i (presetFmt + i)}
          <div class="reader-row">
            <input
              class="reader-name"
              value={p.label}
              placeholder="Preset name"
              oninput={(e) => settings.setTimerPreset(i, { label: e.currentTarget.value }, presetFmt)}
            />
            <input
              class="reader-wpm"
              value={`${Math.floor(p.seconds / 60)}:${(p.seconds % 60).toString().padStart(2, "0")}`}
              placeholder="m:ss"
              onchange={(e) => {
                // Accept "8", "8:00" and "8:5"; ignore anything unparseable so a
                // half-typed value can't wipe the preset to 0 and jam the timer.
                const m = /^\s*(\d+)\s*(?::\s*(\d{1,2}))?\s*$/.exec(e.currentTarget.value);
                if (m) settings.setTimerPreset(i, { seconds: Number(m[1]) * 60 + Number(m[2] ?? 0) }, presetFmt);
                else e.currentTarget.value = `${Math.floor(p.seconds / 60)}:${(p.seconds % 60).toString().padStart(2, "0")}`; // put the old value back
              }}
            />
            <span class="reader-unit">m:ss</span>
          </div>
        {/each}
      </div>
    </section>
    <section>
      <h3>Timer alarm</h3>
      <p class="hint">
        Plays when a countdown hits 0:00. You can import an mp3, wav or ogg file
        up to 3 MB.
      </p>
      <label class="row">
        Sound
        <span class="inline">
          <select
            value={normalizeSound(settings.timerSound)}
            onchange={(e) => { settings.timerSound = e.currentTarget.value; settings.save(); }}
          >
            {#each BUILTIN_SOUNDS as s (s.id)}<option value={s.id}>{s.label}</option>{/each}
            {#each settings.timerCustomSounds as s (s.id)}<option value={"custom:" + s.id}>{s.name}</option>{/each}
            <option value="none">No sound</option>
          </select>
          <button class="add-reader" onclick={previewAlarm}>{alarmPlaying ? "Stop" : "Play"}</button>
        </span>
      </label>
      <label class="row">
        Volume
        <span class="inline">
          <input
            type="range" min="0" max="100" step="5"
            value={Math.round(settings.timerVolume * 100)}
            oninput={(e) => (settings.timerVolume = Number(e.currentTarget.value) / 100)}
            onchange={() => settings.save()}
          />
          {Math.round(settings.timerVolume * 100)}%
        </span>
      </label>
      <div class="inline">
        <button class="add-reader" onclick={() => soundInput?.click()}>+ Import a sound…</button>
        {#if settings.timerSound.startsWith("custom:")}
          <button class="add-reader" onclick={removeCurrentSound}>Remove this sound</button>
        {/if}
        <input bind:this={soundInput} type="file" accept="audio/*" hidden onchange={onSoundFile} />
      </div>
      {#if soundError}<p class="hint" style="color: var(--mark-dropped, #c0392b)">{soundError}</p>{/if}
      <p class="hint">
        <b>Global shortcuts</b> work in any app while the timer is popped out. They need
        {settings.isMac ? "Ctrl, Alt or ⌘" : "Ctrl or Alt"} and take effect the next time you pop out the timer.
      </p>
      {#each [["Start / pause", "timerKeyToggle"], ["Reset", "timerKeyReset"]] as [label, key] (key)}
        <label class="row">
          {label}
          <span class="inline">
            <button
              class="add-reader"
              class:rebinding={capturingKey === key}
              onclick={() => (capturingKey = capturingKey === key ? null : (key as TimerKey))}
              onkeydown={(e) => captureTimerKey(e, key as TimerKey)}
            >{capturingKey === key ? "Press the keys…" : prettyAccel(settings[key as TimerKey]) || "Off"}</button>
            {#if settings[key as TimerKey]}
              <button class="add-reader" title="Turn this shortcut off" onclick={() => { settings[key as TimerKey] = ""; settings.save(); }}>Off</button>
            {/if}
          </span>
        </label>
      {/each}
    </section>
    <section>
      <h3>Prep clocks</h3>
      <p class="hint">
        Applies to new rounds and clock resets. To change the current round,
        click a prep clock in the ribbon.
      </p>
      {#each [["Policy", "prepMinutes"], ["LD", "prepMinutesLd"], ["PF", "prepMinutesPf"]] as [label, key] (key)}
        <label class="row">
          Prep time per team ({label})
          <span class="inline">
            <input
              type="number"
              min="0"
              max="60"
              style="width: 66px"
              value={settings[key as "prepMinutes" | "prepMinutesLd" | "prepMinutesPf"]}
              onchange={(e) => {
                const k = key as "prepMinutes" | "prepMinutesLd" | "prepMinutesPf";
                settings[k] = clampPrepMinutes(Number(e.currentTarget.value));
                e.currentTarget.value = String(settings[k]);
                settings.save();
              }}
            />
            <span class="hint-inline">minutes</span>
          </span>
        </label>
      {/each}
    </section>
    {/if}

    {#if q || tab === "appearance"}
    <section>
      <h3>Speech doc style &amp; headings</h3>
      <p class="hint">
        How evidence looks in your speech doc. Changes apply right away.
      </p>

      <!-- Live preview -->
      <div
        class="doc-preview pmd-document"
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
        <div class="pmd-pocket">Pocket</div>
        <div class="pmd-hat">Hat</div>
        <div class="pmd-block">Block</div>
        <div class="pmd-card">
          <div class="pmd-tag">Tag</div>
          <div class="pmd-cite-para"><span class="pmd-cite">Author '24</span></div>
          <div>Body with <span class="pmd-emphasis">emphasis</span>, the <span class="pmd-underline">cut</span>, and <span class="pmd-highlight" data-highlight="yellow">spoken</span> text. <span class="pmd-undertag-mark">undertag</span></div>
        </div>
        <div class="pmd-analytic-unit"><div class="pmd-analytic">Analytic line</div></div>
      </div>

      <div class="kb-group-title">Heading sizes (pt)</div>
      {#each DOC_SIZES as s (s.key)}
        <label class="row">
          {s.label}
          <input
            type="number" min="6" max="72" step="0.5"
            value={settings.docTypography[s.key]}
            onchange={(e) => patchDoc({ [s.key]: (e.currentTarget as HTMLInputElement).valueAsNumber } as Partial<DocTypography>)}
          />
        </label>
      {/each}

      <div class="kb-group-title">Colors</div>
      <label class="row">
        Analytic
        <input type="color" value={settings.docTypography.colorAnalytic}
          onchange={(e) => patchDoc({ colorAnalytic: (e.currentTarget as HTMLInputElement).value })} />
      </label>
      <label class="row">
        Undertag
        <input type="color" value={settings.docTypography.colorUndertag}
          onchange={(e) => patchDoc({ colorUndertag: (e.currentTarget as HTMLInputElement).value })} />
      </label>

      <div class="kb-group-title">Marks</div>
      {#each DOC_TOGGLES as t (t.key)}
        <label class="row" style="gap: 8px; cursor: pointer;">
          <input type="checkbox" checked={settings.docTypography[t.key] as boolean}
            onchange={(e) => patchDoc({ [t.key]: (e.currentTarget as HTMLInputElement).checked } as Partial<DocTypography>)} />
          {t.label}
        </label>
      {/each}
      <label class="row">
        Emphasis box thickness (pt)
        <input type="number" min="0" max="6" step="0.25"
          value={settings.docTypography.emphasisBoxSize}
          onchange={(e) => patchDoc({ emphasisBoxSize: (e.currentTarget as HTMLInputElement).valueAsNumber })} />
      </label>
      <label class="row">
        Pocket box thickness (pt)
        <input type="number" min="0" max="8" step="0.25"
          value={settings.docTypography.pocketBoxSize}
          onchange={(e) => patchDoc({ pocketBoxSize: (e.currentTarget as HTMLInputElement).valueAsNumber })} />
      </label>

      <div class="backup-row" style="margin-top: 14px;">
        <button class="chip" onclick={resetDocStyle}>Reset to Verbatim defaults</button>
      </div>
    </section>
    {/if}

    {#if q || tab === "help"}
    <section>
      <h3>Guided tour &amp; help</h3>
      <p class="hint">The tour opens a practice round and walks through each feature using a sample Midterms DA file.</p>
      <label class="row">
        <span>Guided tour<br /><small class="sub">Build a practice flow step by step</small></span>
        <button class="chip" onclick={() => { onclose(); window.dispatchEvent(new Event("nimbus:start-tour")); }}>Replay tour</button>
      </label>
    </section>
    {/if}

    {#if q || tab === "experimental"}
    <section>
      <h3>Experimental</h3>
      <p class="hint">Features still in development. Each is off by default.</p>
      <label class="row">
        <span>Smart blocks (beta)<br /><small class="sub">Suggests blocks from your files that answer the other team's arguments.</small></span>
        <input
          type="checkbox"
          checked={settings.smartBlocksEnabled}
          onchange={(e) => { settings.smartBlocksEnabled = e.currentTarget.checked; settings.save(); }}
        />
      </label>
      <label class="row">
        <span>Answer numbers<br /><small class="sub">Number answers by the argument they answer (2AC 1, 2AC 2-3) and send them in that order.</small></span>
        <input
          type="checkbox"
          checked={settings.answerNumbers}
          onchange={(e) => { settings.answerNumbers = e.currentTarget.checked; settings.save(); }}
        />
      </label>
    </section>
    {/if}

    {#if q || tab === "backup"}
    <!-- The web version is always the newest: nothing to check. -->
    {#if !isWeb()}
    <section>
      <h3>Updates</h3>
      <div class="backup-row">
        <button class="chip" onclick={doCheckUpdate} disabled={checkingUpdate}>
          Check for updates
        </button>
      </div>
      {#if updateStatus}
        <p class="backup-status">{updateStatus}</p>
      {/if}
    </section>
    {/if}

    {#if isWeb()}
    <section>
      <h3>Cloud saves</h3>
      {#if !cloud.live}
      <p class="hint">
        Coming soon: your flows, speech docs and settings copied to your Nimbus account, so signing
        in on any computer brings them back. For now, everything is saved in <b>this browser</b> only.
      </p>
      {:else}
      <p class="hint">
        Your flows, speech docs and settings are copied to your Nimbus account, so signing in on
        any computer brings them back. Files you added to the search library are <b>never</b> uploaded.
      </p>
      <div class="backup-row">
        <button class="chip" onclick={doSyncNow} disabled={cloud.status === "saving"}>Sync now</button>
        <span class="lib-status">
          {#if cloud.status === "saving"}Saving to the cloud…
          {:else if cloud.status === "saved"}✓ Everything is saved to the cloud
          {:else if cloud.pending > 0}{cloud.pending} {cloud.pending === 1 ? "change" : "changes"} waiting to upload
          {:else}{cloud.detail || "Starting…"}{/if}
        </span>
      </div>
      {/if}
      {#if cloud.detail && cloud.status !== "saved" && cloud.status !== "saving"}
        <p class="backup-status">{cloud.detail}</p>
      {/if}
      {#if cloud.quotaBytes > 0}
        <p class="backup-status">
          Using {(cloud.usedBytes / 1e6).toFixed(1)} MB of {Math.round(cloud.quotaBytes / 1048576)} MB.
        </p>
      {/if}
    </section>
    {/if}

    <section>
      <h3>Account</h3>
      <div class="backup-row">
        <button class="chip" onclick={doSignOut}>Sign out</button>
      </div>
      <p class="backup-status">
        Signed in as {auth.email || "-"}. You'll need internet to sign back in.
        {#if isWeb()}Signing out removes your flows, docs and added files from this browser{cloud.live ? " - they stay in your cloud." : ", and cloud saves aren't on yet."}{/if}
      </p>
      {#if signOutMsg}<p class="backup-status lib-err">{signOutMsg}</p>{/if}
    </section>

    <section>
      <h3>Privacy</h3>
      <label class="row">
        <span>Share anonymous usage stats<br /><small class="sub">Sends anonymous feature counts, like "opened a flow". Never sends your name, flows, cards, files or anything you type.</small></span>
        <input
          type="checkbox"
          checked={settings.shareUsage}
          onchange={(e) => {
            settings.shareUsage = e.currentTarget.checked;
            if (!settings.shareUsage) forgetPending();
            settings.save();
            statsShown = null;
          }}
        />
      </label>
      <div class="backup-row">
        <button class="chip" onclick={() => (statsShown = statsShown ? null : JSON.stringify(statsPreview(), null, 2))}>
          {statsShown ? "Hide" : "Show what's sent"}
        </button>
      </div>
      {#if statsShown}
        <p class="backup-status">Pending data and the last batch sent:</p>
        <pre class="stats-preview">{statsShown}</pre>
      {/if}
    </section>

    <section>
      <h3>Diagnostics</h3>
      <p class="backup-status">
        Copies the local crash and freeze log so you can send it to us. It isn't
        sent automatically.
      </p>
      <div class="backup-row">
        <button class="chip" onclick={copyDiagnostics}>Copy diagnostics</button>
        {#if diagStatus}<span class="backup-status">{diagStatus}</span>{/if}
      </div>
    </section>
    {/if}
      </div>
    </div>
  </div>
</div>

<style>
  .backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.45);
    -webkit-backdrop-filter: blur(6px);
    backdrop-filter: blur(6px);
    display: flex;
    align-items: center;
    justify-content: center;
    /* Over everything in the flow: the Smart blocks button (30) and the timer
       (55) used to float on top of it. */
    z-index: 58;
  }
  .panel {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 16px;
    width: min(840px, 94vw);
    height: min(680px, 90vh);
    display: flex;
    flex-direction: column;
    overflow: hidden;
    box-shadow: 0 24px 70px rgba(0, 0, 0, 0.45);
  }
  .head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    padding: 18px 22px;
    border-bottom: 1px solid var(--border);
    flex-shrink: 0;
  }
  h2 {
    margin: 0;
    font-size: 17px;
    font-weight: 700;
  }
  .close {
    background: none;
    border: none;
    color: var(--text-dim);
    font-size: 22px;
    line-height: 1;
    cursor: pointer;
    border-radius: 8px;
    width: 30px;
    height: 30px;
  }
  .close:hover { color: var(--text); background: var(--bg); }

  .search { flex: 1; margin: 0 16px; }
  .search input {
    width: 100%;
    box-sizing: border-box;
    padding: 7px 12px;
    font-size: 13px;
    color: var(--text);
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 8px;
    outline: none;
  }
  .search input:focus { border-color: var(--accent); }

  .layout { display: flex; flex: 1; min-height: 0; }
  .tabbar.searching { opacity: 0.4; pointer-events: none; }
  .no-matches { font-size: 13px; color: var(--text-dim); margin: 4px 0 16px; }
  .tabbar {
    display: flex;
    flex-direction: column;
    gap: 3px;
    padding: 14px 12px;
    width: 168px;
    flex-shrink: 0;
    border-right: 1px solid var(--border);
    background: color-mix(in srgb, var(--bg) 40%, var(--panel));
    overflow-y: auto;
  }
  .tab {
    text-align: left;
    background: none;
    border: none;
    border-radius: 8px;
    color: var(--text-dim);
    font-size: 13.5px;
    font-weight: 600;
    padding: 9px 13px;
    cursor: pointer;
    white-space: nowrap;
    font-family: inherit;
    transition: background 0.12s, color 0.12s;
  }
  .tab:hover { color: var(--text); background: color-mix(in srgb, var(--accent) 8%, transparent); }
  .tab.active { color: var(--text); background: color-mix(in srgb, var(--accent) 16%, transparent); }
  .scroll { flex: 1; min-width: 0; overflow-y: auto; padding: 24px 32px 32px; }
  section {
    margin-top: 4px;
    margin-bottom: 30px;
    padding-bottom: 26px;
    border-bottom: 1px solid var(--border);
  }
  section:last-child { margin-bottom: 0; padding-bottom: 0; border-bottom: none; }
  h3 {
    font-size: 12px;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-dim);
    margin: 0 0 12px;
  }
  .hint {
    font-size: 12px;
    color: var(--text-dim);
    margin: 0 0 8px;
  }
  .sub {
    font-size: 11px;
    color: var(--text-dim);
    font-weight: 400;
  }
  .readers { display: flex; flex-direction: column; gap: 6px; margin-bottom: 8px; }
  .reader-row { display: flex; align-items: center; gap: 6px; }
  .reader-name {
    flex: 1; min-width: 0; padding: 4px 8px; border-radius: 6px;
    border: 1px solid var(--border); background: var(--bg); color: var(--text);
  }
  .reader-wpm {
    width: 70px; padding: 4px 6px; border-radius: 6px;
    border: 1px solid var(--border); background: var(--bg); color: var(--text);
  }
  .reader-unit { font-size: 11px; color: var(--text-dim); }
  .reader-del {
    border: none; background: transparent; color: var(--text-dim);
    font-size: 16px; line-height: 1; cursor: pointer; padding: 2px 6px;
  }
  .reader-del:hover { color: var(--mark-dropped, #c0392b); }
  .add-reader {
    align-self: flex-start; padding: 4px 10px; border-radius: 6px;
    border: 1px dashed var(--border); background: transparent; color: var(--text-dim);
    font-size: 12px; cursor: pointer;
  }
  .add-reader:hover { color: var(--text); border-color: var(--accent); }
  .row {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 13px;
    padding: 8px 0;
    gap: 16px;
  }
  /* Dropdowns and number boxes matched to the rest of the panel; they were the
     browser's own grey boxes. */
  .panel select, .row input[type="number"] {
    padding: 4px 8px; font-size: 13px; box-sizing: border-box;
    border: 1px solid var(--border); border-radius: 6px;
    background: var(--bg); color: var(--text);
  }
  .row input[type="number"] { width: 70px; }
  .panel select:focus, .row input[type="number"]:focus { outline: none; border-color: var(--accent); }
  .count-label { display: inline-flex; align-items: center; gap: 6px; }
  .row .count-label input[type="number"] { width: 56px; padding: 2px 4px 2px 8px; }
  .hint-inline { font-size: 12px; color: var(--text-dim); }
  .speech-edit { display: flex; flex-direction: column; gap: 8px; margin-top: 12px; }
  .speech-row { display: flex; align-items: center; justify-content: space-between; gap: 14px; }
  .speech-full { font-size: 13px; color: var(--text-dim); }
  .speech-input {
    width: 150px; padding: 6px 9px; font-size: 13px; text-align: center;
    border: 1px solid var(--border); border-radius: 6px;
    background: var(--bg); color: var(--text);
  }
  .speech-input:focus { outline: none; border-color: var(--accent); }

  /* Custom format editor */
  .cfmt {
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 10px 12px;
    margin-bottom: 10px;
    background: color-mix(in srgb, var(--bg) 40%, var(--panel));
  }
  .cfmt.in-use {
    border-color: color-mix(in srgb, var(--accent) 55%, var(--border));
    box-shadow: 0 0 0 1px color-mix(in srgb, var(--accent) 25%, transparent);
  }
  .cfmt-head { display: flex; align-items: center; gap: 8px; }
  .use-btn { border-color: var(--accent); color: var(--accent); font-weight: 600; }
  .use-btn:hover { background: color-mix(in srgb, var(--accent) 14%, var(--panel)); }
  .use-badge {
    display: inline-flex; align-items: center; gap: 3px;
    background: color-mix(in srgb, var(--accent) 16%, transparent);
    color: var(--accent); font-size: 11px; font-weight: 700;
    border-radius: 999px; padding: 3px 9px; white-space: nowrap;
  }
  .cfmt-name {
    flex: 1; min-width: 0; padding: 5px 9px; font-size: 13px; font-weight: 600;
    border: 1px solid var(--border); border-radius: 6px;
    background: var(--bg); color: var(--text);
  }
  .cfmt-name:focus { outline: none; border-color: var(--accent); }
  .cfmt-count { font-size: 11px; color: var(--text-dim); white-space: nowrap; }
  .cols { display: flex; flex-direction: column; gap: 6px; margin-top: 10px; }
  .col-row { display: flex; align-items: center; gap: 6px; }
  .col-num {
    width: 18px; text-align: center; font-size: 11px; color: var(--text-dim);
    flex-shrink: 0;
  }
  .col-abbr, .col-label {
    padding: 4px 8px; font-size: 12px; border: 1px solid var(--border);
    border-radius: 6px; background: var(--bg); color: var(--text); min-width: 0;
  }
  .col-abbr { width: 92px; flex-shrink: 0; font-weight: 600; }
  .col-label { flex: 1; }
  .col-abbr:focus, .col-label:focus { outline: none; border-color: var(--accent); }
  .col-side { flex-shrink: 0; }
  .col-side button { padding: 4px 8px; font-size: 11px; }
  .col-move, .col-del {
    background: none; border: 1px solid var(--border); color: var(--text-dim);
    border-radius: 6px; padding: 3px 7px; cursor: pointer; font-size: 11px;
    flex-shrink: 0; line-height: 1;
  }
  .col-move:hover:not(:disabled), .col-del:hover:not(:disabled) { color: var(--text); border-color: var(--accent); }
  .col-del:hover:not(:disabled) { color: var(--mark-dropped); border-color: var(--mark-dropped); }
  .col-move:disabled, .col-del:disabled { opacity: 0.35; cursor: default; }
  .add-cols { display: flex; align-items: center; gap: 6px; margin-top: 10px; flex-wrap: wrap; }
  .color-group { display: flex; align-items: flex-end; gap: 16px; }
  .color-chip { display: flex; flex-direction: column; align-items: center; gap: 4px; cursor: pointer; margin: 0; }
  .color-chip input[type="color"] {
    width: 36px; height: 26px; padding: 0; border: 1px solid var(--border);
    border-radius: 6px; background: none; cursor: pointer;
  }
  .color-chip span { font-size: 11px; color: var(--text-dim); }
  .color-reset { align-self: center; background: none; border: none; color: var(--accent); font-size: 12px; cursor: pointer; padding: 2px 4px; }

  /* On/off settings render as a consistent toggle switch. The knob is drawn as
     a background radial-gradient (works on a bare checkbox in every engine,
     unlike ::after) and slides right when checked. */
  input[type="checkbox"] {
    appearance: none; -webkit-appearance: none;
    box-sizing: border-box; flex-shrink: 0; margin: 0; border: none;
    width: 40px; height: 22px; border-radius: 999px; cursor: pointer;
    background-color: var(--border);
    background-image: radial-gradient(circle 8px at 11px 11px, #fff 100%, transparent 0);
    background-repeat: no-repeat;
    transition: background-color 0.15s ease, background-position 0.15s ease;
    vertical-align: middle;
  }
  input[type="checkbox"]:checked {
    background-color: var(--accent);
    background-position-x: 18px;
  }
  input[type="checkbox"]:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
  .doc-preview {
    background: #fff;
    color: #111;
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 12px 14px;
    margin: 6px 0 4px;
    max-height: 260px;
    overflow: auto;
    font-family: var(--doc-font, "Calibri", "Segoe UI", Arial, sans-serif);
  }
  :global([data-theme="dark"]) .doc-preview { background: #1c1c1c; color: #e6e6e6; }
  .kb-group-title {
    font-size: 11px;
    font-weight: 700;
    text-transform: uppercase;
    letter-spacing: 0.06em;
    color: var(--text-dim);
    margin: 16px 0 4px;
    padding-bottom: 4px;
    border-bottom: 1px solid var(--border);
  }
  .inline {
    display: flex;
    align-items: center;
    gap: 8px;
    font-size: 12px;
    color: var(--text-dim);
  }
  .theme-row {
    align-items: flex-start;
    flex-direction: column;
    gap: 8px;
  }
  .swatches {
    display: grid;
    grid-template-columns: repeat(4, 1fr);
    gap: 8px;
    width: 100%;
  }
  .theme-swatch {
    width: 100%;
    height: 48px;
    border: 2px solid var(--border);
    border-radius: 8px;
    cursor: pointer;
    display: flex;
    align-items: flex-end;
    justify-content: center;
    padding: 4px;
    position: relative;
    transition: border-color 0.12s, box-shadow 0.12s;
  }
  .theme-swatch:hover { border-color: color-mix(in srgb, var(--accent) 50%, var(--border)); }
  .theme-swatch.on {
    border-color: var(--accent);
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 40%, transparent);
  }
  /* A clear checkmark badge marks the active theme, not just a border tint. */
  .theme-swatch.on::after {
    content: "✓";
    position: absolute; top: 3px; right: 4px;
    width: 16px; height: 16px; border-radius: 50%;
    display: flex; align-items: center; justify-content: center;
    font-size: 11px; font-weight: 700; color: #fff; background: var(--accent);
  }
  .theme-name {
    font-size: 10px;
    font-weight: 600;
    color: #333;
    background: rgba(255, 255, 255, 0.85);
    border-radius: 3px;
    padding: 0 4px;
  }
  .theme-name.dark {
    color: #eee;
    background: rgba(0, 0, 0, 0.5);
  }
  .seg {
    display: flex;
    border: 1px solid var(--border);
    border-radius: 6px;
    overflow: hidden;
  }
  .seg button {
    background: none;
    border: none;
    color: var(--text-dim);
    padding: 4px 14px;
    font-size: 12px;
    cursor: pointer;
  }
  .seg button.on {
    background: var(--accent);
    color: #fff;
  }
  .bind {
    background: var(--kbd-bg);
    border: 1px solid var(--kbd-border);
    color: var(--text);
    border-radius: 4px;
    padding: 3px 10px;
    font-size: 12px;
    cursor: pointer;
    min-width: 70px;
  }
  .bind.listening {
    border-color: var(--accent);
    color: var(--accent);
  }
  .binds {
    display: flex;
    align-items: center;
    gap: 4px;
    flex-wrap: wrap;
    justify-content: flex-end;
  }
  .bind-chip {
    display: inline-flex;
    align-items: center;
    gap: 4px;
    background: var(--kbd-bg);
    border: 1px solid var(--kbd-border);
    color: var(--text);
    border-radius: 4px;
    padding: 2px 4px 2px 8px;
    font-size: 12px;
  }
  .bind-x {
    background: none;
    border: none;
    color: var(--text-dim);
    cursor: pointer;
    font-size: 12px;
    padding: 0 3px;
    line-height: 1;
  }
  .bind-x:hover {
    color: var(--mark-dropped);
  }
  .bind.add {
    min-width: 26px;
    padding: 3px 8px;
  }
  .conflict {
    display: flex;
    justify-content: space-between;
    align-items: center;
    gap: 10px;
    background: var(--dropped-bg);
    border: 1px solid var(--mark-dropped);
    border-radius: 6px;
    padding: 8px 10px;
    font-size: 12px;
    margin: 8px 0;
  }
  .conflict-actions {
    display: flex;
    gap: 6px;
    flex-shrink: 0;
  }
  .keymap-actions {
    display: flex;
    gap: 8px;
  }
  .reset {
    margin-top: 6px;
    background: none;
    border: 1px solid var(--border);
    color: var(--text-dim);
    border-radius: 4px;
    padding: 4px 10px;
    font-size: 12px;
    cursor: pointer;
  }
  .chip {
    background: var(--panel);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 4px;
    padding: 4px 12px;
    font-size: 12px;
    cursor: pointer;
  }
  .icon {
    background: none;
    border: 1px solid var(--border);
    color: var(--text-dim);
    border-radius: 4px;
    padding: 0 8px;
    cursor: pointer;
  }
  .icon.danger:hover {
    color: var(--mark-dropped);
    border-color: var(--mark-dropped);
  }
  .snippet-add {
    display: flex;
    gap: 6px;
    margin-top: 8px;
  }
  .macro-desc {
    color: var(--text);
    font-size: 12px;
  }
  .code-preview {
    color: var(--text-dim);
    background: var(--bg);
    border-radius: 3px;
    padding: 1px 5px;
    font-size: 11px;
  }
  .macro-desc strong {
    font-weight: 600;
  }
  .macro-builder {
    margin-top: 10px;
    display: flex;
    flex-direction: column;
    gap: 6px;
    border-top: 1px dashed var(--border);
    padding-top: 10px;
  }
  .macro-builder input {
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 4px;
    padding: 5px 8px;
    font-size: 12px;
  }
  .builder-head {
    display: flex;
    justify-content: space-between;
    align-items: center;
    font-size: 12px;
    color: var(--text-dim);
  }
  textarea.code {
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 4px;
    padding: 8px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    line-height: 1.5;
    resize: vertical;
  }
  .parse-error {
    color: var(--mark-dropped);
    font-size: 12px;
    background: var(--dropped-bg);
    border-radius: 4px;
    padding: 5px 8px;
  }
  .guide {
    margin-top: 4px;
    font-size: 12px;
    color: var(--text-dim);
  }
  .guide summary {
    cursor: pointer;
    color: var(--accent);
  }
  .guide td {
    padding: 3px 10px 3px 0;
    vertical-align: top;
  }
  pre.code {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 4px;
    padding: 8px;
    font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    font-size: 12px;
    color: var(--text);
  }
  .save-macro:disabled {
    opacity: 0.4;
    cursor: default;
  }
  .snippet-add input {
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 4px;
    padding: 5px 8px;
    font-size: 12px;
    flex: 1;
  }
  code {
    background: var(--kbd-bg);
    border-radius: 3px;
    padding: 1px 5px;
  }
  .backup-row {
    display: flex;
    gap: 8px;
  }
  .file-btn {
    position: relative;
    overflow: hidden;
    display: inline-flex;
    align-items: center;
  }
  .file-btn input {
    position: absolute;
    inset: 0;
    opacity: 0;
    cursor: pointer;
  }
  .backup-status {
    margin-top: 8px;
    font-size: 12px;
    color: var(--text-dim);
    word-break: break-all;
  }
  .stats-preview {
    max-height: 240px;
    overflow: auto;
    margin: 6px 0 0;
    padding: 8px;
    font-size: 11px;
    border-radius: 6px;
    background: var(--bg-elev, rgba(127, 127, 127, 0.1));
    white-space: pre-wrap;
    word-break: break-all;
  }
  .lib-status {
    font-size: 12px;
    color: var(--text-dim);
    margin-left: 4px;
  }
  .lib-err {
    color: var(--mark-dropped) !important;
  }
  .lib-root {
    display: flex;
    align-items: center;
    gap: 8px;
    padding: 6px 0;
    border-bottom: 1px solid var(--border);
  }
  .lib-root:last-of-type {
    border-bottom: none;
  }
  .lib-toggle input {
    cursor: pointer;
    width: 15px;
    height: 15px;
    accent-color: var(--accent);
  }
  .lib-info {
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .lib-label {
    background: none;
    border: none;
    color: var(--text);
    font-size: 13px;
    font-weight: 600;
    padding: 0;
    width: 100%;
  }
  .lib-label:focus {
    outline: 1px solid var(--accent);
    border-radius: 2px;
  }
  .lib-path {
    font-size: 11px;
    color: var(--text-dim);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .lib-remove {
    background: none;
    border: none;
    color: var(--text-dim);
    font-size: 16px;
    cursor: pointer;
    padding: 2px 6px;
    border-radius: 4px;
    line-height: 1;
    flex-shrink: 0;
  }
  .lib-remove:hover {
    color: var(--mark-dropped);
    background: color-mix(in srgb, var(--mark-dropped) 12%, transparent);
  }
</style>
