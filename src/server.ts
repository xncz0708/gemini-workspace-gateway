import { randomUUID } from "node:crypto";
import { realpath } from "node:fs/promises";
import { fileURLToPath } from "node:url";
import {
  createOAuthMetadata,
  getOAuthProtectedResourceMetadataUrl,
  mcpAuthRouter,
} from "@modelcontextprotocol/sdk/server/auth/router.js";
import { requireBearerAuth } from "@modelcontextprotocol/sdk/server/auth/middleware/bearerAuth.js";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { hostHeaderValidation, localhostHostValidation } from "@modelcontextprotocol/sdk/server/middleware/hostHeaderValidation.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { resourceUrlFromServerUrl } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import express, { type NextFunction, type Request, type Response } from "express";
import { ActivityStore } from "./activity-store.js";
import { createActivityWebRouter, WORKSPACE_WEB_PATH } from "./activity-web.js";
import { AgyBridge, buildServerInstructions, type BridgeToolCallResult } from "./agy-bridge.js";
import {
  agyDispatchToolDefinitions,
  buildAgyDispatchInstructions,
  callAgyDispatchTool,
  disposeAgyDispatch,
  isAgyDispatchTool,
} from "./agy-dispatch.js";
import { CodeModeManager, codeModeToolDefinitions } from "./code-mode.js";
import { callFastTool, fastToolDefinitions, isFastTool } from "./fast-tools.js";
import { loadConfig, type ServerConfig } from "./config.js";
import { buildBackendsInstructions, McpBackends } from "./mcp-backends.js";
import { logEvent, requestIp, requestPath } from "./logger.js";
import { SingleUserOAuthProvider } from "./oauth-provider.js";
import { shutdownHttpServer } from "./server-shutdown.js";
import { discoverLocalSkills, formatSkillsForInstructions } from "./skills.js";
import { filterToolsForExposure, withToolAnnotations } from "./tool-annotations.js";
import { GEMINI_WORKSPACE_VERSION, SERVER_DISPLAY_NAME } from "./version.js";

export interface RunningServer {
  app: express.Express;
  config: ServerConfig;
  bridge: AgyBridge;
  /** Aggregated external MCP backends; torn down on close(). */
  backends: McpBackends;
  close(): Promise<void>;
}

export interface CreateServerOptions {
  bridge?: AgyBridge;
}

export async function createServer(
  config: ServerConfig = loadConfig(),
  options: CreateServerOptions = {},
): Promise<RunningServer> {
  const app = express();
  if (config.logging.trustProxy !== false) {
    app.set("trust proxy", config.logging.trustProxy);
  }

  app.use((req, res, next) => {
    const startedAt = performance.now();
    res.on("finish", () => {
      const path = requestPath(req);
      if (!config.logging.requests) return;
      if (path === "/healthz" && res.statusCode < 400) return;
      logEvent(config.logging, "info", "http_request", {
        method: req.method,
        path,
        status: res.statusCode,
        durationMs: Math.round(performance.now() - startedAt),
        ip: requestIp(req, config.logging.trustProxy) ?? null,
        host: req.header("host") ?? null,
        userAgent: req.header("user-agent") ?? null,
      });
    });
    next();
  });

  app.use(express.json({ limit: "16mb" }));
  app.use(express.urlencoded({ extended: false }));

  const allowedHosts = config.allowedHosts.includes("*")
    ? undefined
    : Array.from(new Set([config.host, ...config.allowedHosts]));
  if (allowedHosts) {
    app.use(hostHeaderValidation(allowedHosts));
  } else if (["127.0.0.1", "localhost", "::1"].includes(config.host)) {
    app.use(localhostHostValidation());
  }

  const mcpUrl = new URL("/mcp", config.publicBaseUrl);
  const resourceServerUrl = resourceUrlFromServerUrl(mcpUrl);
  const oauthProvider = new SingleUserOAuthProvider(config.oauth, mcpUrl, config.stateDir);

  const oauthMetadata = createOAuthMetadata({
    provider: oauthProvider,
    issuerUrl: new URL(config.publicBaseUrl),
    baseUrl: new URL(config.publicBaseUrl),
    scopesSupported: config.oauth.scopes,
  });
  const protectedResourceMetadata = {
    resource: resourceServerUrl.href,
    authorization_servers: [oauthMetadata.issuer],
    scopes_supported: config.oauth.scopes,
    resource_name: SERVER_DISPLAY_NAME,
  };

  // Google's OAuth client compares the issuer string exactly and does not
  // normalize a trailing slash, so advertise the canonical form without one.
  const geminiIssuer = oauthMetadata.issuer.replace(/\/+$/, "");
  const geminiOauthMetadata = { ...oauthMetadata, issuer: geminiIssuer };
  const geminiProtectedResourceMetadata = {
    ...protectedResourceMetadata,
    authorization_servers: [geminiIssuer],
    bearer_methods_supported: ["header"],
  };

  const bearerAuth = requireBearerAuth({
    verifier: oauthProvider,
    requiredScopes: [config.oauth.scopes[0] ?? "gemini-workspace"],
    resourceMetadataUrl: getOAuthProtectedResourceMetadataUrl(resourceServerUrl),
  });

  const ownsBridge = !options.bridge;
  const bridge = options.bridge ?? new AgyBridge(config.agy, config.logging);
  if (ownsBridge) {
    await bridge.start();
  }

  // Aggregated external MCP servers. Construction is pure bookkeeping — no
  // child process is spawned here, so a broken/missing backend can never delay
  // or fail gateway startup or an OAuth response. Connection is lazy, on the
  // first tools/list or tool call.
  const loadedBackends = config.backends.enabled
    ? McpBackends.loadConfig(config.backends.configPath)
    : { definitions: [] };
  const backends = new McpBackends({
    definitions: loadedBackends.definitions,
    defaultTimeoutMs: loadedBackends.defaultTimeoutMs,
    idleRecycleMs: loadedBackends.idleRecycleMs,
  });
  if (loadedBackends.definitions.length) {
    logEvent(config.logging, "info", "mcp-backends configured", {
      configPath: config.backends.configPath,
      backends: loadedBackends.definitions.map((b) => `${b.id}:${b.transport}:${b.enabled === false ? "off" : "on"}`),
    });
  }

  const codeMode = config.codeMode.enabled
    ? new CodeModeManager(bridge, config.agy.holdMs, backends)
    : undefined;

  const activityStore = config.activity.enabled || config.ui.enabled
    ? new ActivityStore(config.stateDir, config.activity.maxCalls)
    : undefined;

  const discoveredSkills = discoverLocalSkills(config.skills);
  const instructions = buildServerInstructions(config.agy.holdMs, {
    skillsSection: formatSkillsForInstructions(discoveredSkills),
    codeModeEnabled: Boolean(codeMode),
    agyDispatchSection: buildAgyDispatchInstructions(),
    backendsSection: buildBackendsInstructions(loadedBackends.definitions),
  });

  // Gemini generates a new connector-specific redirect path on every manual
  // connection. The SDK normally requires an exact registered redirect_uri,
  // which makes static client credentials unusable. Accept any redirect on an
  // allow-listed Google host for manually registered clients.
  app.all("/authorize", async (req, res) => {
    try {
      const params = { ...(req.query ?? {}), ...(req.body ?? {}) } as Record<string, unknown>;
      const clientId = String(params.client_id ?? "");
      const redirectUri = String(params.redirect_uri ?? "");

      if (!clientId || !redirectUri) {
        res.status(400).json({ error: "invalid_request", error_description: "Missing client_id or redirect_uri" });
        return;
      }

      const client = await oauthProvider.clientsStore.getClient(clientId);
      if (!client) {
        res.status(400).json({ error: "invalid_client", error_description: "Invalid client_id" });
        return;
      }

      logEvent(config.logging, "info", "oauth_authorize_request", {
        method: req.method,
        clientId,
        redirectUri,
        state: typeof params.state === "string" ? params.state : null,
        scope: typeof params.scope === "string" ? params.scope : null,
        hasOwnerToken: Boolean((req.body as Record<string, unknown> | undefined)?.owner_token),
      });

      const exactMatch = (client.redirect_uris ?? []).includes(redirectUri);
      let hostAllowed = false;
      try {
        hostAllowed = config.oauth.allowedRedirectHosts.includes(new URL(redirectUri).hostname);
      } catch {
        hostAllowed = false;
      }
      if (!exactMatch && !hostAllowed) {
        res.status(400).json({ error: "invalid_request", error_description: "Unregistered redirect_uri" });
        return;
      }

      if (String(params.response_type ?? "") !== "code") {
        res.status(400).json({ error: "unsupported_response_type" });
        return;
      }

      const codeChallengeMethod = String(params.code_challenge_method ?? "S256");
      if (codeChallengeMethod !== "S256") {
        res.status(400).json({ error: "invalid_request", error_description: "Only S256 PKCE is supported" });
        return;
      }

      const resource = params.resource ? new URL(String(params.resource)) : undefined;
      if (!resource || !oauthProvider.isResourceAllowed(resource)) {
        res.status(400).json({ error: "invalid_request", error_description: "Invalid or missing OAuth resource" });
        return;
      }

      await oauthProvider.authorize(
        client,
        {
          state: typeof params.state === "string" ? params.state : undefined,
          scopes: typeof params.scope === "string" && params.scope ? params.scope.split(" ") : undefined,
          redirectUri,
          codeChallenge: String(params.code_challenge ?? ""),
          resource,
        },
        res,
      );
    } catch (error) {
      res.status(500).json({
        error: "server_error",
        error_description: error instanceof Error ? error.message : String(error),
      });
    }
  });

  // Gemini's OAuth client probes several well-known discovery paths and
  // expects the issuer without a trailing slash. Override the SDK defaults so
  // discovery is consistent across every path Gemini may try.
  app.get("/.well-known/oauth-protected-resource", (_req, res) => res.json(geminiProtectedResourceMetadata));
  app.get("/.well-known/oauth-protected-resource/mcp", (_req, res) => res.json(geminiProtectedResourceMetadata));
  app.get("/.well-known/oauth-authorization-server", (_req, res) => res.json(geminiOauthMetadata));
  app.get("/.well-known/oauth-authorization-server/mcp", (_req, res) => res.json(geminiOauthMetadata));
  app.get("/.well-known/openid-configuration", (_req, res) => res.json(geminiOauthMetadata));
  app.get("/.well-known/openid-configuration/mcp", (_req, res) => res.json(geminiOauthMetadata));

  app.use(
    mcpAuthRouter({
      provider: oauthProvider,
      issuerUrl: new URL(config.publicBaseUrl),
      baseUrl: new URL(config.publicBaseUrl),
      resourceServerUrl,
      scopesSupported: config.oauth.scopes,
      resourceName: SERVER_DISPLAY_NAME,
      clientRegistrationOptions: { clientSecretExpirySeconds: 0 },
    }),
  );

  if (config.ui.enabled && activityStore) {
    app.use(
      WORKSPACE_WEB_PATH,
      createActivityWebRouter({
        ownerToken: config.oauth.ownerToken,
        activity: activityStore,
        activeMcpSessions: () => bridge.activeSessionCount(),
      }),
    );
  }

  app.get("/healthz", (_req, res) => {
    res.json({
      ok: true,
      name: SERVER_DISPLAY_NAME,
      version: GEMINI_WORKSPACE_VERSION,
      activeSessions: bridge.activeSessionCount(),
      skillsCount: discoveredSkills.length,
      codeMode: Boolean(codeMode),
      webUi: config.ui.enabled,
    });
  });

  app.all("/mcp", async (req, res) => {
    try {
      await new Promise<void>((resolveAuth, rejectAuth) => {
        const finished = () => resolveAuth();
        res.once("finish", finished);
        bearerAuth(req, res, (err?: unknown) => {
          res.off("finish", finished);
          if (err) rejectAuth(err);
          else resolveAuth();
        });
      });
      if (res.headersSent) return;

      if (!req.auth?.resource || !oauthProvider.isResourceAllowed(req.auth.resource)) {
        sendJsonRpcError(res, 401, -32001, "Unauthorized");
        return;
      }

      if (req.method === "GET") {
        sendJsonRpcError(res, 405, -32000, "Method not allowed.");
        return;
      }

      const incomingSessionId = req.header("mcp-session-id")?.trim() || undefined;

      if (req.method === "DELETE") {
        bridge.dropMcpSession(incomingSessionId);
        res.status(200).end();
        return;
      }

      if (req.method !== "POST") {
        sendJsonRpcError(res, 405, -32000, "Method not allowed.");
        return;
      }

      const isInit = isInitializePayload(req.body);
      const transport = new StreamableHTTPServerTransport({
        sessionIdGenerator: isInit && !incomingSessionId ? () => randomUUID() : undefined,
      });

      const mcpServer = new Server(
        { name: SERVER_DISPLAY_NAME, version: GEMINI_WORKSPACE_VERSION },
        {
          capabilities: { tools: {} },
          instructions,
        },
      );

      mcpServer.setRequestHandler(ListToolsRequestSchema, async () => {
        const agyTools = await bridge.listTools();
        const extraTools = codeMode ? codeModeToolDefinitions(config.agy.holdMs) : [];
        // Backend aggregation must never fail the list request: a backend that
        // is missing, crashed, or hung simply contributes no tools this round.
        let backendTools: Awaited<ReturnType<typeof backends.listToolsSafe>> = [];
        try {
          backendTools = await backends.listToolsSafe();
        } catch (error) {
          logEvent(config.logging, "warn", "mcp-backends list failed", {
            error: error instanceof Error ? error.message : String(error),
          });
        }
        const annotatedTools = [
          ...agyTools,
          ...fastToolDefinitions(),
          ...agyDispatchToolDefinitions(),
          ...extraTools,
          ...backendTools,
        ].map((tool) => withToolAnnotations(tool));
        return {
          tools: filterToolsForExposure(annotatedTools, { codeModeEnabled: Boolean(codeMode) }),
        };
      });

      mcpServer.setRequestHandler(CallToolRequestSchema, async (callReq) => {
        const { name, arguments: rawToolArgs } = callReq.params;
        const toolArgs = rawToolArgs as Record<string, unknown> | undefined;
        const t0 = Date.now();
        let result: BridgeToolCallResult;
        try {
          if (codeMode?.isCodeModeTool(name)) {
            result = await codeMode.callTool(incomingSessionId, name, toolArgs);
          } else if (isFastTool(name)) {
            result = await callFastTool(name, toolArgs);
          } else if (isAgyDispatchTool(name)) {
            // Gateway-native async delegation to the official agy CLI.
            result = await callAgyDispatchTool(name, toolArgs);
          } else if (backends.owns(name)) {
            // Aggregated backend tool. callTool never throws — failures come
            // back as an isError result so the model can fall back to leg A.
            result = await backends.callTool(name, toolArgs);
          } else {
            result = await bridge.callTool(incomingSessionId, name, toolArgs);
          }
        } catch (error) {
          result = {
            content: [
              {
                type: "text" as const,
                text: error instanceof Error ? error.message : String(error),
              },
            ],
            isError: true,
          };
        }

        if (config.activity.enabled && activityStore) {
          try {
            const outputText = result.content
              .map((c) => (c.type === "text" ? c.text : `[${c.type}]`))
              .join("\n");
            activityStore.recordCall({
              mcpSessionId: incomingSessionId,
              tool: name,
              args: toolArgs,
              outputText,
              durationMs: Date.now() - t0,
              isError: Boolean(result.isError),
            });
          } catch {
            // Activity journaling must never fail a primary tool call.
          }
        }

        return result;
      });

      res.on("close", () => {
        // Deliberately does NOT touch backend child processes. Funnel serves
        // short-lived requests, so tearing them down here would cold-start
        // Python on every call and could kill in-flight concurrent calls.
        // Backends are recycled on idle timeout and on SIGINT/SIGTERM only.
        void transport.close();
        void mcpServer.close();
      });

      await mcpServer.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (error) {
      logEvent(config.logging, "error", "mcp_request_error", {
        error: error instanceof Error ? error.message : String(error),
      });
      if (!res.headersSent) {
        sendJsonRpcError(res, 500, -32603, "Internal server error");
      } else if (!res.writableEnded && !res.destroyed) {
        res.destroy();
      }
    }
  });

  app.use((error: unknown, req: Request, res: Response, next: NextFunction) => {
    if (requestPath(req) !== "/mcp") return next(error);
    const status = (error as { status?: number })?.status === 413 ? 413 : 400;
    if (!res.headersSent) {
      sendJsonRpcError(res, status, -32700, "Invalid MCP request");
    } else {
      res.destroy();
    }
  });

  let closePromise: Promise<void> | undefined;
  return {
    app,
    config,
    bridge,
    backends,
    close: () => {
      closePromise ??= (async () => {
        await codeMode?.close();
        disposeAgyDispatch();
        if (ownsBridge) {
          await bridge.close();
        }
        await backends.disposeAll("close");
        activityStore?.close();
        oauthProvider.close();
      })();
      return closePromise;
    },
  };
}

function isInitializePayload(body: unknown): boolean {
  if (Array.isArray(body)) {
    return body.some((item) => isInitializeMessage(item));
  }
  return isInitializeMessage(body);
}

function isInitializeMessage(msg: unknown): boolean {
  return Boolean(
    msg
      && typeof msg === "object"
      && (msg as { method?: unknown }).method === "initialize",
  );
}

function sendJsonRpcError(res: Response, status: number, code: number, message: string): void {
  res.status(status).json({
    jsonrpc: "2.0",
    error: { code, message },
    id: null,
  });
}

async function isMainModule(): Promise<boolean> {
  if (!process.argv[1]) return false;
  const modulePath = await realpath(fileURLToPath(import.meta.url));
  const entrypointPath = await realpath(process.argv[1]);
  return modulePath === entrypointPath;
}

if (await isMainModule()) {
  const { app, config, backends, close } = await createServer();
  const httpServer = app.listen(config.listenPort, config.host, () => {
    console.log(`gemini-workspace listening on http://${config.host}:${config.listenPort}/mcp`);
    console.log(`public base url: ${config.publicBaseUrl}`);
    if (config.ui.enabled) {
      console.log(`activity web ui: ${config.publicBaseUrl}${WORKSPACE_WEB_PATH}/`);
    }
    console.log(`agy binary: ${config.agy.bin}`);
    console.log(`agy workspace: ${config.agy.workspace}`);
    console.log(`code mode: ${config.codeMode.enabled ? "enabled" : "disabled"}`);
    console.log(`exposed agy tools: ${config.agy.exposedTools.join(", ")}`);
    if (config.backends.enabled) {
      console.log(`mcp backends: ${config.backends.configPath}`);
    }
  });

  let shuttingDown = false;
  const handleShutdown = () => {
    if (shuttingDown) return;
    shuttingDown = true;
    // close() tears down backend children via disposeAll(); this is the only
    // path that does so — never a single HTTP response closing.
    void shutdownHttpServer(httpServer, close)
      .then(() => process.exit(0))
      .catch((error: unknown) => {
        console.error("gemini-workspace shutdown failed", error);
        process.exit(1);
      });
  };
  process.once("SIGINT", handleShutdown);
  process.once("SIGTERM", handleShutdown);
}

