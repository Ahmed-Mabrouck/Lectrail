/**
 * @file A saved note's own words follow Note language (extension/notes/note-language.js): the
 * typed language read, every word in every language, the plural forms, a whole Arabic lecture as
 * the vault gets it (note, Gemini Notebook source, flashcard deck, _Course.md), French, the course
 * exports, and a note saved earlier with English headings saved again in another language. English
 * itself is covered by the other tests.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { renderLesson, settingsFrom } from '../../extension/notes/core.js';
import { courseHtml, courseMarkdown, saveToVault } from '../../extension/library/vault.js';
import { effectiveSettings } from '../../extension/library/knowledge.js';
import { sectionMarkdown } from '../../extension/notes/note-reading.js';
import { buildSectionSources, sectionSources } from '../../extension/notebook/notebook-source.js';
import { courseFacts } from '../../extension/library/course-index.js';
import { notebookStates, uploadAction } from '../../extension/notebook/uploads.js';
import {
  ALL_NOTE_TEXTS,
  NOTE_LANGUAGES,
  mainLanguage,
  noteLanguage,
  noteTexts
} from '../../extension/notes/note-language.js';
import { Vault } from '../support/fake-vault.mjs';

const settingsIn = (language, more = {}) =>
  settingsFrom({ language, flashcardDecks: true, ...more });
const COURSE = 'Courses/برمجة/أساسيات بايثون',
  NOTE = `${COURSE}/02 القواميس/01 عد الكلمات.md`,
  DECK = `${COURSE}/_flashcards/02 القواميس.md`,
  SOURCE = `${COURSE}/_notebook/02 القواميس.md`,
  INDEX = `${COURSE}/_Course.md`;
const CODE = 'في `count.py`:\n```python\ncounts = {}\nfor w in words:\n    counts[w] = VALUE\n```';
// An Arabic lecture that uses every part of the note: an image of the AI's, a snip of the
// learner's, code shown twice, a section seen only on screen, one the learner edited, terms,
// questions, a doubt.
function lecture(fields = {}) {
  const id = fields.id || 'count',
    blob = new Blob(['jpeg'], { type: 'image/jpeg' });
  return {
    id,
    course: 'أساسيات بايثون',
    courseId: 'python',
    lesson: 'عد الكلمات',
    lessonId: id,
    platform: 'udemy',
    url: `https://www.udemy.com/course/python/learn/lecture/${id}`,
    subject: 'برمجة',
    learningPath: 'تحليل البيانات',
    module: 'القواميس',
    sectionNumber: 2,
    lectureInSection: 1,
    lectureNumber: 9,
    order: 9,
    duration: 600,
    updated: '2026-12-21T10:00:00.000Z',
    personalNotes: 'أراجع هذا غدًا.',
    cues: [
      { id: 'c1', start: 10, end: 20, text: 'القاموس يربط مفتاحًا بقيمة.' },
      { id: 'c2', start: 60, end: 70, text: 'نعد الكلمات.' }
    ],
    frames: [
      { id: 'f1', seconds: 12, blob },
      { id: 'f2', seconds: 65, reason: 'Region snip', blob },
      { id: 'f3', seconds: 90, blob }
    ],
    userEditedSectionIds: ['b'],
    result: {
      sessionId: id,
      summary: 'يشرح عد الكلمات بقاموس.',
      sections: [
        {
          id: 'a',
          seconds: 10,
          heading: 'القاموس',
          body: `- مفتاح وقيمة.\n\n${CODE.replace('VALUE', '1')}`,
          evidenceIds: ['c1']
        },
        {
          id: 'b',
          seconds: 60,
          heading: 'عد الكلمات',
          body: `- قيمة لكل كلمة.\n\n${CODE.replace('VALUE', 'counts.get(w, 0) + 1')}`,
          evidenceIds: ['c2']
        },
        { id: 'd', seconds: 90, heading: 'النتيجة', body: '- جدول.', evidenceIds: ['f3'] }
      ],
      screenshots: [{ id: 'f1', caption: 'مخطط القاموس', sectionId: 'a' }],
      terms: [{ term: 'القاموس', definition: 'بنية تربط مفتاحًا بقيمة.' }],
      questions: ['كيف نعد الكلمات بقاموس؟'],
      uncertainties: ['هل الترتيب مضمون؟']
    },
    ...fields
  };
}
const save = (vault, settings, s, course = [s], info = {}) =>
  saveToVault(vault, settings, s, course, 'v1', info);
const body = md => md.slice(md.indexOf('\n---\n') + '\n---\n'.length);

test('a typed Note language is read by its name in English, in itself or in Arabic, or its code', () => {
  for (const [code, names] of Object.entries({
    ar: ['Arabic', ' ARABIC ', 'العربية', 'العربيه', 'اللغة العربية', 'ar', 'ar-EG', 'AR_eg'],
    en: ['English', 'en', 'en-US', 'British English', 'الإنجليزية'],
    fr: ['French', 'Français', 'francais', 'fr-CA', 'الفرنسية'],
    es: ['Spanish', 'Español', 'espanol', 'es-419', 'Latin American Spanish'],
    de: ['German', 'Deutsch', 'de-AT'],
    pt: ['Portuguese', 'Português (Brasil)', 'pt-BR', 'Brazilian Portuguese']
  }))
    for (const name of names) assert.equal(noteLanguage(name), code, name);
  assert.equal(noteLanguage('Arabic (Egypt)'), 'ar');
  assert.equal(noteLanguage('ar (Egypt)'), 'ar');
  assert.equal(noteLanguage('Arabic, keep English terms'), 'ar', 'the first language named');
  // Any other language keeps English words around its notes, as before.
  for (const name of ['Japanese', '日本語', 'ja', 'Danish', 'arabica', '', undefined, null])
    assert.equal(noteLanguage(name), 'en', String(name));
  // A document about several lectures takes the language most of them have, the first on a tie.
  assert.equal(mainLanguage(['English', 'Arabic', 'العربية']), 'ar');
  assert.equal(mainLanguage(['French', 'Arabic']), 'fr');
  assert.equal(mainLanguage([]), 'en');
});

test('every language has every word, with the numbers and marks its sentences refer to', () => {
  assert.deepEqual(
    ALL_NOTE_TEXTS.map(x => x.code),
    NOTE_LANGUAGES
  );
  const shape = (value, path = '') =>
    Object.entries(value).flatMap(([key, x]) =>
      key === 'platforms'
        ? []
        : x && typeof x === 'object'
          ? shape(x, `${path}${key}.`)
          : [`${path}${key}: ${typeof x === 'function' ? `function ${x.length}` : typeof x}`]
    );
  const [english] = ALL_NOTE_TEXTS;
  for (const say of ALL_NOTE_TEXTS) {
    // How a count is written differs (a plural table or a template): only names and kinds count.
    const kinds = list => list.map(x => x.replace(/function \d/, 'function')).sort();
    assert.deepEqual(kinds(shape(say)), kinds(shape(english)), say.code);
    for (const n of [0, 1, 2, 3, 11, 100])
      for (const text of [
        say.versions(n),
        say.page(n),
        say.passage(n),
        say.source.inTitle(n),
        say.source.split(n),
        say.index.noted(n, n),
        say.index.drafts(n),
        say.index.more(n),
        say.index.unlisted(n),
        say.index.inState(n, 'x'),
        say.export.lesson(n)
      ]) {
        assert.doesNotMatch(text, /undefined|\{n\}|[٠-٩]/, `${say.code}: ${text}`);
        if (n > 2) assert.ok(text.includes(String(n)), `${say.code}: ${text}`);
      }
    // The source's header explains these marks by the words the lectures carry.
    assert.ok(say.source.legendOwn.includes(say.headings.own), say.code);
    assert.ok(say.source.legendDraft.includes(say.source.draft), say.code);
    // A line of a deck that is only "?" or holds "::" would read as a card.
    assert.doesNotMatch(`${say.deck.title}\n${say.deck.intro}`, /::|^\?$/m);
  }
});

test('counted words take every plural form: six in Arabic, one for 0 in French', () => {
  const ar = noteTexts('Arabic').index,
    fr = noteTexts('French').index;
  assert.deepEqual([1, 2, 3, 11, 100].map(ar.unlisted), [
    'محاضرة واحدة لم تُدرج بعد',
    'محاضرتان لم تُدرجا بعد',
    '3 محاضرات لم تُدرج بعد',
    '11 محاضرة لم تُدرج بعد',
    '100 محاضرة لم تُدرج بعد'
  ]);
  assert.equal(ar.noted(0, 0), '0 من أصل 0 محاضرة لها ملاحظات');
  assert.equal(ar.noted(1, 2), '1 من أصل محاضرتين لها ملاحظات');
  assert.equal(ar.inState(2, ar.states.queued), 'في الانتظار (قسمان)');
  assert.deepEqual(
    [0, 1, 2].map(n => fr.noted(n, 5)),
    ['0 leçon avec notes sur 5', '1 leçon avec notes sur 5', '2 leçons avec notes sur 5']
  );
  assert.equal(noteTexts('de').index.unlisted(1), '1 Lektion noch nicht aufgeführt');
  assert.equal(noteTexts('es').index.noted(1, 1), '1 de 1 clase con notas');
  assert.equal(noteTexts('pt').index.more(4), 'mais 4 aulas ainda não listadas');
});

test('a whole Arabic lecture in the vault: note, source, deck and course index', async () => {
  const vault = new Vault(),
    s = lecture(),
    structure = {
      source: 'detected',
      sections: [{ number: 2, title: 'القواميس', count: 4, lectures: [] }]
    };
  const path = await save(vault, settingsIn('Arabic'), s, [s], {
    structure,
    notebook: { '02': 'changed since upload' }
  });
  // File and folder names are the course's own; Lectrail's never change.
  assert.equal(path, NOTE);
  assert.deepEqual(
    vault.paths(),
    [
      NOTE,
      INDEX,
      `${COURSE}/_attachments/02 القواميس - 01 عد الكلمات.vtt`,
      `${COURSE}/_attachments/f1.jpg`,
      `${COURSE}/_attachments/f2.jpg`,
      DECK,
      SOURCE
    ].sort()
  );
  const note = vault.files.get(NOTE),
    at = seconds => `(${s.url}#lt=${seconds})`;
  // The frontmatter is the English note's.
  const front = md => md.slice(0, md.indexOf('\n---\n'));
  assert.equal(front(note), front(renderLesson(s, settingsIn('English'))));
  assert.match(front(note), /^status: "final"$/m);
  assert.equal(
    body(note),
    `
# عد الكلمات

## الملخص

يشرح عد الكلمات بقاموس.

## الأفكار الرئيسية

### القاموس [\\[0:10\\]]${at(10)}

- مفتاح وقيمة.

![[f1.jpg|مخطط القاموس]]

[\\[0:12\\]]${at(12)} *مخطط القاموس*

في \`count.py\`:
\`\`\`python
counts = {}
for w in words:
    counts[w] = 1
\`\`\`

### عد الكلمات [\\[1:00\\]]${at(60)}

![[f2.jpg|قصاصتي]]

[\\[1:05\\]]${at(65)} *قصاصتي*

- قيمة لكل كلمة.

في \`count.py\`:
\`\`\`python
counts = {}
for w in words:
    counts[w] = counts.get(w, 0) + 1
\`\`\`

_حرّره المتعلم، مع الإبقاء على مراجع المصدر._

### النتيجة [\\[1:30\\]]${at(90)}

- جدول.

_من الشاشة فقط، دون شرح صوتي._

## الشيفرة

**\`count.py\`** [\\[1:00\\]]${at(60)} · النسخة الأخيرة من نسختين

\`\`\`python
counts = {}
for w in words:
    counts[w] = counts.get(w, 0) + 1
\`\`\`

## المصطلحات الأساسية

- **القاموس:** بنية تربط مفتاحًا بقيمة.

## أسئلة المراجعة

1. كيف نعد الكلمات بقاموس؟

## نقاط تحتاج إلى تحقّق

- هل الترتيب مضمون؟

## ملاحظاتي

<!-- lectrail:personal:start -->
أراجع هذا غدًا.
<!-- lectrail:personal:end -->
`
  );
  assert.equal(
    vault.files.get(SOURCE),
    `# أساسيات بايثون — 02 القواميس

ملاحظات دراسية عن قسم واحد من دورة عبر الإنترنت، كتبها Lectrail لاستخدامها في Gemini Notebook.

- **الدورة:** أساسيات بايثون
- **المنصة:** Udemy
- **الفئة:** برمجة
- **مسار التعلم:** تحليل البيانات
- **القسم:** 02 القواميس
- **المحاضرات:**
  - 01 عد الكلمات

الأوقات بين قوسين مربعين، مثل [7:40]، هي لحظات في فيديو المحاضرة نفسها. والصور موصوفة بالكلمات بين قوسين مربعين. النص تحت «ملاحظاتي» للمتعلم نفسه، وليس من المحاضرة.

## 01 عد الكلمات

### الملخص

يشرح عد الكلمات بقاموس.

### الأفكار الرئيسية

#### القاموس [0:10]

- مفتاح وقيمة.

[صورة عند 0:12: مخطط القاموس]

في \`count.py\`:
\`\`\`python
counts = {}
for w in words:
    counts[w] = 1
\`\`\`

#### عد الكلمات [1:00]

[صورة عند 1:05: قصاصتي]

- قيمة لكل كلمة.

في \`count.py\`:
\`\`\`python
counts = {}
for w in words:
    counts[w] = counts.get(w, 0) + 1
\`\`\`

_حرّره المتعلم، مع الإبقاء على مراجع المصدر._

#### النتيجة [1:30]

- جدول.

_من الشاشة فقط، دون شرح صوتي._

### المصطلحات الأساسية

- **القاموس:** بنية تربط مفتاحًا بقيمة.

### أسئلة المراجعة

1. كيف نعد الكلمات بقاموس؟

### نقاط تحتاج إلى تحقّق

- هل الترتيب مضمون؟

### ملاحظاتي

_كلمات المتعلم نفسه، وليست من المحاضرة._

أراجع هذا غدًا.
`
  );
  const link = `[[${NOTE.slice(0, -3)}|عد الكلمات]]`;
  assert.equal(
    vault.files.get(DECK),
    `<!-- lectrail:flashcards -->
# أساسيات بايثون — 02 القواميس (بطاقات مراجعة)

بطاقات مراجعة كتبها Lectrail من المصطلحات الأساسية وأسئلة المراجعة في هذا القسم، لإضافة Spaced Repetition في Obsidian. يعيد Lectrail كتابة هذا الملف كلما تغيرت الملاحظات، ويحتفظ بمواعيد مراجعة كل بطاقة.

#flashcards/أساسيات-بايثون/02-القواميس

## عد الكلمات

القاموس
?
بنية تربط مفتاحًا بقيمة.
المحاضرة: ${link} · 0:10

كيف نعد الكلمات بقاموس؟
?
**عد الكلمات**
- قيمة لكل كلمة.
في \`count.py\`:
\`\`\`python
counts = {}
for w in words:
    counts[w] = counts.get(w, 0) + 1
\`\`\`
المحاضرة: ${link} · 1:00
`
  );
  assert.equal(
    body(vault.files.get(INDEX)),
    `
# أساسيات بايثون

- **المنصة:** Udemy
- **الفئة:** برمجة
- **مسار التعلم:** تحليل البيانات
- **التقدم:** 1 من أصل 4 محاضرات لها ملاحظات
- **Gemini Notebook:** تغير بعد الرفع (قسم واحد)

## 02 القواميس

1 من أصل 4 محاضرات لها ملاحظات · Gemini Notebook: تغير بعد الرفع

- [01 عد الكلمات](${encodeURIComponent('02 القواميس')}/${encodeURIComponent('01 عد الكلمات')}.md) · نهائي
- _3 محاضرات أخرى لم تُدرج بعد_

يعيد Lectrail كتابة هذه الصفحة كلما حفظ محاضرة من هذه الدورة: عدِّل ملاحظات المحاضرات، لا هذه الصفحة.
`
  );
  // Copy on a section, in the study window, reads as the note does.
  assert.match(
    sectionMarkdown(s.result.sections[0], {
      session: s,
      language: 'Arabic',
      images: s.result.screenshots
    }),
    /\n\[صورة عند 0:12: مخطط القاموس\]\n/
  );
});

test('French: its words, with a no-break space before a colon, by a course profile', async () => {
  const vault = new Vault(),
    // Note mode Off and still recording: only the learner's screenshot, no AI notes.
    s = lecture({
      course: 'Python',
      subject: 'Code',
      module: 'Dictionnaires',
      lesson: 'Compter',
      learningPath: '',
      platform: 'web',
      personalNotes: '',
      result: null,
      lastSeconds: 30,
      frames: [{ id: 'f1', seconds: 12, reason: 'Manual capture', blob: new Blob(['x']) }]
    }),
    profiles = { courses: { 'web:python': { language: 'Français' } } },
    settings = effectiveSettings(settingsIn('English'), s, profiles);
  const note = vault.files.get(await save(vault, settings, s));
  assert.equal(
    body(note).replaceAll(s.url, 'URL'),
    `
# Compter

## Résumé

Notes personnelles. Aucune note d’étude n’a été générée par l’IA.

## Mes captures d’écran

- [0:12](URL#lt=12) ![[f1.jpg|Ma capture d’écran]]

## Mes notes

<!-- lectrail:personal:start -->

<!-- lectrail:personal:end -->
`
  );
  const root = 'Courses/Code/Python';
  assert.match(
    vault.files.get(`${root}/_Course.md`),
    /\n- \*\*Progression\u00a0:\*\* 1 leçon avec notes sur 1, dont 1 encore en brouillon\n[\s\S]+ · brouillon\n/
  );
  const source = vault.files.get(`${root}/_notebook/02 Dictionnaires.md`);
  assert.match(source, /\n- \*\*Cours\u00a0:\*\* Python\n- \*\*Plateforme\u00a0:\*\* Web\n/);
  assert.match(source, /\n {2}- 01 Compter \(brouillon\)\n/);
  assert.match(source, /\n## 01 Compter \(brouillon\)\n/);
  assert.match(source, /\n- \[Image à 0:12\u00a0: Ma capture d’écran\]\n$/);
});

test('a note saved with English headings is saved again in Arabic: no conflict, nothing lost', async () => {
  const vault = new Vault(),
    s = lecture(),
    english = settingsIn('English'),
    arabic = settingsIn('Arabic');
  // A note saved with English headings, whatever the Note language.
  await save(vault, english, s);
  const schedule = '<!--SR:!2026-12-25,3,250-->',
    files = () => vault.paths().filter(p => p.endsWith('.md'));
  assert.match(vault.files.get(NOTE), /\n## Summary\n/);
  // Meanwhile, in Obsidian: My notes edited, and a card reviewed.
  vault.files.set(NOTE, vault.files.get(NOTE).replace('أراجع هذا غدًا.', 'راجعته في Obsidian.'));
  vault.files.set(DECK, vault.files.get(DECK).replace(' · 0:10\n', ` · 0:10\n${schedule}\n`));
  const before = files();
  assert.equal(await save(vault, arabic, s), NOTE);
  assert.deepEqual(files(), before, 'no conflict copy');
  assert.equal(s.personalNotes, 'راجعته في Obsidian.');
  assert.match(vault.files.get(NOTE), /\n## ملاحظاتي\n\n<!-- [^\n]+ -->\nراجعته في Obsidian\.\n/);
  assert.doesNotMatch(vault.files.get(NOTE), /\n## (?:Summary|Key ideas|My notes)\n/);
  assert.match(vault.files.get(DECK), new RegExp(`المحاضرة: .+ · 0:10\n${schedule}\n`));
  // Saved once more, every file is the same; and back in English, the same way.
  const saved = new Map(vault.files);
  await save(vault, arabic, s);
  for (const path of files()) assert.equal(vault.files.get(path), saved.get(path), path);
  assert.equal(await save(vault, english, s), NOTE);
  assert.deepEqual(files(), before);
  assert.match(vault.files.get(DECK), new RegExp(`Lecture: .+ · 0:10\n${schedule}\n`));
  // An edit outside My notes still keeps both copies.
  vault.files.set(NOTE, vault.files.get(NOTE).replace('## Summary', '## My summary'));
  assert.match(await save(vault, arabic, s), /--conflict-\d+\.md$/);
  assert.match(vault.files.get(NOTE), /## My summary/);
});

test('a lesson restored from a backup knows its note in any language Lectrail wrote it in', async () => {
  const forget = s => {
    for (const key of Object.keys(s)) if (key.startsWith('saved')) delete s[key];
  };
  for (const [from, to] of [
    ['English', 'Arabic'],
    ['Deutsch', 'French']
  ]) {
    const vault = new Vault(),
      s = lecture();
    await save(vault, settingsIn(from), s);
    forget(s);
    assert.equal(await save(vault, settingsIn(to), s), NOTE);
    assert.ok(vault.files.get(NOTE).includes(`\n## ${noteTexts(to).headings.summary}\n`));
    // One that differs in anything else is kept.
    vault.files.set(NOTE, vault.files.get(NOTE).replace('- جدول.', '- جدول معدل.'));
    forget(s);
    assert.match(await save(vault, settingsIn(from), s), /--conflict-\d+\.md$/);
  }
});

test("a source's part from before the language changed is still removed when it is not needed", async () => {
  const vault = new Vault(),
    s = lecture(),
    other = lecture({ id: 'loops', lesson: 'الحلقات', lectureInSection: 2 }),
    parts = buildSectionSources(
      [s, other],
      { ...courseFacts(s), section: { number: '02', name: 'القواميس' } },
      { limits: { bytes: 10, words: 10 } }
    );
  const second = `${COURSE}/_notebook/02 القواميس (part 2).md`;
  assert.match(parts[1].markdown, /^# .+ \(part 2\)\n\nStudy notes on one section/);
  vault.put(second, parts[1].markdown);
  await save(vault, settingsIn('Arabic'), s);
  assert.equal(vault.files.has(second), false);
  // The next part's file keeps its English name in Arabic too.
  const [, again] = buildSectionSources(
    [s, other],
    { ...courseFacts(s), section: { number: '02', name: 'القواميس' } },
    { limits: { bytes: 10, words: 10 }, settingsFor: () => settingsIn('Arabic') }
  );
  assert.equal(again.fileName, '02 القواميس (part 2).md');
  assert.match(again.markdown, /^# .+ \(الجزء 2\)\n/);
});

test('a section in Gemini Notebook never counts as changed for its Note language alone', async () => {
  const s = lecture(),
    sources = (language, limits) =>
      sectionSources([s], 2, { settingsFor: () => settingsIn(language), limits });
  const uploaded = await sources('English');
  const entry = {
    uploadedAt: 1,
    state: 'active',
    sources: uploaded.map((x, i) => ({ part: i + 1, hash: x.hash, state: 'active' }))
  };
  const action = async language =>
    uploadAction(
      entry,
      (await sources(language)).map((x, i) => ({ ...x, part: i + 1 })),
      { updates: 'auto' }
    );
  for (const language of ['Arabic', 'French', 'es', 'Deutsch', 'pt-BR', 'Japanese'])
    assert.equal(await action(language), 'none', language);
  assert.notEqual((await sources('Arabic'))[0].markdown, uploaded[0].markdown);
  assert.equal('english' in uploaded[0], false);
  // A change to the notes themselves still does, in any language.
  s.result.summary = 'ملخص جديد.';
  assert.equal(await action('Arabic'), 'update');
  assert.equal(await action('English'), 'update');
});

test('course exports: their words, and the page language and direction', async t => {
  const reader = globalThis.FileReader;
  globalThis.FileReader = class {
    readAsDataURL() {
      this.result = 'data:,';
      this.onload();
    }
  };
  t.after(() => (globalThis.FileReader = reader));
  const s = lecture({ events: ['Seek'] }),
    english = lecture({ id: 'en', courseId: 'other', order: 10, lesson: 'Loops' }),
    arabic = settingsIn('Arabic'),
    profiles = { courses: { 'udemy:other': { language: 'English' } } };
  const md = courseMarkdown([s], 'دورة', [], arabic);
  for (const text of [
    '\n# الدرس 9: عد الكلمات\n\nالمصدر: https://',
    '\n\nالجلسة: count\n',
    '\nصورة عند [0:12](',
    '\n## أدلة من الترجمة النصية\n',
    '\n## فجوات الالتقاط\n',
    '\n## الملخص\n'
  ])
    assert.ok(md.includes(text), text);
  const html = await courseHtml([s, english], 'دورة', [], arabic, profiles);
  assert.match(html, /^<!doctype html><html lang="ar" dir="rtl">/);
  assert.match(html, /border-inline-start/);
  assert.match(html, /<section><h1>الدرس 9: عد الكلمات<\/h1><p><a [^>]+>فتح الدرس<\/a>/);
  // A lesson in another language keeps its own words and direction.
  assert.match(html, /<section lang="en" dir="ltr"><h1>Lesson 10: Loops<\/h1>/);
  assert.match(html, /<h2>أسئلة المراجعة<\/h2>[\s\S]+<h2>Review questions<\/h2>/);
  assert.match(html, /<figcaption>قصاصتي — [\s\S]+<figcaption>My snip — /);
  // Left to right, nothing is added.
  const plain = await courseHtml([s], 'Course', [], settingsIn('English'));
  assert.match(plain, /^<!doctype html><html lang="en"><meta/);
  assert.doesNotMatch(plain, /border-inline-start|dir=/);
  assert.match(await courseHtml([s], 'Cours', [], settingsIn('French')), /<html lang="fr"><meta/);
});

test("saved words never follow the interface's language, nor do the upload states they use", async t => {
  const files = async () => {
    const vault = new Vault(),
      s = lecture({ platform: 'local', url: 'chrome-extension://x/resource.html?id=count' });
    await save(vault, settingsIn('English'), s, [s], { notebook: { '02': 'active' } });
    return [...vault.files].filter(([, text]) => typeof text === 'string');
  };
  const before = await files(),
    chrome = globalThis.chrome;
  globalThis.chrome = { i18n: { getUILanguage: () => 'ar', getMessage: () => 'واجهة' } };
  t.after(() => (globalThis.chrome = chrome));
  assert.deepEqual(await files(), before);
  assert.ok(before.some(([, text]) => text.includes('- **Platform:** Local source\n')));
  // _Course.md is written from the ledger's words (uploads.js STATE_WORDS), read here afresh under
  // an Arabic interface: every one has its word in every language, so none may be translated there.
  const fresh = await import('../../extension/notebook/uploads.js?interface=ar'),
    states = ['queued', 'uploading', 'processing', 'active', 'failed', 'changed'],
    record = { sections: Object.fromEntries(states.map((state, i) => [i, { state }])) };
  assert.deepEqual(fresh.notebookStates(record), notebookStates(record));
  for (const word of Object.values(notebookStates(record)))
    for (const say of ALL_NOTE_TEXTS) assert.ok(say.index.states[word], `${say.code}: ${word}`);
});
