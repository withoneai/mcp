/**
 * One API Client
 * 
 * This module provides a TypeScript client for interacting with the One API.
 * 
 * @fileoverview One API client with authentication and data management
 * @author One
 */

import axios, { AxiosResponse } from 'axios';
import FormData from 'form-data';
import {
  Connection,
  ConnectionDefinition,
  ActionDetails,
  ExecuteOneActionArgs,
  RequestConfig,
  ExecutePassthroughResponse,
  FindIntent,
  FoundActions,
  KeyAccessDocument,
  ResolvedAllowedAction,
  ViewerAccessLevel
} from './types.js';
import { callerHeaders, FindCaller } from './caller.js';
import { describeError, fetchPaginatedData, replacePathVariables, summarizeErrorData } from './helpers.js';
import { ToolError, oneApiError, oneRefusal } from './tool-error.js';

/** Header names that only the server may set on an outgoing request. */
const RESERVED_HEADER_PREFIX = 'x-one-';

/** The longest delay a Node timer honours; a longer one fires at once. */
const MAX_TIMER_MS = 2 ** 31 - 1;

/**
 * Headers that control the connection to One rather than describe the request.
 * Node also takes the TLS server name from `Host`, so a caller must not set it
 * on a request carrying the secret.
 */
const TRANSPORT_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'proxy-connection', 'te', 'trailer', 'upgrade']);

/** Headers an upstream may obey as the method in place of the request line. */
const METHOD_OVERRIDE_HEADERS = new Set(['x-http-method-override', 'x-http-method', 'x-method-override']);

/** The prefix One renames every upstream response header to, so its presence marks a response the platform gave. */
const PLATFORM_HEADER_PREFIX = 'x-passthrough-';

/**
 * Whether a passthrough response came from the platform rather than from One
 * refusing the call before it reached the platform.
 */
export function answeredByPlatform(headers: Record<string, unknown>): boolean {
  return Object.keys(headers).some((name) => name.toLowerCase().startsWith(PLATFORM_HEADER_PREFIX));
}

/**
 * Drops any caller-supplied header that One itself controls (`x-one-secret`,
 * `x-one-connection-key`, `x-one-action-id`, ...) or that controls the
 * connection (`Host`, `Content-Length`, ...). Comparison is case-insensitive
 * because HTTP header names are.
 */
export function stripReservedHeaders(headers?: Record<string, any>): Record<string, string> {
  if (!headers) return {};
  return Object.fromEntries(
    Object.entries(headers)
      .filter(([name]) => {
        const normalized = name.trim().toLowerCase();
        return !normalized.startsWith(RESERVED_HEADER_PREFIX) && !TRANSPORT_HEADERS.has(normalized);
      })
      .map(([name, value]) => [name, String(value)])
  );
}

export type IdentityType = 'user' | 'team' | 'organization' | 'project';

export interface OneClientOptions {
  secret: string;
  baseUrl?: string;
  identity?: string;
  identityType?: IdentityType;
  connectionKeys?: string[];
  /** Also load the platform catalog (available connectors). Defaults to true. */
  fetchConnectors?: boolean;
  /**
   * How long each page of a list read may take, body included: a whole number
   * of milliseconds from 1 to 2^31 - 1. Defaults to `LIST_TIMEOUT_MS` (helpers.ts).
   */
  listTimeoutMs?: number;
}

/**
 * Client for interacting with the One API
 */
export class OneClient {
  private readonly secret: string;
  private readonly baseUrl: string;
  private readonly identity?: string;
  private readonly identityType?: IdentityType;
  private readonly connectionKeys?: string[];
  private readonly fetchConnectors: boolean = true;
  private readonly listTimeoutMs?: number;
  private connections: Connection[] = [];
  private connectors: ConnectionDefinition[] = [];
  private isInitialized = false;
  // Short-lived cache of fetched action details, keyed by action ID. The
  // knowledge digest and a follow-up section/toc/full call both need the same
  // document, so this lets the follow-up reuse it instead of re-fetching.
  private static readonly ACTION_DETAILS_TTL_MS = 5 * 60_000;
  private readonly actionDetailsCache = new Map<string, { details: ActionDetails; expiresAt: number }>();

  constructor(options: OneClientOptions);
  constructor(secret: string, baseUrl?: string);
  constructor(optionsOrSecret: OneClientOptions | string, baseUrl = "https://api.withone.ai") {
    if (typeof optionsOrSecret === 'string') {
      // Legacy constructor: (secret, baseUrl)
      if (!optionsOrSecret?.trim()) {
        throw new Error("One secret is required and cannot be empty");
      }
      this.secret = optionsOrSecret;
      this.baseUrl = baseUrl.replace(/\/$/, '');
    } else {
      // New constructor: (options)
      if (!optionsOrSecret.secret?.trim()) {
        throw new Error("One secret is required and cannot be empty");
      }
      this.secret = optionsOrSecret.secret;
      this.baseUrl = (optionsOrSecret.baseUrl || "https://api.withone.ai").replace(/\/$/, '');
      this.identity = optionsOrSecret.identity;
      this.identityType = optionsOrSecret.identityType;
      this.connectionKeys = optionsOrSecret.connectionKeys;
      this.fetchConnectors = optionsOrSecret.fetchConnectors ?? true;
      // Node runs a timer with any other delay at once, which would fail every list read.
      const listTimeoutMs = optionsOrSecret.listTimeoutMs;
      if (listTimeoutMs !== undefined && !(Number.isInteger(listTimeoutMs) && listTimeoutMs >= 1 && listTimeoutMs <= MAX_TIMER_MS)) {
        throw new Error(`listTimeoutMs must be a whole number of milliseconds from 1 to ${MAX_TIMER_MS}`);
      }
      this.listTimeoutMs = listTimeoutMs;
    }
  }

  /**
   * Initializes the client by fetching connections and available connectors
   * @throws {Error} If initialization fails completely
   */
  async initialize(): Promise<void> {
    if (this.isInitialized) {
      return;
    }

    const results = await Promise.allSettled([
      this.fetchConnections(),
      this.fetchConnectors ? this.fetchConnectionDefinitions() : Promise.resolve(),
    ]);

    const [connectionsResult, connectorsResult] = results;

    if (connectionsResult.status === 'rejected') {
      console.error("Failed to fetch connections:", describeError(connectionsResult.reason));
      this.connections = [];
    }

    if (connectorsResult.status === 'rejected') {
      console.error("Failed to fetch connectors:", describeError(connectorsResult.reason));
      this.connectors = [];
    }

    this.isInitialized = true;
  }

  /**
   * Generates standard headers for API requests
   */
  public generateHeaders(): Record<string, string> {
    return {
      "Content-Type": "application/json",
      "x-one-secret": this.secret,
    };
  }

  /**
   * Fetches user connections from the API
   */
  private async fetchConnections(): Promise<void> {
    try {
      // If connectionKeys is set, not ["*"], and empty → no connections
      if (this.connectionKeys && !this.connectionKeys.includes("*") && this.connectionKeys.length === 0) {
        this.connections = [];
        return;
      }

      const headers = this.generateHeaders();
      const url = `${this.baseUrl}/v1/vault/connections`;

      const additionalParams: Record<string, string> = {};
      if (this.identity) {
        additionalParams.identity = this.identity;
      }
      if (this.identityType) {
        additionalParams.identityType = this.identityType;
      }
      if (this.connectionKeys && !this.connectionKeys.includes("*")) {
        additionalParams.key = this.connectionKeys.join(",");
      }

      this.connections = await fetchPaginatedData<Connection>(
        url,
        headers,
        Object.keys(additionalParams).length > 0 ? additionalParams : undefined,
        this.listTimeoutMs
      );
    } catch (error) {
      console.error("Failed to fetch connections:", describeError(error));
      this.connections = [];
      throw error;
    }
  }

  /**
   * Fetches available connection definitions from the API
   */
  private async fetchConnectionDefinitions(): Promise<void> {
    try {
      const headers = this.generateHeaders();
      const url = `${this.baseUrl}/v1/available-connectors`;
      this.connectors = await fetchPaginatedData<ConnectionDefinition>(url, headers, undefined, this.listTimeoutMs);
    } catch (error) {
      console.error("Failed to fetch connection definitions:", describeError(error));
      this.connectors = [];
      throw error;
    }
  }

  /**
   * Finds the action for each intent, across platforms, in one call: search
   * plus One's decision model, which picks among the candidates.
   * @param requests - One entry per operation, `{ platform, intent }`
   * @param task - The whole task in one line, which helps break ties
   * @param knowledgeAgent - Search the catalog for writing integration code
   *   rather than the one for executing actions
   * @param caller - The MCP client that connected and the model it named,
   *   sent so One records who asked
   * @returns One answer per intent, in the order asked
   * @throws {ToolError} Naming core's reason when it refuses the request
   */
  async findActions(
    requests: FindIntent[],
    task: string | undefined,
    knowledgeAgent: boolean,
    caller: FindCaller = {}
  ): Promise<FoundActions[]> {
    try {
      const response: AxiosResponse<FoundActions[]> = await axios.post(
        `${this.baseUrl}/v1/available-actions/find`,
        { requests, ...(task ? { task } : {}), knowledgeAgent },
        { headers: { ...this.generateHeaders(), ...callerHeaders(caller) } }
      );
      return response.data || [];
    } catch (error) {
      console.error("Error finding actions:", describeError(error));
      throw oneApiError("Failed to find actions", error);
    }
  }

  /**
   * Gets full action details by ID
   * @param actionId - The action ID to get details for
   * @returns The full action object
   * @throws {ToolError} If the action ID is missing or unknown, or the API request fails
   */
  async getActionDetails(actionId: string): Promise<ActionDetails> {
    if (!actionId?.trim()) {
      throw new ToolError("An actionId is required. Use one returned by find_one_actions.");
    }

    const cached = this.actionDetailsCache.get(actionId);
    if (cached && cached.expiresAt > Date.now()) {
      return cached.details;
    }

    try {
      const headers = this.generateHeaders();
      const url = `${this.baseUrl}/v1/knowledge`;
      const params = {
        _id: actionId
      };

      const response: AxiosResponse<{ rows: ActionDetails[] }> = await axios.get(url, {
        headers,
        params
      });

      const actions = response.data?.rows || [];

      if (actions.length === 0) {
        throw new ToolError(`Action ${actionId} not found. Use an actionId returned by find_one_actions.`);
      }

      this.actionDetailsCache.set(actionId, {
        details: actions[0],
        expiresAt: Date.now() + OneClient.ACTION_DETAILS_TTL_MS
      });
      return actions[0];
    } catch (error) {
      if (error instanceof ToolError) {
        throw error;
      }
      console.error("Error fetching action details:", describeError(error));
      throw oneApiError("Failed to fetch action details", error);
    }
  }

  /**
   * Resolves action ids to their metadata (title, method, access and owning
   * platform), so `list_one_integrations` can report each connection's
   * enumerated actions. Ids that fail to resolve or carry no platform are
   * skipped rather than failing the whole call; lookups share the action
   * details cache.
   * @param actionIds - Every action id this server's settings or the key's access names
   * @returns Resolved metadata for every id that resolved
   */
  async resolveActions(actionIds: string[]): Promise<ResolvedAllowedAction[]> {
    const resolved = await Promise.all(
      actionIds.map(async (actionId): Promise<ResolvedAllowedAction | null> => {
        try {
          const action = await this.getActionDetails(actionId);
          if (!action.connectionPlatform) {
            return null;
          }
          return {
            actionId,
            title: action.title,
            method: action.method,
            access: action.access,
            platform: action.connectionPlatform
          };
        } catch (error) {
          console.error(`Failed to resolve allowed action ${actionId}:`, describeError(error));
          return null;
        }
      })
    );

    return resolved.filter((a): a is ResolvedAllowedAction => a !== null);
  }

  /**
   * The key's own access as One enforces it (`GET /v1/access/me`), `null` for
   * a key with no restrictions.
   * @throws When One does not answer it, as an older backend without the route does
   */
  async getOwnAccess(): Promise<KeyAccessDocument | null> {
    const response: AxiosResponse<unknown> = await axios.get(`${this.baseUrl}/v1/access/me`, {
      headers: this.generateHeaders(),
    });
    const body = response.data;
    if (body === null) return null;
    if (typeof body !== 'object' || !('rules' in body || 'methods' in body)) {
      throw new Error('Unexpected answer from /v1/access/me');
    }
    const doc = body as Partial<KeyAccessDocument>;
    return { methods: doc.methods ?? null, rules: doc.rules ?? null };
  }

  /**
   * The person's own level on each connection key (`GET /v1/connections`, the
   * route that carries `viewerAccessLevel`). Empty from an older backend that
   * sends none.
   */
  async listViewerLevels(): Promise<Map<string, ViewerAccessLevel>> {
    const rows = await fetchPaginatedData<{ key: string; viewerAccessLevel?: ViewerAccessLevel }>(
      `${this.baseUrl}/v1/connections`,
      this.generateHeaders(),
      undefined,
      this.listTimeoutMs
    );
    return new Map(rows.flatMap((row) => (row.viewerAccessLevel ? [[row.key, row.viewerAccessLevel] as const] : [])));
  }

  /**
   * Executes a passthrough request to a third-party API through One
   * @param args - The execution arguments containing all request details
   * @returns The platform's response, whatever its status, with the sanitized request config
   * @throws {ToolError} If One refuses the call or cannot be reached
   */
  async executePassthroughRequest(args: ExecuteOneActionArgs, preloadedAction?: ActionDetails): Promise<ExecutePassthroughResponse> {
    const {
      actionId,
      connectionKey,
      data,
      pathVariables,
      queryParams,
      headers,
      isFormData,
      isFormUrlEncoded,
    } = args;

    // Use preloaded action or fetch action details
    const action = preloadedAction ?? await this.getActionDetails(actionId);

    const method = action.method;
    const contentType = isFormData ? 'multipart/form-data' : isFormUrlEncoded ? 'application/x-www-form-urlencoded' : 'application/json';

    // An action's access level describes its declared method, so a request must
    // not ask the platform to perform a different one.
    for (const [name, value] of Object.entries(stripReservedHeaders(headers))) {
      if (METHOD_OVERRIDE_HEADERS.has(name.trim().toLowerCase()) && value.trim().toUpperCase() !== method.toUpperCase()) {
        throw new ToolError(
          `Header ${name.trim()} asks for ${value.trim()}, but this action is a ${method.toUpperCase()} request. Remove the header, or use an action with that method.`
        );
      }
    }

    // Caller-supplied headers are merged first and may adjust things like
    // Content-Type, but they can never override One's own routing and auth
    // headers. Those are applied last, after the connection and action
    // allowlist checks in index.ts have already passed, so an `x-one-*`
    // header in `headers` cannot redirect the call to another connection,
    // action, or secret.
    // Drop One's default Content-Type (any casing) so the caller's choice,
    // merged in below, is not clobbered when the auth headers are applied last.
    const authHeaders = Object.fromEntries(
      Object.entries(this.generateHeaders()).filter(([name]) => name.toLowerCase() !== 'content-type')
    );
    const requestHeaders: Record<string, string> = {
      'Content-Type': contentType,
      ...stripReservedHeaders(headers),
      ...authHeaders,
      'x-one-connection-key': connectionKey,
      'x-one-action-id': action._id,
    };

    // Always substitute: a template sent with its {{placeholders}} unfilled
    // only fails upstream, while this names the variables the path expects.
    const finalActionPath = replacePathVariables(action.path, pathVariables ?? {});

    const normalizedPath = finalActionPath.startsWith('/') ? finalActionPath : `/${finalActionPath}`;
    const url = `${this.baseUrl}/v1/passthrough${normalizedPath}`;

    // This request carries the secret, and the local filters only describe
    // passthrough, so it must not resolve to any other route of the One API.
    if (!new URL(url).pathname.startsWith(new URL(`${this.baseUrl}/v1/passthrough/`).pathname)) {
      throw new ToolError(`Action path ${action.path} does not stay on One's passthrough route, so it was not sent.`);
    }

    let requestData = data;
    if (typeof requestData === 'string') {
      try { requestData = JSON.parse(requestData); } catch {}
    }

    // Check if action has "custom" tag and add connectionKey to body if needed
    const isCustomAction = action.tags?.includes('custom');
    if (isCustomAction && method?.toLowerCase() !== 'get') {
      requestData = {
        ...requestData,
        connectionKey
      };
    }

    const requestConfig: RequestConfig = {
      url,
      method,
      headers: requestHeaders,
      params: queryParams
    };

    if (method?.toLowerCase() !== 'get') {
      if (isFormData) {
        const formData = new FormData();

        if (requestData && typeof requestData === 'object' && !Array.isArray(requestData)) {
          Object.entries(requestData).forEach(([key, value]) => {
            if (typeof value === 'object') {
              formData.append(key, JSON.stringify(value));
            } else {
              formData.append(key, String(value));
            }
          });
        }

        requestConfig.data = formData;
        Object.assign(requestConfig.headers, formData.getHeaders());
      } else if (isFormUrlEncoded) {
        const params = new URLSearchParams();

        if (requestData && typeof requestData === 'object' && !Array.isArray(requestData)) {
          Object.entries(requestData).forEach(([key, value]) => {
            if (typeof value === 'object') {
              params.append(key, JSON.stringify(value));
            } else {
              params.append(key, String(value));
            }
          });
        }

        requestConfig.data = params;
      } else {
        requestConfig.data = requestData;
      }
    }

    const sanitizedConfig = {
      ...requestConfig,
      headers: {
        ...requestConfig.headers,
        'x-one-secret': '***REDACTED***'
      }
    };

    let response: AxiosResponse;
    try {
      // Every status resolves: a platform's 4xx or 5xx is its answer, which
      // the agent reads; only One refusing the call is a tool error.
      response = await axios({ ...requestConfig, validateStatus: () => true });
    } catch (error) {
      console.error("Error executing passthrough request:", describeError(error));
      throw oneApiError("Failed to execute One action", error, true);
    }

    if (response.status >= 400 && !answeredByPlatform(response.headers)) {
      console.error("One refused the passthrough request:", { status: response.status, url: url.split('?')[0], data: summarizeErrorData(response.data) });
      throw oneRefusal("Failed to execute One action", response.status, response.data);
    }

    return {
      responseData: response.data,
      status: response.status,
      requestConfig: sanitizedConfig
    };
  }

  /**
   * Gets the base URL for the One API
   * @returns The base URL for the One API
   */
  getBaseUrl(): string {
    return this.baseUrl;
  }

  /**
   * Gets the current user's connections
   * @returns Array of user connections
   */
  getUserConnections(): Connection[] {
    return [...this.connections];
  }

  /**
   * Refuses a connection key outside this server's scope, set by
   * `ONE_CONNECTION_KEYS` or `ONE_IDENTITY`. The list is loaded once per
   * process, so a key it lacks is checked against a fresh copy before being
   * refused: it may be a connection made since, or the first load may have failed.
   * @param connectionKey - The key the caller asked to run on
   * @throws {ToolError} If the key is out of scope, or the list cannot be read
   */
  async ensureConnectionInScope(connectionKey: string): Promise<void> {
    const keysRestricted = this.connectionKeys !== undefined && !this.connectionKeys.includes('*');
    if (!keysRestricted && !this.identity) return;

    const isLoaded = () => this.connections.some((c) => c.key === connectionKey);
    if (isLoaded()) return;

    const loaded = this.connections;
    try {
      await this.fetchConnections();
    } catch (error) {
      this.connections = loaded;
      throw oneApiError('Could not confirm this connection is available to this server', error);
    }

    if (!isLoaded()) {
      throw new ToolError(
        `Connection key "${connectionKey}" is not one this server may use. Use a connection key from list_one_integrations.`
      );
    }
  }

  /**
   * Gets available connectors/platforms
   * @returns Array of available connection definitions
   */
  getAvailableConnectors(): ConnectionDefinition[] {
    return [...this.connectors];
  }

  /**
   * Checks if the client has been initialized
   */
  isClientInitialized(): boolean {
    return this.isInitialized;
  }

  /**
   * Refreshes connections and connectors data
   */
  async refresh(): Promise<void> {
    await Promise.allSettled([
      this.fetchConnections(),
      this.fetchConnectors ? this.fetchConnectionDefinitions() : Promise.resolve(),
    ]);
  }
}