/**
 * @file Copy diagnostics: a JSON summary for a bug report. Everything in it is built from a short
 * list of things known to be safe: counts, on/off settings, fixed choices and versions. No key,
 * token, address, name, id, caption, note or anything the learner typed can be in it, because
 * nothing is copied and then cleaned: what isn't on the list is never read into it.
 *
 * An error's text can hold a lesson's name or an AI service's own words. describeText() therefore
 * only ever gives back a sentence written in Lectrail's own code, with its values left out, or one
 * of Chrome's fixed messages; any other text is only counted. Pure: the texts come in as arguments
 * (the panel reads the files, diagnostics-panel.js).
 */
import { AI_KINDS, LOCAL_KINDS } from '../shared/jobs.js';
import { captureReport } from '../capture/capture-report.js';
import { DEFAULTS } from '../shared/settings.js';
// Plurals are looked up for a sentence read from the code, not for one written here.
import { t, tn as pluralOf } from '../shared/i18n.js';

const MAX_TASKS = 40,
  MAX_ERRORS = 20;
// English only: names as the browser gives them
const BROWSERS = ['Chrome', 'Chromium', 'Edge', 'Brave', 'Opera', 'Vivaldi'],
  SYSTEMS = ['macOS', 'Windows', 'Linux', 'Chrome OS'];
const PLATFORMS = ['youtube', 'udemy', 'coursera', 'linkedin', 'web', 'local'],
  PROVIDERS = ['claude', 'openai'],
  MODES = ['off', 'realtime', 'hybrid', 'interval'],
  KINDS = [...AI_KINDS, ...LOCAL_KINDS, 'upload'],
  TASK_STATES = ['queued', 'running', 'blocked', 'review'],
  UPLOAD_STATES = ['queued', 'uploading', 'processing', 'active', 'failed', 'changed'],
  CAPTION_SOURCES = [
    'player captions',
    'transcript panel',
    'visible captions (merged lines)',
    'visible captions (approximate time)',
    'imported transcript',
    'captions'
  ],
  SWITCHES = [
    'autoSave',
    'audio',
    'autoAdvance',
    'saveTranscripts',
    'evidenceLines',
    'flashcardDecks',
    'cleanupPass',
    'codeEscalation',
    'notebookUpload',
    'notebookPictures'
  ],
  NUMBERS = [
    'schemaVersion',
    'screenshotGap',
    'screenshotCap',
    'dailyRequestLimit',
    'noteInterval',
    'realtimeSeconds',
    'exportWords'
  ],
  CHOICES = {
    detail: ['concise', 'detailed', 'comprehensive'],
    screenshots: ['changes', 'manual', 'off'],
    exportFormat: ['markdown', 'html'],
    uploadUpdates: ['ask', 'auto'],
    noteMode: MODES,
    provider: PROVIDERS
  };

/**
 * A value from a fixed list, or `other`.
 *
 * @param {*} value What was stored.
 * @param {string[]} allowed The values the report may show.
 * @returns {string} The value or `other`.
 */
const one = (value, allowed) => (allowed.includes(value) ? value : 'other');
/**
 * A finite number, or null.
 *
 * @param {*} value What was stored.
 * @returns {number|null} The number.
 */
const number = value => (Number.isFinite(value) ? value : null);
/**
 * Whether two values have the same JSON.
 *
 * @param {*} a One.
 * @param {*} b The other.
 * @returns {boolean} True when they match.
 */
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
/**
 * Whole minutes between a moment and now, never negative.
 *
 * @param {number} at Epoch milliseconds.
 * @param {number} now Epoch milliseconds.
 * @returns {number|null} Null when `at` is not a time.
 */
const minutesSince = (at, now) =>
  Number.isFinite(at) && at > 0 ? Math.max(0, Math.round((now - at) / 60000)) : null;
/**
 * An ISO date and time in UTC, or null for any other text.
 *
 * @param {*} value What was stored.
 * @returns {string|null} The date.
 */
const isoDate = value => (/^\d{4}-\d\d-\d\dT[\d:.]+Z$/.test(value) ? value : null);
/**
 * Counts how often each value appears.
 *
 * @param {string[]} values The values.
 * @returns {Record<string, number>} The count of each.
 */
function tally(values) {
  const counts = {};
  for (const value of values) counts[value] = (counts[value] || 0) + 1;
  return counts;
}
// A model's id as the services publish them; one of the learner's own (a fine-tuned one) carries
// names.
const MODEL = /^(?:claude|gpt|text-embedding|whisper|o\d)[a-z0-9.-]{0,40}$/;
/**
 * A model's id when it is a published one, else `other`.
 *
 * @param {string} [id] The stored id.
 * @returns {string} The id or `other`.
 */
const model = id => (MODEL.test(id || '') ? id : 'other');

/* ------------------------------- Error texts ------------------------------- */

const BLANK = /\{[\w…]*\}/g;
/**
 * Removes the invisible direction marks that translated text carries.
 *
 * @param {string} text Interface text.
 * @returns {string} Without them.
 */
const unmark = text => text.replace(/[\u2066-\u2069]/g, '');
/**
 * How many letters a sentence has outside its values: how much of it is fixed.
 *
 * @param {string} text A sentence with `{name}` blanks.
 * @returns {number} The count.
 */
const letters = text => (text.replace(BLANK, '').match(/\p{L}/gu) || []).length;
// Values that are a number and say something: shown when they are one.
const FIGURES = ['status', 'n', 'number', 'seconds', 'minutes', 'percent', 'call'];
// Values that are another error's text, described the same way.
const INNER = ['message', 'error', 'reason'];
// Chrome's own messages, fixed apart from a name in the code.
const RUNTIME = [
  /^(?:Uncaught )?(?:[A-Z][a-zA-Z]*Error: )?[\w$.]{1,60} is not (?:a function|defined|iterable|a constructor)$/,
  /^(?:Uncaught )?(?:[A-Z][a-zA-Z]*Error: )?Cannot (?:read|set) properties of (?:undefined|null) \((?:reading|setting) '[\w$-]{1,60}'\)$/,
  /^Failed to fetch$/,
  /^Failed to execute '\w{1,40}' on '\w{1,40}'/,
  /^The (?:user aborted a request|operation was aborted|transaction was aborted)/,
  /^signal is aborted without reason/,
  /^A requested file or directory could not be found at the time an operation was processed/,
  /^The request is not allowed by the user agent or the platform in the current context/,
  /^Quota ?[eE]xceeded/
];

/**
 * The sentences in a module's source: every string of at least two words, its values as `{name}` (a
 * template's `${…}` as `{…}`). Comments are left out.
 *
 * @param {string} source The module's text.
 * @returns {string[]} The sentences.
 */
export function sentencesIn(source) {
  const found = [];
  /**
   * Takes the sentences out of one line or template expression.
   *
   * @param {string} code Source text without comments.
   */
  function read(code) {
    for (const [, a, b, c] of code.matchAll(
      /'((?:[^'\\]|\\.)*)'|"((?:[^"\\]|\\.)*)"|`((?:[^`\\]|\\.)*)`/g
    )) {
      const text = (a ?? b ?? c)
        .replace(/\$\{[^}]*\}/g, '{…}')
        .replace(/\\u([0-9a-fA-F]{4})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
        .replace(/\\(.)/g, '$1');
      if (letters(text) >= 8 && /\S\s+\S/.test(text)) found.push(text);
      // A template's own expressions hold sentences too.
      for (const [, inner] of (c || '').matchAll(/\$\{([^}]*)\}/g)) read(inner);
    }
  }
  for (const line of source.split('\n')) if (!/^\s*(?:\/\/|\/?\*)/.test(line)) read(line);
  return found;
}

// The same sentence as the interface shows it: English, and its translation with every plural form.
const PLURALS = [0, 1, 2, 3, 11, 100];
/**
 * A sentence as the interface shows it: in English, and translated with every plural form.
 *
 * @param {string} text The English sentence.
 * @returns {string[]} The forms.
 */
const shownAs = text => [
  text,
  t(text),
  ...PLURALS.map(n => pluralOf(n, { one: text, other: text }, { n: '{n}' }))
];

const escape = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/**
 * Lectrail's sentences, ready to compare with an error's text.
 *
 * @param {string[]} sentences English sentences from the source (sentencesIn).
 * @param {(text: string) => string[]} [shown] The forms a sentence takes on screen.
 * @returns {{ english: string, text: string, weight: number, names: string[], longest: string,
 *   pattern: RegExp }[]} The entries, the ones with most fixed letters first.
 */
export function sentenceBook(sentences, shown = shownAs) {
  const book = [];
  for (const english of new Set(sentences))
    for (const text of new Set(shown(english).map(unmark))) {
      const parts = text.split(BLANK);
      book.push({
        english,
        text,
        weight: letters(text),
        names: (text.match(BLANK) || []).map(name => name.slice(1, -1)),
        longest: parts.reduce((a, b) => (b.length > a.length ? b : a), ''),
        pattern: new RegExp(`^${parts.map(escape).join('([\\s\\S]*?)')}$`, 'u')
      });
    }
  return book.sort((a, b) => b.weight - a.weight);
}

/**
 * A text in Lectrail's own words, without its values. A text that matches nothing is only counted.
 *
 * @param {*} text An error or status text.
 * @param {object[]} book sentenceBook().
 * @param {number} [depth] How many errors deep inside another this is.
 * @returns {string} The English sentences, `[…]` for parts that are unknown, or empty.
 */
export function describeText(text, book, depth = 0) {
  const message = unmark(String(text ?? '')).trim();
  if (!message) return '';
  const whole = sentence(message, book, depth);
  if (whole) return whole;
  // A sentence without values, with something else before or after it.
  const fixed = book.find(x => !x.names.length && x.weight >= 12 && message.includes(x.text));
  if (fixed) {
    const [before, after] = [
      message.slice(0, message.indexOf(fixed.text)),
      message.slice(message.indexOf(fixed.text) + fixed.text.length)
    ];
    return [describeText(before, book, depth), fixed.english, describeText(after, book, depth)]
      .filter(Boolean)
      .join(' ');
  }
  // Several sentences put together: the longest run of them known, from the start.
  const parts = message.split(/(?<=[.!?؟])\s+/),
    said = [];
  for (let i = 0; i < parts.length && parts.length < 30;) {
    let end = parts.length,
      known = '';
    for (; end > i && !known; end--) known = sentence(parts.slice(i, end).join(' '), book, depth);
    if (known) {
      said.push(known);
      i = end + 1;
    } else {
      said.push('');
      i++;
    }
  }
  if (!said.some(Boolean)) return `[other text, ${message.length} characters]`;
  return said.map(x => x || '[…]').join(' ');
}
/**
 * Matches a whole text against one of Chrome's messages or one of Lectrail's sentences.
 *
 * @param {string} message The text, without direction marks.
 * @param {object[]} book sentenceBook().
 * @param {number} depth How many errors deep inside another this is.
 * @returns {string} The sentence with only the safe values filled in, or empty.
 */
function sentence(message, book, depth) {
  for (const known of RUNTIME) {
    const found = message.match(known);
    if (found) return found[0];
  }
  for (const { english, names, longest, pattern } of book) {
    if (!message.includes(longest)) continue;
    const found = message.match(pattern);
    if (!found) continue;
    return english.replace(BLANK, blank => {
      const name = blank.slice(1, -1),
        value = names.includes(name) ? found[names.indexOf(name) + 1].trim() : '';
      if (FIGURES.includes(name) && /^[\d.,]{1,9}$/.test(value)) return value;
      if (INNER.includes(name) && value && depth < 2)
        return `“${describeText(value, book, depth + 1)}”`;
      return blank;
    });
  }
  return '';
}

/* -------------------------------- The report -------------------------------- */

/**
 * The preferences as the report shows them.
 *
 * @param {import('../shared/types.js').Settings} settings The saved preferences.
 * @returns {object} Switches, numbers, choices, models, whether each budget is set, and which texts
 *   were changed.
 */
function settingsPart(settings) {
  const out = {};
  for (const key of SWITCHES) out[key] = settings[key] === true;
  for (const key of NUMBERS) out[key] = number(settings[key]);
  for (const [key, allowed] of Object.entries(CHOICES)) out[key] = one(settings[key], allowed);
  out.platforms = PLATFORMS.filter(p => settings.platforms?.includes(p));
  out.models = {};
  out.budgets = {};
  for (const provider of PROVIDERS) {
    out.models[provider] = Object.fromEntries(
      Object.keys(DEFAULTS.models[provider]).map(step => [
        step,
        model(settings.models?.[provider]?.[step])
      ])
    );
    const budget = settings.budgets?.[provider] || {};
    out.budgets[provider] = { set: Number(budget.credit) > 0 };
  }
  // Texts, patterns and prices: only whether the learner changed them.
  out.changedFromDefault = [
    'language',
    'root',
    'folderPattern',
    'sectionPattern',
    'notePattern',
    'screenshotPolicy',
    'extraInstructions',
    'prices'
  ].filter(key => !same(settings[key], DEFAULTS[key]));
  return out;
}

/**
 * The latest errors first; one that came back is listed once, with how many times.
 *
 * @param {object[]} errors Entries with `from`, `kind`, `place`, `text` and `minutesAgo`. The array
 *   is sorted in place.
 * @returns {object[]} At most MAX_ERRORS of them, each with `times`.
 */
function recent(errors) {
  const kept = new Map();
  for (const error of errors.sort((a, b) => (a.minutesAgo ?? 1e9) - (b.minutesAgo ?? 1e9))) {
    const key = JSON.stringify([error.from, error.kind, error.place, error.text]);
    if (kept.has(key)) kept.get(key).times++;
    else kept.set(key, { ...error, times: 1 });
  }
  return [...kept.values()].slice(0, MAX_ERRORS);
}

const LECTURE_PARTS = [
  'numbers',
  'outlineCount',
  'structure',
  'captions',
  'frames',
  'drm',
  'transcription',
  'ai',
  'notes'
];
const LECTURE_WORDS = [
  ...MODES,
  'automatic',
  'button',
  'blocked',
  'protected',
  'none',
  'unknown',
  'capture'
];
/**
 * The open lecture's capture report, without what names it: no ids, titles or address. A text in it
 * that isn't a known word or one of the report's own sentences doesn't come along.
 *
 * @param {object} options What captureReport takes, with the lecture as `session`.
 * @param {(text: string) => string} say Describes a text in Lectrail's own words.
 * @returns {object|null} Null when no lecture is open.
 */
function lecturePart(options, say) {
  if (!options.session) return null;
  const report = captureReport(options);
  report.captions = {
    ...report.captions,
    sources: tally(
      Object.entries(report.captions.sources).flatMap(([source, n]) =>
        Array(n).fill(/^transcribed/.test(source) ? 'transcribed' : one(source, CAPTION_SOURCES))
      )
    )
  };
  const clean = value => {
    if (typeof value === 'string')
      return LECTURE_WORDS.includes(value) ? value : (isoDate(value) ?? say(value));
    if (Array.isArray(value)) return value.map(clean);
    if (value && typeof value === 'object')
      return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, clean(v)]));
    return value;
  };
  return {
    platform: one(report.platform, PLATFORMS),
    titleFound: !report.titles.lectureProvisional,
    ...Object.fromEntries(LECTURE_PARTS.map(key => [key, clean(report[key])]))
  };
}

/**
 * Builds the report from what the panel read (diagnostics-panel.js). Every field of `input` may be
 * missing.
 *
 * @param {object} [input] What was read.
 * @param {object[]} [input.book] sentenceBook().
 * @param {string} [input.version] The extension's version.
 * @param {number} [input.now] Epoch milliseconds.
 * @param {object} [input.browser] Name, version, system and language.
 * @param {object} [input.view] The window's language, size and display choices.
 * @param {import('../shared/types.js').Settings} [input.settings] The saved preferences.
 * @param {{ claude?: boolean, openai?: boolean }} [input.keys] Which services have a key.
 * @param {string} [input.vault] The vault's permission state.
 * @param {import('../shared/types.js').Lesson[]} [input.lessons] Every lesson, Trash included.
 * @param {import('../shared/types.js').Job[]} [input.jobs] The tasks.
 * @param {import('../shared/types.js').UploadRecord[]} [input.uploads] The upload records.
 * @param {import('../shared/types.js').LedgerRow[]} [input.ledger] The billed responses.
 * @param {object} [input.usage] Request counts by day.
 * @param {object} [input.storage] The storage estimate.
 * @param {object} [input.engine] The recorder's last state.
 * @param {object} [input.pauses] The AI pauses by service.
 * @param {object} [input.lastBackup] The last full backup.
 * @param {object[]} [input.shownErrors] Errors this window showed.
 * @param {object} [input.lecture] The open lecture, for its capture report.
 * @returns {object} The report, ready to be written as JSON.
 */
export function diagnosticsReport({
  book = [],
  version = '',
  now = Date.now(),
  browser = {},
  view = {},
  settings = DEFAULTS,
  keys = {},
  vault = 'none',
  lessons = [],
  jobs = [],
  uploads = [],
  ledger = [],
  usage = {},
  storage = {},
  engine = null,
  pauses = {},
  lastBackup = null,
  shownErrors = [],
  lecture = {}
} = {}) {
  const say = text => describeText(text, book),
    kept = lessons.filter(s => !s.deletedAt),
    errors = [];
  for (const job of jobs)
    if (job.error)
      errors.push({
        from: 'task',
        kind: one(job.kind, KINDS),
        minutesAgo: minutesSince(job.created, now),
        text: say(job.error)
      });
  for (const course of uploads)
    for (const section of Object.values(course.sections || {}))
      if (section.error)
        errors.push({
          from: 'upload',
          minutesAgo: minutesSince(section.updatedAt, now),
          text: say(section.error)
        });
  for (const { at, text, place } of shownErrors)
    errors.push({
      from: 'window',
      minutesAgo: minutesSince(at, now),
      ...(/^[\w-]{1,40}\.js:\d{1,6}$/.test(place || '') ? { place } : {}),
      text: say(text)
    });
  return {
    report: 'lectrail-diagnostics',
    version: /^[\d.]{1,20}$/.test(version) ? version : '',
    at: new Date(now).toISOString(),
    browser: {
      name: one(browser.name, BROWSERS),
      version: /^[\d.]{1,20}$/.test(browser.version || '') ? browser.version : '',
      system: one(browser.system, SYSTEMS),
      language: /^[a-z]{2,3}(?:-[A-Za-z0-9]{2,8}){0,2}$/.test(browser.language || '')
        ? browser.language
        : ''
    },
    window: {
      language: one(view.language, ['en', 'ar']),
      docked: view.docked === true,
      width: number(view.width),
      height: number(view.height),
      scale: number(view.scale),
      dark: view.dark === true,
      reducedMotion: view.reducedMotion === true
    },
    settings: settingsPart(settings),
    keySaved: { claude: keys.claude === true, openai: keys.openai === true },
    vault: one(vault, ['none', 'granted', 'prompt', 'denied']),
    library: {
      lessons: kept.length,
      courses: new Set(kept.map(s => `${s.platform}:${s.courseId}`)).size,
      withNotes: kept.filter(s => s.result).length,
      withPersonalNotes: kept.filter(s => s.personal).length,
      inTrash: lessons.length - kept.length,
      byPlatform: tally(kept.map(s => one(s.platform, PLATFORMS))),
      daysSinceBackup: isoDate(lastBackup?.date)
        ? Math.floor((now - Date.parse(lastBackup.date)) / 86400000)
        : null
    },
    storage: {
      usedMegabytes: number(Math.round((storage.usage / 1048576) * 10) / 10),
      quotaMegabytes: number(Math.round(storage.quota / 1048576)),
      persistent: storage.persistent === true
    },
    recorder: engine && {
      running: engine.running === true,
      needsCapture: engine.needsCapture === true,
      minutesAgo: minutesSince(engine.updated, now),
      error: engine.error === true,
      text: say(engine.message)
    },
    aiPauses: Object.fromEntries(
      PROVIDERS.filter(p => pauses?.[p]).map(p => [p, say(pauses[p].message)])
    ),
    tasks: {
      total: jobs.length,
      list: jobs.slice(0, MAX_TASKS).map(job => ({
        kind: one(job.kind, KINDS),
        state: one(job.state, TASK_STATES),
        attempts: number(job.attempts),
        minutesOld: minutesSince(job.created, now),
        redraft: !!job.payload?.redraft
      }))
    },
    uploads: {
      courses: uploads.length,
      sections: tally(
        uploads.flatMap(u => Object.values(u.sections || {}).map(s => one(s.state, UPLOAD_STATES)))
      )
    },
    requests: {
      total: ledger.length,
      byService: tally(ledger.map(r => one(r.provider, PROVIDERS))),
      // Each day's failed ones, the last week that had any request.
      failedByDay: Object.fromEntries(
        Object.entries(usage || {})
          .filter(([day]) => /^\d{4}-\d\d-\d\d$/.test(day))
          .sort(([a], [b]) => b.localeCompare(a))
          .slice(0, 7)
          .map(([day, x]) => [day, number(x?.failures) || 0])
      )
    },
    errors: recent(errors),
    lecture: lecturePart({ ...lecture, settings, ledgerRows: ledger, now }, say)
  };
}
