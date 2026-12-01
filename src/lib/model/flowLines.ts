// CardMirror → flow. The Nimbus CardMirror plugin ("Nimbus: send to flow",
// Alt+Z in CardMirror) posts CardMirror's own `api.extractSelection()` items to
// our local flow-app server (src-tauri/src/flowapp.rs, /flow); the main window
// turns them into flow lines here. Each tag / analytic is a line; a cite right
// after a tag adds its author ("[Smith 24]"); pocket / hat / block headings are
// skipped unless they are all there is (you sent just a heading).

export type FlowLine = { text: string; kind: "card" | "analytic" | null };

export function cmItemsToLines(items: unknown[]): FlowLine[] {
  const lines: (FlowLine & { cited?: boolean })[] = [];
  const heads: string[] = [];
  let last: (FlowLine & { cited?: boolean }) | null = null;
  for (const raw of items) {
    const it = raw as { kind?: string; text?: string };
    const text = String(it?.text ?? "").replace(/\s+/g, " ").trim();
    if (!text) continue;
    if (it.kind === "tag" || it.kind === "analytic") {
      last = { text, kind: it.kind === "tag" ? "card" : "analytic" };
      lines.push(last);
    } else if (it.kind === "cite") {
      // Just the author-year: CardMirror already sends only the bold cite text
      // ("Smith 24"); cut anything after a "(" or "[" in case it ran on.
      const short = text.split(/[([]/)[0].trim();
      if (last && last.kind === "card" && !last.cited && short && short.length <= 30) {
        last.text = `${last.text} [${short}]`;
        last.cited = true;
      }
    } else if (it.kind === "pocket" || it.kind === "hat" || it.kind === "block") {
      heads.push(text);
      last = null;
    }
  }
  if (!lines.length) return heads.map((text) => ({ text, kind: null }));
  return lines.map(({ text, kind }) => ({ text, kind }));
}
