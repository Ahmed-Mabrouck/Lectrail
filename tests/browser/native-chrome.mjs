/**
 * @file Chrome with the extension loaded in an empty profile, for the short native checks
 * (native-arabic.mjs, native-notebook.mjs): started, driven over the DevTools protocol, and
 * removed with its profile when the check ends.
 */
import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { browserPath } from './browser-path.mjs';

/**
 * Runs a check in Chrome.
 *
 * @param {object} options What to start.
 * @param {string} options.path The extension's folder.
 * @param {string[]} [options.flags] More command-line flags, last.
 * @param {(chrome: object) => Promise<void>} check The check. It gets the extension's `id`;
 *   `call(method, params, session)` for the DevTools protocol and `on(handler)` for its events;
 *   `open(page)`, which opens a page of the extension and returns its session; `attach(targetId)`;
 *   `evaluate(session, expression)`; and `until(what, fn)`, which waits up to 15 seconds.
 * @returns {Promise<void>} Resolves when the check has passed.
 * @throws {Error} When Chrome doesn't start or the check fails.
 */
export async function withExtension({ path, flags = [] }, check) {
  const profile = await mkdtemp(join(tmpdir(), 'lectrail-check-')),
    chrome = spawn(
      browserPath(),
      [
        '--headless=new',
        '--mute-audio',
        '--enable-unsafe-extension-debugging',
        // A throwaway profile has nothing to encrypt, and Chrome loads no page while the Mac's keychain
        // doesn't answer.
        '--use-mock-keychain',
        '--no-first-run',
        '--no-default-browser-check',
        '--remote-debugging-port=0',
        '--user-data-dir=' + profile,
        ...flags
      ],
      { stdio: ['ignore', 'ignore', 'pipe'] }
    );
  // Chrome's updater can inherit this output and outlive Chrome. Let go of it, or Node waits.
  chrome.once('exit', () => chrome.stderr.destroy());
  let socket;
  try {
    const endpoint = await new Promise((resolve, reject) => {
      let log = '';
      const timer = setTimeout(() => reject(Error('Chrome startup timed out')), 15000);
      chrome.on('error', reject);
      chrome.on('exit', code => reject(Error('Chrome exited ' + code + ' ' + log.slice(-1000))));
      chrome.stderr.on('data', c => {
        log += c;
        const match = log.match(/DevTools listening on (ws:\/\/[^\s]+)/);
        if (match) {
          clearTimeout(timer);
          resolve(match[1]);
        }
      });
    });
    socket = new WebSocket(endpoint);
    await new Promise((resolve, reject) => {
      socket.onopen = resolve;
      socket.onerror = reject;
    });
    let counter = 0;
    const pending = new Map(),
      handlers = [];
    socket.onmessage = e => {
      const m = JSON.parse(e.data),
        waiting = pending.get(m.id);
      if (!m.id) for (const handler of handlers) handler(m);
      if (!waiting) return;
      pending.delete(m.id);
      m.error ? waiting.reject(Error(m.error.message)) : waiting.resolve(m.result);
    };
    const call = (method, params = {}, sessionId) =>
      new Promise((resolve, reject) => {
        const id = ++counter,
          // A page that never answers fails the check by name instead of holding it up.
          timer = setTimeout(
            () => reject(Error(`No answer: ${method} ${params.expression?.slice(0, 200) || ''}`)),
            20000
          );
        pending.set(id, {
          resolve: value => (clearTimeout(timer), resolve(value)),
          reject: error => (clearTimeout(timer), reject(error))
        });
        socket.send(JSON.stringify({ id, method, params, ...(sessionId ? { sessionId } : {}) }));
      });
    const attach = async targetId =>
      (await call('Target.attachToTarget', { targetId, flatten: true })).sessionId;
    const evaluate = async (session, expression) => {
      const r = await call(
        'Runtime.evaluate',
        { expression, awaitPromise: true, returnByValue: true, userGesture: true },
        session
      );
      if (r.exceptionDetails)
        throw Error(r.exceptionDetails.exception?.description || r.exceptionDetails.text);
      return r.result.value;
    };
    const until = async (what, fn) => {
      for (let i = 0; i < 150; i++) {
        const value = await fn();
        if (value) return value;
        await new Promise(r => setTimeout(r, 100));
      }
      throw Error('Timed out: ' + what);
    };
    const { id } = await call('Extensions.loadUnpacked', { path });
    const open = async page => {
      const url = `chrome-extension://${id}/${page}`,
        session = await attach((await call('Target.createTarget', { url })).targetId);
      await until(page, () =>
        evaluate(
          session,
          `location.href === ${JSON.stringify(url)} && document.readyState === 'complete'`
        )
      );
      return session;
    };
    await check({
      id,
      call,
      on: handler => void handlers.push(handler),
      open,
      attach,
      evaluate,
      until
    });
  } finally {
    socket?.close();
    chrome.kill();
    // A page that hangs can keep Chrome from closing.
    const force = setTimeout(() => chrome.kill('SIGKILL'), 5000);
    await new Promise(resolve =>
      chrome.exitCode !== null || chrome.signalCode !== null
        ? resolve()
        : chrome.once('exit', resolve)
    );
    clearTimeout(force);
    await rm(profile, { recursive: true, force: true });
  }
}
