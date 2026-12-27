/**
 * @file Timestamp links seek the lecture's own player (note-links.js).
 */
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  findLessonTab,
  openMoment,
  seekPlayer,
  seekRequest,
  seekable
} from '../../extension/notes/note-links.js';

const LESSON = 'https://www.udemy.com/course/c/learn/lecture/42#overview';
const tab = (id, url) => ({ id, url, windowId: 1 });

test('the recorded tab is used while it still shows the lesson', () => {
  const tabs = [tab(1, 'https://www.udemy.com/course/c/learn/lecture/42#notes'), tab(2, LESSON)];
  assert.equal(findLessonTab(tabs, LESSON, 1).id, 1);
});

test('another tab showing the lesson stands in when the recorded one moved on or closed', () => {
  const moved = [tab(1, 'https://www.udemy.com/course/c/learn/lecture/43'), tab(2, LESSON)];
  assert.equal(findLessonTab(moved, LESSON, 1).id, 2);
  assert.equal(findLessonTab([tab(2, LESSON)], LESSON, 1).id, 2);
});

test('no tab shows the lesson: nothing is found', () => {
  assert.equal(findLessonTab([tab(1, 'https://example.com/')], LESSON, 1), null);
  assert.equal(findLessonTab([], LESSON, null), null);
});

test('a recorded tab whose address is unreadable is trusted, another one is not', () => {
  assert.equal(findLessonTab([{ id: 1 }], LESSON, 1).id, 1);
  assert.equal(findLessonTab([{ id: 1 }], LESSON, 2), null);
});

test('YouTube lessons match by video, whatever the time or playlist in the address', () => {
  const url = 'https://www.youtube.com/watch?v=abc&list=p';
  const tabs = [
    tab(1, 'https://www.youtube.com/watch?v=other'),
    tab(2, 'https://www.youtube.com/watch?v=abc&t=90s')
  ];
  assert.equal(findLessonTab(tabs, url, null).id, 2);
});

test('the seek request carries whole seconds and the link to fall back on', () => {
  assert.deepEqual(seekRequest({ url: LESSON }, 90.7, 5, 'https://x/#lt=90'), {
    url: LESSON,
    seconds: 90,
    tabId: 5,
    link: 'https://x/#lt=90',
    length: null
  });
  // Another site may tell two lessons apart by `t` only: the video's length goes along.
  assert.equal(seekRequest({ url: LESSON, platform: 'web', duration: 61 }, 5, 1, '').length, 61);
  assert.equal(seekRequest({ url: LESSON }, -3, 0, '').seconds, 0);
});

test('only recorded videos are seekable', () => {
  assert.equal(seekable({}), true);
  assert.equal(seekable({ sourceKind: 'video' }), true);
  assert.equal(seekable({ sourceKind: 'pdf' }), false);
});

test('a link with no lesson tab opens as a tab, one with a tab opens nothing', async () => {
  const opened = [];
  const request = seekRequest({ url: LESSON }, 30, 1, 'https://x/#lt=30');
  const open = url => opened.push(url);
  assert.equal(
    await openMoment(request, { ask: async () => ({ found: true, seeked: true }), open }),
    true
  );
  assert.deepEqual(opened, []);
  assert.equal(await openMoment(request, { ask: async () => ({ found: false }), open }), false);
  await openMoment(request, {
    ask: async () => {
      throw Error('worker asleep');
    },
    open
  });
  assert.deepEqual(opened, ['https://x/#lt=30', 'https://x/#lt=30']);
});

test('seekPlayer moves the biggest visible video and clamps to its length', () => {
  const video = (w, h, duration) => ({ clientWidth: w, clientHeight: h, duration, currentTime: 0 });
  const small = video(10, 10, 100),
    big = video(640, 360, 100),
    hidden = video(0, 0, 100);
  globalThis.document = { querySelectorAll: () => [small, hidden, big] };
  try {
    assert.equal(seekPlayer(90), true);
    assert.equal(big.currentTime, 90);
    assert.equal(small.currentTime, 0);
    seekPlayer(500);
    assert.ok(big.currentTime <= 100 && big.currentTime > 99);
    // Another lesson's video stays where it is.
    assert.equal(seekPlayer(30, 240), false);
    assert.ok(big.currentTime > 99);
    assert.equal(seekPlayer(30, 101), true);
    assert.equal(big.currentTime, 30);
    globalThis.document = { querySelectorAll: () => [hidden] };
    assert.equal(seekPlayer(5), false);
  } finally {
    delete globalThis.document;
  }
});
