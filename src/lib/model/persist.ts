// Persistence bridge: Tauri native commands when running in the app,
// localStorage when running as a plain web page (dev / future web build).

import type { Round, RoundMeta } from "./types";
import { migrateLegacyRound } from "./round.svelte";
import { invoke as ipcInvoke } from "./ipc";
import { doing } from "./activity";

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
    localStorage.setItem(LS_PREFIX + id, json);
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
  const raw = localStorage.getItem(LS_PREFIX + id);
  return raw ? migrateLegacyRound(JSON.parse(raw)) : null;
}

export async function deleteRound(id: string): Promise<void> {
  if (inTauri()) {
    await invoke("delete_round", { id });
  } else {
    localStorage.removeItem(LS_PREFIX + id);
  }
}

export async function listRounds(): Promise<RoundMeta[]> {
  let rounds: Round[] = [];
  if (inTauri()) {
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
    rounds = raws.flatMap((r) => {
      try {
        return [JSON.parse(r) as Round];
      } catch {
        return [];
      }
    });
  } else {
    for (let i = 0; i < localStorage.length; i++) {
      const key = localStorage.key(i);
      if (key?.startsWith(LS_PREFIX)) {
        rounds.push(JSON.parse(localStorage.getItem(key)!) as Round);
      }
    }
  }
  return rounds
    .map((r) => ({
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
    }))
    .sort((a, b) => b.updatedAt - a.updatedAt);
}
