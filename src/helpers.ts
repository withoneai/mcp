/**
 * Utility Helper Functions
 * 
 * This module contains reusable utility functions used throughout the One MCP server.
 * 
 * @fileoverview Utility functions for data processing and API interactions
 * @author One
 */

import { AccessLevel, ActionAccess, PaginatedResponse, PermissionLevel, ConnectionAccess, ResolvedAllowedAction, Connection, ConnectionDefinition, KeyAccessDocument, KeyAccessRule, ListIntegrationsResponse, ViewerAccessLevel } from './types.js';
import axios, { AxiosError, AxiosResponse } from 'axios';
import { ToolError } from './tool-error.js';
import {
  parseSections,
  buildDigest,
  renderDigestBanner,
  renderDigestNotice,
  selectSections,
  flattenSections,
  parseSectionFlag,
  collapseSections,
  omittedSections,
  KnowledgeFollowUp,
} from './knowledge-sections.js';

/** A knowledge tool response: the text an agent reads plus a machine-readable
 * envelope. */
export interface KnowledgeResponse {
  text: string;
  structured: Record<string, unknown>;
}

/**
 * Bounds an upstream error body before it is logged: small payloads pass
 * through, larger ones are truncated to a string, and an unserializable value
 * is replaced with a placeholder. Keeps a huge or odd error response from
 * bloating a single log line.
 */
export function summarizeErrorData(data: unknown): unknown {
  if (data === undefined || data === null) return undefined;
  let serialized: string;
  try {
    serialized = typeof data === 'string' ? data : JSON.stringify(data);
  } catch {
    return '[unserializable response body]';
  }
  const MAX = 1000;
  return serialized.length <= MAX ? data : `${serialized.slice(0, MAX)}… (${serialized.length} chars, truncated)`;
}

/**
 * A log-safe summary of a failed request. Axios errors carry the full request
 * config, including the `x-one-secret` header, so they must never be logged
 * whole. Only the status, the upstream message, the route (query stripped), and
 * a bounded copy of the response body are kept.
 */
export function describeError(error: unknown): Record<string, unknown> {
  if (axios.isAxiosError(error)) {
    const url = error.config?.url;
    return {
      status: error.response?.status,
      statusText: error.response?.statusText,
      method: error.config?.method?.toUpperCase(),
      url: typeof url === 'string' ? url.split('?')[0] : undefined,
      message: error.message,
      data: summarizeErrorData(error.response?.data),
    };
  }
  if (error instanceof Error) {
    return { name: error.name, message: error.message };
  }
  return { error: String(error) };
}

/**
 * The error a list read that ran out of time fails with: axios's own timeout
 * error rather than the cancellation the abort raised, so it reads as a
 * timeout in the logs and as One not answering to the agent.
 */
function listTimeoutError(cause: unknown, timeoutMs: number): AxiosError {
  const config = axios.isAxiosError(cause) ? cause.config : undefined;
  const request = axios.isAxiosError(cause) ? cause.request : undefined;
  return new AxiosError(`timeout of ${timeoutMs}ms exceeded`, AxiosError.ECONNABORTED, config, request);
}

/**
 * Paginates through API results by repeatedly calling a fetch function until all data is retrieved.
 * @param fetchFn - Function that fetches paginated data, takes skip and limit parameters
 * @param limit - Maximum number of items to fetch per request (default: 100)
 * @returns Promise that resolves to an array of all paginated results
 */
export async function paginateResults<T>(
  fetchFn: (page: number, limit: number) => Promise<{
    rows: T[],
    total: number,
  }>,
  limit = 100
): Promise<T[]> {
  let page = 1;
  let allResults: T[] = [];
  let total = 0;

  try {
    do {
      const response = await fetchFn(page, limit);
      const { rows, total: totalCount } = response;
      total = totalCount;
      allResults = [...allResults, ...rows];
      page++;
    } while (allResults.length < total);

    return allResults;
  } catch (error) {
    console.error("Error in pagination:", describeError(error));
    throw error;
  }
}

/**
 * How long one page of a list read from One (the connections, the platform
 * catalog, the viewer's levels) may take, from sending the request to the last
 * byte of its body. Every tool waits on the first connections load, so a
 * response that never finishes must fail that load rather than hold every tool
 * for the life of the process. Each page has its own deadline, so a read of
 * several pages can take longer in all. The connections re-read that a scoped
 * server makes before running an action is held to it too; the action's own
 * request is not.
 */
export const LIST_TIMEOUT_MS = 30 * 1000;

/**
 * Generic function to fetch paginated data from any API endpoint
 * @param baseUrl - The base URL for the API endpoint (without query parameters)
 * @param headers - Headers to include in the request
 * @param additionalParams - Optional additional parameters to include in the request
 * @param timeoutMs - How long each page may take, body included, before its request is aborted
 * @returns Promise that resolves to an array of all paginated results
 */
export async function fetchPaginatedData<T>(
  baseUrl: string,
  headers: Record<string, string>,
  additionalParams?: Record<string, string | number | boolean>,
  timeoutMs: number = LIST_TIMEOUT_MS
): Promise<T[]> {
  const fetchFn = async (page: number, limit: number): Promise<PaginatedResponse<T>> => {
    const params = {
      page,
      limit,
      ...additionalParams
    };

    // A deadline over the whole exchange. Axios's own `timeout` stops counting
    // once the headers arrive, so a body that keeps trickling in would never
    // fail; aborting also closes the socket instead of leaving it open.
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), timeoutMs);
    try {
      const response: AxiosResponse<PaginatedResponse<T>> = await axios.get(baseUrl, {
        headers,
        params,
        signal: deadline.signal,
      });
      return response.data;
    } catch (error) {
      const failure = deadline.signal.aborted ? listTimeoutError(error, timeoutMs) : error;
      console.error(`Failed to fetch from ${baseUrl}:`, describeError(failure));
      throw failure;
    } finally {
      clearTimeout(timer);
    }
  };

  return paginateResults<T>(fetchFn);
}

/**
 * Reduce an action's knowledge document to what the agent asked for, returning
 * both the text to read and a machine-readable envelope.
 *
 * By default a large doc is handed back as a digest (request-building sections
 * in full, plus a trailer and a `sections` list naming what was omitted); a
 * small doc is returned whole. `section` selects named section(s), `toc`
 * returns the full table of contents, and `full` (or `section: "all"`) returns
 * the document verbatim.
 *
 * @param knowledge - The raw knowledge markdown for the action
 * @param method - The action's HTTP method (echoed into the envelope)
 * @param platform - The kebab-case platform identifier (for the load-more hint)
 * @param actionId - The action ID (for the load-more hint)
 * @param options - `section`/`toc`/`full` select what to return; `followUp`
 *   names the tool a digest's notes send the agent to, `find_one_actions` unless
 *   set (the engine's `get_one_action_knowledge` wording is kept for its other
 *   surfaces)
 */
export function buildKnowledgeResponse(
  knowledge: string,
  method: string,
  platform: string,
  actionId: string,
  options: { section?: string; full?: boolean; toc?: boolean; followUp?: KnowledgeFollowUp } = {}
): KnowledgeResponse {
  const doc = parseSections(knowledge);
  const fullToc = flattenSections(doc.sections).map((s) => ({
    id: s.id,
    heading: s.heading,
    level: s.level,
    chars: s.chars,
  }));

  const sectionNames = parseSectionFlag(options.section);
  const specificSections = sectionNames.filter((n) => n.toLowerCase() !== 'all');
  // `full: true`, or a `section` value that is only "all", asks for the whole doc.
  const wantFull = options.full === true || (sectionNames.length > 0 && specificSections.length === 0);

  // A specific named section takes precedence over `toc` and `full`.
  if (specificSections.length > 0) {
    const picked = selectSections(doc, specificSections);
    if (!picked.ok) {
      // Collapse candidates the same way the digest does: a not-found on a
      // 400-heading doc must not answer with tens of KB of names.
      const toc = collapseSections(picked.candidates);
      const listing = toc.sections
        .map((c) => `${c.heading} [${c.id}] (${c.chars} chars${c.children ? `, +${c.children} nested` : ''})`)
        .join('\n');
      const lead =
        picked.reason === 'ambiguous'
          ? `Section "${picked.query}" matches several sections; pick one by id or full heading.`
          : `No section named "${picked.query}". Use one of the names below, or full: true.`;
      return {
        text: `${lead}\n\n${listing}`,
        structured: {
          error: lead,
          query: picked.query,
          reason: picked.reason,
          sections: toc.sections,
          ...(toc.collapsed ? { sectionsCollapsed: true, sectionCount: picked.candidates.length } : {}),
        },
      };
    }
    return {
      text: picked.markdown,
      structured: {
        title: doc.title,
        method,
        truncated: false,
        requested: specificSections,
        resolved: picked.sections.map((s) => ({ id: s.id, heading: s.heading, chars: s.chars })),
        sectionCount: fullToc.length,
      },
    };
  }

  if (options.toc) {
    const listing = fullToc.length
      ? fullToc.map((t) => `${'  '.repeat(Math.max(0, t.level - 1))}${t.heading} [${t.id}] (${t.chars} chars)`).join('\n')
      : '(this document has no sections)';
    return {
      text: `Table of contents. Load any by name with section: "<id or heading>", or the whole document with full: true.\n\n${listing}`,
      structured: { title: doc.title, method, chars: doc.chars, sections: fullToc },
    };
  }

  // `full`, and any document small enough to keep whole, are returned verbatim
  // rather than reconstructed from the parsed tree, so nothing is reformatted.
  if (wantFull) {
    return { text: knowledge, structured: { title: doc.title, method, truncated: false } };
  }

  const followUp = options.followUp ?? 'findTool';
  const digest = buildDigest(doc, { load: { followUp, platform, actionId } });
  if (!digest.truncated) {
    return { text: knowledge, structured: { title: doc.title, method, truncated: false } };
  }

  const toc = omittedSections(digest);
  const text = [renderDigestBanner(digest), digest.markdown, renderDigestNotice(digest, platform, actionId, followUp)]
    .filter(Boolean)
    .join('\n\n');
  return {
    text,
    structured: {
      title: doc.title,
      method,
      truncated: true,
      omitted: digest.omitted,
      omittedChars: digest.omittedChars,
      sections: toc.sections,
      ...(toc.collapsed ? { sectionsCollapsed: true, sectionCount: digest.sections.length } : {}),
    },
  };
}

/**
 * Uppercases a platform id into an env-var segment, collapsing every
 * non-alphanumeric run to a single underscore ("ship-station" -> "SHIP_STATION").
 * @param platform - The kebab-case platform identifier
 * @returns The env-var-safe uppercase segment
 */
export function platformEnvSegment(platform: string): string {
  return platform
    .toUpperCase()
    .split(/[^A-Z0-9]+/)
    .filter(Boolean)
    .join("_");
}

/** Folds a path variable name for loose matching: `ticket_id`, `ticketId`, `TICKET-ID` all fold to `ticketid`. */
const foldVariableName = (name: string) => name.toLowerCase().replace(/[\s_-]/g, '');

/**
 * Replaces path variables in a template string with actual values.
 * Path variables can be in either format: {variableName} or {{variableName}}.
 * A variable is looked up by its exact name first, then by name ignoring case,
 * underscores, hyphens and spaces, because knowledge docs and path templates
 * do not always spell a variable the same way (`ticket_id` vs `{{ticketId}}`).
 * @param path - The template string containing path variables in {variableName} or {{variableName}} format
 * @param variables - Object containing variable names as keys and their replacement values
 * @returns The path string with all variables replaced by their encoded values
 * @throws Error if any required variable is missing, null, undefined, or empty string, naming every variable the path expects
 */
export function replacePathVariables(path: string, variables: Record<string, string | number | boolean>): string {
  if (!path) return path;

  const expected = [...path.matchAll(/\{\{([^}]+)\}\}|\{([^{}]+)\}/g)].map((m) => (m[1] ?? m[2]).trim());
  const folded = new Map<string, string | number | boolean>();
  for (const [key, value] of Object.entries(variables ?? {})) {
    if (!folded.has(foldVariableName(key))) folded.set(foldVariableName(key), value);
  }

  const lookup = (variable: string) => {
    const name = variable.trim();
    const value = name in (variables ?? {}) ? variables[name] : folded.get(foldVariableName(name));
    if (value === undefined || value === null || value === '') {
      throw new ToolError(
        `Missing value for path variable: ${name}. This action's path is ${path}; pass pathVariables with: ${[...new Set(expected)].join(', ')}.`
      );
    }
    return encodeURIComponent(value.toString());
  };

  // Double brackets first, so {{name}} is not read as {name} wrapped in braces.
  const filled = path.replace(/\{\{([^}]+)\}\}/g, (_match, variable) => lookup(variable)).replace(/\{([^}]+)\}/g, (_match, variable) => lookup(variable));

  // encodeURIComponent leaves dots alone, and a dot segment would move the
  // request off the action's route. Checked on the filled path because
  // adjacent variables can assemble one.
  const route = filled.split(/[?#]/, 1)[0];
  if (route.split('/').some((segment) => segment === '.' || segment === '..')) {
    throw new ToolError(`Invalid pathVariables for ${path}: a path segment cannot be "." or "..".`);
  }
  return filled;
}

const PERMISSION_LEVELS: Record<PermissionLevel, ActionAccess[] | null> = {
  read: ["read"],
  write: ["read", "write"],
  admin: null,
};

/**
 * Whether the permission level allows an action classified at `access`. Below
 * `admin`, an action with no level or one this server does not know is refused,
 * since nothing says it is safe at that level.
 */
export function isAccessAllowed(
  access: string | null | undefined,
  permissions: PermissionLevel
): boolean {
  const allowed = PERMISSION_LEVELS[permissions];
  if (allowed === null) return true;
  return (allowed as (string | null | undefined)[]).includes(access);
}

/** What an agent is told when the permission level refuses an action. */
export function accessRefusal(
  actionId: string,
  access: string | null | undefined,
  permissions: PermissionLevel
): string {
  return access
    ? `Action "${actionId}" is classified as ${access}, which this server's "${permissions}" permission level does not allow, so it cannot be run here.`
    : `Action "${actionId}" has no access level, so this server's "${permissions}" permission level does not allow it and it cannot be run here.`;
}

export function isActionAllowed(
  actionId: string,
  allowedActionIds: string[]
): boolean {
  return allowedActionIds.includes("*") || allowedActionIds.includes(actionId);
}

/** The HTTP methods a permission level stands for; `null` is every method. */
const PERMISSION_METHODS: Record<PermissionLevel, string[] | null> = {
  read: ["GET"],
  write: ["GET", "POST", "PUT", "PATCH"],
  admin: null,
};

/**
 * What one connection allows: `null` is unrestricted on that axis and `[]`
 * allows nothing. `reachable: false` means nothing runs there at all.
 */
export interface AccessEnvelope {
  reachable: boolean;
  methods: string[] | null;
  actionIds: string[] | null;
  /**
   * Whether `actionIds` come from a key rule that ties them to this
   * connection, so an action stays listed even when its catalog platform
   * differs from the connection's.
   */
  actionsBound: boolean;
}

const UNRESTRICTED: AccessEnvelope = { reachable: true, methods: null, actionIds: null, actionsBound: false };
const UNREACHABLE: AccessEnvelope = { reachable: false, methods: [], actionIds: [], actionsBound: false };

/** Whether `rule` applies to `conn`: by its key, or by its app's definition id. */
function ruleApplies(rule: KeyAccessRule, conn: Connection): boolean {
  switch (rule.type) {
    case "connection":
      return rule.connectionKey === conn.key;
    case "connectionDefinition":
      return rule.connectionDefinitionId === conn.connector;
  }
}

/**
 * What One lets the key do on one connection, read off `GET /v1/access/me` as
 * One's checker reads it: no document is unrestricted, `rules: null` reaches
 * every connection under the top-level `methods`, and otherwise only a
 * connection a rule names, directly or by its app, is reachable, that rule's
 * `methods` winning over the top-level ones.
 */
export function serverEnvelope(doc: KeyAccessDocument | null | undefined, conn: Connection): AccessEnvelope {
  if (!doc) return UNRESTRICTED;
  if (doc.rules === null) return { reachable: true, methods: doc.methods, actionIds: null, actionsBound: false };
  const rule = doc.rules.find((r) => ruleApplies(r, conn));
  if (!rule) return UNREACHABLE;
  return {
    reachable: true,
    methods: rule.methods ?? doc.methods,
    actionIds: rule.actionIds ?? null,
    actionsBound: rule.actionIds !== undefined,
  };
}

/** What this server's own settings allow on one connection. */
export function localEnvelope(
  permissions: PermissionLevel,
  actionIds: string[],
  connectionKeys: string[],
  connectionKey: string
): AccessEnvelope {
  if (!connectionKeys.includes("*") && !connectionKeys.includes(connectionKey)) return UNREACHABLE;
  return {
    reachable: true,
    methods: PERMISSION_METHODS[permissions],
    actionIds: actionIds.includes("*") ? null : actionIds,
    actionsBound: false,
  };
}

function intersectList(a: string[] | null, b: string[] | null, fold: (x: string) => string): string[] | null {
  if (a === null) return b;
  if (b === null) return a;
  const other = new Set(b.map(fold));
  return a.filter((x) => other.has(fold(x)));
}

/**
 * What both allow: One enforces one envelope and this server the other. The
 * actions stay bound when either side's list binds them, since what is left
 * is drawn from that list.
 */
export function intersectEnvelopes(a: AccessEnvelope, b: AccessEnvelope): AccessEnvelope {
  if (!a.reachable || !b.reachable) return UNREACHABLE;
  return {
    reachable: true,
    methods: intersectList(a.methods, b.methods, (m) => m.toUpperCase()),
    actionIds: intersectList(a.actionIds, b.actionIds, (id) => id),
    actionsBound: (a.actionIds !== null && a.actionsBound) || (b.actionIds !== null && b.actionsBound),
  };
}

const ACTION_LEVELS: ActionAccess[] = ["read", "write", "delete"];

/** The level One reads an HTTP method as; HEAD and the like stand for none. */
function levelOfMethod(method: string): ActionAccess | null {
  switch (method.toUpperCase()) {
    case "GET":
      return "read";
    case "POST":
    case "PUT":
    case "PATCH":
      return "write";
    case "DELETE":
      return "delete";
    default:
      return null;
  }
}

function methodsAccess(methods: string[]): ConnectionAccess {
  const levels = new Set(methods.map(levelOfMethod));
  return { policy: "methods", methods, access: ACTION_LEVELS.filter((l) => levels.has(l)) };
}

/**
 * The listing shape for one connection's envelope. An action list keeps each
 * action's `access` and drops the ones this server's permission level or the
 * envelope's methods refuse, judged by that `access` as `execute_one_action`
 * and One judge them. An action named only by this server's settings must
 * also belong to the connection's platform. `unresolved` names the ids that
 * could not be resolved at all.
 */
export function envelopeToAccess(
  envelope: AccessEnvelope,
  platform: string,
  resolved: ResolvedAllowedAction[],
  permissions: PermissionLevel
): { access: ConnectionAccess; unresolved: string[] } {
  if (!envelope.reachable || (envelope.methods !== null && envelope.methods.length === 0)) {
    return { access: { policy: "actions", actions: [] }, unresolved: [] };
  }
  if (envelope.actionIds !== null) {
    const levels = envelope.methods === null ? null : new Set(envelope.methods.map(levelOfMethod));
    const actions = envelope.actionIds.flatMap((id) => {
      const hit = resolved.find((a) => a.actionId === id);
      if (
        !hit ||
        (!envelope.actionsBound && hit.platform !== platform) ||
        !isAccessAllowed(hit.access, permissions) ||
        (levels !== null && !(hit.access && levels.has(hit.access)))
      ) {
        return [];
      }
      return [{ actionId: hit.actionId, title: hit.title, method: hit.method, ...(hit.access ? { access: hit.access } : {}) }];
    });
    return {
      access: { policy: "actions", actions },
      unresolved: envelope.actionIds.filter((id) => !resolved.some((a) => a.actionId === id)),
    };
  }
  if (envelope.methods !== null) {
    return { access: methodsAccess(envelope.methods.map((m) => m.toUpperCase())), unresolved: [] };
  }
  return { access: { policy: "full" }, unresolved: [] };
}

/** The name for a set of levels; a set no name covers is custom. */
function levelOfSet(levels: Set<ActionAccess>): AccessLevel {
  switch (ACTION_LEVELS.filter((l) => levels.has(l)).join(",")) {
    case "":
      return "none";
    case "read":
      return "read-only";
    case "write":
      return "write-only";
    case "read,write":
      return "read-write";
    case "read,write,delete":
      return "full";
    default:
      return "custom";
  }
}

/** The consent page's name for an access, judged by level as One judges it. */
export function accessLevel(access: ConnectionAccess): AccessLevel {
  switch (access.policy) {
    case "full":
      return "full";
    case "methods":
      return levelOfSet(new Set(access.access));
    case "actions":
      return access.actions.length === 0 ? "none" : "custom";
  }
}

const VIEWER_LEVELS: Record<ViewerAccessLevel, ActionAccess[] | null> = {
  none: [],
  read: ["read"],
  write: ["write"],
  read_write: ["read", "write"],
  full: ["read", "write", "delete"],
  custom: null,
};

/**
 * What a call through the connection may really do: the key's access held to
 * the person's own level, as One holds it. An action list or a custom share
 * names actions a level cannot, so either stays custom unless the other is none.
 */
export function heldLevel(access: ConnectionAccess, viewer: ViewerAccessLevel | undefined): AccessLevel {
  const own = accessLevel(access);
  if (!viewer || viewer === "full" || own === "none") return own;
  const allowed = VIEWER_LEVELS[viewer];
  if (allowed?.length === 0) return "none";
  if (allowed === null || access.policy === "actions") return "custom";
  const keyLevels = access.policy === "full" ? ACTION_LEVELS : access.access;
  return levelOfSet(new Set(keyLevels.filter((l) => allowed.includes(l))));
}

/** What the agent is told when One did not report the key's access. */
export const LOCAL_ACCESS_HINT =
  "One did not report this key's access, so each `access` shows only this server's own settings; One may allow less. Check the key in the One dashboard under API keys.";

/**
 * Builds the `list_one_integrations` response: the user's active connections
 * One lets the key reach, each with the access One and this server's settings
 * leave together, and the person's own level when One reports it.
 * Unconnected platforms are left out unless `available` is passed
 * (knowledge/code-gen mode, where code may target a platform not connected yet).
 * @param connections - The user's connections
 * @param access - This server's settings, the key's access document
 *   (`undefined` when One did not report it), every named action id resolved,
 *   and the person's level per connection key
 * @param available - Connection definitions to list as available platforms
 */
export function buildIntegrationsResponse(
  connections: Connection[],
  access: {
    permissions: PermissionLevel;
    actionIds: string[];
    connectionKeys: string[];
    server: KeyAccessDocument | null | undefined;
    resolved: ResolvedAllowedAction[];
    viewerLevels: Map<string, ViewerAccessLevel>;
  },
  available?: ConnectionDefinition[]
): ListIntegrationsResponse {
  const unresolved = new Set<string>();
  const listed = connections.flatMap((conn) => {
    const envelope = intersectEnvelopes(
      serverEnvelope(access.server, conn),
      localEnvelope(access.permissions, access.actionIds, access.connectionKeys, conn.key)
    );
    if (!conn.active || !envelope.reachable) return [];
    const resolved = envelopeToAccess(envelope, conn.platform, access.resolved, access.permissions);
    resolved.unresolved.forEach((id) => unresolved.add(id));
    const viewer = access.viewerLevels.get(conn.key);
    return [{
      platform: conn.platform,
      key: conn.key,
      tags: conn.tags ?? [],
      access: { ...resolved.access, level: accessLevel(resolved.access) },
      ...(viewer ? { viewerAccessLevel: viewer, effectiveLevel: heldLevel(resolved.access, viewer) } : {}),
    }];
  });

  const response: ListIntegrationsResponse = {
    connections: listed,
    accessSource: access.server === undefined ? "local" : "server",
    ...(unresolved.size > 0 ? { unresolvedActionIds: [...unresolved] } : {}),
    ...(access.server === undefined ? { accessHint: LOCAL_ACCESS_HINT } : {}),
    summary: { connectedCount: listed.length },
  };

  if (available) {
    const platforms = available.filter((def) => def.active && !def.deprecated);
    response.availablePlatforms = platforms.map((def) => ({
      platform: def.platform,
      name: def.name,
      category: def.category,
    }));
    response.summary.availableCount = platforms.length;
  }

  return response;
}
