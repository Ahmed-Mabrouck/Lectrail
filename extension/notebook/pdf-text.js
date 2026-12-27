/**
 * @file What one sees on the pages of a section's PDF besides its screenshots. Gemini Notebook shows
 * every image it finds in a file, so nothing here is one: the words are written with the fonts every
 * PDF reader has.
 *
 * Those fonts have the letters of Western Europe. A line with anything else in it (a formula, an
 * arrow, Arabic), a row of a table and a line of code too long for the page keep their text undrawn
 * (pdf.js), and what one sees there is a stamp: a letter of a font made for that page, whose shape is
 * the line as the browser drew it. A stamp stands for a space.
 *
 * section-pdf.js asks what to write, and pdf.js writes it.
 */

/** The fonts, in the order `fontOf` counts them. */
export const FONTS = [
  'Helvetica',
  'Helvetica-Bold',
  'Helvetica-Oblique',
  'Helvetica-BoldOblique',
  'Courier',
  'Courier-Bold',
  'Courier-Oblique',
  'Courier-BoldOblique'
];
/** The letters from 128 to 159 in those fonts; a space where there is none. */
const MORE = '€ ‚ƒ„…†‡ˆ‰Š‹Œ Ž  ‘’“”•–—˜™š›œ žŸ';
/** How much of a letter's box is over the line it stands on. */
const OVER = 0.8;
/** What is darker than this, of 255, belongs to a stamp. A table's thin lines don't. */
const INK = 200;
/** How far slanted letters may reach out of their line's box, in CSS pixels. */
const REACH = 4;
const DIGITS = '0123456789abcdef';

/**
 * A letter's number in the fonts.
 *
 * @param {string} letter The letter.
 * @returns {number} 0 when they don't have it.
 */
function number(letter) {
  const n = letter.codePointAt(0);
  if ((n >= 32 && n < 127) || (n >= 160 && n < 256 && n !== 173)) return n;
  return n > 255 && MORE.includes(letter) ? 128 + MORE.indexOf(letter) : 0;
}
/** Whether the fonts can write a text. @param {string} text @returns {boolean} */
const writable = text => Array.from(text).every(number);
/** A length for the PDF: at most two decimals. */
const pt = n => String(Math.round(n * 100) / 100);

/** The fonts of the elements seen so far. */
const known = new WeakMap();
/**
 * The font that stands for an element's.
 *
 * @param {Element} element The element.
 * @returns {{ font: number, size: number }} Its place in `FONTS`, and its height in CSS pixels.
 */
function fontOf(element) {
  if (!known.has(element)) {
    const { fontFamily, fontWeight, fontStyle, fontSize } = getComputedStyle(element);
    known.set(element, {
      font:
        (fontFamily.includes('monospace') ? 4 : 0) +
        (fontStyle === 'italic' ? 2 : 0) +
        (fontWeight >= 600 ? 1 : 0),
      size: parseFloat(fontSize)
    });
  }
  return known.get(element);
}

/** The box around several. @param {DOMRect[]} boxes @returns {object} Its four sides. */
const around = boxes => ({
  left: Math.min(...boxes.map(x => x.left)),
  right: Math.max(...boxes.map(x => x.right)),
  top: Math.min(...boxes.map(x => x.top)),
  bottom: Math.max(...boxes.map(x => x.bottom))
});

/**
 * Puts the point before an item of a list, which the browser draws without a letter.
 *
 * @param {Element} element What was read.
 * @param {object[]} found Its pieces (section-pdf.js `pieces`), which the point joins.
 */
export function addPoint(element, found) {
  if (!found.length || !element.matches('ul > li')) return;
  const rtl = getComputedStyle(element).direction === 'rtl',
    { left, right } = element.getBoundingClientRect(),
    { top, bottom } = found[0].box;
  found.unshift({
    text: rtl ? ' •' : '• ',
    box: rtl
      ? { left: right + 6, right: right + 15, top, bottom }
      : { left: left - 15, right: left - 6, top, bottom },
    rtl: false,
    by: element,
    // The space after it is wider than a letter's.
    point: true
  });
}

/**
 * How a line of prose is written: as runs of one font each, or as a stamp.
 *
 * @param {object[]} pieces Its pieces from left to right; `by` is the element of each.
 * @returns {{ runs: object[] }|{ stamp: object }} The runs, or the box of the stamp.
 */
export function proseRuns(pieces) {
  if (!pieces.every(x => x.by && !x.rtl && writable(x.text.replace(/\s/g, ' '))))
    return { stamp: around(pieces.map(x => x.box)) };
  const runs = [];
  for (const { text, box, by, point } of pieces) {
    const { font, size } = fontOf(by),
      height = box.bottom - box.top,
      last = runs.at(-1);
    // As section-pdf.js does: a gap with no letter in it is a space.
    if (
      last &&
      box.left - last.right > height * 0.12 &&
      !/\s$/.test(last.text) &&
      !/^\s/.test(text)
    ) {
      last.text += ' ';
      last.right = box.left;
    }
    if (last?.font === font && last.size === size && !last.point) {
      last.text += text;
      last.right = Math.max(last.right, box.right);
    } else
      runs.push({
        text,
        point,
        font,
        size,
        left: box.left,
        right: box.right,
        top: box.top,
        bottom: box.bottom
      });
  }
  for (const run of runs) run.text = run.text.replace(/\s+/g, ' ');
  return { runs };
}

/**
 * How a line of code is written.
 *
 * @param {Text} node The code.
 * @param {number} from Where the line begins in it.
 * @param {string} line The line.
 * @param {string} text The line as readers get it, with a mark for each space it starts with.
 * @param {DOMRect[]} boxes Its boxes on the page.
 * @returns {{ runs: object[] }|{ stamp: object }} The runs, the marks not drawn, or the box of the
 *   stamp.
 */
export function codeRuns(node, from, line, text, boxes) {
  const code = line.trim(),
    all = around(boxes);
  if (!writable(code) || boxes.some(x => x.top >= boxes[0].bottom)) return { stamp: all };
  const range = document.createRange(),
    start = from + line.indexOf(code);
  range.setStart(node, start);
  range.setEnd(node, start + code.length);
  const { left, right, top, bottom } = range.getBoundingClientRect(),
    marks = text.slice(0, text.indexOf(code));
  return {
    runs: [
      ...(marks ? [{ text: marks, left: all.left, right: left, top, bottom }] : []),
      { text: code, ...fontOf(node.parentElement), left, right, top, bottom }
    ]
  };
}

/** What measures each font, a hundred pixels high. */
const pens = [];
/**
 * How wide a text is in one of the fonts.
 *
 * @param {{ text: string, font: number, size: number }} run The text, its font and its height.
 * @returns {number} CSS pixels.
 */
function natural({ text, font, size }) {
  if (!pens[font]) {
    const pen = (pens[font] = new OffscreenCanvas(1, 1).getContext('2d'));
    pen.font = `${font & 2 ? 'italic ' : ''}${font & 1 ? 'bold ' : ''}100px ${font & 4 ? 'Courier' : 'Helvetica'}`;
    // A PDF doesn't draw letters such as T and e closer together, as the browser does.
    pen.fontKerning = 'none';
  }
  return (pens[font].measureText(text).width * size) / 100;
}

/**
 * A part of a drawn page as the shape of a letter.
 *
 * @param {OffscreenCanvasRenderingContext2D} drawing The page.
 * @param {{ x: number, y: number, width: number, height: number }} at The part, in its pixels.
 * @param {{ width: number, height: number }} size How large it stands in the PDF, in points.
 * @returns {Promise<Blob>} What the PDF says to draw it, compressed.
 */
async function shape(drawing, at, size) {
  const { width, height, data } = drawing.getImageData(at.x, at.y, at.width, at.height),
    pixels = new Uint32Array(data.buffer),
    row = Math.ceil(width / 8),
    bits = new Uint8Array(row * height);
  for (let y = 0, i = 0; y < height; y++)
    for (let x = 0; x < width; x++, i++)
      // Most of it is white, which needs no arithmetic.
      if (
        pixels[i] !== 0xffffffff &&
        0.3 * data[i * 4] + 0.6 * data[i * 4 + 1] + 0.1 * data[i * 4 + 2] < INK
      )
        bits[y * row + (x >> 3)] |= 128 >> (x & 7);
  // Hexadecimal digits, as their codes: a text of this length would only fill the memory.
  const digits = new Uint8Array(bits.length * 2);
  for (let i = 0; i < bits.length; i++) {
    digits[i * 2] = DIGITS.charCodeAt(bits[i] >> 4);
    digits[i * 2 + 1] = DIGITS.charCodeAt(bits[i] & 15);
  }
  const [w, h] = [pt(size.width), pt(size.height)];
  // English only: the PDF’s own language
  const before = `0 0 0 0 ${w} ${h} d1\nq ${w} 0 0 ${h} 0 0 cm\nBI/W ${width}/H ${height}/IM true/BPC 1/D[1 0]/F/AHx\nID `;
  return new Response(
    new Blob([before, digits, '>\nEI Q']).stream().pipeThrough(new CompressionStream('deflate'))
  ).blob();
}

/**
 * What stands on a page besides its screenshots, for pdf.js.
 *
 * @param {object[]} lines The lines of the part, from section-pdf.js, with their runs or stamps.
 * @param {object[]} areas From `areasOf`.
 * @param {object} page The page.
 * @param {number} page.top Where it begins, on the screen.
 * @param {number} page.bottom Where it ends.
 * @param {(line: object) => boolean} page.here Whether a line begins on it.
 * @param {(box: object) => { x: number, y: number }} page.place A box's place in the PDF.
 * @param {number} page.point Points in a CSS pixel.
 * @param {number} page.sharpness Pixels drawn for each CSS pixel.
 * @param {() => Promise<OffscreenCanvas>} page.draw Draws the page.
 * @returns {Promise<{ lines: object[], stamps: object[], areas: object[] }>} What to write.
 */
export async function pageText(lines, areas, { top, bottom, here, place, point, sharpness, draw }) {
  const placed = box => ({
      ...place(box),
      width: (box.right - box.left) * point,
      height: (box.bottom - box.top) * point
    }),
    // What reaches over the end of the page goes on, on the next.
    within = box => ({
      ...box,
      top: Math.max(box.top, top),
      bottom: Math.min(box.bottom, bottom)
    }),
    stands = box => box.bottom - box.top > 0.5,
    stamps = [];
  let drawing;
  for (const { stamp } of lines) {
    const box = stamp && within(stamp);
    if (!box || !stands(box)) continue;
    drawing ??= (await draw()).getContext('2d');
    const at = placed({ ...box, left: box.left - REACH, right: box.right + REACH }),
      pixels = n => Math.round((n / point) * sharpness),
      part = {
        x: pixels(at.x),
        y: pixels(at.y),
        width: pixels(at.width),
        height: pixels(at.height)
      };
    stamps.push({ ...at, shape: await shape(drawing, part, at) });
  }
  return {
    stamps,
    areas: areas
      .map(area => ({ ...area, ...within(area) }))
      .filter(stands)
      .map(area => ({ fill: area.fill, ...placed(area) })),
    lines: lines.filter(here).flatMap(line =>
      (line.runs || [line]).map(run => ({
        text: run.text,
        ...placed(run),
        ...(run.size
          ? {
              font: run.font,
              size: run.size * point,
              stretch: ((run.right - run.left) / natural(run)) * 100
            }
          : // The marks before a line of code stand on its line, or a reader sees a gap between them.
            line.runs && { base: (run.bottom - run.top) * point * OVER })
      }))
    )
  };
}

/**
 * Where the gray behind code and the lines around a table's cells stand.
 *
 * @param {Element} sheet The part.
 * @returns {object[]} Their boxes; `fill` for code.
 */
export const areasOf = sheet =>
  [...sheet.querySelectorAll('pre,td,th')].map(element => {
    const { left, right, top, bottom } = element.getBoundingClientRect();
    return { left, right, top, bottom, fill: element.matches('pre') };
  });

/* --------------------------------- In the PDF's words --------------------------------- */

/**
 * The gray behind code, or the lines around a table's cell.
 *
 * @param {object} area From `pageText`.
 * @param {number} height The page's.
 * @returns {string} What the PDF says to draw it.
 */
export const areaDrawn = ({ x, y, width, height: own, fill }, height) =>
  `${fill ? '0.96 g' : '0.8 G 0.5 w'} ${pt(x)} ${pt(height - y - own)} ${pt(width)} ${pt(own)} re ${fill ? 'f 0 g' : 'S'}`;

/**
 * Text in one of the fonts.
 *
 * @param {object} run From `pageText`.
 * @param {number} height The page's.
 * @returns {string} What the PDF says to draw it.
 */
export function runDrawn({ text, x, y, height: own, font, size, stretch }, height) {
  const letters = Array.from(text, letter => number(letter).toString(16).padStart(2, '0')).join('');
  // English only: the PDF’s own language
  return `0 Tr /F${font} ${pt(size)} Tf ${pt(stretch)} Tz 1 0 0 1 ${pt(x)} ${pt(height - y - own * OVER)} Tm <${letters}> Tj 3 Tr`;
}

/**
 * A stamp.
 *
 * @param {object} stamp From `pageText`.
 * @param {number} i Its place among the page's.
 * @param {number} height The page's.
 * @returns {string} What the PDF says to draw it.
 */
export function stampDrawn({ x, y, height: own }, i, height) {
  const letter = (i + 1).toString(16).padStart(2, '0');
  // English only: the PDF’s own language
  return `0 Tr /S 10 Tf 100 Tz 1 0 0 1 ${pt(x)} ${pt(height - y - own)} Tm <${letter}> Tj 3 Tr`;
}

/**
 * Adds a page's stamps as a font of its own. No page has more lines than such a font has letters.
 *
 * @param {object[]} stamps The page's.
 * @param {(number: number, body: string, stream?: string|Blob) => void} object Adds an object.
 * @param {() => number} take Gives the next number.
 * @returns {string} The font, as the page names it; '' without stamps.
 */
export function stampFont(stamps, object, take) {
  if (!stamps.length) return '';
  const shapes = stamps.map(({ shape: own }) => {
      const n = take();
      object(n, '/Filter/FlateDecode', own);
      return n;
    }),
    words = take(),
    font = take(),
    most = side => Math.ceil(Math.max(...stamps.map(stamp => stamp[side])));
  // English only: the PDF’s own language
  object(
    words,
    '',
    `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo<</Registry(Adobe)/Ordering(UCS)/Supplement 0>>def\n/CMapName/Stamps def\n/CMapType 2 def\n1 begincodespacerange\n<00> <FF>\nendcodespacerange\n${stamps.map((_x, i) => `1 beginbfchar\n<${(i + 1).toString(16).padStart(2, '0')}> <0020>\nendbfchar`).join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`
  );
  // English only: the PDF’s own language
  object(
    font,
    `<</Type/Font/Subtype/Type3/FontBBox[0 0 ${most('width')} ${most('height')}]/FontMatrix[0.1 0 0 0.1 0 0]/CharProcs<<${shapes.map((n, i) => `/s${i + 1} ${n} 0 R`).join('')}>>/Encoding<</Type/Encoding/Differences[1${shapes.map((_x, i) => `/s${i + 1}`).join('')}]>>/FirstChar 1/LastChar ${stamps.length}/Widths[${shapes.map(() => 0).join(' ')}]/Resources<<>>/ToUnicode ${words} 0 R>>`
  );
  return `/S ${font} 0 R`;
}

/** The first of the numbers the fonts have in the PDF. */
export const FIRST_FONT = 10;
/** The fonts, as every page names them. */
export const PAGE_FONTS = FONTS.map((_x, i) => `/F${i} ${FIRST_FONT + i} 0 R`).join('');
/**
 * Adds the fonts. A PDF reader has them itself, so only their names are in the file.
 *
 * @param {(number: number, body: string) => void} object Adds an object.
 * @returns {void}
 */
export function addFonts(object) {
  for (const [i, name] of FONTS.entries())
    // English only: the PDF’s own language
    object(
      FIRST_FONT + i,
      `<</Type/Font/Subtype/Type1/BaseFont/${name}/Encoding/WinAnsiEncoding>>`
    );
}
