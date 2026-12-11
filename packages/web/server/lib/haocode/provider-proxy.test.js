import { afterEach, describe, expect, test } from 'bun:test';
import http from 'node:http';

import { createProviderPathProxy, rewriteProviderPath } from './provider-proxy.js';

const upstreams = [];
const proxies = [];

afterEach(async () => {
  while (proxies.length) await proxies.pop().stop();
  while (upstreams.length) await new Promise((resolve) => upstreams.pop().close(resolve));
});

const createUpstream = async (handler) => {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  upstreams.push(server);
  return `http://127.0.0.1:${server.address().port}`;
};

const createProxy = async (resolveUpstreamBase) => {
  const logs = [];
  const record = (...args) => logs.push(args.map(String).join(' '));
  const proxy = createProviderPathProxy({
    fetchImpl: fetch,
    resolveUpstreamBase,
    logger: { log: record, warn: record, error: record },
  });
  proxies.push(proxy);
  await proxy.start();
  return { proxy, logs, origin: `http://127.0.0.1:${proxy.getPort()}` };
};

const readBody = (request) => new Promise((resolve) => {
  const chunks = [];
  request.on('data', (chunk) => chunks.push(chunk));
  request.on('end', () => resolve(Buffer.concat(chunks).toString('utf8')));
});

describe('rewriteProviderPath', () => {
  test('takes the version segment the SDK adds off a preset path', () => {
    expect(rewriteProviderPath('/zai/v1/chat/completions')).toEqual({ providerId: 'zai', resourcePath: '/chat/completions' });
    expect(rewriteProviderPath('/volcengine/v1/models')).toEqual({ providerId: 'volcengine', resourcePath: '/models' });
    expect(rewriteProviderPath('/qianfan/v1/')).toEqual({ providerId: 'qianfan', resourcePath: '/' });
    // A path without the SDK's segment keeps everything after the id.
    expect(rewriteProviderPath('/qianfan/models')).toEqual({ providerId: 'qianfan', resourcePath: '/models' });
    // Only the SDK's own segment goes; a provider path that has one keeps it.
    expect(rewriteProviderPath('/zai/v1/v1/chat')).toEqual({ providerId: 'zai', resourcePath: '/v1/chat' });
  });

  test('serves only the three presets whose base URL carries its own version', () => {
    expect(rewriteProviderPath('/deepseek/v1/chat/completions')).toBeNull();
    expect(rewriteProviderPath('/acme-gateway/v1/models')).toBeNull();
    expect(rewriteProviderPath('/')).toBeNull();
    expect(rewriteProviderPath('')).toBeNull();
    expect(rewriteProviderPath(undefined)).toBeNull();
  });
});

describe('provider path proxy', () => {
  test('forwards method, query, headers and body to the preset base URL', async () => {
    const received = [];
    const upstream = await createUpstream(async (request, response) => {
      received.push({ method: request.method, url: request.url, headers: request.headers, body: await readBody(request) });
      response.writeHead(201, { 'Content-Type': 'application/json', 'X-Upstream': 'yes' });
      response.end(JSON.stringify({ id: 'chatcmpl-1' }));
    });
    const asked = [];
    const { origin, logs } = await createProxy(async (providerId) => {
      asked.push(providerId);
      return `${upstream}/api/paas/v4`;
    });

    const body = JSON.stringify({ model: 'glm-5.1' });
    const response = await fetch(`${origin}/zai/v1/chat/completions?stream=false`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer test-key', 'X-Custom': 'kept' },
      body,
    });

    expect(response.status).toBe(201);
    expect(response.headers.get('x-upstream')).toBe('yes');
    expect(await response.json()).toEqual({ id: 'chatcmpl-1' });
    expect(asked).toEqual(['zai']);
    expect(received).toHaveLength(1);
    expect(received[0].method).toBe('POST');
    expect(received[0].url).toBe('/api/paas/v4/chat/completions?stream=false');
    expect(received[0].headers.authorization).toBe('Bearer test-key');
    expect(received[0].headers['x-custom']).toBe('kept');
    // This connection's own host and framing never reach the provider: the
    // host is the upstream's and the length is the one the forwarded body has.
    expect(received[0].headers.host).toBe(new URL(upstream).host);
    expect(Number(received[0].headers['content-length'])).toBe(Buffer.byteLength(body));
    expect(received[0].body).toBe(body);
    // The key travels in a header, so nothing logged may carry it.
    expect(logs).toEqual([]);
  });

  test('forwards a HEAD without a body', async () => {
    const received = [];
    const upstream = await createUpstream(async (request, response) => {
      received.push({ method: request.method, url: request.url, body: await readBody(request) });
      response.writeHead(200, { 'Content-Type': 'application/json' });
      response.end(JSON.stringify({ data: [] }));
    });
    const { origin } = await createProxy(async () => `${upstream}/api/coding/v3`);

    const response = await fetch(`${origin}/volcengine/v1/models`, { method: 'HEAD' });

    expect(response.status).toBe(200);
    expect(received).toEqual([{ method: 'HEAD', url: '/api/coding/v3/models', body: '' }]);
  });

  test('passes a streaming body through chunk by chunk', async () => {
    let release;
    const gate = new Promise((resolve) => { release = resolve; });
    const upstream = await createUpstream(async (_request, response) => {
      response.writeHead(200, { 'Content-Type': 'text/event-stream' });
      response.write('data: one\n\n');
      await gate;
      response.write('data: two\n\n');
      response.end();
    });
    const { origin } = await createProxy(async () => `${upstream}/v2/coding`);

    const response = await fetch(`${origin}/qianfan/v1/chat/completions`, { method: 'POST', body: '{}' });
    const reader = response.body.getReader();
    const decoder = new TextDecoder();
    // The upstream is still holding the second chunk: a first chunk that
    // arrives now was forwarded as it came, not read to the end first.
    const first = await Promise.race([
      reader.read(),
      new Promise((resolve) => setTimeout(() => resolve('timed out'), 2000)),
    ]);
    expect(first).not.toBe('timed out');
    expect(decoder.decode(first.value)).toBe('data: one\n\n');

    release();
    let rest = '';
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      rest += decoder.decode(value, { stream: true });
    }
    expect(rest).toBe('data: two\n\n');
  });

  test('hands a provider redirect back instead of following it', async () => {
    const upstream = await createUpstream((_request, response) => {
      response.writeHead(302, { Location: 'https://elsewhere.example.test/v4/chat/completions' });
      response.end();
    });
    const { origin } = await createProxy(async () => `${upstream}/api/paas/v4`);

    // Following it would send the request, and the key in its header, to the
    // address the provider named.
    const response = await fetch(`${origin}/zai/v1/chat/completions`, { method: 'POST', body: '{}', redirect: 'manual' });

    expect(response.status).toBe(302);
    expect(response.headers.get('location')).toBe('https://elsewhere.example.test/v4/chat/completions');
  });

  test('refuses a path that names another provider', async () => {
    const { origin } = await createProxy(async () => 'http://127.0.0.1:1');
    const response = await fetch(`${origin}/deepseek/v1/chat/completions`, { method: 'POST', body: '{}' });
    expect(response.status).toBe(404);
    expect(await response.json()).toEqual({ error: 'Unknown provider path.' });
  });

  test('answers 502 when the provider cannot be reached', async () => {
    const upstream = await createUpstream((_request, response) => response.end());
    await new Promise((resolve) => upstreams.pop().close(resolve));
    const { origin, logs } = await createProxy(async () => `${upstream}/api/paas/v4`);

    const response = await fetch(`${origin}/zai/v1/models`, { headers: { Authorization: 'Bearer test-key' } });

    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'Failed to reach the zai provider.' });
    expect(logs.join('\n')).not.toContain('Bearer');
  });

  test('answers 502 when a preset has no base URL', async () => {
    const { origin } = await createProxy(async () => null);
    const response = await fetch(`${origin}/volcengine/v1/models`);
    expect(response.status).toBe(502);
    expect(await response.json()).toEqual({ error: 'No base URL is configured for volcengine.' });
  });

  test('names a loopback base URL only while it listens, and only for its presets', async () => {
    const proxy = createProviderPathProxy({ fetchImpl: fetch, resolveUpstreamBase: async () => null, logger: { warn() {}, error() {} } });
    proxies.push(proxy);
    expect(proxy.baseUrlFor('zai')).toBeNull();
    // Nothing is listening yet, so there is nothing to stop.
    await proxy.stop();

    const port = await proxy.start();
    expect(proxy.baseUrlFor('zai')).toBe(`http://127.0.0.1:${port}/zai`);
    expect(proxy.baseUrlFor('volcengine')).toBe(`http://127.0.0.1:${port}/volcengine`);
    expect(proxy.baseUrlFor('qianfan')).toBe(`http://127.0.0.1:${port}/qianfan`);
    expect(proxy.baseUrlFor('deepseek')).toBeNull();
    expect(proxy.baseUrlFor('acme-gateway')).toBeNull();

    await proxy.stop();
    expect(proxy.getPort()).toBeNull();
    expect(proxy.baseUrlFor('zai')).toBeNull();
  });
});
