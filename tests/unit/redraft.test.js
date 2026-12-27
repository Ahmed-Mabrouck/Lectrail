/**
 * @file Redraft from saved evidence: a recorded lecture's saved captions and
 * screenshots play back through the same timeline player the measurement harness uses, so a
 * redraft makes the same calls the harness makes, in every mode with and without the cleanup pass.
 * The answers are the fixtures' recorded ones: nothing here calls a provider.
 */
import test, { before } from 'node:test';
import assert from 'node:assert/strict';
import { installFakeIdb, stores } from '../support/fake-idb.mjs';
import {
  LECTURES,
  LONG_LECTURES,
  lectureSettings,
  loadLecture,
  playMode,
  recordedAnswer
} from '../support/lecture-scenarios.mjs';
import {
  applyAnswer,
  evidenceOf,
  evidenceSignature,
  redraftBlock,
  redraftFields,
  redraftPlayer,
  redraftSettings,
  shadowOf
} from '../../extension/ai/redraft.js';
import { estimateRedraft, redraftLabel } from '../../extension/ai/note-cost.js';
import { DEFAULTS } from '../../extension/shared/settings.js';

// A recorded lecture as the library holds it: its evidence, and the notes its live Real-time run
// wrote (handles on the cues and frames included, as the engine saves them).
function recordedLesson(name) {
  const lecture = loadLecture(name),
    live = playMode(lecture, 'realtime').session;
  return {
    lecture,
    lesson: {
      ...structuredClone(lecture.session),
      cues: structuredClone(live.cues),
      frames: live.frames.map(f => ({ ...f, assetKey: `${lecture.session.id}:${f.id}` })),
      events: [],
      result: structuredClone(live.result),
      lastSeconds: lecture.session.duration,
      personalNotes: 'My own thoughts, written by hand.',
      left: true
    }
  };
}
// The harness stands a tiny JPEG in for every image; a redraft reads the stored one.
const withoutImages = input => ({
  ...input,
  ...(input.images && {
    images: input.images.map(image => {
      const copy = { ...image };
      delete copy.dataUrl;
      return copy;
    })
  })
});

for (const mode of ['realtime', 'hybrid', 'interval'])
  for (const cleanup of [false, true])
    test(`a redraft in ${mode}${cleanup ? ' with the cleanup' : ''} makes the harness's calls and notes`, () => {
      for (const name of [...LECTURES, ...LONG_LECTURES]) {
        const { lecture, lesson } = recordedLesson(name),
          harness = playMode(lecture, mode, { cleanup }),
          settings = redraftSettings(lectureSettings(lecture, mode), { mode, cleanup }),
          { shadow, steps } = redraftPlayer(lesson, settings),
          calls = [];
        for (const step of steps) {
          const answer = recordedAnswer(lecture, step);
          assert.ok(answer, `${name}: ${step.kind} ${step.index + 1} has an answer`);
          calls.push({ kind: step.kind, input: step.input });
          applyAnswer(shadow, step, answer);
        }
        assert.deepEqual(
          calls.map(c => c.kind),
          harness.steps.map(s => s.kind),
          `${name}: the same calls in the same order`
        );
        assert.deepEqual(
          calls.map(c => withoutImages(c.input)),
          harness.steps.map(s => withoutImages(s.input)),
          `${name}: the same requests`
        );
        assert.deepEqual(shadow.result, harness.session.result, `${name}: the same notes`);
        assert.equal(shadow.repeatsDropped, harness.session.repeatsDropped);
        assert.deepEqual(shadow.uncoveredCueIds, harness.session.uncoveredCueIds);
        // The lesson shows it was tidied only when the redraft's cleanup was applied.
        assert.equal(
          typeof redraftFields(lesson, shadow, evidenceSignature(lesson)).cleanedAt,
          cleanup && calls.some(c => c.kind === 'cleanup') ? 'number' : 'undefined',
          `${name}: tidied by the cleanup pass`
        );
      }
    });

test('a redraft never touches the lecture it replays', () => {
  const { lecture, lesson } = recordedLesson('dictionaries'),
    before = structuredClone(lesson),
    settings = redraftSettings(lectureSettings(lecture, 'realtime'), { mode: 'hybrid' });
  const { shadow, steps } = redraftPlayer(lesson, settings);
  for (const step of steps) applyAnswer(shadow, step, recordedAnswer(lecture, step));
  assert.deepEqual(lesson, before);
  assert.notEqual(shadow.result, lesson.result);
  // The copy numbers its own cues, frames and sections.
  assert.ok(shadow.cues.every(c => c.h));
});

test('a redraft plays with the mode, service and cleanup picked for it', () => {
  const base = { provider: 'claude', noteMode: 'off', cleanupPass: true, detail: 'concise' };
  assert.deepEqual(redraftSettings(base, { mode: 'hybrid', provider: 'openai', cleanup: false }), {
    provider: 'openai',
    noteMode: 'hybrid',
    cleanupPass: false,
    detail: 'concise'
  });
  assert.equal(redraftSettings(base, { mode: 'hybrid' }).provider, 'claude');
});

test('a lecture can be redrafted when it is recorded, has evidence and is not recording', () => {
  const { lesson } = recordedLesson('intro');
  assert.equal(redraftBlock(lesson), '');
  assert.match(redraftBlock({ ...lesson, sourceKind: 'document' }), /Only a recorded lecture/);
  assert.match(redraftBlock(lesson, { recording: true }), /Pause or stop recording/);
  assert.match(redraftBlock({ ...lesson, cues: [], frames: [] }), /no saved captions/);
  assert.match(redraftBlock(null), /Open a lesson/);
});

test('edited sections and the edited summary seed the redraft and cover their evidence', () => {
  const { lesson } = recordedLesson('dictionaries'),
    edited = lesson.result.sections[1];
  edited.body = 'My own words about this part.';
  lesson.userEditedSectionIds = [edited.id];
  lesson.userEditedSummary = true;
  lesson.result.summary = 'My summary.';
  const shadow = shadowOf(lesson);
  assert.deepEqual(shadow.result.sections, [edited]);
  assert.equal(shadow.result.summary, 'My summary.');
  const cueIds = new Set(lesson.cues.map(c => c.id)),
    frameIds = new Set(lesson.frames.map(f => f.id));
  assert.ok(edited.evidenceIds.some(id => cueIds.has(id)));
  for (const id of edited.evidenceIds) {
    if (cueIds.has(id)) assert.ok(shadow.processedCueIds.includes(id));
    if (frameIds.has(id)) assert.ok(shadow.processedFrameIds.includes(id));
  }
  assert.equal(shadow.cues.length, 0);
  assert.equal(shadow.personalNotes, undefined);
  // Without edits the redraft starts from nothing.
  assert.equal(
    shadowOf({ ...lesson, userEditedSectionIds: [], userEditedSummary: false }).result,
    null
  );
});

test('an estimate comes from the lecture, before anything is called', () => {
  const lesson = recordedLesson('seminar').lesson,
    evidence = evidenceOf(lesson),
    ask = (settings = {}, lecture = {}) =>
      estimateRedraft(
        { ...DEFAULTS, noteMode: 'hybrid', ...settings },
        {
          seconds: evidence.duration,
          cueChars: evidence.cueChars,
          frames: evidence.sentFrames,
          ...lecture
        }
      );
  const plain = ask();
  assert.ok(plain.priced && plain.usd > 0 && plain.calls >= 26, JSON.stringify(plain));
  // The cleanup is one more call, priced on its own model; Hybrid then plays as Real-time.
  const tidy = ask({ cleanupPass: true });
  assert.equal(tidy.calls, ask({ noteMode: 'realtime' }).calls + 1);
  assert.ok(tidy.usd > ask({ noteMode: 'realtime' }).usd);
  // A lecture twice as long costs a little over twice as much, since each call sends the notes so
  // far; denser speech costs more.
  const long = ask(
    {},
    {
      seconds: evidence.duration * 2,
      cueChars: evidence.cueChars * 2,
      frames: evidence.sentFrames * 2
    }
  );
  assert.ok(long.usd > plain.usd * 2 && long.usd < plain.usd * 2.6, `${plain.usd} ${long.usd}`);
  assert.ok(ask({}, { cueChars: evidence.cueChars * 2 }).usd > plain.usd);
  // Screenshots are priced per image.
  assert.ok(ask({}, { frames: 0 }).usd < plain.usd);
  // The other service, its own models; no price means no guess.
  const openai = ask({ provider: 'openai' });
  assert.ok(openai.priced && openai.usd > 0);
  const unpriced = ask({ prices: {} });
  assert.equal(unpriced.priced, false);
  assert.deepEqual(unpriced.missing, [DEFAULTS.models.claude.draft]);
  // With code escalation on, the share of the lecture that shows code goes to its model.
  const coding = ask({}, { code: { calls: 0.6, text: 0.6, images: 0.8 } });
  assert.ok(coding.usd > plain.usd * 5 && coding.calls === plain.calls);
  assert.equal(ask({}, { code: { calls: 0, text: 0, images: 0 } }).usd, plain.usd);
  // Interval makes the fewest calls.
  assert.ok(ask({ noteMode: 'interval' }).calls < plain.calls);
  assert.equal(ask({ noteMode: 'off' }).usd, 0);
});

/* ------------------------- The new revision, in the database ------------------------- */

let db;
before(async () => {
  installFakeIdb();
  db = await import('../../extension/library/db.js');
});

test('the result is a new revision, History keeps the old one, and restoring brings it back', async () => {
  const { lecture, lesson } = recordedLesson('dictionaries'),
    edited = lesson.result.sections.at(-1);
  edited.body = 'Corrected by the learner, word for word.';
  lesson.userEditedSectionIds = [edited.id];
  const oldResult = structuredClone(lesson.result),
    oldEdited = JSON.stringify(edited);
  await db.put('session-index', []);
  await db.saveSession(structuredClone(lesson), { reason: 'generated' });
  const stored = await db.get('session:' + lesson.id, false);
  assert.equal(stored.personalNotes, lesson.personalNotes);
  const signature = evidenceSignature(stored);

  // The redraft: Interval with the fixture's recorded answers, over a shadow of the lecture.
  const settings = redraftSettings(lectureSettings(lecture, 'realtime'), { mode: 'interval' }),
    { shadow, steps } = redraftPlayer(stored, settings);
  for (const step of steps) {
    const answer = recordedAnswer(lecture, step);
    // The seeded edited section changes what the recorded answers can cite; only the kept
    // notes matter here, so an answer the seeded notes refuse is skipped.
    try {
      applyAnswer(shadow, step, answer);
    } catch {
      // A recorded answer written for the whole lecture may name a section that is not there.
    }
  }
  shadow.result ??= { sessionId: lesson.id, summary: 'S', sections: [], screenshots: [] };
  const revisionBefore = stored.noteRevision;
  await db.saveSession(
    { id: lesson.id },
    { reason: 'redraft', update: current => redraftFields(current, shadow, signature) }
  );

  const after = await db.get('session:' + lesson.id, false);
  // The edited section and My notes are exactly as they were.
  const kept = after.result.sections.find(s => s.id === edited.id);
  assert.equal(JSON.stringify(kept), oldEdited);
  assert.equal(after.personalNotes, lesson.personalNotes);
  assert.deepEqual(after.userEditedSectionIds, [edited.id]);
  assert.equal(after.noteMode, '');
  assert.equal(after.noteRevision, revisionBefore + 1);
  // The notes it replaced are in History, as a redraft's revision.
  const revisions = [...stores.get('records').rows]
    .filter(([key]) => key.startsWith(`revision:${lesson.id}:`))
    .map(([, value]) => value);
  const previous = revisions.find(r => r.reason === 'redraft');
  assert.ok(previous, 'a revision records the notes before the redraft');
  assert.deepEqual(previous.result, oldResult);
  assert.deepEqual(previous.userEditedSectionIds, [edited.id]);

  // Restore this version (hub.js): the old notes come back as a newer revision.
  const owner = await db.get('session:' + lesson.id, false);
  owner.result = previous.result;
  owner.userEditedSectionIds = previous.userEditedSectionIds;
  await db.saveSession(owner);
  const restored = await db.get('session:' + lesson.id, false);
  assert.deepEqual(restored.result, oldResult);
  assert.equal(restored.noteRevision, after.noteRevision + 1);
  assert.equal(restored.personalNotes, lesson.personalNotes);
});

test('a redraft is refused, and the notes stay, if the evidence changed or nothing was written', async () => {
  const { lesson } = recordedLesson('intro');
  lesson.id = 'stale-lesson';
  await db.saveSession(structuredClone(lesson), { reason: 'generated' });
  const stored = await db.get('session:' + lesson.id, false),
    signature = evidenceSignature(stored),
    shadow = { ...shadowOf(stored), result: structuredClone(stored.result) };
  // A caption arrived while the redraft ran.
  stored.cues.push({ id: 'late', start: 1, end: 2, text: 'A late caption.' });
  await db.saveSession(stored);
  await assert.rejects(
    db.saveSession(
      { id: lesson.id },
      { reason: 'redraft', update: current => redraftFields(current, shadow, signature) }
    ),
    /changed while its notes were being redrafted/
  );
  assert.throws(
    () => redraftFields(stored, { ...shadow, result: null }, evidenceSignature(stored)),
    /wrote no notes/
  );
  const after = await db.get('session:' + lesson.id, false);
  assert.deepEqual(after.result, lesson.result);
});

test('the Redraft button says the cost once, also under a cent', () => {
  const label = usd => redraftLabel({ priced: true, usd });
  assert.equal(label(0.004), 'Redraft notes for less than $0.01');
  assert.equal(label(0.42), 'Redraft notes for about $0.42');
  assert.equal(redraftLabel({ priced: false, usd: 0 }), 'Redraft notes');
});
