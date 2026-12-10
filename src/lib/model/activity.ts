// What Nimbus is doing RIGHT NOW, in fixed words - so when the app freezes, the
// freeze can be blamed on something instead of just counted (freezewatch.ts).
//
// Two ways to leave a trace, both nearly free (no await, no I/O):
//   doing("doc_import", () => parse(...))  - wrap a heavy SYNCHRONOUS job
//   mark("opening_flow")                   - "this just happened", for work whose
//                                            cost lands a beat later (drawing a
//                                            page Svelte is about to render)
//
// ⚠ `doing` only covers synchronous time. Around an async function it would end
// at the first await, so wrap the heavy chunk itself, not the whole operation.
//
// ⛔ Words only, from FREEZE_JOBS (telemetry/events.ts). Never a file name, a
// page title or any text: the word can end up in the anonymous stats.
//
// Imports nothing at runtime, so anything in the app can use it without a cycle.

import type { FreezeJob } from "../telemetry/events";

/** "dialog" is a native alert: it blocks on purpose, so it's never a freeze. */
export type Job = FreezeJob | "dialog";

interface Trace {
  job: Job;
  from: number;
  to: number;
  /** Time spent in this job itself, not in jobs it called. 0 for a mark. */
  self: number;
}

/** Shorter jobs can't explain a freeze on their own; not worth a slot. */
const KEEP_MS = 30;
const KEEP = 120;

const traces: Trace[] = [];
const stack: { job: Job; from: number; child: number }[] = [];
let onJob: ((job: Job | null) => void) | null = null;

function keep(t: Trace): void {
  traces.push(t);
  if (traces.length > KEEP) traces.splice(0, traces.length - KEEP);
}

/** Run a heavy synchronous job under its word. Returns what `fn` returns and
 *  lets a throw through untouched. */
export function doing<T>(job: Job, fn: () => T): T {
  const me = { job, from: Date.now(), child: 0 };
  stack.push(me);
  // The watcher thread hears the outermost job only: it needs a word for a
  // freeze that never ends, and nested jobs would just add messages.
  if (stack.length === 1) onJob?.(job);
  try {
    return fn();
  } finally {
    stack.pop();
    const to = Date.now();
    const ms = to - me.from;
    const parent = stack[stack.length - 1];
    if (parent) parent.child += ms;
    else onJob?.(null);
    if (ms >= KEEP_MS) keep({ job, from: me.from, to, self: Math.max(0, ms - me.child) });
  }
}

/** Note that something just happened (or is about to be drawn). */
export function mark(job: Job): void {
  const now = Date.now();
  const last = traces[traces.length - 1];
  if (last && last.self === 0 && last.job === job && now - last.to < 250) {
    last.to = now;
    return;
  }
  keep({ job, from: now, to: now, self: 0 });
}

/** freezewatch.ts: hear the current job as it starts and ends. */
export function onJobChange(fn: (job: Job | null) => void): void {
  onJob = fn;
}

/** A job that ended this long before a freeze began can still be its cause:
 *  the drawing it triggered comes right after it. */
const JUST_BEFORE_MS = 1_000;
/** A shorter job than this, off to the side of a freeze, didn't cause it. */
const NEAR_MS = 250;
/** Covering this much of the freeze = the job WAS the freeze. */
const MOST = 0.4;

export interface Blame {
  job: Job | null;
  /** true: it was running for most of the freeze. false: it ran right before. */
  sure: boolean;
  /** Every job seen during the freeze, longest first - for the local log. */
  seen: { job: Job; ms: number }[];
}

/** Which job explains a freeze between two moments (Date.now() times). */
export function blame(from: number, to: number): Blame {
  const ms = new Map<Job, number>();
  let near: Trace | null = null;
  for (const t of traces) {
    if (t.to < from - JUST_BEFORE_MS || t.from > to) continue;
    // The freeze is measured from the watcher's side, so it can start up to a
    // beat after the job did: count the job's own time, capped at the freeze.
    const overlap = Math.min(t.to, to) - Math.max(t.from, from);
    if (t.self > 0 && overlap > 0) ms.set(t.job, (ms.get(t.job) ?? 0) + Math.min(t.self, overlap));
    if ((t.self === 0 || t.self >= NEAR_MS) && (!near || t.to >= near.to)) near = t;
  }
  const seen = [...ms].map(([job, n]) => ({ job, ms: n })).sort((a, b) => b.ms - a.ms);
  const top = seen[0];
  if (top && top.ms >= (to - from) * MOST) return { job: top.job, sure: true, seen };
  return { job: near?.job ?? null, sure: false, seen };
}
