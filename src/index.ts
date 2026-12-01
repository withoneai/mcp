#!/usr/bin/env node

/**
 * One MCP Server - Main Entry Point
 *
 * This is the main MCP (Model Context Protocol) server implementation for One.
 *
 * @fileoverview Main MCP server implementation with One API integration
 * @author One
 */

import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  ElicitResultSchema,
  ErrorCode,
  McpError,
  ServerNotification,
  ServerRequest,
} from '@modelcontextprotocol/sdk/types.js';
import { RequestHandlerExtra } from '@modelcontextprotocol/sdk/shared/protocol.js';
import { APPROVAL_LEVELS, APPROVAL_TIMEOUT_MS, ApprovalLevel, requireApproval } from './approval.js';
import { OneClient } from './client.js';
import {
  accessRefusal,
  isAccessAllowed,
  isActionAllowed,
  buildIntegrationsResponse,
  describeError,
} from './helpers.js';
import { findOneActions } from './find.js';
import { ActionCancelledError, ToolError, actionCancelledError, toolErrorResult } from './tool-error.js';
import { unpatchedNodeRefusal } from './node-check.js';
import {
  listOneIntegrationsToolConfig,
  findOneActionsToolConfig,
  executeOneActionToolConfig,
  listOneIntegrationsZodSchema,
  findOneActionsZodSchema,
  executeOneActionZodSchema
} from './schemas.js';
import {
  ListOneIntegrationsArgs,
  FindOneActionsArgs,
  ExecuteOneActionArgs,
  ListIntegrationsResponse,
  PermissionLevel,
  ViewerAccessLevel
} from './types.js';
import { z } from 'zod';
import { createRequire } from 'node:module';

const SERVER_NAME = "one-mcp-server";
const SERVER_VERSION: string = createRequire(import.meta.url)('../package.json').version;

const ONE_SECRET = process.env.ONE_SECRET;
if (!ONE_SECRET) {
  console.error("ONE_SECRET environment variable is required");
  process.exit(1);
}

const ONE_BASE_URL = process.env.ONE_BASE_URL || "https://api.withone.ai";
const ONE_IDENTITY = process.env.ONE_IDENTITY;
const ONE_IDENTITY_TYPE = process.env.ONE_IDENTITY_TYPE as 'user' | 'team' | 'organization' | 'project' | undefined;

const ONE_PERMISSIONS: PermissionLevel = (process.env.ONE_PERMISSIONS as PermissionLevel) || "admin";
if (!["read", "write", "admin"].includes(ONE_PERMISSIONS)) {
  console.error(`Invalid ONE_PERMISSIONS value: "${ONE_PERMISSIONS}". Must be one of: read, write, admin`);
  process.exit(1);
}

const ONE_APPROVAL = (process.env.ONE_APPROVAL || "off") as ApprovalLevel;
if (!APPROVAL_LEVELS.includes(ONE_APPROVAL)) {
  console.error(`Invalid ONE_APPROVAL value: "${ONE_APPROVAL}". Must be one of: ${APPROVAL_LEVELS.join(", ")}`);
  process.exit(1);
}

const ONE_CONNECTION_KEYS: string[] = process.env.ONE_CONNECTION_KEYS
  ? process.env.ONE_CONNECTION_KEYS.split(",").map(s => s.trim()).filter(Boolean)
  : ["*"];

const ONE_ACTION_IDS: string[] = process.env.ONE_ACTION_IDS
  ? process.env.ONE_ACTION_IDS.split(",").map(s => s.trim()).filter(Boolean)
  : ["*"];

const ONE_KNOWLEDGE_AGENT: boolean = process.env.ONE_KNOWLEDGE_AGENT === "true";

// eMudhra CA compromise: on a Node without the fix every tool answers this
// instead of calling One (see node-check.ts).
const NODE_REFUSAL = unpatchedNodeRefusal();
if (NODE_REFUSAL) {
  console.error(NODE_REFUSAL);
}

const oneClient = new OneClient({
  secret: ONE_SECRET,
  baseUrl: ONE_BASE_URL,
  identity: ONE_IDENTITY,
  identityType: ONE_IDENTITY_TYPE,
  connectionKeys: ONE_CONNECTION_KEYS,
  // The platform catalog is only listed in knowledge/code-gen mode.
  fetchConnectors: ONE_KNOWLEDGE_AGENT,
});

let oneInitialized = false;
let initializationPromise: Promise<void> | null = null;

const initializeOne = async () => {
  if (oneInitialized) {
    return;
  }

  if (initializationPromise) {
    return initializationPromise;
  }

  initializationPromise = (async () => {
    try {
      await oneClient.initialize();
      oneInitialized = true;
    } catch (error) {
      console.error("Failed to initialize One client:", error);
      initializationPromise = null;
      throw error;
    }
  })();

  return initializationPromise;
};

const server = new McpServer(
  {
    name: SERVER_NAME,
    version: SERVER_VERSION,
  }
);

server.registerTool(
  "list_one_integrations",
  listOneIntegrationsToolConfig,
  async (args: z.infer<typeof listOneIntegrationsZodSchema>) => {
    if (NODE_REFUSAL) return toolErrorResult(new ToolError(NODE_REFUSAL));
    await initializeOne();
    return await handleGetIntegrations(args as ListOneIntegrationsArgs);
  }
);

server.registerTool(
  "find_one_actions",
  findOneActionsToolConfig,
  async (args: z.infer<typeof findOneActionsZodSchema>) => {
    if (NODE_REFUSAL) return toolErrorResult(new ToolError(NODE_REFUSAL));
    await initializeOne();
    return await handleFindOneActions(args as FindOneActionsArgs);
  }
);

if (!ONE_KNOWLEDGE_AGENT) {
  server.registerTool(
    "execute_one_action",
    executeOneActionToolConfig,
    async (args: z.infer<typeof executeOneActionZodSchema>, extra) => {
      if (NODE_REFUSAL) return toolErrorResult(new ToolError(NODE_REFUSAL));
      if (extra.signal.aborted) return toolErrorResult(actionCancelledError(args.actionId));
      await initializeOne();
      return await handleExecuteOneAction(args as ExecuteOneActionArgs, extra);
    }
  );
}

async function handleGetIntegrations(args: ListOneIntegrationsArgs) {
  try {
    // One's answer for the key is the ceiling and this server's settings narrow
    // it. When One does not answer, the settings are the only source and the
    // response says so; with no viewer levels the listing omits them.
    const [server, viewerLevels] = await Promise.all([
      oneClient.getOwnAccess().catch((error): undefined => {
        console.error("Failed to read this key's access:", describeError(error));
        return undefined;
      }),
      oneClient.listViewerLevels().catch((error) => {
        console.error("Failed to read the viewer's access levels:", describeError(error));
        return new Map<string, ViewerAccessLevel>();
      }),
    ]);

    const namedActionIds = new Set(ONE_ACTION_IDS.includes("*") ? [] : ONE_ACTION_IDS);
    for (const rule of server?.rules ?? []) for (const id of rule.actionIds ?? []) namedActionIds.add(id);
    const resolved = await oneClient.resolveActions([...namedActionIds]);

    // Execute mode lists only connections: every connection carries its
    // access, and the full catalog (1000+ platforms) would sit in the agent's
    // context for the rest of the session. Knowledge/code-gen mode also lists
    // available platforms so code can target one that is not connected yet,
    // unless connection keys are scoped.
    const includeAvailable = ONE_KNOWLEDGE_AGENT && ONE_CONNECTION_KEYS.includes("*");
    const structuredResponse: ListIntegrationsResponse = buildIntegrationsResponse(
      oneClient.getUserConnections(),
      {
        permissions: ONE_PERMISSIONS,
        actionIds: ONE_ACTION_IDS,
        connectionKeys: ONE_CONNECTION_KEYS,
        server,
        resolved,
        viewerLevels,
      },
      includeAvailable ? oneClient.getAvailableConnectors() : undefined
    );

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(structuredResponse, null, 2),
        },
      ],
      structuredContent: structuredResponse,
    };
  } catch (error) {
    throw new McpError(
      ErrorCode.InternalError,
      `Failed to retrieve integrations: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }
}

async function handleFindOneActions(args: FindOneActionsArgs) {
  try {
    const text = await findOneActions(args, oneClient, {
      knowledgeAgent: ONE_KNOWLEDGE_AGENT,
      permissions: ONE_PERMISSIONS,
      actionIds: ONE_ACTION_IDS,
      platforms: ONE_CONNECTION_KEYS.includes("*")
        ? null
        : oneClient.getUserConnections().map(c => c.platform),
      baseUrl: oneClient.getBaseUrl(),
      client: server.server.getClientVersion(),
    });

    return {
      content: [
        {
          type: "text" as const,
          text,
        },
      ],
    };
  } catch (error) {
    // A call the agent has to fix goes back to it as a tool error it can read
    // and correct, rather than a protocol failure.
    if (error instanceof ToolError) {
      return toolErrorResult(error);
    }
    throw new McpError(
      ErrorCode.InternalError,
      `Failed to find actions: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }
}

async function handleExecuteOneAction(
  args: ExecuteOneActionArgs,
  extra: RequestHandlerExtra<ServerRequest, ServerNotification>
) {
  let dispatchStarted = false;
  try {
    if (extra.signal.aborted) throw actionCancelledError(args.actionId);
    if (!isActionAllowed(args.actionId, ONE_ACTION_IDS)) {
      throw new ToolError(
        `Action "${args.actionId}" is not one this server may run. Use an action listed in list_one_integrations or returned by find_one_actions.`
      );
    }

    await oneClient.ensureConnectionInScope(args.connectionKey);
    if (extra.signal.aborted) throw actionCancelledError(args.actionId);

    const actionDetails = await oneClient.getActionDetails(args.actionId);
    if (extra.signal.aborted) throw actionCancelledError(args.actionId);

    if (!isAccessAllowed(actionDetails.access, ONE_PERMISSIONS)) {
      throw new ToolError(accessRefusal(args.actionId, actionDetails.access, ONE_PERMISSIONS));
    }

    await requireApproval(
      {
        actionId: args.actionId,
        title: actionDetails.title,
        method: actionDetails.method,
        path: actionDetails.path,
        platform: actionDetails.connectionPlatform ?? args.platform,
        connectionKey: args.connectionKey,
        access: actionDetails.access,
        pathVariables: args.pathVariables,
        queryParams: args.queryParams,
        data: args.data,
      },
      ONE_APPROVAL,
      {
        capabilities: server.server.getClientCapabilities(),
        // Sent as a plain form request, not through elicitInput, which
        // refuses clients that declare elicitation without naming a mode.
        // Tied to the tool call so it travels on the same stream.
        elicit: (params) =>
          server.server.request({ method: "elicitation/create", params }, ElicitResultSchema, {
            timeout: APPROVAL_TIMEOUT_MS,
            relatedRequestId: extra.requestId,
            signal: extra.signal,
          }),
      }
    );

    if (extra.signal.aborted) throw actionCancelledError(args.actionId);

    dispatchStarted = true;
    const result = await oneClient.executePassthroughRequest(args, actionDetails, extra.signal);

    return {
      content: [
        {
          type: "text" as const,
          text: JSON.stringify(result, null, 2),
        },
      ],
      structuredContent: result,
    };
  } catch (error) {
    if (error instanceof ActionCancelledError) return toolErrorResult(error);
    if (extra.signal.aborted) return toolErrorResult(actionCancelledError(args.actionId, dispatchStarted));
    if (error instanceof ToolError) {
      return toolErrorResult(error);
    }
    throw new McpError(
      ErrorCode.InternalError,
      `Failed to execute One action: ${error instanceof Error ? error.message : 'Unknown error'}`
    );
  }
}

async function main() {
  try {
    const transport = new StdioServerTransport();
    await server.connect(transport);
  } catch (error) {
    console.error("Failed to start server:", error);
    process.exit(1);
  }
}

process.on('SIGINT', async () => {
  console.error('Shutting down server...');
  process.exit(0);
});

process.on('SIGTERM', async () => {
  console.error('Shutting down server...');
  process.exit(0);
});

process.on('uncaughtException', (error) => {
  console.error('Uncaught exception:', error);
  process.exit(1);
});

process.on('unhandledRejection', (reason, promise) => {
  console.error('Unhandled rejection at:', promise, 'reason:', reason);
  process.exit(1);
});

main().catch((error) => {
  console.error('Server error:', error);
  process.exit(1);
});
