// The web build's Content-Security-Policy - the browser-enforced list of every
// place the Nimbus web page is ALLOWED to send anything. The browser refuses a
// request to any other host before it leaves the computer, whatever the page's
// code asks for.
//
// One source of truth, used three ways:
//   1. vite.config.js sends it as a header from the web dev server (--mode web),
//   2. vite.config.js writes it into build/_headers for Cloudflare Pages, so
//      the live site sends it on every page - anyone can see it in DevTools
//      (Network -> the page -> Response Headers) or with `curl -I`,
//   3. the Settings privacy panel lists these hosts and what each is for.
//
// ⚠ None of these hosts accept library files, and none ever should. Adding a
// host here is a privacy decision: say what it is for in `purpose`, and it
// shows up in the panel users read.

/** @type {{ host: string, purpose: string }[]} */
export const ALLOWED_HOSTS = [
  { host: "https://oovgzakdweswenhohgwh.supabase.co", purpose: "Nimbus's account server: signing in" },
  { host: "wss://oovgzakdweswenhohgwh.supabase.co", purpose: "Partner flow backup connection (your flow and shared doc only)" },
  { host: "wss://relay.nimbusdebate.com", purpose: "Partner flow (your flow and shared doc only)" },
  { host: "https://stats.nimbusdebate.com", purpose: "Anonymous usage counts - never any content (Settings can turn it off)" },
  { host: "https://ask.nimbusdebate.com", purpose: "\"How do I...?\" answers - only your question is sent" },
  { host: "https://cloud.nimbusdebate.com", purpose: "Cloud saves: your own flows, speech docs and settings - never files you added to the library" },
];

/** @param {{ dev?: boolean }} [opts] */
export function cspHeader(opts = {}) {
  const connect = ["'self'", ...ALLOWED_HOSTS.map((h) => h.host)];
  // Vite's dev server talks to the page over a local websocket (hot reload).
  // Dev only, never in the live site's header: plus the local test servers
  // (cloud saves under `wrangler dev`).
  if (opts.dev) connect.push("ws://localhost:*", "http://localhost:*");
  return [
    "default-src 'self'",
    // SvelteKit's start-up script is inline; loro-crdt (partner flow) is WebAssembly.
    "script-src 'self' 'unsafe-inline' 'wasm-unsafe-eval'",
    "style-src 'self' 'unsafe-inline'",
    // Images, fonts and sounds come only from the app itself or from the
    // user's own files in memory - no outside host can be used to smuggle
    // data out in an image address.
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    "media-src 'self' data: blob:",
    "worker-src 'self' blob:",
    `connect-src ${connect.join(" ")}`,
    "frame-src 'none'",
    "object-src 'none'",
    "form-action 'self'",
    "base-uri 'self'",
  ].join("; ");
}
