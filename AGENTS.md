# Working on Feishu Bots

- First run `npm run check` from this directory (install the pinned dependencies with `npm ci --ignore-scripts` if needed). Run it again after changes.
- Keep client, server, shared and pure core dependencies within the boundaries in [docs/checks.md](docs/checks.md). Do not bypass checks, narrow coverage to hide failures, or delete a negative fixture to make a change pass.
- Register a necessary exception only in `scripts/check-allow.json`, with its exact rule ID, root-relative file and a concrete reason. Do not add inline ignores. Remove stale entries.
- Keep real identity patterns in the ignored `.local/personal-patterns.json`; never put real personal data or secrets in fixtures, reports or diagnostics.
