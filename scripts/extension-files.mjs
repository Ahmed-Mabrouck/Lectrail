/**
 * @file The extension's own files, for the scripts and tests that read them all. The bundled
 * libraries (`vendor/`) and the generated translations (`_locales/`) are left out.
 */
import { readFileSync, readdirSync } from 'node:fs';

/** The `extension/` folder. */
const extensionFolder = new URL('../extension/', import.meta.url);

/**
 * Lists the extension's files with a suffix, in every folder.
 *
 * @param {string} suffix The end of the name, such as `.js`.
 * @returns {string[]} Paths inside `extension/`, such as `notes/core.js`, in name order.
 */
export const extensionFiles = suffix =>
  readdirSync(extensionFolder, { recursive: true })
    .map(file => file.replaceAll('\\', '/'))
    .filter(file => file.endsWith(suffix) && !/^(?:vendor|_locales)\//.test(file))
    .toSorted();

/**
 * Reads one file of the extension as text.
 *
 * @param {string} file Its path inside `extension/`.
 * @returns {string} The file's content.
 */
export const readExtension = file => readFileSync(new URL(file, extensionFolder), 'utf8');
