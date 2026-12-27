/**
 * @file Dev replay: records provider responses once and serves them again with no network access,
 * so tests spend no API credits. The tests and their fixture scripts use it; it works in Node,
 * the service worker and extension pages. A record holds only `{ status, contentType, body }`.
 * Request headers, and with them every API key, are never stored.
 */

/**
 * Bytes as lower-case hex.
 *
 * @param {ArrayBuffer} buffer The bytes.
 * @returns {string}
 */
const hex = buffer =>
  [...new Uint8Array(buffer)].map(byte => byte.toString(16).padStart(2, '0')).join('');

/**
 * JSON with every object's keys in order, so equal requests give equal text.
 *
 * @param {unknown} value Parsed JSON; undefined object fields are left out.
 * @returns {string}
 */
function canonical(value) {
  if (Array.isArray(value)) return '[' + value.map(canonical).join(',') + ']';
  if (value && typeof value === 'object')
    return (
      '{' +
      Object.keys(value)
        .sort()
        .filter(key => value[key] !== undefined)
        .map(key => JSON.stringify(key) + ':' + canonical(value[key]))
        .join(',') +
      '}'
    );
  return JSON.stringify(value);
}

/**
 * A form value's bytes.
 *
 * @param {Blob|string} value A file or a field.
 * @returns {Promise<Uint8Array>}
 */
const bytesOf = async value =>
  value instanceof Blob
    ? new Uint8Array(await value.arrayBuffer())
    : new TextEncoder().encode(value);

/**
 * Turns a request body into bytes that do not depend on JSON key order or on the random multipart
 * boundary.
 *
 * @param {unknown} body A string, FormData, Blob, buffer, URLSearchParams or nothing.
 * @returns {Promise<Uint8Array>}
 * @throws {Error} For any other body.
 */
async function bodyBytes(body) {
  if (body === undefined || body === null) return new Uint8Array();
  if (typeof body === 'string') {
    try {
      return new TextEncoder().encode(canonical(JSON.parse(body)));
    } catch {
      return new TextEncoder().encode(body);
    }
  }
  if (body instanceof FormData) {
    const parts = [];
    for (const [name, value] of body.entries()) {
      const header = new TextEncoder().encode(
        JSON.stringify([name, value instanceof Blob ? [value.name || '', value.type] : null]) + '\n'
      );
      parts.push(header, await bytesOf(value), new TextEncoder().encode('\n'));
    }
    return concat(parts);
  }
  if (body instanceof Blob) return new Uint8Array(await body.arrayBuffer());
  if (body instanceof ArrayBuffer) return new Uint8Array(body);
  if (ArrayBuffer.isView(body))
    return new Uint8Array(body.buffer, body.byteOffset, body.byteLength);
  if (body instanceof URLSearchParams) return new TextEncoder().encode(body.toString());
  // English only: dev replay, never seen by people
  throw Error('Replay cannot fingerprint this request body.');
}

/**
 * Joins byte arrays.
 *
 * @param {Uint8Array[]} parts In order.
 * @returns {Uint8Array}
 */
function concat(parts) {
  const out = new Uint8Array(parts.reduce((n, part) => n + part.length, 0));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/**
 * A request's method, address and body, from either form of `fetch` arguments.
 *
 * @param {Request|string|URL} input The first argument of `fetch`.
 * @param {RequestInit} [init={}] The second.
 * @returns {Promise<{ method: string, url: string, body: unknown }>}
 */
async function describe(input, init = {}) {
  if (input instanceof Request) {
    const method = (init.method || input.method || 'GET').toUpperCase();
    const body =
      init.body ?? (method === 'GET' || method === 'HEAD' ? undefined : await input.clone().blob());
    return { method, url: input.url, body };
  }
  return { method: (init.method || 'GET').toUpperCase(), url: String(input), body: init.body };
}

/**
 * The key a request is recorded under: SHA-256 of its method, address and body. Headers don't
 * count.
 *
 * @param {Request|string|URL} input The first argument of `fetch`.
 * @param {RequestInit} [init] The second.
 * @returns {Promise<string>} Hex.
 */
export async function replayKey(input, init) {
  const { method, url, body } = await describe(input, init);
  const bytes = concat([
    new TextEncoder().encode(method + '\n' + url + '\n'),
    await bodyBytes(body)
  ]);
  return hex(await crypto.subtle.digest('SHA-256', bytes));
}

/**
 * Serves stored text in small chunks, so stream parsers see realistic chunk boundaries.
 *
 * @param {{ status: number, contentType: string, body: string }} record A stored response.
 * @param {AbortSignal} [signal] Aborting it fails the stream.
 * @returns {Response}
 */
function streamingResponse(record, signal) {
  const bytes = new TextEncoder().encode(record.body);
  let offset = 0;
  const stream = new ReadableStream({
    pull(controller) {
      if (signal?.aborted) {
        controller.error(signal.reason ?? new DOMException('Aborted', 'AbortError'));
        return;
      }
      if (offset >= bytes.length) {
        controller.close();
        return;
      }
      controller.enqueue(bytes.slice(offset, offset + 61));
      offset += 61;
    }
  });
  return new Response(stream, {
    status: record.status,
    headers: record.contentType ? { 'content-type': record.contentType } : {}
  });
}

/**
 * Makes a `fetch` that records responses or replays them.
 *
 * @param {object} options How it works.
 * @param {'record'|'replay'} options.mode Call through and store, or serve what is stored.
 * @param {{ get: Function, set: Function }} options.store Records by key; may be async.
 * @param {typeof fetch} [options.fetchImpl] The real fetch; needed to record.
 * @returns {typeof fetch} It throws an error named `ReplayMissError`, with its `key`, when
 *   replaying a request that was never recorded.
 * @throws {Error} When the mode, store or fetch is missing.
 */
export function createReplayFetch({ mode, store, fetchImpl }) {
  // English only: dev replay, never seen by people
  if (mode !== 'record' && mode !== 'replay') throw Error('Replay mode must be record or replay.');
  if (!store || typeof store.get !== 'function' || typeof store.set !== 'function')
    // English only: dev replay, never seen by people
    throw Error('Replay needs a store with get(key) and set(key, record).');
  if (mode === 'record' && typeof fetchImpl !== 'function')
    // English only: dev replay, never seen by people
    throw Error('Recording needs a fetch implementation.');
  /**
   * The replaying or recording `fetch`.
   *
   * @param {Request|string|URL} input As `fetch` takes it.
   * @param {RequestInit} [init={}] As `fetch` takes it.
   * @returns {Promise<Response>} Streamed in small chunks.
   */
  return async function replayFetch(input, init = {}) {
    if (init.signal?.aborted)
      // English only: dev replay, never seen by people
      throw init.signal.reason ?? new DOMException('The request was aborted.', 'AbortError');
    const key = await replayKey(input, init);
    if (mode === 'replay') {
      const record = await store.get(key);
      if (!record) {
        const { method, url } = await describe(input, init);
        // English only: dev replay, never seen by people
        throw Object.assign(Error(`No replay fixture for ${method} ${url} (${key}).`), {
          name: 'ReplayMissError',
          key
        });
      }
      return streamingResponse(record, init.signal);
    }
    const response = await fetchImpl(input, init);
    const record = {
      status: response.status,
      contentType: response.headers.get('content-type') || '',
      body: await response.text()
    };
    await store.set(key, record);
    return streamingResponse(record, init.signal);
  };
}
