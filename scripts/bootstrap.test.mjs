import assert from "node:assert/strict";
import test from "node:test";
import { encodeRepositoryPath, parseArguments, parseEnvFile, runBootstrap } from "./bootstrap.mjs";

test("encodes repository paths segment by segment", () => {
  assert.equal(encodeRepositoryPath("docs/BOOTSTRAP.md"), "docs/BOOTSTRAP.md");
  assert.equal(encodeRepositoryPath("docs/a guide.md"), "docs/a%20guide.md");
});

test("rejects paths outside the repository root", () => {
  for (const invalidPath of ["", "/README.md", "../.env", "docs/../.env", "docs\\README.md"]) {
    assert.throws(() => encodeRepositoryPath(invalidPath), TypeError);
  }
});

test("parses the dry-run option and rejects unknown options", () => {
  assert.deepEqual(parseArguments(["--dry-run"]), { dryRun: true });
  assert.deepEqual(parseArguments([]), { dryRun: false });
  assert.throws(() => parseArguments(["--force"]), /Unsupported argument: --force/);
});

test("reads GH_TOKEN from a local env-file assignment without logging it", () => {
  assert.equal(parseEnvFile("# local credentials\nGH_TOKEN=example-token\n"), "example-token");
  assert.equal(parseEnvFile("OTHER=value\n"), undefined);
  assert.equal(parseEnvFile("GH_TOKEN=\"quoted token\"\n"), "quoted token");
});

test("dry run performs only read-only GitHub requests", async () => {
  const originalFetch = globalThis.fetch;
  const originalLog = console.log;
  const methods = [];
  globalThis.fetch = async (_url, options = {}) => {
    const method = options.method ?? "GET";
    methods.push(method);
    if (method !== "GET") {
      throw new Error(`Unexpected ${method} request during dry run`);
    }
    if (_url === "https://api.github.com/repos/crmteos/universe-platform") {
      return new Response(JSON.stringify({ full_name: "crmteos/universe-platform" }), { status: 200 });
    }
    if (_url === "https://api.github.com/repos/crmteos/universe-kb") {
      return new Response(JSON.stringify({ full_name: "crmteos/universe-kb" }), { status: 200 });
    }
    if (_url.endsWith("/git/ref/heads/main")) {
      return new Response(JSON.stringify({ object: { sha: "base-sha" } }), { status: 200 });
    }
    if (_url.includes("/pulls?")) {
      return new Response("[]", { status: 200 });
    }
    return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
  };
  console.log = () => {};

  try {
    await runBootstrap({ token: "test-token", dryRun: true });
  } finally {
    globalThis.fetch = originalFetch;
    console.log = originalLog;
  }

  assert.ok(methods.length > 0);
  assert.ok(methods.every((method) => method === "GET"));
});

test("validates the exact crmteos target repositories before other API requests", async () => {
  const originalFetch = globalThis.fetch;
  const urls = [];
  globalThis.fetch = async (url) => {
    urls.push(String(url));
    return new Response(JSON.stringify({ full_name: "someone-else/universe-platform" }), { status: 200 });
  };

  try {
    await assert.rejects(
      runBootstrap({ token: "test-token", dryRun: true }),
      /Expected target repository crmteos\/universe-platform/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }

  assert.deepEqual(urls, ["https://api.github.com/repos/crmteos/universe-platform"]);
});

test("explains when the fine-grained token cannot access the target repository", async () => {
  const originalFetch = globalThis.fetch;
  globalThis.fetch = async () =>
    new Response(JSON.stringify({ message: "Resource not accessible by personal access token" }), {
      status: 403,
    });

  try {
    await assert.rejects(
      runBootstrap({ token: "test-token", dryRun: true }),
      /Token cannot access crmteos\/universe-platform; grant this repository/,
    );
  } finally {
    globalThis.fetch = originalFetch;
  }
});
