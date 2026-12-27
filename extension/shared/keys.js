/**
 * @file The API keys. They live only in `chrome.storage.local`, under `apiKey:<provider>`. They
 * never go in IndexedDB, settings, exports or backups, and are never logged or included in error
 * messages. Used by the service worker and the Lectrail pages.
 */

import { t } from './i18n.js';

const PROVIDERS = ['claude', 'openai'];
/**
 * The storage name of a service's key.
 *
 * @param {string} provider `claude` or `openai`.
 * @returns {string} `apiKey:<provider>`.
 * @throws {Error} When the provider is unknown.
 */
const storageKey = provider => {
  if (!PROVIDERS.includes(provider)) throw Error(t('Choose a valid provider.'));
  return `apiKey:${provider}`;
};

/**
 * Closes `chrome.storage.local` to content scripts. Chrome lets them read it by default, and
 * Lectrail's run inside course tabs. They never use storage, so the service worker closes it each
 * time it starts. A Chrome that refuses keeps its default.
 *
 * @returns {Promise<boolean>} Whether it is closed.
 */
export async function closeKeysToPages() {
  try {
    await chrome.storage.local.setAccessLevel({ accessLevel: 'TRUSTED_CONTEXTS' });
    return true;
  } catch {
    return false;
  }
}

/**
 * Reads a service's saved key.
 *
 * @param {string} provider `claude` or `openai`.
 * @returns {Promise<string|null>} The key, or null when none is saved.
 * @throws {Error} When the provider is unknown.
 */
export async function getKey(provider) {
  const name = storageKey(provider);
  const value = (await chrome.storage.local.get(name))[name];
  return typeof value === 'string' && value ? value : null;
}

/**
 * Saves a service's key, trimmed.
 *
 * @param {string} provider `claude` or `openai`.
 * @param {string} key The key as typed or pasted.
 * @returns {Promise<void>}
 * @throws {Error} When the provider is unknown, or the key is empty, holds spaces or line breaks,
 *   or is over 300 characters. The message never quotes the key.
 */
export async function setKey(provider, key) {
  const name = storageKey(provider);
  if (typeof key !== 'string') throw Error(t('Enter an API key.'));
  const trimmed = key.trim();
  if (!trimmed) throw Error(t('Enter an API key.'));
  if (/\s/.test(trimmed)) throw Error(t('An API key cannot contain spaces or line breaks.'));
  if (trimmed.length > 300) throw Error(t('That API key is too long.'));
  await chrome.storage.local.set({ [name]: trimmed });
}

/**
 * Deletes a service's saved key.
 *
 * @param {string} provider `claude` or `openai`.
 * @returns {Promise<void>}
 * @throws {Error} When the provider is unknown.
 */
export async function removeKey(provider) {
  await chrome.storage.local.remove(storageKey(provider));
}

/**
 * Which services have a saved key, without handing any key out.
 *
 * @returns {Promise<Record<string, boolean>>} True per service with a key.
 */
export async function keyStatus() {
  const names = PROVIDERS.map(storageKey),
    stored = await chrome.storage.local.get(names);
  return Object.fromEntries(
    PROVIDERS.map((provider, i) => [
      provider,
      typeof stored[names[i]] === 'string' && !!stored[names[i]]
    ])
  );
}
