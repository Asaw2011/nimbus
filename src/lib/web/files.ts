// Browser file picking for the web build - the stand-in for Tauri's
// plugin-dialog `open`. A browser never gives the page a file PATH, only the
// file's bytes, so web callers work from a File and never write back to it:
// saving is IndexedDB (autosave) or a download (export / Save As).

/**
 * Show the browser's file picker. Resolves with the chosen files, or [] if the
 * user cancels (the `cancel` event; older browsers that lack it simply never
 * resolve a cancelled pick, which is harmless - nothing is waiting on it).
 */
export function pickFiles(accept: string, multiple = false, directory = false): Promise<File[]> {
  return new Promise((resolve) => {
    const input = document.createElement("input");
    input.type = "file";
    input.accept = accept;
    input.multiple = multiple;
    // A whole folder (every browser supports this one, Firefox and Safari
    // included). Each File then carries its path inside the folder.
    if (directory) input.webkitdirectory = true;
    input.style.display = "none";
    const done = (files: File[]) => {
      input.remove();
      resolve(files);
    };
    input.addEventListener("change", () => done(Array.from(input.files ?? [])));
    input.addEventListener("cancel", () => done([]));
    document.body.appendChild(input);
    input.click();
  });
}

/** Hand bytes to the browser as a download. */
export function downloadBytes(name: string, bytes: BlobPart, type = "application/octet-stream"): void {
  const url = URL.createObjectURL(new Blob([bytes], { type }));
  const a = document.createElement("a");
  a.href = url;
  a.download = name;
  a.click();
  // Revoke on the next turn: revoking synchronously can cancel the download
  // in some browsers before it has started reading the blob.
  setTimeout(() => URL.revokeObjectURL(url), 0);
}
