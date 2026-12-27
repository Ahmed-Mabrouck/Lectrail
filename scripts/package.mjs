/**
 * @file Builds the two downloads of a release into `dist/` (`npm run package`):
 *
 * - `lectrail-<version>-store.zip` for the Chrome Web Store: the extension's files at the top, and no
 *   `key` in the manifest, since the store gives the extension its id.
 * - `lectrail-<version>.zip` to install by hand: a `lectrail` folder to load unpacked. It keeps `key`,
 *   so the extension's id, and with it the library and the Google sign-in address, stays the same in
 *   every folder and version.
 *
 * Both hold only what the extension runs, with the license and the third-party notices.
 */
import {
  copyFileSync,
  cpSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  rmSync,
  statSync,
  writeFileSync
} from 'node:fs';
import { execFileSync } from 'node:child_process';

const root = new URL('../', import.meta.url).pathname,
  dist = root + 'dist/',
  { version } = JSON.parse(readFileSync(root + 'package.json', 'utf8')),
  manifest = JSON.parse(readFileSync(root + 'extension/manifest.json', 'utf8'));
if (manifest.version !== version)
  throw Error(`The manifest is ${manifest.version} and package.json is ${version}.`);

/**
 * Zips a folder. The same content always gives the same file: names in order, one fixed time.
 *
 * @param {string} folder What to zip.
 * @param {string} archive The zip's path; an old one is replaced.
 */
function zip(folder, archive) {
  const files = readdirSync(folder, { recursive: true })
    .filter(f => statSync(`${folder}/${f}`).isFile())
    .toSorted();
  for (const file of files)
    execFileSync('/usr/bin/touch', ['-t', '202601010000', `${folder}/${file}`]);
  rmSync(archive, { force: true });
  execFileSync('/usr/bin/zip', ['-qX', archive, '-@'], { cwd: folder, input: files.join('\n') });
  console.log(
    `${archive.slice(root.length)}: ${files.length} files, ${(statSync(archive).size / 1048576).toFixed(1)} MB`
  );
}
/**
 * Puts a download's content together in a fresh folder.
 *
 * @param {string} folder Emptied first.
 * @param {string} content Where the extension's files go: `folder` or a folder inside it.
 */
function stage(folder, content) {
  rmSync(folder, { recursive: true, force: true });
  mkdirSync(folder, { recursive: true });
  cpSync(root + 'extension', content, {
    recursive: true,
    filter: path => !path.endsWith('.DS_Store')
  });
  for (const file of ['LICENSE', 'THIRD-PARTY-NOTICES.md'])
    copyFileSync(root + file, `${content}/${file}`);
}

const store = dist + 'store';
stage(store, store);
const { key, ...listed } = manifest;
if (!key) throw Error('manifest.json has no key: the install by hand would lose its id.');
writeFileSync(store + '/manifest.json', JSON.stringify(listed, null, 2) + '\n');
zip(store, `${dist}lectrail-${version}-store.zip`);

const manual = dist + 'manual';
stage(manual, manual + '/lectrail');
zip(manual, `${dist}lectrail-${version}.zip`);
