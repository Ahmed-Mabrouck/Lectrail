/**
 * @file Set up Lectrail (welcome.js): when it shows, which step is done, and the estimate for a
 * lecture.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS } from '../../extension/shared/settings.js';
import {
  STEPS,
  WELCOME_RECORD,
  aiStep,
  nextStep,
  stepStates,
  welcomeDue
} from '../../extension/ui/welcome.js';
import { estimateText, lectureEstimate } from '../../extension/ai/lecture-estimate.js';
import { estimateHourly, estimateRedraft } from '../../extension/ai/note-cost.js';
import { courseKey, effectiveSettings } from '../../extension/library/knowledge.js';

// db.js opens IndexedDB when imported; the stub never opens a database.
globalThis.indexedDB ??= { open: () => ({}) };
const { portableKey } = await import('../../extension/library/backup.js');

const fresh = { record: undefined, stored: false, lessons: 0, vault: '', key: false };

test('the welcome shows by itself on a fresh install only', () => {
  assert.equal(welcomeDue(fresh), true);
  // Someone who used Lectrail before the welcome existed never meets it.
  for (const had of [{ lessons: 1 }, { stored: true }, { vault: 'Notes' }, { key: true }])
    assert.equal(welcomeDue({ ...fresh, ...had }), false, JSON.stringify(had));
});

test('a welcome that was started comes back until it is finished, closed or not needed', () => {
  const started = {
    ...fresh,
    record: { state: 'started' },
    stored: true,
    vault: 'Notes',
    key: true
  };
  assert.equal(welcomeDue(started), true);
  assert.equal(welcomeDue({ ...started, lessons: 1 }), false);
  assert.equal(welcomeDue({ ...started, record: { state: 'done' } }), false);
  assert.equal(welcomeDue({ ...fresh, record: { state: 'done' } }), false);
  assert.equal(portableKey(WELCOME_RECORD), false);
});

const states = now => Object.fromEntries(stepStates(now).map(s => [s.key, s.state]));

test('nothing is ticked before you chose it, though the settings have defaults', () => {
  assert.deepEqual(states({ settings: DEFAULTS }), {
    vault: 'todo',
    service: 'todo',
    key: 'todo',
    mode: 'todo',
    sample: 'todo'
  });
  assert.equal(nextStep(stepStates({ settings: DEFAULTS })), STEPS[0]);
});

test('a step is done by what is stored, skipped by your word, and done wins', () => {
  const settings = structuredClone(DEFAULTS);
  settings.provider = 'openai';
  const record = { skipped: ['vault', 'key'], chosen: { service: true } };
  assert.deepEqual(states({ settings, record }), {
    vault: 'skipped',
    service: 'done',
    key: 'skipped',
    mode: 'todo',
    sample: 'todo'
  });
  assert.equal(states({ settings, record, vault: 'Notes' }).vault, 'done');
  // Choosing Off is a choice.
  assert.equal(states({ settings, record: { chosen: { mode: true } } }).mode, 'done');
});

test('a key without its credit leaves the key step open, for the service in use', () => {
  const settings = structuredClone(DEFAULTS);
  settings.provider = 'claude';
  assert.equal(states({ settings, keys: { claude: true } }).key, 'todo');
  settings.budgets.claude.credit = 20;
  assert.equal(states({ settings, keys: { claude: true } }).key, 'done');
  assert.equal(states({ settings, keys: { openai: true } }).key, 'todo');
  assert.equal(aiStep(stepStates({ settings, keys: {} })), 'service');
  assert.equal(aiStep(stepStates({ settings, record: { chosen: { service: true } } })), 'key');
  assert.equal(aiStep(stepStates({ settings, keys: { claude: true } })), 'mode');
});

test('a lecture’s estimate follows the hourly one, the mode and the length', () => {
  const settings = { ...structuredClone(DEFAULTS), noteMode: 'realtime', codeEscalation: false };
  for (const mode of ['realtime', 'hybrid', 'interval']) {
    const hour = lectureEstimate({ settings, mode, seconds: 3600 }),
      hourly = estimateHourly({ ...settings, noteMode: mode }, { live: true });
    // The two come from the same measured figures, so an hour's lecture costs about an hour. More
    // earlier notes add up in it than in the 45 minutes an hour's figure is made of.
    assert.ok(hour.usd / hourly.usd > 1 && hour.usd / hourly.usd < 1.1, `${mode} ${hour.usd}`);
    assert.ok(lectureEstimate({ settings, mode, seconds: 600 }).usd < hour.usd);
  }
  // It is about to be watched: with calls five minutes apart the instructions are paid for again.
  const interval = { ...settings, noteMode: 'interval' };
  assert.ok(
    lectureEstimate({ settings: interval, seconds: 3600 }).usd >
      estimateRedraft(interval, { seconds: 3600 }).usd
  );
  // The course's own detail and guidance count (knowledge.js effectiveSettings).
  const session = { platform: 'udemy', courseId: 'c' },
    own = { detail: 'comprehensive', extraInstructions: 'Keep every number. '.repeat(20) };
  assert.ok(
    lectureEstimate({
      settings: effectiveSettings(settings, session, { courses: { [courseKey(session)]: own } }),
      seconds: 3600
    }).usd > lectureEstimate({ settings, seconds: 3600 }).usd
  );
});

test('there is no estimate without a mode, a length or a price', () => {
  const settings = { ...structuredClone(DEFAULTS), noteMode: 'realtime' };
  assert.equal(lectureEstimate({ settings, mode: 'off', seconds: 600 }), null);
  for (const seconds of [0, NaN, undefined, Infinity * 0])
    assert.equal(lectureEstimate({ settings, seconds }), null);
  settings.prices = {};
  assert.equal(lectureEstimate({ settings, seconds: 600 }), null);
  assert.equal(estimateText(null), '');
});

test('the estimate is a sentence, never $0.00, and says when code can cost more', () => {
  assert.equal(estimateText({ usd: 0.0123 }), 'This lecture: about $0.01 (estimate).');
  assert.equal(estimateText({ usd: 0.004 }), 'This lecture: less than $0.01 (estimate).');
  assert.match(estimateText({ usd: 0.2, code: true }), /more with code on screen/);
  assert.match(estimateText({ usd: 0.001, code: true }), /less than \$0\.01, more/);
});
