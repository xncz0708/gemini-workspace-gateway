/**
 * Gateway-core acceptance run — proves OAuth state durability across a process
 * restart and the client_secret_expires_at contract, over real HTTP against the
 * real server code (spawned through tsx, the way the Windows service runs).
 *
 * Run from the repo so node resolves node_modules:
 *   node --import ./bin/silence-sqlite-warning.js scripts/acceptance-gateway-core.mjs
 *
 * Optional env overrides:
 *   GATEWAY_CORE_PUBLIC_HOST   (default your-node.example.ts.net — an example
 *                              placeholder; set it to your real public Funnel
 *                              host when running this yourself)
 *   GATEWAY_CORE_PORT          (default 7679 — must never be the live service port)
 *
 * The state dir, config dir, and all secrets are synthetic and created fresh
 * under the system temp dir; tokens/secrets are never printed.
 */
import { spawn } from "node:child_process";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { connect } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { request } from "node:http";
import { DatabaseSync } from "node:sqlite";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const PUBLIC_HOST = process.env.GATEWAY_CORE_PUBLIC_HOST || "your-node.example.ts.net";
const PORT = Number(process.env.GATEWAY_CORE_PORT || 7679);
const PUBLIC_BASE_URL = `https://${PUBLIC_HOST}`;
const RESOURCE = `${PUBLIC_BASE_URL}/mcp`;
const MCP_RELAY = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-edd6ec96e41599823b37ee66";
const REDIRECT_URIS = [
  "oauth-redirect.googleusercontent.com",
  "oauth-redirect-sandbox.googleusercontent.com",
  "oauth-redirect-test.googleusercontent.com",
].flatMap((host) => [
  `https://${host}/r/user_bound_custom-mcp-edd6ec96e41599823b37ee66`,
  `https://${host}/a/user_bound_custom-mcp-edd6ec96e41599823b37ee66`,
]);

const results = [];
const record = (name, ok, detail = "") => {
  results.push({ name, ok });
  console.error(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

// ── temp fixtures ────────────────────────────────────────────────────────────
const supervisorTemp = process.env.GATEWAY_CORE_TEMP_ROOT || join(tmpdir(), "gemini-workspace-acceptance");
mkdirSync(supervisorTemp, { recursive: true });
const root = mkdtempSync(join(supervisorTemp, "acceptance-oauth-"));
const configDir = join(root, "config");
const stateDir = join(root, "state");
const workspace = join(root, "workspace");
const backendsPath = join(root, "mcp_backends.json");
const serverLog = join(root, "server.log");
for (const dir of [configDir, stateDir, workspace]) mkdirSync(dir, { recursive: true });
writeFileSync(backendsPath, JSON.stringify({ gateway: { defaultTimeoutMs: 15000 }, backends: [] }));
writeFileSync(
  join(configDir, "config.jsonc"),
  JSON.stringify({
    $schema: "https://raw.githubusercontent.com/Waishnav/devspace/main/schema/v1/devspace.schema.json",
    configVersion: 1,
    server: { publicBaseUrl: PUBLIC_BASE_URL, trustProxy: "loopback" },
    storage: { stateDir },
    agy: { workspace },
    skills: { enabled: false },
    ui: { enabled: false },
    activity: { enabled: false },
    logging: { level: "error", requests: false, toolCalls: false },
  }, null, 2),
);

const OWNER_TOKEN = randomBytes(32).toString("base64url"); // synthetic, never printed
const childEnv = {
  ...process.env,
  GEMINI_WORKSPACE_CONFIG_DIR: configDir,
  GEMINI_WORKSPACE_OAUTH_OWNER_TOKEN: OWNER_TOKEN,
  GEMINI_WORKSPACE_LISTEN_PORT: String(PORT),
  GEMINI_WORKSPACE_BACKENDS: backendsPath,
};

// ── helpers ──────────────────────────────────────────────────────────────────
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

function pkce() {
  const verifier = randomBytes(48).toString("base64url");
  return { verifier, challenge: createHash("sha256").update(verifier).digest("base64url") };
}

const servers = [];
function startServer() {
  const child = spawn(
    process.execPath,
    ["node_modules/tsx/dist/cli.mjs", "--import", "./bin/silence-sqlite-warning.js", "src/cli.ts", "serve"],
    { cwd: repoRoot, env: childEnv, stdio: ["ignore", "pipe", "pipe"], windowsHide: true },
  );
  child.stdout.on("data", (chunk) => writeFileSync(serverLog, chunk.toString("utf8"), { flag: "a" }));
  child.stderr.on("data", (chunk) => writeFileSync(serverLog, chunk.toString("utf8"), { flag: "a" }));
  // Capture the exit promise at spawn so a kill in the future never races the one-shot "exit" event.
  const exited = new Promise((resolveExit) => child.once("exit", () => resolveExit()));
  servers.push({ child, exited });
  const ready = new Promise((resolveReady, rejectReady) => {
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
  });
  return { child, ready };
}

async function stopServer(server) {
  const { child, exited } = server;
  if (child.exitCode === null && !child.killed && !child.signalCode) child.kill("SIGTERM");
  await exited;
}

async function runAuthorizeFlow({ clientId, clientSecret }) {
  const { verifier, challenge } = pkce();
  const state = randomUUID();
  const authorizePath = `/authorize?${urlEncoded({
    response_type: "code",
    client_id: clientId,
    redirect_uri: MCP_RELAY,
    code_challenge: challenge,
    code_challenge_method: "S256",
    scope: "gemini-workspace",
    state,
    resource: RESOURCE,
  })}`;
  const consentPage = await httpRequest(authorizePath);
  const consentOk = consentPage.status === 200 && consentPage.body.includes("Connect Windows Gateway");
  if (!consentOk) {
    console.error(`authorize GET status=${consentPage.status} body=${consentPage.body.slice(0, 400)}`);
  }

  const consentPost = await httpRequest("/authorize", {
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: urlEncoded({
      response_type: "code",
      client_id: clientId,
      redirect_uri: MCP_RELAY,
      code_challenge: challenge,
      code_challenge_method: "S256",
      scope: "gemini-workspace",
      state,
      resource: RESOURCE,
      owner_token: OWNER_TOKEN,
    }),
  });
  const codeMatch = consentPost.body.match(/[?&]code=([^&"'<]+)/);
  const consentPosted = (consentPost.status === 200 || consentPost.status === 302) && Boolean(codeMatch);

  if (!consentOk || !consentPosted) {
    return { consentOk, consentPosted, tokenRes: null, tokens: null };
  }

  const tokenRes = await httpRequest("/token", {
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: urlEncoded({
      grant_type: "authorization_code",
      code: codeMatch[1],
      code_verifier: verifier,
      redirect_uri: MCP_RELAY,
      client_id: clientId,
      client_secret: clientSecret,
    }),
  });
  return {
    consentOk,
    consentPosted,
    tokenRes,
    tokens: tokenRes.status === 200 ? JSON.parse(tokenRes.body) : null,
  };
}

function parseJsonRpc(res) {
  if ((res.headers["content-type"] ?? "").includes("text/event-stream")) {
    const dataLine = res.body.split("\n").filter((line) => line.startsWith("data:")).at(-1) ?? "{}";
    return JSON.parse(dataLine.slice(5).trim());
  }
  return JSON.parse(res.body);
}

// ── main ─────────────────────────────────────────────────────────────────────
try {
  if (await portBusy(PORT)) {
    throw new Error(`port ${PORT} is already in use — refusing to start a test gateway`);
  }
  record(`port ${PORT} free before start`, true);

  // 1-2. fresh state dir → server A → register, authorize, token exchange
  const serverA = startServer();
  await serverA.ready;
  record("server A listening", true);

  const registerRes = await httpRequest("/register", {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({
      client_name: "Google",
      token_endpoint_auth_method: "client_secret_post",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      redirect_uris: REDIRECT_URIS,
    }),
  });
  const registered = JSON.parse(registerRes.body);
  record(
    "register → 201 with client_id + client_secret",
    registerRes.status === 201 && Boolean(registered.client_id) && Boolean(registered.client_secret),
    `status=${registerRes.status}`,
  );
  record(
    "register → client_secret_expires_at is 0 or absent (never a finite date)",
    registered.client_secret_expires_at === undefined || registered.client_secret_expires_at === 0,
    `value=${JSON.stringify(registered.client_secret_expires_at)}`,
  );

  const flowA = await runAuthorizeFlow({ clientId: registered.client_id, clientSecret: registered.client_secret });
  record("GET /authorize → consent page", flowA.consentOk);
  record("consent POST with owner token → authorization code", flowA.consentPosted);
  record(
    "POST /token (authorization_code) → access + refresh token",
    Boolean(flowA.tokens?.access_token && flowA.tokens?.refresh_token),
    `status=${flowA.tokenRes?.status}`,
  );

  const metadataJson = JSON.parse((await httpRequest("/.well-known/oauth-protected-resource/mcp")).body);
  record(
    "protected-resource metadata resource_name",
    metadataJson.resource_name === "Windows Gateway",
    `value=${JSON.stringify(metadataJson.resource_name)}`,
  );

  // 3. restart durability: server B on the same state dir
  await stopServer(serverA);
  const serverB = startServer();
  await serverB.ready;
  record("server B restarted on the same state dir", true);

  const refreshRes = await httpRequest("/token", {
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: urlEncoded({
      grant_type: "refresh_token",
      refresh_token: flowA.tokens.refresh_token,
      client_id: registered.client_id,
      client_secret: registered.client_secret,
    }),
  });
  const refreshed = refreshRes.status === 200 ? JSON.parse(refreshRes.body) : null;
  if (!refreshed) {
    throw new Error(`refresh after restart failed (status ${refreshRes.status}) — aborting before MCP checks`);
  }
  record(
    "refresh_token grant after restart → 200 with new tokens",
    refreshRes.status === 200 && Boolean(refreshed?.access_token) && Boolean(refreshed?.refresh_token),
    `status=${refreshRes.status}`,
  );

  const initRes = await httpRequest("/mcp", {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "acceptance-gateway-core", version: "1.0.0" },
      },
    }),
    extraHeaders: { Authorization: `Bearer ${refreshed.access_token}` },
  });
  const initJson = parseJsonRpc(initRes);
  record(
    "/mcp initialize after restart → serverInfo.name",
    initRes.status === 200 && initJson?.result?.serverInfo?.name === "Windows Gateway",
    `status=${initRes.status} name=${JSON.stringify(initJson?.result?.serverInfo?.name)}`,
  );

  const sessionId = initRes.headers["mcp-session-id"];
  const listRes = await httpRequest("/mcp", {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
    extraHeaders: { Authorization: `Bearer ${refreshed.access_token}`, ...(sessionId ? { "mcp-session-id": sessionId } : {}) },
  });
  const listJson = parseJsonRpc(listRes);
  record(
    "tools/list after restart works",
    listRes.status === 200 && Array.isArray(listJson?.result?.tools) && listJson.result.tools.length > 0,
    `status=${listRes.status} tools=${listJson?.result?.tools?.length}`,
  );

  // 4. negative checks
  const noToken = await httpRequest("/mcp", {
    method: "POST",
    contentType: "application/json",
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "x", version: "0" } } }),
  });
  record("/mcp without token → 401", noToken.status === 401, `status=${noToken.status}`);

  const badRefresh = await httpRequest("/token", {
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: urlEncoded({
      grant_type: "refresh_token",
      refresh_token: `garbage-${randomUUID()}`,
      client_id: registered.client_id,
      client_secret: registered.client_secret,
    }),
  });
  const badRefreshJson = JSON.parse(badRefresh.body);
  record(
    "garbage refresh token → 400 invalid_grant",
    badRefresh.status === 400 && badRefreshJson.error === "invalid_grant",
    `status=${badRefresh.status} error=${badRefreshJson.error}`,
  );

  // 5. client_secret_expires_at contract, imported-row style
  await stopServer(serverB);
  const db = new DatabaseSync(join(stateDir, "gemini-workspace.sqlite"));
  const storedJson = JSON.parse(db.prepare("select client_json from oauth_clients where client_id = ?").get(registered.client_id).client_json);
  record(
    "dynamically registered client stores client_secret_expires_at = 0 inside client_json",
    storedJson.client_secret_expires_at === 0,
    `value=${JSON.stringify(storedJson.client_secret_expires_at)}`,
  );

  const now = Math.floor(Date.now() / 1000);
  const expiredSecret = randomBytes(24).toString("hex");
  const liveSecret = randomBytes(24).toString("hex");
  const baseClient = {
    client_name: "SupervisorImportProbe",
    token_endpoint_auth_method: "client_secret_post",
    grant_types: ["authorization_code", "refresh_token"],
    response_types: ["code"],
    redirect_uris: REDIRECT_URIS,
  };
  const insert = db.prepare("insert into oauth_clients (client_id, client_json, issued_at) values (?, ?, ?)");
  // Mirror an SDK-registered row: client_id and client_id_issued_at also live inside client_json.
  insert.run("synthetic-expired-client", JSON.stringify({ ...baseClient, client_id: "synthetic-expired-client", client_id_issued_at: now, client_secret: expiredSecret, client_secret_expires_at: now - 3600 }), now);
  insert.run("synthetic-never-expires-client", JSON.stringify({ ...baseClient, client_id: "synthetic-never-expires-client", client_id_issued_at: now, client_secret: liveSecret, client_secret_expires_at: 0 }), now);
  db.close();

  const serverC = startServer();
  await serverC.ready;

  const expiredRes = await httpRequest("/token", {
    method: "POST",
    contentType: "application/x-www-form-urlencoded",
    body: urlEncoded({
      grant_type: "refresh_token",
      refresh_token: `garbage-${randomUUID()}`,
      client_id: "synthetic-expired-client",
      client_secret: expiredSecret,
    }),
  });
  const expiredJson = JSON.parse(expiredRes.body);
  record(
    "(a) imported row with past client_secret_expires_at → 400 invalid_client even with the right secret",
    expiredRes.status === 400 && expiredJson.error === "invalid_client" && /expired/i.test(expiredJson.error_description ?? ""),
    `status=${expiredRes.status} error=${expiredJson.error}`,
  );

  const neverExpiry = await runAuthorizeFlow({ clientId: "synthetic-never-expires-client", clientSecret: liveSecret });
  record(
    "(b) imported row with client_secret_expires_at = 0 → authorize + token exchange works",
    neverExpiry.consentOk && neverExpiry.consentPosted && neverExpiry.tokens !== null,
    `token status=${neverExpiry.tokenRes?.status}`,
  );

  await stopServer(serverC);
} catch (error) {
  record("unexpected failure", false, error instanceof Error ? (error.stack ?? error.message) : String(error));
} finally {
  for (const { child } of servers) {
    if (child.exitCode === null && !child.killed && !child.signalCode) child.kill("SIGTERM");
  }
  await Promise.all(servers.map(({ exited }) => exited));
  if (process.env.GATEWAY_CORE_KEEP) {
    console.error(`kept fixtures at ${root}`);
  } else {
    rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  }
}

const failed = results.filter((r) => !r.ok);
console.log(JSON.stringify({ ok: failed.length === 0, total: results.length, failed: failed.length, results }, null, 2));
process.exitCode = failed.length === 0 ? 0 : 1;
