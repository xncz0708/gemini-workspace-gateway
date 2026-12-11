/**
 * Async delegation to the official Antigravity CLI (`agy`).
 *
 * Why async: a single MCP tool call must finish well inside the gateway's
 * 120s budget, while an agy turn routinely takes longer (base prompt alone is
 * ~21k input tokens). So `dispatch_to_agy` spawns the process, waits 1.5s to
 * catch instant failures, then returns a job id; `check_agy_task` reports
 * progress or the final JSON.
 *
 * Hard-won constraints baked in here:
 *   1. The six proxy variables MUST be removed from the child env. Leaving them
 *      in hijacks the user's TUN direct route and agy dies in ~0.06s with a
 *      `loadCodeAssist` EOF.
 *   2. `status: "SUCCESS"` is not proof of success. Permission denials return
 *      exit 0 with an empty `response`, and `denied_actions` may be absent
 *      entirely, so success needs all four conditions checked below.
 *   3. `--print-timeout` defaults to 0 (= wait forever) and takes a duration
 *      with a unit (`300s`), not a bare number.
 *   4. `--dangerously-skip-permissions` stays off: agy is read-only here.
 *   5. Long prompts are spilled to a file in the shared tmp dir; agy reads it
 *      with its own read_file (verified: no `--add-dir` needed while the
 *      `read_file(*)` allow-list is in place).
 */

import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { isWindows, scopedPath, toolsRestricted } from "./platform/paths.js";
import { findWindowsExe, resolveNativeAgy } from "./platform/spawn-utils.js";
import { terminateWindowsChild } from "./platform/process-tree.js";
import { randomBytes } from "node:crypto";
import { existsSync, mkdirSync, readdirSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import type { ExposedMcpTool } from "./agy-bridge.js";

export interface AgyToolResult {
  [key: string]: unknown;
  content: Array<{ type: "text"; text: string }>;
  isError?: boolean;
}

/** Anything longer is spilled to a temp file (agy's own ceiling is 8000 chars). */
const PROMPT_FILE_THRESHOLD_CHARS = 6_000;

/** How long `dispatch_to_agy` waits before deciding a job is really running. */
const INSTANT_FAILURE_GRACE_MS = 1_500;

/** Completed jobs are kept this long so `check_agy_task` can still be polled. */
const JOB_RETENTION_MS = 60 * 60 * 1_000;
const SWEEP_INTERVAL_MS = 5 * 60 * 1_000;

const DEFAULT_TIMEOUT_S = 300;
const MAX_TIMEOUT_S = 900;
const DEFAULT_WAIT_S = 25;
const MAX_WAIT_S = 45;

const QUOTA_FUSE_REMAINING = 0.05;
const QUOTA_CACHE_MS = 300_000;
const QUOTA_STALE_MAX_MS = 15 * 60_000;

const DOCX_TIMEOUT_MS = 15_000;
const MAX_DOCX_FILES = 20;
const ORPHAN_TMP_MAX_AGE_MS = 24 * 60 * 60_000;
const VALID_EFFORTS = new Set(["low", "medium", "high", "xhigh", "max"]);

const PROXY_KEYS = [
  "HTTP_PROXY",
  "HTTPS_PROXY",
  "ALL_PROXY",
  "http_proxy",
  "https_proxy",
  "all_proxy",
  "NO_PROXY",
  "no_proxy",
] as const;

const STDOUT_LIMIT_BYTES = 4 * 1024 * 1024;

/**
 * Default paths/executables. Override via environment variables:
 *   - GEMINI_WORKSPACE_AGY_EXE    (absolute path to agy.exe / agy, or "agy" on PATH)
 *   - GEMINI_WORKSPACE_AGY_PANDOC (absolute path to pandoc, or "pandoc" on PATH)
 *   - GEMINI_WORKSPACE_AGY_TMP    (shared temp directory for spilled prompts & DOCX conversion)
 */
const DEFAULT_AGY_EXE = "agy";
const DEFAULT_PANDOC_EXE = "pandoc";

interface DispatchOptions {
  exe: string;
  pandocExe: string;
  tmpDirPosix: string;
  tmpDirWindows: string;
  maxConcurrent: number;
  defaultTimeoutS: number;
  maxTimeoutS: number;
  quotaFuseRemaining: number;
}

function isExplicitPath(exe: string): boolean {
  return exe.includes("/") || exe.includes("\\");
}

function resolveDefaultTmpPosix(): string {
  return join(tmpdir(), "gemini-workspace-agy-tmp");
}

function resolveAgyExe(env: NodeJS.ProcessEnv): string {
  if (isWindows) return resolveNativeAgy(env);
  const override = env.GEMINI_WORKSPACE_AGY_EXE?.trim();
  if (override) return override;
  const winProfile = env.USERPROFILE?.trim();
  if (winProfile) {
    const posixProfile = toPosixMountPath(winProfile);
    if (posixProfile) {
      const candidate = join(posixProfile, "AppData/Local/agy/bin/agy.exe");
      if (existsSync(candidate)) return candidate;
    }
  }
  return DEFAULT_AGY_EXE;
}

function resolvePandocExe(env: NodeJS.ProcessEnv): string {
  const override = env.GEMINI_WORKSPACE_AGY_PANDOC?.trim();
  if (override) return override;
  return isWindows ? findWindowsExe("pandoc", env) ?? "pandoc.exe" : DEFAULT_PANDOC_EXE;
}

function resolveOptions(): DispatchOptions {
  const env = process.env;
  const tmpDirPosix = env.GEMINI_WORKSPACE_AGY_TMP?.trim() || resolveDefaultTmpPosix();
  return {
    exe: resolveAgyExe(env),
    pandocExe: resolvePandocExe(env),
    tmpDirPosix,
    tmpDirWindows: toWindowsPath(tmpDirPosix) ?? tmpDirPosix,
    maxConcurrent: clampInt(env.GEMINI_WORKSPACE_AGY_MAX_JOBS, 1, 4, 2),
    defaultTimeoutS: DEFAULT_TIMEOUT_S,
    maxTimeoutS: MAX_TIMEOUT_S,
    quotaFuseRemaining: QUOTA_FUSE_REMAINING,
  };
}

function clampInt(raw: string | undefined, min: number, max: number, fallback: number): number {
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function toWindowsPath(path: string): string | undefined {
  const mounted = /^\/mnt\/([a-z])\/(.*)$/i.exec(path);
  if (mounted) return `${(mounted[1] ?? "d").toUpperCase()}:\\${(mounted[2] ?? "").replace(/\//g, "\\")}`;
  if (/^[A-Za-z]:[\\/]/.test(path)) return path.replace(/\//g, "\\");
  return undefined;
}

function toPosixMountPath(path: string): string | undefined {
  if (isWindows) return /^[a-z]:[\\/]/i.test(path) ? path : undefined;
  if (/^\/mnt\/[a-z]\//i.test(path)) return path;
  const drive = /^([A-Za-z]):[\\/](.*)$/.exec(path);
  if (drive) return `/mnt/${(drive[1] ?? "d").toLowerCase()}/${(drive[2] ?? "").replace(/\\/g, "/")}`;
  return undefined;
}

function childEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of PROXY_KEYS) delete env[key];
  return env;
}

// ──────────────────────────────────────────────────────────────────────────────
// Quota fuse
// ──────────────────────────────────────────────────────────────────────────────

interface QuotaReading {
  checkedAt: number;
  known: boolean;
  /** Lowest remaining fraction across the Gemini group's weekly/5h buckets. */
  remaining?: number;
  detail?: string;
}

let quotaCache: QuotaReading | undefined;
let quotaInFlight: Promise<QuotaReading> | undefined;
let nowFn: () => number = () => Date.now();
type CliSpawner = (executable: string, args: readonly string[], options: SpawnOptions) => ChildProcess;
let spawnCli: CliSpawner = spawn;

export function _configureAgyDispatchForTests(opts?: {
  now?: () => number;
  resetQuota?: boolean;
  resetOptions?: boolean;
  spawnCli?: CliSpawner;
}): void {
  if (opts && "spawnCli" in opts) spawnCli = opts.spawnCli ?? spawn;
  if (opts?.now) nowFn = opts.now;
  else if (opts && "now" in opts) nowFn = () => Date.now();
  if (opts?.resetQuota) {
    quotaCache = undefined;
    quotaInFlight = undefined;
  }
  if (opts?.resetOptions) {
    optionsCache = undefined;
  }
}

function readQuotaOnce(options: DispatchOptions): Promise<QuotaReading> {
  return new Promise((resolve) => {
    let settled = false;
    const finish = (reading: QuotaReading) => {
      if (settled) return;
      settled = true;
      resolve(reading);
    };

    if (isExplicitPath(options.exe) && !existsSync(options.exe)) {
      finish({ checkedAt: Date.now(), known: false, detail: "agy executable not found" });
      return;
    }

    let proc: ChildProcess;
    try {
      proc = spawnCli(options.exe, ["usage", "--json"], {
        env: childEnv(),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      finish({ checkedAt: Date.now(), known: false, detail: String(error) });
      return;
    }

    let out = "";
    const timer = setTimeout(() => {
      try {
        if (isWindows) terminateWindowsChild(proc);
        else proc.kill("SIGKILL");
      } catch {
        /* already gone */
      }
      finish({ checkedAt: Date.now(), known: false, detail: "quota query timed out" });
    }, 20_000);
    timer.unref?.();

    proc.stdout?.on("data", (chunk: Buffer) => {
      if (out.length < 512 * 1024) out += chunk.toString("utf8");
    });
    proc.on("error", (error) => {
      clearTimeout(timer);
      finish({ checkedAt: Date.now(), known: false, detail: error.message });
    });
    proc.on("close", () => {
      clearTimeout(timer);
      try {
        const parsed = JSON.parse(out) as {
          command?: { data?: { groups?: Array<{ name?: string; buckets?: Array<{ remaining_fraction?: number }> }> } };
        };
        const groups = parsed.command?.data?.groups ?? [];
        const gemini = groups.find((g) => (g.name ?? "").toLowerCase().startsWith("gemini"));
        const fractions = (gemini?.buckets ?? [])
          .map((b) => b.remaining_fraction)
          .filter((v): v is number => typeof v === "number");
        if (!fractions.length) {
          finish({ checkedAt: Date.now(), known: false, detail: "no Gemini buckets in usage output" });
          return;
        }
        finish({
          checkedAt: nowFn(),
          known: true,
          remaining: Math.min(...fractions),
          detail: `remaining ${(Math.min(...fractions) * 100).toFixed(1)}%`,
        });
      } catch (error) {
        finish({ checkedAt: nowFn(), known: false, detail: `usage parse failed: ${String(error)}` });
      }
    });
  });
}

function triggerQuotaRefresh(options: DispatchOptions): Promise<QuotaReading> {
  if (quotaInFlight) return quotaInFlight;
  const pending = readQuotaOnce(options).then((reading) => {
    // Keep a known reading while within stale tolerance if a transient refresh fails.
    if (reading.known || !quotaCache?.known) {
      quotaCache = reading;
    }
    quotaInFlight = undefined;
    return quotaCache ?? reading;
  });
  quotaInFlight = pending;
  return pending;
}

async function readQuota(options: DispatchOptions): Promise<QuotaReading> {
  const now = nowFn();
  if (quotaCache) {
    const age = now - quotaCache.checkedAt;
    if (age < QUOTA_CACHE_MS) return quotaCache;
    if (age < QUOTA_STALE_MAX_MS) {
      void triggerQuotaRefresh(options).catch(() => {});
      return quotaCache;
    }
  }
  return triggerQuotaRefresh(options);
}

/** Fire-and-forget startup warmup so the first dispatch hits a warm quota cache. */
export function warmupAgyQuota(): void {
  const opts = options();
  if (isExplicitPath(opts.exe) && !existsSync(opts.exe)) return;
  void triggerQuotaRefresh(opts).catch(() => {});
}

// ──────────────────────────────────────────────────────────────────────────────
// Job registry
// ──────────────────────────────────────────────────────────────────────────────

type JobStatus = "running" | "done" | "error" | "timeout";

interface AgyJson {
  conversation_id?: string;
  status?: string;
  response?: string;
  error?: string;
  denied_actions?: unknown;
  usage?: unknown;
  duration_seconds?: number;
}

interface JobRecord {
  id: string;
  status: JobStatus;
  startedAt: number;
  finishedAt?: number;
  cwdPosix: string;
  cwdWindows: string;
  model?: string;
  effort?: string;
  conversationId?: string;
  promptChars: number;
  promptFile?: string;
  tempFiles: string[];
  stdout: string;
  stderr: string;
  exitCode: number | null;
  timedOut: boolean;
  parseError?: string;
  parsed?: AgyJson;
  errorMessage?: string;
  done: Promise<void>;
  resolveDone: () => void;
}

const jobs = new Map<string, JobRecord>();
const runningProcs = new Map<string, ChildProcess>();
const runningByConversation = new Map<string, string>();
let runningCount = 0;
let sweeper: NodeJS.Timeout | undefined;
let optionsCache: DispatchOptions | undefined;

function options(): DispatchOptions {
  optionsCache ??= resolveOptions();
  return optionsCache;
}

function ensureTmpDir(opts: DispatchOptions): void {
  mkdirSync(opts.tmpDirPosix, { recursive: true });
}

function newJobId(): string {
  return `job_${randomBytes(4).toString("hex")}`;
}

function sweepOrphanTempFiles(opts: DispatchOptions, now: number): void {
  try {
    if (!existsSync(opts.tmpDirPosix)) return;
    for (const name of readdirSync(opts.tmpDirPosix)) {
      if (!/^(?:prompt|docx)-job_[a-f0-9]+(?:-\d+)?\.txt$/i.test(name)) continue;
      const fullPath = join(opts.tmpDirPosix, name);
      try {
        const st = statSync(fullPath);
        if (st.isFile() && now - st.mtimeMs >= ORPHAN_TMP_MAX_AGE_MS) {
          rmSync(fullPath, { force: true });
        }
      } catch {
        /* ignore single file */
      }
    }
  } catch {
    /* ignore */
  }
}

function startSweeper(): void {
  if (sweeper) return;
  sweeper = setInterval(() => {
    const now = Date.now();
    for (const [id, job] of jobs) {
      if (job.status === "running") continue;
      if (now - (job.finishedAt ?? job.startedAt) < JOB_RETENTION_MS) continue;
      jobs.delete(id);
    }
    sweepOrphanTempFiles(options(), now);
  }, SWEEP_INTERVAL_MS);
  sweeper.unref?.();
}

function elapsedSeconds(job: JobRecord): number {
  const end = job.finishedAt ?? Date.now();
  return Math.round((end - job.startedAt) / 100) / 10;
}

function finalize(
  job: JobRecord,
  exitCode: number | null,
  stdout: string,
  stderr: string,
): void {
  job.finishedAt = Date.now();
  job.exitCode = exitCode;
  job.stdout = stdout;
  job.stderr = stderr;
  if (job.status === "running") job.status = "error";

  // Best-effort: remove spilled prompt and pre-converted docx temp files once the turn ends.
  for (const tempPath of job.tempFiles) {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      /* ignore */
    }
  }
  job.tempFiles = [];
  job.promptFile = undefined;

  if (job.conversationId) {
    if (runningByConversation.get(job.conversationId) === job.id) {
      runningByConversation.delete(job.conversationId);
    }
  }
  runningProcs.delete(job.id);
  runningCount = Math.max(0, runningCount - 1);
  job.resolveDone();
}

function parseAgyStdout(stdout: string): { parsed?: AgyJson; parseError?: string } {
  const text = stdout.trim();
  if (!text) return { parseError: "empty stdout" };
  try {
    return { parsed: JSON.parse(text) as AgyJson };
  } catch (error) {
    return { parseError: error instanceof Error ? error.message : String(error) };
  }
}

function successFailureReason(job: Pick<JobRecord, "exitCode" | "parsed" | "parseError">): string | undefined {
  const parsed = job.parsed;
  if (job.exitCode !== 0) return `agy exited with code ${job.exitCode ?? "null"}`;
  if (job.parseError) return `stdout is not valid JSON (${job.parseError})`;
  if (!parsed) return "no JSON result";
  if (parsed.error) return `agy reported error: ${parsed.error}`;
  if (parsed.status !== "SUCCESS") return `agy status=${parsed.status ?? "unknown"}`;
  if (!parsed.response || !parsed.response.trim()) {
    return "agy returned SUCCESS but an empty response — usually a tool-permission denial "
      + "(check ~/.gemini/antigravity-cli/settings.json allow-list; denied_actions is often absent)";
  }
  return undefined;
}

// ──────────────────────────────────────────────────────────────────────────────
// Tool definitions
// ──────────────────────────────────────────────────────────────────────────────

export const AGY_DISPATCH_TOOL_NAMES = ["dispatch_to_agy", "check_agy_task"] as const;

export function isAgyDispatchTool(name: string): boolean {
  return (AGY_DISPATCH_TOOL_NAMES as readonly string[]).includes(name);
}

export function agyDispatchToolDefinitions(): ExposedMcpTool[] {
  if (toolsRestricted()) return [];
  return [
    {
      name: "dispatch_to_agy",
      description:
        "Delegate a task to the official Antigravity CLI (agy) as a BACKGROUND job and return immediately with a job_id. "
        + "Then call check_agy_task (which long-polls up to 25s by default, so do NOT manually sleep). "
        + "COST: this consumes the Antigravity quota (its own weekly + 5-hour buckets, reported by `agy usage`) — "
        + "it is NOT the same quota as this Gemini conversation, so do not treat the two as pooled. "
        + "agy is READ-ONLY: it can read files (including PDF) but cannot run commands. "
        + "DOCX is NOT directly readable: pass .docx paths via `docx_files` so the gateway converts them via pandoc automatically, "
        + "instead of running pandoc manually via run_command. "
        + "Never launch agy via run_command — it is blocked on purpose.",
      inputSchema: {
        type: "object",
        properties: {
          prompt: {
            type: "string",
            description:
              "Task text for agy. Long prompts (over ~6000 characters) are automatically spilled "
              + "to a temp file in the configured agy temp directory and agy is told to read it.",
          },
          docx_files: {
            type: "array",
            items: { type: "string" },
            description:
              "Optional list of .docx file paths (Windows D:\\... or WSL /mnt/d/...) to pre-convert to plain text "
              + "in the configured agy temp directory via pandoc before spawning agy. Converted files are cleaned up automatically when the job finishes.",
          },
          cwd: {
            type: "string",
            description:
              "Working directory as a Windows path (e.g. D:\\Projects\\my-repo) or WSL path (/mnt/d/...). "
              + "Defaults to the configured agy temp directory. Non-Windows-backed paths fall back to the temp dir.",
          },
          model: {
            type: "string",
            description:
              "Optional model id (e.g. gemini-4-hydrogen-low, gemini-4-carbon-high, gemini-pro-orchestrator). "
              + "Models ending in -low/-medium/-high/-xhigh fix their effort level and conflict with a different `effort`; "
              + "Orchestrator models (gemini-pro-orchestrator*) do not support `effort`. Omit to use agy's default.",
          },
          effort: {
            type: "string",
            enum: ["low", "medium", "high", "xhigh", "max"],
            description:
              "Optional reasoning effort. Do NOT combine with Orchestrator models or with a conflicting effort-suffixed model id.",
          },
          conversation_id: {
            type: "string",
            description:
              "Resume an existing agy conversation. Only one job per conversation may run at a time; "
              + "continuing a conversation also carries its context forward.",
          },
          timeout_s: {
            type: "number",
            description: `Wall-clock budget in seconds. Default ${DEFAULT_TIMEOUT_S}, maximum ${MAX_TIMEOUT_S}.`,
          },
        },
        required: ["prompt"],
      },
    },
    {
      name: "check_agy_task",
      description:
        "Check an agy job started by dispatch_to_agy. By default it long-polls up to 25s (configurable via `wait_s`) "
        + "and returns the final result immediately if the job finishes within that window — no manual sleep needed. "
        + "If still running after `wait_s`, returns {job_id, status:'running', elapsed_s}; call again until done.",
      inputSchema: {
        type: "object",
        properties: {
          job_id: { type: "string", description: "The job_id returned by dispatch_to_agy." },
          wait_s: {
            type: "number",
            description: `Seconds to long-poll while running (0-${MAX_WAIT_S}, default ${DEFAULT_WAIT_S}). Pass 0 to return immediately without waiting.`,
          },
        },
        required: ["job_id"],
      },
    },
  ];
}

export function buildAgyDispatchInstructions(): string {
  if (toolsRestricted()) return "";
  return [
    "ANTIGRAVITY DISPATCH (background): `dispatch_to_agy` hands a task to the official agy CLI and returns a job_id within ~1.5s; call `check_agy_task` right after (default `wait_s=25` long-polls automatically, no manual sleep needed).",
    "COST: these jobs spend the Antigravity quota — its own weekly and 5-hour buckets as printed by `agy usage`. That is a different pool from this Gemini conversation's quota; do not assume one reflects the other.",
    "agy can read files (PDF included) but cannot execute commands, and it cannot read .docx directly. Pass `.docx` paths in `dispatch_to_agy.docx_files` so the gateway pre-converts them via pandoc automatically (and cleans up temp `.txt` files when done).",
    "Do not try to run agy through `run_command`; the gateway blocks it because that path skips proxy clearing, timeout and read-only guarantees.",
  ].join("\n");
}

// ──────────────────────────────────────────────────────────────────────────────
// dispatch_to_agy
// ──────────────────────────────────────────────────────────────────────────────

function errorResult(message: string): AgyToolResult {
  return { content: [{ type: "text", text: message }], isError: true };
}

function okResult(payload: unknown): AgyToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload, null, 2) }] };
}

function validateModelAndEffort(
  model: string | undefined,
  rawEffort: string | undefined,
): { error?: string; cliEffort?: string } {
  if (!rawEffort) return {};
  const effort = rawEffort.toLowerCase();
  if (!VALID_EFFORTS.has(effort)) {
    return {
      error: `dispatch_to_agy: invalid effort "${rawEffort}". Allowed values: low, medium, high, xhigh, max.`,
    };
  }
  if (!model) return { cliEffort: effort };
  if (/^gemini-pro-orchestrator/i.test(model)) {
    return {
      error:
        `dispatch_to_agy: Orchestrator model "${model}" does not support \`effort\`. `
        + "Omit `effort` when using gemini-pro-orchestrator* models.",
    };
  }
  const suffixMatch = /-(low|medium|high|xhigh|max)$/i.exec(model);
  if (suffixMatch) {
    const fixedEffort = suffixMatch[1]!.toLowerCase();
    if (fixedEffort !== effort) {
      return {
        error:
          `dispatch_to_agy: model "${model}" conflicts with effort="${effort}" `
          + `(its effort is already fixed to "${fixedEffort}"). Omit \`effort\` or pick a matching model.`,
      };
    }
    // Suffixed models already encode the tier; omitting --effort prevents redundant flag conflict.
    return {};
  }
  return { cliEffort: effort };
}

function resolveDocxInputPosix(rawPath: string): string | undefined {
  const trimmed = rawPath.trim();
  if (!trimmed) return undefined;
  const mounted = toPosixMountPath(trimmed);
  if (mounted) return scopedPath(mounted);
  return isAbsolute(trimmed) ? scopedPath(trimmed) : undefined;
}

function runPandocToPlain(
  pandocExe: string,
  inPosix: string,
  outPosix: string,
): Promise<void> {
  return new Promise((resolve, reject) => {
    const isWindowsExe = isWindows || /\.exe$/i.test(pandocExe);
    const inArg = isWindowsExe ? (toWindowsPath(inPosix) ?? inPosix) : inPosix;
    const outArg = isWindowsExe ? (toWindowsPath(outPosix) ?? outPosix) : outPosix;
    let proc: ChildProcess;
    try {
      proc = spawnCli(pandocExe, [inArg, "-t", "plain", "-o", outArg], {
        env: childEnv(),
        windowsHide: true,
        stdio: ["ignore", "pipe", "pipe"],
      });
    } catch (error) {
      reject(error instanceof Error ? error : new Error(String(error)));
      return;
    }

    let stderr = "";
    let settled = false;
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) reject(err);
      else resolve();
    };

    const timer = setTimeout(() => {
      try {
        if (isWindows) terminateWindowsChild(proc);
        else proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
      finish(new Error(`pandoc timed out after ${DOCX_TIMEOUT_MS / 1000}s for ${basename(inPosix)}`));
    }, DOCX_TIMEOUT_MS);
    timer.unref?.();

    proc.stderr?.on("data", (chunk: Buffer) => {
      if (stderr.length < 16 * 1024) stderr += chunk.toString("utf8");
    });
    proc.on("error", (err: NodeJS.ErrnoException) => finish(err.code === "ENOENT"
      ? new Error("pandoc is not installed or not on PATH. Install it or send a plain-text attachment.") : err));
    proc.on("close", (code) => {
      if (code !== 0) {
        finish(new Error(`pandoc exited with code ${code ?? "null"}: ${stderr.trim() || "conversion failed"}`));
        return;
      }
      if (!existsSync(outPosix)) {
        finish(new Error(`pandoc finished without producing ${outPosix}`));
        return;
      }
      finish();
    });
  });
}

async function convertDocxInputs(
  rawList: unknown,
  opts: DispatchOptions,
  jobId: string,
): Promise<{
  error?: string;
  entries: Array<{ sourceDisplay: string; outPosix: string; outAgentPath: string }>;
}> {
  if (rawList === undefined) return { entries: [] };
  if (!Array.isArray(rawList)) {
    return { error: "dispatch_to_agy: `docx_files` must be an array of file paths.", entries: [] };
  }
  if (rawList.length > MAX_DOCX_FILES) {
    return { error: `dispatch_to_agy: too many docx_files (${rawList.length} > ${MAX_DOCX_FILES}).`, entries: [] };
  }

  const validated: Array<{
    index: number;
    sourceDisplay: string;
    posixPath: string;
    outPosix: string;
    outAgentPath: string;
  }> = [];

  for (let i = 0; i < rawList.length; i += 1) {
    const raw = rawList[i];
    if (typeof raw !== "string" || !raw.trim()) {
      return { error: `dispatch_to_agy: docx_files[${i}] must be a non-empty string path.`, entries: [] };
    }
    const posixPath = resolveDocxInputPosix(raw);
    if (!posixPath) {
      return { error: `dispatch_to_agy: docx_files[${i}] must be an absolute path: ${raw}`, entries: [] };
    }
    if (!/\.docx$/i.test(posixPath)) {
      return { error: `dispatch_to_agy: docx_files[${i}] is not a .docx file: ${raw}`, entries: [] };
    }
    if (!existsSync(posixPath)) {
      return { error: `dispatch_to_agy: docx_files[${i}] not found: ${raw}`, entries: [] };
    }
    try {
      if (!statSync(posixPath).isFile()) {
        return { error: `dispatch_to_agy: docx_files[${i}] is not a regular file: ${raw}`, entries: [] };
      }
    } catch (error) {
      return {
        error: `dispatch_to_agy: cannot stat docx_files[${i}] (${raw}): ${error instanceof Error ? error.message : String(error)}`,
        entries: [],
      };
    }

    const fileName = `docx-${jobId}-${i + 1}.txt`;
    const outPosix = join(opts.tmpDirPosix, fileName);
    const outAgentPath = toWindowsPath(outPosix) ?? outPosix;
    validated.push({ index: i, sourceDisplay: raw.trim(), posixPath, outPosix, outAgentPath });
  }

  ensureTmpDir(opts);
  const results: Array<{ sourceDisplay: string; outPosix: string; outAgentPath: string } | undefined> =
    new Array(validated.length);
  const producedPaths: string[] = [];
  let firstError: string | undefined;
  let nextIdx = 0;
  const concurrency = Math.min(3, validated.length);

  const worker = async () => {
    while (!firstError) {
      const i = nextIdx;
      nextIdx += 1;
      if (i >= validated.length) return;
      const item = validated[i]!;
      try {
        await runPandocToPlain(opts.pandocExe, item.posixPath, item.outPosix);
        producedPaths.push(item.outPosix);
        results[item.index] = {
          sourceDisplay: item.sourceDisplay,
          outPosix: item.outPosix,
          outAgentPath: item.outAgentPath,
        };
      } catch (error) {
        if (!firstError) {
          firstError = `dispatch_to_agy: failed to convert ${basename(item.posixPath)} via pandoc — ${error instanceof Error ? error.message : String(error)}`;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: concurrency }, () => worker()));

  if (firstError) {
    for (const p of producedPaths) {
      try {
        rmSync(p, { force: true });
      } catch {
        /* ignore */
      }
    }
    return { error: firstError, entries: [] };
  }

  return { entries: results.filter((e): e is NonNullable<typeof e> => Boolean(e)) };
}

async function dispatchToAgy(args: Record<string, unknown>): Promise<AgyToolResult> {
  const opts = options();
  const prompt = typeof args.prompt === "string" ? args.prompt : "";
  if (!prompt.trim()) return errorResult("dispatch_to_agy: `prompt` is required and must not be empty.");

  const requestedTimeout = Number(args.timeout_s);
  const timeoutS = Number.isFinite(requestedTimeout) && requestedTimeout > 0
    ? Math.min(opts.maxTimeoutS, Math.max(30, Math.trunc(requestedTimeout)))
    : opts.defaultTimeoutS;

  const conversationId = typeof args.conversation_id === "string" && args.conversation_id.trim()
    ? args.conversation_id.trim()
    : undefined;
  const model = typeof args.model === "string" && args.model.trim() ? args.model.trim() : undefined;
  const rawEffort = typeof args.effort === "string" && args.effort.trim() ? args.effort.trim() : undefined;
  const modelEffortCheck = validateModelAndEffort(model, rawEffort);
  if (modelEffortCheck.error) return errorResult(modelEffortCheck.error);
  const cliEffort = modelEffortCheck.cliEffort;

  if (runningCount >= opts.maxConcurrent) {
    return errorResult(
      `dispatch_to_agy: ${runningCount} jobs already running (limit ${opts.maxConcurrent}). `
      + "Wait for one to finish, then retry — check_agy_task on the earlier job_id.",
    );
  }
  if (conversationId) {
    const holder = runningByConversation.get(conversationId);
    if (holder) {
      return errorResult(
        `dispatch_to_agy: conversation ${conversationId} already has a running job (${holder}). `
        + "One job per conversation at a time — poll check_agy_task until it finishes.",
      );
    }
  }

  const quota = await readQuota(opts);
  if (quota.known && typeof quota.remaining === "number" && quota.remaining <= opts.quotaFuseRemaining) {
    return errorResult(
      `dispatch_to_agy: Antigravity quota fuse — only ${(quota.remaining * 100).toFixed(1)}% of the tightest `
      + `bucket remains (fuse trips at ${(opts.quotaFuseRemaining * 100).toFixed(0)}%). `
      + "Wait for the 5-hour window to reset, or ask the owner to raise the job value first.",
    );
  }

  if (isExplicitPath(opts.exe) && !existsSync(opts.exe)) {
    return errorResult(
      `dispatch_to_agy: agy executable not found at ${opts.exe}. `
      + "Set GEMINI_WORKSPACE_AGY_BIN to the native agy executable path.",
    );
  }

  ensureTmpDir(opts);

  const requestedCwd = typeof args.cwd === "string" ? args.cwd.trim() : "";
  const selectedCwd = requestedCwd ? toPosixMountPath(requestedCwd) : undefined;
  if (isWindows && requestedCwd && !selectedCwd) return errorResult("dispatch_to_agy: cwd must be an absolute native Windows path");
  const cwdPosix = selectedCwd ? scopedPath(selectedCwd) : opts.tmpDirPosix;
  const cwdWindows = toWindowsPath(cwdPosix) ?? opts.tmpDirWindows;
  const jobId = newJobId();
  const startedAt = Date.now();

  const converted = await convertDocxInputs(args.docx_files, opts, jobId);
  if (converted.error) {
    return errorResult(converted.error);
  }

  const tempFiles = converted.entries.map((e) => e.outPosix);
  let promptText = prompt;
  if (converted.entries.length > 0) {
    const mappingLines = converted.entries.map(
      (e) => `- ${e.sourceDisplay} → ${e.outAgentPath}`,
    );
    promptText =
      "以下 .docx 文档已预先转为纯文本，请用 read_file 读取对应 .txt 路径后再回答（勿尝试直接读取原 .docx）：\n"
      + `${mappingLines.join("\n")}\n\n${promptText}`;
  }

  let promptFile: string | undefined;
  if (promptText.length > PROMPT_FILE_THRESHOLD_CHARS) {
    const fileName = `prompt-${jobId}.txt`;
    promptFile = join(opts.tmpDirPosix, fileName);
    writeFileSync(promptFile, promptText, "utf8");
    tempFiles.push(promptFile);
    const agentPromptPath = toWindowsPath(promptFile) ?? promptFile;
    promptText =
      `任务说明较长，已写入文件 ${agentPromptPath}。`
      + "请先用 read_file 读取该文件的完整内容，然后严格按其中的要求执行；不要复述文件内容。";
  }

  // Flags first, prompt last: agy's flag parser stops at the first positional
  // argument, so `-p <text>` must be the final pair.
  const spawnArgs = ["--output-format", "json", "--print-timeout", `${timeoutS}s`];
  if (model) spawnArgs.push("--model", model);
  if (cliEffort) spawnArgs.push("--effort", cliEffort);
  if (conversationId) spawnArgs.push("--conversation", conversationId);
  spawnArgs.push("-p", promptText);

  let resolveDone!: () => void;
  const done = new Promise<void>((resolve) => {
    resolveDone = resolve;
  });

  const job: JobRecord = {
    id: jobId,
    status: "running",
    startedAt,
    cwdPosix,
    cwdWindows,
    model,
    effort: cliEffort,
    conversationId,
    promptChars: prompt.length,
    promptFile,
    tempFiles,
    stdout: "",
    stderr: "",
    exitCode: null,
    timedOut: false,
    done,
    resolveDone,
  };
  jobs.set(jobId, job);
  runningCount += 1;
  if (conversationId) runningByConversation.set(conversationId, jobId);
  startSweeper();

  let proc: ChildProcess;
  try {
    proc = spawnCli(opts.exe, spawnArgs, {
      cwd: cwdPosix,
      env: childEnv(),
      windowsHide: true,
      stdio: ["ignore", "pipe", "pipe"],
    });
  } catch (error) {
    job.status = "error";
    job.errorMessage = error instanceof Error ? error.message : String(error);
    finalize(job, null, "", "");
    return errorResult(`dispatch_to_agy: failed to spawn agy — ${job.errorMessage}`);
  }
  runningProcs.set(jobId, proc);

  let stdout = "";
  let stderr = "";
  proc.stdout?.on("data", (chunk: Buffer) => {
    if (stdout.length < STDOUT_LIMIT_BYTES) stdout += chunk.toString("utf8");
  });
  proc.stderr?.on("data", (chunk: Buffer) => {
    if (stderr.length < 256 * 1024) stderr += chunk.toString("utf8");
  });

  const timer = setTimeout(() => {
    job.timedOut = true;
    job.status = "timeout";
    try {
      proc.kill("SIGTERM");
    } catch {
      /* already gone */
    }
    setTimeout(() => {
      try {
        if (isWindows) terminateWindowsChild(proc);
        else proc.kill("SIGKILL");
      } catch {
        /* ignore */
      }
    }, 5_000).unref?.();
  }, timeoutS * 1_000);
  timer.unref?.();

  proc.on("error", (error) => {
    clearTimeout(timer);
    job.errorMessage = error.message;
    finalize(job, null, stdout, stderr);
  });

  proc.on("close", (code) => {
    clearTimeout(timer);
    const { parsed, parseError } = parseAgyStdout(stdout);
    job.parsed = parsed;
    job.parseError = parseError;
    job.exitCode = code;
    if (parsed?.conversation_id) {
      job.conversationId = parsed.conversation_id;
      runningByConversation.set(parsed.conversation_id, jobId);
    }
    if (job.status === "timeout") {
      job.errorMessage = `timed out after ${timeoutS}s`;
    } else {
      const failure = successFailureReason(job);
      job.status = failure ? "error" : "done";
      job.errorMessage = failure;
    }
    finalize(job, code, stdout, stderr);
  });

  // Give instant failures (bad flag, not logged in, proxy hijack) a chance to
  // surface as a normal tool error instead of a job that dies on first poll.
  await Promise.race([
    done,
    new Promise<void>((resolve) => {
      const grace = setTimeout(resolve, INSTANT_FAILURE_GRACE_MS);
      grace.unref?.();
    }),
  ]);

  if (job.status !== "running") {
    if (job.status === "done" && job.parsed) {
      return okResult({
        job_id: job.id,
        status: "done",
        elapsed_s: elapsedSeconds(job),
        conversation_id: job.parsed.conversation_id,
        antigravity: job.parsed,
      });
    }
    return errorResult(
      `dispatch_to_agy: agy failed immediately — ${job.errorMessage ?? "unknown error"}\n`
      + `exit=${job.exitCode ?? "null"}\n${(job.stderr || job.stdout).slice(-1_500)}`,
    );
  }

  return okResult({
    job_id: job.id,
    status: "running",
    elapsed_s: elapsedSeconds(job),
    cwd: cwdWindows,
    model: model ?? null,
    conversation_id: conversationId ?? null,
    prompt_chars: prompt.length,
    prompt_spilled_to_file: Boolean(promptFile),
    docx_converted: converted.entries.length,
    timeout_s: timeoutS,
    next: `Call check_agy_task with this job_id (default wait_s=${DEFAULT_WAIT_S} long-polls automatically).`,
  });
}

// ──────────────────────────────────────────────────────────────────────────────
// check_agy_task
// ──────────────────────────────────────────────────────────────────────────────

async function checkAgyTask(args: Record<string, unknown>): Promise<AgyToolResult> {
  const jobId = typeof args.job_id === "string" ? args.job_id.trim() : "";
  if (!jobId) return errorResult("check_agy_task: `job_id` is required.");
  const job = jobs.get(jobId);
  if (!job) {
    return errorResult(
      `check_agy_task: unknown job_id ${jobId}. Finished jobs are kept for 1 hour; `
      + "after that you must dispatch again.",
    );
  }

  const rawWait = args.wait_s;
  const waitS = typeof rawWait === "number" && Number.isFinite(rawWait)
    ? Math.min(MAX_WAIT_S, Math.max(0, rawWait))
    : DEFAULT_WAIT_S;

  if (job.status === "running" && waitS > 0) {
    await Promise.race([
      job.done,
      new Promise<void>((resolve) => {
        const timer = setTimeout(resolve, Math.round(waitS * 1_000));
        timer.unref?.();
      }),
    ]);
  }

  if (job.status === "running") {
    // Deliberately minimal: a fresh job has no conversation_id until the CLI
    // exits, and guessing a transcript path just to fake a progress number is
    // worse than telling the caller the elapsed time.
    return okResult({
      job_id: job.id,
      status: "running",
      elapsed_s: elapsedSeconds(job),
    });
  }

  return okResult({
    job_id: job.id,
    status: job.status,
    elapsed_s: elapsedSeconds(job),
    exit_code: job.exitCode,
    timed_out: job.timedOut,
    cwd: job.cwdWindows,
    model: job.model ?? null,
    conversation_id: job.conversationId ?? null,
    error: job.errorMessage ?? null,
    antigravity: job.parsed ?? null,
    stdout_tail: job.parsed ? undefined : job.stdout.slice(-1_500) || undefined,
    stderr_tail: job.stderr ? job.stderr.slice(-1_500) : undefined,
  });
}

// ──────────────────────────────────────────────────────────────────────────────
// Entry point
// ──────────────────────────────────────────────────────────────────────────────

export async function callAgyDispatchTool(
  name: string,
  args: Record<string, unknown> | undefined,
): Promise<AgyToolResult> {
  if (toolsRestricted()) return errorResult("Antigravity dispatch is disabled by the restricted deployment policy");
  const safeArgs = args ?? {};
  try {
    if (name === "dispatch_to_agy") return await dispatchToAgy(safeArgs);
    if (name === "check_agy_task") return await checkAgyTask(safeArgs);
    return errorResult(`Unknown agy dispatch tool: ${name}`);
  } catch (error) {
    return errorResult(
      `${name} failed: ${error instanceof Error ? error.message : String(error)}`,
    );
  }
}

/** Kill every running agy job; called on gateway shutdown. */
export function disposeAgyDispatch(): void {
  for (const [, proc] of runningProcs) {
    try {
      proc.kill("SIGTERM");
    } catch {
      /* ignore */
    }
  }
  if (sweeper) {
    clearInterval(sweeper);
    sweeper = undefined;
  }
}
