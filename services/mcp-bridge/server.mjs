import { createServer } from "node:http";
import { randomUUID, timingSafeEqual } from "node:crypto";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  DEFAULT_ALLOWED_REPOSITORIES,
  MUTATING_TOOLS,
  READ_TOOLS,
  authorizeToolCall,
  parseAllowedRepositories,
} from "./policy.mjs";

const GITHUB_USER_URL = "https://api.github.com/user";
const OFFICIAL_MCP_URL = "https://api.githubcopilot.com/mcp/x/all";
const MAX_REQUEST_BYTES = 1024 * 1024;
const REQUEST_TIMEOUT_MS = 15_000;
const HEADERS_TIMEOUT_MS = 10_000;
const SOCKET_TIMEOUT_MS = 30_000;
const KEEP_ALIVE_TIMEOUT_MS = 5_000;
const SESSION_TTL_MS = 30 * 60 * 1000;
const MAX_SESSIONS = 500;
const SECRET_FIELD = /authorization|api[_-]?key|token|secret|password/i;
const BEARER_PATTERN = /\bBearer\s+\S+/gi;
const QUERY_SECRET_PATTERN =
  /([?&][^?&#=\s]*(?:authorization|api[_-]?key|token|secret|password)[^?&#=\s]*=)[^&#\s]*/gi;
const DEFAULT_CORS_HEADERS = "Authorization, Content-Type, Accept, Mcp-Session-Id, Mcp-Protocol-Version";

function safeString(value, secrets) {
  let redacted = value
    .replace(BEARER_PATTERN, "Bearer [REDACTED]")
    .replace(QUERY_SECRET_PATTERN, "$1[REDACTED]");
  for (const secret of secrets) {
    if (secret) {
      for (const secretForm of new Set([secret, encodeURIComponent(secret)])) {
        redacted = redacted.split(secretForm).join("[REDACTED]");
      }
    }
  }
  return redacted;
}

export function redactAuditData(value, secrets = []) {
  if (typeof value === "string") {
    return safeString(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => redactAuditData(entry, secrets));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        SECRET_FIELD.test(key) ? "[REDACTED]" : redactAuditData(entry, secrets),
      ]),
    );
  }
  return value;
}

function audit(logger, event, secrets) {
  const record = redactAuditData({ timestamp: new Date().toISOString(), ...event }, secrets);
  logger(JSON.stringify(record));
}

function secureEqual(provided, expected) {
  const providedBytes = Buffer.from(provided);
  const expectedBytes = Buffer.from(expected);
  return providedBytes.length === expectedBytes.length && timingSafeEqual(providedBytes, expectedBytes);
}

function parseBearerToken(header) {
  if (typeof header !== "string" || header.length > 8192) {
    return null;
  }
  const match = header.match(/^Bearer ([^\s]+)$/i);
  return match?.[1] ?? null;
}

function positiveInteger(value, fallback, name) {
  if (value === undefined || value === "") {
    return fallback;
  }
  const number = Number(value);
  if (!Number.isSafeInteger(number) || number <= 0) {
    throw new Error(`${name} must be a positive integer.`);
  }
  return number;
}

function parseCorsOrigins(value = "") {
  const origins = new Set();
  for (const rawOrigin of value.split(",").map((origin) => origin.trim()).filter(Boolean)) {
    let parsed;
    try {
      parsed = new URL(rawOrigin);
    } catch {
      throw new Error("MCP_BRIDGE_CORS_ORIGINS must contain valid origins.");
    }
    if (
      !["https:", "http:"].includes(parsed.protocol) ||
      parsed.origin !== rawOrigin ||
      parsed.username ||
      parsed.password
    ) {
      throw new Error("MCP_BRIDGE_CORS_ORIGINS entries must be exact origins without paths or credentials.");
    }
    origins.add(parsed.origin);
  }
  return origins;
}

export function loadConfig(env = process.env) {
  const apiKey = env.MCP_BRIDGE_API_KEY;
  const githubToken = env.GITHUB_MCP_TOKEN;
  if (!apiKey || apiKey.length < 32) {
    throw new Error("MCP_BRIDGE_API_KEY is required and must be at least 32 characters.");
  }
  if (!githubToken) {
    throw new Error("GITHUB_MCP_TOKEN is required.");
  }
  if (apiKey === githubToken) {
    throw new Error("MCP_BRIDGE_API_KEY and GITHUB_MCP_TOKEN must be different secrets.");
  }

  const dryRunValue = (env.MCP_BRIDGE_DRY_RUN ?? "true").toLowerCase();
  if (!["true", "false"].includes(dryRunValue)) {
    throw new Error("MCP_BRIDGE_DRY_RUN must be either true or false.");
  }

  const repositories = parseAllowedRepositories(
    env.ALLOWED_REPOS ?? DEFAULT_ALLOWED_REPOSITORIES.join(","),
  );
  return {
    apiKey,
    githubToken,
    dryRun: dryRunValue === "true",
    repositories,
    corsOrigins: parseCorsOrigins(env.MCP_BRIDGE_CORS_ORIGINS),
    rateLimitMax: positiveInteger(env.MCP_BRIDGE_RATE_LIMIT_MAX, 120, "MCP_BRIDGE_RATE_LIMIT_MAX"),
    rateLimitWindowMs: positiveInteger(
      env.MCP_BRIDGE_RATE_LIMIT_WINDOW_MS,
      60_000,
      "MCP_BRIDGE_RATE_LIMIT_WINDOW_MS",
    ),
    host: env.MCP_BRIDGE_HOST ?? "0.0.0.0",
    port: positiveInteger(env.PORT ?? env.MCP_BRIDGE_PORT, 3333, "PORT"),
  };
}

export async function verifyGitHubOwner(token, fetchImpl = fetch) {
  let response;
  try {
    response = await fetchImpl(GITHUB_USER_URL, {
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
      },
      signal: AbortSignal.timeout(10_000),
    });
  } catch {
    throw new Error("Could not verify GITHUB_MCP_TOKEN with api.github.com.");
  }
  if (!response.ok) {
    throw new Error(`GitHub owner verification failed with HTTP ${response.status}.`);
  }

  let user;
  try {
    user = await response.json();
  } catch {
    throw new Error("GitHub owner verification returned an invalid response.");
  }
  if (user?.login !== "crmteos") {
    throw new Error(`GITHUB_MCP_TOKEN must belong to crmteos; received ${String(user?.login ?? "unknown")}.`);
  }
  return user.login;
}

function jsonRpcError(id, code, message) {
  return { jsonrpc: "2.0", id: id ?? null, error: { code, message } };
}

function jsonRpcResult(id, result) {
  return { jsonrpc: "2.0", id, result };
}

function sendJson(response, status, body) {
  const serialized = JSON.stringify(body);
  response.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    "Content-Length": Buffer.byteLength(serialized),
    "Cache-Control": "no-store",
  });
  response.end(serialized);
}

async function readJsonBody(request) {
  const contentLength = Number(request.headers["content-length"] ?? 0);
  if (Number.isFinite(contentLength) && contentLength > MAX_REQUEST_BYTES) {
    const error = new Error("Request body is too large.");
    error.status = 413;
    throw error;
  }

  const chunks = [];
  let byteLength = 0;
  for await (const chunk of request) {
    byteLength += chunk.length;
    if (byteLength > MAX_REQUEST_BYTES) {
      const error = new Error("Request body is too large.");
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  try {
    return JSON.parse(Buffer.concat(chunks).toString("utf8"));
  } catch {
    const error = new Error("Request body must be valid JSON.");
    error.status = 400;
    throw error;
  }
}

function parseSseData(text) {
  const messages = [];
  for (const event of text.split(/\r?\n\r?\n/)) {
    const data = event
      .split(/\r?\n/)
      .filter((line) => line.startsWith("data:"))
      .map((line) => line.slice(5).trim())
      .join("\n");
    if (data && data !== "[DONE]") {
      try {
        messages.push(JSON.parse(data));
      } catch {
        // Ignore non-JSON SSE events; MCP messages are JSON data events.
      }
    }
  }
  return messages;
}

async function readUpstreamMessage(response, requestId) {
  const body = await response.text();
  if (!body) {
    return null;
  }
  if (response.headers.get("content-type")?.includes("text/event-stream")) {
    const messages = parseSseData(body);
    return messages.find((message) => message.id === requestId) ?? messages.at(-1) ?? null;
  }
  try {
    return JSON.parse(body);
  } catch {
    throw new Error("Official MCP server returned an invalid response.");
  }
}

function applyCors(request, response, corsOrigins) {
  const origin = request.headers.origin;
  if (origin && corsOrigins.has(origin)) {
    response.setHeader("Access-Control-Allow-Origin", origin);
    response.setHeader("Vary", "Origin");
    response.setHeader("Access-Control-Allow-Headers", DEFAULT_CORS_HEADERS);
    response.setHeader("Access-Control-Expose-Headers", "Mcp-Session-Id, Mcp-Protocol-Version");
  }
}

function makeRateLimiter(maxRequests, windowMs) {
  const windows = new Map();
  return (key, now = Date.now()) => {
    let entry = windows.get(key);
    if (!entry || now - entry.startedAt >= windowMs) {
      entry = { startedAt: now, count: 0 };
      windows.set(key, entry);
    }
    entry.count += 1;

    if (windows.size > 10_000) {
      for (const [currentKey, currentEntry] of windows) {
        if (now - currentEntry.startedAt >= windowMs) {
          windows.delete(currentKey);
        }
      }
    }
    return entry.count <= maxRequests;
  };
}

function sanitizeOutput(value, secrets) {
  if (typeof value === "string") {
    return safeString(value, secrets);
  }
  if (Array.isArray(value)) {
    return value.map((entry) => sanitizeOutput(entry, secrets));
  }
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.entries(value).map(([key, entry]) => [
        key,
        SECRET_FIELD.test(key) ? "[REDACTED]" : sanitizeOutput(entry, secrets),
      ]),
    );
  }
  return value;
}

function dryRunResult(id, toolName, repository, args) {
  return jsonRpcResult(id, {
    content: [
      {
        type: "text",
        text: JSON.stringify({
          dryRun: true,
          plannedAction: toolName,
          repository,
          arguments: args,
        }),
      },
    ],
  });
}

export function createBridgeServer({
  config,
  fetchImpl = fetch,
  logger = (message) => console.info(message),
}) {
  const sessions = new Map();
  const rateLimit = makeRateLimiter(config.rateLimitMax, config.rateLimitWindowMs);
  const secrets = [config.apiKey, config.githubToken];

  async function upstreamRequest(message, upstreamSessionId, protocolVersion) {
    const headers = new Headers({
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${config.githubToken}`,
      "Content-Type": "application/json",
    });
    if (upstreamSessionId) {
      headers.set("Mcp-Session-Id", upstreamSessionId);
    }
    if (protocolVersion) {
      headers.set("Mcp-Protocol-Version", protocolVersion);
    }

    const response = await fetchImpl(OFFICIAL_MCP_URL, {
      method: "POST",
      headers,
      body: JSON.stringify(message),
      signal: AbortSignal.timeout(30_000),
    });
    const result = await readUpstreamMessage(response, message.id);
    if (!response.ok) {
      throw new Error(`Official GitHub MCP Server returned HTTP ${response.status}.`);
    }
    return {
      result,
      sessionId: response.headers.get("mcp-session-id") ?? upstreamSessionId,
      protocolVersion: response.headers.get("mcp-protocol-version") ?? protocolVersion,
      accepted: response.status === 202,
    };
  }

  async function handle(request, response) {
    applyCors(request, response, config.corsOrigins);
    const requestUrl = new URL(request.url ?? "/", "http://localhost");
    const ip = request.socket.remoteAddress ?? "unknown";

    if (!rateLimit(ip)) {
      audit(logger, { event: "rate_limited", method: request.method, path: requestUrl.pathname }, secrets);
      sendJson(response, 429, { error: "Rate limit exceeded." });
      return;
    }

    if (requestUrl.pathname === "/healthz" && request.method === "GET") {
      audit(logger, { event: "health_check", status: 200 }, secrets);
      sendJson(response, 200, { status: "ok" });
      return;
    }

    const providedKey = parseBearerToken(request.headers.authorization);
    if (!providedKey || !secureEqual(providedKey, config.apiKey)) {
      audit(logger, { event: "unauthorized", method: request.method, path: requestUrl.pathname, status: 401 }, secrets);
      sendJson(response, 401, { error: "Unauthorized." });
      return;
    }

    if (requestUrl.pathname !== "/mcp") {
      sendJson(response, 404, { error: "Not found." });
      return;
    }

    if (request.method === "DELETE") {
      const localSessionId = request.headers["mcp-session-id"];
      const session = sessions.get(localSessionId);
      if (!session) {
        sendJson(response, 404, { error: "Unknown MCP session." });
        return;
      }
      sessions.delete(localSessionId);
      if (session.upstreamSessionId) {
        try {
          await fetchImpl(OFFICIAL_MCP_URL, {
            method: "DELETE",
            headers: {
              Accept: "application/json, text/event-stream",
              Authorization: `Bearer ${config.githubToken}`,
              "Mcp-Session-Id": session.upstreamSessionId,
            },
            signal: AbortSignal.timeout(10_000),
          });
        } catch {
          audit(logger, { event: "upstream_session_close_failed", status: 502 }, secrets);
        }
      }
      response.writeHead(204, { "Cache-Control": "no-store" });
      response.end();
      return;
    }

    if (request.method !== "POST") {
      response.setHeader("Allow", "POST, DELETE");
      sendJson(response, 405, { error: "Method not allowed." });
      return;
    }

    let message;
    try {
      message = await readJsonBody(request);
    } catch (error) {
      sendJson(response, error.status ?? 400, { error: error.message });
      return;
    }
    if (
      !message ||
      message.jsonrpc !== "2.0" ||
      typeof message.method !== "string" ||
      !message.method
    ) {
      sendJson(response, 400, { error: "Invalid JSON-RPC request." });
      return;
    }

    const localSessionId = request.headers["mcp-session-id"];
    let session = localSessionId ? sessions.get(localSessionId) : null;
    if (localSessionId && !session) {
      sendJson(response, 404, { error: "Unknown or expired MCP session." });
      return;
    }
    if (session && Date.now() - session.lastSeenAt > SESSION_TTL_MS) {
      sessions.delete(localSessionId);
      sendJson(response, 404, { error: "MCP session expired." });
      return;
    }

    const requestId = message.id;
    const hasId = requestId !== undefined && requestId !== null;
    if (message.method === "initialize") {
      if (localSessionId) {
        sendJson(response, 400, jsonRpcError(requestId, -32600, "Session is already initialized."));
        return;
      }
    } else if (message.method !== "notifications/initialized" && message.method !== "ping" && !session) {
      sendJson(response, 400, jsonRpcError(requestId, -32000, "Initialize an MCP session first."));
      return;
    }

    const messageToForward = message;
    let toolName;
    let repository;
    let mutating = false;

    if (message.method === "tools/list") {
      // The upstream tool list is filtered below to the bridge's explicit allowlist.
    } else if (message.method === "tools/call") {
      toolName = message.params?.name;
      const args = message.params?.arguments ?? {};
      const decision = authorizeToolCall(toolName, args, config.repositories);
      if (!decision.allowed) {
        audit(logger, {
          event: "policy_denied",
          method: message.method,
          tool: toolName,
          repository: typeof args.owner === "string" && typeof args.repo === "string" ? `${args.owner}/${args.repo}` : undefined,
          status: 403,
        }, secrets);
        sendJson(response, 403, jsonRpcError(requestId, -32003, decision.reason));
        return;
      }
      repository = decision.repository;
      mutating = decision.mutating;
      if (config.dryRun && mutating) {
        audit(logger, { event: "mutation_dry_run", tool: toolName, repository, status: 200 }, secrets);
        response.setHeader("Mcp-Session-Id", localSessionId);
        sendJson(response, 200, dryRunResult(requestId, toolName, repository, sanitizeOutput(args, secrets)));
        return;
      }
    } else if (message.method !== "initialize" && message.method !== "notifications/initialized" && message.method !== "ping") {
      sendJson(response, 403, jsonRpcError(requestId, -32003, "MCP method is not allowlisted."));
      return;
    }

    try {
      const forwarded = await upstreamRequest(
        messageToForward,
        session?.upstreamSessionId,
        request.headers["mcp-protocol-version"],
      );

      if (forwarded.accepted || !hasId) {
        response.writeHead(202, { "Cache-Control": "no-store" });
        response.end();
        return;
      }

      let result = forwarded.result;
      if (message.method === "tools/list" && result?.result?.tools) {
        result.result.tools = result.result.tools.filter(
          (tool) => READ_TOOLS.has(tool.name) || MUTATING_TOOLS.has(tool.name),
        );
      }
      result = sanitizeOutput(result, secrets);

      if (message.method === "initialize" && result?.result && !result.error) {
        if (sessions.size >= MAX_SESSIONS) {
          const oldest = sessions.keys().next().value;
          sessions.delete(oldest);
        }
        const newSessionId = randomUUID();
        sessions.set(newSessionId, {
          upstreamSessionId: forwarded.sessionId,
          lastSeenAt: Date.now(),
        });
        response.setHeader("Mcp-Session-Id", newSessionId);
      } else if (session && localSessionId) {
        session.lastSeenAt = Date.now();
        response.setHeader("Mcp-Session-Id", localSessionId);
      }
      const protocolVersion =
        forwarded.protocolVersion ?? result?.result?.protocolVersion ?? message.params?.protocolVersion;
      if (protocolVersion) {
        response.setHeader("Mcp-Protocol-Version", protocolVersion);
      }

      audit(logger, {
        event: "mcp_request",
        method: message.method,
        tool: toolName,
        repository,
        mutating,
        dryRun: config.dryRun,
        status: 200,
      }, secrets);
      sendJson(response, 200, result ?? jsonRpcResult(requestId, {}));
    } catch {
      audit(logger, {
        event: "upstream_error",
        method: message.method,
        tool: toolName,
        repository,
        status: 502,
      }, secrets);
      sendJson(response, 502, jsonRpcError(requestId, -32002, "Upstream GitHub MCP Server request failed."));
    }
  }

  const server = createServer((request, response) => {
    request.setTimeout(SOCKET_TIMEOUT_MS, () => {
      request.destroy();
    });
    handle(request, response).catch(() => {
      if (!response.headersSent) {
        sendJson(response, 500, { error: "Internal server error." });
      } else {
        response.destroy();
      }
    });
  });
  server.requestTimeout = REQUEST_TIMEOUT_MS;
  server.headersTimeout = HEADERS_TIMEOUT_MS;
  server.timeout = SOCKET_TIMEOUT_MS;
  server.keepAliveTimeout = KEEP_ALIVE_TIMEOUT_MS;
  return server;
}

export async function startBridgeServer({
  env = process.env,
  fetchImpl = fetch,
  logger,
} = {}) {
  const config = loadConfig(env);
  await verifyGitHubOwner(config.githubToken, fetchImpl);
  const server = createBridgeServer({ config, fetchImpl, logger });

  await new Promise((resolve, reject) => {
    server.once("error", reject);
    server.listen(config.port, config.host, () => {
      server.off("error", reject);
      resolve();
    });
  });

  const log = logger ?? ((message) => console.info(message));
  audit(log, { event: "bridge_started", host: config.host, port: config.port, dryRun: config.dryRun }, [
    config.apiKey,
    config.githubToken,
  ]);
  return server;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === path.resolve(process.argv[1])) {
  startBridgeServer().catch((error) => {
    const message = safeString(error.message, [
      process.env.MCP_BRIDGE_API_KEY ?? "",
      process.env.GITHUB_MCP_TOKEN ?? "",
    ]);
    console.error(JSON.stringify({ event: "bridge_start_failed", message }));
    process.exitCode = 1;
  });
}
