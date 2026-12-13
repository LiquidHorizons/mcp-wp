// src/tools/snippet-management.ts
// Manage EXISTING snippets using the Code Snippets plugin's authenticated REST API.
// This is intentionally separate from the legacy Liquid Horizons create-only bridge.
// No raw SQL and no additional executable PHP snippet are necessary.

import { createHash } from 'node:crypto';
import { siteManager } from '../config/site-manager.js';

type Args = Record<string, unknown>;
type Snippet = {
  id: number;
  name: string;
  desc?: string;
  code?: string;
  scope?: string;
  active?: boolean;
  trashed?: boolean;
  locked?: boolean;
  network?: boolean | null;
  modified?: string;
  tags?: string[];
  priority?: number;
};

function result(data: unknown) {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}
function failure(message: string) {
  return { isError: true, content: [{ type: 'text', text: message }] };
}
function idFrom(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value <= 0) {
    throw new Error('A positive numeric snippet ID is required.');
  }
  return value;
}
function stringFrom(value: unknown, label: string, maxLength = 250000): string {
  if (typeof value !== 'string' || value.length > maxLength) {
    throw new Error(label + ' must be a string of at most ' + maxLength + ' characters.');
  }
  return value;
}
function expectedHash(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9a-f]{64}$/.test(value)) {
    throw new Error('expected_code_sha256 must be the SHA-256 returned by get_wp_code_snippet.');
  }
  return value;
}
function codeHash(code: unknown): string {
  return createHash('sha256').update(typeof code === 'string' ? code : '', 'utf8').digest('hex');
}
function metadata(s: Snippet) {
  return {
    id: s.id, name: s.name, description: s.desc, scope: s.scope,
    active: s.active, trashed: s.trashed, locked: s.locked,
    network: s.network, modified: s.modified, tags: s.tags,
    priority: s.priority, code_sha256: codeHash(s.code)
  };
}
function validateEditable(snippet: Snippet) {
  if (!snippet || typeof snippet.id !== 'number' || snippet.id <= 0) {
    throw new Error('The requested snippet does not exist.');
  }
  if (snippet.network) {
    throw new Error('Network snippets are not editable through these site-scoped tools.');
  }
  if (snippet.locked) {
    throw new Error('The snippet is locked. Manage it in WordPress instead.');
  }
  if (snippet.trashed) {
    throw new Error('The snippet is in the trash. Restore it before editing.');
  }
}
function resolveSite(args: Args) {
  const siteId = args.site_id === undefined ? undefined : stringFrom(args.site_id, 'site_id', 100);
  const site = siteManager.getSite(siteId);
  const base = site.url.replace(/\/wp-json\/wp\/v2\/?$/, '').replace(/\/$/, '');
  const parsed = new URL(base);
  if (parsed.protocol !== 'https:') throw new Error('WordPress site must use HTTPS.');
  return {
    base, siteId: site.id,
    auth: 'Basic ' + Buffer.from(site.username + ':' + site.password).toString('base64')
  };
}
async function wpRequest(args: Args, method: 'GET' | 'POST' | 'DELETE', path: string, payload?: unknown) {
  const site = resolveSite(args);
  const response = await fetch(site.base + '/wp-json/code-snippets/v1/snippets' + path, {
    method,
    headers: {
      Authorization: site.auth,
      Accept: 'application/json',
      ...(payload === undefined ? {} : { 'Content-Type': 'application/json' })
    },
    ...(payload === undefined ? {} : { body: JSON.stringify(payload) }),
    signal: AbortSignal.timeout(15000)
  });
  const raw = response.status === 204 ? '' : await response.text();
  let data: any;
  try { data = raw ? JSON.parse(raw) : null; } catch { data = null; }
  if (!response.ok) {
    // Do not log request bodies, credentials or full server responses.
    const wpMessage = typeof data?.message === 'string' ? data.message.slice(0, 240) : 'WordPress rejected the request';
    throw new Error('Code Snippets API HTTP ' + response.status + ': ' + wpMessage);
  }
  return { data, status: response.status, site_id: site.siteId };
}
async function fetchSnippet(args: Args, id: number): Promise<Snippet> {
  const response = await wpRequest(args, 'GET', '/' + id);
  if (!response.data || response.data.id !== id) {
    throw new Error('Code Snippets returned an unexpected snippet ID.');
  }
  return response.data as Snippet;
}
function conflict(snippet: Snippet, hash: string) {
  if (codeHash(snippet.code) !== hash) {
    throw new Error('Snippet changed since it was read. Call get_wp_code_snippet again before making changes.');
  }
}
async function safe(action: () => Promise<unknown>) {
  try {
    return result(await action());
  } catch (error) {
    return failure(error instanceof Error ? error.message : 'Unexpected snippet management error.');
  }
}

export const snippetManagementTools = [
  {
    name: 'list_wp_code_snippets',
    description: 'READ ONLY: List existing Code Snippets plugin snippets by ID, name, activation state, and code hash. Does not return executable code. Use before editing or deleting; never guess an ID.',
    inputSchema: {
      type: 'object',
      properties: {
        site_id: { type: 'string', description: 'Optional configured WordPress site ID; defaults to staging.' },
        page: { type: 'integer', description: 'Results page; defaults to 1.' },
        per_page: { type: 'integer', description: 'Results per page, 1 to 100; defaults to 50.' },
        search: { type: 'string', description: 'Optional WordPress Code Snippets search query.' },
        status: { type: 'string', enum: ['all', 'active', 'inactive'], description: 'Activation filter, defaults to all.' }
      }
    }
  },
  {
    name: 'get_wp_code_snippet',
    description: 'READ ONLY: Retrieve an existing snippet by numeric ID including its code and SHA-256 version hash. Inspect it before a surgical update or deletion. Code may be sensitive; do not publish it.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'Existing Code Snippets plugin snippet ID.' },
        site_id: { type: 'string', description: 'Optional configured WordPress site ID.' }
      },
      required: ['id']
    }
  },
  {
    name: 'update_wp_code_snippet',
    description: 'Update an EXISTING Code Snippets plugin snippet by ID, preserving all unspecified fields and activation state. Read the snippet first and provide its expected_code_sha256 to prevent accidental overwrites. Never create a duplicate; active code changes may affect the running website.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'Exact existing Code Snippets plugin snippet ID.' },
        expected_code_sha256: { type: 'string', description: '64-character lowercase hash returned by get_wp_code_snippet. Refuse to overwrite a changed snippet.' },
        code: { type: 'string', description: 'Replacement code, ONLY when changing the code. Omit to preserve existing code.' },
        title: { type: 'string', description: 'Optional replacement snippet name. Omit to preserve.' },
        description: { type: 'string', description: 'Optional replacement snippet description. Omit to preserve.' },
        scope: { type: 'string', description: 'Optional replacement Code Snippets execution scope. Omit to preserve.' },
        site_id: { type: 'string', description: 'Optional configured WordPress site ID.' }
      },
      required: ['id', 'expected_code_sha256']
    }
  },
  {
    name: 'delete_wp_code_snippet',
    description: 'Move ONE existing Code Snippets plugin snippet into Trash (recoverable), never permanently purge it. Requires exact ID, exact name confirmation and code hash read immediately beforehand. Use only when the user explicitly requests deletion.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'Exact existing Code Snippets plugin snippet ID.' },
        confirm_name: { type: 'string', description: 'Exact case-sensitive snippet name from get_wp_code_snippet.' },
        expected_code_sha256: { type: 'string', description: 'Exact code hash from get_wp_code_snippet.' },
        site_id: { type: 'string', description: 'Optional configured WordPress site ID.' }
      },
      required: ['id', 'confirm_name', 'expected_code_sha256']
    }
  },
  {
    name: 'restore_wp_code_snippet',
    description: 'Restore ONE previously trashed Code Snippets plugin snippet. Does not automatically activate it. Use the exact ID and name; intended for undoing a previous delete_wp_code_snippet.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'integer', description: 'Exact trashed snippet ID.' },
        confirm_name: { type: 'string', description: 'Exact name of snippet in Trash.' },
        site_id: { type: 'string', description: 'Optional configured WordPress site ID.' }
      },
      required: ['id', 'confirm_name']
    }
  }
];

export const snippetManagementHandlers = {
  list_wp_code_snippets: (args: Args) => safe(async () => {
    const page = args.page === undefined ? 1 : idFrom(args.page);
    const perPage = args.per_page === undefined ? 50 : idFrom(args.per_page);
    if (perPage > 100) throw new Error('per_page must be at most 100.');
    const params = new URLSearchParams({ page: String(page), per_page: String(perPage) });
    if (args.search !== undefined) params.set('search', stringFrom(args.search, 'search', 200));
    if (args.status !== undefined) {
      if (!['all', 'active', 'inactive'].includes(String(args.status))) throw new Error('Invalid status.');
      params.set('status', String(args.status));
    }
    const response = await wpRequest(args, 'GET', '?' + params.toString());
    if (!Array.isArray(response.data)) throw new Error('Expected a list of snippets from Code Snippets API.');
    return { site_id: response.site_id, page, per_page: perPage,
      snippets: response.data.map((snippet: Snippet) => metadata(snippet)) };
  }),
  get_wp_code_snippet: (args: Args) => safe(async () => {
    const id = idFrom(args.id);
    const snippet = await fetchSnippet(args, id);
    return { site_id: resolveSite(args).siteId, ...metadata(snippet), code: snippet.code };
  }),
  update_wp_code_snippet: (args: Args) => safe(async () => {
    const id = idFrom(args.id);
    const expected = expectedHash(args.expected_code_sha256);
    const fields: Record<string, string> = {};
    if (args.code !== undefined) fields.code = stringFrom(args.code, 'code');
    if (args.title !== undefined) fields.name = stringFrom(args.title, 'title', 500);
    if (args.description !== undefined) fields.desc = stringFrom(args.description, 'description', 10000);
    if (args.scope !== undefined) fields.scope = stringFrom(args.scope, 'scope', 100);
    if (!Object.keys(fields).length) throw new Error('Specify code, title, description or scope to update.');
    if ('code' in fields && !fields.code.length) throw new Error('Refusing to replace existing code with an empty string.');
    const before = await fetchSnippet(args, id);
    validateEditable(before);
    conflict(before, expected);
    const response = await wpRequest(args, 'POST', '/' + id, fields);
    const after = await fetchSnippet(args, id);
    if (!Object.entries(fields).every(([field, value]) => (after as any)[field] === value)) {
      throw new Error('WordPress did not save all requested fields. Inspect snippet ' + id + ' before further edits.');
    }
    if (after.active !== before.active) {
      throw new Error('Snippet activation state changed unexpectedly. Inspect snippet ' + id + ' immediately.');
    }
    return { updated: true, site_id: response.site_id, before: metadata(before), after: metadata(after) };
  }),
  delete_wp_code_snippet: (args: Args) => safe(async () => {
    const id = idFrom(args.id);
    const name = stringFrom(args.confirm_name, 'confirm_name', 500);
    const expected = expectedHash(args.expected_code_sha256);
    const before = await fetchSnippet(args, id);
    validateEditable(before);
    if (before.name !== name) throw new Error('Name confirmation does not match snippet ' + id + '.');
    conflict(before, expected);
    const response = await wpRequest(args, 'DELETE', '/' + id);
    // Native Code Snippets plugin sends normal deletions to Trash, not permanent purge.
    const after = response.data as Snippet | null;
    if (!after || after.trashed !== true) {
      throw new Error('Delete response did not confirm a recoverable Trash state. Inspect snippet ' + id + '.');
    }
    return { trashed: true, recoverable: true, site_id: response.site_id,
      id, name: before.name, previous_active: before.active };
  }),
  restore_wp_code_snippet: (args: Args) => safe(async () => {
    const id = idFrom(args.id);
    const name = stringFrom(args.confirm_name, 'confirm_name', 500);
    const before = await fetchSnippet(args, id);
    if (!before.trashed || before.name !== name || before.locked || before.network) {
      throw new Error('Snippet must be trashed, unlocked, site-scoped and match confirm_name.');
    }
    const response = await wpRequest(args, 'POST', '/' + id + '/restore');
    const after = await fetchSnippet(args, id);
    if (after.trashed) throw new Error('Restore was not confirmed. Inspect snippet ' + id + '.');
    return { restored: true, site_id: response.site_id, snippet: metadata(after) };
  })
};
