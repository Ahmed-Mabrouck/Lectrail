/**
 * @file The settings schema, defaults, migration and validation. Pure module: no browser APIs, so
 * the service worker, the offscreen engine, the pages and Node share it. Settings are stored in
 * IndexedDB under the key `settings`. API keys are never settings: they live only in
 * `chrome.storage.local` (keys.js), and `settingsFrom()` drops every field that is not listed
 * here.
 */

import { t } from './i18n.js';

/**
 * The schema version `settingsFrom` writes. Older versions are migrated; newer ones are refused.
 */
export const SETTINGS_VERSION = 6;
/**
 * How notes are made. Off is the default. Hybrid adds a rewrite of each stretch of drafts
 * (hybrid.js); Interval writes one note per `noteInterval` minutes (interval.js). Preferences
 * offers all four.
 */
export const NOTE_MODES = Object.freeze(['off', 'realtime', 'hybrid', 'interval']);
/** The smallest and largest note interval, in minutes of video. */
const INTERVAL_RANGE = Object.freeze({ min: 1, max: 15 });
/**
 * Whether the global note mode calls an AI service.
 *
 * @param {import('./types.js').Settings} settings The preferences.
 * @returns {boolean} True for every mode but Off.
 */
export const aiNotesOn = settings => settings.noteMode !== 'off';
/**
 * The note mode and interval that hold for one lecture. A course or subject profile may set its
 * own; empty or invalid inherits. The course wins over the subject, which wins over the global
 * setting.
 *
 * @param {import('./types.js').Settings} settings The preferences.
 * @param {...import('./types.js').Profile} profiles The subject's, then the course's; each may be
 *   missing.
 * @returns {{ noteMode: string, noteInterval: number }} The interval in minutes.
 */
export function effectiveNoteMode(settings, ...profiles) {
  let noteMode = settings.noteMode,
    noteInterval = settings.noteInterval;
  for (const profile of profiles) {
    if (NOTE_MODES.includes(profile?.noteMode)) noteMode = profile.noteMode;
    const minutes = profile?.noteInterval === '' ? NaN : Number(profile?.noteInterval);
    if (Number.isFinite(minutes))
      noteInterval = Math.round(
        clamp(minutes, INTERVAL_RANGE.min, INTERVAL_RANGE.max, noteInterval)
      );
  }
  return { noteMode, noteInterval };
}
/**
 * The optional parts of a note, with their headings. Each is on unless a subject or course profile
 * turns it off in `noteParts`. A part that is off is neither asked for in a request nor drawn in
 * the note or the panel. `code`, the `## Code` part (code-part.js), is built from the note's own
 * code blocks with no AI call, so turning it off only leaves it out of the note.
 */
// English only: the headings of these parts in the saved note
export const NOTE_PARTS = Object.freeze({
  terms: 'Key terms',
  questions: 'Review questions',
  doubts: 'Needs verification',
  code: 'Code'
});
/**
 * Which optional parts a note has. Later holders win (subject, then course); a missing or
 * non-boolean value inherits. Pass settings that carry `noteParts` (effectiveSettings) to read the
 * lecture's own.
 *
 * @param {...{ noteParts?: Record<string, boolean> }} holders Profiles or settings; each may be
 *   missing.
 * @returns {{ terms: boolean, questions: boolean, doubts: boolean, code: boolean }} True for each
 *   part that is on.
 */
export function noteParts(...holders) {
  const parts = { terms: true, questions: true, doubts: true, code: true };
  for (const holder of holders)
    for (const key of Object.keys(parts))
      if (typeof holder?.noteParts?.[key] === 'boolean') parts[key] = holder.noteParts[key];
  return parts;
}
/** The parts a note request asks the AI for. The Code part is never asked for. */
const ASKED = ['terms', 'questions', 'doubts'];
/**
 * The job fields that carry a lecture's choice of parts. Nothing is added while every part a
 * request asks for is on (the default), so such a request holds the same bytes as one without the
 * choice and the job stays small.
 *
 * @param {{ noteParts?: Record<string, boolean> }} settings The lecture's settings.
 * @returns {{ noteParts?: object }} To spread into a job's fields.
 */
export const partsField = settings => {
  const parts = noteParts(settings);
  return ASKED.every(key => parts[key]) ? {} : { noteParts: parts };
};
/**
 * The runner's gate: AI is on when the global mode is, or when any profile turns it on for its own
 * course. The engine decides per lecture with `effectiveNoteMode`.
 *
 * @param {import('./types.js').Settings} settings The preferences.
 * @param {{ subjects?: object, courses?: object }} [profiles={}] Every stored profile, by name.
 * @returns {boolean} True when some lecture may call an AI service.
 */
export const aiNotesAvailable = (settings, profiles = {}) =>
  aiNotesOn(settings) ||
  [...Object.values(profiles?.subjects || {}), ...Object.values(profiles?.courses || {})].some(
    p => NOTE_MODES.includes(p?.noteMode) && p.noteMode !== 'off'
  );
/** The AI services. */
export const PROVIDERS = Object.freeze(['claude', 'openai']);
/** The steps that each have a model of their own, per service. */
export const STEPS = Object.freeze([
  'draft',
  'interval',
  'cleanup',
  'escalation',
  'tutor',
  'search',
  'transcription'
]);

/**
 * Freezes a value and everything inside it.
 *
 * @param {unknown} value Plain data; other values pass through.
 * @returns {unknown} The same value.
 */
const deepFreeze = value => {
  if (value && typeof value === 'object' && !Object.isFrozen(value)) {
    Object.freeze(value);
    for (const child of Object.values(value)) deepFreeze(child);
  }
  return value;
};

/**
 * The default model per service and step. Claude has no transcription step: the fallback
 * transcription uses the OpenAI key.
 */
export const MODEL_DEFAULTS = deepFreeze({
  claude: {
    draft: 'claude-haiku-5-5',
    interval: 'claude-haiku-5-5',
    cleanup: 'claude-sonnet-5-5',
    escalation: 'claude-sonnet-5-5',
    tutor: 'claude-haiku-5-5',
    search: 'claude-haiku-5-5'
  },
  openai: {
    draft: 'gpt-6-luna',
    interval: 'gpt-6-luna',
    cleanup: 'gpt-6-sol',
    escalation: 'gpt-6-sol',
    tutor: 'gpt-6-luna',
    search: 'text-embedding-3-small',
    transcription: 'gpt-4o-mini-transcribe'
  }
});

/**
 * Default prices in US dollars per 1 million tokens (`perMinute`: per audio minute). These are
 * estimates: check them against the services' official price pages before trusting any cost figure.
 * The learner can edit the table. `longInput` and `longOutput` apply to a request whose prompt is
 * over `longInputThreshold` tokens (ledger.js `costOf`).
 */
export const PRICE_DEFAULTS = deepFreeze({
  'claude-haiku-5-5': {
    input: 0.1,
    output: 0.5,
    cacheRead: 0.01,
    cacheWrite: 0.125,
    longInputThreshold: 100000,
    longInput: 0.5,
    longOutput: 2.5
  },
  'claude-sonnet-5-5': { input: 2, output: 10, cacheRead: 0.1, cacheWrite: 2.5 },
  'gpt-6-luna': { input: 0.1, output: 0.5, cacheRead: 0.01, cacheWrite: 0 },
  'gpt-6-sol': { input: 2, output: 10, cacheRead: 0.2, cacheWrite: 0 },
  'text-embedding-3-small': { input: 0.02 },
  'gpt-4o-mini-transcribe': { perMinute: 0.003 }
});

/**
 * One service's monthly budget before any credit is entered: `credit` in US dollars, `capPercent`
 * of it that may be spent, `resetDay` of the month (1 to 28).
 */
const BUDGET_DEFAULT = Object.freeze({ credit: 0, capPercent: 95, resetDay: 1 });

/** Every preference and its default; a field not listed here is dropped by `settingsFrom`. */
export const DEFAULTS = deepFreeze({
  schemaVersion: SETTINGS_VERSION,
  root: 'Courses',
  language: 'English',
  detail: 'detailed',
  screenshots: 'changes',
  // Automatic screenshots (live.js CAPTURE_RULES): the minimum seconds between two (0: no gap;
  // a full-scene change skips it) and the most in any minute. Manual capture ignores both.
  screenshotGap: 8,
  screenshotCap: 6,
  autoSave: true,
  dailyRequestLimit: 0, // AI requests per day (UTC); 0 means no limit
  platforms: ['youtube', 'udemy', 'coursera', 'linkedin'],
  // English only: a stored default, sent to the AI
  screenshotPolicy:
    'Keep code, diagrams, equations, worked examples, and informative slides. Ignore talking heads, repeated slides, loading screens, and controls.',
  extraInstructions: '',
  exportFormat: 'markdown',
  noteMode: 'off',
  noteInterval: 5, // minutes of video
  realtimeSeconds: 45, // seconds of new speech
  audio: false,
  autoAdvance: true,
  // The vault layout is Courses/<Category>/<Course>/<NN Section>/<NN Lecture>.md. The course
  // folder, the section folder inside it (empty: none) and the note's file name are each a
  // preference.
  folderPattern: '{category}/{course}',
  sectionPattern: '{sectionNumber} {section}',
  notePattern: '{lectureInSection} {lesson}',
  exportWords: 80000, // words per file of a course export
  provider: 'claude',
  models: MODEL_DEFAULTS,
  budgets: {
    claude: { ...BUDGET_DEFAULT },
    openai: { ...BUDGET_DEFAULT }
  },
  prices: PRICE_DEFAULTS,
  saveTranscripts: true,
  evidenceLines: false,
  // Obsidian Spaced Repetition decks in the vault (_flashcards/<NN Section>.md): another kind of
  // file in the vault, so off until turned on. The Anki export in Course & export is always
  // available.
  flashcardDecks: false,
  // The lecture-end cleanup pass (cleanup.js): one call on the cleanup step once a lecture is
  // left, and drafts that leave it the summary and questions. Off by default.
  cleanupPass: false,
  // Code escalation (escalation.js): requests with screenshots of code go to the escalation
  // model. Off until turned on: at the default prices that model costs about 20 times the draft
  // model per token.
  codeEscalation: false,
  // Gemini Notebook upload: off until turned on; the screenshots the notes show, in one PDF with a
  // section's text (on: nothing goes to Google before the learner connects their account, and off
  // sends the text alone); the learner's own OAuth client id (not a secret: Google gives it to the
  // browser in every sign-in); and what happens to a section changed after its upload, since the
  // API can't replace a source: 'ask' (Upload update, by hand) or 'auto'.
  notebookUpload: false,
  notebookPictures: true,
  googleClientId: '',
  uploadUpdates: 'ask'
});

/**
 * The `{fields}` a folder or file name pattern may use: core.js `patternPath` fills each of them.
 */
// English only: field names
export const PATTERN_FIELDS = Object.freeze(
  'category course section sectionNumber lectureInSection lectureNumber lesson platform courseId module lessonId order subject path'.split(
    ' '
  )
);
/** The settings that hold a pattern. */
const PATTERNS = ['folderPattern', 'sectionPattern', 'notePattern'];
/**
 * The first field of a pattern that doesn't exist.
 *
 * @param {string} [pattern] A folder or file name pattern.
 * @returns {string|undefined} The field's name, or undefined when every field is known.
 */
const unknownField = pattern =>
  [...String(pattern ?? '').matchAll(/\{(\w+)\}/g)].find(
    ([, field]) => !PATTERN_FIELDS.includes(field)
  )?.[0];
/**
 * Refuses a pattern with a field that doesn't exist, before it is saved or imported: every note
 * would fail to save with it. (`settingsFrom` reads a stored one as the default.)
 *
 * @param {object} value Settings, or the changed fields of them.
 * @returns {void}
 * @throws {Error} Naming the field and the fields that exist.
 */
export function checkPatterns(value) {
  for (const key of PATTERNS) {
    const field = unknownField(value?.[key]);
    if (field)
      throw Error(
        t('Folder and file name patterns have no field {field}. Use only these: {fields}.', {
          field,
          fields: PATTERN_FIELDS.map(name => `{${name}}`).join(', ')
        })
      );
  }
}

/**
 * The default patterns of settings below schema version 6. `settingsFrom` moves a pattern that
 * still equals one to the current default; a pattern the learner changed is kept.
 */
const OLD_PATTERNS = Object.freeze({
  folderPattern: '{platform}/{course}--{courseId}',
  notePattern: '{order} {lesson}--{lessonId}'
});
/** What a Google OAuth client id looks like; google-auth.js checks it before a sign-in too. */
export const GOOGLE_CLIENT_ID = /^[0-9]+-[a-z0-9]+\.apps\.googleusercontent\.com$/;

/** The characters a model id may hold. */
const MODEL_ID = /^[A-Za-z0-9._:/-]+$/;
/** The fields a price table entry may hold. */
const PRICE_FIELDS = [
  'input',
  'output',
  'cacheRead',
  'cacheWrite',
  'longInputThreshold',
  'longInput',
  'longOutput',
  'perMinute'
];
/** Upper limits other than 1000 US dollars. `longInputThreshold` is a token count, not a price. */
const PRICE_MAX = { longInputThreshold: 10_000_000 };

/**
 * Whether a value is a plain object, not an array and not null.
 *
 * @param {unknown} value Anything.
 * @returns {boolean}
 */
const isObject = value => !!value && typeof value === 'object' && !Array.isArray(value);
/**
 * A number held within a range.
 *
 * @param {unknown} value A number or a string of one.
 * @param {number} min The smallest result.
 * @param {number} max The largest result.
 * @param {number} fallback Returned for null, '' and anything that is not a finite number.
 * @returns {number}
 */
const clamp = (value, min, max, fallback) => {
  const n = value === null || value === '' ? NaN : Number(value);
  return Number.isFinite(n) ? Math.max(min, Math.min(max, n)) : fallback;
};
/**
 * Whether a value can be a model id.
 *
 * @param {unknown} id Anything.
 * @returns {boolean} True for at most 100 of the allowed characters.
 */
const validModelId = id => typeof id === 'string' && id.length <= 100 && MODEL_ID.test(id);

/**
 * Refuses an unknown AI service.
 *
 * @param {string} provider `claude` or `openai`.
 * @returns {string} The same name.
 * @throws {Error} For any other value.
 */
function checkProvider(provider) {
  if (!PROVIDERS.includes(provider)) throw Error(t('Choose a valid provider.'));
  return provider;
}

/**
 * The model of every step, for every service: what is stored, else a seed, else the default.
 *
 * @param {object} [value] The stored `models`, by service, then step.
 * @param {Record<string, Record<string, string>>} [seeds] Models to use where nothing is stored.
 * @returns {Record<string, Record<string, string>>} A complete table.
 * @throws {Error} When a stored model id is not valid.
 */
function modelsFrom(value, seeds) {
  if (value !== undefined && !isObject(value)) throw Error(t('Invalid models.'));
  return Object.fromEntries(
    PROVIDERS.map(provider => {
      const given = value?.[provider];
      if (given !== undefined && !isObject(given))
        throw Error(t('Invalid {provider} models.', { provider }));
      return [
        provider,
        Object.fromEntries(
          Object.entries(MODEL_DEFAULTS[provider]).map(([step, fallback]) => {
            const id = Object.hasOwn(given || {}, step) ? given[step] : undefined;
            if (id === undefined || id === null)
              return [step, seeds?.[provider]?.[step] ?? fallback];
            if (!validModelId(id))
              throw Error(t('Invalid {provider} model for {step}.', { provider, step }));
            return [step, id];
          })
        )
      ];
    })
  );
}

/**
 * The budget of every service, each number held within its range.
 *
 * @param {object} [value] The stored `budgets`, by service.
 * @returns {Record<string, { credit: number, capPercent: number, resetDay: number }>}
 * @throws {Error} When `value` or one service's entry is not an object.
 */
function budgetsFrom(value) {
  if (value !== undefined && !isObject(value)) throw Error(t('Invalid budgets.'));
  return Object.fromEntries(
    PROVIDERS.map(provider => {
      const given = value?.[provider];
      if (given !== undefined && !isObject(given))
        throw Error(t('Invalid {provider} budget.', { provider }));
      return [
        provider,
        {
          credit: clamp(given?.credit, 0, 100000, BUDGET_DEFAULT.credit),
          capPercent: clamp(given?.capPercent, 1, 100, BUDGET_DEFAULT.capPercent),
          resetDay: Math.trunc(clamp(given?.resetDay, 1, 28, BUDGET_DEFAULT.resetDay))
        }
      ];
    })
  );
}

/**
 * The price table: the defaults with the stored entries over them. A stored entry replaces the
 * default entry for its model. Unknown fields are dropped.
 *
 * @param {object} [value] The stored `prices`, by model id.
 * @returns {Record<string, object>} Prices within their limits.
 * @throws {Error} When a model id or an entry is not valid.
 */
function pricesFrom(value) {
  if (value !== undefined && !isObject(value)) throw Error(t('Invalid prices.'));
  const entries = [...Object.entries(PRICE_DEFAULTS), ...Object.entries(value || {})].map(
    ([id, price]) => {
      if (!validModelId(id)) throw Error(t('Invalid model id in the price table.'));
      if (!isObject(price)) throw Error(t('Invalid price for {id}.', { id }));
      return [
        id,
        Object.fromEntries(
          PRICE_FIELDS.filter(
            field => Object.hasOwn(price, field) && Number.isFinite(Number(price[field]))
          ).map(field => [field, clamp(price[field], 0, PRICE_MAX[field] ?? 1000, 0)])
        )
      ];
    }
  );
  return Object.fromEntries(entries);
}

/**
 * Complete, valid settings from a stored or imported object: older schema versions are migrated,
 * unknown fields dropped, numbers held within their ranges and missing fields set to their
 * defaults.
 *
 * @param {object} [value] Settings as stored; null or missing gives the defaults.
 * @returns {import('./types.js').Settings} A new object.
 * @throws {Error} When a value can't be read, or the schema version is newer than this one.
 */
export function settingsFrom(value) {
  value = value ?? {};
  const version = Object.hasOwn(value, 'schemaVersion') ? value.schemaVersion : undefined;
  if (version !== undefined && (!Number.isInteger(version) || version < 1))
    throw Error(t('Invalid settings version.'));
  if (version > SETTINGS_VERSION) throw Error(t('These settings come from a newer Lectrail.'));
  // Settings without a version count as version 1. Version 1 named the models `model` and
  // `semanticModel`, which seed the OpenAI models. Below version 3 the note mode was
  // `generation`. Those fields are then dropped.
  const seeds = {};
  if (!version || version < 2) {
    const seed = (key, steps) => {
      if (typeof value[key] === 'string' && validModelId(value[key]))
        for (const step of steps) (seeds.openai ??= {})[step] = value[key];
    };
    seed('model', ['draft', 'interval', 'tutor']);
    seed('semanticModel', ['search']);
  }
  const out = {
    ...structuredClone(DEFAULTS),
    ...Object.fromEntries(
      Object.keys(DEFAULTS)
        .filter(key => Object.hasOwn(value, key))
        .map(key => [key, value[key]])
    )
  };
  out.schemaVersion = SETTINGS_VERSION;
  if (!Object.hasOwn(value, 'noteMode') && (!version || version < 3))
    out.noteMode = value.generation === 'bridge' ? 'realtime' : 'off';
  // Version 6 has another default vault layout: an older file's patterns that are still the old
  // defaults become the current ones; a pattern the learner changed stays. sectionPattern and the
  // Gemini Notebook settings arrive at their defaults.
  if (!version || version < 6)
    for (const [key, old] of Object.entries(OLD_PATTERNS))
      if (out[key] === old) out[key] = DEFAULTS[key];
  // A stored pattern may name a field there is none of. No note can have been saved with it, so it
  // reads as the default pattern instead of stopping every save.
  for (const key of PATTERNS) if (unknownField(out[key])) out[key] = DEFAULTS[key];
  // Fields a version lacks, such as cleanupPass below version 5, arrive at their defaults through
  // DEFAULTS above.
  // LinkedIn Learning is in the platform list from version 4 (on by default like the other
  // platforms): an older file's list gains it once; a later file's own choice, including leaving
  // it off, is kept.
  if (
    (!version || version < 4) &&
    Array.isArray(out.platforms) &&
    !out.platforms.includes('linkedin')
  )
    out.platforms = [...out.platforms, 'linkedin'];
  // Timer settings that older or imported files may carry. Capture and note generation follow
  // evidence changes, so they are dropped.
  for (const key of ['interval', 'cooldown', 'threshold', 'generationInterval', 'maxFrames'])
    delete out[key];
  for (const [key, min, max] of [
    ['exportWords', 1000, 400000],
    ['dailyRequestLimit', 0, 100000],
    ['noteInterval', 1, 15],
    ['realtimeSeconds', 20, 120]
  ]) {
    out[key] = Math.max(min, Math.min(max, Number(out[key]) || DEFAULTS[key]));
  }
  for (const key of ['noteInterval', 'realtimeSeconds']) out[key] = Math.round(out[key]);
  // 0 is a valid gap, so these fall back to the default only when missing or not a number.
  for (const [key, min, max] of [
    ['screenshotGap', 0, 60],
    ['screenshotCap', 1, 30]
  ]) {
    const value = out[key],
      number =
        typeof value === 'number' || (typeof value === 'string' && value.trim())
          ? Number(value)
          : NaN;
    out[key] = Number.isFinite(number)
      ? Math.max(min, Math.min(max, Math.round(number)))
      : DEFAULTS[key];
  }
  if (!['changes', 'manual', 'off'].includes(out.screenshots))
    throw Error(t('Choose a valid screenshot mode.'));
  if (!['concise', 'detailed', 'comprehensive'].includes(out.detail))
    throw Error(t('Choose a valid note detail.'));
  if (!['markdown', 'html'].includes(out.exportFormat))
    throw Error(t('Choose a valid export format.'));
  if (!Array.isArray(out.platforms) || out.platforms.some(p => !DEFAULTS.platforms.includes(p)))
    throw Error(t('Invalid platform selection.'));
  for (const k of ['root', 'language', 'screenshotPolicy', 'extraInstructions'])
    if (typeof out[k] !== 'string') throw Error(t('Invalid {setting}.', { setting: k }));
  if (typeof out.autoSave !== 'boolean') throw Error(t('Invalid auto-save setting.'));
  if (!NOTE_MODES.includes(out.noteMode)) throw Error(t('Choose a valid note mode.'));
  for (const key of [
    'audio',
    'autoAdvance',
    'saveTranscripts',
    'evidenceLines',
    'flashcardDecks',
    'cleanupPass',
    'codeEscalation',
    'notebookUpload',
    'notebookPictures'
  ])
    if (typeof out[key] !== 'boolean') throw Error(t('Invalid {setting}.', { setting: key }));
  if (out.noteMode === 'off') out.audio = false;
  for (const key of ['folderPattern', 'sectionPattern', 'notePattern', 'googleClientId'])
    if (typeof out[key] !== 'string') throw Error(t('Invalid {setting}.', { setting: key }));
  out.googleClientId = out.googleClientId.trim();
  if (out.googleClientId && !GOOGLE_CLIENT_ID.test(out.googleClientId))
    throw Error(
      t('Enter the OAuth client id from Google Cloud: it ends in .apps.googleusercontent.com.')
    );
  if (!['ask', 'auto'].includes(out.uploadUpdates))
    throw Error(t('Choose what happens to a section changed after its upload.'));
  checkProvider(out.provider);
  out.models = modelsFrom(value.models, seeds);
  out.budgets = budgetsFrom(value.budgets);
  out.prices = pricesFrom(value.prices);
  for (const pattern of [out.folderPattern, out.notePattern])
    if (
      !pattern.trim() ||
      pattern.split('/').some(p => !p || /^\.+$/.test(p)) ||
      /\\/.test(pattern)
    )
      throw Error(t('Choose a valid folder/filename pattern.'));
  if (out.notePattern.includes('/')) throw Error(t('The note pattern must be a single filename.'));
  // The section folder is one folder inside the course folder, or none.
  out.sectionPattern = out.sectionPattern.trim();
  if (out.sectionPattern && (/[/\\]/.test(out.sectionPattern) || /^\.+$/.test(out.sectionPattern)))
    throw Error(t('The section folder pattern must be a single folder name, or empty for none.'));
  if (!out.root.trim() || /[/\\]/.test(out.root) || /^\.+$/.test(out.root))
    throw Error(t('Choose a single folder name inside your vault.'));
  return out;
}

/**
 * Restores one service's per-step models to the defaults.
 *
 * @param {import('./types.js').Settings} settings Not changed.
 * @param {string} provider `claude` or `openai`.
 * @returns {import('./types.js').Settings} New settings.
 * @throws {Error} When the provider is unknown.
 */
export function resetModels(settings, provider) {
  checkProvider(provider);
  return {
    ...settings,
    models: { ...settings.models, [provider]: { ...MODEL_DEFAULTS[provider] } }
  };
}

/**
 * The monthly spending cap: credit x cap percent.
 *
 * @param {import('./types.js').Settings} settings The preferences.
 * @param {string} provider `claude` or `openai`.
 * @returns {number} US dollars; 0 means no credit is set, so no cap can be computed.
 * @throws {Error} When the provider is unknown.
 */
export function capUsd(settings, provider) {
  checkProvider(provider);
  const { credit, capPercent } = settings.budgets?.[provider] ?? BUDGET_DEFAULT;
  return credit > 0 ? Math.round(credit * capPercent * 1e4) / 1e6 : 0;
}
