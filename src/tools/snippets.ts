// src/tools/snippets.ts
import { createHash } from 'node:crypto';

export const snippetTools: any[] = [
  {
    name: "add_wp_code_snippet",
    description: "Creates and auto-activates a new PHP, CSS, or JS code snippet in WordPress via the Code Snippets bridge.",
    inputSchema: {
      type: "object",
      properties: {
        title: { 
          type: "string", 
          description: "The descriptive title for the snippet (e.g., 'Mobile Layout Fixes')" 
        },
        code: { 
          type: "string", 
          description: "The raw PHP, CSS, or JS code to execute." 
        },
        description: { 
          type: "string", 
          description: "An optional description explaining what this snippet does." 
        },
        scope: { 
          type: "string", 
          enum: ["global", "frontend", "admin"], 
          description: "Where the snippet should run. Defaults to global." 
        }
      },
      required: ["title", "code"]
    }
  }
];

export const snippetHandlers: Record<string, (args: any) => Promise<any>> = {
  add_wp_code_snippet: async (argumentsJson: any) => {
    const { title, code, description, scope } = argumentsJson;

    const wpApiUrl = process.env.WORDPRESS_API_URL;
    const username = process.env.WORDPRESS_USERNAME;
    const appPassword = process.env.WORDPRESS_APPLICATION_PASSWORD || process.env.WORDPRESS_PASSWORD;

    if (!wpApiUrl || !username || !appPassword) {
      return {
        content: [{ type: "text", text: "Missing WordPress credentials in server environment variables." }],
        isError: true
      };
    }

    const baseUrl = wpApiUrl.replace(/\/wp-json\/?$/, "").replace(/\/$/, "");
    try {
      const response = await fetch(`${baseUrl}/wp-json/liquid-horizons/v1/snippets`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Authorization': `Basic ${Buffer.from(`${username}:${appPassword}`).toString('base64')}`
        },
        body: JSON.stringify({ title, code, description, scope })
      });

      if (!response.ok) {
        const errorData = await response.json().catch(() => ({ message: response.statusText }));
        return {
          content: [{ type: "text", text: `Failed to create snippet: ${errorData.message}` }],
          isError: true
        };
      }

      const data = await response.json();
      return {
        content: [{ type: "text", text: `Success! Snippet "${title}" created and auto-activated with ID: ${data.snippet_id}` }]
      };
    } catch (error) {
      return {
        content: [{ type: "text", text: `Error connecting to WordPress API: ${(error as Error).message}` }],
        isError: true
      };
    }
  }
};

/**
 * Code Snippets v4.2 native REST API. Unlike the custom create bridge, this
 * targets existing snippets by ID; no additional WordPress PHP route is needed.
 * Staging is the only site currently configured on the secure MCP bridge.
 */
type SnippetRecord = {
  id: number;
  name: string;
  desc?: string;
  code: string;
  scope: string;
  active: boolean;
  trashed?: boolean;
  locked?: boolean;
  modified?: string;
};

function snippetHash(code: string): string {
  return createHash('sha256').update(code, 'utf8').digest('hex');
}

function snippetId(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1) {
    throw new Error('A valid positive integer snippet_id is required.');
  }
  return value as number;
}

function checkHash(hash: unknown): string {
  if (typeof hash !== 'string' || !/^[a-f0-9]{64}$/.test(hash)) {
    throw new Error('expected_code_sha256 must be the 64-character hash from get/list_wp_code_snippets.');
  }
  return hash;
}

function checkArgs(value: any): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error('Tool arguments must be an object.');
  }
  return value;
}

async function callSnippetApi(method: 'GET' | 'POST', path: string, data?: Record<string, unknown>, overrideMethod?: 'DELETE'): Promise<any> {
  const wpApiUrl = process.env.WORDPRESS_API_URL;
  const username = process.env.WORDPRESS_USERNAME;
  const password = process.env.WORDPRESS_APPLICATION_PASSWORD || process.env.WORDPRESS_PASSWORD;
  if (!wpApiUrl || !username || !password) throw new Error('WordPress credentials are not configured.');
  const origin = wpApiUrl.replace(/\/wp-json(?:\/.*)?\/?$/, '').replace(/\/$/, '');
  const siteUrl = new URL(origin);
  if (siteUrl.protocol !== 'https:' || siteUrl.username || siteUrl.password || siteUrl.search || siteUrl.hash) {
    throw new Error('WORDPRESS_API_URL must identify a secure WordPress site.');
  }
  const headers: Record<string, string> = {
    'Content-Type': 'application/json',
    Authorization: 'Basic ' + Buffer.from(username + ':' + password).toString('base64'),
  };
  if (overrideMethod) headers['X-HTTP-Method-Override'] = overrideMethod;
  const url = origin + '/wp-json/code-snippets/v1/snippets' + path;
  const response = await fetch(url, {
    method,
    headers,
    ...(data === undefined ? {} : { body: JSON.stringify(data) }),
    cache: 'no-store',
    signal: AbortSignal.timeout(15000),
  });
  const payload = response.status === 204 ? null : await response.json().catch(() => null);
  if (!response.ok) {
    const status = response.status;
    const message = typeof payload?.message === 'string' ? payload.message.slice(0, 250) : response.statusText;
    throw new Error('Code Snippets REST API returned HTTP ' + status + ': ' + message);
  }
  return payload;
}

function asRecord(data: unknown): SnippetRecord {
  if (!data || typeof data !== 'object' || !Number.isSafeInteger((data as any).id) ||
      typeof (data as any).code !== 'string') {
    throw new Error('Code Snippets API did not return a valid snippet record.');
  }
  return data as SnippetRecord;
}

async function loadSnippet(id: number): Promise<SnippetRecord> {
  return asRecord(await callSnippetApi('GET', '/' + id));
}

function summary(s: SnippetRecord): Record<string, unknown> {
  return {
    snippet_id: s.id,
    title: s.name,
    description: s.desc || '',
    scope: s.scope,
    active: !!s.active,
    trashed: !!s.trashed,
    locked: !!s.locked,
    modified: s.modified || null,
    code_sha256: snippetHash(s.code),
  };
}

function result(data: unknown): { content: { type: string; text: string }[] } {
  return { content: [{ type: 'text', text: JSON.stringify(data, null, 2) }] };
}

async function handle<T>(action: () => Promise<T>): Promise<any> {
  try { return result(await action()); }
  catch (error) {
    return { isError: true, content: [{ type: 'text',
      text: error instanceof Error ? error.message : 'Unexpected Code Snippets API failure.' }] };
  }
}

const scopes = [
  'global', 'admin', 'front-end', 'single-use',
  'content', 'head-content', 'body-content', 'footer-content',
  'admin-css', 'site-css', 'site-head-js', 'site-footer-js', 'condition',
];

snippetTools.push(
  {
    name: 'list_wp_code_snippets',
    description: 'Read existing Code Snippets with IDs, titles, activation status, and SHA-256 code hashes. Never includes the full code; use get_wp_code_snippet for that. Does not change WordPress.',
    inputSchema: {
      type: 'object',
      properties: {
        page: { type: 'integer', description: 'Page number, starting at 1 (default 1).' },
        per_page: { type: 'integer', description: 'Number per page, 1-100 (default 50).' },
        status: { type: 'string', enum: ['all', 'active', 'inactive'], description: 'Optional activation filter (default all).' },
      },
    },
  },
  {
    name: 'get_wp_code_snippet',
    description: 'Read one Code Snippets entry by ID, including its full code, status and code_sha256. Does not modify WordPress. Always inspect before updating or deleting.',
    inputSchema: {
      type: 'object',
      properties: { snippet_id: { type: 'integer', description: 'Exact ID of an existing snippet.' } },
      required: ['snippet_id'],
    },
  },
  {
    name: 'update_wp_code_snippet',
    description: 'Surgically update an EXISTING Code Snippets entry in place by ID, preserving active status and unspecified fields. Requires the current code_sha256 from a recent get/list to guard against stale edits. Supply only fields to change; no new snippet is created. Changes to active PHP can immediately affect the website.',
    inputSchema: {
      type: 'object',
      properties: {
        snippet_id: { type: 'integer', description: 'Exact existing snippet ID.' },
        expected_code_sha256: { type: 'string', description: 'Current SHA-256 code hash obtained by first reading this snippet.' },
        code: { type: 'string', description: 'Complete replacement snippet code, if changing code (not a patch).' },
        title: { type: 'string', description: 'Optional replacement title.' },
        description: { type: 'string', description: 'Optional replacement description.' },
        scope: { type: 'string', enum: scopes, description: 'Optional execution scope. Leave absent to preserve current scope.' },
      },
      required: ['snippet_id', 'expected_code_sha256'],
    },
  },
  {
    name: 'delete_wp_code_snippet',
    description: 'MOVE an existing Code Snippets entry to Trash by ID (reversible) after verifying the current code SHA-256. Never permanently deletes a previously trashed snippet. Affects running site code when active; obtain user approval for each actual deletion.',
    inputSchema: {
      type: 'object',
      properties: {
        snippet_id: { type: 'integer', description: 'Exact existing snippet ID.' },
        expected_code_sha256: { type: 'string', description: 'Current SHA-256 hash from a recent read.' },
      },
      required: ['snippet_id', 'expected_code_sha256'],
    },
  },
  {
    name: 'restore_wp_code_snippet',
    description: 'Restore a previously trashed Code Snippets entry by ID. Requires the current code SHA-256 and does not activate it.',
    inputSchema: {
      type: 'object',
      properties: {
        snippet_id: { type: 'integer', description: 'Exact trashed snippet ID.' },
        expected_code_sha256: { type: 'string', description: 'Current SHA-256 hash from a recent read.' },
      },
      required: ['snippet_id', 'expected_code_sha256'],
    },
  },
);

function ensureCurrent(s: SnippetRecord, expected: string): void {
  if (snippetHash(s.code) !== expected) {
    throw new Error('Snippet has changed since it was read. Fetch it again before editing or deleting.');
  }
  if (s.locked) throw new Error('Snippet is locked and cannot be changed through this tool.');
}

Object.assign(snippetHandlers, {
  list_wp_code_snippets: (raw: any) => handle(async () => {
    const a = checkArgs(raw || {});
    const page = a.page === undefined ? 1 : a.page;
    const perPage = a.per_page === undefined ? 50 : a.per_page;
    const status = a.status === undefined ? 'all' : a.status;
    if (typeof page !== 'number' || !Number.isSafeInteger(page) || page < 1 ||
        typeof perPage !== 'number' || !Number.isSafeInteger(perPage) || perPage < 1 || perPage > 100 ||
        !['all', 'active', 'inactive'].includes(String(status))) {
      throw new Error('Invalid page, per_page or status filter.');
    }
    const query = new URLSearchParams({ page: String(page), per_page: String(perPage), status: String(status) });
    const items = await callSnippetApi('GET', '?' + query.toString());
    if (!Array.isArray(items)) throw new Error('Code Snippets API did not return a snippet list.');
    return { page, per_page: perPage, returned: items.length, snippets: items.map(item => summary(asRecord(item))) };
  }),

  get_wp_code_snippet: (raw: any) => handle(async () => {
    const a = checkArgs(raw);
    const s = await loadSnippet(snippetId(a.snippet_id));
    return { ...summary(s), code: s.code };
  }),

  update_wp_code_snippet: (raw: any) => handle(async () => {
    const a = checkArgs(raw);
    const id = snippetId(a.snippet_id);
    const expected = checkHash(a.expected_code_sha256);
    const fields: Record<string, unknown> = {};
    if (a.code !== undefined) {
      if (typeof a.code !== 'string' || !a.code.trim()) throw new Error('Replacement code must be a nonempty string.');
      fields.code = a.code;
    }
    if (a.title !== undefined) {
      if (typeof a.title !== 'string' || !a.title.trim()) throw new Error('Title cannot be empty.');
      fields.name = a.title;
    }
    if (a.description !== undefined) {
      if (typeof a.description !== 'string') throw new Error('Description must be a string.');
      fields.desc = a.description;
    }
    if (a.scope !== undefined) {
      if (typeof a.scope !== 'string' || !scopes.includes(a.scope)) throw new Error('Unsupported Code Snippets scope.');
      fields.scope = a.scope;
    }
    if (Object.keys(fields).length === 0) throw new Error('No changes supplied. Specify code, title, description, or scope.');
    const before = await loadSnippet(id);
    ensureCurrent(before, expected);
    if (before.trashed) throw new Error('Cannot edit a trashed snippet; restore it first.');
    // Code Snippets REST update supports POST on its EDITABLE item route.
    // Only send explicitly requested fields, preserving activation/scope/etc.
    const after = asRecord(await callSnippetApi('POST', '/' + id, fields));
    if (after.id !== id) throw new Error('WordPress returned a different snippet ID after update.');
    return { success: true, updated: summary(after), previous_code_sha256: expected };
  }),

  delete_wp_code_snippet: (raw: any) => handle(async () => {
    const a = checkArgs(raw);
    const id = snippetId(a.snippet_id);
    const expected = checkHash(a.expected_code_sha256);
    const before = await loadSnippet(id);
    ensureCurrent(before, expected);
    if (before.trashed) throw new Error('This snippet is already in Trash. Refusing permanent deletion.');
    // WordPress REST supports POST + X-HTTP-Method-Override for hosts that
    // block DELETE; Code Snippets treats the FIRST delete as Trash (recoverable).
    const deleted = await callSnippetApi('POST', '/' + id, undefined, 'DELETE');
    if (deleted && deleted.trashed !== true) {
      throw new Error('WordPress did not confirm the snippet was moved to Trash. Check the current state.');
    }
    return { success: true, action: 'moved_to_trash', snippet_id: id, restore_available: true };
  }),

  restore_wp_code_snippet: (raw: any) => handle(async () => {
    const a = checkArgs(raw);
    const id = snippetId(a.snippet_id);
    const expected = checkHash(a.expected_code_sha256);
    const before = await loadSnippet(id);
    ensureCurrent(before, expected);
    if (!before.trashed) throw new Error('This snippet is not in Trash.');
    await callSnippetApi('POST', '/' + id + '/restore');
    return { success: true, action: 'restored', snippet_id: id, activated: false };
  }),
});
