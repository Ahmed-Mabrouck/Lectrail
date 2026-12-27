/**
 * @file Audio transcription as a fallback for missing captions. Captions come first. The tab's
 * audio is kept on this device from the start of recording, in segments, so that a fallback started
 * late still covers the start of the stretch without captions. Only after about 30 s of video
 * without a caption cue does any of it go to OpenAI: automatically with `audio` on, or when the
 * learner presses "Transcribe this lecture". Captions arriving stop it, and audio that was never
 * sent is dropped.
 *
 * Segments are about 30 s long and cut at a pause in the speech, so a word is rarely cut in two.
 * Consecutive cuts overlap by 1 s; the words repeated across the overlap are dropped when the text
 * is applied, so no word is kept twice.
 *
 * This module holds no browser globals: the offscreen document's engine.js gives it a recorder
 * (MediaRecorder) and the level of the tab audio, and tests drive it with stubs.
 * tests/unit/transcription.test.js checks it.
 */

import { t } from '../shared/i18n.js';

/** The numbers of the fallback; each is explained beside its field. */
export const TRANSCRIBE_RULES = Object.freeze({
  // Play time (session.playClock, ms of video at any speed) without a caption cue before the
  // fallback is due. Segment lengths below are real time: audio is sent and billed by its length.
  fallbackMs: 30000,
  // A segment is cut at the first pause once it holds `earliest` seconds of audio, or at
  // `latest` seconds whatever is heard. The next segment starts at the cut and the one before
  // records `overlap` seconds more, so a word cut at a forced cut is heard whole in one of them.
  earliest: 28,
  latest: 34,
  overlap: 1,
  // A pause: the level stays quiet for `pauseMs`. Quiet is under `quietShare` of the loudest
  // level of the last `loudMs`, or under `quietFloor` (RMS, 0–1), so it follows the speaker.
  pauseMs: 300,
  quietShare: 0.2,
  quietFloor: 0.002,
  loudMs: 10000,
  // A segment whose loudest level stays under this has no speech in it: it is not sent.
  silence: 0.001,
  // Audio shorter than this (seconds) is not sent.
  shortest: 0.5,
  // A caption cue holds the recorder back until its end (at most this many seconds ahead).
  captionHold: 10,
  // Arriving captions cover the segment being recorded when they start within this many seconds
  // of it; otherwise that segment is the end of the stretch without captions and is sent.
  captionCover: 2,
  // A replay behind the furthest point reached by more than this is a replay (seconds).
  replay: 2,
  // Transcribed text is spread over its segment as cues of about this many seconds.
  cueSeconds: 6,
  // Words compared across an overlap.
  overlapWords: 8
});

/** The panel's words (workbench.js) and the engine's status lines. */
export const TRANSCRIBE_TEXT = Object.freeze({
  active: t('Transcribing audio'),
  activeTitle: t(
    'No captions arrived for 30 seconds of video, so this lesson’s audio goes to OpenAI for transcription, from where the captions stopped. It stops when captions arrive.'
  ),
  offer: t(
    'No captions for 30 seconds. Transcribe this lecture sends its audio to OpenAI; your Preferences stay as they are.'
  ),
  offerTitle: t(
    'Sends this lecture’s audio to OpenAI for transcription, from where the captions stopped. Only this lecture: your Preferences stay as they are.'
  ),
  automatic: t('No captions for 30 seconds. Transcribing the audio with your OpenAI key.'),
  button: t(
    'Transcribing this lecture’s audio with your OpenAI key, from where the captions stopped.'
  ),
  stopped: t('Captions arrived. Audio transcription stopped.'),
  needsKey: t(
    'Transcription needs an OpenAI key, even when Claude writes your notes. Add one in Preferences under AI notes. Captions, screenshots and your notes continue.'
  ),
  afterResume: t(
    'This lecture will be transcribed after you pause and resume recording: its audio is captured from then on.'
  ),
  notesOff: t('Note mode is Off, so nothing is transcribed. Choose Real-time in Preferences.'),
  failed: t('Audio transcription stopped: the tab audio could not be recorded.')
});

/**
 * Cues made from transcribed audio carry this source. It starts with "transcribed"
 * (capture-report.js) and says the times are approximate: the service returns text without times.
 */
// English only: stored on each cue and matched by “transcribed”
export const TRANSCRIBED_SOURCE = 'transcribed tab audio (approximate time)';
/**
 * Whether a cue was made from transcribed audio.
 *
 * @param {import('../shared/types.js').Cue|null|undefined} cue The cue.
 * @returns {boolean} True when its source starts with “transcribed”.
 */
export const transcribed = cue => /^transcribed/.test(cue?.source || '');

/**
 * Whether the fallback is due: the play clock (ms, paused time never counts) has run fallbackMs
 * past the last caption cue, or the video ended in a lecture that showed no caption at all, so a
 * lecture shorter than fallbackMs does not lose its words.
 *
 * @param {object} [state] The lecture so far.
 * @param {number} [state.captionAt=0] Play clock at the last caption cue, or where the recording
 *   began.
 * @param {number} [state.clock=0] Play clock now, ms of video.
 * @param {boolean} [state.ended=false] The video has ended.
 * @param {boolean} [state.captioned=true] The lecture showed at least one caption.
 * @returns {boolean} True when audio should be transcribed.
 */
export function fallbackDue({ captionAt = 0, clock = 0, ended = false, captioned = true } = {}) {
  return clock - captionAt >= TRANSCRIBE_RULES.fallbackMs || (ended && !captioned);
}

/**
 * The caption cues (not transcribed ones) that hold a video position, for a replay: cues already
 * collected are not handed over again (content.js), so they speak for the replayed stretch.
 *
 * @param {import('../shared/types.js').Cue[]} [cues=[]] The lesson's cues.
 * @param {number} seconds Video seconds.
 * @returns {import('../shared/types.js').Cue[]} Those within 1 s of the position.
 */
export const captionsAt = (cues = [], seconds) =>
  cues.filter(c => !transcribed(c) && c.start - 1 <= seconds && c.end + 1 >= seconds);

/* --------------------------------- Pauses --------------------------------- */

/**
 * An empty record of the tab audio's level: the recent readings (RMS, about every 100 ms) and since
 * when it has been quiet.
 *
 * @returns {{ readings: { wall: number, rms: number }[], quietSince: number|null }} No readings
 *   yet.
 */
export const hearing = () => ({ readings: [], quietSince: null });
/**
 * Adds one level reading.
 *
 * @param {ReturnType<typeof hearing>} heard The record so far.
 * @param {number} rms The level, 0–1.
 * @param {number} wall Its time, ms.
 * @param {typeof TRANSCRIBE_RULES} [rules=TRANSCRIBE_RULES] The pause rules.
 * @returns {ReturnType<typeof hearing>} A new record.
 */
export function hear(heard, rms, wall, rules = TRANSCRIBE_RULES) {
  const readings = [...heard.readings.filter(r => wall - r.wall < rules.loudMs), { wall, rms }],
    loud = Math.max(...readings.map(r => r.rms)),
    quiet = rms < Math.max(rules.quietFloor, rules.quietShare * loud);
  return { readings, quietSince: quiet ? (heard.quietSince ?? wall) : null };
}
/**
 * Whether to cut the segment being recorded.
 *
 * @param {number} audioMs Audio the segment holds so far, ms of real time.
 * @param {ReturnType<typeof hearing>} heard The level record.
 * @param {number} wall Now, ms.
 * @param {typeof TRANSCRIBE_RULES} [rules=TRANSCRIBE_RULES] The segment rules.
 * @returns {'pause'|'limit'|null} 'pause' at a pause once it holds `earliest` seconds, 'limit' at
 *   `latest` seconds, or null.
 */
export function cutDue(audioMs, heard, wall, rules = TRANSCRIBE_RULES) {
  if (audioMs >= rules.latest * 1000) return 'limit';
  if (
    audioMs >= rules.earliest * 1000 &&
    heard.quietSince !== null &&
    wall - heard.quietSince >= rules.pauseMs
  )
    return 'pause';
  return null;
}

/* -------------------------------- Overlaps -------------------------------- */

/**
 * A word as overlaps compare it: lower case, letters and digits only.
 *
 * @param {string} word The word.
 * @returns {string} '' for punctuation alone.
 */
const key = word =>
  word
    .toLowerCase()
    .normalize('NFKC')
    .replace(/[^\p{L}\p{N}]+/gu, '');
/**
 * A text's words, without the ones that are only punctuation.
 *
 * @param {string} text The text.
 * @returns {string[]} The words as written.
 */
const tokens = text =>
  String(text || '')
    .split(/\s+/)
    .filter(word => key(word));

/**
 * How many words at the start of `next` repeat the end of `prev`, compared without case or
 * punctuation. Across a forced cut the next recording can begin mid-word: its first word may be the
 * end of one `prev` holds whole (`fragment`), when at least one more word confirms it. The previous
 * recording can end mid-word: its last word may be the start of one `next` holds whole (`cut`), and
 * that whole word is kept.
 *
 * @param {string[]} prev The words of the earlier text.
 * @param {string[]} next The words of the later text.
 * @param {number} [max] The most words compared.
 * @returns {{ length: number, fragment: boolean, cut: boolean }} The overlap; length 0 when there
 *   is none.
 */
export function overlapLength(prev, next, max = TRANSCRIBE_RULES.overlapWords) {
  const a = prev.map(key),
    b = next.map(key);
  for (let k = Math.min(max, a.length, b.length); k > 0; k--) {
    const tail = a.slice(-k);
    let fragment = false,
      cut = false,
      same = true;
    for (let i = 0; i < k && same; i++) {
      if (tail[i] === b[i]) continue;
      if (i === 0 && k > 1 && b[0].length >= 3 && tail[0].endsWith(b[0])) fragment = true;
      else if (i === k - 1 && tail[i].length >= 2 && b[i].startsWith(tail[i])) cut = true;
      else same = false;
    }
    if (same) return { length: k, fragment, cut };
  }
  return { length: 0, fragment: false, cut: false };
}
/**
 * `next` without the words at its start that repeat the end of `prev`.
 *
 * @param {string} prev The earlier text.
 * @param {string} next The later text.
 * @param {number} [max] The most words compared.
 * @returns {string} The rest of `next`, words joined by one space.
 */
export function dropOverlap(prev, next, max) {
  const words = tokens(next),
    { length, cut } = overlapLength(tokens(prev), words, max);
  return words.slice(cut ? length - 1 : length).join(' ');
}
/**
 * `text` without the words at its end that `next`, applied first, already starts with.
 *
 * @param {string} text The earlier text.
 * @param {string} next The later text.
 * @param {number} [max] The most words compared.
 * @returns {string} The rest of `text`, words joined by one space.
 */
export function dropRepeatedTail(text, next, max) {
  const words = tokens(text),
    { length, fragment } = overlapLength(words, tokens(next), max);
  return words.slice(0, words.length - (fragment ? length - 1 : length)).join(' ');
}

/* ------------------------------ Text to cues ------------------------------ */

/**
 * A segment's text spread over its play time as pieces of about `seconds`, ending at a sentence end
 * where one is near. The service gives no word times, so each piece's time is proportional to where
 * its text falls in the segment: approximate, as the cue source says.
 *
 * @param {string} text The transcribed text.
 * @param {number} start The segment's start, video seconds.
 * @param {number} end Its end, video seconds.
 * @param {number} [seconds] The length aimed at for each piece.
 * @returns {{ start: number, end: number, text: string }[]} The pieces, in order; none without
 *   words or finite times.
 */
export function spreadText(text, start, end, seconds = TRANSCRIBE_RULES.cueSeconds) {
  const words = tokens(text);
  if (!words.length || !Number.isFinite(start) || !Number.isFinite(end)) return [];
  const span = Math.max(0, end - start),
    total = words.reduce((n, w) => n + w.length + 1, 0),
    target = total / Math.max(1, Math.round(span / seconds)),
    pieces = [];
  let piece = [],
    size = 0,
    offset = 0;
  const close = () => {
    const from = offset;
    offset += size;
    pieces.push({
      start: start + (span * from) / total,
      end: start + (span * offset) / total,
      text: piece.join(' ')
    });
    piece = [];
    size = 0;
  };
  for (const word of words) {
    piece.push(word);
    size += word.length + 1;
    if ((size >= target * 0.6 && /[.!?…。！？]["')\]]*$/u.test(word)) || size >= target * 1.5)
      close();
  }
  if (piece.length) close();
  return pieces.map(p => ({ ...p, start: round(p.start), end: round(p.end) }));
}
/**
 * A time rounded to hundredths.
 *
 * @param {number} n Seconds.
 * @returns {number} The rounded value.
 */
const round = n => Math.round(n * 100) / 100;

/**
 * The cues one transcribed segment adds to its lesson: its text without the words its overlaps
 * repeat (with the segment before it, or the caption before the stretch, and with the segment after
 * it if that one was applied first), spread over its play time. Ids follow the segment, so applying
 * the same answer again changes nothing.
 *
 * @param {import('../shared/types.js').Cue[]} cues The lesson's cues now.
 * @param {object} payload The job's payload: `segment`, `start`, `end`, `prev` and `next`.
 * @param {string} text The service's answer.
 * @param {string} jobId Used for the ids when the payload names no segment.
 * @returns {import('../shared/types.js').Cue[]} The new cues.
 */
export function transcriptCues(cues, payload, text, jobId) {
  const id = payload?.segment || jobId,
    applied = segment =>
      cues
        .filter(c => c.id.startsWith(`audio-${segment}-`))
        .map(c => c.text)
        .join(' ');
  let words = text;
  const before = payload?.prev?.text || (payload?.prev?.segment && applied(payload.prev.segment));
  if (before) words = dropOverlap(before, words);
  const after = payload?.next && applied(payload.next);
  if (after) words = dropRepeatedTail(words, after);
  return spreadText(words, payload?.start, payload?.end).map((piece, i) => ({
    id: `audio-${id}-${i + 1}`,
    ...piece,
    source: TRANSCRIBED_SOURCE
  }));
}

/**
 * The share of [start, end] that cues already cover. A segment the lesson already holds in
 * transcribed text (a rewind replays it) is not sent again.
 *
 * @param {import('../shared/types.js').Cue[]} cues The cues to count.
 * @param {number} start Video seconds.
 * @param {number} end Video seconds.
 * @returns {number} 0 to 1; 1 for an empty range.
 */
export function coverage(cues, start, end) {
  if (!(end > start)) return 1;
  const spans = cues
    .map(c => [Math.max(start, c.start), Math.min(end, c.end)])
    .filter(([a, b]) => b > a)
    .sort((x, y) => x[0] - y[0]);
  let covered = 0,
    reach = start;
  for (const [a, b] of spans) {
    if (b <= reach) continue;
    covered += b - Math.max(a, reach);
    reach = b;
  }
  return covered / (end - start);
}

/* ------------------------------- Transcriber ------------------------------ */

/**
 * The last words of a text.
 *
 * @param {string} text The text.
 * @param {number} n How many.
 * @returns {string} Them, joined by one space.
 */
const lastWords = (text, n) => tokens(text).slice(-n).join(' ');

/**
 * The fallback for one lesson while the engine records it. The engine calls `tick` once a second
 * with the sample and `level` about every 100 ms with the tab audio's level (null when it cannot be
 * read), `start('button')` for the button, `stop` when recording pauses and `end` when the lesson
 * is left. Every call runs in order.
 *
 * `record()` starts a recorder of the tab audio: { pause(), resume(), stop(): Promise<Blob> }.
 * `send(segment)` uploads one: { id, sessionId, start, end (video seconds), audioSeconds, blob,
 * prev: { segment } | { text } | null, next }. `started`, `stopped` and `changed` report the
 * fallback starting, captions stopping it, and the panel's state changing.
 */
export class Transcriber {
  /**
   * @param {object} options The lesson and the engine's callbacks.
   * @param {string} options.sessionId The lesson's id.
   * @param {() => { pause(): void, resume(): void, stop(): Promise<Blob> }} options.record Starts a
   *   recorder.
   * @param {(segment: object) => unknown} options.send Uploads a segment.
   * @param {(info: object) => void} [options.started] The fallback started.
   * @param {(info: { seconds: number }) => void} [options.stopped] Captions stopped it.
   * @param {(state: object) => void} [options.changed] The panel's state changed.
   * @param {(error: Error) => void} [options.failed] A recorder could not start.
   * @param {number} [options.clock=0] Play clock now, ms of video.
   * @param {number} [options.captionAt] Play clock where the stretch without captions starts: a
   *   recording resumed after a crash or restart carries on with the stretch it was in (resume.js
   *   resumedCaptionAt).
   * @param {typeof TRANSCRIBE_RULES} [options.rules] The fallback's numbers.
   * @param {string} [options.id] Prefix of the segment ids.
   */
  constructor({
    sessionId,
    record,
    send,
    started = () => {},
    stopped = () => {},
    changed = () => {},
    failed = () => {},
    clock = 0,
    // Where the stretch without captions starts (play clock): a recording resumed after a crash
    // or restart carries on with the stretch it was in (resume.js resumedCaptionAt).
    captionAt = clock,
    rules = TRANSCRIBE_RULES,
    id = Math.random().toString(36).slice(2, 10)
  }) {
    Object.assign(this, { sessionId, record, send, started, stopped, changed, failed, rules, id });
    // The recording begins without a caption: the stretch starts here.
    this.captionAt = captionAt;
    this.held = [];
    this.current = null;
    this.closing = null;
    this.active = false;
    this.trigger = null;
    this.due = false;
    this.offer = false;
    this.broken = false;
    // Whether audio may be recorded now (note mode on, an OpenAI key, tab audio).
    this.enabled = false;
    this.resumeAt = null;
    this.captionTail = '';
    this.heard = hearing();
    this.base = null;
    this.furthest = -Infinity;
    this.count = 0;
    this.queue = Promise.resolve();
    this.shown = '';
  }
  /**
   * What the panel shows.
   *
   * @returns {{ sessionId: string, due: boolean, offer: boolean, active: boolean, trigger:
   *   string|null }} The fallback's state.
   */
  get state() {
    return {
      sessionId: this.sessionId,
      due: this.due,
      offer: this.offer,
      active: this.active,
      trigger: this.trigger
    };
  }
  /**
   * Whether audio is kept locally for this lesson (a button press can still send it).
   *
   * @returns {boolean} True while any audio is held or being recorded.
   */
  get holding() {
    return !!(this.held.length || this.current || this.closing);
  }
  /**
   * Runs tasks one after another; a failed one does not stop the next.
   *
   * @param {() => unknown} task The work.
   * @returns {Promise<unknown>} The task's own result.
   */
  #run(task) {
    const next = this.queue.then(task);
    this.queue = next.catch(() => {});
    return next;
  }
  /**
   * Takes the engine's once-a-second reading.
   *
   * @param {object} sample `wall` (ms), `clock` (play clock, ms), `seconds`, `rate`, `paused`,
   *   `seek`, `before` (the position before a seek), `arrived` (new caption cues), `cues` (the
   *   lesson's), `ended`, `captioned`, `notesOn`, `possible` (an OpenAI key and tab audio) and
   *   `allowed` ('audio', 'button' or false).
   * @returns {Promise<void>} Resolves once handled.
   */
  tick(sample) {
    return this.#run(() => this.#tick(sample));
  }
  /**
   * Takes one level reading of the tab audio.
   *
   * @param {number|null} rms The level, 0–1; null when it cannot be read.
   * @param {number} wall Its time, ms.
   * @returns {Promise<void>} Resolves once handled.
   */
  level(rms, wall) {
    return this.#run(() => this.#level(rms, wall));
  }
  /**
   * Starts the fallback: what is held is sent.
   *
   * @param {string} [trigger='button'] 'button' or 'automatic'.
   * @returns {Promise<void>} Resolves once handled.
   */
  start(trigger = 'button') {
    return this.#run(() => this.#activate(trigger));
  }
  /**
   * Recording paused: the audio so far is closed. It is sent if the fallback runs, else kept for
   * the button until the lesson is left.
   *
   * @param {object} [at] Where recording stopped.
   * @param {number} [at.wall] Time, ms.
   * @param {number} [at.seconds] Video seconds.
   * @returns {Promise<void>} Resolves once handled.
   */
  stop({ wall, seconds } = {}) {
    return this.#run(async () => {
      await this.#closeAll(wall, seconds);
      this.#publish();
    });
  }
  /**
   * The lesson is left: what was never sent is dropped.
   *
   * @param {object} [at] Where it was left.
   * @param {number} [at.wall] Time, ms.
   * @param {number} [at.seconds] Video seconds.
   * @returns {Promise<void>} Resolves once handled.
   */
  end({ wall, seconds } = {}) {
    return this.#run(async () => {
      await this.#closeAll(wall, seconds);
      this.held = [];
      this.due = this.offer = false;
      this.#publish();
    });
  }

  /**
   * The work of `tick`.
   *
   * @param {object} t The sample.
   * @returns {Promise<void>}
   */
  async #tick(t) {
    const before = this.base;
    this.base = { seconds: t.seconds, wall: t.wall, rate: t.rate || 1, paused: !!t.paused };
    if (t.seek) {
      // The audio before the jump is kept up to where it was; a new segment starts after it.
      await this.#closeAll(t.wall, t.before ?? before?.seconds ?? t.seconds);
      this.resumeAt = null;
    }
    const replaying = t.seconds < this.furthest - this.rules.replay;
    this.furthest = Math.max(this.furthest, t.seconds);
    const captions = t.arrived?.length ? t.arrived : replaying ? captionsAt(t.cues, t.seconds) : [];
    if (captions.length) await this.#captions(captions, t);
    this.enabled = !!(t.notesOn && t.possible) && !this.broken;
    if (!this.enabled) await this.#drop(t.wall);
    this.due = fallbackDue({
      captionAt: this.captionAt,
      clock: t.clock,
      ended: t.ended,
      captioned: t.captioned
    });
    if (this.due && !this.active && t.notesOn && t.possible && t.allowed && !this.broken)
      await this.#activate(t.allowed === 'button' ? 'button' : 'automatic');
    this.offer = this.due && !!t.notesOn && !this.active && !this.broken;
    // A video stopped at its end closes its audio, so the last words reach the notes now.
    if (t.ended && t.paused) await this.#closeAll(t.wall, t.seconds);
    if (this.enabled) {
      if (t.paused) {
        this.#pause(t.wall);
        if (this.closing) await this.#finishClosing(t.wall);
      } else await this.#step(t.wall);
    }
    this.#publish();
  }

  /**
   * The work of `level`: notes the level on the segments recording, and cuts when due.
   *
   * @param {number|null} rms The level.
   * @param {number} wall Its time, ms.
   * @returns {Promise<void>}
   */
  async #level(rms, wall) {
    if (!this.base || this.base.paused || !this.enabled) return;
    if (Number.isFinite(rms)) {
      this.heard = hear(this.heard, rms, wall, this.rules);
      for (const seg of [this.current, this.closing?.seg])
        if (seg && seg.since !== null) {
          seg.peak = Math.max(seg.peak, rms);
          seg.heard += Math.min(1000, wall - Math.max(seg.since, seg.lastHeard ?? -Infinity));
          seg.lastHeard = wall;
        }
    }
    if (this.current || this.closing || this.resumeAt !== null) await this.#step(wall);
  }

  /**
   * The video position at `wall`, from the last tick.
   *
   * @param {number} [wall] Time, ms.
   * @returns {number} Video seconds; 0 before the first tick.
   */
  #position(wall = this.base?.wall) {
    const b = this.base;
    if (!b) return 0;
    return b.paused ? b.seconds : b.seconds + (Math.max(0, wall - b.wall) / 1000) * b.rate;
  }

  /**
   * Starts, cuts or ends recordings as the audio plays.
   *
   * @param {number} wall Now, ms.
   * @returns {Promise<void>}
   */
  async #step(wall) {
    if (this.closing && wall >= this.closing.until) await this.#finishClosing(wall);
    if (!this.current) {
      if (this.resumeAt !== null && this.#position(wall) < this.resumeAt) return;
      this.resumeAt = null;
      this.current = this.#open(wall, this.captionTail ? { text: this.captionTail } : null);
      this.captionTail = '';
      return;
    }
    if (this.current.since === null) {
      this.current.recorder.resume();
      this.current.since = wall;
    }
    if (!cutDue(audioMs(this.current, wall), this.heard, wall, this.rules)) return;
    if (this.closing) await this.#finishClosing(wall);
    const next = this.#open(wall, { segment: this.current.id });
    if (!next) return this.#closeAll(wall);
    this.current.next = next.id;
    this.closing = { seg: this.current, until: wall + this.rules.overlap * 1000 };
    this.current = next;
  }

  /**
   * Starts recording a segment.
   *
   * @param {number} wall Now, ms.
   * @param {{ segment: string }|{ text: string }|null} prev What its start overlaps: a segment or
   *   caption text.
   * @returns {object|null} The segment, or null when no recorder could start.
   */
  #open(wall, prev) {
    let recorder;
    try {
      recorder = this.record();
    } catch (error) {
      // A recorder that cannot start once will not start next second either: say so once.
      this.broken = true;
      this.enabled = false;
      this.failed(error);
      return null;
    }
    return {
      id: `${this.id}.${++this.count}`,
      sessionId: this.sessionId,
      start: this.#position(wall),
      end: null,
      prev,
      next: null,
      recorder,
      audio: 0,
      since: wall,
      peak: 0,
      heard: 0,
      fate: null
    };
  }

  /**
   * Pauses the recorder of the current segment while the video is paused.
   *
   * @param {number} wall Now, ms.
   */
  #pause(wall) {
    const seg = this.current;
    if (!seg || seg.since === null) return;
    seg.audio += Math.max(0, wall - seg.since);
    seg.since = null;
    seg.recorder.pause();
  }

  /**
   * Ends the segment that was recording its overlap.
   *
   * @param {number} wall Now, ms.
   * @returns {Promise<void>}
   */
  async #finishClosing(wall) {
    const { seg } = this.closing;
    this.closing = null;
    await this.#finish(seg, wall, this.#position(wall));
  }

  /**
   * Ends a segment's recording, then sends it (the fallback runs), keeps it (it may still be asked
   * for) or drops it (silent, too short, covered by captions, or the lesson was left).
   *
   * @param {object|null} seg The segment.
   * @param {number} wall Now, ms.
   * @param {number} end Where it ends, video seconds.
   * @returns {Promise<void>}
   */
  async #finish(seg, wall, end) {
    if (!seg) return;
    if (seg.since !== null) seg.audio += Math.max(0, (wall ?? seg.since) - seg.since);
    seg.since = null;
    seg.end = Math.max(seg.start, Number.isFinite(end) ? end : seg.start);
    const blob = await Promise.resolve()
      .then(() => seg.recorder.stop())
      .catch(() => null);
    const audioSeconds = seg.audio / 1000,
      silent = seg.heard >= 0.8 * seg.audio && seg.peak < this.rules.silence;
    let fate = seg.fate ?? (this.active ? 'send' : 'hold');
    if (!blob?.size || audioSeconds < this.rules.shortest || silent) fate = 'drop';
    const done = {
      id: seg.id,
      sessionId: seg.sessionId,
      start: seg.start,
      end: seg.end,
      audioSeconds,
      blob,
      prev: seg.prev,
      next: seg.next
    };
    if (fate === 'send') await this.send(done);
    else if (fate === 'hold') this.held.push(done);
  }

  /**
   * Ends every segment being recorded.
   *
   * @param {number} [wall] Now, ms.
   * @param {number} [seconds] Where they end, video seconds; worked out from `wall` when missing.
   * @returns {Promise<void>}
   */
  async #closeAll(wall = this.base?.wall, seconds) {
    const at = Number.isFinite(seconds) ? seconds : this.#position(wall);
    if (this.closing) {
      const { seg } = this.closing;
      this.closing = null;
      await this.#finish(seg, wall, at);
    }
    if (this.current) {
      const seg = this.current;
      this.current = null;
      await this.#finish(seg, wall, at);
    }
  }

  /**
   * Captions arrived (or a replay reached captions already held): the stretch without captions
   * ends. While the fallback ran, the audio before them is sent unless they cover it; otherwise it
   * is dropped with everything kept. Recording resumes near the end of the last caption.
   *
   * @param {import('../shared/types.js').Cue[]} captions The captions.
   * @param {object} t The sample.
   * @returns {Promise<void>}
   */
  async #captions(captions, t) {
    this.captionAt = t.clock;
    const starts = Math.min(...captions.map(c => Number(c.start) || 0)),
      ends = Math.max(...captions.map(c => Number(c.end) || 0)),
      wasActive = this.active;
    if (wasActive) {
      this.active = false;
      this.stopped({ seconds: t.seconds });
    }
    for (const seg of [this.closing?.seg, this.current])
      if (seg)
        seg.fate =
          wasActive && starts > seg.start + this.rules.captionCover && seg.fate !== 'drop'
            ? 'send'
            : 'drop';
    await this.#closeAll(t.wall, t.seconds);
    this.held = [];
    this.resumeAt = Math.min(ends, t.seconds + this.rules.captionHold) - this.rules.overlap;
    this.captionTail = lastWords(
      [...captions]
        .sort((a, b) => a.start - b.start)
        .map(c => c.text)
        .join(' '),
      this.rules.overlapWords * 2
    );
  }

  /**
   * No transcription is possible (note mode Off, no OpenAI key or no tab audio): nothing is kept.
   *
   * @param {number} wall Now, ms.
   * @returns {Promise<void>}
   */
  async #drop(wall) {
    for (const seg of [this.closing?.seg, this.current]) if (seg) seg.fate = 'drop';
    await this.#closeAll(wall);
    this.held = [];
    if (this.active) this.active = false;
  }

  /**
   * The fallback starts: everything kept since the stretch began is sent, oldest first.
   *
   * @param {string} trigger 'button' or 'automatic'.
   * @returns {Promise<void>}
   */
  async #activate(trigger) {
    if (this.active || this.broken) return;
    this.active = true;
    this.trigger = trigger;
    this.offer = false;
    const from =
      this.held[0]?.start ?? this.closing?.seg.start ?? this.current?.start ?? this.base?.seconds;
    this.started({ trigger, wall: this.base?.wall, seconds: this.base?.seconds, from });
    for (const seg of this.held.splice(0)) await this.send(seg);
    this.#publish();
  }

  /** Reports the panel's state when it changed. */
  #publish() {
    const shown = JSON.stringify(this.state);
    if (shown === this.shown) return;
    this.shown = shown;
    this.changed(this.state);
  }
}
/**
 * The audio a segment holds, pauses left out.
 *
 * @param {{ audio: number, since: number|null }} seg The segment.
 * @param {number} wall Now, ms.
 * @returns {number} Milliseconds.
 */
const audioMs = (seg, wall) => seg.audio + (seg.since !== null ? Math.max(0, wall - seg.since) : 0);
