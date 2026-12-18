/**
 * The name a download is saved under, as the daemon wrote it into the answer's own header. Falls back to a
 * plain name, because a name that cannot be read is worth less than a file that arrives.
 * @param {Response} response
 */
export function downloadName(response) {
  const said = response.headers.get("content-disposition") || "";
  const named = /filename="([^"]+)"/.exec(said);
  return named ? named[1] : "note.pdf";
}

/**
 * @param {string} url
 * @param {string} [name]
 * @param {{ body: { appendChild(node: any): any }, createElement?(tag: string): any }} [doc]
 * @param {(tag: string) => any} [makeEl]
 */
export function saveDownload(url, name = "", doc = globalThis.document, makeEl = (tag) => doc.createElement(tag)) {
  const link = makeEl("a");
  link.href = url;
  link.download = name;
  doc.body.appendChild(link);
  link.click();
  link.remove();
}

/**
 * Returns the object URL for the caller to release after handing the download to the browser.
 * @param {string} name
 * @param {Blob} blob
 * @param {{ URL?: typeof URL, document?: any, el?: (tag: string) => any }} [ports]
 */
export function saveBlob(name, blob, ports = {}) {
  const urlApi = ports.URL ?? globalThis.URL;
  const doc = ports.document ?? globalThis.document;
  const makeEl = ports.el ?? ((tag) => doc.createElement(tag));
  const url = urlApi.createObjectURL(blob);
  saveDownload(url, name, doc, makeEl);
  return url;
}

/**
 * Build a card downloader bound to board auth, notification footer, and fetch/blob ports.
 * @param {{
 *   auth: string,
 *   footNote: (text: string, error?: boolean) => void,
 *   document?: any,
 *   URL?: typeof URL,
 *   fetch?: typeof fetch,
 *   setTimeout?: typeof setTimeout,
 *   el?: (tag: string) => any,
 * }} ports
 */
export function createCardDownloader({
  auth,
  footNote,
  document: doc = globalThis.document,
  URL: urlApi = globalThis.URL,
  fetch: fetchFn = globalThis.fetch,
  setTimeout: schedule = globalThis.setTimeout,
  el: makeEl = (tag) => doc.createElement(tag),
}) {
  /**
   * The note as two files the browser takes. The daemon answers with the pdf itself, and the tab already
   * holds the card's own markdown, so the second file is built here from the same words the pdf was laid out
   * from and named with the same name save one extension. Both are handed to the browser's own download:
   * the folder is whichever that browser saves to, the receipt is its download list, and nothing on this
   * machine is written or opened by the board.
   * @param {{ id: string, data: { markdown?: string }, head: { querySelector(select: string): Element | null } }} entry
   */
  return async function downloadCard(entry) {
    // Drawing a note's pictures runs a browser per picture, so a press takes a moment: the arrow says so and
    // stops taking presses until the answer is back, because a second press would start the work again.
    const button = /** @type {HTMLButtonElement | null} */ (entry.head.querySelector(".download-note"));
    if (button?.disabled) return;
    if (button) {
      button.disabled = true;
      button.classList.add("busy");
    }
    try {
      const response = await fetchFn(`/card/pdf?${auth}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ cardId: entry.id }),
      });
      if (!response.ok) throw new Error((await response.text()).slice(0, 160) || response.statusText);
      const pdfName = downloadName(response);
      const mdName = pdfName.replace(/\.pdf$/i, ".md");
      // Both files are ready before either is pressed, so a pdf that fails leaves no lone markdown behind.
      const files = [
        { name: mdName, blob: new Blob([entry.data.markdown ?? ""], { type: "text/markdown;charset=utf-8" }) },
        { name: pdfName, blob: await response.blob() },
      ];
      const urls = files.map((file) => saveBlob(file.name, file.blob, { URL: urlApi, document: doc, el: makeEl }));
      // The bytes are the browser's from here, so the objects behind the links have nothing left to hold.
      schedule(() => urls.forEach((url) => urlApi.revokeObjectURL(url)), 60_000);
      footNote(`md and pdf saved by the browser · ${mdName} · ${pdfName}`);
    } catch (error) {
      footNote(`could not download the note: ${error?.message || error}`, true);
    } finally {
      if (button) {
        button.disabled = false;
        button.classList.remove("busy");
      }
    }
  };
}
