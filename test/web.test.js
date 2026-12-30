// web_fetch building blocks: URL validation, the SSRF guard (hostname rules +
// DNS resolution with an injectable lookup), redirect-hop resolution, html
// conversion, and the tool handler against a stub fetcher (no network).
import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  isPrivateAddress,
  isPrivateHostname,
  assertPublicHost,
  parseFetchUrl,
  resolveRedirect,
  needsHtmlConversion,
  htmlToText,
  createWebTools,
} from '../src/llm/tools/web.js';

const lookupOk = async () => [{ address: '93.184.216.34', family: 4 }];

test('isPrivateAddress catches every protected range', () => {
  for (const ip of [
    '127.0.0.1', '10.1.2.3', '172.16.0.1', '172.31.255.255', '192.168.1.1',
    '169.254.169.254', // cloud metadata endpoint
    '0.0.0.0', '100.64.0.1', '224.0.0.1', '255.255.255.255',
    '::1', '::', '::ffff:10.0.0.1', '::ffff:169.254.169.254', 'fe80::1', 'fc00::1', 'fd12::1',
    'garbage', '',
  ]) {
    assert.equal(isPrivateAddress(ip), true, `${ip} must be private`);
  }
  for (const ip of ['93.184.216.34', '8.8.8.8', '2606:4700::1111']) {
    assert.equal(isPrivateAddress(ip), false, `${ip} must be public`);
  }
});

test('isPrivateHostname rejects plain names and bare IPs, passes real hosts', () => {
  for (const h of ['localhost', 'sub.localhost', 'box.local', 'svc.internal', '127.0.0.1', '169.254.169.254', ''])
    assert.equal(isPrivateHostname(h), true, `${h} must be private`);
  assert.equal(isPrivateHostname('example.com'), false);
  assert.equal(isPrivateHostname('opencode.ai'), false);
});

test('assertPublicHost rejects when ANY resolved address is private', async () => {
  await assert.rejects(() => assertPublicHost('localhost', lookupOk));
  await assert.rejects(() => assertPublicHost('rebind.example', async () => [
    { address: '93.184.216.34', family: 4 },
    { address: '192.168.0.10', family: 4 },
  ]));
  await assertPublicHost('example.com', lookupOk); // all-public resolves fine
});

test('parseFetchUrl: scheme + credentials + Discord angle brackets', () => {
  assert.equal(parseFetchUrl('https://example.com/a?b=1#c').url, 'https://example.com/a?b=1');
  assert.equal(parseFetchUrl('<https://example.com/x>').url, 'https://example.com/x');
  assert.ok(parseFetchUrl('ftp://example.com').error);
  assert.ok(parseFetchUrl('file:///etc/passwd').error);
  assert.ok(parseFetchUrl('https://user:pass@example.com').error);
  assert.ok(parseFetchUrl('not a url').error);
});

test('resolveRedirect validates each hop and drops hashes', () => {
  const ok = resolveRedirect('https://cdn.example.com/a#frag', 'https://example.com/x');
  assert.equal(ok.url, 'https://cdn.example.com/a');
  assert.equal(resolveRedirect('/rel', 'https://example.com/x').url, 'https://example.com/rel');
  assert.ok(resolveRedirect('ftp://example.com', 'https://example.com').error);
  assert.ok(resolveRedirect('https://u:p@x.co', 'https://example.com').error);
});

test('needsHtmlConversion routes only html pages through the converter', () => {
  assert.equal(needsHtmlConversion('text/html; charset=utf-8', 'markdown'), true);
  assert.equal(needsHtmlConversion('text/html', 'text'), true);
  assert.equal(needsHtmlConversion('text/html', 'html'), false);
  assert.equal(needsHtmlConversion('application/json', 'markdown'), false);
});

test('htmlToText strips scripts/styles with their contents, keeps text', () => {
  const text = htmlToText('<h1>Hi</h1><script>evil()</script><style>.x{}</style><p>body text</p>');
  assert.match(text, /Hi/);
  assert.match(text, /body text/);
  assert.doesNotMatch(text, /evil|\.x\{\}/);
});

function handler({ config = {}, fetchImpl, lookup = lookupOk } = {}) {
  const log = { info() {}, warn() {} };
  const calls = [];
  const instrumented = fetchImpl
    ? (url, init) => {
        calls.push({ url, init });
        return fetchImpl(url, init);
      }
    : undefined;
  const tools = createWebTools({ config: { web: { enabled: true, ...config } }, log, fetchImpl: instrumented, lookup });
  const tool = tools.find((t) => t.name === 'web_fetch');
  assert.ok(tool, 'web_fetch tool must be registered');
  return { tool, calls };
}

function mockRes({ status = 200, contentType = 'text/html; charset=utf-8', body = '', location = null } = {}) {
  return {
    ok: status >= 200 && status < 300,
    status,
    url: 'https://example.com/final',
    headers: { get: (k) => (k.toLowerCase() === 'content-type' ? contentType : k.toLowerCase() === 'location' ? location : null) },
    body: (async function* () { yield Buffer.from(body); })(),
  };
}

test('handler: html converts to markdown, links preserved', async () => {
  const { tool } = handler({
    fetchImpl: async () => mockRes({ body: '<h1>Doc</h1><p>Read the <a href="https://x.co/guide">guide</a>.</p>' }),
  });
  const res = await tool.handler({ url: 'https://example.com/doc' });
  assert.equal(res.truncated, false);
  assert.match(res.output, /# Doc/);
  assert.match(res.output, /\[guide\]\(https:\/\/x\.co\/guide\)/);
});

test('handler: json passthrough, format text strips tags, images refused', async () => {
  const json = handler({ fetchImpl: async () => mockRes({ contentType: 'application/json', body: '{"a":1}' }) });
  const j = await json.tool.handler({ url: 'https://api.example.com' });
  assert.equal(j.output, '{"a":1}');

  const text = handler({
    fetchImpl: async () => mockRes({ body: '<p>plain</p>', contentType: 'text/html' }),
  });
  const t = await text.tool.handler({ url: 'https://example.com', format: 'text' });
  assert.equal(t.output, 'plain');

  const img = handler({
    fetchImpl: async () => mockRes({ contentType: 'image/png', body: '....' }),
  });
  await assert.rejects(() => img.tool.handler({ url: 'https://example.com/x.png' }), /Unsupported fetched content type/);
});

test('handler: private host and redirect-to-private are both refused', async () => {
  const { tool } = handler({ fetchImpl: async () => mockRes({}) });
  await assert.rejects(() => tool.handler({ url: 'http://169.254.169.254/computeMetadata/v1/' }), /private/i);

  const redir = handler({
    fetchImpl: async (url) =>
      url.startsWith('https://public.example')
        ? mockRes({ status: 302, location: 'http://10.0.0.5/admin' })
        : mockRes({}),
  });
  await assert.rejects(() => redir.tool.handler({ url: 'https://public.example' }), /private/i);
});

test('handler: redirect chain is followed, hop count capped', async () => {
  const chain = handler({
    fetchImpl: async (url) => {
      if (url === 'https://a.example/') return mockRes({ status: 302, location: 'https://b.example' });
      if (url === 'https://b.example/') return mockRes({ status: 301, location: 'https://c.example/doc' });
      return mockRes({ body: '<p>landed</p>' });
    },
  });
  const res = await chain.tool.handler({ url: 'https://a.example' });
  assert.match(res.output, /landed/);
  assert.equal(chain.calls.length, 3);

  const loop = handler({
    fetchImpl: async () => mockRes({ status: 302, location: 'https://loop.example/again' }),
    config: { maxRedirects: 2 },
  });
  await assert.rejects(() => loop.tool.handler({ url: 'https://loop.example' }), /Too many redirects/);
});

test('handler: oversized responses and truncation honor the caps', async () => {
  const big = handler({
    fetchImpl: async () => mockRes({ body: 'x'.repeat(300000) }),
  });
  await assert.rejects(() => big.tool.handler({ url: 'https://example.com/big' }), /too large/i);

  const long = handler({
    fetchImpl: async () => mockRes({ body: '<p>' + 'y'.repeat(20000) + '</p>' }),
    config: { maxChars: 100 },
  });
  const res = await long.tool.handler({ url: 'https://example.com/long' });
  assert.equal(res.truncated, true);
  assert.equal(res.output.length, 100);
});
