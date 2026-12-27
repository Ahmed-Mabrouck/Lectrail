/**
 * @file Caption fragments are joined into sentence cues before
 * they are sent, and a live draft ends at a sentence end. The lesson keeps its fragments: evidence,
 * skipped, coverage and the timeline player all stay on them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  SENTENCE_RULES,
  applyDraft,
  assignHandles,
  endsSentence,
  inferenceInput,
  notePrompt,
  sentenceGroups
} from '../../extension/ai/inference.js';
import {
  LECTURES,
  LONG_LECTURES,
  lectureSession,
  lectureSteps,
  loadLecture
} from '../support/lecture-scenarios.mjs';

const said = (id, start, end, text, source = 'player captions') => ({
  id,
  start,
  end,
  text,
  source
});
const ids = groups => groups.map(group => group.map(cue => cue.id));

test('fragments join until one ends a sentence', () => {
  const cues = [
    said('a', 0, 3, 'We make an empty dictionary called counts,'),
    said('b', 3, 6, 'then loop over the words.'),
    said('c', 6, 8, 'Next comes'),
    said('d', 8.5, 10, 'the "get" method.”'),
    said('e', 10, 12, 'Is that clear?')
  ];
  assert.deepEqual(ids(sentenceGroups(cues)), [['a', 'b'], ['c', 'd'], ['e']]);
  assert.ok(endsSentence('He said "stop."') && endsSentence('(see below.)'));
  assert.ok(!endsSentence('counts dot most underscore common, two,'));
});

test('a sentence also ends at a pause, another source, a seek back, or its length limits', () => {
  // A pause of SENTENCE_RULES.pause seconds.
  assert.deepEqual(
    ids(
      sentenceGroups([said('a', 0, 3, 'so we wait'), said('b', 3 + SENTENCE_RULES.pause, 7, 'and')])
    ),
    [['a'], ['b']]
  );
  // Transcribed audio never joins a caption.
  assert.deepEqual(
    ids(
      sentenceGroups([said('a', 0, 3, 'so we wait'), said('b', 3, 6, 'and', 'transcribed audio')])
    ),
    [['a'], ['b']]
  );
  // A fragment from earlier in the video (a seek back).
  assert.deepEqual(
    ids(sentenceGroups([said('a', 30, 33, 'so we wait'), said('b', 10, 13, 'and')])),
    [['a'], ['b']]
  );
  // Captions without punctuation are cut once a sentence would hold more than 20 seconds…
  const run = Array.from({ length: 20 }, (_, i) => said('r' + i, i * 3, i * 3 + 3, 'and so on'));
  const groups = sentenceGroups(run);
  assert.deepEqual(groups.flat(), run, 'nothing lost or reordered');
  for (const group of groups)
    assert.ok(group.at(-1).end - group[0].start <= SENTENCE_RULES.seconds);
  assert.ok(groups.length >= 3);
  // …or more than 400 characters.
  const long = Array.from({ length: 6 }, (_, i) =>
    said('l' + i, i, i + 1, 'word '.repeat(30).trim())
  );
  for (const group of sentenceGroups(long))
    assert.ok(group.map(c => c.text).join(' ').length <= SENTENCE_RULES.characters);
});

// A lesson being recorded (it has a player position), handles assigned.
function lesson(cues, extra = {}) {
  const session = {
    id: 'lesson-s',
    course: 'Course',
    lesson: 'Lesson',
    url: 'https://www.udemy.com/course/x/learn/lecture/1',
    platform: 'udemy',
    duration: 600,
    lastSeconds: Math.max(...cues.map(c => c.end)),
    cues,
    frames: [],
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
const answer = (evidenceIds, extra = {}) => ({
  sections: evidenceIds.length
    ? [{ action: 'new', id: 'n1', heading: 'Counting words', body: '- A point.', evidenceIds }]
    : [],
  screenshots: [],
  skipped: [],
  summary: 'S',
  questions: [],
  uncertainties: [],
  ...extra
});

const fragments = () => [
  said('a', 0, 3, 'We make an empty dictionary called counts,'),
  said('b', 3, 6, 'then loop over the words.'),
  said('c', 6, 9, 'Hello and'),
  said('d', 9, 12, 'welcome back.'),
  said('e', 12, 15, 'Its best feature is'),
  said('f', 15, 18, 'most common.')
];

test('the model sees one cue per sentence, with its first fragment’s handle and time', () => {
  const s = lesson(fragments()),
    input = inferenceInput(s, {}, [], { whole: true });
  assert.equal(input.sentences, true);
  assert.deepEqual(
    input.cues.map(c => c.id),
    ['a', 'b', 'c', 'd', 'e', 'f'],
    'the input keeps the fragments'
  );
  assert.deepEqual(JSON.parse(notePrompt(input).text).cues, [
    {
      id: 'c1',
      t: 0,
      text: 'We make an empty dictionary called counts, then loop over the words.'
    },
    { id: 'c3', t: 6, text: 'Hello and welcome back.' },
    { id: 'c5', t: 12, text: 'Its best feature is most common.' }
  ]);
});

test('citing or skipping a sentence cites or skips each of its fragments', () => {
  const s = lesson(fragments()),
    input = inferenceInput(s, {}, [], { whole: true });
  // c6 is a fragment the model never saw: it names its sentence too.
  Object.assign(s, applyDraft(s, input, answer(['c1', 'c6'], { skipped: ['c3'] })));
  assert.deepEqual(s.result.sections[0].evidenceIds, ['a', 'b', 'e', 'f']);
  assert.equal(s.result.sections[0].seconds, 0);
  assert.deepEqual(s.skippedCueIds, ['c', 'd']);
  assert.deepEqual(s.processedCueIds, ['a', 'b', 'c', 'd', 'e', 'f']);
  assert.deepEqual([s.carriedCueIds, s.uncoveredCueIds], [[], []]);
  // A sentence left out is carried whole, and is sent again as one sentence.
  const t = lesson(fragments()),
    first = inferenceInput(t, {}, [], { whole: true });
  Object.assign(t, applyDraft(t, first, answer(['c1', 'c3'])));
  assert.deepEqual(t.carriedCueIds, ['e', 'f']);
  const again = inferenceInput(t, {}, [], { whole: true });
  assert.deepEqual(
    JSON.parse(notePrompt(again).text).cues.map(c => c.id),
    ['c5']
  );
});

test('a live draft ends at a sentence end; the rest of the sentence waits for the next draft', () => {
  const cues = fragments().slice(0, 5),
    s = lesson(cues);
  // "Its best feature is" may still go on: it waits.
  let input = inferenceInput(s, {}, []);
  assert.deepEqual(
    input.cues.map(c => c.id),
    ['a', 'b', 'c', 'd']
  );
  Object.assign(s, applyDraft(s, input, answer(['c1', 'c3'])));
  assert.deepEqual(s.processedCueIds, ['a', 'b', 'c', 'd']);
  // Its end arrives, and the next draft sends the whole sentence.
  s.cues.push(said('f', 15, 18, 'most common.'));
  s.lastSeconds = 18;
  assignHandles(s);
  input = inferenceInput(s, {}, []);
  assert.deepEqual(JSON.parse(notePrompt(input).text).cues, [
    { id: 'c5', t: 12, text: 'Its best feature is most common.' }
  ]);
});

test('the last sentence goes when it is all the draft has, the speaker paused, it is full, or the draft sends everything', () => {
  const open = said('e', 12, 15, 'Its best feature is');
  const sent = (cues, extra = {}, options = {}) =>
    inferenceInput(lesson(cues, extra), {}, [], options).cues.map(c => c.id);
  assert.deepEqual(sent([open]), ['e'], 'all the draft has');
  assert.deepEqual(
    sent([...fragments().slice(0, 2), open], { lastSeconds: 15 + SENTENCE_RULES.pause }),
    ['a', 'b', 'e']
  );
  const long = [
    said('a', 0, 3, 'A point.'),
    said('l1', 3, 13, 'and this sentence goes on'),
    said('l2', 13, 3 + SENTENCE_RULES.seconds, 'and on')
  ];
  assert.deepEqual(sent(long), ['a', 'l1', 'l2'], 'a sentence as long as it may be');
  // A flush, a forced draft and an Interval call send everything (whole).
  assert.deepEqual(sent([...fragments().slice(0, 2), open], {}, { whole: true }), ['a', 'b', 'e']);
  // An Interval part (`until`) is never trimmed either.
  assert.deepEqual(sent([...fragments().slice(0, 2), open], {}, { until: 100 }), ['a', 'b', 'e']);
  // A lesson with no player position (an imported transcript) is not being recorded.
  assert.deepEqual(sent([...fragments().slice(0, 2), open], { lastSeconds: undefined }), [
    'a',
    'b',
    'e'
  ]);
});

test('an imported document’s passages, and a job queued before sentence cues, go one cue each', () => {
  const doc = lesson(fragments(), { sourceKind: 'pdf', lastSeconds: undefined }),
    input = inferenceInput(doc, {}, []);
  assert.equal(input.sentences, undefined);
  assert.equal(JSON.parse(notePrompt(input).text).cues.length, 6);
  // A job's input may have no `sentences`: it is then shown and read one fragment per cue.
  const s = lesson(fragments()),
    // eslint-disable-next-line no-unused-vars -- rest destructuring drops the marker
    { sentences, ...older } = inferenceInput(s, {}, [], { whole: true });
  assert.equal(JSON.parse(notePrompt(older).text).cues.length, 6);
  Object.assign(s, applyDraft(s, older, answer(['c1'])));
  assert.deepEqual(s.result.sections[0].evidenceIds, ['a']);
});

// The timeline player (live.js timelineSteps, shared with Redraft and the harness) with every
// fixture lecture cut into 3-second caption fragments: no live draft ends inside a sentence that
// could still go on, and every fragment is cited by the end.
function fragmented(lecture) {
  const cues = [];
  for (const cue of lecture.cues) {
    const words = cue.text.split(/\s+/),
      pieces = Math.max(1, Math.round((cue.end - cue.start) / 3)),
      per = Math.ceil(words.length / pieces);
    for (let k = 0; k * per < words.length; k++)
      cues.push({
        ...cue,
        id: `${cue.id}-${k + 1}`,
        start: cue.start + ((cue.end - cue.start) * k) / pieces,
        end: Math.min(cue.end, cue.start + ((cue.end - cue.start) * (k + 1)) / pieces),
        text: words.slice(k * per, (k + 1) * per).join(' ')
      });
  }
  return { ...lecture, cues };
}
for (const name of [...LECTURES, ...LONG_LECTURES])
  test(`the ${name} lecture in caption fragments: drafts end at sentence ends and every fragment is cited`, () => {
    const lecture = fragmented(loadLecture(name)),
      session = lectureSession(lecture);
    let drafts = 0;
    for (const step of lectureSteps(lecture, { session, cleanup: null })) {
      const shown = JSON.parse(notePrompt(step.input).text).cues;
      if (step.seconds < lecture.session.duration && shown.length > 1) {
        const last = sentenceGroups(step.input.cues).at(-1);
        assert.ok(
          endsSentence(last.at(-1).text) ||
            last.at(-1).end - last[0].start >= SENTENCE_RULES.seconds - 3 ||
            step.session.lastSeconds - last.at(-1).end >= SENTENCE_RULES.pause,
          `${name} draft ${step.index} ends inside “${last.at(-1).text}”`
        );
      }
      const evidence = [...shown.map(c => c.id), ...step.input.images.map(f => f.h)];
      Object.assign(step.session, applyDraft(step.session, step.input, answer(evidence)));
      drafts++;
    }
    const cited = new Set(session.result.sections.flatMap(s => s.evidenceIds));
    assert.deepEqual(
      lecture.cues.filter(c => !cited.has(c.id)).map(c => c.id),
      [],
      'every fragment cited'
    );
    assert.ok(drafts > 0);
  });
