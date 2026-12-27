/**
 * @file Code fences, read as Markdown reads them, for everything that treats code apart from prose:
 * the merge of the notes, the study window, the capture report and the Gemini Notebook source. A
 * block ends only at a fence of its own kind, at least as long as the one that opened it and with
 * nothing after it, so a block shown inside a longer fence (a README with an example in it) stays
 * whole.
 */

/** A line that begins as a fence does, whichever end of a block it is. */
export const FENCE_LINE = /^\s*(?:```|~~~)/;
// What opens a block: after backticks, a line with another backtick is inline code.
const OPENS = /^\s*(`{3,}(?!.*`)|~{3,})/,
  CLOSES = /^\s*(`{3,}|~{3,})\s*$/;

/**
 * Reads a text's lines in order and says where each stands.
 *
 * @returns {(line: string) => 'open'|'code'|'close'|''} Called once for every line: `open` and
 *   `close` for a block's own fences, `code` for a line between them, '' outside code.
 */
export function fenceReader() {
  let fence = '';
  return line => {
    if (fence) {
      const end = CLOSES.exec(line)?.[1];
      if (!end || end[0] !== fence[0] || end.length < fence.length) return 'code';
      fence = '';
      return 'close';
    }
    fence = OPENS.exec(line)?.[1] || '';
    return fence && 'open';
  };
}
/**
 * A text with its last code block closed, when it was left open: what follows it in the note would
 * read as code.
 *
 * @param {string} text Markdown.
 * @returns {string} The text, as it was when every block is closed.
 */
export function closeFence(text) {
  const fence = fenceReader();
  let open = '';
  for (const line of String(text).split('\n')) {
    const at = fence(line);
    if (at === 'open') open = OPENS.exec(line)[0];
    else if (at === 'close') open = '';
  }
  return open ? `${text}\n${open}` : String(text);
}
