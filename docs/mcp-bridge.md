# Authenticated GitHub MCP bridge

The bridge is a small Node.js 20 policy gateway for the official hosted GitHub MCP Server. It exposes `GET /healthz` and an authenticated Streamable HTTP-compatible `POST /mcp` endpoint on port `3333`. The upstream endpoint is fixed to `https://api.githubcopilot.com/mcp/x/all`; the bridge forwards only explicitly allowlisted tools and sends the GitHub credential only to that official endpoint. It also verifies `GITHUB_MCP_TOKEN` against `https://api.github.com/user` at startup and exits unless the returned login is exactly `crmteos`.

No runtime npm dependencies are required. The bridge does not read `GH_TOKEN`, invoke `gh auth token`, or load `.env` automatically. In Codespaces, use repository or user Codespaces Secrets so secrets are injected as environment variables.

The HTTP server rejects request bodies larger than 1 MiB and sets finite request, header, socket, and keep-alive timeouts to limit slow or stalled clients.

## Codespaces secrets

Add these two separate secrets to the Codespace:

- `MCP_BRIDGE_API_KEY`: a random, high-entropy client credential (at least 32 characters). Generate one locally, for example with `openssl rand -hex 32`.
- `GITHUB_MCP_TOKEN`: a dedicated, short-lived fine-grained token for the `crmteos` account, restricted to the allowed repositories. Grant only metadata read, contents read, issues read/write, pull requests read/write, and Actions read where required by the desired tools. Do not reuse the bootstrap token.

The token must be accepted by GitHub's `GET /user` endpoint for the startup owner guard. If GitHub rejects that check, the bridge intentionally fails closed rather than guessing the token owner.

The default `ALLOWED_REPOS` is `crmteos/universe-platform,crmteos/universe-kb,crmteos/math,crmteos/lplan`. Override it with a comma-separated exact allowlist when narrower access is needed. `MCP_BRIDGE_CORS_ORIGINS` defaults to empty; set only exact trusted origins if a browser-based client requires CORS. Do not use `*`.

## Private Codespaces port

`.devcontainer/devcontainer.json` forwards port `3333` with visibility `private`; the general forwarded-port default is also private. Keep it private and verify the Codespaces **Ports** panel shows **Private** before connecting a client. The bridge binds to `0.0.0.0` in the Codespace so the private forwarder can reach it; the port is not configured as public.

## Dry-run smoke test

Set `MCP_BRIDGE_DRY_RUN=true` for the initial launch. In the Codespace terminal:

```sh
npm run mcp:bridge:dev
```

In another terminal, with the same Codespaces secret available:

```sh
npm run mcp:bridge:smoke
```

The smoke test checks unauthenticated health and an authenticated MCP initialize handshake. It does not call any GitHub write tool. In dry-run mode, allowlisted mutating tool calls return a planned-action result without forwarding that call upstream. The bridge never logs the credentials.

## MCP client configuration

Use the private forwarded URL from the Codespaces **Ports** panel and the `MCP_BRIDGE_API_KEY` as the Bearer credential. A VS Code MCP configuration can use an input prompt instead of placing the key in a committed workspace file:

```json
{
  "servers": {
    "universe-github": {
      "type": "http",
      "url": "https://<private-codespace-port-url>/mcp",
      "headers": {
        "Authorization": "Bearer ${input:mcp_bridge_api_key}"
      }
    }
  },
  "inputs": [
    {
      "type": "promptString",
      "id": "mcp_bridge_api_key",
      "description": "MCP bridge API key",
      "password": true
    }
  ]
}
```

Configure the client to use Streamable HTTP. The gateway filters upstream `tools/list`, rejects unknown tools and unapproved repositories, and blocks destructive operations, branch pushes, PR approval/merge, workflow or secret administration, and organization administration. Writes are limited to creating/updating issue content, adding issue comments, assigning Copilot to an issue, and opening **draft-only** pull requests. Read-only tools are repository-scoped, including searches.

## Future 24/7 container deployment

For a persistent deployment, run the same Node service in a container behind a TLS-terminating ingress. Inject `MCP_BRIDGE_API_KEY` and `GITHUB_MCP_TOKEN` from a secret manager, keep the port private behind authenticated network access, set an explicit narrow `ALLOWED_REPOS` and CORS origin list, and leave dry-run enabled until policy tests and a manual write review are complete. Add health checks for `/healthz`, resource limits, log retention/redaction, token rotation, and an operational shutdown/restart policy. Do not bake secrets into an image, container arguments, repository files, or logs.
