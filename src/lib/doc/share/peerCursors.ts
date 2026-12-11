// Your partner's cursor and selection, drawn in a shared speech doc.

import { Plugin, PluginKey, type EditorState, type Transaction } from "prosemirror-state";
import { Decoration, DecorationSet } from "prosemirror-view";

interface Mark { a: number; h: number; name: string }
interface CursorState { marks: Map<string, Mark>; decos: DecorationSet }

export const peerCursorKey = new PluginKey<CursorState>("peerCursors");

function caret(name: string): () => HTMLElement {
  return () => {
    const el = document.createElement("span");
    el.className = "peer-caret";
    el.contentEditable = "false";
    const flag = document.createElement("span");
    flag.className = "peer-flag";
    flag.textContent = name;
    el.append(flag);
    return el;
  };
}

function draw(state: EditorState, marks: Map<string, Mark>): DecorationSet {
  const out: Decoration[] = [];
  const end = state.doc.content.size;
  for (const [who, m] of marks) {
    const a = Math.min(m.a, end);
    const h = Math.min(m.h, end);
    if (a !== h) out.push(Decoration.inline(Math.min(a, h), Math.max(a, h), { class: "peer-sel" }));
    // Only inside text: between two cards a caret would add a line of its own.
    if (state.doc.resolve(h).parent.inlineContent) {
      // The key changes as it moves, so the name shows again for a moment.
      out.push(Decoration.widget(h, caret(m.name), { key: `${who}:${h}`, side: -1, ignoreSelection: true, marks: [] }));
    }
  }
  return DecorationSet.create(state.doc, out);
}

export function peerCursorPlugin(): Plugin<CursorState> {
  return new Plugin<CursorState>({
    key: peerCursorKey,
    // Shared docs replay your undo steps over your partner's edits, which needs
    // the history plugin to keep every step separate (prosemirror-history).
    historyPreserveItems: true,
    state: {
      init: () => ({ marks: new Map(), decos: DecorationSet.empty }),
      apply(tr, prev, _old, state) {
        const set = tr.getMeta(peerCursorKey) as { who: string; mark: Mark | null } | undefined;
        if (!set && !(tr.docChanged && prev.marks.size)) return prev;
        const marks = new Map<string, Mark>();
        for (const [who, m] of prev.marks) marks.set(who, { ...m, a: tr.mapping.map(m.a), h: tr.mapping.map(m.h) });
        if (set) {
          if (set.mark) marks.set(set.who, set.mark);
          else marks.delete(set.who);
        }
        return { marks, decos: draw(state, marks) };
      },
    },
    props: { decorations: (state) => peerCursorKey.getState(state)?.decos },
  } as ConstructorParameters<typeof Plugin<CursorState>>[0]);
}

export function peerCursorTr(state: EditorState, who: string, mark: Mark | null): Transaction {
  return state.tr.setMeta(peerCursorKey, { who, mark }).setMeta("addToHistory", false);
}
