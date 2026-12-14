// Prints the text for a release's GitHub page AND its update manifest
// (tauri-action copies releaseBody into latest.json "notes", which is what the
// app's updater reads as `update.body`).
//
// If this version's entry in src/lib/model/whatsnew.ts has `important` set, a
// line "IMPORTANT: <why>" is added, and the app (1.8.8+) shows its update
// banner as an Important update. No `important` = an ordinary update banner.
//
// Run by .github/workflows/release.yml. To check it locally:
//   node scripts/release-body.mjs
import { build } from "esbuild";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const GENERIC =
  "Pick the one file for your system below. macOS: right-click the app and choose Open the first time. Windows: More info → Run anyway. See the release notes for details.";

const version = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;

const out = await build({
  entryPoints: [fileURLToPath(new URL("../src/lib/model/whatsnew.ts", import.meta.url))],
  bundle: true,
  format: "esm",
  platform: "node",
  write: false,
  logLevel: "silent",
});
const mod = await import("data:text/javascript;base64," + Buffer.from(out.outputFiles[0].text).toString("base64"));
const entry = mod.RELEASE_NOTES.find((n) => n.version === version);

if (!entry) {
  // Not fatal: a release without notes still has to ship.
  console.error(`release-body: no RELEASE_NOTES entry for ${version} in whatsnew.ts (What's New will be empty)`);
}

const important = entry?.important?.replace(/\s+/g, " ").trim();
process.stdout.write(important ? `IMPORTANT: ${important}\n\n${GENERIC}` : GENERIC);
if (important) console.error(`release-body: ${version} is flagged IMPORTANT`);
