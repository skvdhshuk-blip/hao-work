// Path-rewriting loopback proxy for the built-in presets whose base URL already
// carries its own version segment.
//
// The HaoCode SDK appends `/v1/<endpoint>` to every provider base URL, so a
// preset whose base ends in `/v4`, `/v3` or `/v2/coding` reaches the provider
// one level too deep and gets a 404. The vendored SDK is not ours to change, so
// the worker is handed a loopback base URL instead and this proxy strips the
// SDK's `/v1` before forwarding to the preset's real base URL. Everything else
// (method, query, headers, body, status, streaming body) travels unchanged.
//
// The listener binds 127.0.0.1 only and serves three fixed provider ids. No
// request header is logged: the worker sends the provider key in
// `Authorization`, and a log line must never carry it.

import http from 'node:http';

const PATH_REWRITTEN_PROVIDER_IDS = Object.freeze(['zai', 'volcengine', 'qianfan']);

const MAX_BODY_BYTES = 64 * 1024 * 1024;
// Hop-by-hop headers describe this connection, not the upstream one. The
// body is read here and sent again, so its length is recomputed.
const REQUEST_HEADERS_TO_DROP = new Set([
  'connection',
  'content-length',
  'host',
  'keep-alive',
  'proxy-authenticate',
  'proxy-authorization',
  'te',
  'trailer',
  'transfer-encoding',
  'upgrade',
]);
// The response body is re-encoded by fetch, so the upstream's framing headers
// no longer describe it.
const RESPONSE_HEADERS_TO_DROP = new Set([
  'connection',
  'content-encoding',
  'content-length',
  'keep-alive',
  'transfer-encoding',
]);

const sendJson = (response, status, body) => {
  const payload = JSON.stringify(body);
  response.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': Buffer.byteLength(payload) });
  response.end(payload);
};

const readBody = (request) => new Promise((resolve, reject) => {
  const chunks = [];
  let size = 0;
  request.on('data', (chunk) => {
    size += chunk.length;
    if (size > MAX_BODY_BYTES) {
      reject(Object.assign(new Error('Request body is too large.'), { status: 413 }));
      request.destroy();
      return;
    }
    chunks.push(chunk);
  });
  request.on('end', () => resolve(Buffer.concat(chunks)));
  request.on('error', reject);
});

// `/<providerId>/v1/<rest>` -> `<upstream>/<rest>`. A path without the SDK's
// `/v1` segment (`/<providerId>/models`) keeps everything after the id.
export const rewriteProviderPath = (pathname) => {
  const segments = String(pathname ?? '').split('/').filter(Boolean);
  const [providerId, ...rest] = segments;
  if (!providerId || !PATH_REWRITTEN_PROVIDER_IDS.includes(providerId)) return null;
  if (rest[0] === 'v1') rest.shift();
  return { providerId, resourcePath: `/${rest.join('/')}` };
};

export const createProviderPathProxy = ({ fetchImpl, logger = console, resolveUpstreamBase }) => {
  const server = http.createServer((request, response) => {
    handle(request, response).catch((error) => {
      logger.error?.('[HaoCode compat] provider proxy failed', error);
      if (response.headersSent) response.end();
      else sendJson(response, error?.status || 500, { error: 'Provider proxy failed.' });
    });
  });
  let port = null;

  const handle = async (request, response) => {
    const url = new URL(request.url ?? '/', 'http://127.0.0.1');
    const rewritten = rewriteProviderPath(url.pathname);
    if (!rewritten) {
      sendJson(response, 404, { error: 'Unknown provider path.' });
      return;
    }
    // The resolver answers the preset's base URL, or nothing when it has none.
    const upstreamBase = String(await resolveUpstreamBase(rewritten.providerId) ?? '').trim();
    if (!upstreamBase) {
      sendJson(response, 502, { error: `No base URL is configured for ${rewritten.providerId}.` });
      return;
    }
    const target = new URL(`${upstreamBase.replace(/\/+$/, '')}${rewritten.resourcePath}`);
    target.search = url.search;
    const headers = new Headers();
    for (const [name, value] of Object.entries(request.headers)) {
      if (value === undefined) continue;
      const lower = name.toLowerCase();
      if (REQUEST_HEADERS_TO_DROP.has(lower)) continue;
      headers.set(name, Array.isArray(value) ? value.join(', ') : value);
    }
    const method = (request.method ?? 'GET').toUpperCase();
    const body = method === 'GET' || method === 'HEAD' ? undefined : await readBody(request);
    let upstream;
    try {
      upstream = await fetchImpl(target, { method, headers, body, redirect: 'manual' });
    } catch (error) {
      logger.warn?.(`[HaoCode compat] provider proxy could not reach ${rewritten.providerId}: ${error.message}`);
      sendJson(response, 502, { error: `Failed to reach the ${rewritten.providerId} provider.` });
      return;
    }
    const responseHeaders = {};
    upstream.headers.forEach((value, name) => {
      if (!RESPONSE_HEADERS_TO_DROP.has(name.toLowerCase())) responseHeaders[name] = value;
    });
    response.writeHead(upstream.status, responseHeaders);
    if (!upstream.body || method === 'HEAD') {
      response.end();
      return;
    }
    // A completion streams for minutes; forwarding chunk by chunk keeps the
    // worker reading tokens as they arrive.
    const reader = upstream.body.getReader();
    try {
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        if (value && !response.write(value)) {
          await new Promise((resolve) => response.once('drain', resolve));
        }
      }
    } catch (error) {
      logger.warn?.(`[HaoCode compat] provider proxy stream for ${rewritten.providerId} ended early: ${error.message}`);
    } finally {
      response.end();
    }
  };

  const start = async () => {
    if (port) return port;
    await new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', resolve);
    });
    // A pipe address has no port, and a server that is not listening has none.
    port = server.address()?.port ?? null;
    if (!port) throw new Error('Provider path proxy did not receive a port.');
    return port;
  };

  const stop = async () => {
    if (!port && !server.listening) return;
    port = null;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
  };

  // The base URL the worker gets for a rewritten provider, or null when this
  // provider keeps its own base URL.
  const baseUrlFor = (providerId) => (
    port && PATH_REWRITTEN_PROVIDER_IDS.includes(providerId) ? `http://127.0.0.1:${port}/${providerId}` : null
  );

  return { start, stop, baseUrlFor, getPort: () => port };
};
