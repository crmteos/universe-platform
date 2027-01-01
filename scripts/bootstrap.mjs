import { readFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const API_ROOT = "https://api.github.com";
const TARGET_OWNER = "crmteos";
const BOOTSTRAP_BRANCH = "chore/bootstrap-init";
const BASE_BRANCH = "main";
const FORK_SOURCES = [
  { owner: "openai", repo: "math" },
  { owner: "lnd3", repo: "lplan" },
];
const TARGET_REPOSITORIES = ["universe-platform", "universe-kb"];
const BOOTSTRAP_FILES = [
  ".devcontainer/devcontainer.json",
  ".env.example",
  ".github/CODEOWNERS",
  ".github/workflows/ci.yml",
  ".gitignore",
  "docs/BOOTSTRAP.md",
  "package.json",
  "scripts/bootstrap.mjs",
  "scripts/bootstrap.test.mjs",
];

export class GitHubApiError extends Error {
  constructor(status, message) {
    super(`GitHub API returned ${status}: ${message}`);
    this.name = "GitHubApiError";
    this.status = status;
  }
}

export function encodeRepositoryPath(filePath) {
  if (
    typeof filePath !== "string" ||
    filePath.length === 0 ||
    filePath.startsWith("/") ||
    filePath.includes("\\") ||
    filePath.split("/").some((segment) => segment === "" || segment === "." || segment === "..")
  ) {
    throw new TypeError(`Invalid repository path: ${String(filePath)}`);
  }

  return filePath.split("/").map(encodeURIComponent).join("/");
}

async function request(token, endpoint, { method = "GET", body } = {}) {
  const response = await fetch(`${API_ROOT}${endpoint}`, {
    method,
    headers: {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "Content-Type": "application/json",
      "X-GitHub-Api-Version": "2022-11-28",
      "User-Agent": "universe-bootstrap",
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const responseText = await response.text();
  let data = null;

  if (responseText) {
    try {
      data = JSON.parse(responseText);
    } catch {
      throw new GitHubApiError(response.status, "GitHub returned a non-JSON response");
    }
  }

  if (!response.ok) {
    throw new GitHubApiError(response.status, data?.message ?? response.statusText);
  }

  return data;
}

async function getIfPresent(token, endpoint) {
  try {
    return await request(token, endpoint);
  } catch (error) {
    if (error instanceof GitHubApiError && error.status === 404) {
      return null;
    }
    throw error;
  }
}

function repositoryEndpoint(owner, repo, suffix = "") {
  return `/repos/${encodeURIComponent(owner)}/${encodeURIComponent(repo)}${suffix}`;
}

async function ensureFork(token, owner, source, dryRun) {
  const endpoint = repositoryEndpoint(owner, source.repo);
  let fork = await getIfPresent(token, endpoint);

  if (fork) {
    if (!fork.fork || fork.parent?.full_name?.toLowerCase() !== `${source.owner}/${source.repo}`.toLowerCase()) {
      throw new Error(`${owner}/${source.repo} exists but is not a fork of ${source.owner}/${source.repo}`);
    }
    console.log(`Fork already exists: ${owner}/${source.repo}`);
    return;
  }

  if (dryRun) {
    console.log(`[dry-run] Would create fork ${owner}/${source.repo} from ${source.owner}/${source.repo}`);
    return;
  }

  try {
    await request(token, repositoryEndpoint(source.owner, source.repo, "/forks"), {
      method: "POST",
      body: {},
    });
  } catch (error) {
    if (!(error instanceof GitHubApiError) || error.status !== 422) {
      throw error;
    }
  }

  for (let attempt = 0; attempt < 15; attempt += 1) {
    fork = await getIfPresent(token, endpoint);
    if (fork) {
      if (!fork.fork || fork.parent?.full_name?.toLowerCase() !== `${source.owner}/${source.repo}`.toLowerCase()) {
        throw new Error(`${owner}/${source.repo} exists but is not a fork of ${source.owner}/${source.repo}`);
      }
      console.log(`Fork ready: ${owner}/${source.repo}`);
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 2000));
  }

  throw new Error(`Timed out waiting for fork ${owner}/${source.repo}`);
}

function encodeRefPath(branch) {
  return branch.split("/").map(encodeURIComponent).join("/");
}

async function ensureBranch(token, owner, repo, dryRun) {
  const refsEndpoint = repositoryEndpoint(owner, repo, `/git/ref/heads/${encodeRefPath(BOOTSTRAP_BRANCH)}`);
  const existing = await getIfPresent(token, refsEndpoint);
  if (existing) {
    return;
  }

  const baseRef = await request(
    token,
    repositoryEndpoint(owner, repo, `/git/ref/heads/${encodeRefPath(BASE_BRANCH)}`),
  );

  if (dryRun) {
    console.log(`[dry-run] Would create branch ${owner}/${repo}:${BOOTSTRAP_BRANCH}`);
    return;
  }

  try {
    await request(token, repositoryEndpoint(owner, repo, "/git/refs"), {
      method: "POST",
      body: {
        ref: `refs/heads/${BOOTSTRAP_BRANCH}`,
        sha: baseRef.object.sha,
      },
    });
  } catch (error) {
    if (!(error instanceof GitHubApiError) || error.status !== 422) {
      throw error;
    }
    const branchAfterConflict = await getIfPresent(token, refsEndpoint);
    if (!branchAfterConflict) {
      throw error;
    }
  }
}

async function upsertFile(token, owner, repo, branch, file, dryRun) {
  const pathInRepository = encodeRepositoryPath(file.path);
  const contentsEndpoint = repositoryEndpoint(owner, repo, `/contents/${pathInRepository}`);
  const existing = await getIfPresent(
    token,
    `${contentsEndpoint}?ref=${encodeURIComponent(branch)}`,
  );
  const existingContent = existing?.content
    ? Buffer.from(existing.content.replace(/\s/g, ""), "base64").toString("utf8")
    : null;

  if (existingContent === file.content) {
    return false;
  }

  if (dryRun) {
    console.log(`[dry-run] Would write ${owner}/${repo}:${branch}/${file.path}`);
    return true;
  }

  await request(token, contentsEndpoint, {
    method: "PUT",
    body: {
      message: `Bootstrap ${file.path}\n\nCo-authored-by: copilot-swe-agent[bot] <198982749+Copilot@users.noreply.github.com>`,
      content: Buffer.from(file.content, "utf8").toString("base64"),
      branch,
      ...(existing?.sha ? { sha: existing.sha } : {}),
    },
  });
  return true;
}

async function ensurePullRequest(token, owner, repo, dryRun) {
  const query = new URLSearchParams({
    state: "all",
    base: BASE_BRANCH,
    head: `${owner}:${BOOTSTRAP_BRANCH}`,
    per_page: "100",
  });
  const pullRequests = await request(
    token,
    repositoryEndpoint(owner, repo, `/pulls?${query}`),
  );
  const existing = pullRequests.find((pullRequest) => pullRequest.head.ref === BOOTSTRAP_BRANCH);

  if (existing?.merged_at) {
    return existing;
  }
  if (existing?.state === "open") {
    return existing;
  }
  if (existing) {
    if (dryRun) {
      console.log(`[dry-run] Would reopen pull request ${owner}/${repo}#${existing.number}`);
      return existing;
    }
    return request(token, repositoryEndpoint(owner, repo, `/pulls/${existing.number}`), {
      method: "PATCH",
      body: { state: "open" },
    });
  }

  if (dryRun) {
    console.log(`[dry-run] Would open pull request in ${owner}/${repo}`);
    return {
      state: "planned",
      html_url: `https://github.com/${owner}/${repo}/pull/new/${BOOTSTRAP_BRANCH}`,
    };
  }

  return request(token, repositoryEndpoint(owner, repo, "/pulls"), {
    method: "POST",
    body: {
      title: "Add repository bootstrap infrastructure",
      head: `${owner}:${BOOTSTRAP_BRANCH}`,
      base: BASE_BRANCH,
      body: [
        "## Summary",
        "- Add a Node 20, Python 3.12, and GitHub CLI dev container.",
        "- Add idempotent fork and bootstrap pull-request automation.",
        "- Add CI checks for tests, lint, whitespace, and leaked secrets.",
        "",
        "Created by `scripts/bootstrap.mjs`.",
      ].join("\n"),
      maintainer_can_modify: true,
    },
  });
}

async function verifyTargetRepositories(token, owner) {
  for (const repo of TARGET_REPOSITORIES) {
    let repository;
    try {
      repository = await request(token, repositoryEndpoint(owner, repo));
    } catch (error) {
      if (error instanceof GitHubApiError && error.status === 403) {
        throw new Error(
          `Token cannot access ${owner}/${repo}; grant this repository to the fine-grained token with Metadata read access.`,
        );
      }
      throw error;
    }
    if (repository.full_name?.toLowerCase() !== `${owner}/${repo}`.toLowerCase()) {
      throw new Error(`Expected target repository ${owner}/${repo}`);
    }
  }
}

async function loadBootstrapFiles(root) {
  return Promise.all(
    BOOTSTRAP_FILES.map(async (filePath) => ({
      path: filePath,
      content: await readFile(path.join(root, filePath), "utf8"),
    })),
  );
}

export function parseArguments(args) {
  const unsupported = args.filter((argument) => argument !== "--dry-run");
  if (unsupported.length > 0) {
    throw new Error(`Unsupported argument: ${unsupported[0]}`);
  }
  return { dryRun: args.includes("--dry-run") };
}

export function parseEnvFile(contents) {
  for (const line of contents.split(/\r?\n/)) {
    const match = line.match(/^\s*GH_TOKEN\s*=\s*(.*?)\s*$/);
    if (!match) {
      continue;
    }

    const value = match[1];
    if (
      value.length >= 2 &&
      ((value.startsWith('"') && value.endsWith('"')) ||
        (value.startsWith("'") && value.endsWith("'")))
    ) {
      return value.slice(1, -1);
    }
    return value;
  }
  return undefined;
}

async function readTokenFromEnvFile() {
  try {
    return parseEnvFile(await readFile(path.resolve(process.cwd(), ".env"), "utf8"));
  } catch (error) {
    if (error?.code === "ENOENT") {
      return undefined;
    }
    throw error;
  }
}

export async function runBootstrap({ token, dryRun = false } = {}) {
  const resolvedToken = token ?? process.env.GH_TOKEN ?? (await readTokenFromEnvFile());
  if (!resolvedToken) {
    throw new Error("GH_TOKEN is required; set it in the environment or in a local .env file.");
  }

  if (dryRun) {
    console.log("Dry run: only GitHub API GET requests will be made; no changes will be written.");
  }

  const scriptDirectory = path.dirname(fileURLToPath(import.meta.url));
  const repositoryRoot = path.resolve(scriptDirectory, "..");
  const files = await loadBootstrapFiles(repositoryRoot);
  const owner = TARGET_OWNER;
  if (owner !== "crmteos") {
    throw new Error(`Expected GitHub account crmteos, got ${owner}`);
  }
  await verifyTargetRepositories(resolvedToken, owner);

  for (const source of FORK_SOURCES) {
    await ensureFork(resolvedToken, owner, source, dryRun);
  }

  for (const repo of TARGET_REPOSITORIES) {
    await ensureBranch(resolvedToken, owner, repo, dryRun);
    let changedCount = 0;
    for (const file of files) {
      if (await upsertFile(resolvedToken, owner, repo, BOOTSTRAP_BRANCH, file, dryRun)) {
        changedCount += 1;
      }
    }
    const pullRequest = await ensurePullRequest(resolvedToken, owner, repo, dryRun);
    const state = pullRequest.merged_at ? "merged" : pullRequest.state;
    console.log(
      `${owner}/${repo}: ${dryRun ? `${changedCount} file(s) would be updated;` : `${changedCount} file(s) updated;`} ${state} pull request ${pullRequest.html_url}`,
    );
  }
}

const invokedPath = process.argv[1] ? pathToFileURL(path.resolve(process.argv[1])).href : "";
if (import.meta.url === invokedPath) {
  try {
    const options = parseArguments(process.argv.slice(2));
    runBootstrap(options).catch((error) => {
      console.error(`Bootstrap failed: ${error.message}`);
      process.exitCode = 1;
    });
  } catch (error) {
    console.error(`Bootstrap failed: ${error.message}`);
    process.exitCode = 1;
  }
}
