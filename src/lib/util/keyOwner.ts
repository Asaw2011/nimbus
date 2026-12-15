// Who a keypress belongs to: the flow, or something open next to it.
//
// The flow keeps its selected cells while you work in the speech doc (so you
// can still send them), and its shortcuts listen on the whole window. Without
// this check, Delete in the speech doc also cleared the cells still selected
// on the flow, and Ctrl+C copied them over what you copied in the doc.

const DOC = ".doc-pane, .speech-doc";

/** The last thing clicked or focused was the doc pane. Clicking its empty
 *  space or a toolbar leaves focus on <body>, so the key's own target can't
 *  tell us that by itself. */
let docLast = false;

if (typeof window !== "undefined") {
  const note = (e: Event) => {
    docLast = e.target instanceof Element && !!e.target.closest(DOC);
  };
  window.addEventListener("pointerdown", note, true);
  window.addEventListener("focusin", note, true);
}

/** True when this keypress is for the speech doc, not the flow. */
export function keyIsForDoc(e: KeyboardEvent): boolean {
  const t = e.target;
  if (!(t instanceof Element)) return false;
  if (t.closest(DOC)) return true;
  // Nothing has focus: it goes to whichever side was used last. The doc may
  // have been closed since, and then the flow gets its keys back.
  return t === document.body && docLast && !!document.querySelector(DOC);
}

/** True when a key may act on the flow's selected cells: not in the doc, and
 *  not typing in a text box outside the cells (rename, search, settings). */
export function keyIsForCells(e: KeyboardEvent): boolean {
  if (keyIsForDoc(e)) return false;
  const t = e.target;
  if (!(t instanceof HTMLElement)) return true;
  if (t.matches("input, textarea, select")) return false;
  return !t.isContentEditable || !!t.closest("[data-r]");
}
