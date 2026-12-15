// Which shell Nimbus is running in.
//
// DESKTOP = the Tauri app (Rust commands, real files on disk).
// WEB     = a plain browser tab (nimbusdebate web build, or the dev server).
//
// The web build keeps its rounds and blobs in IndexedDB (src/lib/web/idb.ts)
// where the desktop app keeps them as files; everything the two share - the
// flow grid, the speech doc, partner flow, login - is the same code.

export function isDesktop(): boolean {
  return typeof window !== "undefined" && "__TAURI_INTERNALS__" in window;
}

/**
 * True where Doc Search has a library to read: the desktop app (folders on
 * disk) and the web build (files brought into this browser - web/library.ts,
 * answered through ipc.ts). Guards that used to say "desktop only" for library
 * work use this instead.
 */
export function hasLibrary(): boolean {
  return typeof window !== "undefined";
}

export function isWeb(): boolean {
  return typeof window !== "undefined" && !("__TAURI_INTERNALS__" in window);
}
