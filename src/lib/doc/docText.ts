// The speech doc as saved text, re-encoding only the cards that changed.
//
// Autosave used to turn the whole doc into JSON every time you paused typing:
// on a 5-million-character 2AC file that is 17 MB of text and a 0.13 s hitch,
// every pause. ProseMirror never changes a node in place (an edit makes new
// nodes along its path and reuses every other one), so each top-level card's
// text can be kept and reused until that card itself changes: about 0.01 s.

import { Fragment, type Node as PMNode } from "prosemirror-model";
import { RawJSON } from "$lib/model/blobs";

const cardText = new WeakMap<PMNode, string>();

/** `doc` as the JSON text `JSON.stringify(doc.toJSON())` would give (plus any
 *  `extra` top-level keys), ready for saveBlob. */
export function docJSONText(doc: PMNode, extra?: Record<string, unknown>): RawJSON {
  const parts: string[] = [];
  doc.forEach((n) => {
    let s = cardText.get(n);
    if (s === undefined) {
      s = JSON.stringify(n.toJSON());
      cardText.set(n, s);
    }
    parts.push(s);
  });
  const shell = doc.copy(Fragment.empty).toJSON() as Record<string, unknown>;
  delete shell.content;
  const head = JSON.stringify({ ...shell, ...extra });
  return new RawJSON(`${head.slice(0, -1)},"content":[${parts.join(",")}]}`);
}
