import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import express from 'express';
import type { Server } from 'node:http';

process.env.MCP_AUTH_TOKEN = 'the-test-only-value-must-exceed-32-chars-and-is-not-a-secret';
process.env.MCP_PUBLIC_ORIGIN = 'https://lh-mcp-bridge.onrender.com';

const CLIENT = 'https://chatgpt.com/oauth/client.json';
const REDIRECT = 'https://chatgpt.com/connector_platform_oauth_redirect';
const RESOURCE = 'https://lh-mcp-bridge.onrender.com/sse';
const originalFetch = globalThis.fetch;
// Stub ONLY the allowlisted client metadata call. Exercise all other requests normally.
globalThis.fetch = ((url: string | URL | Request, init?: RequestInit) => {
  if (String(url) === CLIENT) return Promise.resolve(new Response(JSON.stringify({
    client_id: CLIENT, client_name: 'ChatGPT', redirect_uris: [REDIRECT],
    token_endpoint_auth_methods_supported: ['none', 'private_key_jwt'],
  }), { status: 200, headers: { 'content-type': 'application/json' } }));
  return originalFetch(url, init);
}) as typeof fetch;

const { installOAuth } = await import('./oauth.js');
const app = express();
const protect = installOAuth(app);
app.get('/sse', protect, (_req, res) => res.json({ ok: true }));
app.post('/messages', protect, (_req, res) => res.json({ ok: true }));
const server: Server = await new Promise(resolve => {
  const s = app.listen(0, '127.0.0.1', () => resolve(s));
});
const address = server.address();
assert(address && typeof address !== 'string');
const BASE = 'http://127.0.0.1:' + address.port;
after(() => { server.close(); globalThis.fetch = originalFetch; });

test('RFC9728 and RFC8414 metadata and OAuth challenges', async () => {
  const resource = await originalFetch(BASE + '/.well-known/oauth-protected-resource/sse');
  assert.equal(resource.status, 200);
  const rm = await resource.json();
  assert.equal(rm.resource, RESOURCE);
  assert.deepEqual(rm.authorization_servers, ['https://lh-mcp-bridge.onrender.com']);
  const metadata = await (await originalFetch(BASE + '/.well-known/oauth-authorization-server')).json();
  assert.equal(metadata.client_id_metadata_document_supported, true);
  assert.deepEqual(metadata.code_challenge_methods_supported, ['S256']);
  assert.equal(metadata.authorization_response_iss_parameter_supported, true);
  const denied = await originalFetch(BASE + '/sse');
  assert.equal(denied.status, 401);
  assert.match(denied.headers.get('www-authenticate') || '', /resource_metadata=/);
});

test('reject unregistered redirect and unsalted/bad PKCE parameters', async () => {
  const query = new URLSearchParams({ response_type: 'code', client_id: CLIENT,
    redirect_uri: 'https://attacker.example/callback', code_challenge: 'a'.repeat(43),
    code_challenge_method: 'S256', resource: RESOURCE, scope: 'wordpress:admin' });
  const badRedirect = await originalFetch(BASE + '/authorize?' + query);
  assert.equal(badRedirect.status, 400);
  query.set('redirect_uri', REDIRECT);
  query.set('code_challenge_method', 'plain');
  const badPkce = await originalFetch(BASE + '/authorize?' + query);
  assert.equal(badPkce.status, 400);
});

test('authorization code + S256 PKCE, single-use token exchange and protected tool access', async () => {
  const verifier = randomBytes(32).toString('base64url');
  const challenge = createHash('sha256').update(verifier).digest('base64url');
  const query = new URLSearchParams({ response_type: 'code', client_id: CLIENT,
    redirect_uri: REDIRECT, code_challenge: challenge, code_challenge_method: 'S256',
    resource: RESOURCE, scope: 'wordpress:admin', state: 'client-generated-state' });
  const page = await originalFetch(BASE + '/authorize?' + query);
  assert.equal(page.status, 200);
  // Chrome also checks CSP form-action on the *302 redirect* following POST:
  // restricting to 'self' alone silently blocks navigation to ChatGPT.
  const csp = page.headers.get('content-security-policy') || '';
  assert.match(csp, /form-action 'self' https:\/\/chatgpt\.com;/);
  assert.doesNotMatch(csp, /form-action[^;]*\*/);
  assert.match(csp, /default-src 'none'/);
  const html = await page.text();
  const tx = /name="tx" value="([^"]+)"/.exec(html)?.[1];
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  const cookie = page.headers.get('set-cookie')?.split(';')[0];
  assert(tx && csrf && cookie);

  const consent = await originalFetch(BASE + '/authorize', {
    method: 'POST', redirect: 'manual', headers: {
      'content-type': 'application/x-www-form-urlencoded', cookie,
      origin: 'https://lh-mcp-bridge.onrender.com',
    }, body: new URLSearchParams({ tx, csrf, key: process.env.MCP_AUTH_TOKEN || '' }),
  });
  assert.equal(consent.status, 302);
  const target = new URL(consent.headers.get('location') || '');
  assert.equal(target.origin, 'https://chatgpt.com');
  assert.equal(target.searchParams.get('state'), 'client-generated-state');
  assert.equal(target.searchParams.get('iss'), 'https://lh-mcp-bridge.onrender.com');
  const code = target.searchParams.get('code');
  assert(code);

  const exchangeParams = new URLSearchParams({ grant_type: 'authorization_code',
    code, client_id: CLIENT, redirect_uri: REDIRECT, code_verifier: verifier, resource: RESOURCE });
  const tokenResponse = await originalFetch(BASE + '/token', { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: exchangeParams });
  assert.equal(tokenResponse.status, 200);
  const tokens = await tokenResponse.json();
  assert.equal(tokens.token_type, 'Bearer');
  assert.equal(tokens.scope, 'wordpress:admin');
  const claims = JSON.parse(Buffer.from(tokens.access_token.split('.')[1], 'base64url').toString('utf8'));
  assert.equal(claims.aud, RESOURCE);
  assert.equal(claims.iss, 'https://lh-mcp-bridge.onrender.com');

  const replay = await originalFetch(BASE + '/token', { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, body: exchangeParams });
  assert.equal(replay.status, 400);
  const valid = await originalFetch(BASE + '/sse', {
    headers: { authorization: 'Bearer ' + tokens.access_token } });
  assert.equal(valid.status, 200);
  const tampered = await originalFetch(BASE + '/sse', {
    headers: { authorization: 'Bearer ' + tokens.access_token.slice(0, -4) + 'abcd' } });
  assert.equal(tampered.status, 401);
});

test('reject login without matching CSRF and reject arbitrary bearer secret', async () => {
  const secret = await originalFetch(BASE + '/sse', { headers: { Authorization: 'Bearer ' + process.env.MCP_AUTH_TOKEN } });
  assert.equal(secret.status, 401);
  const unauthorizedPost = await originalFetch(BASE + '/authorize', { method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ tx: 'fake', csrf: 'fake', key: process.env.MCP_AUTH_TOKEN || '' }) });
  assert.equal(unauthorizedPost.status, 400);
});

test('in-app browser without cookies can approve when one-time CSRF and same-origin POST match', async () => {
  const query = new URLSearchParams({
    response_type: 'code', client_id: CLIENT, redirect_uri: REDIRECT,
    code_challenge: 'a'.repeat(43), code_challenge_method: 'S256',
    resource: RESOURCE, scope: 'wordpress:admin',
  });
  const page = await originalFetch(BASE + '/authorize?' + query);
  assert.equal(page.status, 200);
  const html = await page.text();
  const tx = /name="tx" value="([^"]+)"/.exec(html)?.[1];
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  assert(tx && csrf);

  const approved = await originalFetch(BASE + '/authorize', {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded',
      origin: 'https://lh-mcp-bridge.onrender.com', 'sec-fetch-site': 'same-origin' },
    body: new URLSearchParams({ tx, csrf, key: process.env.MCP_AUTH_TOKEN || '' }),
  });
  assert.equal(approved.status, 302);
});

test('ChatGPT embedded and opaque-origin OAuth windows approve with valid nonce, even without cookies', async () => {
  for (const origin of ['null', 'https://chatgpt.com']) {
    const query = new URLSearchParams({
      response_type: 'code', client_id: CLIENT, redirect_uri: REDIRECT,
      code_challenge: 'a'.repeat(43), code_challenge_method: 'S256',
      resource: RESOURCE, scope: 'wordpress:admin',
    });
    const page = await originalFetch(BASE + '/authorize?' + query);
    assert.equal(page.status, 200);
    const html = await page.text();
    const tx = /name="tx" value="([^"]+)"/.exec(html)?.[1];
    const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
    assert(tx && csrf);
    const approved = await originalFetch(BASE + '/authorize', {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded',
        origin, 'sec-fetch-site': 'cross-site' },
      body: new URLSearchParams({ tx, csrf, key: process.env.MCP_AUTH_TOKEN || '' }),
    });
    assert.equal(approved.status, 302, 'embedded consent should work with ' + origin);
  }
});

test('embedded origin cannot bypass server-held CSRF nonce even with valid owner key', async () => {
  const query = new URLSearchParams({
    response_type: 'code', client_id: CLIENT, redirect_uri: REDIRECT,
    code_challenge: 'a'.repeat(43), code_challenge_method: 'S256',
    resource: RESOURCE, scope: 'wordpress:admin',
  });
  const page = await originalFetch(BASE + '/authorize?' + query);
  assert.equal(page.status, 200);
  const html = await page.text();
  const tx = /name="tx" value="([^"]+)"/.exec(html)?.[1];
  assert(tx);
  const denied = await originalFetch(BASE + '/authorize', {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded',
      origin: 'null', 'sec-fetch-site': 'cross-site' },
    body: new URLSearchParams({ tx, csrf: 'invalid-csrf',
      key: process.env.MCP_AUTH_TOKEN || '' }),
  });
  assert.equal(denied.status, 400);
  assert.deepEqual(await denied.json(), { error: 'invalid_request' });
});

test('even valid transaction and cookie cannot approve from cross-origin browser', async () => {
  const query = new URLSearchParams({
    response_type: 'code', client_id: CLIENT, redirect_uri: REDIRECT,
    code_challenge: 'a'.repeat(43), code_challenge_method: 'S256',
    resource: RESOURCE, scope: 'wordpress:admin',
  });
  const page = await originalFetch(BASE + '/authorize?' + query);
  const html = await page.text();
  const tx = /name="tx" value="([^"]+)"/.exec(html)?.[1];
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  const cookie = page.headers.get('set-cookie')?.split(';')[0];
  assert(tx && csrf && cookie);
  const body = new URLSearchParams({ tx, csrf, key: process.env.MCP_AUTH_TOKEN || '' });
  const wrongOrigin = await originalFetch(BASE + '/authorize', {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded',
      cookie, origin: 'https://evil.example', 'sec-fetch-site': 'cross-site' },
    body,
  });
  assert.equal(wrongOrigin.status, 403);
  assert.deepEqual(await wrongOrigin.json(), { error: 'access_denied' });
  const noOriginNoCookie = await originalFetch(BASE + '/authorize', {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded' }, body,
  });
  assert.equal(noOriginNoCookie.status, 403);
});


test('sealed OAuth consent survives a fresh application module (simulated Render restart)', async () => {
  const query = new URLSearchParams({
    response_type: 'code', client_id: CLIENT, redirect_uri: REDIRECT,
    code_challenge: 'a'.repeat(43), code_challenge_method: 'S256',
    resource: RESOURCE, scope: 'wordpress:admin', state: 'restart-test',
  });
  const page = await originalFetch(BASE + '/authorize?' + query);
  assert.equal(page.status, 200);
  const html = await page.text();
  const tx = /name="tx" value="([^"]+)"/.exec(html)?.[1];
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  assert(tx && csrf && tx.startsWith('v1.'), 'consent state must be an authenticated sealed grant');
  assert(!tx.includes('restart-test') && !tx.includes('chatgpt.com'));

  // A new module has independent in-memory maps, as after a process restart.
  const path = './oauth.js?restart=' + randomBytes(8).toString('hex');
  const restartedModule = await import(path);
  const freshApp = express();
  restartedModule.installOAuth(freshApp);
  const freshServer: Server = await new Promise(resolve => {
    const s = freshApp.listen(0, '127.0.0.1', () => resolve(s));
  });
  try {
    const adr = freshServer.address();
    assert(adr && typeof adr !== 'string');
    const consent = await originalFetch('http://127.0.0.1:' + adr.port + '/authorize', {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://lh-mcp-bridge.onrender.com', 'sec-fetch-site': 'same-origin' },
      body: new URLSearchParams({ tx, csrf, key: process.env.MCP_AUTH_TOKEN || '' }),
    });
    assert.equal(consent.status, 302, 'consent should survive loss of original process');
    assert.equal(new URL(consent.headers.get('location') || '').searchParams.get('state'), 'restart-test');
    const replay = await originalFetch('http://127.0.0.1:' + adr.port + '/authorize', {
      method: 'POST', redirect: 'manual',
      headers: { 'content-type': 'application/x-www-form-urlencoded',
        origin: 'https://lh-mcp-bridge.onrender.com' },
      body: new URLSearchParams({ tx, csrf, key: process.env.MCP_AUTH_TOKEN || '' }),
    });
    assert.equal(replay.status, 400, 'same consent cannot be redeemed twice in same instance');
  } finally {
    await new Promise<void>((resolve, reject) => freshServer.close(err => err ? reject(err) : resolve()));
  }
});

test('tampered encrypted OAuth consent is rejected before password validation', async () => {
  const query = new URLSearchParams({
    response_type: 'code', client_id: CLIENT, redirect_uri: REDIRECT,
    code_challenge: 'a'.repeat(43), code_challenge_method: 'S256',
    resource: RESOURCE, scope: 'wordpress:admin',
  });
  const page = await originalFetch(BASE + '/authorize?' + query);
  assert.equal(page.status, 200);
  const html = await page.text();
  const tx = /name="tx" value="([^"]+)"/.exec(html)?.[1];
  const csrf = /name="csrf" value="([^"]+)"/.exec(html)?.[1];
  assert(tx && csrf && tx.startsWith('v1.'));
  const parts = tx.split('.');
  assert.equal(parts.length, 4);
  parts[2] = (parts[2][0] === 'A' ? 'B' : 'A') + parts[2].slice(1);
  const denied = await originalFetch(BASE + '/authorize', {
    method: 'POST', redirect: 'manual',
    headers: { 'content-type': 'application/x-www-form-urlencoded',
      origin: 'https://lh-mcp-bridge.onrender.com' },
    body: new URLSearchParams({ tx: parts.join('.'), csrf, key: process.env.MCP_AUTH_TOKEN || '' }),
  });
  assert.equal(denied.status, 400);
  assert.deepEqual(await denied.json(), { error: 'invalid_request' });
});
