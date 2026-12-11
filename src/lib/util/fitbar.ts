// Toolbars that shrink to fit: MEASURED, never a fixed breakpoint.
//
// Fixed container widths are measured for one exact set of buttons, so every
// button added later quietly breaks them - the bar wraps at widths that
// "should" have fit. This tries each size step in turn, biggest first, and
// keeps the first one where everything sits on ONE row. What a step looks like
// is up to the bar's own CSS: `.s1`, `.s2`, ... on the wrapper, cumulative.

/** Did any item land on a second row? On one row (align-items: center) every
 *  item overlaps the centre line, so no item starts below another's bottom.
 *  Zero-height items (a spacer, a hidden group) say nothing and are skipped. */
export function wrappedRow(bar: HTMLElement): boolean {
  let minBottom = Infinity;
  let maxTop = -Infinity;
  for (const k of bar.children) {
    const el = k as HTMLElement;
    if (!el.offsetHeight) continue;
    minBottom = Math.min(minBottom, el.offsetTop + el.offsetHeight);
    maxTop = Math.max(maxTop, el.offsetTop);
  }
  return maxTop >= minBottom;
}

/** Puts exactly step `n` (so .s1 ... .sn) on the wrapper. */
export function setStep(wrap: HTMLElement, n: number, steps: number): void {
  for (let i = 1; i <= steps; i++) wrap.classList.toggle(`s${i}`, i <= n);
}

/**
 * Applies the smallest step that gets `bar` onto one row and returns it
 * (`steps` = even the last one may wrap). Synchronous: the classes go straight
 * onto the DOM and are measured in one go, so nothing paints in between and
 * there is no flicker. Svelte's class: directives then agree with what was set.
 */
export function fitSteps(wrap: HTMLElement, bar: HTMLElement, steps: number): number {
  let n = 0;
  for (; n < steps; n++) {
    setStep(wrap, n, steps);
    if (!wrappedRow(bar)) break;
  }
  setStep(wrap, n, steps);
  return n;
}

/** How many rows the buttons of `bar` sit on right now. `bar` holds groups and
 *  the groups hold the buttons; a group may wrap inside itself, so the buttons
 *  are what count. One that starts below everything in the current row begins
 *  the next. */
export function rowCount(bar: HTMLElement): number {
  const items = ([...bar.querySelectorAll(":scope > .tb-group > *")] as HTMLElement[]).filter((k) => k.offsetHeight);
  items.sort((a, b) => a.offsetTop - b.offsetTop);
  let rows = 0;
  let bottom = -Infinity;
  for (const el of items) {
    const end = el.offsetTop + el.offsetHeight;
    if (el.offsetTop >= bottom) { rows++; bottom = end; }
    else bottom = Math.max(bottom, end);
  }
  return rows;
}

/** fitSteps for a bar allowed more than one row: the first step that gets it
 *  onto `rows` or fewer, with every item inside the bar's width. */
export function fitRows(wrap: HTMLElement, bar: HTMLElement, steps: number, rows: number): number {
  let n = 0;
  for (; n < steps; n++) {
    setStep(wrap, n, steps);
    if (rowCount(bar) <= rows && bar.scrollWidth <= bar.clientWidth) break;
  }
  setStep(wrap, n, steps);
  return n;
}
