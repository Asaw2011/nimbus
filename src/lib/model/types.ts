// Core data model for the flow.
//
// A Round holds many Sheets (one per position: each off-case, each advantage).
// Speech columns are defined by the round's SpeechTemplate - never hardcoded,
// so side order is fully configurable (e.g. neg-speaks-first PF).
//
// A Sheet is a plain grid, like Excel or a sheet of paper: rows already exist
// and every cell is directly editable. Each Row has one Cell per speech
// column. Smart features (extension arrows, cross-flow links, AI) layer on
// top of this base without changing the mental model.

import { formatOf, sideTurn } from "./turns";

export type Side = "aff" | "neg" | "neutral";

export interface Speech {
  id: string;
  /** Short label shown as column header, e.g. "1NC", "AC", "Summary" */
  abbr: string;
  label: string;
  side: Side;
  /**
   * Partner lanes. When one speech is split so both partners can flow it side
   * by side, each lane is a real column carrying the same `laneGroup` id and a
   * different `lane` index. Absent on every ordinary column - a template with
   * no lanes behaves exactly as it did before lanes existed.
   */
  laneGroup?: string;
  lane?: number;
  /**
   * Which column this one's block-answer mirror reads from, as a speech id.
   * Unset means "the column immediately to my left", which is the original
   * behaviour. Lanes point past their sibling at the column before the group,
   * so both partners answer the same speech instead of one answering the other.
   */
  answersId?: string;
  /**
   * Lane owner, for live partner sessions. Unset means anyone may type here.
   * Nothing reads this yet - it exists so a shared session can assign lanes
   * without migrating rounds created before that shipped.
   */
  owner?: string;
}

export interface SpeechTemplate {
  id: string;
  name: string;
  /** Ordered list of speeches = ordered columns. User-editable. */
  speeches: Speech[];
}

export interface CellMarks {
  /** Flag: opponent dropped this */
  dropped?: boolean;
  /** Flag: must address in next speech */
  starred?: boolean;
  /** Flag: an impact they keep extending - answer it so it isn't dropped. */
  impact?: boolean;
  /** What kind of argument this is - colors the ink (settings-configurable). */
  evidence?: "analytic" | "card";
  /** Custom ink color for this cell (overrides side/evidence ink). */
  color?: string;
  bold?: boolean;
  italic?: boolean;
}

/**
 * A sub-entry inside a cell - a block expands into several of these (its cards),
 * and you can add your own typed responses alongside them. "Multiple cells
 * inside one cell."
 */
export interface CellItem {
  id: string;
  text: string;
  /** "card" = came from an inserted card; "response" = you typed it. */
  kind: "card" | "response";
  /** Source-type chip (CARD/BLK/…) for inserted cards. */
  chip?: string;
  /** Full source node (for "Send to Doc"). */
  card?: unknown;
  /** The exact CardMirror node JSON (with images/formatting) - sent to the doc
   *  verbatim so images survive, unlike the text-only `card` adapter path. */
  cmNode?: unknown;
  /** Your responses to THIS part of the block, shown beneath it when the cell
   *  is expanded (and hidden - with a count badge - when collapsed).
   *
   *  ⚠ SUPERSEDED by {@link answer}, and kept so flows written before tiles
   *  still read. Nothing writes it any more; {@link answerOf} folds it into the
   *  tile's text the first time you edit one. */
  responses?: string[];
  /**
   * This part's row across the rest of the flow - one real cell per speech,
   * keyed by SPEECH ID.
   *
   * A block part isn't answered once; it gets answered, then that answer gets
   * answered, all the way to the last speech. So a part behaves like a row of
   * its own: every column after the block holds its own cell for it, and each
   * is a full flow cell that marks cards and analytics, takes colour and
   * highlighting, and reads like any other tile.
   *
   * ⚠ Keyed by speech id, not column index, for the same reason `repliesTo` is:
   * columns move. It also gives each partner lane its OWN answer to a part -
   * with a single shared field both lanes were editing one box.
   *
   * Optional and additive: a round with none behaves as it always did, and an
   * older Nimbus opening the file shows the block and ignores the tiles.
   */
  answers?: Record<string, Cell>;
}

export interface Cell {
  text: string;
  /** Sub-entries (cards + your responses). When present, the cell is expandable. */
  items?: CellItem[];
  /** UI: whether the sub-entries are shown (persisted so it stays put). */
  expanded?: boolean;
  marks?: CellMarks;
  /** Extension arrow: this cell continues an argument from an earlier speech. */
  ext?: boolean;
  /**
   * "This answers THAT argument" - the id of the speech whose cell on this same
   * row this one is a response to. Set by the reply action.
   *
   * Without it, the doc export guesses by walking left to the nearest non-empty
   * cell, which picks your partner's lane over your own whenever both are
   * filled. This makes the link explicit, so the "AT: …" header names the
   * argument you actually meant. Stored as a SPEECH ID, not a column index, so
   * it survives any future column reordering.
   */
  repliesTo?: string;
  /** Source type chip (POC/HAT/BLK/TAG/ANL) when dragged in from Doc Search. */
  chip?: string;
  /** The full card (DocNode) this cell was filled from, so "Send to Doc"
   *  can re-send the real substance - not just the block name. */
  card?: unknown;
  /** The exact CardMirror node JSON (with images) for a single-card cell -
   *  sent to the doc verbatim so images survive. */
  cmNode?: unknown;
  /** The card's author, stored as the exact substring that lives inside `text`
   *  (not offsets - self-heals when you edit around it) so it renders bold. */
  author?: string;
  /**
   * Answer numbers (setting `answerNumbers`): which of the opponent's arguments
   * this answer is for - "3", or "2-3" for a grouped answer. Stamped from the
   * "Now answering" counter when the cell is filled, never inferred from the
   * opponent's columns (partners flow those in different shapes). The doc send
   * sorts and heads answers by it ("2AC3", "2AC 2-3").
   *
   * Optional and additive: older Nimbus replaces cells whole on sync, so it
   * survives a round trip through a partner on an older build, and a round
   * with none sends exactly as before.
   */
  answerNo?: string;
  /**
   * Underlined parts of `text`, as [start, end) character ranges - Ctrl/⌘+U
   * underlines what you select or what you type next, like Word. Kept in step
   * with the text by the cell editor (read back from the DOM on every input).
   * Absent = nothing underlined; an older build simply ignores it.
   */
  underlines?: [number, number][];
}

export interface Row {
  id: string;
  /** One cell per speech column; length always equals template.speeches.length. */
  cells: Cell[];
}

export type SheetKind = "case" | "offcase" | "overview" | "cx" | "custom";

export interface Sheet {
  id: string;
  title: string;
  kind: SheetKind;
  /**
   * First visible speech column. Mirrors paper practice: off-case pages start
   * at the speech that introduced them (no wasted 1AC column), overview pages
   * start at the block.
   */
  startCol: number;
  /**
   * Explicit column order for this sheet, as speech ids. When set it overrides
   * startCol and the template order: the sheet renders exactly these columns, in
   * this order (PF contention sheets use it to drop the columns that belong to
   * the other side's case). Cells are still stored by template index, so this is
   * a render-only reorder - nothing to migrate. Unset = old behaviour.
   */
  cols?: string[];
  /** Custom accent color; when unset, the kind default applies (aff blue / neg red). */
  color?: string;
  rows: Row[];
}

/** A sheet's accent: custom color if set, else the side default by kind. */
export function sheetAccent(sheet: Sheet): string {
  if (sheet.color) return sheet.color;
  if (sheet.kind === "case") return "var(--aff)";
  if (sheet.kind === "offcase" || sheet.kind === "overview") return "var(--neg)";
  return "var(--text-dim)";
}

// ---- prep time -------------------------------------------------------------

/**
 * One team's prep clock.
 *
 * ⚠ `startedAt` is a WALL-CLOCK stamp, not an accumulated count, and the
 * remaining time is always derived as `remainingMs - (now - startedAt)`. That is
 * deliberate: the tick that drives the display is a `setInterval`, and a
 * backgrounded or minimised window has its timers throttled to roughly once a
 * minute. Counting down per tick would lose real minutes of a team's prep every
 * time the window went behind something. Deriving from the clock means the tick
 * only decides how often the number is REPAINTED, never what it says.
 */
export interface PrepClock {
  /** Prep unspent as of `startedAt` (or right now, when not running). */
  remainingMs: number;
  /** `Date.now()` when this clock was last started; absent while paused. */
  startedAt?: number;
}

export interface RoundPrep {
  aff: PrepClock;
  neg: PrepClock;
}

// ---- partner lanes ---------------------------------------------------------
//
// A split speech is TWO real columns sharing a `laneGroup`. Everything that
// makes the grid work - one row per argument, row inserts spanning every
// column - is untouched by this, so lanes stay lined up with the speech they
// answer for free. These helpers exist so the few places that reason about
// "the column to my left" don't have to know about lanes individually.

/**
 * True when this column is a partner lane that ISN'T yours.
 *
 * Two things key off this and they must agree: hiding your partner's lane, and
 * deciding which argument a response answers. If they disagreed you could
 * collapse a column and silently change what your speech doc says.
 */
export function isOtherLane(sp: Speech | undefined, myLane: number): boolean {
  return !!sp?.laneGroup && sp.lane !== myLane;
}

/**
 * A lane column's name from the point of view of whoever is looking at it.
 *
 * ⚠ `splitForSide` bakes "You" and "Partner" into the lane's stored `abbr` and
 * `label` when the round is CREATED, so they carry the creator's point of view
 * and travel unchanged to a partner in the join snapshot. That left both
 * clients showing "You" on the host's column and "Partner" on the guest's own -
 * reported from a real round. The lane a client owns is `laneHere`, so the
 * suffix is resolved against that HERE, at render time.
 *
 * ⚠ Display only. The stored string is deliberately left alone: `abbr` is
 * shared state, so rewriting it to suit one client would push that client's
 * point of view onto the other. Two clients seeing different text for the same
 * column is the correct outcome, not a bug.
 *
 * A header the user has renamed no longer matches the generated shape and is
 * returned verbatim - an explicit rename outranks the swap.
 */
function lanePov(
  sp: Speech | undefined,
  laneHere: number,
  text: string,
  sep: string,
  mine: string,
  theirs: string,
): string {
  if (!sp) return "";
  if (!sp.laneGroup) return text;
  const at = text.lastIndexOf(sep);
  if (at < 0) return text;
  const suffix = text.slice(at + sep.length);
  if (suffix !== mine && suffix !== theirs) return text; // renamed - leave it
  return text.slice(0, at) + sep + (sp.lane === laneHere ? mine : theirs);
}

/** Column header text for `sp`, with any lane suffix in the reader's terms. */
export function laneAbbr(sp: Speech | undefined, laneHere: number): string {
  return lanePov(sp, laneHere, sp?.abbr ?? "", " · ", "You", "Partner");
}

/** Full speech name for `sp`, with any lane suffix in the reader's terms. */
export function laneLabel(sp: Speech | undefined, laneHere: number): string {
  return lanePov(sp, laneHere, sp?.label ?? "", " - ", "you", "partner");
}

/** The lane columns of a group, in lane order. Empty when `id` isn't a group. */
export function laneCols(template: SpeechTemplate, laneGroup: string): number[] {
  const out: number[] = [];
  template.speeches.forEach((s, i) => {
    if (s.laneGroup === laneGroup) out.push(i);
  });
  return out;
}

/**
 * The column whose expanded block this column writes responses into - i.e. the
 * source of its block-answer mirror.
 *
 * Ordinary columns read the one to their left, exactly as before. A lane reads
 * whatever its `answersId` names, which `splitForSide` sets to the column
 * before the lane group - so partner B answers the same speech partner A does
 * instead of answering partner A. Returns -1 when there is no source.
 */
export function sourceCol(template: SpeechTemplate, col: number): number {
  const sp = template.speeches[col];
  if (!sp) return -1;
  if (sp.answersId) {
    const i = template.speeches.findIndex((s) => s.id === sp.answersId);
    // A dangling answersId (hand-edited template) falls back to the default
    // rather than silently disabling the mirror.
    if (i >= 0) return i;
  }
  return col - 1;
}

/**
 * One part's cell in one speech, AS RENDERED.
 *
 * ⚠ `foldLegacy` folds a pre-tiles `responses` list into the text so answers
 * typed before tiles existed still show up instead of silently vanishing. Only
 * the FIRST answering column passes it - otherwise the same old text would
 * appear again in every later speech. This is a read-time view: the fold is
 * written back the first time you actually edit that tile (see
 * `store.editAnswer`), so opening an old flow never rewrites it.
 */
export function answerOf(item: CellItem, speechId: string, foldLegacy = false): Cell {
  const a = item.answers?.[speechId];
  if (a) return a;
  if (foldLegacy) {
    const legacy = (item.responses ?? []).map((r) => r.trim()).filter(Boolean);
    if (legacy.length) return { text: legacy.join(" / ") };
  }
  return { text: "" };
}

/** True when any speech holds an answer to this part - the collapsed-block cue. */
export function isAnswered(item: CellItem): boolean {
  if (item.responses?.some((r) => r.trim())) return true;
  return Object.values(item.answers ?? {}).some((a) => a.text?.trim());
}

/**
 * A banked argument - either a carded tag (has an author) or an analytic (no
 * card behind it). Both are arguments someone made; the argument bank holds
 * both so you can pull either while flowing.
 */
export interface ArgRef {
  /** The argument text - a card's tag, or the analytic's text. */
  tag: string;
  /** Author (carded evidence only); absent for analytics. */
  author?: string;
  cite?: string;
  /** True when this is an analytic (no card / author). */
  analytic?: boolean;
  /** The full card/analytic node (DocNode) behind this argument, so inserting
   *  it carries the real substance - not just tag + author - and it can be
   *  sent to the speech doc. */
  card?: unknown;
}
/** @deprecated old name - kept so existing imports still type-check. */
export type CardRef = ArgRef;

export interface Round {
  id: string;
  name: string;
  tournament: string;
  opponent: string;
  judges: string;
  affTeam: string;
  negTeam: string;
  template: SpeechTemplate;
  sheets: Sheet[];
  createdAt: number;
  updatedAt: number;
  /**
   * Which side you are flowing this round from. Chosen when the round is
   * created; it decides which speech gets split into partner lanes. Absent on
   * every round made before lanes existed, and on rounds flowed solo.
   */
  mySide?: Side;
  /**
   * Each team's remaining prep, saved with the flow so it survives a reload or
   * a crash mid-round. Absent on every round made before prep tracking existed,
   * which reads as "untouched" and seeds from the configured default.
   */
  prep?: RoundPrep;
  /** Where this flow is saved on disk, if the user chose a location (Save As). */
  filePath?: string;
  /** Arguments (cards + analytics) banked from imported docs, for the argument
   *  lookup (⌘J). Field name kept as `cards` for save-file compatibility. */
  cards?: ArgRef[];
  /** Judge decision(s) for the round - see {@link RFD}. Absent on rounds saved
   *  before the RFD panel existed, and on rounds where nothing was recorded. */
  rfd?: RFD;
  /**
   * Which partner lane belongs to whoever holds THIS copy of the flow.
   *
   * ⚠ LOCAL ONLY. Stripped from every snapshot, like `filePath`, and never in a
   * delta - its correct value is different on each partner's machine, so
   * sending it would push one person's point of view onto the other. Absent on
   * a flow you created (you are lane 0) and on every round saved before this
   * existed, both of which read as lane 0.
   *
   * Exists because "which lane is mine" has to outlive the session. See
   * `store.laneHere`.
   */
  ownLane?: number;
}

/** One judge's ballot: who they voted for and why. A panel has several. */
export interface Ballot {
  id: string;
  /** Judge name (seeded from the round's `judges` field when added). */
  judge: string;
  /** Who this judge voted for. "" = not recorded yet. */
  winner: "aff" | "neg" | "";
  /**
   * Everything the judge said, as ONE block.
   *
   * ⚠ Deliberately not split into reason / feedback / points. Nobody takes
   * feedback down in categories - it arrives as bullet points, in whatever
   * order the judge says it, and being asked which box a sentence belongs in
   * while they are still talking is the opposite of useful.
   */
  notes: string;
  /**
   * @deprecated Pre-1.2.8 split fields. Read by {@link ballotNotes} so nothing
   * recorded in an older build is lost, and folded into `notes` on first edit.
   * Never written to again.
   */
  reason?: string;
  feedback?: string;
  points?: string;
}

/**
 * One ballot's text, including anything saved before the fields were merged.
 *
 * ⚠ Reads the legacy fields rather than migrating on load: a round is only
 * rewritten when the user actually edits it, so opening an old flow in this
 * build and closing it again changes nothing on disk.
 */
export function ballotNotes(b: Ballot): string {
  if (b.notes) return b.notes;
  return [b.reason, b.feedback, b.points].map((s) => (s ?? "").trim()).filter(Boolean).join("\n\n");
}

/** The round's result: one ballot per judge (panels supported) + notes. */
export interface RFD {
  ballots: Ballot[];
  /** Any extra notes about the round outcome. */
  notes: string;
  /**
   * Who won the round overall.
   *
   * Only meaningful on a PANEL, where the individual ballots can split 2–1 and
   * the decision is still one result. Absent on a single-judge round, where the
   * one ballot already is the decision.
   */
  winner?: "aff" | "neg" | "";
}

/** Lightweight listing for the dashboard (no sheet contents). */
export interface RoundMeta {
  id: string;
  name: string;
  tournament: string;
  opponent: string;
  templateName: string;
  /** Position chips shown on the dashboard card. */
  sheets: Array<{ title: string; kind: SheetKind; color?: string }>;
  updatedAt: number;
  /** Mirrored from {@link Round.filePath}. The dashboard uses it to recognise
   *  that an app-data round and a file sitting in a tournament folder are the
   *  same flow, so it can show one card instead of two. */
  filePath?: string;
}

/** Rows a fresh sheet starts with - like a blank sheet of paper. */
export const INITIAL_ROWS = 16;

let counter = 0;
export function uid(): string {
  // Time-ordered, collision-safe within a session; fine for local-first data.
  return `${Date.now().toString(36)}-${(counter++).toString(36)}-${Math.floor(
    Math.random() * 0xffff,
  ).toString(36)}`;
}

export function makeCell(text = ""): Cell {
  return { text };
}

export function makeRow(nCols: number): Row {
  return { id: uid(), cells: Array.from({ length: nCols }, () => makeCell()) };
}

export function makeSheet(
  title: string,
  nCols: number,
  kind: SheetKind = "custom",
  startCol = 0,
  nRows = INITIAL_ROWS,
): Sheet {
  return {
    id: uid(),
    title,
    kind,
    startCol,
    rows: Array.from({ length: nRows }, () => makeRow(nCols)),
  };
}

/**
 * Where a sheet kind starts, per debate practice (mirrors the user's Verbatim
 * flow template): case pages at the first aff speech, off-case pages at the
 * first neg speech, overviews at the block, everything else at the first speech.
 */
export function defaultStartCol(
  template: SpeechTemplate,
  kind: SheetKind,
): number {
  if (kind === "case") {
    // an advantage/case page is the aff's, so start it at the first aff column.
    // matters for PF con-first, where col 0 is the Con case, not the Pro's.
    const i = template.speeches.findIndex((s) => s.side === "aff");
    return Math.max(0, i);
  }
  if (kind === "offcase") {
    const i = template.speeches.findIndex((s) => s.side === "neg");
    return Math.max(0, i);
  }
  if (kind === "overview") {
    const block = template.speeches.findIndex((s) => /block/i.test(s.abbr));
    if (block >= 0) return block;
    // No "block" column (LD, PF): the neg's second speech, where its overviews
    // go - LD's NR, PF's rebuttal - not the constructive.
    const second = sideTurn(template.speeches, "neg", 1);
    if (second) return second.cols[0];
    const neg = template.speeches.findIndex((s) => s.side === "neg");
    return Math.max(0, neg);
  }
  return 0;
}

/**
 * The columns a PF contention sheet actually carries, as speech ids in order.
 * A case sheet is the Pro's (aff), an off-case sheet the Con's (neg). The sheet
 * shows its own side's case, the other side's rebuttal (and its own rebuttal
 * too, but only when it speaks SECOND - the first speaker's rebuttal attacks the
 * opponent's case, so it lives on the opponent's sheet), then both summaries and
 * both final focuses, all in speech order. The other side's case is dropped.
 * Returns null for anything that isn't a PF case/off-case sheet, so every other
 * format and sheet kind keeps the plain template order.
 */
export function pfContentionCols(
  template: SpeechTemplate,
  kind: SheetKind,
): string[] | null {
  if (formatOf(template) !== "pf") return null;
  if (kind !== "case" && kind !== "offcase") return null;
  const own: Side = kind === "case" ? "aff" : "neg";
  const opp: Side = own === "aff" ? "neg" : "aff";
  const ownFirst = template.speeches[0]?.side === own;

  const ids: string[] = [];
  for (const s of template.speeches) {
    const label = s.label.toLowerCase();
    if (label.includes("constructive")) {
      if (s.side === own) ids.push(s.id); // drop the other side's case
    } else if (label.includes("rebuttal")) {
      // other side's rebuttal always; our own only if we speak second
      if (s.side === opp || !ownFirst) ids.push(s.id);
    } else {
      ids.push(s.id); // summaries + final focuses, both sides
    }
  }
  return ids;
}
