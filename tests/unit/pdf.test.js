/**
 * @file The PDF of a section for Gemini Notebook: the file (notebook/pdf.js) read back with PDF.js,
 * what decides its pages and lines (notebook/section-pdf.js), and how the service worker gets it
 * from the offscreen page (notebook/section-file.js). The drawing itself needs a browser: the
 * native test does that.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { getDocument } from 'pdfjs-dist/legacy/build/pdf.mjs';
import { FONT_NAME, blankFont } from '../../extension/notebook/blank-font.js';
import { jpegSize, pdfFile, visual } from '../../extension/notebook/pdf.js';
import { answerSectionFiles, sectionFile } from '../../extension/notebook/section-file.js';
import { chapters, codeLine, pageBreaks } from '../../extension/notebook/section-pdf.js';
import { jpeg } from '../support/jpeg.mjs';

const blob = (...of) => new Blob([jpeg(...of)], { type: 'image/jpeg' });
/** Each page of a PDF: its size and its text. */
async function pagesOf(file) {
  const doc = await getDocument({ data: new Uint8Array(await file.arrayBuffer()), verbosity: 0 })
      .promise,
    pages = [];
  for (let i = 1; i <= doc.numPages; i++) {
    const page = await doc.getPage(i);
    pages.push({
      size: page.view.slice(2),
      // PDF.js gives a line in pieces: those at one height are one line.
      text: Object.values(
        Object.groupBy((await page.getTextContent()).items, x => -Math.round(x.transform[5]))
      ).map(line => line.map(x => x.str).join(''))
    });
  }
  const { info } = await doc.getMetadata();
  await doc.loadingTask.destroy();
  return { pages, title: info.Title };
}

/* ------------------------------------- The file ------------------------------------- */

test('a JPEG’s size is read from its header', () => {
  assert.deepEqual(jpegSize(jpeg(1280, 720)), { width: 1280, height: 720, colors: 3 });
  assert.deepEqual(jpegSize(jpeg(300, 900, 1)), { width: 300, height: 900, colors: 1 });
  assert.equal(jpegSize(Uint8Array.from([0x89, 0x50, 0x4e, 0x47])), null);
  assert.equal(jpegSize(jpeg(10, 10).slice(0, 18)), null, 'cut before the header');
  assert.equal(jpegSize(new Uint8Array()), null);
});

test('the file holds each picture as it was taken, and the text of its lines in order', async () => {
  const images = [blob(1280, 720), blob(400, 1600, 1, 'tall'), blob(80, 40, 3, 'small')],
    sizes = [
      { width: 1280, height: 720, colors: 3 },
      { width: 400, height: 1600, colors: 1 },
      { width: 80, height: 40, colors: 3 }
    ],
    code = 'const port = 3000; listen(port); // المنفذ الأول',
    texts = [
      ['Node.js: The Complete Guide', '␣␣region: eu-west', '[Image at 7:40: Program.cs]'],
      ['الدرس الثاني', '02 الدرس الثاني: next()', 'a line with 😀 in it'],
      [visual(code, true)]
    ],
    lineAt = (text, i) => ({
      text: /^\p{Script=Arabic}/u.test(text) ? visual(text) : text,
      x: 36,
      y: 40 + i * 20,
      width: text.length * 5,
      height: 12
    });
  const made = pdfFile(
    images.map((image, i) => ({
      width: 595.5,
      height: 842.25,
      pictures: [{ blob: image, size: sizes[i], x: 10, y: 20, width: 200, height: 100 }],
      lines: texts[i].map(lineAt)
    })),
    '04 Middleware · الدورة'
  );
  assert.equal(made.type, 'application/pdf');
  const { pages, title } = await pagesOf(made);
  assert.equal(title, '04 Middleware · الدورة');
  assert.deepEqual(
    pages.map(x => x.size),
    images.map(() => [595.5, 842.25])
  );
  assert.deepEqual(
    pages.map(x => x.text.length),
    [3, 3, 1]
  );
  assert.deepEqual(pages[0].text, texts[0]);
  assert.equal(pages[1].text[0], texts[1][0], 'Arabic comes back in reading order');
  assert.equal(pages[2].text[0], code, 'and so it does in code, which runs left to right');
  // Every image's bytes are in the file unchanged, and each object is where the table says.
  const bytes = Buffer.from(await made.arrayBuffer()),
    text = bytes.toString('latin1');
  for (const image of images)
    assert.ok(bytes.includes(Buffer.from(await image.arrayBuffer())), 'the picture as it is');
  assert.match(text, /\/Width 400\/Height 1600\/ColorSpace\/DeviceGray/);
  const table = Number(/startxref\n(\d+)\n%%EOF\n$/.exec(text)[1]),
    rows = text.slice(table).split('\n').slice(3);
  assert.equal(text.slice(table, table + 5), 'xref\n');
  for (let i = 0; rows[i].endsWith(' n '); i++)
    assert.ok(text.slice(Number(rows[i].slice(0, 10))).startsWith(`${i + 1} 0 obj\n`), rows[i]);
});

test('words are written with the fonts every reader has, and the rest is a stamp, not an image', async () => {
  const drawn = (text, y, more) => ({ text, x: 36, y, width: 200, height: 12, size: 12, ...more }),
    bodies = [];
  const made = pdfFile(
    [
      {
        width: 595.5,
        height: 842.25,
        pictures: [
          {
            blob: blob(80, 40),
            size: { width: 80, height: 40, colors: 3 },
            x: 0,
            y: 700,
            width: 80,
            height: 40
          }
        ],
        lines: [
          drawn('• It’s “done” – 5 €, naïve (yes)', 40, { font: 0, stretch: 100 }),
          drawn('Bold', 60, { font: 1, stretch: 98.5 }),
          { text: '␣␣', x: 36, y: 80, width: 14, height: 12, base: 9.6 },
          drawn('region: eu', 80, { x: 50, font: 4, stretch: 100 }),
          { text: visual('الدرس → الثاني'), x: 36, y: 100, width: 200, height: 12 }
        ],
        stamps: [{ x: 36, y: 100, width: 200, height: 12, shape: new Blob(['shape']) }],
        areas: [
          { x: 36, y: 78, width: 500, height: 16, fill: true },
          { x: 36, y: 98, width: 500, height: 16, fill: false }
        ]
      }
    ],
    'x'
  );
  const { pages } = await pagesOf(made);
  assert.deepEqual(
    pages[0].text.map(x => x.trim()),
    ['• It’s “done” – 5 €, naïve (yes)', 'Bold', '␣␣region: eu', 'الدرس → الثاني'],
    'Every line once, the marks on the line of their code'
  );
  const text = Buffer.from(await made.arrayBuffer()).toString('latin1');
  assert.equal(text.match(/\/Subtype\/Image/g).length, 1, 'The screenshot, and no other image');
  assert.match(text, /\/BaseFont\/Helvetica-Bold\/Encoding\/WinAnsiEncoding/);
  // Drawn, then back to what isn't: the words and the stamp are seen, the marks and the Arabic not.
  for (const line of text.slice(text.indexOf('BT 3 Tr'), text.indexOf('\nET')).split('\n').slice(1))
    bodies.push(/^0 Tr .* 3 Tr$/.test(line) ? line.match(/\/(\w+) /)[1] : 'not drawn');
  assert.deepEqual(bodies, ['F0', 'F1', 'not drawn', 'F4', 'not drawn', 'S']);
});

test('the blank font is a whole TrueType file: its tables, their sums and its one letter', () => {
  const font = blankFont(),
    view = new DataView(font.buffer),
    sum = (from, length) => {
      let total = 0;
      for (let i = from; i < from + length; i += 4) total = (total + view.getUint32(i)) >>> 0;
      return total;
    },
    tables = {};
  assert.equal(font.length % 4, 0);
  assert.equal(sum(0, font.length), 0xb1b0afba, 'the sum over the file');
  for (let i = 0; i < view.getUint16(4); i++) {
    const at = 12 + i * 16,
      tag = String.fromCharCode(...font.slice(at, at + 4)),
      [given, offset, length] = [4, 8, 12].map(x => view.getUint32(at + x));
    assert.ok(offset % 4 === 0 && offset + length <= font.length, tag);
    // The sum of `head` is taken before the file's own sum is written into it.
    if (tag !== 'head') assert.equal(sum(offset, Math.ceil(length / 4) * 4), given, tag);
    tables[tag] = { offset, length };
  }
  const sizes = Object.entries(tables).map(([tag, x]) => [tag, x.length]);
  assert.deepEqual(
    sizes.filter(([tag]) => tag !== 'name'),
    Object.entries({
      'OS/2': 96,
      cmap: 44,
      glyf: 16,
      head: 54,
      hhea: 36,
      hmtx: 8,
      loca: 6,
      maxp: 32,
      post: 32
    })
  );
  assert.equal(view.getUint16(tables.maxp.offset + 4), 2);
  assert.equal(view.getUint16(tables.hmtx.offset + 4), 500, 'as wide as the PDF says');
});

test('the font is in the file, and every letter has its blank shape, so Acrobat asks for none', async () => {
  const line = { text: 'abcب', x: 0, y: 0, width: 20, height: 10 },
    made = pdfFile([{ width: 100, height: 100, pictures: [], lines: [line] }], 'x'),
    bytes = Buffer.from(await made.arrayBuffer()),
    text = bytes.toString('latin1'),
    stream = number => {
      const [, length] = new RegExp(`\\n${number} 0 obj\\n<<[^>]*/Length (\\d+)>>`).exec(text),
        at = text.indexOf('stream\n', text.indexOf(`\n${number} 0 obj`)) + 7;
      return bytes.subarray(at, at + Number(length));
    };
  const [, file] = /\/FontFile2 (\d+) 0 R/.exec(text),
    [, shapes] = /\/CIDToGIDMap (\d+) 0 R/.exec(text);
  assert.ok(stream(file).equals(Buffer.from(blankFont())));
  assert.deepEqual([...stream(shapes)], [0, 0, 0, 1, 0, 1, 0, 1, 0, 1]);
  assert.equal(text.split(`/BaseFont/${FONT_NAME}`).length, 3);
  assert.ok(text.includes(`/FontName/${FONT_NAME}/`));
});

/* ------------------------------------- The pages ------------------------------------- */

test('each lecture starts a page, and a line of code that looks like a heading doesn’t', () => {
  const text =
    '# Course\n\nIntro\n\n## 01 One\n\n```md\n## not a lecture\n```\n\n### Part\n\n## 02 Two\n';
  assert.deepEqual(
    chapters(text).map(x => x.split('\n')[0]),
    ['# Course', '## 01 One', '## 02 Two']
  );
  assert.equal(chapters(text).join('\n'), text);
});

test('a line of code shows its indentation only where that is part of the code', () => {
  assert.equal(codeLine('    region: x  y', true), '␣␣␣␣region: x  y');
  assert.equal(codeLine('\t\treturn 1', true), '␣'.repeat(8) + 'return 1');
  assert.equal(codeLine('owner: finance', true), 'owner: finance');
  assert.equal(codeLine('  start();', false), '  start();');
});

test('a page ends above what it would cut, and what is higher than a page is cut anyway', () => {
  const box = (top, bottom) => ({ top, bottom });
  assert.deepEqual(pageBreaks([], 80, 100), [0, 80]);
  assert.deepEqual(pageBreaks([box(90, 110)], 150, 100), [0, 90, 150]);
  // The line moves the end up into a picture, which moves it further.
  assert.deepEqual(pageBreaks([box(60, 95), box(92, 110)], 150, 100), [0, 60, 150]);
  assert.deepEqual(pageBreaks([box(0, 250)], 250, 100), [0, 100, 200, 250]);
  // A box that starts its page stays there.
  assert.deepEqual(pageBreaks([box(0, 99), box(99, 180)], 260, 100), [0, 99, 199, 260]);
});

/* ------------------------------------ The handover ------------------------------------ */

/** Chrome's messages between the worker and the offscreen page, in one place. */
function messages({ id = 'lectrail' } = {}) {
  const listeners = [];
  return {
    runtime: {
      id: 'lectrail',
      getURL: () => 'chrome-extension://lectrail/',
      onMessage: { addListener: listener => void listeners.push(listener) },
      sendMessage: message =>
        new Promise(resolve => {
          if (!listeners.some(x => x(message, { id }, resolve))) resolve(undefined);
        })
    }
  };
}

test('the worker’s side: an error keeps its code, and nobody answering is an error too', async t => {
  t.after(() => delete globalThis.chrome);
  const source = { markdown: '# x', pictures: [], title: 'x' };
  globalThis.chrome = messages();
  await assert.rejects(sectionFile(source), /No file/);
  globalThis.chrome.runtime.sendMessage = async () => ({
    error: 'The vault can’t be read.',
    code: 'vault'
  });
  await assert.rejects(sectionFile(source), { code: 'vault' });
  // The file comes over the channel, whatever else is on it. Node can't send a Blob that way.
  const file = { size: 9 };
  globalThis.chrome.runtime.sendMessage = async ({ target, id }) => {
    const channel = new BroadcastChannel(target);
    channel.unref();
    channel.postMessage({ id: 'another', blob: null });
    channel.postMessage({ id, blob: file });
    return { pages: 2, count: 1 };
  };
  const made = await sectionFile(source);
  assert.deepEqual([made.pages, made.count, made.blob.size], [2, 1, file.size]);
});

test('the offscreen page answers only Lectrail’s own request, and a failure is told', async t => {
  t.after(() => delete globalThis.chrome);
  const ask = message => globalThis.chrome.runtime.sendMessage(message);
  globalThis.chrome = messages();
  answerSectionFiles(async () => null);
  assert.equal(await ask({ target: 'engine', id: '1' }), undefined);
  // There is no document here to draw in, so the answer is an error.
  const answer = await ask({
    target: 'section-file',
    id: '1',
    source: { markdown: '# x', pictures: [], title: 'x' }
  });
  assert.equal(typeof answer.error, 'string');
  globalThis.chrome = messages({ id: 'another extension' });
  answerSectionFiles(async () => null);
  assert.equal(await ask({ target: 'section-file', id: '1' }), undefined);
});
