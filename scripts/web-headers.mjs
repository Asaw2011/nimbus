// After `vite build --mode web`: write build/_headers so Cloudflare Pages sends
// the browser-enforced network lock (web-csp.js) on every page of the site.
import { writeFileSync, existsSync, rmSync } from "node:fs";
import { cspHeader } from "../web-csp.js";

if (!existsSync("build")) {
  console.error("web-headers: no build/ folder - run `vite build --mode web` first");
  process.exit(1);
}
const lines = [
  "/*",
  `  Content-Security-Policy: ${cspHeader()}`,
  "  X-Content-Type-Options: nosniff",
  "  Referrer-Policy: no-referrer",
  "  Permissions-Policy: camera=(), microphone=(), geolocation=()",
  "",
];
writeFileSync("build/_headers", lines.join("\n"));
// static/webtest holds local test files (git-excluded). Never publish them.
rmSync("build/webtest", { recursive: true, force: true });
console.log("web-headers: wrote build/_headers");
