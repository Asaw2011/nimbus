// Remappable keybindings. Core grid motions (Enter, Tab, arrows) are fixed -
// they're the Excel/paper muscle memory the app is built around. Everything
// else can be rebound in Settings.

export interface Combo {
  key: string; // KeyboardEvent.key, lowercase for letters
  mod?: boolean; // ⌘ on Mac / Ctrl elsewhere
  shift?: boolean;
  alt?: boolean;
}

export type ActionId =
  | "insertRowBelow"
  | "insertRowAbove"
  | "insertRow3Below"
  | "insertRow3Above"
  | "deleteRow"
  | "clearCell"
  | "jumpFilledUp"
  | "jumpFilledDown"
  | "jumpRowsUp"
  | "jumpRowsDown"
  | "extendArg"
  | "replyToArg"
  | "markDropped"
  | "markStarred"
  | "markImpact"
  | "underline"
  | "markAnalytic"
  | "markCard"
  | "newSheet"
  | "prevSheet"
  | "nextSheet"
  | "moveSheetLeft"
  | "moveSheetRight"
  | "toggleSpread"
  | "toggleDoc"
  | "toggleTimer"
  | "goHome"
  | "toggleHelp"
  | "openSettings"
  | "openDocSearch"
  | "zoomIn"
  | "zoomOut"
  | "zoomReset"
  | "authorLookup"
  | "sendCellsToDoc"
  | "sendRowToDoc"
  | "removeFromDoc"
  | "undo"
  | "redo"
  | "answerNext"
  | "answerPrev"
  | "answerGroup"
  | "answerUngroup"
  // Speech-doc editor actions (only fire while the doc has focus).
  | "docBody"
  | "docPocket"
  | "docHat"
  | "docBlock"
  | "docTag"
  | "docAnalytic"
  | "docUndertag"
  | "docCite"
  | "docEmphasis"
  | "docUnderline"
  | "docClearFormat"
  | "docBold"
  | "docItalic"
  | "docFind"
  | "docReplace"
  | "docCondense"
  | "docUncondense"
  | "docPrevCite"
  | "docSaveAs"
  | "docQuickCards"
  | "docHighlight"
  | "docShrink"
  | "docRegrow"
  | "docPrevHeading"
  | "docNextHeading"
  | "docMoveUp"
  | "docMoveDown"
  | "docReadMode"
  | "docMarker"
  | "sendToSpeechCursor"
  | "sendLineToFlow";

export const ACTION_LABELS: Record<ActionId, string> = {
  insertRowBelow: "Insert row below",
  insertRowAbove: "Insert row above",
  insertRow3Below: "Insert several rows below",
  insertRow3Above: "Insert several rows above",
  deleteRow: "Delete row",
  clearCell: "Clear cell",
  jumpFilledUp: "Jump to filled cell above",
  jumpFilledDown: "Jump to filled cell below",
  jumpRowsUp: "Jump up several rows",
  jumpRowsDown: "Jump down several rows",
  extendArg: "Extend argument",
  replyToArg: "Answer argument",
  markDropped: "Mark dropped",
  markStarred: "Star",
  markImpact: "Mark impact",
  underline: "Underline",
  markAnalytic: "Mark analytic",
  markCard: "Mark card",
  newSheet: "New sheet",
  prevSheet: "Previous sheet",
  nextSheet: "Next sheet",
  moveSheetLeft: "Move sheet left",
  moveSheetRight: "Move sheet right",
  toggleSpread: "Stack flows",
  toggleDoc: "Toggle speech doc",
  toggleTimer: "Toggle timer",
  goHome: "Manage panel",
  toggleHelp: "Help and shortcuts",
  openSettings: "Open settings",
  openDocSearch: "Search prep files",
  zoomIn: "Zoom in",
  zoomOut: "Zoom out",
  zoomReset: "Reset zoom",
  authorLookup: "Argument lookup",
  sendCellsToDoc: "Send cells to doc",
  sendRowToDoc: "Send row to doc",
  removeFromDoc: "Remove from doc",
  undo: "Undo",
  redo: "Redo",
  answerNext: "Next answer number",
  answerPrev: "Previous answer number",
  answerGroup: "Group answers",
  answerUngroup: "Ungroup answers",
  docBody: "Body text",
  docPocket: "Pocket heading",
  docHat: "Hat heading",
  docBlock: "Block heading",
  docTag: "Tag",
  docAnalytic: "Analytic",
  docUndertag: "Undertag",
  docCite: "Cite mark",
  docEmphasis: "Emphasis mark",
  docUnderline: "Underline mark",
  docClearFormat: "Clear formatting",
  docBold: "Bold",
  docItalic: "Italic",
  docFind: "Find",
  docReplace: "Find and replace",
  docCondense: "Condense card",
  docUncondense: "Uncondense card",
  docPrevCite: "Copy previous cite",
  docSaveAs: "Save as (with or without analytics)",
  docQuickCards: "Quick cards",
  docHighlight: "Highlight",
  docShrink: "Shrink card",
  docRegrow: "Card back to full size",
  docPrevHeading: "Previous heading",
  docNextHeading: "Next heading",
  docMoveUp: "Move card up",
  docMoveDown: "Move card down",
  docReadMode: "Read mode",
  docMarker: "Mark where you stopped",
  sendToSpeechCursor: "Send to speech doc at cursor",
  sendLineToFlow: "Send tag to flow",
};

/** Each action can have any number of bindings (including none). */
export const DEFAULT_KEYMAP: Record<ActionId, Combo[]> = {
  insertRowBelow: [{ key: "enter", mod: true }],
  insertRowAbove: [{ key: "enter", mod: true, shift: true }],
  insertRow3Below: [{ key: "enter", mod: true, alt: true }],
  insertRow3Above: [{ key: "enter", mod: true, alt: true, shift: true }],
  deleteRow: [{ key: "backspace", mod: true, shift: true }],
  // Ctrl/⌘+Alt+Backspace - sits beside Delete row (Ctrl+Shift+Backspace): same
  // key, different modifier, so the pair reads as "cell vs row".
  //
  // This was Ctrl+Shift+Delete and that DID NOT WORK in the packaged build.
  // WebView2 handles Ctrl+Shift+Delete itself (the browser "clear browsing
  // data" accelerator) and never forwards it to the page, so the keybind was
  // silently dead while every other bind on the same handler worked. Note this
  // is NOT true of browser accelerators generally - Ctrl+Shift+C (devtools
  // inspect) and Ctrl+D (bookmark) both reach the page fine and are already
  // bound here; only the few Edge handles at browser level get eaten. Don't
  // reintroduce a binding on those.
  //
  // Also deliberately NOT plain Ctrl+Delete (taken by removeFromDoc) and NOT
  // Ctrl+Backspace, which would shadow delete-previous-word while typing.
  clearCell: [{ key: "backspace", mod: true, alt: true }],
  // Excel's "jump to the data". Shares Ctrl/⌘+↑/↓ with docUnderline/docEmphasis
  // - a FOURTH deliberate cross-surface collision (see the note above): these
  // fire from GridCell's editor, those from the speech doc's, so neither can
  // reach the other. Rebindable in Settings → Keyboard if the overlap grates.
  jumpFilledUp: [{ key: "arrowup", mod: true }],
  jumpFilledDown: [{ key: "arrowdown", mod: true }],
  jumpRowsUp: [{ key: "pageup" }],
  jumpRowsDown: [{ key: "pagedown" }],
  extendArg: [{ key: "g", mod: true }],
  // Pairs with extendArg on Ctrl/⌘+G: same key, shifted, opposite direction
  // (extend goes to your NEXT speech, reply goes to the opponent’s). Checked
  // free against every other Ctrl+Shift binding here.
  replyToArg: [{ key: "g", mod: true, shift: true }],
  markDropped: [{ key: "d", mod: true }],
  markStarred: [{ key: "s", mod: true, shift: true }],
  // Ctrl/⌘+Shift+1 - the key with ! on it, which is the mark's glyph. With
  // Shift held the browser reports "!" (US layout), so that is what is matched.
  markImpact: [{ key: "!", mod: true, shift: true }],
  underline: [{ key: "u", mod: true }],
  markAnalytic: [{ key: "a", mod: true, shift: true }],
  markCard: [{ key: "c", mod: true, shift: true }],
  newSheet: [{ key: "t", mod: true }],
  prevSheet: [{ key: "[", mod: true }],
  nextSheet: [{ key: "]", mod: true }],
  moveSheetLeft: [{ key: "arrowleft", mod: true, shift: true }],
  moveSheetRight: [{ key: "arrowright", mod: true, shift: true }],
  toggleSpread: [{ key: "b", mod: true }],
  // Was hard-wired to ⌘D, which collided with Mark dropped. Its own rebindable
  // action now, on a free key.
  toggleDoc: [{ key: "e", mod: true }],
  // NOT Ctrl/⌘+T - that is newSheet, and both handlers are window-level on the
  // flow, so sharing it would genuinely double-fire (not a cross-surface
  // overlap like the ⌘↑/↓ pair). Ctrl+Shift+T was the other candidate and was
  // passed over deliberately: it's the browser "reopen closed tab" accelerator,
  // the same class as Ctrl+Shift+Delete, which WebView2 ate silently in the
  // packaged build. Ctrl/⌘+Alt+T has no browser or menu meaning at all.
  toggleTimer: [{ key: "t", mod: true, alt: true }],
  goHome: [{ key: "0", mod: true }],
  toggleHelp: [{ key: "/", mod: true }],
  openSettings: [{ key: ",", mod: true }],
  openDocSearch: [{ key: "k", mod: true }],
  zoomIn: [{ key: "=", mod: true }],
  zoomOut: [{ key: "-", mod: true }],
  zoomReset: [{ key: "0", mod: true, shift: true }],
  // NOT ⌘Space - macOS Spotlight eats that before the app sees it. ⌘J is free.
  authorLookup: [{ key: "j", mod: true }],
  // Flow → speech doc sends. Bare ` (the tilde key) sends the cell/selection;
  // Ctrl+` the whole row; Ctrl+Delete clears the cell and pulls its card back
  // out of the doc. (` / Ctrl+` mirror the doc-side send binds by design.)
  sendCellsToDoc: [{ key: "`" }],
  sendRowToDoc: [{ key: "`", mod: true }],
  removeFromDoc: [{ key: "delete", mod: true }],
  undo: [{ key: "z", mod: true }],
  redo: [{ key: "z", mod: true, shift: true }, { key: "y", mod: true }],
  // Answer numbers. Alt, not a bare ] - that is a character you type in a cell.
  // Window-level like the ` send, so cell key routing is never involved. With
  // Shift the key reports "}" / "{" (US layout), so that is what is matched.
  answerNext: [{ key: "]", alt: true }],
  answerPrev: [{ key: "[", alt: true }],
  answerGroup: [{ key: "}", alt: true, shift: true }],
  answerUngroup: [{ key: "{", alt: true, shift: true }],
  // Speech-doc styles/marks (match the CardMirror personal binds shown on the
  // toolbar), plus the F-keys Verbatim, CardMirror and Falcon all share. These
  // only fire while the doc editor has focus.
  docBody: [{ key: "0", mod: true }],
  docPocket: [{ key: "1", mod: true }, { key: "f4" }],
  docHat: [{ key: "2", mod: true }, { key: "f5" }],
  docBlock: [{ key: "3", mod: true }, { key: "f6" }],
  docTag: [{ key: "4", mod: true }, { key: "f7" }],
  docAnalytic: [{ key: "5", mod: true }, { key: "f7", mod: true }],
  docUndertag: [{ key: "6", mod: true }, { key: "f8", mod: true }],
  docCite: [{ key: "9", mod: true }, { key: "f8" }],
  docEmphasis: [{ key: "arrowdown", mod: true }, { key: "f10" }],
  docUnderline: [{ key: "arrowup", mod: true }, { key: "f9" }],
  docClearFormat: [{ key: "arrowleft", mod: true }, { key: "f12" }],
  docBold: [{ key: "b", mod: true }],
  docItalic: [{ key: "i", mod: true }],
  docFind: [{ key: "f", mod: true }],
  docReplace: [{ key: "h", mod: true }],
  // CardMirror / Verbatim keys.
  docCondense: [{ key: "f3" }],
  docUncondense: [{ key: "f3", mod: true, alt: true, shift: true }],
  docPrevCite: [{ key: "f8", alt: true }],
  // Same as CardMirror. The flow's "star" uses it too; each only hears its own.
  docSaveAs: [{ key: "s", mod: true, shift: true }],
  docQuickCards: [{ key: "'", mod: true }],
  docHighlight: [{ key: "f11" }],
  docShrink: [{ key: "8", mod: true }],
  docRegrow: [{ key: "*", mod: true, shift: true }], // Shift+8 reports "*"
  // Shared with the flow's jump-rows pair, like the Ctrl+up/down one: each
  // surface only hears its own.
  docPrevHeading: [{ key: "pageup" }],
  docNextHeading: [{ key: "pagedown" }],
  docMoveUp: [{ key: "arrowup", mod: true, alt: true }],
  docMoveDown: [{ key: "arrowdown", mod: true, alt: true }],
  docReadMode: [{ key: "r", alt: true }],
  docMarker: [{ key: "d", mod: true, shift: true }],
  sendToSpeechCursor: [{ key: "`", mod: true }],
  // Doc → flow, like Ebb: click a tag in their doc, press it, the tag lands in
  // the flow cell you had selected and the flow steps down a row. Alt+Z is
  // what the teammate who asked for it suggested; free everywhere.
  sendLineToFlow: [{ key: "z", alt: true }],
};

/** Actions that gained an F-key in 1.8.6. Saved settings hold a copy of every
 *  bind, so a new default never reaches them on its own - see addDocFKeys. */
const DOC_F_KEYS: ActionId[] = [
  "docPocket", "docHat", "docBlock", "docTag", "docAnalytic", "docUndertag",
  "docCite", "docEmphasis", "docUnderline", "docClearFormat",
];

/** Add the F-keys beside someone's own binds, once. Leaves an action alone if
 *  they cleared it, and skips a key they already use for something else. */
export function addDocFKeys(map: Record<ActionId, Combo[]>, alsoTaken: Combo[] = []): void {
  for (const action of DOC_F_KEYS) {
    if (!map[action].length) continue;
    for (const combo of DEFAULT_KEYMAP[action].filter((c) => /^f\d/.test(c.key))) {
      const taken = [...Object.values(map).flat(), ...alsoTaken].some((c) => sameCombo(c, combo));
      if (!taken) map[action] = [...map[action], combo];
    }
  }
}

/** Keybind actions grouped into sections for the Settings UI. Every ActionId
 *  must appear in exactly one group. */
export interface ActionGroup { title: string; actions: ActionId[]; }
export const ACTION_GROUPS: ActionGroup[] = [
  {
    title: "Rows & cells",
    actions: ["insertRowBelow", "insertRowAbove", "insertRow3Below", "insertRow3Above", "deleteRow", "clearCell", "jumpFilledUp", "jumpFilledDown", "jumpRowsUp", "jumpRowsDown"],
  },
  {
    title: "Flowing & marks",
    actions: ["extendArg", "replyToArg", "markDropped", "markStarred", "markImpact", "underline", "markAnalytic", "markCard", "authorLookup"],
  },
  {
    title: "Send to speech doc",
    actions: ["sendCellsToDoc", "sendRowToDoc", "removeFromDoc"],
  },
  {
    title: "Answer numbers (when turned on)",
    actions: ["answerNext", "answerPrev", "answerGroup", "answerUngroup"],
  },
  {
    title: "Sheets",
    actions: ["newSheet", "prevSheet", "nextSheet", "moveSheetLeft", "moveSheetRight"],
  },
  {
    title: "View & zoom",
    actions: ["toggleSpread", "toggleDoc", "toggleTimer", "goHome", "openDocSearch", "zoomIn", "zoomOut", "zoomReset"],
  },
  {
    title: "App",
    actions: ["undo", "redo", "toggleHelp", "openSettings"],
  },
  {
    title: "Speech doc",
    actions: [
      "docPocket", "docHat", "docBlock", "docTag", "docAnalytic", "docUndertag", "docBody",
      "docCite", "docEmphasis", "docUnderline", "docClearFormat", "docBold", "docItalic", "docFind", "docReplace", "docQuickCards",
      "docHighlight", "docCondense", "docUncondense", "docPrevCite", "docSaveAs", "docShrink", "docRegrow", "docPrevHeading", "docNextHeading", "docMoveUp", "docMoveDown", "docReadMode", "docMarker",
      "sendToSpeechCursor", "sendLineToFlow",
    ],
  },
];

/** Fixed behaviors that live OUTSIDE the remappable keymap - the sheet-number
 *  jumps, clipboard, Save, and the core grid motions. They can't be rebound,
 *  but the rebinder warns before letting a new binding shadow one of them, so
 *  "silent" overlaps like the old ⌘D one can't creep back in. */
export const RESERVED_COMBOS: { combo: Combo; label: string }[] = [
  { combo: { key: "c", mod: true }, label: "Copy cells" },
  { combo: { key: "v", mod: true }, label: "Paste cells" },
  { combo: { key: "s", mod: true }, label: "Save flow" },
  ...Array.from({ length: 9 }, (_, i) => ({
    combo: { key: String(i + 1), mod: true } as Combo,
    label: `Jump to sheet ${i + 1}`,
  })),
  { combo: { key: "enter" }, label: "Next row (grid motion)" },
  { combo: { key: "enter", shift: true }, label: "New line in cell (grid motion)" },
  { combo: { key: "tab" }, label: "Next speech (grid motion)" },
  { combo: { key: "tab", shift: true }, label: "Previous speech (grid motion)" },
  { combo: { key: "arrowup" }, label: "Move up (grid motion)" },
  { combo: { key: "arrowdown" }, label: "Move down (grid motion)" },
  { combo: { key: "arrowleft" }, label: "Move left (grid motion)" },
  { combo: { key: "arrowright" }, label: "Move right (grid motion)" },
];

/** Default count for the two bulk row-insert actions. User-editable in Settings. */
export const DEFAULT_BULK_ROWS = 3;

/** Action label, with the live bulk-row / jump counts folded into their actions. */
export function actionLabel(action: ActionId, bulkRows: number, jumpRows = 5): string {
  if (action === "insertRow3Below") return `Insert ${bulkRows} rows below`;
  if (action === "insertRow3Above") return `Insert ${bulkRows} rows above`;
  if (action === "jumpRowsDown") return `Jump down ${jumpRows} rows`;
  if (action === "jumpRowsUp") return `Jump up ${jumpRows} rows`;
  return ACTION_LABELS[action];
}

export function matches(e: KeyboardEvent, combo: Combo): boolean {
  const k = e.key.toLowerCase();
  // macOS: Option+letter TYPES a symbol (⌥Z reports "Ω"), so an Alt+letter
  // bind could never fire there. Fall back to the physical key, but only when
  // the reported key isn't a plain letter - so other layouts are untouched.
  const phys = e.altKey && !/^[a-z]$/.test(k) && /^Key[A-Z]$/.test(e.code ?? "") ? e.code.slice(3).toLowerCase() : null;
  return (
    (k === combo.key || phys === combo.key) &&
    (e.metaKey || e.ctrlKey) === !!combo.mod &&
    e.shiftKey === !!combo.shift &&
    e.altKey === !!combo.alt
  );
}

export function matchesAny(e: KeyboardEvent, combos: Combo[] | undefined): boolean {
  return !!combos?.some((c) => matches(e, c));
}

export function sameCombo(a: Combo, b: Combo): boolean {
  return (
    a.key === b.key &&
    !!a.mod === !!b.mod &&
    !!a.shift === !!b.shift &&
    !!a.alt === !!b.alt
  );
}

/** Label of the reserved (fixed) behavior `combo` would shadow, or null. */
export function reservedBinding(combo: Combo): string | null {
  return RESERVED_COMBOS.find((r) => sameCombo(r.combo, combo))?.label ?? null;
}

// Mac uses compact symbols with no separator (⌘⇧↵); Windows/Linux use word
// modifiers joined with "+" (Ctrl+Shift+Enter) - the native, readable style,
// and no cramped ⇧ arrow.
const KEY_LABELS_MAC: Record<string, string> = {
  enter: "↵",
  backspace: "⌫",
  delete: "⌦",
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
  pageup: "⇞",
  pagedown: "⇟",
  " ": "Space",
  "`": "`",
  "}": "]",
  "{": "[",
  "!": "1",
  "*": "8",
};
const KEY_LABELS_WIN: Record<string, string> = {
  "`": "`",
  enter: "Enter",
  backspace: "Backspace",
  delete: "Delete",
  escape: "Esc",
  arrowup: "↑",
  arrowdown: "↓",
  arrowleft: "←",
  arrowright: "→",
  pageup: "PgUp",
  pagedown: "PgDn",
  " ": "Space",
  // Shift+] reports "}" - show the key you actually press.
  "}": "]",
  "{": "[",
  "!": "1",
  "*": "8",
};

export function comboLabel(combo: Combo, isMac: boolean): string {
  const parts: string[] = [];
  if (isMac) {
    if (combo.mod) parts.push("⌘");
    if (combo.alt) parts.push("⌥");
    if (combo.shift) parts.push("⇧");
    parts.push(KEY_LABELS_MAC[combo.key] ?? combo.key.toUpperCase());
    return parts.join("");
  }
  if (combo.mod) parts.push("Ctrl");
  if (combo.shift) parts.push("Shift");
  if (combo.alt) parts.push("Alt");
  parts.push(KEY_LABELS_WIN[combo.key] ?? combo.key.toUpperCase());
  return parts.join("+");
}

export function combosLabel(combos: Combo[] | undefined, isMac: boolean): string {
  if (!combos || combos.length === 0) return "-";
  return combos.map((c) => comboLabel(c, isMac)).join(" / ");
}

/** Build a Combo from a keydown event during rebinding; null for bare modifiers. */
export function comboFromEvent(e: KeyboardEvent): Combo | null {
  if (["Meta", "Control", "Shift", "Alt"].includes(e.key)) return null;
  return {
    key: e.key.toLowerCase(),
    mod: e.metaKey || e.ctrlKey || undefined,
    shift: e.shiftKey || undefined,
    alt: e.altKey || undefined,
  };
}
