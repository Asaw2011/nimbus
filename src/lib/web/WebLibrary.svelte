<script lang="ts">
  // Settings -> Library, web version: bring files into Doc Search, with the
  // privacy promise up front and a way to CHECK it, not just read it.
  //
  // Files are read in this tab and stored in this browser (web/library.ts).
  // Nothing here sends anything anywhere - see the note at the top of
  // library.ts and the network lock in web-csp.js.
  import { onMount } from "svelte";
  import { settings } from "$lib/model/settings.svelte";
  import { fileIndex } from "$lib/search/file-index.svelte";
  import { pickFiles } from "./files";
  import {
    addFiles, clearLibrary, fromFileList, fromZip, libraryStats, newRootPath, removeRoot, isWebPath,
    type Incoming,
  } from "./library";
  import { outsideSince, hostsContacted, ownRequestCount, purposeOf, type NetEvent } from "./netwatch";
  import { ALLOWED_HOSTS } from "../../../web-csp.js";

  let busy = $state("");
  let message = $state("");
  let stats = $state({ files: 0, bytes: 0 });
  let showProof = $state(false);
  /** The outside requests made while the last batch was being indexed. */
  let lastCheck = $state<{ files: number; ms: number; outside: NetEvent[] } | null>(null);
  let hosts = $state<{ origin: string; count: number; purpose: string }[]>([]);
  let own = $state(0);

  const roots = $derived(settings.libraryRoots.filter((r) => isWebPath(r.path)));

  /** The allowed list, one line per host name (Supabase appears twice in the
   *  policy - https for sign-in, wss for partner backup - but is one site). */
  const allowedByHost = (() => {
    const by = new Map<string, string[]>();
    for (const h of ALLOWED_HOSTS) {
      const name = h.host.replace(/^\w+:\/\//, "");
      by.set(name, [...(by.get(name) ?? []), h.purpose]);
    }
    return [...by.entries()].map(([name, purposes]) => ({ name, purpose: purposes.join("; ") }));
  })();

  async function refreshStats() {
    stats = await libraryStats();
    hosts = hostsContacted();
    own = ownRequestCount();
  }
  onMount(() => {
    void refreshStats();
  });

  function mb(n: number): string {
    return n < 1e6 ? `${Math.max(1, Math.round(n / 1e3))} KB` : `${(n / 1e6).toFixed(1)} MB`;
  }

  async function bringIn(label: string, load: () => Promise<Incoming[]>) {
    message = "";
    busy = "Reading files…";
    const t0 = performance.now();
    try {
      const incoming = await load();
      if (!incoming.length) {
        busy = "";
        return;
      }
      busy = `Indexing ${incoming.length} files in this browser…`;
      const root = newRootPath();
      const kept = await addFiles(root, incoming);
      if (!kept) {
        message = "No .docx or .cmir files in there.";
        return;
      }
      settings.addLibraryRoot(root, label);
      await fileIndex.scan();
      // Build the full-text index right away, still entirely in this tab.
      const { contentIndex } = await import("$lib/search/content-index.svelte");
      await contentIndex.build();
      lastCheck = { files: kept, ms: performance.now() - t0, outside: outsideSince(t0) };
      message = `Added ${kept} ${kept === 1 ? "file" : "files"}.`;
    } catch (e) {
      message = "Couldn't add those files: " + (e instanceof Error ? e.message : String(e));
    } finally {
      busy = "";
      await refreshStats();
    }
  }

  async function addDocs() {
    const files = await pickFiles(".docx,.cmir", true);
    if (files.length) await bringIn(files.length === 1 ? files[0].name.replace(/\.(docx|cmir)$/i, "") : `${files.length} files`, async () => fromFileList(files));
  }
  async function addFolder() {
    const files = await pickFiles("", true, true);
    if (!files.length) return;
    const top = ((files[0] as File & { webkitRelativePath?: string }).webkitRelativePath || "Folder").split("/")[0];
    await bringIn(top, async () => fromFileList(files));
  }
  async function addZip() {
    const [zip] = await pickFiles(".zip");
    if (zip) await bringIn(zip.name.replace(/\.zip$/i, ""), () => fromZip(zip));
  }

  async function remove(id: string, path: string) {
    await removeRoot(path);
    settings.removeLibraryRoot(id);
    await fileIndex.scan();
    await refreshStats();
  }
  async function removeAll() {
    if (!confirm("Remove every file you added from this browser? Your flows are not affected.")) return;
    await clearLibrary();
    for (const r of roots) settings.removeLibraryRoot(r.id);
    await fileIndex.scan();
    await refreshStats();
    message = "All added files were removed from this browser.";
  }
</script>

<div class="privacy">
  <div class="privacy-head">
    <span class="shield" aria-hidden="true">🔒</span>
    <strong>Your files never leave this computer.</strong>
  </div>
  <ul>
    <li>Nimbus reads your files <b>inside this browser tab</b> to build the search, and keeps them in <b>this browser's own storage</b>.</li>
    <li><b>Nothing is uploaded.</b> Nimbus's servers never receive your files, so nobody at Nimbus has anything to look at.</li>
    <li>Nimbus <b>never connects to your Dropbox or Google Drive account</b>. You choose exactly which files to add.</li>
    <li>Remove them any time with one click below.</li>
  </ul>
  <button class="link" onclick={() => { showProof = !showProof; void refreshStats(); }}>
    {showProof ? "Hide" : "Don't take our word for it - check it yourself"} {showProof ? "▴" : "▾"}
  </button>

  {#if showProof}
    <div class="proof">
      <p><b>1. Turn off your wifi, then add files.</b> It still works, because adding and searching files never needs the internet.</p>

      <p><b>2. Watch the network.</b> Press <kbd>F12</kbd>, open the <i>Network</i> tab, then add files. You'll see no uploads.</p>

      <p><b>3. Your browser enforces it.</b> This page carries a security rule (a Content-Security-Policy) that your browser checks on every request.
        The browser refuses to send anything to any site that isn't on this list, whatever the page's code tries:</p>
      <ul class="hosts">
        {#each allowedByHost as h (h.name)}
          <li><code>{h.name}</code> - {h.purpose}</li>
        {/each}
      </ul>
      <p class="dim">Nimbus sends none of them your added files. Cloud saves back up only your own flows, speech docs and settings (a card you insert into a speech doc becomes part of that doc); your flow and shared speech doc go to your partner only when you partner flow.</p>

      <p><b>4. What this page has actually contacted</b> since you opened it:</p>
      {#if hosts.length === 0}
        <p class="ok">Nothing outside Nimbus's own site.</p>
      {:else}
        <ul class="hosts">
          {#each hosts as h (h.origin)}
            <li><code>{h.origin.replace(/^\w+:\/\//, "")}</code> x{h.count} - {h.purpose}</li>
          {/each}
        </ul>
      {/if}
      <p class="dim">Plus {own} requests to Nimbus's own site for the app itself.</p>
    </div>
  {/if}
</div>

<div class="row">
  <button class="chip" onclick={addDocs} disabled={!!busy}>+ Add files</button>
  <button class="chip" onclick={addFolder} disabled={!!busy}>+ Add a folder</button>
  <button class="chip" onclick={addZip} disabled={!!busy}>+ Add a .zip</button>
  {#if busy}<span class="status">{busy}</span>{/if}
</div>
<p class="hint">
  For a Dropbox folder: on dropbox.com, open the folder's <b>…</b> menu, choose <b>Download</b> (you get a .zip), then add that .zip here.
</p>

{#if message}<p class="msg">{message}</p>{/if}

{#if lastCheck}
  <p class="check" class:bad={lastCheck.outside.length > 0}>
    {#if lastCheck.outside.length === 0}
      ✓ Indexed {lastCheck.files} files in {(lastCheck.ms / 1000).toFixed(1)}s, with <b>0 requests</b> to anywhere outside this computer.
    {:else}
      Indexed {lastCheck.files} files. Meanwhile the page also made {lastCheck.outside.length} unrelated
      {lastCheck.outside.length === 1 ? "request" : "requests"}:
      {#each lastCheck.outside as e, i (i)}{i ? ", " : ""}{e.origin.replace(/^\w+:\/\//, "")} ({purposeOf(e.origin)}){/each}.
      No file content is in them.
    {/if}
  </p>
{/if}

{#each roots as root (root.id)}
  <div class="lib-root">
    <span class="name">{root.label}</span>
    <button class="lib-remove" onclick={() => remove(root.id, root.path)} title="Remove these files from this browser">Remove</button>
  </div>
{/each}

{#if roots.length === 0}
  <p class="hint" style="margin-top: 6px">No files added yet.</p>
{:else}
  <div class="row foot">
    <span class="status">{stats.files} {stats.files === 1 ? "file" : "files"} · {mb(stats.bytes)} in this browser</span>
    <button class="chip danger" onclick={removeAll}>Remove all from this browser</button>
  </div>
{/if}

<style>
  .privacy {
    border: 1px solid color-mix(in srgb, var(--accent) 45%, var(--border));
    background: color-mix(in srgb, var(--accent) 8%, var(--panel));
    border-radius: 8px;
    padding: 10px 12px;
    margin: 0 0 12px;
    font-size: 12.5px;
    color: var(--text);
  }
  .privacy-head { display: flex; align-items: center; gap: 8px; font-size: 14px; margin-bottom: 4px; }
  .privacy ul { margin: 4px 0 6px; padding-left: 18px; }
  .privacy li { margin: 3px 0; line-height: 1.4; }
  .link { background: none; border: 0; padding: 0; color: var(--accent); cursor: pointer; font-size: 12.5px; }
  .link:hover { text-decoration: underline; }
  .proof { margin-top: 8px; border-top: 1px solid var(--border); padding-top: 8px; }
  .proof p { margin: 6px 0; line-height: 1.45; }
  .hosts { list-style: none; padding-left: 4px !important; }
  .hosts code { font-size: 11.5px; }
  .dim { color: var(--text-dim); font-size: 12px; }
  .ok { color: var(--accent); }
  kbd { border: 1px solid var(--kbd-border, var(--border)); background: var(--kbd-bg, var(--bg)); border-radius: 3px; padding: 0 4px; font-size: 11px; }
  .row { display: flex; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 6px; }
  .foot { margin-top: 8px; justify-content: space-between; }
  .chip {
    background: var(--panel); border: 1px solid var(--border); color: var(--text);
    border-radius: 4px; padding: 4px 12px; font-size: 12px; cursor: pointer;
  }
  .chip:disabled { opacity: 0.5; cursor: default; }
  .danger { color: var(--mark-dropped); }
  .status { font-size: 12px; color: var(--text-dim); }
  .hint { font-size: 12px; color: var(--text-dim); margin: 0 0 8px; }
  .msg { font-size: 12px; margin: 4px 0; }
  .check { font-size: 12px; margin: 4px 0 8px; color: var(--accent); }
  .check.bad { color: var(--text); }
  .lib-root { display: flex; align-items: center; gap: 8px; padding: 6px 0; border-bottom: 1px solid var(--border); }
  .name { flex: 1; font-size: 13px; }
  .lib-remove { background: none; border: 1px solid var(--border); border-radius: 4px; color: var(--text-dim); cursor: pointer; font-size: 11.5px; padding: 2px 8px; }
  .lib-remove:hover { color: var(--mark-dropped); }
</style>
