<script lang="ts">
  import { onMount, tick } from "svelte";
  import Dashboard from "$lib/ui/Dashboard.svelte";
  import FlowView from "$lib/ui/FlowView.svelte";
  import TourPrompt from "$lib/ui/TourPrompt.svelte";
  import { openPracticeRound, closePracticeRound } from "$lib/model/practice.svelte";
  import GuidedTour from "$lib/ui/GuidedTour.svelte";
  import WhatsNew from "$lib/ui/WhatsNew.svelte";
  import { hasUnseenNotes } from "$lib/model/whatsnew";
  import { store } from "$lib/model/round.svelte";
  import { settings } from "$lib/model/settings.svelte";
  import {
    isDirty,
    markOpened,
    saveToFile,
    saveAs,
    openPath,
    autosaveToFile,
  } from "$lib/model/filedoc.svelte";
  import { checkForUpdate, type UpdateInfo } from "$lib/updater";
  import SpeechDocWindow from "$lib/doc/SpeechDocWindow.svelte";
  import Timer from "$lib/ui/Timer.svelte";
  import { isTimerWindow, initialTimerState, dockTimer } from "$lib/ui/timerWindow.svelte";
  import { flushDocs } from "$lib/doc/docs.svelte";
  import { isWeb } from "$lib/platform";
  import { idbBusy, requestPersistentStorage } from "$lib/web/idb";
  import { startNetWatch } from "$lib/web/netwatch";
  import { startNoExtensions } from "$lib/web/noExtensions";
  import { cloud } from "$lib/web/cloud.svelte";

  // Web build: cloud saves start once someone is signed in. The FIRST pull in
  // a page load holds the app on a short "getting your flows" screen, so
  // nothing is edited against a stale copy; if it brought anything down, the
  // page reloads once so every store reads the fresh data.
  let cloudGate = $state(false);
  let cloudStarted = false;
  $effect(() => {
    if (!isWeb() || !auth.signedIn || cloudStarted || isSubWindow) return;
    cloudStarted = true;
    cloudGate = true;
    const giveUp = setTimeout(() => (cloudGate = false), 10_000); // slow network: don't hold the app hostage
    cloud
      .start()
      .then(({ changedLocal }) => {
        const RELOADED = "nimbus.cloudReloaded";
        if (changedLocal && !sessionStorage.getItem(RELOADED)) {
          sessionStorage.setItem(RELOADED, "1");
          location.reload();
          return;
        }
        sessionStorage.removeItem(RELOADED);
        cloudGate = false;
      })
      .catch((e) => {
        console.warn("[cloud] start failed", e);
        cloudGate = false;
      })
      .finally(() => clearTimeout(giveUp));
  });
  import { reportError } from "$lib/model/crash";
  import { auth } from "$lib/model/auth.svelte";
  import LoginGate from "$lib/ui/LoginGate.svelte";
  import Tooltip from "$lib/ui/Tooltip.svelte";
  import Setup from "$lib/ui/Setup.svelte";
  import { APP_VERSION, checkMinimumVersion, type VersionBlock } from "$lib/model/minversion";
  import { startTelemetry } from "$lib/telemetry/telemetry";
  import { startDiagnostics } from "$lib/model/diagnostics";
  import { setFreezeContext } from "$lib/model/freezewatch";

  // Pop-out window mode: render ONLY the speech-doc editor.
  const isDocWindow =
    typeof window !== "undefined" && new URLSearchParams(window.location.search).has("docwin");
  // Pop-out TIMER window: render ONLY the timer. Everything the doc window
  // skips, this skips too - above all the close guard, which would quit the
  // whole app the moment the timer window closed.
  const isSubWindow = isDocWindow || isTimerWindow;

  // ⛔ "---" must stay "---" (the Verbatim separator: 1NC---K, Adv---Costs).
  // macOS "smart dashes" rewrites it to an em/en dash INSIDE the webview. The
  // real fix is native (lib.rs turns WebKit's dash substitution off for this
  // app); this is the backstop for every editable in every window - flow
  // cells, answer tiles, the doc. The OS delivers the swap as a cancelable
  // insertReplacementText; a dash typed on purpose arrives as insertText and
  // is untouched.
  if (typeof window !== "undefined") {
    window.addEventListener(
      "beforeinput",
      (e) => {
        if (e.inputType === "insertReplacementText" && /[–—]/.test(e.data ?? e.dataTransfer?.getData("text/plain") ?? "")) {
          e.preventDefault();
        }
      },
      true,
    );
  }
  const timerStart = isTimerWindow ? initialTimerState() : null;

  let view: "dashboard" | "flow" = $state("dashboard");
  // Auth gate. `authChecked` flips once the on-disk session has been consulted;
  // until then we render nothing rather than a login form we might not need.
  let authChecked = $state(false);
  let versionBlock = $state<VersionBlock | null>(null);
  let showTourPrompt = $state(false);
  let showTour = $state(false);
  let showWhatsNew = $state(false);
  // patch notes that were due but waited for the tour / tour prompt to finish
  let whatsNewAfterTour = false;

  // The one guided tour: always on a fresh practice round (a blank Midterms DA
  // page you fill from the bundled file with ⌘K), never on the user's own flow.
  async function startTour() {
    showTourPrompt = false;
    if (!settings.tourOffered) { settings.tourOffered = true; settings.save(); }
    // the tour walks the Smart blocks tray, which is off by default - turn it
    // on so the pill is actually there to point at.
    if (!settings.smartBlocksEnabled) { settings.smartBlocksEnabled = true; settings.save(); }
    // bounce through the dashboard so FlowView remounts onto the practice page
    view = "dashboard";
    await tick();
    await openPracticeRound();
    view = "flow";
    showTour = true;
  }
  function endTour() {
    showTour = false;
    if (closePracticeRound()) view = "dashboard";
    maybeWhatsNewLater();
  }
  // left the practice round mid-tour (back arrow) - nothing left to point at
  $effect(() => {
    if (showTour && view === "dashboard") endTour();
  });
  function skipTourPrompt() {
    showTourPrompt = false;
    settings.tourOffered = true;
    settings.save();
    maybeWhatsNewLater();
  }
  function maybeWhatsNewLater() {
    if (whatsNewAfterTour && hasUnseenNotes(settings.lastSeenVersion)) showWhatsNew = true;
    whatsNewAfterTour = false;
  }
  let showSetup = $state(false);
  let pendingUpdate = $state<UpdateInfo | null>(null);
  let updateState = $state<"idle" | "downloading" | "done">("idle");
  let updatePct = $state(0);
  // Close-prompt state.
  let closePrompt = $state(false);
  let closeError = $state("");
  let closing = false;
  // Plain mirror of `view` - read from the close callback where a $state
  // reference could be stale. Kept in sync by the effect below.
  let inFlowView = false;
  $effect(() => {
    inFlowView = view === "flow";
  });
  // Brief "Saved ✓" / error toast.
  let toast = $state("");
  function flashToast(msg: string) {
    toast = msg;
    setTimeout(() => (toast = ""), 2200);
  }

  onMount(() => {
    // The pop-out doc window renders ONLY <SpeechDocWindow/>. None of the main
    // window's setup applies here - and critically, the close guard would
    // force_quit the WHOLE app when the doc window is closed/docked back. So
    // skip all main-window setup in the doc window.
    if (isSubWindow) return;

    // Auth gate. Both of these are fire-and-forget and both fail OPEN: neither
    // is awaited, so nothing here can delay or block the app starting. A user
    // with a cached session is already rendering by this point.
    auth
      .init()
      .catch((e) => reportError("auth.init", e))
      .finally(() => (authChecked = true));
    checkMinimumVersion()
      .then((b) => (versionBlock = b))
      .catch(() => (versionBlock = null));

    // Surface uncaught errors instead of letting them silently freeze the UI:
    // a throw in an event handler or effect can leave native contenteditable
    // typing working while every JS-driven button goes dead. Log loudly and
    // toast so a freeze is visible and reportable.
    const onErr = (e: ErrorEvent) => {
      reportError(`window.error ${e.filename}:${e.lineno}:${e.colno}`, e.error ?? e.message);
      flashToast("⚠︎ " + (e.error?.message ?? e.message));
    };
    const onRej = (e: PromiseRejectionEvent) => {
      reportError("unhandledrejection", e.reason);
      flashToast("⚠︎ " + ((e.reason as Error)?.message ?? String(e.reason)));
    };
    window.addEventListener("error", onErr);
    window.addEventListener("unhandledrejection", onRej);

    // First-run setup prompt (theme / format / save format) comes before
    // anything else. The tutorial and what's-new wait until it's done - see
    // onSetupDone - so a new user isn't buried under three modals at once.
    if (!settings.setupDone) {
      showSetup = true;
    } else {
      // Everyone who hasn't seen the guided tour gets asked once (1.6.2 is
      // where it became the main way in). Patch notes wait until after, so
      // there's never two modals stacked.
      if (!settings.tourOffered) showTourPrompt = true;
      // Patch notes, once, when the running build is newer than the last one whose
      // notes were shown - whether it got here by the auto-updater or by someone
      // downloading the installer.
      if (hasUnseenNotes(settings.lastSeenVersion)) {
        if (showTourPrompt) whatsNewAfterTour = true;
        else showWhatsNew = true;
      }
    }
    setupCloseGuard();
    setupFileOpen();
    const teardownAutosave = setupAutosave();
    // Local crash/freeze log, kept across launches (diagnostics.ts). Never sent;
    // Settings → Backup & privacy → Copy diagnostics is the only way out.
    // Sizes only (never a name or any text), for the local log beside a freeze.
    setFreezeContext(() => {
      const r = store.round;
      if (!r || !inFlowView) return "home screen";
      let cells = 0;
      let chars = 0;
      for (const s of r.sheets) for (const row of s.rows) for (const c of row.cells) {
        if (c.text || c.items?.length) cells++;
        chars += c.text?.length ?? 0;
      }
      return `flow: ${r.sheets.length} pages, ${cells} filled cells, ${Math.round(chars / 1000)}k characters`;
    });
    startDiagnostics();
    // Anonymous usage counts (Settings → Privacy). Main window only; never
    // flow content - see src/lib/telemetry/events.ts.
    startTelemetry();
    // Check for updates in the background after a short delay so it
    // doesn't slow down the initial render.
    setTimeout(() => {
      // A failed background check stays quiet (offline at a tournament is
      // normal); Settings -> Check for updates reports it.
      checkForUpdate().then((u) => { if (u) pendingUpdate = u; }).catch(() => {});
    }, 4000);
    return () => {
      window.removeEventListener("error", onErr);
      window.removeEventListener("unhandledrejection", onRej);
      teardownAutosave();
    };
  });

  /** Belt-and-braces persistence: a 5s heartbeat plus a flush whenever the
   *  window loses focus / is hidden / is being torn down. The per-edit debounce
   *  alone can't cover a crash, sleep, or force-quit between keystroke and flush. */
  function setupAutosave(): () => void {
    // The docked speech doc has its own debounce and is torn down with the
    // window, so it rides along on every one of these - a heartbeat included.
    const flush = () => { void flushDocs(); void store.autosaveIfDirty(); };
    // Writing the round back to its OWN file keeps the two copies from ever
    // drifting apart - the drift is what let a stale file overwrite newer work.
    // It runs on a slower cadence than the app-data autosave because the file can
    // live in a synced Dropbox folder and is far heavier to write; but it must
    // also run on blur/hide/close, which is exactly when work would otherwise be
    // stranded in app data alone.
    const flushFile = () => { void autosaveToFile(store.round); };
    const flushAll = () => { flush(); flushFile(); };
    const heartbeat = setInterval(flush, 5000);
    const fileBeat = setInterval(flushFile, 30000);
    const onVisibility = () => { if (document.visibilityState === "hidden") flushAll(); };
    window.addEventListener("blur", flushAll);
    window.addEventListener("pagehide", flushAll);
    window.addEventListener("beforeunload", flushAll);
    document.addEventListener("visibilitychange", onVisibility);
    // Web build: the saves flushAll just started run in the background, and a
    // closing tab can cut them off. If one hasn't committed yet, ask the
    // browser's "Leave site?" question, which buys the write the time it needs.
    // Registered AFTER flushAll so the flush has already been asked for.
    const onBeforeUnloadWeb = (e: BeforeUnloadEvent) => {
      // Also while a change hasn't reached the cloud yet: a school computer
      // may wipe this browser the moment the tab is gone.
      if (isWeb() && (idbBusy() || cloud.busy())) {
        void cloud.flush();
        e.preventDefault();
      }
    };
    window.addEventListener("beforeunload", onBeforeUnloadWeb);
    if (isWeb()) {
      void requestPersistentStorage();
      // Records outside connections for Settings -> Library's privacy check.
      startNetWatch();
      // Grammarly, LanguageTool, password managers etc. stay out of the text.
      startNoExtensions();
    }
    // Settings "Replay the guided tour" fires this from anywhere.
    const onReplayTour = () => startTour();
    window.addEventListener("nimbus:start-tour", onReplayTour);
    return () => {
      clearInterval(heartbeat);
      clearInterval(fileBeat);
      window.removeEventListener("blur", flushAll);
      window.removeEventListener("pagehide", flushAll);
      window.removeEventListener("beforeunload", flushAll);
      window.removeEventListener("beforeunload", onBeforeUnloadWeb);
      document.removeEventListener("visibilitychange", onVisibility);
      window.removeEventListener("nimbus:start-tour", onReplayTour);
    };
  }

  // When the first-run setup is finished: record the running version so a
  // brand-new user gets the tour, not a changelog, then drop them right into it.
  function onSetupDone() {
    showSetup = false;
    settings.lastSeenVersion = APP_VERSION;
    settings.save();
    if (!settings.tourOffered) void startTour();
  }

  async function installUpdate() {
    if (!pendingUpdate) return;
    updateState = "downloading";
    try {
      await pendingUpdate.install((pct) => { updatePct = pct; });
      updateState = "done";
    } catch {
      updateState = "idle";
    }
  }

  async function openFileIntoApp(path: string) {
    const round = await openPath(path);
    if (round) {
      store.loadRound(round);
      view = "flow";
    }
  }

  async function setupFileOpen() {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const { invoke } = await import("@tauri-apps/api/core");
    // A file the app was launched with (double-clicked in Finder/Explorer).
    const pending = await invoke<string | null>("take_pending_file");
    if (pending) await openFileIntoApp(pending);
    // A file opened while the app is already running.
    const { listen } = await import("@tauri-apps/api/event");
    await listen<string>("open-file", (e) => {
      if (e.payload) void openFileIntoApp(e.payload);
    });
  }

  async function onGlobalKey(e: KeyboardEvent) {
    // ⌘S / Ctrl+S - save the open flow to its file (prompts if none yet).
    if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === "s" && !e.shiftKey) {
      if (store.round) {
        e.preventDefault();
        try {
          const ok = await saveToFile(store.round);
          if (ok) flashToast("Saved ✓");
        } catch (err) {
          flashToast("Save failed: " + (err instanceof Error ? err.message : err));
        }
      }
    }
  }

  // Reset file dirty-tracking whenever the open round changes.
  let lastRoundId = "";
  $effect(() => {
    const id = store.round?.id ?? "";
    if (id !== lastRoundId) {
      lastRoundId = id;
      markOpened(store.round);
    }
  });

  async function setupCloseGuard() {
    if (!("__TAURI_INTERNALS__" in window)) return;
    const { getCurrentWindow } = await import("@tauri-apps/api/window");
    const win = getCurrentWindow();
    await win.onCloseRequested((event) => {
      if (closing) return;
      // Always take control of the close, then either prompt or quit the
      // process ourselves - don't rely on Tauri's default close (unreliable
      // here). Only prompt for a flow linked to a file with unsaved changes.
      let shouldPrompt = false;
      try {
        shouldPrompt =
          inFlowView && !!store.round?.filePath && isDirty(store.round);
      } catch {
        shouldPrompt = false;
      }
      event.preventDefault();
      if (shouldPrompt) {
        closePrompt = true;
      } else {
        void forceClose();
      }
    });
  }

  async function forceClose() {
    closing = true;
    closePrompt = false;
    if (!("__TAURI_INTERNALS__" in window)) return;
    // Flush the round AND the docked speech doc to disk, then quit the process
    // directly. force_quit fires no pagehide, so this is the doc's only chance -
    // and both writes are awaited so the exit can't outrun the IPC.
    try {
      await flushDocs();
    } catch {
      /* doc save failed; quitting anyway */
    }
    try {
      await store.saveNow();
    } catch {
      /* app-data save failed; quitting anyway */
    }
    // Saves now run off the main thread (ipc.ts): let any still queued - a
    // settings or doc write that nobody awaited - land before the process goes.
    try {
      const { ioIdle } = await import("$lib/model/ipc");
      await ioIdle();
    } catch {
      /* quitting anyway */
    }
    // Try several ways to actually exit - whichever the platform honors.
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      await invoke("force_quit");
    } catch {
      /* fall through */
    }
    try {
      const { getCurrentWindow } = await import("@tauri-apps/api/window");
      await getCurrentWindow().destroy();
    } catch {
      /* nothing more we can do */
    }
  }

  async function onSave() {
    if (!store.round) return forceClose();
    try {
      if (await saveToFile(store.round)) forceClose();
      else closeError = "Couldn't save (no location chosen). Try Save As, or Don't Save.";
    } catch (err) {
      closeError = "Save failed: " + (err instanceof Error ? err.message : err);
    }
  }
  async function onSaveAs() {
    if (!store.round) return forceClose();
    try {
      if (await saveAs(store.round)) forceClose();
      else closeError = "Save cancelled.";
    } catch (err) {
      closeError = "Save failed: " + (err instanceof Error ? err.message : err);
    }
  }
</script>

<svelte:window onkeydown={onGlobalKey} />

{#if isDocWindow}
  <!-- The pop-out doc window is a child of an already-signed-in main window.
       Gating it again would strand the editor behind a second login. -->
  <SpeechDocWindow />
{:else if isTimerWindow}
  <!-- The pop-out timer, like the doc window, is a child of the signed-in main
       window: no second login, nothing but the timer. -->
  <Timer
    popout
    initial={timerStart}
    onclose={(s) => void dockTimer(s, false)}
    ondock={(s) => void dockTimer(s, true)}
  />
{:else if versionBlock}
  <LoginGate block={versionBlock} />
{:else if !auth.signedIn}
  <!-- Blank rather than the login form until the on-disk session has been
       checked: the localStorage mirror can be wiped while the disk copy is
       fine, and flashing "sign in" at somebody who is signed in looks broken. -->
  {#if authChecked}
    <LoginGate />
  {/if}
{:else if cloudGate}
  <div class="cloud-gate">
    <p>☁ Getting your flows from the cloud…</p>
  </div>
{:else if view === "flow" && store.round}
  <FlowView onexit={() => (view = "dashboard")} />
{:else}
  <Dashboard onopen={() => (view = "flow")} />
{/if}

<!-- First-run setup: gated behind the sign-in gate, and shown ahead of the
     tour (onSetupDone starts it). -->
{#if showSetup && auth.signedIn && !versionBlock && !isSubWindow}
  <Setup onclose={onSetupDone} />
{/if}

<!-- Gated: an overlay once rendered straight over the sign-in screen. Nothing
     that overlays the app should be reachable before the user is through. -->
{#if showTourPrompt && !showSetup && auth.signedIn && !versionBlock && !isSubWindow}
  <TourPrompt onstart={() => void startTour()} onlater={skipTourPrompt} />
{/if}

{#if showTour && !isSubWindow}
  <GuidedTour onclose={endTour} />
{/if}

{#if showWhatsNew && !showTourPrompt && !showTour && auth.signedIn && !versionBlock && !isSubWindow}
  <WhatsNew onclose={() => (showWhatsNew = false)} />
{/if}

{#if closePrompt}
  <div class="close-backdrop" role="presentation">
    <div class="close-card" role="dialog" aria-modal="true">
      <h2>Save this flow before closing?</h2>
      <p>“{store.round?.name}” has changes that aren't saved to a file yet.</p>
      <div class="close-actions">
        <button class="primary" onclick={onSave}>Save</button>
        <button onclick={onSaveAs}>Save As…</button>
        <button class="danger" onclick={forceClose}>Don't Save</button>
        <button class="ghost" onclick={() => { closePrompt = false; closeError = ''; }}>Cancel</button>
      </div>
      {#if closeError}
        <p class="close-err">{closeError}</p>
      {/if}
      <p class="note">Your work is always auto-kept in Nimbus either way - this saves a copy to your computer.</p>
    </div>
  </div>
{/if}

{#if toast}
  <div class="toast">{toast}</div>
{/if}

<!-- App-wide hover tooltips: reads the native `title` on any control and shows
     a styled bubble instead of the slow OS one. Not in the pop-out doc window,
     which is its own render path. -->
{#if !isSubWindow}
  <Tooltip />
{/if}

{#if pendingUpdate}
  <!-- An update flagged important (see `important` in model/whatsnew.ts) gets a
       louder banner with the reason, and "Later" instead of ✕. Either way it
       comes back on the next launch until it's installed. -->
  <div class="update-banner" class:important={!!pendingUpdate.important}>
    {#if updateState === "idle" && pendingUpdate.important}
      <span class="update-text">
        <strong>Important update: Nimbus {pendingUpdate.version}</strong>
        <span class="update-why">{pendingUpdate.important}</span>
      </span>
      <button class="install" onclick={installUpdate}>Install now</button>
      <button class="dismiss" onclick={() => (pendingUpdate = null)}>Later</button>
    {:else if updateState === "idle"}
      <span>Nimbus {pendingUpdate.version} is available</span>
      <button onclick={installUpdate}>Install</button>
      <button class="dismiss" onclick={() => (pendingUpdate = null)}>✕</button>
    {:else if updateState === "downloading"}
      <span>Downloading… {updatePct}%</span>
    {:else}
      <span>Update installed - restart Nimbus to apply</span>
      <button onclick={() => pendingUpdate?.relaunch()}>Restart now</button>
      <button class="dismiss" onclick={() => (pendingUpdate = null)}>Later</button>
    {/if}
  </div>
{/if}

<style>
  .cloud-gate {
    position: fixed;
    inset: 0;
    display: flex;
    align-items: center;
    justify-content: center;
    color: var(--text-dim);
    font-size: 15px;
  }
  .update-banner {
    position: fixed;
    top: 10px;
    left: 50%;
    transform: translateX(-50%);
    background: var(--accent);
    color: #fff;
    border-radius: 8px;
    padding: 7px 14px;
    font-size: 13px;
    z-index: 70;
    display: flex;
    align-items: center;
    gap: 10px;
    box-shadow: 0 4px 16px rgba(0, 0, 0, 0.3);
    white-space: nowrap;
  }
  .update-banner button {
    background: rgba(255, 255, 255, 0.25);
    border: 1px solid rgba(255, 255, 255, 0.4);
    color: #fff;
    border-radius: 5px;
    padding: 3px 10px;
    font-size: 12px;
    font-weight: 600;
    cursor: pointer;
  }
  .update-banner button:hover {
    background: rgba(255, 255, 255, 0.38);
  }
  .update-banner .dismiss {
    background: none;
    border: none;
    opacity: 0.7;
    font-size: 14px;
    padding: 2px 4px;
  }
  /* Important: amber, bigger, two lines, and it may wrap in a narrow window
     rather than clip the reason. */
  .update-banner.important {
    background: #b45309;
    border: 2px solid #fbbf24;
    padding: 10px 16px;
    font-size: 14px;
    gap: 14px;
    white-space: normal;
    max-width: min(620px, calc(100vw - 24px));
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.45);
  }
  .update-text {
    display: flex;
    flex-direction: column;
    gap: 2px;
    min-width: 0;
  }
  .update-why {
    font-size: 12.5px;
    opacity: 0.95;
  }
  .update-banner.important .install {
    background: #fff;
    color: #92400e;
    border-color: #fff;
    font-size: 13px;
    padding: 5px 14px;
    white-space: nowrap;
  }
  .update-banner.important .install:hover {
    background: #fef3c7;
  }
  .update-banner.important .dismiss {
    font-size: 12px;
    white-space: nowrap;
  }
  .toast {
    position: fixed;
    bottom: 18px;
    left: 50%;
    transform: translateX(-50%);
    background: var(--panel);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 8px;
    padding: 8px 16px;
    font-size: 13px;
    z-index: 70;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.3);
  }
  .close-err {
    color: var(--mark-dropped) !important;
    font-size: 12px !important;
    margin: 10px 0 0 !important;
  }
  .close-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.5);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 60;
  }
  .close-card {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 12px;
    padding: 22px 26px;
    max-width: 420px;
    max-height: 90vh;
    overflow-y: auto;
  }
  .close-card h2 {
    margin: 0 0 6px;
    font-size: 16px;
  }
  .close-card p {
    margin: 0 0 16px;
    font-size: 13px;
    color: var(--text-dim);
  }
  .close-actions {
    display: flex;
    gap: 8px;
    flex-wrap: wrap;
  }
  .close-actions button {
    background: var(--panel);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 7px;
    padding: 7px 14px;
    font-size: 13px;
    cursor: pointer;
  }
  .close-actions .primary {
    background: var(--accent);
    border-color: var(--accent);
    color: #fff;
    font-weight: 600;
  }
  .close-actions .danger {
    color: var(--mark-dropped);
    border-color: var(--mark-dropped);
  }
  .close-actions .ghost {
    color: var(--text-dim);
  }
  .note {
    margin: 14px 0 0 !important;
    font-size: 11px !important;
  }
</style>
