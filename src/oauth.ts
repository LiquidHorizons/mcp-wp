import type { Express, Request, RequestHandler, Response } from 'express';
import { createCipheriv, createDecipheriv, createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import express from 'express';

// Private, single-owner OAuth 2.1 authorization server for Liquid Horizons.
// Supports ChatGPT Client ID Metadata Documents, authorization code + S256 PKCE.
// Never expose WordPress application credentials or the MCP_AUTH_TOKEN to the MCP client.
const ORIGIN = (process.env.MCP_PUBLIC_ORIGIN || 'https://lh-mcp-bridge.onrender.com').replace(/\/$/, '');
const ISSUER = ORIGIN;
const RESOURCE = ORIGIN + '/sse';
const SCOPE = 'wordpress:admin';
const SECRET = process.env.MCP_AUTH_TOKEN || '';
const KEY = createHmac('sha256', SECRET).update('lh-mcp-oauth-v1-access-token').digest();
const CONSENT_KEY = createHmac('sha256', SECRET).update('lh-mcp-oauth-consent-aes256gcm-v1').digest();
const COOKIE = '__Host-lh_mcp_csrf';
const MAX_AUTH = 500;
const FIVE_MIN = 5 * 60 * 1000;

type Pending = {
  clientId: string; redirectUri: string; state: string; challenge: string;
  scope: string; resource: string; csrf: string; expires: number;
};
type AuthCode = Omit<Pending, 'csrf' | 'state'> & { expires: number };
// Consent data is authenticated/encrypted in the browser's hidden form field.
// This avoids losing a pending login across Render restarts or routing changes.
const redeemedConsents = new Map<string, number>();
const codes = new Map<string, AuthCode>();
const failures = new Map<string, { count: number; expires: number }>();

function random(): string { return randomBytes(32).toString('base64url'); }
function digest(value: string): Buffer { return createHash('sha256').update(value).digest(); }
function equal(a: string, b: string): boolean {
  return timingSafeEqual(digest(a), digest(b));
}
function value(v: unknown): string { return typeof v === 'string' ? v : ''; }
function clean(): void {
  const now = Date.now();
  for (const [k, v] of redeemedConsents) if (v < now) redeemedConsents.delete(k);
  for (const [k, v] of codes) if (v.expires < now) codes.delete(k);
  for (const [k, v] of failures) if (v.expires < now) failures.delete(k);
}

function sealConsent(p: Pending): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', CONSENT_KEY, iv);
  cipher.setAAD(Buffer.from(ORIGIN + '/authorize'));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(p), 'utf8'), cipher.final()]);
  const tag = cipher.getAuthTag();
  return 'v1.' + iv.toString('base64url') + '.' +
    ciphertext.toString('base64url') + '.' + tag.toString('base64url');
}
function openConsent(tx: string): Pending | null {
  // Do not trust an unencrypted client field; reject corrupt/expired forms.
  if (!tx || tx.length > 6000) return null;
  const parts = tx.split('.');
  if (parts.length !== 4 || parts[0] !== 'v1') return null;
  try {
    const iv = Buffer.from(parts[1], 'base64url');
    const ciphertext = Buffer.from(parts[2], 'base64url');
    const tag = Buffer.from(parts[3], 'base64url');
    if (iv.length !== 12 || tag.length !== 16 || ciphertext.length < 1 || ciphertext.length > 4096) return null;
    const decipher = createDecipheriv('aes-256-gcm', CONSENT_KEY, iv);
    decipher.setAAD(Buffer.from(ORIGIN + '/authorize'));
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([decipher.update(ciphertext), decipher.final()]);
    const p: Pending = JSON.parse(plain.toString('utf8'));
    if (!p || typeof p !== 'object' || !clientUrlAllowed(p.clientId) ||
        typeof p.redirectUri !== 'string' || !p.redirectUri.startsWith('https://chatgpt.com/') ||
        typeof p.state !== 'string' || p.state.length > 2048 ||
        typeof p.challenge !== 'string' || !/^[A-Za-z0-9_-]{43,128}$/.test(p.challenge) ||
        p.scope !== SCOPE || p.resource !== RESOURCE ||
        typeof p.csrf !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(p.csrf) ||
        !Number.isSafeInteger(p.expires) || p.expires < Date.now() ||
        p.expires > Date.now() + FIVE_MIN) return null;
    return p;
  } catch { return null; }
}

function secure(res: Response): void {
  res.set({
    'Cache-Control': 'no-store',
    'Pragma': 'no-cache',
    'X-Content-Type-Options': 'nosniff',
    'X-Frame-Options': 'DENY',
    'Referrer-Policy': 'no-referrer',
    // Chromium enforces form-action across redirects. The owner posts to this
    // origin and receives an OAuth 302 to the *validated* ChatGPT callback.
    // Allow that exact destination host; keep every other destination blocked.
    'Content-Security-Policy': "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://chatgpt.com; style-src 'unsafe-inline'",
  });
}
function escapeHtml(s: string): string {
  return s.replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c] || c));
}
function oauthError(res: Response, status: number, error: string): void {
  secure(res);
  res.status(status).json({ error });
}
function clientUrlAllowed(clientId: string): boolean {
  try {
    const u = new URL(clientId);
    return u.protocol === 'https:' && u.hostname === 'chatgpt.com' &&
      !u.username && !u.password && !u.port && !u.search && !u.hash &&
      (/^\/oauth\/[A-Za-z0-9_-]{8,160}\/client\.json$/.test(u.pathname) ||
       u.pathname === '/oauth/client.json');
  } catch { return false; }
}
async function validateClient(clientId: string, redirectUri: string): Promise<boolean> {
  // Fixed HTTPS host/path allowlist avoids arbitrary URL fetch and SSRF.
  if (!clientUrlAllowed(clientId) || !redirectUri.startsWith('https://chatgpt.com/')) return false;
  try {
    const response = await fetch(clientId, {
      redirect: 'error', headers: { Accept: 'application/json' }, signal: AbortSignal.timeout(4000),
    });
    if (!response.ok || Number(response.headers.get('content-length') || '0') > 32768) return false;
    const body = await response.text();
    if (body.length > 32768) return false;
    const m = JSON.parse(body);
    const methods = m.token_endpoint_auth_methods_supported;
    return m.client_id === clientId && typeof m.client_name === 'string' &&
      Array.isArray(m.redirect_uris) && m.redirect_uris.includes(redirectUri) &&
      (Array.isArray(methods) ? methods.includes('none') : m.token_endpoint_auth_method === 'none');
  } catch { return false; }
}
function authPage(tx: string, csrf: string, error = ''): string {
  const message = error ? '<p role="alert" style="color:#b42318">' + escapeHtml(error) + '</p>' : '';
  return `<!doctype html><html lang="en"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>Liquid Horizons authorization</title></head>
<body style="font:16px system-ui,sans-serif;background:#eef5f6;color:#153139;display:grid;place-items:center;min-height:90vh">
<main style="width:min(92vw,440px);background:white;border-radius:16px;padding:32px;box-shadow:0 8px 35px #15313924">
<h1 style="font-size:24px">Connect Liquid Horizons</h1>
<p>Authorize ChatGPT to manage your WordPress site through the private MCP bridge. Only the Liquid Horizons administrator should approve this connection.</p>
${message}
<form action="/authorize" method="post">
<input type="hidden" name="tx" value="${escapeHtml(tx)}"><input type="hidden" name="csrf" value="${escapeHtml(csrf)}">
<label for="key">MCP authorization key</label>
<input id="key" name="key" type="password" required autocomplete="off" style="display:block;box-sizing:border-box;width:100%;padding:12px;margin:10px 0 20px;border:1px solid #b4c3c6;border-radius:6px">
<button type="submit" style="width:100%;padding:13px;background:#166078;color:white;border:0;border-radius:6px;font-weight:bold;cursor:pointer">Authorize WordPress access</button>
</form>
<p style="font-size:13px">Use the MCP_AUTH_TOKEN value configured on Render. Your key is never sent to ChatGPT.</p>
</main></body></html>`;
}
function sign(payload: Record<string, unknown>): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const input = header + '.' + body;
  const signature = createHmac('sha256', KEY).update(input).digest('base64url');
  return input + '.' + signature;
}
function verify(token: string): boolean {
  const parts = token.split('.');
  if (parts.length !== 3 || parts.some(p => p.length > 4096 || !/^[A-Za-z0-9_-]+$/.test(p))) return false;
  const input = parts[0] + '.' + parts[1];
  const expected = createHmac('sha256', KEY).update(input).digest('base64url');
  if (!equal(expected, parts[2])) return false;
  try {
    const header = JSON.parse(Buffer.from(parts[0], 'base64url').toString('utf8'));
    const claims = JSON.parse(Buffer.from(parts[1], 'base64url').toString('utf8'));
    const now = Math.floor(Date.now() / 1000);
    return header.alg === 'HS256' && header.typ === 'JWT' &&
      claims.iss === ISSUER && claims.aud === RESOURCE &&
      claims.sub === 'liquid-horizons-admin' && clientUrlAllowed(claims.client_id) &&
      claims.scope === SCOPE && typeof claims.iat === 'number' &&
      claims.iat <= now + 30 && typeof claims.exp === 'number' &&
      claims.exp > now && claims.exp - claims.iat <= 12 * 60 * 60;
  } catch { return false; }
}
export function installOAuth(app: Express): RequestHandler {
  if (SECRET.length < 32) throw new Error('MCP_AUTH_TOKEN must be at least 32 characters');
  const originUrl = new URL(ORIGIN);
  if (originUrl.protocol !== 'https:' || originUrl.pathname !== '/' || originUrl.search || originUrl.hash) {
    throw new Error('MCP_PUBLIC_ORIGIN must be an HTTPS origin without a path');
  }

  // RFC 9728: both root and resource-path metadata, published without credentials.
  app.get(['/.well-known/oauth-protected-resource', '/.well-known/oauth-protected-resource/sse'], (_req, res) => {
    secure(res);
    res.json({ resource: RESOURCE, authorization_servers: [ISSUER], scopes_supported: [SCOPE],
      bearer_methods_supported: ['header'] });
  });
  // RFC 8414 authorization server discovery and OAuth issuer identification.
  app.get('/.well-known/oauth-authorization-server', (_req, res) => {
    secure(res);
    res.json({
      issuer: ISSUER, authorization_endpoint: ORIGIN + '/authorize',
      token_endpoint: ORIGIN + '/token', response_types_supported: ['code'],
      grant_types_supported: ['authorization_code'], token_endpoint_auth_methods_supported: ['none'],
      code_challenge_methods_supported: ['S256'], scopes_supported: [SCOPE],
      client_id_metadata_document_supported: true, authorization_response_iss_parameter_supported: true,
    });
  });

  app.get('/authorize', async (req, res) => {
    secure(res);
    clean();
    const clientId = value(req.query.client_id), redirectUri = value(req.query.redirect_uri);
    const state = value(req.query.state), challenge = value(req.query.code_challenge);
    const scope = value(req.query.scope) || SCOPE;
    const resource = value(req.query.resource) || RESOURCE;
    // Log only a fixed diagnostic category; never log OAuth URL parameters,
    // client identifiers, redirect values, codes, cookies, or authorization keys.
    const reject = (reason: string): void => {
      console.warn('OAuth authorization request denied:', reason);
      oauthError(res, 400, 'invalid_request');
    };
    if (value(req.query.response_type) !== 'code') { reject('response_type'); return; }
    if (value(req.query.code_challenge_method) !== 'S256' ||
        !/^[A-Za-z0-9_-]{43,128}$/.test(challenge)) { reject('pkce'); return; }
    if (state.length > 2048) { reject('state_length'); return; }
    if (scope !== SCOPE) { reject('scope'); return; }
    if (resource !== RESOURCE) { reject('resource'); return; }
    if (!clientUrlAllowed(clientId)) { reject('client_id'); return; }
    if (!await validateClient(clientId, redirectUri)) { reject('client_metadata_or_redirect'); return; }
    if (codes.size >= MAX_AUTH) { oauthError(res, 429, 'slow_down'); return; }
    const csrf = random();
    const tx = sealConsent({ clientId, redirectUri, state, challenge, scope, resource,
      csrf, expires: Date.now() + FIVE_MIN });
    res.cookie(COOKIE, csrf, { httpOnly: true, secure: true, sameSite: 'lax', path: '/', maxAge: FIVE_MIN });
    res.type('html').send(authPage(tx, csrf));
  });

  app.post('/authorize', express.urlencoded({ extended: false, limit: '8kb' }), (req, res) => {
    secure(res);
    clean();
    const tx = value(req.body?.tx), csrf = value(req.body?.csrf);
    const p = openConsent(tx);
    const consentId = createHash('sha256').update(tx).digest('base64url');
    if (!p || !csrf || !equal(csrf, p.csrf) || redeemedConsents.has(consentId)) {
      const reason = !p ? 'consent_invalid_or_expired' :
        redeemedConsents.has(consentId) ? 'consent_replayed' : 'consent_csrf';
      console.warn('OAuth authorization request denied:', reason);
      oauthError(res, 400, 'invalid_request'); return;
    }
    // Embedded OAuth browsers can present the consent page with an opaque
    // Origin ("null") or ChatGPT origin and cross-site Fetch Metadata, even though
    // the form is served by this bridge. The unpredictable, server-held one-time
    // transaction AND matching 256-bit CSRF nonce are required before the owner
    // key can be verified; the owner's key is never sent to ChatGPT.
    // Keep denying unexpected named origins. Do not rely on optional cookies or
    // fetch metadata as mandatory proof for these known embedded contexts.
    const browserOrigin = req.get('origin');
    const fetchSite = req.get('sec-fetch-site');
    const cookies = req.get('cookie') || '';
    const csrfCookie = cookies.split(';').map(s => s.trim()).find(s => s.startsWith(COOKIE + '='));
    const cookieValue = csrfCookie ? csrfCookie.substring(COOKIE.length + 1) : '';
    const cookieMatches = !!cookieValue && equal(cookieValue, csrf);
    let refererMatches = false;
    const referer = req.get('referer');
    if (referer) {
      try {
        const u = new URL(referer);
        refererMatches = u.origin === ORIGIN && u.pathname === '/authorize';
      } catch { /* invalid referrer cannot establish same-origin context */ }
    }
    const embeddedOrigin = browserOrigin === 'null' || browserOrigin === 'https://chatgpt.com';
    const trustedOrigin = browserOrigin === ORIGIN || embeddedOrigin;
    const explicitlyUntrusted = !!browserOrigin && !trustedOrigin;
    const verifiedContext = trustedOrigin || refererMatches || cookieMatches;
    // Modern embedded OAuth browser views may report sec-fetch-site=cross-site
    // for the consent submission. It is not a substitute for our one-time nonce,
    // so retain it only as safe diagnostic context, never a hard failure.
    if (explicitlyUntrusted || !verifiedContext) {
      const reason = explicitlyUntrusted ? 'unexpected_origin' : 'missing_browser_context';
      console.warn('OAuth consent denied:', reason,
        'fetchSiteKind=' + (fetchSite === 'cross-site' ? 'cross-site' :
          fetchSite === 'same-origin' ? 'same-origin' : 'other'));
      oauthError(res, 403, 'access_denied'); return;
    }
    const ip = req.ip || 'unknown';
    const f = failures.get(ip);
    if (f && f.count >= 8 && f.expires > Date.now()) { oauthError(res, 429, 'slow_down'); return; }
    const supplied = value(req.body?.key);
    if (supplied.length > 512 || !equal(supplied, SECRET)) {
      failures.set(ip, { count: (f?.count || 0) + 1, expires: Date.now() + 15 * 60 * 1000 });
      res.status(401).type('html').send(authPage(tx, csrf, 'Authorization key not accepted.'));
      return;
    }
    failures.delete(ip);
    redeemedConsents.set(consentId, p.expires);
    const code = random();
    codes.set(code, { clientId: p.clientId, redirectUri: p.redirectUri, challenge: p.challenge,
      scope: p.scope, resource: p.resource, expires: Date.now() + FIVE_MIN });
    res.clearCookie(COOKIE, { httpOnly: true, secure: true, sameSite: 'lax', path: '/' });
    const url = new URL(p.redirectUri);
    url.searchParams.set('code', code);
    if (p.state) url.searchParams.set('state', p.state);
    url.searchParams.set('iss', ISSUER);
    // Do not log codes, authorization keys, transaction IDs or redirect URL.
    console.info('OAuth consent approved; redirecting to registered ChatGPT callback');
    res.redirect(302, url.toString());
  });

  app.post('/token', express.urlencoded({ extended: false, limit: '8kb' }), (req, res) => {
    secure(res);
    clean();
    if (value(req.body?.grant_type) !== 'authorization_code') { oauthError(res, 400, 'unsupported_grant_type'); return; }
    const code = value(req.body?.code), clientId = value(req.body?.client_id);
    const redirectUri = value(req.body?.redirect_uri), verifier = value(req.body?.code_verifier);
    const resource = value(req.body?.resource) || RESOURCE;
    const entry = codes.get(code);
    // Consume codes on first exchange attempt: wrong PKCE/verifier can't be retried.
    if (entry) codes.delete(code);
    if (!entry || !clientUrlAllowed(clientId) || entry.clientId !== clientId ||
        entry.redirectUri !== redirectUri || entry.resource !== resource ||
        !/^[A-Za-z0-9._~-]{43,128}$/.test(verifier) ||
        !equal(createHash('sha256').update(verifier).digest('base64url'), entry.challenge)) {
      oauthError(res, 400, 'invalid_grant'); return;
    }
    const now = Math.floor(Date.now() / 1000), expiresIn = 60 * 60 * 8;
    const access_token = sign({ iss: ISSUER, aud: RESOURCE, sub: 'liquid-horizons-admin',
      client_id: clientId, scope: entry.scope, iat: now, exp: now + expiresIn, jti: random() });
    res.json({ access_token, token_type: 'Bearer', expires_in: expiresIn, scope: entry.scope });
  });

  return (req, res, next) => {
    const auth = req.get('authorization') || '';
    const match = /^Bearer ([^\s]+)$/i.exec(auth);
    if (!match || !verify(match[1])) {
      secure(res);
      res.set('WWW-Authenticate', 'Bearer resource_metadata="' + ORIGIN +
        '/.well-known/oauth-protected-resource/sse", scope="' + SCOPE + '"');
      res.status(401).json({ error: 'invalid_token' }); return;
    }
    next();
  };
}
