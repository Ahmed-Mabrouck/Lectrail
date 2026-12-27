/**
 * @file Markdown to HTML for the pages that show notes, with math drawn by KaTeX, and the reading
 * direction of each line so Arabic and Hebrew read right to left.
 *
 * It handles the subset notes use: paragraphs, lists, tables, headings, fenced code, `$$` math and
 * a few inline marks. Everything else is escaped. markdownHtml and lineHtml need no browser;
 * renderMarkdown and renderLine need a document.
 */
import katex from '../vendor/katex/katex.mjs';
import { fenceReader } from './fences.js';

/**
 * A link's address if it is safe to open.
 *
 * @param {string} value The address.
 * @returns {string|null} The http or https URL, else null.
 */
export function safeHref(value) {
  try {
    const u = new URL(value);
    return ['https:', 'http:'].includes(u.protocol) ? u.href : null;
  } catch {
    return null;
  }
}
/**
 * A value with HTML's special characters escaped.
 *
 * @param {unknown} value The value.
 * @returns {string} Safe in text and quoted attributes.
 */
const escape = value =>
  String(value).replace(
    /[&<>"']/g,
    c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]
  );
/**
 * A formula drawn by KaTeX, untrusted: no links or HTML commands, and limited in size.
 *
 * @param {string} value The TeX.
 * @param {boolean} displayMode A block formula.
 * @param {string} output KaTeX's `output` option.
 * @returns {string} HTML; a formula KaTeX cannot parse shows as an error, not a throw.
 */
function math(value, displayMode, output) {
  return katex.renderToString(value, {
    displayMode,
    output,
    throwOnError: false,
    trust: false,
    strict: 'ignore',
    maxExpand: 1000,
    maxSize: 10
  });
}
const CODE = '`[^`\\n]+`',
  // `src/**/lib/**` has no bold text.
  BOLD_START = '\\*\\*(?!/[^*\\n]*/\\*\\*)',
  BOLD = `${BOLD_START}[^*\\n]+\\*\\*`,
  BOLD_WITH_ITALICS = `${BOLD_START}(?:[^*\\n\`]|${CODE}|\\*(?![\\s*])[^*\\n]*[^*\\s]\\*)+\\*\\*`,
  /**
   * `*italics*`, and none of the other asterisks a note has: `*args`, `2 * 3 * 4`, `a*b*c`,
   * `count(*)`, `*.js`, `src/*`, `*.test.*`. The first stands before a word and not inside one, but
   * for the Arabic letters that join the next word (`و*الكلمة*`); the last after a word, at its end.
   */
  ITALICS =
    '(?<=(?<![\\p{L}\\p{M}])[وفبلك]|(?<![\\p{L}\\p{M}\\p{N}_*\\\\/^.]))' +
    '\\*(?![\\s*),;:!?\\]}]|[-_.][a-z{*])' +
    `(?:[^*\\n\`]|${CODE}|\\*\\*[^*\\n]+\\*\\*)+` +
    '(?<![\\s(,\\\\/^])\\*(?![\\p{L}\\p{M}\\p{N}_*/$]|\\.\\w)';
/** What a line of a note marks as code, bold or italic; flashcards.js reads the same. */
export const MARKS = [CODE, BOLD, BOLD_WITH_ITALICS, ITALICS].join('|');
const INLINE = new RegExp(
  `${MARKS}|\\[[^\\]\\n]+\\]\\([^\\s)]+\\)|\\\\\\([\\s\\S]*?\\\\\\)|\\$(?!\\s)[^$\\n]*[^$\\s]\\$(?!\\d)`,
  'gu'
);
/**
 * One line's inline marks as HTML: code, bold, italics, links and math. As in Obsidian, two prices
 * in a line are no formula: one has no space inside its `$` signs and no digit after them.
 *
 * @param {string} text The Markdown.
 * @param {string} output KaTeX's `output` option.
 * @param {boolean} [whole=false] Leave a link that can't be opened as it is written, address too.
 * @returns {string} Escaped HTML.
 */
function inline(text, output, whole = false) {
  let result = '',
    offset = 0;
  for (const match of text.matchAll(INLINE)) {
    result += escape(text.slice(offset, match.index));
    const value = match[0];
    if (value.startsWith('`')) result += '<code>' + escape(value.slice(1, -1)) + '</code>';
    else if (value.startsWith('**'))
      result += '<strong>' + inline(value.slice(2, -2), output, whole) + '</strong>';
    else if (value.startsWith('*'))
      result += '<em>' + inline(value.slice(1, -1), output, whole) + '</em>';
    else if (value.startsWith('$') || value.startsWith('\\('))
      result += math(
        value.startsWith('$') ? value.slice(1, -1) : value.slice(2, -2),
        false,
        output
      );
    else {
      const link = value.match(/^\[(.*?)\]\((.*?)\)$/),
        href = safeHref(link[2]);
      result += href
        ? `<a href="${escape(href)}" target="_blank" rel="noopener noreferrer">${inline(link[1], output, whole)}</a>`
        : // `routes[method](request)` in a sentence is no link at all.
          escape(whole || /\w/.test(text[match.index - 1] || '') ? value : link[1]);
    }
    offset = match.index + value.length;
  }
  return result + escape(text.slice(offset));
}
/**
 * A line that is no paragraph of its own, such as a question or a term's definition, as HTML.
 *
 * @param {string} text The Markdown; only its inline marks count.
 * @param {string} [mathOutput='htmlAndMathml'] KaTeX's `output` option.
 * @returns {string} Escaped HTML.
 */
export const lineHtml = (text, mathOutput = 'htmlAndMathml') => inline(String(text), mathOutput);
/**
 * The same line as DOM nodes.
 *
 * @param {string} text The Markdown.
 * @returns {DocumentFragment} The nodes.
 */
export function renderLine(text) {
  // Only the escaped renderer and KaTeX (trust:false) can produce markup here.
  const template = document.createElement('template');
  template.innerHTML = lineHtml(text);
  return template.content;
}
/**
 * A table row's cells.
 *
 * @param {string} line The row; `\|` is a bar inside a cell.
 * @returns {string[]} The trimmed cells.
 */
const cells = line =>
  line
    // A bar inside inline code is no border.
    .replace(/`[^`\n]+`/g, code => code.replace(/(?<!\\)\|/g, '\\|'))
    .trim()
    .replace(/^\||\|$/g, '')
    .split(/(?<!\\)\|/)
    .map(x => x.trim().replace(/\\\|/g, '|'));
/**
 * Markdown as HTML.
 *
 * @param {string} text The Markdown.
 * @param {object} [options] How to draw.
 * @param {string} [options.mathOutput='htmlAndMathml'] KaTeX's `output` option.
 * @param {boolean} [options.marks=false] Write what the HTML alone doesn't tell as attributes: a
 *   heading's level, a list item's depth (`data-level`), a code block's language (`data-lang`), and,
 *   in the text, the address of a link that can't be opened. A sentence alone between two `_`, as
 *   Lectrail's own remarks are, becomes emphasis.
 * @returns {string} Escaped HTML; headings become `h4`.
 */
export function markdownHtml(text, { mathOutput = 'htmlAndMathml', marks = false } = {}) {
  const lines = String(text || '').split('\n'),
    fence = fenceReader();
  let html = '',
    paragraph = [];
  const mark = (name, value) => (marks ? ` data-${name}="${escape(value)}"` : '');
  const flush = () => {
    if (paragraph.length) {
      const value = paragraph.join('\n'),
        // Words with spaces only: `_name_` alone on a line may be a name in code.
        remark = marks && /^_(\S[^_\n]*\s[^_\n]*\S)_$/.exec(value)?.[1];
      html += remark
        ? '<p><em>' + inline(remark, mathOutput, marks) + '</em></p>'
        : '<p>' + inline(value, mathOutput, marks) + '</p>';
      paragraph = [];
    }
  };
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (fence(line)) {
      flush();
      const code = [];
      while (++i < lines.length && fence(lines[i]) !== 'close') code.push(lines[i]);
      const lang = /^\s*(?:`{3,}|~{3,})\s*([^\s`~]*)/.exec(line)?.[1] || '';
      html += `<pre class="code-block"${mark('lang', lang.toLowerCase())}><code>${escape(code.join('\n'))}</code></pre>`;
    } else if (/^\s*\$\$/.test(line)) {
      flush();
      let expression = line.trim().slice(2);
      if (expression.endsWith('$$')) expression = expression.slice(0, -2);
      else {
        const parts = [expression];
        while (++i < lines.length && !lines[i].trim().endsWith('$$')) parts.push(lines[i]);
        if (i < lines.length) parts.push(lines[i].trim().slice(0, -2));
        expression = parts.join('\n');
      }
      html += '<div class="math-block">' + math(expression, true, mathOutput) + '</div>';
    } else if (
      line.includes('|') &&
      i + 1 < lines.length &&
      /^\s*\|?\s*:?-{3,}:?\s*(?:\|\s*:?-{3,}:?\s*)+\|?\s*$/.test(lines[i + 1])
    ) {
      flush();
      const headers = cells(line);
      i++;
      html +=
        '<div class="table-scroll"><table><thead><tr>' +
        headers.map(x => '<th scope="col">' + inline(x, mathOutput, marks) + '</th>').join('') +
        '</tr></thead><tbody>';
      while (i + 1 < lines.length && lines[i + 1].includes('|') && lines[i + 1].trim()) {
        const row = cells(lines[++i]);
        // More cells than the header has: the last one takes the rest.
        row.push(row.splice(headers.length - 1).join(' | '));
        html +=
          '<tr>' +
          headers
            .map((_, j) => '<td>' + inline(row[j] || '', mathOutput, marks) + '</td>')
            .join('') +
          '</tr>';
      }
      html += '</tbody></table></div>';
    } else if (/^\s*(?:[-*]|\d+[.)])\s+/.test(line)) {
      flush();
      const ordered = /^\s*\d/.test(line),
        tag = ordered ? 'ol' : 'ul',
        pattern = ordered ? /^\s*\d+[.)]\s+(.*)$/ : /^\s*[-*]\s+(.*)$/,
        // The number last given at each depth: a list may go on after a block of code, or start
        // again one step in.
        numbers = [];
      let last = 0;
      html += '<' + tag + '>';
      do {
        const depth = /^\s*/.exec(lines[i])[0].length >> 1;
        let value = '';
        if (ordered) {
          const written = parseInt(lines[i], 10);
          numbers.length = depth + 1;
          // Lists numbered 1, 1, 1 count up by themselves.
          numbers[depth] = written === 1 ? (numbers[depth] || 0) + 1 : written;
          if (numbers[depth] !== last + 1) value = ` value="${numbers[depth]}"`;
          last = numbers[depth];
        }
        html += `<li${mark('level', depth)}${value}>${inline(lines[i].match(pattern)[1], mathOutput, marks)}</li>`;
        i++;
      } while (i < lines.length && pattern.test(lines[i]));
      i--;
      html += '</' + tag + '>';
    } else if (/^#{1,6}\s+/.test(line)) {
      flush();
      html += `<h4${mark('level', line.search(/[^#]/))}>${inline(line.replace(/^#{1,6}\s+/, ''), mathOutput, marks)}</h4>`;
    } else if (!line.trim()) flush();
    else paragraph.push(line);
  }
  flush();
  return html;
}
/** A word of two or more letters of a right-to-left script (`RTL_WORDS`) or a left-to-right one. */
const RTL_WORDS = /[\p{Script=Arabic}\p{Script=Hebrew}\p{M}]{2,}/gu,
  LTR_WORDS = /[\p{Script=Latin}\p{Script=Cyrillic}\p{Script=Greek}\p{M}]{2,}/gu;
/**
 * The direction a line reads in: that of most of its words, since an Arabic sentence often starts
 * with an English term, which dir="auto" would take for an English line.
 *
 * @param {string} text The line.
 * @returns {'rtl'|'ltr'|''} '' without words.
 */
export function lineDirection(text) {
  const rtl = text.match(RTL_WORDS)?.length || 0,
    ltr = text.match(LTR_WORDS)?.length || 0;
  return rtl && rtl >= ltr ? 'rtl' : ltr ? 'ltr' : '';
}
/**
 * A title as the page shows it. The browser gives a title the direction of its first letter
 * (style.css, unicode-bidi: plaintext), so "Node.js من البداية" would run left to right. An
 * invisible mark in front gives it the direction of most of its words. For the screen only, never
 * for a name that is saved.
 *
 * @param {unknown} value The title; null and undefined give ''.
 * @returns {string} The title, with a mark when its first letter would mislead.
 */
export function titleText(value) {
  const text = String(value ?? ''),
    direction = lineDirection(text),
    first = text.match(/\p{L}/u)?.[0] ?? '',
    starts = /[\p{Script=Arabic}\p{Script=Hebrew}]/u.test(first) ? 'rtl' : 'ltr';
  return !direction || direction === starts
    ? text
    : (direction === 'rtl' ? '\u200f' : '\u200e') + text;
}
/**
 * The direction of a rendered line or note, from its prose: code, formulas and pictures are left
 * out.
 *
 * @param {Element} element The rendered element; it is not changed.
 * @returns {'rtl'|'ltr'|''} As lineDirection.
 */
export function proseDirection(element) {
  const prose = element.cloneNode(true);
  for (const other of prose.querySelectorAll('code,.katex,figure')) other.remove();
  return lineDirection(prose.textContent);
}
/**
 * Markdown as DOM nodes, each line, list and table with the direction of its own words.
 *
 * @param {string} text The Markdown.
 * @returns {DocumentFragment} The nodes.
 */
export function renderMarkdown(text) {
  // Only the escaped renderer and KaTeX (trust:false) can produce markup here.
  const template = document.createElement('template');
  template.innerHTML = markdownHtml(text);
  // Each line, list and table reads in the direction of its own words.
  for (const node of template.content.querySelectorAll('p,h4,ul,ol,li,table,th,td')) {
    const direction = proseDirection(node);
    if (direction) node.dir = direction;
  }
  return template.content;
}
