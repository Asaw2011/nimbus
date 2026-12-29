<script lang="ts" module>
  import type { RoundMeta as LastRoundMeta } from "../model/types";
  import type { FlowFile as LastFlowFile, Tournament as LastTournament } from "../model/tournaments.svelte";
  // The dashboard is unmounted while a flow is open. What it last showed is kept
  // here so returning home paints at once, instead of every tournament flashing
  // open and "Empty" for the second the folder scan takes. Display only - every
  // open still goes through the real file, and the rescan on mount replaces
  // these. Memory only, never saved (collapse state is session-only by design).
  let lastFlows: Record<string, LastFlowFile[]> | null = null;
  let lastRounds: LastRoundMeta[] | null = null;
  let lastCollapsed: string[] | null = null;
  // The home library too: "Recent flows" only renders once it is known, and
  // finding it means the whole folder setup below, so without this the section
  // popped in a beat after everything else.
  let lastHome: LastTournament | null = null;
  let lastHomeDir = "";
  /** The one-time setup in onMount (home folder, migrations, examples) has run
   *  this session; later mounts only rescan. */
  let setupDone = false;
  /** Which half of the home screen was up, so leaving a flow opened from the
   *  list lands back on the list. Every launch starts on Start flowing. */
  let lastPage: "start" | "flows" = "start";
</script>

<script lang="ts">
  import { onMount } from "svelte";
  import { fitInView } from "$lib/util/fitInView";
  import type { Round, RoundMeta, Side, SpeechTemplate } from "../model/types";
  import { splitForSide } from "../model/templates";
  import { listRounds, loadRound, saveRound, deleteRound } from "../model/persist";
  import { openFromFile, convertFlowFile, openPath } from "../model/filedoc.svelte";
  import { tournaments, FLOWS_SUB, type Tournament, type FlowFile } from "../model/tournaments.svelte";
  import { store } from "../model/round.svelte";
  import { settings } from "../model/settings.svelte";
  import SettingsPanel from "./SettingsPanel.svelte";
  import Manual from "./Manual.svelte";
  import JudgeSearch from "./JudgeSearch.svelte";
  import Icon from "./Icon.svelte";
  import { APP_VERSION } from "../model/minversion";
  import { doing, mark } from "../model/activity";

  let { onopen }: { onopen: () => void } = $props();

  const version = APP_VERSION;
  /** The home screen is two pages: "start" (Start flowing) and "flows" (the
   *  tournaments and recent flows), behind the View flows button. */
  let page = $state<"start" | "flows">(lastPage);
  let contentEl = $state<HTMLDivElement>();
  function goTo(to: "start" | "flows") {
    choosing = null;
    status = "";
    page = lastPage = to;
    if (contentEl) contentEl.scrollTop = 0;
  }
  let showManual = $state(false);
  let showJudges = $state(false);

  // The home flow library: a folder auto-created in Documents where every loose
  // flow lives, so flows are organized on disk with no "Save As" step. It is NOT
  // shown under TOURNAMENTS (it's the broad home, not a tournament); tournaments
  // are the sub-folders inside its `tournaments/` folder.
  const LIBRARY_NAME = "Nimbus";
  // Pre-rename name, migrated to LIBRARY_NAME on first launch of this build.
  const OLD_LIBRARY_NAME = "Nimbus Flows";
  // Sub-folder of the home library whose child folders are the tournaments.
  const TOURNEYS_SUB = "tournaments";
  let homeTourney = $state<Tournament | null>(lastHome);
  /** Absolute path of the home library's `tournaments/` folder. */
  let homeTournamentsDir = $state(lastHomeDir);
  $effect(() => {
    lastHome = homeTourney;
    lastHomeDir = homeTournamentsDir;
  });

  /** Tournaments shown under the TOURNAMENTS heading - everything except the
   *  home library itself, which gets its own section at the top. */
  const tourneyList = $derived(
    tournaments.list.filter((t) => t.id !== homeTourney?.id),
  );

  /** True for a flow the home scan found inside the `tournaments/` sub-folder -
   *  those belong to their tournament's section, not the home list. */
  function relUnderTournaments(rel?: string): boolean {
    const r = (rel ?? "").replace(/\\/g, "/").toLowerCase();
    return r === TOURNEYS_SUB || r.startsWith(TOURNEYS_SUB + "/");
  }

  // Seeded from the last visit (see the module script): coming back from a flow
  // used to start from nothing, so every tournament read "Empty" for the second
  // the folder scan took. The scan still runs and replaces these.
  let rounds: RoundMeta[] = $state(lastRounds ?? []); // every flow in app data
  let flowsByTourney = $state<Record<string, FlowFile[]>>(lastFlows ?? {});
  /** A folder scan has finished at least once - until then "Empty" can't be told
   *  from "not scanned yet", so the hint stays hidden. */
  let flowsScanned = $state(lastFlows !== null);
  $effect(() => {
    lastRounds = $state.snapshot(rounds) as RoundMeta[];
  });
  /** Tournaments folded down to just their name. Session-only (nothing is
   *  persisted) and seeded with every existing tournament on mount, so opening
   *  the app always shows a short, scannable list. A tournament you create or
   *  link during the session is left expanded - you just made it to put flows
   *  in it. */
  // Starts where the last mount left it (all folded), not all-open: the fold
  // used to land a beat after first paint, so every tournament flashed open.
  let collapsed = $state<string[]>(lastCollapsed ?? []);
  // Keep the folds the user makes, so a return from a flow shows them as left.
  $effect(() => {
    if (lastCollapsed !== null) lastCollapsed = [...collapsed];
  });
  let showSettings = $state(false);
  /** Which Settings tab to open on - set before opening to deep-link (e.g. the
   *  "Manage formats" link jumps straight to Flow & Formats). */
  let settingsTab = $state<string | undefined>(undefined);
  function openSettings(tab?: string) {
    settingsTab = tab;
    showSettings = true;
  }
  let converting = $state(false);
  let status = $state("");

  // Every format a new flow can start from - built-ins plus the user's own
  // custom templates - kept reactive so a template edited in Settings shows up
  // here without a reload.
  const templateChoices = $derived(settings.templateChoices());
  // The default speech format lives in settings (disk-backed), so whatever you
  // pick here is the primary option next time - no re-selecting Policy each run.
  function defaultTpl(): SpeechTemplate {
    return settings.newFlowTemplate();
  }

  // Which side you're flowing from is asked AFTER "Start flowing" (or a
  // tournament's "+ New flow"), not picked up front: it decides how many
  // columns the round has - every sheet stores a start-column index, so the
  // count can't change once sheets exist. "neutral" is solo flowing; picking a
  // side opts IN to partner lanes.
  /** The template as the round will actually be created - the chosen format's
   *  speech renames applied by `defaultTpl()`, then lanes split in. */
  function templateFor(side: Side): SpeechTemplate {
    return structuredClone(splitForSide(defaultTpl(), side)) as SpeechTemplate;
  }

  /**
   * The "who's flowing?" step. `home` is the main Start flowing button, which
   * swaps in place for the three choices; a tournament's "+ New flow" asks in a
   * small dialog instead, since that button can be far down the list.
   */
  let choosing = $state<{ home: true } | { home: false; t: Tournament } | null>(null);
  /** Second step of the question: Partner was picked, now Aff or Neg. */
  let partnerStep = $state(false);
  $effect(() => {
    if (!choosing) partnerStep = false;
  });
  function startFlowing() {
    if (page !== "start") goTo("start");
    choosing = { home: true };
  }
  function pickSide(side: Side) {
    const c = choosing;
    choosing = null;
    if (!c) return;
    if (c.home) void createRound(side);
    else void newFlowInTournament(c.t, side);
  }

  // ---- background contour lines -------------------------------------------
  // Two clusters of topographic rings, drawn once. Each ring is a circle whose
  // radius wobbles with a few low-frequency sines, and the phase drifts ring
  // to ring so they read as terrain rather than scaled copies of one shape.
  function contourPath(cx: number, cy: number, r: number, ph: number): string {
    const n = 72;
    const pts: [number, number][] = [];
    for (let i = 0; i < n; i++) {
      const a = (i / n) * Math.PI * 2;
      const k =
        1 +
        0.11 * Math.sin(3 * a + ph) +
        0.06 * Math.sin(5 * a + 1.7 * ph) +
        0.035 * Math.sin(8 * a + 2.3 * ph);
      pts.push([cx + Math.cos(a) * r * k * 1.25, cy + Math.sin(a) * r * k]);
    }
    // Closed Catmull-Rom spline through the points, as cubic Beziers.
    let d = `M${pts[0][0].toFixed(1)},${pts[0][1].toFixed(1)}`;
    for (let i = 0; i < n; i++) {
      const p0 = pts[(i - 1 + n) % n], p1 = pts[i], p2 = pts[(i + 1) % n], p3 = pts[(i + 2) % n];
      const c1x = p1[0] + (p2[0] - p0[0]) / 6, c1y = p1[1] + (p2[1] - p0[1]) / 6;
      const c2x = p2[0] - (p3[0] - p1[0]) / 6, c2y = p2[1] - (p3[1] - p1[1]) / 6;
      d += `C${c1x.toFixed(1)},${c1y.toFixed(1)} ${c2x.toFixed(1)},${c2y.toFixed(1)} ${p2[0].toFixed(1)},${p2[1].toFixed(1)}`;
    }
    return d + "Z";
  }
  // Each ring a slightly different blue: the accent at the centre of a
  // cluster, drifting ring by ring toward sky blue (top-left) or indigo
  // (bottom-right).
  const contours = [
    ...Array.from({ length: 11 }, (_, i) => ({
      d: contourPath(170, 170, 34 + i * 30, 0.6 + i * 0.22),
      mix: Math.round((i / 10) * 70),
      toward: "#38bdf8",
    })),
    ...Array.from({ length: 13 }, (_, i) => ({
      d: contourPath(1060, 690, 30 + i * 31, 2.1 + i * 0.18),
      mix: Math.round((i / 12) * 70),
      toward: "#6366f1",
    })),
  ];

  // New-tournament inline input
  let creatingTourney = $state(false);
  let tourneyName = $state("");
  /** Why the last create failed, shown in the New tournament panel. */
  let tourneyError = $state("");
  let tourneyBusy = $state(false);
  /** The tournament just created - flashed so you can see where it went. */
  let flashTourney = $state<string | null>(null);
  /** What the computer's file manager is called, for hovers and buttons. */
  const fileApp = settings.isMac ? "Finder" : "File Explorer";
  // Rename tournament inline
  let renamingTourney = $state<string | null>(null);
  let renameTourneyText = $state("");

  // Drag state - move a flow file (or an unfiled round) into a tournament
  let draggingFlow = $state<FlowFile | null>(null);
  let draggingRoundId = $state<string | null>(null);
  let dragOver = $state<string | null>(null);
  /** The tournament being dragged to a new position, and the one it is over.
   *  Kept apart from `draggingFlow`/`dragOver` because the two gestures land on
   *  the same element and mean opposite things - reorder vs. file into. */
  let draggingTourney = $state<string | null>(null);
  let tourneyOver = $state<string | null>(null);
  // Two-step delete confirms
  let confirmDelete = $state<string | null>(null);
  // Inline rename (keyed by file path or round id)
  let renamingKey = $state<string | null>(null);
  let renameText = $state("");

  function startRename(key: string, current: string) {
    renamingKey = key;
    renameText = current;
  }

  async function commitRenameFlow(file: FlowFile) {
    const name = renameText.trim();
    renamingKey = null;
    if (!name || name === flowTitle(file)) return;
    // A rejection here used to escape as an unhandled promise: the mirror was
    // never re-pointed and the list was never reloaded, leaving the dashboard
    // showing a file path that no longer existed. Always finish the bookkeeping,
    // and tell the user when a rename didn't work instead of failing silently.
    try {
      const to = await tournaments.renameFlow(file, name);
      if (to) await repointMirror(file.path, to, name);
    } catch (e) {
      status = `Couldn't rename "${file.name}": ${e instanceof Error ? e.message : e}`;
    } finally {
      await reloadFlows();
    }
  }

  async function commitRenameRound(id: string) {
    const name = renameText.trim();
    renamingKey = null;
    if (!name) return;
    const round = await loadRound(id);
    if (round) {
      round.name = name;
      await saveRound(round);
      rounds = await listRounds();
    }
  }

  onMount(async () => {
    mark("home_screen");
    if (setupDone) {
      // Coming back from a flow: the last lists are already on screen and the
      // setup below has run. Just rescan - the flow may have been renamed or
      // moved - and leave the folds as the user left them.
      rounds = await listRounds();
      await reloadFlows();
      return;
    }
    rounds = await listRounds();
    await tournaments.init();
    // Collapse pre-existing tournaments; the home library (added next) is left
    // out of this list, so it opens expanded.
    if (lastCollapsed === null) {
      const folded = tournaments.list.map((t) => t.id);
      collapsed = folded;
      lastCollapsed = folded;
    }
    await ensureDefaultLibrary();
    await reloadFlows();
    // One-time: pull every loose "Recent Flow" into the home folder so there's
    // no split between app-data rounds and on-disk flows.
    await migrateUnfiledIntoHome();
    await reloadFlows();
    setupDone = true;
  });

  /**
   * Set up the home library folder and its `tournaments/` sub-folder, register
   * both, and discover the tournament folders inside. Idempotent.
   *
   * Also runs the one-time rename "Nimbus Flows" → "Nimbus" (folder + the
   * `filePath` stored in each app-data round), so an existing install lands on
   * the new layout without losing where its flows point.
   */
  async function ensureDefaultLibrary() {
    if (!("__TAURI_INTERNALS__" in window)) return;
    try {
      const { invoke } = await import("@tauri-apps/api/core");
      const docs = await invoke<string>("documents_dir");
      const sep = docs.includes("\\") ? "\\" : "/";
      const base = docs.replace(/[\\/]+$/, "");
      const homePath = base + sep + LIBRARY_NAME;
      const oldPath = base + sep + OLD_LIBRARY_NAME;
      homeTournamentsDir = homePath + sep + TOURNEYS_SUB;

      // ── One-time rename of the home folder ──
      const homeExists = await invoke<boolean>("dir_exists", { path: homePath });
      const oldExists = await invoke<boolean>("dir_exists", { path: oldPath });
      if (!homeExists && oldExists) {
        try {
          await invoke("move_path", { from: oldPath, to: homePath });
          await repointRoundsUnder(oldPath, homePath);
        } catch (e) {
          console.warn("home folder rename failed", e);
        }
      }
      // Drop any stale registration of the pre-rename folder.
      for (const t of tournaments.list.filter((t) => normPath(t.path) === normPath(oldPath))) {
        tournaments.unlink(t.id);
      }

      // Ensure the home folder and its tournaments/ sub-folder exist.
      await invoke("create_dir", { path: homePath });
      await invoke("create_dir", { path: homeTournamentsDir });

      // Register (or reuse) the home library, keeping its label current.
      const existing = tournaments.list.find((t) => normPath(t.path) === normPath(homePath));
      homeTourney = existing ?? tournaments.addLibrary(LIBRARY_NAME, homePath);
      if (homeTourney.name !== LIBRARY_NAME) tournaments.rename(homeTourney.id, LIBRARY_NAME);

      // Discover tournament folders inside tournaments/ (empty ones included).
      for (const s of await tournaments.subdirs(homeTournamentsDir)) {
        tournaments.discover(s.name, s.path);
      }

      // Seed a couple of examples only on a truly fresh install (nothing on disk).
      const existingFlows = await tournaments.flows(homeTourney);
      if (existingFlows.length === 0) {
        await tournaments.saveRoundInto(homeTourney, exampleRound("Example flow 1"));
        await tournaments.saveRoundInto(homeTourney, exampleRound("Example flow 2"));
      }
    } catch (e) {
      console.warn("default library setup failed", e);
    }
  }

  /** Re-point every app-data round whose file lives under `oldRoot` to `newRoot`
   *  after the home folder is renamed, so opening it still finds the file. */
  async function repointRoundsUnder(oldRoot: string, newRoot: string) {
    const oldNorm = normPath(oldRoot).replace(/\/+$/, "");
    for (const meta of await listRounds()) {
      if (!meta.filePath) continue;
      const p = normPath(meta.filePath);
      if (p !== oldNorm && !p.startsWith(oldNorm + "/")) continue;
      const round = await loadRound(meta.id);
      if (round?.filePath) {
        round.filePath = newRoot + round.filePath.slice(oldRoot.length);
        await saveRound(round);
      }
    }
    rounds = await listRounds();
  }

  /** One-time: move every genuinely unfiled flow into the home folder as a real
   *  file, then delete the app-data-only copy, so "Recent Flows" and the folder
   *  are no longer split. Gated so it runs once. */
  async function migrateUnfiledIntoHome() {
    if (settings.homeMigrated || !homeTourney || !("__TAURI_INTERNALS__" in window)) return;
    // Snapshot first - `unfiled` is derived and shifts as we move each one.
    for (const meta of unfiled.slice()) {
      const round = await loadRound(meta.id);
      if (!round) continue;
      try {
        await tournaments.saveRoundInto(homeTourney, round);
        await deleteRound(meta.id);
      } catch (e) {
        console.warn("couldn't migrate flow into the home folder", meta.name, e);
      }
    }
    rounds = await listRounds();
    settings.homeMigrated = true;
    settings.save();
  }

  /** A minimal, self-contained round for seeding examples (no open-round side
   *  effects - mirrors store.newRound's shape). */
  function exampleRound(name: string): Round {
    return {
      id: Math.random().toString(36).slice(2, 12),
      name,
      tournament: "",
      opponent: "",
      judges: "",
      affTeam: "",
      negTeam: "",
      template: templateFor("neutral"),
      sheets: [],
      createdAt: Date.now(),
      updatedAt: Date.now(),
    } as Round;
  }

  async function reloadFlows() {
    const map: Record<string, FlowFile[]> = {};
    for (const t of tournaments.list) {
      let files = await tournaments.flows(t);
      // The home folder is scanned recursively, so it also turns up the flows in
      // its tournaments/ sub-folder. Those belong to their tournament's section,
      // not the home list - drop them here.
      if (homeTourney && t.id === homeTourney.id) {
        files = files.filter((f) => !relUnderTournaments(f.rel));
      }
      map[t.id] = files;
    }
    flowsByTourney = map;
    lastFlows = map;
    flowsScanned = true;
  }

  // ---- one flow, one card --------------------------------------------------
  //
  // A flow filed in a tournament used to render TWICE: once from the folder
  // listing, and again under "not in a tournament". Opening one is what creates
  // the second copy - openPath() mirrors every flow it opens into app data (so
  // the autosave heartbeat has something to write to), and listRounds() returns
  // all of app data with no filtering. Matching the two by path collapses them
  // back into a single card, shown where the file actually lives.

  /** Separator- and case-normalized, so an app-data `filePath` compares equal to
   *  the same file as reported by `list_flows`. */
  function normPath(p: string): string {
    return p.replace(/\\/g, "/").toLowerCase();
  }

  /** App-data rounds that have a file, keyed by that file's path. */
  const roundsByPath = $derived(
    new Map(
      rounds.filter((r) => r.filePath).map((r) => [normPath(r.filePath!), r]),
    ),
  );

  /** Paths we actually listed inside a tournament folder this reload. Keyed off
   *  the real listing rather than "is this under a tournament's path" on
   *  purpose: if the file is gone from disk, its app-data round drops back into
   *  the unfiled list instead of disappearing from the dashboard entirely. */
  const filedPaths = $derived(
    new Set(Object.values(flowsByTourney).flat().map((f) => normPath(f.path))),
  );

  /** Tournament folders as normalized path prefixes. */
  const tourneyRoots = $derived(
    tournaments.list.map((t) => normPath(t.path).replace(/\/+$/, "") + "/"),
  );

  /** The genuinely unfiled flows - no file at all, or a file that lives outside
   *  every linked tournament folder. The prefix test is a belt-and-braces
   *  companion to the exact-path match: a flow anywhere under a tournament's
   *  tree belongs to that tournament, so it must never also be listed here. */
  const unfiled = $derived(
    rounds.filter((r) => {
      if (!r.filePath) return true;
      const p = normPath(r.filePath);
      if (filedPaths.has(p)) return false;
      return !tourneyRoots.some((root) => p.startsWith(root));
    }),
  );

  /**
   * The rows to show for one tournament: its files, with copies of the SAME flow
   * collapsed into one.
   *
   * "+ New flow" writes into the tournament root; a later Save As into a
   * per-round subfolder leaves the original behind. Both files are the same
   * round, so the dashboard showed one flow twice. Prefer the copy the round
   * actually points at (that's the live one), else the most recently modified,
   * and hand back the rest as `dupes` so nothing is hidden without a trace.
   */
  function rowsFor(t: Tournament): Array<{ file: FlowFile; dupes: FlowFile[] }> {
    const files = flowsByTourney[t.id] ?? [];
    const live = new Set(
      rounds.filter((r) => r.filePath).map((r) => normPath(r.filePath!)),
    );
    const groups = new Map<string, FlowFile[]>();
    for (const f of files) {
      // Same flow ⇒ same file name. Cheap, and correct for the copy-left-behind
      // case; reading every file to compare round ids would cost megabytes per
      // dashboard render.
      const key = `${f.name.trim().toLowerCase()}.${f.ext}`;
      groups.set(key, [...(groups.get(key) ?? []), f]);
    }
    const out: Array<{ file: FlowFile; dupes: FlowFile[] }> = [];
    for (const group of groups.values()) {
      const sorted = [...group].sort((a, b) => {
        const al = live.has(normPath(a.path)) ? 1 : 0;
        const bl = live.has(normPath(b.path)) ? 1 : 0;
        if (al !== bl) return bl - al;
        return b.modified - a.modified;
      });
      out.push({ file: sorted[0], dupes: sorted.slice(1) });
    }
    return out.sort((a, b) => b.file.modified - a.file.modified);
  }

  /**
   * Open a flow listed in a tournament folder.
   *
   * "Which copy is newer" is decided inside `openPath`, by comparing the two
   * rounds' own `updatedAt` values - NOT here against `file.modified`. The
   * filesystem mtime is not a usable signal: Dropbox rewrites it on sync, and a
   * rename rewrites the file (bumping mtime to now) while leaving the content
   * as stale as it was. Trusting mtime is what let a freshly renamed, stale file
   * look newer than the up-to-date autosave and overwrite it.
   */
  async function openTournamentFlow(file: FlowFile) {
    await openFlow(file);
  }

  /**
   * Keep the app-data mirror pointing at its file after the file moves or is
   * renamed. Without this the mirror still holds the old path, stops matching
   * anything in the folder listing, and the flow starts rendering twice again -
   * once in its tournament, once as "not in a tournament".
   */
  async function repointMirror(oldPath: string, newPath: string, newName?: string) {
    const meta = roundsByPath.get(normPath(oldPath));
    if (!meta) return;
    const round = await loadRound(meta.id);
    if (!round) return;
    round.filePath = newPath;
    if (newName) round.name = newName;
    await saveRound(round);
    rounds = await listRounds();
  }

  /**
   * What a filed flow is CALLED.
   *
   * `round.name` is the single source of truth for a flow's title; the filename
   * is just where it happens to live. The dashboard used to render the filename,
   * so a flow renamed from its round home page still showed its old title here
   * and the two silently drifted. Fall back to the filename only for a file we
   * have never opened and so have no round for.
   */
  function flowTitle(file: FlowFile): string {
    return roundsByPath.get(normPath(file.path))?.name?.trim() || file.name;
  }

  function toggleCollapsed(id: string) {
    collapsed = collapsed.includes(id)
      ? collapsed.filter((x) => x !== id)
      : [...collapsed, id];
  }

  // ---- create / open flows -------------------------------------------------

  /**
   * The file for a new flow is written on its FIRST change, not when it is
   * created: opening a new flow and going straight back used to leave an empty
   * "New Round" file (and home-screen row) every time. Until then the round
   * lives only in memory - see store.newRound's `onFirstEdit`.
   */
  function saveOnFirstEdit(t: Tournament): (round: Round) => void {
    return (round) => {
      void (async () => {
        try {
          const path = await tournaments.saveRoundInto(t, round);
          // Direct assignment, not store.mutate: this is bookkeeping, not an
          // edit, and must not add an undo step. The edit that triggered this
          // is already pending a save, which now carries the path.
          round.filePath = path;
          if (store.round?.id === round.id) await store.saveNow();
        } catch (e) {
          console.warn("couldn't save new flow into its folder", e);
        }
      })();
    };
  }

  async function createRound(mySide: Side) {
    // Goes straight into the default library folder so every flow is organized
    // on disk and auto-saved (no "Save As" step) - same path as "+ New flow" in
    // a tournament - once something is done in it. Falls back to an
    // app-data-only round if there's no library (e.g. the browser build).
    if (homeTourney && "__TAURI_INTERNALS__" in window) {
      const name = await tournaments.uniqueFlowName(homeTourney, "New Round");
      store.newRound(templateFor(mySide), name, mySide, saveOnFirstEdit(homeTourney));
    } else {
      // No file to create, but still mark it brand-new: nothing is saved until
      // the first edit, and a new partner flow opens on the partner panel.
      store.newRound(templateFor(mySide), "New Round", mySide, () => {});
    }
    onopen();
  }

  async function openFlowFile() {
    const round = await openFromFile();
    if (round) {
      store.loadRound(round);
      onopen();
    }
  }

  async function convert() {
    converting = true;
    try {
      const msg = await convertFlowFile();
      if (msg) status = msg;
    } finally {
      converting = false;
    }
  }

  async function openAppRound(id: string) {
    const round = await loadRound(id);
    if (round) {
      store.loadRound(round);
      onopen();
    }
  }

  async function openFlow(file: FlowFile) {
    const round = await openPath(file.path);
    if (round) {
      store.loadRound(round);
      onopen();
    }
  }


  // ---- tournaments ---------------------------------------------------------

  function cancelNewTournament() {
    creatingTourney = false;
    tourneyName = "";
    tourneyError = "";
  }

  // Only the Create button / Enter creates. Clicking away used to create
  // whatever was typed (or silently cancel) - Adam found it confusing.
  async function newTournament() {
    const name = tourneyName.trim();
    if (!name || tourneyBusy) return;
    tourneyError = "";
    tourneyBusy = true;
    let t: Tournament | null = null;
    try {
      // You choose where it goes (Adam keeps tournaments in Dropbox, not in
      // Documents\Nimbus) - the picker opens where the last one went.
      t = await tournaments.createInPicked(name);
    } catch (e) {
      tourneyError = `Couldn't make the folder: ${e instanceof Error ? e.message : String(e)}`;
      return;
    } finally {
      tourneyBusy = false;
    }
    if (!t) return; // picker cancelled - the panel stays open
    cancelNewTournament();
    await reloadFlows();
    showTournament(t.id);
  }

  /** Open a tournament, scroll to it and flash it briefly. */
  function showTournament(id: string) {
    collapsed = collapsed.filter((x) => x !== id);
    flashTourney = id;
    requestAnimationFrame(() =>
      document.querySelector(`[data-tourney="${id}"]`)?.scrollIntoView({ block: "nearest", behavior: "smooth" }),
    );
    setTimeout(() => {
      if (flashTourney === id) flashTourney = null;
    }, 1600);
  }

  /** Open the tournament's folder in File Explorer / Finder. */
  async function revealTournament(t: Tournament) {
    try {
      const { revealItemInDir } = await import("@tauri-apps/plugin-opener");
      await revealItemInDir(t.path);
    } catch (e) {
      console.warn("reveal failed", e);
    }
  }

  async function linkFolder() {
    const t = await tournaments.linkExisting();
    if (t) await reloadFlows();
  }

  async function newFlowInTournament(t: Tournament, mySide: Side) {
    // Resolve the title BEFORE the round exists. "New Flow" is a guaranteed
    // collision the second time round, and the title has to match the file it
    // gets written to - autosave renames the file to follow round.name, so a
    // round still called "New Flow" would rename itself back on top of the
    // first one's file.
    const name = await tournaments.uniqueFlowName(t, "New Flow");
    store.newRound(templateFor(mySide), name, mySide, saveOnFirstEdit(t));
    onopen();
  }

  function commitRenameTourney() {
    if (renamingTourney && renameTourneyText.trim()) {
      tournaments.rename(renamingTourney, renameTourneyText.trim());
    }
    renamingTourney = null;
  }

  // ---- drag & drop ---------------------------------------------------------

  async function dropOn(t: Tournament) {
    const flow = draggingFlow;
    const roundId = draggingRoundId;
    draggingFlow = null;
    draggingRoundId = null;
    dragOver = null;
    if (flow) {
      try {
        const to = await tournaments.moveFlow(flow, t);
        if (to) await repointMirror(flow.path, to);
      } catch (e) {
        doing("dialog", () => alert(e instanceof Error ? e.message : String(e)));
      }
    } else if (roundId) {
      // Move an unfiled app-data round into the folder as a real file.
      const round = await loadRound(roundId);
      if (round) {
        await tournaments.saveRoundInto(t, round);
        await deleteRound(roundId);
        rounds = await listRounds();
      }
    }
    await reloadFlows();
  }

  async function removeFlow(file: FlowFile) {
    if (confirmDelete !== file.path) {
      confirmDelete = file.path;
      setTimeout(() => confirmDelete === file.path && (confirmDelete = null), 3000);
      return;
    }
    confirmDelete = null;
    // Delete the app-data mirror too. They are one flow as far as the dashboard
    // is concerned, so leaving the mirror behind would make "Delete" look like
    // it moved the flow to "not in a tournament" rather than removing it.
    const meta = roundsByPath.get(normPath(file.path));
    await tournaments.deleteFlow(file);
    if (meta) {
      await deleteRound(meta.id);
      rounds = await listRounds();
    }
    await reloadFlows();
  }

  async function removeRound(id: string) {
    if (confirmDelete !== id) {
      confirmDelete = id;
      setTimeout(() => confirmDelete === id && (confirmDelete = null), 3000);
      return;
    }
    confirmDelete = null;
    await deleteRound(id);
    rounds = await listRounds();
  }

  function fmtDate(t: number): string {
    return new Date(t).toLocaleDateString(undefined, { month: "short", day: "numeric", year: "numeric" });
  }

  /** Short relative time for recency: "4h ago", "3d ago", else a date. */
  function timeAgo(t: number): string {
    const s = Math.max(0, (Date.now() - t) / 1000);
    if (s < 60) return "just now";
    if (s < 3600) return `${Math.floor(s / 60)}m ago`;
    if (s < 86400) return `${Math.floor(s / 3600)}h ago`;
    if (s < 86400 * 7) return `${Math.floor(s / 86400)}d ago`;
    return fmtDate(t);
  }

  /** A panel is covering the home screen; Escape belongs to it, not to us. */
  const overlayOpen = $derived(showSettings || showManual || showJudges);

  // Single-key shortcuts, echoing the key badges shown in the menu. Ignored
  // while typing (inline renames, tournament name) or with a modifier held.
  function onKey(e: KeyboardEvent) {
    if (e.metaKey || e.ctrlKey || e.altKey) return;
    const el = document.activeElement;
    if (el && (el.tagName === "INPUT" || el.tagName === "SELECT" || el.tagName === "TEXTAREA" || (el as HTMLElement).isContentEditable)) return;
    // While "who's flowing?" is up: 1 / 2 pick, Escape steps back.
    if (choosing) {
      if (e.key === "Escape") {
        e.preventDefault();
        if (partnerStep) partnerStep = false;
        else choosing = null;
      } else if (e.key === "1") {
        e.preventDefault();
        pickSide(partnerStep ? "aff" : "neutral");
      } else if (e.key === "2") {
        e.preventDefault();
        if (partnerStep) pickSide("neg");
        else partnerStep = true;
      }
      return;
    }
    switch (e.key.toLowerCase()) {
      case "n": e.preventDefault(); startFlowing(); break;
      case "f": if (!overlayOpen) { e.preventDefault(); goTo("flows"); } break;
      case "escape": if (page === "flows" && !overlayOpen) { e.preventDefault(); goTo("start"); } break;
      case "o": e.preventDefault(); void openFlowFile(); break;
      case "c": if (!converting) { e.preventDefault(); void convert(); } break;
      case "s": e.preventDefault(); showSettings = true; break;
      case "?": e.preventDefault(); showManual = true; break;
    }
  }
</script>

<svelte:window onkeydown={onKey} />

<!-- Who's flowing? Shared by Start flowing (in place) and a tournament's
     "+ New flow" (in a small dialog). Two small steps: Solo or Partner, then
     Aff or Neg. 1 / 2 pick at each step, Esc steps back. -->
{#snippet sidePicker()}
  <div class="side-pick">
    {#if !partnerStep}
      <div class="side-opts" role="group" aria-label="Who's flowing">
        <!-- svelte-ignore a11y_autofocus -->
        <button class="side-opt" autofocus onclick={() => pickSide("neutral")} title="Just you (1)">Solo</button>
        <button class="side-opt" onclick={() => (partnerStep = true)} title="With a partner (2)">Partner</button>
      </div>
      <button class="side-cancel" onclick={() => (choosing = null)}>Cancel</button>
    {:else}
      <div class="side-opts" role="group" aria-label="Which side">
        <!-- svelte-ignore a11y_autofocus -->
        <button class="side-opt aff" autofocus onclick={() => pickSide("aff")} title="Aff (1)">Aff</button>
        <button class="side-opt neg" onclick={() => pickSide("neg")} title="Neg (2)">Neg</button>
      </div>
      <button class="side-cancel" onclick={() => (partnerStep = false)}>Back</button>
    {/if}
  </div>
{/snippet}

<div class="dashboard">
  <!-- Faint topographic contour lines behind everything. Decoration only. -->
  <svg class="contours" viewBox="0 0 1200 800" preserveAspectRatio="xMidYMid slice" aria-hidden="true">
    {#each contours as c, i (i)}<path d={c.d} style="stroke: color-mix(in srgb, {c.toward} {c.mix}%, var(--accent))" />{/each}
  </svg>
  {#if choosing && !choosing.home}
    <div class="pick-backdrop" role="presentation" onclick={() => (choosing = null)}></div>
    <div class="pick-dialog" role="dialog" aria-label="New flow in {choosing.t.name}" use:fitInView={{ shift: true }}>
      <div class="pick-where">New flow in <b>{choosing.t.name}</b></div>
      {@render sidePicker()}
    </div>
  {/if}
  {#if page === "flows"}
    <div class="corner left">
      <button class="icon-btn back-btn" onclick={() => goTo("start")} title="Back to Start flowing (Esc)"><span class="back-chev"><Icon name="chevron" size="14" /></span>Start flowing</button>
    </div>
  {/if}
  <!-- Settings + Manual, pinned top-right like the flow view's icon buttons. -->
  <div class="corner">
    <button class="icon-btn" onclick={() => (showJudges = true)} title="Search judges and notes"><Icon name="users" /><span class="btn-lbl">Judges</span></button>
    <button class="icon-btn" onclick={() => openSettings()} title="Settings (S)"><Icon name="settings" /><span class="btn-lbl">Settings</span></button>
    <button class="icon-btn" onclick={() => (showManual = true)} title="Manual (?)"><Icon name="book" /><span class="btn-lbl">Manual</span></button>
  </div>
  <div class="content" bind:this={contentEl}>
    {#if page === "start"}
    <!-- hero -->
    <!-- The name and the way in, centred in the window. Tournaments and recent
         flows are their own page, behind View flows. -->
    <div class="top">
    <header class="hero">
      <div class="logo-stage">
        <img class="logo" src="/logo.png" alt="Nimbus" />
        <div class="rain" aria-hidden="true">
          {#each Array(7) as _, i (i)}
            <span></span>
          {/each}
        </div>
      </div>
      <h1 class="wordmark">Nimbus</h1>
      <p class="version">Version {version}</p>
    </header>
      <!-- Start a flow: format, one big button, then who's flowing. No card -
           the home screen's first action sits right on the page. -->
      <section class="start-area" aria-label="Start a new flow">
        <!-- The visible text is the format's name; the real <select> sits on top
             of it, transparent, so it opens natively but sizes to the name. -->
        <label class="format-line" title="Format for the new flow">
          <span class="format-name">{templateChoices.find((c) => c.id === settings.selectedTemplateId)?.name ?? "Format"}</span>
          <span class="format-chev" aria-hidden="true"><Icon name="chevron" size="14" /></span>
          <select
            class="format-select"
            value={settings.selectedTemplateId}
            aria-label="Format for the new flow"
            onchange={(e) => settings.selectTemplate(e.currentTarget.value)}
          >
            {#each templateChoices as c (c.id)}
              <option value={c.id}>{c.name}{c.custom ? " (custom)" : ""}</option>
            {/each}
          </select>
        </label>

        {#if choosing?.home}
          {@render sidePicker()}
        {:else}
          <button class="start" onclick={startFlowing}>Start flowing</button>
        {/if}
        <button class="view-flows" onclick={() => goTo("flows")} title="Your tournaments and recent flows (F)"><Icon name="folder" size="15" /> View flows</button>

        <div class="quick">
          <button class="quick-link" onclick={openFlowFile} title="Open a .nimbus or Excel flow">Open a flow</button>
          <span class="quick-dot" aria-hidden="true">·</span>
          <button class="quick-link" onclick={convert} disabled={converting}>{converting ? "Converting…" : "Convert"}</button>
        </div>
        {#if status}<p class="status">{status}</p>{/if}
      </section>
    </div>
    {:else}
    <div class="panel">
    {#if status}<p class="status">{status}</p>{/if}

    <!-- One flow row, shared by the home library and every tournament folder. -->
    {#snippet flowRow(file: FlowFile, dupes: FlowFile[])}
      <div
        class="flow-row"
        class:card-dragging={draggingFlow?.path === file.path}
        role="button"
        tabindex="0"
        draggable="true"
        onclick={() => openTournamentFlow(file)}
        onkeydown={(e) => e.key === 'Enter' && openTournamentFlow(file)}
        ondragstart={(e) => { draggingFlow = file; e.dataTransfer?.setData('text/plain', file.path); }}
        ondragend={() => { draggingFlow = null; dragOver = null; }}
      >
        <span class="row-ic"><Icon name="doc" size="15" /></span>
        {#if renamingKey === file.path}
          <!-- svelte-ignore a11y_autofocus -->
          <input class="rename-input" bind:value={renameText} autofocus
            onclick={(e) => e.stopPropagation()}
            onkeydown={(e) => { e.stopPropagation(); if (e.key === 'Enter') commitRenameFlow(file); if (e.key === 'Escape') renamingKey = null; }}
            onblur={() => commitRenameFlow(file)} />
        {:else}
          <span class="rname">{flowTitle(file)}</span>
          <button class="rename-btn" title="Rename flow"
            onclick={(e) => { e.stopPropagation(); startRename(file.path, flowTitle(file)); }}><Icon name="pencil" size="16" /></button>
        {/if}
        {#if file.rel && file.rel.toLowerCase() !== FLOWS_SUB}
          <span class="rel-badge" title="In sub-folder: {file.rel}">{file.rel}</span>
        {/if}
        {#if dupes.length > 0}
          <span
            class="dupe-badge"
            title="Other copies:&#10;{dupes.map((d) => d.path).join('\n')}&#10;&#10;This is the current one. You can delete the others in {fileApp}."
          >{dupes.length + 1} copies</span>
        {/if}
        <span class="row-sp"></span>
        <span class="ext-badge {file.ext}">{file.ext === 'xlsx' ? 'Excel' : 'Nimbus'}</span>
        <span class="rdate">{fmtDate(file.modified)}</span>
        <button class="x row-x" class:confirming={confirmDelete === file.path}
          onclick={(e) => { e.stopPropagation(); removeFlow(file); }}
          title="Delete flow">{confirmDelete === file.path ? 'Delete?' : '×'}</button>
      </div>
    {/snippet}

    <!-- tournaments = the folders inside Nimbus/tournaments, shown ABOVE the
         home "Recent flows" list. -->
    <div class="tourney-head centered">
      <h2 class="section">TOURNAMENTS</h2>
      {#if !creatingTourney}
        <button class="plain-plus" title="New tournament" aria-label="New tournament" onclick={() => (creatingTourney = true)}><Icon name="plus" size="15" /></button>
        <button class="plain-link" title="Use an existing folder as a tournament" onclick={linkFolder}>Link a folder…</button>
      {/if}
    </div>
    {#if creatingTourney}
      <div class="new-tourney">
        <label class="nt-label" for="nt-name">New tournament</label>
        <div class="nt-row">
          <!-- svelte-ignore a11y_autofocus -->
          <input
            id="nt-name"
            class="tourney-input"
            placeholder="Tournament name, e.g. Glenbrooks"
            bind:value={tourneyName}
            autofocus
            onkeydown={(e) => { if (e.key === 'Enter') newTournament(); if (e.key === 'Escape') cancelNewTournament(); }}
          />
          <button class="nt-create" disabled={!tourneyName.trim() || tourneyBusy} onclick={newTournament}>Create</button>
          <button class="nt-cancel" onclick={cancelNewTournament}>Cancel</button>
        </div>
        <div class="nt-where">Next, choose or create the folder its flows are saved in.</div>
        {#if tourneyError}<div class="nt-error">{tourneyError}</div>{/if}
      </div>
    {/if}

    {#each tourneyList as t (t.id)}
      <section
        class="folder"
        data-tourney={t.id}
        class:flash={flashTourney === t.id}
        class:open={!collapsed.includes(t.id)}
        class:drop-target={(draggingFlow || draggingRoundId) && dragOver === t.id}
        class:drag-live={!!(draggingFlow || draggingRoundId)}
        class:reorder-over={draggingTourney && draggingTourney !== t.id && tourneyOver === t.id}
        class:reorder-self={draggingTourney === t.id}
        role="group"
        ondragover={(e) => {
          // Reordering folders and dropping a flow INTO one are different
          // gestures that share this element; whichever drag is live wins.
          if (draggingTourney) {
            if (draggingTourney === t.id) return;
            e.preventDefault();
            tourneyOver = t.id;
            return;
          }
          if (draggingFlow || draggingRoundId) { e.preventDefault(); dragOver = t.id; }
        }}
        ondragleave={() => {
          if (dragOver === t.id) dragOver = null;
          if (tourneyOver === t.id) tourneyOver = null;
        }}
        ondrop={(e) => {
          e.preventDefault();
          if (draggingTourney) {
            tournaments.move(draggingTourney, t.id);
            draggingTourney = null;
            tourneyOver = null;
            return;
          }
          dropOn(t);
        }}
      >
        {#if renamingTourney === t.id}
          <div class="folder-head">
            <!-- svelte-ignore a11y_autofocus -->
            <input class="rename" bind:value={renameTourneyText} autofocus
              onblur={commitRenameTourney}
              onkeydown={(e) => { if (e.key==='Enter') commitRenameTourney(); if (e.key==='Escape') renamingTourney=null; }} />
          </div>
        {:else}
          <div class="folder-head">
            <!-- A grip rather than a draggable header: the header is mostly
                 buttons (disclose, rename, unlink, new flow), and making the
                 whole thing draggable makes those awkward to click. It also
                 keeps folder-dragging distinguishable from the flow-drag that
                 already drops files INTO a tournament. -->
            <span
              class="t-grip"
              role="button"
              tabindex="0"
              aria-label="Drag to reorder {t.name}"
              title="Drag to reorder"
              draggable="true"
              ondragstart={(e) => {
                draggingTourney = t.id;
                e.dataTransfer?.setData("text/plain", t.id);
                if (e.dataTransfer) e.dataTransfer.effectAllowed = "move";
              }}
              ondragend={() => { draggingTourney = null; tourneyOver = null; }}
              onkeydown={(e) => {
                // Keyboard equivalent, so reordering isn't mouse-only.
                if (e.key !== "ArrowUp" && e.key !== "ArrowDown") return;
                e.preventDefault();
                const i = tournaments.list.findIndex((x) => x.id === t.id);
                const j = e.key === "ArrowUp" ? i - 1 : i + 1;
                if (j < 0 || j >= tournaments.list.length) return;
                tournaments.move(t.id, e.key === "ArrowUp"
                  ? tournaments.list[j].id
                  : (tournaments.list[j + 1]?.id ?? null));
              }}
            >⠿</span>
            <button
              class="disclose"
              aria-expanded={!collapsed.includes(t.id)}
              title={collapsed.includes(t.id) ? 'Show flows' : 'Collapse'}
              onclick={() => toggleCollapsed(t.id)}
            >
              <span class="chev"><Icon name="chevron" size="14" /></span>
              <span class="tname">{t.name}</span>
            </button>
            <span class="t-sp"></span>
            <div class="folder-actions">
              <button class="act-btn" title="Rename tournament" onclick={() => { renamingTourney = t.id; renameTourneyText = t.name; }}><Icon name="pencil" size="13" /></button>
              <button class="act-btn" title="Show in {fileApp}" onclick={() => revealTournament(t)}><Icon name="folder-open" size="13" /></button>
              <button class="act-btn" title="Remove from Nimbus. The folder and its flows aren't deleted." onclick={() => tournaments.unlink(t.id)}>Unlink</button>
            </div>
            <button class="folder-new" title="New flow in this tournament" onclick={() => (choosing = { home: false, t })}><Icon name="plus" size="13" /> New flow</button>
          </div>
        {/if}
        {#if tournaments.missing.includes(t.id)}
          <div class="t-missing">
            <span>Folder not found. It may have been moved or renamed, or hasn't synced yet.</span>
            <button class="mini-btn" title="Locate folder" onclick={async () => { if (await tournaments.relink(t.id)) await reloadFlows(); }}>Find it…</button>
            <button class="mini-btn" title="Remove from Nimbus. Nothing is deleted." onclick={() => tournaments.unlink(t.id)}>Unlink</button>
          </div>
        {/if}
        {#if !collapsed.includes(t.id)}
          <div class="folder-body">
            {#each rowsFor(t) as { file, dupes } (file.path)}
              {@render flowRow(file, dupes)}
            {/each}
            {#if flowsScanned && rowsFor(t).length === 0}
              <p class="empty-hint row-empty">No flows. Drag one here or click New flow.</p>
            {/if}
          </div>
        {/if}
      </section>
    {/each}

    <!-- Home library, shown as RECENT FLOWS beneath the tournaments - no folder
         icon or count, per the flatter look. -->
    {#if homeTourney}
      <div class="tourney-head">
        <h2 class="section">RECENT FLOWS</h2>
        <span class="t-sp"></span>
        <button class="folder-new" title="New flow" onclick={() => (choosing = { home: false, t: homeTourney! })}><Icon name="plus" size="13" /> New flow</button>
      </div>
      <section
        class="folder home-folder open"
        class:drop-target={(draggingFlow || draggingRoundId) && dragOver === homeTourney.id}
        class:drag-live={!!(draggingFlow || draggingRoundId)}
        role="group"
        ondragover={(e) => { if (draggingFlow || draggingRoundId) { e.preventDefault(); dragOver = homeTourney!.id; } }}
        ondragleave={() => dragOver === homeTourney!.id && (dragOver = null)}
        ondrop={(e) => { e.preventDefault(); dropOn(homeTourney!); }}
      >
        <div class="folder-body">
          {#each rowsFor(homeTourney) as { file, dupes } (file.path)}
            {@render flowRow(file, dupes)}
          {/each}
          {#if rowsFor(homeTourney).length === 0}
            <p class="empty-hint row-empty">No flows yet.</p>
          {/if}
        </div>
      </section>
    {/if}

    <!-- Safety net: app-data flows not yet saved to a file (normally none, since
         everything auto-saves into the home folder). Kept so a stray round can
         never become unreachable. Distinct heading so it never doubles up with
         the home "RECENT FLOWS" above. -->
    {#if unfiled.length > 0}
      <h2 class="section">NOT SAVED TO A FILE</h2>
      <div class="flow-rows">
        {#each unfiled as r (r.id)}
          <div
            class="flow-row"
            class:card-dragging={draggingRoundId === r.id}
            role="button"
            tabindex="0"
            draggable="true"
            onclick={() => openAppRound(r.id)}
            onkeydown={(e) => e.key === 'Enter' && openAppRound(r.id)}
            ondragstart={(e) => { draggingRoundId = r.id; e.dataTransfer?.setData('text/plain', r.id); }}
            ondragend={() => { draggingRoundId = null; dragOver = null; }}
          >
            <span class="row-ic"><Icon name="doc" size="15" /></span>
            {#if renamingKey === r.id}
              <!-- svelte-ignore a11y_autofocus -->
              <input class="rename-input" bind:value={renameText} autofocus
                onclick={(e) => e.stopPropagation()}
                onkeydown={(e) => { e.stopPropagation(); if (e.key === 'Enter') commitRenameRound(r.id); if (e.key === 'Escape') renamingKey = null; }}
                onblur={() => commitRenameRound(r.id)} />
            {:else}
              <span class="rname">{r.name}</span>
              <button class="rename-btn" title="Rename flow"
                onclick={(e) => { e.stopPropagation(); startRename(r.id, r.name); }}><Icon name="pencil" size="16" /></button>
            {/if}
            <span class="row-sp"></span>
            <span class="rdate">{timeAgo(r.updatedAt)}</span>
            <button class="x row-x" class:confirming={confirmDelete === r.id}
              onclick={(e) => { e.stopPropagation(); removeRound(r.id); }}
              title="Delete round">{confirmDelete === r.id ? 'Delete?' : '×'}</button>
          </div>
        {/each}
      </div>
    {/if}
    </div>
    {/if}
  </div>
</div>

{#if showSettings}
  <SettingsPanel initialTab={settingsTab} onclose={() => { showSettings = false; settingsTab = undefined; }} />
{/if}

{#if showJudges}
  <JudgeSearch
    onclose={() => (showJudges = false)}
    onopenround={(r) => {
      showJudges = false;
      if (r.path) void openFlow({ name: r.roundName, path: r.path, ext: "nimbus", modified: r.when });
      else if (r.roundId) void openAppRound(r.roundId);
    }}
  />
{/if}
{#if showManual}
  <Manual onclose={() => (showManual = false)} />
{/if}

<style>
  /* A soft blue wash behind the contour lines: sky blue glowing in from the
     top-left, indigo from the bottom-right, the plain background between. */
  .dashboard {
    height: 100vh; position: relative; overflow: hidden;
    background:
      radial-gradient(ellipse 70% 60% at 8% 10%, color-mix(in srgb, #38bdf8 16%, transparent), transparent 70%),
      radial-gradient(ellipse 70% 65% at 92% 92%, color-mix(in srgb, #6366f1 16%, transparent), transparent 70%),
      linear-gradient(160deg, color-mix(in srgb, var(--accent) 5%, var(--bg)), var(--bg) 55%, color-mix(in srgb, #6366f1 6%, var(--bg)));
    background-color: var(--bg);
  }

  /* Top-right Settings / Manual. Same pill as the flow view's .icon-btn, and
     outside .content so it stays put while the list scrolls. */
  .corner {
    position: absolute; top: 12px; right: 14px; z-index: 5;
    display: flex; gap: 6px;
  }
  .corner.left { right: auto; left: 14px; }
  .icon-btn.back-btn {
    height: 30px; padding: 0 14px 0 9px; font-size: 13px; font-weight: 650; color: var(--accent);
    border-color: color-mix(in srgb, var(--accent) 35%, var(--border));
  }
  .icon-btn.back-btn:hover { color: var(--accent); background: color-mix(in srgb, var(--accent) 10%, var(--bg)); }
  .back-chev { display: inline-flex; transform: rotate(180deg); }
  .icon-btn {
    background: var(--bg); border: 1px solid var(--border); color: var(--text-dim);
    border-radius: 999px; height: 24px; padding: 0 9px 0 8px; gap: 5px;
    display: inline-flex; align-items: center; justify-content: center;
    line-height: 1; white-space: nowrap; cursor: pointer; font-family: inherit;
  }
  .icon-btn:hover { color: var(--text); border-color: var(--accent); }
  .btn-lbl { font-size: 11px; letter-spacing: 0.01em; }

  .content {
    /* ⚠ `border-box` is load-bearing, not tidiness. With the default
       content-box, `height: 100%` measures the CONTENT box, so the 40px of
       bottom padding was added on top of it and this element came out 40px
       TALLER than the `.dashboard` it sits in - which is `overflow: hidden`.
       Two things went wrong: the last 40px of the scroll viewport was clipped
       and unreachable, and `.dashboard` itself became scrollable (scrollHeight
       674 against clientHeight 634), so dragging into that region scrolled the
       parent, which cannot hold a scroll position, and the page snapped back to
       the top. Reported as "I can't scroll to the bottom of my flows".
       Measured: 674 -> 634 with this line, and 40px more scroll reachable. */
    box-sizing: border-box;
    position: relative; z-index: 1;
    height: 100%; overflow-y: auto; padding: 0 24px 40px;
    display: flex; flex-direction: column; align-items: center;
  }
  .content > * { width: 100%; max-width: 600px; }

  /* The name + Start flowing block, centred in the window. The 40px
     is .content's bottom padding, so the page doesn't scroll for nothing. */
  .top {
    min-height: calc(100vh - 40px); flex: none; box-sizing: border-box;
    display: flex; flex-direction: column; justify-content: center; align-items: center;
    padding: 40px 0 0;
  }
  .top > * { width: 100%; }
  /* ---- hero: compact cloud with a constant rain loop underneath ---- */
  .hero {
    display: flex; flex-direction: column; align-items: center;
    padding: 0 0 26px;
  }
  .logo-stage { position: relative; width: 156px; height: 152px; display: grid; place-items: start center; }
  .logo { width: 140px; height: 140px; object-fit: contain; }
  /* Rain: seven drops falling on a loop clearly BELOW the cloud. The cloud art
     has transparent padding, so its visible bottom sits ~106px down a 140px
     box; the rain starts just under that so the drops don't sit over the cloud.
     Each drop is staggered by its index so they don't fall in lockstep. */
  .rain {
    position: absolute; left: 50%; top: 108px; transform: translateX(-50%);
    width: 80px; height: 40px; overflow: hidden; pointer-events: none;
  }
  .rain span {
    position: absolute; top: -10px;
    width: 2.5px; height: 12px; border-radius: 2px;
    background: linear-gradient(var(--accent), color-mix(in srgb, var(--accent) 20%, transparent));
    opacity: 0;
    animation: nimbus-rain 1.5s linear infinite;
  }
  /* Straight-down fall. Delays and durations are deliberately NON-monotonic so
     the drops don't march across in a diagonal wave - it reads as real rain. */
  .rain span:nth-child(1) { left: 6px;  animation-delay: -0.15s; animation-duration: 1.5s; }
  .rain span:nth-child(2) { left: 18px; animation-delay: -0.95s; animation-duration: 1.3s; }
  .rain span:nth-child(3) { left: 30px; animation-delay: -0.45s; animation-duration: 1.7s; }
  .rain span:nth-child(4) { left: 40px; animation-delay: -1.25s; animation-duration: 1.4s; }
  .rain span:nth-child(5) { left: 51px; animation-delay: -0.65s; animation-duration: 1.6s; }
  .rain span:nth-child(6) { left: 63px; animation-delay: -0.25s; animation-duration: 1.35s; }
  .rain span:nth-child(7) { left: 73px; animation-delay: -1.05s; animation-duration: 1.55s; }
  @keyframes nimbus-rain {
    0%   { transform: translateY(-4px); opacity: 0; }
    18%  { opacity: 1; }
    100% { transform: translateY(40px); opacity: 0; }
  }
  @media (prefers-reduced-motion: reduce) { .rain span { animation: none; opacity: 0; } }
  .wordmark {
    margin: 8px 0 0; font-size: 34px; font-weight: 800; letter-spacing: -0.02em;
    color: var(--text); line-height: 1;
  }
  .version { margin: 8px 0 0; font-size: 12px; letter-spacing: 0.03em; color: var(--text-dim); }

  /* The flows page. Its top padding clears the pinned corner buttons. */
  .panel { padding-top: 24px; }

  /* ---- Start a flow: no card. A quiet format line, one big button, and two
     text links, centred on the page. ---- */
  .start-area {
    display: flex; flex-direction: column; align-items: center; gap: 14px;
    padding: 6px 0 4px;
  }
  .format-line { display: inline-flex; align-items: center; }
  /* Just the format's name, clickable - no label, no field box. */
  .format-line {
    position: relative; cursor: pointer;
    padding: 4px 8px 4px 10px; border-radius: 8px;
    color: var(--text); font-size: 14px; font-weight: 650;
    gap: 4px; transition: color 0.12s, background 0.12s;
  }
  .format-chev { display: inline-flex; color: var(--text-dim); transform: rotate(90deg); transition: color 0.12s; }
  .format-line:hover, .format-line:focus-within {
    color: var(--accent);
    background: color-mix(in srgb, var(--accent) 7%, transparent);
  }
  .format-line:hover .format-chev, .format-line:focus-within .format-chev { color: var(--accent); }
  .format-select {
    position: absolute; inset: 0; width: 100%; height: 100%;
    opacity: 0; cursor: pointer; font-size: 14px; border: none;
  }
  .start {
    width: 100%; max-width: 360px; padding: 13px; border: none; border-radius: 12px;
    background: var(--accent); color: #fff; font-size: 15px; font-weight: 650;
    font-family: inherit; cursor: pointer; transition: filter 0.12s, transform 0.12s;
    box-shadow: 0 6px 18px -8px color-mix(in srgb, var(--accent) 70%, transparent);
  }
  .start:hover { filter: brightness(1.06); }
  .start:active { transform: translateY(1px); }

  /* Second to Start flowing: same shape, outlined. */
  .view-flows {
    display: inline-flex; align-items: center; justify-content: center; gap: 7px;
    width: 100%; max-width: 360px; box-sizing: border-box; padding: 11px; border-radius: 12px;
    background: var(--panel); border: 1px solid var(--border); color: var(--text);
    font-size: 14px; font-weight: 650; font-family: inherit; cursor: pointer;
    transition: border-color 0.12s, color 0.12s;
  }
  .view-flows:hover, .view-flows:focus-visible { outline: none; border-color: var(--accent); color: var(--accent); }

  .quick { display: flex; align-items: center; gap: 10px; }
  .quick-link {
    background: none; border: none; padding: 2px 0; cursor: pointer;
    color: var(--text-dim); font-size: 13px; font-weight: 600; font-family: inherit;
    transition: color 0.12s;
  }
  .quick-link:hover { color: var(--accent); }
  .quick-link:disabled { opacity: 0.55; cursor: default; }
  .quick-dot { color: var(--border); font-size: 14px; }

  /* ---- Who's flowing? ---- */
  .side-pick {
    display: flex; flex-direction: column; align-items: center; gap: 8px;
    animation: side-in 0.14s ease-out;
  }
  @keyframes side-in { from { opacity: 0; transform: translateY(3px); } to { opacity: 1; transform: none; } }
  @media (prefers-reduced-motion: reduce) { .side-pick { animation: none; } }
  .side-opts { display: flex; gap: 8px; }
  .side-opt {
    --c: var(--accent);
    min-width: 84px; padding: 6px 16px; border-radius: 999px; cursor: pointer;
    font-family: inherit; font-size: 13px; font-weight: 650; color: var(--text);
    background: var(--panel); border: 1px solid var(--border);
    transition: border-color 0.12s, background 0.12s, color 0.12s;
  }
  .side-opt.aff { --c: var(--aff); color: var(--aff); }
  .side-opt.neg { --c: var(--neg); color: var(--neg); }
  .side-opt:hover, .side-opt:focus-visible {
    outline: none; border-color: var(--c);
    background: color-mix(in srgb, var(--c) 8%, var(--panel));
  }
  .side-cancel {
    background: none; border: none; cursor: pointer; padding: 2px 6px;
    color: var(--text-dim); font-size: 12px; font-family: inherit;
  }
  .side-cancel:hover { color: var(--text); }

  /* A tournament's "+ New flow" asks the same question in a small dialog. */
  .pick-backdrop {
    position: absolute; inset: 0; z-index: 20;
    background: color-mix(in srgb, var(--bg) 55%, transparent);
    backdrop-filter: blur(2px);
  }
  .pick-dialog {
    position: absolute; z-index: 21; left: 50%; top: 32%; transform: translate(-50%, -50%);
    width: min(460px, calc(100% - 32px)); box-sizing: border-box;
    display: flex; flex-direction: column; align-items: center; gap: 12px;
    padding: 20px 20px 14px; background: var(--panel);
    border: 1px solid var(--border); border-radius: 14px;
    box-shadow: 0 18px 50px -20px color-mix(in srgb, var(--text) 45%, transparent);
  }
  .pick-where { font-size: 14px; color: var(--text-dim); }
  .pick-where b { color: var(--text); }

  /* ---- Background contour lines: terrain-map rings, barely there. Fixed to
     the window, behind the scrolling content. ---- */
  .contours {
    position: absolute; inset: 0; width: 100%; height: 100%;
    pointer-events: none; z-index: 0;
  }
  .contours path {
    fill: none; stroke-width: 1;
    opacity: 0.24; vector-effect: non-scaling-stroke;
  }

  .ext-badge {
    align-self: flex-start; font-size: 10px; font-weight: 600; border-radius: 4px;
    padding: 1px 7px; border: 1px solid var(--border); color: var(--text-dim);
  }
  .ext-badge.nimbus { color: var(--accent); border-color: color-mix(in srgb, var(--accent) 40%, transparent); }
  .ext-badge.xlsx { color: #1e8e4a; border-color: color-mix(in srgb, #1e8e4a 40%, transparent); }

  .section {
    font-size: 11.5px; letter-spacing: 0.09em; color: var(--text-dim);
    font-weight: 700; margin: 36px 0 14px; text-transform: uppercase;
  }
  /* The section heading shares this flex row with the buttons, so its own top
     margin would offset it and float the buttons above the label. Put the
     spacing on the row and zero the heading's margin inside it. */
  .tourney-head { display: flex; align-items: center; gap: 10px; margin: 36px 0 14px; }
  .tourney-head .section { margin: 0; }
  .tourney-head.centered { justify-content: center; }
  /* The TOURNAMENTS row's actions: a bare plus and a text link, no boxes. */
  .plain-plus {
    display: inline-grid; place-items: center; width: 24px; height: 24px; padding: 0;
    background: none; border: none; border-radius: 50%; cursor: pointer;
    color: var(--accent); transition: background 0.12s;
  }
  .plain-plus:hover, .plain-plus:focus-visible {
    outline: none; background: color-mix(in srgb, var(--accent) 12%, transparent);
  }
  .plain-link {
    background: none; border: none; padding: 2px 0; cursor: pointer;
    color: var(--accent); font-size: 12px; font-weight: 600; font-family: inherit;
  }
  .plain-link:hover, .plain-link:focus-visible { outline: none; text-decoration: underline; }
  .mini-btn {
    background: var(--panel); border: 1px solid var(--border); color: var(--accent);
    border-radius: 6px; padding: 4px 10px; font-size: 12px; font-weight: 600; cursor: pointer;
  }
  .mini-btn:hover { background: color-mix(in srgb, var(--accent) 10%, var(--panel)); }
  .tourney-input, .tourney-input:focus {
    background: var(--bg); border: 1px solid var(--accent); color: var(--text);
    border-radius: 6px; padding: 5px 10px; font-size: 13px;
    flex: 1; min-width: 0;
  }
  /* The New tournament panel: name, Create / Cancel, and where the folder goes. */
  .new-tourney {
    background: var(--panel); border: 1px solid var(--accent);
    border-radius: 14px; padding: 12px 14px; margin: -4px 0 14px;
    display: flex; flex-direction: column; gap: 8px;
  }
  .nt-label { font-size: 13px; font-weight: 700; color: var(--text); }
  .nt-row { display: flex; gap: 8px; align-items: center; min-width: 0; }
  .nt-create, .nt-cancel {
    border-radius: 6px; padding: 5px 14px; font-size: 13px; font-weight: 600; cursor: pointer; flex: none;
  }
  .nt-create { background: var(--accent); color: #fff; border: 1px solid var(--accent); }
  .nt-create:disabled { opacity: 0.45; cursor: default; }
  .nt-cancel { background: var(--panel); color: var(--text-dim); border: 1px solid var(--border); }
  .nt-where { font-size: 12px; color: var(--text-dim); overflow-wrap: anywhere; }
  .nt-error { font-size: 12px; color: #d33; }
  .t-missing {
    display: flex; flex-wrap: wrap; align-items: center; gap: 8px;
    padding: 0 12px 10px 40px; font-size: 12px; color: #c0392b;
  }
  .folder.flash { animation: tourney-flash 1.6s ease-out; }
  @keyframes tourney-flash {
    0%, 30% { border-color: var(--accent); box-shadow: 0 0 0 3px color-mix(in srgb, var(--accent) 35%, transparent); }
    100% { box-shadow: 0 0 0 0 transparent; }
  }

  /* ---- Tournament = one cohesive folder card: a clickable header bar, and a
     body of flow rows that opens beneath it. Same surface language as
     everything else. ---- */
  .folder {
    background: var(--panel); border: 1px solid var(--border);
    border-radius: 14px; overflow: hidden; margin-bottom: 10px;
    box-shadow: 0 1px 2px color-mix(in srgb, var(--text) 6%, transparent);
    transition: border-color 0.12s, background 0.12s, box-shadow 0.12s;
  }
  .folder.drag-live { border-style: dashed; }
  .folder.drop-target {
    border-color: var(--accent); border-style: solid;
    background: color-mix(in srgb, var(--accent) 8%, var(--panel));
    box-shadow: 0 0 0 2px color-mix(in srgb, var(--accent) 30%, transparent);
  }
  .folder-head { display: flex; align-items: center; gap: 8px; padding: 10px 12px; }
  /* Reorder grip. Faint until the row is hovered - it is a power feature, and
     a permanent handle on every folder is clutter on a page you mostly read. */
  .t-grip {
    cursor: grab; user-select: none; line-height: 1;
    color: var(--text-dim); opacity: 0; transition: opacity 0.12s;
    padding: 2px 1px; border-radius: 4px; font-size: 13px;
  }
  .folder:hover .t-grip, .t-grip:focus-visible { opacity: 0.6; }
  .t-grip:hover { opacity: 1; }
  .t-grip:active { cursor: grabbing; }
  /* Where it would land, and the folder being carried. */
  .folder.reorder-over { box-shadow: inset 0 3px 0 -1px var(--accent); }
  .folder.reorder-self { opacity: 0.45; }
  .disclose {
    display: flex; align-items: center; gap: 9px; min-width: 0;
    background: none; border: none; color: var(--text); font: inherit;
    cursor: pointer; padding: 5px 7px; border-radius: 8px; text-align: left;
    transition: background 0.12s;
  }
  .disclose:hover { background: color-mix(in srgb, var(--text) 6%, transparent); }
  .chev { display: inline-flex; color: var(--text-dim); transition: transform 0.15s ease; }
  .folder.open .chev { transform: rotate(90deg); }
  .folder-ic { display: inline-flex; color: var(--accent); flex-shrink: 0; }
  .tname { font-size: 15px; font-weight: 700; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .count {
    font-size: 11px; font-weight: 600; color: var(--text-dim);
    background: var(--bg); border: 1px solid var(--border);
    border-radius: 9px; padding: 0 7px; min-width: 18px; text-align: center; flex-shrink: 0;
  }
  .t-sp { flex: 1; }
  /* Rename/Unlink stay out of the way until you hover the folder. */
  .folder-actions { display: flex; gap: 4px; opacity: 0; transition: opacity 0.12s; }
  .folder:hover .folder-actions, .folder:focus-within .folder-actions { opacity: 1; }
  .act-btn {
    display: inline-flex; align-items: center; gap: 4px;
    background: none; border: 1px solid transparent; color: var(--text-dim);
    border-radius: 7px; padding: 4px 8px; font-size: 12px; font-family: inherit; cursor: pointer;
  }
  .act-btn:hover { color: var(--text); background: var(--bg); border-color: var(--border); }
  .folder-new {
    display: inline-flex; align-items: center; gap: 5px; flex-shrink: 0;
    background: color-mix(in srgb, var(--accent) 10%, var(--panel));
    border: 1px solid color-mix(in srgb, var(--accent) 30%, var(--border));
    color: var(--accent); border-radius: 8px; padding: 5px 10px;
    font-size: 12.5px; font-weight: 600; font-family: inherit; cursor: pointer;
    transition: background 0.12s;
  }
  .folder-new:hover { background: color-mix(in srgb, var(--accent) 18%, var(--panel)); }
  .folder-body { border-top: 1px solid var(--border); }

  /* Flows sit on their own surface card with hairline dividers, so the list
     reads as a defined block that lifts off the page instead of floating
     text. Hover highlights the whole row like a selected band. */
  .flow-rows {
    display: flex; flex-direction: column; margin-bottom: 6px;
    background: var(--panel); border: 1px solid var(--border);
    border-radius: 14px; overflow: hidden;
    box-shadow: 0 1px 2px color-mix(in srgb, var(--text) 6%, transparent);
  }
  .flow-row {
    display: flex; align-items: center; gap: 10px; cursor: grab;
    padding: 13px 16px; border-bottom: 1px solid var(--grid-line);
    font-size: 14px; min-height: 50px; box-sizing: border-box;
    transition: background 0.1s;
  }
  .flow-row:last-child { border-bottom: none; }
  .flow-row:hover { background: color-mix(in srgb, var(--accent) 8%, var(--panel)); }
  .rname { font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
  .row-sp { flex: 1; }
  .rdate { font-size: 12px; color: var(--text-dim); white-space: nowrap; }
  .rel-badge {
    font-size: 10px; color: var(--text-dim); background: var(--bg);
    border: 1px solid var(--border); border-radius: 4px; padding: 1px 6px;
    max-width: 220px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .dupe-badge {
    font-size: 10px; font-weight: 600; border-radius: 4px; padding: 1px 6px; cursor: help;
    color: var(--mark-dropped);
    border: 1px solid color-mix(in srgb, var(--mark-dropped) 45%, transparent);
  }
  /* Delete button: inline at the row's right edge, always visible (dim), brighter
     on row hover. The two-step confirm below still guards against a misclick.
     ⚠ Selectors are `.flow-row .row-x` (specificity 0,2,0) on purpose - the base
     `.x` rule sets `position: absolute; top/right: 8px` and is declared LATER in
     this file, so a bare `.row-x` (0,1,0) lost the tie and the button flew to the
     window's top-right corner instead of sitting in the row. */
  .flow-row .row-x { position: static; top: auto; right: auto; opacity: 0.6; }
  .flow-row:hover .row-x,
  .flow-row .row-x.confirming { opacity: 1; }
  .flow-row:hover .rename-btn { opacity: 1; }
  .flow-row .rename-input { margin-right: 0; width: auto; flex: 1; font-size: 13px; }
  .row-empty { margin: 0; padding: 14px 16px; }
  .rename, .rename:focus {
    flex: 1; min-width: 0;
    background: var(--bg); border: 1px solid var(--accent); color: var(--text);
    border-radius: 6px; padding: 5px 9px; font-size: 14px; font-weight: 700;
  }

  .card-dragging { opacity: 0.4; }
  /* A big target: a near miss lands on the row and opens the flow instead.
     Always visible (dim), like the delete button. The negative margin keeps the
     row its normal height, and ::after stretches the click area to the full
     height of the row. */
  .rename-btn {
    position: relative; flex: none;
    display: inline-flex; align-items: center; justify-content: center;
    width: 36px; height: 36px; margin: -6px 0 -6px -4px; padding: 0;
    background: none; border: none; border-radius: 8px;
    color: var(--text-dim); cursor: pointer; opacity: 0.6;
  }
  .rename-btn::after { content: ""; position: absolute; inset: -7px -4px; }
  .rename-btn:hover { color: var(--accent); background: color-mix(in srgb, var(--accent) 14%, transparent); }
  .rename-input {
    background: var(--bg); border: 1px solid var(--accent); color: var(--text);
    border-radius: 4px; padding: 4px 8px; font-size: 14px; font-weight: 700;
    margin-right: 30px; width: calc(100% - 40px);
  }
  .x {
    position: absolute; top: 8px; right: 8px; background: none; border: none;
    color: var(--text-dim); font-size: 15px; cursor: pointer; border-radius: 4px; padding: 1px 6px;
  }
  .x:hover { color: var(--mark-dropped); }
  .x.confirming { background: var(--mark-dropped); color: #fff; font-size: 12px; font-weight: 600; padding: 3px 8px; }
  .empty-hint { color: var(--text-dim); font-size: 13px; font-style: normal; margin: 4px 0 10px; }
  .status { font-size: 12px; color: var(--text-dim); margin: 0 0 10px; }
</style>
