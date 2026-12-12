import { isJsonString } from "./json-value.js";
import { isWindows } from "./platform/paths.js";
import { createRequire } from "node:module";

const require = createRequire(import.meta.url);

// SAFETY: The surrounding checks or construction already match this type.
const packageJson = require("../package.json") as { version?: unknown };

if (!isJsonString(packageJson.version) || !packageJson.version) {
  throw new Error("Gemini Workspace package version is missing.");
}

export const GEMINI_WORKSPACE_VERSION = packageJson.version;

// User-facing display name. Machine identifiers (package name, bin names, CLI
// commands, database file, env prefixes) keep the gemini-workspace names.
// Windows installs default to "Windows Gateway"; every other platform keeps
// upstream's "gemini-workspace" so existing deployments are unaffected. A
// non-empty GEMINI_WORKSPACE_SERVER_NAME (a plain process environment
// variable, not an .env setting) overrides either default.
export function resolveServerDisplayName(
  env: { GEMINI_WORKSPACE_SERVER_NAME?: string } = process.env,
  windows: boolean = isWindows,
): string {
  const fromEnv = env.GEMINI_WORKSPACE_SERVER_NAME;
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) return fromEnv;
  return windows ? "Windows Gateway" : "gemini-workspace";
}

export const SERVER_DISPLAY_NAME = resolveServerDisplayName();
