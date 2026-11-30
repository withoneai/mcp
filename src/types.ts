/**
 * Type definitions for the One MCP Server
 * 
 * This file contains all TypeScript interfaces and types used throughout the application.
 * 
 * @fileoverview Core type definitions for One API integration
 * @author One
 */

/**
 * API response structure for paginated endpoints
 */
export interface PaginatedResponse<T> {
  rows: T[];
  total: number;
  page: number;
  limit: number;
}

/**
 * Definition of an available platform/connector that users can connect to
 */
export interface ConnectionDefinition {
  name: string;
  key: string;
  platform: string;
  platformVersion: string;
  description: string;
  category: string;
  image: string;
  tags: string[];
  oauth: boolean;
  createdAt: number;
  updatedAt: number;
  version: string;
  active: boolean;
  deprecated: boolean;
}

/**
 * Represents an active user connection to a platform
 */
export interface Connection {
  key: string;
  platform: string;
  /** The app's connection definition id, which a per-app key rule matches on. */
  connector?: string;
  tags: string[];
  active: boolean;
}

/**
 * Action details from knowledge endpoint (uses _id)
 */
export interface ActionDetails {
  _id: string;
  title: string;
  tags?: string[];
  knowledge?: string;
  path: string;
  method: string;
  /** One's classification of what the action does. Unset is refused below `admin`. */
  access?: ActionAccess;
  connectionPlatform?: string;
}

/**
 * A single action the current access config permits on a connection, resolved
 * from an allowed action id. Mirrors the One core `GrantedAction` shape.
 */
export interface GrantedAction {
  actionId: string;
  title: string;
  method: string;
  access?: ActionAccess;
}

/**
 * What the agent may run on one connection, in the One core `ConnectionAccess`
 * shape the remote MCP and the CLI report:
 * - `full`: every action on the connection.
 * - `methods`: only these HTTP methods, with the access levels they stand for.
 * - `actions`: only these specific actions.
 */
export type ConnectionAccess =
  | { policy: "full" }
  | { policy: "methods"; methods: string[]; access: ActionAccess[] }
  | { policy: "actions"; actions: GrantedAction[] };

/** An action id resolved to its metadata, with the platform it belongs to. */
export interface ResolvedAllowedAction extends GrantedAction {
  platform: string;
}

/**
 * Where one rule of a key's access applies, as `GET /v1/access/me` reports it:
 * a connection, or, on a key a link invitation minted, an app and every
 * connection of it.
 */
export type KeyAccessRule =
  | ({ type: "connection"; connectionKey: string } & KeyAccessRuleLimits)
  | ({ type: "connectionDefinition"; connectionDefinitionId: string } & KeyAccessRuleLimits);

/** What one rule narrows where it applies. */
export interface KeyAccessRuleLimits {
  /** Overrides the document's `methods` there. */
  methods?: string[];
  /** Narrows it to these actions. */
  actionIds?: string[];
}

/**
 * The key's access as One enforces it. `rules: null` reaches every connection
 * and `[]` none; `methods: null` allows every method.
 */
export interface KeyAccessDocument {
  methods: string[] | null;
  rules: KeyAccessRule[] | null;
}

/** The person's own level on a connection, from their share or App Controls. */
export type ViewerAccessLevel = "none" | "read" | "write" | "read_write" | "full" | "custom";

/** The consent page's name for what a connection allows. */
export type AccessLevel = "full" | "read-write" | "read-only" | "write-only" | "custom" | "none";

/**
 * Arguments for list_one_integrations tool
 */
export interface ListOneIntegrationsArgs { }

/**
 * Action object structure for create_one_request tool
 */
export interface ActionObject {
  _id: string;
  path: string;
  method: string;
  tags?: string[];
}

/**
 * Arguments for create_one_request tool
 */
export interface ExecuteOneActionArgs {
  platform: string;
  actionId: string;
  connectionKey: string;
  data?: any,
  pathVariables?: Record<string, string | number | boolean>,
  queryParams?: Record<string, any>,
  headers?: Record<string, any>,
  isFormData?: boolean;
  isFormUrlEncoded?: boolean;
}

/**
 * HTTP request configuration for axios
 */
export interface RequestConfig {
  url: string;
  method: string;
  headers: Record<string, string>;
  params?: Record<string, string>;
  data?: unknown;
}

/**
 * Sanitized version of request config with sensitive data redacted
 */
export interface SanitizedRequestConfig {
  url: string;
  method: string;
  headers: Record<string, string>;
  params?: Record<string, string>;
  data?: unknown;
}

/**
 * Response from executePassthroughRequest
 */
export interface ExecutePassthroughResponse {
  [x: string]: unknown;
  /** First, so a client that cuts long output short still shows the payload. */
  responseData: unknown;
  /** The platform's HTTP status; a 4xx or 5xx is the platform's answer, not a failed tool call. */
  status: number;
  requestConfig: SanitizedRequestConfig;
}

/**
 * Structured response for list_one_integrations tool
 */
export interface ListIntegrationsResponse {
  [x: string]: unknown;
  connections: Array<{
    platform: string;
    key: string;
    tags: string[];
    access: ConnectionAccess & { level: AccessLevel };
    /** Absent when One does not report the person's level. */
    viewerAccessLevel?: ViewerAccessLevel;
    /** What a call may really do: `access` held to `viewerAccessLevel`. */
    effectiveLevel?: AccessLevel;
  }>;
  /** `server` when One reported the key's access, `local` when only this server's settings shaped it. */
  accessSource: "server" | "local";
  /** Allowlisted action ids that could not be resolved, so none is dropped silently. */
  unresolvedActionIds?: string[];
  accessHint?: string;
  /** Only in knowledge/code-gen mode (ONE_KNOWLEDGE_AGENT). */
  availablePlatforms?: Array<{
    platform: string;
    name: string;
    category: string;
  }>;
  summary: {
    connectedCount: number;
    /** Only in knowledge/code-gen mode (ONE_KNOWLEDGE_AGENT). */
    availableCount?: number;
  };
}

export type PermissionLevel = "read" | "write" | "admin";

/** One's classification of what an action does, whatever its HTTP method. */
export type ActionAccess = "read" | "write" | "delete";

/** One operation an agent wants done on one platform. */
export interface FindIntent {
  platform: string;
  intent: string;
}

/** An action in a find answer, as core returns it. */
export interface FoundAction {
  systemId: string;
  title: string;
  key: string;
  method: string;
  path: string;
  tags: string[];
  /** One's classification of what the action does. Unset is refused below `admin`. */
  access?: ActionAccess;
  knowledge?: string;
}

/** How core reached an intent's answer. */
export type FindSelector = 'model' | 'search_order' | 'none_fit' | 'unknown_platform';

/** Core's answer for one intent of `POST /v1/available-actions/find`. */
export interface FoundActions extends FindIntent {
  /** The actions to use: the pick, and any needed beside it. */
  selected: FoundAction[];
  /** Needed beside the pick, but left undocumented. */
  alsoSelected?: FoundAction[];
  /** A substitute for the pick when the model was unsure: one or the other, never both. */
  runnerUp?: FoundAction;
  /** Other candidates, undocumented. */
  alternatives: FoundAction[];
  selector: FindSelector;
  confidence?: number;
  /** With `unknown_platform`: the platforms the intent may have meant, closest first. */
  suggestions?: string[];
}

/** One `load` entry of the find tool. */
export interface FindLoadArgs {
  action_id: string;
  section?: string;
  full?: boolean;
  toc?: boolean;
}

/** Arguments of the `find_one_actions` tool: `requests` or `load`, never both. */
export interface FindOneActionsArgs {
  requests?: FindIntent[];
  task?: string;
  load?: FindLoadArgs[];
  ai_model?: string;
}
