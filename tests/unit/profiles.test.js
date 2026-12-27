/**
 * @file The subject and course profiles: one writer (db.js updateProfiles), and what "Use inherited
 * preferences" and a starting lecture take from them (knowledge.js).
 */
import test, { before, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { extensionFiles, readExtension } from '../../scripts/extension-files.mjs';
import { installFakeIdb, stores } from '../support/fake-idb.mjs';
import { inheritedProfile, startSettings } from '../../extension/library/knowledge.js';
import { organizeDue } from '../../extension/ai/organize.js';
import { DEFAULTS, aiNotesOn } from '../../extension/shared/settings.js';

let db;
before(async () => {
  installFakeIdb();
  db = await import('../../extension/library/db.js');
  await db.get('settings');
});
beforeEach(() => stores.forEach(store => store.rows.clear()));

test('two changes at once both survive', async () => {
  await db.put('profiles', { courses: { 'udemy:c1': { template: 'programming' } } });
  // A form saved in the window while the AI's suggestion lands in the engine.
  await Promise.all([
    db.updateProfiles(({ courses }) => {
      courses['udemy:c1'] = { ...courses['udemy:c1'], noteMode: 'hybrid' };
    }),
    db.updateProfiles(({ courses }) => {
      courses['udemy:c1'] = { ...courses['udemy:c1'], subject: 'Web', organizeAsked: 7 };
    }),
    db.updateProfiles(({ subjects }) => {
      subjects.Web = { detail: 'concise' };
    })
  ]);
  assert.deepEqual(await db.get('profiles'), {
    courses: {
      'udemy:c1': {
        template: 'programming',
        noteMode: 'hybrid',
        subject: 'Web',
        organizeAsked: 7
      }
    },
    subjects: { Web: { detail: 'concise' } }
  });
});

test('a change that answers false, or fails, writes nothing', async () => {
  assert.equal(await db.updateProfiles(() => false), false);
  assert.equal(await db.get('profiles'), undefined);
  await assert.rejects(
    db.updateProfiles(({ courses }) => {
      courses.x = {};
      throw Error('no');
    }),
    /no/
  );
  assert.equal(await db.get('profiles'), undefined);
});

test('nothing else writes the profiles record', () => {
  for (const file of extensionFiles('.js'))
    assert.doesNotMatch(readExtension(file), /put\(\s*'profiles'/, file);
});

test('inherited preferences keep the course’s names and that the AI was asked', () => {
  const asked = { subject: '', learningPath: '', organizeAsked: 1, suggested: { at: 1 } },
    profile = {
      ...asked,
      template: 'programming',
      language: 'Arabic',
      detail: 'concise',
      noteMode: 'off',
      noteInterval: 5,
      extraInstructions: 'x',
      noteParts: { terms: false }
    },
    lecture = { platform: 'udemy', courseId: 'c1' };
  assert.deepEqual(inheritedProfile(profile), asked);
  assert.equal(
    organizeDue(lecture, inheritedProfile(profile)),
    false,
    'never asked, or paid, twice'
  );
  assert.equal(organizeDue(lecture, {}), true);
  assert.deepEqual(inheritedProfile({ detail: 'concise' }), {});
});

test('a starting lecture follows its course’s own note mode, not the global one', () => {
  const page = { platform: 'udemy', courseId: 'c1' },
    on = { ...DEFAULTS, noteMode: 'realtime' },
    notes = (global, profiles, prior) => aiNotesOn(startSettings(global, page, prior, profiles));
  assert.equal(notes(on, { courses: { 'udemy:c1': { noteMode: 'off' } } }), false);
  assert.equal(notes(DEFAULTS, { courses: { 'udemy:c1': { noteMode: 'interval' } } }), true);
  assert.equal(notes(on, {}), true);
  assert.equal(notes(DEFAULTS), false);
  // A subject's mode counts too: a saved lesson's subject, or the one its course gives a new one.
  const subjects = { Web: { noteMode: 'hybrid' } };
  assert.equal(notes(DEFAULTS, { subjects }, { subject: 'Web' }), true);
  assert.equal(notes(DEFAULTS, { subjects, courses: { 'udemy:c1': { subject: 'Web' } } }), true);
  assert.equal(notes(DEFAULTS, { subjects }), false);
});
