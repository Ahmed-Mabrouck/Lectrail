/**
 * @file Region snips and the learner's own screenshots. The snip's crop math,
 * its place in the frame budget, and the rule that a screenshot or snip they take always reaches
 * the note: beside the nearest bullet when there are notes, listed by time when Note mode is Off.
 * The overlay and the engine's crop of a real canvas stream are in tests/browser/browser-smoke.mjs.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import {
  FRAME_BUDGET,
  SCREEN_TEXT,
  SNIP_MIN,
  SNIP_TEXT,
  cropArea,
  draftDue,
  draftFrames,
  snipArea
} from '../../extension/capture/live.js';
import {
  OWN_FRAMES,
  hasNotes,
  noteCoverage,
  noteScreenshots,
  ownFrame,
  renderLesson
} from '../../extension/notes/core.js';
import { inferenceInput, notePrompt, placeImages } from '../../extension/ai/inference.js';
import { captureReport } from '../../extension/capture/capture-report.js';
import { courseHtml, courseMarkdown, saveToVault } from '../../extension/library/vault.js';
import { DEFAULTS } from '../../extension/shared/settings.js';
import { FRAME, loadLecture, playRecorded } from '../support/lecture-scenarios.mjs';

const read = path => readFile(new URL(path, import.meta.url), 'utf8');

// The side panel docked (browser smoke's geometry): the tab is 600×800 CSS px and tab capture
// letterboxes it in an 800×450 frame, at scale 0.5625 with 231.25 px bars on each side.
const docked = {
  player: { x: 0, y: 100, width: 600, height: 337.5 },
  viewport: { width: 600, height: 800 },
  frame: { width: 800, height: 450 }
};

test('a snip is cut from the frame with cropArea’s math, clipped to the player', () => {
  const { player, viewport, frame } = docked,
    code = { x: 100, y: 150, width: 200, height: 100 };
  const area = snipArea(code, player, viewport, frame);
  // Page pixels to frame pixels: one scale, plus the letterbox offset.
  assert.deepEqual(area, {
    sx: 231.25 + 100 * 0.5625,
    sy: 150 * 0.5625,
    sw: 200 * 0.5625,
    sh: 100 * 0.5625,
    width: 113,
    height: 56
  });
  assert.deepEqual(area, cropArea(code, viewport, frame, undefined, { width: 1, height: 1 }));
  // A rectangle that runs past the player keeps only the player's part.
  assert.deepEqual(
    snipArea({ x: -50, y: 50, width: 250, height: 150 }, player, viewport, frame),
    snipArea({ x: 0, y: 100, width: 200, height: 100 }, player, viewport, frame)
  );
  // Too small to be meant, outside the player, or the player out of view: nothing is cut.
  assert.equal(
    snipArea({ x: 10, y: 120, width: SNIP_MIN - 1, height: 40 }, ...Object.values(docked)),
    null
  );
  assert.equal(
    snipArea({ x: 10, y: 500, width: 100, height: 100 }, ...Object.values(docked)),
    null
  );
  assert.equal(
    snipArea(code, { ...player, y: 600 }, viewport, frame),
    null,
    'a player partly below the fold'
  );
  assert.equal(
    snipArea({ x: 1, y: Number.NaN, width: 20, height: 20 }, player, viewport, frame),
    null
  );
});

test('a snip is never larger than the full frame of the player it was cut from', () => {
  const players = [
    // A 1080p player stored at 1280×720, a portrait player, and a small one stored as it is.
    { player: { x: 0, y: 0, width: 1920, height: 1080 }, viewport: { width: 1920, height: 1080 } },
    { player: { x: 300, y: 0, width: 600, height: 900 }, viewport: { width: 1200, height: 900 } },
    { player: { x: 20, y: 40, width: 480, height: 270 }, viewport: { width: 800, height: 600 } }
  ];
  let seed = 7;
  const random = () => (seed = (seed * 16807) % 2147483647) / 2147483647;
  for (const { player, viewport } of players) {
    const frame = viewport,
      full = cropArea(player, viewport, frame);
    for (let i = 0; i < 200; i++) {
      const x = player.x + random() * player.width,
        y = player.y + random() * player.height,
        snip = { x, y, width: random() * player.width, height: random() * player.height },
        area = snipArea(snip, player, viewport, frame);
      if (!area) continue;
      assert.ok(area.width <= full.width && area.height <= full.height, JSON.stringify(area));
      assert.ok(area.width <= 1280 && area.height <= 720);
      // Never scaled up: at most one stored pixel per frame pixel.
      assert.ok(area.width <= Math.ceil(area.sw) && area.height <= Math.ceil(area.sh));
    }
  }
  // A small code region of a 1080p player keeps its full detail.
  const sharp = snipArea(
    { x: 600, y: 400, width: 600, height: 300 },
    players[0].player,
    players[0].viewport,
    players[0].viewport
  );
  assert.deepEqual([sharp.width, sharp.height], [600, 300]);
});

test('a snip rides with the next draft like a screenshot, within the 8-image budget', () => {
  const frames = Array.from({ length: FRAME_BUDGET }, (_, i) => ({
    id: 'auto-' + i,
    seconds: i * 10,
    capturedAt: i * 10000
  }));
  const snip = { id: 'snip', seconds: 95, capturedAt: 95000, reason: OWN_FRAMES.snip },
    lesson = { cues: [], frames: [...frames, snip], processedFrameIds: [] };
  const sent = draftFrames(lesson);
  assert.equal(sent.length, FRAME_BUDGET);
  assert.ok(!sent.includes(snip), 'over the budget it waits for the next draft');
  lesson.processedFrameIds = sent.map(f => f.id);
  assert.deepEqual(draftFrames(lesson), [snip]);
  // Like a screenshot, it starts a draft only after a quiet stretch or with enough company.
  const alone = { cues: [], frames: [snip], processedFrameIds: [], lastCueAt: 90000 };
  assert.equal(draftDue(alone, 45, { now: 100000 }), false);
  assert.equal(draftDue(alone, 45, { now: 116000 }), true);
  // The request carries the frame as any other: its id and time, never that it is yours.
  const session = {
    id: 'lesson',
    lesson: 'Lesson',
    course: 'Course',
    cues: [{ id: 'c', start: 90, end: 96, text: 'Here is the code.' }],
    frames: [snip],
    result: null
  };
  const plain = notePrompt(
      inferenceInput(session, DEFAULTS, [{ id: 'snip', seconds: 95, dataUrl: FRAME }])
    ),
    unmarked = notePrompt(
      inferenceInput({ ...session, frames: [{ ...snip, reason: undefined }] }, DEFAULTS, [
        { id: 'snip', seconds: 95, dataUrl: FRAME }
      ])
    );
  assert.deepEqual(plain, unmarked, 'no prompt change: the same request as an automatic frame');
  assert.doesNotMatch(JSON.stringify(plain), /Region snip|Manual capture/);
});

test('a screenshot or snip the AI skipped still appears in the note, beside the nearest bullet', () => {
  const { session } = playRecorded(loadLecture('demo'));
  const skipped = ['frame-demo-037', 'frame-demo-110'];
  for (const id of skipped)
    assert.ok(!session.result.screenshots.some(f => f.id === id), id + ' was not chosen');
  const before = renderLesson(session);
  for (const id of skipped) assert.ok(!before.includes(id));
  session.frames.find(f => f.id === skipped[0]).reason = OWN_FRAMES.snip;
  session.frames.find(f => f.id === skipped[1]).reason = OWN_FRAMES.manual;
  const md = renderLesson(session),
    lines = md.split('\n');
  // The snip at 0:37 is in "Working with the assistant" (0:27), after the bullet nearest it.
  const snipAt = lines.findIndex(l => l.includes('frame-demo-037.jpg'));
  assert.equal(lines[snipAt], '![[frame-demo-037.jpg|My snip]]', 'an Obsidian embed');
  assert.match(
    lines[snipAt + 2],
    /^\[\\\[0:37\\\]\]\(.*lt=37\) \*My snip\*$/,
    'its moment and caption'
  );
  assert.match(
    lines.findLast((l, i) => i < snipAt && l.startsWith('### ')),
    /^### Working .*\(.*lt=27\)$/
  );
  assert.match(lines[snipAt - 2], /^- It drafts \*\*plans\*\*/);
  // The screenshot at 1:50 is in the section that starts at 1:36, after the part whose cues are
  // nearest it (placeImages).
  const shotAt = lines.findIndex(l => l.includes('frame-demo-110.jpg'));
  assert.match(
    lines.findLast((l, i) => i < shotAt && l.startsWith('### ')),
    /^### Asking .*lt=96\)$/
  );
  const section = session.result.sections.find(s => s.seconds === 96),
    placed = placeImages(
      section,
      noteScreenshots(session).filter(f => f.sectionId === section.id),
      session
    );
  const home = placed.parts.find(p => p.images.some(i => i.id === skipped[1]));
  assert.ok(lines[shotAt - 2].length && home.text.endsWith(lines[shotAt - 2]));
  // Everything else is as it was: the AI's own images and every line of text, in order (an image
  // between two bullets puts a blank line between them, as image placement does).
  const strip = text =>
    text
      .split('\n')
      .filter(
        line =>
          line && !skipped.some(id => line.includes(id)) && !/ \*My (snip|screenshot)\*$/.test(line)
      )
      .join('\n');
  assert.equal(strip(md), strip(before));
  // They count as in the note: not unused in the coverage line or the capture report.
  session.unusedFrameIds = [...new Set([...(session.unusedFrameIds || []), ...skipped])];
  const counts = () => [noteCoverage(session).unusedFrames, captureReport({ session }).frames];
  const [unused, frames] = counts();
  for (const id of skipped) session.frames.find(f => f.id === id).reason = undefined;
  const [unusedBefore, framesBefore] = counts();
  assert.equal(unused, unusedBefore - 2);
  assert.equal(frames.inNote, framesBefore.inNote + 2);
  assert.equal(frames.unused, framesBefore.unused - 2);
  session.frames.find(f => f.id === skipped[1]).reason = OWN_FRAMES.manual;
  // One the learner excluded stays out.
  session.frames.find(f => f.id === skipped[1]).excluded = true;
  assert.ok(!renderLesson(session).includes(skipped[1]));
});

// A lesson recorded with Note mode Off: captions and screenshots, no AI notes.
function captureOnly() {
  const blob = new Blob(['image'], { type: 'image/jpeg' });
  return {
    id: 'session-off',
    course: 'Course',
    courseId: 'abc',
    lesson: 'Lesson',
    lessonId: 'xyz',
    platform: 'udemy',
    order: 1,
    url: 'https://www.udemy.com/course/abc/learn/lecture/1#overview',
    duration: 300,
    updated: '2026-12-02',
    cues: [{ id: 'c1', start: 0, end: 10, text: 'Hello.' }],
    frames: [
      { id: 'frame-auto', seconds: 5, reason: 'Visual change candidate', blob },
      { id: 'frame-snip', seconds: 142.4, reason: OWN_FRAMES.snip, blob },
      { id: 'frame-shot', seconds: 61, reason: OWN_FRAMES.manual, blob },
      { id: 'frame-gone', seconds: 90, reason: OWN_FRAMES.manual, excluded: true, blob }
    ],
    result: null,
    personalNotes: ''
  };
}

test('with Note mode Off the note lists your screenshots by time, each with its time link', () => {
  const s = captureOnly();
  assert.equal(hasNotes(s), true, 'a screenshot you took makes a note');
  assert.equal(hasNotes({ ...s, frames: s.frames.filter(f => !ownFrame(f)) }), false);
  const md = renderLesson(s),
    list = md.slice(md.indexOf('## My screenshots'), md.indexOf('## My notes'));
  assert.equal(
    list,
    '## My screenshots\n\n' +
      '- [1:01](https://www.udemy.com/course/abc/learn/lecture/1#overview?lt=61) ![[frame-shot.jpg|My screenshot]]\n' +
      '- [2:22](https://www.udemy.com/course/abc/learn/lecture/1#overview?lt=142) ![[frame-snip.jpg|My snip]]\n\n'
  );
  assert.doesNotMatch(md, /frame-auto|frame-gone/, 'only yours, and not one you excluded');
  // The learner's own notes stay below them.
  s.personalNotes = 'Check the snip.';
  assert.match(
    renderLesson(s),
    /## My screenshots[\s\S]*## My notes\n\n<!-- lectrail:personal:start -->\nCheck the snip\./
  );
});

test('the vault gets your screenshots’ images; the printable export shows them; the source pack does not link them', async () => {
  const files = new Map();
  class Directory {
    constructor(path = '') {
      this.path = path;
    }
    async queryPermission() {
      return 'granted';
    }
    async getDirectoryHandle(name) {
      return new Directory(this.path + name + '/');
    }
    async getFileHandle(name, options = {}) {
      const path = this.path + name;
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
  globalThis.FileReader ??= class {
    readAsDataURL(blob) {
      blob.arrayBuffer().then(b => {
        this.result = 'data:image/jpeg;base64,' + Buffer.from(b).toString('base64');
        this.onload();
      });
    }
  };
  const s = captureOnly();
  await saveToVault(new Directory(), DEFAULTS, s, [s]);
  const images = [...files.keys()].filter(p => p.endsWith('.jpg')).map(p => p.split('/').pop());
  assert.deepEqual(images.sort(), ['frame-shot.jpg', 'frame-snip.jpg']);
  const html = await courseHtml([s], 'Course');
  assert.equal(html.match(/<figure>/g)?.length, 2);
  assert.match(html, /My snip — <a href="[^"]*lt=142">2:22<\/a>/);
  assert.doesNotMatch(courseMarkdown([s], 'Course'), /Attachments\/|!\[\[/);
});

test('a snip on a blocked player says why, in the screenshot button’s words', () => {
  assert.equal(
    SNIP_TEXT.blocked,
    SCREEN_TEXT.manualBlocked.replace('so none can be taken', 'so no region can be snipped')
  );
  assert.match(SNIP_TEXT.black, /^Snip skipped: the picture is black\.$/);
  assert.match(SNIP_TEXT.ad, /^Snip skipped: an ad is playing\.$/);
});

test('Alt+Shift+R snips from anywhere in the browser, beside a Snip region button', async () => {
  const manifest = JSON.parse(await read('../../extension/manifest.json'));
  assert.deepEqual(manifest.commands, {
    'snip-region': {
      suggested_key: { default: 'Alt+Shift+R' },
      description: '__MSG_snipRegion__'
    }
  });
  const english = JSON.parse(await read('../../extension/_locales/en/messages.json'));
  assert.equal(english.snipRegion.message, 'Snip a region of the lesson player');
  const background = await read('../../extension/background/background.js'),
    workbench = await read('../../extension/ui/workbench.js'),
    html = await read('../../extension/workbench.html');
  assert.match(background, /const SNIP_COMMAND = 'snip-region'/);
  assert.match(background, /chrome\.commands\?\.onCommand\.addListener/);
  // The study window's own shortcuts (Alt+Shift+S, T and F) don't take R.
  assert.deepEqual([...workbench.matchAll(/key === 'Key(\w)'/g)].map(m => m[1]).sort(), [
    'F',
    'S',
    'T'
  ]);
  assert.match(html, /<button id="manual"[^>]*>Capture screenshot<\/button><button id="snip"/);
  assert.match(
    html,
    /<dt>Snip a region of the player<\/dt><dd><kbd>Alt<\/kbd> \+ <kbd>Shift<\/kbd> \+ <kbd>R<\/kbd>/
  );
  // The panel shows the same images as the vault note.
  assert.match(workbench, /images = noteScreenshots\(session\b/);
});
