// A plain record of every OUTSIDE connection this page makes, for the privacy
// panel's live check ("what has Nimbus talked to?"). Read-only bookkeeping:
// it watches, it never sends anything.
//
// Two sources, because browsers report them separately:
//  - Resource Timing: every fetch / image / script request the page made.
//  - WebSocket opens: partner flow's live connections (Resource Timing doesn't
//    list WebSockets), recorded by wrapping the constructor.
// Requests to the page's own site (the app's code, fonts, sample doc) are not
// "outside" and are counted separately.

import { ALLOWED_HOSTS } from "../../../web-csp.js";

export interface NetEvent {
  at: number; // performance.now()
  origin: string; // e.g. "https://stats.nimbusdebate.com"
  kind: string; // "fetch", "websocket", ...
}

const events: NetEvent[] = [];
let ownRequests = 0;
let started = false;

function originOf(url: string): string {
  try {
    const u = new URL(url, location.href);
    return `${u.protocol}//${u.host}`;
  } catch {
    return url;
  }
}

function record(url: string, kind: string, at: number): void {
  const origin = originOf(url);
  if (origin === location.origin || url.startsWith("data:") || url.startsWith("blob:")) {
    ownRequests++;
    return;
  }
  events.push({ at, origin, kind });
}

export function startNetWatch(): void {
  if (started || typeof window === "undefined") return;
  started = true;
  try {
    for (const e of performance.getEntriesByType("resource") as PerformanceResourceTiming[]) {
      record(e.name, e.initiatorType, e.startTime);
    }
    new PerformanceObserver((list) => {
      for (const e of list.getEntries() as PerformanceResourceTiming[]) record(e.name, e.initiatorType, e.startTime);
    }).observe({ type: "resource", buffered: false });
    // Without this the browser stops recording after 250 entries.
    performance.setResourceTimingBufferSize?.(10_000);
  } catch {
    // Resource Timing unavailable - the panel just shows less.
  }
  const Native = window.WebSocket;
  // A subclass, so `instanceof WebSocket` and the static constants still work.
  class WatchedWebSocket extends Native {
    constructor(url: string | URL, protocols?: string | string[]) {
      super(url, protocols);
      record(String(url), "websocket", performance.now());
    }
  }
  window.WebSocket = WatchedWebSocket;
}

/** Outside connections since `since` (performance.now()), oldest first. */
export function outsideSince(since = 0): NetEvent[] {
  return events.filter((e) => e.at >= since);
}

/** Outside connections grouped by host, with what each host is for. */
export function hostsContacted(): { origin: string; count: number; purpose: string }[] {
  const by = new Map<string, number>();
  for (const e of events) by.set(e.origin, (by.get(e.origin) ?? 0) + 1);
  return [...by.entries()].map(([origin, count]) => ({ origin, count, purpose: purposeOf(origin) }));
}

export function ownRequestCount(): number {
  return ownRequests;
}

export function purposeOf(origin: string): string {
  return ALLOWED_HOSTS.find((h) => h.host === origin)?.purpose ?? "Not on the list - your browser blocked it, nothing was sent";
}
