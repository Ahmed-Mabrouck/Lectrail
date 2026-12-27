/**
 * @file Code fences (notes/fences.js) and everything that reads them: a block shown inside a longer
 * fence stays one block in the merge, the study window, the capture report and the course's order.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { closeFence, fenceReader } from '../../extension/notes/fences.js';
import { applyDraft, bodyUnits, codeBlocks, withoutFraming } from '../../extension/ai/inference.js';
import { courseCaptureReport } from '../../extension/capture/capture-report.js';
import { markdownHtml } from '../../extension/notes/markdown.js';
import { lecture } from '../support/upload-lectures.mjs';

/** Where each line of a text stands. */
const read = text => text.split('\n').map(fenceReader());
const README = [
  '````markdown',
  '```bash',
  '# Install the package',
  '',
  'So, pip install demo',
  '# Usage',
  '```',
  '````'
].join('\n');

test('a block ends at a fence of its own kind, at least as long, with nothing after it', () => {
  assert.deepEqual(read('a\n```js\nx\n```\nb'), ['', 'open', 'code', 'close', '']);
  assert.deepEqual(read(README), ['open', ...Array(6).fill('code'), 'close']);
  assert.deepEqual(read('~~~\n```\n~~~~'), ['open', 'code', 'close']);
  assert.deepEqual(read('  ```\n```js\n   ```  '), ['open', 'code', 'close']);
  // Inline code with three backticks is no block.
  assert.deepEqual(read('```x``` is code\nb'), ['', '']);
});

test('a block left open is closed as it was opened; any other text stays as it is', () => {
  assert.equal(closeFence('a\n  ~~~~js\nx'), 'a\n  ~~~~js\nx\n  ~~~~');
  for (const text of ['', 'a', README]) assert.equal(closeFence(text), text);
});

test('a README with an example in it stays one block, in one section, as it was written', () => {
  assert.equal(codeBlocks(README).length, 1);
  assert.equal(codeBlocks(README)[0].lang, 'markdown');
  assert.equal(bodyUnits(README).length, 1);
  assert.equal(withoutFraming(README), README);
  const cues = [
      { id: 'a', h: 'c1', start: 0, end: 5, text: 'A readme shows how to install the package.' },
      { id: 'b', h: 'c2', start: 6, end: 9, text: 'Then usage with a run command.' }
    ],
    session = { id: 'x', cues, frames: [], result: null },
    body = '- A README holds commands:\n\n' + README;
  const { result } = applyDraft(
    session,
    { shortIds: true, cues, images: [], settings: {}, previous: null },
    {
      summary: 'READMEs.',
      sections: [{ action: 'new', id: 'n1', heading: 'READMEs', body, evidenceIds: ['c1', 'c2'] }],
      screenshots: [],
      skipped: [],
      questions: [],
      uncertainties: []
    }
  );
  assert.deepEqual(
    result.sections.map(section => section.body),
    [body]
  );
  const html = markdownHtml(body);
  assert.equal(html.match(/<pre/g).length, 1);
  assert.match(html, /```bash\n# Install the package\n\nSo, pip install demo\n# Usage\n```</);
  // A block fenced with tildes is code in the study window too.
  assert.match(markdownHtml('~~~\n# x\n~~~'), /<pre class="code-block"><code># x<\/code>/);
});

test('the course report puts an introduction, section 0, first and a missing number last', () => {
  const report = courseCaptureReport({
    sessions: [
      lecture(2, 1),
      { ...lecture(1, 2), sectionNumber: undefined, lesson: 'Unnumbered' },
      lecture(1, 1),
      { ...lecture(1, 2), sectionNumber: 0, lesson: 'Welcome' }
    ]
  });
  assert.deepEqual(
    report.lessons.map(l => l.titles.lecture),
    ['Welcome', 'Lecture 1.1', 'Lecture 2.1', 'Unnumbered']
  );
});

test('a numbered list keeps its numbers after a block of code and one step in', () => {
  const values = text =>
    [...markdownHtml(text).matchAll(/<li( value="(\d+)")?>/g)].map(x => Number(x[2] || 0));
  assert.deepEqual(values('1. a\n2. b\n3. c'), [0, 0, 0], 'the browser counts by itself');
  assert.deepEqual(values('1. a\n1. b\n1. c'), [0, 0, 0]);
  assert.deepEqual(values('1. a\n\n```js\nx\n```\n\n2. b\n3. c'), [0, 2, 0]);
  assert.deepEqual(values('1. a\n   1. x\n   2. y\n2. b\n   1. z\n3. c'), [0, 1, 0, 2, 1, 3]);
});

test('with `marks`, headings, items and code say their level and language', () => {
  assert.equal(
    markdownHtml('## A\n- b\n  - c\n\n```YAML\nd: 1\n```', { marks: true }),
    '<h4 data-level="2">A</h4><ul><li data-level="0">b</li><li data-level="1">c</li></ul>' +
      '<pre class="code-block" data-lang="yaml"><code>d: 1</code></pre>'
  );
});

test('no word of a table or a sentence is lost to what looks like a border or a link', () => {
  const table = row => markdownHtml(`| A | B |\n| --- | --- |\n${row}`).match(/<td>.*?<\/td>/g);
  assert.deepEqual(table('| `||` | logical OR |'), [
    '<td><code>||</code></td>',
    '<td>logical OR</td>'
  ]);
  assert.deepEqual(table('| a \\| b | c |'), ['<td>a | b</td>', '<td>c</td>']);
  assert.deepEqual(table('| a | b | c | d |'), ['<td>a</td>', '<td>b | c | d</td>']);
  assert.deepEqual(table('| a |'), ['<td>a</td>', '<td></td>']);
  const line = 'Call routes[method](req), or [us](mailto:a@b.c).';
  assert.equal(markdownHtml(line), '<p>Call routes[method](req), or us.</p>');
  assert.equal(markdownHtml(line, { marks: true }), `<p>${line}</p>`, 'A PDF keeps the address');
});

test('in a PDF, a remark of Lectrail’s own loses its underscores, and nothing else does', () => {
  const pdf = text => markdownHtml(text, { marks: true });
  assert.equal(
    pdf('_From the screen only; no narration._'),
    '<p><em>From the screen only; no narration.</em></p>'
  );
  assert.equal(pdf('_حرّره المتعلم._'), '<p><em>حرّره المتعلم.</em></p>');
  for (const text of ['__init__', '_private_', 'Set user_name and user_id.', '_a_ and _b c_'])
    assert.equal(pdf(text), `<p>${text}</p>`);
});

test('two prices in a line are no formula, and a formula still is one', () => {
  for (const text of ['It is $5 and the pro plan is $20.', 'From $5-$20 a month.'])
    assert.equal(markdownHtml(text), `<p>${text}</p>`);
  for (const text of ['So $x$ grows.', 'So $x + 1$ grows.', 'So $5x$, then.'])
    assert.match(markdownHtml(text), /class="katex"/, text);
});
