<script lang="ts">
  import { keyIsForDoc } from "$lib/util/keyOwner";
  import { store } from "../model/round.svelte";
  import { settings } from "../model/settings.svelte";
  import { isOtherLane, sheetAccent } from "../model/types";
  import { matchesAny, combosLabel } from "../model/keymap";
  import Grid from "./Grid.svelte";
  import CxGrid from "./CxGrid.svelte";
  import Icon from "./Icon.svelte";
  import Ribbon from "./Ribbon.svelte";
  import RibbonClassic from "./RibbonClassic.svelte";
  import RoundHome from "./RoundHome.svelte";
  import RfdPanel from "./RfdPanel.svelte";
  import SpreadView from "./SpreadView.svelte";
  import SettingsPanel from "./SettingsPanel.svelte";
  import DocSearch from "$lib/search/DocSearch.svelte";
  import StarredStrip from "./StarredStrip.svelte";
  import SpeechDoc from "$lib/doc/SpeechDoc.svelte";
  import { docBridge } from "$lib/doc/docBridge.svelte";
  import { docsStore, setDocFlush } from "$lib/doc/docs.svelte";
  import { docShare, type Offer } from "$lib/doc/share/hub.svelte";
  import ShareButton from "$lib/doc/share/ShareButton.svelte";
  import { flushSync, tick, untrack } from "svelte";
  import type { DocNode } from "$lib/docx/parse";
  import type { Cell, Sheet } from "../model/types";
  import { pinchZoom } from "$lib/util/pinch";
  import Manual from "./Manual.svelte";
  import HowDoI from "./HowDoI.svelte";
  import type { HowRun } from "./howdoi";
  import QuickCardsPanel from "./QuickCardsPanel.svelte";
  import Timer from "./Timer.svelte";
  import { timerPop, type TimerState } from "./timerWindow.svelte";
  import ArgBank from "./ArgBank.svelte";
  import PartnerPanel from "./PartnerPanel.svelte";
  import SmartTray from "$lib/smart/SmartTray.svelte";
  import { session } from "$lib/model/session.svelte";
  import { sendOpsToCardMirror } from "$lib/doc/cmClipboard";
  import { cardmirror, editorFor } from "$lib/doc/cardmirror.svelte";
  import { answerNumbers, cellFilled, parseNo, spanHeading, type Span } from "$lib/model/lineup.svelte";
  import { cmItemsToLines } from "$lib/model/flowLines";
  import { formatOf, pageNames } from "$lib/model/turns";
  import { track, feature } from "$lib/telemetry/telemetry";
  import { mark } from "$lib/model/activity";
  import { renameFileToMatchTitle } from "$lib/model/filedoc.svelte";

  let { onexit }: { onexit: () => void } = $props();

  /**
   * The manage panel: what used to be the round's "Home" tab (pages, RFD,
   * import, save) as a pane on the LEFT of the flow, a third of its width, so
   * the page you're on stays in view. Opens by itself on a flow with no pages
   * yet (the tour's practice round has its page, so it starts closed).
   */
  let manageOpen = $state(!(store.round?.sheets.length));
  let showHelp = $state(false);
  let showManual = $state(false);
  let showQuickCards = $state(false);
  // Spread view: several sheets visible at once, stacked or side-by-side.
  let spreadMode = $state<"off" | "vertical" | "horizontal">("off");
  let lastSpread = $state<"vertical" | "horizontal">("vertical");
  let hiddenInSpread = $state<string[]>([]);
  const spread = $derived(spreadMode !== "off");
  // Tab drag & drop reordering (Excel-style: grab a tab, slide it into place)
  let draggingTab = $state<string | null>(null);
  let dragOverIdx = $state<number | null>(null);
  let dragBefore = $state(true);

  /**
   * The whole strip is the drop zone: wherever the pointer is, snap to the
   * nearest slot between tabs (including past either end).
   */
  function trackDrag(e: DragEvent) {
    e.preventDefault();
    const strip = e.currentTarget as HTMLElement;
    const tabs = [...strip.querySelectorAll<HTMLElement>("[data-tabidx]")];
    dragOverIdx = tabs.length - 1;
    dragBefore = false;
    for (const t of tabs) {
      const rect = t.getBoundingClientRect();
      if (e.clientX < rect.left + rect.width / 2) {
        dragOverIdx = Number(t.dataset.tabidx);
        dragBefore = true;
        break;
      }
    }
  }

  function dropTab(e: DragEvent) {
    e.preventDefault();
    if (draggingTab && round && dragOverIdx !== null) {
      const from = round.sheets.findIndex((s) => s.id === draggingTab);
      let to = dragBefore ? dragOverIdx : dragOverIdx + 1;
      // Dropped just after the CX tab: after the whole group, not between two
      // of its (hidden) speech pages.
      if (groupCx && !dragBefore && round.sheets[dragOverIdx]?.kind === "cx") {
        to = Math.max(...round.sheets.flatMap((s, i) => (s.kind === "cx" ? [i] : []))) + 1;
      }
      if (groupCx && round.sheets[from]?.kind === "cx") {
        // The CX tab carries every speech's CX page with it.
        moveCxGroup(to);
      } else {
        if (from >= 0 && from < to) to--;
        store.reorderSheet(draggingTab, to);
      }
    }
    draggingTab = null;
    dragOverIdx = null;
  }
  let showSettings = $state(false);
  /** The floating timer. Deliberately NOT modal and not tied to a sheet - it
   *  stays up across sheet/flow switches for the length of the round. */
  let showTimer = $state(false);
  /** A timer coming back from the pop-out window, carried on exactly. */
  let timerHandoff = $state<TimerState | null>(null);

  async function popOutTimer(state: TimerState) {
    // The in-app timer only closes once the window really exists - if it
    // can't be made, the timer stays here and nothing is lost.
    if (await timerPop.popOut(state)) {
      showTimer = false;
      feature("popout_timer");
    }
  }

  // The pop-out docked or closed: take the timer back.
  $effect(() => {
    const d = timerPop.docked;
    if (!d) return;
    timerPop.docked = null;
    timerHandoff = d.state;
    showTimer = d.show;
  });
  /** The argument-bank manager (edit what ⌘J draws from). */
  let showBank = $state(false);
  /**
   * Opens straight onto the partner panel when you START a new partner flow
   * (Aff or Neg picked on the home screen): starting or joining a session is the
   * first thing to do in one. Only for a brand-new flow - `store.untouched` is
   * true from "Start flowing" until the first edit - so reopening a flow you
   * already made goes straight to it. Close the panel and carry on as usual.
   */
  /** The RFD panel on the right of the flow (RoundHome's "Add RFD", or the
   *  toolbar's RFD button). */
  let showRfd = $state(false);
  /** Open the RFD panel. From the round home, also step onto the first page so
   *  the flow is in view while the decision is typed. */
  function openRfd() {
    showRfd = true;
    feature("rfd_panel");
    if (!store.activeSheet && round?.sheets.length) openSheet(round.sheets[0].id);
  }
  /**
   * The name box's text while it is being named. A brand-new flow starts with
   * it EMPTY (placeholder "Name this flow…") and focused, so the cursor is
   * blinking in it before anything is typed; the round keeps its default name
   * until something is. Null = just show the round's name.
   */
  let nameDraft = $state<string | null>(store.untouched ? "" : null);
  let nameEl = $state<HTMLInputElement | null>(null);
  let nameFocused = false;
  $effect(() => {
    // Once, on a new flow: put the cursor in the name box. Not over the
    // partner panel, which opens first on a new partner flow.
    if (!nameFocused && nameEl && nameDraft === "" && !showPartner) {
      nameFocused = true;
      nameEl.focus();
    }
  });
  function onNameInput(v: string) {
    nameDraft = v;
    // An emptied box keeps the old name rather than saving a blank one.
    if (v.trim()) store.mutate((r) => { r.name = v; }, { coalesceText: true });
  }
  function onNameBlur() {
    nameDraft = null;
    void renameFileToMatchTitle(store.round);
    // The box only claims its wide minimum while you type in it. A long name
    // keeps the box the same width, so no resize fires - re-fit by hand.
    scheduleTopFit();
  }

  let showPartner = $state(
    (store.round?.mySide === "aff" || store.round?.mySide === "neg") &&
      store.untouched &&
      !session.active,
  );
  /**
   * The partner button has THREE states, not two.
   *
   * `session.active` is "a session exists", `status` is "the relay is
   * answering", `peerOnline` is "they are actually there" - and all three can
   * disagree. Only the combination is trustworthy, so it is computed once here
   * rather than re-derived at each use.
   *
   * ⚠ Not `{@const}` in the markup: Svelte only allows those as the immediate
   * child of a block, never of a plain element.
   */
  const partnerOk = $derived(session.status === "connected" && session.peerOnline);
  /** A flow made for partner lanes (Aff/Neg side picked on the home screen),
   *  as opposed to one flowed solo. */
  const isPartnerFlow = $derived(
    store.round?.mySide === "aff" || store.round?.mySide === "neg",
  );
  /**
   * The button's colour. Green: live and healthy. Amber, blinking: live but
   * lagging (reconnecting, edits queued, partner quiet). Red: a partner flow
   * that is not connected - no session yet, still waiting/joining, or the
   * partner is gone. Neutral only for a solo flow with no session.
   */
  // "asleep" (1.7.7): their Nimbus went into the background and dropped off.
  // Grey like "away", but it never claims they're connected - see peerAsleep.
  const partnerState = $derived<"ok" | "lag" | "away" | "asleep" | "down" | "none">(
    session.lagging
      ? "lag"
      : session.peerAway
        ? "away"
        : session.peerAsleep
          ? "asleep"
        : partnerOk
        ? "ok"
        : session.active || isPartnerFlow
          ? "down"
          : "none",
  );
  /** Just the local part of the partner's email - a top-bar tab has no room
   *  for "reian@nimbusdebate.com's". */
  const peerFirstName = $derived.by(() => {
    const raw = (session.peerEmail || "Partner").split("@")[0].split(/[._]/)[0];
    return raw ? raw.charAt(0).toUpperCase() + raw.slice(1) : "Partner";
  });
  /** Transient confirmation for a CardMirror send - the card lands in another
   *  app's window, so without this there's no on-screen sign anything happened. */
  let sendFlash = $state("");
  let sendFlashTimer: ReturnType<typeof setTimeout> | null = null;
  // the editor Send to points at (CardMirror or Falcon), null for the built-in doc
  const sendEditor = $derived(editorFor(settings.docTarget));
  function flashSend(msg: string) {
    sendFlash = msg;
    if (sendFlashTimer) clearTimeout(sendFlashTimer);
    sendFlashTimer = setTimeout(() => (sendFlash = ""), 2200);
  }
  // The timer's presets follow the event of the round you have open (LD's
  // speech times in an LD round). Saved here, in the MAIN window, so a
  // popped-out timer picks it up when it opens - the pop-out never saves.
  $effect(() => {
    if (!store.round) return;
    const f = formatOf(store.round.template);
    if (untrack(() => settings.timerFormat) === f) return;
    settings.timerFormat = f;
    settings.save();
  });

  // For the freeze log: changing pages draws a whole page at once.
  // (The first page of a flow just opened is "opening_flow", set in loadRound.)
  let pageSeen = "";
  $effect.pre(() => {
    const round = store.round?.id ?? "";
    const page = round + "|" + (store.activeSheetId ?? "");
    if (pageSeen.startsWith(round + "|") && page !== pageSeen) mark("switching_page");
    pageSeen = page;
  });

  // Anonymous usage counts: a flow was opened (format + solo/partner only) and,
  // when it's left, roughly how long for. Nothing about the flow itself.
  $effect(() => {
    const id = store.round?.id;
    if (!id) return;
    const format = untrack(() => formatOf(store.round?.template));
    const mode = untrack(() => (isPartnerFlow || session.active ? "partner" : "solo"));
    const opened = Date.now();
    track("flow_open", { format, mode });
    return () => {
      const m = (Date.now() - opened) / 60_000;
      const length = m < 15 ? "<15m" : m < 45 ? "15-45m" : m < 90 ? "45-90m" : m < 180 ? "90-180m" : "180m+";
      track("flow_close", { format, length });
    };
  });

  /** Manual section to open at, when "How do I…?" sends you to it. */
  let manualStart = $state<string | undefined>(undefined);

  /**
   * "Do it" from How do I…?: the same functions the buttons and shortcuts call,
   * then a tip with the shortcut so next time it's one keypress. Opens things
   * only - nothing here touches a cell, so cell key routing is never involved.
   */
  function runHowTo(run: HowRun, keyLabel: string) {
    showHelp = false;
    switch (run) {
      case "doc": if (!docOpen) toggleDocPane(); break;
      case "spread": if (spreadMode === "off") setSpread(lastSpread); break;
      case "timer": if (timerPop.open) void timerPop.focus(); else showTimer = true; break;
      case "search": showDocSearch = true; break;
      case "home": manageOpen = true; break;
      case "newSheet": openNewSheet(); break;
      case "settings": showSettings = true; break;
      case "partner": showPartner = true; break;
      case "quick": showQuickCards = true; break;
      case "bank": showBank = true; break;
      case "tour": window.dispatchEvent(new Event("nimbus:start-tour")); return;
    }
    if (keyLabel && keyLabel !== "-") flashSend(`Tip: next time press ${keyLabel}`);
  }

  let showDocSearch = $state(false);
  // ---- top bar fit: give up ONE thing at a time, measured ------------------
  // Step 1 closes the gaps and drops the small "Send to" caption, step 2 drops
  // the format / tournament, then the button names go one by one in the order
  // below, and only if even the bare icons don't fit does the bar wrap.
  // ⚠ Never drop the names all at once: the bar was once all-words or all-icons,
  // so being 20px short on a 1280px screen cost every name and left half the
  // bar empty (Adam, Dec 2026). Least useful name first - a gear or a clock
  // reads without its word; "Partner · not connected" is the last to go.
  const LABEL_ORDER = ["settings", "help", "timer", "manual", "quick", "bank", "rfd", "doc", "partner"] as const;
  const FIRST_LABEL_STEP = 3;
  const WRAP_STEP = FIRST_LABEL_STEP + LABEL_ORDER.length;
  let topbarEl = $state<HTMLDivElement | null>(null);
  let topStep = $state(0);
  const noLabel = (b: (typeof LABEL_ORDER)[number]) =>
    topStep >= FIRST_LABEL_STEP + LABEL_ORDER.indexOf(b);
  /** Synchronous, always from the top: each step is applied and measured before
   *  anything paints, so there is no flicker and nothing remembered to go stale. */
  function fitTopbar() {
    const el = topbarEl;
    if (!el || !el.clientWidth) return;
    for (let n = 0; n <= WRAP_STEP; n++) {
      flushSync(() => (topStep = n));
      if (el.scrollWidth > el.clientWidth + 1) continue;
      // The format / tournament may be shortened, but not to a useless "P…".
      const meta = el.querySelector<HTMLElement>(".meta");
      if (meta?.clientWidth && meta.clientWidth < Math.min(meta.scrollWidth, 90)) continue;
      return;
    }
  }
  // A timer, not requestAnimationFrame: rAF is paused while the window isn't
  // drawing, and the bar must still be right the moment it is.
  let topFitTimer: ReturnType<typeof setTimeout> | undefined;
  function scheduleTopFit() {
    clearTimeout(topFitTimer);
    topFitTimer = setTimeout(fitTopbar, 0);
  }
  $effect(() => {
    const el = topbarEl;
    if (!el) return;
    // The bar itself (window / doc pane resizes) and every button in it (a
    // label that changes, e.g. "Partner · not connected").
    const ro = new ResizeObserver(scheduleTopFit);
    const watch = () => { ro.disconnect(); ro.observe(el); for (const c of el.children) ro.observe(c); };
    watch();
    const mo = new MutationObserver(() => { watch(); scheduleTopFit(); });
    mo.observe(el, { childList: true });
    void document.fonts?.ready.then(scheduleTopFit);
    return () => { clearTimeout(topFitTimer); ro.disconnect(); mo.disconnect(); };
  });

  let docOpen = $state(false);
  // Docked width is user-resizable and remembered across sessions. Can go
  // narrow (240px) so the doc doesn't crowd the flow.
  const DOC_MIN_W = 240;
  function loadDocWidth(): number {
    const saved = Number(localStorage.getItem("flow.docWidth"));
    return saved >= DOC_MIN_W ? saved : 380;
  }
  let docWidth = $state(loadDocWidth());
  let docExpanded = $state(false);
  interface DocAPI {
    appendCard(h: string, c: string): void;
    appendBlocks(l: string[]): void;
    insertAtCursor(h: string, c: string): void;
    appendNode(n: unknown): void;
    getDocJSON(): unknown;
    getDocSave(): unknown;
    getDoc(): import("prosemirror-model").Node | null;
    removeByText(t: string): void;
    appendCMNodes(nodes: unknown[]): void;
    reorderByFlow(order: Record<string, number>): void;
    toggleBold(): void;
    toggleItalic(): void;
    setDocColor(hex: string | null): void;
    bumpDocFontSize(delta: number): void;
    insertCMAtCursor(nodes: unknown[]): void;
    insertCMAtCachedCursor(id: string, nodes: unknown[]): unknown | null;
    insertCMIntoStored(id: string, content: unknown, nodes: unknown[]): unknown | null;
    insertNodeAtCursor(node: unknown): void;
    invalidateCache(id: string): void;
  }
  let docRef = $state<DocAPI | null>(null);
  let resizingDoc = $state(false);

  // ── multiple speech docs (tabs) ──────────────────────────────────
  let docsReady = $state(false);
  // initialDoc for the active instance. Raw: wrapping an 18 MB doc in deep reactive
  // state made every read of it go through a proxy (~2.5 s extra to open a 2AC).
  let activeContent = $state.raw<unknown>(null);
  let docKey = $state(0); // bumped to remount the editor for a new/switched doc
  let renamingDocId = $state<string | null>(null);
  let docStatus = $state("");

  // Bring up the docs library the first time the doc opens - and reload it when
  // the open flow changes, so each flow keeps its OWN set of docs (a new flow
  // starts clean, never inheriting the previous flow's docs).
  let docsRoundId = $state<string | null>(null);
  $effect(() => {
    const rid = store.round?.id ?? null;
    if (docOpen && rid && (!docsReady || docsRoundId !== rid)) void initDocs(rid);
  });
  async function initDocs(roundId: string) {
    await docsStore.loadForRound(roundId);
    docsRoundId = roundId;
    activeContent = await docsStore.loadContent(docsStore.activeId);
    docsReady = true;
  }

  // Debounced doc-content save - the editor's onchange fires per keystroke, but
  // writing the (possibly image-heavy) doc to disk every stroke is wasteful.
  let docSaveTimer: ReturnType<typeof setTimeout> | null = null;
  /** Edits exist that the blob doesn't have yet. Lets the flush hooks below be
   *  free when nothing changed, instead of re-serializing a multi-MB doc. */
  let docDirty = false;
  // The editor signals a change per keystroke, but we only serialize the
  // (possibly multi-MB) doc ONCE when the debounce fires - serializing on every
  // stroke is what made large docs laggy.
  function onDocChange() {
    const id = docsStore.activeId;
    docDirty = true;
    if (docSaveTimer) clearTimeout(docSaveTimer);
    docSaveTimer = setTimeout(() => {
      // The editor has moved on to another doc: its content is not this id's.
      // (Every swap saves the old doc itself, right before it happens.)
      if (docsStore.activeId !== id) return;
      const json = docRef?.getDocSave();
      // NEVER overwrite a doc with an empty editor snapshot. During a tab
      // close the editor remounts and getDocJSON() briefly returns null; a
      // save landing in that window was wiping docs to blank.
      if (json != null) {
        docDirty = false;
        const t0 = performance.now();
        void docsStore.saveContent(id, json);
        docSaveCost = performance.now() - t0;
      }
    }, Math.min(2500, 350 + docSaveCost * 10));
  }
  /** How long the last save held the window up. An 18 MB doc takes ~150 ms, so a
   *  big one waits for a longer pause in typing (the 5 s autosave still runs). */
  let docSaveCost = 0;

  /** Persist the doc currently in the editor to its blob (flush any pending).
   *  Resolves once the write has landed, so a shutdown can await it. */
  function saveCurrentDoc(): Promise<void> {
    if (docSaveTimer) { clearTimeout(docSaveTimer); docSaveTimer = null; }
    if (!docDirty || !docsStore.activeId || !docRef) return Promise.resolve();
    const json = docRef.getDocSave();
    if (json == null) return Promise.resolve();
    docDirty = false;
    return docsStore.saveContent(docsStore.activeId, json);
  }

  // The docked editor is the one surface nothing else backs up: the round has an
  // autosave heartbeat, and a popped-out doc window flushes itself on pagehide,
  // but this one only ever reached its blob through the 350ms debounce above -
  // which RESTARTS on every keystroke, so steady typing never flushed at all.
  // Hand the flush to the app-level autosave (heartbeat + blur/hide/close), which
  // is also the only path that runs on quit: closing Nimbus force-quits the
  // process and fires no pagehide.
  $effect(() => {
    setDocFlush(saveCurrentDoc);
    return () => setDocFlush(null);
  });

  /**
   * Open the doc pane and wait until its editor actually exists.
   *
   * Two things went wrong without this:
   *
   * 1. The editor is UNMOUNTED while the pane is closed and rebuilt from
   *    `activeContent` when it reopens - but `activeContent` was only refreshed
   *    when the doc's identity changed. Reopening therefore rebuilt the editor
   *    from a snapshot taken when the pane first opened, silently reverting
   *    everything typed since; the next keystroke then saved that revert back
   *    over the good content. Re-read the blob (the authority - sends can append
   *    to it directly too) before mounting.
   * 2. Setting `docOpen` only SCHEDULES the mount, so callers that immediately
   *    reached for `docRef` - a ` send, a Doc Search insert - found it null and
   *    silently did nothing whenever the pane had been closed.
   */
  async function ensureDocOpen(): Promise<void> {
    if (!docOpen) {
      if (docsReady) {
        const id = docsStore.activeId;
        const content = await docsStore.loadContent(id);
        if (docsStore.activeId === id) { activeContent = content; docKey++; }
      }
      docOpen = true;
    }
    if (docRef) return;
    await tick();
    // First-ever open mounts behind `docsReady`, which is filled in async.
    for (let i = 0; i < 60 && !docRef; i++) {
      await new Promise((r) => setTimeout(r, 16));
    }
  }

  /** Show/hide the doc pane. Closing it destroys the editor, so flush first -
   *  otherwise the pending debounce fired against a null `docRef` and dropped
   *  whatever had just been typed. */
  function toggleDocPane() {
    if (docOpen) {
      void saveCurrentDoc();
      docOpen = false;
    } else {
      void ensureDocOpen();
    }
  }

  async function switchDoc(id: string) {
    if (id === docsStore.activeId) return;
    saveCurrentDoc();
    const content = await docsStore.loadContent(id);
    saveCurrentDoc(); // anything typed while that loaded
    activeContent = content;
    docsStore.setActive(id);
    // No docKey bump: the editor keeps mounted and swaps to this doc's state via
    // the docId prop, so each doc's undo history survives a tab switch.
  }

  function newDoc() {
    saveCurrentDoc();
    activeContent = null;
    const id = docsStore.newDoc("Untitled");
    renamingDocId = id; // drop straight into rename so it's not left "Untitled"
    // No docKey bump: the new doc gets a fresh state via its docId, and the
    // other docs keep their in-editor undo history.
  }

  // ── a doc shared with your partner (doc/share) ───────────────────
  docShare.start();

  /** Open the doc your partner is sharing: into the Speech tab if that's still
   *  empty, else a tab of its own. */
  async function acceptDoc(o: Offer) {
    await ensureDocOpen();
    let id = docsStore.speechDocId ?? "";
    const d = docsStore.docs.find((x) => x.id === id);
    const blank = (j: unknown) => !/"(text|src)":"/.test(JSON.stringify(j ?? null));
    const empty = !!d && !d.share && !docBridge.isPoppedOut(id) &&
      blank(id === docsStore.activeId && docRef ? docRef.getDocJSON() : await docsStore.loadContent(id));
    if (empty) {
      await switchDoc(id);
      docsStore.rename(id, o.name);
    } else {
      saveCurrentDoc();
      activeContent = null;
      id = docsStore.newDoc(o.name);
    }
    docShare.accept(o, id);
  }

  async function closeDoc(id: string) {
    docShare.stop(id, true);
    if (docBridge.isPoppedOut(id)) {
      await docBridge.dock(id); // close its window
      docRef?.invalidateCache(id); // that window's edits are newer than our copy
    }
    const name = docsStore.docs.find((d) => d.id === id)?.name ?? "doc";
    const wasActive = id === docsStore.activeId;
    // The next doc's content is loaded BEFORE the id changes: the editor swaps
    // the moment activeId does, and would otherwise show the closed doc's
    // content under the neighbour's id.
    const next = docsStore.nextAfterClose(id);
    const content = wasActive && next ? await docsStore.loadContent(next) : null;
    saveCurrentDoc(); // sync snapshot + cancels the pending save, right before the swap
    if (wasActive) activeContent = content;
    docsStore.close(id);
    flashDocStatus(`Closed ${name}`, { label: "Undo", run: () => void reopenDoc(id) });
  }

  /** Bring a closed doc back, contents and all. */
  async function reopenDoc(id: string) {
    const content = await docsStore.loadContent(id);
    saveCurrentDoc();
    activeContent = content;
    docsStore.reopen(id);
    docStatus = "";
    docStatusAction = null;
  }

  function renameDoc(id: string, name: string) {
    docsStore.rename(id, name);
    renamingDocId = null;
  }

  /** Read a .docx into a NEW doc tab. The file is read in a worker: a 3 MB 2AC
   *  is ~3 s of solid work, which used to freeze the whole window. */
  async function openDocxBytes(fileName: string, buf: ArrayBuffer) {
    const { docxToCMDoc } = await import("$lib/docx/cmExact");
    const content = await docxToCMDoc(buf);
    saveCurrentDoc(); // sync snapshot, right before the swap
    // No docKey bump: the new id swaps the editor over, so the other tabs keep
    // their undo history and their place.
    activeContent = content;
    docsStore.addFromContent(fileName.replace(/\.docx$/i, ""), content);
    docOpen = true;
    docStatus = "";
  }

  /** Open a .docx at `path` into a NEW doc (shared by the button + drag-drop). */
  async function openDocxFromPath(path: string) {
    try {
      docStatus = "Opening…";
      const { invoke } = await import("$lib/model/ipc");
      const bytes = await invoke<number[]>("read_binary_file", { path });
      const name = path.split(/[\\/]/).pop() ?? "Document";
      await openDocxBytes(name, new Uint8Array(bytes).buffer as ArrayBuffer);
    } catch (err) {
      console.error("open docx failed", err);
      docStatus = "Couldn't open that .docx";
      setTimeout(() => (docStatus = ""), 2500);
    }
  }

  async function openDocx() {
    if (!("__TAURI_INTERNALS__" in window)) {
      // Web build: the browser's picker hands over bytes, never a path.
      const { pickFiles } = await import("$lib/web/files");
      const [file] = await pickFiles(".docx");
      if (!file) return;
      try {
        docStatus = "Opening…";
        await openDocxBytes(file.name, await file.arrayBuffer());
      } catch (err) {
        console.error("open docx failed", err);
        docStatus = "Couldn't open that .docx";
        setTimeout(() => (docStatus = ""), 2500);
      }
      return;
    }
    try {
      const { open } = await import("@tauri-apps/plugin-dialog");
      const path = await open({ multiple: false, filters: [{ name: "Word Document", extensions: ["docx"] }] });
      if (!path || typeof path !== "string") return;
      await openDocxFromPath(path);
    } catch (err) {
      console.error("open docx dialog failed", err);
    }
  }

  function startDocResize(e: PointerEvent) {
    resizingDoc = true;
    (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
  }
  function onDocResizeMove(e: PointerEvent) {
    if (!resizingDoc) return;
    const newWidth = window.innerWidth - e.clientX;
    // The popped-out placeholder holds no editor, so it can shrink much smaller
    // than the docked doc (which needs room for the toolbar + page).
    const min = DOC_MIN_W;
    docWidth = Math.min(window.innerWidth * 0.65, Math.max(min, newWidth));
  }
  function stopDocResize() {
    resizingDoc = false;
    localStorage.setItem("flow.docWidth", String(Math.round(docWidth)));
  }

  // A closed doc means the ribbon's text controls belong to the flow again.
  $effect(() => { if (!docOpen) store.activeSurface = "flow"; });

  // "Send to speech": ` / ~ from ANY source doc (a popped-out window) sends its
  // current card to the designated speech doc (★). The MAIN window is the sole
  // router - popped-out windows don't load docsStore, so only here do we know
  // which doc is the target and where it currently lives.
  $effect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let un: (() => void) | undefined;
    (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      un = await listen<unknown>("nimbus:send-to-speech", (e) => {
        const p = e.payload;
        if (Array.isArray(p)) void routeToSpeech(p);
        else {
          const { nodes, atCursor } = p as { nodes: unknown[]; atCursor?: boolean };
          void routeToSpeech(nodes, atCursor);
        }
      });
    })();
    return () => un?.();
  });

  // A popped-out doc saved under a new name: its tab lives here.
  $effect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let un: (() => void) | undefined;
    (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      un = await listen<{ id: string; name: string }>("nimbus:doc-renamed", (e) => {
        docsStore.rename(e.payload.id, e.payload.name);
      });
    })();
    return () => un?.();
  });

  // CardMirror → flow: the Nimbus plugin's "Nimbus: send to flow" (Alt+Z in
  // CardMirror) posts CardMirror's own extractSelection() items to our local
  // flow-app server (flowapp.rs /flow), which hands them here. Each tag /
  // analytic becomes a line; a cite right after a tag adds its author
  // ("[Smith 24]"); pocket/hat/block headings are skipped unless that's all
  // there is. Same landing rules as Alt+Z in our own doc pane.
  $effect(() => {
    if (!("__TAURI_INTERNALS__" in window)) return;
    let un: (() => void) | undefined;
    (async () => {
      const { listen } = await import("@tauri-apps/api/event");
      un = await listen<unknown>("flow-lines", (e) => {
        if (Array.isArray(e.payload)) linesToFlow(cmItemsToLines(e.payload));
      });
    })();
    return () => un?.();
  });

  // Drop a .docx onto the doc pane to open it - no Open dialog. The window has
  // `dragDropEnabled: false`, so OS file drops arrive as ordinary HTML5 drop
  // events (dataTransfer.files) rather than Tauri's drag-drop event.
  let docDragOver = $state(false);
  function onDocDragOver(e: DragEvent) {
    if (!e.dataTransfer?.types?.includes("Files")) return; // internal drag - leave it to the editor
    e.preventDefault();
    docDragOver = true;
  }
  function onDocDragLeave(e: DragEvent) {
    // Ignore leaves into a child element.
    if (e.currentTarget instanceof Node && e.relatedTarget instanceof Node && (e.currentTarget as Node).contains(e.relatedTarget)) return;
    docDragOver = false;
  }
  async function onDocDrop(e: DragEvent) {
    const file = e.dataTransfer?.files?.[0];
    if (!file) return; // not a file - let ProseMirror handle internal drops
    e.preventDefault();
    e.stopPropagation();
    docDragOver = false;
    if (!/\.docx$/i.test(file.name)) {
      docStatus = "Only .docx files";
      setTimeout(() => (docStatus = ""), 2500);
      return;
    }
    try {
      docStatus = "Opening…";
      const bytes = new Uint8Array(await file.arrayBuffer());
      await openDocxBytes(file.name, bytes.buffer as ArrayBuffer);
    } catch (err) {
      console.error("drop docx failed", err);
      docStatus = "Couldn't open that .docx";
      setTimeout(() => (docStatus = ""), 2500);
    }
  }

  /** Append CardMirror node JSON to the end of a stored doc's content - used
   *  when the speech doc isn't open anywhere (no live cursor to insert at). */
  function appendCMToDocJSON(content: unknown, nodes: unknown[]): unknown {
    const doc =
      content && typeof content === "object" && (content as { type?: string }).type === "doc"
        ? (content as { type: string; content?: unknown[] })
        : { type: "doc", content: [] };
    // An empty last line would sit as a gap above what is sent.
    const kept = [...(doc.content ?? [])] as { type?: string; content?: unknown[] }[];
    while (kept.length && kept[kept.length - 1]?.type === "paragraph" && !kept[kept.length - 1]?.content?.length) kept.pop();
    return { ...doc, content: [...kept, ...nodes] };
  }

  /** Route sent cards to the ★ speech doc, wherever it is: the docked live
   *  editor, a popped-out window, or (if closed) its stored blob. */
  async function routeToSpeech(nodes: unknown[], atCursor = false) {
    if (!nodes?.length) return;
    const id = docsStore.speechDocId ?? docsStore.activeId;
    if (!id) return;
    if (id === docsStore.activeId && !docBridge.isPoppedOut(id) && docRef) {
      // The speech doc is the live editor - insert at its cursor either way.
      docOpen = true;
      docRef.insertCMAtCursor(nodes);
    } else if (docBridge.isPoppedOut(id)) {
      const { emit } = await import("@tauri-apps/api/event");
      await emit("nimbus:insert-into-speech", { id, nodes });
    } else if (docRef) {
      // Background tab: insert at that doc's cursor, where you left it, like
      // Verbatim's send to speech. (It used to go to the END of the doc, so a
      // card meant for the hat you were in landed under the last one.) Persist
      // the result (no invalidate - we just updated its cache). A doc not
      // opened yet this session gets an editor made for it and the cards at its
      // end, as an edit you can undo.
      const updated = docRef.insertCMAtCachedCursor(id, nodes);
      if (updated != null) {
        docsStore.saveContent(id, updated);
      } else if (!docShare.append(id, nodes)) {
        const content = await docsStore.loadContent(id);
        const made = docRef?.insertCMIntoStored(id, content, nodes);
        if (made != null) docsStore.saveContent(id, made);
        else {
          docsStore.saveContent(id, appendCMToDocJSON(content, nodes));
          docRef?.invalidateCache(id);
        }
      }
    } else if (!docShare.append(id, nodes)) {
      const content = await docsStore.loadContent(id);
      docsStore.saveContent(id, appendCMToDocJSON(content, nodes));
      // (No docked editor here, so no cached copy of the doc to drop.)
    }
    const name = docsStore.docs.find((d) => d.id === id)?.name ?? "speech";
    flashDocStatus(`Sent to ★ ${name}`);
  }

  let docStatusTimer: ReturnType<typeof setTimeout> | null = null;
  /** A button beside the status line ("Undo"); gone when the message is. */
  let docStatusAction = $state<{ label: string; run: () => void } | null>(null);
  function flashDocStatus(msg: string, action: { label: string; run: () => void } | null = null) {
    docStatus = msg;
    docStatusAction = action;
    if (docStatusTimer) clearTimeout(docStatusTimer);
    docStatusTimer = setTimeout(() => { docStatus = ""; docStatusAction = null; }, action ? 8000 : 1800);
  }

  // The docked (main) doc is always the flow-linked one, so inserts + sends
  // always target the docked editor.
  function appendToDoc(node: unknown) {
    docRef?.appendNode(node);
  }

  /** Pop a doc out into its own window. The docked/main doc is never also
   *  popped out, so if it's the active one, hand the docked slot to another. */
  async function popOutDoc(id: string) {
    const entry = docsStore.docs.find((d) => d.id === id);
    if (!entry) return;
    // Its window owns the content from here on. A copy kept in this editor would
    // win over the saved doc when its tab is next clicked, and undo those edits.
    docRef?.invalidateCache(id);
    if (id === docsStore.activeId) {
      saveCurrentDoc();
      const other = docsStore.docs.find((d) => d.id !== id && !docBridge.isPoppedOut(d.id));
      if (other) {
        const c = await docsStore.loadContent(other.id);
        docsStore.setActive(other.id);
        activeContent = c;
      } else {
        docsStore.newDoc("Untitled");
        activeContent = null;
      }
      docKey++;
    }
    await docShare.release(id);
    await docBridge.popOut(id, entry.name, !!entry.share);
    feature("popout_doc");
  }
  function popOutActiveDoc() {
    if (docsStore.activeId) void popOutDoc(docsStore.activeId);
  }

  /** Dock a popped-out doc back in and make it the active/main doc. */
  async function dockDoc(id: string) {
    await docBridge.dock(id);
    saveCurrentDoc();
    const c = await docsStore.loadContent(id);
    saveCurrentDoc(); // anything typed while that loaded
    docShare.adopt(id, c);
    docsStore.setActive(id);
    activeContent = c;
    docKey++;
  }

  /** Mark a doc as THE speech doc (the ` / ~ send target) and make it the live
   *  docked editor, so cards sent from any popped-out source doc land in it. */
  function makeSpeechDoc(id: string) {
    docsStore.setSpeechDoc(id);
    // dockDoc / switchDoc load that doc's content themselves; only the
    // "already the active doc" case needs the pane opened from its blob.
    if (docBridge.isPoppedOut(id)) { docOpen = true; void dockDoc(id); }
    else if (id !== docsStore.activeId) { docOpen = true; void switchDoc(id); }
    else void ensureDocOpen();
  }

  /** Doc-tab click: focus its window if popped out, else make it the main doc. */
  function docTabClick(id: string) {
    if (docBridge.isPoppedOut(id)) {
      const entry = docsStore.docs.find((d) => d.id === id);
      if (entry) void docBridge.popOut(id, entry.name);
    } else {
      void switchDoc(id);
    }
  }

  const CHIP_LEVEL: Record<string, number> = { POC: 1, HAT: 2, BLK: 3, TAG: 4, CARD: 4 };
  function stubNode(text: string, opts: { level?: number; analytic?: boolean } = {}): DocNode {
    return {
      level: opts.level ?? 4,
      isAnalytic: !!opts.analytic,
      text,
      runs: [],
      children: [],
      body: [],
      bodyRuns: [],
    } as unknown as DocNode;
  }

  // A doc "op" is either an exact CardMirror node (with images, sent verbatim)
  // or a DocNode (text-only adapter path).
  type DocOp = { cm: unknown } | { node: DocNode };

  /** True when a cell holds ONLY manually-typed text - no imported block, card,
   *  or captured node. Such a cell exports as one analytic. */
  function isManualAnalyticCell(cell: Cell | undefined): boolean {
    return !!cell?.text?.trim() && !cell.items?.length && !cell.card && !cell.cmNode;
  }

  /** The label of the argument this cell answers: an explicit reply link if one
   *  was set, otherwise the nearest non-empty cell to the LEFT in the same row
   *  (an argument from an earlier speech), within the sheet's visible columns.
   *  "" if this is an original argument (nothing to its left) - so only genuine
   *  responses get an "AT:" header.
   *
   *  ⚠ The left-walk SKIPS your partner's lane. On a split speech their lane is
   *  physically nearer than your own, so the plain walk stopped there and every
   *  answer came out headed with THEIR argument instead of yours. It reads
   *  `store.laneHere`, never the hide-partner-lane toggle: what you send to the
   *  doc must not depend on a view setting.
   *
   *  ⚠ `laneHere`, not `myLane`, so this stays in step with the grid's own
   *  "which column is mine" - session 9's rule that the two left-walk sites
   *  must never diverge. On your own flow the two are identical; they differ
   *  only on a partner's mirrored flow, where lane 1 is you. */
  function argBeingAnswered(sheet: Sheet, row: number, col: number): { text: string; author?: string } {
    const speeches = store.round?.template.speeches ?? [];
    const cellInfo = (c: number): { text: string; author?: string } => {
      const prev = sheet.rows[row]?.cells[c];
      const text = prev?.text?.trim() || (prev?.card as { text?: string } | undefined)?.text?.trim() || "";
      // The card's author (e.g. "Jiang 25") is what names the answered argument
      // in the "AT:" header - a whole tag is too long to sit atop an analytic.
      return { text, author: prev?.author };
    };
    // An explicit "answer this" link wins over any guess - including a link to
    // your partner's lane, which is the whole point of being able to set it.
    const linked = sheet.rows[row]?.cells[col]?.repliesTo;
    if (linked) {
      const c = speeches.findIndex((s) => s.id === linked);
      if (c >= 0) {
        const info = cellInfo(c);
        if (info.text) return info;
      }
    }
    const startCol = sheet.startCol ?? 0;
    const mySide = speeches[col]?.side;

    /**
     * ⚠ NEVER YOUR OWN SIDE. The walk used to return the first non-empty cell
     * to the left whatever it was, so the moment the opponent's column was
     * blank on that row it kept going and headed your answer with one of YOUR
     * OWN earlier arguments - an aff answer in the 1AR coming out as
     * "AT: <your own 2AC>". Reported from a real round. "AT:" means answering
     * the other team; a cell on your side is never the thing being answered.
     *
     * Falls back to no side filter if the template has no sides to compare,
     * rather than refusing to label anything.
     */
    const answerable = (c: number): boolean =>
      !mySide || (!!speeches[c]?.side && speeches[c].side !== mySide);

    /**
     * Two passes, and the order is the point.
     *
     * Pass 0 prefers YOUR lane: on a split speech your partner's column sits
     * physically nearer than your own, and heading every answer with their
     * argument instead of yours is the bug session 9 fixed.
     *
     * ⚠ Pass 1 is new, and is the other half of the report. Skipping their lane
     * outright meant that when the argument you were answering had been flowed
     * by your PARTNER - which is most of them, that being the point of lanes -
     * the walk found nothing and the answer went to the doc with no block
     * header at all. Their lane holds the OPPONENT'S words too; preferring
     * yours is right, ignoring theirs is not.
     */
    for (let pass = 0; pass < 2; pass++) {
      for (let c = col - 1; c >= startCol; c--) {
        if (!answerable(c)) continue;
        if (pass === 0 && isOtherLane(speeches[c], store.laneHere)) continue;
        const info = cellInfo(c);
        if (info.text) return info;
      }
    }
    return { text: "" };
  }

  /** "Jiang 25" → "Jiang '25" so a card author reads like a cite in the header.
   *  Idempotent - an author already carrying the apostrophe is left as is. */
  function apostropheYear(author: string): string {
    return author.replace(/\s+'?(\d{2,4})\s*$/, " '$1");
  }

  /** The speech name for a column, without any partner-lane suffix ("1AR · You"
   *  → "1AR"): the header names the SPEECH you're answering in, not the lane. */
  function speechAbbr(col: number): string {
    const sp = store.round?.template.speeches[col];
    // The neg block is given as the 2NC or the 1NR, never as "Neg Block" - so
    // its answers end with whichever the user picked, or with nothing. Matched
    // by the built-in LABEL, which renaming the column's abbr doesn't touch.
    if (sp && /^2NC\s*\/\s*1NR/i.test(sp.label)) {
      return settings.blockAtSuffix === "none" ? "" : settings.blockAtSuffix;
    }
    return (sp?.abbr ?? "").split(" · ")[0];
  }

  /**
   * "AT: Jiang '25---1AR" - the answered argument named by its card author (or,
   * for an analytic with no author, its text), followed by the speech you're
   * answering in. Keeps the header short: a full card tag on top of every
   * analytic was unreadable.
   */
  function atHeader(answered: { text: string; author?: string }, respondingAbbr = ""): string {
    const name = answered.author ? apostropheYear(answered.author) : answered.text;
    const cased = `${name.charAt(0).toUpperCase()}${name.slice(1)}`;
    return respondingAbbr ? `AT: ${cased}---${respondingAbbr}` : `AT: ${cased}`;
  }

  // The doc content a cell contributes, IN ORDER. A card with a captured
  // CardMirror node keeps its images; typed text is your analysis → an ANALYTIC.
  // `ctx` (row/col on the sheet) lets a manually-typed response that answers an
  // earlier speech's argument get an "AT: <that argument>" Block header above it.
  function cellDocOps(cell: Cell | undefined, ctx?: { sheet: Sheet; row: number; col: number }, bare = false): DocOp[] {
    if (!cell) return [];
    const text = cell.text?.trim();
    if (cell.items?.length) {
      const out: DocOp[] = [];
      // `bare`: a numbered answer - the header goes out separately (see
      // answerOps), so only what's under it goes here.
      if (text && !bare) {
        // Header only - its child cards live in `items`, don't duplicate them.
        out.push({ node: cell.card ? { ...(cell.card as DocNode), children: [] } : stubNode(text, { level: CHIP_LEVEL[cell.chip ?? ""] ?? 3 }) });
      }
      for (const it of cell.items) {
        if (it.kind === "card") out.push(it.cmNode ? { cm: it.cmNode } : { node: (it.card as DocNode) ?? stubNode(it.text) });
        else if (it.text?.trim()) out.push({ node: stubNode(it.text.trim(), { analytic: true }) });
      }
      return out;
    }
    if (cell.cmNode) return [{ cm: cell.cmNode }];
    if (cell.card) return [{ node: cell.card as DocNode }];
    if (text) {
      // Typed cell → analytic. When it's a manual response to an argument from
      // an earlier speech (nothing imported here), title it with an "AT:" Block
      // header naming that argument, per the flow's answer-to structure.
      const out: DocOp[] = [];
      if (ctx) {
        const answered = argBeingAnswered(ctx.sheet, ctx.row, ctx.col);
        if (answered.text)
          out.push({ node: stubNode(atHeader(answered, speechAbbr(ctx.col)), { level: 3 }) });
      }
      out.push({ node: stubNode(text, { analytic: true }) });
      return out;
    }
    return [];
  }

  // ── answer numbers ────────────────────────────────────────────────
  // With the setting on, your 2AC / 2NC / 1NR answers go to the doc in number
  // order, each block keeping its OWN name, with the number on the [xxx] line:
  //   Link---Single Payer          ← the block's own heading, untouched
  //   2AC1 [xxx] <what you flowed> ← analytic, Adam's format
  //   <the answer>
  // A second block under the same number keeps its heading and gets no number
  // line: it's still 2AC1. (Until 2026-12-14 the number REPLACED the block's
  // name - "2AC1" as the heading - which Adam asked to undo.)
  // With it off - or on any other column - every send is exactly as before.

  /** "2AC1 [xxx] <what they said>". "What they said" is the argument this row
   *  answers - your lane first, else your partner's. */
  function answerLineOp(sheet: Sheet, row: number, col: number, prefix: string, span: Span): DocOp {
    const said = argBeingAnswered(sheet, row, col).text.replace(/\s+/g, " ").trim();
    const no = spanHeading(prefix, span);
    return { node: stubNode(said ? `${no} [xxx] ${said}` : `${no} [xxx]`, { analytic: true }) };
  }

  /** The block header a cell brings with it (a block's own name), or null. */
  function blockHeadOp(cell: Cell | undefined): DocOp | null {
    const text = cell?.text?.trim();
    if (!cell?.items?.length || !text) return null;
    return { node: cell.card ? { ...(cell.card as DocNode), children: [] } : stubNode(text, { level: CHIP_LEVEL[cell.chip ?? ""] ?? 3 }) };
  }

  /** One numbered answer's rows. Every block keeps its header; the first one
   *  gets the number line under it. A first cell with no block of its own (a
   *  typed analytic, a lone card) gets the "AT:" block an unnumbered send
   *  would, or the bare number when there is no argument to name. */
  function answerOps(sheet: Sheet, rows: number[], col: number, prefix: string, span: Span, saidRow: number): DocOp[] {
    const ops: DocOp[] = [];
    rows.forEach((r, i) => {
      const cell = sheet.rows[r]?.cells[col];
      const head = blockHeadOp(cell);
      if (i === 0) {
        if (head) ops.push(head);
        else {
          const answered = argBeingAnswered(sheet, saidRow, col);
          const title = answered.text ? atHeader(answered, speechAbbr(col)) : spanHeading(prefix, span);
          ops.push({ node: stubNode(title, { level: 3 }) });
        }
        ops.push(answerLineOp(sheet, saidRow, col, prefix, span));
      } else if (head) ops.push(head);
      ops.push(...cellDocOps(cell, undefined, true));
    });
    return ops;
  }

  /** A whole numbered column, in number order - null when it isn't numbered.
   *  Numbered answers don't also get an "AT:" header: the number IS the header. */
  function numberedColumnOps(sheet: Sheet, col: number): DocOp[] | null {
    const prefix = answerNumbers.prefix(store.round, col, sheet);
    if (!prefix) return null;
    const ops: DocOp[] = [];
    for (const g of answerNumbers.groups(sheet, col)) {
      // The "[xxx]" line comes from the first of the answer's rows that faces
      // an argument - an answer's first cell can sit on a row with none.
      const said = g.rows.find((r) => argBeingAnswered(sheet, r, col).text) ?? g.rows[0];
      if (g.span) ops.push(...answerOps(sheet, g.rows, col, prefix, g.span, said));
      else for (const r of g.rows) ops.push(...cellDocOps(sheet.rows[r]?.cells[col], { sheet, row: r, col }));
    }
    return ops;
  }

  /** One cell's send: on a numbered column the FIRST cell of an answer carries
   *  its heading; everything else is the ordinary `cellDocOps`. */
  function cellSendOps(sheet: Sheet, row: number, col: number): DocOp[] {
    const cell = sheet.rows[row]?.cells[col];
    const prefix = answerNumbers.prefix(store.round, col, sheet);
    const span = prefix && cellFilled(cell) ? parseNo(cell?.answerNo) : null;
    if (!prefix || !span) return cellDocOps(cell, { sheet, row, col });
    const first = sheet.rows.findIndex((r) => cellFilled(r.cells[col]) && r.cells[col].answerNo === cell?.answerNo);
    if (first === row) return answerOps(sheet, [row], col, prefix, span, row);
    const head = blockHeadOp(cell);
    return [...(head ? [head] : []), ...cellDocOps(cell, undefined, true)];
  }


  /** Doc → flow (Alt+Z in the doc pane): the tag(s) you're on land in the
   *  flow cell you last selected, and the flow steps down so the next press
   *  carries on. Never overwrites - filled cells are skipped. */
  function linesToFlow(lines: { text: string; kind: "card" | "analytic" | null }[]) {
    if (!lines.length) {
      flashSend("Click a tag in the doc first");
      return;
    }
    const n = store.linesToFlow(lines);
    if (n < 0) {
      flashSend("Select a flow cell first");
      return;
    }
    const sp = round?.template.speeches[store.cursor?.col ?? -1]?.abbr;
    flashSend(`Sent ${n === 1 ? "1 line" : `${n} lines`} to the flow${sp ? ` (${sp})` : ""}`);
  }

  /** Alt+] / Alt+[ (and Shift for groups): move "Now answering" on the column
   *  you're in, or the page's numbered column. False = not ours, let it pass. */
  function stepAnswer(how: "next" | "prev" | "group" | "ungroup"): boolean {
    if (!settings.answerNumbers || !round) return false;
    const sheet = store.activeSheet;
    if (!sheet) return false;
    const cols = answerNumbers.numberedCols(round, sheet);
    const col = store.cursor && cols.includes(store.cursor.col) ? store.cursor.col : cols[0];
    if (col === undefined) {
      const sideless = round.template.speeches.some((_, c) => answerNumbers.needsSide(round, c, sheet));
      flashSend(sideless ? "Click # mine on your speech's column first" : "Answer numbers only apply to the 2AC (case pages) and the block");
      return true;
    }
    const prefix = answerNumbers.prefix(round, col, sheet) ?? "";
    // Group / ungroup act on what you're ON: a selection of answers groups
    // them into one; an answer you're in groups with the next number. Only
    // on an empty row (about to answer) do they set up the NEXT answer.
    if (how === "group" || how === "ungroup") {
      const r = store.selRect;
      if (how === "group" && r && store.hasMultiSelection && r.c0 === r.c1 && r.c0 === col) {
        const rows = Array.from({ length: r.r1 - r.r0 + 1 }, (_, i) => r.r0 + i);
        if (answerNumbers.groupRows(sheet.id, rows, col)) {
          const s = parseNo(sheet.rows[r.r0]?.cells[col]?.answerNo);
          flashSend(s ? `Grouped: ${spanHeading(prefix, s)}` : "Grouped");
          return true;
        }
      }
      const cur = store.cursor;
      if (cur && cur.col === col && parseNo(sheet.rows[cur.row]?.cells[col]?.answerNo)) {
        if (how === "group") answerNumbers.groupWithNext(sheet.id, cur.row, col);
        else answerNumbers.ungroup(sheet.id, cur.row, col);
        const s = parseNo(sheet.rows[cur.row]?.cells[col]?.answerNo);
        if (s) flashSend(spanHeading(prefix, s));
        return true;
      }
    }
    const s = answerNumbers.step(round, sheet, col, how);
    flashSend(`Now answering ${spanHeading(prefix, s)}`);
    return true;
  }

  /** "Your 2AC" (Smart tray): every listed page's column, each under its page
   *  name, appended to the doc in the box's order (T first unless you moved
   *  them). Appended rather than de-duped by
   *  label - the same "AT: Perm" or "1NC1" sits on several pages, and a
   *  label-based replace would delete another page's copy. */
  function sendPagesToDoc(sheetIds: string[], col: number) {
    const ops: DocOp[] = [];
    let pages = 0;
    for (const id of sheetIds) {
      const sheet = round?.sheets.find((s) => s.id === id);
      if (!sheet) continue;
      const body = numberedColumnOps(sheet, col) ?? sheet.rows.flatMap((r, i) => cellDocOps(r.cells[col], { sheet, row: i, col }));
      if (!body.length) continue;
      ops.push({ node: stubNode(sheet.title.trim() || "Untitled", { level: 2 }) }, ...body);
      pages++;
    }
    if (!pages) {
      flashSend("Nothing to send");
      return;
    }
    void sendOpsToDoc(ops, col, "append").then(() => {
      if (settings.docTarget === "builtin") flashSend(`Sent ${pages} ${pages === 1 ? "page" : "pages"} to the doc`);
    });
  }

  /** Label of a CardMirror node (tag/analytic heading text, else its text). */
  function cmNodeLabel(n: unknown): string {
    const flat = (x: unknown): string => {
      const y = x as { text?: string; content?: unknown[] };
      return y.text ?? (y.content ?? []).map(flat).join("");
    };
    const o = n as { type?: string; content?: unknown[] };
    if ((o.type === "card" || o.type === "analytic_unit") && o.content?.length) return flat(o.content[0]).trim();
    return flat(n).trim();
  }

  /** Map every label in the cursor's column → its flow position, so the doc can
   *  be reordered to match. Header, then items, row by row, top to bottom. */
  function columnOrder(col: number): Record<string, number> {
    const map: Record<string, number> = {};
    const sheet = store.round?.sheets.find((s) => s.id === store.activeSheetId);
    if (!sheet) return map;
    let n = 0;
    for (let r = 0; r < sheet.rows.length; r++) {
      const cell = sheet.rows[r].cells[col];
      if (!cell) continue;
      const t = cell.text?.trim();
      // A manual response emits an "AT:" Block just before its analytic - slot
      // that label in first so the pair stays adjacent and correctly ordered.
      if (t && isManualAnalyticCell(cell)) {
        const answered = argBeingAnswered(sheet, r, col);
        if (answered.text) {
          const at = atHeader(answered, speechAbbr(col));
          if (!(at in map)) map[at] = n++;
        }
      }
      if (t && !(t in map)) map[t] = n++;
      for (const it of cell.items ?? []) {
        const it2 = it.text?.trim();
        if (it2 && !(it2 in map)) map[it2] = n++;
      }
    }
    return map;
  }

  /** Send a set of doc ops to the docked doc.
   *  - "cursor": drop them where the cursor is, in order, no reordering - for a
   *    cell / range / text grab that you're placing by hand.
   *  - "flow": de-dup by label (re-send replaces) and reorder the whole doc to
   *    match the flow - for building the whole speech top-to-bottom.
   *  - "append": add them to the end in order, nothing removed or reordered -
   *    for answer numbers and multi-page sends, whose ORDER is already right
   *    and whose labels ("2AC1") repeat across pages. */
  async function sendOpsToDoc(ops: DocOp[], col: number, mode: "flow" | "cursor" | "append") {
    // ── CardMirror target ───────────────────────────────────────────────
    // Every send in the app funnels through here, so this one branch routes all
    // of them. Deliberately BEFORE ensureDocOpen(): when you're sending to
    // CardMirror the built-in doc pane must NOT pop open - the two targets are
    // alternatives, and the built-in doc stays exactly as it was.
    // We serialize to CardMirror's own rich clipboard HTML and push it straight
    // into the addressed doc via the targeted /insert (CardMirror >= 1.5.0),
    // which keeps highlight/cite/layout and does not steal focus. The card also
    // lands on the clipboard every time, as the ⌘V fallback for every failure.
    // Falcon serves the same bridge with the same answers, so it takes this
    // exact path; only the name in the messages and its consent step differ.
    const ed = editorFor(settings.docTarget);
    if (ops.length) mark("send_to_doc");
    // usage count: which editor only, never what was sent
    if (ops.length) track("send", { to: !ed ? "builtin" : ed.id === "falcon" ? "falcon" : "cardmirror" });
    if (ed && ops.length) {
      // Ask the editor which doc is the speech doc RIGHT NOW rather than
      // trusting a cached answer - you re-designate it between speeches, and
      // targets are session-scoped, so a cached one dies with a restart.
      await ed.prepare();
      const doc = ed.speechDoc;
      // Address by the editor's doc UID, never the title - an unsaved doc has no
      // usable title on either side. The title is only for the message below.
      const { html, resp } = await sendOpsToCardMirror(ops, doc?.target ?? null, ed);
      const where = doc?.title ?? ed.label;
      if (!html) flashSend("Nothing to send");
      else if (!ed.running) flashSend(`${ed.label} isn't open. Card copied instead`);
      // the doc list itself is waiting on the user's OK (first time this app asks), so there's no doc to name yet
      else if (ed.needsConsent && !doc)
        flashSend(ed.id === "falcon" ? "Allow Nimbus in Falcon, then send again. Card copied" : "Allow Nimbus in CardMirror (Settings → Plugins). Card copied");
      else if (!doc) flashSend(`No ${ed.label} doc open. Card copied instead`);
      // Falcon holds the card while it asks, and drops it in once you click Allow
      else if (resp?.pending === "consent" && ed.id === "falcon") flashSend("Allow Nimbus in Falcon to finish sending");
      else if (resp?.pending === "consent")
        flashSend("Allow Nimbus in CardMirror (Settings → Plugins). Card copied");
      // The doc was open when we listed it and gone by the time we pushed. The
      // insert is refused outright rather than redirected into another document,
      // so nothing landed anywhere and the clipboard is the whole recovery.
      else if (resp?.error === "target-not-found")
        flashSend(`${where} closed. Card copied instead`);
      else if (resp?.error === "doc-readonly")
        flashSend(`${where} is in read mode. Card copied instead`);
      else if (resp?.error === "not-allowed")
        flashSend(`${ed.label} blocked Nimbus. Card copied instead`);
      else if (resp && resp.ok === false)
        flashSend(`${ed.label} error (${resp.error ?? "unknown"}). Card copied instead`);
      else flashSend(`Sent to ${where}`);
      return;
    }
    // The editor has to exist before we can insert into it - with the pane
    // closed, every one of these calls used to hit a null `docRef` and vanish.
    await ensureDocOpen();
    // let the guided tour know a real send landed in the built-in doc
    if (ops.length) window.dispatchEvent(new Event("nimbus:sent-to-doc"));
    if (mode === "cursor") {
      for (const op of ops) {
        if ("cm" in op) docRef?.insertCMAtCursor([op.cm]);
        else docRef?.insertNodeAtCursor(op.node);
      }
      return;
    }
    if (mode === "append") {
      for (const op of ops) {
        if ("cm" in op) docRef?.appendCMNodes([op.cm]);
        else appendToDoc(op.node);
      }
      return;
    }
    for (const op of ops) {
      if ("cm" in op) {
        const label = cmNodeLabel(op.cm);
        if (label) docRef?.removeByText(label);
        docRef?.appendCMNodes([op.cm]);
      } else {
        const label = (op.node.text ?? "").trim();
        if (label) docRef?.removeByText(label);
        appendToDoc(op.node);
      }
    }
    docRef?.reorderByFlow(columnOrder(col));
  }

  // "Remove": clear the current cell (text/chip/card) AND delete its matching
  // card from the speech doc.
  function removeCellAndDoc() {
    if (!store.cursor || !store.activeSheetId) return;
    const { row, col } = store.cursor;
    const sheet = store.round?.sheets.find((s) => s.id === store.activeSheetId);
    const cell = sheet?.rows[row]?.cells[col];
    if (!cell) return;
    const text = cell.text.trim();
    if (text) docRef?.removeByText(text);
    store.mutate((r) => {
      const s = r.sheets.find((x) => x.id === store.activeSheetId);
      const c = s?.rows[row]?.cells[col];
      if (c) { c.text = ""; delete c.chip; delete c.card; delete c.marks; }
    });
  }

  // Selection send → AT THE CURSOR: the current cell, or - when a range is
  // selected - every selected cell's content, dropped where the cursor is.
  function sendCellToDoc() {
    if (!store.activeSheetId) return;
    const sheet = store.round?.sheets.find((s) => s.id === store.activeSheetId);
    if (!sheet) return;
    const rect = store.hasMultiSelection ? store.selRect : null;
    if (rect) {
      // All selected cells, row by row, left to right.
      const ops: DocOp[] = [];
      for (let r = rect.r0; r <= rect.r1; r++)
        for (let c = rect.c0; c <= rect.c1; c++)
          ops.push(...cellSendOps(sheet, r, c));
      void sendOpsToDoc(ops, rect.c0, "cursor");
      return;
    }
    if (!store.cursor) return;
    const { row, col } = store.cursor;
    void sendOpsToDoc(cellSendOps(sheet, row, col), col, "cursor");
  }

  // "Send Entire Row" → FLOW ORDER: every cell in the current column, top to
  // bottom (de-duped, so re-sending updates rather than duplicates), reordered
  // to mirror the flow.
  function sendSpeechToDoc() {
    if (!store.cursor || !store.activeSheetId) return;
    const col = store.cursor.col;
    const sheet = store.round?.sheets.find((s) => s.id === store.activeSheetId);
    if (!sheet) return;
    // Answer numbers: in number order, under their headings, appended.
    const numbered = numberedColumnOps(sheet, col);
    if (numbered) {
      void sendOpsToDoc(numbered, col, "append");
      return;
    }
    const ops = sheet.rows.flatMap((r, i) => cellDocOps(r.cells[col], { sheet, row: i, col }));
    void sendOpsToDoc(ops, col, "flow");
  }
  let addingSheet = $state(false);
  let newSheetTitle = $state("");
  // The "New flow" dialog (Ctrl/⌘+T, the + tab) asks WHAT the page is first -
  // the same four kinds as the round home screen, so each one starts at its
  // proper column (off-case at the 1NC, overviews at the block) - then its
  // title. null = still on step 1.
  type NewKind = "case" | "offcase" | "overview" | "cx";
  /** What this event calls its pages (LD's Contention, PF's Pro/Con contention). */
  const pageNamesHere = $derived(pageNames(formatOf(store.round?.template)));
  const NEW_KINDS = $derived<{ kind: NewKind; label: string }[]>([
    { kind: "case", label: pageNamesHere.caseLabel },
    { kind: "offcase", label: pageNamesHere.offLabel },
    { kind: "overview", label: "Overview" },
    { kind: "cx", label: formatOf(store.round?.template) === "pf" ? "Crossfire" : "CX" },
  ]);
  let newSheetKind = $state<NewKind | null>(null);

  function openNewSheet() {
    newSheetKind = null;
    newSheetTitle = "";
    addingSheet = true;
  }

  /** The name the round home screen would give it: Adv 2, Off 3, Overview. */
  function defaultTitle(kind: NewKind): string {
    const count = round?.sheets.filter((s) => s.kind === kind).length ?? 0;
    if (kind === "case") return pageNamesHere.caseTitle(count + 1);
    if (kind === "offcase") return pageNamesHere.offTitle(count + 1);
    if (kind === "overview") return count === 0 ? "Overview" : `Overview ${count + 1}`;
    return "CX";
  }

  function pickNewKind(kind: NewKind) {
    if (kind === "cx") {
      // One CX page per round: its speech bar switches between the 1AC's,
      // 1NC's... cross-ex. So CX opens the one there is, and a new one needs
      // no title - picking its speech names it.
      addingSheet = false;
      openSheet(cxRep ? cxRep.id : store.addSheet("CX", "cx"));
      return;
    }
    newSheetKind = kind;
    newSheetTitle = defaultTitle(kind);
  }

  /** Step 2's title box: focused with the suggested name selected, so Enter
   *  keeps it and typing replaces it. */
  function focusSelect(el: HTMLInputElement) {
    el.focus();
    // After bind:value has filled it in - selecting the empty box does nothing.
    queueMicrotask(() => el.select());
  }

  function focusEl(el: HTMLElement) {
    el.focus();
  }

  function onNewSheetKey(e: KeyboardEvent) {
    e.stopPropagation();
    if (e.key === "Escape") {
      addingSheet = false;
    } else if (!newSheetKind && /^[1-4]$/.test(e.key)) {
      e.preventDefault();
      pickNewKind(NEW_KINDS[Number(e.key) - 1].kind);
    }
  }

  // ---- all cross-ex under ONE tab ------------------------------------------
  // Each speech's cross-ex is still its own "<speech> CX" sheet underneath (the
  // speech is read from the title, which is what partner sync carries - see
  // CxGrid), but the tab strip shows them as a single CX tab, and CxGrid's
  // speech bar switches between them. Not in spread view: there every sheet is
  // its own tile you toggle on and off the desk.
  const cxSheets = $derived((store.round?.sheets ?? []).filter((s) => s.kind === "cx"));
  /** The CX page you were last on, so the CX tab brings you back to it. */
  let lastCxId = $state<string | null>(null);
  $effect(() => {
    const s = store.activeSheet;
    if (s?.kind === "cx") lastCxId = s.id;
  });
  const cxRep = $derived(
    (store.activeSheet?.kind === "cx" ? store.activeSheet : null) ??
      cxSheets.find((s) => s.id === lastCxId) ??
      cxSheets[0] ??
      null,
  );
  const groupCx = $derived(!spread && cxSheets.length > 1);
  /** The tabs as shown: every sheet, except that all CX sheets collapse into
   *  one tab at the first one's place. `idx` is the real index in round.sheets
   *  (drag-and-drop works in real indices). */
  const tabEntries = $derived.by(() => {
    const out: { s: Sheet; idx: number; group: boolean }[] = [];
    let placed = false;
    (round?.sheets ?? []).forEach((s, idx) => {
      if (groupCx && s.kind === "cx") {
        if (placed || !cxRep) return;
        placed = true;
        out.push({ s: cxRep, idx, group: true });
      } else {
        out.push({ s, idx, group: false });
      }
    });
    return out;
  });

  /** Move every CX sheet, as one block, to `to` (an insertion point in
   *  round.sheets before the move). One undo step; no-op if nothing moves. */
  function moveCxGroup(to: number) {
    const isCx = (s: Sheet) => s.kind === "cx";
    // A permutation of the SAME sheet objects - nothing is created or dropped.
    const regroup = (sheets: Sheet[]) => [
      ...sheets.slice(0, to).filter((s) => !isCx(s)),
      ...sheets.filter(isCx),
      ...sheets.slice(to).filter((s) => !isCx(s)),
    ];
    if (!round) return;
    const next = regroup(round.sheets);
    // Checked before mutate: an unchanged order must not leave an empty undo step.
    if (next.every((s, i) => s.id === round.sheets[i].id)) return;
    store.mutate((r) => {
      r.sheets = regroup(r.sheets);
    });
  }
  // Tab right-click menu + inline rename.
  let tabMenu = $state<{ id: string; x: number; y: number } | null>(null);
  let menuEl = $state<HTMLElement>();
  let menuReady = $state(false);
  let renamingTab = $state<string | null>(null);
  let renameValue = $state("");

  // Clamp the context menu into the viewport (tabs sit at the bottom, so it
  // must open upward/inward instead of falling off the edge).
  $effect(() => {
    if (tabMenu && menuEl) {
      const r = menuEl.getBoundingClientRect();
      const m = 8;
      let x = tabMenu.x;
      let y = tabMenu.y;
      if (x + r.width + m > window.innerWidth) x = window.innerWidth - r.width - m;
      if (y + r.height + m > window.innerHeight) y = tabMenu.y - r.height;
      if (y < m) y = m;
      if (x < m) x = m;
      menuEl.style.left = `${x}px`;
      menuEl.style.top = `${y}px`;
      menuReady = true;
    } else {
      menuReady = false;
    }
  });

  function openTabMenu(e: MouseEvent, id: string) {
    e.preventDefault();
    tabMenu = { id, x: e.clientX, y: e.clientY };
  }
  function startRenameTab(id: string) {
    const s = store.round?.sheets.find((s) => s.id === id);
    renamingTab = id;
    renameValue = s?.title ?? "";
    tabMenu = null;
  }
  function commitRenameTab() {
    if (renamingTab && renameValue.trim()) {
      store.renameSheet(renamingTab, renameValue.trim());
    }
    renamingTab = null;
  }
  function deleteTab(id: string) {
    tabMenu = null;
    store.deleteSheet(id);
  }

  const round = $derived(store.round);
  const sheet = $derived(store.activeSheet);
  const km = $derived(settings.keymap);
  const mac = settings.isMac;
  // With the manage panel no longer a tab, the flow area always shows a page
  // when one exists: the first page you add opens straight away, and deleting
  // the open page moves to the first remaining one.
  $effect(() => {
    if (!spread && !store.activeSheet && round?.sheets.length) openSheet(round.sheets[0].id);
  });

  function openSheet(sheetId: string) {
    // Save the current cursor row before leaving the active sheet.
    if (store.activeSheetId && store.cursor) {
      sheetLastRow.set(store.activeSheetId, store.cursor.row);
    }
    store.activeSheetId = sheetId;
    const target = round?.sheets.find((s) => s.id === sheetId);
    const startCol = target?.startCol ?? 0;
    // Preserve the current speech column across sheets; clamp to the target's
    // startCol so you never land in a dead (hatched) column.
    const col = Math.max(store.cursor?.col ?? startCol, startCol);
    // Restore the last cursor row for this sheet, defaulting to row 1 (row 0
    // is the LABEL cell, so row 1 is the first real content row).
    const maxRow = Math.max(0, (target?.rows.length ?? 1) - 1);
    const row = Math.min(sheetLastRow.get(sheetId) ?? 1, maxRow);
    store.cursor = { row, col };
    spreadMode = "off";
  }

  function jumpToStar(sheetId: string, row: number, col: number) {
    openSheet(sheetId);
    store.cursor = { row, col };
  }

  function setSpread(mode: "vertical" | "horizontal") {
    spreadMode = spreadMode === mode ? "off" : mode;
    if (spreadMode !== "off") {
      lastSpread = mode;
    }
  }

  function toggleSheetOnDesk(sheetId: string) {
    hiddenInSpread = hiddenInSpread.includes(sheetId)
      ? hiddenInSpread.filter((id) => id !== sheetId)
      : [...hiddenInSpread, sheetId];
  }

  function tabClick(sheetId: string) {
    if (spread) {
      toggleSheetOnDesk(sheetId);
    } else {
      openSheet(sheetId);
    }
  }

  // Remember the last cursor row for each sheet so keybind navigation restores
  // position instead of always jumping to row 0.
  const sheetLastRow = new Map<string, number>();

  /** Move to the sheet left (-1) or right (+1) of the current one; wraps.
   *  Works in normal view and in spread (moves the focused flow). */
  function moveToSheet(delta: number) {
    const sheets = round?.sheets ?? [];
    if (sheets.length === 0) return;
    if (spread) {
      // Cycle the active flow through the ones on the desk.
      const visible = sheets.filter((s) => !hiddenInSpread.includes(s.id));
      if (visible.length === 0) return;
      let vi = visible.findIndex((s) => s.id === store.activeSheetId);
      if (vi < 0) vi = 0;
      const nv = visible.length;
      const target = visible[(((vi + delta) % nv) + nv) % nv];
      if (store.activeSheetId && store.cursor) sheetLastRow.set(store.activeSheetId, store.cursor.row);
      store.activeSheetId = target.id;
      const sCol = Math.max(store.cursor?.col ?? target.startCol, target.startCol);
      const sRow = Math.min(sheetLastRow.get(target.id) ?? 1, Math.max(0, target.rows.length - 1));
      store.cursor = { row: sRow, col: sCol };
      return;
    }
    // Step through the TABS, so the CX group is one stop, not one per speech.
    const tabs = tabEntries.map((t) => t.s);
    let idx = tabs.findIndex((s) => s.id === store.activeSheetId);
    if (idx < 0) idx = delta > 0 ? -1 : 0;
    const n = tabs.length;
    openSheet(tabs[(((idx + delta) % n) + n) % n].id);
  }

  /** Reorder the current sheet one position left/right (keyboard, no drag). */
  function reorderCurrent(delta: number) {
    if (!round || !store.activeSheetId) return;
    const idx = round.sheets.findIndex((s) => s.id === store.activeSheetId);
    if (idx < 0) return;
    if (!groupCx) {
      store.reorderSheet(store.activeSheetId, idx + delta);
      return;
    }
    // With CX grouped, move one TAB over: past the whole CX group, or the CX
    // group as one block past its neighbour.
    const e = tabEntries.findIndex((t) => t.s.id === store.activeSheetId);
    const next = tabEntries[e + delta];
    if (e < 0 || !next) return;
    const onCx = store.activeSheet?.kind === "cx";
    if (onCx) {
      moveCxGroup(delta < 0 ? next.idx : next.idx + 1);
    } else if (next.group) {
      const cxIdx = round.sheets.flatMap((s, i) => (s.kind === "cx" ? [i] : []));
      store.reorderSheet(store.activeSheetId, delta < 0 ? Math.min(...cxIdx) : Math.max(...cxIdx));
    } else {
      store.reorderSheet(store.activeSheetId, next.idx);
    }
  }

  // Shared by the pinch action and the Ctrl +/-/0 keyboard fallback.
  const flowZoomOpts = {
    get: () => settings.zoom,
    set: (z: number) => settings.setZoomLive(z),
    commit: () => settings.save(),
  };

  function onkeydown(e: KeyboardEvent) {
    // Keystrokes inside the speech doc belong to the doc (it has its own undo,
    // ⌘1-6 styles, etc.). Don't let flow shortcuts (undo/redo, ⌘1-9 tab switch)
    // also fire off the same keypress.
    // The timer is checked BEFORE that guard, and before the `inField` one
    // below: it's a floating window-level panel that has to open from anywhere
    // in the round - mid-cell, mid-speech-doc, or with a rename box focused.
    // Safe to hoist because it is the one action with no counterpart on the doc
    // side, so there is nothing here for it to double-fire with.
    if (matchesAny(e, km.toggleTimer)) {
      e.preventDefault();
      // While it's popped out, the shortcut brings that window forward.
      if (timerPop.open) void timerPop.focus();
      else showTimer = !showTimer;
      return;
    }
    if (e.target instanceof HTMLElement && e.target.closest(".speech-doc")) return;
    // Clicked in the doc pane without landing in its text: sending, tabs and
    // panels still work, but nothing here may change the flow.
    const forDoc = keyIsForDoc(e);
    const mod = e.metaKey || e.ctrlKey;
    // Flow → speech doc sends. Bare ` sends the cell/selection, Ctrl+` the whole
    // row, Ctrl+Delete removes. Skip when a real text field (round name, a rename
    // box) has focus so the tilde key types normally there. Cells are
    // contenteditable divs, not <input>, so sends still fire while editing a cell.
    const inField =
      e.target instanceof HTMLElement &&
      (e.target.tagName === "INPUT" || e.target.tagName === "TEXTAREA");
    if (store.activeSheet && !inField) {
      if (matchesAny(e, km.sendCellsToDoc)) {
        e.preventDefault();
        sendCellToDoc();
        return;
      }
      if (matchesAny(e, km.sendRowToDoc)) {
        e.preventDefault();
        sendSpeechToDoc();
        return;
      }
      if (matchesAny(e, km.removeFromDoc)) {
        e.preventDefault();
        if (!forDoc) removeCellAndDoc();
        return;
      }
      const how = matchesAny(e, km.answerNext) ? "next"
        : matchesAny(e, km.answerPrev) ? "prev"
        : matchesAny(e, km.answerGroup) ? "group"
        : matchesAny(e, km.answerUngroup) ? "ungroup"
        : null;
      if (how && !forDoc && stepAnswer(how)) {
        e.preventDefault();
        return;
      }
    }
    if (matchesAny(e, km.undo)) {
      e.preventDefault();
      if (!forDoc) store.undo();
    } else if (matchesAny(e, km.redo)) {
      e.preventDefault();
      if (!forDoc) store.redo();
    } else if (matchesAny(e, km.newSheet)) {
      e.preventDefault();
      openNewSheet();
    } else if (matchesAny(e, km.prevSheet)) {
      e.preventDefault();
      moveToSheet(-1);
    } else if (matchesAny(e, km.nextSheet)) {
      e.preventDefault();
      moveToSheet(1);
    } else if (matchesAny(e, km.moveSheetLeft)) {
      e.preventDefault();
      reorderCurrent(-1);
    } else if (matchesAny(e, km.moveSheetRight)) {
      e.preventDefault();
      reorderCurrent(1);
    } else if (matchesAny(e, km.toggleSpread)) {
      e.preventDefault();
      setSpread(lastSpread);
    } else if (matchesAny(e, km.goHome)) {
      e.preventDefault();
      // Save position so returning to this sheet restores it.
      if (store.activeSheetId && store.cursor) {
        sheetLastRow.set(store.activeSheetId, store.cursor.row);
      }
      manageOpen = !manageOpen;
    } else if (matchesAny(e, km.toggleHelp)) {
      e.preventDefault();
      showHelp = !showHelp;
    } else if (matchesAny(e, km.openSettings)) {
      e.preventDefault();
      showSettings = !showSettings;
    } else if (matchesAny(e, km.openDocSearch)) {
      e.preventDefault();
      showDocSearch = !showDocSearch;
    } else if (matchesAny(e, km.zoomReset)) {
      e.preventDefault();
      settings.zoomReset();
    } else if (matchesAny(e, km.zoomIn)) {
      e.preventDefault();
      settings.zoomIn();
    } else if (matchesAny(e, km.zoomOut)) {
      e.preventDefault();
      settings.zoomOut();
    } else if (matchesAny(e, km.toggleDoc)) {
      e.preventDefault();
      toggleDocPane();
    } else if (mod && /^[1-9]$/.test(e.key)) {
      const idx = Number(e.key) - 1;
      // By tab number as shown (the CX group counts once).
      const target = tabEntries[idx]?.s;
      if (target) {
        e.preventDefault();
        // In spread mode the number keys toggle sheets on/off the desk.
        if (spread) toggleSheetOnDesk(target.id);
        else openSheet(target.id);
      }
    }
  }

  function createSheet() {
    if (!newSheetKind) return;
    // Left blank, it takes the suggested name rather than refusing.
    const title = newSheetTitle.trim() || defaultTitle(newSheetKind);
    const id = store.addSheet(title, newSheetKind);
    newSheetTitle = "";
    newSheetKind = null;
    addingSheet = false;
    openSheet(id);
  }
</script>

<svelte:window onkeydown={onkeydown} />

{#snippet tabs()}
  {#if settings.tabsPosition === "bottom"}
    <StarredStrip hereId={store.activeSheetId} bottom onjump={jumpToStar} />
  {/if}
  <div class="tabs" data-tour="tabs" class:bottom={settings.tabsPosition === "bottom"} role="tablist">
    <!-- Not a tab: toggles the manage panel on the left of the flow. -->
    <button class="tab home-tab" class:active={manageOpen} onclick={() => (manageOpen = !manageOpen)}
      title="Manage flow">
      ☰ Manage
    </button>
    {#each tabEntries as { s, idx: i, group }, n (s.id)}
      <!-- div, not button: WebKit won't start HTML5 drags from buttons -->
      <div
        class="tab"
        class:active={spread
          ? !hiddenInSpread.includes(s.id)
          : s.id === store.activeSheetId}
        class:spread-hidden={spread && hiddenInSpread.includes(s.id)}
        class:dragging={draggingTab === s.id}
        class:drag-before={dragOverIdx === i && dragBefore && draggingTab !== s.id}
        class:drag-after={dragOverIdx === i && !dragBefore && draggingTab !== s.id}
        style="--stripe: {sheetAccent(s)}"
        role="button"
        tabindex="0"
        draggable="true"
        data-tabidx={i}
        ondragstart={(e) => {
          draggingTab = s.id;
          e.dataTransfer?.setData("text/plain", s.id);
          if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
        }}
        ondragend={() => {
          draggingTab = null;
          dragOverIdx = null;
        }}
        onclick={() => tabClick(s.id)}
        onkeydown={(e) => e.key === "Enter" && tabClick(s.id)}
        oncontextmenu={(e) => openTabMenu(e, s.id)}
      >
        {#if renamingTab === s.id}
          <!-- svelte-ignore a11y_autofocus -->
          <input
            class="tab-rename"
            bind:value={renameValue}
            autofocus
            onclick={(e) => e.stopPropagation()}
            onkeydown={(e) => {
              e.stopPropagation();
              if (e.key === "Enter") commitRenameTab();
              if (e.key === "Escape") renamingTab = null;
            }}
            onblur={commitRenameTab}
          />
        {:else}
          <span class="tab-num">{n + 1}</span>
          {s.title || "(untitled)"}
          {#if group}<span class="tab-cx-count" title="{cxSheets.length} cross-ex pages">{cxSheets.length}</span>{/if}
        {/if}
      </div>
    {/each}
    <button class="tab new" onclick={openNewSheet} title="New sheet ({combosLabel(km.newSheet, mac)})">+</button>
  </div>
  {#if settings.tabsPosition !== "bottom"}
    <StarredStrip hereId={store.activeSheetId} onjump={jumpToStar} />
  {/if}
{/snippet}

{#if round}
  <!-- While a tab is being dragged, the whole window is the drop zone:
       only horizontal position decides the slot, so drops can't miss. -->
  <div
    class="flow-view"
    role="application"
    ondragover={draggingTab ? trackDrag : undefined}
    ondrop={draggingTab ? dropTab : undefined}
  >
    <div class="topbar" class:compact={settings.compactTopBar} class:tight={topStep >= 1} class:no-meta={topStep >= 2} class:wrap={topStep >= WRAP_STEP} bind:this={topbarEl}>
      <button class="back" onclick={onexit} title="Back to rounds">←</button>
      <!-- The flow's name, edited right here - shown in the compact top bar too,
           since this is the only place a flow is named. On commit (blur /
           Enter) the file on disk is renamed to match - never per keystroke.
           Sized to its text: a hidden copy of the name sets the width and the
           input sits over it (WebKit has no field-sizing). -->
      <!-- A new flow opens with this empty and focused - cursor blinking, box
           pulsing - until it has a name. -->
      <label class="name-box" class:waiting={nameDraft === ""} title="Rename flow">
        <Icon name="pencil" size="13" />
        <span class="name-fit">
        <span class="name-sizer" aria-hidden="true">{(nameDraft ?? round.name) || "Name this flow…"}</span>
        <input
          class="round-name"
          bind:this={nameEl}
          value={nameDraft ?? round.name}
          size="1"
          aria-label="Flow name"
          placeholder="Name this flow…"
          oninput={(e) => onNameInput(e.currentTarget.value)}
          onfocus={scheduleTopFit}
          onblur={onNameBlur}
          onkeydown={(e) => { if (e.key === "Enter" || e.key === "Escape") e.currentTarget.blur(); }}
        />
        </span>
      </label>
      {#if !settings.compactTopBar}
        <span class="meta">
          {round.template.name}{round.tournament ? ` · ${round.tournament}` : ""}
        </span>
      {/if}
      <!-- Document switcher: only exists when a partner's flow is open beside
           yours (a "a flow each" session). Shown even in the compact top bar -
           knowing WHOSE page you are typing on matters more than the space. -->
      {#if store.mirrors.length}
        <div class="docsw" title="Switch flow">
          {#each store.docs as d (d.id)}
            <button
              class="seg"
              class:on={d.id === round.id}
              class:theirs={store.isForeign(d.id)}
              onclick={() => store.switchDoc(d.id)}
            >{store.isForeign(d.id) ? `${peerFirstName}'s` : "Mine"}</button>
          {/each}
        </div>
      {/if}
      <span class="spacer"></span>
      <button
        class="icon-btn"
        onclick={() => { settings.compactTopBar = !settings.compactTopBar; settings.save(); }}
        title={settings.compactTopBar ? "Full top bar" : "Compact top bar"}
      ><Icon name={settings.compactTopBar ? "maximize" : "minimize"} /></button>
      <button class="icon-btn" data-tour="doc" class:active={docOpen} onclick={toggleDocPane} title="Speech doc ({combosLabel(km.toggleDoc, mac)})"><Icon name="doc" /><span class="btn-lbl" class:off={noLabel("doc")}>Speech doc</span></button>
      <button class="icon-btn" class:active={showQuickCards} onclick={() => (showQuickCards = !showQuickCards)} title="Quick cards"><Icon name="layers" /><span class="btn-lbl" class:off={noLabel("quick")}>Quick cards</span></button>
      <div class="send-to" title="Where sent cards go">
        <span class="send-to-label">Send to</span>
        <button
          class="seg"
          class:on={settings.docTarget === "builtin"}
          onclick={() => { settings.docTarget = "builtin"; settings.save(); }}
        >Speech doc</button>
        <button
          class="seg"
          class:on={settings.docTarget === "cardmirror"}
          onclick={() => { settings.docTarget = "cardmirror"; void cardmirror.prepare(); settings.save(); }}
        >CardMirror</button>
        <button
          class="seg"
          class:on={settings.docTarget === "falcon"}
          onclick={() => { settings.docTarget = "falcon"; void editorFor("falcon")?.prepare(); settings.save(); }}
        >Falcon</button>
        {#if sendEditor}
          <!-- Which doc receives sends. Defaults to the editor's own designated
               speech doc; pick one here to override (or when none is
               designated). Refreshed on open so it reflects docs you just made. -->
          <select
            class="cm-doc"
            title="{sendEditor.label} doc to send to"
            onpointerdown={() => void sendEditor?.prepare()}
            onchange={(e) => { const v = e.currentTarget.value; if (sendEditor) sendEditor.pinnedTarget = v === "auto" ? null : v; }}
          >
            <option value="auto" selected={sendEditor.pinnedTarget === null}>
              {sendEditor.docs.some((d) => d.isSpeech) ? "★ Speech doc (auto)" : "Auto"}
            </option>
            {#each sendEditor.docs as d (d.target)}
              <option value={d.target} selected={sendEditor.pinnedTarget === d.target}>
                {d.isSpeech ? "★ " : ""}{d.title ?? "Untitled"}
              </option>
            {/each}
          </select>
        {/if}
      </div>
      <button class="icon-btn" class:active={showRfd} onclick={() => (showRfd ? (showRfd = false) : openRfd())} title="RFD"><Icon name="pencil" /><span class="btn-lbl" class:off={noLabel("rfd")}>RFD</span></button>
      <button class="icon-btn" class:active={showTimer || timerPop.open} onclick={() => { if (timerPop.open) void timerPop.focus(); else showTimer = !showTimer; }} title="Timer ({combosLabel(km.toggleTimer, mac)})"><Icon name="clock" /><span class="btn-lbl" class:off={noLabel("timer")}>Timer</span></button>
      <button class="icon-btn" class:active={showBank} onclick={() => (showBank = !showBank)} title="Argument bank"><Icon name="archive" /><span class="btn-lbl" class:off={noLabel("bank")}>Arguments</span></button>
      <!-- ⚠ THREE states, not two. This used to be `connected ? live : idle`,
           so a session that had dropped looked EXACTLY like no session at all -
           same icon, same label, same colour. Mid-round that is the one thing
           you cannot afford to be ambiguous: a partner reported losing the
           connection, carrying on flowing, and only finding out later that
           nothing had reached the other side. A live session that is not
           currently delivering now says so on the toolbar, where you can see it
           without opening anything.
           `session.active` is "a session exists", `status` is "the relay is
           answering", `peerOnline` is "they are actually there" - all three can
           disagree, and the worrying combinations must not read as healthy. -->
      <button
        class="icon-btn"
        data-tour="partner"
        class:active={showPartner}
        class:live={partnerState === "ok"}
        class:lagging={partnerState === "lag"}
        class:away={partnerState === "away" || partnerState === "asleep"}
        class:trouble={partnerState === "down"}
        onclick={() => (showPartner = !showPartner)}
        title={session.active
          ? partnerState === "ok"
            ? `Partner ${session.code}: connected to ${session.peerEmail}`
            : partnerState === "lag"
              ? `Partner ${session.code}: connected, slow`
              : partnerState === "away"
                ? `Partner ${session.code}: connected, partner ${session.peerHidden ? "minimized" : "idle"}`
                : partnerState === "asleep"
                  ? `Partner ${session.code}: partner asleep, syncs when they're back`
                : `Partner ${session.code}: not connected, will sync on reconnect`
          : isPartnerFlow
            ? "Not connected (click to start or join)"
            : "Partner flow"}
      ><Icon name={partnerState === "ok" || partnerState === "away" || partnerState === "asleep" ? "users" : partnerState === "lag" ? "alert" : "user"} /><span class="btn-lbl" class:off={noLabel("partner")}
        >{partnerState === "ok"
          ? "Partner · live"
          : partnerState === "lag"
            ? "Partner · lagging"
            : partnerState === "away"
              ? session.peerHidden
                ? "Partner · minimized"
                : "Partner · away"
              : partnerState === "asleep"
                ? "Partner · asleep"
              : !session.active
              ? isPartnerFlow
                ? "Partner · not connected"
                : "Partner flow"
              : session.status === "hosting"
                ? "Partner · waiting"
                : session.status === "joining"
                  ? "Partner · joining"
                  : session.status === "connected"
                    ? "Partner · offline"
                    : "Partner · reconnecting"}</span
      ></button>
      <button class="icon-btn" onclick={() => (showManual = true)} title="Manual"><Icon name="book" /><span class="btn-lbl" class:off={noLabel("manual")}>Manual</span></button>
      <button class="icon-btn" data-tour="settings" onclick={() => (showSettings = true)} title="Settings ({combosLabel(km.openSettings, mac)})"><Icon name="settings" /><span class="btn-lbl" class:off={noLabel("settings")}>Settings</span></button>
      <button class="icon-btn" data-tour="help" class:active={showHelp} onclick={() => (showHelp = !showHelp)} title="Help and shortcuts ({combosLabel(km.toggleHelp, mac)})">?<span class="btn-lbl" class:off={noLabel("help")}>How do I…</span></button>
    </div>

    {#if settings.tabsPosition === "top"}{@render tabs()}{/if}

    <!-- Split workspace: flow on left, speech doc on right -->
    <!-- svelte-ignore a11y_no_static_element_interactions -->
    <div
      class="workspace"
      onpointermove={onDocResizeMove}
      onpointerup={stopDocResize}
    >
      {#if manageOpen && round}
        <!-- The manage panel: a third of the flow, on the left. -->
        <div class="manage-pane">
          <button class="manage-x" onclick={() => (manageOpen = false)} title="Close" aria-label="Close manage panel">✕</button>
          <RoundHome onopensheet={openSheet} onopenrfd={openRfd} />
        </div>
      {/if}
      {#if !(docExpanded && docOpen && !spread)}
        <div
          class="flow-pane"
          use:pinchZoom={flowZoomOpts}
        >
          <!-- The formatting ribbon lives at the top of the FLOW column, not
               spanning the whole window - so with the doc open it locks over the
               flow only and the doc gets its own full-height column beside it. -->
          {#if sheet || spread}
            <!-- Settings → Appearance → Toolbar: Traditional / Retro (the icon
                 bar, retro is a skin on it) or Simple (word buttons). -->
            {@const Bar = settings.toolbarStyle === "simple" ? Ribbon : RibbonClassic}
            <Bar
              {spreadMode}
              onspread={setSpread}
              onsendspeech={sendSpeechToDoc}
              onsendcell={sendCellToDoc}
              onremove={removeCellAndDoc}
              ondocbold={() => docRef?.toggleBold()}
              ondocitalic={() => docRef?.toggleItalic()}
              ondoccolor={(hex) => docRef?.setDocColor(hex)}
              ondocfontsize={(d) => docRef?.bumpDocFontSize(d)}
            />
          {/if}
          {#if spread && round}
            <SpreadView
              sheets={round.sheets}
              hidden={hiddenInSpread}
              direction={spreadMode === "horizontal" ? "horizontal" : "vertical"}
              ontoggle={toggleSheetOnDesk}
              onset={(h) => (hiddenInSpread = h)}
            />
          {:else if !sheet}
            <!-- No page yet: the manage panel (left) is where pages are made. -->
            <div class="no-page">
              <p>No pages yet.</p>
              {#if !manageOpen}
                <button class="no-page-btn" onclick={() => (manageOpen = true)}>☰ Manage this flow</button>
              {:else}
                <p class="no-page-hint">Add a page in the panel on the left, or import a speech doc.</p>
              {/if}
            </div>
          {:else}
            <!-- Zoom applies to the single main flow only (WebView2/Chromium
                 `zoom`); the spread view zooms its own panels independently. -->
            <div class="zoom-wrap" style="zoom: {settings.zoom}">
              {#if sheet.kind === "cx"}
                <CxGrid {sheet} onopen={openSheet} />
              {:else}
                <Grid {sheet} />
              {/if}
            </div>
          {/if}
          {#if round && settings.smartBlocksEnabled}
            <SmartTray
              onjump={(sheetId, row, col) => {
                openSheet(sheetId);
                store.cursor = { row, col };
              }}
              onsendpages={sendPagesToDoc}
            />
          {/if}
        </div>
      {/if}

      {#if showRfd && round}
        <RfdPanel onclose={() => (showRfd = false)} />
      {/if}

      {#if docOpen}
        {#if !docExpanded}
          <div class="doc-divider" onpointerdown={startDocResize} role="separator" aria-orientation="vertical"></div>
        {/if}
        <!-- svelte-ignore a11y_no_static_element_interactions -->
        <div class="doc-pane" data-tour-panel="doc" class:drag-over={docDragOver} style={docExpanded ? "flex:1" : `width: ${docWidth}px`}
          ondragover={onDocDragOver} ondragleave={onDocDragLeave} ondrop={onDocDrop}>
          <div class="doc-tabs" class:trad={settings.toolbarStyle !== "simple"} class:retro={settings.toolbarStyle === "retro"}>
            {#each docsStore.docs as d (d.id)}
              {@const out = docBridge.isPoppedOut(d.id)}
              <div class="doc-tab" class:active={d.id === docsStore.activeId && !out} class:out>
                {#if renamingDocId === d.id}
                  <!-- svelte-ignore a11y_autofocus -->
                  <input
                    class="doc-tab-rename"
                    value={d.name}
                    autofocus
                    onblur={(e) => renameDoc(d.id, e.currentTarget.value)}
                    onkeydown={(e) => {
                      if (e.key === "Enter") renameDoc(d.id, e.currentTarget.value);
                      if (e.key === "Escape") renamingDocId = null;
                    }}
                  />
                {:else}
                  {@const isSpeech = d.id === docsStore.speechDocId}
                  <button
                    class="doc-tab-star"
                    class:on={isSpeech}
                    title={isSpeech ? "Speech doc" : "Set as speech doc"}
                    onclick={() => makeSpeechDoc(d.id)}
                  >{isSpeech ? "★" : "☆"}</button>
                  <button class="doc-tab-name" onclick={() => docTabClick(d.id)} ondblclick={() => (renamingDocId = d.id)} title={out ? "Open in its own window" : "Double-click to rename"}>{d.name}</button>
                  {#if d.share}<span class="doc-tab-shared" title="Shared with your partner"><Icon name="users" /></span>{/if}
                  {#if out}
                    <button class="doc-tab-icon" title="Dock back" onclick={() => dockDoc(d.id)}>⤓</button>
                  {:else}
                    <button class="doc-tab-icon" title="Pop out" onclick={() => popOutDoc(d.id)}>⇱</button>
                  {/if}
                  <button class="doc-tab-x" title="Close doc" onclick={() => closeDoc(d.id)}>×</button>
                {/if}
              </div>
            {/each}
            <button class="doc-tab-add" onclick={newDoc} title="New doc">＋</button>
            <button class="doc-tab-open" onclick={openDocx} title="Open .docx"><Icon name="folder-open" /> Open</button>
            <ShareButton docId={docsStore.activeId} name={docsStore.docs.find((d) => d.id === docsStore.activeId)?.name ?? "Speech"} getDoc={() => docRef?.getDoc() ?? null} />
            {#if docsStore.closed.length}
              <select
                class="doc-tab-reopen"
                title="Reopen a closed doc"
                aria-label="Reopen a closed doc"
                value=""
                onchange={(e) => { const id = e.currentTarget.value; e.currentTarget.value = ""; if (id) void reopenDoc(id); }}
              >
                <option value="" disabled>Closed</option>
                {#each docsStore.closed as d (d.id)}<option value={d.id}>{d.name}</option>{/each}
              </select>
            {/if}
            {#if docStatus}<span class="doc-tab-status">{docStatus}{#if docStatusAction}<button class="doc-tab-undo" onclick={docStatusAction.run}>{docStatusAction.label}</button>{/if}</span>{/if}
          </div>
          <div class="doc-editor-wrap">
            {#if docsReady}
              {#key docKey}
                <SpeechDoc
                  bind:this={docRef}
                  initialDoc={activeContent}
                  docId={docsStore.activeId}
                  onchange={onDocChange}
                  docName={docsStore.docs.find((d) => d.id === docsStore.activeId)?.name ?? ""}
                  expanded={docExpanded}
                  poppedOut={false}
                  onexpand={() => (docExpanded = !docExpanded)}
                  onpopout={popOutActiveDoc}
                  onTilde={docsStore.activeId !== docsStore.speechDocId ? (nodes) => void routeToSpeech(nodes) : null}
                  onTildeCursor={docsStore.activeId !== docsStore.speechDocId ? (nodes) => void routeToSpeech(nodes, true) : null}
                  onToFlow={linesToFlow}
                  onsaved={(id, name) => docsStore.rename(id, name)}
                />
              {/key}
            {/if}
          </div>
        </div>
      {/if}
    </div>

    {#if settings.tabsPosition === "bottom"}{@render tabs()}{/if}

    {#if tabMenu}
      <div class="ctx-backdrop" role="presentation"
        onclick={() => (tabMenu = null)} oncontextmenu={(e) => { e.preventDefault(); tabMenu = null; }}></div>
      {@const menuId = tabMenu.id}
      <div class="ctx-menu" class:ready={menuReady} bind:this={menuEl}>
        <button onclick={() => startRenameTab(menuId)}>Rename</button>
        <button class="danger" onclick={() => deleteTab(menuId)}>Delete flow</button>
      </div>
    {/if}

    {#if addingSheet}
      <div
        class="modal-backdrop"
        onclick={() => (addingSheet = false)}
        onkeydown={(e) => e.key === "Escape" && (addingSheet = false)}
        role="presentation"
      >
        <div
          class="modal"
          onclick={(e) => e.stopPropagation()}
          onkeydown={onNewSheetKey}
          role="dialog"
          tabindex="-1"
        >
          <h3>New flow</h3>
          {#if !newSheetKind}
            <div class="kind-pick">
              {#each NEW_KINDS as k, i (k.kind)}
                {#if i === 0}
                  <button class="seg" use:focusEl onclick={() => pickNewKind(k.kind)}>{k.label}</button>
                {:else}
                  <button class="seg" onclick={() => pickNewKind(k.kind)}>{k.label}</button>
                {/if}
              {/each}
            </div>
            <p class="kind-note">What is this page? (or press 1–4)</p>
          {:else}
            <input
              use:focusSelect
              placeholder={newSheetKind === "offcase"
                ? "Title (e.g. Cap K, Econ DA, T-Subsets)"
                : newSheetKind === "case"
                  ? "Title (e.g. Warming, Econ)"
                  : "Title"}
              bind:value={newSheetTitle}
              onkeydown={(e) => e.key === "Enter" && createSheet()}
            />
            <div class="new-actions">
              <button class="back" onclick={() => (newSheetKind = null)}>← Back</button>
              <button class="primary" onclick={createSheet}>Create {NEW_KINDS.find((k) => k.kind === newSheetKind)?.label}</button>
            </div>
          {/if}
        </div>
      </div>
    {/if}

    {#if showSettings}
      <SettingsPanel onclose={() => (showSettings = false)} />
    {/if}

    {#if showDocSearch}
      <DocSearch
        onclose={() => (showDocSearch = false)}
        onappenddoc={(node) => void ensureDocOpen().then(() => appendToDoc(node))}
        onappendcm={(nodes) => void ensureDocOpen().then(() => docRef?.appendCMNodes(nodes))}
      />
    {/if}

    {#if showManual}
      <Manual start={manualStart} onclose={() => { showManual = false; manualStart = undefined; }} />
    {/if}

    {#if showQuickCards}
      <QuickCardsPanel onclose={() => (showQuickCards = false)} />
    {/if}

    {#if showTimer}
      <Timer
        initial={timerHandoff}
        onclose={() => { showTimer = false; timerHandoff = null; }}
        onpopout={popOutTimer}
      />
    {/if}

    {#if showBank}
      <ArgBank onclose={() => (showBank = false)} />
    {/if}

    {#if showPartner}
      <PartnerPanel onclose={() => (showPartner = false)} />
    {/if}

    <!-- A partner asking to be let in must be seen even with the panel shut. -->
    {#if session.pending && !showPartner}
      <button class="join-toast" onclick={() => (showPartner = true)}>
        <strong>{session.pending.email}</strong> {session.pending.back ? "is still in this flow - reconnect" : "wants to join your flow - review"}
      </button>
    {/if}
    {#if docShare.offers.length || docShare.notice}
      <div class="doc-offers" class:raised={!!session.pending && !showPartner}>
        {#each docShare.offers as o (o.sh)}
          <div class="doc-offer" role="alert">
            <span><strong>{o.who}</strong> {o.tooNew ? "is sharing a doc, but it needs a newer Nimbus. Update to open it." : "wants to share a doc with you:"} {#if !o.tooNew}<strong>{o.name}</strong>{/if}</span>
            <span class="doc-offer-btns">
              {#if !o.tooNew}<button class="yes" onclick={() => void acceptDoc(o)}>Open it</button>{/if}
              <button onclick={() => docShare.decline(o)}>Not now</button>
            </span>
          </div>
        {/each}
        {#if docShare.notice}<div class="doc-offer">{docShare.notice}</div>{/if}
      </div>
    {/if}

    {#if sendFlash}
      <div class="send-flash">{sendFlash}</div>
    {/if}

    {#if showHelp}
      <HowDoI
        onclose={() => (showHelp = false)}
        onrun={runHowTo}
        onmanual={(sec) => { showHelp = false; manualStart = sec; showManual = true; }}
      />
    {/if}
  </div>
{/if}

<style>
  .flow-view {
    display: flex;
    flex-direction: column;
    height: 100vh;
  }
  .topbar {
    display: flex;
    align-items: center;
    gap: 4px 10px;
    padding: 6px 10px;
    border-bottom: 1px solid var(--border);
    background: var(--bg);
  }
  /* ⚠ Never clips (Adam): on a smaller or scaled screen "How do I…" ran off
     the right edge. `topStep` (FlowView script) gives up one thing at a time
     and stops as soon as the bar fits; it wraps only if even the icons don't.
     Measured, not a fixed width - a fixed breakpoint hid the words on screens
     that had room for them. */
  .topbar.tight { column-gap: 5px; }
  .topbar.tight .send-to-label { display: none; }
  .topbar.no-meta .meta { display: none; }
  .btn-lbl.off { display: none; }
  .topbar.wrap { flex-wrap: wrap; }
  .topbar.wrap .spacer { display: none; }
  /* Compact: no round-name/meta, tighter padding + smaller controls, so the
     bar shrinks to just the buttons and gives the flow more vertical room. */
  .topbar.compact {
    gap: 4px;
    padding: 1px 6px;
  }
  .topbar.compact .icon-btn {
    width: 20px;
    height: 20px;
    font-size: 11px;
    padding: 0;
    border-radius: 50%;
  }
  .back {
    background: none;
    border: none;
    color: var(--text-dim);
    font-size: 16px;
    cursor: pointer;
  }
  .docsw {
    display: inline-flex;
    gap: 2px;
    margin-left: 10px;
    padding: 2px;
    border: 1px solid var(--border);
    border-radius: 7px;
  }
  /* A foreign flow reads differently when it is the one selected, so you can
     never be unsure whose page a keystroke is going onto. */
  .docsw .seg.on.theirs {
    background: color-mix(in srgb, #2e8b57 22%, transparent);
    border-color: #2e8b57;
    color: #2e8b57;
  }
  /* The round name and its meta line are the ELASTIC part of the bar: they give
     way first, because a truncated tournament name still tells you where you
     are, while a clipped button cannot be clicked at all. Everything to the
     right of the spacer refuses to shrink for the same reason. */
  .round-name {
    font-weight: 600;
    font-size: 15px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
    font-family: inherit;
    color: var(--text);
    background: transparent;
    border: none;
    border-radius: 6px;
    padding: 3px 4px;
  }
  /* Looks like a field so it reads as renamable: outline, pencil, and the
     accent ring while editing. */
  .name-box {
    display: inline-flex; align-items: center; gap: 5px; min-width: min-content;
    padding: 1px 3px 1px 9px; border: 1.5px solid color-mix(in srgb, var(--accent) 35%, var(--border));
    border-radius: 8px; background: var(--panel); color: var(--text-dim); cursor: text;
  }
  .round-name::placeholder { color: var(--text-dim); font-weight: 500; }
  /* A new flow waiting for its name: the outline breathes in the accent so the
     eye goes here first. Steady for reduced-motion users. */
  .name-box.waiting {
    border-color: var(--accent); color: var(--accent);
    animation: name-wait 1.4s ease-in-out infinite;
  }
  @keyframes name-wait {
    0%, 100% { box-shadow: 0 0 0 0 color-mix(in srgb, var(--accent) 0%, transparent); }
    50% { box-shadow: 0 0 0 4px color-mix(in srgb, var(--accent) 30%, transparent); }
  }
  @media (prefers-reduced-motion: reduce) { .name-box.waiting { animation: none; } }
  .name-box:hover { border-color: color-mix(in srgb, var(--accent) 50%, var(--border)); }
  .name-box:focus-within { border-color: var(--accent); color: var(--accent); }
  .topbar.compact .name-box { padding-left: 5px; }
  .topbar.compact .round-name, .topbar.compact .name-sizer { font-size: 12px; padding-block: 0; }
  /* ⚠ The name box needs a FLOOR. With min-width: 0 it was the only thing in
     the bar that could shrink, so it soaked up every pixel of overflow - the
     bar never measured as "over", the button names never made room for it,
     and the name got crushed to one letter ("P.") while you typed in it
     (Adam, Dec 2026: renaming only worked after turning on the compact bar).
     With a floor the bar overflows instead, and topStep makes room. While
     you're typing in it, it gets wider still so you can see the whole name. */
  .name-fit { display: inline-grid; min-width: min(14ch, 30vw); max-width: 34ch; flex-shrink: 1; }
  .name-box.waiting .name-fit { min-width: min(17ch, 30vw); }
  .name-box:focus-within .name-fit { min-width: min(26ch, 45vw); max-width: 48ch; }
  .name-fit > * { grid-area: 1 / 1; }
  .name-sizer {
    visibility: hidden; white-space: pre; overflow: hidden;
    font-weight: 600; font-size: 15px; padding: 3px 4px;
  }
  .name-fit .round-name { width: 100%; box-sizing: border-box; }
  .round-name:focus { outline: none; }
  .meta {
    color: var(--text-dim);
    font-size: 12px;
    min-width: 0;
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }
  .topbar .icon-btn,
  .topbar .send-to,
  .topbar .docsw,
  .topbar .back {
    flex-shrink: 0;
  }
  .spacer {
    flex: 1;
  }
  /* Send-to target switch. Lives in the top bar because it changes where every
     ` / Send to Doc lands, and you flip it between rounds, not inside Settings. */
  .send-to {
    display: flex;
    align-items: center;
    gap: 4px;
    margin-right: 4px;
  }
  .send-to-label {
    font-size: 11px;
    color: var(--text-dim);
    margin-right: 2px;
  }
  .seg {
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--text-dim);
    border-radius: 6px;
    padding: 3px 9px;
    font-size: 11px;
    font-weight: 600;
    cursor: pointer;
  }
  .seg.on {
    border-color: var(--accent);
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 12%, var(--bg));
  }
  .send-flash {
    position: fixed;
    bottom: 18px;
    left: 50%;
    transform: translateX(-50%);
    z-index: 60;
    background: var(--panel);
    border: 1px solid var(--accent);
    color: var(--text);
    border-radius: 999px;
    padding: 6px 16px;
    font-size: 12px;
    font-weight: 600;
    box-shadow: 0 6px 20px rgba(0, 0, 0, 0.3);
    pointer-events: none;
  }
  .cm-doc {
    max-width: 190px;
    border: 1px solid var(--border);
    background: var(--bg);
    color: var(--text);
    border-radius: 6px;
    padding: 3px 6px;
    font-size: 11px;
  }
  .topbar.compact .send-to-label { display: none; }
  /* Icon + word. The bar had a great deal of unused width in the middle and a
     row of unlabelled glyphs on the right, so nobody found partner flowing
     without being told what 👤 was. The word is the discoverable part; the icon
     is what you aim at once you know. Compact mode drops back to circles. */
  .icon-btn {
    background: none;
    border: 1px solid var(--border);
    color: var(--text-dim);
    border-radius: 999px;
    height: 24px;
    cursor: pointer;
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 5px;
    padding: 0 9px 0 8px;
    line-height: 1;
    white-space: nowrap;
  }
  /* No label (the compact toggle, or a name that gave way): a circle. */
  .icon-btn:not(:has(.btn-lbl:not(.off))) {
    width: 24px;
    padding: 0;
    border-radius: 50%;
  }
  .btn-lbl {
    font-size: 11px;
    letter-spacing: 0.01em;
  }
  /* ⚠ Compact is a splitscreen/second-monitor size - the words go, and every
     button returns to the 20px circle it was before labels existed. Measured at
     1366 and 1024 wide; see the note on .topbar.compact. */
  .topbar.compact .btn-lbl { display: none; }
  /* A live partner session is worth seeing without opening anything. */
  .icon-btn.live {
    border-color: #2e8b57;
    color: #2e8b57;
    background: color-mix(in srgb, #2e8b57 16%, transparent);
  }
  /* A partner flow that is NOT connected. Deliberately loud: the failure this
     replaces was silent, and red next to the green "live" state is the whole
     point - you must be able to tell them apart at a glance, mid-speech,
     without reading the label. */
  .icon-btn.trouble {
    border-color: #d1453b;
    color: #d1453b;
    background: color-mix(in srgb, #d1453b 16%, transparent);
  }
  /* Partner minimized / quiet but still connected: calm grey with a soft green
     edge - nothing is wrong, so nothing should look like a warning. */
  .icon-btn.away {
    border-color: color-mix(in srgb, #2e8b57 45%, var(--border));
    color: var(--text-dim);
  }
  /* Connected but lagging: amber, blinking, so a slow link is noticed without
     being mistaken for a dead one. Holds steady for reduced-motion users. */
  .icon-btn.lagging {
    border-color: #c9920e;
    color: #c9920e;
    background: color-mix(in srgb, #c9920e 18%, transparent);
    animation: partner-lag-blink 1.1s ease-in-out infinite;
  }
  @keyframes partner-lag-blink {
    0%, 100% { opacity: 1; }
    50% { opacity: 0.35; }
  }
  @media (prefers-reduced-motion: reduce) {
    .icon-btn.lagging { animation: none; }
  }
  .doc-offers {
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 71;
    display: flex;
    flex-direction: column;
    gap: 8px;
    width: min(330px, calc(100vw - 32px));
  }
  .doc-offers.raised { bottom: 72px; }
  .doc-offer {
    background: var(--panel);
    border: 1px solid var(--accent);
    border-left: 4px solid var(--accent);
    border-radius: 8px;
    padding: 10px 14px;
    font-size: 13px;
    line-height: 1.4;
    color: var(--text);
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.25);
    overflow-wrap: anywhere;
  }
  .doc-offer-btns { display: flex; gap: 8px; margin-top: 8px; }
  .doc-offer-btns button {
    background: var(--bg);
    border: 1px solid var(--border);
    border-radius: 6px;
    color: var(--text);
    font: inherit;
    font-size: 12px;
    padding: 5px 12px;
    cursor: pointer;
  }
  .doc-offer-btns button:hover { border-color: var(--accent); }
  .doc-offer-btns .yes { background: var(--accent); border-color: var(--accent); color: #fff; font-weight: 600; }
  .join-toast {
    position: fixed;
    right: 16px;
    bottom: 16px;
    z-index: 70;
    background: var(--panel);
    border: 1px solid var(--accent);
    border-left: 4px solid var(--accent);
    border-radius: 8px;
    padding: 10px 14px;
    font-size: 13px;
    color: var(--text);
    cursor: pointer;
    box-shadow: 0 6px 24px rgba(0, 0, 0, 0.25);
  }
  .icon-btn.active {
    background: color-mix(in srgb, var(--accent) 18%, transparent);
    border-color: var(--accent);
    color: var(--accent);
  }
  /* Split workspace */
  .workspace {
    flex: 1;
    display: flex;
    overflow: hidden;
    min-height: 0;
  }
  /* The manage panel (pages, RFD, import, save): a third of the flow width. */
  .manage-pane {
    flex: 0 1 33.333%; min-width: min(270px, 50%); max-width: 520px;
    position: relative; display: flex; flex-direction: column; min-height: 0;
    border-right: 1px solid var(--border);
    background: var(--bg);
  }
  .manage-x {
    position: absolute; top: 10px; left: 10px; z-index: 3;
    background: none; border: none; color: var(--text-dim); cursor: pointer;
    font-size: 14px; padding: 2px 6px; border-radius: 6px;
  }
  .manage-x:hover { color: var(--text); background: var(--panel); }
  .no-page {
    flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center;
    gap: 10px; color: var(--text-dim); font-size: 14px;
  }
  .no-page p { margin: 0; }
  .no-page-hint { font-size: 13px; }
  .no-page-btn {
    background: var(--panel); border: 1px solid var(--border); color: var(--text);
    border-radius: 8px; padding: 7px 14px; font-size: 13px; font-weight: 600;
    font-family: inherit; cursor: pointer;
  }
  .no-page-btn:hover { border-color: var(--accent); }
  /* ⚠ The flow keeps a floor and the side panels give way. With min-width: 0,
     the RFD and the speech doc together squeezed it to a 60px sliver. */
  .flow-pane {
    flex: 1;
    min-width: min(280px, 45%);
    display: flex;
    flex-direction: column;
    overflow: hidden;
  }
  .zoom-wrap {
    flex: 1;
    min-height: 0;
    display: flex;
    flex-direction: column;
  }
  .doc-divider {
    position: relative;
    width: 6px;
    background: var(--border);
    cursor: col-resize;
    flex-shrink: 0;
    transition: background 0.15s;
  }
  /* Grip dots so the drag handle is obviously grabbable. */
  .doc-divider::before {
    content: "";
    position: absolute;
    top: 50%;
    left: 50%;
    transform: translate(-50%, -50%);
    width: 2px;
    height: 26px;
    border-radius: 2px;
    background: color-mix(in srgb, var(--text-dim) 55%, transparent);
  }
  .doc-divider:hover { background: var(--accent); }
  .doc-divider:hover::before { background: #fff; }
  .doc-pane {
    flex-shrink: 1;
    display: flex;
    flex-direction: column;
    overflow: hidden;
    min-width: min(240px, 50%);
    position: relative;
  }
  .doc-pane.drag-over::after {
    content: "Drop a .docx to open it";
    position: absolute;
    inset: 6px;
    z-index: 40;
    display: flex;
    align-items: center;
    justify-content: center;
    font-size: 14px;
    font-weight: 600;
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 12%, var(--panel));
    border: 2px dashed var(--accent);
    border-radius: 8px;
    pointer-events: none;
  }
  /* Doc tabs (multiple speech docs) */
  /* Real tabs: the open doc's tab joins the toolbar under it. */
  .doc-tabs {
    display: flex;
    align-items: flex-end;
    flex-wrap: wrap; /* never scrolls: a long row of docs takes a second line */
    gap: 3px 2px;
    padding: 5px 6px 0;
    background: color-mix(in srgb, var(--panel) 55%, var(--bg));
    border-bottom: 1px solid var(--border);
    border-left: 1px solid var(--border);
    flex-shrink: 0;
  }
  .doc-tab {
    display: flex;
    align-items: center;
    border: 1px solid transparent;
    border-bottom: none;
    border-radius: 7px 7px 0 0;
    background: transparent;
    overflow: hidden;
    flex-shrink: 0;
    max-width: 180px;
    margin-bottom: -1px;
    padding-bottom: 1px;
  }
  .doc-tab:hover { background: color-mix(in srgb, var(--accent) 8%, var(--panel)); }
  .doc-tab.active { border-color: var(--border); background: var(--panel); }
  .doc-tabs > :not(.doc-tab) { align-self: center; margin-bottom: 4px; }
  .doc-tab-star {
    background: none;
    border: none;
    color: var(--text-dim);
    font-size: 13px;
    line-height: 1;
    padding: 4px 2px 4px 6px;
    cursor: pointer;
    opacity: 0.55;
  }
  .doc-tab-star:hover { opacity: 1; }
  .doc-tab-star.on { color: #f5b301; opacity: 1; }
  .doc-tab-name {
    background: none;
    border: none;
    color: var(--text);
    font-size: 12px;
    padding: 4px 8px;
    cursor: pointer;
    font-family: inherit;
    white-space: nowrap;
    overflow: hidden;
    text-overflow: ellipsis;
    max-width: 150px;
  }
  .doc-tab.active .doc-tab-name { font-weight: 600; }
  .doc-tab-x {
    background: none;
    border: none;
    color: var(--text-dim);
    font-size: 14px;
    line-height: 1;
    padding: 0 6px 0 0;
    cursor: pointer;
  }
  .doc-tab-x:hover { color: var(--mark-dropped, #c0392b); }
  .doc-tab-icon {
    background: none;
    border: none;
    color: var(--text-dim);
    font-size: 12px;
    line-height: 1;
    padding: 0 2px;
    cursor: pointer;
  }
  .doc-tab-icon:hover { color: var(--accent); }
  .doc-tab-shared { color: var(--accent); font-size: 11px; line-height: 1; padding-right: 3px; flex-shrink: 0; }
  .doc-tab.out { opacity: 0.7; border-style: dashed; }
  .doc-tab.out .doc-tab-name { font-style: italic; }
  .doc-tab-rename {
    background: var(--bg);
    border: none;
    color: var(--text);
    font-size: 12px;
    padding: 4px 8px;
    outline: none;
    font-family: inherit;
    max-width: 160px;
  }
  .doc-tab-add, .doc-tab-open {
    background: none;
    border: 1px solid transparent;
    border-radius: 6px;
    color: var(--text);
    font-size: 12px;
    padding: 4px 8px;
    cursor: pointer;
    flex-shrink: 0;
    font-family: inherit;
  }
  .doc-tab-add:hover, .doc-tab-open:hover { background: color-mix(in srgb, var(--accent) 10%, var(--panel)); }
  .doc-tab-status { font-size: 11px; color: var(--text-dim); margin-left: 4px; }
  .doc-tab-undo {
    margin-left: 6px;
    background: none;
    border: none;
    padding: 0;
    color: var(--accent);
    font: inherit;
    font-weight: 600;
    text-decoration: underline;
    cursor: pointer;
  }
  .doc-tab-reopen {
    background: none;
    border: 1px solid transparent;
    border-radius: 6px;
    color: var(--text-dim);
    font-size: 12px;
    padding: 3px 2px 3px 6px;
    width: 72px;
    cursor: pointer;
  }
  .doc-tab-reopen:hover { background: color-mix(in srgb, var(--accent) 10%, var(--panel)); }
  .doc-editor-wrap { flex: 1; min-height: 0; display: flex; }
  .doc-editor-wrap > :global(.speech-doc) { flex: 1; min-width: 0; }
  /* Excel-style sheet tab strip: flat joined tabs with dividers */
  .tabs {
    display: flex;
    gap: 0;
    padding: 0;
    overflow-x: auto;
    border-bottom: 1px solid var(--border);
    background: var(--panel);
    flex-shrink: 0;
  }
  .tabs.bottom {
    border-bottom: none;
    border-top: 1px solid var(--border);
  }
  .tab {
    background: transparent;
    border: none;
    border-right: 1px solid var(--border);
    border-radius: 0;
    /* Tab text takes the sheet's color, like your template's blue/red pages */
    color: var(--stripe, var(--text-dim));
    /* Inactive tabs recede - no stripe, half opacity - so the current sheet
     * reads unambiguously. */
    opacity: 0.5;
    /* Settings → Sheet tabs → Size. Falls back to the 1.3.0 values so the bar
     * still renders if the property is ever missing. */
    padding: var(--tab-pad, 12px 24px);
    font-size: var(--tab-font, 14px);
    font-weight: 600;
    letter-spacing: 0.03em;
    cursor: pointer;
    white-space: nowrap;
    user-select: none;
    -webkit-user-select: none;
    box-sizing: border-box;
  }
  .tab:hover {
    opacity: 0.85;
    background: color-mix(in srgb, var(--bg) 50%, var(--panel));
  }
  /* Active tab: full opacity, heavier, tinted in its own sheet color, with a
   * 3px accent bar on the edge facing the grid (top when tabs sit at the
   * bottom, bottom when they sit at the top). */
  .tab.active {
    opacity: 1;
    font-weight: 800;
    background: color-mix(in srgb, var(--stripe, var(--accent)) 12%, var(--bg));
    box-shadow: inset 0 3px 0 var(--stripe, var(--accent));
  }
  .tabs.bottom .tab.active {
    box-shadow: inset 0 3px 0 var(--stripe, var(--accent));
  }
  .tabs:not(.bottom) .tab.active {
    box-shadow: inset 0 -3px 0 var(--stripe, var(--accent));
  }
  .tab.dragging {
    opacity: 0.35;
  }
  .tab.spread-hidden {
    opacity: 0.4;
  }
  .tab-rename {
    background: var(--bg);
    border: 1px solid var(--accent);
    color: var(--text);
    border-radius: 4px;
    padding: 1px 6px;
    font-size: 12px;
    width: 110px;
  }
  .ctx-backdrop {
    position: fixed;
    inset: 0;
    z-index: 30;
  }
  .ctx-menu {
    position: fixed;
    left: 0;
    top: 0;
    max-height: calc(100vh - 16px);
    overflow-y: auto;
    overscroll-behavior: contain;
    z-index: 31;
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 7px;
    padding: 4px;
    box-shadow: 0 8px 24px rgba(0, 0, 0, 0.3);
    display: flex;
    flex-direction: column;
    min-width: 130px;
    opacity: 0; /* hidden until clamped into the viewport */
  }
  .ctx-menu.ready {
    opacity: 1;
  }
  .ctx-menu button {
    background: none;
    border: none;
    color: var(--text);
    text-align: left;
    padding: 6px 10px;
    font-size: 13px;
    border-radius: 4px;
    cursor: pointer;
  }
  .ctx-menu button:hover {
    background: color-mix(in srgb, var(--accent) 15%, var(--panel));
  }
  .ctx-menu .danger {
    color: var(--mark-dropped);
  }
  .tab.drag-before {
    box-shadow:
      inset 3px 0 0 var(--accent),
      inset 0 2px 0 var(--stripe, transparent);
  }
  .tab.drag-after {
    box-shadow:
      inset -3px 0 0 var(--accent),
      inset 0 2px 0 var(--stripe, transparent);
  }
  .tab.home-tab,
  .tab.new {
    font-weight: 400;
  }
  .tab-num {
    color: var(--text-dim);
    font-size: 10px;
    margin-right: 5px;
    opacity: 0.7;
  }
  .modal-backdrop {
    position: fixed;
    inset: 0;
    background: rgba(0, 0, 0, 0.5);
    display: flex;
    align-items: center;
    justify-content: center;
    z-index: 10;
  }
  .modal {
    background: var(--panel);
    border: 1px solid var(--border);
    border-radius: 8px;
    padding: 20px;
    display: flex;
    flex-direction: column;
    gap: 12px;
    min-width: 320px;
  }
  .modal h3 {
    margin: 0;
    font-size: 14px;
  }
  .kind-pick {
    display: flex;
    gap: 8px;
  }
  .kind-pick .seg {
    flex: 1;
    padding: 6px 10px;
    font-size: 12px;
    text-align: center;
  }
  .kind-note {
    margin: -4px 0 0;
    font-size: 11px;
    color: var(--text-dim);
  }
  .new-actions {
    display: flex;
    gap: 8px;
  }
  .new-actions .primary {
    flex: 1;
  }
  .new-actions .back {
    background: none;
    border: 1px solid var(--border);
    color: var(--text-dim);
    border-radius: 4px;
    padding: 6px 10px;
    cursor: pointer;
  }
  .tab-cx-count {
    margin-left: 5px;
    font-size: 10px;
    padding: 0 5px;
    border-radius: 8px;
    background: var(--border);
    color: var(--text-dim);
  }
  .modal input {
    background: var(--bg);
    border: 1px solid var(--border);
    color: var(--text);
    border-radius: 4px;
    padding: 6px 8px;
    font-size: 13px;
  }
  .primary {
    background: var(--accent);
    border: none;
    color: #fff;
    border-radius: 4px;
    padding: 6px;
    cursor: pointer;
    font-weight: 600;
  }
</style>
