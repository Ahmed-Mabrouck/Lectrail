/**
 * @file The frame budget: no note request carries more than FRAME_BUDGET images, frames over it
 * wait for the next call, and the usage ledger shows how many images each call carried.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DRAFT_RULES,
  FRAME_BUDGET,
  draftDue,
  draftFrames,
  draftPlan
} from '../../extension/capture/live.js';
import { assignHandles, inferenceInput, notePrompt } from '../../extension/ai/inference.js';
import { CSV_COLUMNS, ledgerRow, toCsv } from '../../extension/ai/ledger.js';
import { NOTE_SETTINGS, FRAME_DATA_URL, lessonSession } from '../support/provider-scenarios.mjs';

// The engine's flush loop (engine.js draftLesson) on frames alone: each call takes
// draftFrames(open), builds the request and marks its frames processed, until nothing is due.
function flush(count) {
  const session = {
    ...lessonSession(),
    cues: [],
    frames: Array.from({ length: count }, (_, i) => ({ id: 'fr-' + i, seconds: i })),
    processedFrameIds: [],
    left: true
  };
  assignHandles(session);
  const calls = [];
  for (let guard = 0; guard < 50; guard++) {
    const plan = draftPlan(session, [], 45, { flush: true });
    if (!plan.due) break;
    const images = draftFrames(plan.open).map(f => ({ ...f, dataUrl: FRAME_DATA_URL }));
    const prompt = notePrompt(inferenceInput(plan.open, NOTE_SETTINGS, images));
    calls.push(prompt.images.length);
    session.processedFrameIds.push(...images.map(f => f.id));
  }
  return { calls, session };
}

test('FRAME_BUDGET is 8 and the draft trigger stays at 6', () => {
  assert.equal(FRAME_BUDGET, 8);
  assert.equal(DRAFT_RULES.frames, 6);
});

test('a flush of 20 waiting frames takes several calls of at most 8, each frame sent once', () => {
  const { calls, session } = flush(20);
  assert.deepEqual(calls, [8, 8, 4]);
  assert.deepEqual(
    session.processedFrameIds,
    Array.from({ length: 20 }, (_, i) => 'fr-' + i)
  );
  assert.equal(draftDue(session, 45, { flush: true }), false, 'Nothing is left');
});

test('with at most 8 waiting frames a flush is one call', () => {
  for (const n of [1, 6, 8]) assert.deepEqual(flush(n).calls, [n]);
  assert.deepEqual(flush(9).calls, [8, 1]);
});

test('a forced draft with no captions resends at most 8 latest frames', () => {
  const frames = Array.from({ length: 12 }, (_, i) => ({ id: 'f' + i }));
  const sent = draftFrames({ cues: [], frames, processedFrameIds: frames.map(f => f.id) }, true);
  assert.equal(sent.length, FRAME_BUDGET);
  assert.equal(sent[0].id, 'f4');
});

test('building a request with more than 8 images throws', () => {
  const session = lessonSession();
  assignHandles(session);
  const images = Array.from({ length: 9 }, (_, i) => ({ id: 'x' + i, dataUrl: FRAME_DATA_URL }));
  assert.throws(() => inferenceInput(session, NOTE_SETTINGS, images), /at most 8 images/);
});

test('ledger rows record images; old rows export with 0', () => {
  assert.equal(ledgerRow({ provider: 'claude', model: 'm', images: 7 }, {}).images, 7);
  assert.equal(ledgerRow({ provider: 'claude', model: 'm' }, {}).images, 0);
  const old = ledgerRow({ provider: 'claude', model: 'm' }, {});
  delete old.images;
  const lines = toCsv([old, ledgerRow({ provider: 'claude', model: 'm', images: 5 }, {})]).split(
    '\r\n'
  );
  const at = CSV_COLUMNS.indexOf('images');
  assert.ok(at > 0);
  assert.equal(lines[0].split(',')[at], 'images');
  assert.equal(lines[1].split(',')[at], '0');
  assert.equal(lines[2].split(',')[at], '5');
});
