import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmdirSync,
	unlinkSync,
	writeFileSync,
} from "node:fs";
import { dirname, join } from "node:path";
import type { McpServerConfig } from "cyrus-core";
import type { AntigravityRunnerConfig } from "./types.js";

const MCP_CONFIG_RELATIVE_PATH = ".agents/mcp_config.json";
const EXCLUDE_MARKER_START = "# cyrus-antigravity-runner start";
const EXCLUDE_MARKER_END = "# cyrus-antigravity-runner end";

export interface AntigravityMcpServerEntry {
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	serverUrl?: string;
	headers?: Record<string, string>;
	timeoutSeconds?: number;
	disabled?: boolean;
}

export interface AntigravityMcpConfigFile {
	mcpServers: Record<string, AntigravityMcpServerEntry>;
}

export interface WorkspaceMcpSetupHandle {
	mcpConfigPath: string;
	serverNames: string[];
	cleanup: () => void;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return null;
}

/**
 * Convert a Cyrus/Claude `McpServerConfig` entry into Antigravity's
 * `mcp_config.json` entry shape (Streamable HTTP `serverUrl` or `stdio` `command`).
 */
export function convertMcpServerConfig(
	server: McpServerConfig | Record<string, unknown>,
): AntigravityMcpServerEntry | null {
	const record = asRecord(server);
	if (!record) return null;

	const type = typeof record.type === "string" ? record.type.toLowerCase() : "";
	const url =
		typeof record.serverUrl === "string"
			? record.serverUrl
			: typeof record.url === "string"
				? record.url
				: undefined;

	if (url) {
		// Antigravity CLI supports Streamable HTTP (`serverUrl`), not legacy SSE.
		if (type === "sse") {
			return null;
		}
		const headers = asRecord(record.headers) as
			| Record<string, string>
			| undefined;
		const entry: AntigravityMcpServerEntry = {
			serverUrl: url,
			timeoutSeconds:
				typeof record.timeoutSeconds === "number" ? record.timeoutSeconds : 60,
		};
		if (headers && Object.keys(headers).length > 0) {
			entry.headers = { ...headers };
		}
		return entry;
	}

	if (typeof record.command === "string" && record.command.trim()) {
		const entry: AntigravityMcpServerEntry = {
			command: record.command,
		};
		if (Array.isArray(record.args)) {
			entry.args = record.args.map((a) => String(a));
		}
		const env = asRecord(record.env) as Record<string, string> | undefined;
		if (env && Object.keys(env).length > 0) {
			entry.env = { ...env };
		}
		if (typeof record.cwd === "string" && record.cwd.trim()) {
			entry.cwd = record.cwd;
		}
		if (typeof record.timeoutSeconds === "number") {
			entry.timeoutSeconds = record.timeoutSeconds;
		}
		return entry;
	}

	return null;
}

/**
 * Load MCP servers from one or more `.mcp.json` / `mcp_config.json` paths.
 */
export function loadMcpServersFromPaths(
	configPaths: string | string[] | undefined,
): Record<string, AntigravityMcpServerEntry> {
	if (!configPaths) return {};
	const paths = Array.isArray(configPaths) ? configPaths : [configPaths];
	const merged: Record<string, AntigravityMcpServerEntry> = {};

	for (const filePath of paths) {
		if (!filePath || !existsSync(filePath)) continue;
		try {
			const parsed = JSON.parse(readFileSync(filePath, "utf8")) as Record<
				string,
				unknown
			>;
			const servers = asRecord(parsed.mcpServers);
			if (!servers) continue;
			for (const [name, raw] of Object.entries(servers)) {
				const converted = convertMcpServerConfig(
					raw as Record<string, unknown>,
				);
				if (converted) {
					merged[name] = converted;
				}
			}
		} catch {
			// Ignore unreadable/malformed optional MCP config files.
		}
	}

	return merged;
}

/**
 * Assemble all MCP servers for an Antigravity session.
 * Inline Cyrus servers (linear, cyrus-tools, cyrus-docs, slack) take precedence
 * over file-based configs on name conflicts.
 */
export function buildAntigravityMcpServers(
	config: Pick<AntigravityRunnerConfig, "mcpConfig" | "mcpConfigPath">,
): Record<string, AntigravityMcpServerEntry> {
	const merged = loadMcpServersFromPaths(config.mcpConfigPath);

	if (config.mcpConfig) {
		for (const [name, raw] of Object.entries(config.mcpConfig)) {
			const converted = convertMcpServerConfig(raw);
			if (converted) {
				merged[name] = converted;
			}
		}
	}

	return merged;
}

function resolveGitExcludeFile(workingDirectory: string): string | null {
	try {
		const raw = execFileSync(
			"git",
			["rev-parse", "--git-path", "info/exclude"],
			{
				cwd: workingDirectory,
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			},
		).trim();
		if (!raw) return null;
		return raw.startsWith("/") ? raw : join(workingDirectory, raw);
	} catch {
		return null;
	}
}

function addTemporaryGitExclude(excludePath: string): () => void {
	try {
		mkdirSync(dirname(excludePath), { recursive: true });
		const existing = existsSync(excludePath)
			? readFileSync(excludePath, "utf8")
			: "";
		if (existing.includes(EXCLUDE_MARKER_START)) {
			return () => {};
		}
		const block = `\n${EXCLUDE_MARKER_START}\n${MCP_CONFIG_RELATIVE_PATH}\n${EXCLUDE_MARKER_END}\n`;
		writeFileSync(excludePath, existing + block, "utf8");
		return () => {
			try {
				if (!existsSync(excludePath)) return;
				const current = readFileSync(excludePath, "utf8");
				const cleaned = current.replace(
					new RegExp(
						`\\n?${EXCLUDE_MARKER_START}[\\s\\S]*?${EXCLUDE_MARKER_END}\\n?`,
						"g",
					),
					"",
				);
				writeFileSync(excludePath, cleaned, "utf8");
			} catch {
				// Best-effort cleanup
			}
		};
	} catch {
		return () => {};
	}
}

/**
 * Write `<workingDirectory>/.agents/mcp_config.json` for the session so `agy`
 * connects to Cyrus's dynamic Linear / cyrus-tools MCP servers, keeping the git
 * working tree clean via `.git/info/exclude` and restoring prior state on exit.
 */
export function setupWorkspaceMcpConfig(
	workingDirectory: string,
	config: Pick<AntigravityRunnerConfig, "mcpConfig" | "mcpConfigPath">,
): WorkspaceMcpSetupHandle | null {
	const servers = buildAntigravityMcpServers(config);
	const serverNames = Object.keys(servers);
	if (serverNames.length === 0) {
		return null;
	}

	const agentsDir = join(workingDirectory, ".agents");
	const mcpConfigPath = join(workingDirectory, MCP_CONFIG_RELATIVE_PATH);
	const agentsDirExisted = existsSync(agentsDir);
	const priorContent = existsSync(mcpConfigPath)
		? readFileSync(mcpConfigPath, "utf8")
		: null;

	// Merge on top of any pre-existing workspace mcp_config.json
	let mergedServers: Record<string, AntigravityMcpServerEntry> = { ...servers };
	if (priorContent) {
		try {
			const priorParsed = JSON.parse(priorContent) as Record<string, unknown>;
			const priorServers = asRecord(priorParsed.mcpServers);
			if (priorServers) {
				mergedServers = {
					...(priorServers as Record<string, AntigravityMcpServerEntry>),
					...servers,
				};
			}
		} catch {
			// If prior file is invalid JSON, overwrite for this session and restore on cleanup.
		}
	}

	mkdirSync(agentsDir, { recursive: true });
	const payload: AntigravityMcpConfigFile = { mcpServers: mergedServers };
	writeFileSync(mcpConfigPath, `${JSON.stringify(payload, null, 2)}\n`, "utf8");

	const excludePath =
		priorContent === null ? resolveGitExcludeFile(workingDirectory) : null;
	const removeExclude = excludePath
		? addTemporaryGitExclude(excludePath)
		: () => {};

	let cleaned = false;
	const cleanup = () => {
		if (cleaned) return;
		cleaned = true;
		try {
			if (priorContent !== null) {
				writeFileSync(mcpConfigPath, priorContent, "utf8");
			} else if (existsSync(mcpConfigPath)) {
				unlinkSync(mcpConfigPath);
				if (!agentsDirExisted) {
					try {
						rmdirSync(agentsDir);
					} catch {
						// Directory not empty; leave it alone.
					}
				}
			}
		} catch {
			// Best-effort cleanup
		}
		removeExclude();
	};

	return { mcpConfigPath, serverNames, cleanup };
}

/**
 * Translate Cyrus/Claude `disallowedTools` patterns into Antigravity CLI
 * `permissions.deny` rules.
 */
export function translateDisallowedToolsToDenyRules(
	disallowedTools: string[] | undefined,
): string[] {
	if (!disallowedTools || disallowedTools.length === 0) {
		return [];
	}

	const deny = new Set<string>();
	const toolMap: Record<string, string[]> = {
		bash: ["run_command"],
		shell: ["run_command"],
		read: ["read_file"],
		edit: ["edit_file", "multi_replace_file_content", "sed_file"],
		write: ["write_file"],
		grep: ["grep_search"],
		glob: ["find_by_name"],
		webfetch: ["read_url_content"],
		websearch: ["search_web"],
		askuserquestion: ["ask_question"],
	};

	for (const raw of disallowedTools) {
		const entry = raw.trim();
		if (!entry) continue;

		const parenMatch = entry.match(/^([^(]+)\((.+)\)$/);
		if (parenMatch?.[1] && parenMatch[2]) {
			const toolKey = parenMatch[1].trim().toLowerCase();
			let pattern = parenMatch[2].trim();
			// Claude uses `Bash(composio:*)`; Antigravity uses shell glob patterns.
			if (pattern.includes(":")) {
				pattern = pattern.replace(/:\*/g, " *").replace(/:/g, " ");
			}
			const mappedTools = toolMap[toolKey] || [parenMatch[1].trim()];
			for (const mapped of mappedTools) {
				deny.add(`${mapped}(${pattern})`);
			}
			continue;
		}

		const mappedTools = toolMap[entry.toLowerCase()];
		if (mappedTools) {
			for (const mapped of mappedTools) {
				deny.add(mapped);
			}
		} else {
			deny.add(entry);
		}
	}

	return Array.from(deny);
}

/**
 * Build inline `--settings` JSON for headless Antigravity execution.
 */
export function buildAntigravitySettings(
	config: Pick<
		AntigravityRunnerConfig,
		"disallowedTools" | "antigravityMode" | "allowedDirectories"
	>,
): Record<string, unknown> {
	const settings: Record<string, unknown> = {
		toolPermission: "always-proceed",
		allowNonWorkspaceAccess: true,
	};

	const deny = translateDisallowedToolsToDenyRules(config.disallowedTools);
	if (deny.length > 0) {
		settings.permissions = { deny };
	}

	return settings;
}

/**
 * Build the child process environment for `agy`.
 * Preserves inherited credentials (including `CLAUDE_CODE_OAUTH_TOKEN` so
 * Antigravity can invoke the `claude-code` executor skill seamlessly on both
 * macOS and headless Linux servers) and applies per-session overrides.
 */
export function buildAntigravityRuntimeEnv(
	config: Pick<AntigravityRunnerConfig, "additionalEnv" | "env">,
): NodeJS.ProcessEnv {
	return {
		...process.env,
		...config.additionalEnv,
		...config.env,
	};
}
