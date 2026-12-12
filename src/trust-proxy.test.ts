import assert from "node:assert/strict";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test, { type TestContext } from "node:test";
import { request } from "node:http";
import express, { type Request, type Response } from "express";
import { createActivityWebRouter, WORKSPACE_WEB_PATH } from "./activity-web.js";
import { ActivityStore } from "./activity-store.js";
import { requestIp } from "./logger.js";

function listen(app: express.Express): Promise<{ url: string; close(): Promise<void> }> {
  const server = app.listen(0, "127.0.0.1");
  return new Promise((resolveListener) => {
    server.once("listening", () => {
      const address = server.address();
      assert.ok(address && typeof address === "object");
      resolveListener({
        url: `http://127.0.0.1:${address.port}`,
        close: () => new Promise((resolveClose) => {
          server.closeIdleConnections();
          server.close(() => resolveClose());
        }),
      });
    });
  });
}

function probeRequest(url: string, path: string, headers: Record<string, string> = {}): Promise<{ status: number; setCookie: string[]; body: string }> {
  return new Promise((resolveRequest, rejectRequest) => {
    const req = request(url + path, { method: "GET", agent: false, headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk) => chunks.push(chunk));
      res.on("end", () => resolveRequest({
        status: res.statusCode ?? 0,
        setCookie: res.headers["set-cookie"] ?? [],
        body: Buffer.concat(chunks).toString("utf8"),
      }));
    });
    req.on("error", rejectRequest);
    req.end();
  });
}

test("trustProxy loopback resolves req.ip from a loopback proxy's X-Forwarded-For and marks req.secure via X-Forwarded-Proto", async (t) => {
  const route = (mode: "loopback" | false) => {
    const app = express();
    if (mode !== false) app.set("trust proxy", mode);
    app.get("/", (req: Request, res: Response) => {
      res.json({ requestIp: requestIp(req, mode), expressIp: req.ip, secure: req.secure });
    });
    return app;
  };

  const trusting = await listen(route("loopback"));
  const notTrusting = await listen(route(false));
  t.after(async () => {
    await trusting.close();
    await notTrusting.close();
  });

  // Like the Tailscale Funnel: proxy on loopback appends the client IP + https proto.
  const forwarded = JSON.parse((await probeRequest(trusting.url, "/", { "X-Forwarded-For": "203.0.113.7", "X-Forwarded-Proto": "https" })).body);
  assert.equal(forwarded.requestIp, "203.0.113.7");
  assert.equal(forwarded.expressIp, "203.0.113.7");
  assert.equal(forwarded.secure, true);

  const direct = JSON.parse((await probeRequest(trusting.url, "/")).body);
  assert.match(String(direct.expressIp), /127\.0\.0\.1$/);

  // Without trust proxy the client-supplied header must be ignored.
  const spoofed = JSON.parse((await probeRequest(notTrusting.url, "/", { "X-Forwarded-For": "203.0.113.7" })).body);
  assert.match(String(spoofed.requestIp), /127\.0\.0\.1$/);
  assert.notEqual(spoofed.requestIp, "203.0.113.7");
});

test("activity web session cookie is Secure only when the request is https (directly or via X-Forwarded-Proto)", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "gemini-workspace-trust-proxy-"));
  const ownerToken = ["synthetic", "owner", "value"].join(" ");
  const activity = new ActivityStore(join(root, "state"), 50);
  let closeServer: () => Promise<void> = async () => {};

  // One hook so teardown order is deterministic: HTTP server → database → files.
  t.after(async () => {
    await closeServer();
    activity.close();
    await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 250 });
  });

  const app = express();
  app.use(express.urlencoded({ extended: false }));
  app.use(WORKSPACE_WEB_PATH, createActivityWebRouter({ ownerToken, activity, activeMcpSessions: () => 0 }));
  const { url, close } = await listen(app);
  closeServer = close;

  const login = (headers: Record<string, string>) => new Promise<{ status: number; setCookie: string[] }>((resolveRequest, rejectRequest) => {
    const body = `owner_token=${encodeURIComponent(ownerToken)}`;
    const req = request(`${url}${WORKSPACE_WEB_PATH}/login`, {
      method: "POST",
      agent: false,
      headers: { "Content-Type": "application/x-www-form-urlencoded", "Content-Length": String(Buffer.byteLength(body)), ...headers },
    }, (res) => {
      res.resume();
      res.on("end", () => resolveRequest({ status: res.statusCode ?? 0, setCookie: res.headers["set-cookie"] ?? [] }));
    });
    req.on("error", rejectRequest);
    req.write(body);
    req.end();
  });

  const viaHeader = await login({ "X-Forwarded-Proto": "https" });
  assert.ok(
    viaHeader.setCookie.some((cookie) => cookie.includes("Secure")),
    `X-Forwarded-Proto https must mark the web session cookie Secure (status ${viaHeader.status}, cookies ${JSON.stringify(viaHeader.setCookie)})`,
  );

  const plain = await login({});
  assert.ok(
    plain.setCookie.length > 0 && plain.setCookie.every((cookie) => !cookie.includes("Secure")),
    `a plain loopback request must not mark the cookie Secure (status ${plain.status}, cookies ${JSON.stringify(plain.setCookie)})`,
  );
});
