/**
 * mcp-backends — aggregate external MCP servers behind the single gemini-workspace door.
 *
 * Design constraints (all hard requirements):
 *   1. A backend that is missing / broken / hung MUST NOT affect gateway startup,
 *      OAuth responses, or the tools of the other backends. Every entry point
 *      swallows its own errors and degrades to a readable `isError` result.
 *   2. Child processes are REUSED across calls. They are NOT torn down when an
 *      HTTP response closes — Tailscale Funnel serves short-lived requests, so
 *      tying lifecycle to `res.on("close")` would cold-start Python on every
 *      single tool call and would kill in-flight calls during concurrency.
 *      Recycle on idle timeout (default 10 min) and on SIGINT/SIGTERM.
 *   3. Never expose a backend's entire tool surface. Only `expose` (an explicit
 *      allow-list) is published, and `deny` is enforced in code so upstream
 *      releases can never silently widen the surface.
 *   4. Proxy env vars are scrubbed from the child environment. The gateway runs
 *      under WSL NAT where a stray HTTP(S)_PROXY would blackhole loopback calls.
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { SSEClientTransport } from "@modelcontextprotocol/sdk/client/sse.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import { parse as parseJsonc } from "jsonc-parser";
import { spawn } from "node:child_process";
import { isWindows } from "./platform/paths.js";
import { resolveStdioInvocation } from "./platform/spawn-utils.js";
import { terminateWindowsPid } from "./platform/process-tree.js";
import { existsSync, readFileSync } from "node:fs";
import { isAbsolute } from "node:path";

/** A tool as published to the gateway's MCP clients. */
export interface ExposedBackendTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
}

/** Wire shape of a tool call result, matching AgyBridge's contract. */
export interface BackendToolCallResult {
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
  [key: string]: unknown;
}

type BackendKind = "stdio" | "http" | "sse";
type BackendHealth = "unknown" | "ready" | "unavailable" | "disabled";

export interface BackendDefinition {
  /** Stable id, used in logs and in the `name` prefix of published tools. */
  id: string;
  /** Optional human label used in tool descriptions. */
  label?: string;
  /**
   * Per-tool label overrides. Tools listed here get `[label]` instead of the
   * backend-wide `label`. Use it to distinguish cost profiles inside one
   * backend: e.g. desktop I/O that only burns the caller's own quota vs tools
   * that actually hand work to an external model and burn ITS quota.
   */
  toolLabels?: Record<string, string>;
  enabled: boolean;
  transport: BackendKind;
  /** stdio: executable path. */
  command?: string;
  /** stdio: argv. */
  args?: string[];
  /** stdio + http: working directory. For stdio this also fixes the child's
   *  own `os.getcwd()` semantics, which some servers use as a base dir. */
  cwd?: string;
  /** http / sse: absolute URL. */
  url?: string;
  /** Extra env for the child process (stdio only). */
  env?: Record<string, string>;
  /** Per-call timeout in ms. Defaults to `defaultTimeoutMs` from the gateway config. */
  timeoutMs?: number;
  /** Allow-list. Empty means "publish nothing" — this is deliberate: an empty
   *  list must never be interpreted as "publish everything". */
  expose?: string[];
  /** Hard deny-list, enforced regardless of `expose`. Use for tools that are
   *  duplicated by the gateway itself or that must never be reachable. */
  deny?: string[];
}

interface BackendRuntime {
  def: BackendDefinition;
  health: BackendHealth;
  client?: Client;
  transport?: Transport;
  /** Cached tool list; cleared when the process dies. */
  tools?: ExposedBackendTool[];
  /** In-flight connect promise so concurrent calls share one handshake. */
  connecting?: Promise<Client | undefined>;
  /** Wall-clock of last successful use, drives idle recycling. */
  lastUsedAt: number;
  /** Consecutive failures, drives exponential cooldown. */
  failures: number;
  /** No connection attempts before this timestamp. */
  cooldownUntil: number;
  idleTimer?: NodeJS.Timeout;
}

interface GatewayTuning {
  defaultTimeoutMs?: number;
  idleRecycleMs?: number;
}

interface BackendsFile {
  gateway?: GatewayTuning;
  backends?: BackendDefinition[];
}

/** Parsed config: definitions plus optional gateway-wide tuning. */
export interface BackendsConfig {
  definitions: BackendDefinition[];
  defaultTimeoutMs?: number;
  idleRecycleMs?: number;
}

const IDLE_RECYCLE_MS = 10 * 60 * 1000;
const LIST_TOOLS_TIMEOUT_MS = 5_000;
const COOLDOWN_STEPS_MS = [30_000, 60_000, 120_000, 300_000];
const MAX_TOOL_DESCRIPTION_CHARS = 1_024;

/** Env keys that must never leak into a child process (both cases). */
const PROXY_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "NO_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "no_proxy",
];

function log(message: string): void {
  // Kept on stderr so a stdio backend's own stdout framing can never be
  // corrupted by gateway chatter.
  process.stderr.write(`[mcp-backends] ${message}\n`);
}

function nowMs(): number {
  return Date.now();
}

function numberOrUndefined(value: unknown): number | undefined {
  return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** Strip proxy vars, then layer the backend's own env on top. */
function buildChildEnv(extra: Record<string, string> | undefined): Record<string, string> {
  const base: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value === undefined) continue;
    if (PROXY_KEYS.some((name) => name.toLowerCase() === key.toLowerCase())) continue;
    if (isWindows && key.toLowerCase() === "wslenv") continue;
    if (key.toUpperCase() === "GEMINI_WORKSPACE_OAUTH_OWNER_TOKEN") continue;
    base[key] = value;
  }
  // Keep loopback explicitly exempt so any tool that does consult a proxy
  // config still talks to 127.0.0.1 directly.
  base.NO_PROXY = "127.0.0.1,localhost";
  base.no_proxy = "127.0.0.1,localhost";
  base.PYTHONIOENCODING = "utf-8";
  base.PYTHONUNBUFFERED = "1";
  const wslForward = new Set<string>(["PYTHONIOENCODING", "PYTHONUNBUFFERED"]);
  if (base.GEMINI_WORKSPACE_BRIDGE_PLUGINS) wslForward.add("GEMINI_WORKSPACE_BRIDGE_PLUGINS");
  if (extra) {
    for (const [key, value] of Object.entries(extra)) {
      if (PROXY_KEYS.some((name) => name.toLowerCase() === key.toLowerCase())) continue;
      if (isWindows && key.toLowerCase() === "wslenv") continue;
      base[key] = value;
      wslForward.add(key);
    }
  }
  if (isWindows) return base;
  const existingWslEnv = (base.WSLENV ?? "").split(":").filter(Boolean);
  const existingNames = new Set(existingWslEnv.map((entry) => entry.split("/")[0]));
  for (const key of wslForward) {
    if (!existingNames.has(key)) existingWslEnv.push(key);
  }
  if (existingWslEnv.length > 0) base.WSLENV = existingWslEnv.join(":");
  return base;
}

function withTimeout<T>(promise: Promise<T>, ms: number, label: string): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const timer = setTimeout(() => {
      reject(new Error(`${label} timed out after ${ms}ms`));
    }, ms);
    timer.unref?.();
    promise.then(
      (value) => {
        clearTimeout(timer);
        resolve(value);
      },
      (error) => {
        clearTimeout(timer);
        reject(error);
      },
    );
  });
}

/** Normalize a tool's inputSchema into a plain JSON-schema object. */
function normalizeSchema(raw: unknown): Record<string, unknown> {
  if (!raw || typeof raw !== "object") return { type: "object", properties: {} };
  const schema = raw as Record<string, unknown>;
  if (typeof schema.type !== "string") schema.type = "object";
  if (!schema.properties) schema.properties = {};
  return schema;
}

export interface CompressedScreenshot {
  data: Buffer;
  mimeType: string;
  width: number;
  height: number;
}

export type ScreenshotCompressor = (pngBytes: Buffer) => Promise<CompressedScreenshot | null>;

const SCREENSHOT_TOOLS = new Set(["take_screenshot", "inspect_desktop_overview"]);
const SCREENSHOT_COMPRESS_THRESHOLD_BYTES = 120 * 1024;
const SCREENSHOT_MAX_WIDTH = 1280;
const SCREENSHOT_JPEG_QUALITY = 75;
const SCREENSHOT_COMPRESS_TIMEOUT_MS = 2_000;
const DEFAULT_IMAGE_PYTHON = isWindows ? "python.exe" : "python3";

/**
 * Interpreter used for the in-process JPEG re-compression of PNG screenshots.
 * On Windows "python3" resolves to the Microsoft Store alias stub rather than a
 * working interpreter, and absolute override paths use drive letters — so the
 * existence guard must check any absolute path, not just POSIX-leading-slash ones.
 */
export function resolveImagePython(env: NodeJS.ProcessEnv = process.env): string | null {
  const pyExe = env.GEMINI_WORKSPACE_IMAGE_PYTHON?.trim() || DEFAULT_IMAGE_PYTHON;
  if (isAbsolute(pyExe) && !existsSync(pyExe)) return null;
  return pyExe;
}

const PILLOW_COMPRESS_SCRIPT = [
  "import base64, io, json, sys",
  "from PIL import Image",
  "raw = sys.stdin.buffer.read()",
  "img = Image.open(io.BytesIO(raw))",
  "w, h = img.size",
  `max_w = ${SCREENSHOT_MAX_WIDTH}`,
  "if w > max_w:",
  "    h = max(1, round(h * max_w / w))",
  "    w = max_w",
  "    img = img.resize((w, h), Image.Resampling.LANCZOS)",
  "if img.mode != 'RGB':",
  "    img = img.convert('RGB')",
  "out = io.BytesIO()",
  `img.save(out, format='JPEG', quality=${SCREENSHOT_JPEG_QUALITY}, optimize=True)`,
  "sys.stdout.write(json.dumps({'width': w, 'height': h, 'b64': base64.b64encode(out.getvalue()).decode('ascii')}))",
].join("\n");

async function defaultCompressScreenshot(rawBytes: Buffer): Promise<CompressedScreenshot | null> {
  const pyExe = resolveImagePython();
  if (!pyExe) return null;

  return new Promise((resolve) => {
    let proc: ReturnType<typeof spawn>;
    try {
      proc = spawn(pyExe, ["-c", PILLOW_COMPRESS_SCRIPT], {
        env: buildChildEnv(undefined),
        windowsHide: true,
        stdio: ["pipe", "pipe", "pipe"],
      });
    } catch {
      resolve(null);
      return;
    }

    let out = "";
    let settled = false;
    const finish = (val: CompressedScreenshot | null) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(val);
    };

    const timer = setTimeout(() => {
      try {
        proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      finish(null);
    }, SCREENSHOT_COMPRESS_TIMEOUT_MS);
    timer.unref?.();

    proc.stdout?.on("data", (chunk: Buffer) => {
      if (out.length < 4 * 1024 * 1024) out += chunk.toString("utf8");
    });
    proc.on("error", () => finish(null));
    proc.on("close", (code) => {
      if (code !== 0 || !out.trim()) {
        finish(null);
        return;
      }
      try {
        const parsed = JSON.parse(out) as { width?: number; height?: number; b64?: string };
        if (typeof parsed.b64 !== "string" || !parsed.b64) {
          finish(null);
          return;
        }
        const buf = Buffer.from(parsed.b64, "base64");
        finish({
          data: buf,
          mimeType: "image/jpeg",
          width: typeof parsed.width === "number" ? parsed.width : 0,
          height: typeof parsed.height === "number" ? parsed.height : 0,
        });
      } catch {
        finish(null);
      }
    });

    proc.stdin?.on("error", () => finish(null));
    proc.stdin?.end(rawBytes);
  });
}

async function compressBase64ImageIfSmaller(
  b64: string,
  compressor: ScreenshotCompressor,
): Promise<{
  b64: string;
  mimeType: string;
  originalBytes: number;
  compressedBytes: number;
  width: number;
  height: number;
} | null> {
  const rawBuf = Buffer.from(b64, "base64");
  if (rawBuf.length <= SCREENSHOT_COMPRESS_THRESHOLD_BYTES) return null;

  let compressed: CompressedScreenshot | null = null;
  try {
    compressed = await withTimeout(
      compressor(rawBuf),
      SCREENSHOT_COMPRESS_TIMEOUT_MS,
      "screenshot-compress",
    );
  } catch {
    return null;
  }

  if (!compressed || compressed.data.length === 0 || compressed.data.length >= rawBuf.length) {
    return null;
  }
  return {
    b64: compressed.data.toString("base64"),
    mimeType: compressed.mimeType,
    originalBytes: rawBuf.length,
    compressedBytes: compressed.data.length,
    width: compressed.width,
    height: compressed.height,
  };
}

export async function maybeCompressScreenshotResult(
  toolName: string,
  result: BackendToolCallResult,
  compressor: ScreenshotCompressor = defaultCompressScreenshot,
): Promise<BackendToolCallResult> {
  if (result.isError || !SCREENSHOT_TOOLS.has(toolName)) return result;

  const updatedContent = await Promise.all(
    result.content.map(async (block) => {
      if (block.type !== "text" || !block.text.trim().startsWith("{")) return block;
      let parsed: Record<string, unknown>;
      try {
        parsed = JSON.parse(block.text) as Record<string, unknown>;
      } catch {
        return block;
      }
      if (typeof parsed.image_b64 !== "string" || !parsed.image_b64) return block;
      if (parsed.image_format === "image/jpeg") return block;

      const compressed = await compressBase64ImageIfSmaller(parsed.image_b64, compressor);
      if (!compressed) return block;

      // Preserve original width/height/screen_resolution so mouse coordinate math stays physical.
      const next: Record<string, unknown> = {
        ...parsed,
        image_b64: compressed.b64,
        image_format: compressed.mimeType,
        compressed_width: compressed.width,
        compressed_height: compressed.height,
        original_bytes: compressed.originalBytes,
        compressed_bytes: compressed.compressedBytes,
        note:
          `Screenshot compressed to JPEG (${compressed.width}x${compressed.height}, `
          + `${Math.round(compressed.compressedBytes / 1024)} KB from ${Math.round(compressed.originalBytes / 1024)} KB). `
          + "Mouse actions still use physical screen coordinates (width/height/screen_resolution).",
      };
      return { type: "text" as const, text: JSON.stringify(next) };
    }),
  );

  return { ...result, content: updatedContent };
}

export class McpBackends {
  private readonly runtimes: BackendRuntime[] = [];
  private readonly byTool = new Map<string, BackendRuntime>();
  private readonly defaultTimeoutMs: number;
  private readonly idleRecycleMs: number;
  private readonly screenshotCompressor: ScreenshotCompressor;
  private disposed = false;

  constructor(options: {
    definitions: BackendDefinition[];
    defaultTimeoutMs?: number;
    idleRecycleMs?: number;
    screenshotCompressor?: ScreenshotCompressor;
  }) {
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? 120_000;
    this.idleRecycleMs = options.idleRecycleMs ?? IDLE_RECYCLE_MS;
    this.screenshotCompressor = options.screenshotCompressor ?? defaultCompressScreenshot;
    for (const def of options.definitions) {
      const enabled = def.enabled !== false;
      this.runtimes.push({
        def,
        health: enabled ? "unknown" : "disabled",
        lastUsedAt: 0,
        failures: 0,
        cooldownUntil: 0,
      });
      if (!enabled) {
        log(`backend "${def.id}" is disabled in config`);
      }
    }
  }

  /**
   * Load definitions from a JSONC file. Any parse/read failure yields an empty
   * list rather than an exception — the gateway must still start.
   */
  static loadConfig(path: string): BackendsConfig {
    const empty: BackendsConfig = { definitions: [] };
    try {
      const text = readFileSync(path, "utf8");
      const parsed = parseJsonc(text, [], { allowTrailingComma: true, disallowComments: false }) as
        | BackendsFile
        | undefined;
      const list = parsed?.backends;
      if (!Array.isArray(list)) {
        log(`config ${path} has no "backends" array; aggregator starts empty`);
        return empty;
      }
      const valid: BackendDefinition[] = [];
      for (const raw of list) {
        if (!raw || typeof raw !== "object") continue;
        const def = raw as BackendDefinition;
        if (typeof def.id !== "string" || !def.id.trim()) {
          log(`skipping backend without a usable id: ${JSON.stringify(raw).slice(0, 120)}`);
          continue;
        }
        const kind = def.transport;
        if (kind !== "stdio" && kind !== "http" && kind !== "sse") {
          log(`backend "${def.id}" has unsupported transport "${String(kind)}"`);
          continue;
        }
        valid.push(def);
      }
      const tuning = parsed?.gateway ?? {};
      return {
        definitions: valid,
        defaultTimeoutMs: numberOrUndefined(tuning.defaultTimeoutMs),
        idleRecycleMs: numberOrUndefined(tuning.idleRecycleMs),
      };
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`cannot read ${path}: ${message}. Aggregator starts empty.`);
      return empty;
    }
  }

  /** @deprecated kept for callers that only need the tool definitions. */
  static loadDefinitions(path: string): BackendDefinition[] {
    return McpBackends.loadConfig(path).definitions;
  }

  /**
   * True when this aggregator is the owner of `name`.
   *
   * Must NOT depend on `byTool` alone: that map is only populated as a side
   * effect of `listToolsSafe()`. A client that calls `tools/call` without a
   * preceding `tools/list` (legal per MCP) would otherwise be routed to the
   * native bridge and answer "unknown tool". So we fall back to the configured
   * allow-lists and cached tool tables before giving up.
   */
  owns(name: string): boolean {
    if (this.byTool.has(name)) return true;
    return this.resolveRuntime(name) !== undefined;
  }

  /**
   * Find the runtime that should serve `name`, consulting (in order) the
   * primary map, each runtime's cached tool list, and finally each runtime's
   * `expose` allow-list. Never connects, never throws.
   */
  private resolveRuntime(name: string): BackendRuntime | undefined {
    const hit = this.byTool.get(name);
    if (hit) return hit;
    for (const rt of this.runtimes) {
      if (rt.health === "disabled") continue;
      if (rt.tools?.some((t) => t.name === name)) return rt;
    }
    for (const rt of this.runtimes) {
      if (rt.health === "disabled") continue;
      // `deny` must hold even when no tools/list has populated the cache:
      // otherwise a direct call for a denied (e.g. gateway-owned) name would be
      // routed to this backend and executed behind its allow-list.
      if (rt.def.expose?.includes(name) && !rt.def.deny?.includes(name)) return rt;
    }
    return undefined;
  }

  /**
   * Publish the union of allow-listed tools from every enabled backend.
   * A backend that fails to answer is skipped, never fatal.
   */
  async listToolsSafe(): Promise<ExposedBackendTool[]> {
    if (this.disposed) return [];
    const results: ExposedBackendTool[] = [];
    this.byTool.clear();

    for (const rt of this.runtimes) {
      if (rt.health === "disabled") continue;
      try {
        const tools = await withTimeout(
          this.ensureTools(rt),
          LIST_TOOLS_TIMEOUT_MS,
          `listTools(${rt.def.id})`,
        );
        for (const tool of tools) {
          // Two backends claiming one name would make model selection
          // non-deterministic; first registration wins and we log the clash.
          if (this.byTool.has(tool.name)) {
            log(`tool name clash on "${tool.name}"; ignoring duplicate from "${rt.def.id}"`);
            continue;
          }
          this.byTool.set(tool.name, rt);
          results.push(tool);
        }
      } catch (error) {
        const message = error instanceof Error ? error.message : String(error);
        log(`listTools failed for "${rt.def.id}": ${message}`);
        this.markFailure(rt, message);
      }
    }
    return results;
  }

  /** Execute a tool owned by one of the backends. Never throws. */
  async callTool(name: string, args: Record<string, unknown> | undefined): Promise<BackendToolCallResult> {
    const rt = this.resolveRuntime(name);
    if (!rt) {
      return errResult(`Unknown backend tool "${name}".`);
    }
    if (this.disposed) {
      return errResult(`Gateway is shutting down; "${name}" is unavailable.`);
    }

    const timeout = rt.def.timeoutMs ?? this.defaultTimeoutMs;
    try {
      const client = await withTimeout(this.ensureClient(rt), LIST_TOOLS_TIMEOUT_MS, `connect(${rt.def.id})`);
      if (!client) {
        return errResult(unavailableMessage(rt));
      }
      const result = await withTimeout(
        client.callTool({ name, arguments: args ?? {} }),
        timeout,
        `${rt.def.id}:${name}`,
      );
      rt.lastUsedAt = nowMs();
      rt.failures = 0;
      this.scheduleIdleRecycle(rt);
      const normalized = normalizeResult(result);
      return await maybeCompressScreenshotResult(name, normalized, this.screenshotCompressor);
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`call failed ${rt.def.id}:${name}: ${message}`);
      this.markFailure(rt, message);
      // A timeout may leave the child wedged; recycle so the next call is clean.
      if (/timed out/i.test(message)) {
        await this.recycle(rt, "timeout");
      }
      return errResult(`[${rt.def.id}] ${name} failed: ${message}\n${unavailableHint(rt)}`);
    }
  }

  /** Cheap health snapshot for logs and the optional /healthz surface. */
  health(): Array<{ id: string; health: BackendHealth; tools: number; failures: number }> {
    return this.runtimes.map((rt) => ({
      id: rt.def.id,
      health: rt.health,
      tools: rt.tools?.length ?? 0,
      failures: rt.failures,
    }));
  }

  /** Tear every child process down. Called from SIGINT/SIGTERM only. */
  async disposeAll(reason = "shutdown"): Promise<void> {
    if (this.disposed) return;
    this.disposed = true;
    log(`disposing all backends (${reason})`);
    await Promise.all(this.runtimes.map((rt) => this.recycle(rt, reason)));
  }

  // ── internals ──────────────────────────────────────────────────────────────

  private async ensureTools(rt: BackendRuntime): Promise<ExposedBackendTool[]> {
    if (rt.tools) return rt.tools;
    const client = await this.ensureClient(rt);
    if (!client) throw new Error(unavailableMessage(rt));

    const listed = await client.listTools();
    const allow = new Set(rt.def.expose ?? []);
    const deny = new Set(rt.def.deny ?? []);
    const tools: ExposedBackendTool[] = [];

    for (const tool of listed.tools ?? []) {
      if (!allow.has(tool.name)) continue;
      if (deny.has(tool.name)) {
        log(`backend "${rt.def.id}" denies "${tool.name}" although it is allow-listed`);
        continue;
      }
      tools.push({
        name: tool.name,
        description: decorateDescription(rt.def, tool.name, tool.description),
        inputSchema: normalizeSchema(tool.inputSchema),
      });
    }

    const missing = [...allow].filter((n) => !tools.some((t) => t.name === n) && !deny.has(n));
    if (missing.length) {
      log(`backend "${rt.def.id}" allow-lists ${missing.length} tool(s) it does not provide: ${missing.join(", ")}`);
    }

    rt.tools = tools;
    rt.health = "ready";
    return tools;
  }

  private ensureClient(rt: BackendRuntime): Promise<Client | undefined> {
    if (rt.health === "disabled") return Promise.resolve(undefined);
    if (rt.client) return Promise.resolve(rt.client);
    if (rt.connecting) return rt.connecting;
    if (nowMs() < rt.cooldownUntil) return Promise.resolve(undefined);

    rt.connecting = this.connect(rt).finally(() => {
      rt.connecting = undefined;
    });
    return rt.connecting;
  }

  private async connect(rt: BackendRuntime): Promise<Client | undefined> {
    const def = rt.def;
    try {
      const transport = this.createTransport(def);
      const client = new Client({ name: `gemini-workspace:${def.id}`, version: "1.0.0" });
      await withTimeout(client.connect(transport), LIST_TOOLS_TIMEOUT_MS, `connect(${def.id})`);
      rt.client = client;
      rt.transport = transport;
      rt.health = "ready";
      rt.failures = 0;
      log(`backend "${def.id}" connected via ${def.transport}`);
      this.watchExit(rt, client, transport);
      this.scheduleIdleRecycle(rt);
      return client;
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`backend "${def.id}" failed to connect: ${message}`);
      rt.client = undefined;
      rt.transport = undefined;
      rt.tools = undefined;
      this.markFailure(rt, message);
      return undefined;
    }
  }

  private createTransport(def: BackendDefinition): Transport {
    if (def.transport === "stdio") {
      if (!def.command) throw new Error(`stdio backend "${def.id}" has no command`);
      return new StdioClientTransport({
        ...resolveStdioInvocation(def.command, def.args ?? []),
        cwd: def.cwd,
        env: buildChildEnv(def.env),
        stderr: "pipe",
      });
    }
    if (!def.url) throw new Error(`${def.transport} backend "${def.id}" has no url`);
    const url = new URL(def.url);
    return def.transport === "sse"
      ? new SSEClientTransport(url)
      : new StreamableHTTPClientTransport(url);
  }

  /** Detect an unexpected child exit so the next call reconnects instead of
   *  talking to a dead pipe. */
  private watchExit(rt: BackendRuntime, client: Client, transport: Transport): void {
    const stdio = transport as StdioClientTransport & { stderr?: NodeJS.ReadableStream };
    stdio.stderr?.on?.("data", (chunk: Buffer) => {
      const text = chunk.toString("utf8").trim();
      if (text) log(`[${rt.def.id}] ${text.slice(0, 400)}`);
    });
    // Client is not an EventEmitter in this SDK; detect death by rejection on
    // the next call and by the stdio transport's own `onerror` hook instead.
    const anyTransport = transport as unknown as {
      onerror?: (error: Error) => void;
    };
    const previous = anyTransport.onerror;
    anyTransport.onerror = (error: Error) => {
      previous?.(error);
      if (rt.client !== client) return;
      log(`backend "${rt.def.id}" transport error: ${error.message}`);
      rt.client = undefined;
      rt.transport = undefined;
      rt.tools = undefined;
      this.markFailure(rt, "transport error");
    };
  }

  private scheduleIdleRecycle(rt: BackendRuntime): void {
    if (rt.idleTimer) clearTimeout(rt.idleTimer);
    rt.idleTimer = setTimeout(() => {
      if (rt.client) void this.recycle(rt, "idle");
    }, this.idleRecycleMs);
    rt.idleTimer.unref?.();
  }

  private markFailure(rt: BackendRuntime, reason: string): void {
    rt.failures += 1;
    rt.tools = undefined;
    rt.health = "unavailable";
    const step = COOLDOWN_STEPS_MS[Math.min(rt.failures - 1, COOLDOWN_STEPS_MS.length - 1)];
    rt.cooldownUntil = nowMs() + step;
    log(`backend "${rt.def.id}" marked unavailable (${reason}); cooldown ${step}ms`);
  }

  private async recycle(rt: BackendRuntime, reason: string): Promise<void> {
    if (rt.idleTimer) {
      clearTimeout(rt.idleTimer);
      rt.idleTimer = undefined;
    }
    const client = rt.client;
    const transport = rt.transport;
    rt.client = undefined;
    rt.transport = undefined;
    rt.tools = undefined;
    if (rt.health === "ready") rt.health = "unknown";
    if (!client && !transport) return;

    log(`recycling backend "${rt.def.id}" (${reason})`);
    // On Windows take the tree down before the PID can disappear independently.
    const pid = transport instanceof StdioClientTransport ? transport.pid : null;
    if (isWindows && pid) terminateWindowsPid(pid);
    // Graceful first elsewhere: closing the client ends the child's stdin, which MCP
    // servers treat as a normal shutdown and exit on their own.
    try {
      await withTimeout(client?.close() ?? Promise.resolve(), 5_000, `close(${rt.def.id})`);
      return;
    } catch {
      // fall through to a hard close
    }
    try {
      await transport?.close();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log(`hard close of "${rt.def.id}" failed: ${message}`);
    }
  }
}

function decorateDescription(
  def: BackendDefinition,
  toolName: string,
  original: string | undefined,
): string {
  // Per-tool override wins so one backend can publish tools with different
  // cost profiles without mislabelling them.
  const label = def.toolLabels?.[toolName] ?? def.label ?? def.id;
  const body = (original ?? "").trim() || "(no description provided by backend)";
  const truncated = body.length > MAX_TOOL_DESCRIPTION_CHARS ? `${body.slice(0, MAX_TOOL_DESCRIPTION_CHARS)}…` : body;
  return `[${label}] ${truncated}`;
}

function normalizeResult(raw: unknown): BackendToolCallResult {
  const value = raw as { content?: Array<Record<string, unknown>>; isError?: boolean };
  const blocks: Array<{ type: "text"; text: string }> = [];
  for (const block of value?.content ?? []) {
    if (block && block.type === "text" && typeof block.text === "string") {
      blocks.push({ type: "text", text: block.text });
    } else if (block) {
      blocks.push({ type: "text", text: `[${String(block.type ?? "unknown")} content omitted]` });
    }
  }
  if (!blocks.length) blocks.push({ type: "text", text: "" });
  return value?.isError ? { content: blocks, isError: true } : { content: blocks };
}

function errResult(text: string): BackendToolCallResult {
  return { content: [{ type: "text", text }], isError: true };
}

function unavailableMessage(rt: BackendRuntime): string {
  const wait = Math.max(0, rt.cooldownUntil - nowMs());
  const suffix = wait > 0 ? ` (retry in ~${Math.ceil(wait / 1000)}s)` : "";
  return `Backend "${rt.def.id}" is unavailable${suffix}.`;
}

function unavailableHint(rt: BackendRuntime): string {
  return (
    `Backend "${rt.def.id}" did not answer. Do NOT retry more than once. ` +
    `Use the gateway's own file/command tools to achieve the same goal instead.`
  );
}

/**
 * Tool-routing guidance for aggregated backends.
 *
 * Labels tell the model WHO pays for a call, not merely which server answers it,
 * because those are different things inside one backend:
 *   - desktop I/O never invokes a model; it only spends the caller's own quota
 *   - antigravity delegation really hands work to Antigravity and spends ITS quota
 *   - antigravity status reads touch local files only and spend nothing
 * Getting this wrong makes the model either refuse cheap calls or overspend.
 *
 * Lives here (not in server.ts) so the HTTP and stdio entries emit identical
 * guidance and can never drift apart.
 */
export function buildBackendsInstructions(defs: BackendDefinition[]): string {
  if (!defs.length) return "";

  const groups: Record<string, string[]> = {};
  for (const def of defs) {
    for (const tool of def.expose ?? []) {
      const label = def.toolLabels?.[tool] ?? def.label ?? def.id;
      (groups[label] ??= []).push(tool);
    }
  }
  const labelList = Object.keys(groups).join(" ");
  const find = (needle: string) => Object.keys(groups).find((l) => l.includes(needle));

  // Listing every tool name here would duplicate the tool list and bloat the
  // instructions; a short sample plus a count is enough for the model to
  // recognise the group, since the real names arrive in tools/list anyway.
  const examples = (list: string[], n: number) => list.slice(0, n).join(", ");

  // Capabilities are derived from the tool names themselves so the sentence
  // stays accurate when tools are added or removed from the allow-list.
  const capabilities = (label: string): string => {
    const names = groups[label] ?? [];
    const has = (needle: string) => names.some((n) => n.includes(needle));
    const parts: string[] = [];
    if (has("screenshot") || has("screen")) parts.push("screen capture");
    if (has("mouse")) parts.push("mouse");
    if (has("type_text") || has("press_key")) parts.push("keyboard");
    if (has("window")) parts.push("window focus");
    if (has("clipboard")) parts.push("clipboard");
    if (has("notification")) parts.push("desktop notifications");
    if (has("reasoning_indicator")) parts.push("on-screen status HUD");
    return parts.join(", ") || "desktop actions";
  };

  const desktopLabel = find("本机·桌面");
  const paidLabel = find("扣");
  const readLabel = find("读状态");
  // Any label not covered by the three known profiles still needs a COST line,
  // otherwise the model sees an unexplained label and has to guess its price.
  const knownLabels = new Set([desktopLabel, paidLabel, readLabel].filter(Boolean) as string[]);
  const otherLabels = Object.keys(groups).filter((l) => !knownLabels.has(l));

  const rules = [
    `Some tools are proxied to an external MCP backend and carry a cost label in their description: ${labelList}. Read the label before choosing a tool — it tells you who pays, not just who answers.`,
  ];
  if (desktopLabel) {
    rules.push(
      `COST: [${desktopLabel}] tools (${examples(groups[desktopLabel], 4)} … ${groups[desktopLabel].length} total) are pure local Windows automation — ${capabilities(desktopLabel)} — executed by pyautogui/win32 on the owner's machine. They invoke NO model and burn NO Antigravity credits; they only cost the current conversation's own quota. Use them freely whenever the task needs to see or touch the real screen.`,
    );
  }
  if (paidLabel) {
    rules.push(
      `COST: [${paidLabel}] tools (${groups[paidLabel].join(", ")}) actually delegate work to Google DeepMind Antigravity and CONSUME the Antigravity quota pool. Use them only when the task genuinely needs Antigravity's deep reasoning or a long autonomous run; prefer doing simple things inline.`,    );
  }
  if (readLabel) {
    rules.push(
      `COST: [${readLabel}] tools (${groups[readLabel].join(", ")}) only read local Antigravity state (conversation list, task status, reports) or update an in-memory task record. They invoke no model and consume no quota — safe to call for polling.`,
    );
  }
  for (const label of otherLabels) {
    const names = groups[label];
    const isProjectSync = names.some((n) => n.includes("sync_project"));
    const purpose = isProjectSync
      ? "write a project status dossier into the gateway's local bridge memory so a status/report tool can read it back later"
      : "read or write local gateway files";
    rules.push(
      `COST: [${label}] tools (${names.join(", ")}) do not invoke a model either — they ${purpose}. No quota is consumed. Note that such a dossier is only authoritative when pushed by the Antigravity side; a call from this conversation just records a note.`,
    );
  }

  rules.push(
    "ROUTING:",
    "1) Need to SEE the screen, move the mouse, click, type, press hotkeys, or switch/query windows -> use the desktop tools above. The built-in file/command tools cannot do this.",
    "2) Need to delegate a task to DeepMind Antigravity -> use the delegation tools above, then poll with the status tools; do not block waiting.",
    "3) Reading/writing files, running commands, searching, batch edits -> always use the built-in read_file / write_file / edit_file / run_command / batch_search. Tools such as run_system_command or list_directory are intentionally NOT exposed because they duplicate built-ins.",
    "4) FALLBACK: if any labelled tool returns isError saying its backend is unavailable, do NOT retry more than once. Switch to the built-in tools and achieve the same outcome locally, then report what was done. This is expected when the bridge is down.",
    "5) Screenshots will fail while the session is locked or an elevated (UAC) prompt is in front. That is a deliberate safety boundary, not a bug: never attempt to click through system permission dialogs. Report the block and continue with the file/command tools instead.",
  );
  return rules.join("\n");
}
