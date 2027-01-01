const baseUrl = process.env.MCP_BRIDGE_URL ?? "http://127.0.0.1:3333";
const apiKey = process.env.MCP_BRIDGE_API_KEY;

if (!apiKey) {
  throw new Error("Set MCP_BRIDGE_API_KEY in the environment before running the bridge smoke test.");
}

const healthResponse = await fetch(new URL("/healthz", baseUrl));
if (!healthResponse.ok) {
  throw new Error(`Bridge health check failed with HTTP ${healthResponse.status}.`);
}

const response = await fetch(new URL("/mcp", baseUrl), {
  method: "POST",
  headers: {
    Accept: "application/json, text/event-stream",
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  },
  body: JSON.stringify({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: {
      protocolVersion: "2025-06-18",
      capabilities: {},
      clientInfo: { name: "mcp-bridge-smoke", version: "1.0.0" },
    },
  }),
});

if (!response.ok) {
  throw new Error(`Bridge MCP handshake failed with HTTP ${response.status}.`);
}
const result = await response.json();
if (result.error || !result.result?.serverInfo?.name) {
  throw new Error("Bridge returned an invalid MCP initialize response.");
}

console.log("MCP bridge smoke test passed: health check and authenticated MCP handshake are OK.");
