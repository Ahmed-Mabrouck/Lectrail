/**
 * @file Note requests with screenshots of code go to the escalation step (escalation.js),
 * in every note mode; rewrites and the cleanup never do. The fixtures' frames say what they show
 * (`kind`), which Lectrail never sees: the rule is checked against it.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  ESCALATION,
  codeShare,
  codeOnScreen,
  codeSpeech,
  escalates,
  noteStep
} from '../../extension/ai/escalation.js';
import { notePrompt } from '../../extension/ai/inference.js';
import { MODEL_DEFAULTS } from '../../extension/shared/settings.js';
import {
  LECTURES,
  LONG_LECTURES,
  applyStep,
  lectureSettings,
  lectureSession,
  lectureSteps,
  loadLecture,
  recordedAnswer,
  standInAnswer
} from '../support/lecture-scenarios.mjs';

test('captions read as code when code is spoken or written in them', () => {
  assert.deepEqual(ESCALATION, { speech: 3, recentSeconds: 120 });
  for (const text of [
    'counts word equals counts dot get, word, comma zero, plus one',
    'we import dataclass and field from the dataclasses module, and done equals a field with default underscore factory',
    'Then call app.UseMiddleware() and pass the next delegate => await next();'
  ])
    assert.ok(codeSpeech(text) >= ESCALATION.speech, text);
  for (const text of [
    'In this course you will learn how to clean a messy spreadsheet with confidence.',
    'When a job fails, the worker puts it back on the queue and tries again later.',
    'The list of options on this slide is the string of choices you have.'
  ])
    assert.ok(codeSpeech(text) < ESCALATION.speech, text);
});

const fence = code => '```python\n' + code + '\n```';
test('the notes show code from the screen when a recent code section cites a screenshot', () => {
  const session = {
    frames: [
      { id: 'f-code', seconds: 100 },
      { id: 'f-slide', seconds: 300 }
    ],
    result: {
      sections: [
        { id: 's1', body: fence('x = 1'), evidenceIds: ['c1', 'f-code'] },
        { id: 's2', body: '```text\nOutput\n```', evidenceIds: ['f-slide'] }
      ]
    }
  };
  assert.ok(codeOnScreen(session, 150));
  assert.ok(codeOnScreen(session, 100 + ESCALATION.recentSeconds));
  assert.ok(!codeOnScreen(session, 101 + ESCALATION.recentSeconds), 'too long ago');
  // Output is not code, and code no screenshot is cited for came from speech.
  session.result.sections[0].evidenceIds = ['c1'];
  assert.ok(!codeOnScreen(session, 150));
  // A request with no screenshot never escalates, whatever its captions say.
  const cue = {
    id: 'c9',
    start: 120,
    text: 'counts dot get, word, comma zero, then json dot loads'
  };
  assert.ok(!escalates(session, [cue], []));
  assert.ok(escalates(session, [cue], [{ id: 'f9', seconds: 125 }]));
});

test('the step follows the mark: escalation, then the Interval step, then the draft step', () => {
  assert.equal(noteStep({ escalate: true, interval: true }), 'escalation');
  assert.equal(noteStep({ interval: true }), 'interval');
  assert.equal(noteStep({}), 'draft');
  assert.equal(MODEL_DEFAULTS.claude.escalation, 'claude-sonnet-5-5');
  assert.equal(MODEL_DEFAULTS.openai.escalation, 'gpt-6-sol');
});

// Plays every reference lecture in a mode and counts the note requests that carry a code or
// terminal screenshot, and those marked to escalate.
function played(mode, escalation = true) {
  const out = { requests: 0, code: 0, caught: 0, other: 0, rewrites: 0 };
  for (const name of [...LECTURES, ...LONG_LECTURES]) {
    const lecture = loadLecture(name),
      kinds = new Map(lecture.frames.map(f => [f.id, f.kind])),
      session = lectureSession(lecture);
    let drafts = 0;
    for (const step of lectureSteps(lecture, {
      mode,
      session,
      settings: lectureSettings(lecture, mode, undefined, { escalation })
    })) {
      if (step.kind === 'rewrite') {
        out.rewrites++;
        assert.ok(!step.input.escalate, 'a rewrite never escalates');
      } else {
        out.requests++;
        drafts++;
        const code = step.input.images.some(f => ['code', 'terminal'].includes(kinds.get(f.id)));
        if (code) out.code++;
        if (step.input.escalate) out[code ? 'caught' : 'other']++;
        // The mark changes no byte of the request.
        const { escalate, ...plain } = step.input;
        if (escalate) assert.deepEqual(notePrompt(plain), notePrompt(step.input));
      }
      // Drafts on the dearer model save more, so Hybrid tidies sooner than in its recorded answers.
      applyStep(
        session,
        step,
        mode === 'hybrid' ? standInAnswer(lecture, step, drafts) : recordedAnswer(lecture, step)
      );
    }
  }
  return out;
}

test('on the reference lectures nearly every request with code on screen escalates, few others', () => {
  const realtime = played('realtime');
  assert.deepEqual(realtime, { requests: 52, code: 19, caught: 18, other: 4, rewrites: 0 });
  // Hybrid's drafts escalate by the same rule; its rewrites never do.
  const hybrid = played('hybrid');
  assert.ok(hybrid.rewrites > 0);
  assert.ok(hybrid.caught >= 17 && hybrid.other <= 5, JSON.stringify(hybrid));
  // Interval calls carry several minutes of screenshots: a call with any code escalates.
  const interval = played('interval');
  assert.ok(interval.caught >= interval.code - 1, JSON.stringify(interval));
  // Off, as it is by default, nothing does.
  const off = played('realtime', false);
  assert.equal(off.caught + off.other, 0);
});

test('the Redraft estimate reads the share of a lecture that would escalate from its evidence', () => {
  const seminar = codeShare(loadLecture('seminar'), 46),
    slides = codeShare(loadLecture('overview'), 46);
  assert.ok(seminar.calls > 0.3 && seminar.calls <= 0.75, JSON.stringify(seminar));
  assert.ok(seminar.images > 0.5, JSON.stringify(seminar));
  assert.deepEqual(slides, { calls: 0, text: 0, images: 0 });
  assert.deepEqual(codeShare({}, 46), { calls: 0, text: 0, images: 0 });
});
