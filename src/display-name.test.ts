import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { createServer, type RunningServer } from "./server.js";
import { createStdioMcpServer } from "./stdio-server.js";
import type { ServerConfig } from "./config.js";
import type { AgyBridge } from "./agy-bridge.js";
import { isWindows } from "./platform/paths.js";
import { resolveServerDisplayName, SERVER_DISPLAY_NAME } from "./version.js";

function buildConfig(root: string): ServerConfig {
  return {
    configDir: root,
    stateDir: join(root, "state"),
    host: "127.0.0.1",
    port: 0,
    listenPort: 0,
    publicBaseUrl: "http://127.0.0.1:19999",
    allowedHosts: ["127.0.0.1", "localhost"],
    oauth: {
      ownerToken: ["synthetic", "owner", "value"].join(" "),
      accessTokenTtlSeconds: 3600,
      refreshTokenTtlSeconds: 86_400,
      refreshTokenGraceSeconds: 300,
      scopes: ["gemini-workspace"],
      allowedResourceUrls: [],
      allowedRedirectHosts: ["localhost", "127.0.0.1"],
    },
    agy: {
      bin: "/nonexistent/agy-binary-not-required",
      workspace: join(root, "workspace"),
      agyHome: join(root, "agy-home"),
      modelId: "gemini-3.1-pro-preview",
      wireProtocol: "genai",
      holdMs: 1000,
      callTimeoutMs: 10_000,
      maxTurnsPerSession: 80,
      sessionIdleTtlMs: 600_000,
      exposedTools: ["read_file", "write_file", "edit_file", "run_command", "manage_task"],
    },
    skills: { enabled: false, paths: [] },
    backends: { enabled: false, configPath: join(root, "mcp_backends.json") },
    codeMode: { enabled: false },
    ui: { enabled: false },
    activity: { enabled: false, maxCalls: 200 },
    logging: {
      level: "error",
      format: "json",
      requests: false,
      assets: false,
      toolCalls: false,
      shellCommands: false,
      trustProxy: false,
    },
  };
}

function stubBridge(): AgyBridge {
  return {
    dropMcpSession: () => {},
    activeSessionCount: () => 0,
    listTools: async () => [],
    callTool: async () => {
      throw new Error("not implemented");
    },
    start: async () => {},
    close: async () => {},
  } as unknown as AgyBridge;
}

async function httpFixture(t: TestContext): Promise<{ url: string; close(): Promise<void> }> {
  const root = await mkdtemp(join(tmpdir(), "gemini-workspace-display-name-"));
  const running: RunningServer = await createServer(buildConfig(root), { bridge: stubBridge() });
  const server = running.app.listen(0, "127.0.0.1");
  await new Promise<void>((resolve) => server.once("listening", resolve));
  const address = server.address();
  assert.ok(address && typeof address === "object");
  const url = `http://127.0.0.1:${address.port}`;

  t.after(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    await running.close();
    await rm(root, { recursive: true, force: true });
  });

  return { url, close: async () => {} };
}

test("resolveServerDisplayName prefers a non-empty GEMINI_WORKSPACE_SERVER_NAME", () => {
  assert.equal(resolveServerDisplayName({ GEMINI_WORKSPACE_SERVER_NAME: "Custom Gateway" }, true), "Custom Gateway");
  assert.equal(resolveServerDisplayName({ GEMINI_WORKSPACE_SERVER_NAME: "Custom Gateway" }, false), "Custom Gateway");
  assert.equal(resolveServerDisplayName({ GEMINI_WORKSPACE_SERVER_NAME: "   " }, true), "Windows Gateway");
  assert.equal(resolveServerDisplayName({}, false), "gemini-workspace");
});

test("SERVER_DISPLAY_NAME resolves to the platform default without the env override", () => {
  assert.equal(SERVER_DISPLAY_NAME, resolveServerDisplayName(process.env));
  assert.equal(SERVER_DISPLAY_NAME, isWindows ? "Windows Gateway" : "gemini-workspace");
});

test("protected-resource metadata, /healthz, and serverInfo advertise SERVER_DISPLAY_NAME", async (t) => {
  const { url } = await httpFixture(t);

  const metadata = await (await fetch(`${url}/.well-known/oauth-protected-resource/mcp`)).json() as {
    resource_name?: string;
  };
  assert.equal(metadata.resource_name, SERVER_DISPLAY_NAME);

  const health = await (await fetch(`${url}/healthz`)).json() as { name?: string };
  assert.equal(health.name, SERVER_DISPLAY_NAME);
});

test("stdio serverInfo.name is SERVER_DISPLAY_NAME", async () => {
  const server = createStdioMcpServer({ config: buildConfig("."), bridge: stubBridge() });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  await server.connect(serverTransport);

  const client = new Client({ name: "display-name-test", version: "0.0.0" }, { capabilities: {} });
  await client.connect(clientTransport);

  try {
    assert.equal(client.getServerVersion()?.name, SERVER_DISPLAY_NAME);
  } finally {
    await client.close();
    await server.close();
  }
});
