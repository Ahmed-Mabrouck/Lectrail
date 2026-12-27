/**
 * @file A JPEG small enough for a test: a header with a size, and a body that tells it apart.
 */

/**
 * The start of a JPEG, enough for its size, with a body that tells it apart.
 *
 * @param {number} width Its width.
 * @param {number} height Its height.
 * @param {number} [colors] 1 for gray, 3 for color.
 * @param {string} [body] What follows the header.
 * @returns {Uint8Array<ArrayBuffer>} The bytes.
 */
export const jpeg = (width, height, colors = 3, body = 'picture') =>
  Uint8Array.from([
    ...[0xff, 0xd8, 0xff, 0xe0, 0, 4, 1, 2],
    // A Huffman table, whose marker lies among those of the frame headers, and a fill byte.
    ...[0xff, 0xc4, 0, 5, 9, 9, 9, 0xff],
    ...[0xff, 0xc0, 0, 11, 8, height >> 8, height & 255, width >> 8, width & 255, colors, 1, 1, 0],
    ...new TextEncoder().encode(body),
    ...[0xff, 0xd9]
  ]);
