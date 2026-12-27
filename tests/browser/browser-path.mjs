/** @file Finds the Chrome that the browser tests and the picture scripts drive. */
import { existsSync } from 'node:fs';

const CHROME = {
  darwin: ['/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'],
  linux: ['/usr/bin/google-chrome', '/usr/bin/google-chrome-stable'],
  win32: ['C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe']
};

/**
 * The path of the browser to run: `LECTRAIL_BROWSER` when it is set, else Chrome where it is
 * usually installed.
 *
 * @returns {string} The executable's path.
 * @throws {Error} When no such file exists.
 */
export function browserPath() {
  const chosen = process.env.LECTRAIL_BROWSER,
    candidates = chosen ? [chosen] : (CHROME[process.platform] ?? []),
    found = candidates.find(path => existsSync(path));
  if (!found)
    throw Error(
      `Chrome was not found (looked in: ${candidates.join(', ')}). ` +
        'Install it, or set LECTRAIL_BROWSER to the path of a Chromium browser.'
    );
  return found;
}
