/**
 * @file Restated bullets a rewrite or the cleanup marks
 * go by a looser rule than unmarked lines, and a leaner note context behind an internal switch
 * that stays off.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NOTE_CONTEXT,
  NOTE_INSTRUCTIONS,
  LEAN_NOTE_INSTRUCTIONS,
  RESTATED,
  applyDraft,
  noteInstructionsFor,
  notePrompt,
  previousNotes,
  restated,
  withoutRepeats
} from '../../extension/ai/inference.js';
import { applyRewrite, rewriteInput } from '../../extension/ai/hybrid.js';
import { applyCleanup, cleanupInput } from '../../extension/ai/cleanup.js';
import {
  forcedRewrite,
  lectureSettings,
  lectureSteps,
  lectureSession,
  loadLecture
} from '../support/lecture-scenarios.mjs';

/* --------------------------------- Restated lines --------------------------------- */

test('a reworded line restates another when about 85% of its words are there', () => {
  assert.equal(RESTATED.share, 0.85);
  const kept = '- After the build finishes, the server reloads the configuration file.';
  // "Once" for "After": the strict rule keeps it, the restated rule doesn't.
  const reworded = '- Once the build finishes, the server reloads the configuration file.';
  assert.equal(withoutRepeats(kept, reworded).dropped, 0);
  assert.ok(restated(reworded, [kept]));
  // One content word of seven or more may differ; two may not.
  const base =
    '- The scheduler retries failed jobs with exponential backoff between every attempt.';
  assert.ok(
    restated('- The scheduler retries failed jobs with exponential backoff between every try.', [
      base
    ])
  );
  assert.ok(
    !restated('- The scheduler reruns broken jobs with exponential backoff between every try.', [
      base
    ])
  );
  // A short line needs all its words.
  assert.ok(!restated('- Sets the timeout.', ['- Sets the retry count.']));
});

test('a number, code span, bold term or negation keeps a reworded line', () => {
  const kept = '- After retries run out, the job goes to the dead-letter queue.';
  // A number the other line lacks.
  assert.ok(!restated('- After 3 retries run out, the job goes to the dead-letter queue.', [kept]));
  assert.ok(
    restated('- After 3 retries run out, the job goes to the dead-letter queue.', [
      '- Once 3 retries run out, the job goes to the dead-letter queue.'
    ])
  );
  // A code span the other line lacks, or holds in other words.
  assert.ok(
    !restated('- Once retries run out, `fail()` sends the job to the dead-letter queue.', [kept])
  );
  // A bold term the other line doesn't name.
  assert.ok(
    !restated('- After retries run out, the job goes to the **dead-letter queue**.', [
      '- After retries run out, the job goes to the failed queue.'
    ])
  );
  assert.ok(
    restated('- After retries run out, the job goes to the **dead-letter queue**.', [kept])
  );
  // A negation either side lacks: "do not retry" never stands for "retry", nor the other way.
  assert.ok(
    !restated('- Do not retry a payment that the bank declined.', [
      '- Retry a payment that the bank declined.'
    ])
  );
  assert.ok(
    !restated('- Retry a payment that the bank declined.', [
      '- Never retry a payment that the bank declined.'
    ])
  );
  assert.ok(
    restated("- Don't retry a payment that the bank declined.", [
      '- Do not retry a payment the bank declined.'
    ])
  );
});

test('only plain prose goes by the restated rule, each line of a unit restated', () => {
  const kept = ['- The worker reads the queue, then sends each email to the mail server.'];
  for (const structure of [
    'The worker reads the queue, then sends each email:',
    '**The worker reads the queue, then sends each email**',
    '| The worker reads the queue | then sends each email |',
    '- The worker reads the queue, then sends each email ([docs](https://example.com)).',
    '```\nThe worker reads the queue, then sends each email\n```'
  ])
    assert.ok(!restated(structure, kept), structure);
  // Code inside the kept lines is never what a line restates.
  assert.ok(
    !restated('- The worker reads the queue, then sends each email to the mail server.', [
      '```text\nThe worker reads the queue, then sends each email to the mail server.\n```'
    ])
  );
  // A bullet with a line under it: both lines must be restated.
  const unit =
    '- Once the worker reads the queue, it sends each email to the mail server.\n  - Retries wait.';
  assert.ok(!restated(unit, kept));
  assert.ok(restated(unit, [...kept, '- Retries wait.']));
});

// The intro's whole note as one Hybrid stretch.
function intro() {
  const { session } = forcedRewrite(loadLecture('intro'));
  return session;
}
const sectionOf = (fields, id) => fields.result.sections.find(s => s.id === id);

// A rewrite of s1 with three lines added to it, the rest of the note kept as it is.
const REGROUPED = [
  { heading: 'Who the course is for', lines: ['s1.1-6'] },
  { heading: "What you'll build", lines: ['s2.1-2'] },
  { heading: 'The six sections', lines: ['s3.1-7'] },
  { heading: 'Tools and versions', lines: ['s4.1-3'] },
  { heading: 'How to study it', lines: ['s5.1-3'] }
];
const CACHE = {
  // s1.4: the line the others reword.
  kept: '- The local cache stores every query result for ten minutes before expiry.',
  // s1.5: two words from s1.4 (78%), one from s1.6.
  far: '- The local cache holds every query result for ten minutes before eviction.',
  // s1.6: one word from s1.4 (89%).
  near: '- The local cache stores every query result for ten minutes before eviction.'
};
function withCache() {
  const session = intro();
  session.result.sections.find(s => s.id === 's1').body +=
    '\n' + [CACHE.kept, CACHE.far, CACHE.near].join('\n');
  return session;
}
const rewrite = (session, repeats) =>
  applyRewrite(session, rewriteInput(session, {}), {
    sections: REGROUPED,
    repeats,
    summary: '',
    questions: []
  });

test('a rewrite drops a marked line that restates an unmarked line of its section', () => {
  const session = withCache(),
    cited = [...session.result.sections.find(s => s.id === 's1').evidenceIds].sort();
  // The strict rule keeps all three: each has a word no other line has.
  const fields = rewrite(structuredClone(session), ['s1.6']),
    body = sectionOf(fields, 's1').body;
  assert.ok(!body.includes(CACHE.near), 'the rewording goes');
  assert.ok(body.includes(CACHE.kept) && body.includes(CACHE.far));
  assert.equal(fields.repeatsDropped, 1);
  // Its cues stay cited by its section.
  assert.deepEqual([...sectionOf(fields, 's1').evidenceIds].sort(), cited);
  // Unmarked, the same line stays.
  const unmarked = rewrite(structuredClone(session), []);
  assert.ok(sectionOf(unmarked, 's1').body.includes(CACHE.near));
  assert.equal(unmarked.repeatsDropped, 0);
  // s1.5 rests on s1.6 when that one is kept: it goes, and s1.6 stays.
  const other = rewrite(structuredClone(session), ['s1.5']);
  assert.ok(!sectionOf(other, 's1').body.includes(CACHE.far));
  assert.ok(sectionOf(other, 's1').body.includes(CACHE.near));
  // With more words changed than the rule allows from every line kept, a marked line stays.
  const alone = intro();
  alone.result.sections.find(s => s.id === 's1').body += `\n${CACHE.kept}\n${CACHE.far}`;
  const far = applyRewrite(alone, rewriteInput(alone, {}), {
    sections: [{ ...REGROUPED[0], lines: ['s1.1-5'] }, ...REGROUPED.slice(1)],
    repeats: ['s1.5'],
    summary: '',
    questions: []
  });
  assert.ok(sectionOf(far, 's1').body.includes(CACHE.far));
  assert.equal(far.repeatsDropped, 0);
});

test('a marked line resting only on another marked line stays, so rewordings never chain', () => {
  // s1.5 restates s1.6, and s1.6 restates s1.4; s1.5 alone is too far from s1.4. Were s1.5 allowed
  // to rest on s1.6, both would go and two words of s1.5 would be lost.
  const fields = rewrite(withCache(), ['s1.5', 's1.6']),
    body = sectionOf(fields, 's1').body;
  assert.ok(body.includes(CACHE.kept) && body.includes(CACHE.far));
  assert.ok(!body.includes(CACHE.near));
  assert.equal(fields.repeatsDropped, 1);
  // A marked line that negates what its section says, or adds a number to it, stays.
  for (const line of [
    '- The local cache never stores every query result for ten minutes before expiry.',
    '- The local cache stores every query result for 10 minutes before expiry.'
  ]) {
    const session = withCache();
    session.result.sections.find(s => s.id === 's1').body += '\n' + line;
    const held = applyRewrite(session, rewriteInput(session, {}), {
      sections: [{ ...REGROUPED[0], lines: ['s1.1-7'] }, ...REGROUPED.slice(1)],
      repeats: ['s1.7'],
      summary: '',
      questions: []
    });
    assert.ok(sectionOf(held, 's1').body.includes(line), line);
    assert.equal(held.repeatsDropped, 0);
  }
});

test('the cleanup drops a marked rewording of a line in another section', () => {
  const { session } = forcedRewrite(loadLecture('intro'));
  delete session.hybrid;
  // s5 restates s1's approach line in other words.
  session.result.sections.find(s => s.id === 's5').body +=
    '\n- **Approach:** practical rather than theoretical. Every section ends with working code you can reuse again.';
  const input = cleanupInput(session, {});
  const answer = {
    sections: [
      { heading: 'Who the course is for', lines: ['s1.1-3'] },
      { heading: "What you'll build", lines: ['s2.1-2'] },
      { heading: 'The six sections', lines: ['s3.1-7'] },
      { heading: 'Tools and versions', lines: ['s4.1-3'] },
      { heading: 'How to study it', lines: ['s5.1-4'] }
    ],
    repeats: ['s5.4'],
    terms: [],
    tags: [],
    summary: '',
    questions: []
  };
  const fields = applyCleanup(structuredClone(session), input, answer);
  assert.doesNotMatch(sectionOf(fields, 's5').body, /reuse again/);
  assert.equal(fields.repeatsDropped, 1);
  // A Hybrid rewrite only checks the line's own section, where nothing restates it.
  const rewrite = applyRewrite(
    structuredClone(session),
    { ...input, kind: 'rewrite', summary: '', window: null },
    { sections: answer.sections, repeats: ['s5.4'], summary: '', questions: [] }
  );
  assert.match(sectionOf(rewrite, 's5').body, /reuse again/);
});

/* ---------------------------------- Lean context ---------------------------------- */

// A lesson whose notes hold three sections, the second with code.
function lesson() {
  const lecture = loadLecture('dictionaries'),
    session = lectureSession(lecture),
    settings = lectureSettings(lecture);
  for (const step of lectureSteps(lecture, { session, settings })) {
    Object.assign(session, applyDraft(session, step.input, lecture.answers[step.index]));
    if (session.result.sections.length >= 3) break;
  }
  return session;
}

test('the leaner context is an internal switch, off: requests are the same bytes', () => {
  assert.equal(NOTE_CONTEXT.leanPrevious, false);
  const session = lesson(),
    previous = previousNotes(session);
  for (const section of previous.sections) assert.equal(typeof section.body, 'string');
  assert.ok(!previous.sections.some(s => 'code' in s));
  assert.equal(noteInstructionsFor(), NOTE_INSTRUCTIONS);
  assert.equal(noteInstructionsFor(undefined, true), LEAN_NOTE_INSTRUCTIONS);
});

test('on, the latest section goes in full and earlier ones as headings with their code', t => {
  const session = lesson(),
    full = previousNotes(session);
  NOTE_CONTEXT.leanPrevious = true;
  t.after(() => (NOTE_CONTEXT.leanPrevious = false));
  const lean = previousNotes(session),
    last = lean.sections.at(-1);
  assert.equal(last.body, full.sections.at(-1).body);
  assert.equal(lean.latestSectionId, full.latestSectionId);
  assert.deepEqual(
    lean.sections.map(s => [s.id, s.heading]),
    full.sections.map(s => [s.id, s.heading])
  );
  for (const [i, section] of lean.sections.slice(0, -1).entries()) {
    assert.ok(!('body' in section), section.heading);
    const fences = (full.sections[i].body.match(/^```/gm) || []).length;
    if (fences) {
      assert.equal((section.code.match(/^```/gm) || []).length, fences);
      assert.ok(full.sections[i].body.includes(section.code.split('\n')[1]));
    } else assert.ok(!('code' in section));
  }
  assert.ok(JSON.stringify(lean).length < JSON.stringify(full).length);
  // The instructions say what previous holds, and where a fix goes.
  const system = noteInstructionsFor();
  assert.match(system, /the latest section in full, earlier ones as headings with their code/);
  assert.match(system, /corrects the section previous holds in full/);
  assert.match(
    noteInstructionsFor(undefined, true),
    /previous holds the latest section in full, earlier ones as headings/
  );
  // An edited section keeps its mark.
  session.userEditedSectionIds = [session.result.sections[0].id];
  assert.equal(previousNotes(session).sections[0].edited, true);
});

test('on, a fix to a section sent without its prose loses nothing', t => {
  const session = lesson();
  NOTE_CONTEXT.leanPrevious = true;
  t.after(() => (NOTE_CONTEXT.leanPrevious = false));
  const lecture = loadLecture('dictionaries'),
    settings = lectureSettings(lecture);
  const step = [...lectureSteps(lecture, { session: structuredClone(session), settings })][0];
  const input = step.input,
    first = session.result.sections[0],
    handle = input.previous.sections[0].id;
  assert.ok(!('body' in input.previous.sections[0]));
  JSON.parse(notePrompt(input).text);
  const answer = {
    sections: [
      {
        action: 'fix',
        id: handle,
        heading: first.heading,
        body: '- A guess at the section, written without its text.',
        evidenceIds: []
      }
    ],
    screenshots: [],
    skipped: input.cues.map(c => c.h),
    summary: '',
    questions: [],
    uncertainties: []
  };
  const fields = applyDraft(structuredClone(session), input, answer),
    after = fields.result.sections.find(s => s.id === first.id);
  // Refused as a fix: the section keeps every line, and the new line is appended.
  for (const line of first.body.split('\n')) assert.ok(after.body.includes(line), line);
  assert.match(after.body, /A guess at the section/);
});
