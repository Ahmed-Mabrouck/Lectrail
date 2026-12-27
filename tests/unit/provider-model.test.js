/**
 * @file The data behind Preferences → AI notes (provider-model.js): model options, budget meter and
 * form values.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULTS,
  MODEL_DEFAULTS,
  PRICE_DEFAULTS,
  STEPS,
  settingsFrom,
  resetModels
} from '../../extension/shared/settings.js';
import { ledgerRow } from '../../extension/ai/ledger.js';
import {
  STEP_LABELS,
  applyAiValues,
  meterInfo,
  modelFits,
  modelOptions,
  periodLabel,
  providerUsage,
  stepsFor,
  unpricedModels,
  unpricedWarning,
  valuesFromSettings
} from '../../extension/ai/provider-model.js';

const at = (y, m, d, h = 12) => new Date(y, m - 1, d, h).getTime();
const withBudget = (provider, credit, extra = {}) =>
  settingsFrom({ budgets: { [provider]: { credit, ...extra } } });
const values = (settings = settingsFrom({})) => valuesFromSettings(settings);

test('steps use the plain labels, in order, and Claude transcription uses the OpenAI key', () => {
  assert.deepEqual(
    stepsFor('openai').map(s => s.label),
    [
      'Live drafts',
      'Interval notes and rewrites',
      'Lecture cleanup',
      'Code-heavy escalation',
      'Tutor',
      'Semantic search',
      'Transcription fallback'
    ]
  );
  const claude = stepsFor('claude');
  assert.deepEqual(
    claude.map(s => s.step),
    STEPS
  );
  assert.deepEqual(
    claude.filter(s => s.usesOpenAiKey).map(s => s.step),
    ['transcription']
  );
  assert.equal(
    stepsFor('openai').some(s => s.usesOpenAiKey),
    false
  );
  assert.deepEqual(Object.keys(STEP_LABELS), STEPS);
  assert.throws(() => stepsFor('gemini'), /provider/);
});

test('model options always include the default and the current value, with a list marking', () => {
  const available = [
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' }
  ];
  const none = modelOptions({ provider: 'claude', step: 'draft', current: 'claude-haiku-5-5' });
  assert.deepEqual(
    none.map(o => o.value),
    ['claude-haiku-5-5']
  );
  assert.equal(none[0].label, 'claude-haiku-5-5, default');
  const listed = modelOptions({
    provider: 'claude',
    step: 'draft',
    current: 'claude-custom-1',
    available
  });
  assert.deepEqual(
    listed.map(o => o.value),
    ['claude-haiku-5-5', 'claude-custom-1', 'claude-opus-5-5']
  );
  assert.equal(listed[0].label, 'Claude Haiku 5.5 (claude-haiku-5-5), default');
  assert.equal(listed[1].label, 'claude-custom-1, not in your model list');
  assert.equal(listed[2].label, 'Claude Opus 5.5 (claude-opus-5-5)');
  // A default that the list lacks is still offered.
  const missingDefault = modelOptions({
    provider: 'claude',
    step: 'cleanup',
    current: 'claude-opus-5-5',
    available
  });
  assert.equal(missingDefault[0].value, 'claude-sonnet-5-5');
  assert.equal(missingDefault[0].listed, false);
  assert.equal(new Set(missingDefault.map(o => o.value)).size, missingDefault.length);
});

test('OpenAI lists keep embedding and audio models out of the note steps, and the reverse', () => {
  const available = [
    'gpt-6-sol',
    'text-embedding-3-small',
    'gpt-4o-mini-transcribe',
    'whisper-1'
  ].map(id => ({ id, name: id }));
  const ids = step =>
    modelOptions({ provider: 'openai', step, current: MODEL_DEFAULTS.openai[step], available }).map(
      o => o.value
    );
  assert.deepEqual(ids('cleanup'), ['gpt-6-sol']);
  assert.deepEqual(ids('search'), ['text-embedding-3-small']);
  assert.deepEqual(ids('transcription'), ['gpt-4o-mini-transcribe', 'whisper-1']);
  assert.equal(modelFits('claude', 'draft', 'anything'), true);
  assert.equal(modelFits('openai', 'draft', 'gpt-image-1'), false);
});

test('meter: no budget, OK, warning at 80%, paused at 100% with the resume date', () => {
  const now = at(2026, 11, 26);
  const none = meterInfo({ settings: settingsFrom({}), provider: 'claude', spent: 5, now });
  assert.deepEqual([none.state, none.label, none.meter], ['none', 'No budget', 0]);
  assert.match(none.text, /Enter your Claude credit to start AI notes/);
  assert.match(none.text, /Captions, screenshots and your notes keep working/);

  const settings = withBudget('claude', 10, { resetDay: 5 }); // cap = 9.50
  const ok = meterInfo({ settings, provider: 'claude', spent: 4.75, now });
  assert.deepEqual([ok.state, ok.label, ok.meter], ['ok', 'OK', 50]);
  assert.equal(ok.text, '$4.75 of $9.50 used (50%). Resets on 5 Dec 2026.');

  const justUnder = meterInfo({ settings, provider: 'claude', spent: 7.5, now });
  assert.equal(justUnder.state, 'ok');
  const warn = meterInfo({ settings, provider: 'claude', spent: 7.6, now });
  assert.deepEqual([warn.state, warn.label], ['warn', 'Near the cap']);
  assert.match(warn.text, /\$7\.60 of \$9\.50 used \(80%\)\. AI notes pause for Claude at 100%/);

  const paused = meterInfo({ settings, provider: 'claude', spent: 9.5, now });
  assert.deepEqual(
    [paused.state, paused.label, paused.meter],
    ['paused', 'Paused until 5 Dec 2026', 100]
  );
  assert.equal(
    paused.text,
    '$9.50 of $9.50 used. AI notes are paused for Claude. Captions, screenshots and your notes keep working.'
  );
  assert.equal(meterInfo({ settings, provider: 'claude', spent: 50, now }).meter, 100);
  // The reset day moves the resume date: day 1 resumes on the 1st of next month.
  const first = meterInfo({
    settings: withBudget('openai', 10),
    provider: 'openai',
    spent: 99,
    now
  });
  assert.match(first.label, /until 1 Dec 2026/);
  assert.match(first.text, /OpenAI/);
});

test('period label ends the day before the next reset', () => {
  assert.equal(periodLabel(1, at(2026, 11, 26)), '1 Nov 2026 to 30 Nov 2026');
  assert.equal(periodLabel(15, at(2026, 11, 10)), '15 Oct 2026 to 14 Nov 2026');
});

test('provider usage counts only the provider and its own budget period', () => {
  const settings = withBudget('claude', 10, { resetDay: 15 });
  const prices = settings.prices;
  const row = (provider, model, when, usage) =>
    ledgerRow(
      { at: when, provider, model, step: 'draft', course: 'C', lecture: 'L', usage },
      prices
    );
  const rows = [
    row('claude', 'claude-sonnet-5-5', at(2026, 11, 20), { input: 1_000_000, output: 0 }), // $2
    row('claude', 'claude-sonnet-5-5', at(2026, 11, 10), { input: 1_000_000, output: 0 }), // last period
    row('openai', 'gpt-6-sol', at(2026, 11, 20), { input: 1_000_000, output: 0 }),
    row('claude', 'unknown-model', at(2026, 11, 21), { input: 5, output: 5 })
  ];
  const usage = providerUsage({ rows, settings, provider: 'claude', now: at(2026, 11, 26) });
  assert.equal(usage.period, '15 Nov 2026 to 14 Dec 2026');
  assert.equal(usage.totals.calls, 2);
  assert.equal(usage.totals.unpriced, 1);
  assert.ok(Math.abs(usage.totals.cost - 2) < 1e-9);
  assert.equal(usage.meter.state, 'ok');
  assert.equal(usage.totals.byStep[0].key, 'draft');
  const openai = providerUsage({ rows, settings, provider: 'openai', now: at(2026, 11, 26) });
  assert.equal(openai.totals.calls, 1);
  assert.equal(openai.meter.state, 'none');
});

test('form values map to settings and back without changing anything', () => {
  const settings = withBudget('claude', 12.5, { capPercent: 90, resetDay: 7 });
  assert.deepEqual(applyAiValues(settings, values(settings)), settings);
  assert.deepEqual(applyAiValues(settingsFrom({}), values(settingsFrom({}))), settingsFrom({}));
  const shown = values(settings);
  assert.deepEqual(shown.budgets.claude, { credit: '12.5', capPercent: '90', resetDay: '7' });
  assert.deepEqual(shown.budgets.openai, { credit: '', capPercent: '95', resetDay: '1' });
  assert.equal(shown.provider, 'claude');
});

test('switching provider keeps the other provider’s models, budget and prices', () => {
  const start = settingsFrom({
    provider: 'claude',
    models: { claude: { draft: 'claude-custom-1' }, openai: { cleanup: 'gpt-custom-2' } },
    budgets: { claude: { credit: 20 }, openai: { credit: 30, resetDay: 9 } }
  });
  const toOpenai = applyAiValues(start, { ...values(start), provider: 'openai' });
  assert.equal(toOpenai.provider, 'openai');
  assert.equal(toOpenai.models.claude.draft, 'claude-custom-1');
  assert.equal(toOpenai.models.openai.cleanup, 'gpt-custom-2');
  assert.deepEqual(toOpenai.budgets, start.budgets);
  const back = applyAiValues(toOpenai, { ...values(toOpenai), provider: 'claude' });
  assert.deepEqual({ ...back, provider: 'openai' }, toOpenai);
  assert.throws(() => applyAiValues(start, { ...values(start), provider: 'gemini' }), /AI service/);
});

test('applying values edits models, budgets and prices, and keeps unseen price fields', () => {
  const settings = settingsFrom({});
  const form = values(settings);
  form.models.claude.draft = ' claude-custom-1 ';
  form.models.openai.search = 'text-embedding-3-large';
  form.budgets.openai = { credit: '40', capPercent: '', resetDay: '28' };
  form.prices['claude-haiku-5-5'].input = '0.2';
  form.prices['claude-haiku-5-5'].cacheWrite = '';
  form.prices['claude-custom-1'] = { input: '1', output: '5', cacheRead: '', cacheWrite: '' };
  const next = applyAiValues(settings, form);
  assert.equal(next.models.claude.draft, 'claude-custom-1');
  assert.equal(next.models.openai.search, 'text-embedding-3-large');
  assert.deepEqual(next.budgets.openai, { credit: 40, capPercent: 95, resetDay: 28 });
  const haiku = next.prices['claude-haiku-5-5'];
  assert.equal(haiku.input, 0.2);
  assert.equal(Object.hasOwn(haiku, 'cacheWrite'), false);
  assert.equal(haiku.longInputThreshold, PRICE_DEFAULTS['claude-haiku-5-5'].longInputThreshold);
  assert.equal(haiku.longOutput, PRICE_DEFAULTS['claude-haiku-5-5'].longOutput);
  assert.deepEqual(next.prices['claude-custom-1'], { input: 1, output: 5 });
  // Claude never gains a transcription model, and nothing else changed.
  assert.equal(Object.hasOwn(next.models.claude, 'transcription'), false);
  assert.equal(next.root, settings.root);
  // The input was not mutated.
  assert.equal(settings.prices['claude-haiku-5-5'].input, PRICE_DEFAULTS['claude-haiku-5-5'].input);
  assert.equal(Object.hasOwn(settings.prices, 'claude-custom-1'), false);
});

test('an unfilled price row for a selected model adds nothing to settings', () => {
  const settings = settingsFrom({});
  const form = values(settings);
  form.prices['claude-custom-9'] = { input: '', output: '' };
  assert.equal(Object.hasOwn(applyAiValues(settings, form).prices, 'claude-custom-9'), false);
});

test('typed values are checked, not clamped, with a message that names the field', () => {
  const settings = settingsFrom({});
  const bad = mutate => {
    const form = values(settings);
    mutate(form);
    return form;
  };
  const messages = [
    [f => (f.budgets.claude.credit = '-1'), /Claude credit must be a number from 0 to 100000/],
    [f => (f.budgets.claude.credit = 'abc'), /Claude credit/],
    [f => (f.budgets.openai.capPercent = '0'), /OpenAI cap must be a number from 1 to 100/],
    [f => (f.budgets.openai.capPercent = '101'), /OpenAI cap/],
    [
      f => (f.budgets.claude.resetDay = '29'),
      /Claude reset day must be a whole number from 1 to 28/
    ],
    [f => (f.budgets.claude.resetDay = '1.5'), /reset day/],
    [f => (f.models.claude.draft = ''), /Choose a Claude model for live drafts/],
    [f => (f.models.openai.tutor = 'has space'), /not a valid OpenAI model id/],
    [f => (f.prices['gpt-6-sol'].input = '-2'), /input price for gpt-6-sol/],
    [f => (f.prices['gpt-6-sol'].output = 'free'), /output price for gpt-6-sol/]
  ];
  for (const [mutate, pattern] of messages)
    assert.throws(() => applyAiValues(settings, bad(mutate)), pattern);
});

test('Reset to defaults restores one provider only, and the form shows the defaults', () => {
  const start = settingsFrom({
    models: { claude: { draft: 'a', cleanup: 'b' }, openai: { draft: 'c' } }
  });
  const reset = resetModels(start, 'claude');
  assert.deepEqual(reset.models.claude, MODEL_DEFAULTS.claude);
  assert.equal(reset.models.openai.draft, 'c');
  assert.deepEqual(values(reset).models.claude, MODEL_DEFAULTS.claude);
});

test('the form values never carry anything outside models, budgets, prices and the provider', () => {
  const form = values(settingsFrom({}));
  assert.deepEqual(Object.keys(form).sort(), ['budgets', 'models', 'prices', 'provider']);
  const next = applyAiValues(settingsFrom({}), { ...form, apiKey: 'test-key-should-be-ignored' });
  assert.equal(JSON.stringify(next).includes('test-key-should-be-ignored'), false);
  assert.deepEqual(Object.keys(next).sort(), Object.keys(DEFAULTS).sort());
});

test('unpriced models: every selected model without a price is listed once', () => {
  const settings = settingsFrom({});
  assert.deepEqual(unpricedModels(settings.models, settings.prices), []);
  assert.equal(unpricedWarning([]), '');
  const models = structuredClone(settings.models);
  models.claude.draft = 'claude-custom-1';
  models.openai.draft = 'claude-custom-1';
  models.openai.tutor = 'gpt-custom-2';
  const found = unpricedModels(models, settings.prices);
  assert.deepEqual(
    found.map(m => m.id),
    ['claude-custom-1', 'gpt-custom-2']
  );
  assert.equal(found[0].provider, 'claude');
  assert.match(
    unpricedWarning(found),
    /No price set for claude-custom-1, gpt-custom-2\. Calls to these models are not counted against your budget/
  );
  assert.match(unpricedWarning(found.slice(0, 1)), /Calls to this model are not counted/);
  // Strings from a form count; blank fields do not.
  assert.equal(
    unpricedModels(models, { 'claude-custom-1': { input: '', output: '' } }).length > 0,
    true
  );
  const priced = unpricedModels(models, {
    ...settings.prices,
    'claude-custom-1': { input: '1' },
    'gpt-custom-2': { input: '0' }
  });
  assert.deepEqual(priced, []);
});
