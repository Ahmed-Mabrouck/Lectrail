/**
 * @file Key checks and model-list loading for the provider settings. No DOM. The API key is read
 * from chrome.storage.local (or taken from what the learner typed), used for one request, and never
 * returned, logged or placed in a message. providers.js loads on demand because it pulls in the
 * vendored Anthropic SDK.
 */

import { getKey } from '../shared/keys.js';
import { PROVIDER_NAMES } from '../ai/provider-model.js';
import { t, tn } from '../shared/i18n.js';

const TIMEOUT_MS = 20000;
const loadProviders = deps => deps?.providers ?? import('../ai/providers.js');

/**
 * Removes the key from a message, in case a provider echoes it back.
 *
 * @param {*} message The error or result text; null and undefined become empty.
 * @param {string} [key] The key to hide.
 * @returns {string} The message with every copy of the key replaced.
 */
export function scrub(message, key) {
  const text = String(message ?? '');
  return key ? text.split(key).join(t('[key hidden]')) : text;
}

/**
 * Tests a key with the provider's model list. Never throws.
 *
 * @param {object} [options] What to test.
 * @param {'claude'|'openai'} options.provider The AI service.
 * @param {string} [options.typedKey] A key typed but not saved; without one, the saved key is
 *   tested.
 * @param {Function} [options.fetchImpl] A stand-in for `fetch`, for tests.
 * @param {AbortSignal} [options.signal] Cancels the request; by default it times out after 20 s.
 * @param {{ providers?: object }} [options.deps] A stand-in for providers.js, for tests.
 * @returns {Promise<{ ok: boolean, message: string, code?: string }>} The message is safe to show.
 */
export async function checkKey({ provider, typedKey = '', fetchImpl, signal, deps } = {}) {
  const name = PROVIDER_NAMES[provider];
  const apiKey = String(typedKey || '').trim() || (await getKey(provider));
  if (!apiKey)
    return {
      ok: false,
      message: t('No {name} key to test. Paste one, or save it first.', { name })
    };
  try {
    const { testKey } = await loadProviders(deps);
    const result = await testKey({
      provider,
      apiKey,
      fetchImpl,
      signal: signal ?? AbortSignal.timeout(TIMEOUT_MS)
    });
    if (result.ok)
      return {
        ok: true,
        message: tn(
          result.models,
          {
            one: '{name} accepted the key. {n} model available.',
            other: '{name} accepted the key. {n} models available.'
          },
          { name, n: result.models }
        )
      };
    return { ok: false, code: result.code, message: scrub(result.message, apiKey) };
  } catch (error) {
    return { ok: false, message: scrub(error?.message || t('The test did not finish.'), apiKey) };
  }
}

/**
 * Lists the models the saved key can use. Never throws.
 *
 * @param {object} [options] Whose list to load.
 * @param {'claude'|'openai'} options.provider The AI service.
 * @param {Function} [options.fetchImpl] A stand-in for `fetch`, for tests.
 * @param {AbortSignal} [options.signal] Cancels the request; by default it times out after 20 s.
 * @param {{ providers?: object }} [options.deps] A stand-in for providers.js, for tests.
 * @returns {Promise<{ ok: boolean, models: { id: string, name: string }[], message: string }>} With
 *   no models when there is no key or the list did not load; the message says which.
 */
export async function loadModels({ provider, fetchImpl, signal, deps } = {}) {
  const apiKey = await getKey(provider);
  if (!apiKey)
    return {
      ok: false,
      models: [],
      message: t('Save your {name} key first.', { name: PROVIDER_NAMES[provider] })
    };
  try {
    const { listModels } = await loadProviders(deps);
    const models = await listModels({
      provider,
      apiKey,
      fetchImpl,
      signal: signal ?? AbortSignal.timeout(TIMEOUT_MS)
    });
    return {
      ok: true,
      models,
      message: tn(
        models.length,
        { one: '{n} model loaded.', other: '{n} models loaded.' },
        { n: models.length }
      )
    };
  } catch (error) {
    return {
      ok: false,
      models: [],
      message: scrub(error?.message || t('The model list did not load.'), apiKey)
    };
  }
}
