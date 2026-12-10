// Catches real freezes and says what caused them.
//
// HOW. A second thread (freeze.worker.ts) asks this one "still there?" twice a
// second. If the app is busy it can't answer, and how long the answer takes IS
// the freeze. Answering is a message, not a timer, so a timer the system slowed
// down is never mistaken for a freeze - and when the laptop sleeps BOTH threads
// stop, so sleep isn't either.
//
// WHAT CAUSED IT, best evidence first:
//   1. the job that was running for most of it (activity.ts)
//   2. the job that ran right before it (the drawing it set off)
//   3. what you last did: typing, clicking, pasting, scrolling…
// On Windows the local log also gets the exact script position, from the
// browser's own long-frame report. Macs have no such report.
//
// The LOCAL log (diagnostics.ts) gets the detail. The anonymous stats only ever
// get three fixed words: how long, doing what, how sure.

import { blame, onJobChange, type Job } from "./activity";
import type { FreezeInput, FreezeJob } from "../telemetry/events";

export interface Freeze {
  lasted: "2-4s" | "4-10s" | "10-30s" | "30s+" | "never";
  doing: FreezeJob | FreezeInput;
  sure: "yes" | "no";
  /** For the local log only. */
  detail: string;
}

/** Launch is heavy on its own; a freeze this soon with no known job is that. */
const STARTING_MS = 15_000;
/** Input older than this had nothing to do with it. */
const INPUT_MS = 2_000;
/** The long-frame report lands just after the freeze ends. */
const REPORT_WAIT_MS = 1_000;

let context: (() => string) | null = null;
/** Sizes to note beside a freeze ("14 pages, 812 filled cells"). Sizes only,
 *  never a name or any text. Called only after a freeze, so it may cost a bit. */
export function setFreezeContext(fn: () => string): void {
  context = fn;
}

// ---- last input --------------------------------------------------------------

/** Only the KIND of input and when - never which key or what was pasted. */
const inputs: { kind: FreezeInput; at: number }[] = [];
function noteInput(kind: FreezeInput): void {
  const now = Date.now();
  const top = inputs[inputs.length - 1];
  // A run of the same input is one entry - but a later one is kept apart, so
  // the keys queued up DURING a freeze can't hide the one that came before it.
  if (top?.kind === kind && now - top.at < 300) top.at = now;
  else {
    inputs.push({ kind, at: now });
    if (inputs.length > 40) inputs.shift();
  }
}
function watchInput(): void {
  const on = (type: string, kind: FreezeInput) =>
    window.addEventListener(type, () => noteInput(kind), { capture: true, passive: true });
  on("keydown", "typing");
  on("pointerdown", "clicking");
  on("paste", "pasting");
  on("drop", "dropping");
  on("wheel", "scrolling");
}
/** The last input that could have set off a freeze starting at `from`. Input
 *  made during it is only delivered once it ends, so it's too late to match. */
function inputBefore(from: number): { kind: FreezeInput; ago: number } | null {
  for (let i = inputs.length - 1; i >= 0; i--) {
    const ago = from - inputs[i].at;
    // The watcher's question can go out up to a tick after the freeze began.
    if (ago >= -600 && ago <= INPUT_MS) return { kind: inputs[i].kind, ago: Math.max(0, ago) };
  }
  return null;
}

// ---- the browser's long-frame report (Windows) ------------------------------

interface ScriptTiming {
  duration: number;
  invoker?: string;
  invokerType?: string;
  sourceURL?: string;
  sourceFunctionName?: string;
  sourceCharPosition?: number;
  forcedStyleAndLayoutDuration?: number;
}
const frames: { from: number; to: number; ms: number; scripts: ScriptTiming[] }[] = [];
function watchFrames(): void {
  try {
    if (!PerformanceObserver.supportedEntryTypes?.includes("long-animation-frame")) return;
    new PerformanceObserver((list) => {
      // Its clock can drift from Date.now() across a sleep: place it by how
      // long ago it ended.
      const now = Date.now();
      const perf = performance.now();
      for (const e of list.getEntries()) {
        if (e.duration < 1_000) continue;
        const to = now - (perf - (e.startTime + e.duration));
        frames.push({ from: to - e.duration, to, ms: e.duration, scripts: (e as unknown as { scripts?: ScriptTiming[] }).scripts ?? [] });
        if (frames.length > 10) frames.shift();
      }
    }).observe({ type: "long-animation-frame", buffered: true });
  } catch {
    // Not supported: the job words still work.
  }
}
function scriptLines(from: number, to: number): string {
  const hit = frames.filter((f) => f.to > from && f.from < to);
  if (!hit.length) return "";
  const ms = hit.reduce((n, f) => n + f.ms, 0);
  const scripts = hit.flatMap((f) => f.scripts).sort((a, b) => b.duration - a.duration);
  const inScript = scripts.reduce((n, s) => n + s.duration, 0);
  const top = scripts.slice(0, 3).map((s) => {
    const file = (s.sourceURL ?? "").split(/[?#]/)[0].split("/").pop() || "?";
    const layout = s.forcedStyleAndLayoutDuration ? `, ${sec(s.forcedStyleAndLayoutDuration)} of it layout` : "";
    return `${file}:${s.sourceCharPosition ?? "?"} ${s.sourceFunctionName || "(anonymous)"} [${(s.invoker || s.invokerType || "?").slice(0, 60)}] ${sec(s.duration)}${layout}`;
  });
  return `; script ${sec(inScript)}, drawing ${sec(Math.max(0, ms - inScript))}${top.length ? `; ${top.join(" | ")}` : ""}`;
}

// ---- putting it together ------------------------------------------------------

const sec = (ms: number) => `${(ms / 1000).toFixed(1)}s`;
const bucket = (ms: number): Freeze["lasted"] => (ms < 4_000 ? "2-4s" : ms < 10_000 ? "4-10s" : ms < 30_000 ? "10-30s" : "30s+");

function describe(from: number, to: number, awake: number, waking: boolean, launchedAt: number): Freeze | null {
  const b = blame(from, to);
  // A native alert blocks until you answer it. Not a freeze.
  if (b.job === "dialog" || b.seen[0]?.job === "dialog") return null;
  const input = inputBefore(from);
  let doing: Freeze["doing"];
  if (b.job && b.sure) doing = b.job;
  else if (waking) doing = "waking";
  else if (b.job) doing = b.job;
  else if (from - launchedAt < STARTING_MS) doing = "starting";
  else doing = input?.kind ?? "nothing";
  const jobs = b.seen.filter((s) => s.ms >= 100).slice(0, 4).map((s) => `${s.job} ${sec(s.ms)}`);
  let ctx = "";
  try {
    ctx = context?.() ?? "";
  } catch {
    // Sizes are a bonus.
  }
  const detail =
    `froze ${sec(awake)} (computer awake) - ${b.sure && b.job ? "busy with" : "probably"} ${doing}` +
    (jobs.length ? `; jobs: ${jobs.join(", ")}` : "; no labelled job running") +
    (input ? `; ${input.kind} ${sec(input.ago)} before` : "; no input just before") +
    (waking ? "; computer had just woken up" : "") +
    scriptLines(from, to) +
    (ctx ? `; ${ctx}` : "");
  return { lasted: bucket(awake), doing, sure: b.sure && b.job ? "yes" : "no", detail };
}

/**
 * Main window, once. `report` gets each freeze after it ends - or, for one that
 * never did, at the next launch.
 *
 * No worker, no watching: a wrong count is worse than none.
 */
export function startFreezeWatch(report: (f: Freeze) => void): void {
  if (typeof window === "undefined" || typeof Worker === "undefined") return;
  let w: Worker;
  try {
    w = new Worker(new URL("./freeze.worker.ts", import.meta.url), { type: "module" });
  } catch {
    return;
  }
  const launchedAt = Date.now();
  const visible = () => document.visibilityState === "visible";
  w.onmessage = (e: MessageEvent) => {
    const m = e.data as
      | { t: "ping"; id: number }
      | { t: "freeze"; from: number; to: number; awake: number; waking: boolean }
      | { t: "unfinished"; at: number; awake: number; job: Job | null };
    if (m.t === "ping") {
      w.postMessage({ t: "pong", id: m.id, visible: visible() });
    } else if (m.t === "freeze") {
      setTimeout(() => {
        const f = describe(m.from, m.to, m.awake, m.waking, launchedAt);
        if (f) report(f);
      }, REPORT_WAIT_MS);
    } else if (m.job !== "dialog") {
      report({
        lasted: "never",
        doing: m.job ?? "nothing",
        sure: m.job ? "yes" : "no",
        detail: `froze and never came back (Nimbus was closed after ${sec(m.awake)}, starting ${new Date(m.at).toISOString()}) - ${m.job ? `busy with ${m.job}` : "no labelled job running"}`,
      });
    }
  };
  w.postMessage({ t: "visible", visible: visible() });
  document.addEventListener("visibilitychange", () => w.postMessage({ t: "visible", visible: visible() }));
  onJobChange((job) => w.postMessage({ t: "job", job }));
  watchInput();
  watchFrames();
}
