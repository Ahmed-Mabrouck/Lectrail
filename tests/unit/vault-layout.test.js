/**
 * @file The vault's layout and the lecture template's frontmatter:
 * Courses/<Category>/<Course>/_Course.md, <NN Section>/<NN Lecture>.md and _attachments/, names
 * without ids, " (2)" for a second lecture with the same name, stable names on every save, notes
 * saved in the old layout left where they are, and the note's status.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  DEFAULTS,
  settingsFrom,
  renderLesson,
  notePlace,
  noteStatus,
  courseSlug,
  lecturePlace,
  noteScreenshots,
  validateResult
} from '../../extension/notes/core.js';
import { saveToVault, savedFile, courseMarkdown } from '../../extension/library/vault.js';
import { evidenceMark } from '../../extension/ai/cleanup.js';
import { Vault } from '../support/fake-vault.mjs';

let counter = 0;
// A Udemy lecture with AI notes, its place in the curriculum and one screenshot in its note.
function lecture(fields = {}) {
  const id = fields.id || `session-${++counter}`,
    frame = `frame-${id}`;
  const s = {
    id,
    course: 'Node.js: The Complete Guide',
    courseId: 'node-guide',
    lesson: 'Custom Middleware Class',
    lessonId: `lecture-${id}`,
    platform: 'udemy',
    url: `https://www.udemy.com/course/node-guide/learn/lecture/${id}#overview`,
    subject: 'Programming',
    module: 'Middleware',
    sectionNumber: 4,
    lectureInSection: 6,
    lectureNumber: 32,
    order: 32,
    duration: 872,
    updated: '2026-12-12T10:00:00.000Z',
    cues: [{ id: 'c1', start: 10, end: 25, text: 'A middleware class wraps the handler.' }],
    frames: [{ id: frame, seconds: 20, blob: new Blob(['jpeg']) }],
    ...fields
  };
  s.result = {
    sessionId: s.id,
    summary: 'Summary',
    sections: [{ id: 's1', seconds: 10, heading: 'Middleware', body: '- Wraps the handler.' }],
    screenshots: [{ id: frame, caption: 'The class', sectionId: 's1' }],
    questions: ['Why a class?'],
    uncertainties: []
  };
  return s;
}
const COURSE = 'Courses/Programming/Node.js- The Complete Guide';

test('a lecture lands in the vault layout: category, course, section folder, numbered note', async () => {
  const vault = new Vault(),
    s = lecture();
  const path = await saveToVault(vault, DEFAULTS, s, [s], 'v1');
  assert.equal(path, `${COURSE}/04 Middleware/06 Custom Middleware Class.md`);
  assert.deepEqual(vault.paths(), [
    `${COURSE}/04 Middleware/06 Custom Middleware Class.md`,
    `${COURSE}/_Course.md`,
    `${COURSE}/_attachments/04 Middleware - 06 Custom Middleware Class.vtt`,
    `${COURSE}/_attachments/frame-${s.id}.jpg`,
    `${COURSE}/_notebook/04 Middleware.md`
  ]);
  // No ids in names, and none of the old layout's folders.
  assert.doesNotMatch(
    vault.paths().join('\n'),
    /--|\/Lessons\/|\/Attachments\/|\/Sources\/|\/Course\.md/
  );
  // The note embeds its image by file name, which Obsidian finds in _attachments.
  assert.match(vault.files.get(path), new RegExp(`!\\[\\[frame-${s.id}\\.jpg\\|The class\\]\\]`));
  // The saved place is on the lesson, so the next save finds it.
  assert.equal(s.savedPath, path);
  assert.equal(s.savedRoot, COURSE);
  assert.equal(savedFile(s), path);
});

test('an empty section folder pattern keeps every note in the course folder', async () => {
  const vault = new Vault(),
    s = lecture(),
    settings = settingsFrom({ sectionPattern: '' });
  const path = await saveToVault(vault, settings, s, [s], 'v1');
  assert.equal(path, `${COURSE}/06 Custom Middleware Class.md`);
  assert.ok(vault.files.has(`${COURSE}/_attachments/06 Custom Middleware Class.vtt`));
  assert.match(
    vault.files.get(`${COURSE}/_Course.md`),
    /\]\(06%20Custom%20Middleware%20Class\.md\)/
  );
});

test('custom patterns use the curriculum fields, two digits each, and fall back when unknown', () => {
  const s = lecture(),
    custom = settingsFrom({
      root: 'Study',
      folderPattern: '{platform}/{course}',
      sectionPattern: 'Part {sectionNumber}',
      notePattern: '{lectureNumber} - {lesson}'
    });
  assert.deepEqual(notePlace(s, custom), {
    course: 'Study/udemy/Node.js- The Complete Guide',
    folder: 'Study/udemy/Node.js- The Complete Guide/Part 04',
    name: '32 - Custom Middleware Class'
  });
  // Without a subject, a section or numbers: Unsorted, 01 Lectures, the order.
  const bare = {
    ...s,
    subject: '',
    module: '',
    sectionNumber: undefined,
    lectureInSection: undefined,
    lectureNumber: undefined,
    order: 3
  };
  assert.deepEqual(notePlace(bare, DEFAULTS), {
    course: 'Courses/Unsorted/Node.js- The Complete Guide',
    folder: 'Courses/Unsorted/Node.js- The Complete Guide/01 Lectures',
    name: '03 Custom Middleware Class'
  });
  // LinkedIn Learning's introduction is section 00.
  assert.equal(
    notePlace({ ...s, sectionNumber: 0, module: 'Introduction' })
      .folder.split('/')
      .pop(),
    '00 Introduction'
  );
  // A section's folder is never one of the course's own.
  const notebook = notePlace(
    { ...s, module: '_notebook' },
    settingsFrom({ sectionPattern: '{section}' })
  );
  assert.equal(notebook.folder.split('/').pop(), '_notebook (section)');
});

test('two lectures with the same name get " (2)" and keep their names on every save', async () => {
  const vault = new Vault(),
    a = lecture({ lesson: 'Introduction', lectureInSection: 1 }),
    b = lecture({ lesson: 'Introduction', lectureInSection: 1 }),
    c = lecture({ lesson: 'Introduction', lectureInSection: 1 }),
    course = [a, b, c];
  const pa = await saveToVault(vault, DEFAULTS, a, course, 'v1'),
    pb = await saveToVault(vault, DEFAULTS, b, course, 'v1'),
    pc = await saveToVault(vault, DEFAULTS, c, course, 'v1');
  assert.equal(pa, `${COURSE}/04 Middleware/01 Introduction.md`);
  assert.equal(pb, `${COURSE}/04 Middleware/01 Introduction (2).md`);
  assert.equal(pc, `${COURSE}/04 Middleware/01 Introduction (3).md`);
  // Transcripts follow the note's name.
  assert.ok(vault.files.has(`${COURSE}/_attachments/04 Middleware - 01 Introduction (2).vtt`));
  // Saving again, in any order, never makes a copy or swaps names.
  b.result.summary = 'A new summary';
  assert.equal(await saveToVault(vault, DEFAULTS, b, course, 'v1'), pb);
  assert.equal(await saveToVault(vault, DEFAULTS, a, course, 'v1'), pa);
  assert.equal(await saveToVault(vault, DEFAULTS, c, course, 'v1'), pc);
  assert.equal(
    vault.paths().filter(p => p.endsWith('.md') && !/_Course\.md$|\/_notebook\//.test(p)).length,
    3
  );
  assert.match(vault.files.get(pb), /A new summary/);
  // The index links each, with the parentheses encoded so the link isn't cut short.
  const index = vault.files.get(`${COURSE}/_Course.md`);
  assert.match(index, /\(04%20Middleware\/01%20Introduction\.md\)/);
  assert.match(index, /\(04%20Middleware\/01%20Introduction%20%282%29\.md\)/);
  assert.match(index, /\(04%20Middleware\/01%20Introduction%20%283%29\.md\)/);
});

test('a lecture whose name changes moves on and leaves no unedited copy behind', async () => {
  const vault = new Vault(),
    a = lecture({ lesson: 'Introduction', lectureInSection: 1 }),
    b = lecture({ lesson: 'Introduction', lectureInSection: 1 }),
    course = [a, b];
  const pa = await saveToVault(vault, DEFAULTS, a, course, 'v1');
  const pb = await saveToVault(vault, DEFAULTS, b, course, 'v1');
  const oldTranscript = `${COURSE}/_attachments/04 Middleware - 01 Introduction.vtt`;
  assert.ok(vault.files.has(oldTranscript));
  a.lesson = 'Welcome';
  const moved = await saveToVault(vault, DEFAULTS, a, course, 'v1');
  assert.equal(moved, `${COURSE}/04 Middleware/01 Welcome.md`);
  // The old copy was exactly what Lectrail wrote: it goes, with its transcript. Its screenshots
  // stay: the course folder is the same.
  assert.ok(!vault.files.has(pa), 'the unedited old note is removed');
  assert.ok(!vault.files.has(oldTranscript));
  assert.ok(vault.files.has(`${COURSE}/_attachments/04 Middleware - 01 Welcome.vtt`));
  for (const shot of noteScreenshots(a))
    assert.ok(vault.files.has(`${COURSE}/_attachments/${shot.id}.jpg`));
  // The other lecture keeps its name.
  assert.equal(await saveToVault(vault, DEFAULTS, b, course, 'v1'), pb);
});

test('a moved note you edited stays where it was, with everything beside it', async () => {
  const vault = new Vault(),
    a = lecture({ lesson: 'Introduction', lectureInSection: 1 });
  const pa = await saveToVault(vault, DEFAULTS, a, [a], 'v1');
  vault.put(pa, vault.files.get(pa).replace('# Introduction', '# Introduction (my heading)'));
  const edited = vault.files.get(pa);
  a.lesson = 'Welcome';
  await saveToVault(vault, DEFAULTS, a, [a], 'v1');
  assert.equal(vault.files.get(pa), edited, 'your edited copy is kept as it is');
  assert.ok(vault.files.has(`${COURSE}/_attachments/04 Middleware - 01 Introduction.vtt`));
  // A new lecture of that name finds the kept file on disk and takes the next free name.
  const c = lecture({ lesson: 'Introduction', lectureInSection: 1 });
  assert.equal(
    await saveToVault(vault, DEFAULTS, c, [a, c], 'v1'),
    `${COURSE}/04 Middleware/01 Introduction (2).md`
  );
});

test('a note that moves to another course folder takes its screenshots along', async () => {
  const vault = new Vault(),
    a = lecture({ subject: '' });
  const pa = await saveToVault(vault, DEFAULTS, a, [a], 'v1');
  assert.match(pa, /^Courses\/Unsorted\//);
  const shots = noteScreenshots(a).map(f => f.id);
  assert.ok(shots.length, 'the fixture lecture shows a screenshot');
  a.subject = 'Web development';
  const moved = await saveToVault(vault, DEFAULTS, a, [a], 'v1');
  assert.match(moved, /^Courses\/Web development\//);
  assert.ok(!vault.files.has(pa));
  const oldRoot = pa.split('/').slice(0, 3).join('/'),
    newRoot = moved.split('/').slice(0, 3).join('/');
  for (const id of shots) {
    assert.ok(!vault.files.has(`${oldRoot}/_attachments/${id}.jpg`), 'old copy removed');
    assert.ok(vault.files.has(`${newRoot}/_attachments/${id}.jpg`), 'new copy written');
  }
});

test("a file Lectrail didn't write, or another course's note, is never overwritten", async () => {
  const vault = new Vault(),
    mine = lecture();
  vault.put(`${COURSE}/04 Middleware/06 Custom Middleware Class.md`, '# My own page\n');
  const path = await saveToVault(vault, DEFAULTS, mine, [mine], 'v1');
  assert.equal(path, `${COURSE}/04 Middleware/06 Custom Middleware Class (2).md`);
  assert.equal(
    vault.files.get(`${COURSE}/04 Middleware/06 Custom Middleware Class.md`),
    '# My own page\n'
  );
  // A course of the same name gets a folder of its own (_Course.md names each folder's course),
  // so this course's lecture is never overwritten.
  const other = lecture({ courseId: 'another-course', id: 'other' });
  const theirs = await saveToVault(vault, DEFAULTS, other, [other], 'v1');
  assert.equal(theirs, `${COURSE} (2)/04 Middleware/06 Custom Middleware Class.md`);
  assert.match(vault.files.get(path), /session_id: "session-/);
  assert.doesNotMatch(vault.files.get(path), /session_id: "other"/);
});

test('a lesson whose saved place was forgotten (a restored backup) finds its own note', async () => {
  const vault = new Vault(),
    s = lecture();
  const path = await saveToVault(vault, DEFAULTS, s, [s], 'v1');
  for (const key of [
    'savedMarkdown',
    'savedRoot',
    'savedNoteName',
    'savedPath',
    'savedPlace',
    'savedVaultId'
  ])
    delete s[key];
  // The note's session_id says it is this lesson's: no "(2)". It is unchanged, so no conflict.
  assert.equal(await saveToVault(vault, DEFAULTS, s, [s], 'v1'), path);
});

test('external edits: My notes come back, other edits keep a conflict copy beside the note', async () => {
  const vault = new Vault(),
    s = lecture({ personalNotes: 'First thoughts' });
  const path = await saveToVault(vault, DEFAULTS, s, [s], 'v1');
  vault.files.set(path, vault.files.get(path).replace('First thoughts', 'From Obsidian'));
  assert.equal(await saveToVault(vault, DEFAULTS, s, [s], 'v1'), path);
  assert.equal(s.personalNotes, 'From Obsidian');
  vault.files.set(path, vault.files.get(path).replace('## Summary', '## My summary'));
  const conflict = await saveToVault(vault, DEFAULTS, s, [s], 'v1');
  assert.match(
    conflict,
    /^Courses\/Programming\/Node\.js- The Complete Guide\/04 Middleware\/06 Custom Middleware Class--conflict-\d+\.md$/
  );
  assert.match(vault.files.get(path), /## My summary/);
  // The note keeps its name; the index links the copy written last, as before.
  assert.equal(s.savedPath, path);
  assert.match(vault.files.get(`${COURSE}/_Course.md`), /--conflict-\d+\.md\)/);
  assert.equal(savedFile(s), conflict);
});

test('a note edited in Obsidian gets one conflict copy, however many saves follow', async () => {
  const vault = new Vault(),
    s = lecture({ personalNotes: 'First thoughts' }),
    copies = () => [...vault.files.keys()].filter(f => /--conflict-/.test(f));
  const path = await saveToVault(vault, DEFAULTS, s, [s], 'v1');
  vault.files.set(path, vault.files.get(path).replace('## Summary', '## My summary'));
  const first = await saveToVault(vault, DEFAULTS, s, [s], 'v1');
  for (const summary of ['A second draft.', 'A third draft.']) {
    s.result.summary = summary;
    await new Promise(r => setTimeout(r, 2));
    assert.equal(await saveToVault(vault, DEFAULTS, s, [s], 'v1'), first);
  }
  assert.deepEqual(copies(), [first]);
  assert.match(vault.files.get(first), /A third draft\./);
  assert.match(vault.files.get(path), /## My summary/, 'the edited note is never touched');
  // The copy edited too: it stays as it is, and the next save begins another.
  vault.files.set(first, vault.files.get(first).replace('A third draft.', 'My own words.'));
  s.result.summary = 'A fourth draft.';
  const second = await saveToVault(vault, DEFAULTS, s, [s], 'v1');
  assert.notEqual(second, first);
  assert.match(vault.files.get(first), /My own words\./);
  assert.match(vault.files.get(second), /A fourth draft\./);
  assert.equal(copies().length, 2);
});

test('a note saved in the old layout stays where it is; its My notes edits come along', async () => {
  const vault = new Vault(),
    s = lecture({ personalNotes: 'Old thoughts' });
  // The old layout: Courses/<platform>/<Course>--<id>/Lessons/<order> <Lesson>--<id>.md.
  const oldRoot = 'Courses/udemy/Node.js- The Complete Guide--node-guide',
    oldName = `032 Custom Middleware Class--lecture-${s.id}.md`,
    oldMarkdown = renderLesson(s);
  Object.assign(s, {
    savedMarkdown: oldMarkdown,
    savedRoot: oldRoot,
    savedNoteName: oldName,
    savedVaultId: 'v1'
  });
  const edited = oldMarkdown.replace('Old thoughts', 'Edited in Obsidian');
  vault.put(`${oldRoot}/Lessons/${oldName}`, edited);
  vault.put(`${oldRoot}/Course.md`, '# Old index\n');
  assert.equal(savedFile(s), `${oldRoot}/Lessons/${oldName}`);
  const path = await saveToVault(vault, DEFAULTS, s, [s], 'v1');
  assert.equal(path, `${COURSE}/04 Middleware/06 Custom Middleware Class.md`);
  // Nothing in the old place is moved, deleted or rewritten.
  assert.equal(vault.files.get(`${oldRoot}/Lessons/${oldName}`), edited);
  assert.equal(vault.files.get(`${oldRoot}/Course.md`), '# Old index\n');
  assert.equal(vault.paths().filter(p => p.startsWith(oldRoot)).length, 2);
  // The learner's edit to My notes in the old file is in the lesson and the new note.
  assert.equal(s.personalNotes, 'Edited in Obsidian');
  assert.match(vault.files.get(path), /Edited in Obsidian/);
  // The new course index lists only notes in the new layout.
  const old = {
    ...lecture({ lesson: 'Older lecture' }),
    savedRoot: COURSE,
    savedNoteName: 'x.md',
    savedVaultId: 'v1'
  };
  await saveToVault(vault, DEFAULTS, s, [s, old], 'v1');
  assert.doesNotMatch(vault.files.get(`${COURSE}/_Course.md`), /Older lecture/);
});

test('after another folder is chosen, a save writes the note there and leaves the first one alone', async () => {
  const first = new Vault(),
    second = new Vault(),
    s = lecture({ personalNotes: 'My thoughts' }),
    other = lecture({ lesson: 'Error handlers', lectureInSection: 7 });
  for (const each of [s, other]) await saveToVault(first, DEFAULTS, each, [s, other], 'v1');
  const before = new Map(first.files);
  // Changed in the first folder after its last save: that folder isn't connected any more.
  first.put(savedFile(s), before.get(savedFile(s)).replace('My thoughts', 'Left behind'));
  const path = await saveToVault(second, DEFAULTS, s, [s, other], 'v2');
  assert.equal(path, `${COURSE}/04 Middleware/06 Custom Middleware Class.md`);
  assert.match(second.files.get(path), /My thoughts/);
  assert.ok(second.files.has(`${COURSE}/_attachments/frame-${s.id}.jpg`), 'its picture too');
  assert.match(second.files.get(`${COURSE}/_Course.md`), /Custom Middleware Class/);
  assert.doesNotMatch(second.files.get(`${COURSE}/_Course.md`), /Error handlers/);
  assert.deepEqual(first.paths(), [...before.keys()].sort(), 'the first folder keeps its files');
});

test('_Course.md lists the saved lectures by section, linked from the course folder', async () => {
  const vault = new Vault(),
    course = [
      lecture({ lesson: 'Routing', module: 'Basics', sectionNumber: 2, lectureInSection: 3 }),
      lecture({
        lesson: 'Welcome',
        module: 'Getting Started',
        sectionNumber: 1,
        lectureInSection: 1
      }),
      lecture({ lesson: 'Requests', module: 'Basics', sectionNumber: 2, lectureInSection: 1 })
    ];
  for (const s of course) await saveToVault(vault, DEFAULTS, s, course, 'v1');
  // Without a known outline, the sections and lectures noted, each with its status.
  assert.equal(
    vault.files.get(`${COURSE}/_Course.md`),
    [
      '---',
      'course: "Node.js: The Complete Guide"',
      'course_id: "udemy:node-guide"',
      'platform: "udemy"',
      'category: "Programming"',
      'learning_path: ""',
      'lectures_noted: 3',
      'lectures_known: 3',
      '---',
      '',
      '# Node.js: The Complete Guide',
      '',
      '- **Platform:** Udemy',
      '- **Category:** Programming',
      '- **Progress:** 3 of 3 lectures noted',
      '',
      '## 01 Getting Started',
      '',
      '1 of 1 lecture noted',
      '',
      '- [01 Welcome](01%20Getting%20Started/01%20Welcome.md) · final',
      '',
      '## 02 Basics',
      '',
      '2 of 2 lectures noted',
      '',
      '- [01 Requests](02%20Basics/01%20Requests.md) · final',
      '- [03 Routing](02%20Basics/03%20Routing.md) · final',
      '',
      'Lectrail rewrites this page each time it saves a lecture of this course: edit the lecture notes, not this page.',
      ''
    ].join('\n')
  );
});

// The frontmatter as key and raw value, in order.
const frontmatter = md =>
  md
    .split('\n---\n')[0]
    .split('\n')
    .slice(1)
    .map(line => [line.slice(0, line.indexOf(':')), line.slice(line.indexOf(':') + 2)]);

test("the note's frontmatter has the template's fields, then the ones it kept", () => {
  const s = lecture({ tags: ['mine'], learningPath: 'Backend' });
  const fields = frontmatter(renderLesson(s));
  assert.deepEqual(
    fields.map(([key]) => key),
    [
      'course',
      'category',
      'platform',
      'section',
      'lecture',
      'lecture_number',
      'url',
      'duration',
      'tags',
      'status',
      'lesson',
      'source',
      'session_id',
      'learning_path',
      'concepts',
      'watched',
      'reviewed',
      'revision',
      'coverage',
      'seek_needs_lectrail',
      'updated'
    ]
  );
  const value = Object.fromEntries(fields);
  assert.equal(value.category, '"Programming"');
  assert.equal(value.subject, undefined, 'the subject line left the frontmatter');
  assert.equal(value.section, '"04 Middleware"');
  assert.equal(value.lecture, '"06 Custom Middleware Class"');
  assert.equal(value.lecture_number, '32');
  assert.equal(value.url, JSON.stringify(s.url));
  assert.equal(value.duration, '"14:32"');
  assert.equal(value.tags, '["course/node-js-the-complete-guide","mine"]');
  assert.equal(value.learning_path, '"Backend"');
  // Every value is YAML a reader takes as written: a quoted string, a number, a boolean, a list.
  for (const [key, raw] of fields) assert.doesNotThrow(() => JSON.parse(raw), `${key}: ${raw}`);
});

test('fields the platform never gave are left out, and odd titles stay safe YAML', () => {
  const s = lecture({
    lectureNumber: undefined,
    duration: undefined,
    subject: '',
    course: 'Say "hi": a course\nwith #tags',
    lesson: 'Line one\nstatus: final'
  });
  const md = renderLesson(s),
    fields = frontmatter(md),
    keys = fields.map(([key]) => key);
  assert.ok(!keys.includes('lecture_number') && !keys.includes('duration'));
  assert.equal(Object.fromEntries(fields).category, '"Unsorted"');
  for (const [key, raw] of fields) assert.doesNotThrow(() => JSON.parse(raw), `${key}: ${raw}`);
  assert.equal(keys.filter(key => key === 'status').length, 1);
  // A document has pages, not a running time.
  const pdf = renderLesson({ ...lecture(), sourceKind: 'pdf', duration: 12 });
  assert.doesNotMatch(pdf.split('\n---\n')[0], /^duration:/m);
  // YouTube needs no seek flag; its playlist index is the lecture number.
  const yt = renderLesson({ ...lecture({ platform: 'youtube', lectureNumber: 4 }) });
  assert.match(yt, /^lecture_number: 4$/m);
  assert.doesNotMatch(yt, /seek_needs_lectrail/);
});

test('the course tag is the title in lower case, words joined by hyphens, any script', () => {
  assert.equal(courseSlug('Node.js: The Complete Guide (2026)'), 'node-js-the-complete-guide-2026');
  assert.equal(courseSlug('  Café --- Basics!  '), 'café-basics');
  assert.equal(courseSlug('مقدمة في بايثون'), 'مقدمة-في-بايثون');
  assert.equal(courseSlug('***'), 'untitled');
  assert.ok(courseSlug('A long title '.repeat(20)).length <= 60);
  assert.doesNotMatch(courseSlug('A long title '.repeat(20)), /-$/);
  // The learner's own tag of the same name isn't repeated.
  const s = lecture({ tags: ['course/node-js-the-complete-guide', 'x'] });
  assert.match(renderLesson(s), /^tags: \["course\/node-js-the-complete-guide","x"\]$/m);
});

test('frontmatter section and lecture match the folder and file the note is in', async () => {
  const vault = new Vault(),
    s = lecture();
  const path = await saveToVault(vault, DEFAULTS, s, [s], 'v1');
  const place = lecturePlace(s);
  assert.ok(path.endsWith(`/${place.sectionName}/${place.lectureName}.md`));
});

// A lecture recorded here: played (lastSeconds), with every caption and screenshot drafted.
function drafted(fields = {}) {
  const s = lecture({ lastSeconds: 200, ...fields });
  s.processedCueIds = s.cues.map(c => c.id);
  s.processedFrameIds = s.frames.map(f => f.id);
  return s;
}
const notesOn = settingsFrom({ noteMode: 'realtime' });

test('status: draft until the lecture is left and nothing waits for its notes, then final', () => {
  // Being recorded, or paused but not left: draft.
  assert.equal(noteStatus(drafted(), notesOn), 'draft');
  assert.equal(noteStatus(drafted({ left: true }), notesOn), 'final');
  // A caption or screenshot not yet drafted keeps it a draft; a screenshot the learner excluded
  // doesn't.
  const waiting = drafted({ left: true });
  waiting.cues.push({ id: 'c2', start: 30, end: 40, text: 'More.' });
  assert.equal(noteStatus(waiting, notesOn), 'draft');
  const shot = drafted({ left: true });
  shot.frames.push({ id: 'frame-new', seconds: 50 });
  assert.equal(noteStatus(shot, notesOn), 'draft');
  shot.frames.at(-1).excluded = true;
  assert.equal(noteStatus(shot, notesOn), 'final');
  // With AI notes off, a left lecture is final: nothing more is added to it.
  assert.equal(noteStatus(waiting, DEFAULTS), 'final');
  // A Hybrid stretch waiting for its rewrite.
  const hybrid = drafted({ left: true, hybrid: { from: 0, committed: true, sectionIds: ['s1'] } });
  assert.equal(noteStatus(hybrid, settingsFrom({ noteMode: 'hybrid' })), 'draft');
  // With the cleanup pass on: final only once it ran on the notes as they are.
  const cleanupOn = settingsFrom({ noteMode: 'realtime', cleanupPass: true }),
    cleaned = drafted({ left: true });
  assert.equal(noteStatus(cleaned, cleanupOn), 'draft');
  cleaned.cleanupFor = evidenceMark(cleaned);
  assert.equal(noteStatus(cleaned, cleanupOn), 'draft', 'asked for, not yet applied');
  cleaned.cleanedAt = Date.now();
  assert.equal(noteStatus(cleaned, cleanupOn), 'final');
  // Nothing for the cleanup to tidy (every section yours): it isn't waited for.
  assert.equal(
    noteStatus(drafted({ left: true, userEditedSectionIds: ['s1'] }), cleanupOn),
    'final'
  );
  // An imported document is never left: final once nothing waits.
  const pdf = { ...drafted(), sourceKind: 'pdf', lastSeconds: undefined };
  assert.equal(noteStatus(pdf, notesOn), 'final');
  // The note says it.
  assert.match(renderLesson(drafted({ left: true }), notesOn), /^status: "final"$/m);
  assert.match(renderLesson(drafted(), notesOn), /^status: "draft"$/m);
});

test('course exports and source packs are unchanged by the frontmatter', () => {
  const md = courseMarkdown([lecture()], 'Course');
  assert.doesNotMatch(md, /^(category|status|lecture_number): /m);
  assert.match(md, /# Lesson 32: Custom Middleware Class/);
});

test('Preferences has the Section folder pattern between the course folder and note patterns', async () => {
  const html = await readFile(new URL('../../extension/workbench.html', import.meta.url), 'utf8');
  const names = [
    ...html.matchAll(/name="(folderPattern|sectionPattern|notePattern)" value="([^"]*)"/g)
  ];
  assert.deepEqual(
    names.map(([, name, value]) => [name, value]),
    [
      ['folderPattern', DEFAULTS.folderPattern],
      ['sectionPattern', DEFAULTS.sectionPattern],
      ['notePattern', DEFAULTS.notePattern]
    ]
  );
  assert.match(html, />Section folder pattern<input name="sectionPattern"/);
});

test('a player that reports a shorter length later never stops the note from being saved', async () => {
  for (const duration of [5, 0, NaN, undefined]) {
    const vault = new Vault(),
      s = lecture({ duration }),
      path = await saveToVault(vault, DEFAULTS, s, [s], 'vault-1');
    assert.match(vault.files.get(path), /### Middleware \[\\\[0:10\\\]\]/, String(duration));
    assert.ok(courseMarkdown([s], s.course).includes('Wraps the handler.'));
  }
  // Nor an AI answer from being taken: its captions show the lecture goes on. A time past both the
  // length and the evidence is still refused.
  const short = lecture({ duration: 5 });
  assert.doesNotThrow(() => validateResult(short.result, short));
  short.result.sections[0].seconds = 4000;
  assert.throws(() => validateResult(short.result, short), /valid timestamp/);
});

test('notes that are damaged say so, with the way back', () => {
  const s = lecture();
  s.result.sections[0].body = null;
  assert.throws(
    () => renderLesson(s),
    /saved notes of “Custom Middleware Class” are damaged\. Open Note history/
  );
});
