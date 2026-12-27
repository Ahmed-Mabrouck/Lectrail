/**
 * @file The Claude and OpenAI calls (providers.js) and dev replay: parsed results, normalized
 * usage, request shapes and error mapping. No network.
 */
import test from 'node:test';
import assert from 'node:assert/strict';
import { readFile, readdir, writeFile } from 'node:fs/promises';
import {
  generate,
  embed,
  testKey,
  ProviderError,
  anthropicRequest,
  anthropicClient,
  sseEvents
} from '../../extension/ai/providers.js';
import { createReplayFetch, replayKey } from '../../extension/ai/replay.js';
import { NOTE_MAX_TOKENS, notePrompt, applyDraft } from '../../extension/ai/inference.js';
import { TUTOR_MAX_TOKENS, tutorPrompt, validateTutor } from '../../extension/ai/tutor.js';
import { renderLesson } from '../../extension/notes/core.js';
import { fileStore, fixtureDir, memoryStore } from '../support/replay-store.mjs';
import {
  KEYS,
  FRAME_DATA_URL,
  NOTE_RESULT,
  TUTOR_RESULT,
  TUTOR_SOURCES,
  SCENARIOS,
  lessonSession,
  noteInput,
  runScenario
} from '../support/provider-scenarios.mjs';

const goldenFile = new URL('../fixtures/golden/replay-lesson.md', import.meta.url);

// Any fetch outside the replay layer fails the test: replay must never touch the network.
let networkCalls = 0;
const realFetch = globalThis.fetch;
test.beforeEach(() => {
  networkCalls = 0;
  globalThis.fetch = async () => {
    networkCalls++;
    throw Error('Network access is not allowed in provider tests.');
  };
});
test.afterEach(() => {
  globalThis.fetch = realFetch;
  assert.equal(networkCalls, 0, 'a test reached the network');
});

// Replays the fixtures and records every request the providers send (headers included,
// which never reach the store).
function replay() {
  const inner = createReplayFetch({ mode: 'replay', store: fileStore() });
  const requests = [];
  const fetchImpl = async (url, init = {}) => {
    requests.push({
      url: String(url),
      method: init.method || 'GET',
      headers: new Headers(init.headers),
      body: init.body
    });
    return inner(url, init);
  };
  return { fetchImpl, requests };
}
const play = (name, extra) => {
  const { fetchImpl, requests } = replay();
  return { requests, run: runScenario(name, fetchImpl, extra) };
};
const sentJson = request => JSON.parse(request.body);

test('Claude note generation replays to the parsed result and normalized usage', async () => {
  let streamed = '';
  const { run } = play('claude-note-haiku', { onText: delta => (streamed += delta) });
  const output = await run;
  assert.deepEqual(output.result, NOTE_RESULT);
  assert.equal(streamed, output.text);
  assert.deepEqual(output.usage, { input: 1840, output: 412, cacheRead: 0, cacheWrite: 0 });
  assert.equal(output.model, 'claude-haiku-5-5');
  assert.equal(output.stopReason, 'end_turn');

  // Sonnet: an (empty) adaptive-thinking block precedes the text and is skipped.
  const sonnet = await play('claude-note-sonnet').run;
  assert.deepEqual(sonnet.result, NOTE_RESULT);
  assert.deepEqual(sonnet.usage, { input: 312, output: 655, cacheRead: 1528, cacheWrite: 0 });
});

test('OpenAI note generation replays to the parsed result with cached tokens split out', async () => {
  let streamed = '';
  const output = await play('openai-note', { onText: delta => (streamed += delta) }).run;
  assert.deepEqual(output.result, NOTE_RESULT);
  assert.equal(streamed, output.text);
  assert.deepEqual(output.usage, { input: 564, output: 430, cacheRead: 1536, cacheWrite: 0 });
  assert.equal(output.model, 'gpt-6-luna');
  assert.equal(output.stopReason, 'completed');
});

test('tutor answers replay on both providers and pass citation validation', async () => {
  for (const name of ['claude-tutor', 'openai-tutor']) {
    const output = await play(name).run;
    assert.deepEqual(validateTutor(output.result, TUTOR_SOURCES), TUTOR_RESULT);
  }
});

test('provider errors map to retryable or permanent ProviderErrors without the key', async () => {
  const expected = {
    'claude-401': [401, 'unauthorized', false],
    'claude-429': [429, 'rate_limited', true],
    'claude-429-spend-cap': [429, 'quota_exhausted', false],
    'claude-500': [500, 'server_error', true],
    'claude-529': [529, 'overloaded', true],
    'claude-overloaded-mid-stream': [529, 'overloaded', true],
    'claude-refusal': [null, 'refusal', false],
    'claude-incomplete': [null, 'incomplete', false],
    'openai-401': [401, 'unauthorized', false],
    'openai-429': [429, 'rate_limited', true],
    'openai-429-quota': [429, 'quota_exhausted', false],
    'openai-500': [500, 'server_error', true],
    'openai-failed-stream': [null, 'server_error', true],
    'openai-refusal': [null, 'refusal', false],
    'openai-incomplete': [null, 'incomplete', false]
  };
  for (const [name, [status, code, retryable]] of Object.entries(expected)) {
    const { run, requests } = play(name);
    const error = await run.then(
      () => assert.fail(name + ' should fail'),
      e => e
    );
    assert.ok(error instanceof ProviderError, name + ': ' + error);
    assert.deepEqual(
      [error.provider, error.status, error.code, error.retryable],
      [name.split('-')[0], status, code, retryable],
      name
    );
    assert.equal(requests.length, 1, name + ' must not retry inside the call');
    // A refusal or a stop at the output limit is billed, so its usage comes with the error.
    if (['refusal', 'incomplete'].includes(code)) {
      assert.deepEqual(Object.keys(error.usage).sort(), [
        'cacheRead',
        'cacheWrite',
        'input',
        'output'
      ]);
    } else assert.equal(error.usage, undefined, name);
    for (const key of Object.values(KEYS)) {
      assert.ok(!error.message.includes(key), name);
      assert.ok(!JSON.stringify(error).includes(key), name);
    }
  }
});

test('an error that quotes a key, whole or masked, keeps neither in its message', async () => {
  // OpenAI's 401 quotes the key it was sent, masked with its prefix and last characters kept.
  const masked = `sk-proj-${'*'.repeat(40)}${KEYS.openai.slice(-4)}`;
  const answer = message => async () =>
    new Response(JSON.stringify({ error: { message, code: 'invalid_api_key' } }), {
      status: 401,
      headers: { 'content-type': 'application/json' }
    });
  for (const message of [
    `Incorrect API key provided: ${masked}. You can find your API key at https://platform.openai.com/account/api-keys.`,
    `Incorrect API key provided: ${KEYS.openai}.`
  ]) {
    const error = await embed({
      apiKey: KEYS.openai,
      model: 'text-embedding-3-small',
      texts: ['x'],
      fetchImpl: answer(message)
    }).then(
      () => assert.fail('a 401 must fail'),
      e => e
    );
    assert.equal(error.code, 'unauthorized');
    assert.match(
      error.message,
      /^OpenAI returned HTTP 401: Incorrect API key provided: \[redacted\]/
    );
    assert.ok(!error.message.includes(KEYS.openai) && !error.message.includes(masked));
    assert.ok(!/sk-/.test(error.message), error.message);
  }
});

test('network failures and cancellation are classified', async () => {
  const offline = async () => {
    throw new TypeError('fetch failed');
  };
  for (const provider of ['claude', 'openai']) {
    const call = {
      provider,
      apiKey: KEYS[provider],
      model: 'm',
      prompt: { system: 's', text: 't', images: [] },
      maxRetries: 0
    };
    const failure = await generate({ ...call, fetchImpl: offline }).catch(e => e);
    assert.deepEqual([failure.code, failure.retryable], ['network', true], provider);
    const controller = new AbortController();
    controller.abort();
    const canceled = await generate({
      ...call,
      fetchImpl: offline,
      signal: controller.signal
    }).catch(e => e);
    assert.deepEqual([canceled.code, canceled.retryable], ['aborted', false], provider);
    const missing = await generate({ ...call, apiKey: '' }).catch(e => e);
    assert.equal(missing.code, 'missing_key');
  }
});

test('each image follows its frame label on both providers', async () => {
  const claude = play('claude-note-haiku');
  await claude.run;
  const content = sentJson(claude.requests[0]).messages[0].content;
  assert.deepEqual(
    content.map(block => block.type),
    ['text', 'text', 'image']
  );
  assert.equal(content[0].text, notePrompt(noteInput()).text);
  assert.equal(content[1].text, 'Frame f1 at 20 s');
  assert.deepEqual(content[2].source, {
    type: 'base64',
    media_type: 'image/jpeg',
    data: FRAME_DATA_URL.split(',')[1]
  });

  const openai = play('openai-note');
  await openai.run;
  const body = sentJson(openai.requests[0]);
  assert.deepEqual(
    body.input[0].content.map(part => part.type),
    ['input_text', 'input_text', 'input_image']
  );
  assert.equal(body.input[0].content[1].text, 'Frame f1 at 20 s');
  assert.equal(body.input[0].content[2].image_url, FRAME_DATA_URL);
  // The OpenAI request is a strict, unstored Responses request with the note instructions.
  const prompt = notePrompt(noteInput());
  assert.equal(body.store, false);
  assert.equal(body.stream, true);
  assert.equal(body.max_output_tokens, NOTE_MAX_TOKENS);
  assert.equal(body.instructions, prompt.system);
  assert.equal(body.text.format.strict, true);
  assert.deepEqual(body.text.format.schema, prompt.schema);

  const tutor = play('openai-tutor');
  await tutor.run;
  const tutorBody = sentJson(tutor.requests[0]),
    tutorInput = tutorPrompt({ question: 'Why does the loss overshoot?', sources: TUTOR_SOURCES });
  assert.equal(tutorBody.instructions, tutorInput.system);
  assert.equal(tutorBody.max_output_tokens, TUTOR_MAX_TOKENS);
  assert.equal(tutorBody.input[0].content[0].text, tutorInput.text);
  assert.deepEqual(tutorBody.text.format.schema, tutorInput.schema);
});

test('Claude requests carry the required headers and per-model settings', async () => {
  const haiku = play('claude-note-haiku');
  await haiku.run;
  const { headers, url } = haiku.requests[0];
  assert.equal(url, 'https://api.anthropic.com/v1/messages');
  assert.equal(headers.get('authorization'), 'Bearer ' + KEYS.claude);
  assert.equal(headers.get('anthropic-dangerous-direct-browser-access'), 'true');
  assert.match(headers.get('anthropic-version'), /^\d{4}-\d{2}-\d{2}$/);
  const body = sentJson(haiku.requests[0]);
  assert.equal(body.stream, true);
  // The cache breakpoint is on the system prompt; the one-off evidence is never written.
  assert.equal(body.cache_control, undefined);
  assert.deepEqual(body.system, [
    { type: 'text', text: notePrompt(noteInput()).system, cache_control: { type: 'ephemeral' } }
  ]);
  assert.ok(!JSON.stringify(body.messages).includes('cache_control'));
  assert.deepEqual(body.thinking, { type: 'disabled' });
  assert.equal(body.output_config.effort, 'low');
  assert.equal(body.output_config.format.type, 'json_schema');
  assert.deepEqual(body.output_config.format.schema, notePrompt(noteInput()).schema);
  assert.equal(body.max_tokens, 6000, 'thinking is off on Haiku 5.5, so no headroom');
  // No assistant prefill: the only message is the user's.
  assert.deepEqual(
    body.messages.map(m => m.role),
    ['user']
  );

  const sonnet = play('claude-note-sonnet');
  await sonnet.run;
  assert.match(sonnet.requests[0].headers.get('anthropic-beta'), /server-side-fallback-2026-07-01/);
  const sonnetBody = sentJson(sonnet.requests[0]);
  assert.equal(sonnetBody.fallbacks, 'default');
  assert.equal(sonnetBody.output_config.effort, 'medium');
  assert.equal(sonnetBody.thinking, undefined);
  assert.equal(sonnetBody.max_tokens, 6000 + 16000, 'adaptive thinking gets headroom');
  assert.equal(sonnetBody.betas, undefined);
  assert.deepEqual(sonnetBody.system, body.system, 'the system prefix is identical across calls');

  const other = anthropicRequest({
    model: 'claude-opus-5-5',
    prompt: { system: 's', text: 't', images: [] },
    schema: { type: 'object' },
    maxTokens: 10
  });
  assert.equal(other.thinking, undefined);
  assert.equal(other.fallbacks, undefined);
  assert.equal(other.max_tokens, 16010);
  assert.deepEqual(other.output_config, {
    format: { type: 'json_schema', schema: { type: 'object' } }
  });
  assert.equal(
    anthropicRequest({ model: 'x', prompt: { system: 's', text: 't' }, maxTokens: 120000 })
      .max_tokens,
    128000
  );
  assert.equal(anthropicClient({ apiKey: KEYS.claude, fetchImpl: async () => {} }).maxRetries, 1);
});

test('recording stores status, content type and body only, never credentials', async () => {
  const store = memoryStore();
  const recorder = createReplayFetch({
    mode: 'record',
    store,
    fetchImpl: async (url, init) => {
      assert.equal(new Headers(init.headers).get('authorization'), 'Bearer ' + KEYS.claude);
      const { response } = SCENARIOS['claude-note-haiku'];
      return new Response(response.body, {
        status: 200,
        headers: { 'content-type': response.contentType, 'request-id': 'req_secret_header' }
      });
    }
  });
  const output = await runScenario('claude-note-haiku', recorder);
  assert.deepEqual(output.result, NOTE_RESULT);
  const [record] = store.records.values();
  assert.deepEqual(Object.keys(record).sort(), ['body', 'contentType', 'status']);
  const stored = JSON.stringify([...store.records]);
  for (const forbidden of [KEYS.claude, 'authorization', 'x-api-key', 'req_secret_header'])
    assert.ok(!stored.toLowerCase().includes(forbidden.toLowerCase()), forbidden);
  // Every committed fixture is clean too.
  for (const file of await readdir(fixtureDir)) {
    const text = (await readFile(fixtureDir + file, 'utf8')).toLowerCase();
    for (const forbidden of [...Object.values(KEYS), 'authorization', 'x-api-key', 'bearer'])
      assert.ok(!text.includes(forbidden.toLowerCase()), file + ' contains ' + forbidden);
  }
});

test('OpenAI embeddings, transcription and model lists replay', async () => {
  const embedded = play('openai-embed');
  const vectors = await embedded.run;
  assert.deepEqual(vectors.vectors, [
    [0.1, 0.2, 0.3],
    [0.5, -0.25, 0.125]
  ]);
  assert.deepEqual(vectors.usage, { input: 6, output: 0, cacheRead: 0, cacheWrite: 0 });
  assert.equal(embedded.requests[0].url, 'https://api.openai.com/v1/embeddings');

  const spoken = play('openai-transcribe');
  const transcript = await spoken.run;
  assert.equal(transcript.text, 'The learning rate scales every step.');
  assert.deepEqual(transcript.usage, { input: 150, output: 12, cacheRead: 0, cacheWrite: 0 });
  const form = spoken.requests[0].body;
  assert.ok(form instanceof FormData);
  assert.equal(form.get('model'), 'gpt-4o-mini-transcribe');
  assert.equal(form.get('file').name, 'lesson.webm');
  assert.equal(form.get('file').type, 'audio/webm');
  assert.equal(spoken.requests[0].headers.get('content-type'), null, 'fetch sets the boundary');
  assert.equal((await play('openai-transcribe-duration').run).usage.seconds, 30);

  assert.deepEqual(
    (await play('openai-models').run).map(m => m.id),
    ['gpt-6-luna', 'gpt-6-sol', 'gpt-4o-mini-transcribe']
  );
  assert.deepEqual(await play('claude-models').run, [
    { id: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
    { id: 'claude-haiku-5-5', name: 'Claude Haiku 5.5' }
  ]);
});

test('testKey reports pass or fail per provider without throwing', async () => {
  for (const provider of ['claude', 'openai']) {
    const { fetchImpl } = replay();
    assert.deepEqual(await testKey({ provider, apiKey: KEYS[provider], fetchImpl }), {
      ok: true,
      provider,
      models: provider === 'claude' ? 2 : 3
    });
    const rejected = await testKey({
      provider,
      apiKey: KEYS[provider],
      fetchImpl: async () =>
        new Response(
          JSON.stringify({ error: { type: 'authentication_error', message: 'bad key' } }),
          {
            status: 401,
            headers: { 'content-type': 'application/json' }
          }
        )
    });
    assert.deepEqual([rejected.ok, rejected.status, rejected.code], [false, 401, 'unauthorized']);
  }
});

test('replay fails on a missing fixture without network access', async () => {
  const replayFetch = createReplayFetch({ mode: 'replay', store: memoryStore() });
  await assert.rejects(
    replayFetch('https://api.openai.com/v1/models', { method: 'GET' }),
    error => error.name === 'ReplayMissError'
  );
  assert.throws(() => createReplayFetch({ mode: 'live', store: memoryStore() }));
});

test('replay keys ignore JSON key order and multipart boundaries but not content', async () => {
  const url = 'https://api.openai.com/v1/responses';
  assert.equal(
    await replayKey(url, { method: 'POST', body: '{"a":1,"b":{"c":2,"d":3}}' }),
    await replayKey(url, { method: 'POST', body: '{"b":{"d":3,"c":2},"a":1}' })
  );
  assert.notEqual(
    await replayKey(url, { method: 'POST', body: '{"a":1}' }),
    await replayKey(url, { method: 'POST', body: '{"a":2}' })
  );
  const form = bytes => {
    const body = new FormData();
    body.append('file', new Blob([new Uint8Array(bytes)], { type: 'audio/webm' }), 'lesson.webm');
    body.append('model', 'gpt-4o-mini-transcribe');
    return body;
  };
  assert.equal(
    await replayKey(url, { method: 'POST', body: form([1, 2, 3]) }),
    await replayKey(url, { method: 'POST', body: form([1, 2, 3]) })
  );
  assert.notEqual(
    await replayKey(url, { method: 'POST', body: form([1, 2, 3]) }),
    await replayKey(url, { method: 'POST', body: form([1, 2, 4]) })
  );
});

test('server-sent events parse across chunk boundaries and CRLF line endings', async () => {
  const text = 'event: a\r\ndata: {"n":1}\r\n\r\n: comment\n\nevent: b\ndata: {"n":\ndata: 2}\n\n';
  const bytes = new TextEncoder().encode(text);
  const body = new ReadableStream({
    start(controller) {
      for (let i = 0; i < bytes.length; i += 3) controller.enqueue(bytes.slice(i, i + 3));
      controller.close();
    }
  });
  const events = [];
  for await (const event of sseEvents(body)) events.push(event);
  assert.deepEqual(events, [
    { event: 'a', data: { n: 1 } },
    { event: 'b', data: { n: 2 } }
  ]);
});

test('a replayed lecture reproduces the golden note on both providers with zero network calls', async () => {
  const rendered = [];
  for (const name of ['claude-note-haiku', 'openai-note']) {
    const session = lessonSession();
    const input = noteInput(session);
    const { fetchImpl, requests } = replay();
    const { provider, model } = SCENARIOS[name].call.args;
    const prompt = notePrompt(input);
    const output = await generate({
      provider,
      apiKey: KEYS[provider],
      model,
      prompt,
      schema: prompt.schema,
      schemaName: prompt.schemaName,
      maxTokens: 6000,
      fetchImpl,
      maxRetries: 0
    });
    assert.equal(requests.length, 1);
    Object.assign(session, applyDraft(session, input, output.result));
    rendered.push(renderLesson(session));
  }
  assert.equal(rendered[0], rendered[1]);
  if (process.env.UPDATE_GOLDEN) await writeFile(goldenFile, rendered[0]);
  assert.equal(rendered[0], await readFile(goldenFile, 'utf8'));
});

// What every note request guarantees, whichever service it goes to.
test('external image URLs are rejected before any request is sent', async () => {
  let calls = 0;
  const fetchImpl = async () => {
    calls++;
    throw Error('No request should be sent.');
  };
  for (const provider of ['claude', 'openai'])
    await assert.rejects(
      generate({
        provider,
        apiKey: KEYS[provider],
        model: 'm',
        prompt: {
          system: 's',
          text: 't',
          images: [{ label: 'f', dataUrl: 'https://other.example/image.jpg' }]
        },
        fetchImpl
      }),
      error => error instanceof ProviderError && error.code === 'bad_request'
    );
  assert.equal(calls, 0);
});

test('embeddings come back in input order, and malformed vectors are rejected', async () => {
  let bad = false;
  const fetchImpl = async () =>
    new Response(
      JSON.stringify({
        data: bad
          ? [{ index: 0, embedding: ['invalid'] }]
          : [
              { index: 1, embedding: [0, 1] },
              { index: 0, embedding: [1, 0] }
            ],
        usage: { prompt_tokens: 4 }
      }),
      { status: 200, headers: { 'content-type': 'application/json' } }
    );
  const result = await embed({ apiKey: KEYS.openai, model: 'e', texts: ['a', 'b'], fetchImpl });
  assert.deepEqual(result.vectors, [
    [1, 0],
    [0, 1]
  ]);
  assert.equal(result.usage.input, 4);
  bad = true;
  await assert.rejects(
    embed({ apiKey: KEYS.openai, model: 'e', texts: ['a'], fetchImpl }),
    error => error.code === 'invalid_response'
  );
});

test('unreadable structured output is billed: the error carries the usage', async () => {
  const fetchImpl = async () =>
    new Response(
      [
        'event: response.output_text.delta',
        'data: {"type":"response.output_text.delta","delta":"{not json"}',
        '',
        'event: response.completed',
        'data: ' +
          JSON.stringify({
            type: 'response.completed',
            response: {
              status: 'completed',
              output: [{ content: [{ type: 'output_text', text: '{not json' }] }],
              usage: {
                input_tokens: 900,
                input_tokens_details: { cached_tokens: 100 },
                output_tokens: 70
              }
            }
          }),
        '',
        ''
      ].join('\n'),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );
  const error = await generate({
    provider: 'openai',
    apiKey: KEYS.openai,
    model: 'm',
    prompt: { system: 's', text: 't' },
    schema: { type: 'object' },
    fetchImpl
  }).then(
    () => assert.fail('should fail'),
    e => e
  );
  assert.equal(error.code, 'invalid_response');
  assert.deepEqual(error.usage, { input: 800, output: 70, cacheRead: 100, cacheWrite: 0 });
});

// An answer whose connection breaks after its first words: `ends` sends the last chunk and closes the
// stream cleanly, else the connection fails.
const brokenAnswer = (events, ends) => async () => {
  let canceled = false;
  return new Response(
    new ReadableStream({
      cancel() {
        canceled = true;
      },
      start(controller) {
        for (const [event, data] of events)
          controller.enqueue(
            new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
          );
        // Later, so that what was sent is read first.
        setTimeout(() => {
          if (canceled) return;
          if (ends) controller.close();
          else controller.error(TypeError('lost'));
        }, 20);
      }
    }),
    { status: 200, headers: { 'content-type': 'text/event-stream' } }
  );
};

test('an answer that breaks off is billed: the error carries what was counted or had arrived', async () => {
  const text = '{"summary":"' + 'word '.repeat(80),
    start = {
      type: 'message_start',
      message: {
        id: 'msg_cut',
        type: 'message',
        role: 'assistant',
        model: 'claude-haiku-5-5',
        content: [],
        stop_reason: null,
        stop_sequence: null,
        usage: { input_tokens: 900, output_tokens: 1, cache_read_input_tokens: 300 }
      }
    },
    claude = [
      ['message_start', start],
      [
        'content_block_start',
        { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
      ],
      [
        'content_block_delta',
        { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } }
      ]
    ],
    openai = [
      ['response.created', { type: 'response.created', response: { status: 'in_progress' } }],
      ['response.output_text.delta', { type: 'response.output_text.delta', delta: text }]
    ],
    overloaded = [
      'error',
      { type: 'error', error: { type: 'overloaded_error', message: 'Overloaded' } }
    ],
    prompt = { system: 's'.repeat(400), text: 't'.repeat(800), images: [] },
    failed = (provider, fetchImpl, signal) =>
      generate({
        provider,
        apiKey: KEYS[provider],
        model: provider === 'claude' ? 'claude-haiku-5-5' : 'gpt-6-luna',
        prompt,
        signal,
        maxRetries: 0,
        fetchImpl
      }).then(
        () => assert.fail('a broken answer must fail'),
        error => error
      ),
    arrived = Math.ceil(text.length / 4);
  for (const [label, fetchImpl] of [
    ['lost connection', brokenAnswer(claude, false)],
    ['closed early', brokenAnswer(claude, true)],
    ['an error inside the stream', brokenAnswer([...claude, overloaded], true)]
  ]) {
    const error = await failed('claude', fetchImpl);
    assert.equal(error.retryable, true, label);
    assert.deepEqual(
      error.usage,
      { input: 900, output: arrived, cacheRead: 300, cacheWrite: 0 },
      label
    );
  }
  // OpenAI counts at the end only: what was sent and what arrived are measured.
  for (const [label, ends] of [
    ['lost connection', false],
    ['closed early', true]
  ]) {
    const error = await failed('openai', brokenAnswer(openai, ends));
    assert.equal(error.retryable, true, label);
    assert.equal(error.usage.output, arrived, label);
    assert.ok(
      error.usage.input >= 300 && error.usage.input < 330,
      `${label}: ${error.usage.input}`
    );
  }
  // Canceled while it was being written.
  for (const [provider, events] of [
    ['claude', claude],
    ['openai', openai]
  ]) {
    const controller = new AbortController();
    setTimeout(() => controller.abort(), 10);
    const error = await failed(provider, brokenAnswer(events, false), controller.signal);
    assert.equal(error.usage?.output, arrived, provider);
  }
  // Nothing had begun: nothing to count.
  for (const provider of ['claude', 'openai'])
    assert.equal((await failed(provider, brokenAnswer([], true))).usage, undefined, provider);
});

test('an OpenAI response.failed that reports usage carries it, so the failed call is recorded', async () => {
  const fetchImpl = async () =>
    new Response(
      [
        'event: response.failed',
        'data: ' +
          JSON.stringify({
            type: 'response.failed',
            response: {
              status: 'failed',
              error: { code: 'server_error', message: 'The model failed.' },
              usage: {
                input_tokens: 500,
                input_tokens_details: { cached_tokens: 200 },
                output_tokens: 12
              }
            }
          }),
        '',
        ''
      ].join('\n'),
      { status: 200, headers: { 'content-type': 'text/event-stream' } }
    );
  const error = await generate({
    provider: 'openai',
    apiKey: KEYS.openai,
    model: 'm',
    prompt: { system: 's', text: 't' },
    fetchImpl
  }).then(
    () => assert.fail('should fail'),
    e => e
  );
  assert.deepEqual([error.code, error.retryable], ['server_error', true]);
  assert.deepEqual(error.usage, { input: 300, output: 12, cacheRead: 200, cacheWrite: 0 });
});

test('Claude usage names the model that answered when it differs from the request', async () => {
  // No per-iteration usage, but the message says another model served it.
  const stream = [
    [
      'message_start',
      {
        type: 'message_start',
        message: {
          id: 'msg_stub',
          type: 'message',
          role: 'assistant',
          model: 'claude-haiku-5-5',
          content: [],
          stop_reason: null,
          stop_sequence: null,
          usage: { input_tokens: 50, output_tokens: 1 }
        }
      }
    ],
    [
      'content_block_start',
      { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } }
    ],
    [
      'content_block_delta',
      { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text: 'ok' } }
    ],
    ['content_block_stop', { type: 'content_block_stop', index: 0 }],
    [
      'message_delta',
      {
        type: 'message_delta',
        delta: { stop_reason: 'end_turn', stop_sequence: null },
        usage: { output_tokens: 7 }
      }
    ],
    ['message_stop', { type: 'message_stop' }]
  ]
    .map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`)
    .join('');
  const call = {
    provider: 'claude',
    apiKey: KEYS.claude,
    prompt: { system: 's', text: 't' },
    fetchImpl: async () =>
      new Response(stream, { status: 200, headers: { 'content-type': 'text/event-stream' } })
  };
  const served = await generate({ ...call, model: 'claude-sonnet-5-5' });
  assert.deepEqual(served.usage.parts, [
    { model: 'claude-haiku-5-5', input: 50, output: 7, cacheRead: 0, cacheWrite: 0 }
  ]);
  const same = await generate({ ...call, model: 'claude-haiku-5-5' });
  assert.equal(same.usage.parts, undefined, 'The requested model needs no split');
  assert.deepEqual(same.usage, { input: 50, output: 7, cacheRead: 0, cacheWrite: 0 });
});
