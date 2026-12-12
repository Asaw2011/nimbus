// Keep a menu or popup inside what you can actually see.
//
// A guess like "the window's height less 170 px" is right only while the pane
// fills the window. Split screen, the doc under the flow, or a short window,
// and the end of the menu hangs past the edge of its pane, cut off where no
// scrolling reaches it. So measure: the room is the window cut down by every
// box around the menu that clips what overflows it.

export interface FitOpts {
  /** Which way the popup grows from where it is anchored. "down" (default):
   *  room runs from its top to the bottom edge. "up": from its bottom to the
   *  top edge (a tray anchored at the bottom). */
  grow?: "down" | "up";
  /** Also slide it back inside (a right-click menu at the pointer), using the
   *  whole height there is. */
  shift?: boolean;
}

interface Box { top: number; bottom: number; left: number; right: number }

/** The part of the window `el` can show: the window, cut down by each
 *  ancestor that clips. A position: fixed popup escapes them, so only the
 *  window counts for it. */
export function visibleBox(el: HTMLElement): Box {
  const box: Box = { top: 0, left: 0, bottom: window.innerHeight, right: window.innerWidth };
  if (getComputedStyle(el).position === "fixed") return box;
  for (let p = el.parentElement; p && p !== document.body; p = p.parentElement) {
    const cs = getComputedStyle(p);
    if (cs.overflowX === "visible" && cs.overflowY === "visible") continue;
    const r = p.getBoundingClientRect();
    box.top = Math.max(box.top, r.top);
    box.bottom = Math.min(box.bottom, r.bottom);
    box.left = Math.max(box.left, r.left);
    box.right = Math.min(box.right, r.right);
    if (cs.position === "fixed") break;
  }
  return box;
}

const EDGE = 6;

/** Svelte action: cap the popup's height to the room it has (it scrolls inside
 *  past that, and the wheel never scrolls what's behind it), and slide it in
 *  from an edge it would cross. Re-measured when the window or a pane around
 *  it changes size. */
export function fitInView(node: HTMLElement, opts: FitOpts = {}) {
  let o = opts;
  const scrolls = getComputedStyle(node).overflowY !== "visible";
  const run = () => {
    if (!node.isConnected) return;
    node.style.maxHeight = "";
    node.style.translate = "";
    const box = visibleBox(node);
    let r = node.getBoundingClientRect();
    // Popups inside a zoomed part of the page: rect pixels vs CSS pixels.
    const scale = node.offsetHeight ? r.height / node.offsetHeight || 1 : 1;
    const room = o.shift ? box.bottom - box.top
      : o.grow === "up" ? r.bottom - box.top
      : box.bottom - r.top;
    // Never taller than its own CSS cap, if it has one, nor than the room.
    const own = parseFloat(getComputedStyle(node).maxHeight);
    const maxH = Math.max(60, Math.min(Number.isFinite(own) ? own : Infinity, Math.floor((room - 2 * EDGE) / scale)));
    node.style.maxHeight = `${maxH}px`;
    if (!scrolls) node.style.overflowY = "auto";
    node.style.overscrollBehavior = "contain";
    r = node.getBoundingClientRect();
    let dx = 0;
    let dy = 0;
    if (r.right > box.right - EDGE) dx = box.right - EDGE - r.right;
    if (r.left + dx < box.left + EDGE) dx = box.left + EDGE - r.left;
    if (o.shift) {
      if (r.bottom > box.bottom - EDGE) dy = box.bottom - EDGE - r.bottom;
      if (r.top + dy < box.top + EDGE) dy = box.top + EDGE - r.top;
    }
    if (dx || dy) node.style.translate = `${Math.round(dx / scale)}px ${Math.round(dy / scale)}px`;
  };
  run();
  // A pane divider dragged, or the window resized.
  const ro = new ResizeObserver(() => run());
  const watch = node.offsetParent ?? node.parentElement;
  if (watch) ro.observe(watch);
  window.addEventListener("resize", run);
  return {
    update(next: FitOpts) { o = next ?? {}; run(); },
    destroy() { ro.disconnect(); window.removeEventListener("resize", run); },
  };
}
