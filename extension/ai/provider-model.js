/**
 * @file Pure helpers for the AI provider settings: step labels, model option lists, budget meter
 * text, form <-> settings mapping, price warnings and usage reports. No DOM and no browser APIs, so
 * every rule here is unit-tested in Node. Used by Preferences, settings-save.js and the service
 * worker. API keys never pass through this module.
 */

import { MODEL_DEFAULTS, PROVIDERS, STEPS, settingsFrom } from '../shared/settings.js';
import { budgetState, periodEnd, periodStart, summarize } from './ledger.js';
import { locale, t, tn } from '../shared/i18n.js';

/** Each service's name as people read it. */
export const PROVIDER_NAMES = Object.freeze({ claude: 'Claude', openai: 'OpenAI' });

/** The short name of each step. */
export const STEP_LABELS = Object.freeze({
  draft: t('Live drafts'),
  interval: t('Interval notes and rewrites'),
  cleanup: t('Lecture cleanup'),
  escalation: t('Code-heavy escalation'),
  tutor: t('Tutor'),
  search: t('Semantic search'),
  transcription: t('Transcription fallback')
});

/**
 * A full sentence for each step, shown beside its model so a short label is never the only
 * explanation. Search differs by service: Claude re-ranks, OpenAI embeds.
 */
const STEP_HINTS = Object.freeze({
  claude: {
    draft: t('Writes quick drafts while you watch.'),
    interval: t('Updates the notes and rewrites drafts as new speech and screenshots arrive.'),
    cleanup: t('Tidies the finished lecture into one note.'),
    escalation: t(
      'Writes the notes of chunks with code on screen, when that is turned on under Note mode.'
    ),
    tutor: t('Answers your questions from your saved notes.'),
    search: t('Re-ranks the keyword results so the closest meaning comes first.')
  },
  openai: {
    draft: t('Writes quick drafts while you watch.'),
    interval: t('Updates the notes and rewrites drafts as new speech and screenshots arrive.'),
    cleanup: t('Tidies the finished lecture into one note.'),
    escalation: t(
      'Writes the notes of chunks with code on screen, when that is turned on under Note mode.'
    ),
    tutor: t('Answers your questions from your saved notes.'),
    search: t('An embedding model that finds notes by meaning.'),
    transcription: t('Turns the audio into text when a lesson has no captions.')
  }
});
/** The sentence for Claude's transcription row, which has no model of its own. */
const CLAUDE_TRANSCRIPTION_HINT = t(
  'Claude cannot transcribe audio, so when a lesson has no captions the audio goes to OpenAI. This needs an OpenAI key.'
);

/**
 * Ledger steps with no model of their own: the course subject and path call runs on the live-draft
 * model (organize.js).
 */
const LEDGER_STEP_LABELS = Object.freeze({ organize: t('Course subject and path') });
/**
 * The name of a step as usage reports show it.
 *
 * @param {string} step A model step or a ledger step.
 * @returns {string} Its label, or the step's own name when it has none.
 */
export const stepLabel = step => STEP_LABELS[step] || LEDGER_STEP_LABELS[step] || step;

/**
 * The model rows to show for a service, in display order. Claude has no transcription model of its
 * own: that step uses the OpenAI key, so it is shown as text, not a dropdown.
 *
 * @param {string} provider `claude` or `openai`.
 * @returns {{ step: string, label: string, hint: string, usesOpenAiKey: boolean }[]}
 * @throws {Error} When the provider is unknown.
 */
export function stepsFor(provider) {
  if (!PROVIDERS.includes(provider)) throw Error(t('Choose a valid provider.'));
  const rows = STEPS.filter(step => Object.hasOwn(MODEL_DEFAULTS[provider], step)).map(step => ({
    step,
    label: STEP_LABELS[step],
    hint: STEP_HINTS[provider]?.[step] || '',
    usesOpenAiKey: false
  }));
  if (provider === 'claude')
    rows.push({
      step: 'transcription',
      label: STEP_LABELS.transcription,
      hint: CLAUDE_TRANSCRIPTION_HINT,
      usesOpenAiKey: true
    });
  return rows;
}

/* ------------------------------- model dropdowns ------------------------------- */

/** Model ids of OpenAI that can't write notes. */
const NOT_CHAT = /embedding|transcribe|whisper|tts|dall-e|image|moderation|realtime|audio|sora/i;

/**
 * Whether a model from a service's list suits a step. Used only to keep embedding and audio models
 * out of the note dropdowns (and the reverse); the free-text fallback and the current value are
 * never filtered.
 *
 * @param {string} provider The AI service; every Claude model fits.
 * @param {string} step The step.
 * @param {string} id The model id.
 * @returns {boolean}
 */
export function modelFits(provider, step, id) {
  if (provider !== 'openai') return true;
  if (step === 'search') return /embedding/i.test(id);
  if (step === 'transcription') return /transcribe|whisper/i.test(id);
  return !NOT_CHAT.test(id);
}

/**
 * The options of one step's dropdown: the default, the current value, then the service's list.
 *
 * @param {object} options What the dropdown is for.
 * @param {string} options.provider The AI service.
 * @param {string} options.step The step.
 * @param {string} options.current The chosen model.
 * @param {{ id: string, name: string }[]} [options.available=[]] The service's model list, empty
 *   when no key is saved.
 * @returns {{ value: string, label: string, isDefault: boolean, listed: boolean }[]} The label says
 *   when a model is the default or is missing from the list.
 */
export function modelOptions({ provider, step, current, available = [] }) {
  const fallback = MODEL_DEFAULTS[provider]?.[step];
  const names = new Map(available.map(model => [model.id, model.name]));
  const loaded = available.length > 0;
  const out = [],
    seen = new Set();
  const add = id => {
    if (!id || seen.has(id)) return;
    seen.add(id);
    const name = names.get(id),
      base = name && name !== id ? `${name} (${id})` : id;
    const notes = [];
    if (id === fallback) notes.push(t('default'));
    if (loaded && !names.has(id)) notes.push(t('not in your model list'));
    out.push({
      value: id,
      label: notes.length ? `${base}, ${notes.join(', ')}` : base,
      isDefault: id === fallback,
      listed: names.has(id)
    });
  };
  add(fallback);
  add(current);
  for (const model of available) if (modelFits(provider, step, model.id)) add(model.id);
  return out;
}

/* -------------------------------- budget meter --------------------------------- */

/** English month names for `formatDate`. */
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
/**
 * A date as the interface writes it, such as "1 Nov 2026" in English.
 *
 * @param {Date} date A local date.
 * @returns {string}
 */
const formatDate = date =>
  locale()
    ? date.toLocaleDateString(locale(), { day: 'numeric', month: 'short', year: 'numeric' })
    : // English only: the hand-written English form, "1 Nov 2026".
      `${date.getDate()} ${MONTHS[date.getMonth()]} ${date.getFullYear()}`;
/**
 * An amount in US dollars: two decimals, four for amounts under a cent.
 *
 * @param {number} value US dollars; anything else counts as 0.
 * @returns {string} Such as `$0.0040`.
 */
export function formatUsd(value) {
  const n = Number(value) || 0;
  return '$' + (n > 0 && n < 0.01 ? n.toFixed(4) : n.toFixed(2));
}

/**
 * What the meter for one service shows for the current budget period.
 *
 * @param {object} options What to show.
 * @param {import('../shared/types.js').Settings} options.settings Holds the budgets.
 * @param {string} options.provider The AI service.
 * @param {number} options.spent US dollars spent in that period, from the ledger.
 * @param {number} [options.now] Epoch milliseconds.
 * @returns {{ state: 'none'|'ok'|'warn'|'paused', spent: number, cap: number, percent: number,
 *   label: string, text: string, meter: number, resumes: Date }} `meter` is the 0 to 100 fill, 0
 *   without a cap; `resumes` is when the next period starts.
 */
export function meterInfo({ settings, provider, spent, now = Date.now() }) {
  const name = PROVIDER_NAMES[provider],
    state = budgetState(settings, provider, spent);
  const resetDay = settings.budgets?.[provider]?.resetDay ?? 1;
  const resumes = periodEnd(now, resetDay);
  const when = formatDate(resumes);
  const used = t('{spent} of {cap}', {
    spent: formatUsd(state.spent),
    cap: formatUsd(state.cap)
  });
  const percent = Math.floor(state.percent);
  const copy = {
    none: {
      label: t('No budget'),
      text: t(
        'Enter your {name} credit to start AI notes. Captions, screenshots and your notes keep working.',
        { name }
      )
    },
    ok: {
      label: t('OK'),
      text: t('{used} used ({percent}%). Resets on {when}.', { used, percent, when })
    },
    warn: {
      label: t('Near the cap'),
      text: t('{used} used ({percent}%). AI notes pause for {name} at 100%. Resets on {when}.', {
        used,
        percent,
        name,
        when
      })
    },
    paused: {
      label: t('Paused until {when}', { when }),
      text: t(
        '{used} used. AI notes are paused for {name}. Captions, screenshots and your notes keep working.',
        { used, name }
      )
    }
  }[state.state];
  return {
    ...state,
    ...copy,
    meter: state.state === 'none' ? 0 : Math.min(100, percent),
    resumes
  };
}

/**
 * The current budget period as text, such as "1 Nov 2026 to 30 Nov 2026", end date inclusive.
 *
 * @param {number} resetDay Day of the month, 1 to 28.
 * @param {number} [now] Epoch milliseconds.
 * @returns {string}
 */
export function periodLabel(resetDay, now = Date.now()) {
  const start = periodStart(now, resetDay),
    end = periodEnd(now, resetDay);
  return t('{start} to {end}', {
    start: formatDate(start),
    end: formatDate(new Date(end.getFullYear(), end.getMonth(), end.getDate() - 1))
  });
}

/**
 * One service's usage in its current budget period, with the meter beside it.
 *
 * @param {object} options What to summarize.
 * @param {import('../shared/types.js').LedgerRow[]} options.rows The ledger.
 * @param {import('../shared/types.js').Settings} options.settings Holds the budgets.
 * @param {string} options.provider The AI service.
 * @param {number} [options.now] Epoch milliseconds.
 * @returns {{ provider: string, from: number, to: number, period: string, totals: object,
 *   meter: object }} `from` and `to` are epoch milliseconds; `totals` as `summarize` gives them.
 */
export function providerUsage({ rows, settings, provider, now = Date.now() }) {
  const resetDay = settings.budgets?.[provider]?.resetDay ?? 1;
  const from = periodStart(now, resetDay).getTime(),
    to = periodEnd(now, resetDay).getTime();
  const totals = summarize(rows, { from, to }).providers[provider];
  return {
    provider,
    from,
    to,
    period: periodLabel(resetDay, now),
    totals,
    meter: meterInfo({ settings, provider, spent: totals.cost, now })
  };
}

/* ------------------------------ form <-> settings ------------------------------ */

/** The price columns Preferences shows. */
export const PRICE_FIELDS = Object.freeze([
  'input',
  'output',
  'cacheRead',
  'cacheWrite',
  'perMinute'
]);
/** The column heads of the price table. */
export const PRICE_LABELS = Object.freeze({
  input: t('Input'),
  output: t('Output'),
  cacheRead: t('Cache read'),
  cacheWrite: t('Cache write'),
  perMinute: t('Per audio minute')
});

/** Tooltips for the price table's column heads, so the short labels are explained in full. */
export const PRICE_HINTS = Object.freeze({
  input: t('Dollars per 1 million tokens sent to the model.'),
  output: t('Dollars per 1 million tokens the model writes back.'),
  cacheRead: t(
    'Dollars per 1 million tokens read from the saved prompt, which costs less than new input.'
  ),
  cacheWrite: t('Dollars per 1 million tokens saved for reuse.'),
  perMinute: t('Dollars per minute of audio transcribed.')
});

/** The characters a model id may hold. */
const MODEL_ID = /^[A-Za-z0-9._:/-]+$/;
/**
 * A form value as trimmed text.
 *
 * @param {unknown} value Anything; missing gives ''.
 * @returns {string}
 */
const text = value => (value === undefined || value === null ? '' : String(value).trim());
/**
 * A number as an input holds it.
 *
 * @param {unknown} value A number or a string of one.
 * @returns {string} '' for anything that is not a finite number.
 */
const show = value => (Number.isFinite(Number(value)) ? String(value) : '');

/**
 * One price entry as the strings its inputs hold; fields it lacks are left out.
 *
 * @param {object} [price] A price table entry.
 * @returns {Record<string, string>}
 */
export const priceValues = price =>
  Object.fromEntries(
    PRICE_FIELDS.filter(field => price && Object.hasOwn(price, field)).map(field => [
      field,
      show(price[field])
    ])
  );

/**
 * The values the AI form shows for a settings object: strings, as the inputs hold them. A credit of
 * 0 shows as blank.
 *
 * @param {import('../shared/types.js').Settings} settings The preferences.
 * @returns {{ provider: string, models: object, budgets: object, prices: object }}
 */
export function valuesFromSettings(settings) {
  return {
    provider: settings.provider,
    models: Object.fromEntries(
      PROVIDERS.map(provider => [provider, { ...settings.models[provider] }])
    ),
    budgets: Object.fromEntries(
      PROVIDERS.map(provider => {
        const { credit, capPercent, resetDay } = settings.budgets[provider];
        return [
          provider,
          {
            credit: credit > 0 ? show(credit) : '',
            capPercent: show(capPercent),
            resetDay: show(resetDay)
          }
        ];
      })
    ),
    prices: Object.fromEntries(
      Object.entries(settings.prices).map(([id, price]) => [id, priceValues(price)])
    )
  };
}

/**
 * Reads a number the learner typed.
 *
 * @param {unknown} value The input's value.
 * @param {string} wrong The whole sentence shown for a value outside the range.
 * @param {number} min Smallest allowed.
 * @param {number} max Largest allowed.
 * @param {object} [rules] Further rules.
 * @param {boolean} [rules.integer=false] Only whole numbers.
 * @param {number} [rules.blank] What a blank input gives.
 * @returns {number|undefined}
 * @throws {Error} With `wrong` as its message.
 */
function number(value, wrong, min, max, { integer = false, blank } = {}) {
  const raw = text(value);
  if (raw === '') return blank;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < min || n > max || (integer && !Number.isInteger(n)))
    throw Error(wrong);
  return n;
}

/**
 * Settings with the AI form's values applied. It validates what the learner typed (`settingsFrom`
 * would only clamp it) and keeps every field the form does not show: the other price fields, such
 * as Claude Haiku's long-prompt rates, are preserved.
 *
 * @param {import('../shared/types.js').Settings} settings Not changed.
 * @param {{ provider: string, models?: object, budgets?: object, prices?: object }} values The
 *   form's strings, as `valuesFromSettings` shapes them.
 * @returns {import('../shared/types.js').Settings} New, checked settings.
 * @throws {Error} Naming the field that is not valid.
 */
export function applyAiValues(settings, values) {
  if (!PROVIDERS.includes(values.provider)) throw Error(t('Choose an AI service.'));
  const models = {},
    budgets = {};
  for (const provider of PROVIDERS) {
    const name = PROVIDER_NAMES[provider];
    models[provider] = { ...settings.models[provider] };
    for (const { step, label, usesOpenAiKey } of stepsFor(provider)) {
      if (usesOpenAiKey) continue;
      const id = text(values.models?.[provider]?.[step]);
      if (!id)
        throw Error(t('Choose a {name} model for {step}.', { name, step: label.toLowerCase() }));
      if (id.length > 100 || !MODEL_ID.test(id))
        throw Error(t('"{id}" is not a valid {name} model id.', { id: id.slice(0, 40), name }));
      models[provider][step] = id;
    }
    const given = values.budgets?.[provider] || {};
    budgets[provider] = {
      credit: number(
        given.credit,
        t('The {name} credit must be a number from {min} to {max}.', {
          name,
          min: 0,
          max: 100000
        }),
        0,
        100000,
        { blank: 0 }
      ),
      capPercent: number(
        given.capPercent,
        t('The {name} cap must be a number from {min} to {max}.', { name, min: 1, max: 100 }),
        1,
        100,
        { blank: 95 }
      ),
      resetDay: number(
        given.resetDay,
        t('The {name} reset day must be a whole number from {min} to {max}.', {
          name,
          min: 1,
          max: 28
        }),
        1,
        28,
        { integer: true, blank: 1 }
      )
    };
  }
  const prices = structuredClone(settings.prices);
  for (const [id, fields] of Object.entries(values.prices || {})) {
    if (!MODEL_ID.test(id)) throw Error(t('A model id in the price table is not valid.'));
    const entry = { ...prices[id] };
    for (const field of PRICE_FIELDS) {
      if (!Object.hasOwn(fields, field)) continue;
      if (text(fields[field]) === '') delete entry[field];
      else
        entry[field] = number(
          fields[field],
          t('The {field} price for {id} must be a number from {min} to {max}.', {
            field: PRICE_LABELS[field].toLowerCase(),
            id,
            min: 0,
            max: 1000
          }),
          0,
          1000
        );
    }
    if (Object.keys(entry).length || prices[id]) prices[id] = entry;
  }
  return settingsFrom({ ...settings, provider: values.provider, models, budgets, prices });
}

/* ------------------------------- price warnings -------------------------------- */

/**
 * Whether a price table entry holds any number.
 *
 * @param {object} [entry] Numbers, or the strings a form holds.
 * @returns {boolean}
 */
const hasPrice = entry =>
  !!entry &&
  typeof entry === 'object' &&
  Object.values(entry).some(value => text(value) !== '' && Number.isFinite(Number(value)));

/**
 * The selected models with no price. Claude's transcription step is not a Claude model, so it is
 * not listed under Claude.
 *
 * @param {Record<string, Record<string, string>>} models By service, then step.
 * @param {Record<string, object>} prices Entries by model id (numbers or the strings a form holds).
 * @returns {{ id: string, provider: string }[]} Each model once.
 */
export function unpricedModels(models, prices) {
  const found = new Map();
  for (const provider of PROVIDERS)
    for (const { step, usesOpenAiKey } of stepsFor(provider)) {
      const id = usesOpenAiKey ? '' : text(models?.[provider]?.[step]);
      if (id && !hasPrice(prices?.[id]) && !found.has(id)) found.set(id, { id, provider });
    }
  return [...found.values()];
}

/**
 * The warning under the price table.
 *
 * @param {{ id: string, provider: string }[]} unpriced As `unpricedModels` returns them.
 * @returns {string} '' when every model has a price.
 */
export function unpricedWarning(unpriced) {
  if (!unpriced.length) return '';
  const ids = unpriced.map(model => model.id).join(', ');
  return tn(
    unpriced.length,
    {
      one: 'No price set for {ids}. Calls to this model are not counted against your budget. Add a price under Model prices.',
      other:
        'No price set for {ids}. Calls to these models are not counted against your budget. Add a price under Model prices.'
    },
    { ids }
  );
}
