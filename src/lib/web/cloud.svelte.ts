// Cloud saves for the web version: a copy of the user's OWN work - flows,
// speech docs, a few settings - in their Nimbus account, so a school computer
// that wipes the browser at logout loses nothing, and signing in anywhere
// brings everything back.
//
// ⚠ PRIVACY: an ALLOWLIST decides what may leave the browser (`syncable`).
// Library files (web/library.ts) are never in it, and neither is anything
// built from them - the Doc Search index holds their text, the smart tray
// keeps copies of them. A new kind of saved data stays local unless someone
// deliberately adds it here.
//
// HOW IT SYNCS
//  - Every local save marks its item dirty (syncHooks.ts). A few seconds after
//    the last change, dirty items are uploaded: hashed (skip if unchanged since
//    the last upload), gzipped, and sent with the time they were written.
//  - On sign-in / app start, the server's list is compared with what this
//    browser last synced: newer copies come down, local-only items go up.
//  - Two computers both changed the same flow while apart: the newer one wins
//    and the other is KEPT as a copy ("... (other computer)"), so a flow is
//    never silently lost. Settings and speech docs: the newer one wins.
//  - Server unreachable (offline, not deployed, switched off): nothing breaks;
//    work stays in this browser and goes up when the server is back.

import { auth } from "$lib/model/auth.svelte";
import { idbClearAll, idbDelete, idbEntries, idbGet, idbPut, idbKeys } from "./idb";
import { onLocalChange, type SyncKind } from "./syncHooks";
import { isWeb } from "$lib/platform";

const CLOUD_URL = "https://cloud.nimbusdebate.com";
/**
 * Is the cloud server up? FALSE until cloud.nimbusdebate.com is deployed (it
 * needs R2 switched on in the Cloudflare account first). While false the web
 * version saves in the browser only, says so in Settings, and never shows
 * "can't reach cloud saves" or a leave-page prompt for uploads. Flip to true
 * and redeploy the app once the server is live. A tester's
 * localStorage "nimbus.cloudUrl" override turns it on for that browser.
 */
export const CLOUD_LIVE = false;
/** Tester override (localStorage), e.g. http://localhost:8790 for wrangler dev. */
const CLOUD_URL_KEY = "nimbus.cloudUrl";
/** Upload this long after the last change (and on tab hide). */
const UPLOAD_DELAY_MS = 4_000;
/** Keep retrying a failed upload at this pace. */
const RETRY_MS = 30_000;
/** Who this browser's local data belongs to (sync store). */
const OWNER_KEY = "@owner";

/** May this item leave the browser? */
export function syncable(kind: SyncKind, id: string): boolean {
  if (kind === "round") return true;
  return (
    id.startsWith("doc_") || // a speech doc's content (the user's own doc)
    id.startsWith("docs-list-") || // which speech docs belong to a flow
    id === "settings" ||
    id === "snippets" ||
    id === "quick-cards"
  );
}

interface SyncRec {
  /** sha-256 of the text last uploaded/downloaded; "" = never synced. */
  hash: string;
  /** When that copy was written (ms) - the server compares these. */
  updatedAt: number;
  /** Changed here since then. */
  dirty: boolean;
  /** When the local change was made. */
  localAt: number;
}

interface RemoteMeta {
  kind: SyncKind;
  id: string;
  updatedAt: number;
  hash: string;
  size: number;
  deleted?: boolean;
}

function baseUrl(): string {
  try {
    const o = localStorage.getItem(CLOUD_URL_KEY);
    if (o) return o.replace(/\/+$/, "");
  } catch {
    // default
  }
  return CLOUD_URL;
}

const keyOf = (kind: SyncKind, id: string) => `${kind}/${id}`;
const storeOf = (kind: SyncKind): "rounds" | "blobs" => (kind === "round" ? "rounds" : "blobs");

async function sha256(text: string): Promise<string> {
  const d = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text));
  return [...new Uint8Array(d)].map((b) => b.toString(16).padStart(2, "0")).join("");
}

async function gzip(text: string): Promise<Blob> {
  const s = new Blob([text]).stream().pipeThrough(new CompressionStream("gzip"));
  return new Response(s).blob();
}

async function gunzip(bytes: Blob): Promise<string> {
  const s = bytes.stream().pipeThrough(new DecompressionStream("gzip"));
  return new Response(s).text();
}

export type CloudStatus = "off" | "idle" | "saving" | "saved" | "offline" | "error" | "quota";

class CloudSync {
  status = $state<CloudStatus>("off");
  /** Items changed here and not yet in the cloud. */
  pending = $state(0);
  usedBytes = $state(0);
  quotaBytes = $state(0);
  lastSyncedAt = $state(0);
  detail = $state("");

  private dirty = new Set<string>();
  private timer: ReturnType<typeof setTimeout> | null = null;
  private running: Promise<void> | null = null;
  private runningSince = 0;
  private started = false;

  /** Start syncing (web build, signed in). Safe to call more than once. */
  /** Cloud saves exist for this browser (see CLOUD_LIVE). */
  get live(): boolean {
    if (CLOUD_LIVE) return true;
    try {
      return !!localStorage.getItem(CLOUD_URL_KEY);
    } catch {
      return false;
    }
  }

  async start(): Promise<{ changedLocal: boolean }> {
    if (!isWeb() || !auth.session?.userId) return { changedLocal: false };
    if (!this.live) {
      this.status = "off";
      this.detail = "";
      return { changedLocal: false };
    }
    if (!this.started) {
      this.started = true;
      onLocalChange((kind, id) => this.markDirty(kind, id));
      document.addEventListener("visibilitychange", () => {
        if (document.visibilityState === "hidden") void this.flush();
      });
      window.addEventListener("online", () => void this.syncNow());
    }
    const changedLocal = await this.adoptOwner(auth.session.userId);
    const pulled = await this.pull();
    this.schedule(0);
    return { changedLocal: changedLocal || pulled };
  }

  /** Upload everything pending right now (Sync now, sign-out). */
  async syncNow(): Promise<boolean> {
    await this.pull();
    await this.flush();
    return this.dirty.size === 0;
  }

  /** True while local changes haven't reached the cloud. */
  busy(): boolean {
    return this.started && this.dirty.size > 0 && this.status !== "off";
  }

  /**
   * Sign out on a shared computer: push what's left, then erase this
   * browser's copy of everything (flows, docs, settings, added library files).
   * Returns false - and erases nothing - if changes couldn't be uploaded and
   * the caller should ask before going ahead with `force`.
   */
  async signOutAndWipe(force = false): Promise<boolean> {
    // No cloud copy to fall back on: the caller must ask first (force).
    if (!this.live && !force) return false;
    if (this.started) await this.flush();
    if (this.dirty.size > 0 && !force) return false;
    await idbClearAll();
    try {
      localStorage.clear();
      sessionStorage.clear();
    } catch {
      // nothing to clear
    }
    await auth.signOut();
    return true;
  }

  // ---- internals ------------------------------------------------------------

  private markDirty(kind: SyncKind, id: string): void {
    if (!syncable(kind, id)) return;
    const k = keyOf(kind, id);
    this.dirty.add(k);
    this.pending = this.dirty.size;
    // Remember it across a closed tab: the next visit uploads it.
    void idbGet<SyncRec>("sync", k).then((rec) =>
      idbPut("sync", k, { hash: rec?.hash ?? "", updatedAt: rec?.updatedAt ?? 0, dirty: true, localAt: Date.now() } satisfies SyncRec),
    );
    this.schedule(UPLOAD_DELAY_MS);
  }

  private schedule(ms: number): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.flush(), ms);
  }

  /** Same-browser data from another account must never reach this one's cloud. */
  private async adoptOwner(userId: string): Promise<boolean> {
    const owner = await idbGet<string>("sync", OWNER_KEY);
    if (owner === userId) return false;
    if (owner && owner !== userId) {
      // Someone else signed in here last and never signed out. Their work is
      // theirs: erase it from this browser rather than upload it here.
      await idbClearAll();
      await idbPut("sync", OWNER_KEY, userId);
      return true;
    }
    // First sync in this browser: everything already here is this user's -
    // queue it all for upload.
    await idbPut("sync", OWNER_KEY, userId);
    for (const kind of ["round", "blob"] as SyncKind[]) {
      for (const id of await idbKeys(storeOf(kind))) {
        if (syncable(kind, id)) this.markDirty(kind, id);
      }
    }
    return false;
  }

  private async token(): Promise<string> {
    return auth.freshAccessToken().catch(() => "");
  }

  private async api(path: string, init: RequestInit = {}): Promise<Response | null> {
    const token = await this.token();
    if (!token) {
      this.status = "error";
      this.detail = "Sign in again to use cloud saves.";
      return null;
    }
    try {
      // Every request has a time limit: a connection that never answers (bad
      // school wifi, a dead address) must fail, not hang - a hung upload would
      // block every upload after it.
      const big = init.method === "PUT" || /\/v1\/items\/[a-z]+\//.test(path);
      return await fetch(baseUrl() + path, {
        ...init,
        headers: { ...(init.headers ?? {}), authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(big ? 120_000 : 20_000),
      });
    } catch {
      this.status = "offline";
      this.detail = "Can't reach cloud saves right now. Your work is safe in this browser.";
      return null;
    }
  }

  /** Bring down whatever changed elsewhere. Returns true if local data changed. */
  private async pull(): Promise<boolean> {
    const r = await this.api("/v1/items");
    if (!r) return false;
    if (r.status === 503) {
      this.status = "off";
      this.detail = "Cloud saves are paused. Your work is safe in this browser.";
      return false;
    }
    if (!r.ok) {
      this.status = "error";
      this.detail = `Cloud saves answered ${r.status}.`;
      return false;
    }
    const body = (await r.json()) as { items: RemoteMeta[]; usedBytes: number; quotaBytes: number };
    this.usedBytes = body.usedBytes;
    this.quotaBytes = body.quotaBytes;
    let changed = false;
    const recs = new Map(await idbEntries<SyncRec>("sync"));
    for (const m of body.items) {
      if (!syncable(m.kind, m.id)) continue;
      const k = keyOf(m.kind, m.id);
      const rec = recs.get(k);
      if (rec && rec.hash === m.hash && !m.deleted) continue; // already have it
      if (rec?.dirty && rec.localAt >= m.updatedAt) continue; // ours is newer - upload wins
      if (m.deleted) {
        // Already handled this deletion (or never had the item): nothing to do.
        if (rec && !rec.dirty && rec.hash === "" && rec.updatedAt >= m.updatedAt) continue;
        const hadIt = (await idbGet<string>(storeOf(m.kind), m.id)) !== undefined;
        if (hadIt && rec?.dirty && m.kind === "round") {
          // Deleted elsewhere but changed here: keep it, as a copy.
          await this.keepLocalCopy(m.id);
        }
        if (hadIt) {
          await idbDelete(storeOf(m.kind), m.id);
          if (m.kind === "round") await idbDelete("metas", m.id);
          changed = true;
        }
        await idbPut("sync", k, { hash: "", updatedAt: m.updatedAt, dirty: false, localAt: m.updatedAt } satisfies SyncRec);
        this.dirty.delete(k);
        continue;
      }
      if (rec?.dirty && m.kind === "round") await this.keepLocalCopy(m.id);
      const got = await this.api(`/v1/items/${m.kind}/${encodeURIComponent(m.id)}`);
      if (!got?.ok) continue;
      const text = await gunzip(await got.blob());
      await idbPut(storeOf(m.kind), m.id, text);
      if (m.kind === "round") await idbDelete("metas", m.id);
      // Small blobs are also read synchronously at start-up from localStorage.
      if (m.kind === "blob" && text.length <= 128 * 1024) {
        try {
          localStorage.setItem("debate-flow:blob:" + m.id, text);
        } catch {
          // the IndexedDB copy is the real one
        }
      }
      await idbPut("sync", k, { hash: m.hash, updatedAt: m.updatedAt, dirty: false, localAt: m.updatedAt } satisfies SyncRec);
      this.dirty.delete(k);
      changed = true;
    }
    // Pick up anything left dirty by a tab that closed before uploading.
    for (const [k, rec] of recs) if (rec.dirty && k !== OWNER_KEY) this.dirty.add(k);
    this.pending = this.dirty.size;
    if (this.status !== "offline") this.status = this.dirty.size ? "idle" : "saved";
    this.lastSyncedAt = Date.now();
    return changed;
  }

  /** Two computers changed one flow: save THIS computer's version under a new
   *  id before the other one replaces it. */
  private async keepLocalCopy(id: string): Promise<void> {
    const text = await idbGet<string>("rounds", id);
    if (!text) return;
    try {
      const r = JSON.parse(text) as { id: string; name?: string; updatedAt?: number; filePath?: string };
      r.id = `${id}-copy-${Date.now().toString(36)}`;
      r.name = `${r.name || "Flow"} (this computer's copy)`;
      r.updatedAt = Date.now();
      delete r.filePath;
      await idbPut("rounds", r.id, JSON.stringify(r));
      this.markDirty("round", r.id);
    } catch {
      // unreadable - nothing worth keeping
    }
  }

  /** Upload every dirty item, one at a time. */
  async flush(): Promise<void> {
    // Watchdog: requests time out, but if a run is ever stuck anyway, don't let
    // it block every later upload - start a fresh one.
    if (this.running && Date.now() - this.runningSince < 5 * 60_000) return this.running;
    if (!this.started || !auth.session) return;
    this.runningSince = Date.now();
    // eslint-disable-next-line prefer-const
    let run: Promise<void> | undefined;
    run = this.running = (async () => {
      try {
        for (const k of [...this.dirty]) {
          const ok = await this.upload(k);
          if (!ok) break; // offline / quota / error - try again later
        }
      } finally {
        if (this.running === run) this.running = null;
        this.pending = this.dirty.size;
        if (this.dirty.size === 0 && this.status !== "off") {
          this.status = "saved";
          this.lastSyncedAt = Date.now();
        } else if (this.dirty.size) {
          this.schedule(RETRY_MS);
        }
      }
    })();
    return run;
  }

  private async upload(k: string): Promise<boolean> {
    const slash = k.indexOf("/");
    const kind = k.slice(0, slash) as SyncKind;
    const id = k.slice(slash + 1);
    const rec = (await idbGet<SyncRec>("sync", k)) ?? { hash: "", updatedAt: 0, dirty: true, localAt: Date.now() };
    const text = await idbGet<string>(storeOf(kind), id);
    this.status = "saving";

    if (text === undefined) {
      // Deleted here.
      const r = await this.api(`/v1/items/${kind}/${encodeURIComponent(id)}?updatedAt=${rec.localAt}`, { method: "DELETE" });
      if (!r) return false;
      if (r.ok) {
        this.dirty.delete(k);
        // Record it as a settled deletion, so the next pull skips its tombstone.
        await idbPut("sync", k, { hash: "", updatedAt: rec.localAt, dirty: false, localAt: rec.localAt });
        return true;
      }
      if (r.status === 409) {
        // Changed on another computer after it was deleted here: their newer
        // copy wins - the next pull brings it back.
        this.dirty.delete(k);
        await idbPut("sync", k, { hash: "", updatedAt: 0, dirty: false, localAt: 0 });
        return true;
      }
      return this.failed(r);
    }

    const hash = await sha256(text);
    if (hash === rec.hash) {
      // Saved again with no real change - nothing to send.
      this.dirty.delete(k);
      await idbPut("sync", k, { ...rec, dirty: false });
      return true;
    }
    const r = await this.api(`/v1/items/${kind}/${encodeURIComponent(id)}`, {
      method: "PUT",
      headers: { "content-type": "application/gzip", "x-updated-at": String(rec.localAt), "x-hash": hash },
      body: await gzip(text),
    });
    if (!r) return false;
    if (r.ok) {
      const { meta } = (await r.json()) as { meta: RemoteMeta };
      this.dirty.delete(k);
      // Still dirty if it changed again while uploading.
      const now = await idbGet<SyncRec>("sync", k);
      const changedSince = !!now && now.localAt > rec.localAt;
      if (changedSince) this.dirty.add(k);
      await idbPut("sync", k, { hash: meta.hash, updatedAt: meta.updatedAt, dirty: changedSince, localAt: now?.localAt ?? rec.localAt });
      return true;
    }
    if (r.status === 409) {
      // Another computer saved a newer copy. pull() brings it down (keeping
      // this computer's flow as a copy); then carry on with the rest.
      await this.pull();
      return true;
    }
    return this.failed(r);
  }

  private async failed(r: Response): Promise<boolean> {
    if (r.status === 507) {
      this.status = "quota";
      this.detail = "Your cloud space is full. New changes stay in this browser.";
    } else if (r.status === 503) {
      this.status = "off";
      this.detail = "Cloud saves are paused. Your work is safe in this browser.";
    } else {
      this.status = "error";
      this.detail = `Cloud saves answered ${r.status}. Your work is safe in this browser.`;
    }
    return false;
  }
}

export const cloud = new CloudSync();
