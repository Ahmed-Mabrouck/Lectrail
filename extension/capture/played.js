/**
 * @file The stretches of a lecture that played while Lectrail was recording, in video seconds.
 * The engine keeps them on the lesson as `session.playedRanges`, and the capture report measures
 * caption coverage of the played range from them. Pure and small: ranges that touch are merged, so
 * a long lecture stays a handful of pairs however many ticks it took.
 */

/** Ranges closer than this many seconds are one: a tick's gap is not a part left out. */
const JOIN = 1.5;

/**
 * Adds the stretch from `from` to `to` to the played ranges, joining it with those it touches.
 *
 * @param {[number, number][]} ranges The ranges so far, in video seconds. Anything but an array
 *   counts as none.
 * @param {number} from Start of the stretch, in video seconds.
 * @param {number} to End of the stretch, in video seconds.
 * @returns {[number, number][]} The merged ranges. A backwards or non-finite pair adds nothing.
 */
export function addPlayedRange(ranges, from, to) {
  const list = Array.isArray(ranges) ? ranges : [];
  if (!Number.isFinite(from) || !Number.isFinite(to) || to <= from) return list;
  return mergeRanges([...list, [from, to]], JOIN);
}

/**
 * Sorts ranges and joins those that overlap or lie within `gap` seconds of each other.
 *
 * @param {[number, number][]} ranges Pairs of video seconds, in any order. Entries that are not a
 *   finite, forward pair are dropped.
 * @param {number} [gap=0] Seconds that may separate two ranges that are still joined.
 * @returns {[number, number][]} New sorted pairs.
 */
export function mergeRanges(ranges, gap = 0) {
  const out = [];
  for (const [a, b] of ranges
    .filter(r => Array.isArray(r) && Number.isFinite(r[0]) && Number.isFinite(r[1]) && r[1] > r[0])
    .sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1] + gap) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * The seconds that sorted, merged ranges cover.
 *
 * @param {[number, number][]} ranges Pairs of video seconds that don't overlap.
 * @returns {number} Their total length in seconds.
 */
export const rangeLength = ranges => ranges.reduce((n, [a, b]) => n + (b - a), 0);

/**
 * The parts of `ranges` that `cover` leaves out.
 *
 * @param {[number, number][]} ranges Sorted and merged pairs of video seconds.
 * @param {[number, number][]} cover Sorted and merged pairs to take away from them.
 * @returns {[number, number][]} What is left, sorted.
 */
export function subtractRanges(ranges, cover) {
  const out = [];
  for (const [a, b] of ranges) {
    let at = a;
    for (const [c, d] of cover) {
      if (d <= at) continue;
      if (c >= b) break;
      if (c > at) out.push([at, c]);
      at = Math.max(at, d);
    }
    if (at < b) out.push([at, b]);
  }
  return out;
}
