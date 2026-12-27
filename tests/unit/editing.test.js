/**
 * @file Editing never pauses recording. A reference lecture is replayed second by
 * second through the real trigger, request builder and merge, as lecture-scenarios.mjs plays
 * it, with the learner editing a section in the middle. The engine's own steps are modelled as
 * engine.js runs them on the lesson being recorded:
 * - a draft's request is a job holding its input and the notes it was asked against
 *   (payload.priorResult), built from the lesson as aiView shows it;
 * - its answer is held for review when the notes changed after the request (applyJob), and is
 *   otherwise applied through aiView;
 * - a held answer is merged later through merge-review: applyDraft on the notes as they are then
 *   (mergeReview);
 * - each editing step is study.js editSection on the live lesson (editLesson).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lectureDrafts, lectureSession, loadLecture } from '../support/lecture-scenarios.mjs';
import { applyDraft, inferenceInput } from '../../extension/ai/inference.js';
import { openEvidence } from '../../extension/capture/live.js';
import { aiView, editSection, editablePart } from '../../extension/library/study.js';

const LECTURE = 'dictionaries';

// What a model shown a request answers: the recorded answer, with an "add" or "fix" of a section
// the request does not show (one the held answer would have written) as a new section, since
// the model can only name the sections it was shown.
function fitted(answer, input) {
  const shown = new Set((input.previous?.sections || []).map(s => s.id)),
    renamed = new Map();
  const sections = answer.sections.map(s => {
    if (s.action === 'new' || shown.has(s.id)) return s;
    renamed.set(s.id, `x${renamed.size + 1}`);
    return { ...s, action: 'new', id: renamed.get(s.id) };
  });
  return {
    ...answer,
    sections,
    screenshots: answer.screenshots.map(f =>
      renamed.has(f.sectionId) ? { ...f, sectionId: renamed.get(f.sectionId) } : f
    )
  };
}

// engine.js applyJob: the notes changed after the request, so the answer waits for review.
const changedSince = (job, session) => JSON.stringify(session.result) !== job.payload.priorResult;
const apply = (session, input, answer, now) =>
  Object.assign(session, applyDraft(aiView(session, now), input, answer));
const edit = (session, request, now) => Object.assign(session, editSection(session, request, now));

// Every cue is cited by a section, skipped as filler, carried to a later chunk or recorded as
// uncovered: nothing is dropped without a trace.
function accounted(session) {
  const cited = new Set(session.result.sections.flatMap(s => s.evidenceIds || []));
  const known = new Set([
    ...cited,
    ...session.skippedCueIds,
    ...session.carriedCueIds,
    ...session.uncoveredCueIds
  ]);
  return session.cues.filter(c => !known.has(c.id)).map(c => c.id);
}

test('an edit in the middle of a lecture: recording carries on, later drafts apply, the edited section stays as saved, and the held answer merges later', () => {
  const lecture = loadLecture(LECTURE);
  // The lecture without an edit: when each draft is asked for.
  const plainTimes = [];
  for (const step of lectureDrafts(lecture)) {
    plainTimes.push(step.seconds);
    apply(step.session, step.input, lecture.answers[step.index], step.seconds * 1000);
  }

  const lesson = lectureSession(lecture),
    queue = [],
    times = [],
    applied = [];
  const token = 'study-window';
  let locked, before, saved, savedImages, held;
  const imagesOf = id => JSON.stringify(lesson.result.screenshots.filter(f => f.sectionId === id));
  // A draft's request sees the lesson as aiView shows it (engine.js draftLesson).
  const build = (open, settings, images) =>
    inferenceInput(aiView(open, open.playClock), settings, images);
  for (const step of lectureDrafts(lecture, { session: lesson, build, jobs: () => queue })) {
    const { session, input, index } = step,
      now = step.seconds * 1000;
    times.push(step.seconds);
    const job = {
      id: 'job-' + index,
      kind: 'generate',
      state: 'running',
      payload: { input, priorResult: JSON.stringify(session.result) }
    };
    const answer = fitted(lecture.answers[index], input);
    if (index === 2) {
      // While this draft is being written, the learner opens the section its answer adds to.
      locked = answer.sections.find(s => s.action === 'add')?.id;
      assert.ok(locked, 'the answer adds to a section the learner has open');
      edit(session, { op: 'lock', token, sectionId: locked }, now + 4000);
      before = editablePart(session, { sectionId: locked });
      const kept = JSON.stringify(session.result.sections.find(s => s.id === locked));
      // The answer lands while the section is open: nothing the learner did changed the notes,
      // so it applies, and what it adds to the open section goes to a new section instead.
      assert.equal(changedSince(job, session), false, 'opening the editor changes no notes');
      apply(session, input, answer, now + 8000);
      applied.push(index);
      assert.equal(
        JSON.stringify(session.result.sections.find(s => s.id === locked)),
        kept,
        'a locked section gets no new notes'
      );
      const citedNow = new Set(session.result.sections.flatMap(s => s.evidenceIds));
      assert.ok(
        input.cues
          .filter(c => answer.sections.some(s => s.evidenceIds.includes(c.h)))
          .every(c => citedNow.has(c.id)),
        'what it wrote for the open section lands in a new section'
      );
      continue;
    }
    if (index === 3) {
      // Asked for while the section is still open: the request marks it edited, so the model
      // is told to leave it alone.
      const shown = input.previous.sections.find(s => s.id === locked);
      assert.equal(shown.edited, true);
      assert.notEqual(input.previous.latestSectionId, locked);
      // The learner saves while this draft is being written. Only that section is checked, so
      // the notes the previous draft added meanwhile never block the save.
      edit(
        session,
        {
          op: 'save',
          token,
          sectionId: locked,
          before: { heading: before.heading, body: before.body },
          heading: 'Dictionary keys, in my words',
          body: before.body + '\n- My own note: keys must be hashable.'
        },
        now + 6000
      );
      assert.equal(session.editLock, null, 'the save releases the lock');
      assert.ok(session.userEditedSectionIds.includes(locked));
      saved = JSON.stringify(session.result.sections.find(s => s.id === locked));
      savedImages = imagesOf(locked);
      // The answer arrives after the save: it waits for review, its evidence aside.
      assert.equal(changedSince(job, session), true);
      held = { ...job, state: 'review', review: answer };
      queue.push(held);
      assert.notEqual(openEvidence(session, queue), null, 'a held answer does not stall drafts');
      continue;
    }
    // Every later draft is asked for on time and applies.
    assert.equal(changedSince(job, session), false);
    apply(session, input, answer, now + 8000);
    applied.push(index);
    if (index === 4) {
      // The learner reviews the held answer and merges it into the notes as they are now.
      const cues = held.payload.input.cues.map(c => c.id);
      assert.ok(
        cues.every(id => !session.processedCueIds.includes(id)),
        'held cues waited'
      );
      apply(session, held.payload.input, held.review, now + 20000);
      queue.splice(queue.indexOf(held), 1);
      assert.ok(
        cues.every(id => session.processedCueIds.includes(id)),
        'and are merged now'
      );
    }
  }

  // Recording never paused: every draft was asked for when it would have been without the edit.
  assert.deepEqual(times, plainTimes);
  assert.deepEqual(
    applied,
    [0, 1, 2, 4, 5, 6],
    'only the answer that arrived after the save waited'
  );
  assert.equal(queue.length, 0, 'the held answer was merged');
  // The edited section is exactly as saved, with no image added to it.
  assert.equal(JSON.stringify(lesson.result.sections.find(s => s.id === locked)), saved);
  assert.equal(imagesOf(locked), savedImages);
  assert.ok(lesson.userEditedSectionIds.includes(locked));
  // Lossless: every cue is accounted for, and none was left over or uncovered.
  assert.deepEqual(accounted(lesson), []);
  assert.deepEqual(lesson.carriedCueIds, []);
  assert.deepEqual(lesson.uncoveredCueIds, []);
  assert.equal(lesson.processedCueIds.length, lesson.cues.length);
  // The held answer's cues are cited by the sections it wrote.
  const cited = new Set(lesson.result.sections.flatMap(s => s.evidenceIds));
  assert.ok(
    held.payload.input.cues
      .map(c => c.id)
      .filter(id => !lesson.skippedCueIds.includes(id))
      .every(id => cited.has(id))
  );
});
