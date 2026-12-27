/**
 * @file A run of cues can be cited, or skipped, as one range,
 * "c12-c31", as rewrites already name runs of lines. The lesson still stores every cue's own id.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  LEAN_NOTE_INSTRUCTIONS,
  NOTE_INSTRUCTIONS,
  applyDraft,
  assignHandles,
  inferenceInput,
  noteInstructionsFor,
  notePrompt,
  resultSchema,
  validateGenerated
} from '../../extension/ai/inference.js';
import { renderLesson } from '../../extension/notes/core.js';
import {
  LECTURES,
  LONG_LECTURES,
  loadLecture,
  playMode,
  rangedAnswer
} from '../support/lecture-scenarios.mjs';
import { noteResult } from '../browser/provider-fixtures.mjs';

const said = (id, start, end, text) => ({ id, start, end, text, source: 'player captions' });
function lesson(cues, extra = {}) {
  const session = {
    id: 'lesson-r',
    course: 'Course',
    lesson: 'Lesson',
    url: 'https://www.udemy.com/course/x/learn/lecture/2',
    platform: 'udemy',
    duration: 600,
    lastSeconds: 600,
    cues,
    frames: [{ id: 'frame-1', seconds: 8 }],
    events: [],
    result: null,
    processedCueIds: [],
    processedFrameIds: [],
    userEditedSectionIds: [],
    ...extra
  };
  assignHandles(session);
  return session;
}
// Seven sentences, the fourth in two fragments: c1, c2, c3, c4+c5, c6, c7, c8.
const cues = () => [
  said('a', 0, 3, 'Hello and welcome.'),
  said('b', 3, 6, 'Retries need a delay.'),
  said('c', 6, 9, 'A fixed delay is simple.'),
  said('d', 9, 12, 'But many jobs that fail together'),
  said('e', 12, 15, 'come back together.'),
  said('f', 15, 18, 'That is a thundering herd.'),
  said('g', 18, 21, 'Backoff doubles the delay.'),
  said('h', 21, 24, 'Thanks for watching.')
];
const answer = (evidenceIds, skipped = []) => ({
  sections: [{ action: 'new', id: 'n1', heading: 'Retry delays', body: '- A point.', evidenceIds }],
  screenshots: [],
  skipped,
  summary: 'S',
  questions: [],
  uncertainties: []
});
const input = s => inferenceInput(s, {}, [{ id: 'frame-1', seconds: 8 }], { whole: true });

test('the instructions say a run of cues can be one range, and the schema takes it as it is', () => {
  for (const text of [NOTE_INSTRUCTIONS, LEAN_NOTE_INSTRUCTIONS, noteInstructionsFor({})])
    assert.match(text, /Account for every cue \(or a run, "c12-c31"\)/);
  // evidenceIds and skipped are lists of strings: a range is one of them.
  const schema = resultSchema();
  assert.deepEqual(schema.properties.skipped, { type: 'array', items: { type: 'string' } });
  assert.deepEqual(schema.properties.sections.items.properties.evidenceIds, {
    type: 'array',
    items: { type: 'string' }
  });
});

test('a range cites every cue of the request numbered within it, each with its sentence', () => {
  const s = lesson(cues()),
    request = input(s);
  assert.deepEqual(
    JSON.parse(notePrompt(request).text).cues.map(c => c.id),
    ['c1', 'c2', 'c3', 'c4', 'c6', 'c7', 'c8']
  );
  const cited = ranges => validateGenerated(answer(ranges), request, s).sections[0].evidenceIds;
  assert.deepEqual(cited(['c2-c4']), ['b', 'c', 'd', 'e'], 'c4 brings its sentence (c5)');
  assert.deepEqual(cited(['c2-6', 'f1']), ['b', 'c', 'd', 'e', 'f', 'frame-1']);
  // Written backwards, a range is read the other way; overlapping ids are cited once.
  assert.deepEqual(cited(['c7-c6', 'c6']), ['f', 'g']);
  // An end the request doesn't hold is missing evidence, as a single id would be.
  for (const bad of ['c2-c9', 'c0-c3', 'c2-f1', 'c2 to c4', 'f1-f2'])
    assert.throws(
      () => cited([bad]),
      /A section cites missing evidence .* Cite only the ids in cues and frames\./,
      bad
    );
});

test('a range in skipped skips each cue in it; one naming cues the request lacks changes nothing', () => {
  const s = lesson(cues()),
    request = input(s);
  Object.assign(s, applyDraft(s, request, answer(['c2-c7', 'f1'], ['c1', 'c8-c8', 'c8-c12'])));
  assert.deepEqual(s.skippedCueIds, ['a', 'h']);
  assert.deepEqual(s.result.sections[0].evidenceIds, ['b', 'c', 'd', 'e', 'f', 'g', 'frame-1']);
  assert.deepEqual(s.processedCueIds, ['a', 'b', 'c', 'd', 'e', 'f', 'g', 'h']);
  assert.deepEqual([s.carriedCueIds, s.uncoveredCueIds], [[], []]);
  // A job queued before short ids names cues by their own ids: no ranges there.
  const t = lesson(cues()),
    legacy = { ...input(t), shortIds: false };
  assert.throws(
    () => validateGenerated(answer(['c2-c4']), legacy, t),
    /cites missing evidence \(c2-c4\)/
  );
});

// Every fixture lecture, its recorded answers written with ranges as a model following the rule
// would write them: the same notes, citations and coverage, from shorter answers.
for (const name of [...LECTURES, ...LONG_LECTURES])
  for (const mode of ['realtime', 'hybrid', 'interval'])
    test(`the ${name} lecture in ${mode} gives the same notes with ranged answers`, () => {
      const lecture = loadLecture(name),
        plain = playMode(lecture, mode),
        ranged = playMode(lecture, mode, { ranges: true });
      assert.equal(renderLesson(ranged.session), renderLesson(plain.session));
      for (const key of ['skippedCueIds', 'carriedCueIds', 'uncoveredCueIds', 'processedCueIds'])
        assert.deepEqual(ranged.session[key], plain.session[key], key);
      assert.deepEqual(
        ranged.session.result.sections.map(s => [...s.evidenceIds].sort()),
        plain.session.result.sections.map(s => [...s.evidenceIds].sort())
      );
      const size = steps =>
        steps
          .filter(step => step.kind === 'draft')
          .reduce((n, step) => n + JSON.stringify(step.answer).length, 0);
      assert.ok(size(ranged.steps) < size(plain.steps), 'shorter answers');
    });

test('a ranged answer is written from the handles the request showed', () => {
  const s = lesson(cues()),
    request = input(s);
  assert.deepEqual(
    rangedAnswer(answer(['c1', 'c2', 'c3', 'c5', 'f1', 'c7', 'c8'], ['c1', 'c8']), request)
      .sections[0].evidenceIds,
    ['c1-c4', 'f1', 'c7-c8']
  );
  // The fixture provider of the smoke tests cites every cue as one range.
  const evidence = JSON.parse(notePrompt(request).text),
    result = noteResult(evidence, { summary: 'S', heading: 'H', body: 'B', caption: 'C' });
  assert.deepEqual(result.sections[0].evidenceIds, ['c1-c8']);
  assert.deepEqual(validateGenerated(result, request, s).sections[0].evidenceIds, [
    'a',
    'b',
    'c',
    'd',
    'e',
    'f',
    'g',
    'h'
  ]);
});
