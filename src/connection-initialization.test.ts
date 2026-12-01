import { describe, it, afterEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { OneClient } from './client.js';
import { ToolError } from './tool-error.js';

// A connections list One did not return must not be reported, for the rest of
// the process, as a user with no connections: the failure is said as such and
// the next call loads the list again.

const SECRET = 'test-one-secret-not-a-real-key';
const REPO_ROOT = fileURLToPath(new URL('..', import.meta.url));
const ROWS = [
  { key: 'k1', platform: 'gmail', connector: 'def_gmail', tags: [], active: true },
  { key: 'k2', platform: 'slack', connector: 'def_slack', tags: [], active: true },
];

interface ApiOptions {
  /** Status the nth connections load (1-based, by arrival) answers with; a load not named succeeds. */
  failures?: number[];
  rows?: typeof ROWS;
  accessMe?: unknown;
  /** Hold the nth connections load (1-based) until `release` is called. */
  holdLoad?: number;
}

interface Api {
  base: string;
  /** Query of every connections load, in order. */
  loads: URLSearchParams[];
  passthroughs: number;
  /** Resolves once the held connections load has reached the API. */
  reached: Promise<void>;
  release(): void;
  close(): void;
}

async function api(options: ApiOptions = {}): Promise<Api> {
  const failures = options.failures ?? [];
  const rows = options.rows ?? ROWS;
  let reach!: () => void;
  let release!: () => void;
  const reached = new Promise<void>((resolve) => { reach = resolve; });
  const released = new Promise<void>((resolve) => { release = resolve; });
  const state = { loads: [] as URLSearchParams[], passthroughs: 0 };

  const server = http.createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const json = (status: number, body: unknown, headers: Record<string, string> = {}) => {
      res.writeHead(status, { 'Content-Type': 'application/json', ...headers });
      res.end(JSON.stringify(body));
    };
    switch (url.pathname) {
      case '/v1/vault/connections': {
        state.loads.push(url.searchParams);
        const load = state.loads.length;
        if (load === options.holdLoad) {
          reach();
          await released;
        }
        const status = failures[load - 1];
        if (status !== undefined) return json(status, { message: `connections unavailable (${status})` });
        const keys = url.searchParams.get('key')?.split(',');
        const listed = keys ? rows.filter((c) => keys.includes(c.key)) : rows;
        return json(200, { rows: listed, total: listed.length });
      }
      case '/v1/access/me':
        return json(200, options.accessMe ?? null);
      case '/v1/connections':
        return json(200, { rows: [], total: 0 });
      case '/v1/available-actions/find':
        return json(200, [{ platform: 'gmail', intent: 'read mail', selector: 'none_fit', selected: [], alternatives: [] }]);
      case '/v1/knowledge':
        return json(200, { rows: [{ _id: 'a1', title: 'Post', method: 'POST', path: '/post', access: 'write', connectionPlatform: 'slack' }] });
      default:
        if (url.pathname.startsWith('/v1/passthrough')) {
          state.passthroughs++;
          return json(200, { ok: true }, { 'x-passthrough-ok': '1' });
        }
        return json(404, {});
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    get loads() { return state.loads; },
    get passthroughs() { return state.passthroughs; },
    reached,
    release,
    close: () => {
      release();
      server.close();
    },
  };
}

const silenced = async <T>(run: () => Promise<T>): Promise<T> => {
  const original = console.error;
  console.error = () => {};
  try {
    return await run();
  } finally {
    console.error = original;
  }
};

describe('OneClient.initialize after a failed connections load', () => {
  let one: Api | undefined;
  afterEach(() => one?.close());

  it('stays uninitialized, says why, and loads the list again on the next call', async () => {
    one = await api({ failures: [503] });
    const c = new OneClient({ secret: SECRET, baseUrl: one.base, fetchConnectors: false });
    await silenced(() => c.initialize());
    assert.equal(c.isClientInitialized(), false);
    const failure = c.connectionsLoadFailure();
    assert.ok(failure instanceof ToolError);
    assert.match(failure.message, /Could not load the user's connections: connections unavailable \(503\) \(One answered 503\)/);
    assert.ok(!failure.message.includes(SECRET));

    await c.initialize();
    assert.equal(c.isClientInitialized(), true);
    assert.equal(c.connectionsLoadFailure(), null);
    assert.deepEqual(c.getUserConnections().map((x) => x.key), ['k1', 'k2']);
    assert.equal(one.loads.length, 2);
  });

  it('says One could not be reached when nothing answered', async () => {
    const unreachable =new OneClient({ secret: SECRET, baseUrl: 'http://127.0.0.1:1', fetchConnectors: false });
    await silenced(() => unreachable.initialize());
    assert.match(unreachable.connectionsLoadFailure()?.message ?? '', /One could not be reached\. Try again\./);
  });

  it('treats a list One returned empty as loaded, and does not ask again', async () => {
    one = await api({ rows: [] });
    const c = new OneClient({ secret: SECRET, baseUrl: one.base, fetchConnectors: false });
    await c.initialize();
    await c.initialize();
    assert.equal(c.isClientInitialized(), true);
    assert.equal(c.connectionsLoadFailure(), null);
    assert.deepEqual(c.getUserConnections(), []);
    assert.equal(one.loads.length, 1);
  });

  it('loads again with the same identity and key scope', async () => {
    one = await api({ failures: [503] });
    const c = new OneClient({
      secret: SECRET,
      baseUrl: one.base,
      fetchConnectors: false,
      identity: 'user_a',
      identityType: 'user',
      connectionKeys: ['k1'],
    });
    await silenced(() => c.initialize());
    await c.initialize();
    assert.equal(one.loads.length, 2);
    for (const query of one.loads) {
      assert.equal(query.get('identity'), 'user_a');
      assert.equal(query.get('identityType'), 'user');
      assert.equal(query.get('key'), 'k1');
    }
    assert.deepEqual(c.getUserConnections().map((x) => x.key), ['k1']);
  });
});

describe('the MCP server after a failed connections load', { timeout: 60_000 }, () => {
  let one: Api | undefined;
  let client: Client | undefined;

  type Result = { isError?: boolean; content: { text: string }[]; structuredContent?: any };

  const start = async (options: ApiOptions, env: Record<string, string> = {}) => {
    one = await api(options);
    // Only this test's settings: none of the developer's own ONE_* variables.
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter((entry): entry is [string, string] => !entry[0].startsWith('ONE_') && entry[1] !== undefined)
    );
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL('../node_modules/tsx/dist/cli.mjs', import.meta.url)), 'src/index.ts'],
      cwd: REPO_ROOT,
      env: { ...inherited, ONE_SECRET: SECRET, ONE_BASE_URL: one.base, ...env },
      stderr: 'pipe',
    });
    client = new Client({ name: 'connection-initialization-test', version: '1.0.0' });
    await client.connect(transport);
    return one;
  };
  const call = (name: string, args: Record<string, unknown> = {}) =>
    client!.callTool({ name, arguments: args }) as Promise<Result>;
  const list = () => call('list_one_integrations');

  // Closed even when an assertion fails, so a failing run leaves no server behind.
  afterEach(async () => {
    await client?.close();
    one?.close();
    client = undefined;
    one = undefined;
  });

  it("answers One's reason, not zero connections, then lists them once One answers", async () => {
    const api = await start({ failures: [503] });
    const failed = await list();
    assert.equal(failed.isError, true);
    assert.equal(failed.structuredContent, undefined);
    assert.match(failed.content[0].text, /Could not load the user's connections: connections unavailable \(503\)/);

    const recovered = await list();
    assert.equal(recovered.isError, undefined);
    assert.equal(recovered.structuredContent.summary.connectedCount, 2);
    assert.equal(api.loads.length, 2);
  });

  it('answers a genuinely empty account with zero connections, from one load', async () => {
    const api = await start({ rows: [] });
    for (let i = 0; i < 3; i++) {
      const r = await list();
      assert.equal(r.isError, undefined);
      assert.equal(r.structuredContent.summary.connectedCount, 0);
    }
    assert.equal(api.loads.length, 1);
  });

  it('tries once per call through repeated failures, then recovers', async () => {
    const api = await start({ failures: [503, 401] });
    const first = await list();
    assert.equal(first.isError, true);
    assert.equal(api.loads.length, 1);
    const second = await list();
    assert.equal(second.isError, true);
    assert.match(second.content[0].text, /One answered 401/);
    assert.equal(api.loads.length, 2);
    const third = await list();
    assert.equal(third.structuredContent.summary.connectedCount, 2);
    const fourth = await list();
    assert.equal(fourth.structuredContent.summary.connectedCount, 2);
    assert.equal(api.loads.length, 3, 'a loaded list is not loaded again');
  });

  it('shares one failing load among concurrent calls, and the next call loads again', async () => {
    const api = await start({ failures: [503], holdLoad: 1 });
    const pending = [list(), list(), call('find_one_actions', { requests: [{ platform: 'gmail', intent: 'read mail' }] })];
    await api.reached;
    await new Promise((resolve) => setTimeout(resolve, 200)); // let every call reach the server
    api.release();
    const [a, b, find] = await Promise.all(pending);
    assert.equal(a.isError, true);
    assert.equal(b.isError, true);
    assert.equal(find.isError, undefined, 'an unscoped find does not need the list');
    assert.equal(api.loads.length, 1, 'concurrent calls share the one load');

    const recovered = await list();
    assert.equal(recovered.structuredContent.summary.connectedCount, 2);
    assert.equal(api.loads.length, 2);
  });

  it('shares one successful load among concurrent calls', async () => {
    const api = await start({ holdLoad: 1 });
    const pending = [list(), list(), list()];
    await api.reached;
    await new Promise((resolve) => setTimeout(resolve, 200));
    api.release();
    for (const r of await Promise.all(pending)) assert.equal(r.structuredContent.summary.connectedCount, 2);
    await list();
    assert.equal(api.loads.length, 1);
  });

  it('keeps a recovered list when a scope check that started earlier fails after it', async () => {
    // A scoped action re-reads the list to check its key while the next call
    // retries initialization: the retry's list must survive the check failing later.
    const api = await start({ failures: [503, 503, 503], holdLoad: 3 }, { ONE_CONNECTION_KEYS: 'k1' });
    assert.equal((await list()).isError, true); // load 1
    const scopeCheck = call('execute_one_action', { platform: 'gmail', actionId: 'a1', connectionKey: 'k1', data: {} }); // loads 2 and 3
    await api.reached;
    const recovered = await list(); // load 4
    assert.equal(recovered.structuredContent.summary.connectedCount, 1);
    api.release();
    const refused = await scopeCheck;
    assert.equal(refused.isError, true);
    assert.match(refused.content[0].text, /Could not confirm this connection/);
    assert.equal(api.passthroughs, 0);
    const after = await list();
    assert.equal(after.isError, undefined);
    assert.equal(after.structuredContent.summary.connectedCount, 1, 'the recovered list is not replaced by an older one');
    assert.equal(api.loads.length, 4);
  });

  it('keeps connection keys, key rules and the permission level after recovering', async () => {
    const api = await start(
      { failures: [503], accessMe: { methods: null, rules: [{ type: 'connection', connectionKey: 'k1', methods: ['GET'] }] } },
      { ONE_CONNECTION_KEYS: 'k1', ONE_PERMISSIONS: 'read', ONE_IDENTITY: 'user_a', ONE_IDENTITY_TYPE: 'user' }
    );
    const scopedFind = await call('find_one_actions', { requests: [{ platform: 'gmail', intent: 'read mail' }] });
    assert.equal(scopedFind.isError, true, 'a scoped find is refused while the list is unknown');
    assert.match(scopedFind.content[0].text, /Could not load the user's connections/);

    const recovered = await list();
    assert.deepEqual(
      recovered.structuredContent.connections.map((c: any) => [c.key, c.access.level]),
      [['k1', 'read-only']]
    );
    const slack = await call('find_one_actions', { requests: [{ platform: 'slack', intent: 'post' }] });
    assert.match(slack.content[0].text, /Platform "slack" has no allowed connections/);
    const outOfScope = await call('execute_one_action', { platform: 'slack', actionId: 'a1', connectionKey: 'k2', data: {} });
    assert.equal(outOfScope.isError, true);
    assert.match(outOfScope.content[0].text, /not one this server may use/);
    assert.equal(api.passthroughs, 0);
    for (const query of api.loads) {
      assert.equal(query.get('key'), 'k1');
      assert.equal(query.get('identity'), 'user_a');
    }
  });

  it('runs an action exactly once while the list cannot be loaded, as before', async () => {
    const api = await start({ failures: [503] });
    const result = await call('execute_one_action', { platform: 'slack', actionId: 'a1', connectionKey: 'k2', data: {} });
    assert.equal(result.isError, undefined);
    assert.equal(result.structuredContent.status, 200);
    assert.equal(api.passthroughs, 1, 'the action is sent once and never retried');
  });
});
