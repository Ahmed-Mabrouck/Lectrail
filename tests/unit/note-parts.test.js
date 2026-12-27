/**
 * @file The note layout and its optional parts: Summary, Key ideas, Code, Key terms, Review
 * questions, Needs verification, My notes. A subject or course profile can turn off Code, Key
 * terms, Review questions or Needs verification; a part that is off is neither asked for nor drawn,
 * and all are on by default.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  NOTE_PARTS,
  noteParts,
  partsField,
  settingsFrom
} from '../../extension/shared/settings.js';
import { effectiveSettings } from '../../extension/library/knowledge.js';
import { renderLesson, DEFAULTS } from '../../extension/notes/core.js';
import { saveToVault, courseMarkdown, courseHtml } from '../../extension/library/vault.js';
import {
  NOTE_INSTRUCTIONS,
  LEAN_NOTE_INSTRUCTIONS,
  notePrompt,
  resultSchema,
  validateGenerated
} from '../../extension/ai/inference.js';
import {
  REWRITE_INSTRUCTIONS,
  applyRewrite,
  rewriteInput,
  rewritePrompt
} from '../../extension/ai/hybrid.js';
import {
  CLEANUP_INSTRUCTIONS,
  applyCleanup,
  cleanupInput,
  cleanupPrompt
} from '../../extension/ai/cleanup.js';
import {
  cleanupRequest,
  lectureSettings,
  lectureSteps,
  loadLecture,
  playMode,
  recordedAnswer
} from '../support/lecture-scenarios.mjs';

const OFF = { terms: false, questions: false, doubts: false, code: false };
const profilesOff = (key = {}) => ({ subjects: { Programming: { noteParts: key } }, courses: {} });

// A lecture with every part filled in: summary, sections, key terms, questions and a doubt.
function fullNote() {
  const { session } = playMode(loadLecture('dictionaries'), 'realtime');
  session.result = {
    ...session.result,
    terms: [{ term: 'Counter', definition: 'Counts hashable items in one call.' }],
    questions: ['Why does counts.get(word, 0) avoid a KeyError?', 'How does Counter differ?'],
    uncertainties: ['"most_common" may be misheard.']
  };
  session.personalNotes = 'My own thought.';
  return session;
}
const headings = md => md.split('\n').filter(l => /^#{1,3} /.test(l));

test('the note follows the template: Summary, Key ideas, Code, Key terms, Review questions, Needs verification, My notes', () => {
  const md = renderLesson(fullNote());
  assert.deepEqual(
    headings(md)
      .filter(h => !h.startsWith('### '))
      .map(h => h.replace(/^# .*/, '# Title')),
    [
      '# Title',
      '## Summary',
      '## Key ideas',
      '## Code',
      '## Key terms',
      '## Review questions',
      '## Needs verification',
      '## My notes'
    ]
  );
  // The time stays a working link to the moment, in the template's brackets, and never `[[`.
  const idea = headings(md).find(h => h.startsWith('### '));
  assert.match(idea, /^### .+ \[\\\[\d+:\d{2}\\\]\]\(https:\/\/[^)]+lt=\d+\)$/);
  // The only double brackets are the images' Obsidian embeds: a time is never a wikilink.
  assert.match(md, /^!\[\[frame-dict-042\.jpg\|Code: [^\]]+\]\]$/m);
  assert.doesNotMatch(md.replace(/^!\[\[frame-[\w-]+\.jpg(\|[^\]]*)?\]\]$/gm, ''), /\[\[/);
  assert.match(md, /\n## Key terms\n\n- \*\*Counter:\*\* Counts hashable items/);
  assert.match(md, /\n## Review questions\n\n1\. Why does counts\.get\(word, 0\)[^\n]*\n2\. How/);
  assert.match(md, /\n## Needs verification\n\n- "most_common"/);
  // My notes comes last, with its markers.
  assert.match(
    md,
    /\n## My notes\n\n<!-- lectrail:personal:start -->\nMy own thought\.\n<!-- lectrail:personal:end -->\n$/
  );
});

test('every part is on by default, and a profile inherits per part, the course over the subject', () => {
  const ALL = { terms: true, questions: true, doubts: true, code: true };
  assert.deepEqual(noteParts(), ALL);
  assert.deepEqual(noteParts(DEFAULTS), ALL);
  assert.deepEqual(Object.keys(NOTE_PARTS), ['terms', 'questions', 'doubts', 'code']);
  assert.deepEqual(partsField({}), {}, 'all on adds nothing to a job');
  // The Code part is never asked for, so turning it off changes no job either.
  assert.deepEqual(partsField({ noteParts: { code: false } }), {});
  const subject = { noteParts: { terms: false, questions: false } },
    course = { noteParts: { questions: true, doubts: false, terms: 'yes' } };
  assert.deepEqual(noteParts(subject, course), {
    terms: false,
    questions: true,
    doubts: false,
    code: true
  });
  const session = { platform: 'udemy', courseId: '1', subject: 'Programming' };
  const profiles = {
    subjects: { Programming: subject },
    courses: { 'udemy:1': course }
  };
  assert.deepEqual(effectiveSettings(DEFAULTS, session, profiles).noteParts, {
    terms: false,
    questions: true,
    doubts: false,
    code: true
  });
  // No profile: everything on, and the settings schema gained nothing.
  assert.deepEqual(effectiveSettings(DEFAULTS, session, {}).noteParts, noteParts());
  assert.equal('noteParts' in settingsFrom({ noteParts: OFF }), false);
});

test('a part that is off is not drawn in the note, the source pack or the printable export', async () => {
  const s = fullNote(),
    all = renderLesson(s),
    sections = ['Code', 'Key terms', 'Review questions', 'Needs verification'];
  for (const [key, name] of Object.entries(NOTE_PARTS)) {
    const settings = { ...DEFAULTS, noteParts: { ...noteParts(), [key]: false } },
      md = renderLesson(s, settings);
    assert.doesNotMatch(md, new RegExp(`## ${name}\\n`), name);
    for (const other of sections.filter(x => x !== name))
      assert.match(md, new RegExp(`## ${other}\\n`), other);
    // Rendering is the only difference: the rest of the note is the same bytes.
    assert.equal(
      md,
      all.replace(new RegExp(`## ${name}\\n[\\s\\S]*?(?=\\n## )`), '').replace(/\n\n\n/g, '\n\n')
    );
  }
  const profiles = profilesOff({ questions: false });
  s.subject = 'Programming';
  const pack = courseMarkdown([s], 'Course', [], DEFAULTS, profiles);
  assert.doesNotMatch(pack, /## Review questions/);
  assert.match(pack, /## Key terms/);
  // The export embeds images with FileReader, which Node lacks.
  globalThis.FileReader = class {
    readAsDataURL() {
      this.result = 'data:image/jpeg;base64,';
      queueMicrotask(() => this.onload());
    }
  };
  for (const frame of s.frames) frame.blob = new Blob(['jpg']);
  const html = await courseHtml([s], 'Course', [], DEFAULTS, profiles);
  assert.doesNotMatch(html, /Review questions/);
  assert.match(html, /<h2>Key terms<\/h2>/);
  assert.match(await courseHtml([s], 'Course'), /Review questions/);
  assert.equal(renderLesson(s, { ...DEFAULTS, noteParts: OFF }).includes('## Key terms'), false);
});

/* ------------------------------------ Not asked for ----------------------------------- */

const draftInput = (parts, { lean = false } = {}) => {
  const lecture = loadLecture('dictionaries'),
    settings = { ...lectureSettings(lecture), noteParts: parts };
  const [step] = [...lectureSteps(lecture, { mode: 'realtime', settings })];
  return { ...step.input, ...(lean ? { lean: true } : {}) };
};

test('with all parts on a draft request is the same bytes as before', () => {
  const input = draftInput(noteParts()),
    prompt = notePrompt(input);
  assert.equal(prompt.system, NOTE_INSTRUCTIONS);
  assert.equal(notePrompt({ ...input, lean: true }).system, LEAN_NOTE_INSTRUCTIONS);
  assert.ok(!('noteParts' in input.settings));
  assert.deepEqual(prompt.schema, resultSchema());
  assert.deepEqual(Object.keys(prompt.schema.properties), [
    'sections',
    'screenshots',
    'skipped',
    'summary',
    'questions',
    'uncertainties'
  ]);
});

test('draft requests do not ask for questions or doubts a profile turned off', () => {
  const interval = { ...draftInput(noteParts()), questionsPerCall: 3 };
  assert.ok('questionsAllowed' in JSON.parse(notePrompt(interval).text));
  const noQuestions = notePrompt({
      ...draftInput({ ...noteParts(), questions: false }),
      questionsPerCall: 3
    }),
    sent = JSON.parse(noQuestions.text);
  assert.ok(!('questionsAllowed' in sent));
  assert.ok(!('questions' in (sent.previous || {})));
  assert.ok(!('questions' in noQuestions.schema.properties));
  assert.ok('uncertainties' in noQuestions.schema.properties);
  assert.doesNotMatch(noQuestions.system, /- questions:|previous\.questions|questionsAllowed/);
  assert.match(noQuestions.system, /- uncertainties:/);
  assert.match(noQuestions.system, /\nSummary and doubts\n/);
  const noDoubts = notePrompt(draftInput({ ...noteParts(), doubts: false }));
  assert.ok(!('uncertainties' in noDoubts.schema.properties));
  assert.ok(!('uncertainties' in (JSON.parse(noDoubts.text).previous || {})));
  assert.doesNotMatch(noDoubts.system, /uncertainties|doubts so far/);
  assert.match(noDoubts.system, /\nSummary and questions\n/);
  const bare = notePrompt(draftInput(OFF));
  assert.doesNotMatch(bare.system, /- questions:|uncertainties/);
  assert.match(bare.system, /\nSummary\n- summary:/);
  assert.ok(bare.system.length < NOTE_INSTRUCTIONS.length - 500, 'the rules are cut, not added');
  // A lean draft asks for neither summary nor questions; with doubts off it has no rules left.
  const lean = notePrompt(draftInput({ ...noteParts(), doubts: false }, { lean: true }));
  assert.doesNotMatch(lean.system, /uncertainties|Doubts/);
  assert.deepEqual(Object.keys(lean.schema.properties), ['sections', 'screenshots', 'skipped']);
});

test('an answer carrying a part that is off does not put it in the notes', () => {
  const lecture = loadLecture('dictionaries'),
    parts = { ...noteParts(), questions: false, doubts: false },
    settings = { ...lectureSettings(lecture), noteParts: parts };
  const [step] = [...lectureSteps(lecture, { mode: 'realtime', settings })];
  const answer = structuredClone(recordedAnswer(lecture, step));
  answer.questions = ['Should not appear?'];
  answer.uncertainties = ['Should not appear either.'];
  const delta = validateGenerated(answer, step.input, step.session);
  assert.deepEqual([delta.questions, delta.uncertainties], [[], []]);
  // A model that left them out, as the schema says, is read the same.
  delete answer.questions;
  delete answer.uncertainties;
  assert.doesNotThrow(() => validateGenerated(answer, step.input, step.session));
});

test('the rewrite and the cleanup ask for no questions or key terms that are off', () => {
  const lecture = loadLecture('dictionaries');
  // Rewrite: the same instructions without the question rule, and no question in the schema.
  const { session } = playMode(lecture, 'hybrid');
  const plainInput = rewriteInput(session, lectureSettings(lecture, 'hybrid')),
    offInput = rewriteInput(session, { ...lectureSettings(lecture, 'hybrid'), noteParts: OFF });
  assert.equal(rewritePrompt(plainInput).system, REWRITE_INSTRUCTIONS);
  const rewrite = rewritePrompt(offInput),
    sent = JSON.parse(rewrite.text);
  assert.ok(!('noteParts' in plainInput));
  assert.equal(offInput.questionsWanted, 0);
  assert.ok(!('questions' in sent) && !('questionsWanted' in sent));
  assert.ok(!('questions' in rewrite.schema.properties));
  assert.doesNotMatch(rewrite.system, /questions/);
  // Cleanup: terms and questions each cut on their own.
  const { session: done, input } = cleanupRequest(loadLecture('intro'));
  const parts = overrides => ({ ...noteParts(), ...overrides });
  const asked = overrides =>
    cleanupPrompt(
      cleanupInput(done, { ...lectureSettings(loadLecture('intro')), noteParts: parts(overrides) })
    );
  assert.equal(cleanupPrompt(input).system, CLEANUP_INSTRUCTIONS);
  const noTerms = asked({ terms: false });
  assert.doesNotMatch(noTerms.system, /- terms:/);
  assert.ok(!('terms' in noTerms.schema.properties) && 'questions' in noTerms.schema.properties);
  const noQuestions = asked({ questions: false }),
    questionless = JSON.parse(noQuestions.text);
  assert.doesNotMatch(noQuestions.system, /- questions:|review questions/);
  assert.ok(!('questions' in questionless) && !('questionsWanted' in questionless));
  assert.ok(
    !('questions' in noQuestions.schema.properties) && 'terms' in noQuestions.schema.properties
  );
  assert.ok(noQuestions.system.length < CLEANUP_INSTRUCTIONS.length);
  // Answers without the parts that are off apply; what is sent anyway is not used.
  const offRequest = cleanupInput(done, {
    ...lectureSettings(loadLecture('intro')),
    noteParts: OFF
  });
  const answer = structuredClone(loadLecture('intro').cleanup.realtime);
  const applied = applyCleanup(done, offRequest, answer);
  assert.deepEqual(applied.result.questions, done.result.questions || []);
  assert.deepEqual(applied.result.terms, []);
  delete answer.terms;
  delete answer.questions;
  assert.doesNotThrow(() => applyCleanup(done, offRequest, answer));
  const rewriteAnswer = { sections: [], repeats: [], summary: '' };
  assert.throws(() => applyRewrite(session, plainInput, rewriteAnswer), /required structure/);
});

/* --------------------------------- My notes and the vault ----------------------------- */

class Directory {
  constructor(name = 'vault', files = new Map(), path = '') {
    Object.assign(this, { name, files, path });
  }
  async queryPermission() {
    return 'granted';
  }
  async getDirectoryHandle(name) {
    return new Directory(name, this.files, this.path + name + '/');
  }
  async getFileHandle(name, options = {}) {
    const path = this.path + name,
      files = this.files;
    if (!options.create && !files.has(path))
      throw Object.assign(Error('Not found'), { name: 'NotFoundError' });
    return {
      getFile: async () => new Blob([files.get(path)]),
      createWritable: async () => ({
        write: async data => files.set(path, data),
        close: async () => {},
        abort: async () => {}
      })
    };
  }
}

test('edits to My notes in Obsidian come back, and the AI parts around them do not move them', async () => {
  const vault = new Directory(),
    s = fullNote();
  for (const frame of s.frames) frame.blob = new Blob(['jpg']);
  const path = await saveToVault(vault, DEFAULTS, s, [s]);
  const saved = vault.files.get(path);
  assert.ok(saved.endsWith('<!-- lectrail:personal:end -->\n'));
  assert.ok(saved.indexOf('## Review questions') < saved.indexOf('## My notes'));
  vault.files.set(path, saved.replace('My own thought.', 'Written in Obsidian,\nover two lines.'));
  assert.equal(await saveToVault(vault, DEFAULTS, s, [s]), path, 'no conflict file');
  assert.equal(s.personalNotes, 'Written in Obsidian,\nover two lines.');
  const again = vault.files.get(path);
  assert.match(again, /<!-- lectrail:personal:start -->\nWritten in Obsidian,\nover two lines\.\n/);
  // A part turned off changes only the AI part: the note is rewritten in place, My notes kept.
  s.subject = 'Programming';
  assert.equal(
    await saveToVault(vault, effectiveSettings(DEFAULTS, s, profilesOff({ questions: false })), s, [
      s
    ]),
    path
  );
  const slim = vault.files.get(path);
  assert.doesNotMatch(slim, /## Review questions/);
  assert.match(slim, /Written in Obsidian,\nover two lines\./);
});

test('profile fields travel in a backup', async () => {
  // db.js opens IndexedDB when imported; the stub never opens a database.
  globalThis.indexedDB = { open: () => ({}) };
  const { createBackup } = await import('../../extension/library/backup.js');
  const profiles = profilesOff({ terms: false, doubts: false });
  const blob = await createBackup({ records: [['profiles', profiles]], assets: [], jobs: [] });
  const text = await new Response(
    blob.stream().pipeThrough(new DecompressionStream('gzip'))
  ).text();
  const { records } = JSON.parse(JSON.parse(text).payload);
  assert.deepEqual(records, [['profiles', profiles]]);
});
