export const DEFAULT_ALLOWED_REPOSITORIES = [
  "crmteos/universe-platform",
  "crmteos/universe-kb",
  "crmteos/math",
  "crmteos/lplan",
];

export const READ_TOOLS = new Set([
  "actions_get",
  "actions_list",
  "get_commit",
  "get_file_contents",
  "get_label",
  "get_latest_release",
  "get_release_by_tag",
  "get_repository_tree",
  "get_tag",
  "issue_read",
  "list_branches",
  "list_commits",
  "list_issue_fields",
  "list_issue_types",
  "list_issues",
  "list_label",
  "list_pull_requests",
  "list_releases",
  "list_tags",
  "pull_request_read",
  "search_code",
  "search_commits",
  "search_issues",
  "search_pull_requests",
]);

export const MUTATING_TOOLS = new Set([
  "add_issue_comment",
  "assign_copilot_to_issue",
  "create_pull_request",
  "issue_write",
]);

export const BLOCKED_TOOLS = new Set([
  "actions_run_trigger",
  "create_branch",
  "create_or_update_file",
  "create_repository",
  "create_repository_ruleset",
  "custom_properties_write",
  "delete_automation",
  "delete_file",
  "delete_repository",
  "fork_repository",
  "merge_pull_request",
  "pull_request_review_write",
  "push_files",
  "repository_ruleset_write",
  "update_automation",
  "update_code_scanning_alert",
  "update_dependabot_alert",
  "update_issue_comment",
  "update_pull_request",
  "update_pull_request_branch",
  "update_secret_scanning_alert",
]);

const READ_METHODS = {
  actions_get: new Set([
    "get_workflow",
    "get_workflow_job",
    "get_workflow_run",
    "get_workflow_run_logs_url",
    "get_workflow_run_usage",
    "download_workflow_run_artifact",
  ]),
  actions_list: new Set([
    "list_workflows",
    "list_workflow_runs",
    "list_workflow_jobs",
    "list_workflow_run_artifacts",
  ]),
  issue_read: new Set(["get", "get_comments", "get_labels", "get_parent", "get_sub_issues"]),
  pull_request_read: new Set([
    "get",
    "get_check_runs",
    "get_comments",
    "get_commits",
    "get_diff",
    "get_files",
    "get_review_comments",
    "get_reviews",
    "get_status",
  ]),
};

export function parseAllowedRepositories(value = DEFAULT_ALLOWED_REPOSITORIES.join(",")) {
  const repositories = value
    .split(",")
    .map((repository) => repository.trim().toLowerCase())
    .filter(Boolean);

  if (repositories.length === 0 || repositories.some((repository) => !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repository))) {
    throw new Error("ALLOWED_REPOS must be a comma-separated list of owner/repository names.");
  }

  return new Set(repositories);
}

function isAllowedRepository(owner, repo, allowedRepositories) {
  if (typeof owner !== "string" || typeof repo !== "string" || !owner || !repo) {
    return null;
  }
  const repository = `${owner}/${repo}`.toLowerCase();
  return allowedRepositories.has(repository) ? repository : null;
}

function queryRepositories(query) {
  if (typeof query !== "string") {
    return null;
  }

  const scopes = [...query.matchAll(/(?:^|\s)repo:([^\s]+)/gi)].map((match) => match[1].toLowerCase());
  if (scopes.length === 0) {
    return null;
  }
  if (/(?:^|\s)(?:org|user):[^\s]+/i.test(query)) {
    return null;
  }
  return new Set(scopes);
}

function queryIsScopedToRepository(query, repository) {
  if (typeof query !== "string" || /(?:^|\s)(?:org|user):[^\s]+/i.test(query)) {
    return false;
  }
  const repositories = [...query.matchAll(/(?:^|\s)repo:([^\s]+)/gi)].map((match) =>
    match[1].toLowerCase(),
  );
  return repositories.every((scope) => scope === repository);
}

function hasOnlyKeys(args, allowedKeys) {
  return Object.keys(args).every((key) => allowedKeys.has(key));
}

function authorizeMutation(toolName, args) {
  if (toolName === "issue_write") {
    if (!["create", "update"].includes(args.method)) {
      return false;
    }
    if (
      ["state", "state_reason", "duplicate_of", "parent_owner", "parent_repo", "parent_issue_number"].some(
        (key) => Object.hasOwn(args, key),
      )
    ) {
      return false;
    }
    return hasOnlyKeys(
      args,
      new Set([
        "assignees",
        "body",
        "issue_fields",
        "issue_number",
        "labels",
        "method",
        "milestone",
        "owner",
        "repo",
        "status",
        "title",
        "type",
      ]),
    );
  }

  if (toolName === "add_issue_comment") {
    return (
      typeof args.body === "string" &&
      !Object.hasOwn(args, "reaction") &&
      !Object.hasOwn(args, "comment_id") &&
      hasOnlyKeys(args, new Set(["body", "issue_number", "owner", "repo"]))
    );
  }

  if (toolName === "assign_copilot_to_issue") {
    return (
      Number.isInteger(args.issue_number) &&
      args.issue_number > 0 &&
      hasOnlyKeys(args, new Set(["base_ref", "custom_instructions", "issue_number", "owner", "repo"]))
    );
  }

  if (toolName === "create_pull_request") {
    return (
      args.draft === true &&
      typeof args.base === "string" &&
      typeof args.head === "string" &&
      hasOnlyKeys(
        args,
        new Set([
          "base",
          "body",
          "draft",
          "head",
          "maintainer_can_modify",
          "owner",
          "repo",
          "reviewers",
          "title",
        ]),
      )
    );
  }

  return false;
}

export function authorizeToolCall(toolName, args, allowedRepositories) {
  if (BLOCKED_TOOLS.has(toolName)) {
    return { allowed: false, status: 403, reason: "Tool is explicitly blocked." };
  }

  if (!READ_TOOLS.has(toolName) && !MUTATING_TOOLS.has(toolName)) {
    return { allowed: false, status: 403, reason: "Tool is not allowlisted." };
  }
  if (!args || typeof args !== "object" || Array.isArray(args)) {
    return { allowed: false, status: 403, reason: "Tool arguments must be an object." };
  }

  let repository = isAllowedRepository(args.owner, args.repo, allowedRepositories);
  if (toolName === "search_code" || toolName === "search_commits") {
    const scopedRepositories = queryRepositories(args.query);
    if (!scopedRepositories || scopedRepositories.size !== 1) {
      return { allowed: false, status: 403, reason: "Search must be explicitly scoped to one allowlisted repository." };
    }
    const [scope] = scopedRepositories;
    if (!allowedRepositories.has(scope)) {
      return { allowed: false, status: 403, reason: "Repository is not allowlisted." };
    }
    repository = scope;
  }
  if (!repository) {
    return { allowed: false, status: 403, reason: "Repository is not allowlisted." };
  }

  if (toolName === "search_issues" || toolName === "search_pull_requests") {
    if (!queryIsScopedToRepository(args.query, repository)) {
      return { allowed: false, status: 403, reason: "Search must be explicitly scoped to the allowlisted repository." };
    }
  }

  if (READ_METHODS[toolName] && !READ_METHODS[toolName].has(args.method)) {
    return { allowed: false, status: 403, reason: "Requested read operation is not allowlisted." };
  }

  const mutating = MUTATING_TOOLS.has(toolName);
  if (mutating && args.owner.toLowerCase() !== "crmteos") {
    return { allowed: false, status: 403, reason: "Write operations are restricted to the crmteos account." };
  }
  if (mutating && !authorizeMutation(toolName, args)) {
    return { allowed: false, status: 403, reason: "Requested mutation is not allowlisted." };
  }

  return { allowed: true, mutating, repository };
}
