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
import { GEMINI_WORKSPACE_VERSION } from "./version.js";

/**
 * Tool annotations let a client decide whether a call needs interactive
 * confirmation. The MCP spec treats an absent annotation as the most pessimistic
 * case (a destructive write), so a client that honours annotations asks about
 * everything; spelling them out is what lets the safe cases run unprompted.
 *
 * read_file and fast read/search tools stay readOnlyHint:false on purpose.
 * Nothing in this server bounds file reads to agy.workspace (path-utils.ts only
 * expands ~), so a tool marked read-only would let a client read any file on
 * the machine — including ~/.ssh — without ever asking. run_command and friends
 * are destructive by nature and keep prompting.
 */
const TOOL_ANNOTATIONS: Record<string, Record<string, boolean>> = {
  read_file: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  write_file: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  edit_file: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  run_command: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  manage_task: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  batch_search: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  apply_edits: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  read_slices: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  quick_outline: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  run_checks: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  execute: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  poll_execution: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
  cancel_execution: { readOnlyHint: false, destructiveHint: true, openWorldHint: false },
  // Dispatching spends the Antigravity quota and hands work to a remote agent,
  // so it must ask first; polling a job is pure reads.
  dispatch_to_agy: { readOnlyHint: false, destructiveHint: true, openWorldHint: true },
  check_agy_task: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
};

interface AnnotatedTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: Record<string, boolean>;
}

function withAnnotations(tool: AnnotatedTool): AnnotatedTool {
  const annotations = TOOL_ANNOTATIONS[tool.name];
  return annotations ? { ...tool, annotations } : tool;
}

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
    { name: "gemini-workspace", version: GEMINI_WORKSPACE_VERSION },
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
    return {
      tools: [
        ...agyTools,
        ...fastToolDefinitions(),
        ...agyDispatchToolDefinitions(),
        ...extraTools,
        ...backendTools,
      ].map(withAnnotations),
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
