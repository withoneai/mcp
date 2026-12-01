import { describe, it } from 'node:test';
import assert from 'node:assert/strict';

import { accessRefusal, buildIntegrationsResponse, heldLevel, isAccessAllowed, LOCAL_ACCESS_HINT } from './helpers.js';
import type { Connection, ConnectionDefinition, KeyAccessDocument, ResolvedAllowedAction, ViewerAccessLevel } from './types.js';

const key = (platform: string) => `live::${platform}::default::k`;
const conn = (platform: string, active = true): Connection => ({ key: key(platform), platform, tags: [], active });
const def = (platform: string, extra: Partial<ConnectionDefinition> = {}) =>
  ({ platform, name: platform.toUpperCase(), category: 'Test', active: true, deprecated: false, ...extra }) as ConnectionDefinition;

const SEND: ResolvedAllowedAction = { actionId: 'act_send', title: 'Send Email', method: 'POST', access: 'write', platform: 'gmail' };
const LIST: ResolvedAllowedAction = { actionId: 'act_list', title: 'List Emails', method: 'GET', access: 'read', platform: 'gmail' };
const SEARCH: ResolvedAllowedAction = { actionId: 'act_search', title: 'Search Emails', method: 'POST', access: 'read', platform: 'gmail' };
const POST_MESSAGE: ResolvedAllowedAction = { actionId: 'act_post', title: 'Post Message', method: 'POST', access: 'write', platform: 'slack' };

type Access = Parameters<typeof buildIntegrationsResponse>[1];
const settings = (overrides: Partial<Access> = {}): Access => ({
  permissions: 'admin',
  actionIds: ['*'],
  connectionKeys: ['*'],
  server: null,
  resolved: [],
  viewerLevels: new Map(),
  ...overrides,
});
const READ_ONLY_KEY: KeyAccessDocument = { methods: ['GET'], rules: null };

describe('buildIntegrationsResponse', () => {
  it('lists only active connections, without the platform catalog', () => {
    const r = buildIntegrationsResponse([conn('gmail'), conn('slack', false)], settings());
    assert.deepEqual(r.connections.map((c) => c.platform), ['gmail']);
    assert.equal(r.availablePlatforms, undefined);
    assert.deepEqual(r.summary, { connectedCount: 1 });
    assert.equal(r.accessSource, 'server');
    assert.equal(r.accessHint, undefined);
  });

  it('reports a read-only key as read-only, not full, under admin settings', () => {
    const r = buildIntegrationsResponse([conn('gmail')], settings({ server: READ_ONLY_KEY }));
    assert.deepEqual(r.connections[0].access, { policy: 'methods', methods: ['GET'], access: ['read'], level: 'read-only' });
  });

  it('narrows the key by ONE_PERMISSIONS, never widening it', () => {
    const writeKey: KeyAccessDocument = { methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'], rules: null };
    const r = buildIntegrationsResponse([conn('gmail')], settings({ server: writeKey, permissions: 'read' }));
    assert.deepEqual(r.connections[0].access, { policy: 'methods', methods: ['GET'], access: ['read'], level: 'read-only' });

    const widened = buildIntegrationsResponse([conn('gmail')], settings({ server: READ_ONLY_KEY, permissions: 'write' }));
    assert.equal(widened.connections[0].access.level, 'read-only');
  });

  it("lists only the connections the key's rules name, each under its own rule", () => {
    const server: KeyAccessDocument = {
      methods: ['GET', 'POST'],
      rules: [
        { type: 'connection', connectionKey: key('gmail') },
        { type: 'connection', connectionKey: key('slack'), methods: ['GET'] },
      ],
    };
    const r = buildIntegrationsResponse([conn('gmail'), conn('slack'), conn('hubspot')], settings({ server }));
    assert.deepEqual(
      r.connections.map((c) => [c.platform, c.access.level]),
      [['gmail', 'read-write'], ['slack', 'read-only']]
    );
    assert.equal(r.summary.connectedCount, 2);
  });

  it('lists no connection for a key whose rules name none', () => {
    const r = buildIntegrationsResponse([conn('gmail')], settings({ server: { methods: null, rules: [] } }));
    assert.deepEqual(r.connections, []);
  });

  it("enumerates an action-scoped rule's actions with their access", () => {
    const server: KeyAccessDocument = { methods: null, rules: [{ type: 'connection', connectionKey: key('gmail'), actionIds: ['act_send', 'act_gone'] }] };
    const r = buildIntegrationsResponse([conn('gmail')], settings({ server, resolved: [SEND] }));
    assert.deepEqual(r.connections[0].access, {
      policy: 'actions',
      actions: [{ actionId: 'act_send', title: 'Send Email', method: 'POST', access: 'write' }],
      level: 'custom',
    });
    assert.deepEqual(r.unresolvedActionIds, ['act_gone']);
  });

  it('keeps an allowlisted action on its own platform and judges it by its level', () => {
    const r = buildIntegrationsResponse(
      [conn('gmail'), conn('slack')],
      settings({ permissions: 'read', actionIds: ['act_send', 'act_search', 'act_post'], resolved: [SEND, SEARCH, POST_MESSAGE] })
    );
    assert.deepEqual(r.connections[0].access, {
      policy: 'actions',
      actions: [{ actionId: 'act_search', title: 'Search Emails', method: 'POST', access: 'read' }],
      level: 'custom',
    });
    assert.deepEqual(r.connections[1].access, { policy: 'actions', actions: [], level: 'none' });
  });

  it("intersects the key's actions with ONE_ACTION_IDS", () => {
    const server: KeyAccessDocument = { methods: null, rules: [{ type: 'connection', connectionKey: key('gmail'), actionIds: ['act_send', 'act_list'] }] };
    const r = buildIntegrationsResponse([conn('gmail')], settings({ server, actionIds: ['act_list'], resolved: [SEND, LIST] }));
    assert.deepEqual(r.connections[0].access, {
      policy: 'actions',
      actions: [{ actionId: 'act_list', title: 'List Emails', method: 'GET', access: 'read' }],
      level: 'custom',
    });
  });

  it("drops a rule's action whose level the key's methods refuse", () => {
    const server: KeyAccessDocument = { methods: ['GET'], rules: [{ type: 'connection', connectionKey: key('gmail'), actionIds: ['act_list', 'act_send'] }] };
    const r = buildIntegrationsResponse([conn('gmail')], settings({ server, resolved: [LIST, SEND] }));
    assert.deepEqual(r.connections[0].access, {
      policy: 'actions',
      actions: [{ actionId: 'act_list', title: 'List Emails', method: 'GET', access: 'read' }],
      level: 'custom',
    });
  });

  it("judges a rule's action by its level, not its method", () => {
    const server: KeyAccessDocument = { methods: ['GET'], rules: [{ type: 'connection', connectionKey: key('gmail'), actionIds: ['act_search'] }] };
    const r = buildIntegrationsResponse([conn('gmail')], settings({ server, resolved: [SEARCH] }));
    assert.deepEqual(r.connections[0].access, {
      policy: 'actions',
      actions: [{ actionId: 'act_search', title: 'Search Emails', method: 'POST', access: 'read' }],
      level: 'custom',
    });
  });

  it('reaches every connection of an app a link-invited key names, under that rule', () => {
    const gmail: Connection = { ...conn('gmail'), connector: 'conn_def::gmail' };
    const stripe: Connection = { ...conn('stripe'), connector: 'conn_def::stripe' };
    const hubspot: Connection = { ...conn('hubspot'), connector: 'conn_def::hubspot' };
    const server: KeyAccessDocument = {
      methods: null,
      rules: [
        { type: 'connectionDefinition', connectionDefinitionId: 'conn_def::gmail', methods: ['GET'] },
        { type: 'connectionDefinition', connectionDefinitionId: 'conn_def::stripe' },
      ],
    };
    const r = buildIntegrationsResponse([gmail, stripe, hubspot], settings({ server }));
    assert.deepEqual(
      r.connections.map((c) => [c.platform, c.access.level]),
      [['gmail', 'read-only'], ['stripe', 'full']]
    );
  });

  it("keeps a rule's action whose catalog platform differs from its connection's", () => {
    const sendAsMail: ResolvedAllowedAction = { ...SEND, platform: 'gmail-v2' };
    const server: KeyAccessDocument = { methods: null, rules: [{ type: 'connection', connectionKey: key('gmail'), actionIds: ['act_send'] }] };
    const r = buildIntegrationsResponse([conn('gmail')], settings({ server, resolved: [sendAsMail] }));
    assert.deepEqual(r.connections[0].access, {
      policy: 'actions',
      actions: [{ actionId: 'act_send', title: 'Send Email', method: 'POST', access: 'write' }],
      level: 'custom',
    });

    const local = buildIntegrationsResponse([conn('gmail')], settings({ actionIds: ['act_send'], resolved: [sendAsMail] }));
    assert.deepEqual(local.connections[0].access, { policy: 'actions', actions: [], level: 'none' }, 'an id named only locally still needs its platform');
  });

  it("reports the person's level and what a call may really do", () => {
    const viewerLevels = new Map<string, ViewerAccessLevel>([[key('gmail'), 'read'], [key('slack'), 'none']]);
    const r = buildIntegrationsResponse([conn('gmail'), conn('slack'), conn('hubspot')], settings({ viewerLevels }));
    assert.deepEqual(
      r.connections.map((c) => [c.platform, c.access.level, c.viewerAccessLevel, c.effectiveLevel]),
      [
        ['gmail', 'full', 'read', 'read-only'],
        ['slack', 'full', 'none', 'none'],
        ['hubspot', 'full', undefined, undefined],
      ]
    );
    assert.ok(!('viewerAccessLevel' in r.connections[2]));
  });

  it("falls back to this server's settings when One does not report the key's access, and says so", () => {
    const r = buildIntegrationsResponse([conn('gmail')], settings({ server: undefined, permissions: 'write' }));
    assert.deepEqual(r.connections[0].access, { policy: 'methods', methods: ['GET', 'POST', 'PUT', 'PATCH'], access: ['read', 'write'], level: 'read-write' });
    assert.equal(r.accessSource, 'local');
    assert.equal(r.accessHint, LOCAL_ACCESS_HINT);
  });

  it('adds active, non-deprecated platforms when a catalog is passed (code-gen mode)', () => {
    const r = buildIntegrationsResponse([conn('gmail')], settings(), [
      def('gmail'),
      def('hubspot'),
      def('old-crm', { deprecated: true }),
      def('beta-thing', { active: false }),
    ]);
    assert.deepEqual(r.availablePlatforms, [
      { platform: 'gmail', name: 'GMAIL', category: 'Test' },
      { platform: 'hubspot', name: 'HUBSPOT', category: 'Test' },
    ]);
    assert.deepEqual(r.summary, { connectedCount: 1, availableCount: 2 });
  });
});

describe('heldLevel', () => {
  const cases: [Parameters<typeof heldLevel>[0], ViewerAccessLevel | undefined, string][] = [
    [{ policy: 'full' }, undefined, 'full'],
    [{ policy: 'full' }, 'read_write', 'read-write'],
    [{ policy: 'full' }, 'custom', 'custom'],
    [{ policy: 'methods', methods: ['GET', 'POST'], access: ['read', 'write'] }, 'write', 'write-only'],
    [{ policy: 'methods', methods: ['GET'], access: ['read'] }, 'write', 'none'],
    [{ policy: 'actions', actions: [{ actionId: 'a', title: 'A', method: 'GET', access: 'read' }] }, 'read', 'custom'],
    [{ policy: 'actions', actions: [] }, 'full', 'none'],
  ];

  for (const [access, viewer, expected] of cases) {
    it(`${JSON.stringify(access)} held to ${viewer} is ${expected}`, () => {
      assert.equal(heldLevel(access, viewer), expected);
    });
  }
});

describe('isAccessAllowed', () => {
  const cases: [string | undefined | null, 'read' | 'write' | 'admin', boolean][] = [
    ['read', 'read', true],
    ['write', 'read', false],
    ['delete', 'read', false],
    ['read', 'write', true],
    ['write', 'write', true],
    ['delete', 'write', false],
    ['read', 'admin', true],
    ['write', 'admin', true],
    ['delete', 'admin', true],
    [undefined, 'read', false],
    [undefined, 'write', false],
    [null, 'write', false],
    ['READ', 'read', false],
    ['execute', 'write', false],
    [undefined, 'admin', true],
  ];

  for (const [access, level, expected] of cases) {
    it(`${String(access)} at ${level} is ${expected ? 'allowed' : 'refused'}`, () => {
      assert.equal(isAccessAllowed(access, level), expected);
    });
  }
});

describe('accessRefusal', () => {
  it('names the action, its level and the server level', () => {
    assert.equal(
      accessRefusal('act_1', 'delete', 'write'),
      `Action "act_1" is classified as delete, which this server's "write" permission level does not allow, so it cannot be run here.`
    );
  });

  it('says so when the action has no level', () => {
    assert.equal(
      accessRefusal('act_1', undefined, 'read'),
      `Action "act_1" has no access level, so this server's "read" permission level does not allow it and it cannot be run here.`
    );
  });
});
