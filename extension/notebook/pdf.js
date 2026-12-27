/**
 * @file A PDF written by hand: pages with JPEG pictures, each kept as it is, and text.
 * section-pdf.js decides what stands on a page. A line that every PDF reader has the letters for is
 * drawn with them (pdf-text.js). Any other is not drawn, but a reader finds, copies and searches it:
 * a table gives each letter number its letter, in any alphabet, and all of them have the one blank
 * shape of blank-font.js. What one sees of such a line is its stamp (pdf-text.js).
 *
 * Pure: it runs in Node too. The pictures stay Blobs, so a long file doesn't fill the memory.
 */

import { FONT_NAME, blankFont } from './blank-font.js';
import {
  FIRST_FONT,
  FONTS,
  PAGE_FONTS,
  addFonts,
  areaDrawn,
  runDrawn,
  stampDrawn,
  stampFont
} from './pdf-text.js';

/**
 * The size of a JPEG and its colors, from its frame header.
 *
 * @param {Uint8Array} bytes The start of the file, or all of it.
 * @returns {{ width: number, height: number, colors: number }|null} Null when it isn't a JPEG or
 *   its header isn't in these bytes.
 */
export function jpegSize(bytes) {
  if (bytes[0] !== 0xff || bytes[1] !== 0xd8) return null;
  for (let i = 2; i + 9 < bytes.length && bytes[i] === 0xff;) {
    const marker = bytes[i + 1];
    // Fill bytes may stand before a marker.
    if (marker === 0xff) {
      i++;
      continue;
    }
    // A frame header: C0 to CF, but for the Huffman tables, the arithmetic ones and C8.
    if (marker >= 0xc0 && marker <= 0xcf && ![0xc4, 0xc8, 0xcc].includes(marker))
      return {
        height: (bytes[i + 5] << 8) | bytes[i + 6],
        width: (bytes[i + 7] << 8) | bytes[i + 8],
        colors: bytes[i + 9]
      };
    i += 2 + ((bytes[i + 2] << 8) | bytes[i + 3]);
  }
  return null;
}

const RIGHT_TO_LEFT = '\\u0590-\\u08ff\\ufb1d-\\ufdff\\ufe70-\\ufeff',
  RTL = new RegExp(`[${RIGHT_TO_LEFT}]`, 'g'),
  // Words and numbers from left to right, with what stands between them, as far as the last one.
  LTR_WORD = `[^${RIGHT_TO_LEFT}\\s\\p{P}\\p{S}]`,
  LTR_RUN = new RegExp(`${LTR_WORD}(?:[^${RIGHT_TO_LEFT}]*${LTR_WORD})?`, 'gu'),
  // And the same from right to left.
  RTL_RUN = new RegExp(
    `[${RIGHT_TO_LEFT}](?:[${RIGHT_TO_LEFT}\\s\\p{P}\\p{S}]*[${RIGHT_TO_LEFT}])?`,
    'gu'
  ),
  backwards = text => Array.from(text).reverse().join('');
/**
 * A line in the order it stands on a page, left to right, as PDF readers expect their text: they
 * turn right-to-left words around themselves. A line with only a few such words runs left to right,
 * and so does every line of code.
 *
 * @param {string} text The line.
 * @param {boolean} [code=false] Whether it is code.
 * @returns {string} The same letters in that order.
 */
export const visual = (text, code = false) =>
  code || (text.match(RTL)?.length || 0) < text.length * 0.3
    ? text.replace(RTL_RUN, backwards)
    : backwards(text).replace(LTR_RUN, backwards);

/** A number as four hexadecimal digits. */
const hex = n => n.toString(16).padStart(4, '0').toUpperCase();
/**
 * Text as the UTF-16 a PDF takes.
 *
 * @param {string} text The text.
 * @returns {string} Hexadecimal digits.
 */
const utf16 = text =>
  Array.from({ length: text.length }, (_x, i) => hex(text.charCodeAt(i))).join('');
/** A length in points, at most two decimals. */
const pt = n => String(Math.round(n * 100) / 100);

/**
 * A PDF file.
 *
 * @param {object[]} pages The pages, measured in points from their top left corner.
 * @param {number} pages[].width The page's width.
 * @param {number} pages[].height Its height.
 * @param {{ blob: Blob, size: object, x: number, y: number, width: number, height: number }[]}
 *   pages[].pictures JPEG files with their `jpegSize` and place, the lowest first.
 * @param {{ text: string, x: number, y: number, width: number, height: number }[]} pages[].lines
 *   The text, in the order it stands on the page (`visual`), and the box of each line. One with a
 *   `font`, a `size` and a `stretch` is drawn; the others are not. `base` is how far under its top
 *   the letters of such a one stand.
 * @param {object[]} [pages[].stamps] What one sees of the lines that aren't drawn (pdf-text.js).
 * @param {object[]} [pages[].areas] The gray behind code, and the cells of tables.
 * @param {string} title The document's title.
 * @returns {Blob} The file.
 */
export function pdfFile(pages, title) {
  const encoder = new TextEncoder(),
    parts = [],
    offsets = [];
  let length = 0;
  const push = piece => {
    const data = typeof piece === 'string' ? encoder.encode(piece) : piece;
    parts.push(data);
    length += data.size ?? data.length;
  };
  /**
   * Adds an object.
   *
   * @param {number} number Its number.
   * @param {string} body What it holds: for a stream, its dictionary's entries.
   * @param {string|Blob} [stream] The stream's content.
   */
  const object = (number, body, stream) => {
    offsets[number] = length;
    if (stream === undefined) push(`${number} 0 obj\n${body}\nendobj\n`);
    else {
      const data = typeof stream === 'string' ? encoder.encode(stream) : stream;
      push(`${number} 0 obj\n<<${body}/Length ${data.size ?? data.length}>>\nstream\n`);
      push(data);
      push('\nendstream\nendobj\n');
    }
  };
  // The letters are numbered as they come.
  const codes = new Map(),
    code = letter => {
      if (!codes.has(letter)) codes.set(letter, codes.size + 1);
      return codes.get(letter);
    };
  // Objects 1 to 9 are the document's own.
  const leaves = [];
  let next = FIRST_FONT + FONTS.length;
  push('%PDF-1.7\n%âãÏÓ\n');
  for (const { width, height, pictures, lines, areas = [], stamps = [] } of pages) {
    const own = stampFont(stamps, object, () => next++);
    const images = pictures.map(({ blob, size }) => {
      // English only: the PDF’s own language
      object(
        next,
        `/Type/XObject/Subtype/Image/Width ${size.width}/Height ${size.height}/ColorSpace/${size.colors === 1 ? 'DeviceGray' : 'DeviceRGB'}/BitsPerComponent 8/Filter/DCTDecode`,
        blob
      );
      return next++;
    });
    const drawn = pictures.map(
        (p, i) =>
          `q ${pt(p.width)} 0 0 ${pt(p.height)} ${pt(p.x)} ${pt(height - p.y - p.height)} cm /P${i} Do Q`
      ),
      // A letter is half as wide as high here. It grows a little to fill the line's width, or is
      // squeezed to it; stretched ones would read as words with gaps.
      written = lines.map(line => {
        if (line.size) return runDrawn(line, height);
        const letters = Array.from(line.text),
          needed = line.width / (letters.length * 0.5),
          size = Math.min(line.height * 1.1, Math.max(line.height * 0.8, needed)),
          stretch = Math.min(1, needed / size) * 100;
        // English only: the PDF’s own language
        return `/T ${pt(size)} Tf ${pt(stretch)} Tz 1 0 0 1 ${pt(line.x)} ${pt(height - line.y - (line.base ?? size))} Tm <${letters.map(x => hex(code(x))).join('')}> Tj`;
      });
    // English only: the PDF’s own language
    object(
      next,
      '',
      [
        ...areas.map(area => areaDrawn(area, height)),
        ...drawn,
        'BT 3 Tr',
        ...written,
        ...stamps.map((stamp, i) => stampDrawn(stamp, i, height)),
        'ET'
      ].join('\n')
    );
    // English only: the PDF’s own language
    object(
      next + 1,
      `<</Type/Page/Parent 2 0 R/MediaBox[0 0 ${pt(width)} ${pt(height)}]/Contents ${next} 0 R/Resources<</XObject<<${images.map((n, i) => `/P${i} ${n} 0 R`).join('')}>>/Font<</T 3 0 R${PAGE_FONTS}${own}>>>>>>`
    );
    leaves.push(next + 1);
    next += 2;
  }
  const letters = [...codes],
    maps = [];
  // A table takes at most 100 letters at a time.
  for (let i = 0; i < letters.length; i += 100) {
    const some = letters.slice(i, i + 100);
    maps.push(
      `${some.length} beginbfchar\n${some.map(([x, n]) => `<${hex(n)}> <${utf16(x)}>`).join('\n')}\nendbfchar`
    );
  }
  // English only: the PDF’s own language
  object(1, '<</Type/Catalog/Pages 2 0 R>>');
  // English only: the PDF’s own language
  object(2, `<</Type/Pages/Count ${pages.length}/Kids[${leaves.map(n => `${n} 0 R`).join(' ')}]>>`);
  // English only: the PDF’s own language
  object(
    3,
    `<</Type/Font/Subtype/Type0/BaseFont/${FONT_NAME}/Encoding/Identity-H/DescendantFonts[4 0 R]/ToUnicode 6 0 R>>`
  );
  // English only: the PDF’s own language
  object(
    4,
    `<</Type/Font/Subtype/CIDFontType2/BaseFont/${FONT_NAME}/CIDSystemInfo<</Registry(Adobe)/Ordering(Identity)/Supplement 0>>/FontDescriptor 5 0 R/DW 500/CIDToGIDMap 9 0 R>>`
  );
  // English only: the PDF’s own language
  object(
    5,
    `<</Type/FontDescriptor/FontName/${FONT_NAME}/Flags 4/FontBBox[0 -200 500 800]/ItalicAngle 0/Ascent 800/Descent -200/CapHeight 700/StemV 80/FontFile2 8 0 R>>`
  );
  // English only: the PDF’s own language
  object(
    6,
    '',
    `/CIDInit /ProcSet findresource begin\n12 dict begin\nbegincmap\n/CIDSystemInfo<</Registry(Adobe)/Ordering(UCS)/Supplement 0>>def\n/CMapName/Lectrail def\n/CMapType 2 def\n1 begincodespacerange\n<0000> <FFFF>\nendcodespacerange\n${maps.join('\n')}\nendcmap\nCMapName currentdict /CMap defineresource pop\nend\nend`
  );
  // English only: the PDF’s own language
  object(7, `<</Title <FEFF${utf16(title)}>/Producer(Lectrail)>>`);
  addFonts(object);
  const font = blankFont(),
    // Letter 0, which nothing uses, then the blank shape for each of the others.
    shapes = Uint8Array.from({ length: (codes.size + 1) * 2 }, (_x, i) => (i > 1 ? i % 2 : 0));
  object(8, `/Length1 ${font.length}`, font);
  object(9, '', shapes);
  const table = length,
    rows = Array.from(
      { length: next - 1 },
      (_x, i) => `${String(offsets[i + 1]).padStart(10, '0')} 00000 n \n`
    );
  push(
    `xref\n0 ${next}\n0000000000 65535 f \n${rows.join('')}trailer\n<</Size ${next}/Root 1 0 R/Info 7 0 R>>\nstartxref\n${table}\n%%EOF\n`
  );
  return new Blob(parts, { type: 'application/pdf' });
}
