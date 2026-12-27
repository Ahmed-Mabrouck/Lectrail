/**
 * @file The rules every change must keep (`npm run check`, run by CI): the manifest, the content
 * scripts' order, syntax, the controls the code looks up, the vendored libraries, no local address,
 * colors from the tokens only, the translations, and a documentation comment on every module and
 * function. It throws at the first rule broken, naming the file and line.
 */
import { readFileSync, readdirSync, existsSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { parse } from 'acorn';
import { moduleSpecifiers, isRelative } from './esm-imports.mjs';
import { LANGUAGES } from '../extension/shared/i18n.js';
import { messagesFile, problems, texts, unmarked } from './locales.mjs';
import { GUIDES, guideFile, guideSource } from './guide.mjs';
import { extensionFiles, readExtension } from './extension-files.mjs';
import { allDocumentationProblems } from './jsdoc.mjs';
const manifest = JSON.parse(readFileSync(new URL('../extension/manifest.json', import.meta.url)));
if (manifest.manifest_version !== 3) throw Error('Manifest V3 is required.');
if (typeof manifest.key !== 'string' || !manifest.key)
  throw Error('manifest.key pins the extension id; keep it.');
const modules = extensionFiles('.js');
for (const file of modules)
  execFileSync(process.execPath, [
    '--check',
    new URL('../extension/' + file, import.meta.url).pathname
  ]);
for (const file of readdirSync(new URL('./', import.meta.url)).filter(f => f.endsWith('.mjs')))
  execFileSync(process.execPath, ['--check', new URL('./' + file, import.meta.url).pathname]);
for (const file of [
  manifest.background.service_worker,
  ...manifest.content_scripts.flatMap(s => s.js)
])
  if (!existsSync(new URL('../extension/' + file, import.meta.url))) throw Error('Missing ' + file);
// Every injection of the content scripts loads the manifest's files in its order: content.js
// reads adapters.js, so a list that misses one or swaps them breaks course discovery. The
// executeScript calls must list their files literally for this to compare them.
const contentScripts = JSON.stringify(manifest.content_scripts[0].js);
for (const entry of manifest.content_scripts)
  if (JSON.stringify(entry.js) !== contentScripts)
    throw Error('Every manifest content_scripts entry must load ' + contentScripts);
let injections = 0;
for (const file of modules) {
  const visit = node => {
    if (!node || typeof node.type !== 'string') return;
    if (
      node.type === 'CallExpression' &&
      node.callee.type === 'MemberExpression' &&
      node.callee.property.name === 'executeScript'
    ) {
      const files = node.arguments[0]?.properties?.find(
        p => (p.key?.name ?? p.key?.value) === 'files'
      );
      if (files) {
        const list = files.value.elements;
        if (files.value.type !== 'ArrayExpression' || list.some(e => e?.type !== 'Literal'))
          throw Error(`extension/${file}: list the injected files literally`);
        if (JSON.stringify(list.map(e => e.value)) !== contentScripts)
          throw Error(
            `extension/${file}:${node.loc.start.line} injects ${JSON.stringify(list.map(e => e.value))}, not the manifest's ${contentScripts}`
          );
        injections++;
      }
    }
    for (const value of Object.values(node))
      if (Array.isArray(value)) value.forEach(visit);
      else if (value && typeof value.type === 'string') visit(value);
  };
  visit(
    parse(readExtension(file), {
      ecmaVersion: 'latest',
      sourceType: 'module',
      locations: true
    })
  );
}
if (!injections) throw Error('No executeScript call injects the content scripts.');
for (const file of Object.values(manifest.icons || {}))
  if (!existsSync(new URL('../extension/' + file, import.meta.url)))
    throw Error('Missing icon ' + file);
const html = readExtension('workbench.html');
const js = [
  'workbench.js',
  'hub.js',
  'provider-settings.js',
  'notebook-settings.js',
  'notebook-panel.js',
  'guidance.js',
  'welcome.js',
  'storage-panel.js',
  'diagnostics-panel.js'
]
  .map(file => readExtension('ui/' + file))
  .join('\n');
const ids = new Set([...html.matchAll(/id="([^"]+)"/g)].map(m => m[1]));
for (const match of js.matchAll(/\$\('([^']+)'\)/g))
  if (!ids.has(match[1])) throw Error('Missing control ' + match[1]);
for (const file of [
  'styles/tokens.css',
  'styles/style.css',
  'resource.html',
  'styles/resource.css',
  ...Object.keys(GUIDES)
    .filter(language => existsSync(guideSource(language)))
    .map(guideFile),
  'styles/guide.css',
  'sample.html',
  'styles/sample.css',
  'privacy.html',
  'styles/privacy.css',
  manifest.side_panel.default_path.split('?')[0]
])
  if (!existsSync(new URL('../extension/' + file, import.meta.url)))
    throw Error('Missing page ' + file);
// The vendored Anthropic SDK loads with no bundler, so every import in it must be relative:
// a bare or node: specifier would fail inside the extension.
const sdk = new URL('../extension/vendor/anthropic-sdk/', import.meta.url);
if (!existsSync(new URL('index.mjs', sdk)))
  throw Error('Missing the vendored Anthropic SDK; run npm run vendor.');
for (const file of readdirSync(sdk, { recursive: true }).filter(f => f.endsWith('.mjs')))
  for (const { specifier } of moduleSpecifiers(readFileSync(new URL(file, sdk), 'utf8')))
    if (!isRelative(specifier))
      throw Error(`vendor/anthropic-sdk/${file} imports ${specifier ?? 'a computed path'}`);
// The AI providers, and Gemini Notebook upload's Google API and token revoke (google-auth.js,
// notebook-api.js), are called from the service worker and extension pages. They accept calls from a
// browser, so they need no host permission, and Lectrail asks only for what it uses. Gemini Notebook
// does need one: its file upload refuses in a way a page can't read (no CORS header).
for (const [origin, needsPermission] of [
  ['https://api.anthropic.com', false],
  ['https://api.openai.com', false],
  ['https://notebook.googleapis.com', true],
  ['https://oauth2.googleapis.com', false]
]) {
  if (manifest.host_permissions.includes(origin + '/*') !== needsPermission)
    throw Error((needsPermission ? 'Missing' : 'Unneeded') + ' host permission ' + origin);
  if (!manifest.content_security_policy.extension_pages.includes(origin))
    throw Error('Missing connect-src ' + origin);
}
// Google sign-in goes through chrome.identity.launchWebAuthFlow.
if (!manifest.permissions.includes('identity')) throw Error('Missing the identity permission');
// Lectrail needs no server and no local process, so no extension file may name a local address. One
// exact line may: the test-only hook that lets the browser test, which serves the pages from
// 127.0.0.1, answer in place of the AI services. Vendored libraries are not ours to check.
const ALLOWED =
  "const fixtureContext = globalThis.__LECTRAIL_TEST__ === true && location.hostname === '127.0.0.1';";
for (const file of readdirSync(new URL('../extension/', import.meta.url), { recursive: true }))
  if (!file.startsWith('vendor') && /\.(js|mjs|html|css|json)$/.test(file))
    readFileSync(new URL('../extension/' + file, import.meta.url), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        if (line.trim() !== ALLOWED && /127\.0\.0\.1|localhost/i.test(line))
          throw Error(`extension/${file}:${i + 1} names a local address`);
      });
// One set of color tokens (docs/BRAND.md): hex, rgb and hsl colors live only in tokens.css, the
// toolbar badge constants in brand.js, and the SVGs. Everything else uses var(--token).
const COLOR = /#[0-9a-fA-F]{3,8}\b|\b(?:rgba?|hsla?)\(/;
for (const file of readdirSync(new URL('../extension/', import.meta.url), { recursive: true }))
  if (
    !file.startsWith('vendor') &&
    !['styles/tokens.css', 'shared/brand.js'].includes(file) &&
    /\.(js|mjs|html|css)$/.test(file)
  )
    readFileSync(new URL('../extension/' + file, import.meta.url), 'utf8')
      .split('\n')
      .forEach((line, i) => {
        const match = line.match(COLOR);
        if (match) throw Error(`extension/${file}:${i + 1} has a color (${match[0]}); use a token`);
      });
// The interface's translations (scripts/locales.mjs): every text of the code and the pages is
// found, translated with its {values}, and written to extension/_locales.
const interfaceTexts = texts(),
  localeErrors = [...interfaceTexts.errors];
for (const language of ['en', ...LANGUAGES]) {
  const file = new URL(`../extension/_locales/${language}/messages.json`, import.meta.url);
  if (language !== 'en') {
    const { errors, missing } = problems(language, interfaceTexts);
    localeErrors.push(
      ...errors,
      ...missing.map(text => `locales/${language}.json has no translation of “${text}”`)
    );
  }
  if (!existsSync(file) || readFileSync(file, 'utf8') !== messagesFile(language, interfaceTexts))
    localeErrors.push(`extension/_locales/${language} is out of date; run npm run locales`);
}
localeErrors.push(
  ...unmarked().map(
    found =>
      `${found} is not wrapped in t(); if nobody sees it, say so with an “English only:” comment`
  )
);
if (localeErrors.length) throw Error(localeErrors.slice(0, 20).join('\n'));
// Every module and function says what it is for (scripts/jsdoc.mjs lists all that is missing).
const undocumented = allDocumentationProblems();
if (undocumented.length) throw Error(undocumented.slice(0, 20).join('\n'));
console.log(
  'Manifest, content-script injections, JavaScript syntax, bundled pages, UI control references and vendored SDK imports passed.'
);
