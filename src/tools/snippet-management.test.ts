import { test, after } from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';

process.env.WORDPRESS_API_URL = 'https://staging.example.test';
process.env.WORDPRESS_USERNAME = 'test-admin';
process.env.WORDPRESS_PASSWORD = 'test-only-secret';
const { snippetManagementHandlers, snippetManagementTools } = await import('./snippet-management.js');

type T = { id: number; name: string; code: string; desc: string; scope: string; active: boolean; trashed: boolean; locked: boolean; network: boolean; modified: string };
const data = new Map<number, T>();
function reset() {
  data.clear();
  data.set(7, { id: 7, name: 'Trip Calendar', code: 'return "original";', desc: 'Main charter calendar',
    scope: 'global', active: true, trashed: false, locked: false, network: false, modified: '2026-12-13T00:00:00Z' });
  data.set(8, { id: 8, name: 'Protected Snippet', code: '<?php', desc: '',
    scope: 'global', active: true, trashed: false, locked: true, network: false, modified: '2026-12-13T00:00:00Z' });
}
const originalFetch = globalThis.fetch;
const calls: { method: string; path: string; body: any }[] = [];
globalThis.fetch = (async (input: RequestInfo | URL, init: RequestInit = {}) => {
  const u = new URL(String(input));
  const method = init.method || 'GET';
  const parsed = init.body ? JSON.parse(String(init.body)) : null;
  calls.push({ method, path: u.pathname + u.search, body: parsed });
  assert.equal(u.hostname, 'staging.example.test');
  assert.equal(init.headers && (init.headers as Record<string, string>).Authorization,
    'Basic ' + Buffer.from('test-admin:test-only-secret').toString('base64'));
  if (!u.pathname.startsWith('/wp-json/code-snippets/v1/snippets')) {
    throw new Error('Unexpected REST endpoint');
  }
  const rest = u.pathname.split('/').slice(5);
  const id = rest[0] ? Number(rest[0]) : null;
  const existing = id ? data.get(id) : null;
  const json = (status: number, value: any) =>
    new Response(JSON.stringify(value), { status, headers: { 'Content-Type': 'application/json' } });
  if (method === 'GET' && !id) {
    const search = u.searchParams.get('search')?.toLowerCase();
    const status = u.searchParams.get('status') || 'all';
    return json(200, [...data.values()].filter(s =>
      (!search || s.name.toLowerCase().includes(search)) &&
      (status === 'all' || (status === 'active' ? s.active : !s.active))
    ).map(s => ({ ...s })));
  }
  if (!existing) return json(404, { message: 'Snippet not found' });
  if (method === 'GET' && rest.length === 1) return json(200, { ...existing });
  if (method === 'POST' && rest[1] === 'restore') {
    existing.trashed = false;
    return new Response(null, { status: 204 });
  }
  if (method === 'POST') {
    Object.assign(existing, parsed);
    return json(200, { ...existing });
  }
  if (method === 'DELETE') {
    existing.trashed = true;
    existing.active = false;
    return json(200, { ...existing });
  }
  return json(405, { message: 'Invalid method' });
}) as typeof fetch;
after(() => { globalThis.fetch = originalFetch; });
function decoded(output: any) {
  const value = JSON.parse(output.content[0].text);
  return value;
}
function hash(code: string) { return createHash('sha256').update(code).digest('hex'); }

test('registers five well-described tools with schemas and lifecycle handlers', () => {
  const names = snippetManagementTools.map(t => t.name);
  assert.deepEqual(names, [
    'list_wp_code_snippets', 'get_wp_code_snippet', 'update_wp_code_snippet',
    'delete_wp_code_snippet', 'restore_wp_code_snippet'
  ]);
  for (const t of snippetManagementTools) {
    assert.equal(typeof (snippetManagementHandlers as any)[t.name], 'function');
    assert(t.description.length > 35);
  }
});

test('list returns IDs and code hashes but never raw executable code', async () => {
  reset(); calls.length = 0;
  const response = await snippetManagementHandlers.list_wp_code_snippets({ page: 1, per_page: 50, search: 'Trip' });
  assert.equal((response as any).isError, undefined);
  const list = decoded(response);
  assert.equal(list.site_id, 'default');
  assert.equal(list.snippets.length, 1);
  assert.equal(list.snippets[0].id, 7);
  assert.equal(list.snippets[0].code_sha256, hash('return "original";'));
  assert(!response.content[0].text.includes('return "original";'));
  assert.equal(calls[0].method, 'GET');
});

test('get supplies editable code and its version hash', async () => {
  reset();
  const response = await snippetManagementHandlers.get_wp_code_snippet({ id: 7 });
  assert.equal(decoded(response).code, 'return "original";');
  assert.equal(decoded(response).code_sha256, hash('return "original";'));
});

test('updates exact existing snippet, preserving active state and all unspecified fields', async () => {
  reset(); calls.length = 0;
  const response = await snippetManagementHandlers.update_wp_code_snippet({
    id: 7, expected_code_sha256: hash('return "original";'),
    code: 'return "updated";', description: 'A revised calendar'
  });
  assert.equal(decoded(response).updated, true);
  assert.equal(decoded(response).before.code_sha256, hash('return "original";'));
  assert.equal(decoded(response).after.code_sha256, hash('return "updated";'));
  assert.equal(data.get(7)?.active, true);
  assert.equal(data.get(7)?.name, 'Trip Calendar');
  assert.equal(data.get(7)?.desc, 'A revised calendar');
  assert.equal(calls.filter(c => c.method === 'POST').length, 1);
  assert.equal(calls.find(c => c.method === 'POST')?.body.name, undefined);
  assert.equal(calls.find(c => c.method === 'POST')?.body.active, undefined);
});

test('stale hashes and empty code prevent updates', async () => {
  reset(); calls.length = 0;
  const stale = await snippetManagementHandlers.update_wp_code_snippet({
    id: 7, expected_code_sha256: '0'.repeat(64), code: 'another version'
  });
  assert.equal((stale as any).isError, true);
  assert.match(stale.content[0].text, /changed since/);
  const empty = await snippetManagementHandlers.update_wp_code_snippet({
    id: 7, expected_code_sha256: hash('return "original";'), code: ''
  });
  assert.equal((empty as any).isError, true);
  assert.equal(calls.filter(c => c.method === 'POST').length, 0);
});

test('delete demands exact name and hash, moves to recoverable Trash', async () => {
  reset(); calls.length = 0;
  const bad = await snippetManagementHandlers.delete_wp_code_snippet({
    id: 7, confirm_name: 'Wrong Title', expected_code_sha256: hash('return "original";')
  });
  assert.equal((bad as any).isError, true);
  assert.equal(calls.filter(c => c.method === 'DELETE').length, 0);
  const good = await snippetManagementHandlers.delete_wp_code_snippet({
    id: 7, confirm_name: 'Trip Calendar', expected_code_sha256: hash('return "original";')
  });
  assert.equal(decoded(good).recoverable, true);
  assert.equal(data.get(7)?.trashed, true);
  assert.equal(calls.filter(c => c.method === 'DELETE').length, 1);
  const repeated = await snippetManagementHandlers.delete_wp_code_snippet({
    id: 7, confirm_name: 'Trip Calendar', expected_code_sha256: hash('return "original";')
  });
  assert.equal((repeated as any).isError, true);
  assert.equal(calls.filter(c => c.method === 'DELETE').length, 1);
});

test('restore retrieves one trashed snippet without reactivating', async () => {
  reset(); data.get(7)!.trashed = true; data.get(7)!.active = false;
  const result = await snippetManagementHandlers.restore_wp_code_snippet({ id: 7, confirm_name: 'Trip Calendar' });
  assert.equal(decoded(result).restored, true);
  assert.equal(data.get(7)?.trashed, false);
  assert.equal(data.get(7)?.active, false);
});

test('locked snippet remains protected; invalid IDs rejected', async () => {
  reset(); calls.length = 0;
  const locked = await snippetManagementHandlers.update_wp_code_snippet({
    id: 8, expected_code_sha256: hash('<?php'), code: 'echo "hello";'
  });
  assert.equal((locked as any).isError, true);
  const invalid = await snippetManagementHandlers.delete_wp_code_snippet({
    id: -2, confirm_name: 'No', expected_code_sha256: hash('')
  });
  assert.equal((invalid as any).isError, true);
  assert.equal(calls.filter(c => c.method !== 'GET').length, 0);
});
