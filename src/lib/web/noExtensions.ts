// Keep browser extensions out of Nimbus's text, web version only.
//
// A website can't stop an extension from loading: the browser always lets it
// in. What it CAN do is use the opt-out each extension honours, and that is
// what this does, on every text field the app ever makes (grid cells, the
// speech doc, search boxes, names).
//
// Why: writing checkers and page restylers read and rewrite everything on the
// page. A whole speech doc is megabytes of cards, and on 2026-12-14 dropping a
// 2 MB file into the web version hung Adam's Chrome for good (Grammarly and
// Dark Reader running on it). The desktop app has no extensions, so none of
// this runs there.
//
// Covered here, per field:
//   Grammarly            data-gramm / data-gramm_editor / data-enable-grammarly
//   LanguageTool         data-lt-active
//   Microsoft Editor     data-ms-editor
//   Password managers    data-lpignore (LastPass), data-1p-ignore (1Password),
//                        data-bwignore (Bitwarden), data-form-type (Dashlane)
// and for the whole page (app.html): Dark Reader (darkreader-lock) and page
// translation (translate="no", google notranslate), which rewrites the text
// out from under the editors.
//
// ⚠ The sign-in form is left alone for password managers (email/password
// fields), so people can still fill in their Nimbus login.

const TEXT_OFF: Record<string, string> = {
  "data-gramm": "false",
  "data-gramm_editor": "false",
  "data-enable-grammarly": "false",
  "data-lt-active": "false",
  "data-ms-editor": "false",
};
const AUTOFILL_OFF: Record<string, string> = {
  "data-lpignore": "true",
  "data-1p-ignore": "true",
  "data-bwignore": "true",
  "data-form-type": "other",
};

const FIELDS = "textarea, input, [contenteditable]:not([contenteditable=\"false\"])";

function isLogin(el: Element): boolean {
  if (!(el instanceof HTMLInputElement)) return false;
  const t = el.type;
  return t === "password" || t === "email" || el.autocomplete === "username" || el.autocomplete.includes("password");
}

function stamp(el: Element): void {
  if (el instanceof HTMLInputElement && (el.type === "hidden" || el.type === "checkbox" || el.type === "radio" || el.type === "range" || el.type === "file")) return;
  for (const k in TEXT_OFF) if (el.getAttribute(k) !== TEXT_OFF[k]) el.setAttribute(k, TEXT_OFF[k]);
  if (isLogin(el)) return;
  for (const k in AUTOFILL_OFF) if (el.getAttribute(k) !== AUTOFILL_OFF[k]) el.setAttribute(k, AUTOFILL_OFF[k]);
}

/** Inside an editor: its own pieces, never touched. ProseMirror watches every
 *  change in its DOM, so stamping card nodes made a big doc slower to open. */
const inEditor = (el: Element) => !!el.parentElement?.closest("[contenteditable]");

function stampTree(root: Element): void {
  if (inEditor(root)) return;
  if (root.matches(FIELDS)) stamp(root);
  root.querySelectorAll(FIELDS).forEach((el) => {
    if (!inEditor(el)) stamp(el);
  });
}

let started = false;

export function startNoExtensions(): void {
  if (started || typeof document === "undefined") return;
  started = true;
  stampTree(document.body);
  new MutationObserver((records) => {
    for (const r of records) {
      if (r.type === "attributes") {
        if (r.target instanceof Element && r.target.matches(FIELDS) && !inEditor(r.target)) stamp(r.target);
        continue;
      }
      r.addedNodes.forEach((n) => {
        if (n instanceof Element) stampTree(n);
      });
    }
  }).observe(document.body, { childList: true, subtree: true, attributes: true, attributeFilter: ["contenteditable", "type"] });
}
