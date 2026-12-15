// Persistence bridge: Tauri native commands when running in the app,
// IndexedDB when running as a web page (the web build; see src/lib/web/idb.ts).
// localStorage was the old browser store - ~5 MB, so it is only read now, to
// move anything saved there into IndexedDB once.

import type { Round, RoundMeta } from "./types";
import { migrateLegacyRound } from "./round.svelte";
import { invoke as ipcInvoke } from "./ipc";
import { doing } from "./activity";
import { idbDelete, idbEntries, idbGet, idbPut, track } from "$lib/web/idb";
import { noteLocalDelete, noteLocalWrite } from "$lib/web/syncHooks";

const LS_PREFIX = "debate-flow:round:";

function inTauri(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

async function invoke<T>(cmd: string, args?: Record<string, unknown>): Promise<T> {
  // Through ipc.ts: file commands run off the main thread, in call order.
  return ipcInvoke<T>(cmd, args);
}

export async function saveRound(round: Round): Promise<void> {
  await saveRoundJson(round.id, doing("saving", () => JSON.stringify(round)));
}

/** Write an already-serialized round. The hot autosave path uses this so the
 *  round is walked ONCE (stringify) instead of twice ($state.snapshot deep-clone
 *  and then stringify) on every flush. */
export async function saveRoundJson(id: string, json: string): Promise<void> {
  if (inTauri()) {
    await invoke("save_round", { id, json });
  } else {
    await track(webSaveRoundJson(id, json));
  }
}

export async function loadRound(id: string): Promise<Round | null> {
  if (inTauri()) {
    try {
      const raw = await invoke<string>("load_round", { id });
      return doing("opening_flow", () => migrateLegacyRound(JSON.parse(raw)));
    } catch {
      return null;
    }
  }
  await migrateLocalStorageRounds();
  const raw = await idbGet<string>("rounds", id);
  return raw ? doing("opening_flow", () => migrateLegacyRound(JSON.parse(raw))) : null;
}

export async function deleteRound(id: string): Promise<void> {
  if (inTauri()) {
    await invoke("delete_round", { id });
  } else {
    await idbDelete("rounds", id);
    await idbDelete("metas", id);
    noteLocalDelete("round", id);
  }
}

export async function listRounds(): Promise<RoundMeta[]> {
  if (!inTauri()) return webListRounds();
  // The backend reads just these fields (and caches them per file until it
  // changes) instead of shipping every round in full - see list_round_metas.
  // Same result; absent fields come back null, so map them back to absent.
  try {
    const metas = await invoke<RoundMeta[]>("list_round_metas");
    return metas
      .filter((m) => m && typeof m.id === "string")
      .map((m) => ({
        ...m,
        name: m.name ?? "",
        tournament: m.tournament ?? "",
        opponent: m.opponent ?? "",
        templateName: m.templateName ?? "",
        sheets: (m.sheets ?? []).map((s) => ({ title: s.title ?? "", kind: s.kind, ...(s.color ? { color: s.color } : {}) })),
        updatedAt: m.updatedAt ?? 0,
        ...(m.filePath ? { filePath: m.filePath } : { filePath: undefined }),
      }))
      .sort((a, b) => b.updatedAt - a.updatedAt);
  } catch {
    /* older backend - fall through to the full read */
  }
  const raws = await invoke<string[]>("list_rounds");
  const rounds = raws.flatMap((r) => {
    try {
      return [JSON.parse(r) as Round];
    } catch {
      return [];
    }
  });
  return rounds.map(metaOf).sort((a, b) => b.updatedAt - a.updatedAt);
}

function metaOf(r: Round): RoundMeta {
  return {
    id: r.id,
    name: r.name,
    tournament: r.tournament,
    opponent: r.opponent,
    templateName: r.template.name,
    sheets: r.sheets.map((s) => ({
      title: s.title,
      kind: s.kind,
      color: s.color,
    })),
    updatedAt: r.updatedAt,
    filePath: r.filePath,
  };
}

// ---- Web build ------------------------------------------------------------
//
// Each round is stored as its JSON TEXT (a string is cheap to hand to
// IndexedDB; a big object graph is not). Its dashboard summary is cached in
// "metas" the way the Rust backend caches list_round_metas per file: a save
// drops the summary, and the next listing rebuilds only the ones missing - so
// opening the dashboard doesn't parse every flow ever saved.

async function webSaveRoundJson(id: string, json: string): Promise<void> {
  await migrateLocalStorageRounds();
  // Both in flight before either awaits, so they commit in this order.
  const put = idbPut("rounds", id, json);
  const drop = idbDelete("metas", id);
  await Promise.all([put, drop]);
  noteLocalWrite("round", id);
}

async function webListRounds(): Promise<RoundMeta[]> {
  await migrateLocalStorageRounds();
  const [raws, metas] = await Promise.all([
    idbEntries<string>("rounds"),
    idbEntries<RoundMeta>("metas"),
  ]);
  const cached = new Map(metas);
  const out: RoundMeta[] = [];
  for (const [id, raw] of raws) {
    let meta = cached.get(id);
    if (!meta) {
      try {
        meta = metaOf(migrateLegacyRound(JSON.parse(raw)));
      } catch {
        continue; // unreadable - skip it, as the desktop listing does
      }
      void idbPut("metas", id, meta);
    }
    out.push(meta);
  }
  return out.sort((a, b) => b.updatedAt - a.updatedAt);
}

let lsMigrated: Promise<void> | null = null;

/** Once per page load: move rounds the old browser fallback left in
 *  localStorage into IndexedDB, then free that space. A round already in
 *  IndexedDB wins (it can only be newer). */
function migrateLocalStorageRounds(): Promise<void> {
  if (lsMigrated) return lsMigrated;
  lsMigrated = (async () => {
    const keys: string[] = [];
    try {
      for (let i = 0; i < localStorage.length; i++) {
        const k = localStorage.key(i);
        if (k?.startsWith(LS_PREFIX)) keys.push(k);
      }
    } catch {
      return;
    }
    for (const k of keys) {
      const id = k.slice(LS_PREFIX.length);
      const raw = localStorage.getItem(k);
      if (!raw) continue;
      try {
        if ((await idbGet<string>("rounds", id)) === undefined) await idbPut("rounds", id, raw);
        localStorage.removeItem(k);
      } catch (e) {
        console.warn("[web] couldn't move round into IndexedDB", id, e);
      }
    }
  })();
  return lsMigrated;
}
