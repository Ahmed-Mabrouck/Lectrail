/**
 * @file Rewrites tests/fixtures/replay/ from the handcrafted responses in provider-scenarios.mjs.
 * Run after a deliberate change to a request shape:
 *
 *     node tests/support/make-replay-fixtures.mjs
 *
 * No request reaches a provider.
 */
import { readdir, rm, writeFile } from 'node:fs/promises';
import { createReplayFetch } from '../../extension/ai/replay.js';
import { fileStore, fixtureDir } from './replay-store.mjs';
import { SCENARIOS, runScenario } from './provider-scenarios.mjs';

for (const file of await readdir(fixtureDir).catch(() => []))
  if (file.endsWith('.json')) await rm(fixtureDir + file);
const store = fileStore(),
  index = {};
for (const [name, { response }] of Object.entries(SCENARIOS)) {
  let key;
  const record = createReplayFetch({
    mode: 'record',
    // An Interval call of a short lecture is its Real-time draft: the request is the same, so the
    // earlier scenario keeps its recorded response.
    store: {
      get: store.get,
      set: async (k, value) => {
        key = k;
        if (!(name.startsWith('interval-') && k in index)) await store.set(k, value);
      }
    },
    // Stands in for the provider: it answers with the handcrafted response and never touches
    // the network.
    fetchImpl: async () =>
      new Response(response.body, {
        status: response.status,
        headers: { 'content-type': response.contentType }
      })
  });
  await runScenario(name, record).catch(() => {});
  if (!key) throw Error('Scenario sent no request: ' + name);
  if (!(name.startsWith('interval-') && key in index)) index[key] = name;
}
await writeFile(fixtureDir + 'index.json', JSON.stringify(index, null, 2) + '\n');
console.log(`Wrote ${Object.keys(index).length} replay fixtures to ${fixtureDir}`);
