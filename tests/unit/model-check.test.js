/**
 * @file A withdrawn model (model-check.js): which errors mean it is gone, what replaces it, and the
 * notice shown.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { DEFAULTS, MODEL_DEFAULTS } from '../../extension/shared/settings.js';
import {
  MODEL_NOTICE,
  RETRY_MS,
  createModelCheck,
  modelGone,
  modelNotices,
  noticeText,
  replacementModel
} from '../../extension/ai/model-check.js';
import { createRunner } from '../../extension/background/ai-runner.js';

const settingsWith = change => {
  const settings = structuredClone(DEFAULTS);
  change?.(settings);
  return settings;
};
const { claude, openai } = MODEL_DEFAULTS;

test('only a model the service does not know counts as gone', () => {
  assert.equal(modelGone({ status: 404, code: 'not_found' }), true);
  for (const error of [{ status: 403, code: 'forbidden' }, { status: 429 }, Error('x'), undefined])
    assert.equal(modelGone(error), false);
});

test('a gone model gives way to the step’s default when that costs no more', () => {
  const settings = settingsWith(s => {
    s.models.claude.draft = 'claude-old';
    s.prices['claude-old'] = { input: 1, output: 5, cacheRead: 0.1, cacheWrite: 1.25 };
  });
  const ask = more =>
    replacementModel({
      provider: 'claude',
      step: 'draft',
      model: 'claude-old',
      settings,
      offered: [claude.draft, claude.cleanup],
      ...more
    });
  assert.equal(ask(), claude.draft);
  // Never one the service doesn't list either.
  assert.equal(ask({ offered: ['claude-new'] }), '');
  // Never a costlier one, though it is the only one offered.
  assert.equal(ask({ offered: [claude.cleanup] }), '');
});

test('a gone default never moves a cheap step to a costlier model', () => {
  const settings = settingsWith();
  assert.equal(
    replacementModel({
      provider: 'claude',
      step: 'draft',
      model: claude.draft,
      settings,
      offered: [claude.cleanup]
    }),
    ''
  );
  // The other way is fine: the cheap model takes over from the strong one.
  assert.equal(
    replacementModel({
      provider: 'claude',
      step: 'cleanup',
      model: claude.cleanup,
      settings,
      offered: [claude.draft]
    }),
    claude.draft
  );
});

test('without a known price on both sides nothing is chosen', () => {
  const settings = settingsWith(s => (s.models.claude.draft = 'claude-old'));
  const ask = () =>
    replacementModel({
      provider: 'claude',
      step: 'draft',
      model: 'claude-old',
      settings,
      offered: [claude.draft]
    });
  assert.equal(ask(), '', 'the gone model has no price');
  settings.prices['claude-old'] = { input: 1, output: 5, cacheRead: 1, cacheWrite: 2 };
  assert.equal(ask(), claude.draft);
  delete settings.prices[claude.draft];
  assert.equal(ask(), '', 'the replacement has no price');
});

test('a higher price for long requests counts as costlier', () => {
  const settings = settingsWith(s => {
    s.models.claude.draft = 'claude-flat';
    // Flat, and as cheap as the default is for short requests only.
    s.prices['claude-flat'] = { ...s.prices[claude.draft], longInput: 0.1, longOutput: 0.5 };
  });
  assert.equal(
    replacementModel({
      provider: 'claude',
      step: 'draft',
      model: 'claude-flat',
      settings,
      offered: [claude.draft]
    }),
    ''
  );
});

test('embeddings are never replaced, and transcription only by its own default', () => {
  const settings = settingsWith(s => {
    s.models.openai.search = 'embedding-old';
    s.models.openai.transcription = 'transcribe-old';
    s.prices['embedding-old'] = { input: 9 };
    s.prices['transcribe-old'] = { perMinute: 0.006 };
  });
  const offered = Object.values(openai);
  assert.equal(
    replacementModel({
      provider: 'openai',
      step: 'search',
      model: 'embedding-old',
      settings,
      offered
    }),
    ''
  );
  const transcription = () =>
    replacementModel({
      provider: 'openai',
      step: 'transcription',
      model: 'transcribe-old',
      settings,
      offered
    });
  assert.equal(transcription(), openai.transcription);
  settings.prices['transcribe-old'] = { perMinute: 0.001 };
  assert.equal(transcription(), '');
});

function check({ models = [], fail } = {}) {
  const records = new Map(),
    said = [];
  let time = 1000,
    lists = 0;
  const made = createModelCheck({
    store: {
      get: async key => records.get(key),
      put: async (key, value) => records.set(key, value)
    },
    listModels: async () => {
      lists++;
      if (fail) throw Error('offline');
      return models.map(id => ({ id }));
    },
    status: async (text, error) => void said.push([text, error]),
    now: () => time
  });
  return { ...made, records, said, lists: () => lists, wait: ms => (time += ms) };
}
const gone = settings => ({
  provider: 'claude',
  step: 'cleanup',
  model: claude.cleanup,
  failed: claude.cleanup,
  settings,
  apiKey: 'test',
  error: Object.assign(Error('HTTP 404'), { status: 404 })
});

test('a replacement is said, remembered for a day, and never saved as your choice', async () => {
  const settings = settingsWith(),
    c = check({ models: [claude.draft] });
  assert.equal(await c.current('claude', claude.cleanup), claude.cleanup);
  assert.equal(await c.replace(gone(settings)), claude.draft);
  assert.match(c.said[0][0], /no longer offers claude-sonnet-5-5\. Lectrail uses claude-haiku-5-5/);
  assert.equal(await c.current('claude', claude.cleanup), claude.draft);
  assert.equal(settings.models.claude.cleanup, claude.cleanup);
  assert.deepEqual([...c.records.keys()], [MODEL_NOTICE]);
  c.wait(RETRY_MS);
  assert.equal(await c.current('claude', claude.cleanup), claude.cleanup, 'asked again');
});

test('without a replacement the task stops with what to do; an unread list keeps the first error', async () => {
  const none = check({ models: ['claude-new'] });
  await assert.rejects(none.replace(gone(settingsWith())), error => {
    assert.equal(error.retryable, false);
    assert.match(error.message, /wait until you choose another/);
    return true;
  });
  const offline = check({ fail: true });
  await assert.rejects(offline.replace(gone(settingsWith())), /HTTP 404/);
  assert.equal(offline.records.size, 0);
});

test('a notice goes once you chose another model, and after a day', () => {
  const settings = settingsWith(),
    notice = {
      provider: 'claude',
      model: claude.cleanup,
      step: 'cleanup',
      using: claude.draft,
      at: 0
    },
    record = { [`claude:${claude.cleanup}`]: notice };
  assert.deepEqual(modelNotices(record, settings, 1), [notice]);
  assert.deepEqual(modelNotices(record, settings, RETRY_MS), []);
  settings.models.claude.cleanup = settings.models.claude.escalation = claude.draft;
  assert.deepEqual(modelNotices(record, settings, 1), []);
  assert.deepEqual(modelNotices(undefined, settings, 1), []);
  assert.match(noticeText({ ...notice, using: '' }), /no model you have a price for/);
});

// The runner around it: a question asked while the saved model is gone.
function running({ offered, model = claude.tutor, price } = {}) {
  const settings = settingsWith(s => {
      s.models.claude.tutor = model;
      if (price) s.prices[model] = price;
    }),
    records = new Map([['settings', settings]]),
    calls = [],
    ledger = [],
    counted = { requests: 0, failures: 0 };
  const runner = createRunner({
    store: {
      get: async key => records.get(key),
      put: async (key, value) => void records.set(key, value),
      jobs: async () => [],
      assertBudget: async () => {},
      reserveRequest: async () => void counted.requests++,
      recordUsage: async u => void (counted.failures += u.failures || 0),
      appendLedger: async row => void ledger.push(row)
    },
    getKey: async () => 'test-key',
    providers: {
      listModels: async () => (calls.push('list'), offered.map(id => ({ id }))),
      generate: async ({ model }) => {
        calls.push(model);
        if (!offered.includes(model))
          throw Object.assign(Error('Claude returned HTTP 404'), {
            status: 404,
            code: 'not_found',
            retryable: false
          });
        return { result: { answer: 'Yes.' }, usage: { input: 10, output: 5 } };
      }
    }
  });
  const ask = () =>
    runner.request('tutor', { input: { question: 'Why?', sources: [], history: [] } });
  return { ask, calls, ledger, counted, records, settings };
}

test('a question goes on with the replacement: one request counted, its model in the usage', async () => {
  const r = running({
    model: 'claude-old',
    offered: [claude.draft],
    price: { input: 1, output: 5, cacheRead: 1, cacheWrite: 2 }
  });
  assert.equal((await r.ask()).result.answer, 'Yes.');
  assert.deepEqual(r.calls, ['claude-old', 'list', claude.draft]);
  assert.deepEqual(r.counted, { requests: 1, failures: 0 });
  assert.equal(r.ledger.length, 1);
  assert.equal(r.ledger[0].model, claude.draft);
  assert.equal(r.settings.models.claude.tutor, 'claude-old', 'the saved choice stays');
  // The next one goes straight to it.
  await r.ask();
  assert.deepEqual(r.calls.slice(3), [claude.draft]);
});

test('with nothing as cheap on offer the question is refused with what to do, and costs nothing', async () => {
  const r = running({ offered: [claude.cleanup] });
  await assert.rejects(r.ask(), /wait until you choose another/);
  assert.deepEqual(r.calls, [claude.tutor, 'list']);
  assert.equal(r.ledger.length, 0);
  assert.equal(r.counted.failures, 1);
});
