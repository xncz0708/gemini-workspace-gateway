import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { defaultGeminiWorkspaceConfig } from "./config-schema.js";
import { SqliteOAuthClientsStore, SqliteOAuthStore } from "./oauth-store.js";

const geminiUri = "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-edd6ec96e41599823b37ee66";
// Gemini registers six at once; only the first shape below is one it has actually sent.
const geminiBatch = [
  geminiUri,
  "https://oauth-redirect.googleusercontent.com/a/user_bound_custom-mcp-edd6ec96e41599823b37ee66",
  "https://oauth-redirect.googleusercontent.com/r/connector-platform-oauth-relay",
  "https://oauth-redirect-sandbox.googleusercontent.com/r/user_bound_custom-mcp-edd6ec96e41599823b37ee66",
  "https://oauth-redirect-test.googleusercontent.com/a/another-relay",
  "https://oauth-redirect.googleusercontent.com/r/user_bound_custom-mcp-edd6ec96e41599823b37ee66?alt=json",
];
const evilUri = "https://oauth-redirect.googleusercontent.com.evil.example/r/relay";

test("the default redirect allowlist registers Gemini's URIs, six at once, and rejects look-alike hosts", async (t) => {
  const hosts = defaultGeminiWorkspaceConfig().oauth.allowedRedirectHosts;

  for (const host of [
    "oauth-redirect.googleusercontent.com",
    "oauth-redirect-sandbox.googleusercontent.com",
    "oauth-redirect-test.googleusercontent.com",
  ]) {
    assert.ok(hosts.includes(host), host);
  }

  const store = new SqliteOAuthStore(await stateDirFixture(t));

  try {
    const clients = new SqliteOAuthClientsStore(store, hosts);

    assert.deepEqual(clients.registerClient({ redirect_uris: geminiBatch }).redirect_uris, geminiBatch);

    const ten = Array.from({ length: 10 }, (_, index) => `https://oauth-redirect.googleusercontent.com/r/relay-${index}`);
    assert.deepEqual(clients.registerClient({ redirect_uris: ten }).redirect_uris, ten);

    assert.throws(
      () => clients.registerClient({ redirect_uris: [geminiUri, evilUri] }),
      /redirect_uri is not allowed/,
    );
  } finally {
    store.close();
  }
});

async function stateDirFixture(t: TestContext): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), "gemini-workspace-oauth-redirect-test-"));
  t.after(() => rm(root, { recursive: true, force: true }));

  return join(root, "state");
}
