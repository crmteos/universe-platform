import assert from "node:assert/strict";
import { mkdtemp, mkdir, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, test } from "node:test";
import {
  collectRepoContext,
  isSafeRepoPath,
  runFallbackAgent,
  validatePlan,
} from "./gemini-fallback-agent.mjs";

const GITHUB_TOKEN = "github-actions-test-token";
const GEMINI_API_KEY = "gemini-test-api-key";
const tempDirectories = new Set();

async function createTempRoot() {
  const root = await mkdtemp(path.join(os.tmpdir(), "gemini-fallback-test-"));
  tempDirectories.add(root);
  return root;
}

function createEnv(overrides = {}) {
  return {
    GITHUB_TOKEN,
    GEMINI_API_KEY,
    GITHUB_REPOSITORY: "crmteos/universe-platform",
    GITHUB_ACTOR: "crmteos",
    ISSUE_NUMBER: "42",
    DRY_RUN: "true",
    ...overrides,
  };
}

function makeGitHubFetch({ issue = { number: 42, title: "Test issue", body: "Implement a small change." } } = {}) {
  const calls = [];
  const fetchImpl = async (url, options = {}) => {
    const requestUrl = new URL(String(url));
    assert.equal(requestUrl.origin, "https://api.github.com");
    calls.push({
      method: options.method ?? "GET",
      path: `${requestUrl.pathname}${requestUrl.search}`,
      body: options.body ? JSON.parse(options.body) : undefined,
    });

    if (requestUrl.pathname === "/repos/crmteos/universe-platform") {
      return Response.json({ owner: { login: "crmteos" } });
    }
    if (requestUrl.pathname === "/repos/crmteos/universe-platform/issues/42") {
      return Response.json(issue);
    }
    if (requestUrl.pathname === "/repos/crmteos/universe-platform/issues/42/comments") {
      return Response.json({ id: 700 });
    }
    if (requestUrl.pathname === "/repos/crmteos/universe-platform/git/ref/heads/agent/issue-42") {
      return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
    }
    if (requestUrl.pathname === "/repos/crmteos/universe-platform/git/ref/heads/main") {
      return Response.json({ object: { sha: "main-sha" } });
    }
    if (requestUrl.pathname === "/repos/crmteos/universe-platform/git/refs") {
      return Response.json({ ref: "refs/heads/agent/issue-42" });
    }
    if (requestUrl.pathname.endsWith("/contents/src/example.mjs")) {
      if ((options.method ?? "GET") === "GET") {
        return new Response(JSON.stringify({ message: "Not Found" }), { status: 404 });
      }
      return Response.json({ content: { sha: "file-sha" } });
    }
    if (requestUrl.pathname === "/repos/crmteos/universe-platform/pulls") {
      if ((options.method ?? "GET") === "GET") return Response.json([]);
      return Response.json({ html_url: "https://github.com/crmteos/universe-platform/pull/99" });
    }
    throw new Error(`Unexpected mocked API route: ${requestUrl.pathname}`);
  };
  return { fetchImpl, calls };
}

afterEach(async () => {
  await Promise.all([...tempDirectories].map((directory) => rm(directory, { recursive: true, force: true })));
  tempDirectories.clear();
});

test("rejects unsafe paths, workflows, environment files, and credential files", () => {
  for (const filePath of [
    "../escape",
    "/absolute",
    "src\\escape.mjs",
    ".github/workflows/pwn.yml",
    ".env",
    ".npmrc",
    "config/credentials.json",
    "certs/server.pem",
    "keys/private-key.pem",
  ]) {
    assert.equal(isSafeRepoPath(filePath), false, filePath);
  }
  assert.equal(isSafeRepoPath(".env.example"), true);
  assert.equal(isSafeRepoPath("src/safe.mjs"), true);
});

test("context collection skips workflow and secret files and bounds output", async () => {
  const root = await createTempRoot();
  await mkdir(path.join(root, ".github", "workflows"), { recursive: true });
  await mkdir(path.join(root, "config"), { recursive: true });
  await writeFile(path.join(root, "README.md"), "# Safe context");
  await writeFile(path.join(root, ".github", "workflows", "ci.yml"), "workflow contents");
  await writeFile(path.join(root, "config", "credentials.json"), '{"key":"secret"}');
  await writeFile(
    path.join(root, "config", "token.txt"),
    ["github_pat_", "A123456789012345678901234567890"].join(""),
  );

  const files = await collectRepoContext(root);
  assert.deepEqual(files.map((file) => file.path), ["README.md"]);
});

test("validates file edits and rejects duplicate or unsafe edits", () => {
  const valid = validatePlan({
    summary: "A concise change",
    notes: "Review before merge.",
    files: [{ path: "src/example.mjs", content: "export const value = 1;\n", reason: "Add example." }],
  });
  assert.equal(valid.files.length, 1);
  assert.throws(
    () =>
      validatePlan({
        summary: "Bad",
        notes: "",
        files: [
          { path: "src/example.mjs", content: "1", reason: "first" },
          { path: "src/example.mjs", content: "2", reason: "second" },
        ],
      }),
    /duplicate file paths/,
  );
  assert.throws(
    () =>
      validatePlan({
        summary: "Bad",
        notes: "",
        files: [{ path: ".github/workflows/evil.yml", content: "x", reason: "bad" }],
      }),
    /invalid file edit/,
  );
  assert.throws(
    () =>
      validatePlan(
        {
          summary: GITHUB_TOKEN,
          notes: "",
          files: [],
        },
        [GITHUB_TOKEN],
      ),
    /summary contains credential-like content/,
  );
});

test("dry-run posts only the plan comment and never creates a branch or pull request", async () => {
  const root = await createTempRoot();
  const { fetchImpl, calls } = makeGitHubFetch();
  let generatedInput;
  const result = await runFallbackAgent({
    env: createEnv(),
    fetchImpl,
    rootDir: root,
    logger: { log() {} },
    generatePlanImpl: async (input) => {
      generatedInput = input;
      return {
        summary: "План готовий.",
        notes: "Потрібен ручний review.",
        files: [{ path: "src/example.mjs", content: "export const ok = true;", reason: "Add example." }],
      };
    },
  });

  assert.equal(result.dryRun, true);
  assert.equal(generatedInput.repoFull, "crmteos/universe-platform");
  assert.equal(calls.some((call) => call.method === "POST" && call.path.endsWith("/comments")), true);
  assert.equal(calls.some((call) => call.path.includes("/git/refs") || call.path.endsWith("/pulls")), false);
  assert.ok(
    calls.every(
      (call) =>
        call.path === "/repos/crmteos/universe-platform" ||
        call.path.startsWith("/repos/crmteos/universe-platform/"),
    ),
  );
});

test("rejects a foreign actor before any API calls", async () => {
  const { fetchImpl, calls } = makeGitHubFetch();
  await assert.rejects(
    runFallbackAgent({
      env: createEnv({ GITHUB_ACTOR: "other-user" }),
      fetchImpl,
      generatePlanImpl: async () => {
        throw new Error("model should not be called");
      },
    }),
    /Only the crmteos account/,
  );
  assert.equal(calls.length, 0);
});

test("fails closed on an invalid DRY_RUN value", async () => {
  const { fetchImpl, calls } = makeGitHubFetch();
  await assert.rejects(
    runFallbackAgent({
      env: createEnv({ DRY_RUN: "yes" }),
      fetchImpl,
      generatePlanImpl: async () => ({}),
    }),
    /DRY_RUN must be either true or false/,
  );
  assert.equal(calls.length, 0);
});

test("rejects repositories outside the explicit repository allowlist", async () => {
  const { fetchImpl, calls } = makeGitHubFetch();
  await assert.rejects(
    runFallbackAgent({
      env: createEnv({ GITHUB_REPOSITORY: "crmteos/other-repo" }),
      fetchImpl,
      generatePlanImpl: async () => ({}),
    }),
    /not in the fallback allowlist/,
  );
  assert.equal(calls.length, 0);
});

test("does not send issue content containing a credential to Gemini", async () => {
  const { fetchImpl, calls } = makeGitHubFetch({
    issue: {
      number: 42,
      title: "Test issue",
      body: `Please investigate ${GITHUB_TOKEN}`,
    },
  });
  let modelCalled = false;
  await assert.rejects(
    runFallbackAgent({
      env: createEnv(),
      fetchImpl,
      generatePlanImpl: async () => {
        modelCalled = true;
        return { summary: "", notes: "", files: [] };
      },
    }),
    /contains credential-like content/,
  );
  assert.equal(modelCalled, false);
  assert.equal(calls.length, 2);
});

test("live mode opens a draft PR only on the issue branch and posts a result comment", async () => {
  const root = await createTempRoot();
  const { fetchImpl, calls } = makeGitHubFetch();
  const result = await runFallbackAgent({
    env: createEnv({ DRY_RUN: "false" }),
    fetchImpl,
    rootDir: root,
    logger: { log() {} },
    generatePlanImpl: async () => ({
      summary: "A test change.",
      notes: "",
      files: [{ path: "src/example.mjs", content: "export const value = 2;", reason: "Test edit." }],
    }),
  });

  assert.equal(result.dryRun, false);
  assert.equal(result.branch, "agent/issue-42");
  const writes = calls.filter((call) => ["POST", "PUT", "PATCH", "DELETE"].includes(call.method));
  assert.ok(writes.every((call) => call.path.startsWith("/repos/crmteos/universe-platform/")));
  const pullRequest = writes.find((call) => call.method === "POST" && call.path.endsWith("/pulls"));
  assert.equal(pullRequest.body.draft, true);
  assert.equal(pullRequest.body.base, "main");
  assert.equal(pullRequest.body.head, "agent/issue-42");
});
