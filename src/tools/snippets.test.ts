import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

process.env.WORDPRESS_API_URL = 'https://wordpress.example.test/';
process.env.WORDPRESS_USERNAME = 'test-admin';
process.env.WORDPRESS_APPLICATION_PASSWORD = 'test-only-application-password';

const originalFetch = globalThis.fetch;
const { snippetTools, snippetHandlers } = await import('./snippets.js');
after(() => { globalThis.fetch = originalFetch; });

const CODE = 'add_action("init", function() { return true; });';
const HASH = createHash('sha256').update(CODE).digest('hex');
const updatedCode = 'add_action("init", function() { return false; });';
const updatedHash = createHash('sha256').update(updatedCode).digest('hex');

const record = {
  id: 17, name: 'Charter calendar', desc: 'Updates charter calendar',
  code: CODE, scope: 'global', active: true, trashed: false, locked: false,
  modified: '2026-12-13T17:00:00Z',
};

function apiReply(data: any, status = 200): Response {
  return status === 204
    ? new Response(null, { status })
    : new Response(JSON.stringify(data), { status, headers: { 'content-type': 'application/json' } });
}
function setFetch(callback: (url: URL, init: RequestInit) => Response | Promise<Response>): void {
  globalThis.fetch = (async (url: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const u = new URL(String(url));
    assert.equal(u.origin, 'https://wordpress.example.test');
    assert.match(u.pathname, /^\/wp-json\/code-snippets\/v1\/snippets/);
    assert.equal(init?.headers && (init.headers as Record<string, string>).Authorization?.startsWith('Basic '), true);
    return callback(u, init || {});
  }) as typeof fetch;
}
function parsed(r: any): any {
  return JSON.parse(r.content[0].text);
}

test('register read/edit/soft-delete/restore tools alongside original create', () => {
  const names = snippetTools.map((x: any) => x.name);
  assert.deepEqual(new Set(names), new Set([
    'add_wp_code_snippet', 'list_wp_code_snippets', 'get_wp_code_snippet',
    'update_wp_code_snippet', 'delete_wp_code_snippet', 'restore_wp_code_snippet',
  ]));
});

test('list returns IDs and code hashes, never code itself', async () => {
  setFetch((url, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(url.searchParams.get('page'), '1');
    assert.equal(url.searchParams.get('status'), 'all');
    return apiReply([record]);
  });
  const result = await snippetHandlers.list_wp_code_snippets({});
  assert.notEqual(result.isError, true);
  assert.equal(parsed(result).snippets[0].snippet_id, 17);
  assert.equal(parsed(result).snippets[0].code_sha256, HASH);
  assert(!JSON.stringify(result).includes(CODE));
});

test('get retrieves exact code before updating', async () => {
  setFetch((url, init) => {
    assert.equal(init.method, 'GET');
    assert.equal(url.pathname.endsWith('/17'), true);
    return apiReply(record);
  });
  const result = await snippetHandlers.get_wp_code_snippet({ snippet_id: 17 });
  assert.equal(parsed(result).code, CODE);
  assert.equal(parsed(result).code_sha256, HASH);
});

test('update changes only named fields and preserves active status', async () => {
  let writes = 0;
  setFetch((url, init) => {
    if (init.method === 'GET') return apiReply(record);
    writes++;
    assert.equal(url.pathname.endsWith('/17'), true);
    assert.equal(init.method, 'POST');
    const payload = JSON.parse(String(init.body));
    assert.deepEqual(payload, { code: updatedCode, name: 'Updated charter calendar' });
    assert.equal('active' in payload, false);
    return apiReply({ ...record, code: updatedCode, name: 'Updated charter calendar' });
  });
  const response = await snippetHandlers.update_wp_code_snippet({
    snippet_id: 17, expected_code_sha256: HASH,
    code: updatedCode, title: 'Updated charter calendar',
  });
  assert.notEqual(response.isError, true);
  assert.equal(writes, 1);
  assert.equal(parsed(response).updated.active, true);
  assert.equal(parsed(response).updated.code_sha256, updatedHash);
});

test('stale code hash rejects edits without issuing a write', async () => {
  let writes = 0;
  setFetch((_url, init) => {
    if (init.method === 'GET') return apiReply(record);
    writes++;
    return apiReply({ id: 17 });
  });
  const response = await snippetHandlers.update_wp_code_snippet({
    snippet_id: 17, expected_code_sha256: 'a'.repeat(64), code: updatedCode,
  });
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /changed since/);
  assert.equal(writes, 0);
});

test('delete sends recoverable trash request using WordPress method override', async () => {
  let writes = 0;
  setFetch((_url, init) => {
    if (init.method === 'GET') return apiReply(record);
    writes++;
    assert.equal(init.method, 'POST');
    assert.equal((init.headers as Record<string, string>)['X-HTTP-Method-Override'], 'DELETE');
    return apiReply({ ...record, trashed: true, active: false });
  });
  const response = await snippetHandlers.delete_wp_code_snippet({
    snippet_id: 17, expected_code_sha256: HASH,
  });
  assert.notEqual(response.isError, true);
  assert.equal(writes, 1);
  assert.equal(parsed(response).action, 'moved_to_trash');
});

test('delete refuses a second request for an already trashed snippet', async () => {
  let writes = 0;
  setFetch((_url, init) => {
    if (init.method === 'GET') return apiReply({ ...record, trashed: true });
    writes++;
    return apiReply({ ...record });
  });
  const response = await snippetHandlers.delete_wp_code_snippet({
    snippet_id: 17, expected_code_sha256: HASH,
  });
  assert.equal(response.isError, true);
  assert.match(response.content[0].text, /Refusing permanent deletion/);
  assert.equal(writes, 0);
});

test('restore targets only the restore route and does not auto-activate', async () => {
  let writes = 0;
  setFetch((url, init) => {
    if (init.method === 'GET') return apiReply({ ...record, trashed: true, active: false });
    writes++;
    assert.equal(init.method, 'POST');
    assert.equal(url.pathname.endsWith('/17/restore'), true);
    assert.equal(init.body, undefined);
    return apiReply(null, 204);
  });
  const response = await snippetHandlers.restore_wp_code_snippet({
    snippet_id: 17, expected_code_sha256: HASH,
  });
  assert.notEqual(response.isError, true);
  assert.equal(writes, 1);
  assert.equal(parsed(response).activated, false);
});
