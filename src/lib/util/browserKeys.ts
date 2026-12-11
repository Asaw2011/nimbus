// WebView2 is Edge underneath and keeps some of its function keys: F5 reloads
// the page, F7 offers caret browsing, F3 opens its find bar. The speech doc uses
// F4-F12 for styles, so a press that lands just outside the doc must do nothing
// instead of reloading Nimbus mid-round.

const EDGE_KEYS = new Set(["F3", "F5", "F7", "F12"]);

/** Window-level and last in line: a handler that uses the key has already run. */
export function guardBrowserKeys(): (() => void) | void {
  if (!("__TAURI_INTERNALS__" in window)) return; // leave F5 alone in the dev browser
  const onKey = (e: KeyboardEvent) => { if (EDGE_KEYS.has(e.key)) e.preventDefault(); };
  window.addEventListener("keydown", onKey);
  return () => window.removeEventListener("keydown", onKey);
}
