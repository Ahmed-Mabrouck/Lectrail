/**
 * @file A section's Gemini Notebook source as a PDF, with the setting `notebookPictures` on: the
 * same text as its Markdown source, with each screenshot over the line that describes it.
 *
 * The browser lays the text out as it does a note, so the words of tables, formulas and every
 * alphabet have their place on a page. They go into the file line by line, as text (pdf-text.js,
 * pdf.js). The only pictures in it are the screenshots, since Gemini Notebook shows every picture a
 * file has. They go in as the files they are, unless the file would be too large
 * (smaller-pictures.js). Each lecture starts a page of its own.
 *
 * It needs a document, so it runs in the offscreen page, which also records: it works through one
 * lecture and one page at a time and lets everything else there go first.
 */
import { layoutCounts } from '../ai/inference.js';
import { fenceReader } from '../notes/fences.js';
import { markdownHtml, proseDirection } from '../notes/markdown.js';
import { jpegSize, pdfFile, visual } from './pdf.js';
import { addPoint, areasOf, codeRuns, pageText, proseRuns } from './pdf-text.js';
import { roomFor, shrinkToFit } from './smaller-pictures.js';

/** A page in CSS pixels: A4, and the white around the text. */
const PAGE = { width: 794, height: 1123, margin: 48 };
const WIDTH = PAGE.width - PAGE.margin * 2,
  HEIGHT = PAGE.height - PAGE.margin * 2;
/** Points in a CSS pixel. */
const POINT = 0.75;
/** How many pixels a page is drawn with for each CSS pixel, where its text needs a drawing. */
const SHARPNESS = 4;
/** The most a screenshot takes of a page's height, so its line and some text stay with it. */
const PICTURE_HEIGHT = 520;
/** How much of a picture is read for its size: more than any header a browser writes. */
const HEADER_BYTES = 65536;
/** What stays on the page under a heading, in CSS pixels. */
const UNDER_HEADING = 60;

/**
 * How the text shows the spaces a line of code starts with. PDF readers drop real ones, and YAML or
 * Python then means something else.
 */
const INDENT_MARK = '\u2423';
// English only: a line for Gemini Notebook
const INDENT_NOTE = `In the code below, each ${INDENT_MARK} at the start of a line stands for one space.`;

/**
 * Lets everything else in the page go first.
 *
 * @returns {Promise<void>} Resolves when nothing else waits.
 */
const rest = () => scheduler.postTask(() => {}, { priority: 'background' });

/**
 * The parts of a source that start a page: its header, then each lecture.
 *
 * @param {string} markdown The source.
 * @returns {string[]} The parts' Markdown.
 */
export function chapters(markdown) {
  const parts = [[]],
    fence = fenceReader();
  for (const line of markdown.split('\n')) {
    if (!fence(line) && line.startsWith('## ')) parts.push([]);
    parts.at(-1).push(line);
  }
  return parts.map(lines => lines.join('\n')).filter(part => part.trim());
}

/**
 * A line of code as the page's text has it.
 *
 * @param {string} line The line.
 * @param {boolean} counts Whether its indentation is part of the code.
 * @returns {string} The line, each space it starts with as `INDENT_MARK` when it is.
 */
export const codeLine = (line, counts) =>
  counts
    ? line.replace(/^[ \t]+/, x => INDENT_MARK.repeat(x.replace(/\t/g, '    ').length))
    : line.replace(/\t/g, '    ');

/**
 * Text without what isn't a character: control codes and halves of a pair. An XML document can't
 * hold them.
 *
 * @param {string} text The text.
 * @returns {string} The rest.
 */
const readable = text =>
  // eslint-disable-next-line no-control-regex
  text.toWellFormed().replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\ufffe\uffff]/g, '');

/**
 * Text with every run of whitespace as one space.
 *
 * @param {string} text The text.
 * @returns {string} One line.
 */
const oneLine = text => text.replace(/\s+/g, ' ').trim();

/* ------------------------------ Where the text stands ------------------------------ */

const FORMULA = 'math';
/**
 * A formula as TeX, which is how KaTeX got it.
 *
 * @param {Element} math The drawn formula.
 * @returns {string} The TeX in dollar signs.
 */
const formula = math => `$${math.querySelector('annotation')?.textContent.trim() ?? ''}$`;

/**
 * An element's text, its formulas as TeX.
 *
 * @param {Element} element The element.
 * @returns {string} One line.
 */
function plainText(element) {
  const copy = element.cloneNode(true);
  for (const math of copy.querySelectorAll(FORMULA)) math.replaceWith(formula(math));
  return oneLine(copy.textContent);
}

const RTL_LETTER = /[\u0590-\u08ff\ufb1d-\ufdff\ufe70-\ufeff]/;
/**
 * The letters and formulas of an element with their places, in reading order.
 *
 * @param {Element} element A paragraph, a list item or a heading.
 * @returns {{ text: string, box: DOMRect, rtl: boolean, by: Element }[]} A piece of text that runs
 *   left to right on one line is one entry; `by` is the element it is in, for letters.
 */
function pieces(element) {
  const found = [],
    range = document.createRange();
  const add = (node, from, to) => {
    range.setStart(node, from);
    range.setEnd(node, to);
    const box = range.getClientRects()[0],
      text = node.data.slice(from, to);
    if (box)
      found.push({
        text: /^\s+$/.test(text) ? ' ' : text,
        box,
        rtl: RTL_LETTER.test(text),
        by: node.parentElement
      });
  };
  const visit = node => {
    if (node.nodeType === Node.TEXT_NODE) {
      if (!node.data) return;
      range.selectNodeContents(node);
      if (range.getClientRects().length === 1 && !RTL_LETTER.test(node.data))
        return add(node, 0, node.length);
      for (let i = 0; i < node.length;) {
        const step = node.data.codePointAt(i) > 0xffff ? 2 : 1;
        add(node, i, i + step);
        i += step;
      }
    } else if (node.nodeType === Node.ELEMENT_NODE) {
      if (node.matches(FORMULA))
        found.push({ text: formula(node), box: node.getBoundingClientRect(), rtl: false });
      else for (const child of node.childNodes) visit(child);
    }
  };
  visit(element);
  addPoint(element, found);
  if (element.matches('ol > li')) {
    const number = itemNumber(element),
      rtl = getComputedStyle(element).direction === 'rtl',
      { left, right } = element.getBoundingClientRect(),
      { top, bottom } = found[0]?.box || element.getBoundingClientRect();
    found.unshift({
      // As it stands on the page, where the point is on the text's side.
      text: rtl ? ` .${number}` : `${number}. `,
      box: rtl
        ? { left: right + 1, right: right + 20, top, bottom }
        : { left: left - 20, right: left - 1, top, bottom },
      rtl: false,
      by: element
    });
  }
  return found;
}

/**
 * The number the browser draws before an item of a numbered list.
 *
 * @param {HTMLLIElement} item The item.
 * @returns {number} Its number.
 */
function itemNumber(item) {
  let number = 0;
  for (let li = item; li; li = li.previousElementSibling, number++)
    if (li.hasAttribute('value')) return li.value + number;
  return number;
}

/**
 * The lines of an element as they stand on the page.
 *
 * @param {Element} element A paragraph, a list item or a heading.
 * @returns {{ text: string, left: number, right: number, top: number, bottom: number }[]} The
 *   letters of each line from left to right, with its `runs` or its `stamp` (pdf-text.js).
 */
function proseLines(element) {
  const rows = [];
  for (const piece of pieces(element)) {
    const { top, bottom } = piece.box,
      middle = (top + bottom) / 2,
      row = rows.at(-1);
    // Smaller letters on the same line sit inside its height; the next line doesn't.
    if (
      row &&
      ((middle > row.top && middle < row.bottom) || (row.middle > top && row.middle < bottom))
    )
      row.pieces.push(piece);
    else rows.push({ top, bottom, middle, pieces: [piece] });
  }
  // The space a line breaks at stays behind, without a place of its own.
  for (const row of rows) while (row.pieces.at(-1)?.text === ' ') row.pieces.pop();
  const written = rows.filter(row => row.pieces.length);
  return written.map(({ top, bottom, pieces: own }) => {
    const inOrder = own
      .map((piece, i) => ({ ...piece, i }))
      // Letters in one place, such as an Arabic vowel mark and its letter, turn around together.
      .toSorted((a, b) => a.box.left - b.box.left || (a.rtl && b.rtl ? b.i - a.i : a.i - b.i));
    let text = '',
      right = null;
    for (const { text: letters, box } of inOrder) {
      const gap = right !== null && box.left - right > (bottom - top) * 0.12;
      if (gap && !text.endsWith(' ') && !letters.startsWith(' ')) text += ' ';
      text += letters;
      right = Math.max(right ?? box.right, box.right);
    }
    return {
      text: text.replace(/\s+/g, ' '),
      left: inOrder[0].box.left,
      right,
      top,
      bottom,
      ...proseRuns(inOrder)
    };
  });
}

/**
 * The lines of a block of code: one for each line of the code, however often the page breaks it.
 *
 * @param {HTMLElement} pre The block, with its language in `data-lang`.
 * @returns {object[]} As `proseLines`, with the note on indentation first when it is part of the
 *   code. `cuts` has the box of every line on the page.
 */
function codeLines(pre) {
  const node = pre.firstElementChild.firstChild,
    code = node?.data ?? '',
    counts = layoutCounts(pre.dataset.lang, code) && /^[ \t]+\S/m.test(code),
    range = document.createRange(),
    lines = [];
  let from = 0;
  for (const line of code.split('\n')) {
    if (line.trim()) {
      range.setStart(node, from);
      range.setEnd(node, from + line.length);
      const boxes = [...range.getClientRects()],
        { left, top, bottom } = boxes[0],
        // The spaces a line starts with can have a box of their own.
        right = Math.max(...boxes.filter(box => box.top < bottom).map(box => box.right));
      lines.push({
        text: visual(codeLine(line, counts), true),
        left,
        right,
        top,
        bottom,
        cuts: boxes,
        ...codeRuns(node, from, line, codeLine(line, counts), boxes)
      });
    }
    from += line.length + 1;
  }
  if (counts) {
    const { left, top } = lines[0];
    lines.unshift({ text: INDENT_NOTE, left, right: left + 300, top: top - 9, bottom: top });
  }
  return lines;
}

/**
 * The lines of everything in a part, in reading order.
 *
 * @param {Element} sheet The laid-out part.
 * @returns {Promise<object[]>} As `proseLines`.
 */
async function textLines(sheet) {
  const lines = [];
  for (const element of sheet.querySelectorAll('p,li,h4,tr,pre,.math-block')) {
    if (element.matches('pre')) lines.push(...codeLines(element));
    else if (element.matches('tr,.math-block')) {
      // A row of a table is one line, whatever its cells break into.
      const cells = element.matches('tr') ? [...element.cells] : [element],
        { left, right, top, bottom } = element.getBoundingClientRect(),
        text = cells
          .map(cell => ({ left: cell.getBoundingClientRect().left, text: visual(plainText(cell)) }))
          .toSorted((a, b) => a.left - b.left)
          .map(cell => cell.text)
          .join(' | ');
      if (text)
        lines.push({
          text,
          left,
          right,
          top,
          bottom: Math.min(bottom, top + 20),
          cuts: [{ top, bottom }],
          stamp: { left, right, top, bottom }
        });
    } else lines.push(...proseLines(element));
    if (lines.length % 20 === 0) await rest();
  }
  return lines.filter(line => line.text.trim());
}

/* ----------------------------------- The pages ----------------------------------- */

/**
 * Where the pages of a part end: as low as they can without cutting a line, a picture, a row or a
 * short block of code, or leaving a heading alone at the foot.
 *
 * @param {{ top: number, bottom: number }[]} whole What may not be cut.
 * @param {number} total The part's height.
 * @param {number} height A page's.
 * @returns {number[]} The heights where pages begin, and the end.
 */
export function pageBreaks(whole, total, height) {
  const breaks = [0],
    boxes = whole.filter(x => x.bottom - x.top < height).toSorted((a, b) => b.top - a.top);
  while (total - breaks.at(-1) > height) {
    const start = breaks.at(-1);
    let at = start + height;
    // From the lowest up: a cut that moves up may meet the box over it.
    for (const { top, bottom } of boxes) if (top > start && top < at && bottom > at) at = top;
    breaks.push(at);
  }
  return [...breaks, total];
}

/**
 * Draws a page of a part, for the lines that need it (pdf-text.js).
 *
 * @param {{ element: Element, top: number, bottom: number }[]} blocks The part's blocks.
 * @param {number} top Where the page begins.
 * @param {number} bottom Where it ends.
 * @param {string} css The style sheet.
 * @returns {Promise<OffscreenCanvas>} The whole page.
 */
async function drawPage(blocks, top, bottom, css) {
  const sheet = document.createElement('div');
  sheet.className = 'pdf-sheet';
  // As wide as the page: a point of a list or a slanted letter can stand beside the text.
  sheet.style.cssText = `width:${PAGE.width}px;height:${bottom - top}px`;
  for (const block of blocks)
    if (block.bottom > top && block.top < bottom) {
      const copy = block.element.cloneNode(true);
      copy.style.cssText = `position:absolute;left:${PAGE.margin}px;top:${block.top - top}px;width:${WIDTH}px`;
      sheet.append(copy);
    }
  const style = document.createElement('style');
  style.textContent = css;
  sheet.prepend(style);
  const image = new Image();
  image.src =
    'data:image/svg+xml;charset=utf-8,' +
    encodeURIComponent(
      `<svg xmlns="http://www.w3.org/2000/svg" width="${PAGE.width}" height="${Math.ceil(bottom - top)}"><foreignObject width="100%" height="100%">${readable(new XMLSerializer().serializeToString(sheet))}</foreignObject></svg>`
    );
  await image.decode();
  const canvas = new OffscreenCanvas(PAGE.width * SHARPNESS, PAGE.height * SHARPNESS),
    g = canvas.getContext('2d', { alpha: false });
  g.fillStyle = 'white';
  g.fillRect(0, 0, canvas.width, canvas.height);
  g.scale(SHARPNESS, SHARPNESS);
  g.drawImage(image, 0, PAGE.margin);
  return canvas;
}

/**
 * Puts the pictures of a part over the lines that describe them, as empty room for now.
 *
 * @param {Element} sheet The part.
 * @param {Map<string, object[]>} waiting The pictures not placed yet, by their line as the page
 *   shows it. Those placed are taken out.
 * @param {(picture: object) => Promise<Blob|null>} read Reads a picture.
 * @returns {Promise<{ room: Element, blob: Blob, size: object }[]>} The placed pictures.
 */
async function placePictures(sheet, waiting, read) {
  const placed = [];
  for (const line of [...sheet.querySelectorAll('p,li')]) {
    const same = waiting.get(oneLine(line.textContent)),
      picture = same?.shift();
    if (same && !same.length) waiting.delete(oneLine(line.textContent));
    const blob = picture && (await read(picture)),
      size = blob && jpegSize(new Uint8Array(await blob.slice(0, HEADER_BYTES).arrayBuffer()));
    // One that is nowhere any more, or is no JPEG, leaves its line.
    if (!size) continue;
    const room = document.createElement('div'),
      scale = Math.min(WIDTH / size.width, PICTURE_HEIGHT / size.height, 1);
    room.className = 'picture';
    room.style.cssText = `width:${size.width * scale}px;height:${size.height * scale}px;margin:4px 0 6px`;
    if (line.matches('li')) line.prepend(room);
    else line.before(room);
    placed.push({ room, line, blob, size });
  }
  return placed;
}

/**
 * Changes what a page can't show: a table or formula wider than it, and the address of a link.
 *
 * @param {Element} sheet The laid-out part.
 */
function fit(sheet) {
  for (const link of sheet.querySelectorAll('a[href]'))
    if (link.getAttribute('href') !== link.textContent)
      link.after(` (${link.getAttribute('href')})`);
  for (const table of sheet.querySelectorAll('table'))
    if (table.getBoundingClientRect().width > WIDTH) table.classList.add('wide');
  for (const block of sheet.querySelectorAll('.math-block'))
    if (block.scrollWidth > WIDTH)
      block.style.fontSize = `${Math.floor((WIDTH / block.scrollWidth) * 100)}%`;
  for (const math of sheet.querySelectorAll('p math,li math')) {
    const room = math.closest('p,li').clientWidth,
      { width } = math.getBoundingClientRect();
    if (width > room) math.style.fontSize = `${Math.floor((room / width) * 100)}%`;
  }
}

/**
 * What stays together on a page: every line, row, picture and short block, a heading and what
 * follows it, and the edges of a long block with the line next to them.
 *
 * @param {Element} sheet The laid-out part.
 * @param {object[]} lines Its lines, from `textLines`.
 * @returns {{ top: number, bottom: number }[]} Their boxes on the screen.
 */
function unbroken(sheet, lines) {
  const boxes = lines.flatMap(line => line.cuts || [line]),
    all = selector => [...sheet.querySelectorAll(selector)].map(x => x.getBoundingClientRect());
  for (const pre of all('pre')) {
    const own = boxes.filter(x => x.top >= pre.top && x.bottom <= pre.bottom);
    if (own.length)
      boxes.push(
        { top: pre.top, bottom: own[Math.min(1, own.length - 1)].bottom },
        { top: own.at(-1).top, bottom: pre.bottom }
      );
  }
  for (const table of sheet.querySelectorAll('table')) {
    const rows = [...table.rows].slice(0, 2).map(x => x.getBoundingClientRect());
    boxes.push({ top: rows[0].top, bottom: rows.at(-1).bottom });
  }
  for (const { top, bottom } of all('h4')) boxes.push({ top, bottom: bottom + UNDER_HEADING });
  return [...boxes, ...all('pre,.math-block')];
}

/**
 * Makes the PDF of a source.
 *
 * @param {{ markdown: string, pictures: object[], title: string }} source The text
 *   (notebook-source.js), the pictures its lectures show (pictures.js) and the document's title.
 * @param {(picture: object) => Promise<Blob|null>} read Reads a picture; null when it is nowhere.
 * @returns {Promise<{ blob: Blob, pages: number, count: number }>} The file, its pages and how many
 *   pictures are in it.
 * @throws {Error} What `read` throws, such as for a vault that can't be read.
 */
export async function sectionPdf(source, read) {
  const { markdown, pictures, title } = source,
    css = await (await fetch(new URL('../styles/section-pdf.css', import.meta.url))).text(),
    // In a tree of its own, so no style of the page changes the layout the drawing has.
    host = document.createElement('div'),
    tree = host.attachShadow({ mode: 'open' }),
    style = document.createElement('style'),
    waiting = new Map(),
    pages = [];
  let count = 0;
  // Marked for the browser: a line's words as the page shows them, whatever Markdown is in them.
  const shown = text => {
    const line = document.createElement('div');
    line.innerHTML = markdownHtml(readable(text), { mathOutput: 'mathml', marks: true });
    return oneLine(line.textContent);
  };
  for (const picture of pictures) {
    const line = shown(picture.line);
    waiting.set(line, [...(waiting.get(line) || []), picture]);
  }
  style.textContent = css;
  host.style.cssText = `all:initial;position:absolute;left:0;top:0;width:${WIDTH}px`;
  document.body.append(host);
  try {
    const parts = chapters(readable(markdown)),
      last = parts.length - 1;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i],
        sheet = document.createElement('div');
      sheet.className = 'pdf-sheet';
      // Only the escaped renderer and KaTeX (trust:false) can produce markup here.
      sheet.innerHTML = markdownHtml(part, { mathOutput: 'mathml', marks: true });
      // Chrome cuts very long text into several nodes.
      sheet.normalize();
      for (const node of sheet.querySelectorAll('p,h4,ul,ol,li,table,th,td')) {
        const direction = proseDirection(node);
        if (direction) node.dir = direction;
      }
      const placed = await placePictures(sheet, waiting, read);
      // One whose line the text doesn't have comes at the end, with its line, rather than not at all.
      if (i === last && waiting.size)
        parts.push([...waiting.values()].flatMap(x => x.map(y => readable(y.line))).join('\n\n'));
      for (const node of [...sheet.children]) {
        const block = document.createElement('section');
        node.replaceWith(block);
        block.append(node);
      }
      tree.replaceChildren(style, sheet);
      fit(sheet);
      await rest();
      const lines = await textLines(sheet),
        box = element => {
          const { top, bottom, left, width, height } = element.getBoundingClientRect();
          return { top, bottom, left, width, height };
        },
        origin = box(sheet),
        // From the sheet's own top, wherever the page put it.
        own = ({ top, bottom }) => ({ top: top - origin.top, bottom: bottom - origin.top }),
        blocks = [...sheet.children].map(element => ({ element, ...own(box(element)) })),
        rooms = placed.map(({ room, line, blob, size }) => ({
          ...box(room),
          blob,
          size,
          end: Math.min(box(line).bottom, box(room).bottom + 60)
        })),
        breaks = pageBreaks(
          [...unbroken(sheet, lines), ...rooms.map(({ top, end }) => ({ top, bottom: end }))].map(
            own
          ),
          origin.height,
          HEIGHT
        );
      count += rooms.length;
      for (let i = 0; i + 1 < breaks.length; i++) {
        const [top, bottom] = [breaks[i], breaks[i + 1]],
          here = x => x.top - origin.top >= top - 0.5 && x.top - origin.top < bottom - 0.5,
          place = x => ({
            x: (x.left - origin.left + PAGE.margin) * POINT,
            y: (x.top - origin.top - top + PAGE.margin) * POINT
          });
        await rest();
        pages.push({
          width: PAGE.width * POINT,
          height: PAGE.height * POINT,
          pictures: rooms.filter(here).map(room => ({
            blob: room.blob,
            size: room.size,
            ...place(room),
            width: room.width * POINT,
            height: room.height * POINT
          })),
          ...(await pageText(lines, areasOf(sheet), {
            top: origin.top + top,
            bottom: origin.top + bottom,
            here,
            place,
            point: POINT,
            sharpness: SHARPNESS,
            draw: () => drawPage(blocks, top, bottom, css)
          }))
        });
      }
    }
  } finally {
    host.remove();
  }
  await shrinkToFit(
    pages.flatMap(page => page.pictures),
    roomFor(pages),
    { rest }
  );
  return { blob: pdfFile(pages, title), pages: pages.length, count };
}
