// The web build's Doc Search library: files a user BRINGS IN (files, a folder,
// or a .zip), kept in this browser's IndexedDB and nowhere else.
//
// ⚠ PRIVACY PROMISE - read before changing anything here.
// Nothing in this module touches the network: no fetch, no WebSocket, no
// upload. A file goes from the user's disk -> this tab -> IndexedDB on this
// computer, and Doc Search reads it back from there. Nimbus's servers never
// receive these files and have no way to ask for them. The web build's
// Content-Security-Policy (web-csp.js) additionally limits the whole page to a
// fixed list of hosts, none of which accept files. Keep it that way: if a
// feature ever needs a library file off this computer, it is a different
// feature with its own, explicit, opt-in consent - never a change in here.
//
// Shape: each brought-in batch is a "root" (like a desktop library folder),
// with a virtual path `web:<rootId>`. Files under it are `web:<rootId>/<rel>`.
// libmeta holds the LibFile listing (cheap to list); libdata holds the bytes.
// ipc.ts routes the desktop commands Doc Search already uses
// (scan_library_roots, read_binary_file) here, so the search, the content
// index and the smart tray work unchanged.

import { unzip } from "fflate";
import type { LibFile } from "$lib/search/file-index.svelte";
import { idbDeleteMany, idbEntries, idbGet, idbKeys, idbPutMany } from "./idb";

export const WEB_PREFIX = "web:";

/** Only these are indexed; everything else in a folder or zip is skipped. */
const EXTS = new Set(["docx", "cmir"]);

export interface WebLibFile extends LibFile {
  /** The root (`web:<id>`) this file was brought in under. */
  root: string;
}

export interface Incoming {
  /** Path inside the folder/zip, e.g. "Greenhill/DA/Midterms.docx". */
  rel: string;
  bytes: Blob;
  mtime: number;
}

export function isWebPath(path: string): boolean {
  return path.startsWith(WEB_PREFIX);
}

function extOf(name: string): string {
  const m = /\.([A-Za-z0-9]+)$/.exec(name);
  return m ? m[1].toLowerCase() : "";
}

function wanted(rel: string): boolean {
  const base = rel.split("/").pop() ?? "";
  // Word's lock files (~$Foo.docx) and macOS resource forks are not documents.
  if (!base || base.startsWith("~$") || base.startsWith("._") || rel.includes("__MACOSX/")) return false;
  return EXTS.has(extOf(base));
}

export function newRootPath(): string {
  return WEB_PREFIX + Math.random().toString(36).slice(2, 10);
}

/** Store a batch under `root`. Returns how many files were kept. */
export async function addFiles(root: string, files: Incoming[]): Promise<number> {
  const keep = files.filter((f) => wanted(f.rel));
  // Chunked so one huge folder isn't a single enormous transaction.
  for (let i = 0; i < keep.length; i += 200) {
    const chunk = keep.slice(i, i + 200);
    const metas: [string, WebLibFile][] = [];
    const datas: [string, Blob][] = [];
    for (const f of chunk) {
      const path = `${root}/${f.rel.replace(/^\/+/, "")}`;
      const base = f.rel.split("/").pop()!;
      const ext = extOf(base);
      metas.push([path, { path, name: base.slice(0, -(ext.length + 1)), ext, mtime: f.mtime, size: f.bytes.size, root }]);
      datas.push([path, f.bytes]);
    }
    await idbPutMany("libdata", datas);
    await idbPutMany("libmeta", metas);
  }
  return keep.length;
}

/** Files picked with <input type=file> (multiple, or a folder). */
export function fromFileList(list: File[]): Incoming[] {
  return list.map((f) => ({
    // A folder pick gives "Folder/sub/file.docx"; a plain pick just the name.
    rel: (f as File & { webkitRelativePath?: string }).webkitRelativePath || f.name,
    bytes: f,
    mtime: f.lastModified || Date.now(),
  }));
}

/** Unpack a .zip (e.g. a Dropbox folder downloaded from dropbox.com) - in this
 *  tab, with fflate; nothing is sent anywhere to do it. */
export function fromZip(zip: File): Promise<Incoming[]> {
  return zip.arrayBuffer().then(
    (buf) =>
      new Promise<Incoming[]>((resolve, reject) => {
        unzip(new Uint8Array(buf), { filter: (f) => wanted(f.name) }, (err, out) => {
          if (err) return reject(err);
          const mtime = zip.lastModified || Date.now();
          resolve(
            Object.entries(out).map(([rel, data]) => ({
              rel,
              bytes: new Blob([data as BlobPart]),
              mtime,
            })),
          );
        });
      }),
  );
}

/** The listing Doc Search scans - web twin of Rust's scan_library_roots. */
export async function listLibrary(roots: string[]): Promise<LibFile[]> {
  const want = new Set(roots);
  const all = await idbEntries<WebLibFile>("libmeta");
  return all
    .map(([, m]) => m)
    .filter((m) => want.has(m.root))
    .map(({ root: _root, ...f }) => f)
    .sort((a, b) => b.mtime - a.mtime);
}

/** A library file's bytes - web twin of Rust's read_binary_file. */
export async function readLibraryFile(path: string): Promise<Uint8Array> {
  const blob = await idbGet<Blob>("libdata", path);
  if (!blob) throw new Error("That file isn't in this browser's library anymore.");
  return new Uint8Array(await blob.arrayBuffer());
}

/** Forget every file under one root. */
export async function removeRoot(root: string): Promise<void> {
  const keys = (await idbKeys("libmeta")).filter((k) => k.startsWith(root + "/"));
  await idbDeleteMany("libmeta", keys);
  await idbDeleteMany("libdata", keys);
}

/** Forget every brought-in file in this browser. */
export async function clearLibrary(): Promise<void> {
  const keys = await idbKeys("libdata");
  await idbDeleteMany("libmeta", await idbKeys("libmeta"));
  await idbDeleteMany("libdata", keys);
}

/** How much the library takes in this browser. */
export async function libraryStats(): Promise<{ files: number; bytes: number }> {
  const all = await idbEntries<WebLibFile>("libmeta");
  return { files: all.length, bytes: all.reduce((n, [, m]) => n + (m.size || 0), 0) };
}
