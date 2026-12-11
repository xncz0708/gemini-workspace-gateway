import assert from "node:assert/strict";
import { once } from "node:events";
import { createServer as createHttpServer } from "node:http";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { loadConfig } from "../config.js";
import { createServer } from "../server.js";
import { isWindows } from "./paths.js";

test("native bin/mcp-stdio and local HTTP metadata: shared scoped read versus denied read", { skip: !isWindows }, async (t) => {
  const top = await mkdtemp(join(tmpdir(), "gemini-native-transports-"));
  const root = join(top, "workspace");
  await mkdir(root);
  const inside = join(root, "inside.txt"), outside = join(top, "outside.txt");
  await writeFile(inside, "synthetic-inside");
  await writeFile(outside, "synthetic-outside");
  await writeFile(join(top, "config.jsonc"), JSON.stringify({
    agy: { workspace: root, agyHome: join(top, "agy"), holdMs: 1000 },
    storage: { stateDir: join(top, "state") }, skills: { enabled: false },
    activity: { enabled: false }, logging: { level: "error" },
  }));
  const overrides = {
    GEMINI_WORKSPACE_CONFIG_DIR: top,
    GEMINI_WORKSPACE_ALLOWED_ROOTS: root,
    GEMINI_WORKSPACE_OAUTH_OWNER_TOKEN: "synthetic-native-transport-test-only",
    GEMINI_WORKSPACE_BACKENDS_ENABLED: "0",
    GEMINI_WORKSPACE_COLLAPSE_MUTATING_TOOLS: "1",
    GEMINI_WORKSPACE_CODE_MODE: "1",
  };
  const client = new Client({ name: "win-transport", version: "1" });
  const transport = new StdioClientTransport({ command: process.execPath,
    args: [resolve("bin/mcp-stdio.js")], env: overrides, stderr: "ignore" });
  try {
    await client.connect(transport);
    const { tools } = await client.listTools();
    assert.equal(tools.find((x) => x.name === "read_file")?.annotations?.readOnlyHint, true);
    assert.equal(tools.find((x) => x.name === "read_file")?.annotations?.destructiveHint, false);
    assert.ok(!tools.some((x) => ["write_file", "run_command"].includes(x.name)));
    const code = "return Promise.all([tools.call('read_file',{Path:" + JSON.stringify(inside)
      + "}),tools.tryCall('read_file',{Path:" + JSON.stringify(outside) + "})]);";
    const result = await client.callTool({ name: "execute", arguments: { code } });
    const evidence = JSON.stringify(result);
    assert.match(evidence, /synthetic-inside/);
    assert.match(evidence, /outside the allowed workspace roots/);
    assert.doesNotMatch(evidence, /synthetic-outside/);
  } finally { await client.close(); }

  const config = loadConfig({ ...process.env, ...overrides });
  const factory = process.env.GEMINI_WORKSPACE_TEST_BUILT_HTTP === "1"
    ? (await import(pathToFileURL(resolve("dist/server.js")).href)).createServer as typeof createServer
    : createServer;
  const gateway = await factory(config);
  const http = createHttpServer(gateway.app);
  try {
    http.listen(0, "127.0.0.1");
    await once(http, "listening");
    const base = "http://127.0.0.1:" + (http.address() as AddressInfo).port;
    const meta = await fetch(base + "/.well-known/oauth-authorization-server");
    assert.equal(meta.status, 200);
    assert.equal((await meta.json()).issuer, config.publicBaseUrl);
    const web = await fetch(base + "/web/");
    assert.equal(web.status, 200);
    assert.match(await web.text(), /password/i);
    const mcp = await fetch(base + "/mcp", { method: "POST", headers: {
      "Content-Type": "application/json", "Accept": "application/json, text/event-stream",
    }, body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }) });
    assert.equal(mcp.status, 401);
    await mcp.arrayBuffer();
  } finally {
    await Promise.all([
      new Promise<void>((done) => { http.close(() => done()); http.closeAllConnections(); }),
      gateway.close(),
    ]);
    await rm(top, { recursive: true, force: true });
  }
  assert.equal(http.listening, false);
});
