import { describe, it, before, after, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { getEventListeners } from 'node:events';
import type { AddressInfo } from 'node:net';
import { fileURLToPath } from 'node:url';
import { spawn } from 'node:child_process';
import axios, { AxiosError } from 'axios';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

import { OneClient } from './client.js';
import { fetchPaginatedData, LIST_TIMEOUT_MS } from './helpers.js';
import type { ActionDetails, ExecuteOneActionArgs } from './types.js';

// Every tool waits on the first connections load, so a list read that never
// finishes, whether it never answers or stops partway through its body, must
// fail and close its request rather than hold every tool for good. Requests
// that run actions are not given this deadline.

const SECRET = 'test-one-secret-not-a-real-key';
/** For a read that must time out: short, as nothing has to finish within it. */
const DEADLINE_MS = 150;
/** For a read that must finish: far longer than a local answer takes, even on a loaded machine. */
const ROOMY_MS = 2_000;
/** For a client whose reads first time out and then finish, and for the spawned MCP server. */
const MIXED_MS = 500;

/** What the mock One API does with a request. */
type Behaviour =
  | 'silent' // accepts the request, never sends headers
  | 'stall-body' // sends headers and part of the body, then nothing
  | 'trickle-body' // sends headers, then a byte of body every 20ms, never ending
  | { status?: number; body: unknown; delayMs?: number; headers?: Record<string, string> };

interface MockOne {
  base: string;
  /** Requests by path, with the query and headers each carried. */
  hits: { path: string; query: Record<string, string>; headers: http.IncomingHttpHeaders }[];
  /** Requests the client hung up on before the response finished. */
  abandoned: string[];
  /** Answers each path; a list is used in turn, its last entry repeating. */
  routes: Map<string, Behaviour[]>;
  close(): Promise<void>;
}

async function mockOne(): Promise<MockOne> {
  const mock: Omit<MockOne, 'base' | 'close'> = { hits: [], abandoned: [], routes: new Map() };
  const timers = new Set<NodeJS.Timeout>();
  const server = http.createServer((req, res) => {
    const url = new URL(req.url ?? '/', 'http://x');
    const path = url.pathname.startsWith('/v1/passthrough/') ? '/v1/passthrough' : url.pathname;
    mock.hits.push({ path, query: Object.fromEntries(url.searchParams), headers: req.headers });
    res.on('close', () => {
      if (!res.writableFinished) mock.abandoned.push(path);
    });

    const queue = mock.routes.get(path) ?? [{ status: 404, body: { message: 'no mock' } }];
    const behaviour = queue.length > 1 ? queue.shift()! : queue[0];
    if (behaviour === 'silent') return;
    if (behaviour === 'stall-body') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"rows":[');
      return;
    }
    if (behaviour === 'trickle-body') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.write('{"rows":[');
      const timer = setInterval(() => res.write(' '), 20);
      timers.add(timer);
      res.on('close', () => {
        clearInterval(timer);
        timers.delete(timer);
      });
      return;
    }
    const send = () => {
      res.writeHead(behaviour.status ?? 200, { 'Content-Type': 'application/json', ...behaviour.headers });
      res.end(JSON.stringify(behaviour.body));
    };
    if (behaviour.delayMs) {
      const timer = setTimeout(send, behaviour.delayMs);
      timers.add(timer);
    } else {
      send();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  return {
    ...mock,
    base: `http://127.0.0.1:${(server.address() as AddressInfo).port}`,
    async close() {
      timers.forEach((t) => clearTimeout(t));
      server.closeAllConnections();
      await new Promise<void>((resolve) => server.close(() => resolve()));
    },
  };
}

/** Runs `run` with console.error silenced, returning what it logged. */
async function quietly<T>(run: () => Promise<T>): Promise<{ result?: T; error?: unknown; logs: unknown[][] }> {
  const original = console.error;
  const logs: unknown[][] = [];
  console.error = (...args: unknown[]) => logs.push(args);
  try {
    return { result: await run(), logs };
  } catch (error) {
    return { error, logs };
  } finally {
    console.error = original;
  }
}

/** Resolves once `check` holds, polling briefly; the server side of an abort lands a tick after the client's. */
async function eventually(check: () => boolean, ms = 1_000): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) assert.fail('condition did not hold in time');
    await new Promise((r) => setTimeout(r, 5));
  }
}

const page = (rows: unknown[], total = rows.length) => ({ body: { rows, total } });
const CONN = { key: 'k1', platform: 'gmail', tags: [], active: true };

describe('a list read from One has a deadline over the whole response', () => {
  let one: MockOne;
  beforeEach(async () => {
    await one?.close();
    one = await mockOne();
  });
  after(() => one.close());

  it('the default is bounded', () => {
    assert.equal(LIST_TIMEOUT_MS, 30_000);
  });

  for (const [behaviour, what] of [
    ['silent', 'never sends headers'],
    ['stall-body', 'sends headers, then stalls the body'],
    ['trickle-body', 'sends headers, then trickles the body without end'],
  ] as const) {
    it(`fails and closes the request when One ${what}`, { timeout: 5_000 }, async () => {
      one.routes.set('/v1/connections', [behaviour]);
      const started = Date.now();
      const { error, logs } = await quietly(() =>
        fetchPaginatedData(`${one.base}/v1/connections`, { 'x-one-secret': SECRET }, undefined, DEADLINE_MS)
      );
      const took = Date.now() - started;

      assert.ok(axios.isAxiosError(error), 'an axios error');
      assert.equal((error as AxiosError).code, AxiosError.ECONNABORTED);
      assert.match((error as AxiosError).message, new RegExp(`timeout of ${DEADLINE_MS}ms exceeded`));
      assert.equal((error as AxiosError).response, undefined, 'reads as One not answering, not as a refusal');
      assert.ok(took >= DEADLINE_MS - 5 && took < DEADLINE_MS + 1_000, `gave up after ${took}ms`);
      // Aborted, not just abandoned: the server sees the client hang up.
      await eventually(() => one.abandoned.includes('/v1/connections'));
      // The log names the timeout and never the secret.
      assert.ok(!JSON.stringify(logs).includes(SECRET));
      assert.match(JSON.stringify(logs), /timeout of \d+ms exceeded/);
    });
  }

  it('times each page on its own, so a slow later page still fails', { timeout: 5_000 }, async () => {
    one.routes.set('/v1/connections', [page([CONN], 2), 'stall-body']);
    const { error } = await quietly(() =>
      fetchPaginatedData(`${one.base}/v1/connections`, {}, undefined, DEADLINE_MS)
    );
    assert.equal((error as AxiosError).code, AxiosError.ECONNABORTED);
    assert.deepEqual(one.hits.map((h) => h.query.page), ['1', '2']);
  });

  it('gives each page its own deadline, so a list slower in total than one deadline still loads', { timeout: 10_000 }, async () => {
    const keys = ['a', 'b', 'c', 'd'];
    one.routes.set('/v1/connections', keys.map((key) => ({ ...page([{ key }], keys.length), delayMs: 150 })));
    const started = Date.now();
    const rows = await fetchPaginatedData(`${one.base}/v1/connections`, {}, undefined, MIXED_MS);
    assert.deepEqual(rows, keys.map((key) => ({ key })));
    assert.ok(Date.now() - started > MIXED_MS, 'the whole list took longer than one deadline');
  });

  it('returns a genuinely empty list as empty', async () => {
    one.routes.set('/v1/connections', [page([])]);
    assert.deepEqual(await fetchPaginatedData(`${one.base}/v1/connections`, {}, undefined, ROOMY_MS), []);
  });

  it("fails with One's own error for an HTTP error, not a timeout", async () => {
    one.routes.set('/v1/connections', [{ status: 503, body: { message: 'down' } }]);
    const { error } = await quietly(() =>
      fetchPaginatedData(`${one.base}/v1/connections`, {}, undefined, ROOMY_MS)
    );
    assert.equal((error as AxiosError).response?.status, 503);
    assert.notEqual((error as AxiosError).code, AxiosError.ECONNABORTED);
  });

  it('leaves no abort listener or rejection behind on success, failure or timeout', { timeout: 5_000 }, async (t) => {
    // The signal each read hands axios, whichever axios instance it goes
    // through; the test runner restores the method afterwards.
    const signals: AbortSignal[] = [];
    const request = axios.Axios.prototype.request;
    t.mock.method(axios.Axios.prototype, 'request', function (this: unknown, ...args: unknown[]) {
      const config = (typeof args[0] === 'string' ? args[1] : args[0]) as { signal?: AbortSignal } | undefined;
      if (config?.signal) signals.push(config.signal);
      return (request as (...a: unknown[]) => unknown).apply(this, args);
    });
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on('unhandledRejection', onUnhandled);

    try {
      one.routes.set('/v1/ok', [page([{ key: 'a' }])]);
      one.routes.set('/v1/err', [{ status: 500, body: {} }]);
      one.routes.set('/v1/silent', ['silent']);
      one.routes.set('/v1/stall', ['stall-body']);

      for (const path of ['/v1/ok', '/v1/err', '/v1/silent', '/v1/stall']) {
        const ms = path === '/v1/ok' || path === '/v1/err' ? ROOMY_MS : DEADLINE_MS;
        await quietly(() => fetchPaginatedData(`${one.base}${path}`, {}, undefined, ms));
      }
      await eventually(() => one.abandoned.length === 2);
      await new Promise((r) => setImmediate(r));

      assert.equal(signals.length, 4);
      for (const signal of signals) {
        assert.equal(getEventListeners(signal, 'abort').length, 0, 'axios let go of the signal');
      }
      assert.deepEqual(signals.map((s) => s.aborted), [false, false, true, true], 'only the timed-out reads were aborted');
      assert.deepEqual(unhandled, []);
    } finally {
      process.off('unhandledRejection', onUnhandled);
    }
  });

  it('leaves no timer behind: a process that only made list reads exits at once', { timeout: 10_000 }, async () => {
    // In a process of its own, so no other test's timers count. Each deadline
    // is a minute long: one left running would keep the process alive.
    one.routes.set('/v1/ok', [page([{ key: 'a' }])]);
    one.routes.set('/v1/err', [{ status: 500, body: {} }]);
    one.routes.set('/v1/silent', ['silent']);
    one.routes.set('/v1/stall', ['stall-body']);
    const helpers = new URL('./helpers.ts', import.meta.url).href;
    const script = `
      import http from 'node:http';
      import { fetchPaginatedData } from ${JSON.stringify(helpers)};
      console.error = () => {};
      const outcomes = [];
      for (const [path, ms] of [['/v1/ok', 60000], ['/v1/err', 60000], ['/v1/silent', ${DEADLINE_MS}], ['/v1/stall', ${DEADLINE_MS}]]) {
        outcomes.push(await fetchPaginatedData(${JSON.stringify(one.base)} + path, {}, undefined, ms).then(() => 'ok', (e) => e.code ?? e.response?.status));
      }
      // Idle keep-alive sockets would also hold the process; only timers are under test.
      http.globalAgent.destroy();
      console.log(JSON.stringify(outcomes));
    `;
    const child = spawn(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], {
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      stdio: ['ignore', 'pipe', 'inherit'],
    });
    let stdout = '';
    child.stdout.on('data', (chunk) => (stdout += chunk));
    let printedAt = 0;
    child.stdout.once('data', () => (printedAt = Date.now()));
    const exited = new Promise<number | null>((resolve) => child.once('exit', resolve));
    const limit = new Promise<'still running'>((resolve) => setTimeout(() => resolve('still running'), 5_000).unref());
    const outcome = await Promise.race([exited, limit]);
    if (outcome === 'still running') child.kill();

    assert.equal(outcome, 0, 'the process exited on its own');
    assert.deepEqual(JSON.parse(stdout), ['ok', 'ERR_BAD_RESPONSE', AxiosError.ECONNABORTED, AxiosError.ECONNABORTED]);
    assert.ok(Date.now() - printedAt < 1_000, `exited ${Date.now() - printedAt}ms after its last read`);
  });
});

describe('OneClient gives its list reads the deadline, and only them', () => {
  let one: MockOne;
  beforeEach(async () => {
    await one?.close();
    one = await mockOne();
  });
  after(() => one.close());

  // Node runs a timer with any of these delays at once, which would fail every list read.
  for (const value of [NaN, 0, -5, 1.5, null, Infinity, -Infinity, 2 ** 31, '1000']) {
    it(`refuses listTimeoutMs ${typeof value === 'string' ? `'${value}'` : String(value)}`, () => {
      assert.throws(
        () => new OneClient({ secret: SECRET, baseUrl: one.base, listTimeoutMs: value as number }),
        /listTimeoutMs must be a whole number of milliseconds from 1 to 2147483647/
      );
    });
  }

  it('accepts the bounds, and leaves the default when no deadline is given', async () => {
    assert.doesNotThrow(() => new OneClient({ secret: SECRET, baseUrl: one.base, listTimeoutMs: 1 }));
    assert.doesNotThrow(() => new OneClient({ secret: SECRET, baseUrl: one.base, listTimeoutMs: 2 ** 31 - 1 }));
    // A read without a deadline of its own still finishes; that it is held to
    // LIST_TIMEOUT_MS is shown over MCP below, where the server passes none.
    one.routes.set('/v1/connections', [page([])]);
    for (const client of [new OneClient({ secret: SECRET, baseUrl: one.base, listTimeoutMs: undefined }), new OneClient(SECRET, one.base)]) {
      assert.deepEqual(await client.listViewerLevels(), new Map());
    }
  });

  it('initialize settles when the connections and catalog reads stall', { timeout: 5_000 }, async () => {
    one.routes.set('/v1/vault/connections', ['silent']);
    one.routes.set('/v1/available-connectors', ['stall-body']);
    const client = new OneClient({ secret: SECRET, baseUrl: one.base, listTimeoutMs: DEADLINE_MS });
    const { error } = await quietly(() => client.initialize());
    assert.equal(error, undefined);
    assert.deepEqual(client.getUserConnections(), []);
    await eventually(() => one.abandoned.length === 2);
  });

  it('keeps the identity scope, key filter and secret on a timed list read', { timeout: 5_000 }, async () => {
    one.routes.set('/v1/vault/connections', [page([CONN])]);
    const client = new OneClient({
      secret: SECRET,
      baseUrl: one.base,
      identity: 'user_a',
      identityType: 'user',
      connectionKeys: ['k1'],
      fetchConnectors: false,
      listTimeoutMs: ROOMY_MS,
    });
    await client.initialize();
    assert.deepEqual(client.getUserConnections(), [CONN]);
    const [hit] = one.hits;
    assert.equal(hit.headers['x-one-secret'], SECRET);
    assert.deepEqual(
      { identity: hit.query.identity, identityType: hit.query.identityType, key: hit.query.key },
      { identity: 'user_a', identityType: 'user', key: 'k1' }
    );
  });

  it("fails the viewer levels read when it stalls", { timeout: 5_000 }, async () => {
    one.routes.set('/v1/connections', ['stall-body']);
    const client = new OneClient({ secret: SECRET, baseUrl: one.base, listTimeoutMs: DEADLINE_MS });
    const { error } = await quietly(() => client.listViewerLevels());
    assert.equal((error as AxiosError).code, AxiosError.ECONNABORTED);
  });

  it('a scoped server confirms a connection after the first load timed out', { timeout: 5_000 }, async () => {
    one.routes.set('/v1/vault/connections', ['silent', page([CONN])]);
    const client = new OneClient({
      secret: SECRET,
      baseUrl: one.base,
      connectionKeys: ['k1'],
      fetchConnectors: false,
      listTimeoutMs: MIXED_MS,
    });
    await quietly(() => client.initialize());
    assert.deepEqual(client.getUserConnections(), []);
    await client.ensureConnectionInScope('k1');
    assert.deepEqual(client.getUserConnections(), [CONN]);
  });

  it('a scoped check that times out is reported as One not answering', { timeout: 5_000 }, async () => {
    one.routes.set('/v1/vault/connections', ['silent']);
    const client = new OneClient({ secret: SECRET, baseUrl: one.base, connectionKeys: ['k1'], listTimeoutMs: DEADLINE_MS });
    const { error } = await quietly(() => client.ensureConnectionInScope('k1'));
    assert.match(String((error as Error).message), /could not be reached\. Try again\./);
  });

  it('an action, its details lookup and find are not given the list deadline', { timeout: 5_000 }, async () => {
    const slow = DEADLINE_MS * 3;
    one.routes.set('/v1/passthrough', [{ body: { ok: true }, headers: { 'x-passthrough-ok': '1' }, delayMs: slow }]);
    one.routes.set('/v1/knowledge', [{ body: { rows: [{ _id: 'x::POST', method: 'POST', path: '/send', tags: [] }] }, delayMs: slow }]);
    one.routes.set('/v1/available-actions/find', [{ body: [], delayMs: slow }]);
    const client = new OneClient({ secret: SECRET, baseUrl: one.base, listTimeoutMs: DEADLINE_MS });

    const action = await client.getActionDetails('x::POST');
    const result = await client.executePassthroughRequest(
      { platform: 'test', actionId: 'x::POST', connectionKey: 'k1' } as ExecuteOneActionArgs,
      action as ActionDetails
    );
    assert.equal(result.status, 200);
    assert.deepEqual(await client.findActions([], undefined, false), []);
    assert.equal(one.hits.filter((h) => h.path === '/v1/passthrough').length, 1, 'the action was sent once');
    assert.deepEqual(one.abandoned, []);
  });
});

describe('MCP callers are not held by a stalled connections load', { timeout: 60_000 }, () => {
  let one: MockOne;
  let clients: Client[] = [];

  before(async () => {
    one = await mockOne();
  });
  beforeEach(() => {
    one.hits.length = 0;
    one.abandoned.length = 0;
    one.routes.clear();
    one.routes.set('/v1/access/me', [{ body: null }]);
    one.routes.set('/v1/connections', [page([])]);
    one.routes.set('/v1/available-actions/find', [{ body: [] }]);
    one.routes.set('/v1/knowledge', [{ body: { rows: [{ _id: 'a1', title: 'Get', method: 'GET', path: '/me', access: 'read', connectionPlatform: 'gmail' }] } }]);
    one.routes.set('/v1/passthrough', [{ body: { ok: true }, headers: { 'x-passthrough-ok': '1' } }]);
  });
  after(async () => {
    await Promise.all(clients.map((c) => c.close()));
    await one.close();
  });

  let stderr = '';
  const start = async (env: Record<string, string> = {}) => {
    // Only this test's settings: none of the developer's own ONE_* variables.
    const inherited = Object.fromEntries(
      Object.entries(process.env).filter((e): e is [string, string] => !e[0].startsWith('ONE_') && e[1] !== undefined)
    );
    // The server's own code with its 30 second list deadline shortened by a
    // test-only module hook (see test-support/short-list-deadline.mjs).
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: ['--import', fileURLToPath(new URL('./test-support/short-list-deadline.mjs', import.meta.url)), '--import', 'tsx', 'src/index.ts'],
      cwd: fileURLToPath(new URL('..', import.meta.url)),
      env: { ...inherited, ONE_SECRET: SECRET, ONE_BASE_URL: one.base, TEST_LIST_TIMEOUT_MS: String(MIXED_MS), ...env },
      stderr: 'pipe',
    });
    stderr = '';
    transport.stderr?.on('data', (chunk) => (stderr += chunk));
    const client = new Client({ name: 'list-timeout-test', version: '0' });
    await client.connect(transport);
    clients.push(client);
    return client;
  };

  for (const stall of ['silent', 'stall-body'] as const) {
    it(`every tool called while the first load is stalled (${stall}) gets an answer`, async () => {
      one.routes.set('/v1/vault/connections', [stall, page([CONN])]);
      const client = await start();

      const started = Date.now();
      const results = await Promise.allSettled([
        client.callTool({ name: 'list_one_integrations', arguments: {} }, undefined, { timeout: 5_000 }),
        client.callTool({ name: 'find_one_actions', arguments: { requests: [{ platform: 'gmail', intent: 'read profile' }] } }, undefined, { timeout: 5_000 }),
        client.callTool({ name: 'execute_one_action', arguments: { platform: 'gmail', actionId: 'a1', connectionKey: 'k1' } }, undefined, { timeout: 5_000 }),
        client.callTool({ name: 'list_one_integrations', arguments: {} }, undefined, { timeout: 5_000 }),
      ]);
      const took = Date.now() - started;

      assert.deepEqual(results.map((r) => r.status), ['fulfilled', 'fulfilled', 'fulfilled', 'fulfilled'], JSON.stringify(results));
      assert.ok(took < 4_000, `answered after ${took}ms`);
      // They shared one load, and its stalled request was closed, not left open.
      assert.equal(one.hits.filter((h) => h.path === '/v1/vault/connections').length, 1);
      await eventually(() => one.abandoned.includes('/v1/vault/connections'));
      // The server, which passes no deadline of its own, held the read to LIST_TIMEOUT_MS.
      await eventually(() => stderr.includes(`timeout of ${MIXED_MS}ms exceeded`));
      // The action ran once: the deadline retries nothing.
      assert.equal(one.hits.filter((h) => h.path === '/v1/passthrough').length, 1);
    });
  }

  it("a scoped server runs an allowed key's action after the first load timed out", async () => {
    one.routes.set('/v1/vault/connections', ['silent', page([CONN])]);
    const client = await start({ ONE_CONNECTION_KEYS: 'k1', ONE_PERMISSIONS: 'read' });
    const result = await client.callTool(
      { name: 'execute_one_action', arguments: { platform: 'gmail', actionId: 'a1', connectionKey: 'k1' } },
      undefined,
      { timeout: 5_000 }
    );
    assert.ok(!result.isError, JSON.stringify(result));
    assert.equal(one.hits.filter((h) => h.path === '/v1/vault/connections').length, 2);
    assert.equal(one.hits.filter((h) => h.path === '/v1/passthrough').length, 1);
  });

  it('a scoped server still refuses a key outside its scope after a timeout', async () => {
    one.routes.set('/v1/vault/connections', ['silent', page([CONN])]);
    const client = await start({ ONE_CONNECTION_KEYS: 'k1' });
    const result = await client.callTool(
      { name: 'execute_one_action', arguments: { platform: 'gmail', actionId: 'a1', connectionKey: 'other' } },
      undefined,
      { timeout: 5_000 }
    );
    assert.equal(result.isError, true);
    assert.equal(one.hits.filter((h) => h.path === '/v1/passthrough').length, 0);
  });

  // Upstream keeps a failed first load for good, so only failed-initialization
  // recovery (withoneai/mcp#66) lets a later call load the list again; this
  // change is to merge after it. The test runs once that recovery is present.
  const recovers = 'connectionsLoadFailure' in OneClient.prototype;
  it(
    'a timed-out first load is reported, and the next call loads the list',
    { skip: recovers ? false : 'needs failed-initialization recovery (withoneai/mcp#66)' },
    async () => {
      one.routes.set('/v1/vault/connections', ['stall-body', page([CONN])]);
      const client = await start();

      const first = await Promise.all([
        client.callTool({ name: 'list_one_integrations', arguments: {} }, undefined, { timeout: 5_000 }),
        client.callTool({ name: 'list_one_integrations', arguments: {} }, undefined, { timeout: 5_000 }),
      ]);
      for (const result of first) {
        assert.equal(result.isError, true, JSON.stringify(result));
        assert.match((result.content as { text: string }[])[0].text, /One could not be reached/);
      }
      await eventually(() => one.abandoned.includes('/v1/vault/connections'));

      const next = await client.callTool({ name: 'list_one_integrations', arguments: {} }, undefined, { timeout: 5_000 });
      assert.ok(!next.isError, JSON.stringify(next));
      assert.equal((next.structuredContent as { summary: { connectedCount: number } }).summary.connectedCount, 1);
      // One read per attempt: the timed-out one and the one that loaded.
      assert.equal(one.hits.filter((h) => h.path === '/v1/vault/connections').length, 2);
    }
  );
});
