// Frontend file index - caches the Rust scan results and exposes search.
// The Rust scan_library_roots command does the actual filesystem walk;
// this module owns the in-memory cache and the fuzzy scoring logic.

import { invoke } from "$lib/model/ipc";
import { doing } from "$lib/model/activity";
import { loadBlob, loadBlobCached, saveBlob } from "$lib/model/blobs";
import { settings } from "$lib/model/settings.svelte";
import { applyMarks, type MarkedFile } from "./file-marks";
import { hasLibrary, isWeb } from "$lib/platform";

export interface LibFile {
  path: string;
  name: string; // stem only, no extension
  ext: string;  // "docx" | "cmir" | "nimbus"
  mtime: number; // ms since epoch
  size: number;
  /**
   * True when the file is a cloud placeholder (Dropbox Smart Sync / OneDrive
   * Files On-Demand) whose contents are not on this disk.
   *
   * ⚠ Name search is unaffected - the name is in the placeholder. It matters
   * only to the CONTENT index, which has to read the bytes and would download
   * the file to do it. Absent on an index cached by a build older than this
   * flag, which reads as `undefined` and is treated as "not a placeholder", so
   * behaviour there is exactly what it was before.
   */
  offline?: boolean;
}

const CACHE_BLOB = "file-index";

/**
 * Drop repeated paths.
 *
 * ⚠ The result lists are keyed on `file.path`, and a duplicate key is a FATAL
 * Svelte render error - the whole Doc Search panel refuses to open rather than
 * showing one row twice. The scanner no longer emits repeats, but an index
 * CACHED BY AN EARLIER BUILD still contains them and is loaded straight off
 * disk at startup, so filtering only in Rust would leave anyone already
 * affected broken until something happened to trigger a rescan. Cheap enough to
 * run on every assignment and it makes the crash unreachable from stored data.
 */
function byUniquePath(files: LibFile[]): LibFile[] {
  const seen = new Set<string>();
  return files.filter((f) => (seen.has(f.path) ? false : (seen.add(f.path), true)));
}

// A free sample card file ("Midterms DA") ships inside the app and is always
// listed in Doc Search (⌘K), even for someone who hasn't added a card library
// yet - so the guided tour has something real to search and insert. Its bytes
// aren't on disk; they're fetched from the bundled asset (see readLibBytes).
export const SAMPLE_DOC_PATH = "sample://midterms-da.docx";
const SAMPLE_FILE: LibFile = {
  path: SAMPLE_DOC_PATH,
  name: "Midterms DA (sample)",
  ext: "docx",
  mtime: 1_792_000_000_000,
  size: 443748,
  offline: false,
};
/** Keep the bundled sample at the front of the library, de-duped. */
function withSample(list: LibFile[]): LibFile[] {
  return [SAMPLE_FILE, ...list.filter((f) => f.path !== SAMPLE_DOC_PATH)];
}

/** Read a library file's bytes - fetches the bundled asset for the sample,
 *  otherwise reads from disk via Tauri. Used by the content index and ⌘K insert. */
export async function readLibBytes(path: string): Promise<number[]> {
  if (path === SAMPLE_DOC_PATH) {
    const res = await fetch("/samples/midterms-da.docx");
    if (!res.ok) throw new Error("Couldn't load the bundled sample.");
    return Array.from(new Uint8Array(await res.arrayBuffer()));
  }
  return invoke<number[]>("read_binary_file", { path });
}

/** The current list (with the sample at its head) holds exactly `scanned`. */
function sameFiles(current: LibFile[], scanned: LibFile[]): boolean {
  const cur = current.filter((f) => f.path !== SAMPLE_DOC_PATH);
  if (cur.length !== scanned.length) return false;
  for (let i = 0; i < cur.length; i++) {
    const a = cur[i];
    const b = scanned[i];
    if (a.path !== b.path || a.mtime !== b.mtime || a.size !== b.size || a.offline !== b.offline || a.name !== b.name) return false;
  }
  return true;
}

class FileIndexStore {
  files = $state<LibFile[]>(withSample([]));
  scanning = $state(false);
  lastScanned = $state(0);
  error = $state("");

  constructor() {
    // Load cached index immediately for instant first paint
    const cached = loadBlobCached<{ files: LibFile[]; scannedAt: number }>(CACHE_BLOB);
    if (cached?.files) {
      this.files = withSample(byUniquePath(cached.files));
      this.lastScanned = cached.scannedAt ?? 0;
    }
    // Rescan in background when app starts. On the web the "disk" is the files
    // brought into this browser (web/library.ts via ipc.ts) - same scan.
    if (hasLibrary()) {
      // A real card library's index is far too big for the localStorage cache,
      // so it lives only on disk. Load that (fast) copy while the filesystem
      // walk runs, instead of showing an empty library until the walk finishes.
      // Never applied over a completed scan - that data is fresher.
      if (!cached?.files) {
        void loadBlob<{ files: LibFile[]; scannedAt: number }>(CACHE_BLOB).then((disk) => {
          if (this.scanDone || !disk?.files) return;
          this.files = withSample(byUniquePath(disk.files));
          this.lastScanned = disk.scannedAt ?? 0;
        });
      }
      void this.scan();
      // Rescan when window regains focus (files may have changed on disk). A
      // web library only changes when files are added or removed in Settings,
      // which rescans itself.
      if (!isWeb()) window.addEventListener("focus", () => this.scheduleRescan());
    }
  }

  /** True once a filesystem scan has produced a result this session. */
  private scanDone = false;

  private rescanTimer: ReturnType<typeof setTimeout> | null = null;

  scheduleRescan() {
    if (this.rescanTimer) clearTimeout(this.rescanTimer);
    this.rescanTimer = setTimeout(() => void this.scan(), 500);
  }

  async scan(): Promise<void> {
    const roots = settings.libraryRoots
      .filter((r) => r.enabled)
      .map((r) => r.path);

    if (roots.length === 0) {
      this.scanDone = true;
      this.files = withSample([]);
      return;
    }

    this.scanning = true;
    this.error = "";

    try {
      const found = await invoke<LibFile[]>("scan_library_roots", { roots });
      const files = doing("library_scan", () => byUniquePath(found));
      this.scanDone = true;
      // ⚠ Speed: this runs on EVERY window focus (each alt-tab back from the
      // doc). An unchanged library used to still replace the list - re-running
      // everything that reads it (Doc Search, the Smart kit refresh) - and
      // rewrite the cache file. Same files, same list: keep it.
      if (sameFiles(this.files, files)) {
        this.lastScanned = Date.now();
        return;
      }
      this.files = withSample(files);
      this.lastScanned = Date.now();
      // Persist the DEDUPED list - writing the raw one back would just reseed
      // the bad cache for the next launch.
      saveBlob(CACHE_BLOB, { files, scannedAt: this.lastScanned });
    } catch (err) {
      // Keep last known index; show non-blocking error
      this.error = err instanceof Error ? err.message : String(err);
    } finally {
      this.scanning = false;
    }
  }

  /** Multi-token substring scoring. Returns 0 if no match. */
  score(query: string, text: string): number {
    if (!query) return 1; // empty query matches everything equally
    const q = query.toLowerCase();
    return scoreLower(text.toLowerCase(), q, q.split(/\s+/).filter(Boolean));
  }

  /** Lowercased file names, rebuilt only when the scan replaces `files`. */
  private lcOf: LibFile[] | null = null;
  private lcNames: string[] = [];
  private names(): string[] {
    const files = this.files;
    if (this.lcOf !== files || this.lcNames.length !== files.length) {
      this.lcNames = files.map((f) => f.name.toLowerCase());
      this.lcOf = files;
    }
    return this.lcNames;
  }

  /** Search files by name. Returns up to `limit` results sorted by score then recency. */
  search(query: string, limit = 200): LibFile[] {
    return doing("library_search", () => this.find(query, limit));
  }

  private find(query: string, limit: number): LibFile[] {
    const raw = query.trim();
    if (!raw) {
      return this.files.slice(0, limit);
    }
    // Normalize the query ONCE. This used to happen per file (lowercase + regex
    // split + two array allocations), i.e. tens of thousands of times per
    // keystroke on a real card library.
    const q = raw.toLowerCase();
    const tokens = q.split(/\s+/).filter(Boolean);
    const lc = this.names();
    const files = this.files;
    const scored: { f: LibFile; s: number }[] = [];
    for (let i = 0; i < files.length; i++) {
      const s = scoreLower(lc[i], q, tokens);
      if (s > 0) scored.push({ f: files[i], s });
    }
    scored.sort((a, b) => b.s - a.s || b.f.mtime - a.f.mtime);
    return scored.slice(0, limit).map(({ f }) => f);
  }

  /** Doc Search's list: `search`, with pinned files first (always) and starred
   *  ones first when they match, their copies in other library folders hidden. */
  searchMarked(query: string, limit = 200): MarkedFile<LibFile>[] {
    const roots = settings.libraryRoots.filter((r) => r.enabled).map((r) => r.path);
    // ask for extra: hidden copies drop out, and the list should still be full
    const hits = this.search(query, limit + settings.starredFiles.length + settings.pinnedFiles.length + 50);
    return applyMarks(hits, this.files, roots, settings.starredFiles, settings.pinnedFiles, query).slice(0, limit);
  }
}

/** Scoring core: `t` and `q` are already lowercased, `tokens` already split. */
function scoreLower(t: string, q: string, tokens: string[]): number {
  if (t === q) return 100;
  if (t.startsWith(q)) return 80;
  if (tokens.every((tok) => t.includes(tok))) return 60;
  if (tokens.some((tok) => t.startsWith(tok))) return 40;
  if (tokens.some((tok) => t.includes(tok))) return 20;
  return 0;
}

export const fileIndex = new FileIndexStore();

/** Relative time label for display (e.g. "2h ago", "3d ago"). */
export function relativeTime(mtime: number): string {
  const diff = Date.now() - mtime;
  const min = Math.floor(diff / 60_000);
  if (min < 1) return "just now";
  if (min < 60) return `${min}m ago`;
  const hr = Math.floor(min / 60);
  if (hr < 24) return `${hr}h ago`;
  const d = Math.floor(hr / 24);
  if (d < 7) return `${d}d ago`;
  return `${Math.floor(d / 7)}w ago`;
}
