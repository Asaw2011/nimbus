// The web build's "disk": IndexedDB.
//
// The desktop app keeps rounds and blobs as files in its app-data folder (Rust,
// lib.rs). A browser has no folder, and localStorage - the old browser fallback
// - holds only ~5 MB and is written SYNCHRONOUSLY: about fifteen flows fill it,
// and one big imported speech doc doesn't fit at all. IndexedDB gets a share of
// the disk (hundreds of MB to GBs) and writes in the background.
//
// ORDER: readwrite transactions on the same store run in the order they were
// created, so two saves of one round land oldest-first without the per-file
// queue ipc.ts needs for Rust. `idbIdle()` is the web twin of `ioIdle()`: wait
// for writes still in flight before the tab goes away.

const DB_NAME = "nimbus-web";
const DB_VERSION = 3;

/** v1: rounds, metas, blobs. v2: libmeta + libdata - the Doc Search files a
 *  user brought in (src/lib/web/library.ts). These never leave the browser.
 *  v3: sync - cloud-save bookkeeping per item (src/lib/web/cloud.svelte.ts). */
export type StoreName = "rounds" | "metas" | "blobs" | "libmeta" | "libdata" | "sync";
const STORES: StoreName[] = ["rounds", "metas", "blobs", "libmeta", "libdata", "sync"];

/** Empty every store - sign-out on a shared computer. */
export async function idbClearAll(): Promise<void> {
  const db = await open();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(STORES, "readwrite");
    for (const s of STORES) tx.objectStore(s).clear();
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error);
  });
}

let dbp: Promise<IDBDatabase> | null = null;

export function idbAvailable(): boolean {
  return typeof indexedDB !== "undefined";
}

function open(): Promise<IDBDatabase> {
  if (dbp) return dbp;
  dbp = new Promise<IDBDatabase>((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      for (const s of STORES) {
        if (!db.objectStoreNames.contains(s)) db.createObjectStore(s);
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      // Another tab upgraded the schema: let it, and reopen on next use.
      db.onversionchange = () => {
        db.close();
        dbp = null;
      };
      resolve(db);
    };
    req.onerror = () => {
      dbp = null;
      reject(req.error);
    };
    req.onblocked = () => console.warn("[web] IndexedDB open blocked by another tab");
  });
  return dbp;
}

/** Writes started but not yet committed. */
const inflight = new Set<Promise<unknown>>();

/** Count a save as in flight from the moment it is ASKED for - before any
 *  await inside it - so a "leave page?" check made right after can see it. */
export function track<T>(p: Promise<T>): Promise<T> {
  inflight.add(p);
  const done = () => inflight.delete(p);
  p.then(done, done);
  return p;
}

function run<T>(
  store: StoreName,
  mode: IDBTransactionMode,
  fn: (s: IDBObjectStore) => IDBRequest<T> | void,
): Promise<T> {
  return open().then(
    (db) =>
      new Promise<T>((resolve, reject) => {
        const tx = db.transaction(store, mode);
        const req = fn(tx.objectStore(store));
        // Resolve on COMMIT, not on the request: a write isn't safe until then.
        tx.oncomplete = () => resolve(req ? (req.result as T) : (undefined as T));
        tx.onerror = () => reject(tx.error);
        tx.onabort = () => reject(tx.error ?? new Error("IndexedDB transaction aborted"));
      }),
  );
}

export function idbPut(store: StoreName, key: string, value: unknown): Promise<void> {
  return track(run<IDBValidKey>(store, "readwrite", (s) => s.put(value, key)).then(() => undefined));
}

export function idbGet<T>(store: StoreName, key: string): Promise<T | undefined> {
  return run<T | undefined>(store, "readonly", (s) => s.get(key) as IDBRequest<T | undefined>);
}

export function idbDelete(store: StoreName, key: string): Promise<void> {
  return track(run<undefined>(store, "readwrite", (s) => s.delete(key)));
}

export function idbKeys(store: StoreName): Promise<string[]> {
  return run<IDBValidKey[]>(store, "readonly", (s) => s.getAllKeys()).then((ks) => ks.map(String));
}

/** Every [key, value] in a store. */
export async function idbEntries<T>(store: StoreName): Promise<[string, T][]> {
  const db = await open();
  return new Promise((resolve, reject) => {
    const tx = db.transaction(store, "readonly");
    const s = tx.objectStore(store);
    const keys = s.getAllKeys();
    const vals = s.getAll();
    tx.oncomplete = () => resolve(keys.result.map((k, i) => [String(k), vals.result[i] as T]));
    tx.onerror = () => reject(tx.error);
  });
}

/** Write many [key, value] pairs to one store in ONE transaction. */
export function idbPutMany(store: StoreName, entries: [string, unknown][]): Promise<void> {
  return track(
    run<undefined>(store, "readwrite", (s) => {
      for (const [k, v] of entries) s.put(v, k);
    }),
  );
}

/** Delete many keys from one store in ONE transaction. */
export function idbDeleteMany(store: StoreName, keys: string[]): Promise<void> {
  return track(
    run<undefined>(store, "readwrite", (s) => {
      for (const k of keys) s.delete(k);
    }),
  );
}

/** Wait for in-flight writes - capped, so a stuck write never traps the tab. */
export function idbIdle(maxMs = 8_000): Promise<void> {
  return Promise.race([
    Promise.allSettled([...inflight]).then(() => undefined),
    new Promise<void>((r) => setTimeout(r, maxMs)),
  ]);
}

/** True while a write hasn't committed yet (the "leave page?" check). */
export function idbBusy(): boolean {
  return inflight.size > 0;
}

/**
 * Ask the browser not to evict our data under storage pressure. Chrome grants
 * it silently to a site the user engages with; it never prompts. Best effort -
 * the cloud copy is the real protection on shared school computers.
 */
export async function requestPersistentStorage(): Promise<boolean> {
  try {
    if (await navigator.storage?.persisted?.()) return true;
    return (await navigator.storage?.persist?.()) ?? false;
  } catch {
    return false;
  }
}
