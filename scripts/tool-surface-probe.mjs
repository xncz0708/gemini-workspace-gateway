/**
 * Gateway-core tool-surface probe — starts an unrestricted loopback gateway on
 * port 7679 exactly as the Windows service will run (no allowed roots, code
 * mode on, backends on with an empty backend list, pwsh shell), walks the real
 * OAuth flow, then records `initialize`, `tools/list`, and safe tool calls
 * against a scratch dir under the temp root. Nothing outside the scratch dir
 * is read or written; no dispatch_to_agy (external Antigravity CLI).
 *
 * Run from the repo so node resolves node_modules:
 *   node --import ./bin/silence-sqlite-warning.js scripts/tool-surface-probe.mjs
 *
 * Optional env overrides:
 *   TOOL_PROBE_PUBLIC_HOST  (default your-node.example.ts.net — an example
 *                           placeholder; set it to your real public Funnel
 *                           host when running this yourself)
 *   TOOL_PROBE_PORT         (default 7679 — must never be the live service port)
 *   TOOL_PROBE_KEEP         (set to 1 to keep fixtures for debugging)
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const PUBLIC_HOST = process.env.TOOL_PROBE_PUBLIC_HOST || "your-node.example.ts.net";
const PORT = Number(process.env.TOOL_PROBE_PORT || 7679);
const RESOURCE = `https://${PUBLIC_HOST}/mcp`;
const MCP_RELAY = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-edd6ec96e41599823b37ee66";

function portBusy(port) {
  return new Promise((resolveProbe) => {
    const socket = connect({ host: "127.0.0.1", port, timeout: 1000 });
    socket.once("connect", () => { socket.destroy(); resolveProbe(true); });
    socket.once("error", () => resolveProbe(false));
    socket.once("timeout", () => { socket.destroy(); resolveProbe(false); });
  });
}

function httpRequest(path, { method = "GET", body, contentType, extraHeaders = {} } = {}) {
  return new Promise((resolveRequest, rejectRequest) => {
    const req = request(
      {
        host: "127.0.0.1",
        port: PORT,
        path,
        method,
        headers: {
          // Mirror the Tailscale Funnel: public Host, https proto, client XFF.
          Host: PUBLIC_HOST,
          "X-Forwarded-Proto": "https",
          "X-Forwarded-For": "203.0.113.7",
          Accept: "application/json, text/event-stream",
          ...(contentType ? { "Content-Type": contentType } : {}),
          ...(body !== undefined ? { "Content-Length": Buffer.byteLength(body) } : {}),
          ...extraHeaders,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => resolveRequest({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString("utf8") }));
      },
    );
    req.on("error", rejectRequest);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const urlEncoded = (fields) => new URLSearchParams(Object.entries(fields).filter(([, v]) => v !== undefined)).toString();

function parseJsonRpc(res) {
  if ((res.headers["content-type"] ?? "").includes("text/event-stream")) {
    const dataLine = res.body.split("\n").filter((line) => line.startsWith("data:")).at(-1) ?? "{}";
    return JSON.parse(dataLine.slice(5).trim());
  }
  return JSON.parse(res.body);
}

// ── fixtures ─────────────────────────────────────────────────────────────────
const tempRoot = process.env.TOOL_PROBE_TEMP_ROOT || join(tmpdir(), "gemini-workspace-probe");
mkdirSync(tempRoot, { recursive: true });
const root = mkdtempSync(join(tempRoot, "tool-surface-"));
const configDir = join(root, "config");
const stateDir = join(root, "state");
const scratch = join(root, "scratch");
const backendsPath = join(root, "mcp_backends.json");
const serverLog = join(root, "server.log");
for (const dir of [configDir, stateDir, scratch]) mkdirSync(dir, { recursive: true });
writeFileSync(backendsPath, JSON.stringify({ gateway: { defaultTimeoutMs: 15000 }, backends: [] }));
writeFileSync(join(scratch, "probe.txt"), "alpha\nbravo\ncharlie\n");
writeFileSync(
  join(configDir, "config.jsonc"),
  JSON.stringify({
    $schema: "https://raw.githubusercontent.com/Waishnav/devspace/main/schema/v1/devspace.schema.json",
    configVersion: 1,
    server: { publicBaseUrl: `https://${PUBLIC_HOST}`, trustProxy: "loopback" },
    storage: { stateDir },
    agy: { workspace: scratch },
  }, null, 2),
);

const OWNER_TOKEN = randomBytes(32).toString("base64url"); // synthetic, never printed
const childEnv = {
  ...process.env,
  GEMINI_WORKSPACE_CONFIG_DIR: configDir,
  GEMINI_WORKSPACE_OAUTH_OWNER_TOKEN: OWNER_TOKEN,
  GEMINI_WORKSPACE_LISTEN_PORT: String(PORT),
  GEMINI_WORKSPACE_BACKENDS: backendsPath,
  GEMINI_WORKSPACE_COLLAPSE_MUTATING_TOOLS: "0",
  GEMINI_WORKSPACE_WINDOWS_SHELL: "pwsh",
};

const servers = [];
function startServer() {
  const child = spawn(
    process.execPath,
    ["node_modules/tsx/dist/cli.mjs", "--import", "./bin/silence-sqlite-warning.js", "src/cli.ts", "serve"],
    { cwd: repoRoot, env: childEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  child.stdout.on("data", (chunk) => writeFileSync(serverLog, chunk.toString("utf8"), { flag: "a" }));
  child.stderr.on("data", (chunk) => writeFileSync(serverLog, chunk.toString("utf8"), { flag: "a" }));
  const exited = new Promise((resolveExit) => child.once("exit", () => resolveExit()));
  servers.push({ child, exited });
  return {
    child,
    ready: new Promise((resolveReady, rejectReady) => {
      let out = "";
      const onData = (chunk) => {
        out += chunk.toString("utf8");
        if (out.includes("listening on")) {
          child.stdout.off("data", onData);
          resolveReady();
        }
      };
      child.stdout.on("data", onData);
      child.once("exit", (code) => rejectReady(new Error(`gateway exited before listening (code ${code})`)));
    }),
  };
}

async function stopServer(server) {
  const { child, exited } = server;
  if (child.exitCode === null && !child.killed && !child.signalCode) child.kill("SIGTERM");
  await exited;
}

const calls = [];
let rpcId = 10;
let bearerToken;
let mcpSessionId;

async function mcpRpc(method, params) {
  rpcId += 1;
  const res = await httpRequest("/mcp", {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({ jsonrpc: "2.0", id: rpcId, method, params }),
    extraHeaders: { Authorization: `Bearer ${bearerToken}`, ...(mcpSessionId ? { "mcp-session-id": mcpSessionId } : {}) },
  });
  return { res, json: parseJsonRpc(res) };
}

async function callTool(name, args) {
  const t0 = Date.now();
  const { res, json } = await mcpRpc("tools/call", { name, arguments: args });
  const ms = Date.now() - t0;
  const text = (json?.result?.content ?? []).map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");
  const entry = { name, ms, status: res.status, isError: Boolean(json?.result?.isError), text: text.slice(0, 300) };
  calls.push(entry);
  console.error(`${entry.isError || res.status !== 200 ? "FAIL" : "ok  "}  ${name} (${ms}ms)${entry.isError ? ` — ${text.split("\n")[0].slice(0, 200)}` : ""}`);
  return entry;
}

// ── main ─────────────────────────────────────────────────────────────────────
let verdict = { ok: false };
try {
  if (await portBusy(PORT)) throw new Error(`port ${PORT} is already in use — refusing to start a test gateway`);
  const server = startServer();
  await server.ready;
  console.error("gateway listening");

  // OAuth: register → authorize → token
  const registerRes = await httpRequest("/register", {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({
      client_name: "Google",
      token_endpoint_auth_method: "client_secret_post",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      redirect_uris: [MCP_RELAY, "https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-edd6ec96e41599823b37ee66"],
    }),
  });
  const registered = JSON.parse(registerRes.body);
  if (registerRes.status !== 201) throw new Error(`register failed: ${registerRes.status}`);

  const verifier = randomBytes(48).toString("base64url");
  const challenge = createHash("sha256").update(verifier).digest("base64url");
  const state = randomUUID();
  const consentPost = await httpRequest("/authorize", {
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: urlEncoded({
      response_type: "code",
      client_id: registered.client_id,
      redirect_uri: MCP_RELAY,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "gemini-workspace",
      state,
      resource: RESOURCE,
      owner_token: OWNER_TOKEN,
    }),
  });
  const code = consentPost.body.match(/[?&]code=([^&"'<]+)/)?.[1];
  if (!code) throw new Error(`consent POST did not yield a code (status ${consentPost.status})`);

  const tokenRes = await httpRequest("/token", {
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: urlEncoded({
      grant_type: "authorization_code",
      code,
      code_verifier: verifier,
      redirect_uri: MCP_RELAY,
      client_id: registered.client_id,
      client_secret: registered.client_secret,
    }),
  });
  bearerToken = JSON.parse(tokenRes.body).access_token;
  if (!bearerToken) throw new Error(`token exchange failed (status ${tokenRes.status})`);

  // initialize + tools/list
  const init = await mcpRpc("initialize", {
    protocolVersion: "2025-06-18",
    capabilities: {},
    clientInfo: { name: "tool-surface-probe", version: "1.0.0" },
  });
  mcpSessionId = init.res.headers["mcp-session-id"];
  const serverInfo = init.json?.result?.serverInfo;
  console.error(`serverInfo: ${JSON.stringify(serverInfo)}`);

  const listing = await mcpRpc("tools/list", {});
  const toolNames = (listing.json?.result?.tools ?? []).map((t) => t.name).sort();
  console.error(`tools (${toolNames.length}): ${toolNames.join(", ")}`);

  const healthz = await httpRequest("/healthz");
  console.error(`healthz: ${healthz.body}`);

  const filePath = join(scratch, "hello.txt");

  // Safe tool calls, scratch dir only.
  await callTool("write_file", { Path: filePath, Content: "alpha\nbravo\ncharlie\n" });
  await callTool("read_file", { Path: filePath, StartLine: 1, EndLine: 2 });
  await callTool("edit_file", { Path: filePath, Target: "bravo", Replacement: "bravo2" });

  const gitRun = await callTool("run_command", { CommandLine: "git --version", toolSummary: "probe git version", WaitMsBeforeAsync: 3000 });

  // manage_task: start via an async run_command (holds 300ms, task keeps running), then poll.
  const bgRun = await callTool("run_command", { CommandLine: "Start-Sleep -Seconds 4; Write-Output done-task", toolSummary: "probe background task", WaitMsBeforeAsync: 300 });
  const taskId = bgRun.text.match(/task id: (\S+)/)?.[1];
  if (taskId) {
    await callTool("manage_task", { Action: "list" });
    await callTool("manage_task", { Action: "status", TaskId: taskId });
  } else {
    calls.push({ name: "manage_task", ms: 0, isError: true, text: "no task id in run_command output" });
    console.error("FAIL  manage_task — no task id in run_command output");
  }

  await callTool("batch_search", { cwd: scratch, queries: [{ type: "text", pattern: "bravo2" }] });
  await callTool("read_slices", { cwd: scratch, slices: [{ path: "hello.txt", ranges: [[1, 2]] }] });
  await callTool("quick_outline", { cwd: scratch, paths: ["hello.txt"] });
  // run_checks executes arbitrary shell commands, so it is pointed at the
  // scratch cwd with version-print commands only — nothing outside scratch.
  await callTool("run_checks", {
    cwd: scratch,
    commands: [
      { name: "git", command: "git --version" },
      { name: "node", command: "node --version" },
    ],
  });

  const codeModeCode = [
    `const p = ${JSON.stringify(filePath)};`,
    "const read = await tools.read_file({ Path: p, StartLine: 1, EndLine: 1 });",
    "const out = await tools.write_file({ Path: p + '.codemode', Content: 'via execute' });",
    "return { readText: read.text, readError: read.isError, writeError: out.isError };",
  ].join("\n");
  await callTool("execute", { code: codeModeCode, yield_time_ms: 5000 });

  await stopServer(server);

  verdict = {
    ok: calls.every((c) => !c.isError && c.status === 200) && toolNames.length > 0,
    publicBaseUrl: `https://${PUBLIC_HOST}`,
    serverInfo,
    toolCount: toolNames.length,
    toolNames,
    calls,
    slowCalls: calls.filter((c) => c.ms > 45_000).map((c) => c.name),
  };
} catch (error) {
  verdict = { ok: false, error: error instanceof Error ? (error.stack ?? error.message) : String(error), calls };
} finally {
  for (const { child } of servers) {
    if (child.exitCode === null && !child.killed && !child.signalCode) child.kill("SIGTERM");
  }
  await Promise.all(servers.map(({ exited }) => exited));
  if (process.env.TOOL_PROBE_KEEP) {
    console.error(`kept fixtures at ${root}`);
  } else {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
}

console.log(JSON.stringify(verdict, null, 2));
process.exitCode = verdict.ok ? 0 : 1;
