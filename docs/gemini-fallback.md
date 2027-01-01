# Gemini fallback agent

The fallback agent uses the ephemeral `@google/genai` SDK in GitHub Actions and does not add a runtime dependency to `package.json` or a lockfile. It accepts an Issue in `crmteos/universe-platform` or `crmteos/universe-kb`, asks Gemini for a bounded set of file edits, validates every path and content, then either posts a dry-run plan or opens a draft PR from `agent/issue-<number>` to `main`.

Issue descriptions, comments, and repository contents are untrusted model input. The workflow never lets Gemini edit `.github/workflows/**`, `.git/**`, credentials, private-key files, or `.env` files. Every resulting PR remains draft for human review; the agent does not merge or approve PRs.

## Secrets and permissions

Add a repository Actions secret named `GEMINI_API_KEY` containing a Gemini API key. GitHub provides `GITHUB_TOKEN` to the workflow; do not add a personal GitHub token. The workflow uses only `contents: write`, `issues: write`, and `pull-requests: write`, and the script verifies the repository owner and repository allowlist before requesting any API data. GitHub Actions must be configured to allow the workflow to create pull requests for live runs.

The key is sent to Google's Gemini API along with the selected Issue text and bounded repository context. Do not put credentials or sensitive data in issues or files that the agent may read. The collector skips workflow files, environment files, credential-like paths, and content matching common secret patterns.

## Trigger behavior

- Adding the `ai-fallback` label to an Issue as `crmteos` runs in dry-run mode.
- Commenting `/gemini ...` on an Issue as `crmteos` runs in dry-run mode.
- Manual `workflow_dispatch` defaults to `dry_run=true`.
- Only a manual dispatch where `dry_run` is explicitly set to `false` can create/update the `agent/issue-<number>` branch and open a **draft** PR.

Dry-run still posts the generated plan as a comment, but does not create a branch, write files, or open a PR. Review the plan before any live dispatch. The workflow rejects pull requests as input and only permits the `crmteos` actor.

## Manual dry-run

1. Add `GEMINI_API_KEY` in **Settings → Secrets and variables → Actions**.
2. Open **Actions → Gemini Fallback Agent → Run workflow**.
3. Enter an Issue number and leave `dry_run` checked.
4. Review the plan comment. No branch or PR should be created.

## Live run and review

After a dry-run is reviewed, manually run the workflow for that Issue and explicitly uncheck `dry_run`. The workflow will write only to `agent/issue-<number>`, create or reuse a draft PR targeting `main`, and post the PR link to the Issue. Review the generated diff and CI before marking the PR ready. Never configure issue-label or comment triggers to run live writes.
