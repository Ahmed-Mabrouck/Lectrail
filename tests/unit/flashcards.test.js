/**
 * @file Flashcards: cards from the notes' key terms and review questions, the
 * Obsidian Spaced Repetition deck (code and multi-line answers, schedules kept across a rewrite,
 * a foreign file never overwritten) and the Anki import file.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, settingsFrom } from '../../extension/notes/core.js';
import { saveToVault } from '../../extension/library/vault.js';
import {
  DECK_MARK,
  ankiFile,
  deckTag,
  keepSchedules,
  lectureCards,
  markdownToHtml,
  ownDeck,
  sectionCards,
  srDeck
} from '../../extension/notes/flashcards.js';
import { courseFacts, courseSections } from '../../extension/library/course-index.js';
import { Vault } from '../support/fake-vault.mjs';

const CODE = '```js\nconst a = 1;\n\nconst b = 2;\n```';
function lecture(fields = {}) {
  const s = {
    id: 's1',
    course: 'Node Guide',
    courseId: 'node-guide',
    lesson: 'Middleware',
    lessonId: 'l1',
    platform: 'udemy',
    url: 'https://www.udemy.com/course/node-guide/learn/lecture/1',
    subject: 'Programming',
    module: 'Middleware',
    sectionNumber: 4,
    lectureInSection: 6,
    lectureNumber: 32,
    order: 32,
    duration: 800,
    updated: '2026-12-12T10:00:00.000Z',
    cues: [
      { id: 'c1', start: 10, end: 25, text: 'A middleware wraps the handler.' },
      { id: 'c2', start: 118, end: 130, text: 'Errors go to the error handler.' }
    ],
    frames: [],
    ...fields
  };
  s.result = {
    sessionId: s.id,
    summary: 'S',
    sections: [
      {
        id: 'a',
        seconds: 10,
        heading: 'Middleware wraps handlers',
        body: `- A middleware function wraps the request handler.\n\n${CODE}`
      },
      {
        id: 'b',
        seconds: 120,
        heading: 'Error handling',
        body: '- Errors go to the error handler.'
      }
    ],
    screenshots: [],
    terms: [{ term: 'Middleware', definition: 'A function that wraps a **handler**.' }],
    questions: ['How does a middleware function wrap the handler?', 'Quantum chromodynamics?'],
    uncertainties: []
  };
  return s;
}

test('cards come from key terms and review questions; an unanswerable question is skipped', () => {
  const cards = lectureCards(lecture(), DEFAULTS);
  assert.deepEqual(
    cards.map(c => [c.kind, c.front, c.at]),
    [
      ['term', 'Middleware', 10],
      ['question', 'How does a middleware function wrap the handler?', 10]
    ]
  );
  assert.match(cards[1].back, /^\*\*Middleware wraps handlers\*\*\n\n- A middleware function/);
  assert.match(cards[1].back, /const b = 2;/);
});

test('a profile that turned a part off gives no cards for it', () => {
  const off = (key, rest) => ({ noteParts: { [key]: false, ...rest } });
  assert.deepEqual(
    lectureCards(lecture(), off('terms')).map(c => c.kind),
    ['question']
  );
  assert.deepEqual(
    lectureCards(lecture(), off('questions')).map(c => c.kind),
    ['term']
  );
  assert.deepEqual(lectureCards({ ...lecture(), result: null }, DEFAULTS), []);
});

const group = () => {
  const s = lecture();
  return { s, groups: sectionCards({ entries: [{ lecture: s }] }, () => DEFAULTS) };
};
const facts = { course: 'Node Guide', courseId: 'node-guide' },
  section = { number: '04', name: 'Middleware' };

test('the deck uses multi-line cards that keep code and lists, with a link back', () => {
  const { groups } = group(),
    deck = srDeck({
      facts,
      section,
      groups,
      link: () => '[[Courses/x/04 Middleware/06 Middleware|Middleware]]'
    });
  assert.ok(ownDeck(deck));
  assert.equal(deck.split('\n')[0], DECK_MARK);
  assert.equal(deckTag(facts, section), '#flashcards/node-guide/04-middleware');
  assert.match(deck, /\n#flashcards\/node-guide\/04-middleware\n/);
  assert.match(
    deck,
    /\nMiddleware\n\?\nA function that wraps a \*\*handler\*\*\.\nLecture: \[\[Courses\/x\/04 Middleware\/06 Middleware\|Middleware\]\] · 0:10\n/
  );
  // The code block stays whole, its blank line included; blank lines outside code are gone.
  assert.match(deck, /```js\nconst a = 1;\n\nconst b = 2;\n```\nLecture:/);
  assert.doesNotMatch(deck, /handler\.\n\n```/);
});

test("a rewrite keeps each surviving card's scheduling comment, matched by its question", () => {
  const { groups } = group(),
    link = () => '[[n]]',
    first = srDeck({ facts, section, groups, link }),
    scheduled = first
      .replace('· 0:10\n\nHow', '· 0:10\n<!--SR:!2026-12-25,3,250-->\n\nHow')
      .replace(/(const b = 2;\n```\nLecture: \[\[n\]\] · 0:10)/, '$1\n<!--SR:!2027-01-02,4,270-->');
  const kept = keepSchedules(scheduled);
  assert.deepEqual(
    [...kept.keys()],
    ['Middleware', 'How does a middleware function wrap the handler?']
  );
  const again = srDeck({ facts, section, groups, link, schedules: kept });
  assert.equal(again, scheduled);
  // A card whose question changed starts fresh; the one that stayed keeps its schedule.
  groups[0].cards[1].front = 'A new question?';
  const changed = srDeck({ facts, section, groups, link, schedules: keepSchedules(scheduled) });
  assert.match(changed, /<!--SR:!2026-12-25,3,250-->/);
  assert.doesNotMatch(changed, /2027-01-02/);
});

test('code that shows fences, or a fence on one line, costs no later card its schedule', () => {
  for (const body of [
    '- Run it with this command:\n\n```npm run dev```',
    '- A README:\n\n````markdown\n```bash\nnpm run dev\n\nnpm test\n```\n````',
    '- How a fence starts:\n\n````\n```js\n````',
    '- Left open:\n\n```bash\nnpm run dev\n\nnpm test'
  ]) {
    const s = lecture();
    s.result.sections[0].body = `- A middleware function wraps the handler.\n${body}`;
    s.result.questions.push('What does the error handler get, and where do errors go?');
    const groups = sectionCards({ entries: [{ lecture: s }] }, () => DEFAULTS),
      link = () => '[[n]]';
    let day = 0;
    const scheduled = srDeck({ facts, section, groups, link })
      .split('\n')
      .map(line =>
        line.startsWith('Lecture:') ? `${line}\n<!--SR:!2027-01-0${++day},3,250-->` : line
      )
      .join('\n');
    assert.equal(day, 3);
    const kept = keepSchedules(scheduled);
    assert.equal(kept.size, 3, body);
    assert.equal(srDeck({ facts, section, groups, link, schedules: kept }), scheduled);
  }
  assert.equal(
    markdownToHtml('````markdown\n```bash\nls\n```\n````\nThen `ls`.'),
    '<pre><code>```bash<br>ls<br>```</code></pre>Then <code>ls</code>.'
  );
  assert.ok(!markdownToHtml('```npm run dev```\nThen wait.').includes('<pre>'));
});

test('vault: decks are off by default, written to _flashcards when on, schedules kept', async () => {
  const s = lecture(),
    vault = new Vault();
  await saveToVault(vault, DEFAULTS, s, [s], 'v1');
  assert.equal(
    vault.paths().some(p => p.includes('_flashcards')),
    false
  );
  const on = settingsFrom({ flashcardDecks: true }),
    path = 'Courses/Programming/Node Guide/_flashcards/04 Middleware.md';
  await saveToVault(vault, on, s, [s], 'v1');
  assert.ok(vault.files.has(path));
  assert.match(
    vault.files.get(path),
    /\[\[Courses\/Programming\/Node Guide\/04 Middleware\/06 Middleware\|Middleware\]\]/
  );
  // The plugin adds a schedule; the next save keeps it.
  vault.files.set(
    path,
    vault.files.get(path).replace('· 0:10\n\nHow', '· 0:10\n<!--SR:!2026-12-25,3,250-->\n\nHow')
  );
  await saveToVault(vault, on, s, [s], 'v1');
  assert.match(vault.files.get(path), /<!--SR:!2026-12-25,3,250-->/);
});

test('a deck file Lectrail did not write is never overwritten', async () => {
  const s = lecture(),
    vault = new Vault(),
    path = 'Courses/Programming/Node Guide/_flashcards/04 Middleware.md';
  vault.put(path, 'My own cards\n#flashcards\nq::a\n');
  await saveToVault(vault, settingsFrom({ flashcardDecks: true }), s, [s], 'v1');
  assert.equal(vault.files.get(path), 'My own cards\n#flashcards\nq::a\n');
});

test('the Anki file has its headers, one tab-separated line per card, escaped HTML', () => {
  const s = lecture();
  s.result.terms.push({ term: 'a < b & "c"', definition: 'Line one\nLine two\twith tab' });
  const sections = courseSections([s], {}).map(x => ({
      section: x,
      groups: sectionCards(x, () => DEFAULTS)
    })),
    text = ankiFile(courseFacts(s), sections),
    lines = text.split('\n');
  assert.deepEqual(lines.slice(0, 6), [
    '#separator:tab',
    '#html:true',
    '#notetype:Basic',
    '#deck column:1',
    '#tags column:4',
    '#guid column:5'
  ]);
  const rows = lines
    .slice(6)
    .filter(Boolean)
    .map(l => l.split('\t'));
  assert.equal(rows.length, 3);
  assert.ok(rows.every(r => r.length === 5));
  assert.equal(rows[0][0], 'Lectrail::Node Guide::04 Middleware');
  assert.equal(rows[0][1], 'Middleware');
  assert.match(
    rows[0][2],
    /^A function that wraps a <b>handler<\/b>\.<br><small><a href="https:\/\/www\.udemy\.com[^"]*">06 Middleware · 0:10<\/a><\/small>$/
  );
  assert.equal(rows[0][3], 'lectrail node-guide 04-middleware');
  assert.match(rows[1][1], /^a &lt; b &amp; &quot;c&quot;$/);
  assert.match(rows[1][2], /^Line one<br>Line two with tab/);
  // The code answer keeps its code in <pre>, and the ids are stable.
  assert.match(rows[2][2], /<pre><code>const a = 1;<br><br>const b = 2;<\/code><\/pre>/);
  assert.equal(ankiFile(courseFacts(s), sections), text);
  assert.equal(new Set(rows.map(r => r[4])).size, 3);
  assert.equal(ankiFile(facts, []), '');
});

test('markdownToHtml escapes, and keeps code and line breaks', () => {
  assert.equal(
    markdownToHtml('- use `<b>`\n- $x^2$\n\n' + CODE),
    '- use <code>&lt;b&gt;</code><br>- \\(x^2\\)<pre><code>const a = 1;<br><br>const b = 2;</code></pre>'
  );
});

test('flashcardDecks is a setting, off by default, and an older file gains it off', () => {
  assert.equal(DEFAULTS.flashcardDecks, false);
  // eslint-disable-next-line no-unused-vars -- rest destructuring drops the new field
  const { flashcardDecks, ...older } = { ...settingsFrom(), schemaVersion: 6 };
  const migrated = settingsFrom(older);
  assert.equal(migrated.flashcardDecks, false);
  assert.deepEqual(migrated, {
    ...older,
    flashcardDecks: false,
    schemaVersion: migrated.schemaVersion
  });
  assert.equal(settingsFrom({ ...older, flashcardDecks: true }).flashcardDecks, true);
  assert.throws(() => settingsFrom({ flashcardDecks: 'yes' }));
});
