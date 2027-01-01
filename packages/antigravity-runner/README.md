# cyrus-antigravity-runner

Google Antigravity CLI (`agy`) harness for Cyrus. Runs `agy` headlessly in `--input-format stream-json --output-format stream-json` mode with isolated per-session workspace MCP injection (`<worktree>/.agents/mcp_config.json`), `--add-dir` shared rules/skills discovery, and `--conversation` session resume.

## Configuration (`~/.cyrus/config.json`)

```json
{
  "defaultRunner": "antigravity",
  "antigravityDefaultModel": "gemini-4-neon-high",
  "antigravityEffort": "high",
  "antigravityAddDirs": ["~/codespace/links"],
  "defaultDisallowedTools": ["Bash(composio:*)", "AskUserQuestion"]
}
```

| Field | Env override | Description |
| --- | --- | --- |
| `defaultRunner` | `CYRUS_DEFAULT_RUNNER` | Set to `"antigravity"` to make Antigravity the default harness (or select per issue with `[agent=antigravity]` / `[agent=agy]`, label `antigravity`, or `antigravity/<model>`). |
| `antigravityDefaultModel` | `CYRUS_ANTIGRAVITY_DEFAULT_MODEL` | Optional `agy --model` slug. Omit to use the installed CLI's current default model. |
| `antigravityDefaultFallbackModel` | `CYRUS_ANTIGRAVITY_DEFAULT_FALLBACK_MODEL` | Optional fallback model slug. |
| `antigravityEffort` | `CYRUS_ANTIGRAVITY_EFFORT` | Optional reasoning effort (`low`, `medium`, `high`, `xhigh`, `max`). |
| `antigravityAddDirs` | `CYRUS_ANTIGRAVITY_ADD_DIRS` (comma-separated) | Extra directories passed to `agy --add-dir` (e.g. shared workspace containing `AGENTS.md` and `.agents/skills/claude-code`). `~/` is expanded automatically. |
| `antigravityBinaryPath` | `CYRUS_ANTIGRAVITY_BINARY_PATH` / `AGY_BIN` | Optional path to the `agy` binary. Defaults to `"agy"` on `PATH`. |

## Delegating UI/code/review to Claude Code

`AntigravityRunner` preserves `process.env` (including `CLAUDE_CODE_OAUTH_TOKEN` loaded from `~/.cyrus/.env`), so an Antigravity session can invoke the shared `claude-code` skill (`claude-task`) for UI/design, complex implementation, or second-opinion review on both macOS and Linux servers.

## Deploying on a Linux VPS (systemd)

1. Install Node.js 22+, `pnpm`, `git`, `gh`, `jq`, `agy` (Linux binary), and `claude` CLI (if delegating via `claude-code`).
2. Authenticate `agy` once over SSH:
   ```bash
   agy login --no-browser
   agy login --status
   ```
3. Clone `links-ed/cyrus` and build:
   ```bash
   git clone https://github.com/links-ed/cyrus.git /opt/cyrus
   cd /opt/cyrus && pnpm install --frozen-lockfile && pnpm build
   ```
4. Clone `links-ed/workspace` (e.g. `/opt/links-workspace`) and point `antigravityAddDirs` in `~/.cyrus/config.json` to `["/opt/links-workspace"]`.
5. Keep `~/.cyrus/.env` with `LINEAR_*`, `CYRUS_BASE_URL`, and `CLAUDE_CODE_OAUTH_TOKEN` (from `claude setup-token`), and point the systemd `ExecStart` to `node /opt/cyrus/apps/cli/dist/src/app.js start`.
6. To roll back to Claude at any time, set `"defaultRunner": "claude"` in `~/.cyrus/config.json` (hot-reloads automatically).
