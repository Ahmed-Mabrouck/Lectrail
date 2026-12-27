/**
 * @file Smaller copies of a section's screenshots, the last resort for a PDF that would pass the
 * 200 MB Gemini Notebook takes per file. A section goes up in parts of at most 500 screenshots
 * (notebook-source.js), so only a single lecture with many more, or very large ones, gets here.
 * Whatever fits goes up with the files as they were saved.
 */

/**
 * The most a PDF's pictures and the stamps of its pages (pdf-text.js) may take, in bytes. The rest of
 * the 200 MB is for its text.
 */
export const MOST_BYTES = 190_000_000;

/**
 * What is left of that for the screenshots of a file.
 *
 * @param {object[]} pages Its pages, from section-pdf.js.
 * @returns {number} Bytes.
 */
export const roomFor = pages =>
  MOST_BYTES - pages.flatMap(page => page.stamps).reduce((sum, stamp) => sum + stamp.shape.size, 0);

/** How screenshots get smaller, step by step: the widest, in pixels, and a JPEG's quality. */
const STEPS = Object.freeze([
  [1280, 0.75],
  [1280, 0.6],
  [1024, 0.6],
  [800, 0.6],
  [640, 0.5],
  [480, 0.4]
]);

/**
 * A smaller copy of a screenshot.
 *
 * @param {Blob} blob The screenshot.
 * @param {number} widest Its width at most, in pixels.
 * @param {number} quality The JPEG's, from 0 to 1.
 * @returns {Promise<{ blob: Blob, size: { width: number, height: number, colors: number } }>} The
 *   copy and its size.
 */
async function smaller(blob, widest, quality) {
  const image = await createImageBitmap(blob),
    scale = Math.min(1, widest / image.width),
    width = Math.max(1, Math.round(image.width * scale)),
    height = Math.max(1, Math.round(image.height * scale)),
    canvas = new OffscreenCanvas(width, height),
    g = canvas.getContext('2d', { alpha: false });
  g.imageSmoothingQuality = 'high';
  g.drawImage(image, 0, 0, width, height);
  image.close();
  return {
    blob: await canvas.convertToBlob({ type: 'image/jpeg', quality }),
    size: { width, height, colors: 3 }
  };
}

/**
 * Makes screenshots smaller until together they take at most `most` bytes, all by the same step and
 * each time from the file itself: a copy of a copy would lose more. Those that fit stay as they are.
 *
 * @param {{ blob: Blob, size: object }[]} pictures The screenshots; their file and size change.
 * @param {number} [most] What they may take, in bytes.
 * @param {object} [options] How it works.
 * @param {() => Promise<void>} [options.rest] Lets everything else in the page go first.
 * @param {typeof smaller} [options.copy] Makes a copy; tests bring their own.
 * @returns {Promise<void>} Resolves when they fit, or when the last step was taken.
 */
export async function shrinkToFit(
  pictures,
  most = MOST_BYTES,
  { rest = async () => {}, copy = smaller } = {}
) {
  const files = pictures.map(picture => picture.blob),
    fits = () => pictures.reduce((sum, picture) => sum + picture.blob.size, 0) <= most;
  for (const [widest, quality] of STEPS) {
    if (fits()) return;
    for (const [i, picture] of pictures.entries()) {
      await rest();
      const made = await copy(files[i], widest, quality);
      if (made.blob.size < picture.blob.size) Object.assign(picture, made);
    }
  }
}
