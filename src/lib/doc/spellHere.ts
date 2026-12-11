// Spellcheck only the card you're in.
//
// Windows' built-in spellchecker, left on for the whole editor, works its way
// through the ENTIRE doc in the background - on a 5-million-character file that
// is a lot of work and thousands of red squiggles under names and acronyms in
// cards you didn't write. CardMirror turns it off for the same reason. Here the
// editor is spellcheck="false" and the top-level node holding the cursor is
// spellcheck="true", so you still see your typos as you write an analytic or a
// tag, and nothing else gets scanned.

import { Plugin, PluginKey, type EditorState } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";

const key = new PluginKey<DecorationSet>("spellHere");

function around(state: EditorState): DecorationSet {
  const { doc, selection } = state;
  if (!doc.childCount) return DecorationSet.empty;
  const $h = selection.$head;
  if ($h.depth < 1) return DecorationSet.empty;
  const from = $h.before(1);
  const to = $h.after(1);
  return DecorationSet.create(doc, [Decoration.node(from, to, { spellcheck: "true" })]);
}

export function spellHerePlugin() {
  return new Plugin<DecorationSet>({
    key,
    state: {
      init: (_c, state) => around(state),
      apply(tr, prev, _old, state) {
        if (!tr.docChanged && !tr.selectionSet) return prev;
        // Same card as before: keep the set (just moved along with the edit).
        const $h = state.selection.$head;
        if ($h.depth >= 1) {
          const from = $h.before(1);
          const mapped = tr.docChanged ? prev.map(tr.mapping, tr.doc) : prev;
          const cur = mapped.find(from, from + 1);
          if (cur.length === 1 && cur[0].from === from && cur[0].to === $h.after(1)) return mapped;
        }
        return around(state);
      },
    },
    props: {
      decorations: (state) => key.getState(state),
      attributes: { spellcheck: "false" },
    },
  });
}
