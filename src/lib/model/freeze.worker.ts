// The freeze watcher's own thread. It asks the app "still there?" twice a second
// and times the answer. See freezewatch.ts for the why.
//
// ⚠ It counts AWAKE time, not clock time. When a laptop sleeps, this thread stops
// too, so its own ticks come back with a hole in them - and that hole is not
// counted. (Before this, a one-hour nap was logged as a one-hour freeze: 86 of 89
// "freezes" on Adam's PC were sleep.)
//
// A freeze that never ends (you force-quit) can't be reported by the frozen app,
// so this thread writes it down as it happens; the next launch picks it up.

type ToWorker =
  | { t: "pong"; id: number; visible: boolean }
  | { t: "visible"; visible: boolean }
  | { t: "job"; job: string | null };

const ctx = self as unknown as {
  onmessage: ((e: MessageEvent<ToWorker>) => void) | null;
  postMessage: (m: unknown) => void;
};

const TICK_MS = 500;
/** A hole this big in OUR ticks = the computer slept (or stopped the app). */
const HOLE_MS = 2_500;
const FREEZE_MS = 2_000;
/** From here on, keep a written note in case the app never comes back. */
const NOTE_MS = 4_000;
/** After a wake, the whole computer is slow for a moment. */
const WAKING_MS = 10_000;

let last = Date.now();
let sleptAt = 0;
let visible = true;
let job: string | null = null;
let ping: { id: number; at: number; awake: number; visible: boolean; noted: number } | null = null;
let nextId = 1;

/** Move our clock on; returns how much of the time since was spent awake. */
function elapsed(): number {
  const now = Date.now();
  const gap = now - last;
  last = now;
  if (gap >= HOLE_MS || gap < 0) {
    sleptAt = now;
    return 0;
  }
  return gap;
}

// ---- the written note (IndexedDB: the only storage a worker has) ----------

const KEY = "unfinished";
let db: Promise<IDBDatabase> | null = null;
function open(): Promise<IDBDatabase> {
  db ??= new Promise((resolve, reject) => {
    const r = indexedDB.open("nimbus-freeze", 1);
    r.onupgradeneeded = () => r.result.createObjectStore("s");
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error);
  });
  return db;
}
async function withStore<T>(mode: IDBTransactionMode, fn: (s: IDBObjectStore) => IDBRequest): Promise<T | undefined> {
  try {
    const d = await open();
    return await new Promise<T | undefined>((resolve) => {
      const r = fn(d.transaction("s", mode).objectStore("s"));
      r.onsuccess = () => resolve(r.result as T);
      r.onerror = () => resolve(undefined);
    });
  } catch {
    return undefined; // No storage: only the never-ended freezes are lost.
  }
}

// Did the last run end frozen? Read it before this run can write its own.
const ready = withStore<{ at: number; awake: number; job: string | null }>("readonly", (s) => s.get(KEY)).then(async (old) => {
  if (!old) return;
  await withStore("readwrite", (s) => s.delete(KEY));
  ctx.postMessage({ t: "unfinished", ...old });
});

// ---- watching --------------------------------------------------------------

void ready.then(() => {
  last = Date.now();
  setInterval(() => {
    const awake = elapsed();
    if (!ping) {
      ping = { id: nextId++, at: Date.now(), awake: 0, visible, noted: 0 };
      ctx.postMessage({ t: "ping", id: ping.id });
      return;
    }
    ping.awake += awake;
    if (ping.visible && ping.awake >= NOTE_MS && ping.awake - ping.noted >= 1_000) {
      ping.noted = ping.awake;
      const note = { at: ping.at, awake: ping.awake, job };
      void withStore("readwrite", (s) => s.put(note, KEY));
    }
  }, TICK_MS);
});

ctx.onmessage = (e) => {
  const m = e.data;
  if (m.t === "job") {
    job = m.job;
    return;
  }
  visible = m.visible;
  if (m.t !== "pong" || !ping || m.id !== ping.id) return;
  ping.awake += elapsed();
  const p = ping;
  ping = null;
  if (p.noted) void withStore("readwrite", (s) => s.delete(KEY));
  // Hidden at either end: nobody was looking, and a hidden window is slowed by
  // the system on purpose.
  if (p.awake < FREEZE_MS || !p.visible || !m.visible) return;
  ctx.postMessage({ t: "freeze", from: p.at, to: Date.now(), awake: p.awake, waking: sleptAt > 0 && p.at - sleptAt < WAKING_MS });
};
