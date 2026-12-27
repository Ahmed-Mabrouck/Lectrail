/**
 * @file The pure rules of live capture: when an automatic screenshot is taken (VisualTracker), what
 * a black or protected player means, how the player is cut out of the tab-capture frame, when a
 * note draft is due and how the play clock runs. timelineSteps plays saved evidence through the
 * same rules.
 *
 * The offscreen document's engine (engine.js) runs them while it records; Redraft and the tests run
 * them over saved evidence. Nothing here uses a browser API, and every time-based rule reads the
 * play clock, not the wall clock.
 */
import { NOTE_KINDS } from '../shared/jobs.js';
import { t } from '../shared/i18n.js';

/**
 * Automatic screenshot rules (changed frames only). The engine shows the tracker a 96×54 grayscale
 * thumbnail of the player once a second, compared as a grid of cells. Motion that comes and goes (a
 * talking head, a webcam overlay, a blinking caret) is ignored; a change that lands and stays (a
 * slide, typed code, a diagram, a demo step, a fade) is kept once it has settled, however slowly it
 * arrived. Captions the page draws over the picture are left out: a new caption is no new picture.
 * tests/unit/capture.test.js checks these.
 */
export const CAPTURE_RULES = Object.freeze({
  // The thumbnail's size in pixels, and its grid in cells.
  width: 96,
  height: 54,
  columns: 16,
  rows: 9,
  // Mean difference (0–255) that marks a cell as changed.
  cellChange: 8,
  // A cell difference below this is sensor and compression noise.
  noise: 3,
  // A whole-frame brightness shift up to this is the camera's exposure, not new content.
  exposureShift: 12,
  // A cell oscillates when, over the last `motionWindow` seconds, it changed back and forth far
  // more than it changed overall (path ≥ 2 × net + cellChange), in at least `motionSteps` of
  // those seconds. Oscillating cells, and
  // `motionReach` cells around them, are ignored until `motionHold` seconds after they last
  // oscillated. A fade, typing or a build only moves one way, so it is never ignored.
  motionWindow: 6,
  motionSteps: 3,
  motionHold: 60,
  motionReach: 1,
  // Once nothing has oscillated anywhere for this many seconds (an animation ended, the
  // speaker left), every cell counts again.
  motionRelease: 6,
  // A screen is settled when at most this many cells outside moving areas are still changing.
  stillCells: 2,
  // A cell has settled when it changed less than cellChange / 2 in the last `settleTicks` s.
  settleTicks: 2,
  // A clear full-scene change: at least this share of cells changes within three seconds, then
  // the screen outside moving areas holds still. It skips the minimum gap.
  sceneShare: 0.5,
  // Any other change needs at least this many settled cells that differ from the last screenshot
  // by `keptChange` (0–255), lower than cellChange, so a slow change that settles is seen in full.
  minCells: 3,
  keptChange: 4,
  // What a caption hid in the last screenshot is worth another one once it shows, when its cell
  // holds detail: its pixels differ from their mean by at least this (0–255). A plain background
  // is not.
  detail: 4,
  // Captions never cover more of the picture than this share of the cells; a report that does is
  // wrong and is not used.
  captionShare: 0.4,
  // Between automatic screenshots, except a clear full-scene change, which still counts toward
  // perMinute: automatic screenshots in any 60 seconds. Both count video time (the play clock,
  // advancePlayClock), so at 2× they allow as many screenshots per minute of video as at 1×.
  // Manual capture is never limited. These are the defaults of settings.screenshotGap and
  // settings.screenshotCap (VisualTracker.limit). minGapMs is in milliseconds of video.
  minGapMs: 8000,
  perMinute: 6,
  // Recent screenshots a returning screen (slide A, B, then A again; camera angle A, B, A) is
  // matched against, outside moving areas when at least `repeatShare` of the cells are left.
  // A full-scene change matches an earlier screenshot when under `repeatTolerance` of the
  // compared cells differ; any other change must match within minCells.
  history: 8,
  repeatShare: 0.25,
  repeatTolerance: 0.12
});

const grids = new Map();
/**
 * The cell of every thumbnail pixel, cached by size. A thumbnail of another size than the rules' is
 * read as one row of cells.
 *
 * @param {number} length Pixels in the thumbnail.
 * @param {typeof CAPTURE_RULES} rules The thumbnail's size and grid.
 * @returns {{ columns: number, rows: number, cells: number, map: Uint16Array, counts: Uint32Array
 *   }} `map` gives each pixel's cell, `counts` the pixels per cell.
 */
function gridFor(length, rules) {
  const key = [length, rules.width, rules.height, rules.columns, rules.rows].join(':');
  if (grids.has(key)) return grids.get(key);
  const flat = length !== rules.width * rules.height,
    width = flat ? length : rules.width,
    height = flat ? 1 : rules.height,
    columns = flat ? Math.min(length, rules.columns * rules.rows) : rules.columns,
    rows = flat ? 1 : rules.rows,
    cells = columns * rows,
    map = new Uint16Array(length),
    counts = new Uint32Array(cells);
  for (let i = 0; i < length; i++) {
    const x = i % width,
      y = Math.floor(i / width),
      cell =
        Math.min(rows - 1, Math.floor((y * rows) / height)) * columns +
        Math.min(columns - 1, Math.floor((x * columns) / width));
    map[i] = cell;
    counts[cell]++;
  }
  const grid = { columns, rows, cells, map, counts };
  grids.set(key, grid);
  return grid;
}

/**
 * The mean brightness of a thumbnail, 0–255.
 *
 * @param {ArrayLike<number>} pixels Grayscale levels.
 * @returns {number} 0 for an empty one.
 */
const mean = pixels => {
  let sum = 0;
  for (let i = 0; i < pixels.length; i++) sum += pixels[i];
  return sum / (pixels.length || 1);
};

/**
 * The cells under captions drawn over the picture, every cell a box touches.
 *
 * @param {{ x: number, y: number, width: number, height: number }[]|null|undefined} boxes The
 *   captions' rectangles as shares (0–1) of the picture, from the page's sample (content.js).
 * @param {typeof CAPTURE_RULES} [rules=CAPTURE_RULES] The capture rules.
 * @returns {Uint8Array|null} 1 for each covered cell; null when captions cover none, or more than
 *   captions do.
 */
export function captionCells(boxes, rules = CAPTURE_RULES) {
  const { columns, rows } = rules,
    cells = new Uint8Array(columns * rows);
  for (const box of boxes || []) {
    const edges = [box?.x, box?.y, box?.x + box?.width, box?.y + box?.height];
    if (!edges.every(Number.isFinite)) continue;
    const [left, top, right, bottom] = edges.map(v => Math.min(1, Math.max(0, v)));
    if (right <= left || bottom <= top) continue;
    for (let y = Math.floor(top * rows); y < Math.ceil(bottom * rows); y++)
      for (let x = Math.floor(left * columns); x < Math.ceil(right * columns); x++)
        cells[y * columns + x] = 1;
  }
  const covered = count(cells);
  return covered && covered <= rules.captionShare * cells.length ? cells : null;
}
/**
 * The cells set in any of several masks.
 *
 * @param {(Uint8Array|null|undefined)[]} masks Masks of one grid.
 * @returns {Uint8Array|null} Null when none is set.
 */
function anyOf(masks) {
  const set = masks.filter(Boolean);
  return set.length < 2 ? set[0] || null : set[0].map((v, c) => (set.some(m => m[c]) ? 1 : 0));
}

/**
 * The mean difference of every cell between two thumbnails, after taking out a small exposure
 * shift.
 *
 * @param {ArrayLike<number>|null|undefined} a The earlier thumbnail.
 * @param {ArrayLike<number>} b The later one.
 * @param {typeof CAPTURE_RULES} rules The capture rules.
 * @param {Uint8Array|null} [ignored] Cells under captions: they count as equal, and toward no
 *   exposure shift.
 * @returns {Float64Array} One difference (0–255) per cell; all 255 when `a` is missing or of
 *   another size.
 */
function cellDiffs(a, b, rules, ignored = null) {
  const grid = gridFor(b.length, rules),
    diffs = new Float64Array(grid.cells);
  if (!a || a.length !== b.length) return diffs.fill(255);
  const seen = ignored
    ? pixels => pixels.filter((_v, i) => !ignored[grid.map[i]])
    : pixels => pixels;
  let shift = mean(seen(b)) - mean(seen(a));
  if (Math.abs(shift) > rules.exposureShift) shift = 0;
  for (let i = 0; i < b.length; i++) diffs[grid.map[i]] += Math.abs(b[i] - a[i] - shift);
  for (let c = 0; c < grid.cells; c++)
    diffs[c] = ignored?.[c] ? 0 : diffs[c] / (grid.counts[c] || 1);
  return diffs;
}
/**
 * How much detail every cell holds: the mean distance of its pixels from their own mean.
 *
 * @param {ArrayLike<number>} pixels A thumbnail.
 * @param {typeof CAPTURE_RULES} rules The capture rules.
 * @returns {Float64Array} One value (0–255) per cell, about 0 for a plain one.
 */
function cellDetail(pixels, rules) {
  const { map, counts, cells } = gridFor(pixels.length, rules),
    level = new Float64Array(cells),
    detail = new Float64Array(cells);
  for (let i = 0; i < pixels.length; i++) level[map[i]] += pixels[i] / counts[map[i]];
  for (let i = 0; i < pixels.length; i++)
    detail[map[i]] += Math.abs(pixels[i] - level[map[i]]) / counts[map[i]];
  return detail;
}
/**
 * Which cells differ between two thumbnails.
 *
 * @param {ArrayLike<number>|null|undefined} a The earlier thumbnail.
 * @param {ArrayLike<number>} b The later one.
 * @param {typeof CAPTURE_RULES} [rules=CAPTURE_RULES] The capture rules.
 * @returns {Uint8Array} 1 for each cell that differs by at least `cellChange`, else 0.
 */
export function changedCells(a, b, rules = CAPTURE_RULES) {
  return Uint8Array.from(cellDiffs(a, b, rules), d => (d >= rules.cellChange ? 1 : 0));
}

/**
 * How many cells are set.
 *
 * @param {ArrayLike<number|boolean>} cells A mask with `reduce`.
 * @returns {number} The number of truthy entries.
 */
const count = cells => cells.reduce((n, v) => n + (v ? 1 : 0), 0);

/**
 * Decides when a thumbnail deserves an automatic screenshot. `observe` is called once a second
 * while the video plays (and for a manual capture); `keep` records a screenshot that was stored.
 *
 * Both take `now`, the lesson's play clock (session.playClock, ms of video, advancePlayClock): the
 * gap and the per-minute cap count video time, and a paused video adds none. The motion and settle
 * rules count observations (`ticks`), the pictures the tracker was shown, whatever the speed. The
 * default `now` is only for a caller without a play clock.
 */
export class VisualTracker {
  retained = null;
  history = [];
  frames = [];
  steps = [];
  recent = [];
  // The cells under captions in the last pictures (captionCells), and in each kept thumbnail those
  // whose content was never seen without one.
  covers = [];
  hidden = new WeakMap();
  activeAt = null;
  oscillatedAt = -Infinity;
  ticks = 0;
  cut = false;
  autoTimes = [];
  // Goes up whenever what a snapshot holds changes (a screenshot kept, a repeat retained), so
  // the engine writes the snapshot only then (resume.js).
  version = 0;
  /**
   * @param {Partial<typeof CAPTURE_RULES>} [rules] Rules that replace the defaults.
   */
  constructor(rules = {}) {
    this.rules = { ...CAPTURE_RULES, ...rules };
  }
  /**
   * What a recording resumed after a crash or restart needs so it doesn't take the screen it last
   * kept again (engine.js, resume.js): the last kept screen, the recent ones a returning screen is
   * matched against, and when automatic screenshots were taken (play clock, ms of video), for the
   * gap and the cap. Thumbnails are kept as bytes (0–255), a fifth of their size as numbers; a
   * rounding of half a level is far below every rule's threshold. The motion and settle state is
   * not kept: it is rebuilt from the next few pictures.
   *
   * @returns {{ retained: Uint8Array|null, history: Uint8Array[], autoTimes: number[], hidden:
   *   (Uint8Array|null)[] }} The snapshot; `hidden` holds the cells under captions, of `retained`
   *   and then of each screen in `history`.
   */
  snapshot() {
    const bytes = pixels => (pixels ? Uint8Array.from(pixels, v => Math.round(v)) : null);
    return {
      retained: bytes(this.retained),
      history: this.history.map(bytes),
      autoTimes: [...this.autoTimes],
      hidden: [this.retained, ...this.history].map(h => (h && this.hidden.get(h)) || null)
    };
  }
  /**
   * Takes over what `snapshot` kept.
   *
   * @param {{ retained: ArrayLike<number>|null, history?: ArrayLike<number>[], autoTimes?: number[],
   *   hidden?: (ArrayLike<number>|null)[] }|null|undefined} snapshot A stored snapshot; nothing
   *   changes without one.
   * @returns {VisualTracker} This tracker.
   */
  restore(snapshot) {
    if (!snapshot) return this;
    const numbers = (pixels, i) => {
      const screen = pixels?.length ? Array.from(pixels) : null,
        cells = snapshot.hidden?.[i];
      if (screen && cells?.length) this.hidden.set(screen, Uint8Array.from(cells));
      return screen;
    };
    this.retained = numbers(snapshot.retained, 0);
    this.history = (snapshot.history || []).map((h, i) => numbers(h, i + 1)).filter(Boolean);
    this.autoTimes = (snapshot.autoTimes || []).map(Number).filter(Number.isFinite);
    this.version++;
    return this;
  }
  /**
   * Applies the learner's Preferences (settings.screenshotGap in seconds of video,
   * settings.screenshotCap per minute of video) from the next observation. Missing values keep the
   * current rules.
   *
   * @param {object} [limits] The new limits.
   * @param {number} [limits.gapSeconds] Seconds of video between automatic screenshots.
   * @param {number} [limits.perMinute] Automatic screenshots per minute of video.
   */
  limit({ gapSeconds, perMinute } = {}) {
    if (Number.isFinite(gapSeconds) && gapSeconds >= 0) this.rules.minGapMs = gapSeconds * 1000;
    if (Number.isFinite(perMinute) && perMinute >= 1) this.rules.perMinute = perMinute;
  }
  /**
   * Forgets the motion and settle state, for the first picture or one of another size.
   *
   * @param {number} cells Cells in the grid.
   */
  #reset(cells) {
    this.activeAt = new Float64Array(cells).fill(-Infinity);
    this.oscillatedAt = -Infinity;
    this.frames = [];
    this.steps = [];
    this.recent = [];
    this.covers = [];
    this.cut = false;
  }
  /**
   * Records in `activeAt` the cells that oscillate now (see motionWindow).
   *
   * @param {ArrayLike<number>} pixels The newest thumbnail.
   * @param {ReturnType<typeof gridFor>} grid Its grid.
   */
  #oscillation(pixels, grid) {
    const { noise, cellChange } = this.rules,
      // Captions come and go; that says nothing about the picture behind them.
      captions = anyOf(this.covers);
    if (this.frames.length < 3) return;
    const net = cellDiffs(this.frames[0], pixels, this.rules, captions);
    for (let c = 0; c < grid.cells; c++) {
      if (captions?.[c]) continue;
      let path = 0,
        steps = 0;
      for (const step of this.steps) {
        path += Math.max(0, step[c] - noise);
        if (step[c] >= cellChange / 2) steps++;
      }
      const away = Math.max(0, net[c] - noise);
      if (
        steps >= this.rules.motionSteps &&
        path >= 2 * cellChange &&
        path >= 2 * away + cellChange
      ) {
        this.activeAt[c] = this.ticks;
        this.oscillatedAt = this.ticks;
      }
    }
  }
  /**
   * The oscillating cells, widened by motionReach.
   *
   * @param {ReturnType<typeof gridFor>} grid The grid.
   * @returns {Uint8Array} 1 for each cell to ignore.
   */
  #moving(grid) {
    const { columns, rows, cells } = grid,
      { motionReach: reach, motionHold } = this.rules,
      mask = new Uint8Array(cells);
    if (this.ticks - this.oscillatedAt > this.rules.motionRelease) return mask;
    for (let c = 0; c < cells; c++) {
      if (this.ticks - this.activeAt[c] > motionHold) continue;
      const x = c % columns,
        y = Math.floor(c / columns);
      for (let dy = -reach; dy <= reach; dy++)
        for (let dx = -reach; dx <= reach; dx++) {
          const nx = x + dx,
            ny = y + dy;
          if (nx >= 0 && ny >= 0 && nx < columns && ny < rows) mask[ny * columns + nx] = 1;
        }
    }
    return mask;
  }
  /**
   * Looks at one picture of the player.
   *
   * @param {ArrayLike<number>} pixels The grayscale thumbnail.
   * @param {boolean} [manual=false] The learner asked for a screenshot, which is always due.
   * @param {number} [now] The play clock, ms of video.
   * @param {{ x: number, y: number, width: number, height: number }[]} [captions] Where the page
   *   draws captions over the picture, as shares of it (captionCells).
   * @returns {boolean} Whether to store a screenshot of this picture.
   */
  observe(pixels, manual = false, now = Date.now(), captions = []) {
    const rules = this.rules,
      grid = gridFor(pixels.length, rules);
    if (!this.activeAt || this.activeAt.length !== grid.cells) this.#reset(grid.cells);
    if (this.frames.at(-1)?.length !== pixels.length) this.#reset(grid.cells);
    this.ticks++;
    const under = captionCells(captions, rules);
    this.covers = [
      ...this.covers,
      under?.length === grid.cells ? under : null // A thumbnail of another size has another grid.
    ].slice(-(rules.motionWindow + 1));
    // The picture can be a moment older or newer than the page's report, so a cell counts again
    // once it has been free of captions for as long as a change needs to settle.
    const covered = this.#covered(),
      last = this.frames.at(-1),
      step = last ? cellDiffs(last, pixels, rules, covered) : new Float64Array(grid.cells),
      moved = Uint8Array.from(step, d => (d >= rules.cellChange ? 1 : 0));
    if (last) this.steps = [...this.steps, step].slice(-rules.motionWindow);
    this.#oscillation(pixels, grid);
    this.frames = [...this.frames, pixels].slice(-(rules.motionWindow + 1));
    this.recent = [...this.recent.slice(-2), moved];
    const union = new Uint8Array(grid.cells);
    for (const r of this.recent) for (let c = 0; c < grid.cells; c++) union[c] ||= r[c];
    if (count(union) >= rules.sceneShare * grid.cells) this.cut = true;
    const mask = this.#moving(grid),
      free = count(mask.map(m => !m)),
      // A cell is still changing if it moved in the last settleTicks seconds, slowly or not.
      base = this.frames.at(-1 - rules.settleTicks) ?? this.frames[0],
      unsettled = Uint8Array.from(cellDiffs(base, pixels, rules, covered), d =>
        d >= rules.cellChange / 2 ? 1 : 0
      ),
      still = count(moved.map((m, c) => m && !mask[c])) <= rules.stillCells,
      quiet = count(unsettled.map((u, c) => u && !mask[c])) <= rules.stillCells;
    if (manual) return true;
    if (!this.retained || this.retained.length !== pixels.length) return still;
    const distance = this.#distance(this.retained, pixels, covered, unsettled),
      changed = Uint8Array.from(distance, d => (d >= rules.cellChange ? 1 : 0)),
      total = count(changed.map((v, c) => v && !mask[c]));
    if (count(distance.map((d, c) => d >= rules.keptChange && !mask[c])) < rules.minCells) {
      this.cut = false;
      return false;
    }
    const scene = this.cut && still && total >= rules.sceneShare * free,
      partial =
        quiet &&
        count(distance.map((d, c) => d >= rules.keptChange && !mask[c] && !unsettled[c])) >=
          rules.minCells &&
        now - (this.autoTimes.at(-1) ?? -Infinity) >= rules.minGapMs;
    if (!scene && !partial) return false;
    this.autoTimes = this.autoTimes.filter(t => now - t < 60000);
    if (this.autoTimes.length >= rules.perMinute) return false;
    // A screen kept a moment ago (slide A, B, then A again) is not taken twice. Moving areas
    // are left out, so a speaker in a new pose is still the same camera angle.
    const compare = free >= rules.repeatShare * grid.cells ? mask : new Uint8Array(grid.cells),
      // A cut back to a camera angle seen before differs a little where the speaker's body
      // shifted slowly; a slide change differs from every earlier slide by far more.
      tolerance = scene
        ? Math.max(rules.minCells, rules.repeatTolerance * count(compare.map(m => !m)))
        : rules.minCells;
    const again = this.history.find(
      h =>
        count(
          this.#distance(h, pixels, covered, unsettled).map(
            (d, c) => d >= rules.keptChange && !compare[c]
          )
        ) < tolerance
    );
    if (again) this.#retain(pixels, again);
    return !again;
  }
  /**
   * The cells under captions now or a moment ago (settleTicks).
   *
   * @returns {Uint8Array|null} Null for none.
   */
  #covered() {
    return anyOf(this.covers.slice(-(this.rules.settleTicks + 1)));
  }
  /**
   * How far a picture is from a kept one, cell by cell. Cells under captions now are left out. A
   * cell that a caption hid in the kept picture and that shows now counts as changed when it has
   * detail, since no screenshot has it yet; a plain one joins the last kept picture.
   *
   * @param {ArrayLike<number>} kept A kept thumbnail.
   * @param {ArrayLike<number>} pixels The thumbnail now.
   * @param {Uint8Array|null} covered The cells under captions now.
   * @param {Uint8Array} unsettled 1 for each cell that is still changing.
   * @returns {Float64Array} One difference (0–255) per cell.
   */
  #distance(kept, pixels, covered, unsettled) {
    const hidden = this.hidden.get(kept),
      diffs = cellDiffs(kept, pixels, this.rules, anyOf([covered, hidden]));
    if (!hidden?.some((h, c) => h && !covered?.[c] && !unsettled[c])) return diffs;
    const { map } = gridFor(pixels.length, this.rules),
      detail = cellDetail(pixels, this.rules),
      plain = new Set();
    hidden.forEach((h, c) => {
      if (!h || covered?.[c] || unsettled[c]) return;
      if (detail[c] >= this.rules.detail) diffs[c] = 255;
      else plain.add(c);
    });
    if (kept !== this.retained || !plain.size) return diffs;
    plain.forEach(c => (hidden[c] = 0));
    for (let i = 0; i < pixels.length; i++) if (plain.has(map[i])) kept[i] = pixels[i];
    this.version++;
    return diffs;
  }
  /**
   * Makes a picture the one later changes are measured against, without counting a screenshot.
   * Under a caption, what an earlier picture of the same screen showed there stands.
   *
   * @param {ArrayLike<number>} pixels The thumbnail.
   * @param {ArrayLike<number>|null} [earlier] That picture: by default the last kept one, unless
   *   the whole scene changed since.
   */
  #retain(pixels, earlier = this.cut ? null : this.retained) {
    const covered = this.#covered(),
      before = earlier?.length === pixels.length ? earlier : null;
    if (covered) {
      const { map } = gridFor(pixels.length, this.rules),
        unseen = before && this.hidden.get(before),
        screen = Array.from(pixels, (v, i) => (before && covered[map[i]] ? before[i] : v));
      this.hidden.set(
        screen,
        covered.map((v, c) => (v && (!before || unseen?.[c]) ? 1 : 0))
      );
      pixels = screen;
    }
    this.retained = pixels;
    this.cut = false;
    this.recent = [];
    this.version++;
  }
  /**
   * Records a screenshot that was stored.
   *
   * @param {ArrayLike<number>} pixels Its thumbnail.
   * @param {boolean} [manual=false] A manual capture, which counts toward neither the gap nor the
   *   cap.
   * @param {number} [now] The play clock, ms of video.
   */
  keep(pixels, manual = false, now = Date.now()) {
    this.#retain(pixels);
    this.history = [...this.history.filter(h => h.length === pixels.length), this.retained].slice(
      -this.rules.history
    );
    if (!manual) this.autoTimes.push(now);
  }
}

/**
 * Rules for players that block screenshots. A player with an EME session on its <video> (the
 * sample's `protected`) can give tab capture a black picture for as long as it plays. The engine
 * shows this rule each picture it reads, on a play clock that counts real time while the video
 * plays (advancePlayClock with `speed: false`, ms), so paused time never counts and the speed
 * doesn't either: the picture is looked at once a second of real time, so at 4× a clock in video
 * time would put the looks further apart than `gapMs`.
 *
 * A protected player black for `blackMs` of playback marks the lesson blocked
 * (session.screenshotsBlocked); that is said once, and automatic capture looks again only every
 * `recheckMs` of playback until a real picture returns. An unprotected player is never blocked: a
 * fade or a dark slide only skips its black pictures, and a stretch that lasts `blackMs` is said
 * once. tests/unit/screenshots-blocked.test.js checks these.
 */
export const SCREEN_RULES = Object.freeze({
  // Mean luminance (0–255) of the thumbnail under which the picture is black.
  black: 7,
  // Milliseconds of playback.
  blackMs: 5000,
  recheckMs: 30000,
  // Looks further apart than this (the player was out of view, say) start a new black stretch,
  // so unseen play time never counts as black. Milliseconds of playback.
  gapMs: 3000
});
/**
 * The status lines about black and blocked pictures (engine.js writes them) and the manual
 * screenshot button's answers.
 */
export const SCREEN_TEXT = Object.freeze({
  blocked: t('This player blocks screenshots. Notes continue from captions.'),
  black: t('The picture is black, so screenshots are skipped until it changes.'),
  resumed: t('The picture is back. Screenshots continue.'),
  manualBlocked: t(
    'This player blocks screenshots, so none can be taken. Notes continue from captions.'
  ),
  manualBlack: t('Screenshot skipped: the picture is black.')
});
/**
 * A region snip's lines (engine.js; the overlay's hint, snip.js). A snip follows the screenshot
 * rules: the same blocked and black pictures, ads and Preferences.
 */
export const SNIP_TEXT = Object.freeze({
  hint: t('Drag over the player to snip a region. Esc cancels.'),
  keys: t('Or use the arrow keys to move a frame, Shift and an arrow key to resize it, and Enter.'),
  drawing: t('Drag over the player on the lesson page to snip a region. Press Esc to cancel.'),
  saved: time => t('Snip saved at {time}.', { time }),
  canceled: t('Snip canceled.'),
  moved: t('Snip canceled: the page moved. Snip again.'),
  small: t('Snip skipped: drag a larger area over the player.'),
  changed: t('Snip skipped: the lesson changed while you were drawing.'),
  blocked: t(
    'This player blocks screenshots, so no region can be snipped. Notes continue from captions.'
  ),
  black: t('Snip skipped: the picture is black.'),
  ad: t('Snip skipped: an ad is playing.'),
  off: t('Snip skipped: screenshots are Off in Preferences.'),
  hidden: t('Snip skipped: keep the full player visible in its tab.'),
  noFrame: t('Snip skipped: the tab has not shown a video frame yet.'),
  local: t('Snips work on a lesson page. Use Capture screenshot for an imported video.'),
  notRecording: t('Resume the lesson to snip a region.')
});
/**
 * Whether a lesson's player blocks screenshots now. session.screenshotsBlocked is { since } while
 * blocked and { since, until } once a real picture came back (video seconds), so the lesson keeps
 * that it was blocked.
 *
 * @param {{ since: number, until?: number }|null|undefined} record The lesson's blocked record.
 * @returns {boolean} True while blocked.
 */
export const screenshotsBlocked = record => !!record && record.until == null;
/**
 * The rule's state for one recording of a lesson: its blocked record, when the black stretch began
 * and the picture was last looked at, when a blocked lesson was last checked (the real-time play
 * clock of SCREEN_RULES), and whether the stretch or the block was said in this recording.
 *
 * @param {{ since: number, until?: number }|null} [record=null] The lesson's blocked record.
 * @returns {{ record: object|null, blackSince: number|null, seenAt: number|null, checkedAt:
 *   number|null, said: boolean }} A fresh state.
 */
export const screenWatch = (record = null) => ({
  record: record || null,
  blackSince: null,
  seenAt: null,
  checkedAt: null,
  said: false
});
/**
 * Whether automatic capture looks at the picture now.
 *
 * @param {ReturnType<typeof screenWatch>} watch The rule's state.
 * @param {number} clock The real-time play clock, ms.
 * @returns {boolean} False only for a blocked lesson checked less than `recheckMs` ago.
 */
export const screenDue = (watch, clock) =>
  !screenshotsBlocked(watch.record) ||
  watch.checkedAt === null ||
  clock - watch.checkedAt >= SCREEN_RULES.recheckMs;
/**
 * The rule after one look at the picture.
 *
 * @param {ReturnType<typeof screenWatch>} watch The state before the look.
 * @param {object} look What was seen.
 * @param {boolean} look.black The picture is black.
 * @param {boolean} [look.guarded=false] The player is protected.
 * @param {number} [look.clock=0] The real-time play clock, ms.
 * @param {number|null} [look.seconds=null] Video seconds.
 * @param {boolean} [look.manual] The screenshot button, which never moves the next automatic check.
 * @returns {{ watch: ReturnType<typeof screenWatch>, notice: 'blocked'|'black'|'resumed'|null }}
 *   The new state, and a SCREEN_TEXT key for the status line or null.
 */
export function screenSeen(watch, { black, guarded = false, clock = 0, seconds = null, manual }) {
  const blocked = screenshotsBlocked(watch.record);
  if (!black)
    return {
      watch: {
        ...screenWatch(blocked ? { ...watch.record, until: seconds } : watch.record),
        seenAt: clock
      },
      notice: watch.said ? 'resumed' : null
    };
  const going = watch.blackSince !== null && clock - watch.seenAt <= SCREEN_RULES.gapMs,
    next = { ...watch, blackSince: going ? watch.blackSince : clock, seenAt: clock };
  if (blocked && guarded) {
    if (!manual) next.checkedAt = clock;
    // Once per recording: a resumed recording says it again, as its first status replaced it.
    return watch.said
      ? { watch: next, notice: null }
      : { watch: { ...next, said: true }, notice: 'blocked' };
  }
  // A player that no longer reports protection is not blocked; its black is a dark picture.
  if (blocked)
    return {
      watch: {
        ...screenWatch({ ...watch.record, until: seconds }),
        blackSince: clock,
        seenAt: clock
      },
      notice: null
    };
  if (clock - next.blackSince < SCREEN_RULES.blackMs) return { watch: next, notice: null };
  if (guarded)
    return {
      watch: { ...next, record: { since: seconds }, checkedAt: clock, said: true },
      notice: 'blocked'
    };
  return watch.said
    ? { watch: next, notice: null }
    : { watch: { ...next, said: true }, notice: 'black' };
}

/**
 * Where a player inside an embedded frame sits in the tab, for cropArea. A frame measures itself in
 * its own pixels, so its rectangle is scaled to the size the page draws that frame at and moved to
 * its place. A frame is matched by the address its element names; when none matches (it was
 * redirected, or sits inside another frame), the whole tab stands in for the player and `wholeTab`
 * says so.
 *
 * @param {object} root The page's own sample (content.js): `viewport`, and `iframes` with their
 *   addresses and rectangles.
 * @param {object} player The frame's sample: `url`, `rect` and `viewport`.
 * @returns {{ rect: { x: number, y: number, width: number, height: number }, viewport: object,
 *   wholeTab?: boolean }} The player's rectangle in the page's CSS pixels.
 */
export function framePlayer(root, player) {
  const frame = root.iframes?.find(f => f.url === player.url);
  if (!frame)
    return {
      rect: { x: 0, y: 0, width: root.viewport.width, height: root.viewport.height },
      viewport: root.viewport,
      wholeTab: true
    };
  const sx = frame.width / player.viewport.width,
    sy = frame.height / player.viewport.height;
  return {
    rect: {
      x: frame.x + player.rect.x * sx,
      y: frame.y + player.rect.y * sy,
      width: player.rect.width * sx,
      height: player.rect.height * sy
    },
    viewport: root.viewport
  };
}

/**
 * The part of a tab-capture frame that shows the player, and the size to store it at. Tab capture
 * keeps a frame size of its own: when the tab's shape differs (the side panel docked, the window
 * resized), Chrome scales the tab to fit and centres it between black bars.
 *
 * @param {{ x: number, y: number, width: number, height: number }} rect The player, in the page's
 *   CSS pixels.
 * @param {{ width: number, height: number }} viewport The page's viewport, in CSS pixels.
 * @param {{ width: number, height: number }} frame The stream's video size.
 * @param {{ width: number, height: number }} [max] The largest size to store.
 * @param {{ width: number, height: number }} [min] The smallest rectangle accepted, in CSS pixels.
 * @returns {{ sx: number, sy: number, sw: number, sh: number, width: number, height: number }|null}
 *   The source rectangle in frame pixels and the stored size; null when the player is not fully in
 *   view, is smaller than `min`, or a measurement is not a finite number.
 */
export function cropArea(
  rect,
  viewport,
  frame,
  max = { width: 1280, height: 720 },
  min = { width: 40, height: 30 }
) {
  const numbers = [
    rect?.x,
    rect?.y,
    rect?.width,
    rect?.height,
    viewport?.width,
    viewport?.height,
    frame?.width,
    frame?.height
  ];
  if (
    !numbers.every(Number.isFinite) ||
    !viewport.width ||
    !viewport.height ||
    !frame.width ||
    !frame.height ||
    rect.width < min.width ||
    rect.height < min.height ||
    rect.x < -2 ||
    rect.y < -2 ||
    rect.x + rect.width > viewport.width + 2 ||
    rect.y + rect.height > viewport.height + 2
  )
    return null;
  const scale = Math.min(frame.width / viewport.width, frame.height / viewport.height),
    left = (frame.width - viewport.width * scale) / 2,
    top = (frame.height - viewport.height * scale) / 2,
    x0 = Math.max(0, rect.x),
    y0 = Math.max(0, rect.y),
    x1 = Math.min(viewport.width, rect.x + rect.width),
    y1 = Math.min(viewport.height, rect.y + rect.height),
    sx = left + x0 * scale,
    sy = top + y0 * scale,
    sw = (x1 - x0) * scale,
    sh = (y1 - y0) * scale,
    fit = Math.min(1, max.width / sw, max.height / sh);
  return {
    sx,
    sy,
    sw,
    sh,
    width: Math.max(1, Math.round(sw * fit)),
    height: Math.max(1, Math.round(sh * fit))
  };
}

/** The smallest side of a region snip, in CSS pixels. */
export const SNIP_MIN = 12;
/**
 * A region snip: the rectangle the learner drew over the player, in the same CSS pixels the sample
 * measures the player in (content.js; the overlay converts pinch zoom the same way), clipped to the
 * player's picture and mapped to frame pixels by cropArea, so the side panel's letterboxing and the
 * player's own shape are handled once. It is stored at its own resolution, fitted within the size
 * the player's full screenshot is stored at: a snip is never larger than a full frame in either
 * direction, so it never costs more than a screenshot.
 *
 * @param {{ x: number, y: number, width: number, height: number }} snip The drawn rectangle.
 * @param {{ x: number, y: number, width: number, height: number }} player The player's rectangle.
 * @param {{ width: number, height: number }} viewport The page's viewport.
 * @param {{ width: number, height: number }} frame The stream's video size.
 * @returns {ReturnType<typeof cropArea>} Null when the player is out of view or the rectangle
 *   inside it is under SNIP_MIN CSS pixels.
 */
export function snipArea(snip, player, viewport, frame) {
  const full = cropArea(player, viewport, frame);
  if (!full || ![snip?.x, snip?.y, snip?.width, snip?.height].every(Number.isFinite)) return null;
  const x0 = Math.max(snip.x, player.x),
    y0 = Math.max(snip.y, player.y),
    x1 = Math.min(snip.x + snip.width, player.x + player.width),
    y1 = Math.min(snip.y + snip.height, player.y + player.height);
  return cropArea(
    { x: x0, y: y0, width: x1 - x0, height: y1 - y0 },
    viewport,
    frame,
    { width: full.width, height: full.height },
    { width: SNIP_MIN, height: SNIP_MIN }
  );
}

/**
 * A cue's content as one string, to notice that a caption changed after it was drafted.
 *
 * @param {import('../shared/types.js').Cue} cue The cue.
 * @returns {string} Its start and text.
 */
export const cueVersion = cue => JSON.stringify([cue.start, cue.text]);
/**
 * The cues no draft has covered yet, and those whose text or start changed since
 * (session.processedCueVersions).
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @returns {import('../shared/types.js').Cue[]} In the lesson's order.
 */
export function pendingCues(session) {
  const seen = new Set(session.processedCueIds || []),
    versions = session.processedCueVersions || {};
  return session.cues.filter(
    c => !seen.has(c.id) || (versions[c.id] && versions[c.id] !== cueVersion(c))
  );
}

/**
 * Whether a lesson with notes has nothing waiting to be written: every caption and screenshot is
 * in them or was set aside. A draft would only send what they hold already.
 *
 * @param {import('../shared/types.js').Lesson} [session] The lesson.
 * @returns {boolean} False for a lesson without notes, or whose updates were stopped by canceling
 *   one.
 */
export function notesCurrent(session) {
  if (!session?.result?.sections?.length || session.generationPaused) return false;
  const used = new Set(session.processedFrameIds || []);
  return (
    !pendingCues(session).length &&
    !(session.frames || []).some(f => !used.has(f.id) && !f.excluded)
  );
}

/** The numbers of the real-time trigger (draftDue). */
export const DRAFT_RULES = Object.freeze({
  // Seconds of play time without a new cue.
  quietSeconds: 20,
  // Seconds added to it while audio is being transcribed.
  transcribingSeconds: 30,
  // Waiting screenshots that start a draft on their own.
  frames: 6
});
/**
 * The frame budget: no note request carries more than this many images. DRAFT_RULES.frames is only
 * when a draft starts; this is the ceiling for any request, a flush or a forced draft included.
 * Frames over it stay unprocessed and ride with the next call.
 */
export const FRAME_BUDGET = 8;
/**
 * The real-time trigger. Speech drives it: a draft starts once the new caption text spans `seconds`
 * of speech. Screenshots ride with that draft instead of starting their own, so a chunk never holds
 * a few seconds of speech beside a screen. A screenshot starts a draft only when the lesson has
 * been quiet for `quietSeconds` while it waits (a silent demo still gets notes) or when `frames`
 * screenshots wait (at most 8 per chunk).
 *
 * Quiet is play time (session.playClock, in ms of video: the video played while recording, at its
 * speed; see advancePlayClock) since the lesson last received a new cue (session.lastCueAt) or the
 * first waiting screenshot was taken (capturedAt), whichever is later. Replaying heard speech after
 * a rewind is quiet; a paused video or recording is not. While audio is still being transcribed
 * (`transcribing`) the wait is `transcribingSeconds` longer, then cues decide: transcription runs
 * every few seconds even through silence.
 *
 * With `flush`, at the end of a stretch of the lesson, whatever new text and screenshots are left
 * are drafted. Cues carried over from a chunk that left them out (session.carriedCueIds) ride with
 * the next draft, and start one only when the lesson has been left (session.left: the video ended,
 * the next lecture began, the tab closed or the capture stopped), never on a pause.
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {number} seconds Seconds of new speech that start a draft.
 * @param {object} [options] The state of the recording.
 * @param {boolean} [options.flush=false] Draft whatever is left.
 * @param {number} [options.now] The play clock, ms of video.
 * @param {boolean} [options.transcribing=false] Audio is still being transcribed.
 * @returns {boolean} Whether a draft is due.
 */
export function draftDue(
  session,
  seconds,
  { flush = false, now = session.playClock, transcribing = false } = {}
) {
  const used = new Set(session.processedFrameIds || []),
    carried = new Set(session.carriedCueIds || []);
  const waiting = (session.frames || []).filter(f => !used.has(f.id) && !f.excluded),
    pending = pendingCues(session),
    fresh = pending.filter(c => !carried.has(c.id));
  if (flush)
    return fresh.length > 0 || waiting.length > 0 || (!!session.left && pending.length > 0);
  if (waiting.length >= DRAFT_RULES.frames) return true;
  if (fresh.length) {
    const start = Math.min(...fresh.map(c => Number(c.start) || 0)),
      end = Math.max(...fresh.map(c => Number(c.end ?? c.start) || 0));
    if (end - start >= seconds) return true;
  }
  if (!waiting.length) return false;
  const finite = values => values.map(Number).filter(Number.isFinite),
    taken = finite(waiting.map(f => f.capturedAt));
  const since = Math.max(
    ...finite([session.lastCueAt]),
    ...(taken.length ? [Math.min(...taken)] : [])
  );
  return (
    Number.isFinite(since) &&
    Number.isFinite(Number(now)) &&
    now - since >=
      (DRAFT_RULES.quietSeconds + (transcribing ? DRAFT_RULES.transcribingSeconds : 0)) * 1000
  );
}

/**
 * The Interval trigger (interval.js): one call per `ms` of play time (video time,
 * advancePlayClock), never on a pause. The window opens when evidence first waits
 * (session.intervalFrom, play clock) and is due once `ms` of play time has passed since, so a
 * paused video never counts. With `flush` (the lecture was left, or the rest of an interval is
 * being sent in parts) whatever evidence is left is due, on the same terms as Real-time's flush.
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {number} ms The interval, in milliseconds of video.
 * @param {object} [options] The state of the recording.
 * @param {boolean} [options.flush=false] Send whatever is left.
 * @param {number} [options.now] The play clock, ms of video.
 * @returns {boolean} Whether the interval's call is due.
 */
export function intervalDue(session, ms, { flush = false, now = session.playClock } = {}) {
  if (flush) return draftDue(session, 0, { flush: true, now });
  const used = new Set(session.processedFrameIds || []),
    carried = new Set(session.carriedCueIds || []),
    // A closed window is null, which Number() would read as moment 0.
    from = session.intervalFrom == null ? NaN : Number(session.intervalFrom);
  const waiting =
    (session.frames || []).some(f => !used.has(f.id) && !f.excluded) ||
    pendingCues(session).some(c => !carried.has(c.id));
  return waiting && Number.isFinite(from) && Number.isFinite(Number(now)) && now - from >= ms;
}

/** The range of speeds a browser plays at (Chrome: 1/16× to 16×). */
export const PLAY_RATE = Object.freeze({ min: 0.0625, max: 16 });
/**
 * The player's speed (video.playbackRate, content.js) as the play clock's factor. A missing or
 * unreadable speed counts as 1×; a speed of 0 plays nothing, so it counts nothing. Any other is
 * kept within PLAY_RATE, so the clock stays video time for every speed a player offers.
 *
 * @param {number|string|null|undefined} rate The speed the player reports.
 * @returns {number} The factor.
 */
export function playRate(rate) {
  const value = rate == null || rate === '' ? NaN : Number(rate);
  if (!Number.isFinite(value) || value < 0) return 1;
  if (value === 0) return 0;
  return Math.min(PLAY_RATE.max, Math.max(PLAY_RATE.min, value));
}

/**
 * The lesson's play clock after a tick (engine.js). It counts video time: the time since the
 * previous tick times the player's speed, only while the video plays, so a paused video, a paused
 * recording or the time between recordings never counts, and every rule that reads the clock (the
 * real-time draft's quiet, the Interval and Hybrid windows, the screenshot gap and cap, the
 * transcription fallback) sees as much video per rule at 2× as at 1×. The speed of a tick is the
 * mean of the two readings around it, so a change of speed between them counts half a tick at each.
 * A gap longer than a few ticks (the computer slept) counts as at most 3 s of real time.
 *
 * With `speed: false` the clock counts real time while the video plays instead, for the one rule
 * that must (the protected-player black-screen check, screenSeen).
 *
 * @param {number} clock The clock before the tick, ms.
 * @param {{ wall: number, rate?: number, paused?: boolean }|null|undefined} previous The previous
 *   reading; `wall` is in ms.
 * @param {{ rate?: number, paused?: boolean }} sample The reading now.
 * @param {number} wall Its time, ms, on the same clock as `previous.wall`.
 * @param {object} [options] How to count.
 * @param {boolean} [options.speed=true] Multiply by the player's speed.
 * @returns {number} The new clock, ms.
 */
export function advancePlayClock(clock, previous, sample, wall, { speed = true } = {}) {
  const now = Number(clock) || 0;
  if (!previous || sample.paused || previous.paused) return now;
  const elapsed = Math.max(0, Math.min(wall - previous.wall, 3000));
  if (!speed) return now + elapsed;
  const a = playRate(previous.rate),
    b = playRate(sample.rate);
  return now + elapsed * (a === b ? a : (a + b) / 2);
}

/**
 * Whether a lesson is a recorded lecture (captured by the engine, not an imported document), so a
 * draft for it may be followed by a flush once it has been left (session.left): the cues its last
 * chunk left out get their second pass. Imported documents keep one draft per Update notes now.
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @returns {boolean} True for a video with a recorded position.
 */
export const recordedLecture = session =>
  (!session.sourceKind || session.sourceKind === 'video') && Number.isFinite(session.lastSeconds);

/**
 * What the real-time trigger does for a lesson now (engine.js queueGeneration). `force` is an
 * explicit request (Update notes now, a lesson change) and `flush` the end of a stretch of the
 * lesson (pause, tab closed, the video's end), both for this call. While another chunk of the
 * lesson is waiting or running (`open` is null) nothing is drafted, so a flush or force asked for
 * then is remembered (session.flushPending; the engine keeps it in its own record so an older copy
 * of the lesson can't drop it) and honored once the lesson has no open chunk: whatever new evidence
 * is left is drafted, even if it is shorter than `seconds`. A remembered force is honored as a
 * flush, since the chunk that was running already covered the evidence it had.
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {import('../shared/types.js').Job[]} lessonJobs Its note jobs still in the queue.
 * @param {number} seconds Seconds of new speech that start a draft.
 * @param {object} [options] The request and the recording's state.
 * @param {boolean} [options.force=false] Draft now.
 * @param {boolean} [options.flush=false] Draft whatever is left.
 * @param {number} [options.now] The play clock, ms of video.
 * @param {boolean} [options.transcribing] Audio is still being transcribed.
 * @param {number|null} [options.interval=null] Interval mode's length in ms of video, which swaps
 *   the trigger for intervalDue.
 * @returns {{ open: import('../shared/types.js').Lesson|null, due: boolean, flush: boolean,
 *   flushPending: boolean }} The evidence to draft from, whether to draft now, whether this draft
 *   flushes, and the value session.flushPending should now hold.
 */
export function draftPlan(
  session,
  lessonJobs,
  seconds,
  { force = false, flush = false, now, transcribing, interval = null } = {}
) {
  const open = openEvidence(session, lessonJobs);
  if (!open)
    return {
      open,
      due: false,
      flush: false,
      flushPending: !!session.flushPending || flush || force
    };
  const flushing = flush || !!session.flushPending;
  return {
    open,
    due:
      force ||
      (interval
        ? intervalDue(open, interval, { flush: flushing, now })
        : draftDue(open, seconds, { flush: flushing, now, transcribing })),
    flush: flushing,
    flushPending: false
  };
}

/**
 * The frames a draft sends, at most FRAME_BUDGET: unused, included frames first; the rest wait for
 * the next draft. A forced draft of a lesson with no captions and no new frame sends its latest
 * frames again.
 *
 * @param {import('../shared/types.js').Lesson} open The evidence to draft from (openEvidence).
 * @param {boolean} [force=false] An explicit request.
 * @returns {import('../shared/types.js').Frame[]} The frames.
 */
export function draftFrames(open, force = false) {
  const used = new Set(open.processedFrameIds || []),
    limit = FRAME_BUDGET;
  const fresh = open.frames.filter(f => !used.has(f.id) && !f.excluded).slice(0, limit);
  return !open.cues.length && !fresh.length && force
    ? open.frames.filter(f => !f.excluded).slice(-limit)
    : fresh;
}

/**
 * Marks frames processed without sending them. A frame whose image is missing from local storage
 * can never be sent, so it can never be marked processed by a draft, and draftDue would stay true
 * for it forever, each pass paying for a call without it.
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {string[]} ids The frames to set aside.
 * @returns {string[]} The lesson's new processedFrameIds.
 */
export function skipFrames(session, ids) {
  return [...new Set([...(session.processedFrameIds || []), ...ids])];
}

/**
 * Whether a job waits for the learner and so does not hold up the lecture (openEvidence).
 *
 * @param {import('../shared/types.js').Job & { chunkFailed?: boolean }} job A note job of the
 *   lesson.
 * @returns {boolean} True for a failed chunk, an answer held for review or a blocked rewrite.
 */
const asideJob = job =>
  !!job.chunkFailed ||
  job.state === 'review' ||
  (job.kind === 'rewrite' && job.state === 'blocked');
/**
 * The lesson as the next draft should see it. A chunk that failed on its own (job.chunkFailed:
 * rejected twice, refused, stopped at the output limit or interrupted too often) waits for Retry in
 * Activity, and an answer held for review (state 'review': the notes changed while it was written,
 * a learner's edit say) waits for Review. Neither stops the lecture: its own evidence stays out of
 * newer chunks, so Retry or the merge ('merge-review') can use what it saved. A Hybrid rewrite that
 * failed for any reason waits for Retry the same way: it carries no evidence, so nothing waits on
 * it (its stretch closes, engine.js draftLesson).
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {import('../shared/types.js').Job[]} [lessonJobs=[]] Its note jobs still in the queue.
 * @returns {import('../shared/types.js').Lesson|null} The lesson without those jobs' evidence; null
 *   while any other note job is still waiting or running, since chunks run one at a time.
 */
export function openEvidence(session, lessonJobs = []) {
  if (!lessonJobs.every(asideJob)) return null;
  if (!lessonJobs.length) return session;
  const cues = new Set(lessonJobs.flatMap(j => (j.payload?.input?.cues || []).map(c => c.id))),
    frames = new Set(lessonJobs.flatMap(j => (j.payload?.input?.images || []).map(f => f.id)));
  return {
    ...session,
    cues: session.cues.filter(c => !cues.has(c.id)),
    frames: session.frames.filter(f => !frames.has(f.id))
  };
}

/**
 * Screenshots a lecture that was left will never send: it was left, it has notes, every caption
 * outside a failed or held chunk is drafted, no note job of it is waiting or running and its
 * automatic notes weren't stopped (Cancel), yet a screenshot still waits, for example one taken
 * after its last draft, or one included again after it was left. While the capture engine runs, a
 * left lecture's last pass drafts whatever waits (its flush), so this is what is left when no such
 * pass will come. Each counts as sent and not used, as a screenshot a draft didn't use does
 * (inference.js applyDraft), so it can't keep the notes a draft forever, and no call is made. The
 * learner's own screenshots and snips are in the note anyway (core.js noteScreenshots).
 *
 * @param {import('../shared/types.js').Lesson|null|undefined} session The lesson.
 * @param {import('../shared/types.js').Job[]} [lessonJobs=[]] The lecture's jobs (notes and
 *   transcriptions), a Redraft's left out.
 * @returns {string[]} The ids of those frames.
 */
export function strandedFrames(session, lessonJobs = []) {
  if (!session?.left || !recordedLecture(session) || !session.result || session.generationPaused)
    return [];
  // A vault save or anything else of the lecture's that isn't about its notes doesn't count.
  const notes = lessonJobs.filter(j => NOTE_KINDS.includes(j.kind) || j.kind === 'transcribe');
  if (notes.some(j => j.state === 'queued' || j.state === 'running')) return [];
  const open = openEvidence(
    session,
    notes.filter(j => NOTE_KINDS.includes(j.kind))
  );
  if (!open || pendingCues({ ...open, cues: open.cues || [] }).length) return [];
  const used = new Set(session.processedFrameIds || []);
  return (open.frames || []).filter(f => !f.excluded && !used.has(f.id)).map(f => f.id);
}

/* ------------------------------- Timeline player -------------------------------- */

/**
 * Plays a lecture's saved evidence through the note pipeline, second by second, as the engine does
 * while it records: a caption arrives when it ends and a screenshot when it was taken, the real
 * trigger (draftPlan) decides when a request is due, and each request is built with the mode's own
 * code. It is the one player: the measurement harness (tests/support) plays fixture lectures
 * through it and Redraft (redraft.js) plays a recorded lecture through it, so the two can never
 * drift apart. It imports no mode code, so the harness can hand it another build's.
 *
 * Each step is { kind: 'draft' | 'rewrite' | 'cleanup', input, index (per kind), session, seconds,
 * mode }. The consumer applies the answer to `session` before asking for the next step. The
 * engine's order is kept: Hybrid plans each draft full or lean and may end a stretch in a rewrite;
 * Interval sends one request per interval and, at the end, in parts; with the cleanup pass on every
 * request is lean, Hybrid runs as Real-time, and a lecture that was left gets one cleanup once no
 * draft is due (engine.js draftLesson, endStretch, queueCleanup).
 *
 * @param {{ duration: number, cues: import('../shared/types.js').Cue[], frames:
 *   import('../shared/types.js').Frame[] }} evidence The lecture's cues and frames, in time order;
 *   `duration` in video seconds.
 * @param {object} options The lesson, its settings and the mode code.
 * @param {'realtime'|'hybrid'|'interval'} [options.mode='realtime'] The note mode.
 * @param {import('../shared/types.js').Lesson} options.session The lesson as it is before the first
 *   chunk; the player fills its cues and frames.
 * @param {import('../shared/types.js').Settings} options.settings The engine's settings for the
 *   lesson (noteMode, noteInterval, cleanupPass…).
 * @param {import('../shared/types.js').Settings} [options.buildSettings] What the request is built
 *   with (language, detail…); defaults to `settings`.
 * @param {number} options.seconds Seconds of new speech that start a draft.
 * @param {{ draftPlan: Function, draftFrames: Function }} [options.trigger] The trigger to use.
 * @param {(session: object) => void} [options.prepare] inference.js assignHandles.
 * @param {Function} options.build inference.js inferenceInput.
 * @param {object} [options.hybrid] The Hybrid mode module.
 * @param {object} [options.interval] The Interval mode module.
 * @param {object|null} [options.cleanup=null] The cleanup module.
 * @param {(frame: object) => object} [options.image] Extra fields of an image sent with a request
 *   (the harness adds a stand-in dataUrl; Redraft reads the stored image itself).
 * @param {(cue: object) => object} [options.cueOf] A cue as the lesson holds it.
 * @param {(frame: object, t: number) => object} [options.frameOf] A frame as the lesson holds it;
 *   `t` is the second it arrived.
 * @param {() => import('../shared/types.js').Job[]} [options.jobs] The lesson's note jobs still in
 *   the queue when a draft is decided.
 * @returns {Generator<{ kind: string, input: object, index: number, session: object, seconds:
 *   number, mode: string }>} The requests, in order.
 */
export function* timelineSteps(
  evidence,
  {
    mode = 'realtime',
    session,
    settings,
    buildSettings = settings,
    seconds,
    trigger = { draftPlan, draftFrames },
    prepare,
    build,
    hybrid,
    interval,
    cleanup = null,
    image = () => ({}),
    cueOf = cue => ({ ...cue }),
    frameOf = (frame, t) => ({ id: frame.id, seconds: frame.seconds, capturedAt: t * 1000 }),
    jobs = () => []
  }
) {
  const duration = evidence.duration,
    cleanupMode = !!cleanup?.cleanupLesson(settings, session),
    hybridMode = mode === 'hybrid' && !cleanupMode,
    intervalMode = mode === 'interval';
  let index = 0,
    rewrites = 0;
  // The lecture plays through without a pause, so its play clock (ms) follows the player.
  for (let t = 0; t <= Math.ceil(duration); t++) {
    session.playClock = t * 1000;
    for (const cue of evidence.cues)
      if (cue.end <= t && !session.cues.some(c => c.id === cue.id)) {
        session.cues.push(cueOf(cue));
        session.lastCueAt = t * 1000;
      }
    for (const frame of evidence.frames)
      if (frame.seconds <= t && !session.frames.some(f => f.id === frame.id))
        session.frames.push(frameOf(frame, t));
    session.lastSeconds = t;
    // The video's end flushes what is left; a flush with more than one request's worth of
    // evidence drafts again until nothing is due (engine.js draftLesson).
    const flush = t >= duration;
    // At the end of the video the lecture is left (engine.js tick).
    session.left = flush;
    for (let guard = 0; guard < 80; guard++) {
      if (intervalMode) {
        // engine.js draftLesson: the window opens when evidence first waits.
        const from = interval.windowStart(session, session.playClock);
        if (from != null) session.intervalFrom = from;
      }
      const plan = trigger.draftPlan(session, jobs(), seconds, {
        flush,
        interval: intervalMode ? interval.intervalMs(settings) : null
      });
      if (!plan.due) {
        // No draft is due: a lecture that was left gets its cleanup (engine.js queueCleanup).
        if (cleanupMode) {
          if (!plan.open || !cleanup.cleanupDue(session, settings)) break;
          prepare?.(session);
          const input = cleanup.cleanupInput(session, settings);
          session.cleanupFor = cleanup.evidenceMark(session);
          yield { kind: 'cleanup', input, index: 0, session, seconds: t, mode };
          continue;
        }
        // No draft is due: a Hybrid stretch may end (engine.js endStretch).
        if (!hybridMode || !plan.open || session.hybrid?.from == null) break;
        const due = hybrid.rewriteDue(session, settings, { ended: !!session.left });
        if (due === 'close') session.hybrid = hybrid.closeWindow(session);
        if (due !== 'rewrite') break;
        const input = hybrid.rewriteInput(session, settings);
        session.hybrid = { ...hybrid.windowOf(session), rewriting: session.hybrid.from };
        yield { kind: 'rewrite', input, index: rewrites++, session, seconds: t, mode };
        continue;
      }
      prepare?.(session);
      const part = intervalMode ? interval.intervalPart(plan.open) : null;
      const images = (part ? part.frames : trigger.draftFrames(plan.open)).map(f => ({
        id: f.id,
        ...(f.h ? { h: f.h } : {}),
        seconds: f.seconds,
        ...image(f)
      }));
      // The lecture's preferences, with the note parts its profile turned off (engine settings).
      // A flush and an Interval call send every caption waiting (engine.js draftLesson).
      let input = build(
        plan.open,
        { ...buildSettings, ...(settings.noteParts ? { noteParts: settings.noteParts } : {}) },
        images,
        { ...(part ? { until: part.until } : {}), whole: plan.flush || intervalMode }
      );
      if (intervalMode) {
        // The call closes the window; what one request could not hold is sent next, as a flush
        // (engine.js keeps it in flushKey).
        input = interval.intervalInput(input);
        session.intervalFrom = null;
        session.flushPending = interval.partsLeft(plan.open, input);
      }
      // engine.js draftLesson: with the cleanup pass on, every request is lean.
      if (cleanupMode) input = hybrid.leanInput(input);
      if (hybridMode) {
        // engine.js draftLesson: full, or lean when the stretch's rewrite will pay.
        const now = session.playClock,
          decision = hybrid.planDraft(session, settings, input, { now, left: !!session.left });
        session.hybrid = decision.hybrid;
        input = hybrid.hybridInput(input, decision, now);
      }
      yield { kind: 'draft', input, index: index++, session, seconds: t, mode };
    }
  }
}
