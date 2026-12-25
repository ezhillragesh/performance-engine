/**
 * Addresses of scripts, reduced to what names the source file on any machine:
 * no query, no bundler prefix, no absolute path on disk (it holds the user's
 * name). Used when a script is captured and again when a report is written.
 */

/** Where a query, a fragment or path parameters (`;id=1`, `,id=1`) begin. */
const QUERY = /[?#]|[;,][\w$.-]+=/;

/** Last two segments of a path on disk, without the home folder (it names the user). */
function diskPath(path: string): string {
  const segments = path
    .replace(/[?#].*$/, "")
    .replace(/\\/g, "/")
    .replace(/^.*?\/(?:Users|home)\/[^/]+(?=\/|$)/i, "")
    .split("/")
    .filter((s) => s !== "" && s !== ".");
  return segments.slice(-2).join("/") || "(file)";
}

/**
 * Shortens the addresses that scripts are reported with to what names the
 * source file on any machine: no query, no own origin, no bundler prefix, no
 * absolute path on disk. `/src/App.tsx?t=1` on the page's origin -> `/src/App.tsx`.
 */
export function shortenUrls(text: string, origin: string): string {
  return text
    .replace(/\b(blob|data):[^\s"']+/gi, "$1:")
    .replace(/\b([a-z][a-z0-9+.-]*):\/\/[^\s"']+/gi, (url: string, scheme: string) => {
      // The query (or `;name=value`) runs to the next space, so give punctuation of the sentence back.
      const query = url.search(QUERY);
      const tail = query < 0 ? "" : (/[),.;:]+$/.exec(url)?.[0] ?? "");
      const address = query < 0 ? url : url.slice(0, query);
      const disk = /^.*(?:file:\/\/|\/@fs(?=\/))(.*)$/i.exec(address);
      if (disk) return diskPath(disk[1]!) + tail;
      if (/^(?:webpack|rsc|turbopack)/i.test(scheme)) {
        const path = address.replace(/^[^/]*\/\//, "").replace(/^\/*(?:\([^)]*\)\/)?/, "");
        return (/^\/|^(?:Users|home)\//.test(path) ? diskPath(`/${path}`) : path.replace(/^(?:[^/]*\/)?\.\//, "")) + tail;
      }
      return (origin !== "" && address.startsWith(`${origin}/`) ? address.slice(origin.length) : address) + tail;
    })
    .replace(/[^\s"'(]*\/@fs(\/[^\s"']*)/g, (_match, path: string) => diskPath(path));
}

/** `sourceURL` of a script, safe to store. */
export function cleanSourceUrl(url: string): string {
  const text = shortenUrls(url.trim().replace(/\s/g, "%20"), "");
  const query = text.search(QUERY);
  return query < 0 ? text : text.slice(0, query);
}

/**
 * `invoker` of a script, safe to store. It is a description, and holds an
 * address for a script element (the whole text) or for an element without an
 * id (`IMG[src=/a.png?user=1].onload`). `BUTTON#save.onclick` stays as it is.
 */
export function cleanInvoker(invoker: string): string {
  const text = invoker.replace(/\[src=(["']?)(.*?)\1\](?=\.on|$)/g, (_match, quote: string, url: string) => `[src=${quote}${cleanSourceUrl(url)}${quote}]`);
  if (text !== invoker) return text;
  return /^(?:[a-z][a-z0-9+.-]*:\/\/|\/|blob:|data:)/i.test(invoker) ? cleanSourceUrl(invoker) : shortenUrls(invoker, "").replace(/\?[^\s"'\]]*/g, "");
}
