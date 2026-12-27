/**
 * @file Direct provider calls for Claude (Anthropic SDK, vendored) and OpenAI (raw fetch). The
 * service worker makes every AI call through this module, and Preferences uses it to list models
 * and test keys. It is context-agnostic (also runs in Node): no DOM, no `window`. API keys are
 * passed in per call and never appear in errors, logs or return values.
 */

import Anthropic, {
  AnthropicError,
  APIConnectionError,
  APIConnectionTimeoutError,
  APIError,
  APIUserAbortError
} from '../vendor/anthropic-sdk/index.mjs';
import { CHARS_PER_TOKEN, IMAGE_TOKENS } from './note-cost.js';
import { t } from '../shared/i18n.js';

/** The AI services. */
export const PROVIDERS = ['claude', 'openai'];
/** The root of OpenAI's API. */
const OPENAI_BASE = 'https://api.openai.com/v1';
/** The Anthropic beta that lets another model answer on the server when the requested one can't. */
const FALLBACK_BETA = 'server-side-fallback-2026-07-01';
/** How long to wait for a response, in milliseconds. */
const TIMEOUT_MS = 120000;
/** How often the Anthropic SDK retries a failed request by itself. */
const SDK_RETRIES = 1;
/** The largest output limit asked for, in tokens. */
const MAX_OUTPUT = 128000;
/** Extra output tokens for a model that may think, since thinking counts toward the limit. */
const THINKING_HEADROOM = 16000;
/** Each service's name as people read it. */
const NAMES = { claude: 'Claude', openai: 'OpenAI' };

/**
 * A failed provider call, in words the learner reads. `provider` is `claude` or `openai`, `status`
 * the HTTP status or null, `code` a short machine name such as `rate_limited`, `refusal` or
 * `aborted`, and `retryable` whether the same call may succeed later. A call that was billed before
 * it failed also carries `usage`.
 */
export class ProviderError extends Error {
  /**
   * Builds the error a provider call throws.
   *
   * @param {string} message What went wrong, with no key in it.
   * @param {object} [options] The error's fields.
   * @param {string} [options.provider] The AI service.
   * @param {number|null} [options.status=null] The HTTP status.
   * @param {string} [options.code='error'] The machine name.
   * @param {boolean} [options.retryable=false] Whether to try again later.
   */
  constructor(message, { provider, status = null, code = 'error', retryable = false } = {}) {
    super(message);
    this.name = 'ProviderError';
    this.provider = provider;
    this.status = status;
    this.code = code;
    this.retryable = retryable;
  }
}

/** Anything shaped like an API key. */
const KEY_LIKE = /\bsk-[A-Za-z0-9_*.-]{4,}/g;
/**
 * Removes keys from a provider's error text and cuts it to 500 characters. It takes out the key
 * that was sent and anything shaped like one: OpenAI's 401 quotes the key it got, masked but with
 * its prefix and last characters ("sk-proj-****abcd"), and error messages are kept with their jobs
 * in IndexedDB and in backups.
 *
 * @param {unknown} text What the service said.
 * @param {string} [apiKey] The key that was sent.
 * @returns {string} The text with `[redacted]` in each key's place.
 */
const redact = (text, apiKey) =>
  String(text ?? '')
    .split(apiKey || '\u0000')
    .join('[redacted]')
    .replace(KEY_LIKE, '[redacted]')
    .slice(0, 500);

/**
 * Whether a request that got this status may succeed later.
 *
 * @param {number} status HTTP status.
 * @returns {boolean} True for timeouts, conflicts, rate limits, overload and server errors.
 */
function retryableStatus(status) {
  return [408, 409, 429, 529].includes(status) || (status >= 500 && status < 600);
}
/** The machine name of each HTTP status that has one. */
const statusCodes = {
  400: 'bad_request',
  401: 'unauthorized',
  402: 'billing',
  403: 'forbidden',
  404: 'not_found',
  408: 'timeout',
  409: 'conflict',
  413: 'too_large',
  422: 'bad_request',
  429: 'rate_limited',
  529: 'overloaded'
};
/** A spend cap or exhausted quota answers 429 but never clears on retry. */
const permanentCodes = new Set(['enforced_spend_limit_reached', 'insufficient_quota']);

/**
 * The error for a response that is not OK.
 *
 * @param {string} provider The AI service.
 * @param {number} status HTTP status.
 * @param {string} [detail] The service's own words; redacted before they are kept.
 * @param {string} apiKey The key that was sent, to take out of `detail`.
 * @param {string} [providerCode] The service's error code; a permanent one stops retries.
 * @returns {ProviderError}
 */
function httpError(provider, status, detail, apiKey, providerCode) {
  const code = permanentCodes.has(providerCode)
    ? 'quota_exhausted'
    : statusCodes[status] || (status >= 500 ? 'server_error' : 'http_error');
  const retryable = code !== 'quota_exhausted' && retryableStatus(status);
  const values = { name: NAMES[provider], status };
  const message = detail
    ? t('{name} returned HTTP {status}: {detail}', { ...values, detail: redact(detail, apiKey) })
    : t('{name} returned HTTP {status}', values);
  return new ProviderError(message, { provider, status, code, retryable });
}
/**
 * The error for a model that declined the request.
 *
 * @param {string} provider The AI service.
 * @returns {ProviderError}
 */
const refusal = provider =>
  new ProviderError(t('{name} declined this request.', { name: NAMES[provider] }), {
    provider,
    code: 'refusal',
    retryable: false
  });
/**
 * The error for an answer cut off before its end.
 *
 * @param {string} provider The AI service.
 * @param {string} why The reason, such as the output limit.
 * @returns {ProviderError}
 */
const incomplete = (provider, why) =>
  new ProviderError(
    t('{name} stopped before finishing ({why}). Reduce the batch size or raise the output limit.', {
      name: NAMES[provider],
      why
    }),
    { provider, code: 'incomplete', retryable: false }
  );
/**
 * Attaches usage to an error. A refusal, a stop at the output limit or unreadable output is still
 * billed, so the caller records it against the budget.
 *
 * @param {ProviderError} error The failure.
 * @param {object} usage Normalized usage: `input`, `output`, `cacheRead`, `cacheWrite`.
 * @returns {ProviderError} The same error.
 */
const billed = (error, usage) => Object.assign(error, { usage });
/**
 * About how many tokens a text is, for an answer that broke off before the service counted it.
 *
 * @param {string} text The text.
 * @returns {number} Tokens, rounded up.
 */
const roughly = text => Math.ceil(text.length / CHARS_PER_TOKEN);
/**
 * The error for a canceled call.
 *
 * @param {string} provider The AI service.
 * @returns {ProviderError}
 */
const aborted = provider =>
  new ProviderError(t('Task canceled. Evidence is retained.'), {
    provider,
    code: 'aborted',
    retryable: false
  });
/**
 * The retryable error for a service that could not be reached.
 *
 * @param {string} provider The AI service.
 * @param {'network'|'timeout'|'cut'} [code='network'] Which way it failed: the request never arrived
 *   (`network`), no answer came in time, or the connection broke during the answer. Only the first is
 *   sure to cost nothing (jobs.js failedJob).
 * @returns {ProviderError}
 */
const network = (provider, code = 'network') =>
  new ProviderError(
    code === 'timeout'
      ? t('{name} did not respond in time.', { name: NAMES[provider] })
      : t('Could not reach {name}. The job is retained for retry.', { name: NAMES[provider] }),
    { provider, code, retryable: true }
  );

/**
 * Refuses a call that can't be made: unknown service, no key, or an empty model.
 *
 * @param {string} provider The AI service.
 * @param {string} apiKey The saved key.
 * @param {string} [model] The model; not checked when undefined (listing models needs none).
 * @returns {void}
 * @throws {ProviderError} With code `bad_request`, `missing_key` or `missing_model`.
 */
function requireCall(provider, apiKey, model) {
  if (!PROVIDERS.includes(provider))
    throw new ProviderError(t('Unknown AI provider.'), { provider, code: 'bad_request' });
  if (typeof apiKey !== 'string' || !apiKey.trim())
    throw new ProviderError(t('Add a {name} API key in Preferences.', { name: NAMES[provider] }), {
      provider,
      code: 'missing_key'
    });
  if (model !== undefined && (typeof model !== 'string' || !model.trim()))
    throw new ProviderError(t('Choose a {name} model first.', { name: NAMES[provider] }), {
      provider,
      code: 'missing_model'
    });
}

/**
 * Wraps a fetch so a global one stays bound to its realm (avoids "Illegal invocation").
 *
 * @param {typeof fetch} [fetchImpl] Replaces the global fetch.
 * @returns {(url: string, init: RequestInit) => Promise<Response>}
 */
const boundFetch = fetchImpl => (url, init) => (fetchImpl || globalThis.fetch)(url, init);

/**
 * Splits an image's data URL into its type and base64 data.
 *
 * @param {string} dataUrl A `data:image/…;base64,` URL.
 * @param {string} provider The AI service, for the error.
 * @returns {{ mediaType: string, data: string }}
 * @throws {ProviderError} For anything but an embedded JPEG, PNG, GIF or WebP.
 */
function dataUrlParts(dataUrl, provider) {
  const match = /^data:(image\/(?:jpeg|png|gif|webp));base64,([A-Za-z0-9+/=]+)$/.exec(
    dataUrl || ''
  );
  if (!match)
    throw new ProviderError(t('Only embedded JPEG, PNG, GIF or WebP images can be sent.'), {
      provider,
      code: 'bad_request'
    });
  return { mediaType: match[1], data: match[2] };
}

/**
 * The answer as the caller asked for it.
 *
 * @param {string} provider The AI service.
 * @param {string} text The whole answer.
 * @param {object} [schema] The JSON schema asked for; without one the text is returned.
 * @returns {unknown} The parsed JSON, or the text.
 * @throws {ProviderError} With code `invalid_response` when JSON was asked for and the text is
 *   empty or malformed. Its message goes back to the AI as its correction.
 */
function parseResult(provider, text, schema) {
  if (!schema) return text;
  if (!text)
    // English only: goes back to the AI as its correction
    throw new ProviderError(`${NAMES[provider]} returned no text.`, {
      provider,
      code: 'invalid_response'
    });
  try {
    return JSON.parse(text);
  } catch {
    // English only: goes back to the AI as its correction
    throw new ProviderError(`${NAMES[provider]} returned malformed JSON.`, {
      provider,
      code: 'invalid_response'
    });
  }
}

/* ---------------------------------- Claude ---------------------------------- */

/**
 * An Anthropic SDK client for the extension: browser use allowed, SDK logging off.
 *
 * @param {object} options The connection.
 * @param {string} options.apiKey The saved Claude key.
 * @param {typeof fetch} [options.fetchImpl] Replaces the global fetch.
 * @param {number} [options.maxRetries=SDK_RETRIES] The SDK's own retries.
 * @returns {Anthropic}
 */
export function anthropicClient({ apiKey, fetchImpl, maxRetries = SDK_RETRIES }) {
  return new Anthropic({
    apiKey,
    dangerouslyAllowBrowser: true,
    maxRetries,
    timeout: TIMEOUT_MS,
    fetch: boundFetch(fetchImpl),
    logLevel: 'off'
  });
}

/**
 * Per-model request settings. Unknown models get no thinking or effort parameters.
 *
 * @param {string} model The model id.
 * @returns {object} Fields to merge into the request.
 */
function anthropicModelSettings(model) {
  if (model === 'claude-haiku-5-5')
    return { thinking: { type: 'disabled' }, output_config: { effort: 'low' } };
  if (model === 'claude-sonnet-5-5')
    return { output_config: { effort: 'medium' }, fallbacks: 'default', betas: [FALLBACK_BETA] };
  return {};
}

/**
 * The Messages request for one call.
 *
 * @param {object} options The call.
 * @param {string} options.model The model id.
 * @param {{ system: string, text: string, images?: { label: string, dataUrl: string }[] }}
 *   options.prompt What to send; each image follows its label.
 * @param {object} [options.schema] JSON schema of the answer.
 * @param {number} options.maxTokens Output tokens wanted; a model that may think gets more.
 * @returns {object} The request body.
 * @throws {ProviderError} When an image is not an embedded JPEG, PNG, GIF or WebP.
 */
export function anthropicRequest({ model, prompt, schema, maxTokens }) {
  const settings = anthropicModelSettings(model);
  const content = [{ type: 'text', text: prompt.text }];
  for (const image of prompt.images || []) {
    const { mediaType, data } = dataUrlParts(image.dataUrl, 'claude');
    content.push(
      { type: 'text', text: image.label },
      { type: 'image', source: { type: 'base64', media_type: mediaType, data } }
    );
  }
  const outputConfig = {
    ...settings.output_config,
    ...(schema ? { format: { type: 'json_schema', schema } } : {})
  };
  // Thinking counts toward max_tokens, so models that may think get headroom for it.
  const thinkingOff = settings.thinking?.type === 'disabled';
  return {
    model,
    max_tokens: thinkingOff ? maxTokens : Math.min(MAX_OUTPUT, maxTokens + THINKING_HEADROOM),
    // The cache breakpoint sits on the stable system prompt, not on the one-off evidence that
    // follows it. Below the model's minimum cacheable length it is ignored at no cost.
    system: [{ type: 'text', text: prompt.system, cache_control: { type: 'ephemeral' } }],
    messages: [{ role: 'user', content }],
    ...(settings.thinking ? { thinking: settings.thinking } : {}),
    ...(Object.keys(outputConfig).length ? { output_config: outputConfig } : {}),
    ...(settings.fallbacks ? { fallbacks: settings.fallbacks, betas: settings.betas } : {})
  };
}

/** The HTTP status that goes with each Anthropic error type. */
const anthropicStatusByType = {
  invalid_request_error: 400,
  authentication_error: 401,
  billing_error: 402,
  permission_error: 403,
  not_found_error: 404,
  request_too_large: 413,
  rate_limit_error: 429,
  api_error: 500,
  timeout_error: 504,
  overloaded_error: 529
};
/**
 * Turns whatever the SDK threw into a ProviderError.
 *
 * @param {unknown} error What was thrown.
 * @param {AbortSignal} [signal] The call's signal; aborted means canceled.
 * @param {string} apiKey The key, to take out of the message.
 * @returns {ProviderError}
 */
function fromAnthropic(error, signal, apiKey) {
  if (error instanceof ProviderError) return error;
  if (signal?.aborted || error instanceof APIUserAbortError) return aborted('claude');
  if (error instanceof APIConnectionTimeoutError) return network('claude', 'timeout');
  if (error instanceof APIConnectionError) return network('claude');
  if (error instanceof APIError) {
    // Errors sent inside an open stream carry a type but no HTTP status.
    const status = error.status ?? anthropicStatusByType[error.type] ?? 500;
    return httpError('claude', status, error.apiMessage || error.type, apiKey, error.errorCode);
  }
  if (error instanceof AnthropicError)
    return new ProviderError(
      t('Claude stream failed: {error}', { error: redact(error.message, apiKey) }),
      {
        provider: 'claude',
        code: 'stream_error',
        retryable: true
      }
    );
  return network('claude', 'cut');
}

/**
 * Normalized usage. With Sonnet's server-side fallback another model may answer part or all of the
 * request. The SDK's `usage.iterations` (BetaIterationsUsage) lists each sampling step; entries of
 * type `message` (model may be null), `fallback_message` and `advisor_message` carry `model`, and
 * `compaction` entries do not. When any step ran on another model than the one requested, `parts`
 * splits the totals by model, so each part is named and priced by the model that produced it.
 * Without iterations, a served model that differs from the request names the whole usage.
 *
 * @param {object} [usage] The SDK's `usage`.
 * @param {string} requested The model asked for.
 * @param {string} [served] The model the response names.
 * @returns {{ input: number, output: number, cacheRead: number, cacheWrite: number,
 *   parts?: object[] }} Tokens; each part also has its `model`.
 */
function anthropicUsage(usage, requested, served) {
  const iterations = Array.isArray(usage?.iterations) && usage.iterations.length;
  const steps = iterations ? usage.iterations : [usage || {}];
  const totals = list => {
    const sum = field => list.reduce((n, part) => n + (Number(part?.[field]) || 0), 0);
    return {
      input: sum('input_tokens'),
      output: sum('output_tokens'),
      cacheRead: sum('cache_read_input_tokens'),
      cacheWrite: sum('cache_creation_input_tokens')
    };
  };
  const normalized = totals(steps);
  const byModel = new Map();
  if (iterations)
    for (const step of steps) {
      const model = step?.model || requested;
      byModel.set(model, [...(byModel.get(model) || []), step]);
    }
  else if (served) byModel.set(served, steps);
  if (requested && [...byModel.keys()].some(model => model !== requested))
    normalized.parts = [...byModel].map(([model, list]) => ({ model, ...totals(list) }));
  return normalized;
}

/**
 * Streams one Claude call and checks how it ended.
 *
 * @param {object} options As `generate` takes them, without `provider` and `schemaName`.
 * @returns {Promise<{ result: unknown, text: string, usage: object, model: string,
 *   stopReason: string }>}
 * @throws {ProviderError} With `usage` attached when the failed call was billed.
 */
async function anthropicGenerate({
  apiKey,
  model,
  prompt,
  schema,
  maxTokens,
  signal,
  onText,
  fetchImpl,
  maxRetries
}) {
  const client = anthropicClient({ apiKey, fetchImpl, maxRetries });
  const body = anthropicRequest({ model, prompt, schema, maxTokens });
  let message, stream, seen;
  try {
    stream = body.betas
      ? client.beta.messages.stream(body, { signal })
      : client.messages.stream(body, { signal });
    stream.on('streamEvent', (event, snapshot) => (seen = snapshot));
    if (onText) stream.on('text', delta => onText(delta));
    message = await stream.finalMessage();
  } catch (error) {
    const failure = fromAnthropic(error, signal, apiKey);
    // An answer that broke off after message_start (canceled, a lost lease or connection, an error
    // inside the stream) has had its input reported, and is billed: carry that, so the caller
    // records it. The output is counted at the end only, so until then what arrived is measured.
    const usage = anthropicUsage(seen?.usage, model, seen?.model);
    if (usage.input + usage.cacheRead + usage.cacheWrite > 0) {
      const text = seen.content.map(block => (block.type === 'text' ? block.text : '')).join(''),
        missing = Math.max(0, roughly(text) - usage.output);
      usage.output += missing;
      if (usage.parts) usage.parts.at(-1).output += missing;
      billed(failure, usage);
    }
    throw failure;
  }
  const usage = anthropicUsage(message.usage, model, message.model);
  if (message.stop_reason === 'refusal') throw billed(refusal('claude'), usage);
  if (message.stop_reason === 'max_tokens')
    throw billed(incomplete('claude', t('output limit reached')), usage);
  // After a server-side fallback the second model continues the first one's text, so every
  // text block belongs to the answer.
  const text = message.content
    .filter(block => block.type === 'text')
    .map(block => block.text)
    .join('');
  let result;
  try {
    result = parseResult('claude', text, schema);
  } catch (error) {
    throw billed(error, usage);
  }
  return {
    result,
    text,
    usage,
    model: message.model || model,
    stopReason: message.stop_reason
  };
}

/* ---------------------------------- OpenAI ---------------------------------- */

/**
 * The Responses request for one call. It asks OpenAI not to store it.
 *
 * @param {object} options The call.
 * @param {string} options.model The model id.
 * @param {{ system: string, text: string, images?: { label: string, dataUrl: string }[] }}
 *   options.prompt What to send; each image follows its label.
 * @param {object} [options.schema] JSON schema of the answer.
 * @param {string} [options.schemaName] The schema's name; needed with `schema`.
 * @param {number} options.maxTokens Output limit, in tokens.
 * @returns {object} The request body, streamed.
 */
export function openaiRequest({ model, prompt, schema, schemaName, maxTokens }) {
  return {
    model,
    store: false,
    max_output_tokens: maxTokens,
    instructions: prompt.system,
    input: [
      {
        role: 'user',
        content: [
          { type: 'input_text', text: prompt.text },
          ...(prompt.images || []).flatMap(image => [
            { type: 'input_text', text: image.label },
            { type: 'input_image', image_url: image.dataUrl, detail: 'high' }
          ])
        ]
      }
    ],
    ...(schema
      ? { text: { format: { type: 'json_schema', name: schemaName, strict: true, schema } } }
      : {}),
    stream: true
  };
}

/**
 * Sends a request and returns the response once its headers arrive. The timeout covers only the
 * wait for headers; a streaming body may then take as long as it needs.
 *
 * @param {string} path Under OPENAI_BASE, such as `/responses`.
 * @param {object} options The request: `apiKey`, `fetchImpl`, `signal`, `method`, `headers`,
 *   `body`.
 * @returns {Promise<Response>} A response that is OK.
 * @throws {ProviderError} When canceled, unreachable, too slow or not OK.
 */
async function openaiFetch(path, { apiKey, fetchImpl, signal, method = 'GET', headers, body }) {
  const timer = new AbortController();
  const timeout = setTimeout(() => timer.abort(), TIMEOUT_MS);
  const combined = signal ? AbortSignal.any([signal, timer.signal]) : timer.signal;
  let response;
  try {
    response = await boundFetch(fetchImpl)(OPENAI_BASE + path, {
      method,
      // English only: a request header
      headers: { Authorization: `Bearer ${apiKey}`, ...headers },
      body,
      signal: combined
    });
  } catch {
    if (signal?.aborted) throw aborted('openai');
    throw network('openai', timer.signal.aborted ? 'timeout' : 'network');
  } finally {
    clearTimeout(timeout);
  }
  if (!response.ok) {
    let detail = '',
      providerCode;
    try {
      const failure = JSON.parse(await response.text());
      detail = failure.error?.message || failure.error?.code || '';
      providerCode = failure.error?.code || failure.error?.type;
    } catch {
      // A non-JSON error body adds nothing useful.
    }
    throw httpError('openai', response.status, detail, apiKey, providerCode);
  }
  return response;
}

/**
 * A request with a JSON answer.
 *
 * @param {string} path Under OPENAI_BASE.
 * @param {object} options As `openaiFetch` takes them.
 * @returns {Promise<object>} The parsed body.
 * @throws {ProviderError} As `openaiFetch`, and when the body is not JSON.
 */
async function openaiJson(path, options) {
  const response = await openaiFetch(path, options);
  try {
    return JSON.parse(await response.text());
  } catch {
    if (options.signal?.aborted) throw aborted('openai');
    throw new ProviderError(t('OpenAI returned an unreadable response.'), {
      provider: 'openai',
      code: 'invalid_response',
      retryable: true
    });
  }
}

/**
 * Reads server-sent events from a fetch body. Yields `{ event, data }` per event, `data` parsed as
 * JSON; the `[DONE]` marker and comment lines are skipped.
 *
 * @param {ReadableStream<Uint8Array>} body The response body.
 * @returns {AsyncGenerator<{ event: string, data: object }>}
 */
export async function* sseEvents(body) {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  const parse = block => {
    let event = 'message';
    const data = [];
    for (const line of block.split('\n')) {
      if (!line || line.startsWith(':')) continue;
      const colon = line.indexOf(':');
      const field = colon < 0 ? line : line.slice(0, colon);
      let value = colon < 0 ? '' : line.slice(colon + 1);
      if (value.startsWith(' ')) value = value.slice(1);
      if (field === 'event') event = value;
      else if (field === 'data') data.push(value);
    }
    if (!data.length) return null;
    const text = data.join('\n');
    if (text === '[DONE]') return null;
    return { event, data: JSON.parse(text) };
  };
  try {
    for (;;) {
      const { value, done } = await reader.read();
      buffer += done ? decoder.decode() : decoder.decode(value, { stream: true });
      // Normalize line endings, but leave a trailing \r until the next chunk shows whether
      // it starts a \r\n pair.
      const hold = !done && buffer.endsWith('\r');
      buffer = (hold ? buffer.slice(0, -1) : buffer).replace(/\r\n?/g, '\n') + (hold ? '\r' : '');
      let end;
      while ((end = buffer.indexOf('\n\n')) >= 0) {
        const event = parse(buffer.slice(0, end));
        buffer = buffer.slice(end + 2);
        if (event) yield event;
      }
      if (done) {
        const event = buffer.trim() ? parse(buffer) : null;
        if (event) yield event;
        return;
      }
    }
  } finally {
    reader.releaseLock();
  }
}

/**
 * Normalized usage from OpenAI's, whose input count includes the cached tokens.
 *
 * @param {object} [usage={}] The response's `usage`.
 * @returns {{ input: number, output: number, cacheRead: number, cacheWrite: number }} `input` is
 *   the uncached tokens.
 */
function openaiUsage(usage = {}) {
  const cached = Number(usage.input_tokens_details?.cached_tokens) || 0;
  return {
    input: Math.max(0, (Number(usage.input_tokens) || 0) - cached),
    output: Number(usage.output_tokens) || 0,
    cacheRead: cached,
    cacheWrite: 0
  };
}

/**
 * The error for a failure reported inside an open stream.
 *
 * @param {{ code?: string, type?: string, message?: string }} [error] What the event carried.
 * @param {string} apiKey The key, to take out of the message.
 * @returns {ProviderError} Retryable for server errors, rate limits, overload and timeouts.
 */
function openaiStreamFailure(error, apiKey) {
  const code = error?.code || error?.type || '';
  const retryable = /server_error|rate_limit|overloaded|timeout/.test(code);
  return new ProviderError(
    error?.message
      ? t('OpenAI failed the request: {error}', { error: redact(error.message, apiKey) })
      : t('OpenAI failed the request.'),
    { provider: 'openai', code: retryable ? 'server_error' : 'failed', retryable }
  );
}

/**
 * Streams one OpenAI call and checks how it ended.
 *
 * @param {object} options As `generate` takes them, without `provider` and `maxRetries`.
 * @returns {Promise<{ result: unknown, text: string, usage: object, model: string,
 *   stopReason: string }>}
 * @throws {ProviderError} With `usage` attached when the failed call was billed.
 */
async function openaiGenerate({
  apiKey,
  model,
  prompt,
  schema,
  schemaName,
  maxTokens,
  signal,
  onText,
  fetchImpl
}) {
  const body = openaiRequest({ model, prompt, schema, schemaName, maxTokens });
  for (const image of prompt.images || []) dataUrlParts(image.dataUrl, 'openai');
  const response = await openaiFetch('/responses', {
    apiKey,
    fetchImpl,
    signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' },
    body: JSON.stringify(body)
  });
  let streamed = '',
    final = null,
    refused = false,
    began = false;
  // OpenAI counts the tokens at the end only, and bills an answer that broke off before it: what
  // was sent and what arrived are measured instead, so the budget doesn't miss the call.
  const brokenOff = error =>
    began
      ? billed(error, {
          input:
            roughly(body.instructions + prompt.text + JSON.stringify(body.text ?? '')) +
            (prompt.images || []).length * IMAGE_TOKENS,
          output: roughly(streamed),
          cacheRead: 0,
          cacheWrite: 0
        })
      : error;
  try {
    for await (const { event, data } of sseEvents(response.body)) {
      const type = data?.type || event;
      if (type?.startsWith('response.')) began = true;
      if (type === 'response.output_text.delta') {
        streamed += data.delta || '';
        if (onText && data.delta) onText(data.delta);
      } else if (type === 'response.refusal.delta' || type === 'response.refusal.done')
        refused = true;
      else if (type === 'response.completed') final = data.response;
      else if (type === 'response.incomplete')
        throw billed(
          incomplete('openai', data.response?.incomplete_details?.reason || 'incomplete'),
          openaiUsage(data.response?.usage)
        );
      else if (type === 'response.failed') {
        // A failed response may still report the tokens it used: carry them to the ledger.
        const failure = openaiStreamFailure(data.response?.error, apiKey);
        throw data.response?.usage ? billed(failure, openaiUsage(data.response.usage)) : failure;
      } else if (type === 'error') throw openaiStreamFailure(data.error || data, apiKey);
    }
  } catch (error) {
    if (error instanceof ProviderError) throw error;
    if (signal?.aborted) throw brokenOff(aborted('openai'));
    throw brokenOff(network('openai', 'cut'));
  }
  if (!final)
    throw brokenOff(
      new ProviderError(t('The OpenAI stream ended before the response completed.'), {
        provider: 'openai',
        code: 'stream_error',
        retryable: true
      })
    );
  const usage = openaiUsage(final.usage);
  if (final.status === 'incomplete')
    throw billed(incomplete('openai', final.incomplete_details?.reason || 'incomplete'), usage);
  const content = (final.output || []).flatMap(item => item.content || []);
  if (refused || content.some(part => part.type === 'refusal'))
    throw billed(refusal('openai'), usage);
  const completed = content
    .filter(part => part.type === 'output_text')
    .map(part => part.text)
    .join('');
  const text = completed || streamed;
  let result;
  try {
    result = parseResult('openai', text, schema);
  } catch (error) {
    throw billed(error, usage);
  }
  return {
    result,
    text,
    usage,
    model: final.model || model,
    stopReason: final.status || 'completed'
  };
}

/* ------------------------------- Public API -------------------------------- */

/**
 * One model call, streamed, the same way for both services.
 *
 * @param {object} options The call.
 * @param {string} options.provider `claude` or `openai`.
 * @param {string} options.apiKey The saved key.
 * @param {string} options.model The model id.
 * @param {{ system: string, text: string, images?: { label: string, dataUrl: string }[] }}
 *   options.prompt What to send.
 * @param {object} [options.schema] JSON schema of the answer.
 * @param {string} [options.schemaName] The schema's name, used by OpenAI.
 * @param {number} [options.maxTokens=4000] Output tokens.
 * @param {AbortSignal} [options.signal] Cancels the call.
 * @param {(delta: string) => void} [options.onText] Receives the text as it arrives.
 * @param {typeof fetch} [options.fetchImpl] Replaces the global fetch.
 * @param {number} [options.maxRetries] The Anthropic SDK's own retries.
 * @returns {Promise<{ result: unknown, text: string, usage: { input: number, output: number,
 *   cacheRead: number, cacheWrite: number, parts?: object[] }, model: string, stopReason: string
 *   }>} `result` is the parsed JSON when a schema was given, else the text.
 * @throws {ProviderError} With `usage` attached when the failed call was billed.
 */
export async function generate({
  provider,
  apiKey,
  model,
  prompt,
  schema,
  schemaName = 'lectrail_output',
  maxTokens = 4000,
  signal,
  onText,
  fetchImpl,
  maxRetries = SDK_RETRIES
}) {
  requireCall(provider, apiKey, model);
  if (!prompt || typeof prompt.system !== 'string' || typeof prompt.text !== 'string')
    throw new ProviderError(t('A prompt with system and text is required.'), {
      provider,
      code: 'bad_request'
    });
  if (signal?.aborted) throw aborted(provider);
  const call = { apiKey, model, prompt, schema, schemaName, maxTokens, signal, onText, fetchImpl };
  return provider === 'claude' ? anthropicGenerate({ ...call, maxRetries }) : openaiGenerate(call);
}

/**
 * OpenAI embeddings of up to 64 texts of at most 6000 characters each.
 *
 * @param {object} options The call.
 * @param {string} options.apiKey The saved OpenAI key.
 * @param {string} options.model The embedding model.
 * @param {string[]} options.texts What to embed.
 * @param {AbortSignal} [options.signal] Cancels the call.
 * @param {typeof fetch} [options.fetchImpl] Replaces the global fetch.
 * @returns {Promise<{ vectors: number[][], usage: object, model: string }>} Vectors in input order.
 * @throws {ProviderError} When the batch is out of bounds or the call or its answer fails.
 */
export async function embed({ apiKey, model, texts, signal, fetchImpl }) {
  requireCall('openai', apiKey, model);
  if (
    !Array.isArray(texts) ||
    !texts.length ||
    texts.length > 64 ||
    texts.some(t => typeof t !== 'string' || t.length > 6000)
  )
    throw new ProviderError(t('Choose an embedding model and a bounded text batch.'), {
      provider: 'openai',
      code: 'bad_request'
    });
  const output = await openaiJson('/embeddings', {
    apiKey,
    fetchImpl,
    signal,
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ model, input: texts, encoding_format: 'float' })
  });
  const vectors = Array.isArray(output.data)
    ? [...output.data].sort((a, b) => a.index - b.index).map(x => x.embedding)
    : null;
  if (
    !Array.isArray(vectors) ||
    vectors.length !== texts.length ||
    vectors.some(v => !Array.isArray(v) || !v.length || v.some(x => !Number.isFinite(x)))
  )
    throw new ProviderError(t('Invalid embedding response.'), {
      provider: 'openai',
      code: 'invalid_response'
    });
  return {
    vectors,
    usage: {
      input: Number(output.usage?.prompt_tokens) || 0,
      output: 0,
      cacheRead: 0,
      cacheWrite: 0
    },
    model: output.model || model
  };
}

/**
 * OpenAI transcription of one piece of audio (multipart upload).
 *
 * @param {object} options The call.
 * @param {string} options.apiKey The saved OpenAI key.
 * @param {string} options.model The transcription model.
 * @param {Blob|ArrayBuffer|ArrayBufferView} options.audio At most 25 MB; bytes count as WebM.
 * @param {AbortSignal} [options.signal] Cancels the call.
 * @param {typeof fetch} [options.fetchImpl] Replaces the global fetch.
 * @returns {Promise<{ text: string, usage: object, model: string }>} `usage.seconds` is set when
 *   the service bills by duration.
 * @throws {ProviderError} When the audio is out of bounds or the call or its answer fails.
 */
export async function transcribe({ apiKey, model, audio, signal, fetchImpl }) {
  requireCall('openai', apiKey, model);
  const blob =
    audio instanceof Blob
      ? audio
      : audio instanceof ArrayBuffer || ArrayBuffer.isView(audio)
        ? new Blob([audio], { type: 'audio/webm' })
        : null;
  if (!blob || !blob.size || blob.size > 25 * 1024 * 1024)
    throw new ProviderError(t('Invalid audio segment.'), {
      provider: 'openai',
      code: 'bad_request'
    });
  const body = new FormData();
  body.append('file', blob.type ? blob : new Blob([blob], { type: 'audio/webm' }), 'lesson.webm');
  body.append('model', model);
  body.append('response_format', 'json');
  const output = await openaiJson('/audio/transcriptions', {
    apiKey,
    fetchImpl,
    signal,
    method: 'POST',
    body
  });
  if (typeof output.text !== 'string')
    throw new ProviderError(t('The transcription service returned no transcript.'), {
      provider: 'openai',
      code: 'invalid_response'
    });
  const usage = output.usage || {};
  return {
    text: output.text,
    usage: {
      input: Number(usage.input_tokens) || 0,
      output: Number(usage.output_tokens) || 0,
      cacheRead: 0,
      cacheWrite: 0,
      ...(usage.type === 'duration' && Number.isFinite(usage.seconds)
        ? { seconds: usage.seconds }
        : {})
    },
    model
  };
}

/**
 * The models a key can use. OpenAI's are listed newest first.
 *
 * @param {object} options The call.
 * @param {string} options.provider `claude` or `openai`.
 * @param {string} options.apiKey The key.
 * @param {typeof fetch} [options.fetchImpl] Replaces the global fetch.
 * @param {AbortSignal} [options.signal] Cancels the call.
 * @returns {Promise<{ id: string, name: string }[]>}
 * @throws {ProviderError} When the list can't be read.
 */
export async function listModels({ provider, apiKey, fetchImpl, signal }) {
  requireCall(provider, apiKey);
  if (provider === 'claude') {
    const client = anthropicClient({ apiKey, fetchImpl });
    const models = [];
    try {
      for await (const model of client.models.list({ limit: 100 }, { signal }))
        models.push({ id: model.id, name: model.display_name || model.id });
    } catch (error) {
      throw fromAnthropic(error, signal, apiKey);
    }
    return models;
  }
  const output = await openaiJson('/models', { apiKey, fetchImpl, signal });
  if (!Array.isArray(output.data))
    throw new ProviderError(t('OpenAI returned an invalid model list.'), {
      provider: 'openai',
      code: 'invalid_response'
    });
  return output.data
    .filter(model => typeof model?.id === 'string')
    .sort((a, b) => (b.created || 0) - (a.created || 0) || a.id.localeCompare(b.id))
    .map(model => ({ id: model.id, name: model.id }));
}

/**
 * Checks a key by listing models. It never throws for a provider failure.
 *
 * @param {object} options As `listModels` takes them.
 * @returns {Promise<{ ok: boolean, provider: string, models?: number, status?: number|null, code?:
 *   string, retryable?: boolean, message?: string }>} `models` is the count when it works; the
 *   other fields describe the failure.
 */
export async function testKey({ provider, apiKey, fetchImpl, signal }) {
  try {
    const models = await listModels({ provider, apiKey, fetchImpl, signal });
    return { ok: true, provider, models: models.length };
  } catch (error) {
    if (!(error instanceof ProviderError)) throw error;
    return {
      ok: false,
      provider,
      status: error.status,
      code: error.code,
      retryable: error.retryable,
      message: error.message
    };
  }
}
