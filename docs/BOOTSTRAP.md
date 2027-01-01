# Repository bootstrap

The bootstrap setup provides a Node.js 20, Python 3.12, and GitHub CLI development container, plus CI checks for tests, lint, whitespace, and leaked secrets.

## Running the bootstrap

Set `GH_TOKEN` in the environment or in a local `.env` file copied from `.env.example`. The script reads `.env` from the current working directory if the environment variable is unset. Never commit or share `.env`; it is ignored by Git.

Run `npm run bootstrap` from the repository root. The command:

1. Idempotently creates or verifies forks of `openai/math` and `lnd3/lplan`.
2. Creates or updates the `chore/bootstrap-init` branch in `universe-platform` and `universe-kb`.
3. Adds the bootstrap files and opens or reuses a pull request in each repository.

The script uses the account associated with `GH_TOKEN`; it does not print or persist the token.
