/**
 * @file Draws the toolbar and store icons from the mark (`npm run icons`), in headless Chrome.
 *
 * The 16 px icon has a source of its own, `extension/assets/icons/icon-16.svg`, drawn on the 16 px
 * grid. The 32, 48 and 128 px ones come from `extension/assets/mark.svg`. The 128 px icon follows
 * the Chrome Web Store's rule: about 96 px of artwork centered on a transparent canvas.
 *
 * `npm run icons -- --check` writes nothing and fails when an icon differs.
 */
import { readFile, writeFile, mkdtemp, rm } from 'node:fs/promises';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserPath } from '../tests/browser/browser-path.mjs';

const extension = new URL('../extension/', import.meta.url);
const ICONS = [
  { size: 16, source: 'assets/icons/icon-16.svg', art: 16 },
  { size: 32, source: 'assets/mark.svg', art: 32 },
  { size: 48, source: 'assets/mark.svg', art: 48 },
  { size: 128, source: 'assets/mark.svg', art: 96 }
];
const check = process.argv.includes('--check');

const executable = browserPath();
const profile = await mkdtemp(join(tmpdir(), 'lectrail-icons-'));
const chrome = spawn(
  executable,
  [
    '--headless=new',
    '--disable-gpu',
    '--force-color-profile=srgb',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    '--user-data-dir=' + profile,
    'about:blank'
  ],
  { stdio: ['ignore', 'ignore', 'pipe'] }
);
// Chrome's updater can inherit this output and outlive Chrome. Let go of it, or Node waits.
chrome.once('exit', () => chrome.stderr.destroy());
let socket;
try {
  const endpoint = await new Promise((resolve, reject) => {
    let stderr = '';
    const timeout = setTimeout(
      () => reject(Error('Chrome did not start within 15 seconds.')),
      15000
    );
    chrome.once('error', error => {
      clearTimeout(timeout);
      reject(error);
    });
    chrome.once('exit', code => {
      clearTimeout(timeout);
      reject(Error('Chrome exited: ' + code + ' ' + stderr.slice(-1200)));
    });
    chrome.stderr.on('data', chunk => {
      stderr += chunk;
      const m = stderr.match(/DevTools listening on (ws:\/\/[^\s]+)/);
      if (m) {
        clearTimeout(timeout);
        resolve(m[1]);
      }
    });
  });
  const url = new URL(endpoint),
    targets = await (await fetch(`http://${url.host}/json`)).json();
  socket = new WebSocket(targets.find(t => t.type === 'page').webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    socket.onopen = resolve;
    socket.onerror = reject;
  });
  let seq = 0;
  const pending = new Map();
  socket.onmessage = e => {
    const data = JSON.parse(e.data);
    if (!data.id) return;
    const p = pending.get(data.id);
    pending.delete(data.id);
    if (data.error) p.reject(Error(data.error.message));
    else p.resolve(data.result);
  };
  const cdp = (method, params = {}) =>
    new Promise((resolve, reject) => {
      const id = ++seq;
      pending.set(id, { resolve, reject });
      socket.send(JSON.stringify({ id, method, params }));
    });
  async function evaluate(expression) {
    const result = await cdp('Runtime.evaluate', {
      expression,
      awaitPromise: true,
      returnByValue: true
    });
    if (result.exceptionDetails)
      throw Error(result.exceptionDetails.exception?.description || result.exceptionDetails.text);
    return result.result.value;
  }

  let changed = 0;
  for (const { size, source, art } of ICONS) {
    // Give the SVG an explicit pixel size so Chrome rasterizes the vector at the target size
    // and the canvas copies it 1:1, with no resampling.
    const svg = (await readFile(new URL(source, extension), 'utf8')).replace(
      /<svg\b[^>]*?(?=\s*>)/,
      tag => tag.replace(/\s(width|height)="[^"]*"/g, '') + ` width="${art}" height="${art}"`
    );
    const offset = (size - art) / 2;
    const encoded = await evaluate(`(async () => {
      const img = new Image();
      img.src = 'data:image/svg+xml;base64,' + ${JSON.stringify(Buffer.from(svg).toString('base64'))};
      await img.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = ${size};
      canvas.getContext('2d').drawImage(img, ${offset}, ${offset}, ${art}, ${art});
      return canvas.toDataURL('image/png').split(',')[1];
    })()`);
    const png = Buffer.from(encoded, 'base64');
    const target = new URL(`assets/icons/icon-${size}.png`, extension);
    const current = await readFile(target).catch(() => null);
    const same = current?.equals(png);
    if (!same) changed++;
    const hash = createHash('sha256').update(png).digest('hex').slice(0, 12);
    console.log(
      `icon-${size}.png  ${String(png.length).padStart(5)} bytes  sha256 ${hash}  ` +
        (same ? 'unchanged' : check ? 'DIFFERS' : 'written') +
        `  (from ${source}${art === size ? '' : `, ${art} px art`})`
    );
    if (!same && !check) await writeFile(target, png);
  }
  if (check && changed) {
    process.exitCode = 1;
    console.error(`${changed} file(s) differ from npm run icons. Run it and commit the result.`);
  }
} finally {
  socket?.close();
  chrome.kill();
  await new Promise(resolve =>
    chrome.exitCode !== null || chrome.signalCode !== null
      ? resolve()
      : chrome.once('exit', resolve)
  );
  await rm(profile, { recursive: true, force: true });
}
