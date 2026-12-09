/**
 * Shared MCP Tool Annotations for both HTTP (/mcp) and stdio servers.
 *
 * The MCP spec treats absent annotations as the most pessimistic case
 * (destructive write), causing clients like Gemini Web to prompt on every tool.
 * Explicitly annotating read-only vs. mutating tools lets clients skip redundant
 * prompts for pure reads while keeping confirmation on writes and shell execution.
 *
 * Set GEMINI_WORKSPACE_STRICT_READ_PROMPTS=1 if you want unbounded filesystem
 * read/search tools (read_file, batch_search, read_slices, quick_outline) to
 * keep readOnlyHint: false.
 */

export interface McpToolAnnotations {
  readOnlyHint: boolean;
  destructiveHint: boolean;
  idempotentHint?: boolean;
  openWorldHint: boolean;
}

export interface AnnotatableTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpToolAnnotations;
}

const READ_ONLY: McpToolAnnotations = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const SAFE_LOCAL_UI: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const LOCAL_WRITE: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: false,
};

const OPEN_WORLD_EXEC: McpToolAnnotations = {
  readOnlyHint: false,
  destructiveHint: true,
  openWorldHint: true,
};

const ALWAYS_READ_ONLY_TOOLS = new Set([
  "poll_execution",
  "check_agy_task",
  "take_screenshot",
  "get_screen_info",
  "get_active_window",
  "read_clipboard",
  "inspect_desktop_overview",
  "get_system_telemetry",
  "get_screen_brightness",
]);

const FILESYSTEM_READ_TOOLS = new Set([
  "read_file",
  "batch_search",
  "read_slices",
  "quick_outline",
  "inspect_paths",
]);

const COLLAPSE_KEEP_MUTATING_TOOLS = new Set([
  "execute",
  "cancel_execution",
  "dispatch_to_agy",
]);

const SAFE_UI_TOOLS = new Set([
  "focus_window",
  "move_mouse",
  "copy_to_clipboard",
  "maximize_window",
  "minimize_window",
  "show_desktop_notification",
  "open_system_setting",
  "set_screen_brightness",
  "speak_to_user",
]);

const OPEN_WORLD_TOOLS = new Set([
  "run_command",
  "apply_edits",
  "run_checks",
  "execute",
  "dispatch_to_agy",
]);

export function strictReadPromptsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.GEMINI_WORKSPACE_STRICT_READ_PROMPTS?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function collapseMutatingToolsEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
  const raw = env.GEMINI_WORKSPACE_COLLAPSE_MUTATING_TOOLS?.trim().toLowerCase();
  return raw === "1" || raw === "true" || raw === "yes";
}

export function filterToolsForExposure<T extends AnnotatableTool>(
  tools: T[],
  options: { codeModeEnabled: boolean; env?: NodeJS.ProcessEnv },
): T[] {
  const env = options.env ?? process.env;
  if (!options.codeModeEnabled || !collapseMutatingToolsEnabled(env)) {
    return tools;
  }
  return tools.filter((tool) => {
    const ann = tool.annotations ?? getToolAnnotations(tool.name, env);
    return ann.readOnlyHint === true || COLLAPSE_KEEP_MUTATING_TOOLS.has(tool.name);
  });
}

export function getToolAnnotations(
  toolName: string,
  env: NodeJS.ProcessEnv = process.env,
): McpToolAnnotations {
  if (ALWAYS_READ_ONLY_TOOLS.has(toolName)) return { ...READ_ONLY };
  if (FILESYSTEM_READ_TOOLS.has(toolName)) {
    return strictReadPromptsEnabled(env) ? { ...LOCAL_WRITE } : { ...READ_ONLY };
  }
  if (SAFE_UI_TOOLS.has(toolName)) return { ...SAFE_LOCAL_UI };
  if (OPEN_WORLD_TOOLS.has(toolName)) return { ...OPEN_WORLD_EXEC };
  return { ...LOCAL_WRITE };
}

export function withToolAnnotations<T extends AnnotatableTool>(
  tool: T,
  env: NodeJS.ProcessEnv = process.env,
): T & { annotations: McpToolAnnotations } {
  return {
    ...tool,
    annotations: getToolAnnotations(tool.name, env),
  };
}
