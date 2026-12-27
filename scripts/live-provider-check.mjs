/**
 * @file A check against the real AI services: one key test and one tiny answer from each. It costs
 * a fraction of a cent, so no npm script runs it:
 *
 *     ANTHROPIC_API_KEY=... OPENAI_API_KEY=... node scripts/live-provider-check.mjs
 *
 * A service without a key in the environment is skipped. Keys are never printed.
 */
import { generate, testKey } from '../extension/ai/providers.js';

const checks = [
  { provider: 'claude', key: process.env.ANTHROPIC_API_KEY, model: 'claude-haiku-5-5' },
  { provider: 'openai', key: process.env.OPENAI_API_KEY, model: 'gpt-6-luna' }
];
const schema = {
  type: 'object',
  properties: { word: { type: 'string' } },
  required: ['word'],
  additionalProperties: false
};
let failed = false;
for (const { provider, key, model } of checks) {
  if (!key) {
    console.log(`${provider}: skipped (no key in the environment)`);
    continue;
  }
  try {
    const keyCheck = await testKey({ provider, apiKey: key });
    console.log(`${provider}: testKey`, keyCheck.ok ? `ok, ${keyCheck.models} models` : keyCheck);
    if (!keyCheck.ok) {
      failed = true;
      continue;
    }
    let streamed = 0;
    const output = await generate({
      provider,
      apiKey: key,
      model,
      prompt: {
        system: 'Reply with JSON only.',
        text: 'Return the word "ready" in the field word.',
        images: []
      },
      schema,
      schemaName: 'live_check',
      maxTokens: 200,
      onText: delta => (streamed += delta.length)
    });
    console.log(`${provider}: generate`, {
      result: output.result,
      usage: output.usage,
      model: output.model,
      stopReason: output.stopReason,
      streamedCharacters: streamed
    });
  } catch (error) {
    failed = true;
    console.log(`${provider}: failed`, {
      status: error.status,
      code: error.code,
      retryable: error.retryable,
      message: error.message
    });
  }
}
process.exitCode = failed ? 1 : 0;
