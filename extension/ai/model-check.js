/**
 * @file When an AI service no longer offers a model the learner uses. The service answers 404 for
 * it, and notes would stop. The runner (ai-runner.js) then reads the service's model list, and if
 * another model can do the step for no more money, it answers this call instead. The choice in
 * Preferences is never changed, and the study window says what is happening until the learner
 * chooses.
 *
 * A replacement is only ever the step's default or a model used for another note step of the same
 * service, still offered, with known prices, and no costlier per token than the one that is gone.
 * Without one, the task waits. A meaning search's embeddings are never replaced: two models'
 * vectors can't be compared.
 *
 * The rules are pure; `createModelCheck()` keeps MODEL_NOTICE through a `store` argument (db.js).
 */

import { t } from '../shared/i18n.js';
import { MODEL_DEFAULTS } from '../shared/settings.js';

/**
 * The key of the notices in `records`, left out of backups:
 * `{ 'claude:<model>': { provider, model, step, using, at } }`, `using` empty when nothing could
 * replace the model and `at` in epoch milliseconds.
 */
export const MODEL_NOTICE = 'model-notice';
/**
 * After this long, in milliseconds (a day), the saved model is asked again: a service can bring one
 * back.
 */
export const RETRY_MS = 24 * 3600 * 1000;

/** Each service's name as people read it. */
const NAMES = { claude: 'Claude', openai: 'OpenAI' };
/** The steps whose models may stand in for one another. */
const NOTE_STEPS = ['draft', 'interval', 'cleanup', 'escalation', 'tutor'];
/**
 * Whether an error says the model is not offered.
 *
 * @param {{ status?: number, code?: string }} [error] A provider error.
 * @returns {boolean} True for a 404 `not_found`.
 */
export const modelGone = error => error?.status === 404 && error.code === 'not_found';
/**
 * A notice's key.
 *
 * @param {string} provider The AI service.
 * @param {string} model The model id.
 * @returns {string}
 */
const keyOf = (provider, model) => `${provider}:${model}`;

/**
 * Whether `price` is known and not above `was` on anything the service charges for.
 *
 * @param {object} [price] The candidate's price table entry.
 * @param {object} [was] The gone model's entry.
 * @returns {boolean} False when either is unknown.
 */
function noCostlier(price, was) {
  if (!price || !was) return false;
  const fields = ['input', 'output', 'cacheRead', 'cacheWrite', 'perMinute'];
  // A long request can have its own, higher price (`longInput`): compared as such.
  const long = (p, key) => p[`long${key[0].toUpperCase()}${key.slice(1)}`] ?? p[key];
  return (
    fields.every(key => (Number(price[key]) || 0) <= (Number(was[key]) || 0)) &&
    ['input', 'output'].every(
      key => (Number(long(price, key)) || 0) <= (Number(long(was, key)) || 0)
    )
  );
}

/**
 * The model to answer `step` in place of `model`.
 *
 * @param {object} options What is gone and what exists.
 * @param {string} options.provider The AI service.
 * @param {string} options.step The step being run.
 * @param {string} options.model The saved model that is gone.
 * @param {import('../shared/types.js').Settings} options.settings The learner's models and prices.
 * @param {string[]} options.offered The ids the service lists.
 * @returns {string} The replacement's id, or '' when there is none.
 */
export function replacementModel({ provider, step, model, settings, offered }) {
  if (provider === 'openai' && step === 'search') return '';
  const own = settings.models?.[provider] || {},
    defaults = MODEL_DEFAULTS[provider],
    prices = settings.prices || {},
    known = new Set(offered);
  const candidates = [
    defaults[step],
    ...(step === 'transcription'
      ? []
      : [...NOTE_STEPS.map(s => own[s]), ...NOTE_STEPS.map(s => defaults[s])])
  ];
  return (
    candidates.find(
      id => id && id !== model && known.has(id) && noCostlier(prices[id], prices[model])
    ) || ''
  );
}

/**
 * The notices that still matter: the model is still the one saved for a step, and the notice is not
 * older than RETRY_MS.
 *
 * @param {object} [record] The stored MODEL_NOTICE value.
 * @param {import('../shared/types.js').Settings} settings The preferences.
 * @param {number} [now] Epoch milliseconds.
 * @returns {{ provider: string, model: string, step: string, using: string, at: number }[]}
 */
export function modelNotices(record, settings, now = Date.now()) {
  return Object.values(record || {}).filter(
    n =>
      n &&
      now - n.at < RETRY_MS &&
      Object.values(settings.models?.[n.provider] || {}).includes(n.model)
  );
}
/**
 * What the study window says about a gone model.
 *
 * @param {{ provider: string, model: string, using: string }} notice `using` empty when nothing
 *   replaces the model.
 * @returns {string} One or two sentences in the interface's language.
 */
export const noticeText = ({ provider, model, using }) =>
  using
    ? t(
        '{name} no longer offers {model}. Lectrail uses {using} for now, which costs no more. Your choice in Preferences is unchanged.',
        { name: NAMES[provider], model, using }
      )
    : t(
        '{name} no longer offers {model}, and no model you have a price for can replace it at the same cost. Tasks that use it wait until you choose another.',
        { name: NAMES[provider], model }
      );

/**
 * Makes the runner's model check.
 *
 * @param {object} options Its collaborators.
 * @param {{ get: (key: string) => Promise<unknown>, put: (key: string, value: unknown) =>
 *   Promise<unknown> }} options.store Where the notices are kept (db.js).
 * @param {typeof import('./providers.js').listModels} options.listModels Reads a service's model
 *   list.
 * @param {typeof fetch} [options.fetchImpl] Replaces the global fetch.
 * @param {(text: string, error?: boolean) => Promise<unknown>} options.status Shows a status line;
 *   `error` marks it as a problem.
 * @param {() => number} [options.now] Epoch milliseconds.
 * @returns {{ current: Function, replace: Function }}
 */
export function createModelCheck({ store, listModels, fetchImpl, status, now = () => Date.now() }) {
  /**
   * The stored notices.
   *
   * @returns {Promise<object>} By key; empty when there are none.
   */
  const read = async () => (await store.get(MODEL_NOTICE)) || {};
  /**
   * Stores one notice.
   *
   * @param {string} provider The AI service.
   * @param {string} model The gone model.
   * @param {string} step The step that met it.
   * @param {string} using Its replacement, or ''.
   * @returns {Promise<unknown>}
   */
  const keep = async (provider, model, step, using) =>
    store.put(MODEL_NOTICE, {
      ...(await read()),
      [keyOf(provider, model)]: { provider, model, step, using, at: now() }
    });
  return {
    /**
     * The model to start a call with: the saved one, or what replaced it within the last day.
     *
     * @param {string} provider The AI service.
     * @param {string} model The saved model.
     * @returns {Promise<string>}
     */
    async current(provider, model) {
      const known = (await read())[keyOf(provider, model)];
      return known?.using && now() - known.at < RETRY_MS ? known.using : model;
    },
    /**
     * Finds a stand-in after a call answered that its model is gone, keeps a notice and shows it.
     *
     * @param {object} call The failed call.
     * @param {string} call.provider The AI service.
     * @param {string} call.step The step being run.
     * @param {string} call.model The saved model.
     * @param {string} call.failed The model that answered 404.
     * @param {import('../shared/types.js').Settings} call.settings The preferences.
     * @param {string} call.apiKey The saved key.
     * @param {AbortSignal} [call.signal] Cancels the list request.
     * @param {Error} call.error The call's first error.
     * @returns {Promise<string>} The model to use instead of the saved one.
     * @throws {Error} With code `model-gone` when nothing can replace it; `call.error` as it was
     *   when the model list can't be read.
     */
    async replace({ provider, step, model, failed, settings, apiKey, signal, error }) {
      let offered;
      try {
        offered = (await listModels({ provider, apiKey, fetchImpl, signal })).map(m => m.id);
      } catch {
        throw error;
      }
      const using = replacementModel({
          provider,
          step,
          model,
          settings,
          offered: offered.filter(id => id !== failed)
        }),
        notice = { provider, model, using };
      await keep(provider, model, step, using);
      if (!using)
        throw Object.assign(Error(noticeText(notice)), { retryable: false, code: 'model-gone' });
      await status(noticeText(notice), true);
      return using;
    }
  };
}
