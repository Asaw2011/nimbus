import { defineConfig } from "vite";
import { sveltekit } from "@sveltejs/kit/vite";
import pkg from "./package.json" with { type: "json" };
import { cspHeader } from "./web-csp.js";

// @ts-expect-error process is a nodejs global
const host = process.env.TAURI_DEV_HOST;

// https://vite.dev/config/
/**
 * Web build (`--mode web`): the dev and preview servers send the same
 * browser-enforced network lock the live site sends (web-csp.js), so it is
 * tested every time the web version runs. A middleware rather than
 * `server.headers`, which never reaches the pages SvelteKit serves. Never in
 * Tauri's mode - the desktop webview has its own policy and needs its IPC host.
 */
function webCsp() {
  // ⚠ Must return nothing: a function returned from configureServer is taken
  // as a post-hook, and middlewares.use() returns the app (a function).
  const use = (/** @type {string} */ value) => (/** @type {any} */ server) => {
    server.middlewares.use((/** @type {any} */ _req, /** @type {any} */ res, /** @type {() => void} */ next) => {
      res.setHeader("Content-Security-Policy", value);
      next();
    });
  };
  return {
    name: "nimbus-web-csp",
    configureServer: use(cspHeader({ dev: true })),
    configurePreviewServer: use(cspHeader()),
  };
}

export default defineConfig(async ({ mode }) => ({
  plugins: [sveltekit(), ...(mode === "web" ? [webCsp()] : [])],

  // Single source of truth for the app version the min-version check compares
  // against, so it can't drift from package.json / tauri.conf.json.
  define: {
    __APP_VERSION__: JSON.stringify(pkg.version),
  },

  // Vite options tailored for Tauri development and only applied in `tauri dev` or `tauri build`
  //
  // 1. prevent Vite from obscuring rust errors
  clearScreen: false,
  // 2. tauri expects a fixed port, fail if that port is not available
  server: {
    port: 1420,
    strictPort: true,
    host: host || false,
    hmr: host
      ? {
          protocol: "ws",
          host,
          port: 1421,
        }
      : undefined,
    watch: {
      // 3. tell Vite to ignore watching `src-tauri`
      ignored: ["**/src-tauri/**"],
    },
  },
}));
