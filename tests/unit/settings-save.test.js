/**
 * @file One Save for Preferences (settings-save.js): what a save changes, how two windows with
 * their own copies of the settings avoid undoing each other, and what the dialog refuses to save.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { DEFAULTS, settingsFrom } from '../../extension/shared/settings.js';
import { valuesFromSettings } from '../../extension/ai/provider-model.js';
import {
  applyChanges,
  changesBetween,
  commitSettings,
  hasChanges,
  importedSettings,
  sparseChanges
} from '../../extension/shared/settings-save.js';

// What the main form reports for a settings object, as workbench.js reads it from FormData.
const formOf = settings => ({
  root: settings.root,
  language: settings.language,
  detail: settings.detail,
  noteMode: settings.noteMode,
  realtimeSeconds: String(settings.realtimeSeconds),
  dailyRequestLimit: String(settings.dailyRequestLimit),
  audio: settings.audio,
  platforms: [...settings.platforms],
  screenshots: settings.screenshots,
  screenshotPolicy: settings.screenshotPolicy,
  extraInstructions: settings.extraInstructions,
  folderPattern: settings.folderPattern,
  sectionPattern: settings.sectionPattern,
  notePattern: settings.notePattern,
  autoAdvance: settings.autoAdvance,
  autoSave: settings.autoSave,
  saveTranscripts: settings.saveTranscripts,
  evidenceLines: settings.evidenceLines,
  flashcardDecks: settings.flashcardDecks,
  cleanupPass: settings.cleanupPass,
  codeEscalation: settings.codeEscalation,
  exportFormat: settings.exportFormat,
  exportWords: String(settings.exportWords)
});
// A window's view of the dialog: the form fields and the AI section.
const dialogOf = settings => ({ form: formOf(settings), ai: valuesFromSettings(settings) });
const edit = (dialog, change) => ({
  form: { ...dialog.form, ...change.form },
  ai: structuredClone({ ...dialog.ai, ...change.ai })
});

// An in-memory store with the same lock the extension uses, so two saves cannot interleave.
function store(initial) {
  let stored = structuredClone(initial);
  let tail = Promise.resolve();
  return {
    read: async () => settingsFrom(structuredClone(stored)),
    write: async next => {
      stored = structuredClone(next);
    },
    lock: action => {
      const run = tail.then(action);
      tail = run.catch(() => {});
      return run;
    },
    peek: () => settingsFrom(stored)
  };
}
const save = (db, baseline, now, check) =>
  commitSettings({
    read: db.read,
    write: db.write,
    lock: db.lock,
    changes: changesBetween(baseline, now),
    check
  });

test('only the leaves that differ from the baseline are changes', () => {
  assert.equal(sparseChanges({ a: 1, b: { c: 2 } }, { a: 1, b: { c: 2 } }), undefined);
  assert.deepEqual(sparseChanges({ a: 1, b: { c: 2, d: 3 } }, { a: 1, b: { c: 5, d: 3 } }), {
    b: { c: 5 }
  });
  // A blank field and a missing one are the same: no credit typed is no credit saved.
  assert.equal(sparseChanges({ credit: undefined }, { credit: '' }), undefined);
  assert.deepEqual(sparseChanges({ credit: '5' }, { credit: '' }), { credit: '' });
  // The platform list is one value.
  assert.deepEqual(sparseChanges({ platforms: ['a', 'b'] }, { platforms: ['a'] }), {
    platforms: ['a']
  });
});

test('one save keeps Note mode and the AI settings together', async () => {
  const db = store(DEFAULTS);
  const baseline = dialogOf(await db.read());
  assert.equal(baseline.form.noteMode, 'off');
  const now = edit(baseline, {
    form: { noteMode: 'realtime' },
    ai: {
      provider: 'openai',
      budgets: {
        ...baseline.ai.budgets,
        openai: { credit: '12', capPercent: '90', resetDay: '4' }
      }
    }
  });
  const { settings, written } = await save(db, baseline, now);
  assert.equal(written, true);
  assert.equal(settings.noteMode, 'realtime');
  assert.equal(settings.provider, 'openai');
  assert.deepEqual(settings.budgets.openai, { credit: 12, capPercent: 90, resetDay: 4 });
  assert.deepEqual(db.peek(), settings, 'Both parts are in the stored settings');
  // Everything the person did not touch is as it was, including the price table and models.
  assert.deepEqual(settings.prices, DEFAULTS.prices);
  assert.deepEqual(settings.models, DEFAULTS.models);
  assert.equal(settings.language, DEFAULTS.language);
});

test('a save in one window does not undo a change saved in another', async () => {
  const db = store(DEFAULTS);
  // Two windows load the same settings.
  const studyBaseline = dialogOf(await db.read()),
    panelBaseline = dialogOf(await db.read());
  // The study window turns on Real-time and enters a Claude credit.
  const study = edit(studyBaseline, {
    form: { noteMode: 'realtime' },
    ai: {
      budgets: {
        ...studyBaseline.ai.budgets,
        claude: { credit: '20', capPercent: '95', resetDay: '1' }
      }
    }
  });
  await save(db, studyBaseline, study);
  // The side panel still holds its old copy (Off, no credit). It changes the language and one
  // model, then saves.
  const panelModels = structuredClone(panelBaseline.ai.models);
  panelModels.claude.cleanup = 'claude-opus-5-5';
  const panel = edit(panelBaseline, { form: { language: 'Arabic' }, ai: { models: panelModels } });
  const { settings } = await save(db, panelBaseline, panel);
  assert.equal(settings.language, 'Arabic', 'The panel’s own change is saved');
  assert.equal(settings.models.claude.cleanup, 'claude-opus-5-5');
  assert.equal(settings.noteMode, 'realtime', 'The study window’s Note mode is kept');
  assert.equal(settings.budgets.claude.credit, 20, 'The study window’s credit is kept');
  // The other order gives the same result: the saves commute because each sends only its edits.
  const db2 = store(DEFAULTS);
  await save(db2, panelBaseline, panel);
  await save(db2, studyBaseline, study);
  assert.deepEqual(db2.peek(), db.peek());
});

test('two saves at the same moment both land', async () => {
  const db = store(DEFAULTS);
  const baseline = dialogOf(await db.read());
  const a = edit(baseline, { form: { language: 'French' } });
  const b = edit(baseline, { form: { detail: 'concise', exportWords: '90000' } });
  await Promise.all([save(db, baseline, a), save(db, baseline, b)]);
  assert.equal(db.peek().language, 'French');
  assert.equal(db.peek().detail, 'concise');
  assert.equal(db.peek().exportWords, 90000);
});

test('nothing is written when nothing changed', async () => {
  const db = store(DEFAULTS);
  const baseline = dialogOf(await db.read());
  assert.equal(hasChanges(changesBetween(baseline, baseline)), false);
  const result = await save(db, baseline, baseline);
  assert.equal(result.written, false);
  assert.deepEqual(result.settings, settingsFrom(DEFAULTS));
});

test('an emptied Section folder pattern is saved as no section folder, and stays so', async () => {
  const db = store(DEFAULTS);
  const baseline = dialogOf(await db.read());
  const now = edit(baseline, { form: { sectionPattern: '' } });
  assert.deepEqual(changesBetween(baseline, now).form, { sectionPattern: '' });
  const result = await save(db, baseline, now);
  assert.equal(result.written, true);
  assert.equal(db.peek().sectionPattern, '');
  const again = dialogOf(await db.read());
  assert.equal(hasChanges(changesBetween(again, now)), false);
});

test('a check can refuse the save before anything is written', async () => {
  const db = store({ ...DEFAULTS, noteMode: 'realtime' });
  const baseline = dialogOf(await db.read());
  const now = edit(baseline, { form: { audio: true } });
  await assert.rejects(
    save(db, baseline, now, (current, next) => {
      if (next.audio !== current.audio)
        throw Error('Pause recording before changing audio capture.');
    }),
    /Pause recording/
  );
  assert.equal(db.peek().audio, false);
});

test('invalid values are refused, and AI errors say which section they came from', async () => {
  const db = store(DEFAULTS);
  const baseline = dialogOf(await db.read());
  const badReset = edit(baseline, {
    ai: {
      budgets: {
        ...baseline.ai.budgets,
        claude: { credit: '10', capPercent: '95', resetDay: '30' }
      }
    }
  });
  await assert.rejects(save(db, baseline, badReset), error => {
    assert.match(error.message, /Claude reset day must be a whole number from 1 to 28/);
    assert.equal(error.section, 'ai');
    return true;
  });
  const badRoot = edit(baseline, { form: { root: 'a/b' } });
  await assert.rejects(save(db, baseline, badRoot), error => {
    assert.match(error.message, /single folder name/);
    assert.equal(error.section, undefined);
    return true;
  });
  assert.deepEqual(db.peek(), settingsFrom(DEFAULTS), 'A refused save writes nothing');
  // One bad field refuses the whole save, so Note mode is not saved without its AI values.
  const mixed = edit(baseline, {
    form: { noteMode: 'realtime' },
    ai: {
      budgets: { ...baseline.ai.budgets, claude: { credit: '-4', capPercent: '95', resetDay: '1' } }
    }
  });
  await assert.rejects(save(db, baseline, mixed), /credit must be a number from 0 to 100000/);
  assert.equal(db.peek().noteMode, 'off');
});

test('applyChanges never touches keys: settings have no key field to carry one', () => {
  const next = applyChanges(settingsFrom(DEFAULTS), {
    form: { language: 'Spanish', apiKey: 'test-key-SHOULD-NOT-STICK' },
    ai: {}
  });
  assert.equal(next.language, 'Spanish');
  assert.equal(JSON.stringify(next).includes('SHOULD-NOT-STICK'), false);
});

test('a pattern with an unknown field is refused on Save, and nothing is written', async () => {
  const db = store(DEFAULTS),
    before = dialogOf(settingsFrom(DEFAULTS));
  for (const key of ['folderPattern', 'sectionPattern', 'notePattern'])
    await assert.rejects(
      commitSettings({
        ...db,
        changes: changesBetween(before, edit(before, { form: { [key]: 'Notes {title}' } }))
      }),
      /no field \{title\}\. Use only these: \{category\}, \{course\}/
    );
  assert.deepEqual(db.peek(), settingsFrom(DEFAULTS));
});

const fileOf = path => readFileSync(new URL(path, import.meta.url), 'utf8');
test('a preferences export of any version is imported', () => {
  const mine = settingsFrom({ ...DEFAULTS, language: 'Arabic', noteMode: 'hybrid' });
  assert.deepEqual(importedSettings(JSON.stringify(mine, null, 2)), mine);
  for (const path of ['../fixtures/settings.example.json', '../fixtures/settings-v1.json'])
    assert.deepEqual(importedSettings(fileOf(path)), settingsFrom(JSON.parse(fileOf(path))), path);
  // Every version since: its number, and without the settings that came later.
  for (const schemaVersion of [1, 2, 3, 4, 5, 6])
    assert.equal(
      importedSettings(
        JSON.stringify({
          ...JSON.parse(fileOf('../fixtures/settings.example.json')),
          schemaVersion
        })
      ).schemaVersion,
      6
    );
  // A short file someone wrote by hand still counts.
  assert.equal(
    importedSettings('{"root":"Notes","language":"Arabic","detail":"concise"}').root,
    'Notes'
  );
});

test('any other file is refused with one plain message', () => {
  const lesson = { id: 'l1', platform: 'udemy', course: 'C', language: 'en', cues: [], frames: [] };
  for (const text of [
    '{}',
    '[]',
    '5',
    'null',
    '"hello"',
    'true',
    '',
    'WEBVTT',
    '{"root":',
    '[{"title":"One","url":"https://www.udemy.com/course/c/learn/lecture/1"}]',
    JSON.stringify({ course: 'C', outlineSource: 'unknown', lessons: 3, missing: [], parts: 1 }),
    JSON.stringify({ format: 'lectrail-source-pack', version: 1, revisions: [] }),
    JSON.stringify({ report: 'lectrail-capture', version: '0.7.0', platform: 'udemy' }),
    JSON.stringify({ schemaVersion: 2, mediaType: 'manifest', language: 'en' }),
    JSON.stringify({ name: 'app', version: '1.0.0', provider: 'x', prices: {} }),
    JSON.stringify(lesson),
    JSON.stringify([settingsFrom()])
  ])
    assert.throws(() => importedSettings(text), /does not hold Lectrail preferences/, text);
});

test('an import with a bad value or pattern says what is wrong', () => {
  const file = over => JSON.stringify({ ...settingsFrom(), ...over });
  assert.throws(() => importedSettings(file({ folderPattern: '{title}' })), /no field \{title\}/);
  assert.throws(() => importedSettings(file({ detail: 'x' })), /note detail/);
  assert.throws(() => importedSettings(file({ schemaVersion: 99 })), /newer Lectrail/);
});
