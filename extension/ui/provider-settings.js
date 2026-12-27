/**
 * @file The AI provider section of the Preferences dialog: provider choice, keys, budgets, models,
 * prices and usage. The DOM wiring lives here; every rule it applies is in provider-model.js and
 * provider-actions.js, which have unit tests. Saving is not done here: the dialog has one Save
 * button (workbench.js), which reads this section with readValues() and applies only what changed
 * (settings-save.js).
 *
 * Key handling: a key field is a masked input with no `name`, so no FormData ever sees it. "Save
 * key" writes the key to chrome.storage.local (keys.js) and clears the field. Nothing reads a saved
 * key back into the page except to send it to the provider for a test or a model list; the page
 * only ever shows "Key saved".
 */

import { PROVIDERS, resetModels } from '../shared/settings.js';
import { removeKey, setKey, keyStatus } from '../shared/keys.js';
import { ledgerRows } from '../library/db.js';
import { toCsv } from '../ai/ledger.js';
import {
  PRICE_FIELDS,
  PRICE_HINTS,
  PRICE_LABELS,
  PROVIDER_NAMES,
  formatUsd,
  modelOptions,
  priceValues,
  providerUsage,
  stepLabel,
  stepsFor,
  unpricedModels,
  unpricedWarning,
  valuesFromSettings
} from '../ai/provider-model.js';
import { checkKey, loadModels, scrub } from './provider-actions.js';
import { locale, t, tn } from '../shared/i18n.js';

const $ = id => document.getElementById(id);
const OTHER = '__other__';
const DAY = 86400000;

/**
 * A new element with attributes and children.
 *
 * @param {string} tag The tag name.
 * @param {object} [props] Attributes; `class` and `text` set the class and the words, and a value
 *   of false, null or undefined leaves the attribute out.
 * @param {...(Node|string|undefined)} children What goes inside; undefined adds nothing.
 * @returns {HTMLElement} The element.
 */
function h(tag, props = {}, ...children) {
  const node = document.createElement(tag);
  for (const [name, value] of Object.entries(props)) {
    if (value === undefined || value === null || value === false) continue;
    if (name === 'class') node.className = value;
    else if (name === 'text') node.textContent = value;
    else node.setAttribute(name, value === true ? '' : String(value));
  }
  node.append(...children.filter(child => child !== undefined));
  return node;
}
/**
 * A whole number in the interface's language.
 *
 * @param {number} n The number.
 * @returns {string} Rounded, with separators.
 */
const number = n => Math.round(n).toLocaleString(locale() || 'en-US');

/**
 * Builds the two provider cards and wires the usage export.
 *
 * @param {object} api What the study window provides.
 * @param {() => import('../shared/types.js').Settings} api.settings The saved preferences.
 * @param {(content: string, name: string, type: string) => void} api.download Saves a file.
 * @param {() => Function|undefined} [api.fetchImpl] A stand-in for `fetch`, for tests.
 * @returns {object} `load()`, `refresh()`, `readValues()`, `setValues(changes)`, `typedKeys()`,
 *   `clearTypedKeys()` and `setStatus(message, error)`.
 */
export function setupProviderSettings(api) {
  const cards = {},
    keyState = Object.fromEntries(
      PROVIDERS.map(p => [p, { saved: false, note: '', error: false }])
    ),
    // Model lists are cached in memory for the session, per provider.
    modelLists = new Map();
  let rows = [];
  const fetchImpl = () => api.fetchImpl?.();

  /* ------------------------------- building ------------------------------- */

  /**
   * One step's row: a list of models with Other for typing an id.
   *
   * @param {'claude'|'openai'} provider The AI service.
   * @param {object} row A step of stepsFor: `step`, `label`, `hint` and `usesOpenAiKey`, which
   *   shows the hint alone.
   * @returns {HTMLDivElement} The row.
   */
  function modelRow(provider, { step, label, hint, usesOpenAiKey }) {
    if (usesOpenAiKey)
      return h(
        'div',
        { class: 'model-row' },
        h('span', { class: 'model-label' }, label),
        h('span', { class: 'help' }, hint)
      );
    const id = `${provider}-model-${step}`;
    const select = h('select', { id, 'data-step': step }),
      other = h('input', {
        id: `${id}-other`,
        type: 'text',
        hidden: true,
        placeholder: t('Model id'),
        'aria-label': t('{label}: model id', { label }),
        autocomplete: 'off',
        spellcheck: 'false'
      });
    select.addEventListener('change', () => {
      other.hidden = select.value !== OTHER;
      if (!other.hidden) other.focus();
      modelsChanged();
    });
    other.addEventListener('input', modelsChanged);
    const row = h(
      'div',
      { class: 'model-row' },
      h('label', { for: id }, label),
      select,
      other,
      hint ? h('span', { class: 'help' }, hint) : undefined
    );
    return row;
  }

  /**
   * Builds a service's card: its key, budget and models.
   *
   * @param {'claude'|'openai'} provider The AI service.
   * @returns {object} The card's elements.
   */
  function buildCard(provider) {
    const name = PROVIDER_NAMES[provider];
    const key = h('input', {
      id: `${provider}-key`,
      type: 'password',
      autocomplete: 'off',
      spellcheck: 'false',
      placeholder: t('Paste a key')
    });
    const save = h(
        'button',
        {
          id: `${provider}-save-key`,
          type: 'button',
          title: t('Save the key in this browser. It is never put in settings, exports or backups.')
        },
        t('Save key')
      ),
      test = h(
        'button',
        {
          id: `${provider}-test-key`,
          type: 'button',
          title: t("Check the key with {name}'s model list. No notes are written.", { name })
        },
        t('Test key')
      ),
      remove = h(
        'button',
        {
          id: `${provider}-remove-key`,
          type: 'button',
          title: t('Delete the saved key from this browser.')
        },
        t('Remove key')
      );
    const keyStatusLine = h('p', {
      id: `${provider}-key-status`,
      class: 'key-status',
      role: 'status',
      'aria-live': 'polite'
    });
    // A labelled number field of the budget.
    const field = (suffix, label, tip, attrs) => {
      const input = h('input', {
        id: `${provider}-${suffix}`,
        type: 'number',
        step: 'any',
        ...attrs
      });
      return { input, label: h('label', { for: input.id, title: tip }, label, input) };
    };
    const credit = field(
        'credit',
        t('Credit (USD)'),
        t('The amount you added to your {name} account, in US dollars.', { name }),
        { min: 0, max: 100000, inputmode: 'decimal' }
      ),
      cap = field(
        'cap',
        t('Cap (% of credit)'),
        t('AI notes pause when spending reaches this share of your credit. 95 is the default.'),
        { min: 1, max: 100, step: 1 }
      ),
      reset = field(
        'reset',
        t('Reset day (1 to 28)'),
        t('The day of the month your budget starts again.'),
        { min: 1, max: 28, step: 1 }
      );
    const meter = h('meter', {
      id: `${provider}-meter`,
      min: 0,
      max: 100,
      low: 79.99,
      high: 99.99,
      optimum: 0,
      value: 0,
      'aria-label': t('{name} budget used', { name })
    });
    const meterText = h('p', {
      id: `${provider}-meter-text`,
      class: 'meter-text',
      role: 'status',
      'aria-live': 'polite'
    });
    const modelRows = stepsFor(provider).map(step => modelRow(provider, step));
    const modelStatus = h('p', {
      id: `${provider}-models-status`,
      class: 'help',
      role: 'status',
      'aria-live': 'polite'
    });
    const resetModelsButton = h(
      'button',
      { id: `${provider}-reset-models`, type: 'button' },
      t('Reset to defaults')
    );
    const badge = h(
      'span',
      {
        class: 'badge',
        hidden: true,
        title: t('Lectrail uses this AI service to write your notes.')
      },
      t('In use')
    );
    const root = h(
      'section',
      { class: 'provider-card', 'data-provider': provider, 'aria-labelledby': `${provider}-title` },
      h('h4', { id: `${provider}-title` }, `${name} `, badge),
      h(
        'div',
        { class: 'key-row' },
        h('label', { for: key.id }, t('{name} API key', { name }), key),
        h('div', { class: 'actions' }, save, test, remove),
        keyStatusLine
      ),
      h(
        'fieldset',
        { class: 'budget' },
        h('legend', {}, t('Budget')),
        credit.label,
        cap.label,
        reset.label,
        h('div', { class: 'meter-row' }, meter, meterText),
        h(
          'p',
          { class: 'help' },
          t(
            'Credit is what you added to your {name} account. AI notes pause at the cap and resume on the reset day. Captions, screenshots and your notes keep working. Choose Save preferences to apply changes.',
            { name }
          )
        )
      ),
      h(
        'details',
        { class: 'models' },
        h('summary', {}, t('{name} models', { name })),
        ...modelRows,
        modelStatus,
        h('div', { class: 'actions' }, resetModelsButton)
      )
    );
    const card = {
      root,
      badge,
      key,
      save,
      test,
      remove,
      keyStatusLine,
      credit: credit.input,
      cap: cap.input,
      reset: reset.input,
      meter,
      meterText,
      modelStatus
    };
    save.addEventListener('click', () => void saveKey(provider));
    test.addEventListener('click', () => void testKey(provider));
    remove.addEventListener('click', () => void removeSavedKey(provider));
    key.addEventListener('keydown', event => {
      if (event.key !== 'Enter') return;
      event.preventDefault();
      void saveKey(provider);
    });
    resetModelsButton.addEventListener('click', () => {
      const defaults = resetModels(api.settings(), provider).models[provider];
      for (const { step, usesOpenAiKey } of stepsFor(provider))
        if (!usesOpenAiKey) setModel(provider, step, defaults[step]);
      modelsChanged();
      setStatus(
        t('{name} models are back to the defaults. Save preferences to keep them.', { name })
      );
    });
    return card;
  }

  /* ------------------------------ model fields ----------------------------- */

  // A step's list and its Other field.
  const modelControls = (provider, step) => {
    const select = cards[provider].root.querySelector(`#${provider}-model-${step}`);
    return { select, other: select.nextElementSibling };
  };
  /**
   * The model chosen for a step, as the form shows it.
   *
   * @param {'claude'|'openai'} provider The AI service.
   * @param {string} step The step.
   * @returns {string} The model id; empty when nothing is typed under Other.
   */
  function readModel(provider, step) {
    const { select, other } = modelControls(provider, step);
    return select.value === OTHER ? other.value.trim() : select.value;
  }
  /**
   * Fills a step's list from the loaded models and selects one.
   *
   * @param {'claude'|'openai'} provider The AI service.
   * @param {string} step The step.
   * @param {string} value The model id; empty selects Other.
   */
  function setModel(provider, step, value) {
    const { select, other } = modelControls(provider, step);
    const options = modelOptions({
      provider,
      step,
      current: value,
      available: modelLists.get(provider)?.models || []
    });
    select.replaceChildren(
      ...options.map(option => h('option', { value: option.value }, option.label)),
      h('option', { value: OTHER }, t('Other (type a model id)…'))
    );
    select.value = value || OTHER;
    other.hidden = select.value !== OTHER;
    other.value = '';
  }
  const readModels = () =>
    Object.fromEntries(
      PROVIDERS.map(provider => [
        provider,
        Object.fromEntries(
          stepsFor(provider)
            .filter(step => !step.usesOpenAiKey)
            .map(({ step }) => [step, readModel(provider, step)])
        )
      ])
    );
  /**
   * Fills every list again, keeping the choices, after a model list arrived or went. An id being
   * typed under Other stays there, with the cursor where it was.
   *
   * @param {'claude'|'openai'} provider The AI service.
   */
  function renderModels(provider) {
    for (const { step, usesOpenAiKey } of stepsFor(provider)) {
      if (usesOpenAiKey) continue;
      const { select, other } = modelControls(provider, step),
        typing = document.activeElement === other;
      if (!typing) {
        setModel(provider, step, readModel(provider, step));
        continue;
      }
      const typed = other.value;
      setModel(provider, step, '');
      select.value = OTHER;
      other.value = typed;
    }
  }
  /**
   * Says under the lists whether the model list is loading, loaded or failed.
   *
   * @param {'claude'|'openai'} provider The AI service.
   */
  function modelStatusText(provider) {
    const list = modelLists.get(provider),
      name = PROVIDER_NAMES[provider];
    cards[provider].modelStatus.textContent = !keyState[provider].saved
      ? t('Save your {name} key to pick from its model list. You can still type any model id.', {
          name
        })
      : !list
        ? t('Loading the model list…')
        : list.ok
          ? `${list.message} ${t('Choose Other to type an id that is not listed.')}`
          : t('Could not load the model list: {message} You can still type any model id.', {
              message: list.message
            });
  }
  /**
   * Loads a service's model list, once a key is saved, and draws it.
   *
   * @param {'claude'|'openai'} provider The AI service.
   * @returns {Promise<{ ok: boolean, message?: string }>} loadModels' answer.
   */
  async function fetchModelList(provider) {
    if (!keyState[provider].saved) {
      modelLists.delete(provider);
      renderModels(provider);
      modelStatusText(provider);
      return { ok: false };
    }
    modelStatusText(provider);
    const result = await loadModels({ provider, fetchImpl: fetchImpl() });
    modelLists.set(provider, result);
    renderModels(provider);
    modelStatusText(provider);
    modelsChanged();
    return result;
  }

  /* --------------------------------- keys ---------------------------------- */

  /**
   * Says whether a key is saved, with the latest note.
   *
   * @param {'claude'|'openai'} provider The AI service.
   */
  function renderKey(provider) {
    const card = cards[provider],
      state = keyState[provider];
    card.keyStatusLine.textContent = `${state.saved ? t('Key saved.') : t('No key saved.')}${state.note ? ' ' + state.note : ''}`;
    card.keyStatusLine.classList.toggle('notice', state.error);
    card.remove.disabled = !state.saved;
  }
  // Turns a card's key buttons off while one of them works.
  const busy = (provider, on) => {
    for (const button of [cards[provider].save, cards[provider].test, cards[provider].remove])
      button.disabled = on || (button === cards[provider].remove && !keyState[provider].saved);
  };

  /**
   * Saves the typed key, asks for a budget when there is none and loads the model list.
   *
   * @param {'claude'|'openai'} provider The AI service.
   */
  async function saveKey(provider) {
    const card = cards[provider],
      typed = card.key.value,
      state = keyState[provider];
    busy(provider, true);
    try {
      try {
        await setKey(provider, typed);
      } catch (error) {
        Object.assign(state, { note: scrub(error.message, typed.trim()), error: true });
        return;
      }
      card.key.value = '';
      Object.assign(state, { saved: true, note: '', error: false });
      modelLists.delete(provider);
      renderKey(provider);
      const needsBudget = !(Number(card.credit.value) > 0);
      if (needsBudget) {
        state.note = t('Enter your credit below, then choose Save preferences to start AI notes.');
        card.credit.focus();
      }
      renderKey(provider);
      const result = await fetchModelList(provider);
      if (!result.ok) {
        const failed = t('The model list did not load: {message}', { message: result.message });
        state.note = `${needsBudget ? state.note + ' ' : ''}${failed}`;
        state.error = true;
      }
    } finally {
      renderKey(provider);
      busy(provider, false);
    }
  }
  /**
   * Tests the typed key, or the saved one, and shows the answer.
   *
   * @param {'claude'|'openai'} provider The AI service.
   */
  async function testKey(provider) {
    const card = cards[provider],
      state = keyState[provider],
      typed = card.key.value;
    busy(provider, true);
    Object.assign(state, { note: t('Testing…'), error: false });
    renderKey(provider);
    try {
      const result = await checkKey({ provider, typedKey: typed, fetchImpl: fetchImpl() });
      Object.assign(state, {
        note: result.ok
          ? `${t('Test passed. {message}', { message: result.message })}${typed.trim() ? ` ${t('Save the key to use it.')}` : ''}`
          : t('Test failed. {message}', { message: result.message }),
        error: !result.ok
      });
      if (result.ok && !typed.trim() && !modelLists.get(provider)?.ok) {
        renderKey(provider);
        await fetchModelList(provider);
      }
    } finally {
      renderKey(provider);
      busy(provider, false);
    }
  }
  /**
   * Deletes the saved key.
   *
   * @param {'claude'|'openai'} provider The AI service.
   */
  async function removeSavedKey(provider) {
    busy(provider, true);
    try {
      await removeKey(provider);
      cards[provider].key.value = '';
      Object.assign(keyState[provider], {
        saved: false,
        note: t('The key was removed.'),
        error: false
      });
      await fetchModelList(provider);
    } catch (error) {
      Object.assign(keyState[provider], { note: error.message, error: true });
    } finally {
      renderKey(provider);
      busy(provider, false);
    }
  }

  /* ------------------------------ prices and warning ----------------------- */

  /**
   * The price table as typed.
   *
   * @returns {Record<string, Record<string, string>>} By model id, then price field.
   */
  function readPrices() {
    const out = {};
    for (const input of $('priceTable').querySelectorAll('input[data-model]')) {
      (out[input.dataset.model] ??= {})[input.dataset.field] = input.value.trim();
    }
    return out;
  }
  /** Draws a row for every model that has a price or is chosen, keeping what was typed. */
  function renderPrices() {
    const drafted = readPrices(),
      saved = api.settings().prices,
      selected = Object.values(readModels()).flatMap(models => Object.values(models));
    const ids = [...new Set([...Object.keys(saved), ...Object.keys(drafted), ...selected])]
      .filter(Boolean)
      .sort();
    const inUse = new Set(selected);
    const head = h(
      'tr',
      {},
      h('th', { scope: 'col' }, t('Model')),
      ...PRICE_FIELDS.map(field =>
        h('th', { scope: 'col', title: PRICE_HINTS[field] }, PRICE_LABELS[field])
      )
    );
    const body = ids.map(id =>
      h(
        'tr',
        {},
        h(
          'th',
          { scope: 'row' },
          id,
          inUse.has(id) ? h('span', { class: 'help' }, ` ${t('in use')}`) : ''
        ),
        ...PRICE_FIELDS.map(field => {
          const value = drafted[id]
            ? (drafted[id][field] ?? '')
            : (priceValues(saved[id])[field] ?? '');
          const input = h('input', {
            type: 'number',
            min: 0,
            step: 'any',
            inputmode: 'decimal',
            'data-model': id,
            'data-field': field,
            'aria-label': t('{id}: {field} price', { id, field: PRICE_LABELS[field].toLowerCase() })
          });
          input.value = value;
          input.addEventListener('input', warn);
          return h('td', {}, input);
        })
      )
    );
    $('priceTable').replaceChildren(
      h(
        'caption',
        { class: 'sr-only' },
        t('Price per 1 million tokens in US dollars; per minute for audio')
      ),
      h('thead', {}, head),
      h('tbody', {}, ...body)
    );
  }
  /** Warns about chosen models without a price. */
  function warn() {
    const prices = Object.fromEntries(
      Object.entries(readPrices()).map(([id, fields]) => [
        id,
        Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== ''))
      ])
    );
    const text = unpricedWarning(unpricedModels(readModels(), prices));
    $('priceWarning').textContent = text;
    $('priceWarning').hidden = !text;
  }
  /** Redraws what depends on the chosen models: the price table and its warning. */
  function modelsChanged() {
    renderPrices();
    warn();
  }

  /* ---------------------------- budget and usage --------------------------- */

  /** Draws how much of each monthly budget is used. */
  function renderMeters() {
    const settings = api.settings(),
      now = Date.now();
    for (const provider of PROVIDERS) {
      const { meter: info } = providerUsage({ rows, settings, provider, now });
      const card = cards[provider];
      card.meter.hidden = info.state === 'none';
      card.meter.value = info.meter;
      card.meterText.textContent = `${info.label}. ${info.text}`;
      card.meterText.dataset.state = info.state;
    }
  }
  /**
   * A collapsed table of calls and cost, the first ten rows.
   *
   * @param {string} title The summary and caption.
   * @param {string} column Heads the first column: the title's own word for what a row is.
   * @param {{ calls: number, cost: number, unpriced?: number }[]} items One per row.
   * @param {(item: object) => string} label Names a row.
   * @returns {HTMLDetailsElement} The group.
   */
  function breakdown(title, column, items, label) {
    const shown = items.slice(0, 10);
    const table = h(
      'table',
      { class: 'data-table' },
      h('caption', { class: 'sr-only' }, title),
      h(
        'thead',
        {},
        h(
          'tr',
          {},
          h('th', { scope: 'col' }, column),
          h('th', { scope: 'col' }, t('Calls')),
          h('th', { scope: 'col' }, t('Cost'))
        )
      ),
      h(
        'tbody',
        {},
        ...shown.map(item =>
          h(
            'tr',
            {},
            h('th', { scope: 'row' }, label(item) || t('Not recorded')),
            h('td', {}, number(item.calls)),
            h('td', {}, formatUsd(item.cost) + (item.unpriced ? ` ${t('(partly unpriced)')}` : ''))
          )
        )
      )
    );
    return h(
      'details',
      { class: 'breakdown' },
      h('summary', {}, title),
      h('div', { class: 'table-scroll' }, table),
      items.length > shown.length
        ? h(
            'p',
            { class: 'help' },
            tn(
              items.length - shown.length,
              { one: '{n} more are in the CSV.', other: '{n} more are in the CSV.' },
              { n: items.length - shown.length }
            )
          )
        : undefined
    );
  }
  /** Draws this budget period's spending of each service. */
  function renderUsage() {
    const settings = api.settings(),
      now = Date.now();
    $('usageBody').replaceChildren(
      ...PROVIDERS.map(provider => {
        const { totals, period } = providerUsage({ rows, settings, provider, now });
        const parts = [
          h(
            'p',
            { class: 'usage-line' },
            tn(
              totals.calls,
              {
                one: '{period}: {cost} spent, {n} call.',
                other: '{period}: {cost} spent, {n} calls.'
              },
              { n: number(totals.calls), period, cost: formatUsd(totals.cost) }
            )
          )
        ];
        if (!totals.calls)
          parts.push(h('p', { class: 'help' }, t('No AI calls in this period yet.')));
        else {
          parts.push(
            h(
              'p',
              { class: 'help' },
              t('Tokens: {input} input, {output} output, {cached} cached.', {
                input: number(totals.input),
                output: number(totals.output),
                cached: number(totals.cacheRead)
              }) +
                (totals.audioSeconds
                  ? ` ${t('Audio: {minutes} min.', { minutes: number(totals.audioSeconds / 60) })}`
                  : '')
            )
          );
          if (totals.unpriced)
            parts.push(
              h(
                'p',
                { class: 'notice' },
                tn(
                  totals.unpriced,
                  {
                    one: '{n} call has no price, so it is not in the cost. Add the price under Model prices.',
                    other:
                      '{n} calls have no price, so they are not in the cost. Add the price under Model prices.'
                  },
                  { n: number(totals.unpriced) }
                )
              )
            );
          parts.push(
            breakdown(t('By course'), t('course'), totals.byCourse, item => item.label),
            breakdown(t('By lecture'), t('lecture'), totals.byLecture, item => item.label),
            breakdown(t('By step'), t('step'), totals.byStep, item => stepLabel(item.key)),
            breakdown(t('By model'), t('model'), totals.byModel, item => item.label)
          );
        }
        return h(
          'section',
          { class: 'usage-provider', 'data-provider': provider },
          h('h4', {}, PROVIDER_NAMES[provider]),
          ...parts
        );
      })
    );
  }

  /* --------------------------------- state --------------------------------- */

  // The section's own status line.
  const setStatus = (message, error = false) => {
    $('aiStatus').textContent = message;
    $('aiStatus').classList.toggle('notice', error);
  };
  /** Marks the chosen service's card In use. */
  function updateBadges() {
    const chosen = document.querySelector('input[name=aiProvider]:checked')?.value;
    for (const provider of PROVIDERS) cards[provider].badge.hidden = provider !== chosen;
  }

  /** Fills every field from the saved settings. Keys are never part of this. */
  function load() {
    const settings = api.settings(),
      values = valuesFromSettings(settings);
    $('aiProviderClaude').checked = values.provider === 'claude';
    $('aiProviderOpenai').checked = values.provider === 'openai';
    for (const provider of PROVIDERS) {
      const card = cards[provider],
        budget = values.budgets[provider];
      card.credit.value = budget.credit;
      card.cap.value = budget.capPercent;
      card.reset.value = budget.resetDay;
      for (const { step, usesOpenAiKey } of stepsFor(provider))
        if (!usesOpenAiKey) setModel(provider, step, values.models[provider][step]);
      modelStatusText(provider);
    }
    $('priceTable').replaceChildren();
    renderPrices();
    warn();
    updateBadges();
    renderMeters();
    renderUsage();
  }

  /**
   * Called when the dialog opens: reads key status and the usage record, and loads the model lists
   * of services with a saved key that have none yet.
   */
  async function refresh() {
    try {
      const saved = await keyStatus();
      for (const provider of PROVIDERS) {
        keyState[provider].saved = saved[provider];
        renderKey(provider);
        modelStatusText(provider);
      }
      rows = await ledgerRows({ from: Date.now() - 40 * DAY });
      renderMeters();
      renderUsage();
      await Promise.all(
        PROVIDERS.filter(p => saved[p] && !modelLists.get(p)?.ok).map(provider =>
          fetchModelList(provider)
        )
      );
    } catch (error) {
      setStatus(t('AI settings could not load: {message}', { message: error.message }), true);
    }
  }

  /* ---------------------------------- wiring -------------------------------- */

  for (const provider of PROVIDERS) {
    cards[provider] = buildCard(provider);
    $('providerCards').append(cards[provider].root);
  }
  for (const radio of document.querySelectorAll('input[name=aiProvider]'))
    radio.addEventListener('change', updateBadges);

  $('exportUsage').addEventListener('click', async () => {
    try {
      api.download(toCsv(await ledgerRows()), 'lectrail-usage.csv', 'text/csv');
      setStatus(t('Usage exported as CSV, one row per call.'));
    } catch (error) {
      setStatus(t('The usage export failed: {message}', { message: error.message }), true);
    }
  });

  // The AI section as the form shows it now (strings, as typed): provider, models, budgets and
  // prices. Keys are never part of it.
  const readValues = () => ({
    provider: document.querySelector('input[name=aiProvider]:checked')?.value,
    models: readModels(),
    budgets: Object.fromEntries(
      PROVIDERS.map(provider => [
        provider,
        {
          credit: cards[provider].credit.value,
          capPercent: cards[provider].cap.value,
          resetDay: cards[provider].reset.value
        }
      ])
    ),
    prices: readPrices()
  });
  /**
   * Puts edits back into the form after load() refilled it from newer settings.
   *
   * @param {object} changes The sparse tree changesBetween() reports: provider, models, budgets and
   *   prices.
   */
  function setValues(changes) {
    if (changes.provider) {
      $('aiProviderClaude').checked = changes.provider === 'claude';
      $('aiProviderOpenai').checked = changes.provider === 'openai';
      updateBadges();
    }
    for (const [provider, steps] of Object.entries(changes.models || {}))
      for (const [step, value] of Object.entries(steps)) setModel(provider, step, value);
    for (const [provider, fields] of Object.entries(changes.budgets || {})) {
      const card = cards[provider];
      if ('credit' in fields) card.credit.value = fields.credit;
      if ('capPercent' in fields) card.cap.value = fields.capPercent;
      if ('resetDay' in fields) card.reset.value = fields.resetDay;
    }
    modelsChanged();
    for (const [id, fields] of Object.entries(changes.prices || {}))
      for (const [field, value] of Object.entries(fields)) {
        const input = [...$('priceTable').querySelectorAll('input[data-model]')].find(
          i => i.dataset.model === id && i.dataset.field === field
        );
        if (input) input.value = value;
      }
    warn();
  }
  // Providers whose key field holds text that has not been saved yet. Only the fact is
  // reported, never the key.
  const typedKeys = () => PROVIDERS.filter(provider => cards[provider].key.value.trim() !== '');
  const clearTypedKeys = () => {
    for (const provider of PROVIDERS) cards[provider].key.value = '';
  };

  for (const provider of PROVIDERS) renderKey(provider);
  return { load, refresh, readValues, setValues, typedKeys, clearTypedKeys, setStatus };
}
