/**
 * @file Who may send runtime messages (extension/shared/senders.js).
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { trustedSender } from '../../extension/shared/senders.js';

const self = {
  id: 'ajinmmbiomoebmholhnbgpeeijffjnpb',
  origin: 'chrome-extension://ajinmmbiomoebmholhnbgpeeijffjnpb/'
};
const tab = { id: 7, url: 'https://www.udemy.com/course/x/learn/lecture/1' };
const message = type => ({ target: 'engine', type });

test('Lectrail’s own pages, engine and service worker may send any message', () => {
  for (const sender of [
    { id: self.id }, // the service worker
    { id: self.id, url: self.origin + 'offscreen.html' },
    { id: self.id, url: self.origin + 'workbench.html?docked=1' }, // the side panel
    { id: self.id, url: self.origin + 'workbench.html?tab=7', tab: { id: 9 } }, // study window
    { id: self.id, url: self.origin + 'resource.html?id=a', tab: { id: 10 } }
  ])
    for (const type of ['start', 'generate', 'changed', 'cancel', 'snipped'])
      assert.equal(trustedSender(sender, message(type), self, ['snipped']), true, sender.url);
});

test('a content script in a lesson’s tab may send only the messages it exists for', () => {
  const page = { id: self.id, url: tab.url, tab };
  assert.equal(trustedSender(page, message('snipped'), self, ['snipped']), true);
  for (const type of ['start', 'generate', 'changed', 'cancel', 'capture', 'attach', 'recover'])
    assert.equal(trustedSender(page, message(type), self, ['snipped']), false, type);
  // A frame inside the page, an about:blank frame, or one with no address at all.
  for (const url of ['https://www.udemy.com/embed', 'about:blank', undefined])
    assert.equal(trustedSender({ ...page, url }, message('generate'), self, ['snipped']), false);
  // No page type is allowed by default.
  assert.equal(trustedSender(page, message('snipped'), self), false);
});

test('another extension, or no sender, is never trusted', () => {
  assert.equal(trustedSender({ id: 'otherextensionid' }, message('start'), self), false);
  assert.equal(trustedSender(undefined, message('start'), self), false);
  assert.equal(
    trustedSender({ id: self.id }, message('start'), { id: undefined, origin: '' }),
    false
  );
});

test('the engine, the study window and the source page check their senders', async () => {
  const read = name => readFile(new URL(`../../extension/${name}`, import.meta.url), 'utf8');
  assert.match(
    await read('capture/engine.js'),
    /trustedSender\(sender, message, lectrailSelf\(\), \['snipped'\]\)/
  );
  assert.match(await read('ui/workbench.js'), /trustedSender\(sender, message, lectrailSelf\(\)\)/);
  assert.match(await read('ui/resource.js'), /trustedSender\(sender, m, lectrailSelf\(\)\)/);
  // The service worker keeps its own check: only Lectrail's pages and engine reach it.
  assert.match(
    await read('background/background.js'),
    /sender\.id !== chrome\.runtime\.id \|\| !sender\.url\?\.startsWith\(chrome\.runtime\.getURL\(''\)\)/
  );
});
