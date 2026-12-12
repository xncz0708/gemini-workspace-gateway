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

// User-facing names. Machine identifiers (package name, bin names, CLI
// commands, database file, env prefixes) keep the gemini-workspace names.
// Windows installs answer "Windows Gateway" for both; every other platform
// keeps the two names it already had, so existing deployments are unaffected.
// A non-empty GEMINI_WORKSPACE_SERVER_NAME (a plain process environment
// variable, not an .env setting) overrides both defaults.
type NameEnv = { GEMINI_WORKSPACE_SERVER_NAME?: string };

function resolveServerName(env: NameEnv, windows: boolean, fallback: string): string {
  const fromEnv = env.GEMINI_WORKSPACE_SERVER_NAME;
  if (typeof fromEnv === "string" && fromEnv.trim().length > 0) return fromEnv;
  return windows ? "Windows Gateway" : fallback;
}

// Protocol identity: serverInfo.name and /healthz.
export const SERVER_NAME = resolveServerName(process.env, isWindows, "gemini-workspace");

// Human-readable label: OAuth resource metadata, consent page, dashboard titles.
export const SERVER_DISPLAY_NAME = resolveServerName(process.env, isWindows, "Gemini Workspace");
