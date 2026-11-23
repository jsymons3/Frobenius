import http from 'node:http';

export class HTTPError extends Error {
  /** `strikes` counts input no honest client sends (see RateLimiter). */
  constructor(status, message, { strikes = 0 } = {}) { super(message); this.status = status; this.strikes = strikes; }
}

const IPV4 = /^\d{1,3}(?:\.\d{1,3}){3}$/;

/** One key per IPv4 address or IPv6 /64, so a single IPv6 allocation is a single client. */
export function clientKey(address) {
  if (typeof address !== 'string' || address === '' || address.length > 64) return 'unknown';
  const value = address.split('%')[0].toLowerCase();
  const mapped = value.startsWith('::ffff:') ? value.slice(7) : value;
  if (IPV4.test(mapped)) return mapped;
  if (!/^[0-9a-f:]+$/.test(value) || !value.includes(':')) return 'unknown';
  const [head, tail] = value.split('::');
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = value.includes('::') ? [...left, ...Array(Math.max(0, 8 - left.length - right.length)).fill('0'), ...right] : left;
  return `${groups.slice(0, 4).map(group => (parseInt(group, 16) || 0).toString(16)).join(':')}::/64`;
}

/**
 * Per-client token buckets. A client may act while its balance is positive; every
 * request, each 16 KiB of upload, and above all each strike draws the balance
 * down, as far as one full bucket of debt. A strike is input that no honest
 * client produces whatever its view of the chain (a bad signature, a malformed
 * message), so ordinary peers and wallets never pay it.
 */
export class RateLimiter {
  #buckets = new Map();
  constructor({ capacity = 2_000, refillPerSecond = 400, strikeCost = 100, maxClients = 10_000, now = Date.now } = {}) {
    this.capacity = capacity; this.refillPerSecond = refillPerSecond; this.strikeCost = strikeCost; this.maxClients = maxClients; this.now = now;
  }

  #bucket(key) {
    const now = this.now();
    let bucket = this.#buckets.get(key);
    if (bucket) {
      // Re-insert so the map stays ordered by last use.
      this.#buckets.delete(key);
      bucket.tokens = Math.min(this.capacity, bucket.tokens + (now - bucket.at) / 1000 * this.refillPerSecond);
    } else {
      if (this.#buckets.size >= this.maxClients) this.#buckets.delete(this.#buckets.keys().next().value);
      bucket = { tokens: this.capacity };
    }
    bucket.at = now;
    this.#buckets.set(key, bucket);
    return bucket;
  }

  allowed(key) { return this.#bucket(key).tokens > 0; }
  charge(key, cost) { const bucket = this.#bucket(key); bucket.tokens = Math.max(-this.capacity, bucket.tokens - cost); }
  strike(key, count = 1) { if (count > 0) this.charge(key, count * this.strikeCost); }
  /** Whole seconds until the client may act again. */
  retryAfter(key) { return Math.max(1, Math.ceil((1 - this.#bucket(key).tokens) / this.refillPerSecond)); }
}

function sendJSON(response, status, data, close = false, headers = {}) {
  if (response.destroyed || response.writableEnded) return;
  response.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', 'Access-Control-Allow-Origin': '*',
    ...(close ? { Connection: 'close' } : {}), ...headers,
  });
  response.end(JSON.stringify(data));
}

function readBody(request, limit, timeout) {
  const advertised = request.headers['content-length'];
  if (advertised !== undefined && (!/^\d+$/.test(advertised) || Number(advertised) > limit)) {
    return Promise.reject(new HTTPError(413, `Request body is too large. The limit is ${limit} bytes.`));
  }
  return new Promise((resolve, reject) => {
    const chunks = [];
    let length = 0;
    let settled = false;
    const finish = error => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      request.removeAllListeners('data');
      if (error) { request.pause(); reject(error); } else resolve(Buffer.concat(chunks, length));
    };
    const timer = setTimeout(() => finish(new HTTPError(408, 'The upload timed out.')), timeout);
    timer.unref();
    request.on('data', chunk => {
      length += chunk.length;
      if (length > limit) finish(new HTTPError(413, `Request body is too large. The limit is ${limit} bytes.`));
      else chunks.push(chunk);
    });
    request.once('end', () => finish());
    request.once('aborted', () => finish(new HTTPError(400, 'The upload was interrupted.')));
    request.once('error', () => finish(new HTTPError(400, 'The upload failed.')));
  });
}

/**
 * JSON-over-HTTP server. `routes` maps "METHOD /path" to
 * `{ handler(context) -> { status?, body, strikes? }, bodyLimit?, cost? }`.
 *
 * `limiter` (a RateLimiter, or null for none) bounds what one client address can
 * make the node do. With `trustProxy`, the client is the last address in
 * X-Forwarded-For: set it only when every request arrives through a reverse
 * proxy you run, because anyone connecting directly could otherwise claim any address.
 */
export async function startServer({ routes, port, host, maxInFlight = 32, bodyTimeout = 15_000, limiter = null, trustProxy = false, log = () => {} }) {
  let closing = false;
  const active = new Set();
  const perClient = new Map();
  const maxPerClient = Math.max(1, Math.ceil(maxInFlight / 2));
  const identify = request => {
    const forwarded = trustProxy ? String(request.headers['x-forwarded-for'] ?? '').split(',').at(-1).trim() : '';
    const proxied = forwarded ? clientKey(forwarded) : 'unknown';
    return proxied !== 'unknown' ? proxied : clientKey(request.socket.remoteAddress);
  };
  const server = http.createServer({ maxHeaderSize: 16 * 1024, requestTimeout: 30_000, headersTimeout: 10_000 }, (request, response) => {
    if (closing) { sendJSON(response, 503, { error: 'The node is shutting down.' }, true); return; }
    if (active.size >= maxInFlight) { sendJSON(response, 429, { error: 'The node is busy. Please retry shortly.' }, true); return; }
    const client = identify(request);
    if (limiter && !limiter.allowed(client)) {
      const seconds = limiter.retryAfter(client);
      sendJSON(response, 429, { error: `Too many requests from this address. Retry in ${seconds} seconds.` }, true, { 'Retry-After': String(seconds) });
      return;
    }
    // No single address may hold more than half of the request slots.
    const held = perClient.get(client) ?? 0;
    if (limiter && held >= maxPerClient) { sendJSON(response, 429, { error: 'Too many simultaneous requests from this address.' }, true, { 'Retry-After': '1' }); return; }
    perClient.set(client, held + 1);
    const operation = (async () => {
      try {
        if (!request.url?.startsWith('/') || request.url.startsWith('//') || request.url.length > 4096) throw new HTTPError(400, 'Invalid request path.');
        const url = new URL(request.url, 'http://localhost');
        if (request.method === 'OPTIONS') { response.writeHead(204, { 'Access-Control-Allow-Origin': '*', 'Access-Control-Allow-Headers': 'Content-Type', 'Access-Control-Allow-Methods': 'GET, POST' }); response.end(); return; }
        const route = Object.hasOwn(routes, `${request.method} ${url.pathname}`) ? routes[`${request.method} ${url.pathname}`] : null;
        limiter?.charge(client, route?.cost ?? 1);
        if (!route) throw new HTTPError(404, 'Unknown endpoint.');
        let body;
        if (request.method === 'POST') {
          if (!/^application\/json(?:\s*;|$)/i.test(request.headers['content-type'] ?? '')) throw new HTTPError(415, 'Expected application/json.');
          const bytes = await readBody(request, route.bodyLimit ?? 32 * 1024, bodyTimeout);
          limiter?.charge(client, Math.floor(bytes.length / (16 * 1024)));
          try { body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); }
          catch { throw new HTTPError(400, 'Request body must be valid JSON.', { strikes: 1 }); }
        }
        const result = await route.handler({ url, query: url.searchParams, body, request });
        limiter?.strike(client, result.strikes ?? 0);
        sendJSON(response, result.status ?? 200, result.body);
      } catch (error) {
        if (error instanceof HTTPError) {
          limiter?.strike(client, error.strikes);
          sendJSON(response, error.status, { error: error.message }, error.status >= 413);
          return;
        }
        log({ event: 'http-error', error: error.message });
        sendJSON(response, 500, { error: 'Internal node error.' }, true);
      }
    })();
    active.add(operation);
    operation.finally(() => {
      active.delete(operation);
      const remaining = perClient.get(client) - 1;
      if (remaining > 0) perClient.set(client, remaining); else perClient.delete(client);
    });
  });
  server.keepAliveTimeout = 5_000;
  server.maxConnections = 256;
  server.on('clientError', (_error, socket) => { if (socket.writable) socket.end('HTTP/1.1 400 Bad Request\r\nConnection: close\r\nContent-Length: 0\r\n\r\n'); });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, host, () => { server.removeListener('error', reject); resolve(); });
  });
  return {
    port: server.address().port,
    async close() {
      closing = true;
      const timer = setTimeout(() => server.closeAllConnections(), 5_000);
      timer.unref();
      await new Promise(done => { server.close(done); server.closeIdleConnections(); });
      await Promise.allSettled([...active]);
      clearTimeout(timer);
    },
  };
}

/** Fetch JSON with a timeout and a hard response-size limit. Throws on non-2xx. */
export async function fetchJSON(url, { method = 'GET', body, headers = {}, timeout = 10_000, maxBytes = 1024 * 1024 } = {}) {
  const response = await fetch(url, {
    method, signal: AbortSignal.timeout(timeout), redirect: 'error',
    headers: body === undefined ? headers : { ...headers, 'Content-Type': 'application/json' },
    body: body === undefined ? undefined : JSON.stringify(body),
  });
  const reader = response.body?.getReader();
  const chunks = [];
  let length = 0;
  if (reader) {
    while (true) {
      const { value, done } = await reader.read();
      if (done) break;
      length += value.byteLength;
      if (length > maxBytes) { await reader.cancel(); throw new Error(`Response from ${new URL(url).host} is too large`); }
      chunks.push(value);
    }
  }
  const text = Buffer.concat(chunks, length).toString('utf8');
  let data;
  try { data = text ? JSON.parse(text) : null; } catch { throw new Error(`Invalid JSON from ${new URL(url).host}`); }
  if (!response.ok) {
    const error = new Error(data?.error ?? `HTTP ${response.status}`);
    error.status = response.status;
    error.data = data;
    throw error;
  }
  return data;
}
