/**
 * @file The page script that samples the player. A classic content script, loaded after adapters.js
 * in every frame of a lesson tab. It collects captions while the engine records, answers
 * `__lectrailSample` with the player's state and the course and lecture, and seeks the player to
 * the time a note link names.
 *
 * Two rules: a caption cue is never handed over before playback has reached its start, and
 * Lectrail seeks only for a note link, once per address. A second injection into the same frame
 * does nothing.
 */
(() => {
  if (globalThis.__lectrailCollector) return;
  // adapters.js runs first in every injection and reads the page for each platform.
  const { adapterFor } = globalThis.__lectrailAdapters;
  globalThis.__lectrailCollector = true;
  // The frame's platform; a document keeps its hostname.
  const adapter = adapterFor(location.hostname);
  /**
   * The displayed picture inside a `<video>` element. `object-fit` (contain by default) letterboxes
   * the video inside a box of another shape, and the black bars are not part of the lecture.
   *
   * @param {HTMLVideoElement} video The player.
   * @returns {{ x: number, y: number, width: number, height: number }} CSS pixels in the viewport;
   *   the element's content box when the position can't be read.
   */
  function pictureRect(video) {
    const r = video.getBoundingClientRect(),
      style = getComputedStyle(video),
      px = name => parseFloat(style[name]) || 0,
      box = {
        x: r.x + px('borderLeftWidth') + px('paddingLeft'),
        y: r.y + px('borderTopWidth') + px('paddingTop'),
        width:
          r.width -
          px('borderLeftWidth') -
          px('paddingLeft') -
          px('borderRightWidth') -
          px('paddingRight'),
        height:
          r.height -
          px('borderTopWidth') -
          px('paddingTop') -
          px('borderBottomWidth') -
          px('paddingBottom')
      },
      vw = video.videoWidth,
      vh = video.videoHeight,
      fit = style.objectFit || 'contain';
    if (!vw || !vh || box.width <= 0 || box.height <= 0 || fit === 'fill' || fit === 'cover')
      return box;
    let scale = Math.min(box.width / vw, box.height / vh);
    if (fit === 'none') scale = 1;
    if (fit === 'scale-down') scale = Math.min(1, scale);
    const width = vw * scale,
      height = vh * scale,
      parts = (style.objectPosition || '50% 50%').trim().split(/\s+/),
      // Computed object-position is two lengths or percentages; anything else (calc(), a
      // keyword with an offset) is unreadable here and gives NaN.
      place = (value = '50%', free) =>
        /^-?[\d.]+%$/.test(value)
          ? (free * parseFloat(value)) / 100
          : /^-?[\d.]+px$/.test(value)
            ? parseFloat(value)
            : value === 'left' || value === 'top'
              ? 0
              : value === 'right' || value === 'bottom'
                ? free
                : value === 'center'
                  ? free / 2
                  : NaN;
    const x = parts.length <= 2 ? box.x + place(parts[0], box.width - width) : NaN,
      y = parts.length <= 2 ? box.y + place(parts[1], box.height - height) : NaN;
    // A position this can't read falls back to the element's box.
    if (![x, y, width, height].every(Number.isFinite)) return box;
    // Only the part inside the element's box is visible.
    const left = Math.max(box.x, x),
      top = Math.max(box.y, y),
      right = Math.min(box.x + box.width, x + width),
      bottom = Math.min(box.y + box.height, y + height);
    return { x: left, y: top, width: right - left, height: bottom - top };
  }
  // Captions. While Lectrail records (the engine's samples name the recording),
  // every cue of one text track is read with its exact times. A cue is handed over once playback
  // has reached its start: the furthest position this recording reached counts, so a forward seek
  // or a lecture resumed part-way hands over everything before it, but never a cue ahead of it,
  // since drafts start on new caption text (live.js draftDue). Caption text on screen is the
  // fallback while no track has cues.
  const CAPTION_KINDS = ['captions', 'subtitles'];
  // Samples come every second while recording; a recording that stopped asking stops collecting,
  // so nothing piles up that no one takes.
  const IDLE_MS = 10000;
  /**
   * Text in a comparable form: no accents, lower case, words of letters and digits only.
   *
   * @param {string} value Any text.
   * @returns {string}
   */
  const fold = value =>
    String(value || '')
      .normalize('NFD')
      .replace(/\p{M}/gu, '')
      .toLowerCase()
      .replace(/[^\p{L}\p{N}]+/gu, ' ')
      .trim();
  // A track's language by its code ("en-GB"), its label ("English [CC]"), or the language's name
  // in English or in itself ("English", "Français"): the note language is a name people type.
  // Asked several times a second, so each answer is remembered.
  const matched = new Map();
  /**
   * Whether a track is in the wanted language. Asked several times a second, so each answer is
   * remembered.
   *
   * @param {TextTrack} track A caption or subtitle track.
   * @param {string} wanted A language name or code.
   * @returns {boolean}
   */
  function matchesLanguage(track, wanted) {
    const key = [wanted, track.language, track.label].join('\n');
    if (!matched.has(key)) matched.set(key, languageMatch(track, wanted));
    return matched.get(key);
  }
  /**
   * Compares a track's language by its code ("en-GB"), its label ("English [CC]"), or the
   * language's name in English or in itself ("English", "Français"), since the note language is a
   * name people type.
   *
   * @param {TextTrack} track A caption or subtitle track.
   * @param {string} wanted A language name or code.
   * @returns {boolean}
   */
  function languageMatch(track, wanted) {
    const want = fold(wanted);
    if (!want) return false;
    if ((' ' + fold(track.label) + ' ').includes(' ' + want + ' ')) return true;
    const code = String(track.language || '').trim(),
      base = code.split(/[-_]/)[0].toLowerCase();
    if (!base) return false;
    // The page's language is a code ("en-US").
    if (String(wanted).trim().split(/[-_]/)[0].toLowerCase() === base) return true;
    for (const locale of ['en', base]) {
      try {
        const names = new Intl.DisplayNames([locale], { type: 'language' });
        if ([code, base].some(c => fold(names.of(c)) === want)) return true;
      } catch {
        // An unknown code has no name to compare.
      }
    }
    return false;
  }
  /**
   * The track to read: the one the learner shows; else one in the note language, then in the page's
   * language; else the first with cues. Within each, a track with cues comes first, then one
   * already loading, so only one unloaded track is switched on at a time.
   *
   * @param {TextTrackList|TextTrack[]} tracks The video's text tracks.
   * @param {object} [options] What to prefer.
   * @param {string} [options.language] The note language.
   * @param {string} [options.pageLanguage] The page's language code.
   * @param {(track: TextTrack) => boolean} [options.skip] Drops tracks known to be of no use.
   * @returns {TextTrack|undefined} Undefined when there is no caption track.
   */
  function chooseTrack(tracks, { language, pageLanguage, skip = () => false } = {}) {
    const usable = [...tracks].filter(t => CAPTION_KINDS.includes(t.kind) && !skip(t)),
      pick = list =>
        list.find(t => t.mode !== 'disabled' && t.cues?.length > 0) ||
        list.find(t => t.mode !== 'disabled') ||
        list[0];
    const showing = usable.filter(t => t.mode === 'showing');
    if (showing.length) return pick(showing);
    for (const wanted of [language, pageLanguage]) {
      const matching = usable.filter(t => matchesLanguage(t, wanted));
      if (matching.length) return pick(matching);
    }
    return pick(usable);
  }
  /**
   * What tells one track cue from another.
   *
   * @param {VTTCue} cue A track cue.
   * @returns {string}
   */
  const cueKey = cue => cue.startTime + '|' + cue.endTime + '|' + cue.text;
  /**
   * The cues of a track due now: started at or before the furthest position reached, after `from`
   * (where an earlier track of this recording left off) and not handed over yet. Marks them handed
   * over.
   *
   * @param {TextTrackCueList|object[]} cues The track's cues, or rows of the same shape.
   * @param {{ furthest: number, from: number, released: Set<string> }} state Positions in video
   *   seconds.
   * @returns {object[]} In the track's order.
   */
  function takeDue(cues, state) {
    const due = [];
    for (let i = 0; i < cues.length; i++) {
      const cue = cues[i];
      if (!(cue.startTime <= state.furthest) || cue.startTime <= state.from) continue;
      if (typeof cue.text !== 'string' || state.released.has(cueKey(cue))) continue;
      state.released.add(cueKey(cue));
      due.push(cue);
    }
    return due;
  }
  /**
   * Where playback was when a seek began (the seeking event already shows the target), so a cue
   * that started just before a seek back is not left out. The played range ends exactly there but
   * merges with earlier plays, so the clock since the last reading bounds it.
   *
   * @param {TimeRanges} played The video's played ranges.
   * @param {{ at: number, wall: number, rate: number, playing: boolean }|null} last The last
   *   reading: video seconds and `performance.now()` milliseconds.
   * @param {number} wall `performance.now()` now.
   * @returns {number} Video seconds; -Infinity without a last reading.
   */
  function reachedBeforeSeek(played, last, wall) {
    if (!last) return -Infinity;
    if (!last.playing) return last.at;
    const clock = last.at + (Math.max(0, wall - last.wall) / 1000) * last.rate + 0.05;
    for (let i = 0; i < played.length; i++)
      if (played.start(i) <= last.at + 0.05 && played.end(i) >= last.at - 0.05)
        return Math.max(last.at, Math.min(played.end(i), clock));
    return last.at;
  }
  /**
   * Text compared across sources: the screen shows neither cue tags nor entities.
   *
   * @param {string} text A cue's or the screen's text.
   * @returns {string} Lower case, single spaces.
   */
  const plainText = text =>
    String(text || '')
      .replace(/<[^>]*>/g, ' ')
      .replace(/&nbsp;/g, ' ')
      .replace(/&lt;/g, '<')
      .replace(/&gt;/g, '>')
      .replace(/&amp;/g, '&')
      .replace(/\s+/g, ' ')
      .trim()
      .toLowerCase();
  /**
   * Compares a track cue with the captions read from the screen while its track was loading. Times
   * on screen are approximate.
   *
   * @param {{ startTime: number, endTime: number, text: string }} cue The track's cue.
   * @param {Map<string, object[]>} seen The on-screen appearances, by text.
   * @param {number} drains How many samples have taken cues; an appearance from before this one was
   *   already handed over.
   * @returns {{ drop: boolean, matches: object[] }} `matches` are the on-screen copies (one text
   *   holding the other, at about its time) that give way to the cue; `drop` is true when one
   *   already handed over holds all of its text.
   */
  function onScreen(cue, seen, drains) {
    const text = plainText(cue.text),
      matches = [];
    let drop = false;
    if (!text) return { drop, matches };
    for (const [shown, list] of seen) {
      if (!shown || (!shown.includes(text) && !text.includes(shown))) continue;
      for (const appearance of list) {
        if (appearance.end < cue.startTime - 1.5 || appearance.start > cue.endTime + 1.5) continue;
        if (appearance.since < drains && shown.includes(text)) drop = true;
        matches.push(appearance);
      }
    }
    return { drop, matches };
  }
  // Rolling captions (YouTube's own on-screen captions): the box holds one or two lines and
  // scrolls, so each display repeats the words of the one before it ("A B C D / E F G H", then
  // "E F G H / I J K L"), and an automatic caption grows a word at a time.
  /**
   * A word in comparable form.
   *
   * @param {string} word One word as shown.
   * @returns {string} Empty for a lone mark.
   */
  const wordKey = word => fold(word).replace(/ /g, '');
  /**
   * Turns rolling captions into whole lines. Fed every display with the time it was read, it keeps
   * only the words that are new (the longest tail of the last display that opens the new one is a
   * repeat) and gathers them into lines: a line is finished at a sentence end, at `maxWords`, or
   * once nothing new has come for `idleSeconds` of playback. A one-word overlap counts only when it
   * is the whole of the last or the new display, so a line that merely starts with the word
   * the last one ended on is not cut.
   */
  class RollingCaptions {
    /**
     * Starts with no line being gathered.
     *
     * @param {object} [options] When a line is finished.
     * @param {number} [options.maxWords] Words in the longest line.
     * @param {number} [options.idleSeconds] Seconds of video without a new word.
     */
    constructor({ maxWords = 14, idleSeconds = 2 } = {}) {
      Object.assign(this, { maxWords, idleSeconds });
      this.shown = [];
      this.line = null;
    }
    /**
     * The words of one display.
     *
     * @param {string} text The caption box's text.
     * @returns {{ raw: string, key: string }[]} Each word as shown and in comparable form.
     */
    static words(text) {
      const words = [];
      for (const raw of String(text || '')
        .replace(/\s+/g, ' ')
        .trim()
        .split(' ')) {
        if (!raw) continue;
        const key = wordKey(raw);
        // A lone mark ("-", ">>") belongs to the word before it.
        if (!key && words.length) words.at(-1).raw += ' ' + raw;
        else if (key) words.push({ raw, key });
      }
      return words;
    }
    /**
     * How many leading words of `next` are the tail of `shown`, already collected.
     *
     * @param {{ key: string }[]} shown The last display's words.
     * @param {{ key: string }[]} next The new display's words.
     * @returns {number}
     */
    static overlap(shown, next) {
      for (let k = Math.min(shown.length, next.length); k > 0; k--) {
        let same = true;
        for (let i = 0; same && i < k; i++) same = shown[shown.length - k + i].key === next[i].key;
        if (same && (k >= 2 || k === shown.length || k === next.length)) return k;
      }
      return 0;
    }
    /**
     * Takes one display of the caption box.
     *
     * @param {string} text The box's text.
     * @param {number} at Video seconds when it was read.
     * @returns {{ start: number, end: number, text: string }[]} The lines this display finished.
     */
    feed(text, at) {
      const words = RollingCaptions.words(text),
        done = [];
      if (words.length) {
        const fresh = words.slice(RollingCaptions.overlap(this.shown, words));
        this.shown = words;
        if (fresh.length) {
          this.line ||= { start: at, words: [] };
          this.line.words.push(...fresh);
          this.line.last = at;
          if (/[.?!…]["')\]]*$/.test(fresh.at(-1).raw) || this.line.words.length >= this.maxWords)
            done.push(...this.flush());
        }
      } else this.shown = [];
      if (this.line && at - this.line.last >= this.idleSeconds) done.push(...this.flush());
      return done;
    }
    /**
     * Finishes the line being gathered now (a pause, a seek, the end).
     *
     * @returns {{ start: number, end: number, text: string }[]} That line, or none.
     */
    flush() {
      const line = this.line;
      this.line = null;
      return line
        ? [{ start: line.start, end: line.last + 0.5, text: line.words.map(w => w.raw).join(' ') }]
        : [];
    }
  }
  /**
   * Whether lines already handed over hold all of `text`, said at about the same time: the same
   * words reaching Lectrail by another route.
   *
   * @param {{ start: number, end: number, text: string }[]} heard The lines handed over.
   * @param {number} start Video seconds.
   * @param {number} end Video seconds.
   * @param {string} text The new line.
   * @returns {boolean} True also for text with no words.
   */
  function heardCovers(heard, start, end, text) {
    const want = fold(text);
    if (!want) return true;
    const near = heard
      .filter(h => h.end >= start - 2 && h.start <= end + 2)
      .map(h => fold(h.text))
      .join(' ');
    return (' ' + near + ' ').includes(' ' + want + ' ');
  }
  /**
   * The transcript panel's rows as cues. A row lasts until the next one starts, and the last one 4
   * seconds.
   *
   * @param {{ start: number, text: string }[]} rows The rows, in video seconds.
   * @returns {{ startTime: number, endTime: number, text: string }[]} In time order.
   */
  function panelCues(rows) {
    const sorted = rows
      .filter(row => Number.isFinite(row.start) && row.text)
      .sort((a, b) => a.start - b.start);
    return sorted.map((row, i) => ({
      startTime: row.start,
      endTime: sorted[i + 1]?.start > row.start ? sorted[i + 1].start : row.start + 4,
      text: row.text
    }));
  }
  globalThis.__lectrailCaptions = {
    RollingCaptions,
    heardCovers,
    panelCues,
    chooseTrack,
    matchesLanguage,
    takeDue,
    reachedBeforeSeek,
    onScreen,
    plainText
  };

  const buffer = new Map();
  let boundVideo,
    bufferUrl = location.href,
    // The recording asking for cues: { id, language, asked, drains } and its positions.
    recording = null;
  // Tracks Lectrail switched from disabled to hidden. One the page turns off again stays off.
  const hidden = new WeakSet();
  /**
   * The largest video on the page.
   *
   * @returns {HTMLVideoElement|undefined}
   */
  function videoElement() {
    return [...document.querySelectorAll('video')].sort(
      (a, b) => b.clientWidth * b.clientHeight - a.clientWidth * a.clientHeight
    )[0];
  }
  /**
   * Starts the recording's positions over, for a new recording, lecture or media source.
   *
   * @param {HTMLVideoElement} [video] The player.
   */
  function restartPositions(video) {
    Object.assign(recording, {
      video,
      furthest: -Infinity,
      last: null,
      released: new Set(),
      track: null,
      from: -Infinity,
      upTo: -Infinity,
      seen: new Map(),
      heard: [],
      rolling: new RollingCaptions(),
      panelReleased: new Set(),
      panelSig: '',
      stalePanel: ''
    });
  }
  /**
   * Whether the address changed a moment ago, so that a video the page now replaces was the last
   * lecture's.
   *
   * @returns {boolean}
   */
  const justArrived = () => performance.now() - (recording?.arrived ?? -Infinity) < OLD_VIDEO_MS;
  /**
   * The first rows of the page's transcript panel as one string. After the address changes, rows
   * still the same are the last video's, left on the page while YouTube loads the new one.
   *
   * @param {{ start: number, text: string }[]} rows The panel's rows.
   * @returns {string}
   */
  const panelSignature = rows =>
    rows
      .slice(0, 3)
      .map(row => row.start + row.text)
      .join('|');
  // An ad is playing (adapter.ad), or one ended less than AD_SETTLE_MS ago: the player is
  // switching back to the lecture and its position is not the lecture's yet.
  const AD_SETTLE_MS = 600;
  // For so long after the address changed, the video on the page may still be the last lecture's.
  const OLD_VIDEO_MS = 10000;
  let adUntil = 0;
  /**
   * Whether an ad is playing (`adapter.ad`), or one ended less than `AD_SETTLE_MS` ago: the player
   * is switching back to the lecture and its position is not the lecture's yet.
   *
   * @param {HTMLVideoElement} [video] The player.
   * @returns {boolean}
   */
  function adPlaying(video) {
    const now = performance.now();
    if (adapter.ad?.(video)) adUntil = now + AD_SETTLE_MS;
    return now < adUntil;
  }
  /**
   * Whether a track is of no use: it failed to load or loaded with no cues, or the page turned it
   * off after Lectrail hid it.
   *
   * @param {HTMLVideoElement} video The player.
   * @param {TextTrack} track One of its tracks.
   * @returns {boolean}
   */
  function skipTrack(video, track) {
    if (hidden.has(track) && track.mode === 'disabled') return true;
    const element = [...video.querySelectorAll('track')].find(e => e.track === track);
    return (
      !!element &&
      (element.readyState === 3 ||
        (element.readyState === 2 && track.mode !== 'disabled' && !track.cues?.length))
    );
  }
  /**
   * Adds a cue for the next sample.
   *
   * @param {{ start: number, end: number, text: string, source: string }} cue Times in video
   *   seconds.
   * @returns {string|null} Its key in the buffer, or null when one like it is waiting.
   */
  function keep(cue) {
    const key = cue.source + ':' + cue.start.toFixed(1) + ':' + cue.text;
    if (buffer.has(key)) return null;
    buffer.set(key, { ...cue, id: 'cue-' + crypto.randomUUID() });
    return key;
  }
  /**
   * Gathers the captions due now into the buffer: from a text track, else the transcript panel,
   * else the screen. It does nothing for a player that isn't bound, during an ad, or once the
   * recording has stopped asking for cues.
   *
   * @param {HTMLVideoElement} [video] The player.
   * @param {Event} [event] The player event that called it, if any.
   */
  function collect(video, event) {
    if (!video || video !== boundVideo || !recording || Date.now() - recording.asked > IDLE_MS)
      return;
    if (bufferUrl !== location.href) {
      buffer.clear();
      bufferUrl = location.href;
      const old = recording.panelSig;
      restartPositions(video);
      recording.stalePanel = old;
      recording.arrived = performance.now();
    }
    if (recording.video !== video) {
      // What the last lecture's video gave under this address is not this lecture's.
      if (justArrived()) buffer.clear();
      restartPositions(video);
    }
    // Nothing of an ad is collected, and its clock is not the lecture's.
    if (adPlaying(video)) return;
    const at = video.currentTime,
      wall = performance.now();
    recording.furthest = Math.max(
      recording.furthest,
      at,
      event?.type === 'seeking' ? reachedBeforeSeek(video.played, recording.last, wall) : -Infinity
    );
    // Mid-seek the media does not advance, so the clock above must not count that time.
    recording.last = {
      at,
      wall,
      rate: video.playbackRate,
      playing: !video.paused && !video.seeking
    };
    let track, cues;
    try {
      // A track the learner turns on is theirs again: once they turn it off, it may be hidden.
      for (const t of video.textTracks) if (t.mode === 'showing') hidden.delete(t);
      track = chooseTrack(video.textTracks, {
        language: recording.language,
        pageLanguage: document.documentElement.lang,
        skip: t => skipTrack(video, t)
      });
      // Hidden loads a track's cues without showing them. A track the learner shows is never
      // touched, and a disabled one is never made to show.
      if (track?.mode === 'disabled') {
        track.mode = 'hidden';
        hidden.add(track);
      }
      cues = track && track.mode !== 'disabled' ? track.cues : null;
    } catch {
      cues = null;
    }
    if (cues?.length) {
      // Another track (the learner turned on another language) carries on where the last one
      // left off, so nothing already collected comes again in other words.
      if (recording.track && recording.track !== track) recording.from = recording.upTo;
      recording.track = track;
      for (const cue of takeDue(cues, recording)) {
        const screen = onScreen(cue, recording.seen, recording.drains);
        for (const appearance of screen.matches) appearance.keys.forEach(k => buffer.delete(k));
        if (screen.drop) continue;
        keep({ start: cue.startTime, end: cue.endTime, text: cue.text, source: 'player captions' });
        recording.heard.push({
          start: cue.startTime,
          end: cue.endTime,
          text: plainText(cue.text)
        });
      }
      recording.upTo = recording.furthest;
      return;
    }
    // The page's transcript panel, when the learner has it open: whole rows with their times,
    // released by the same furthest-position rule. Never opened or closed from here.
    const rows = adapter.transcript?.() || [];
    if (rows.length) {
      const signature = panelSignature(rows);
      recording.panelSig = signature;
      if (signature !== recording.stalePanel) {
        recording.stalePanel = '';
        const state = {
          furthest: recording.furthest,
          from: -Infinity,
          released: recording.panelReleased
        };
        for (const cue of takeDue(panelCues(rows), state)) {
          // What the screen's captions already gave (rolling lines, read before the panel was
          // open) gives way to the row, or the row is dropped when they hold all of it.
          const screen = onScreen(
            { ...cue, text: fold(cue.text) },
            recording.seen,
            recording.drains
          );
          for (const appearance of screen.matches) appearance.keys.forEach(k => buffer.delete(k));
          if (screen.drop) continue;
          keep({
            start: cue.startTime,
            end: cue.endTime,
            text: cue.text,
            source: 'transcript panel'
          });
          recording.heard.push({
            start: cue.startTime,
            end: cue.endTime,
            text: plainText(cue.text)
          });
        }
        return;
      }
    }
    const text = adapter.captionText();
    if (adapter.rolling) {
      // Seen from the screen: the lines of the rolling box, each once.
      const lines =
        event?.type === 'pause' || event?.type === 'seeking'
          ? [...recording.rolling.feed(text, at), ...recording.rolling.flush()]
          : recording.rolling.feed(text, at);
      for (const line of lines) {
        // Rows the panel gave (it was open and was closed) are not collected again.
        if (heardCovers(recording.heard, line.start, line.end, line.text)) continue;
        const key = keep({ ...line, source: 'visible captions (merged lines)' });
        if (!key) continue;
        // A panel opened later gives its rows for this stretch: remembered, in comparable words.
        const folded = fold(line.text),
          list = recording.seen.get(folded) || [];
        list.push({ start: line.start, end: line.end, keys: [key], since: recording.drains });
        recording.seen.set(folded, list);
      }
      return;
    }
    const shown = plainText(text);
    // A sentence a track already gave (before the page turned it off) is not taken again.
    if (
      !shown ||
      recording.heard.some(h => h.end >= at - 1.5 && h.start <= at + 1.5 && h.text.includes(shown))
    )
      return;
    const key = keep({
      start: at,
      end: at + 0.5,
      text,
      source: 'visible captions (approximate time)'
    });
    // On a player with tracks (one loading, or off for now), what the screen showed is
    // remembered, so a track's copy of the same sentence is not collected twice.
    if (!key || !video.textTracks.length) return;
    const list = recording.seen.get(shown) || [],
      latest = list.at(-1);
    if (latest && at >= latest.start - 1.5 && at <= latest.end + 1.5) {
      latest.end = Math.max(latest.end, at + 0.5);
      latest.keys.push(key);
    } else list.push({ start: at, end: at + 0.5, keys: [key], since: recording.drains });
    recording.seen.set(shown, list);
  }
  /**
   * Listens to a player once, so captions are collected between samples.
   *
   * @param {HTMLVideoElement} [video] The player.
   */
  function bind(video) {
    if (!video || video === boundVideo) return;
    boundVideo = video;
    const update = event => collect(video, event);
    for (const type of ['timeupdate', 'seeking', 'pause']) video.addEventListener(type, update);
    // A new media source: its positions are another lecture's.
    video.addEventListener('emptied', () => {
      // A player with ads swaps its media for an ad and back: the lecture's positions are kept
      // while its address is the same (a new address starts them over in collect, and here when
      // the last lecture's video was still on the page).
      if (adapter.hasAds && bufferUrl === location.href && !justArrived()) return;
      if (!recording || video !== boundVideo) return;
      if (justArrived()) buffer.clear();
      restartPositions(video);
    });
    for (const track of video.textTracks) track.addEventListener('cuechange', update);
    video.textTracks.addEventListener('addtrack', e =>
      e.track.addEventListener('cuechange', update)
    );
  }
  /**
   * The sample the service worker reads with `chrome.scripting`: the course and lecture, and the
   * player's state when the frame has a video.
   *
   * @param {{ recording: string, language: string }|null} [captions] Sent by the engine while it
   *   records: its samples take the cues collected since the last one. Any other sample only
   *   describes the page.
   * @returns {object} `video` false without a player; else also the position in video seconds, the
   *   picture's rectangle in CSS pixels, and `cues`; and, while recording, where captions cover the
   *   picture.
   */
  globalThis.__lectrailSample = (captions = null) => {
    const video = videoElement();
    bind(video);
    if (captions?.recording) {
      if (recording?.id !== captions.recording) {
        buffer.clear();
        recording = { id: captions.recording, drains: 0 };
        restartPositions(video);
      }
      recording.language = captions.language || '';
      recording.asked = Date.now();
    }
    collect(video);
    const platform = adapter.name,
      u = new URL(location.href),
      courseId = adapter.courseId(u),
      course = adapter.course();
    const current = adapter.sidebar(),
      heading = adapter.heading(),
      own = adapter.lesson({ course, current, heading }),
      title = adapter.pageTitle(course),
      // Without a title of its own on the page (Udemy's sidebar can mark the lecture a moment
      // late, or be hidden), the document title or the course heading stands in for it; the
      // sample says so (lessonProvisional) and the engine replaces it once the page shows one.
      lesson = own || (title !== course ? title : '') || heading;
    const section = adapter.section(current),
      lecture = adapter.lecture(lesson, current),
      // Positions from the platform's curriculum (a YouTube playlist is section 1,
      // a standalone video is 1/1).
      position = adapter.position({ url: u, section, lecture, current });
    const module = section.name;
    const outline = adapter.outline(courseId);
    // The sections and lectures the page shows (the engine merges them over visits).
    const sections = adapter.sections?.(courseId) || [];
    const base = {
      video: !!video,
      platform,
      url: location.href,
      courseId: courseId || location.hostname,
      // English only: a stored course name
      course: course || courseId || 'My course',
      lesson: lecture.name || lesson || document.title,
      // A video on its own is named after itself (adapter.courseIsLesson), which is no stand-in.
      lessonProvisional:
        !own || ((lecture.name || lesson) === course && !adapter.courseIsLesson?.(u)),
      module,
      ...position,
      outline,
      sections,
      viewport: { width: innerWidth, height: innerHeight },
      iframes: [...document.querySelectorAll('iframe')].map(f => {
        const r = f.getBoundingClientRect();
        return { url: f.src, x: r.x, y: r.y, width: r.width, height: r.height };
      })
    };
    if (!video) return base;
    const r = pictureRect(video),
      cues = captions?.recording ? [...buffer.values()] : [],
      zoom = globalThis.visualViewport;
    if (captions?.recording) {
      buffer.clear();
      recording.drains++;
    }
    return {
      ...base,
      seconds: video.currentTime,
      duration: Number.isFinite(video.duration) ? video.duration : null,
      paused: video.paused,
      rate: video.playbackRate,
      protected: adapter.protected(video),
      // An ad is playing: the engine captures nothing and the clock is not the lecture's.
      ad: adPlaying(video),
      cues,
      ...(captions?.recording ? { captionBoxes: adapter.captionBoxes?.(r) || [] } : {}),
      rect: { x: r.x, y: r.y, width: r.width, height: r.height },
      // Pinch zoom: tab capture shows the visual viewport, so measure against it.
      ...(zoom && Math.abs(zoom.scale - 1) > 0.01
        ? {
            rect: {
              x: r.x - zoom.offsetLeft,
              y: r.y - zoom.offsetTop,
              width: r.width,
              height: r.height
            },
            viewport: { width: zoom.width, height: zoom.height }
          }
        : {})
    };
  };
  /**
   * Applies a note link's time (`lt=`, or `hn-t=` as some saved links have it) once per address:
   * the first time the player has its duration, whenever that is. Lectrail never seeks again after
   * that, so a seek of the learner's own (the progress bar, a key) is never undone by a late
   * metadata event. One exception: a player swapped for another before the learner has moved
   * anything (a placeholder element leaving the page) gets the link's seek as well.
   */
  class LinkSeek {
    key = '';
    target = null;
    ours = false;
    learnerMoved = false;
    /**
     * The time a link names.
     *
     * @param {string} hash The address's fragment.
     * @param {string} [search] Its query string.
     * @returns {number|null} Video seconds, or null.
     */
    static seconds(hash, search = '') {
      const match =
        String(hash).match(/(?:#|[?&])(?:lt|hn-t)=(\d+)/) ||
        String(search).match(/[?&](?:lt|hn-t)=(\d+)/);
      return match ? Number(match[1]) : null;
    }
    /**
     * The time to seek `video` to now. Calling it again for the same address is safe.
     *
     * @param {string} href The page's address.
     * @param {string} hash Its fragment.
     * @param {string} search Its query string.
     * @param {HTMLVideoElement} [video] The player.
     * @returns {number|null} Video seconds, or null when there is nothing to do yet or any more.
     */
    next(href, hash, search, video) {
      const seconds = LinkSeek.seconds(hash, search);
      if (seconds === null) return null;
      if (href !== this.key) Object.assign(this, { key: href, target: null, learnerMoved: false });
      if (!video || !Number.isFinite(video.duration) || !video.duration) return null;
      if (this.target === video || this.learnerMoved) return null;
      if (this.target?.isConnected) return null;
      this.target = video;
      this.ours = true;
      return Math.min(seconds, Math.max(0, video.duration - 0.1));
    }
    /**
     * Takes a `seeking` event of the player: the first after Lectrail's own seek is that seek, any
     * later one is the learner's.
     *
     * @param {HTMLVideoElement} video The player that is seeking.
     */
    seeking(video) {
      if (video !== this.target) return;
      if (this.ours) this.ours = false;
      else this.learnerMoved = true;
    }
  }
  globalThis.__lectrailLinkSeek = LinkSeek;
  const linkSeek = new LinkSeek();
  /** Applies the address's link time to the player, if one is due. */
  const seek = () => {
    const video = videoElement(),
      to = linkSeek.next(location.href, location.hash, location.search, video);
    if (to !== null) video.currentTime = to;
  };
  addEventListener('hashchange', seek);
  document.addEventListener('loadedmetadata', seek, true);
  document.addEventListener('seeking', e => linkSeek.seeking(e.target), true);
  setInterval(() => {
    bind(videoElement());
    seek();
  }, 1000);
})();
