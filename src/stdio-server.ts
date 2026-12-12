import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { AgyBridge, buildServerInstructions, type BridgeToolCallResult } from "./agy-bridge.js";
import {
  agyDispatchToolDefinitions,
  buildAgyDispatchInstructions,
  callAgyDispatchTool,
  isAgyDispatchTool,
} from "./agy-dispatch.js";
import { CodeModeManager, codeModeToolDefinitions } from "./code-mode.js";
import type { ServerConfig } from "./config.js";
import { callFastTool, fastToolDefinitions, isFastTool } from "./fast-tools.js";
import {
  buildBackendsInstructions,
  type BackendDefinition,
  type McpBackends,
} from "./mcp-backends.js";
import { discoverLocalSkills, formatSkillsForInstructions } from "./skills.js";
import { filterToolsForExposure, withToolAnnotations } from "./tool-annotations.js";
import { GEMINI_WORKSPACE_VERSION, SERVER_DISPLAY_NAME } from "./version.js";

export interface StdioServerOptions {
  config: ServerConfig;
  bridge: AgyBridge;
  codeMode?: CodeModeManager;
  /**
   * Optional aggregated external backends. Absent means the stdio entry runs
   * with built-in tools only — that keeps existing tests and embedders working
   * without a backend config file.
   */
  backends?: McpBackends;
  /**
   * Backend definitions, used only to emit cost/routing guidance. Optional so
   * tests that construct a server without a config still work.
   */
  backendDefs?: BackendDefinition[];
  /**
   * Stable pseudo-session id. stdio is one client per process, so every call
   * shares a single session entry in the bridge.
   */
  sessionId?: string;
}

/**
 * Builds the same MCP `Server` that `createServer()` mounts on `/mcp`, but with
 * no HTTP layer and no OAuth: a stdio client spawns this process and owns it.
 *
 * Kept side-effect free (no transport, no config loading) so it can be driven
 * directly from tests through an in-memory transport pair.
 */
export function createStdioMcpServer(options: StdioServerOptions): Server {
  const { config, bridge, codeMode, sessionId = "stdio", backends, backendDefs } = options;

  const discoveredSkills = discoverLocalSkills(config.skills);
  const instructions = buildServerInstructions(config.agy.holdMs, {
    skillsSection: formatSkillsForInstructions(discoveredSkills),
    codeModeEnabled: Boolean(codeMode),
    agyDispatchSection: buildAgyDispatchInstructions(),
    backendsSection: backends ? buildBackendsInstructions(backendDefs ?? []) : "",
  });

  const server = new Server(
    { name: SERVER_DISPLAY_NAME, version: GEMINI_WORKSPACE_VERSION },
    { capabilities: { tools: {} }, instructions },
  );

  server.setRequestHandler(ListToolsRequestSchema, async () => {
    const agyTools = await bridge.listTools();
    const extraTools = codeMode ? codeModeToolDefinitions(config.agy.holdMs) : [];
    let backendTools: Awaited<ReturnType<McpBackends["listToolsSafe"]>> = [];
    if (backends) {
      try {
        backendTools = await backends.listToolsSafe();
      } catch {
        // Aggregation must never fail the list request.
      }
    }
    const annotatedTools = [
      ...agyTools,
      ...fastToolDefinitions(),
      ...agyDispatchToolDefinitions(),
      ...extraTools,
      ...backendTools,
    ].map((tool) => withToolAnnotations(tool));
    return {
      tools: filterToolsForExposure(annotatedTools, { codeModeEnabled: Boolean(codeMode) }),
    };
  });

  server.setRequestHandler(CallToolRequestSchema, async (callReq) => {
    const { name, arguments: rawToolArgs } = callReq.params;
    const toolArgs = rawToolArgs as Record<string, unknown> | undefined;
    let result: BridgeToolCallResult;

    try {
      if (codeMode?.isCodeModeTool(name)) {
        result = await codeMode.callTool(sessionId, name, toolArgs);
      } else if (isFastTool(name)) {
        result = await callFastTool(name, toolArgs);
      } else if (isAgyDispatchTool(name)) {
        result = await callAgyDispatchTool(name, toolArgs);
      } else if (backends?.owns(name)) {
        result = await backends.callTool(name, toolArgs);
      } else {
        result = await bridge.callTool(sessionId, name, toolArgs);
      }
    } catch (error) {
      result = {
        content: [
          {
            type: "text" as const,
            text: error instanceof Error ? error.message : String(error),
          },
        ],
        isError: true,
      };
    }

    return result;
  });

  return server;
}
