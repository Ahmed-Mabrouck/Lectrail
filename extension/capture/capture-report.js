/**
 * @file The capture report: a small JSON summary of what one lecture's capture found, for pasting
 * into a report after a check on a real page. The study window builds it (Activity's Copy capture
 * report).
 *
 * It holds counts, ids, titles and settings only. It never holds cue text, note text, screenshot
 * data or keys, so it is safe to paste anywhere.
 */
import { noteImages, noteCoverage, ownFrame } from '../notes/core.js';
import { fenceReader } from '../notes/fences.js';
import { bodyUnits, repeatedCaptions, repeatedCode } from '../ai/inference.js';
import { structureSummary } from '../library/structure.js';
import { mergeRanges, rangeLength, subtractRanges } from './played.js';
import { t } from '../shared/i18n.js';

/**
 * The length of a list.
 *
 * @param {unknown} list The value.
 * @returns {number} 0 when it is not an array.
 */
const count = list => (Array.isArray(list) ? list.length : 0);
/**
 * A positive whole number.
 *
 * @param {unknown} value The value.
 * @returns {number|null} It, or null.
 */
const whole = value => (Number.isInteger(value) && value > 0 ? value : null);
/**
 * A section number, which may be 0 (LinkedIn Learning's intro chapter).
 *
 * @param {unknown} value The value.
 * @returns {number|null} It, or null.
 */
const sectionOf = value => (Number.isInteger(value) && value >= 0 ? value : null);
/**
 * The total of one field over rows.
 *
 * @param {object[]} rows The rows.
 * @param {string} key The field.
 * @returns {number} The sum; missing values count 0.
 */
const sum = (rows, key) => rows.reduce((n, r) => n + (Number(r[key]) || 0), 0);
/**
 * A number rounded.
 *
 * @param {number} n The number.
 * @param {number} [places=2] Decimal places.
 * @returns {number} The rounded value.
 */
const round = (n, places = 2) => Number(n.toFixed(places));

// A pause between two cues shorter than this is not a missing caption (the same join the
// Coverage line uses for the stretches it names).
const CUE_GAP = 3;
const MAX_GAPS = 20;
const STEP_KEYS = ['draft', 'interval', 'cleanup', 'transcription'];
/**
 * A time in seconds to one decimal.
 *
 * @param {unknown} n Seconds.
 * @returns {number} 0 when not a number.
 */
const seconds1 = n => round(Number(n) || 0, 1);

/**
 * Caption coverage of the played range. Played: the stretches the engine saw play while recording
 * (session.playedRanges, played.js). Covered: the time spans of the cues, joined where they lie
 * within CUE_GAP seconds. Share = played time inside a covered span / played time; gaps = the
 * played stretches outside every span (over half a second).
 *
 * It only knows the cues Lectrail captured, so it cannot tell a platform transcript that is fuller,
 * or plain silence, from missing captions; a lesson without played ranges has none (figures null).
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @returns {{ playedSeconds: number|null, coveredSeconds: number|null, percent: number|null,
 *   gapCount: number, gaps: number[][] }} Seconds of video; `gaps` holds at most MAX_GAPS [start,
 *   end] pairs.
 */
export function captionCoverage(session) {
  const played = mergeRanges(session.playedRanges || [], 0),
    cues = (session.cues || [])
      .filter(c => Number.isFinite(c.start))
      .map(c => [c.start, Number.isFinite(c.end) && c.end > c.start ? c.end : c.start + 0.01]);
  if (!played.length)
    return { playedSeconds: null, coveredSeconds: null, percent: null, gapCount: 0, gaps: [] };
  const missing = subtractRanges(played, mergeRanges(cues, CUE_GAP)).filter(
      ([a, b]) => b - a > 0.5
    ),
    total = rangeLength(played),
    left = rangeLength(missing);
  return {
    playedSeconds: seconds1(total),
    coveredSeconds: seconds1(total - left),
    percent: total ? round(((total - left) / total) * 100, 1) : null,
    gapCount: missing.length,
    gaps: missing.slice(0, MAX_GAPS).map(([a, b]) => [seconds1(a), seconds1(b)])
  };
}

const HEADING_LINE = /^ {0,3}#{1,6}\s+\S/;
/**
 * Headings in a section's body (outside code) that render without a time link, and sections whose
 * own time is missing: each would show in the note as a heading with no link to its moment.
 *
 * @param {import('../shared/types.js').NoteSection[]} sections The notes' sections.
 * @returns {number} How many.
 */
function headingsWithoutTime(sections) {
  let n = 0;
  for (const section of sections) {
    if (!Number.isFinite(section.seconds)) n++;
    const fence = fenceReader();
    for (const line of String(section.body || '').split('\n'))
      if (!fence(line) && HEADING_LINE.test(line)) n++;
  }
  return n;
}

// Words as a reader counts them: runs of letters and digits, with the marks inside a word kept
// in it (don't, 1.5, Program.cs).
const WORD = /[\p{L}\p{N}]+(?:['’._-][\p{L}\p{N}]+)*/gu;
/**
 * The words in a text, as a reader counts them.
 *
 * @param {unknown} text The text.
 * @returns {number} The count.
 */
const wordCount = text => (String(text ?? '').match(WORD) || []).length;
/**
 * The words of the notes' sections: headings and bodies, outside fenced code (code is not said) and
 * without link targets.
 *
 * @param {import('../shared/types.js').NoteSection[]} sections The sections.
 * @returns {number} The count.
 */
function noteWords(sections) {
  let n = 0;
  for (const section of sections) {
    n += wordCount(section.heading);
    const fence = fenceReader();
    for (const line of String(section.body || '').split('\n'))
      if (!fence(line)) n += wordCount(line.replace(/\]\([^)]*\)/g, ']'));
  }
  return n;
}
/**
 * How the notes compare with the lecture: their words for each word of the captions they were
 * written from (noteWords / spokenWords), the code blocks that repeat an earlier one (inference.js
 * repeatedCode) and the AI's image captions in the note that repeat an earlier one
 * (repeatedCaptions; the learner's own screenshots and snips aside). `flagged` is true, with its
 * reasons in plain words, when the notes are longer than the speech or repeat something.
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {import('../shared/types.js').NoteSection[]} sections Its notes' sections.
 * @param {{ id: string, caption: string, own?: boolean }[]} shown The images the note shows.
 * @returns {object} The measures, `flagged` and `reasons`.
 */
function quality(session, sections, shown) {
  // English only: the copied capture report
  const sent = new Set([...(session.processedCueIds || []), ...(session.carriedCueIds || [])]),
    spokenWords = (session.cues || [])
      .filter(c => sent.has(c.id))
      .reduce((n, c) => n + wordCount(c.text), 0),
    words = noteWords(sections),
    ratio = spokenWords ? round(words / spokenWords) : null,
    own = new Set((session.frames || []).filter(ownFrame).map(f => f.id)),
    code = repeatedCode(sections.map(s => s.body)),
    captions = repeatedCaptions(shown.filter(f => !f.own && !own.has(f.id)).map(f => f.caption)),
    reasons = [
      ...(ratio > 1 ? ['The notes are longer than the speech they were written from.'] : []),
      ...(code ? ['The notes repeat a code block.'] : []),
      ...(captions ? ['Some images in the notes have the same caption.'] : [])
    ];
  return {
    noteWords: words,
    spokenWords,
    wordsRatio: ratio,
    duplicateCodeBlocks: code,
    duplicateImageCaptions: captions,
    flagged: reasons.length > 0,
    reasons
  };
}

/**
 * Calls, tokens and cost of some ledger rows.
 *
 * @param {import('../shared/types.js').LedgerRow[]} list The rows.
 * @returns {{ calls: number, inputTokens: number, outputTokens: number, cachedTokens: number,
 *   costUsd: number }} The totals.
 */
const stepTotals = list => ({
  calls: list.length,
  inputTokens: sum(list, 'input'),
  outputTokens: sum(list, 'output'),
  cachedTokens: sum(list, 'cacheRead'),
  costUsd: round(sum(list, 'cost'), 4)
});

/**
 * What the notes came to: their shape, what they covered and what each step cost.
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {Partial<import('../shared/types.js').Settings>} settings The settings.
 * @param {import('../shared/types.js').LedgerRow[]} rows The lecture's ledger rows.
 * @returns {object} The report's `notes` part.
 */
function notesBlock(session, settings, rows) {
  const result = session.result,
    sections = Array.isArray(result?.sections) ? result.sections : [],
    // A bullet is one top-level unit of a body (inference.js bodyUnits): a bullet with what is
    // under it, a paragraph, a code block or a numbered list.
    bullets = sections.map(
      section => bodyUnits(section.body || '').filter(unit => unit.some(l => l.trim())).length
    ),
    ordered = sections
      .map((section, i) => ({ start: Number(section.seconds), bullets: bullets[i] }))
      .filter(x => Number.isFinite(x.start))
      .sort((a, b) => a.start - b.start),
    end = Math.max(
      Number(session.duration) || 0,
      Number(session.lastSeconds) || 0,
      ...(session.cues || []).map(c => Number(c.end) || 0)
    ),
    // A section lasts until the next one starts, the last until the end of what was captured.
    longest = ordered.reduce((best, x) => (!best || x.bullets > best.bullets ? x : best), null),
    next = longest ? (ordered[ordered.indexOf(longest) + 1]?.start ?? end) : 0,
    coverage = noteCoverage(session),
    chosen = result?.screenshots || [],
    images = noteImages(session),
    own = images.shown.filter(f => f.own).length,
    // The section the AI put each of its images in, to count the ones the note moves to their time.
    placedIn = new Map(chosen.map(f => [f.id, f.sectionId])),
    steps = {};
  for (const step of STEP_KEYS) steps[step] = stepTotals(rows.filter(r => r.step === step));
  // Escalation, tutor and search, and any step not named in STEP_KEYS.
  steps.other = stepTotals(rows.filter(r => !STEP_KEYS.includes(r.step)));
  return {
    mode: session.noteMode || settings.noteMode || 'off',
    cleanup: {
      on: settings.cleanupPass === true,
      ran: rows.some(r => r.step === 'cleanup') || !!session.cleanupFor,
      // Its answer tidied the notes (engine.js), not only asked for.
      done: !!session.cleanedAt
    },
    steps,
    sections: sections.length,
    bulletsPerSectionMax: bullets.length ? Math.max(...bullets) : 0,
    bulletsPerSectionMean: bullets.length
      ? round(bullets.reduce((a, b) => a + b, 0) / bullets.length)
      : 0,
    longestSection: longest
      ? {
          startSeconds: seconds1(longest.start),
          bullets: longest.bullets,
          seconds: seconds1(Math.max(0, next - longest.start))
        }
      : null,
    headingsWithoutTime: headingsWithoutTime(sections),
    // The Coverage line's figure (core.js noteCoverage); null before any caption was sent.
    coveragePercent: coverage?.percent ?? null,
    uncoveredStretches: (coverage?.stretches || []).map(([a, b]) => [seconds1(a), seconds1(b)]),
    cues: {
      skipped: count(session.skippedCueIds),
      carried: count(session.carriedCueIds),
      uncovered: count(session.uncoveredCueIds)
    },
    unusedFrames: coverage?.unusedFrames || 0,
    // Lines dropped as repeats by every pass that counts them: drafts, Hybrid and the cleanup.
    repeatsDropped: Number(session.repeatsDropped) || 0,
    // The images the note shows (core.js noteImages): the AI's, less the near-duplicates it
    // leaves out (`hiddenAsDuplicates`, counted as unused frames), and the learner's own. `movedToTheirTime`
    // counts the AI's images shown in the section whose time holds them instead of the one the AI
    // chose.
    images: {
      inNote: images.shown.length,
      chosenByAi: chosen.length,
      hiddenAsDuplicates: images.hidden.length,
      movedToTheirTime: images.shown.filter(
        f => !f.own && placedIn.has(f.id) && placedIn.get(f.id) !== f.sectionId
      ).length,
      own,
      ownFramesTaken: (session.frames || []).filter(ownFrame).length
    },
    questions: count(result?.questions),
    doubts: count(result?.uncertainties),
    keyTerms: count(result?.terms),
    quality: quality(session, sections, images.shown)
  };
}

/**
 * One lecture's report.
 *
 * @param {object} [options] What to report on.
 * @param {import('../shared/types.js').Lesson} options.session The lesson.
 * @param {Partial<import('../shared/types.js').Settings>} [options.settings] The settings.
 * @param {import('../shared/types.js').LedgerRow[]} [options.ledgerRows] Ledger rows; only this
 *   lecture's count.
 * @param {number} [options.outlineCount=0] Entries in the imported outline.
 * @param {object|null} [options.structure] The course's detected structure.
 * @param {string} [options.version] The extension's version.
 * @param {number} [options.now] Epoch milliseconds.
 * @returns {object} The report.
 * @throws {Error} When there is no lesson.
 */
export function captureReport({
  session,
  settings = {},
  ledgerRows = [],
  outlineCount = 0,
  structure = null,
  version = '',
  now = Date.now()
} = {}) {
  if (!session) throw Error(t('Start or open a lesson first.'));
  const cues = Array.isArray(session.cues) ? session.cues : [],
    frames = Array.isArray(session.frames) ? session.frames : [],
    lectureId = session.lessonId || session.id,
    rows = ledgerRows.filter(r => r.lectureId === lectureId),
    calls = rows.filter(r => r.step !== 'transcription'),
    transcription = rows.filter(r => r.step === 'transcription'),
    // The images the note shows, the learner's own screenshots and snips included, and the AI's images it
    // leaves out as near-duplicates, which count as unused even when a section cites them.
    pictures = noteImages(session),
    shown = new Set(pictures.shown.map(f => f.id)),
    hidden = new Set(pictures.hidden.map(f => f.id)),
    cited = new Set((session.result?.sections || []).flatMap(s => s.evidenceIds || [])),
    inNote = frames.filter(f => shown.has(f.id) || (cited.has(f.id) && !hidden.has(f.id))),
    unused = new Set([...(session.unusedFrameIds || []), ...hidden]),
    images = calls.map(r => Math.trunc(Number(r.images) || 0)),
    started = session.transcription,
    sources = {};
  for (const cue of cues)
    sources[cue.source || 'caption'] = (sources[cue.source || 'caption'] || 0) + 1;
  const starts = cues.map(c => c.start).filter(Number.isFinite);
  return {
    report: 'lectrail-capture',
    version: String(version || ''),
    at: new Date(now).toISOString(),
    platform: session.platform || '',
    courseId: session.courseId || '',
    sessionId: session.id || '',
    lessonId: session.lessonId || '',
    url: session.url || '',
    titles: {
      course: session.course || '',
      section: session.module || '',
      lecture: session.lesson || '',
      lectureProvisional: !!session.pendingTitle
    },
    numbers: {
      sectionNumber: sectionOf(session.sectionNumber),
      lectureNumber: whole(session.lectureNumber),
      lectureInSection: whole(session.lectureInSection)
    },
    outlineCount: Number(outlineCount) || 0,
    // The course's sections as detected over the visits (structure.js): how many, how many
    // lectures are known, and whether the counts came from the platform.
    structure: structureSummary(structure),
    captions: {
      cueCount: cues.length,
      sources,
      firstCueSeconds: starts.length ? round(Math.min(...starts), 1) : null,
      // The share of the played range the cues cover, and where they don't (captionCoverage).
      playedCoverage: captionCoverage(session)
    },
    frames: {
      captured: frames.length,
      excluded: frames.filter(f => f.excluded).length,
      sentToAi: count(session.processedFrameIds),
      inNote: inNote.length,
      unused: frames.filter(f => unused.has(f.id) && !f.excluded && !inNote.includes(f)).length
    },
    // "blocked" when the player blocked screenshots at any point (frames.captured says whether
    // pictures came back), "protected" for a protected player whose frames were captured, "none"
    // for a player without DRM, "unknown" for a lesson never sampled (an import, say).
    drm: session.screenshotsBlocked
      ? 'blocked'
      : session.playerProtected === true
        ? 'protected'
        : session.playerProtected === false
          ? 'none'
          : 'unknown',
    // The fallback for missing captions (transcription.js): what started it ("automatic" with
    // `audio` on, "button" for Transcribe this lecture), when (wall time and play position),
    // where its audio began, how often it started, and where captions last stopped it.
    transcription: {
      audioOn: !!settings.audio,
      ran: transcription.length > 0 || cues.some(c => /^transcribed/.test(c.source || '')),
      calls: transcription.length,
      started: started?.trigger || null,
      startedAt: started?.at || null,
      startedAtSeconds: started?.seconds ?? null,
      fromSeconds: started?.from ?? null,
      starts: Number(started?.starts) || 0,
      stoppedByCaptionsAtSeconds: started?.stoppedAt ?? null
    },
    ai: {
      calls: calls.length,
      imagesPerCallMax: images.length ? Math.max(...images) : 0,
      imagesPerCallMean: images.length
        ? round(images.reduce((a, b) => a + b, 0) / images.length)
        : 0,
      inputTokens: sum(calls, 'input'),
      outputTokens: sum(calls, 'output'),
      cachedTokens: sum(calls, 'cacheRead'),
      costUsd: round(sum(rows, 'cost'), 4)
    },
    notes: notesBlock(session, settings, rows)
  };
}

/**
 * A number for sorting: section 0 (an introduction) goes first, a missing one last.
 *
 * @param {unknown} n The value.
 * @returns {number} It, or 1e6.
 */
const num = n => (n == null || n === '' || Number.isNaN(Number(n)) ? 1e6 : Number(n));
/**
 * Sorts lessons by section, place in it, then order.
 *
 * @param {import('../shared/types.js').Lesson} a One lesson.
 * @param {import('../shared/types.js').Lesson} b The other.
 * @returns {number} Negative when `a` comes first.
 */
const lessonOrder = (a, b) =>
  num(a.sectionNumber) - num(b.sectionNumber) ||
  num(a.lectureInSection || a.lectureNumber) - num(b.lectureInSection || b.lectureNumber) ||
  (Number(a.order) || 0) - (Number(b.order) || 0);

/**
 * The whole course: one captureReport per lesson in lecture order, and totals. Totals sum each
 * lesson's figures; caption coverage is weighted by played time over the lessons that have a played
 * range. Spend not tied to a lesson (the tutor, search) is not in it.
 *
 * @param {object} [options] As for captureReport, with `sessions` in place of `session`.
 * @param {import('../shared/types.js').Lesson[]} [options.sessions] The course's lessons; deleted
 *   ones are left out.
 * @param {Partial<import('../shared/types.js').Settings>} [options.settings] The settings.
 * @param {import('../shared/types.js').LedgerRow[]} [options.ledgerRows] Ledger rows.
 * @param {number} [options.outlineCount=0] Entries in the imported outline.
 * @param {object|null} [options.structure] The course's detected structure.
 * @param {string} [options.version] The extension's version.
 * @param {number} [options.now] Epoch milliseconds.
 * @returns {object} The report.
 * @throws {Error} When the course has no lessons.
 */
export function courseCaptureReport({
  sessions = [],
  settings = {},
  ledgerRows = [],
  outlineCount = 0,
  structure = null,
  version = '',
  now = Date.now()
} = {}) {
  const lessons = sessions
    .filter(s => s && !s.deletedAt)
    .sort(lessonOrder)
    .map(session =>
      captureReport({ session, settings, ledgerRows, outlineCount, structure, version, now })
    );
  if (!lessons.length) throw Error(t('No lessons in this course yet.'));
  const first = lessons[0],
    total = (pick, from = lessons) => from.reduce((n, l) => n + (Number(pick(l)) || 0), 0),
    played = lessons.filter(l => l.captions.playedCoverage.playedSeconds !== null),
    playedSeconds = total(l => l.captions.playedCoverage.playedSeconds, played),
    covered = total(l => l.captions.playedCoverage.coveredSeconds, played),
    courseWords = total(l => l.notes.quality.noteWords),
    courseSpoken = total(l => l.notes.quality.spokenWords),
    steps = {};
  for (const step of [...STEP_KEYS, 'other'])
    steps[step] = {
      calls: total(l => l.notes.steps[step].calls),
      inputTokens: total(l => l.notes.steps[step].inputTokens),
      outputTokens: total(l => l.notes.steps[step].outputTokens),
      cachedTokens: total(l => l.notes.steps[step].cachedTokens),
      costUsd: round(
        total(l => l.notes.steps[step].costUsd),
        4
      )
    };
  return {
    report: 'lectrail-capture-course',
    version: first.version,
    at: first.at,
    platform: first.platform,
    courseId: first.courseId,
    course: first.titles.course,
    outlineCount: Number(outlineCount) || 0,
    structure: structureSummary(structure),
    totals: {
      lessons: lessons.length,
      lessonsWithNotes: lessons.filter(l => l.notes.sections > 0).length,
      cues: total(l => l.captions.cueCount),
      framesCaptured: total(l => l.frames.captured),
      framesInNote: total(l => l.frames.inNote),
      sections: total(l => l.notes.sections),
      headingsWithoutTime: total(l => l.notes.headingsWithoutTime),
      repeatsDropped: total(l => l.notes.repeatsDropped),
      questions: total(l => l.notes.questions),
      doubts: total(l => l.notes.doubts),
      keyTerms: total(l => l.notes.keyTerms),
      // The lessons' quality measures (quality): words over the whole course, repeats summed.
      noteWords: courseWords,
      spokenWords: courseSpoken,
      wordsRatio: courseSpoken ? round(courseWords / courseSpoken) : null,
      duplicateCodeBlocks: total(l => l.notes.quality.duplicateCodeBlocks),
      duplicateImageCaptions: total(l => l.notes.quality.duplicateImageCaptions),
      lessonsFlagged: lessons.filter(l => l.notes.quality.flagged).length,
      playedSeconds: round(playedSeconds, 1),
      captionCoveragePercent: playedSeconds ? round((covered / playedSeconds) * 100, 1) : null,
      lessonsWithoutPlayedRange: lessons.length - played.length,
      ai: {
        calls: total(l => l.ai.calls),
        inputTokens: total(l => l.ai.inputTokens),
        outputTokens: total(l => l.ai.outputTokens),
        cachedTokens: total(l => l.ai.cachedTokens),
        costUsd: round(
          total(l => l.ai.costUsd),
          4
        )
      },
      steps
    },
    lessons
  };
}
