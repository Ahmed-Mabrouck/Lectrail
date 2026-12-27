/**
 * @file The pure core of a lesson's note: names and vault paths, lesson identity, caption cues, the
 * check of an AI answer against its evidence, the note's Markdown (renderLesson), its coverage, and
 * titles and numbers taken from the page. Used by the service worker, the offscreen document, the
 * study window and the tests. It also re-exports the settings defaults and `settingsFrom`.
 *
 * Notes that were stored are checked for shape only; an AI answer is checked against the evidence.
 */
import { sourceLink } from '../library/knowledge.js';
import { DEFAULTS, aiNotesOn, noteParts } from '../shared/settings.js';
import { pendingCues, recordedLecture, screenshotsBlocked } from '../capture/live.js';
import { placeImages, sameCaption } from '../ai/inference.js';
import { draftSectionIds } from '../ai/hybrid.js';
import { cleanupLesson, cleanupWindow, evidenceMark } from '../ai/cleanup.js';
import { codePart } from './code-part.js';
import { wikilink } from './related.js';
import { boldLabel, inWords, noteTexts } from './note-language.js';
import { msg, t, tn } from '../shared/i18n.js';
export { DEFAULTS, settingsFrom } from '../shared/settings.js';

/**
 * Characters that show nothing but can turn a name around in a file list, or hide in it: direction
 * marks and controls, the zero-width space, the word joiner and the byte order mark. The joiners
 * that emoji and some scripts are written with (U+200C and U+200D) stay.
 */
const INVISIBLE = /[\u061c\u200b\u200e\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g;
/**
 * A value as a file or folder name: no invisible or illegal characters, no leading or trailing dots
 * or spaces, and no reserved Windows name.
 *
 * @param {unknown} value The text.
 * @param {string} [fallback='Untitled'] Used when nothing is left.
 * @param {number} [limit=90] The most characters kept.
 * @returns {string} The name.
 */
export function safeName(value, fallback = 'Untitled', limit = 90) {
  let name = String(value ?? '')
    .normalize('NFKC')
    .replace(INVISIBLE, '')
    // eslint-disable-next-line no-control-regex -- control characters are the point (illegal filename chars)
    .replace(/[<>:"/\\|?*\u0000-\u001f\u007f]/g, '-')
    .replace(/^[. ]+|[. ]+$/g, '')
    .replace(/\s+/g, ' ')
    .slice(0, limit)
    // The cut may have gone through an emoji, or left a dot or space at the end.
    .replace(/[\ud800-\udbff]$/, '')
    .replace(/\u200d$/, '')
    .replace(/^[. ]+|[. ]+$/g, '')
    .trim();
  if (!name) name = fallback;
  if (/^(con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i.test(name)) name = '_' + name;
  return name;
}

/**
 * Each platform's name as Lectrail shows it: the study window, _Course.md and the Gemini Notebook
 * sources. The two that aren't a site's own name are translated where they are shown: by t() in the
 * interface, and by the note's language in a saved file (platformName).
 */
export const PLATFORM_NAMES = Object.freeze({
  youtube: 'YouTube',
  udemy: 'Udemy',
  coursera: 'Coursera',
  linkedin: 'LinkedIn Learning',
  local: msg('Local source'),
  web: msg('Web')
});
/**
 * A platform's name in a saved file.
 *
 * @param {string} platform The platform's key.
 * @param {{ platforms: Record<string, string> }} say The note's words.
 * @returns {string} The name, or the key when unknown.
 */
export const platformName = (platform, say) =>
  say.platforms[platform] || PLATFORM_NAMES[platform] || platform;

/**
 * The platform a lesson's address belongs to.
 *
 * @param {string} url The address.
 * @param {boolean} [generic=false] Also accept any https page (`web`) and an extension page
 *   (`local`).
 * @returns {string} The platform's key.
 * @throws {Error} When the address is not a supported lesson.
 */
export function platformOf(url, generic = false) {
  const host = new URL(url).hostname;
  for (const [platform, domain] of [
    ['youtube', 'youtube.com'],
    ['udemy', 'udemy.com'],
    ['coursera', 'coursera.org'],
    ['linkedin', 'linkedin.com']
  ]) {
    if (host === domain || host.endsWith('.' + domain)) return platform;
  }
  if (generic && new URL(url).protocol === 'chrome-extension:') return 'local';
  if (generic && new URL(url).protocol === 'https:') return 'web';
  throw Error(t('Open a lesson on YouTube, Udemy, Coursera, or LinkedIn Learning first.'));
}

/**
 * What an address on a site without an adapter carries besides the lesson: where to start playing
 * (t=90, t=1h2m3s, the `MOMENT` pattern) and which campaign or click led there. Everything else
 * stays as it is, in its order, since only the site knows which part names the lesson.
 */
const CAMPAIGN = /^(?:utm_.*|gclid|fbclid|msclkid)$/i,
  MOMENT = /^(?=\d)(?:\d+h)?(?:\d+m)?(?:\d+(?:\.\d+)?s?)?$/i;
/**
 * An address without its campaign and start-time parameters.
 *
 * @param {string} href The address.
 * @returns {string} Unchanged when it has none.
 */
function lessonAddress(href) {
  const at = href.indexOf('?');
  if (at < 0) return href;
  const parts = href.slice(at + 1).split('&'),
    kept = parts.filter(part => {
      const [name, value = ''] = part.split('=');
      return !CAMPAIGN.test(name) && !(name === 't' && MOMENT.test(value));
    });
  if (kept.length === parts.length) return href;
  return href.slice(0, at) + (kept.length ? '?' + kept.join('&') : '');
}
/**
 * The identity of the lesson at an address: what stays the same across visits to it.
 *
 * @param {string} raw The address.
 * @returns {string} Such as `youtube:<id>` or `udemy:<host><path>:lecture:<n>`. Compare with
 *   sameIdentity.
 * @throws {Error} When the address is not a supported lesson or not HTTPS.
 */
export function lessonIdentity(raw) {
  const u = new URL(raw);
  const platform = platformOf(raw, true);
  if (!['https:', 'chrome-extension:'].includes(u.protocol))
    throw Error(t('Use an HTTPS lesson URL.'));
  if (platform === 'local') return 'local:' + u.searchParams.get('id');
  if (platform === 'web') {
    u.hash = '';
    return 'web:' + lessonAddress(u.href);
  }
  if (platform === 'youtube') return `youtube:${u.searchParams.get('v') || u.pathname}`;
  const lecture = u.hash.match(/\/lecture\/(\d+)/)?.[1];
  return `${platform}:${u.hostname}${u.pathname}${lecture ? ':lecture:' + lecture : ''}`;
}

/**
 * An identity as it is compared. A stored lesson's identity may still hold the extras lessonAddress
 * removes, so compare identities with these two, never as text.
 *
 * @param {string|null|undefined} identity A stored or new identity.
 * @returns {string|null|undefined} The identity without those extras.
 */
export const plainIdentity = identity =>
  identity?.startsWith('web:') ? 'web:' + lessonAddress(identity.slice(4)) : identity;
/**
 * Whether two identities name the same lesson.
 *
 * @param {string|null|undefined} a One identity.
 * @param {string|null|undefined} b The other.
 * @returns {boolean} False when `a` is empty.
 */
export const sameIdentity = (a, b) => !!a && plainIdentity(a) === plainIdentity(b);

/** How far two readings of one video's length may differ, in seconds. */
const LENGTH_SLACK = 2;
/**
 * The bare number a web address gives as `t`: where to start on most sites, the lesson's number on
 * a few.
 *
 * @param {string} [url] The address.
 * @returns {string} The digits, or '' when there is none or it is written as a time (90s, 1m30s).
 */
const bareNumber = url => /[?&]t=(\d+)(?=[&#]|$)/.exec(url || '')?.[1] || '';
/**
 * Whether a page on a site without an adapter may show another lesson than its identity says: its
 * `t` is another number than the lesson's address has.
 *
 * @param {object} lesson A lesson, with its `platform` and `url`.
 * @param {{ url: string }} page The page.
 * @returns {boolean} True when only the video can tell.
 */
export const numberMoved = (lesson, page) =>
  lesson?.platform === 'web' && bareNumber(lesson.url) !== bareNumber(page.url);
/**
 * Whether a page shows a lesson that is saved or open. On a site that numbers its lessons with `t`
 * (t=1, t=2) the addresses look like two moments of one video, so the videos' lengths tell them
 * apart.
 *
 * @param {object|null|undefined} lesson A lesson, with its `identity`, `platform`, `url` and
 *   `duration`.
 * @param {{ url: string, duration?: number|null }} page The player reading.
 * @returns {boolean} False when there is no lesson.
 */
export const sameLesson = (lesson, page) =>
  sameIdentity(lesson?.identity, lessonIdentity(page.url)) &&
  !(
    numberMoved(lesson, page) &&
    lesson.duration > 0 &&
    page.duration > 0 &&
    Math.abs(lesson.duration - page.duration) > LENGTH_SLACK
  );
/**
 * Whether a page that has gone to another address still shows the video being recorded: as long as
 * the lesson's, and where that one would be by now. A course player changes its address first and
 * its video a moment later, and until then the captions and the length are the last lecture's.
 *
 * @param {{ duration?: number|null }} lesson The lesson being recorded.
 * @param {{ seconds: number, wall: number }|null|undefined} last The latest reading of its video.
 * @param {{ duration?: number|null, seconds?: number, rate?: number }} page The player reading.
 * @param {number} wall When the page was read, in milliseconds.
 * @returns {boolean} False when either video's length isn't known.
 */
export const sameVideo = (lesson, last, page, wall) =>
  !!last &&
  lesson.duration > 0 &&
  page.duration > 0 &&
  Math.abs(lesson.duration - page.duration) < 0.5 &&
  page.seconds >= last.seconds - 1 &&
  page.seconds <= last.seconds + ((wall - last.wall) / 1000) * Math.max(page.rate || 1, 1) + 2;
/**
 * The identity a new lesson is saved with: `lessonIdentity`, with a bare `t` kept, so that two
 * lessons numbered by it stay two. Look for a saved lesson with sameLesson.
 *
 * @param {string} url The page's address.
 * @returns {string} The identity.
 */
export function newIdentity(url) {
  const identity = lessonIdentity(url),
    number = identity.startsWith('web:') && bareNumber(url);
  return number ? `${identity}${identity.includes('?') ? '&' : '?'}t=${number}` : identity;
}

/**
 * A video time as `m:ss` or `h:mm:ss`.
 *
 * @param {number} seconds Video seconds; rounded down, never below 0.
 * @returns {string} The time.
 */
export function timestamp(seconds) {
  const n = Math.max(0, Math.floor(seconds));
  const h = Math.floor(n / 3600),
    m = Math.floor((n % 3600) / 60),
    s = n % 60;
  return (h ? `${h}:` : '') + `${h ? String(m).padStart(2, '0') : m}:${String(s).padStart(2, '0')}`;
}

/**
 * A link to a moment of the lesson at an address.
 *
 * @param {string} raw The lesson's address.
 * @param {number} seconds Video seconds.
 * @returns {string} The link (knowledge.js sourceLink).
 */
export function playerLink(raw, seconds) {
  return sourceLink({ url: raw }, seconds);
}

/**
 * Adds a caption cue, merging repeats. live.js draftDue measures quiet from the last call that
 * brought something new.
 *
 * @param {import('../shared/types.js').Cue[]} cues The lesson's cues; changed in place.
 * @param {{ id?: string, start: number, end: number, text: string, source?: string }} cue The new
 *   one; times in video seconds.
 * @returns {boolean} Whether it brought something new: a cue, or more text or time on one already
 *   held.
 */
export function addCue(cues, cue) {
  const text = String(cue.text || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (!text || !Number.isFinite(cue.start) || !Number.isFinite(cue.end)) return false;
  const identified = cue.id && cues.find(c => c.id === cue.id);
  if (identified) {
    const changed = identified.text !== text || cue.end > identified.end;
    identified.text = text;
    identified.end = Math.max(identified.end, cue.end);
    return changed;
  }
  const last = cues.at(-1);
  if (
    last &&
    last.text === text &&
    Math.abs(last.end - cue.start) < 3 &&
    last.source === cue.source
  ) {
    const changed = cue.end > last.end;
    last.end = Math.max(last.end, cue.end);
    return changed;
  }
  if (cues.some(x => x.text === text && Math.abs(x.start - cue.start) < 0.4)) return false;
  cues.push({
    id:
      cue.id || 'cue-' + (globalThis.crypto?.randomUUID?.() || Math.random().toString(36).slice(2)),
    start: Math.max(0, cue.start),
    end: Math.max(cue.start, cue.end),
    text,
    source: cue.source || 'caption'
  });
  return true;
}

/**
 * The cues of a WebVTT or SubRip file.
 *
 * @param {string} text The file.
 * @returns {import('../shared/types.js').Cue[]} The cues.
 * @throws {Error} When it holds no timed caption.
 */
export function parseVtt(text) {
  const time = value => value.split(':').reduce((n, v) => n * 60 + Number(v.replace(',', '.')), 0);
  const cues = [];
  for (const block of text.replace(/\r/g, '').split(/\n\s*\n/)) {
    const lines = block.split('\n'),
      i = lines.findIndex(x => x.includes('-->'));
    if (i < 0) continue;
    const match = lines[i].match(/([\d:. ,]+)\s*-->\s*([\d:.,]+)/);
    if (!match) continue;
    const start = time(match[1].trim()),
      end = time(match[2].trim());
    if (!Number.isFinite(start) || !Number.isFinite(end) || start < 0 || end < start) continue;
    addCue(cues, {
      start,
      end,
      text: lines
        .slice(i + 1)
        .join(' ')
        .replace(/<[^>]*>/g, ''),
      source: 'imported transcript'
    });
  }
  if (!cues.length)
    throw Error(t('No timed captions found. Choose a WebVTT (.vtt) or SubRip (.srt) file.'));
  return cues;
}

/**
 * How much two grayscale pictures differ.
 *
 * @param {ArrayLike<number>|null|undefined} a One, levels 0–255.
 * @param {ArrayLike<number>} b The other.
 * @returns {number} The mean difference as a percentage; 100 when `a` is missing or of another
 *   size.
 */
export function frameDifference(a, b) {
  if (!a || a.length !== b.length) return 100;
  let sum = 0;
  for (let i = 0; i < a.length; i++) sum += Math.abs(a[i] - b[i]);
  return (sum / a.length / 255) * 100;
}

/**
 * Checks an AI answer, or the notes with it merged in, against the lesson's evidence (notes already
 * stored are read with storedResult). Each section starts at its earliest cited evidence (within 3
 * s) and may cite later evidence too, so one section can cover a whole idea.
 *
 * @param {string|object} input The answer, as JSON text (a code fence around it is removed) or
 *   parsed.
 * @param {import('../shared/types.js').Lesson} session The lesson it must rest on.
 * @param {object} [options] What to accept.
 * @param {boolean} [options.allowNoSections=false] Accept a chunk answer that adds nothing to notes
 *   that already exist.
 * @returns {import('../shared/types.js').NoteResult} The checked result.
 * @throws {Error} When the answer is invalid, in English: the reason goes back to the AI.
 */
// English only: why an answer was rejected goes back to the AI with the next request (ai-runner.js,
// inference.js correctionNote), so these errors never change with the interface's language.
export function validateResult(input, session, { allowNoSections = false } = {}) {
  const result =
    typeof input === 'string' ? JSON.parse(input.replace(/^```(?:json)?\s*|\s*```$/g, '')) : input;
  if (!result || result.sessionId !== session.id)
    throw Error('This result belongs to a different lesson session.');
  if (
    typeof result.summary !== 'string' ||
    !Array.isArray(result.sections) ||
    (!result.sections.length && !allowNoSections)
  )
    throw Error('A summary and at least one timestamped section are required.');
  if (!session.cues.length && !session.frames.length)
    throw Error('No source evidence is available. Collect captions, audio or screenshots.');
  const evidence = [
    ...session.cues,
    ...session.frames.map(f => ({ id: f.id, start: f.seconds, end: f.seconds, visual: true }))
  ];
  // The lecture is as long as its player says, or as far as its evidence goes: a player can report
  // a shorter length later (0 while it loads), and no answer may be refused for that.
  const end = Number.isFinite(session.duration)
    ? evidence.reduce((last, c) => Math.max(last, c.end || 0), session.duration)
    : Infinity;
  const validTime = t => Number.isFinite(t) && t >= 0 && t <= end + 1;
  const near = (t, c) => t >= c.start - 3 && t <= c.end + 3;
  for (const section of result.sections) {
    if (
      !validTime(section.seconds) ||
      typeof section.heading !== 'string' ||
      typeof section.body !== 'string'
    )
      throw Error('Each section needs a valid timestamp, heading, and body.');
    if (
      !evidence.some(
        c => near(section.seconds, c) && (!c.visual || section.evidenceIds?.includes(c.id))
      )
    )
      throw Error(
        `No caption evidence near ${timestamp(section.seconds)}. Use an evidenced timestamp.`
      );
    if (!section.evidenceIds) continue;
    const cited = Array.isArray(section.evidenceIds)
      ? section.evidenceIds.map(id => evidence.find(c => c.id === id))
      : [];
    if (!cited.length || cited.some(c => !c))
      throw Error('A section cites missing evidence. Cite only ids from the supplied evidence.');
    const first = cited.reduce((a, b) => (b.start < a.start ? b : a));
    if (!near(section.seconds, first))
      throw Error(
        "A section's seconds must be the start of its earliest cited evidence, within 3 seconds."
      );
  }
  const ids = new Set(session.frames.map(f => f.id));
  if (
    !Array.isArray(result.screenshots) ||
    result.screenshots.some(s => !ids.has(s.id) || typeof s.caption !== 'string')
  )
    throw Error('Screenshots must refer to captured frame IDs and include captions.');
  if (new Set(result.screenshots.map(s => s.id)).size !== result.screenshots.length)
    throw Error('Screenshot IDs must not be repeated.');
  for (const image of result.screenshots)
    if (image.sectionId && !result.sections.some(s => s.id === image.sectionId))
      throw Error('A screenshot refers to a missing note section.');
  for (const key of ['questions', 'uncertainties'])
    if (!Array.isArray(result[key]) || result[key].some(x => typeof x !== 'string'))
      throw Error(`${key} must be a list of strings.`);
  return result;
}

/** The most items in a list, and characters in a text, that stored notes may hold. */
const STORED_ITEMS = 10000,
  STORED_TEXT = 1000000;
/**
 * The notes of a lesson Lectrail itself stored, checked for shape and size only, so a note can be
 * drawn, saved and backed up. The times and the evidence were checked when the AI answered
 * (validateResult) and are not checked again here: a player can report a shorter length later, and
 * a lecture's captions can change, and neither may stop the note or the whole backup. It also reads
 * notes from a backup file, which anyone can write by hand.
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @returns {import('../shared/types.js').NoteResult} Its notes.
 * @throws {Error} When they are damaged.
 */
export function storedResult(session) {
  const result = session?.result,
    isText = value => typeof value === 'string' && value.length <= STORED_TEXT,
    maybeText = value => value === undefined || value === null || isText(value),
    listOf = (value, valid) =>
      Array.isArray(value) && value.length <= STORED_ITEMS && value.every(valid),
    maybeList = (value, valid) => value === undefined || value === null || listOf(value, valid),
    frames = new Set((session?.frames || []).map(f => f?.id));
  const sound =
    !!result &&
    typeof result === 'object' &&
    result.sessionId === session.id &&
    isText(result.summary) &&
    listOf(
      result.sections,
      x =>
        !!x &&
        Number.isFinite(x.seconds) &&
        x.seconds >= 0 &&
        maybeText(x.id) &&
        isText(x.heading) &&
        isText(x.body) &&
        maybeList(x.evidenceIds, isText)
    ) &&
    // The note reads each image's time from its frame.
    listOf(
      result.screenshots,
      x => !!x && frames.has(x.id) && isText(x.caption) && maybeText(x.sectionId)
    ) &&
    listOf(result.questions, isText) &&
    listOf(result.uncertainties, isText) &&
    maybeList(result.terms, x => !!x && isText(x.term) && isText(x.definition)) &&
    maybeList(result.tags, isText);
  if (!sound)
    throw Error(
      t(
        'The saved notes of “{lesson}” are damaged. Open Note history to restore an earlier version.',
        { lesson: session?.lesson }
      )
    );
  return result;
}

/**
 * Whether a section is drawn only from screenshots, with no narration. It gets a short label
 * instead of asking the model for a disclaimer.
 *
 * @param {import('../shared/types.js').NoteSection} section The section.
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @returns {boolean} True when it cites frames and no cue.
 */
export function visualOnly(section, session) {
  const frames = new Set((session.frames || []).map(f => f.id));
  return (
    !!section.evidenceIds?.length &&
    section.evidenceIds.every(id => frames.has(id)) &&
    !section.evidenceIds.some(id => (session.cues || []).some(c => c.id === id))
  );
}

/**
 * A curriculum number as at least two digits ("06", "32", "112").
 *
 * @param {unknown} n The number; anything not a whole number from 0 counts as 1.
 * @returns {string} The digits.
 */
const two = n =>
  String(Number.isInteger(Number(n)) && Number(n) >= 0 ? Number(n) : 1).padStart(2, '0');
/**
 * Where a lecture stands in the vault's layout: the subject is the Category; numbers are two digits
 * from the platform's curriculum. A lecture's place in its section names its file; Udemy's
 * course-wide number is {lectureNumber}. Without numbers a lecture is 01/<order>. The vault's
 * folders and the note's frontmatter (renderLesson) both take these, so they always agree.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @returns {{ category: string, section: string, sectionNumber: string, lectureInSection: string,
 *   lectureNumber: string, sectionName: string, lectureName: string }} `sectionName` and
 *   `lectureName` are as the frontmatter names them, such as "04 Middleware".
 */
export function lecturePlace(s) {
  const values = {
    category: s.subject || 'Unsorted',
    section: s.module || 'Lectures',
    sectionNumber: two(s.sectionNumber ?? 1),
    lectureInSection: two(s.lectureInSection || s.lectureNumber || s.order || 1),
    lectureNumber: two(s.lectureNumber || s.lectureInSection || s.order || 1)
  };
  return {
    ...values,
    // As the template's frontmatter names them: "04 Middleware", "06 Custom Middleware Class".
    sectionName: `${values.sectionNumber} ${values.section}`,
    lectureName: `${values.lectureInSection} ${s.lesson}`
  };
}
/**
 * A path from a pattern of Preferences. Each part is made a safe name.
 *
 * @param {string} pattern Folders split by `/`, with `{fields}` (settings.js PATTERN_FIELDS).
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @returns {string} The path.
 * @throws {Error} For an unknown field.
 */
export function patternPath(pattern, s) {
  const { category, section, sectionNumber, lectureInSection, lectureNumber } = lecturePlace(s);
  // The fields are settings.js PATTERN_FIELDS.
  // English only: folder and file names, which stay as they are in every language.
  const values = {
    platform: s.platform,
    course: s.course,
    courseId: s.courseId,
    module: s.module || 'Lessons',
    lesson: s.lesson,
    lessonId: s.lessonId,
    subject: s.subject || 'Unsorted',
    path: s.learningPath || 'Independent learning',
    order: String(s.order || 1).padStart(3, '0'),
    category,
    section,
    sectionNumber,
    lectureInSection,
    lectureNumber
  };
  return pattern
    .split('/')
    .map(part =>
      safeName(
        part.replace(/\{(\w+)\}/g, (_m, key) => {
          if (!Object.hasOwn(values, key))
            throw Error(t('Unknown path field: {field}', { field: key }));
          return safeName(values[key], 'Untitled', 65);
        }),
        'Untitled',
        180
      )
    )
    .join('/');
}
/**
 * The course folder of a lesson, inside the root.
 *
 * @param {import('../shared/types.js').Lesson} session The lesson.
 * @param {Partial<import('../shared/types.js').Settings>} [settings=DEFAULTS] For folderPattern.
 * @returns {string} The path.
 */
function lessonFolder(session, settings = DEFAULTS) {
  return patternPath(settings.folderPattern || DEFAULTS.folderPattern, session);
}

/**
 * A lesson's note name, without ".md".
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @param {Partial<import('../shared/types.js').Settings>} [settings=DEFAULTS] For notePattern.
 * @returns {string} The name.
 */
function lessonBasename(s, settings = DEFAULTS) {
  return patternPath(settings.notePattern || DEFAULTS.notePattern, s);
}
/**
 * The vault's layout: inside the root, a course's folder holds its index, a folder per section with
 * the lecture notes, the screenshots, snips and transcripts, the Gemini Notebook sources and the
 * flashcards. These names are the course's own.
 */
export const COURSE_FILES = Object.freeze({
  index: '_Course.md',
  attachments: '_attachments',
  notebook: '_notebook',
  flashcards: '_flashcards'
});
/**
 * Where a lecture's note goes, by the patterns in Preferences. The vault writer adds " (2)" when
 * another lecture already has that name (vault.js).
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @param {Partial<import('../shared/types.js').Settings>} [settings=DEFAULTS] root, folderPattern,
 *   sectionPattern and notePattern.
 * @returns {{ course: string, folder: string, name: string }} The course's folder inside the root,
 *   the note's folder (the section's inside it, or the course's own when sectionPattern is empty)
 *   and the note's name without ".md".
 */
export function notePlace(s, settings = DEFAULTS) {
  const course = `${safeName(settings.root || DEFAULTS.root)}/${lessonFolder(s, settings)}`,
    pattern = settings.sectionPattern ?? DEFAULTS.sectionPattern;
  let section = pattern ? patternPath(pattern, s) : '';
  // A section's folder is never one of the course's own.
  if (
    [COURSE_FILES.attachments, COURSE_FILES.notebook, COURSE_FILES.flashcards].includes(
      section.toLowerCase()
    )
  )
    section += ' (section)';
  return {
    course,
    folder: section ? `${course}/${section}` : course,
    name: lessonBasename(s, settings)
  };
}
/**
 * The key of a lecture in a course, as course exports count it (consolidateLessons): its recordings
 * share one note in the vault.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @returns {string} `<platform>:<courseId>:<lesson>`.
 */
export const lectureKey = s => `${s.platform}:${s.courseId}:${s.lessonId || s.identity || s.id}`;
/**
 * A course title as the tag `course/<slug>` names it: lower case, every run of characters other
 * than letters and digits (of any script, as Obsidian tags allow) a hyphen, at most 60 characters.
 *
 * @param {string} title The title.
 * @returns {string} The slug, or `untitled`.
 */
export function courseSlug(title) {
  const slug = String(title ?? '')
    .normalize('NFKC')
    .toLowerCase()
    .replace(/[^\p{L}\p{M}\p{N}]+/gu, '-')
    .replace(/^-+/, '')
    .slice(0, 60)
    .replace(/-+$/, '');
  return slug || 'untitled';
}
/**
 * The note's `status` (its frontmatter): 'final' once Lectrail has nothing more to add to the
 * lecture's notes on its own, else 'draft'. A lecture recorded here is final once it was left
 * (session.left: its video ended, the next lecture began, another lecture started, or its tab or
 * capture closed) and, with AI notes on for it, nothing still waits for them: every caption and
 * screenshot it recorded went into a draft, no Hybrid stretch waits for its rewrite, and with the
 * cleanup pass on, the cleanup ran on the notes as they are. A source that isn't recorded (an
 * imported document) is never left, so it is final once nothing waits. Recording the lecture again
 * makes it a draft until it is left again.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @param {Partial<import('../shared/types.js').Settings>} [settings=DEFAULTS] The lecture's
 *   settings.
 * @returns {'draft'|'final'} The status.
 */
export function noteStatus(s, settings = DEFAULTS) {
  if (recordedLecture(s) && !s.left) return 'draft';
  if (!aiNotesOn(settings)) return 'final';
  const used = new Set(s.processedFrameIds || []),
    waiting =
      pendingCues({ ...s, cues: s.cues || [] }).length > 0 ||
      (s.frames || []).some(f => !f.excluded && !used.has(f.id)),
    rewrite = draftSectionIds(s).length > 0,
    cleanup =
      cleanupLesson(settings, s) &&
      cleanupWindow(s).length > 0 &&
      !(s.cleanedAt && s.cleanupFor === evidenceMark(s));
  return waiting || rewrite || cleanup ? 'draft' : 'final';
}
/**
 * Text safe inside a Markdown line: brackets, backslashes and line breaks become spaces.
 *
 * @param {unknown} s The text.
 * @returns {string} The text on one line.
 */
export function escapeMarkdown(s) {
  // eslint-disable-next-line no-useless-escape -- keep the existing regex unchanged
  return String(s).replace(/[\[\]\\\n\r]/g, ' ');
}
/**
 * A value as a quoted YAML string.
 *
 * @param {unknown} value The value.
 * @returns {string} Quoted and escaped.
 */
const yaml = value => JSON.stringify(String(value));
/**
 * A web address as a Markdown link's target. The page gives the address, and the URL parser leaves
 * parentheses as they are, so one in it would end the link early and turn the rest into Markdown
 * (an image that loads from anywhere, a wikilink): parentheses, angle brackets, spaces and control
 * characters are percent-encoded. An address from the URL parser (sourceLink) has every other
 * character it needs encoded already, non-ASCII included.
 *
 * @param {string} url The address.
 * @returns {string} The encoded address.
 */
export const markdownUrl = url =>
  String(url).replace(
    // eslint-disable-next-line no-control-regex -- control characters are among those encoded
    /[()<>\u0000-\u0020\u007f]/g,
    c => '%' + c.charCodeAt(0).toString(16).toUpperCase().padStart(2, '0')
  );

/**
 * Screenshots and snips the learner took, by the frame's `reason`. They always reach the note,
 * whether or not the AI chose them; one the learner excluded stays out.
 */
// English only: stored with the screenshot and compared here.
export const OWN_FRAMES = Object.freeze({ manual: 'Manual capture', snip: 'Region snip' });
const OWN_REASONS = new Set(Object.values(OWN_FRAMES));
/**
 * Whether a frame is the learner's own screenshot or snip, not excluded.
 *
 * @param {import('../shared/types.js').Frame|null|undefined} f The frame.
 * @returns {boolean} True when it is.
 */
export const ownFrame = f => !!f && !f.excluded && OWN_REASONS.has(f.reason);
/**
 * The images a note shows, in time order: the AI's choices (as noteImages places them) and each
 * screenshot or snip of the learner's that the AI didn't choose, marked `own`. Each of the
 * learner's own goes to the section whose time it falls in (the last section starting at or before
 * it, else the first); placeImages then puts it beside the nearest bullet. With no section (Note
 * mode Off, or no notes yet) it has none, and the note lists it by time. The vault note, the panel,
 * the printable export and the Gemini Notebook source use this one list.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @param {import('../shared/types.js').NoteResult} [r] Its notes; `s.result` by default.
 * @param {string} [language] The lecture's Note language, for the captions of the learner's own
 *   ("My screenshot").
 * @returns {{ id: string, caption: string, sectionId: string, own?: boolean }[]} The images.
 */
export function noteScreenshots(s, r = s?.result, language) {
  return noteImages(s, r, language).shown;
}
/**
 * noteScreenshots' list, and the AI's images it leaves out. It is worked out each time the note is
 * drawn: the lesson's evidence and the AI's choices are never changed, so an image left out is
 * still there to redraft from.
 * - An image the AI chose goes to the section whose time span holds its moment (from its time to
 *   the next section's), the rule the learner's own follow, when it was put in another.
 * - Of the AI's images in one section whose captions describe the same picture (sameCaption), such
 *   as frames taken while code was being typed, only the latest stays: the settled one.
 * - The list is in time order.
 * A section the learner edited keeps the images it has and gets no other. The learner's own
 * screenshots and snips (ownFrame), even ones the AI chose and captioned, are never moved or left
 * out.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @param {import('../shared/types.js').NoteResult} [r] Its notes; `s.result` by default.
 * @param {string} [language] The lecture's Note language.
 * @returns {{ shown: { id: string, caption: string, sectionId: string, own?: boolean }[], hidden:
 *   object[] }} `hidden` are the AI's images left out, which count as unused.
 */
export function noteImages(s, r = s?.result, language) {
  const sections = (r?.sections || []).filter(x => x.id).sort((a, b) => a.seconds - b.seconds),
    frames = new Map((s?.frames || []).map(f => [f.id, f])),
    edited = new Set(s?.userEditedSectionIds || []),
    timeOf = image => Number(frames.get(image.id)?.seconds),
    sectionAt = seconds => (sections.findLast(x => x.seconds <= seconds) || sections[0])?.id || '',
    // Images these rules may move or leave out.
    free = image =>
      !ownFrame(frames.get(image.id)) && !!image.sectionId && !edited.has(image.sectionId);
  const chosen = (r?.screenshots || []).map(image => {
    const at = timeOf(image),
      home = Number.isFinite(at) ? sectionAt(at) : '';
    return free(image) && home && home !== image.sectionId && !edited.has(home)
      ? { ...image, sectionId: home }
      : image;
  });
  const shown = [],
    hidden = [];
  chosen.forEach((image, i) => {
    const at = timeOf(image),
      later =
        free(image) &&
        Number.isFinite(at) &&
        chosen.some((other, j) => {
          const then = timeOf(other);
          return (
            j !== i &&
            other.sectionId === image.sectionId &&
            free(other) &&
            (then > at || (then === at && j > i)) &&
            sameCaption(other.caption, image.caption)
          );
        });
    (later ? hidden : shown).push(image);
  });
  const shownIds = new Set(chosen.map(f => f.id)),
    say = noteTexts(language);
  const own = (s?.frames || [])
    .filter(f => ownFrame(f) && !shownIds.has(f.id))
    .map(f => ({
      id: f.id,
      caption: f.reason === OWN_FRAMES.snip ? say.mySnip : say.myScreenshot,
      sectionId: sectionAt(f.seconds),
      own: true
    }));
  const at = image => ({ image, at: timeOf(image) });
  return {
    shown: [...shown, ...own]
      .map(at)
      .sort((a, b) =>
        Number.isFinite(a.at) && Number.isFinite(b.at)
          ? a.at - b.at
          : Number.isFinite(b.at) - Number.isFinite(a.at)
      )
      .map(x => x.image),
    hidden
  };
}

/**
 * A screenshot as an Obsidian embed: its file (the course's _attachments/<id>.jpg) by name, with
 * the caption as its alt text. A bar would end the alt text, so it becomes a dash.
 *
 * @param {{ id: string }} frame The frame.
 * @param {string} [caption=''] The caption.
 * @returns {string} The embed.
 */
export const embed = (frame, caption = '') => {
  const alt = String(caption).replace(/\|/g, '-').trim();
  return `![[${frame.id}.jpg${alt ? '|' + alt : ''}]]`;
};

/**
 * A moment as a note names it: a time in a video, a page or passage in a document.
 *
 * @param {import('../shared/types.js').Lesson|null|undefined} s The lesson.
 * @param {number} seconds Video seconds, or the page or passage number of a document.
 * @param {object} say The note's words (note-language.js noteTexts).
 * @returns {string} The name of the moment.
 */
export const noteMoment = (s, seconds, say) =>
  !s?.sourceKind || s.sourceKind === 'video'
    ? timestamp(seconds)
    : s.sourceKind === 'pdf'
      ? say.page(seconds)
      : say.passage(seconds);

/**
 * The lesson's note as Markdown. It follows one lecture template where the data exists: Summary,
 * Key ideas (one `### Heading [mm:ss]` per section, the time a link to that moment), Code (the
 * final version of each file or snippet, code-part.js), Key terms, Review questions, Needs
 * verification, Related (links to related notes, related.js), then My notes. A part a profile
 * turned off (settings.noteParts, from effectiveSettings) is left out even when the lecture still
 * holds some of it.
 *
 * The words around the notes (headings, notices, "Image at") are in the lecture's Note language,
 * settings.language (note-language.js); the frontmatter and the My notes markers never change.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @param {Partial<import('../shared/types.js').Settings> & { noteParts?: object, evidenceLines?:
 *   boolean }} [settings=DEFAULTS] The lecture's settings.
 * @param {object} [options] Which form to write.
 * @param {boolean} [options.images=true] False leaves out every image (the source pack describes
 *   images in words).
 * @param {boolean} [options.text=false] The note's body in words, for a Gemini Notebook source
 *   (notebook-source.js): no frontmatter, title or My notes (the source marks those itself), each
 *   time plain text like [7:40] and each image a sentence, [Image at 7:40: its caption]; the Code
 *   part (the source holds every block of Key ideas already) and the vault links are left out.
 * @param {boolean} [options.code=!text] False leaves the Code part out of a vault-style note too
 *   (the course export for Gemini Notebook, vault.js courseMarkdown).
 * @returns {string} The Markdown.
 * @throws {Error} When the lesson has no note yet, or its stored notes are damaged.
 */
export function renderLesson(
  s,
  settings = DEFAULTS,
  { images = true, text = false, code = !text } = {}
) {
  if (!hasNotes(s)) throw Error(t('Write personal notes or generate study notes first.'));
  const say = noteTexts(settings?.language),
    { headings } = say,
    r = s.result
      ? storedResult(s)
      : {
          summary: say.noNotes,
          sections: [],
          screenshots: [],
          questions: [],
          uncertainties: []
        },
    parts = noteParts(settings);
  // The notices live in the frontmatter: the share of the captions sent
  // that the notes cover (the study window's Coverage line, as a number; null until any were
  // sent), and, off YouTube, a flag that timestamp links need Lectrail to seek the player.
  const coverage = noteCoverage(s)?.percent ?? 'null',
    place = lecturePlace(s),
    video = !s.sourceKind || s.sourceKind === 'video',
    // The course's tag, then the learner's tags, then the topic tags the cleanup pass wrote (cleanup.js),
    // each once.
    tags = [...new Set([`course/${courseSlug(s.course)}`, ...(s.tags || []), ...(r.tags || [])])];
  // The template's fields first, then Lectrail's other ones (the subject is the category, so there
  // is no subject line, though the {subject} pattern field exists). The platform's course-wide
  // lecture number and the video's length are written only when known.
  const front = [
    `course: ${yaml(s.course)}`,
    `category: ${yaml(place.category)}`,
    `platform: ${yaml(s.platform)}`,
    `section: ${yaml(place.sectionName)}`,
    `lecture: ${yaml(place.lectureName)}`,
    ...(Number.isInteger(s.lectureNumber) && s.lectureNumber > 0
      ? [`lecture_number: ${s.lectureNumber}`]
      : []),
    `url: ${yaml(s.url)}`,
    ...(video && Number.isFinite(s.duration) && s.duration > 0
      ? [`duration: ${yaml(timestamp(s.duration))}`]
      : []),
    `tags: ${JSON.stringify(tags)}`,
    `status: ${yaml(noteStatus(s, settings))}`,
    `lesson: ${yaml(s.lesson)}`,
    `source: ${yaml(s.url)}`,
    `session_id: ${yaml(s.id)}`,
    `learning_path: ${yaml(s.learningPath || '')}`,
    `concepts: ${JSON.stringify(s.concepts || [])}`,
    `watched: ${!!s.watched}`,
    `reviewed: ${!!s.reviewed}`,
    `revision: ${s.noteRevision || 0}`,
    `coverage: ${coverage}`,
    ...(s.platform !== 'youtube' ? ['seek_needs_lectrail: true'] : []),
    `updated: ${yaml(s.noteUpdated || s.updated)}`
  ];
  let md = `${text ? '' : `---\n${front.join('\n')}\n---\n\n# ${s.lesson}\n\n`}${r.summary.trim() ? `## ${headings.summary}\n\n${r.summary}\n\n` : ''}`;
  const momentAt = seconds => noteMoment(s, seconds, say);
  // An image is an Obsidian embed by its file name: Obsidian
  // finds the file anywhere in the vault (screenshot names are unique), where a relative
  // `../_attachments/…` link often isn't found and shows as text. Not inside a link either, which
  // Live Preview doesn't draw. The line under it links its moment in the lesson, then its caption
  // in italics. An image that was nowhere to be found when the note was saved (vault.js
  // saveToVault) leaves only that line.
  const lost = new Set(s.lostImages || []);
  const imageMarkdown = selected => {
    const f = s.frames.find(f => f.id === selected.id),
      caption = escapeMarkdown(selected.caption).replace(/\s+/g, ' ').trim();
    if (text) return `${inWords(say, say.imageAt(momentAt(f.seconds)), caption)}\n\n`;
    return `${lost.has(f.id) ? '' : `${embed(f, caption)}\n\n`}[\\[${momentAt(f.seconds)}\\]](${markdownUrl(sourceLink(s, f.seconds))})${caption ? ` *${caption.replace(/\*/g, '\\*')}*` : ''}\n\n`;
  };
  const shown = images ? noteScreenshots(s, r, say.code) : [];
  if (r.sections.length) md += `## ${headings.ideas}\n\n`;
  for (const section of r.sections) {
    // The section's images sit beside the bullets they illustrate (inference.js placeImages).
    const placed = placeImages(
      section,
      shown.filter(f => f.sectionId && f.sectionId === section.id),
      s
    );
    // The time is a link in square brackets, written `[\[02:15\]](link)` so it reads as the
    // template's `[02:15]` and is never taken for a wikilink (`[[`) in Obsidian.
    const at = momentAt(section.seconds);
    md += text
      ? `### ${section.heading} [${at}]\n\n`
      : `### ${section.heading} [\\[${at}\\]](${markdownUrl(sourceLink(s, section.seconds, s.sourceKind === 'pdf' ? section.seconds : undefined))})\n\n`;
    for (const selected of placed.start) md += imageMarkdown(selected);
    for (const part of placed.parts) {
      md += `${part.text}\n\n`;
      for (const selected of part.images) md += imageMarkdown(selected);
    }
    if (visualOnly(section, s)) md += `_${say.screenOnly}_\n\n`;
    if (s.userEditedSectionIds?.includes(section.id)) md += `_${say.edited}_\n\n`;
    if (settings?.evidenceLines === true && section.evidenceIds?.length)
      md += `${say.evidence}${say.colon} ${section.evidenceIds.join(', ')}\n\n`;
  }
  for (const selected of shown.filter(f => !f.sectionId && !f.own)) md += imageMarkdown(selected);
  // The final version of each file or snippet, each with the moment of the section it is in.
  const finals = parts.code && code ? codePart(r.sections) : [];
  if (finals.length)
    md += `## ${headings.code}\n\n${finals
      .map(
        c =>
          `**${c.name ? '`' + c.name + '`' : c.label}** [\\[${momentAt(c.seconds)}\\]](${markdownUrl(sourceLink(s, c.seconds, s.sourceKind === 'pdf' ? c.seconds : undefined))})${c.versions > 1 ? ` · ${say.versions(c.versions)}` : ''}\n\n${c.text}\n\n`
      )
      .join('')}`;
  // The learner's screenshots outside any section (Note mode Off): one line each, its time and the image.
  const listed = shown.filter(f => !f.sectionId && f.own);
  if (listed.length)
    md += `## ${headings.screenshots}\n\n${listed
      .map(selected => {
        const f = s.frames.find(f => f.id === selected.id),
          caption = escapeMarkdown(selected.caption).replace(/\s+/g, ' ').trim();
        return text
          ? `- ${inWords(say, say.imageAt(timestamp(f.seconds)), caption)}`
          : `- [${timestamp(f.seconds)}](${markdownUrl(sourceLink(s, f.seconds))}) ${lost.has(f.id) ? caption : embed(f, caption)}`;
      })
      .join('\n')}\n\n`;
  // The key terms the cleanup pass wrote (cleanup.js).
  if (parts.terms && r.terms?.length)
    md += `## ${headings.terms}\n\n${r.terms.map(x => `- ${boldLabel(say, x.term)} ${x.definition}`).join('\n')}\n\n`;
  if (parts.questions && r.questions.length)
    md += `## ${headings.questions}\n\n${r.questions.map((x, i) => `${i + 1}. ${x}`).join('\n')}\n\n`;
  if (parts.doubts && r.uncertainties.length)
    md += `## ${headings.doubts}\n\n${r.uncertainties.map(x => '- ' + x).join('\n')}\n\n`;
  if (text) return md;
  // Links to related notes saved in the vault (related.js, picked when the note was saved).
  if (s.relatedNotes?.length)
    md += `## ${headings.related}\n\n${s.relatedNotes
      .map(note => `- ${wikilink(note)}${note.course ? ` · ${note.course}` : ''}`)
      .join('\n')}\n\n`;
  // Last, so the notes AI wrote never sit inside it; vault.js reads it back by its markers.
  md += `## ${headings.own}\n\n<!-- lectrail:personal:start -->\n${s.personalNotes || ''}\n<!-- lectrail:personal:end -->\n`;
  return md;
}

/**
 * How much of the captioned speech sent for notes the notes account for: cues a section cites or
 * the model skipped as filler (inference.js applyDraft). Cues left out are counted against it,
 * whether they still wait for another chance (carriedCueIds) or were recorded as uncovered.
 * Weighted by caption time.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @returns {{ percent: number|null, stretches: number[][], skipped: number, unusedFrames: number
 *   }|null} `percent` is null before any caption was sent; `stretches` lists the uncovered spans in
 *   video seconds, nearby cues joined; `unusedFrames` counts screenshots drafted without speech
 *   that the notes neither cite nor show, and the AI's images the note leaves out as
 *   near-duplicates (noteImages). Null before anything was sent.
 */
export function noteCoverage(s) {
  const sent = new Set([...(s.processedCueIds || []), ...(s.carriedCueIds || [])]),
    cited = new Set((s.result?.sections || []).flatMap(section => section.evidenceIds || [])),
    images = noteImages(s),
    shown = new Set(images.shown.map(f => f.id)),
    hidden = new Set(images.hidden.map(f => f.id)),
    skipped = new Set(s.skippedCueIds || []),
    unused = new Set(s.unusedFrameIds || []);
  const cues = (s.cues || []).filter(c => sent.has(c.id)),
    unusedFrames = (s.frames || []).filter(
      f =>
        !f.excluded &&
        !shown.has(f.id) &&
        (hidden.has(f.id) || (unused.has(f.id) && !cited.has(f.id)))
    ).length;
  if (!cues.length && !unusedFrames) return null;
  const length = list => spans(list).reduce((n, [a, b]) => n + (b - a), 0),
    missing = cues.filter(c => !cited.has(c.id) && !skipped.has(c.id));
  const total = length(cues),
    left = length(missing);
  return {
    percent: !cues.length ? null : total ? Math.floor(((total - left) / total) * 100) : 100,
    stretches: spans(missing, 3),
    skipped: cues.filter(c => skipped.has(c.id)).length,
    unusedFrames
  };
}
/**
 * The coverage line's word on a player that blocked screenshots (live.js screenSeen).
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @returns {string} The sentence with a trailing space, or '' when it never did.
 */
export function screenshotCoverageText(s) {
  if (!s.screenshotsBlocked) return '';
  return `${
    screenshotsBlocked(s.screenshotsBlocked)
      ? t('Screenshots were blocked by this player, so notes come from captions.')
      : t('Screenshots were blocked by this player for part of the lesson.')
  } `;
}
/**
 * The coverage line of the study window (workbench.js #coverage): the share of captions the notes
 * cover, the stretch left out when it is short enough to name, and screenshots drafted without
 * speech that the notes don't use.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @returns {string} The line with a trailing space, or '' before anything was sent.
 */
export function noteCoverageText(s) {
  const notes = noteCoverage(s);
  if (!notes) return '';
  const video = !s.sourceKind || s.sourceKind === 'video',
    parts = [];
  if (notes.percent !== null) {
    parts.push(
      video
        ? t('Notes cover about {percent}% of the captions sent so far.', notes)
        : t('Notes cover about {percent}% of the source passages sent so far.', notes)
    );
    const { stretches } = notes;
    if (
      video &&
      notes.percent < 100 &&
      stretches.length &&
      stretches.length <= 2 &&
      stretches.every(([a, b]) => b - a <= 90)
    )
      parts.push(
        t('Not in the notes: {stretches}.', {
          stretches: stretches.map(([a, b]) => `${timestamp(a)}–${timestamp(b)}`).join(', ')
        })
      );
  }
  if (notes.unusedFrames)
    parts.push(
      tn(notes.unusedFrames, {
        one: '{n} screenshot not used in the notes.',
        other: '{n} screenshots not used in the notes.'
      })
    );
  return parts.join(' ') + ' ';
}
/**
 * Time spans covered by cues, merged where they overlap or lie within `gap` seconds.
 *
 * @param {import('../shared/types.js').Cue[]} cues The cues.
 * @param {number} [gap=0] Seconds.
 * @returns {number[][]} [start, end] pairs in order.
 */
function spans(cues, gap = 0) {
  const out = [];
  for (const [a, b] of cues
    .map(c => [Number(c.start) || 0, Math.max(Number(c.start) || 0, Number(c.end) || 0)])
    .sort((x, y) => x[0] - y[0])) {
    const last = out.at(-1);
    if (last && a <= last[1] + gap) last[1] = Math.max(last[1], b);
    else out.push([a, b]);
  }
  return out;
}

/**
 * Whether a sampled lecture title is only a stand-in for the lecture's own: the course title, or
 * the document title the page fell back on (content.js lessonProvisional). A lecture named this way
 * keeps a provisional title until the page shows its own (engine.js updateTitle).
 *
 * @param {{ lesson?: string, course?: string, lessonProvisional?: boolean }|null|undefined} sample
 *   A sample of the page, or a stored lesson.
 * @returns {boolean} True for a stand-in or a missing title.
 */
export const provisionalTitle = sample =>
  !String(sample?.lesson || '').trim() ||
  sample.lessonProvisional === true ||
  // A video on its own is named after itself, which the page says by marking it not provisional.
  (sample.lessonProvisional !== false &&
    sample.lesson.trim() === String(sample.course || '').trim());

/**
 * The title a lecture starts recording with (workbench.js start). A title the learner typed wins.
 * Otherwise a saved lecture keeps its title, unless that title is only a stand-in, and a new one
 * takes the freshest sample's title. A stand-in is kept provisional (pendingTitle, marked standIn)
 * so the engine replaces it once the page shows the lecture's own title (updateTitle).
 *
 * @param {object} options What is known.
 * @param {string} [options.typed=''] The form's title.
 * @param {string} [options.detected=''] The title the form was filled with, so an unchanged form is
 *   not the learner's.
 * @param {object} options.sample The page's sample.
 * @param {object|null} [options.stored=null] The saved lesson.
 * @param {string} [options.module=''] The section's title.
 * @returns {{ lesson: string, pendingTitle?: object }} The title, and what may replace it.
 */
export function startingTitle({ typed = '', detected = '', sample, stored = null, module = '' }) {
  const own = String(typed).trim();
  if (own && own !== detected) return { lesson: own };
  if (stored && !provisionalTitle(stored)) return { lesson: stored.lesson };
  if (!provisionalTitle(sample)) return { lesson: sample.lesson };
  const lesson = (stored ? stored.lesson : own) || sample.lesson;
  return {
    lesson,
    pendingTitle: { lesson, numbers: {}, provisional: lesson, module, standIn: true }
  };
}

/**
 * The section and lecture numbers the platform shows (content.js), for the vault layout.
 *
 * @param {object} sample A sample of the page.
 * @returns {{ sectionNumber?: number, lectureNumber?: number, lectureInSection?: number }} Only the
 *   valid ones; a section may be 0 (LinkedIn Learning's unnumbered intro chapter).
 */
export function lecturePosition(sample) {
  const position = {};
  // A section may be 0: LinkedIn Learning's unnumbered intro chapter.
  for (const key of ['sectionNumber', 'lectureNumber', 'lectureInSection'])
    if (Number.isInteger(sample[key]) && sample[key] > (key === 'sectionNumber' ? -1 : 0))
      position[key] = sample[key];
  return position;
}
/**
 * A lecture's order, which numbers its note ({order}): one the learner set; else the lecture number
 * the platform shows (Udemy's course-wide "32. Title", a playlist's index); else the next number
 * after the course's other lectures, marked provisional so the platform's number replaces it once
 * the page shows it (updateTitle).
 *
 * @param {object|null|undefined} sample The page's sample.
 * @param {import('../shared/types.js').Lesson|null|undefined} known The lecture as recorded before,
 *   if it was.
 * @param {import('../shared/types.js').Lesson[]} [related=[]] The course's other lectures.
 * @returns {{ order: number, provisional: boolean }} At most 9999.
 */
export function lessonOrder(sample, known, related = []) {
  if (known?.order) return { order: known.order, provisional: !!known.orderProvisional };
  const { lectureNumber } = lecturePosition(sample || {});
  if (lectureNumber) return { order: Math.min(9999, lectureNumber), provisional: false };
  const next = Math.max(0, ...related.map(x => Number(x.order) || 0)) + 1;
  return { order: Math.min(9999, next), provisional: true };
}
/**
 * Whether a sample describes a lecture other than `previous`: a course player that changes lectures
 * without a page load (Udemy) shows the new address a moment before its sidebar marks the new
 * lecture, so until then it still names the previous one.
 *
 * @param {object} sample The page's sample.
 * @param {{ lesson: string, numbers?: object }} previous The lecture it may still name.
 * @returns {boolean} True when the title or a lecture number differs.
 */
export function describesNew(sample, previous) {
  if (sample.lesson && sample.lesson !== previous.lesson) return true;
  const now = lecturePosition(sample),
    before = previous.numbers || {};
  return ['lectureNumber', 'lectureInSection'].some(
    key => now[key] && before[key] && now[key] !== before[key]
  );
}
/**
 * A course's name. The course's id stands in for it while the page hasn't shown the name yet, and
 * gives way to it once it has; any other name that is stored or typed stays.
 *
 * @param {string|null|undefined} stored The stored or typed name.
 * @param {{ course?: string, courseId?: string }} page The page's sample.
 * @returns {string} The name to use.
 */
export const courseTitle = (stored, page) =>
  (stored !== page.courseId && stored) || page.course || stored || '';
/**
 * Takes the lecture's title and numbers from the page once the page describes this lecture
 * (engine.js tick). A provisional title (pendingTitle: set on auto-advance, or when a lecture
 * starts while the page shows only the course title or the document title) is replaced unless the
 * learner has changed it since. A stand-in title from the page (provisionalTitle) may improve on it
 * but keeps it provisional; the lecture's own title ends it, also when it turns out to be the
 * stand-in's own words. A lecture's numbers are filled in only from a sample that names it, never
 * replaced. The course's name comes from the page while only its id is known (courseTitle).
 *
 * @param {import('../shared/types.js').Lesson & { pendingTitle?: object, orderProvisional?: boolean
 *   }} session The lesson; changed in place.
 * @param {object} page The page's sample.
 */
export function updateTitle(session, page) {
  // The same video played from another list, or on its own (YouTube): the lesson keeps its place in
  // the course it was recorded in, and only its title may come from this page (which names the
  // course after the video too, so that name says nothing about the title).
  const elsewhere = page.courseId && session.courseId && page.courseId !== session.courseId,
    sample = elsewhere
      ? {
          ...page,
          course: '',
          module: '',
          sectionNumber: null,
          lectureNumber: null,
          lectureInSection: null
        }
      : page;
  if (!elsewhere) session.course = courseTitle(session.course, page);
  const pending = session.pendingTitle;
  if (pending) {
    const lesson = String(sample.lesson || '').trim();
    if (!lesson || lesson === String(sample.course || '').trim()) return;
    if (!describesNew(sample, pending)) {
      // The page names the lecture as the stand-in did: the title was right all along.
      if (!pending.standIn || provisionalTitle(sample) || lesson !== pending.provisional) return;
    } else {
      const title = session.lesson === pending.provisional,
        module = (session.module || '') === pending.module && !!sample.module;
      if (title) session.lesson = lesson;
      if (module) session.module = sample.module;
      if (provisionalTitle(sample)) {
        // Still a stand-in: what was replaced stays replaceable, a learner's change stays theirs.
        session.pendingTitle = {
          ...pending,
          ...(title ? { provisional: lesson } : {}),
          ...(module ? { module: sample.module } : {})
        };
        return;
      }
    }
    delete session.pendingTitle;
  } else if (sample.lesson !== session.lesson) return;
  for (const [key, value] of Object.entries(lecturePosition(sample))) session[key] ??= value;
  // A provisional order gives way to the platform's lecture number (lessonOrder).
  if (session.orderProvisional && session.lectureNumber) {
    session.order = Math.min(9999, session.lectureNumber);
    delete session.orderProvisional;
  }
}

/**
 * How much of the video the lesson's cues cover.
 *
 * @param {import('../shared/types.js').Lesson} s The lesson.
 * @returns {{ seconds: number, percent: number|null, events: string[] }} Covered seconds of video,
 *   the share of its length (null without one) and what happened while recording.
 */
export function coverageOf(s) {
  const ranges = s.cues.map(c => [c.start, c.end]).sort((a, b) => a[0] - b[0]);
  let seconds = 0,
    end = 0;
  for (const [a, b] of ranges) {
    seconds += Math.max(0, b - Math.max(a, end));
    end = Math.max(end, b);
  }
  return {
    seconds,
    percent: s.duration ? Math.min(100, Math.round((seconds / s.duration) * 100)) : null,
    events: s.events || []
  };
}

/**
 * Whether a lesson has a note: AI notes, the learner's own notes, or a screenshot or snip they
 * took.
 *
 * @param {import('../shared/types.js').Lesson|null|undefined} s The lesson.
 * @returns {boolean} True when it has one.
 */
export function hasNotes(s) {
  return !!s?.result || !!s?.personalNotes?.trim() || !!s?.frames?.some(ownFrame);
}

/**
 * The noted lessons, one per lecture: the most recently updated recording of each.
 *
 * @param {import('../shared/types.js').Lesson[]} items The lessons.
 * @returns {import('../shared/types.js').Lesson[]} In `order`.
 */
export function consolidateLessons(items) {
  const map = new Map();
  for (const s of items.filter(hasNotes)) {
    const key = lectureKey(s),
      previous = map.get(key);
    if (!previous || String(s.updated) > String(previous.updated)) map.set(key, s);
  }
  return [...map.values()].sort((a, b) => a.order - b.order);
}

/**
 * A course's lectures in groups of at most `maxWords` words (notes, My notes and captions). A
 * lecture longer than that is a group of its own.
 *
 * @param {import('../shared/types.js').Lesson[]} items The lessons.
 * @param {number} maxWords The limit.
 * @returns {import('../shared/types.js').Lesson[][]} The groups, in order.
 */
export function splitCourse(items, maxWords) {
  const groups = [];
  let group = [],
    count = 0;
  for (const s of consolidateLessons(items)) {
    const words =
      JSON.stringify(s.result).split(/\s+/).length +
      (s.personalNotes || '').split(/\s+/).length +
      s.cues.reduce((n, c) => n + c.text.split(/\s+/).length, 0);
    if (group.length && count + words > maxWords) {
      groups.push(group);
      group = [];
      count = 0;
    }
    group.push(s);
    count += words;
  }
  if (group.length) groups.push(group);
  return groups;
}
