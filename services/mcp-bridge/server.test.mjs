import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import {
  createBridgeServer,
  loadConfig,
  redactAuditData,
  startBridgeServer,
} from "./server.mjs";
import { authorizeToolCall, parseAllowedRepositories } from "./policy.mjs";

const API_KEY = "bridge-test-api-key-".padEnd(40, "x");
const GITHUB_TOKEN = "github-test-token-".padEnd(40, "y");
const ALLOWED_REPOSITORIES = parseAllowedRepositories();
const servers = new Set();

function createTestConfig(overrides = {}) {
  return {
    apiKey: API_KEY,
    githubToken: GITHUB_TOKEN,
    dryRun: true,
    repositories: ALLOWED_REPOSITORIES,
    corsOrigins: new Set(["https://codespaces.example.test"]),
    rateLimitMax: 100,
    rateLimitWindowMs: 60_000,
    host: "127.0.0.1",
    port: 0,
    ...overrides,
  };
}

async function startTestServer(overrides = {}) {
  const upstreamCalls = [];
  const logLines = [];
  const fetchImpl = async (url, options = {}) => {
    const requestUrl = String(url);
    const method = options.method ?? "GET";
    if (requestUrl === "https://api.github.com/user") {
      return Response.json({ login: "crmteos" });
    }
    upstreamCalls.push({ url: requestUrl, method, body: options.body, headers: options.headers });
    if (method === "DELETE") {
      return new Response(null, { status: 204 });
    }

    const body = JSON.parse(options.body);
    if (body.method === "notifications/initialized") {
      return new Response(null, { status: 202 });
    }
    if (body.method === "initialize") {
      return new Response(
        JSON.stringify({
          jsonrpc: "2.0",
          id: body.id,
          result: {
            protocolVersion: body.params.protocolVersion,
            capabilities: { tools: {} },
            serverInfo: { name: "github-mcp-server", version: "test" },
          },
        }),
        { status: 200, headers: { "Content-Type": "application/json", "Mcp-Session-Id": "upstream-session" } },
      );
    }
    if (body.method === "tools/list") {
      return Response.json({
        jsonrpc: "2.0",
        id: body.id,
        result: {
          tools: [
            { name: "get_file_contents", inputSchema: { type: "object" } },
            { name: "issue_write", inputSchema: { type: "object" } },
            { name: "delete_repository", inputSchema: { type: "object" } },
            { name: "unlisted_tool", inputSchema: { type: "object" } },
          ],
        },
      });
    }
    return Response.json({
      jsonrpc: "2.0",
      id: body.id,
      result: { content: [{ type: "text", text: "ok" }] },
    });
  };

  const server = createBridgeServer({
    config: createTestConfig(overrides),
    fetchImpl,
    logger: (line) => logLines.push(line),
  });
  servers.add(server);
  await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  return {
    api: `http://127.0.0.1:${address.port}`,
    server,
    upstreamCalls,
    logLines,
  };
}

async function initializeSession(api, authorization = `Bearer ${API_KEY}`) {
  const response = await fetch(`${api}/mcp`, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      Authorization: authorization,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id: 1,
      method: "initialize",
      params: {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "test-client", version: "1.0.0" },
      },
    }),
  });
  return { response, sessionId: response.headers.get("mcp-session-id") };
}

async function callTool(api, sessionId, name, args, id = 2) {
  return fetch(`${api}/mcp`, {
    method: "POST",
    headers: {
      Accept: "application/json, text/event-stream",
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
      "Mcp-Session-Id": sessionId,
      "Mcp-Protocol-Version": "2025-06-18",
    },
    body: JSON.stringify({
      jsonrpc: "2.0",
      id,
      method: "tools/call",
      params: { name, arguments: args },
    }),
  });
}

afterEach(async () => {
  await Promise.all(
    [...servers].map(
      (server) =>
        new Promise((resolve) => {
          server.close(resolve);
        }),
    ),
  );
  servers.clear();
});

test("requires a separate API key and the GitHub MCP token at startup configuration", () => {
  assert.throws(() => loadConfig({ GITHUB_MCP_TOKEN: GITHUB_TOKEN }), /MCP_BRIDGE_API_KEY is required/);
  assert.throws(
    () => loadConfig({ MCP_BRIDGE_API_KEY: API_KEY, GITHUB_MCP_TOKEN: API_KEY }),
    /must be different secrets/,
  );
  assert.equal(
    loadConfig({ MCP_BRIDGE_API_KEY: API_KEY, GITHUB_MCP_TOKEN: GITHUB_TOKEN }).dryRun,
    true,
  );
  assert.throws(
    () =>
      loadConfig({
        MCP_BRIDGE_API_KEY: API_KEY,
        GITHUB_MCP_TOKEN: GITHUB_TOKEN,
        MCP_BRIDGE_CORS_ORIGINS: "*",
      }),
    /must contain valid origins/,
  );
});

test("aborts startup when the GitHub token owner is not crmteos", async () => {
  let verifiedUrl;
  await assert.rejects(
    startBridgeServer({
      env: {
        MCP_BRIDGE_API_KEY: API_KEY,
        GITHUB_MCP_TOKEN: GITHUB_TOKEN,
        MCP_BRIDGE_PORT: "3333",
      },
      fetchImpl: async (url) => {
        verifiedUrl = String(url);
        return Response.json({ login: "another-user" });
      },
      logger: () => {},
    }),
    /GITHUB_MCP_TOKEN must belong to crmteos/,
  );
  assert.equal(verifiedUrl, "https://api.github.com/user");
});

test("returns 401 for missing and invalid Bearer credentials", async () => {
  const { api, server, upstreamCalls } = await startTestServer();
  assert.equal(server.requestTimeout, 15_000);
  assert.equal(server.headersTimeout, 10_000);
  assert.equal(server.timeout, 30_000);
  assert.equal(server.keepAliveTimeout, 5_000);
  for (const authorization of [undefined, "Bearer invalid-token"]) {
    const headers = { "Content-Type": "application/json" };
    if (authorization) headers.Authorization = authorization;
    const response = await fetch(`${api}/mcp`, {
      method: "POST",
      headers,
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "initialize", params: {} }),
    });
    assert.equal(response.status, 401);
  }
  const protectedRoute = await fetch(`${api}/mcp`);
  assert.equal(protectedRoute.status, 401);
  assert.equal(upstreamCalls.length, 0);
});

test("accepts valid Bearer auth from clients that do not send an Origin header", async () => {
  const { api } = await startTestServer();
  const { response, sessionId } = await initializeSession(api);
  assert.equal(response.status, 200);
  assert.ok(sessionId);
  assert.equal(response.headers.get("access-control-allow-origin"), null);
});

test("rejects request bodies larger than one mebibyte", async () => {
  const { api } = await startTestServer();
  const response = await fetch(`${api}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
    },
    body: "x".repeat(1024 * 1024 + 1),
  });
  assert.equal(response.status, 413);
});

test("serves a public health check without returning either secret", async () => {
  const { api } = await startTestServer();
  const response = await fetch(`${api}/healthz`);
  const body = await response.text();
  assert.equal(response.status, 200);
  assert.equal(body, JSON.stringify({ status: "ok" }));
  assert.equal(body.includes(API_KEY), false);
  assert.equal(body.includes(GITHUB_TOKEN), false);
});

test("filters upstream tools to the explicit read/write allowlist", async () => {
  const { api } = await startTestServer();
  const { response, sessionId } = await initializeSession(api);
  assert.equal(response.status, 200);
  assert.ok(sessionId);

  const listResponse = await fetch(`${api}/mcp`, {
    method: "POST",
    headers: {
      Authorization: `Bearer ${API_KEY}`,
      "Content-Type": "application/json",
      "Mcp-Session-Id": sessionId,
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 3, method: "tools/list", params: {} }),
  });
  const listResult = await listResponse.json();
  assert.deepEqual(listResult.result.tools.map((tool) => tool.name), ["get_file_contents", "issue_write"]);
});

test("returns 403 for repositories outside ALLOWED_REPOS", async () => {
  const { api, upstreamCalls } = await startTestServer();
  const { sessionId } = await initializeSession(api);
  const response = await callTool(api, sessionId, "get_file_contents", {
    owner: "somebody-else",
    repo: "private-repo",
  });
  assert.equal(response.status, 403);
  assert.equal(upstreamCalls.some((call) => JSON.parse(call.body).method === "tools/call"), false);
});

test("restricts writes to crmteos even if ALLOWED_REPOS includes another owner", async () => {
  const expandedAllowlist = parseAllowedRepositories(
    "crmteos/universe-platform,example/universe-platform",
  );
  const decision = authorizeToolCall(
    "issue_write",
    {
      method: "create",
      owner: "example",
      repo: "universe-platform",
      title: "blocked foreign-owner write",
    },
    expandedAllowlist,
  );
  assert.equal(decision.allowed, false);
  assert.equal(decision.reason, "Write operations are restricted to the crmteos account.");
});

test("returns 403 for explicitly blocked destructive tools", async () => {
  const { api, upstreamCalls } = await startTestServer();
  const { sessionId } = await initializeSession(api);
  const response = await callTool(api, sessionId, "delete_repository", {
    owner: "crmteos",
    repo: "universe-platform",
    confirmation: "delete",
  });
  assert.equal(response.status, 403);
  assert.equal(upstreamCalls.some((call) => JSON.parse(call.body).method === "tools/call"), false);
});

test("dry-run intercepts every allowlisted mutation without forwarding it", async () => {
  const { api, upstreamCalls } = await startTestServer({ dryRun: true });
  const { sessionId } = await initializeSession(api);
  const mutations = [
    ["issue_write", { method: "create", owner: "crmteos", repo: "universe-platform", title: "Draft issue" }],
    [
      "add_issue_comment",
      { owner: "crmteos", repo: "universe-platform", issue_number: 1, body: GITHUB_TOKEN },
    ],
    ["assign_copilot_to_issue", { owner: "crmteos", repo: "universe-platform", issue_number: 1 }],
    ["create_pull_request", { owner: "crmteos", repo: "universe-platform", base: "main", head: "feature", draft: true }],
  ];

  for (const [index, [name, args]] of mutations.entries()) {
    const response = await callTool(api, sessionId, name, args, index + 10);
    assert.equal(response.status, 200);
    const result = await response.json();
    const plannedAction = JSON.parse(result.result.content[0].text);
    assert.equal(plannedAction.dryRun, true);
    assert.equal(JSON.stringify(plannedAction).includes(GITHUB_TOKEN), false);
  }

  assert.equal(upstreamCalls.filter((call) => JSON.parse(call.body).method === "tools/call").length, 0);
});

test("forwards only an allowlisted draft PR mutation when dry-run is disabled", async () => {
  const { api, upstreamCalls } = await startTestServer({ dryRun: false });
  const { sessionId } = await initializeSession(api);
  const response = await callTool(api, sessionId, "create_pull_request", {
    owner: "crmteos",
    repo: "universe-platform",
    base: "main",
    head: "feature",
    draft: true,
  });
  assert.equal(response.status, 200);
  assert.equal(
    upstreamCalls.filter((call) => JSON.parse(call.body).method === "tools/call").length,
    1,
  );
});

test("audit output redacts secret fields and bearer values", async () => {
  const encodedToken = encodeURIComponent(GITHUB_TOKEN);
  const result = redactAuditData(
    {
      apiKey: API_KEY,
      nested: { token: GITHUB_TOKEN },
      message: `failed with bEaReR ${GITHUB_TOKEN} at https://example.test/?access_token=${encodedToken}`,
      stack: `Error: request failed https://example.test/?client_secret=${encodedToken}`,
    },
    [API_KEY, GITHUB_TOKEN],
  );
  const serialized = JSON.stringify(result);
  assert.equal(serialized.includes(API_KEY), false);
  assert.equal(serialized.includes(GITHUB_TOKEN), false);
  assert.equal(serialized.includes(encodedToken), false);
  assert.match(serialized, /\[REDACTED\]/);

  const { api, logLines } = await startTestServer();
  const { sessionId } = await initializeSession(api);
  await callTool(api, sessionId, "get_file_contents", {
    owner: "crmteos",
    repo: "universe-platform",
    path: "README.md",
  });
  const logs = logLines.join("\n");
  assert.equal(logs.includes(API_KEY), false);
  assert.equal(logs.includes(GITHUB_TOKEN), false);
});

test("enforces exact CORS origin allowlist", async () => {
  const { api } = await startTestServer();
  const allowed = await fetch(`${api}/healthz`, { headers: { Origin: "https://codespaces.example.test" } });
  const denied = await fetch(`${api}/healthz`, { headers: { Origin: "https://attacker.example.test" } });
  assert.equal(allowed.headers.get("access-control-allow-origin"), "https://codespaces.example.test");
  assert.equal(denied.headers.get("access-control-allow-origin"), null);
});

test("applies a basic per-client rate limit", async () => {
  const { api } = await startTestServer({ rateLimitMax: 1 });
  assert.equal((await fetch(`${api}/healthz`)).status, 200);
  assert.equal((await fetch(`${api}/healthz`)).status, 429);
});

test("policy requires explicit repository-scoped searches and draft-only PR creation", () => {
  assert.equal(
    authorizeToolCall(
      "search_code",
      { query: "MCP repo:crmteos/universe-platform" },
      ALLOWED_REPOSITORIES,
    ).allowed,
    true,
  );
  assert.equal(
    authorizeToolCall(
      "search_code",
      { query: "MCP" },
      ALLOWED_REPOSITORIES,
    ).allowed,
    false,
  );
  assert.equal(
    authorizeToolCall(
      "search_commits",
      { query: "fix repo:someone-else/secret-repo" },
      ALLOWED_REPOSITORIES,
    ).allowed,
    false,
  );
  assert.equal(
    authorizeToolCall(
      "search_issues",
      { owner: "crmteos", repo: "universe-platform", query: "bridge" },
      ALLOWED_REPOSITORIES,
    ).allowed,
    true,
  );
  assert.equal(
    authorizeToolCall(
      "search_issues",
      {
        owner: "crmteos",
        repo: "universe-platform",
        query: "bridge repo:someone-else/secret-repo",
      },
      ALLOWED_REPOSITORIES,
    ).allowed,
    false,
  );
  assert.equal(
    authorizeToolCall(
      "create_pull_request",
      { owner: "crmteos", repo: "universe-platform", base: "main", head: "feature" },
      ALLOWED_REPOSITORIES,
    ).allowed,
    false,
  );
});
