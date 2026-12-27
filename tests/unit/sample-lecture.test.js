/**
 * @file The sample lecture (sample-lecture.js): its note passes the checks a real answer passes,
 * and it is never part of the library.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { extensionFiles, readExtension as read } from '../../scripts/extension-files.mjs';
import {
  SAMPLE,
  SAMPLE_PAGE,
  SAMPLE_RECORD,
  sampleAt
} from '../../extension/notes/sample-lecture.js';
import { renderLesson, validateResult } from '../../extension/notes/core.js';

// db.js opens IndexedDB when imported; the stub never opens a database.
globalThis.indexedDB ??= { open: () => ({}) };
const { portableKey } = await import('../../extension/library/backup.js');

test('the sample note passes the checks a real answer passes', () => {
  assert.doesNotThrow(() => validateResult(SAMPLE.result, SAMPLE));
  const note = renderLesson(SAMPLE);
  assert.match(note, /Binary search/);
  for (const section of SAMPLE.result.sections) assert.ok(note.includes(section.heading));
});

test('the sample’s captions, screenshots and note agree with each other', () => {
  const { cues, frames, duration, result } = SAMPLE;
  for (const [i, cue] of cues.entries()) {
    assert.ok(cue.start < cue.end && cue.end <= duration, cue.text);
    if (i) assert.ok(cue.start >= cues[i - 1].start, cue.text);
  }
  assert.equal(new Set([...cues, ...frames].map(x => x.id)).size, cues.length + frames.length);
  for (const frame of frames) {
    assert.ok(frame.seconds < duration);
    assert.match(read(frame.file), /^<svg /);
  }
  for (const image of result.screenshots) assert.ok(frames.some(f => f.id === image.id));
});

test('the replay only ever adds, and ends on the whole lecture', () => {
  let before = sampleAt(0);
  assert.equal(before.finished, false);
  assert.equal(before.sections.length, 0);
  for (let at = 1; at <= SAMPLE.duration; at++) {
    const now = sampleAt(at);
    for (const part of ['cues', 'frames', 'sections'])
      assert.ok(now[part].length >= before[part].length, `${part} at ${at}`);
    before = now;
  }
  assert.equal(before.finished, true);
  assert.equal(before.cues.length, SAMPLE.cues.length);
  assert.equal(before.frames.length, SAMPLE.frames.length);
  assert.equal(before.sections.length, SAMPLE.result.sections.length);
});

test('the sample is never a lesson: one record of its own, in no backup', () => {
  assert.equal(portableKey(SAMPLE_RECORD), false);
  const page = read('ui/sample.js');
  // It writes through one helper only, and reaches no lesson, usage, task or network code.
  assert.deepEqual(page.match(/\bput\([^,]+/g), ['put(SAMPLE_RECORD']);
  assert.doesNotMatch(page, /saveSession|enqueue|sendMessage|ledger|fetch\(|vault\.js/);
  // No module but the page and the window's help knows about it.
  const users = extensionFiles('.js').filter(f => /\/sample-lecture\.js'/.test(read(f)));
  assert.deepEqual(users, ['ui/guidance.js', 'ui/sample.js']);
  assert.equal(SAMPLE_PAGE, 'sample.html');
});

test('the sample’s drawings and page load nothing from elsewhere', () => {
  for (const file of ['sample.html', 'styles/sample.css', ...SAMPLE.frames.map(f => f.file)])
    assert.doesNotMatch(
      read(file).replaceAll('http://www.w3.org/2000/svg', ''),
      /https?:|<script(?! type="module" src="ui\/sample\.js")|@import/,
      file
    );
});
