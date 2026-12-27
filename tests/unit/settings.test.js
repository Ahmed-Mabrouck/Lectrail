/**
 * @file The settings schema (settings.js): defaults, migration from earlier schema versions, and
 * validation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  DEFAULTS,
  SETTINGS_VERSION,
  MODEL_DEFAULTS,
  STEPS,
  settingsFrom,
  resetModels,
  capUsd,
  NOTE_MODES,
  PATTERN_FIELDS,
  aiNotesAvailable,
  checkPatterns,
  effectiveNoteMode
} from '../../extension/shared/settings.js';
import * as core from '../../extension/notes/core.js';

const v1 = JSON.parse(
  readFileSync(new URL('../fixtures/settings-v1.json', import.meta.url), 'utf8')
);
// The default patterns of schema version 6 and later.
const V6_PATTERNS = {
  folderPattern: '{category}/{course}',
  notePattern: '{lectureInSection} {lesson}'
};
const example = JSON.parse(
  readFileSync(new URL('../fixtures/settings.example.json', import.meta.url), 'utf8')
);
// The local bridge's settings, dropped in v3: generation becomes the note
// mode, model and semanticModel seed the OpenAI models, bridgeUrl goes.
const BRIDGE_FIELDS = ['generation', 'bridgeUrl', 'model', 'semanticModel'];
// The complete defaults of the first schema, written out so a later edit cannot change them
// silently.
const V1_DEFAULTS = {
  root: 'Courses',
  language: 'English',
  detail: 'detailed',
  screenshots: 'changes',
  autoSave: true,
  dailyRequestLimit: 0,
  semanticModel: '',
  platforms: ['youtube', 'udemy', 'coursera'],
  screenshotPolicy:
    'Keep code, diagrams, equations, worked examples, and informative slides. Ignore talking heads, repeated slides, loading screens, and controls.',
  extraInstructions: '',
  exportFormat: 'markdown',
  generation: 'capture',
  bridgeUrl: 'http://127.0.0.1:4318',
  model: '',
  audio: false,
  autoAdvance: true,
  folderPattern: '{platform}/{course}--{courseId}',
  notePattern: '{order} {lesson}--{lessonId}',
  exportWords: 80000
};

test('core.js re-exports DEFAULTS and settingsFrom from settings.js', () => {
  assert.equal(core.DEFAULTS, DEFAULTS);
  assert.equal(core.settingsFrom, settingsFrom);
});

test('a v1 settings file migrates with every non-bridge value preserved', () => {
  assert.equal('schemaVersion' in v1, false);
  const s = settingsFrom(v1);
  // v4 added LinkedIn Learning to the platform list; nothing else about it changes.
  // Schema version 6 and later have their own default vault patterns.
  for (const [key, value] of Object.entries(v1))
    if (!BRIDGE_FIELDS.includes(key))
      assert.deepEqual(
        s[key],
        key === 'platforms' ? [...value, 'linkedin'] : (V6_PATTERNS[key] ?? value),
        key
      );
  for (const key of BRIDGE_FIELDS) assert.equal(key in s, false, key);
  assert.equal(s.noteMode, 'off');
  assert.equal(s.schemaVersion, SETTINGS_VERSION);
  assert.equal(SETTINGS_VERSION, 6);
  assert.deepEqual(settingsFrom(s), s);
  // The shipped example is current settings and round-trips unchanged.
  assert.deepEqual(settingsFrom(example), { ...settingsFrom(), ...example });
});

test('generation becomes the note mode for v1 and v2 settings', () => {
  for (const version of [undefined, 1, 2]) {
    const base = version ? { schemaVersion: version } : {};
    assert.equal(settingsFrom({ ...base, generation: 'capture' }).noteMode, 'off');
    assert.equal(settingsFrom({ ...base, generation: 'manual' }).noteMode, 'off');
    assert.equal(settingsFrom({ ...base, generation: 'bridge' }).noteMode, 'realtime');
    assert.equal(settingsFrom({ ...base, generation: 'bridge', audio: true }).audio, true);
    assert.equal(settingsFrom({ ...base, generation: 'capture', audio: true }).audio, false);
  }
  // v3 settings keep their note mode; generation is not read.
  assert.equal(settingsFrom({ schemaVersion: 3, generation: 'bridge' }).noteMode, 'off');
  for (const mode of ['off', 'realtime', 'hybrid', 'interval'])
    assert.equal(settingsFrom({ noteMode: mode }).noteMode, mode);
  assert.throws(() => settingsFrom({ noteMode: 'continuous' }), /note mode/);
  const s = settingsFrom({ generation: 'bridge', bridgeUrl: 'https://evil.example', model: 'm' });
  for (const key of BRIDGE_FIELDS) assert.equal(key in s, false, key);
});

test('note interval and real-time trigger default to 5 minutes and 45 seconds, within range', () => {
  assert.equal(DEFAULTS.noteMode, 'off');
  assert.equal(DEFAULTS.noteInterval, 5);
  assert.equal(DEFAULTS.realtimeSeconds, 45);
  assert.equal(settingsFrom({ noteInterval: 0.2 }).noteInterval, 1);
  assert.equal(settingsFrom({ noteInterval: 40 }).noteInterval, 15);
  assert.equal(settingsFrom({ noteInterval: '7' }).noteInterval, 7);
  assert.equal(settingsFrom({ realtimeSeconds: 5 }).realtimeSeconds, 20);
  assert.equal(settingsFrom({ realtimeSeconds: 600 }).realtimeSeconds, 120);
  assert.equal(settingsFrom({ realtimeSeconds: 'x' }).realtimeSeconds, 45);
});

test('the defaults of the first schema migrate unchanged and keep working', () => {
  const s = settingsFrom(V1_DEFAULTS);
  for (const [key, value] of Object.entries(V1_DEFAULTS)) {
    if (BRIDGE_FIELDS.includes(key)) continue;
    const now = key === 'platforms' ? [...value, 'linkedin'] : (V6_PATTERNS[key] ?? value);
    assert.deepEqual(s[key], now, key);
    assert.deepEqual(DEFAULTS[key], now, key);
  }
  assert.deepEqual(settingsFrom(), settingsFrom({}));
  assert.deepEqual(settingsFrom(null), settingsFrom({}));
});

test('v2 defaults match the provider, model, budget, price and toggle tables', () => {
  const s = settingsFrom();
  assert.equal(s.provider, 'claude');
  assert.deepEqual(s.models.claude, {
    draft: 'claude-haiku-5-5',
    interval: 'claude-haiku-5-5',
    cleanup: 'claude-sonnet-5-5',
    escalation: 'claude-sonnet-5-5',
    tutor: 'claude-haiku-5-5',
    search: 'claude-haiku-5-5'
  });
  assert.deepEqual(s.models.openai, {
    draft: 'gpt-6-luna',
    interval: 'gpt-6-luna',
    cleanup: 'gpt-6-sol',
    escalation: 'gpt-6-sol',
    tutor: 'gpt-6-luna',
    search: 'text-embedding-3-small',
    transcription: 'gpt-4o-mini-transcribe'
  });
  assert.deepEqual(s.models, MODEL_DEFAULTS);
  assert.deepEqual(STEPS, [
    'draft',
    'interval',
    'cleanup',
    'escalation',
    'tutor',
    'search',
    'transcription'
  ]);
  for (const provider of ['claude', 'openai'])
    assert.deepEqual(s.budgets[provider], { credit: 0, capPercent: 95, resetDay: 1 });
  assert.deepEqual(s.prices, {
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
  assert.equal(s.saveTranscripts, true);
  assert.equal(s.evidenceLines, false);
});

test('settingsFrom returns copies, so callers cannot change the defaults', () => {
  const s = settingsFrom();
  s.models.claude.draft = 'changed';
  s.prices['gpt-6-sol'].input = 99;
  s.budgets.openai.credit = 5;
  assert.equal(settingsFrom().models.claude.draft, 'claude-haiku-5-5');
  assert.equal(DEFAULTS.prices['gpt-6-sol'].input, 2);
  assert.throws(() => {
    'use strict';
    DEFAULTS.models.claude.draft = 'x';
  });
});

test('provider, version and toggle values are validated', () => {
  assert.equal(settingsFrom({ provider: 'openai' }).provider, 'openai');
  assert.throws(() => settingsFrom({ provider: 'gemini' }), /provider/);
  assert.throws(() => settingsFrom({ provider: '' }));
  assert.throws(() => settingsFrom({ saveTranscripts: 'yes' }));
  assert.throws(() => settingsFrom({ evidenceLines: 1 }));
  assert.throws(() => settingsFrom({ cleanupPass: 'yes' }));
  assert.throws(() => settingsFrom({ schemaVersion: 7 }), /newer/);
  assert.throws(() => settingsFrom({ schemaVersion: 'two' }));
  assert.equal(settingsFrom({ schemaVersion: 1 }).schemaVersion, 6);
});

test('budget numbers clamp to their ranges', () => {
  const s = settingsFrom({
    budgets: {
      claude: { credit: 1e9, capPercent: 500, resetDay: 31 },
      openai: { credit: -5, capPercent: 0, resetDay: 0 }
    }
  });
  assert.deepEqual(s.budgets.claude, { credit: 100000, capPercent: 100, resetDay: 28 });
  assert.deepEqual(s.budgets.openai, { credit: 0, capPercent: 1, resetDay: 1 });
  const partial = settingsFrom({ budgets: { claude: { credit: '25.5', resetDay: 14.9 } } });
  assert.deepEqual(partial.budgets.claude, { credit: 25.5, capPercent: 95, resetDay: 14 });
  assert.deepEqual(partial.budgets.openai, { credit: 0, capPercent: 95, resetDay: 1 });
  assert.deepEqual(settingsFrom({ budgets: { claude: { credit: 'abc' } } }).budgets.claude, {
    credit: 0,
    capPercent: 95,
    resetDay: 1
  });
  assert.throws(() => settingsFrom({ budgets: 'big' }));
  assert.throws(() => settingsFrom({ budgets: { claude: 5 } }));
});

test('capUsd is credit times cap percent, or 0 when no credit is set', () => {
  assert.equal(capUsd(settingsFrom(), 'claude'), 0);
  const s = settingsFrom({
    budgets: { claude: { credit: 100 }, openai: { credit: 40, capPercent: 50 } }
  });
  assert.equal(capUsd(s, 'claude'), 95);
  assert.equal(capUsd(s, 'openai'), 20);
  assert.equal(capUsd(settingsFrom({ budgets: { openai: { credit: 12.34 } } }), 'openai'), 11.723);
  assert.throws(() => capUsd(s, 'gemini'));
});

test('models are validated, and missing steps are filled from the defaults', () => {
  const s = settingsFrom({
    models: { claude: { draft: 'claude-custom-1' }, openai: { search: 'my:embed/model_v2.1' } }
  });
  assert.equal(s.models.claude.draft, 'claude-custom-1');
  assert.equal(s.models.claude.cleanup, 'claude-sonnet-5-5');
  assert.equal(s.models.openai.search, 'my:embed/model_v2.1');
  assert.equal(s.models.openai.transcription, 'gpt-4o-mini-transcribe');
  assert.equal('transcription' in s.models.claude, false);
  for (const bad of ['', 'has space', 'x'.repeat(101), 'bad$id', 5, 'é'])
    assert.throws(() => settingsFrom({ models: { claude: { draft: bad } } }), /model/);
  assert.equal(
    settingsFrom({ models: { claude: { draft: 'x'.repeat(100) } } }).models.claude.draft.length,
    100
  );
  assert.throws(() => settingsFrom({ models: [] }));
  assert.throws(() => settingsFrom({ models: { openai: 'gpt' } }));
  // Unknown providers and steps are dropped.
  const odd = settingsFrom({ models: { gemini: { draft: 'g' }, claude: { magic: 'm' } } });
  assert.deepEqual(Object.keys(odd.models), ['claude', 'openai']);
  assert.equal('magic' in odd.models.claude, false);
});

test('v1 model and semanticModel seed the OpenAI models only', () => {
  const s = settingsFrom({ model: 'gpt-5-mini', semanticModel: 'text-embedding-3-large' });
  for (const step of ['draft', 'interval', 'tutor'])
    assert.equal(s.models.openai[step], 'gpt-5-mini');
  assert.equal(s.models.openai.cleanup, 'gpt-6-sol');
  assert.equal(s.models.openai.search, 'text-embedding-3-large');
  assert.deepEqual(s.models.claude, MODEL_DEFAULTS.claude);
  // The v1 fields themselves are dropped once they have seeded the models.
  assert.equal('model' in s, false);
  assert.equal('semanticModel' in s, false);
  // An explicit v2 model wins over the seed, and v2 settings are not seeded.
  assert.equal(
    settingsFrom({ model: 'old', models: { openai: { draft: 'new' } } }).models.openai.draft,
    'new'
  );
  const v2 = settingsFrom({ schemaVersion: 2, model: 'old', semanticModel: 'old-embed' });
  assert.deepEqual(v2.models.openai, MODEL_DEFAULTS.openai);
  // Empty or unusable v1 values seed nothing and do not throw.
  assert.deepEqual(settingsFrom({ model: '', semanticModel: '' }).models, MODEL_DEFAULTS);
  assert.deepEqual(settingsFrom({ model: 'two words' }).models, MODEL_DEFAULTS);
});

test('resetModels restores one provider and leaves the other alone', () => {
  const s = settingsFrom({
    models: { claude: { draft: 'a', cleanup: 'b' }, openai: { draft: 'c', transcription: 'd' } }
  });
  const reset = resetModels(s, 'openai');
  assert.deepEqual(reset.models.openai, MODEL_DEFAULTS.openai);
  assert.deepEqual(reset.models.claude, s.models.claude);
  assert.equal(s.models.openai.draft, 'c');
  reset.models.openai.draft = 'x';
  assert.equal(MODEL_DEFAULTS.openai.draft, 'gpt-6-luna');
  assert.deepEqual(resetModels(s, 'claude').models.claude, MODEL_DEFAULTS.claude);
  assert.throws(() => resetModels(s, 'gemini'));
});

test('prices keep user additions, fill default models and clamp to 0-1000', () => {
  const s = settingsFrom({
    prices: {
      'my-model': { input: 3, output: 15, cacheRead: -4, cacheWrite: 5000, junk: 1 },
      'gpt-6-sol': { input: 7 },
      'whisper-x': { perMinute: 0.006 }
    }
  });
  assert.deepEqual(s.prices['my-model'], { input: 3, output: 15, cacheRead: 0, cacheWrite: 1000 });
  assert.deepEqual(s.prices['gpt-6-sol'], { input: 7 });
  assert.deepEqual(s.prices['whisper-x'], { perMinute: 0.006 });
  assert.deepEqual(s.prices['gpt-6-luna'], DEFAULTS.prices['gpt-6-luna']);
  const long = settingsFrom({ prices: { m: { longInputThreshold: 200000, longInput: 2000 } } });
  assert.deepEqual(long.prices.m, { longInputThreshold: 200000, longInput: 1000 });
  assert.deepEqual(settingsFrom({ prices: { m: { input: 'free' } } }).prices.m, {});
  assert.throws(() => settingsFrom({ prices: { 'bad id': { input: 1 } } }));
  assert.throws(() => settingsFrom({ prices: { m: 5 } }));
  assert.throws(() => settingsFrom({ prices: [] }));
});

test('settingsFrom drops unknown and key-like fields, at every level', () => {
  const secret = 'sk-test-0123456789';
  const s = settingsFrom({
    apiKey: secret,
    api_key: secret,
    token: secret,
    'apiKey:claude': secret,
    'apiKey:openai': secret,
    authorization: secret,
    password: secret,
    bridgeToken: secret,
    provider: 'openai',
    models: { claude: { apiKey: secret, draft: 'claude-haiku-5-5' }, apiKey: secret },
    budgets: { claude: { key: secret, credit: 5 }, token: secret },
    prices: { m: { apiKey: secret, input: 1 } }
  });
  assert.doesNotMatch(JSON.stringify(s), /sk-test|secret/);
  assert.deepEqual(
    Object.keys(s).sort(),
    Object.keys(DEFAULTS).sort(),
    'only the documented settings remain'
  );
});

test('v5 adds the cleanup pass, off, and changes nothing else', () => {
  assert.equal(DEFAULTS.cleanupPass, false);
  // A v4 file (every setting it had, saved before the cleanup pass existed) gains it, off.
  // eslint-disable-next-line no-unused-vars -- rest destructuring drops the v5 field
  const { cleanupPass, ...v4 } = { ...settingsFrom(), noteMode: 'hybrid', schemaVersion: 4 };
  assert.deepEqual(settingsFrom(v4), {
    ...v4,
    schemaVersion: SETTINGS_VERSION,
    cleanupPass: false
  });
  // Turned on, it stays on, and a v5 file round-trips unchanged.
  const on = settingsFrom({ ...v4, cleanupPass: true });
  assert.equal(on.cleanupPass, true);
  assert.deepEqual(settingsFrom(on), on);
});

test('v6 moves the default vault layout to the current one and adds the Gemini Notebook settings', () => {
  // The old default patterns become the new ones; the section folder and upload settings arrive.
  const v5 = {
    ...settingsFrom(),
    schemaVersion: 5,
    folderPattern: '{platform}/{course}--{courseId}',
    notePattern: '{order} {lesson}--{lessonId}'
  };
  for (const key of ['sectionPattern', 'notebookUpload', 'googleClientId', 'uploadUpdates'])
    delete v5[key];
  const s = settingsFrom(v5);
  assert.equal(s.folderPattern, '{category}/{course}');
  assert.equal(s.sectionPattern, '{sectionNumber} {section}');
  assert.equal(s.notePattern, '{lectureInSection} {lesson}');
  assert.equal(s.notebookUpload, false);
  assert.equal(s.googleClientId, '');
  assert.equal(s.uploadUpdates, 'ask');
  // A changed pattern is kept, whatever its schema version.
  const custom = settingsFrom({
    ...v5,
    folderPattern: '{subject}/{course}',
    notePattern: '{order} {lesson}'
  });
  assert.equal(custom.folderPattern, '{subject}/{course}');
  assert.equal(custom.notePattern, '{order} {lesson}');
  // A v6 file keeps the earlier patterns when the learner chose them again.
  assert.equal(
    settingsFrom({ schemaVersion: 6, folderPattern: '{platform}/{course}--{courseId}' })
      .folderPattern,
    '{platform}/{course}--{courseId}'
  );
  // The section folder is one folder or none; the client id is Google's; updates ask or go.
  assert.equal(settingsFrom({ sectionPattern: '  ' }).sectionPattern, '');
  assert.throws(() => settingsFrom({ sectionPattern: 'a/b' }), /single folder/);
  const id = '123456789012-abcdefghijklmnop0123456789abcdef.apps.googleusercontent.com';
  assert.equal(settingsFrom({ googleClientId: ` ${id} ` }).googleClientId, id);
  assert.throws(() => settingsFrom({ googleClientId: 'not-an-id' }), /OAuth client id/);
  assert.equal(settingsFrom({ uploadUpdates: 'auto' }).uploadUpdates, 'auto');
  assert.throws(() => settingsFrom({ uploadUpdates: 'never' }), /changed after its upload/);
  assert.throws(() => settingsFrom({ notebookUpload: 'yes' }), /notebookUpload/);
});

test('v4 adds LinkedIn Learning to older platform lists and keeps a later choice', () => {
  assert.deepEqual(DEFAULTS.platforms, ['youtube', 'udemy', 'coursera', 'linkedin']);
  const v3 = { ...settingsFrom({ schemaVersion: 3 }), schemaVersion: 3 };
  v3.platforms = ['youtube', 'udemy', 'coursera'];
  const migrated = settingsFrom(v3);
  // Only the platform list and the version change.
  assert.deepEqual(migrated, {
    ...v3,
    schemaVersion: SETTINGS_VERSION,
    platforms: ['youtube', 'udemy', 'coursera', 'linkedin']
  });
  // A choice made on an older version (a platform off) is kept; LinkedIn joins on.
  assert.deepEqual(settingsFrom({ schemaVersion: 3, platforms: ['udemy'] }).platforms, [
    'udemy',
    'linkedin'
  ]);
  // Already listed, not listed twice; a v4 file that leaves it off keeps it off.
  assert.deepEqual(settingsFrom({ schemaVersion: 3, platforms: ['linkedin', 'udemy'] }).platforms, [
    'linkedin',
    'udemy'
  ]);
  const off = settingsFrom({ schemaVersion: 4, platforms: ['youtube', 'udemy', 'coursera'] });
  assert.deepEqual(off.platforms, ['youtube', 'udemy', 'coursera']);
  assert.deepEqual(settingsFrom(off), off);
  assert.throws(() => settingsFrom({ platforms: ['linkedin.com'] }));
});

test('note mode: Off stays the default, every mode is kept, and a profile can switch AI on', () => {
  assert.equal(DEFAULTS.noteMode, 'off');
  assert.equal(DEFAULTS.noteInterval, 5);
  for (const noteMode of NOTE_MODES) assert.equal(settingsFrom({ noteMode }).noteMode, noteMode);
  // A v4 settings file keeps its mode and interval.
  const v4 = settingsFrom({ schemaVersion: 4, noteMode: 'interval', noteInterval: 10 });
  assert.deepEqual([v4.noteMode, v4.noteInterval], ['interval', 10]);
  // The runner runs when a course turns AI on even though the global mode is Off.
  assert.equal(aiNotesAvailable(DEFAULTS, {}), false);
  assert.equal(aiNotesAvailable(DEFAULTS, { courses: { a: { noteMode: 'off' } } }), false);
  assert.equal(aiNotesAvailable(DEFAULTS, { courses: { a: { noteMode: 'hybrid' } } }), true);
  assert.deepEqual(effectiveNoteMode(DEFAULTS, { noteMode: 'hybrid', noteInterval: '3' }), {
    noteMode: 'hybrid',
    noteInterval: 3
  });
});

test('code escalation is off by default, and an older settings file gains it off', () => {
  assert.equal(DEFAULTS.codeEscalation, false);
  const { codeEscalation, ...older } = settingsFrom();
  assert.equal(codeEscalation, false);
  assert.equal(settingsFrom(older).codeEscalation, false);
  assert.equal(settingsFrom({ ...older, codeEscalation: true }).codeEscalation, true);
  assert.throws(() => settingsFrom({ ...older, codeEscalation: 'yes' }));
});

const LECTURE = {
  id: 'l1',
  platform: 'udemy',
  course: 'Course',
  courseId: 'c1',
  lesson: 'Lecture',
  lessonId: 'l1'
};
test('every pattern field listed is one the note paths fill, and no other', () => {
  for (const field of PATTERN_FIELDS)
    assert.doesNotMatch(core.patternPath(`{${field}}`, LECTURE), /[{}]/, field);
  for (const field of ['title', 'Course', 'constructor', 'toString', '__proto__'])
    assert.throws(() => core.patternPath(`{${field}}`, LECTURE), /Unknown path field/, field);
  // Preferences lists the same fields under the patterns.
  const page = readFileSync(new URL('../../extension/workbench.html', import.meta.url), 'utf8'),
    help = page.match(/Patterns support ([^.]*)\./)[1];
  assert.deepEqual(
    [...help.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort(),
    [...PATTERN_FIELDS].sort()
  );
});

test('a pattern with a field that does not exist is refused, naming it and the ones that work', () => {
  for (const key of ['folderPattern', 'sectionPattern', 'notePattern'])
    assert.throws(
      () => checkPatterns({ ...DEFAULTS, [key]: '{lesson} {title}' }),
      error =>
        error.message.includes('no field {title}') &&
        PATTERN_FIELDS.every(field => error.message.includes(`{${field}}`)),
      key
    );
  checkPatterns(DEFAULTS);
  checkPatterns(v1);
  checkPatterns({});
});

test('a pattern stored before that check reads as the default, so notes save again', () => {
  const stored = {
      ...settingsFrom(),
      folderPattern: '{category}/{title}',
      sectionPattern: '{nope}',
      notePattern: '{order} {lesson}',
      language: 'Arabic'
    },
    s = settingsFrom(stored);
  assert.deepEqual(
    [s.folderPattern, s.sectionPattern, s.notePattern, s.language],
    [DEFAULTS.folderPattern, DEFAULTS.sectionPattern, '{order} {lesson}', 'Arabic']
  );
  assert.equal(core.notePlace(LECTURE, s).folder, 'Courses/Unsorted/Course/01 Lectures');
});
