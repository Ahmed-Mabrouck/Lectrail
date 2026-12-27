/**
 * @file The shared note rules (notes/core.js): settings, file names, lesson identities, timestamp
 * links, captions, note rendering and evidence validation.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULTS,
  settingsFrom,
  safeName,
  platformOf,
  lessonIdentity,
  sameIdentity,
  sameLesson,
  sameVideo,
  courseTitle,
  numberMoved,
  newIdentity,
  timestamp,
  playerLink,
  addCue,
  parseVtt,
  frameDifference,
  validateResult,
  renderLesson,
  noteCoverage,
  coverageOf,
  splitCourse,
  patternPath,
  markdownUrl
} from '../../extension/notes/core.js';
import { readFile } from 'node:fs/promises';
import {
  saveToVault,
  courseMarkdown,
  courseHtml,
  courseReport
} from '../../extension/library/vault.js';
import {
  VisualTracker,
  pendingCues,
  cueVersion,
  draftDue,
  draftFrames,
  draftPlan,
  skipFrames
} from '../../extension/capture/live.js';
import {
  LOCK_RULES,
  aiView,
  editSection,
  editablePart,
  libraryGroups,
  liveLock,
  mergeCaptions
} from '../../extension/library/study.js';
import { safeHref } from '../../extension/notes/markdown.js';
import {
  inferenceInput,
  notePrompt,
  validateGenerated,
  mergeGenerated,
  assignHandles,
  NOTE_MAX_TOKENS
} from '../../extension/ai/inference.js';
import { openaiRequest } from '../../extension/ai/providers.js';

function fixture() {
  const session = {
    id: 'session-a',
    course: 'Course',
    courseId: 'abc',
    lesson: 'Lesson',
    lessonId: 'xyz',
    platform: 'youtube',
    order: 1,
    url: 'https://www.youtube.com/watch?v=abc&list=course',
    duration: 180,
    updated: '2026-11-17',
    cues: [{ start: 10, end: 25, text: 'A precise explanation.', source: 'player captions' }],
    frames: [{ id: 'frame-a', seconds: 20, blob: new Blob(['image'], { type: 'image/jpeg' }) }]
  };
  session.result = {
    sessionId: session.id,
    summary: 'Summary',
    sections: [{ seconds: 15, heading: 'Concept', body: 'Explanation' }],
    screenshots: [{ id: 'frame-a', caption: 'Important diagram' }],
    questions: ['Why?'],
    uncertainties: ['Only part of the lesson was captured.']
  };
  return session;
}

test('a player that reports a shorter length later never makes an answer invalid', () => {
  const cues = [
    { id: 'c1', start: 0, end: 5, text: 'The first point.' },
    { id: 'c2', start: 250, end: 255, text: 'A later point.' }
  ];
  const section = (id, seconds, cue) => ({
    id,
    seconds,
    heading: id,
    body: '- a point',
    evidenceIds: [cue]
  });
  const answer = sections => ({
    sessionId: 's',
    summary: '',
    sections,
    screenshots: [],
    questions: [],
    uncertainties: []
  });
  const good = answer([section('s1', 0, 'c1'), section('s2', 250, 'c2')]);
  for (const duration of [300, 120, 0, null])
    assert.doesNotThrow(
      () => validateResult(good, { id: 's', cues, frames: [], duration }),
      `length ${duration}`
    );
  // A time past both the length and the evidence is still refused.
  assert.throws(
    () =>
      validateResult(answer([section('s1', 400, 'c2')]), {
        id: 's',
        cues,
        frames: [],
        duration: 300
      }),
    /valid timestamp/
  );
});

test('settings are configurable, bounded and reject unknown platform configuration', () => {
  const s = settingsFrom({
    ...DEFAULTS,
    language: 'Arabic',
    interval: 1,
    maxFrames: 9999,
    platforms: ['coursera']
  });
  assert.equal(s.language, 'Arabic');
  assert.equal(s.interval, undefined);
  assert.equal(s.maxFrames, undefined);
  assert.throws(() => settingsFrom({ platforms: ['youtube.com.evil.test'] }));
  assert.throws(() => settingsFrom({ root: '../vault' }));
});
test('filenames cannot escape the vault and avoid Windows reserved names', () => {
  for (const raw of ['../../notes', '\\private\\notes', '...', '\0foo', 'CON', 'NUL.txt']) {
    const safe = safeName(raw);
    assert.ok(safe);
    // eslint-disable-next-line no-control-regex -- NUL is the character under test
    assert.ok(!/[\\/\u0000]/.test(safe));
    assert.ok(!/^\.+$/.test(safe));
    assert.ok(!/^(CON|NUL)(\.|$)/.test(safe));
  }
});
test('a file name keeps nothing invisible, no half character and no dot left by the cut', () => {
  for (const [raw, limit, name] of [
    // A title turned around by a direction control, and marks that only hide.
    ['Intro \u202Efdp.exe', 90, 'Intro fdp.exe'],
    ['\u200fمقدمة\u200e \u2066C#\u2069\ufeff', 90, 'مقدمة C#'],
    ['Zero\u200bwidth\u2060', 90, 'Zerowidth'],
    // Shortened: no dot or space at the end, and no half of an emoji.
    ['Lists, maps etc. and more', 16, 'Lists, maps etc'],
    ['Lists . . and more', 9, 'Lists'],
    ['Party 🎉 time', 7, 'Party'],
    // The joiners emoji and Persian are written with stay, except one the cut left at the end.
    ['👩\u200d💻 at work', 90, '👩\u200d💻 at work'],
    ['می\u200cروم', 90, 'می\u200cروم'],
    ['👩\u200d💻', 3, '👩'],
    ['\u200b\u200e', 90, 'Untitled'],
    // Nothing to clean: as before.
    ['04 Middleware.v2 (part 1)', 90, '04 Middleware.v2 (part 1)'],
    ['3.5 مصفوفات & قوائم', 90, '3.5 مصفوفات & قوائم']
  ])
    assert.equal(safeName(raw, 'Untitled', limit), name, JSON.stringify(raw));
});
test('platform boundaries reject lookalike hosts', () => {
  assert.equal(platformOf('https://business.udemy.com/course/a'), 'udemy');
  assert.throws(() => platformOf('https://youtube.com.evil.test/watch'));
  assert.throws(() => platformOf('https://notcoursera.org/learn/a'));
});
test('LinkedIn Learning lectures are a platform and an identity, with or without a query string', () => {
  const base = 'https://www.linkedin.com/learning/excel-tips/the-video';
  for (const tail of ['', '?autoplay=true&resume=false', '?autoplay=true#lt=30'])
    assert.equal(platformOf(base + tail), 'linkedin', tail);
  assert.equal(platformOf('https://linkedin.com/learning/a/b'), 'linkedin');
  assert.throws(() => platformOf('https://notlinkedin.com/learning/a/b'));
  const id = 'linkedin:www.linkedin.com/learning/excel-tips/the-video';
  for (const tail of ['', '?autoplay=true&resume=false', '?resume=true#lt=30'])
    assert.equal(lessonIdentity(base + tail), id, tail);
  assert.notEqual(lessonIdentity(base + '-2'), id);
  // The timestamp rides in the fragment, after the query string.
  assert.equal(
    playerLink(base + '?autoplay=true&resume=false', 75),
    base + '?autoplay=true&resume=false#lt=75'
  );
  assert.equal(playerLink(base + '?autoplay=true#lt=5', 75), base + '?autoplay=true#lt=75');
});
test('lesson identities ignore playback time and distinguish Udemy hash-routed lectures', () => {
  assert.equal(
    lessonIdentity('https://youtube.com/watch?v=a&t=4s'),
    lessonIdentity('https://youtube.com/watch?v=a&t=10s')
  );
  assert.notEqual(
    lessonIdentity('https://udemy.com/course/a/#/lecture/12'),
    lessonIdentity('https://udemy.com/course/a/#/lecture/13')
  );
});
// A site without an adapter of its own: its address query tells its lessons apart, because only the
// site knows which parameter names the lesson. Only a time and a campaign tag never do.
test('on a generic site the address names the lesson, but not its time or campaign tags', () => {
  const page = 'https://academy.test/watch?lesson=7';
  assert.equal(lessonIdentity(page), 'web:https://academy.test/watch?lesson=7');
  assert.equal(lessonIdentity(page + '#lt=90'), lessonIdentity(page));
  assert.notEqual(lessonIdentity('https://academy.test/watch?lesson=8'), lessonIdentity(page));
  for (const extra of [
    't=90',
    't=90s',
    't=12.5',
    't=1h2m3s',
    't=2m',
    'utm_source=mail&utm_campaign=a%20b',
    'UTM_Medium=x',
    'gclid=Ab1&t=3',
    'fbclid=x',
    'msclkid=y'
  ]) {
    assert.equal(lessonIdentity(`${page}&${extra}`), lessonIdentity(page), extra);
    assert.equal(
      lessonIdentity(page.replace('?', `?${extra}&`)),
      lessonIdentity(page),
      `${extra} first`
    );
    assert.equal(
      lessonIdentity(`https://academy.test/a?${extra}#x`),
      'web:https://academy.test/a',
      `${extra} alone`
    );
  }
  // Everything else is the address exactly as the browser gives it, never written anew.
  for (const same of [
    '?t=intro',
    '?t=',
    '?t',
    '?time=90',
    '?start=90',
    '?at=90',
    '?q=a+b&x=%7e&y=a%20b&&z',
    '?',
    '?id=utm_source',
    '?a=1&a=2',
    '/t=90',
    '?ref=mail'
  ])
    assert.equal(
      lessonIdentity('https://academy.test/a' + same),
      'web:' + new URL('https://academy.test/a' + same).href,
      same
    );
  assert.notEqual(
    lessonIdentity('https://academy.test/watch?a=1&b=2'),
    lessonIdentity('https://academy.test/watch?b=2&a=1')
  );
  // The course platforms never look at such parameters.
  for (const [base, tail] of [
    ['https://www.youtube.com/watch?v=a', '&t=20&utm_source=mail'],
    ['https://www.udemy.com/course/a/learn/lecture/5', '?start=20&utm_source=mail'],
    ['https://www.coursera.org/learn/ml/lecture/a/b', '?t=20&utm_source=mail']
  ])
    assert.equal(lessonIdentity(base + tail), lessonIdentity(base), tail);
});
test('timestamp links retain the course and preserve Udemy hash routing', () => {
  assert.equal(
    new URL(playerLink('https://youtube.com/watch?v=x&list=p', 65.8)).searchParams.get('t'),
    '65s'
  );
  const u = playerLink('https://udemy.com/course/a/#/lecture/42?lt=9', 80);
  assert.equal(new URL(u).hash, '#/lecture/42?lt=80');
  assert.equal(new URL(playerLink('https://coursera.org/learn/a/lecture/xyz', 22)).hash, '#lt=22');
  // Udemy's own fragment route stays first, so the page loads normally while Lectrail seeks.
  assert.equal(
    playerLink('https://www.udemy.com/course/a/learn/lecture/42#overview', 0),
    'https://www.udemy.com/course/a/learn/lecture/42#overview?lt=0'
  );
  assert.equal(timestamp(3661), '1:01:01');
});
test('caption sampling merges duplicates without merging repeats across seeks', () => {
  const cues = [];
  addCue(cues, { start: 10, end: 11, text: 'hello', source: 'visible' });
  addCue(cues, { start: 11, end: 12, text: 'hello', source: 'visible' });
  addCue(cues, { start: 80, end: 81, text: 'hello', source: 'visible' });
  assert.equal(cues.length, 2);
  assert.equal(cues[0].end, 12);
});
test('imports WebVTT and SRT with exact timings', () => {
  const cues = parseVtt(
    'WEBVTT\n\n00:00:10.100 --> 00:00:13.500 align:start\n<b>First</b> concept\n\n00:15.000 --> 00:18.000\nNext concept'
  );
  assert.equal(cues[0].start, 10.1);
  assert.equal(cues[0].end, 13.5);
  assert.equal(cues[0].text, 'First concept');
  assert.equal(cues.length, 2);
  assert.equal(parseVtt('1\n00:00:01,500 --> 00:00:03,000\nHello')[0].start, 1.5);
  assert.throws(() => parseVtt('bad transcript'));
});
test('visual difference only measures change, never semantic importance', () => {
  assert.equal(frameDifference([0, 0], [255, 255]), 100);
  assert.equal(frameDifference([10, 20], [10, 20]), 0);
});
test('rejects wrong-session responses, invented frames, and unsupported timestamps', () => {
  const s = fixture();
  assert.equal(validateResult(JSON.stringify(s.result), s).summary, 'Summary');
  assert.throws(() => validateResult({ ...s.result, sessionId: 'wrong' }, s));
  assert.throws(() =>
    validateResult({ ...s.result, screenshots: [{ id: 'invented', caption: 'x' }] }, s)
  );
  assert.throws(() =>
    validateResult({ ...s.result, sections: [{ seconds: 100, heading: 'x', body: 'x' }] }, s)
  );
  assert.throws(() => validateResult(s.result, { ...s, cues: [] }));
});
test('Obsidian Markdown includes timestamped images and the measured coverage', () => {
  const md = renderLesson(fixture());
  assert.match(md, /^coverage: (?:\d+|null)$/m);
  // An Obsidian embed by the image's file name, which Obsidian finds anywhere in the vault.
  assert.match(md, /!\[\[frame-a\.jpg(\|[^\]]*)?\]\]/);
  assert.doesNotMatch(md, /Attachments\//);
  assert.match(md, /t=20s/);
});
test('a lesson address with parentheses never ends a note link early', () => {
  // The page gives the address. Brackets, "!" and parentheses survive the URL parser in a
  // fragment, so a crafted address could close a time link and write Markdown of its own: here an
  // image that loads from anywhere. YouTube's query is re-encoded by URLSearchParams already.
  const injected = ')![x](https://tracker.example/p.png)(';
  for (const url of [
    `https://www.udemy.com/course/c/learn/lecture/1#overview${injected}`,
    `https://www.youtube.com/watch?v=abc&q=${injected}`
  ]) {
    const s = { ...fixture(), platform: platformOf(url), url };
    // The frontmatter holds the address as a quoted YAML string, which is never Markdown.
    const note = renderLesson(s).replace(/^---\n[\s\S]*?\n---\n/, '');
    for (const md of [note, courseMarkdown([s], 'Course')]) {
      assert.doesNotMatch(md, /!\[x\]\(https:\/\/tracker/, url);
      // Every link to the lesson is one link: its target holds no parenthesis or space.
      const targets = [...md.matchAll(/\]\((https:\/\/www\.(?:youtube|udemy)[^)]*)\)/g)];
      assert.ok(targets.length > 0, url);
      for (const [, target] of targets) {
        assert.match(target, /tracker\.example/, target);
        assert.doesNotMatch(target, /[()\s<>]/, target);
      }
    }
  }
  // An ordinary address is written as it was.
  assert.match(
    renderLesson(fixture()),
    /\]\(https:\/\/www\.youtube\.com\/watch\?v=abc&list=course&t=15s\)/
  );
});
test('markdownUrl encodes what ends a Markdown link, and every link Lectrail writes uses it', async () => {
  assert.equal(
    markdownUrl('https://a.example/x#p)![i](https://t.example/b.png)( <s>\t'),
    'https://a.example/x#p%29![i]%28https://t.example/b.png%29%28%20%3Cs%3E%09'
  );
  const plain = 'https://www.udemy.com/course/c/learn/lecture/1#overview?lt=90';
  assert.equal(markdownUrl(plain), plain);
  // My notes: the timestamp stamp and a tutor answer's citations.
  const read = name => readFile(new URL(`../../extension/${name}`, import.meta.url), 'utf8');
  assert.match(await read('ui/workbench.js'), /\]\(\$\{markdownUrl\(playerLink\(session\.url/);
  assert.match(
    await read('ui/hub.js'),
    /\]\(\$\{markdownUrl\(sourceLink\(c, c\.seconds, c\.page\)\)\}\)/
  );
});
test('the note opens with its summary, and the coverage notices are frontmatter fields', () => {
  // Two captions sent, one cited: coverage is the measured share, equal to the study window's.
  const s = {
    ...fixture(),
    platform: 'udemy',
    url: 'https://www.udemy.com/course/c/learn/lecture/1',
    cues: [
      { id: 'c1', start: 10, end: 25, text: 'One.' },
      { id: 'c2', start: 25, end: 45, text: 'Two.' }
    ],
    processedCueIds: ['c1', 'c2']
  };
  s.result.sections[0].evidenceIds = ['c1'];
  const percent = noteCoverage(s).percent;
  assert.ok(percent > 0 && percent < 100);
  const md = renderLesson(s);
  const [front, body] = md.split(/^---\n\n/m);
  assert.match(front, new RegExp(`^coverage: ${percent}$`, 'm'));
  assert.match(front, /^seek_needs_lectrail: true$/m);
  assert.match(
    body,
    /^# Lesson\n\n## Summary\n\nSummary\n\n## Key ideas\n\n### .+ \[\\\[[\d:]+\\\]\]\(/
  );
  assert.doesNotMatch(md, /^> /m);
  // YouTube seeks by itself: no seek field; nothing sent yet: no figure.
  const y = renderLesson(fixture());
  assert.doesNotMatch(y, /seek_needs_lectrail/);
  assert.match(y, /^coverage: null$/m);
});
test('notes off is the default and retired note modes migrate without enabling audio', () => {
  assert.equal(DEFAULTS.noteMode, 'off');
  assert.equal(settingsFrom({ generation: 'manual', audio: true }).noteMode, 'off');
  assert.equal(settingsFrom({ generation: 'manual', audio: true }).audio, false);
  assert.equal(settingsFrom({ generation: 'bridge', audio: true }).audio, true);
});
test('Markdown course export retains caption evidence without broken local image references', () => {
  const md = courseMarkdown([fixture()], 'Course');
  assert.match(md, /A precise explanation/);
  assert.match(md, /Important diagram/);
  assert.doesNotMatch(md, /Attachments\/|!\[\[/);
});

class Directory {
  constructor(name = 'vault', files = new Map(), path = '') {
    this.name = name;
    this.files = files;
    this.path = path;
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
        write: async data => {
          files.set(path, data);
        },
        close: async () => {},
        abort: async () => {}
      })
    };
  }
}
test('vault writes course, lesson, captions and actual image assets under the selected root', async () => {
  const vault = new Directory(),
    s = fixture();
  await saveToVault(vault, DEFAULTS, s, [s]);
  const paths = [...vault.files.keys()].sort();
  // The vault's layout: the note in its section's folder, the image and the transcript in the
  // course's _attachments, the course's _Course.md and the section's Gemini Notebook source.
  assert.deepEqual(paths, [
    'Courses/Unsorted/Course/01 Lectures/01 Lesson.md',
    'Courses/Unsorted/Course/_Course.md',
    'Courses/Unsorted/Course/_attachments/01 Lectures - 01 Lesson.vtt',
    'Courses/Unsorted/Course/_attachments/frame-a.jpg',
    'Courses/Unsorted/Course/_notebook/01 Lectures.md'
  ]);
  const index = vault.files.get('Courses/Unsorted/Course/_Course.md');
  assert.match(index, /\(01%20Lectures\/01%20Lesson\.md\)/);
});
test('vault save preserves an externally edited lesson note', async () => {
  const vault = new Directory(),
    s = fixture();
  const originalPath = await saveToVault(vault, DEFAULTS, s, [s]);
  vault.files.set(originalPath, 'My edits');
  const newPath = await saveToVault(vault, DEFAULTS, s, [s]);
  assert.notEqual(originalPath, newPath);
  assert.equal(vault.files.get(originalPath), 'My edits');
  assert.match(vault.files.get(newPath), /Summary/);
});

test('vault imports edits confined to the personal area and preserves simultaneous conflicts', async () => {
  const vault = new Directory(),
    s = fixture();
  s.personalNotes = 'Original thoughts';
  const path = await saveToVault(vault, DEFAULTS, s, [s]);
  vault.files.set(
    path,
    vault.files.get(path).replace('Original thoughts', 'Thoughts from Obsidian')
  );
  assert.equal(await saveToVault(vault, DEFAULTS, s, [s]), path);
  assert.equal(s.personalNotes, 'Thoughts from Obsidian');
  vault.files.set(
    path,
    vault.files.get(path).replace('Thoughts from Obsidian', 'A second Obsidian edit')
  );
  s.personalNotes = 'A concurrent browser edit';
  const conflict = await saveToVault(vault, DEFAULTS, s, [s]);
  assert.match(conflict, /conflict/);
  assert.match(vault.files.get(path), /A second Obsidian edit/);
  assert.match(vault.files.get(conflict), /A concurrent browser edit/);
});
test('course index excludes notes never saved in this vault and root', async () => {
  const vault = new Directory(),
    s = fixture();
  const unsaved = { ...fixture(), id: 'unsaved', lesson: 'Unsaved lesson' };
  const elsewhere = {
    ...fixture(),
    id: 'elsewhere',
    lesson: 'Other vault lesson',
    savedNoteName: 'elsewhere.md',
    savedRoot: 'Courses/Unsorted/Course',
    savedPath: 'Courses/Unsorted/Course/01 Lectures/elsewhere.md',
    savedVaultId: 'other-vault'
  };
  await saveToVault(vault, DEFAULTS, s, [unsaved, elsewhere], 'this-vault');
  const index = vault.files.get('Courses/Unsorted/Course/_Course.md');
  assert.doesNotMatch(index, /Unsaved lesson|Other vault lesson/);
  assert.match(index, /01%20Lectures\/01%20Lesson\.md/);
});
test('image export escapes lesson text and embeds actual image bytes', async () => {
  globalThis.FileReader = class {
    readAsDataURL(blob) {
      blob.arrayBuffer().then(b => {
        this.result = 'data:image/jpeg;base64,' + Buffer.from(b).toString('base64');
        this.onload();
      });
    }
  };
  const s = fixture();
  s.lesson = '<script>alert(1)</script>';
  const html = await courseHtml([s], 'Course');
  assert.doesNotMatch(html, /<script>/);
  assert.match(html, /data:image\/jpeg;base64,/);
  assert.match(html, /A precise explanation/);
});
test('the HTML export shows a note’s marks in every part, not their asterisks', async () => {
  const s = fixture();
  s.result.sections[0].heading = 'The *base* wait';
  s.result.sections[0].body = 'It is *not* fixed.';
  s.result.terms = [{ term: '*Backoff*', definition: 'A *growing* wait: `a * b`.' }];
  s.result.questions = ['Why is it *never* zero?', 'What do *args do?'];
  s.result.uncertainties = ['The *limit* was not said.'];
  const html = await courseHtml([s], 'Course');
  for (const shown of [
    'The <em>base</em> wait</h2>',
    '<p>It is <em>not</em> fixed.</p>',
    '<strong><em>Backoff</em>:</strong> A <em>growing</em> wait: <code>a * b</code>.</li>',
    'Why is it <em>never</em> zero?\nWhat do *args do?',
    'The <em>limit</em> was not said.'
  ])
    assert.ok(html.includes(shown), shown);
});

test('reopened root timestamps replace the old marker on Udemy and Coursera', () => {
  for (const domain of ['coursera.org/learn/a/lecture/b', 'udemy.com/course/a/learn/lecture/42']) {
    for (const marker of ['lt', 'hn-t'])
      for (const hash of ['#M=9', '#/lecture/42?M=9', '#/lecture/42?x=1&M=9', '#overview?M=0']) {
        const result = playerLink('https://' + domain + hash.replace('M', marker), 80);
        assert.equal(new URL(result).hash.match(/(?:#|[?&])lt=(\d+)/)[1], '80');
        assert.equal((result.match(/(?:^|[#?&])lt=/g) || []).length, 1);
        assert.doesNotMatch(result, /hn-t=/, 'the old marker is replaced, not kept');
      }
  }
  // Only a whole `lt` parameter is a marker: `salt=3` is the page's own.
  assert.equal(
    new URL(playerLink('https://coursera.org/learn/a/lecture/b#salt=3', 5)).hash,
    '#salt=3&lt=5'
  );
});
test('live screenshots keep successive settled slides with no timed cooldown', () => {
  const tracker = new VisualTracker(),
    a = Array(1000).fill(40),
    b = Array(1000).fill(190),
    c = Array(1000).fill(80);
  assert.equal(tracker.observe(a), true);
  tracker.keep(a);
  assert.equal(tracker.observe(b), false, 'wait for the moving transition to settle');
  assert.equal(tracker.observe(b), true);
  tracker.keep(b);
  assert.equal(tracker.observe(c), false);
  assert.equal(tracker.observe(c), true);
  tracker.keep(c);
  assert.equal(tracker.observe(c), false, 'no repeated capture of the same slide');
  const cursor = c.slice();
  cursor[4] = 255;
  assert.equal(tracker.observe(cursor), false, 'ignore tiny cursor changes');
  assert.equal(tracker.observe(cursor, true), true, 'manual capture is immediate');
});
test('saving unchanged content is idempotent despite checkpoint timestamps', async () => {
  const vault = new Directory(),
    s = fixture();
  s.noteUpdated = s.updated;
  const first = await saveToVault(vault, DEFAULTS, s, [s]);
  s.updated = 'later checkpoint';
  const second = await saveToVault(vault, DEFAULTS, s, [s]);
  assert.equal(first, second);
  assert.deepEqual(
    [...vault.files.keys()].filter(
      p => p.endsWith('.md') && !p.endsWith('/_Course.md') && !p.includes('/_notebook/')
    ),
    [first]
  );
  s.result.summary = 'A revised summary';
  s.noteUpdated = 'new note revision';
  assert.equal(await saveToVault(vault, DEFAULTS, s, [s]), first);
  assert.match(vault.files.get(first), /revised summary/);
});
test('custom path patterns keep metadata inside path components and retain long-course IDs', () => {
  const s = {
    ...fixture(),
    course: 'Long course '.repeat(15),
    courseId: 'unique-course',
    module: '../Module'
  };
  const path = patternPath('{platform}/{course}--{courseId}/{module}', s);
  assert.match(path, /unique-course/);
  assert.ok(!path.split('/').includes('..'));
  assert.equal(path.split('/').length, 3);
  assert.throws(() => patternPath('{unknown}', s));
});
test('coverage merges overlapping evidence instead of double counting', () => {
  const s = {
    duration: 100,
    cues: [
      { start: 0, end: 20 },
      { start: 10, end: 30 },
      { start: 50, end: 60 }
    ]
  };
  assert.deepEqual(coverageOf(s), { seconds: 40, percent: 40, events: [] });
});
test('course export consolidates repeated lessons and identifies missing outline entries', () => {
  const a = fixture(),
    repeat = { ...fixture(), id: 'repeat', updated: '2026-11-18' };
  repeat.result.sessionId = repeat.id;
  const report = courseReport(
    [a, repeat],
    [
      { title: 'Captured', url: a.url },
      { title: 'Missing', url: 'https://youtube.com/watch?v=missing', order: 2 }
    ]
  );
  assert.equal(report.lessons, 1);
  assert.equal(report.missing[0].title, 'Missing');
  assert.equal((courseMarkdown([a, repeat], 'Course').match(/# Lesson 1:/g) || []).length, 1);
  const other = { ...fixture(), lessonId: 'other' };
  assert.equal(splitCourse([a, other], 1).length, 2);
});
function grounded() {
  const s = fixture();
  s.cues[0].id = 'cue-1';
  s.result.sections[0] = { ...s.result.sections[0], id: 'section-1', evidenceIds: ['cue-1'] };
  s.result.screenshots[0].sectionId = 'section-1';
  return s;
}
test('automatic requests include actual images, strict schema, and bounded unprocessed evidence', () => {
  const s = grounded();
  s.result = null;
  assignHandles(s);
  const input = inferenceInput(s, DEFAULTS, [
    { id: 'frame-a', seconds: 20, dataUrl: 'data:image/jpeg;base64,eA==' }
  ]);
  const prompt = notePrompt(input);
  const request = openaiRequest({
    model: 'configured-model',
    prompt,
    schema: prompt.schema,
    schemaName: prompt.schemaName,
    maxTokens: NOTE_MAX_TOKENS
  });
  assert.equal(request.store, false);
  assert.equal(request.text.format.strict, true);
  assert.equal(request.input[0].content[2].type, 'input_image');
  assert.equal(request.model, 'configured-model');
  // The model answers in the short ids it was shown; Lectrail maps them back.
  const answer = {
    sections: [
      { action: 'new', id: 'n1', heading: 'Concept', body: 'Explanation', evidenceIds: ['c1'] }
    ],
    screenshots: [{ id: 'f1', caption: 'Important diagram', sectionId: 'n1' }],
    skipped: [],
    summary: 'Summary',
    questions: [],
    uncertainties: []
  };
  const delta = validateGenerated(answer, input, s);
  assert.deepEqual(delta.sections[0].evidenceIds, ['cue-1']);
  assert.equal(delta.sections[0].seconds, 10, 'the start of its earliest cited cue');
  assert.deepEqual(delta.screenshots, [
    { id: 'frame-a', caption: 'Important diagram', sectionId: 's1' }
  ]);
  assert.throws(() =>
    validateGenerated(
      { ...answer, sections: [{ ...answer.sections[0], evidenceIds: ['invented'] }] },
      input,
      s
    )
  );
});
test('a correction of an earlier section replaces its body and keeps the other sections', () => {
  const s = grounded(),
    earlier = {
      id: 'earlier',
      seconds: 1,
      heading: 'Earlier',
      body: 'Keep me',
      evidenceIds: ['old-cue']
    };
  const previous = { ...s.result, sections: [earlier, ...s.result.sections] };
  const delta = {
    ...s.result,
    sections: [{ ...s.result.sections[0], body: 'Explanation, corrected' }]
  };
  const merged = mergeGenerated(previous, delta);
  assert.equal(merged.sections.length, 2);
  assert.equal(merged.sections[0].id, 'earlier');
  assert.equal(merged.sections[1].body, 'Explanation, corrected');
  // A "correction" that replaces the content with other words is refused: the original stays,
  // and what is new in it is appended.
  const other = { ...s.result, sections: [{ ...s.result.sections[0], body: 'Something else' }] };
  assert.equal(mergeGenerated(previous, other).sections[1].body, 'Explanation\n\nSomething else');
});
test('a section drawn only from screenshots is labelled in the note, not in Needs verification', () => {
  const s = grounded();
  s.result.uncertainties = [];
  s.result.sections.push({
    id: 'visual',
    seconds: 20,
    heading: 'Architecture diagram',
    body: 'Three boxes joined by arrows.',
    evidenceIds: ['frame-a']
  });
  const md = renderLesson(s);
  assert.equal((md.match(/_From the screen only; no narration\._/g) || []).length, 1);
  assert.ok(md.indexOf('From the screen only') > md.indexOf('Architecture diagram'));
  assert.doesNotMatch(md, /## Needs verification/);
});
test('inline screenshots are placed under their associated section', () => {
  const s = grounded();
  s.result.sections.push({
    id: 'second',
    seconds: 21,
    heading: 'Next section',
    body: 'Later explanation',
    evidenceIds: ['cue-1']
  });
  const md = renderLesson(s);
  assert.ok(md.indexOf('Important diagram') < md.indexOf('Next section'));
  // An image goes to the section whose time span holds its moment: with the next
  // section starting at its 20 s, it is that section's.
  s.result.sections[1].seconds = 20;
  const moved = renderLesson(s);
  assert.ok(moved.indexOf('Important diagram') > moved.indexOf('Next section'));
});
test('caption imports preserve existing cited IDs and add only new evidence', () => {
  const s = grounded(),
    previous = structuredClone(s.cues);
  const merged = mergeCaptions(s.cues, [
    {
      id: 'new-id',
      start: 10,
      end: 25,
      text: 'A precise explanation.',
      source: 'imported transcript'
    },
    { id: 'later', start: 40, end: 50, text: 'A new concept.', source: 'imported transcript' }
  ]);
  assert.equal(merged.length, 2);
  assert.equal(merged[0].id, 'cue-1');
  assert.deepEqual(s.cues, previous);
  assert.doesNotThrow(() => validateResult(s.result, { ...s, cues: merged }));
});
// Editing one part at a time (study.js editSection), as the engine runs it on the live lesson.
const edit = (s, request, now = 1000) => Object.assign(s, editSection(s, request, now));
test('a section open for editing is locked: drafts treat it as edited until it is saved', () => {
  const s = grounded(),
    before = { heading: s.result.sections[0].heading, body: s.result.sections[0].body };
  edit(s, { op: 'lock', token: 'a', sectionId: 'section-1' });
  assert.deepEqual(s.editLock, { sectionId: 'section-1', token: 'a', at: 1000 });
  assert.deepEqual(aiView(s, 2000).userEditedSectionIds, ['section-1'], 'drafts see it edited');
  assert.equal(s.userEditedSectionIds, undefined, 'the lesson itself is not marked edited');
  assert.deepEqual(editablePart(s, { sectionId: 'section-1' }), { ...before, index: 0 });
  // Notes that arrive meanwhile change other parts of the lesson; the save checks only this one.
  s.result.summary = 'A newer AI summary';
  s.result.sections.push({ ...s.result.sections[0], id: 'later', heading: 'Later' });
  edit(s, {
    op: 'save',
    token: 'a',
    sectionId: 'section-1',
    before,
    heading: 'Corrected concept',
    body: 'Corrected explanation'
  });
  assert.equal(s.result.sections[0].heading, 'Corrected concept');
  assert.equal(s.result.sections[0].body, 'Corrected explanation');
  assert.deepEqual(s.result.sections[0].evidenceIds, ['cue-1'], 'sources stay');
  assert.equal(s.result.sections[0].seconds, 15, 'the timestamp stays');
  assert.equal(s.result.summary, 'A newer AI summary');
  assert.equal(s.result.sections.length, 2);
  assert.deepEqual(s.userEditedSectionIds, ['section-1']);
  assert.equal(s.userEditedSummary, undefined);
  assert.equal(s.editLock, null, 'a save releases the lock');
  assert.equal(aiView(s), s);
});
test('the summary is edited the same way, and an unchanged save or a cancel just unlocks', () => {
  const s = grounded(),
    summary = s.result.summary;
  edit(s, { op: 'lock', token: 'a', summary: true });
  assert.equal(aiView(s, 1000).userEditedSummary, true);
  edit(s, { op: 'save', token: 'a', summary: true, before: { body: summary }, body: summary });
  assert.equal(s.editLock, null);
  assert.equal(s.userEditedSummary, undefined, 'nothing changed, nothing protected');
  edit(s, { op: 'lock', token: 'b', summary: true });
  edit(s, { op: 'save', token: 'b', summary: true, before: { body: summary }, body: 'Mine.' });
  assert.equal(s.result.summary, 'Mine.');
  assert.equal(s.userEditedSummary, true);
  edit(s, { op: 'lock', token: 'c', sectionId: 'section-1' });
  edit(s, { op: 'cancel', token: 'other' });
  assert.equal(s.editLock.token, 'c', 'a cancel releases only its own lock');
  edit(s, { op: 'cancel', token: 'c' });
  assert.equal(s.editLock, null);
  assert.equal(s.userEditedSectionIds, undefined);
});
test('one editor at a time; a lock left open lapses; a changed section is never overwritten', () => {
  const s = grounded(),
    target = { sectionId: 'section-1' },
    before = { heading: s.result.sections[0].heading, body: s.result.sections[0].body };
  edit(s, { op: 'lock', token: 'window', ...target });
  assert.throws(
    () => edit(s, { op: 'lock', token: 'panel', ...target }, 2000),
    /is open for editing in another Lectrail window/
  );
  assert.throws(
    () => edit(s, { op: 'lock', token: 'panel', summary: true }, 2000),
    /another Lectrail window/,
    'one part per lesson'
  );
  // The window renews its lock while its editor is open.
  edit(s, { op: 'lock', token: 'window', ...target, before }, 1000 + LOCK_RULES.renewMs);
  assert.equal(s.editLock.at, 1000 + LOCK_RULES.renewMs);
  // The window closed mid-edit: once the lock is stale the panel may take the section.
  const lapsed = 1000 + LOCK_RULES.renewMs + LOCK_RULES.staleMs;
  assert.equal(liveLock(s, lapsed - 1)?.token, 'window');
  assert.equal(liveLock(s, lapsed), null);
  assert.equal(aiView(s, lapsed), s, 'a stale lock protects nothing');
  edit(s, { op: 'lock', token: 'panel', ...target }, lapsed);
  assert.throws(
    () =>
      edit(
        s,
        { op: 'save', token: 'window', ...target, before, heading: 'Mine', body: 'Mine' },
        lapsed
      ),
    /another Lectrail window/,
    'the old editor cannot save over the new one'
  );
  // The section changed while it was not locked: the save is refused and nothing is written.
  s.result.sections[0].body += '\n- A point added while the lock had lapsed.';
  const kept = structuredClone(s.result);
  assert.throws(
    () =>
      edit(
        s,
        { op: 'save', token: 'panel', ...target, before, heading: 'Mine', body: 'Mine' },
        lapsed
      ),
    /changed after you opened it, so your text was not saved/
  );
  assert.deepEqual(s.result, kept);
  assert.throws(
    () =>
      edit(s, { op: 'save', token: 'panel', sectionId: 'gone', before, heading: 'x', body: 'y' }),
    /no longer in the notes/
  );
  assert.throws(
    () =>
      edit(
        s,
        {
          op: 'save',
          token: 'panel',
          ...target,
          before: kept.sections[0],
          heading: ' ',
          body: 'y'
        },
        lapsed
      ),
    /needs a heading and an explanation/
  );
});
test('automatic updates retain learner corrections even when the model renames a section', () => {
  const s = grounded(),
    previous = structuredClone(s.result);
  previous.sections[0].body = 'My carefully checked code';
  const delta = structuredClone(s.result);
  delta.sections[0].id = 'renamed';
  delta.sections[0].body = 'Model rewrite';
  const result = mergeGenerated(previous, delta, {
    userEditedSectionIds: ['section-1'],
    userEditedSummary: true
  });
  assert.equal(result.sections.length, 1);
  assert.equal(result.sections[0].body, 'My carefully checked code');
  assert.equal(result.summary, previous.summary);
});
test('manual-only notes can be saved to a vault and exported without AI', async () => {
  const s = fixture();
  s.result = null;
  s.cues = [];
  s.personalNotes = 'A note I wrote myself.';
  assert.match(renderLesson(s), /A note I wrote myself/);
  assert.match(courseMarkdown([s], 'Course'), /A note I wrote myself/);
  assert.equal(courseReport([s]).lessons, 1);
  assert.match(await courseHtml([s], 'Course'), /A note I wrote myself/);
  const vault = new Directory();
  const path = await saveToVault(vault, DEFAULTS, s, [s]);
  assert.match(vault.files.get(path), /A note I wrote myself/);
});
test('library search handles accents and groups same-named courses by source identity', () => {
  const items = [
    {
      id: '1',
      course: 'Café',
      courseId: 'a',
      platform: 'youtube',
      lesson: 'Gradient descent',
      order: 2
    },
    {
      id: '2',
      course: 'Café',
      courseId: 'a',
      platform: 'youtube',
      lesson: 'Introduction',
      order: 1
    },
    {
      id: '3',
      course: 'Café',
      courseId: 'b',
      platform: 'coursera',
      lesson: 'Gradient descent',
      order: 1
    }
  ];
  assert.equal(libraryGroups(items).length, 2);
  assert.equal(libraryGroups(items, 'cafe gradient').length, 2);
  assert.equal(libraryGroups(items, 'youtube cafe')[0].lessons[0].id, '2');
  assert.equal(libraryGroups(items, 'unknown').length, 0);
});
test('revised live captions are queued again without duplicating their identity', () => {
  const cue = { id: 'live', start: 0, end: 2, text: 'A gradient', source: 'captions' };
  const s = {
    cues: [cue],
    processedCueIds: ['live'],
    processedCueVersions: { live: cueVersion(cue) }
  };
  assert.equal(pendingCues(s).length, 0);
  addCue(s.cues, { ...cue, end: 3, text: 'A gradient points uphill.' });
  assert.equal(s.cues.length, 1);
  assert.equal(pendingCues(s).length, 1);
  s.processedCueVersions.live = cueVersion(s.cues[0]);
  assert.equal(pendingCues(s).length, 0);
});
test('old timing preferences are removed during migration', () => {
  const s = settingsFrom({ interval: 120, cooldown: 600, generationInterval: 900, threshold: 90 });
  for (const key of ['interval', 'cooldown', 'generationInterval', 'threshold'])
    assert.equal(key in s, false);
});
test('note Markdown links reject script and local-file URLs', () => {
  assert.equal(safeHref('javascript:alert(1)'), null);
  assert.equal(safeHref('data:text/html,hello'), null);
  assert.equal(safeHref('file:///private/file'), null);
  assert.equal(
    safeHref('https://youtube.com/watch?v=a&t=15s'),
    'https://youtube.com/watch?v=a&t=15s'
  );
});
function evidenced() {
  const s = fixture();
  s.cues[0].id = 'cue-a';
  s.result.sections[0].evidenceIds = ['cue-a'];
  s.result.sections[0].id = 'sec-a';
  return s;
}
test('Evidence lines are written only when the evidenceLines setting is on', () => {
  const s = evidenced();
  assert.doesNotMatch(renderLesson(s), /Evidence:/);
  assert.doesNotMatch(renderLesson(s, DEFAULTS), /Evidence:/);
  assert.doesNotMatch(renderLesson(s, settingsFrom({ evidenceLines: false })), /Evidence:/);
  assert.match(renderLesson(s, settingsFrom({ evidenceLines: true })), /\nEvidence: cue-a\n/);
  assert.doesNotMatch(courseMarkdown([s], 'Course'), /\nEvidence:/);
  assert.match(
    courseMarkdown([s], 'Course', [], settingsFrom({ evidenceLines: true })),
    /\nEvidence: cue-a\n/
  );
});
test('vault saving writes the transcript only when saveTranscripts is on', async () => {
  const on = new Directory(),
    off = new Directory(),
    s = evidenced();
  await saveToVault(on, settingsFrom({ saveTranscripts: true }), s, [s]);
  await saveToVault(off, settingsFrom({ saveTranscripts: false }), s, [s]);
  assert.ok([...on.files.keys()].some(p => /\/_attachments\/[^/]*\.vtt$/.test(p)));
  assert.equal(
    [...off.files.keys()].some(p => p.endsWith('.vtt')),
    false
  );
  assert.equal(off.files.size, on.files.size - 1);
  // Evidence lines follow the same settings object.
  const withEvidence = new Directory();
  await saveToVault(withEvidence, settingsFrom({ evidenceLines: true }), s, [s]);
  assert.ok(
    [...withEvidence.files.entries()].some(
      ([p, v]) => p.endsWith('/01 Lesson.md') && /Evidence:/.test(v)
    )
  );
  assert.ok(
    [...on.files.entries()].every(([p, v]) => !p.endsWith('/01 Lesson.md') || !/Evidence:/.test(v))
  );
});

test('real-time drafts start after enough new speech, not on each screenshot, and not back to back', () => {
  const cue = (id, start, end) => ({ id, start, end, text: 'Speech ' + id });
  const s = {
    cues: [cue('a', 0, 10), cue('b', 10, 30)],
    frames: [],
    processedCueIds: [],
    lastCueAt: 30000
  };
  assert.equal(draftDue(s, 45), false, '30 s of new speech is not enough');
  s.cues.push(cue('c', 30, 46));
  assert.equal(draftDue(s, 45), true, '46 s of new speech starts a draft');
  assert.equal(draftDue(s, 60), false, 'The trigger follows realtimeSeconds');
  // Processed speech does not count again.
  s.processedCueIds = ['a', 'b', 'c'];
  s.processedCueVersions = Object.fromEntries(s.cues.map(c => [c.id, cueVersion(c)]));
  assert.equal(draftDue(s, 45), false);
  s.cues.push(cue('d', 46, 50));
  s.lastCueAt = 50000;
  assert.equal(draftDue(s, 45, { now: 50000 }), false);
  assert.equal(draftDue(s, 45, { flush: true }), true, 'The end of the lesson drafts what is left');
  s.processedCueIds.push('d');
  s.processedCueVersions.d = cueVersion(s.cues[3]);
  s.frames.push({ id: 'f1', seconds: 49, excluded: true });
  assert.equal(draftDue(s, 45, { flush: true }), false, 'Nothing new to draft');
  // A new screenshot waits for speech; after 20 quiet seconds it starts a draft of its own.
  s.frames.push({ id: 'f2', seconds: 50, capturedAt: 50000 });
  assert.equal(draftDue(s, 45, { now: 51000 }), false);
  assert.equal(draftDue(s, 45, { now: 70000 }), true);
  s.processedFrameIds = ['f2'];
  assert.equal(draftDue(s, 45, { now: 70000 }), false);
});

test('a flush or force asked for while a chunk runs is remembered and drafts the short trailing text', () => {
  const cue = (id, start, end) => ({ id, start, end, text: 'Speech ' + id });
  const done = cue('a', 0, 50),
    tail = cue('b', 50, 55);
  const lesson = () => ({
    cues: [done, tail],
    frames: [],
    processedCueIds: ['a'],
    processedCueVersions: { a: cueVersion(done) }
  });
  const running = [
    { id: 'chunk', kind: 'generate', state: 'running', payload: { input: { cues: [done] } } }
  ];
  for (const request of [{ flush: true }, { force: true }]) {
    const s = lesson();
    // Pause, tab close or a lesson change while the last draft runs: nothing can start yet.
    let plan = draftPlan(s, running, 45, request);
    assert.equal(plan.due, false);
    assert.equal(plan.flushPending, true, 'Remembered on the lesson');
    s.flushPending = plan.flushPending;
    // A plain trigger meanwhile keeps it.
    assert.equal(draftPlan(s, running, 45).flushPending, true);
    // The apply path asks again without flush. Before, 5 s of speech never reached 45 s.
    assert.equal(draftDue(s, 45), false);
    plan = draftPlan(s, [], 45);
    assert.equal(plan.due, true, 'The trailing text is drafted');
    assert.equal(plan.flush, true);
    assert.equal(plan.flushPending, false, 'And the request is used up');
  }
  // A chunk that failed on its own does not hold the flush back.
  const s = { ...lesson(), flushPending: true };
  const failed = [{ ...running[0], state: 'blocked', chunkFailed: true }];
  assert.equal(draftPlan(s, failed, 45).due, true);
  // Nothing new left: the flush is used up without a draft.
  const empty = { ...lesson(), cues: [done], flushPending: true };
  assert.deepEqual(
    [draftPlan(empty, [], 45).due, draftPlan(empty, [], 45).flushPending],
    [false, false]
  );
  // Without a remembered flush, a plain trigger behaves as before.
  assert.equal(draftPlan(lesson(), [], 45).due, false);
  assert.equal(draftPlan(lesson(), [], 45, { force: true }).due, true);
});

test('a frame whose image is missing is skipped and stops triggering drafts', () => {
  const said = { id: 'a', start: 0, end: 10, text: 'Speech' };
  const s = {
    cues: [said],
    frames: [
      { id: 'gone', seconds: 4 },
      { id: 'hidden', seconds: 6, excluded: true }
    ],
    processedCueIds: ['a'],
    processedCueVersions: { a: cueVersion(said) }
  };
  // Its image can never be sent, so a draft never marks it processed: once the lecture is quiet
  // the trigger kept firing.
  s.lastCueAt = 10000;
  assert.equal(draftDue(s, 45, { now: 40000 }), true);
  assert.deepEqual(
    draftFrames(s).map(f => f.id),
    ['gone']
  );
  s.processedFrameIds = skipFrames(s, ['gone']);
  assert.deepEqual(s.processedFrameIds, ['gone']);
  assert.equal(draftDue(s, 45), false, 'Skipped: no more drafts for it');
  assert.equal(draftDue(s, 45, { flush: true }), false);
  assert.deepEqual(draftFrames(s), []);
  assert.deepEqual(skipFrames(s, ['gone', 'x']), ['gone', 'x'], 'No duplicates');
  // A forced draft of a lesson without captions resends its latest included frames.
  assert.deepEqual(
    draftFrames({ cues: [], frames: s.frames, processedFrameIds: ['gone'] }, true).map(f => f.id),
    ['gone']
  );
});

test('a lesson saved under an address with a time in it is still the same lesson', () => {
  const now = lessonIdentity('https://academy.test/watch?lesson=7&t=300'),
    saved = 'web:https://academy.test/watch?lesson=7&t=90&utm_source=mail';
  assert.equal(sameIdentity(saved, now), true);
  assert.equal(sameIdentity(now, now), true);
  assert.equal(sameIdentity('web:https://academy.test/watch?lesson=8&t=90', now), false);
  assert.equal(sameIdentity('youtube:a', 'youtube:a'), true);
  assert.equal(sameIdentity('youtube:a', 'youtube:b'), false);
  assert.equal(sameIdentity(undefined, undefined), false);
  assert.equal(sameIdentity(undefined, now), false);
});

test('a new address with the recorded video still on the page is told from the next video', () => {
  const lesson = { duration: 364 },
    last = { seconds: 100, wall: 1000 },
    shows = (page, at = last) => sameVideo(lesson, at, { duration: 364, rate: 1, ...page }, 2000);
  assert.equal(shows({ seconds: 101 }), true, 'it plays on');
  assert.equal(shows({ seconds: 100 }), true, 'it stands still');
  assert.equal(shows({ seconds: 102, rate: 2 }), true);
  assert.equal(shows({ seconds: 0 }), false, 'the next lecture starts at its beginning');
  assert.equal(shows({ seconds: 300 }), false, 'the next lecture goes on where it was left');
  assert.equal(shows({ seconds: 101, duration: 240 }), false);
  assert.equal(shows({ seconds: 101, duration: null }), false, 'a length not known tells nothing');
  assert.equal(shows({ seconds: 101 }, null), false);
  assert.equal(sameVideo({ duration: null }, last, { duration: 364, seconds: 101 }, 2000), false);
});

test('a course is called by its id only until the page shows its name', () => {
  const page = { courseId: 'ai-basics', course: 'AI Basics' };
  assert.equal(courseTitle('ai-basics', page), 'AI Basics');
  assert.equal(courseTitle('', page), 'AI Basics');
  assert.equal(courseTitle('My own name', page), 'My own name');
  assert.equal(courseTitle('ai-basics', { ...page, course: 'ai-basics' }), 'ai-basics');
  assert.equal(courseTitle('ai-basics', { ...page, course: '' }), 'ai-basics');
});

test('two lessons a site numbers with t are told apart by the length of their videos', () => {
  const at = query => 'https://numbers.test/watch' + query,
    lesson = {
      platform: 'web',
      url: at('?t=1'),
      identity: newIdentity(at('?t=1')),
      duration: 300
    },
    shows = (query, duration) => sameLesson(lesson, { url: at(query), duration });
  assert.equal(lesson.identity, 'web:' + at('?t=1'));
  assert.equal(shows('?t=1', 300), true);
  assert.equal(shows('?t=2', 480), false);
  assert.equal(shows('', 480), false, 'the first lesson of such a site may have no number');
  // A moment of the same video, or a length that isn't known yet.
  assert.equal(shows('?t=95', 300.6), true);
  assert.equal(shows('?t=1m35s', 300), true);
  assert.equal(shows('?t=2', null), true);
  assert.equal(sameLesson({ ...lesson, duration: null }, { url: at('?t=2'), duration: 480 }), true);
  // The same address with another length: an ad, or a new cut of the video.
  assert.equal(shows('?t=1', 15), true);
  assert.equal(sameLesson(null, { url: at('?t=1') }), false);
  assert.deepEqual(
    ['?t=1', '?t=2', '', '?t=90s'].map(query => numberMoved(lesson, { url: at(query) })),
    [false, true, true, true]
  );
  // The course platforms' own addresses never look at t.
  const video = {
    platform: 'youtube',
    url: 'https://www.youtube.com/watch?v=a&t=1',
    identity: 'youtube:a',
    duration: 300
  };
  assert.equal(
    sameLesson(video, { url: 'https://www.youtube.com/watch?v=a&t=2', duration: 480 }),
    true
  );
  // What a new lesson is saved under: its number stays, a written time and campaign tags don't.
  for (const [query, kept] of [
    ['?id=7&t=2&utm_source=mail', '?id=7&t=2'],
    ['?t=2', '?t=2'],
    ['?t=90s', ''],
    ['?id=7', '?id=7']
  ])
    assert.equal(newIdentity(at(query)), 'web:' + at(kept), query);
  assert.equal(newIdentity('https://www.youtube.com/watch?v=a&t=2'), 'youtube:a');
});
