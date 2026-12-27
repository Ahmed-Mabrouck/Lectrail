/**
 * @file A Redraft in the recorder (capture/engine.js) on another service than Preferences: Hybrid
 * weighs its rewrites by the prices of the service that writes them.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { boot, db, jobs, send, until } from '../support/engine-harness.mjs';
import { loadLecture, playMode } from '../support/lecture-scenarios.mjs';

const { DEFAULTS } = await import('../../extension/shared/settings.js');

/**
 * Starts a Redraft of the 20-minute lecture in Hybrid and answers its first calls with the recorded
 * answers.
 *
 * @param {string} id The lesson's id.
 * @param {'claude'|'openai'} provider The service picked in the dialog.
 * @returns {Promise<string>} Its first 15 calls: a full draft (F), a lean one (l) or a rewrite (R).
 */
async function firstCalls(id, provider) {
  const lecture = loadLecture('seminar'),
    { session } = playMode(lecture, 'realtime'),
    frames = session.frames.map(frame => ({ ...frame, assetKey: `${id}:${frame.id}` }));
  for (const { assetKey } of frames)
    await db.putAsset(assetKey, new Blob([new Uint8Array([1])], { type: 'image/jpeg' }));
  await db.saveSession({ ...structuredClone(session), id, frames, left: true });
  await send('redraft', { sessionId: id, redraft: { mode: 'hybrid', provider } });
  let calls = '';
  const answered = new Set();
  for (;;) {
    const job = await until(
        () => jobs(j => j.sessionId === id && j.payload?.redraft && !answered.has(j.id))[0],
        `call ${calls.length + 1}`
      ),
      { input } = job.payload;
    answered.add(job.id);
    assert.equal(job.provider, provider);
    calls += job.kind === 'rewrite' ? 'R' : input.lean ? 'l' : 'F';
    if (calls.length === 15) break;
    const { summary, questions, ...lean } = lecture.answers[calls.length - 1];
    await db.updateJob(job.id, current => ({
      ...current,
      state: 'running',
      attempts: 1,
      lease: { owner: 'worker', until: Date.now() + 60000 },
      output: { result: input.lean ? lean : { ...lean, summary, questions }, text: '', usage: {} }
    }));
    await send('apply', { jobId: job.id, owner: 'worker' });
  }
  await send('redraft-cancel', { sessionId: id });
  return calls;
}

test('Hybrid tidies in a Redraft by the prices of the service picked for it', async () => {
  // With these models Claude's rewrites cost 20 times its drafts; OpenAI's cost the same.
  await boot({
    provider: 'claude',
    models: {
      ...DEFAULTS.models,
      claude: { ...DEFAULTS.models.claude, interval: 'claude-sonnet-5-5' }
    }
  });
  assert.equal(await firstCalls('on-openai', 'openai'), 'FFFFFFFlllllllR');
  assert.equal(await firstCalls('on-claude', 'claude'), 'F'.repeat(15));
});
