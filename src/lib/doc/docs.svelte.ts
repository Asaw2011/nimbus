// Multiple speech docs - each an independent document with its own content,
// switchable via tabs. The list (id/name/active) persists in one blob; each
// doc's content lives in its own blob so large docs (images) don't bloat the
// index. Migrates the old single "speech-doc-json" doc on first run.

import { saveBlob, loadBlob } from "$lib/model/blobs";
import { loadDocContent, saveDocContent } from "./docBridge.svelte";
import { uid } from "$lib/model/types";

/** This doc is being shared with your partner (share/hub.svelte.ts). */
export interface DocShare {
  sh: string;
  role: "owner" | "guest";
  /** The partner session it belongs to. */
  room: string;
  /** Offered, and they haven't opened it yet. */
  asking?: boolean;
}
export interface DocEntry {
  id: string;
  name: string;
  share?: DocShare;
}

// Doc lists are scoped PER FLOW: each round keeps its own set of speech docs, so
// opening ten source docs while flowing one round never bleeds into the next
// one - a fresh flow starts with a single clean Speech doc. The list blob is
// keyed by round id (`docs-list-<roundId>`; round ids are alphanumeric, so the
// blob-name sanitizer leaves them intact). Doc CONTENT stays keyed by its own
// unique doc id, so it never needs round scoping.
const LIST_PREFIX = "docs-list-";

/** Closing a tab keeps the doc for this many closes, so it can be reopened.
 *  Closing used to blank the content on the spot - one stray click on the x
 *  and the speech was gone for good. */
const CLOSED_MAX = 12;

interface SavedList {
  docs: DocEntry[];
  activeId: string | null;
  speechDocId?: string | null;
  closed?: DocEntry[];
}

class DocsStore {
  docs = $state<DocEntry[]>([]);
  activeId = $state<string | null>(null);
  // The doc that receives ` / ~ "send to speech" sends - your speech in progress.
  // CardMirror/Verbatim call this "the speech"; here it's marked with a ★ on its tab.
  speechDocId = $state<string | null>(null);
  /** Closed docs that can still be reopened, newest first. */
  closed = $state<DocEntry[]>([]);
  private currentRoundId: string | null = null;

  private listKey(roundId: string): string {
    return LIST_PREFIX + roundId;
  }

  /**
   * Load the doc set for a specific flow, replacing whatever was open. A round
   * with no saved docs starts fresh (one blank "Speech" doc). Flushes the
   * previous flow's docked content first so nothing is lost on the switch.
   */
  async loadForRound(roundId: string): Promise<void> {
    if (this.currentRoundId === roundId) return;
    if (this.currentRoundId) {
      try { await flushDocs(); } catch { /* best-effort */ }
    }
    this.currentRoundId = roundId;
    const saved = await loadBlob<SavedList>(this.listKey(roundId));
    this.closed = saved?.closed ?? [];
    if (saved?.docs?.length) {
      this.docs = saved.docs;
      const has = (id: string | null | undefined) => !!id && saved.docs.some((d) => d.id === id);
      const fallback = saved.docs[0].id;
      this.activeId = has(saved.activeId) ? saved.activeId! : fallback;
      this.speechDocId = has(saved.speechDocId) ? saved.speechDocId! : fallback;
      if (!has(saved.activeId) || !has(saved.speechDocId)) this.persist();
      return;
    }
    // Fresh flow: a single clean Speech doc.
    const id = uid();
    this.docs = [{ id, name: "Speech" }];
    this.activeId = id;
    this.speechDocId = id;
    this.persist();
  }

  /** Mark a doc as THE speech doc (the ` / ~ send target). One at a time. */
  setSpeechDoc(id: string): void {
    if (!this.docs.some((d) => d.id === id)) return;
    this.speechDocId = id;
    this.persist();
  }

  newDoc(name = "Untitled"): string {
    const id = uid();
    this.docs = [...this.docs, { id, name: this.uniqueName(name) }];
    this.activeId = id;
    saveDocContent(id, null);
    this.persist();
    return id;
  }

  /** New doc seeded with content (e.g. an imported .docx). */
  addFromContent(name: string, content: unknown): string {
    const id = uid();
    this.docs = [...this.docs, { id, name: this.uniqueName(name) }];
    this.activeId = id;
    saveDocContent(id, content ?? null);
    this.persist();
    return id;
  }

  close(id: string): void {
    const idx = this.docs.findIndex((d) => d.id === id);
    if (idx < 0) return;
    // Kept, not blanked: reopen() brings it back. Only the oldest drop off.
    const { share: _stopped, ...entry } = this.docs[idx];
    const kept = [entry, ...this.closed.filter((d) => d.id !== id)];
    for (const old of kept.slice(CLOSED_MAX)) void saveDocContent(old.id, null);
    this.closed = kept.slice(0, CLOSED_MAX);
    this.docs = this.docs.filter((d) => d.id !== id);
    if (this.docs.length === 0) {
      this.newDoc("Speech");
      return;
    }
    if (this.activeId === id) this.activeId = this.docs[Math.max(0, idx - 1)].id;
    // Closing the speech doc hands the ★ to the neighbour so a target always exists.
    if (this.speechDocId === id) this.speechDocId = this.docs[Math.max(0, idx - 1)].id;
    this.persist();
  }

  /** Which doc takes over when `id` closes (its left neighbour), or null when
   *  it is the last one. The caller loads that doc's content BEFORE close(). */
  nextAfterClose(id: string): string | null {
    const idx = this.docs.findIndex((d) => d.id === id);
    if (this.activeId !== id) return this.activeId;
    const rest = this.docs.filter((d) => d.id !== id);
    return rest.length ? rest[Math.max(0, idx - 1)].id : null;
  }

  /** Put a closed doc back in the tab bar. Its content never left its blob. */
  reopen(id: string): void {
    const entry = this.closed.find((d) => d.id === id);
    if (!entry) return;
    this.closed = this.closed.filter((d) => d.id !== id);
    this.docs = [...this.docs, { id, name: this.uniqueName(entry.name) }];
    this.activeId = id;
    this.persist();
  }

  setShare(id: string, share: DocShare | null): void {
    if (!this.docs.some((d) => d.id === id && (share || d.share))) return;
    this.docs = this.docs.map((d) => {
      if (d.id !== id) return d;
      const { share: _was, ...rest } = d;
      return share ? { ...rest, share } : rest;
    });
    this.persist();
  }

  /** Put content straight into Closed, where it can be reopened. */
  keepCopy(name: string, content: unknown): void {
    const id = uid();
    void saveDocContent(id, content);
    const kept = [{ id, name }, ...this.closed];
    for (const old of kept.slice(CLOSED_MAX)) void saveDocContent(old.id, null);
    this.closed = kept.slice(0, CLOSED_MAX);
    this.persist();
  }

  rename(id: string, name: string): void {
    const clean = name.trim();
    if (!clean) return;
    this.docs = this.docs.map((d) => (d.id === id ? { ...d, name: clean } : d));
    this.persist();
  }

  setActive(id: string): void {
    if (this.activeId === id) return;
    this.activeId = id;
    this.persist();
  }

  async loadContent(id: string | null): Promise<unknown> {
    if (!id) return null;
    return loadDocContent(id);
  }

  saveContent(id: string | null, json: unknown): Promise<void> {
    if (!id) return Promise.resolve();
    return saveDocContent(id, json);
  }

  private uniqueName(base: string): string {
    const names = new Set(this.docs.map((d) => d.name));
    if (!names.has(base)) return base;
    let i = 2;
    while (names.has(`${base} ${i}`)) i++;
    return `${base} ${i}`;
  }

  private persist(): void {
    if (!this.currentRoundId) return;
    saveBlob(this.listKey(this.currentRoundId), {
      docs: $state.snapshot(this.docs),
      activeId: this.activeId,
      speechDocId: this.speechDocId,
      closed: $state.snapshot(this.closed),
    });
  }
}

export const docsStore = new DocsStore();

/**
 * The DOCKED editor's flush, registered by whoever is hosting it.
 *
 * Its content only reaches a blob through a debounce, and it is the one surface
 * with nothing else backing it up: the round has an autosave heartbeat and a
 * pop-out doc window has its own pagehide handler, but the docked editor is torn
 * down with the main window - and closing Nimbus force-quits the process, which
 * fires no pagehide at all. Anything typed since the last debounce was simply lost.
 */
let docFlush: (() => Promise<void> | void) | null = null;

export function setDocFlush(fn: (() => Promise<void> | void) | null): void {
  docFlush = fn;
}

/** Others with unsaved doc content (shared docs no editor is showing). */
export const docFlushers = new Set<() => Promise<void>>();

/** Persist the docked editor now; resolves once the write has actually landed. */
export async function flushDocs(): Promise<void> {
  try {
    await Promise.all([docFlush?.(), ...[...docFlushers].map((f) => f())]);
  } catch (err) {
    console.error("flushDocs failed", err);
  }
}
