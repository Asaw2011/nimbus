// The one line from "something was saved in this browser" to cloud sync.
// persist.ts and blobs.ts call these on their WEB paths; cloud.svelte.ts
// registers the listener. No imports on purpose: blobs.ts is imported by
// almost everything, and cloud sync imports auth, which imports blobs.

export type SyncKind = "round" | "blob";

type Listener = (kind: SyncKind, id: string, deleted: boolean) => void;
let listener: Listener | null = null;
/** Saves made before sync started (app start-up) - replayed once it does. */
const early: [SyncKind, string, boolean][] = [];

export function onLocalChange(fn: Listener): void {
  listener = fn;
  for (const [k, id, d] of early.splice(0)) fn(k, id, d);
}

export function noteLocalWrite(kind: SyncKind, id: string): void {
  if (listener) listener(kind, id, false);
  else early.push([kind, id, false]);
}

export function noteLocalDelete(kind: SyncKind, id: string): void {
  if (listener) listener(kind, id, true);
  else early.push([kind, id, true]);
}
