<script lang="ts">
  // Standalone pop-out window for ONE doc. Reads its doc id from the URL and
  // edits that doc's content blob directly - independent of the main window and
  // of any other popped-out doc.
  import { onMount, onDestroy } from "svelte";
  import SpeechDoc from "./SpeechDoc.svelte";
  import DocSearch from "$lib/search/DocSearch.svelte";
  import { settings } from "$lib/model/settings.svelte";
  import { combosLabel } from "$lib/model/keymap";
  import { loadDocContent, saveDocContent } from "./docBridge.svelte";
  import { docShare } from "./share/hub.svelte";
  import ShareButton from "./share/ShareButton.svelte";

  const docId =
    typeof location !== "undefined"
      ? new URLSearchParams(location.search).get("docid") ?? ""
      : "";
  let docName = $state(
    typeof location !== "undefined"
      ? new URLSearchParams(location.search).get("name") ?? ""
      : "",
  );

  let docRef = $state<{
    getDocJSON(): unknown;
    getDocSave(): unknown;
    getDoc(): import("prosemirror-model").Node | null;
    appendNode(n: unknown): void;
    appendCMNodes(nodes: unknown[]): void;
    insertCMAtCursor(nodes: unknown[]): void;
  } | null>(null);
  let initial = $state.raw<unknown>(null); // never edited in place; a proxy makes big docs slow
  let ready = $state(false);
  let showSearch = $state(false);
  let saveTimer: ReturnType<typeof setTimeout> | null = null;
  let unlisten: (() => void) | undefined;

  onMount(async () => {
    initial = await loadDocContent(docId);
    await docShare.startWindow(docId, docName, initial, new URLSearchParams(location.search).has("shared"));
    ready = true;
    window.addEventListener("beforeunload", flush);
    window.addEventListener("pagehide", flush);
    // If THIS window holds the ★ speech doc, receive cards routed from the main
    // window (` / ~ pressed in another source doc) at our cursor.
    if ("__TAURI_INTERNALS__" in window) {
      const { listen } = await import("@tauri-apps/api/event");
      unlisten = await listen<{ id: string; nodes: unknown[] }>("nimbus:insert-into-speech", (e) => {
        if (e.payload?.id === docId) docRef?.insertCMAtCursor(e.payload.nodes);
      });
    }
  });

  onDestroy(() => unlisten?.());

  function flush() {
    if (saveTimer) { clearTimeout(saveTimer); saveTimer = null; }
    // Never persist a null editor snapshot over real content (mirrors the main
    // window's guard) - a mid-teardown flush was blanking the doc.
    if (docRef) {
      const json = docRef.getDocSave();
      if (json != null) saveDocContent(docId, json);
    }
  }
  function onDocChange() {
    // Serialize once when the debounce fires, not per keystroke.
    if (saveTimer) clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      const json = docRef?.getDocSave();
      if (json != null) saveDocContent(docId, json);
    }, 250);
  }

  function onkeydown(e: KeyboardEvent) {
    if ((e.metaKey || e.ctrlKey) && e.key === "k") {
      e.preventDefault();
      showSearch = !showSearch;
    }
  }

  async function dockBack() {
    await docShare.endWindow();
    flush();
    // The doc's last save must leave before this window does (ipc.ts).
    try {
      const { ioIdle } = await import("$lib/model/ipc");
      await ioIdle(3_000);
    } catch {
      /* closing anyway */
    }
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().close();
  }

  /** Saved under a new name: this window and the doc's tab both take it. */
  async function renamed(id: string, name: string) {
    docName = name;
    const { emit } = await import("@tauri-apps/api/event");
    await emit("nimbus:doc-renamed", { id, name });
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    await getCurrentWindow().setTitle(`Nimbus - ${name}`);
  }

  // ` / ~ from this (source) doc sends the current card to the MAIN speech doc.
  async function sendToSpeech(nodes: unknown[]) {
    if (!nodes.length) return;
    const { emit } = await import("@tauri-apps/api/event");
    await emit("nimbus:send-to-speech", { nodes, atCursor: false });
  }
  // Rebindable variant - send to the main speech doc AT ITS CURSOR.
  async function sendToSpeechCursor(nodes: unknown[]) {
    if (!nodes.length) return;
    const { emit } = await import("@tauri-apps/api/event");
    await emit("nimbus:send-to-speech", { nodes, atCursor: true });
  }
</script>

<svelte:window onkeydown={onkeydown} />

<div class="doc-window">
  <div class="window-bar" class:retro={settings.toolbarStyle === "retro"}>
    <span class="title">{docName || "Speech doc"}</span>
    <div class="bar-actions">
      {#if docShare.notice}<span class="notice">{docShare.notice}</span>{/if}
      <ShareButton {docId} name={docName || "Speech"} getDoc={() => docRef?.getDoc() ?? null} />
      <button class="search-btn" onclick={() => (showSearch = true)}>Find cards ({combosLabel(settings.keymap.openDocSearch, settings.isMac)})</button>
      <button class="dock-btn" onclick={dockBack}>⤓ Dock</button>
    </div>
  </div>
  {#if ready}
    <div class="window-body">
      <SpeechDoc bind:this={docRef} initialDoc={initial} {docId} {docName} onchange={onDocChange} poppedOut onTilde={sendToSpeech} onTildeCursor={sendToSpeechCursor} onsaved={renamed} />
    </div>
  {/if}

  {#if showSearch}
    <DocSearch
      docOnly
      onclose={() => (showSearch = false)}
      onappenddoc={(node) => docRef?.appendNode(node)}
      onappendcm={(nodes) => docRef?.appendCMNodes(nodes)}
    />
  {/if}
</div>

<style>
  .doc-window {
    display: flex;
    flex-direction: column;
    height: 100vh;
    background: var(--bg);
  }
  .window-bar {
    display: flex;
    align-items: center;
    justify-content: space-between;
    padding: 6px 12px;
    border-bottom: 1px solid var(--border);
    background: var(--panel);
    flex-shrink: 0;
  }
  .title { font-weight: 600; font-size: 13px; min-width: 0; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
  .bar-actions { display: flex; flex-wrap: wrap; justify-content: flex-end; gap: 4px 8px; align-items: center; }
  .notice { font-size: 12px; color: var(--text-dim); }
  .search-btn {
    background: var(--panel);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 6px;
    padding: 4px 12px;
    font-size: 12px;
    cursor: pointer;
  }
  .search-btn:hover { border-color: var(--accent); }
  .dock-btn {
    background: var(--accent);
    border: none;
    color: #fff;
    border-radius: 6px;
    padding: 4px 12px;
    font-size: 12px;
    cursor: pointer;
    font-weight: 600;
  }
  .window-body { flex: 1; min-height: 0; }
</style>
