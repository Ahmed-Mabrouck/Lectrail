/**
 * @file A TrueType font with nothing in it but one blank letter, half as wide as it is high. The
 * lines of a PDF that aren't drawn (pdf.js) are in it: Adobe Acrobat wants their font in the file
 * and says that it can't find it otherwise. Every letter of any alphabet stands for this one shape.
 *
 * The tables and their fields are those of the OpenType specification
 * (https://learn.microsoft.com/typography/opentype/spec/).
 */

/** The font's name, as the PDF gives it too. */
export const FONT_NAME = 'Lectrail';

/** A 16-bit and a 32-bit number as bytes; a negative one as its two's complement. */
const u16 = (...of) => of.flatMap(n => [(n >> 8) & 255, n & 255]);
const u32 = (...of) => of.flatMap(n => [n >>> 24, (n >> 16) & 255, (n >> 8) & 255, n & 255]);
const ascii = text => [...text].map(x => x.charCodeAt(0));

/** Units in the font's height, and its letters' measures in them. */
const EM = 1000,
  WIDTH = 500,
  ASCENT = 800,
  DESCENT = -200;

/**
 * The names a font must have: its family, style, full name and PostScript name.
 *
 * @returns {number[]} The `name` table, for Windows in Unicode.
 */
function names() {
  const texts = [
      [1, FONT_NAME],
      [2, 'Regular'],
      [4, FONT_NAME],
      [6, FONT_NAME]
    ],
    records = [],
    letters = [];
  for (const [id, text] of texts) {
    const bytes = [...text].flatMap(x => u16(x.charCodeAt(0)));
    records.push(...u16(3, 1, 0x409, id, bytes.length, letters.length));
    letters.push(...bytes);
  }
  return [...u16(0, texts.length, 6 + records.length), ...records, ...letters];
}

/**
 * The font's tables, by their tags in the order the file lists them.
 *
 * @returns {Record<string, number[]>} Each table's bytes.
 */
const tables = () => ({
  'OS/2': [
    // Version 3, the width, weight 400 and normal proportions; it may be embedded.
    ...u16(3, WIDTH, 400, 5, 0),
    // Sizes and places of small letters above and below the line, and of a line through them.
    ...u16(500, 500, 0, 100, 500, 500, 0, 400, 50, 300, 0),
    // No design family, any script, no maker.
    ...new Array(10).fill(0),
    ...u32(0, 0, 0, 0),
    ...ascii('LCTR'),
    // Regular; its only letter is the space.
    ...u16(0x40, 32, 32, ASCENT, DESCENT, 0, ASCENT, -DESCENT),
    ...u32(1, 0),
    ...u16(500, 700, 0, 32, 1)
  ],
  // The space is letter 1: one range, and the one that ends every such table.
  cmap: [
    ...u16(0, 1, 3, 1),
    ...u32(12),
    ...u16(4, 32, 0, 4, 4, 1, 0, 32, 0xffff, 0, 32, 0xffff, 1 - 32, 1, 0, 0)
  ],
  // Letter 1 is a single point, which draws nothing. Letter 0 has no shape at all.
  glyf: [...u16(1, 0, 0, 0, 0, 0, 0), 0x31, 0],
  head: [
    ...u32(0x00010000, 0x00010000, 0, 0x5f0f3cf5),
    ...u16(0x0003, EM),
    // Made and changed: no date.
    ...u32(0, 0, 0, 0),
    ...u16(0, 0, 0, 0, 0, 8, 2, 0, 0)
  ],
  hhea: [...u32(0x00010000), ...u16(ASCENT, DESCENT, 0, WIDTH, 0, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 2)],
  hmtx: u16(WIDTH, 0, WIDTH, 0),
  loca: u16(0, 0, 8),
  maxp: [...u32(0x00010000), ...u16(2, 1, 1, 0, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0)],
  name: names(),
  post: [...u32(0x00030000, 0), ...u16(-100, 50), ...u32(1, 0, 0, 0, 0)]
});

/**
 * The sum of a table's 32-bit numbers, which the file gives for each.
 *
 * @param {number[]} bytes The table, a multiple of 4 long.
 * @returns {number} The sum's last 32 bits.
 */
const checksum = bytes => {
  let sum = 0;
  for (let i = 0; i < bytes.length; i += 4)
    sum =
      (sum + ((bytes[i] << 24) | (bytes[i + 1] << 16) | (bytes[i + 2] << 8) | bytes[i + 3])) >>> 0;
  return sum;
};

/**
 * The font.
 *
 * @returns {Uint8Array<ArrayBuffer>} A TrueType file with two letters: 0, the missing one, and 1,
 *   the blank one.
 */
export function blankFont() {
  const all = Object.entries(tables()),
    list = [],
    body = [];
  let headAt = 0;
  for (const [tag, table] of all) {
    const at = 12 + all.length * 16 + body.length,
      padded = [...table, ...new Array(-table.length & 3).fill(0)];
    if (tag === 'head') headAt = at;
    list.push(...ascii(tag), ...u32(checksum(padded), at, table.length));
    body.push(...padded);
  }
  // Ten tables: the largest power of two in it is 8.
  const file = [
    ...u32(0x00010000),
    ...u16(all.length, 128, 3, all.length * 16 - 128),
    ...list,
    ...body
  ];
  // And the sum over the whole file, inside the table `head`.
  file.splice(headAt + 8, 4, ...u32((0xb1b0afba - checksum(file)) >>> 0));
  return Uint8Array.from(file);
}
