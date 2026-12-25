/**
 * Text hygiene for agent reports (pure, shared by the page and the Node side).
 *
 * Component names, element ids, URL paths and script names come from the page,
 * so a report never carries characters that can hide text from a person or
 * break out of the Markdown around it. This limits prompt injection, it does
 * not remove it: a URL path can still spell out an instruction.
 */

/**
 * Control, format (bidi, zero-width, tag characters), line / paragraph
 * separators, lone surrogates, variation selectors, backticks, angle brackets.
 */
const UNSAFE = /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}\p{Cs}\u{FE00}-\u{FE0F}\u{E0100}-\u{E01EF}`<>]/gu;

/** One line of safe text, at most `max` characters. Idempotent. */
export function cleanText(value: unknown, max: number): string {
  if (typeof value !== "string") return "";
  // Bound the work first: replacements below never make the text longer than 2x.
  const text = value
    .slice(0, max * 4)
    .replace(UNSAFE, " ")
    .replace(/\](?=[([])/g, "] ") // no Markdown links or images
    .replace(/\s+/g, " ")
    .trim();
  if (text.length <= max) return text;
  return `${text.slice(0, max - 1).replace(/[\uD800-\uDBFF]$/, "").trimEnd()}…`;
}

/** Removes credentials and query values from anything URL-like (`?a=1&b=2` -> `?a&b`). */
export function stripUrlSecrets(text: string): string {
  return text.replace(/(\/\/)[^\s/"']+@/g, "$1").replace(/([?&#][^\s=&#"']*)=[^\s&#"']*/g, "$1");
}

/**
 * Page text inside a Markdown line. Escapes what could pass for the report's
 * own structure; names such as `button#save_all` stay as they are.
 */
export function escapeMarkdown(text: string): string {
  return text
    .replace(/[\\*~|[\]]/g, "\\$&")
    .replace(/(^|[^\p{L}\p{N}_])(_+)|(_+)(?![\p{L}\p{N}_])/gu, (match: string) => match.replace(/_/g, "\\_"))
    .replace(/&(?=#|\w+;)/g, "\\&")
    .replace(/(^|\s)(#+)/g, (_match, before: string, marks: string) => before + marks.replace(/#/g, "\\#"))
    .replace(/(^|\s)([-+=])(?=[-+=\s]|$)/g, "$1\\$2")
    .replace(/^(\d+)([.)])(?=\s|$)/, "$1\\$2");
}
