import { type ChildProcessWithoutNullStreams, spawn } from "node:child_process";
import crypto from "node:crypto";
import { EventEmitter } from "node:events";
import { existsSync } from "node:fs";
import { cwd } from "node:process";
import type {
	IAgentRunner,
	IMessageFormatter,
	SDKAssistantMessage,
	SDKMessage,
	SDKResultMessage,
	SDKUserMessage,
} from "cyrus-core";
import {
	buildAntigravityRuntimeEnv,
	buildAntigravitySettings,
	setupWorkspaceMcpConfig,
	type WorkspaceMcpSetupHandle,
} from "./config.js";
import { AntigravityMessageFormatter } from "./formatter.js";
import type {
	AntigravityInitEvent,
	AntigravityResultEvent,
	AntigravityRunnerConfig,
	AntigravityRunnerEvents,
	AntigravitySessionInfo,
	AntigravityStepUpdateEvent,
	AntigravityStreamEvent,
	AntigravityUsage,
} from "./types.js";

const FORCE_KILL_DELAY_MS = 5_000;
const DEFAULT_ANTIGRAVITY_MODEL_DISPLAY = "antigravity-default";

type SDKSystemInitMessage = Extract<
	SDKMessage,
	{ type: "system"; subtype: "init" }
>;

type ToolInput = Record<string, unknown>;

interface ParsedUsage {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	thinkingTokens: number;
}

function asRecord(value: unknown): Record<string, unknown> | null {
	if (value && typeof value === "object" && !Array.isArray(value)) {
		return value as Record<string, unknown>;
	}
	return null;
}

function safeStringify(value: unknown): string {
	try {
		return JSON.stringify(value, null, 2);
	} catch {
		return String(value);
	}
}

function normalizeError(error: unknown): string {
	if (error instanceof Error) return error.message;
	if (typeof error === "string") return error;
	return "Antigravity execution failed";
}

function toFiniteNumber(value: unknown): number {
	return typeof value === "number" && Number.isFinite(value) ? value : 0;
}

function parseUsage(usage?: AntigravityUsage): ParsedUsage {
	return {
		inputTokens: toFiniteNumber(usage?.input_tokens),
		outputTokens: toFiniteNumber(usage?.output_tokens),
		cacheReadTokens: toFiniteNumber(usage?.cache_read_tokens),
		thinkingTokens: toFiniteNumber(usage?.thinking_tokens),
	};
}

function createResultUsage(usage: ParsedUsage): SDKResultMessage["usage"] {
	return {
		input_tokens: usage.inputTokens,
		output_tokens: usage.outputTokens,
		cache_creation_input_tokens: 0,
		cache_read_input_tokens: usage.cacheReadTokens,
		cache_creation: {
			ephemeral_1h_input_tokens: 0,
			ephemeral_5m_input_tokens: 0,
		},
	} as SDKResultMessage["usage"];
}

export function normalizeAntigravityToolName(
	rawName: string | undefined,
	params?: Record<string, unknown>,
): string {
	const trimmed = rawName?.trim() || "";
	if (!trimmed) {
		return "AntigravityTool";
	}

	// Map `mcp_<server>_<tool>` (emitted by agy for MCP tools) into Cyrus's
	// canonical `mcp__<server>__<tool>` format so Linear activities stay uniform.
	if (trimmed.startsWith("mcp_") && !trimmed.startsWith("mcp__")) {
		const rest = trimmed.slice(4);
		const sepIdx = rest.indexOf("_");
		if (sepIdx > 0 && sepIdx < rest.length - 1) {
			return `mcp__${rest.slice(0, sepIdx)}__${rest.slice(sepIdx + 1)}`;
		}
	}

	const normalized = trimmed.toLowerCase();
	switch (normalized) {
		case "run_command":
			return "Bash";
		case "read_file":
			return "Read";
		case "edit_file":
		case "multi_replace_file_content":
		case "sed_file":
			return "Edit";
		case "write_file":
			return "Write";
		case "grep_search":
			return "Grep";
		case "find_by_name":
		case "list_dir":
			return "Glob";
		case "search_web":
			return "WebSearch";
		case "read_url_content":
			return "WebFetch";
		case "update_steps":
			return "TodoWrite";
		case "invoke_subagent":
		case "browser_subagent":
			return "Task";
		case "call_mcp_tool": {
			const server =
				typeof params?.ServerName === "string"
					? params.ServerName
					: typeof params?.server === "string"
						? params.server
						: undefined;
			const tool =
				typeof params?.ToolName === "string"
					? params.ToolName
					: typeof params?.tool === "string"
						? params.tool
						: undefined;
			if (server && tool) {
				return `mcp__${server}__${tool}`;
			}
			return "call_mcp_tool";
		}
		default:
			return trimmed;
	}
}

export function normalizeAntigravityToolInput(input: unknown): ToolInput {
	const record = asRecord(input);
	if (!record) return {};

	const normalized: ToolInput = { ...record };
	const filePath =
		record.Path ?? record.TargetFile ?? record.AbsolutePath ?? record.filePath;
	if (typeof filePath === "string" && !normalized.file_path) {
		normalized.file_path = filePath;
	}
	if (typeof record.CommandLine === "string" && !normalized.command) {
		normalized.command = record.CommandLine;
	}
	if (typeof record.toolSummary === "string" && !normalized.description) {
		normalized.description = record.toolSummary;
	}
	if (typeof record.Query === "string" && !normalized.pattern) {
		normalized.pattern = record.Query;
	}
	if (typeof record.Url === "string" && !normalized.url) {
		normalized.url = record.Url;
	}
	return normalized;
}

function outputToString(output: unknown, error: unknown): string {
	if (typeof error === "string" && error.trim()) return error;
	if (error !== undefined && error !== null) return safeStringify(error);
	if (typeof output === "string") return output;
	if (output !== undefined && output !== null) return safeStringify(output);
	return "Tool completed";
}

function createAssistantToolUseMessage(
	toolUseId: string,
	toolName: string,
	toolInput: ToolInput,
	modelName: string,
	messageId: string = crypto.randomUUID(),
): SDKAssistantMessage["message"] {
	return {
		id: messageId,
		type: "message",
		role: "assistant",
		content: [
			{ type: "tool_use", id: toolUseId, name: toolName, input: toolInput },
		] as unknown as SDKAssistantMessage["message"]["content"],
		model: modelName,
		stop_reason: null,
		stop_sequence: null,
		stop_details: null,
		usage: {
			input_tokens: 0,
			output_tokens: 0,
			cache_creation_input_tokens: 0,
			cache_read_input_tokens: 0,
			cache_creation: null,
		} as SDKAssistantMessage["message"]["usage"],
		container: null,
		context_management: null,
		diagnostics: null,
	};
}

function createAssistantTextMessage(
	text: string,
	modelName: string,
	messageId: string = crypto.randomUUID(),
): SDKAssistantMessage["message"] {
	return {
		id: messageId,
		type: "message",
		role: "assistant",
		content: [
			{ type: "text", text },
		] as unknown as SDKAssistantMessage["message"]["content"],
		model: modelName,
		stop_reason: null,
		stop_sequence: null,
		stop_details: null,
		usage: {
			input_tokens: 0,
			output_tokens: 0,
			cache_creation_input_tokens: 0,
			cache_read_input_tokens: 0,
			cache_creation: null,
		} as SDKAssistantMessage["message"]["usage"],
		container: null,
		context_management: null,
		diagnostics: null,
	};
}

function createUserToolResultMessage(
	toolUseId: string,
	result: string,
	isError: boolean,
): SDKUserMessage["message"] {
	return {
		role: "user",
		content: [
			{
				type: "tool_result",
				tool_use_id: toolUseId,
				content: result,
				is_error: isError,
			},
		] as unknown as SDKUserMessage["message"]["content"],
	};
}

export declare interface AntigravityRunner {
	on<K extends keyof AntigravityRunnerEvents>(
		event: K,
		listener: AntigravityRunnerEvents[K],
	): this;
	emit<K extends keyof AntigravityRunnerEvents>(
		event: K,
		...args: Parameters<AntigravityRunnerEvents[K]>
	): boolean;
}

export class AntigravityRunner extends EventEmitter implements IAgentRunner {
	readonly supportsStreamingInput = false;

	private readonly config: AntigravityRunnerConfig;
	private readonly formatter: IMessageFormatter;
	private sessionInfo: AntigravitySessionInfo | null = null;
	private messages: SDKMessage[] = [];
	private process: ChildProcessWithoutNullStreams | null = null;
	private mcpHandle: WorkspaceMcpSetupHandle | null = null;
	private hasInitMessage = false;
	private activeModelName = DEFAULT_ANTIGRAVITY_MODEL_DISPLAY;
	private emittedToolUseIds = new Set<string>();
	private emittedToolResultIds = new Set<string>();
	private responseStepBuffers = new Map<number, string>();
	private pendingResultMessage: SDKResultMessage | null = null;
	private resultErrorMessage: string | null = null;
	private lastAssistantText: string | null = null;
	private lastUsage: ParsedUsage = {
		inputTokens: 0,
		outputTokens: 0,
		cacheReadTokens: 0,
		thinkingTokens: 0,
	};
	private lastNumTurns = 1;
	private startTimestampMs = 0;
	private wasStopped = false;
	private hasFinalized = false;
	private stderr = "";
	private nonJsonStartupOutput: string[] = [];

	constructor(config: AntigravityRunnerConfig) {
		super();
		this.config = config;
		this.formatter = new AntigravityMessageFormatter();

		if (config.onMessage) this.on("message", config.onMessage);
		if (config.onError) this.on("error", config.onError);
		if (config.onComplete) this.on("complete", config.onComplete);
	}

	async start(prompt: string): Promise<AntigravitySessionInfo> {
		if (this.isRunning()) {
			throw new Error("Antigravity session already running");
		}

		this.resetSessionState();
		this.sessionInfo = {
			sessionId: this.config.resumeSessionId || null,
			startedAt: new Date(),
			isRunning: true,
		};

		const workingDirectory = this.config.workingDirectory || cwd();
		try {
			this.mcpHandle = setupWorkspaceMcpConfig(workingDirectory, this.config);
		} catch (error) {
			this.finalizeSession(error);
			return this.sessionInfo;
		}

		return new Promise<AntigravitySessionInfo>((resolve) => {
			let stdoutBuffer = "";
			let inactivityTimer: NodeJS.Timeout | undefined;
			let forceKillTimer: NodeJS.Timeout | undefined;
			const inactivityTimeoutMs = this.config.inactivityTimeoutMs;
			const args = this.buildArgs(workingDirectory);
			const inputPrompt = this.buildInputPrompt(prompt);
			const runtimeEnv = buildAntigravityRuntimeEnv(this.config);
			const binary =
				this.config.antigravityPath || process.env.AGY_BIN || "agy";

			const child = spawn(binary, args, {
				cwd: workingDirectory,
				env: runtimeEnv,
				stdio: ["pipe", "pipe", "pipe"],
			});
			this.process = child;

			const clearInactivityTimers = () => {
				if (inactivityTimer) clearTimeout(inactivityTimer);
				if (forceKillTimer) clearTimeout(forceKillTimer);
			};

			const refreshInactivityTimer = () => {
				if (!inactivityTimeoutMs || inactivityTimeoutMs <= 0) {
					return;
				}
				if (inactivityTimer) clearTimeout(inactivityTimer);
				inactivityTimer = setTimeout(() => {
					const timeoutDescription =
						inactivityTimeoutMs >= 60_000
							? `${Math.round(inactivityTimeoutMs / 60_000)} minutes`
							: `${inactivityTimeoutMs}ms`;
					const error = new Error(
						`Antigravity produced no output for ${timeoutDescription} and was terminated`,
					);
					this.finalizeSession(error);
					resolve(this.sessionInfo as AntigravitySessionInfo);
					child.kill("SIGTERM");
					forceKillTimer = setTimeout(() => {
						if (child.exitCode === null && child.signalCode === null) {
							child.kill("SIGKILL");
						}
					}, FORCE_KILL_DELAY_MS);
				}, inactivityTimeoutMs);
			};
			refreshInactivityTimer();

			child.stdout.on("data", (chunk: Buffer) => {
				refreshInactivityTimer();
				stdoutBuffer += chunk.toString("utf8");
				const lines = stdoutBuffer.split(/\r?\n/);
				stdoutBuffer = lines.pop() || "";
				for (const line of lines) {
					this.handleLine(line);
				}
			});

			child.stderr.on("data", (chunk: Buffer) => {
				refreshInactivityTimer();
				this.stderr += chunk.toString("utf8");
			});

			child.on("error", (error) => {
				clearInactivityTimers();
				this.finalizeSession(error);
				resolve(this.sessionInfo as AntigravitySessionInfo);
			});

			child.on("close", (code, signal) => {
				clearInactivityTimers();
				if (stdoutBuffer.trim()) {
					this.handleLine(stdoutBuffer);
				}

				let error: Error | undefined;
				if (this.wasStopped) {
					error = new Error("Antigravity session stopped");
				} else if (this.resultErrorMessage) {
					error = new Error(this.resultErrorMessage);
				} else if (typeof code === "number" && code !== 0) {
					const output =
						this.stderr.trim() || this.nonJsonStartupOutput.join("\n").trim();
					const suffix = output ? `: ${output}` : "";
					error = new Error(`Antigravity exited with code ${code}${suffix}`);
				} else if (signal) {
					error = new Error(`Antigravity exited with signal ${signal}`);
				}

				this.finalizeSession(error);
				resolve(this.sessionInfo as AntigravitySessionInfo);
			});

			const userEvent = JSON.stringify({
				event: "user",
				message: { content: inputPrompt },
			});
			child.stdin.end(`${userEvent}\n`);
		});
	}

	async startStreaming(
		initialPrompt?: string,
	): Promise<AntigravitySessionInfo> {
		return this.start(initialPrompt || "");
	}

	addStreamMessage(_content: string): void {
		throw new Error(
			"AntigravityRunner does not support streaming input messages",
		);
	}

	completeStream(): void {
		// No-op: AntigravityRunner uses one-turn execution with --conversation resume.
	}

	stop(): void {
		if (!this.sessionInfo?.isRunning) {
			return;
		}
		this.wasStopped = true;
		this.process?.kill("SIGTERM");
	}

	isRunning(): boolean {
		return this.sessionInfo?.isRunning ?? false;
	}

	getMessages(): SDKMessage[] {
		return [...this.messages];
	}

	getFormatter(): IMessageFormatter {
		return this.formatter;
	}

	private resetSessionState(): void {
		this.messages = [];
		this.process = null;
		this.mcpHandle = null;
		this.hasInitMessage = false;
		this.activeModelName =
			this.config.model || DEFAULT_ANTIGRAVITY_MODEL_DISPLAY;
		this.emittedToolUseIds = new Set();
		this.emittedToolResultIds = new Set();
		this.responseStepBuffers = new Map();
		this.pendingResultMessage = null;
		this.resultErrorMessage = null;
		this.lastAssistantText = null;
		this.lastUsage = {
			inputTokens: 0,
			outputTokens: 0,
			cacheReadTokens: 0,
			thinkingTokens: 0,
		};
		this.lastNumTurns = 1;
		this.startTimestampMs = Date.now();
		this.wasStopped = false;
		this.hasFinalized = false;
		this.stderr = "";
		this.nonJsonStartupOutput = [];
	}

	public buildArgs(workingDirectory: string): string[] {
		const mode = this.config.antigravityMode || "auto";
		const settings = buildAntigravitySettings(this.config);

		const args = [
			"--input-format",
			"stream-json",
			"--output-format",
			"stream-json",
			"--mode",
			mode,
			"--settings",
			JSON.stringify(settings),
		];

		if (this.config.isolatedServer !== false) {
			args.push("--no-server");
		}

		if (this.config.model && this.config.model !== "default") {
			args.push("--model", this.config.model);
		}

		if (this.config.antigravityEffort) {
			args.push("--effort", this.config.antigravityEffort);
		}

		if (this.config.resumeSessionId) {
			args.push("--conversation", this.config.resumeSessionId);
		}

		const extraDirs = new Set<string>();
		for (const dir of [
			...(this.config.additionalDirectories ?? []),
			...(this.config.antigravityAddDirs ?? []),
		]) {
			if (!dir || dir === workingDirectory) continue;
			if (existsSync(dir)) {
				extraDirs.add(dir);
			}
		}
		for (const dir of extraDirs) {
			args.push("--add-dir", dir);
		}

		return args;
	}

	private buildInputPrompt(prompt: string): string {
		// On resumed conversations, agy already holds the prior context and system
		// guidance; avoid duplicating the full system prompt on follow-up turns.
		if (this.config.resumeSessionId) {
			return prompt;
		}
		const systemPrompt = this.config.appendSystemPrompt?.trim();
		if (!systemPrompt) return prompt;
		return `${systemPrompt}\n\n---\n\n${prompt}`;
	}

	private handleLine(line: string): void {
		const trimmed = line.trim();
		if (!trimmed) return;

		try {
			this.handleEvent(JSON.parse(trimmed) as AntigravityStreamEvent);
		} catch (error) {
			if (!this.hasInitMessage) {
				this.nonJsonStartupOutput.push(trimmed);
				return;
			}
			this.emitError(
				new Error(
					`Failed to parse Antigravity JSON event: ${normalizeError(error)} (${trimmed})`,
				),
			);
		}
	}

	private handleEvent(event: AntigravityStreamEvent): void {
		this.emit("streamEvent", event);

		switch (event.event) {
			case "init":
				this.handleInitEvent(event as AntigravityInitEvent);
				break;
			case "step_update":
				this.handleStepUpdateEvent(event as AntigravityStepUpdateEvent);
				break;
			case "result":
				this.handleResultEvent(event as AntigravityResultEvent);
				break;
			default:
				break;
		}
	}

	private handleInitEvent(event: AntigravityInitEvent): void {
		const sessionId =
			event.conversation_id || this.sessionInfo?.sessionId || "pending";
		if (this.sessionInfo && sessionId !== "pending") {
			this.sessionInfo.sessionId = sessionId;
		}
		if (event.init?.model) {
			this.activeModelName = event.init.model;
		}
		this.emitSystemInitMessage(sessionId, event.init);
	}

	private handleStepUpdateEvent(event: AntigravityStepUpdateEvent): void {
		const update = event.step_update;
		if (!update) return;

		const conversationId = update.conversation_id || event.conversation_id;
		if (conversationId && this.sessionInfo && !this.sessionInfo.sessionId) {
			this.sessionInfo.sessionId = conversationId;
			this.emitSystemInitMessage(conversationId);
		}

		const stepIndex =
			typeof update.step_index === "number" ? update.step_index : -1;
		const state = (update.state || "").toUpperCase();
		const stepType = (update.step_type || "").toLowerCase();

		if (stepType === "tool") {
			this.handleToolStep(stepIndex, state, update);
			return;
		}

		if (stepType === "agent_response") {
			if (
				typeof update.text_delta === "string" &&
				update.text_delta.length > 0
			) {
				const prior = this.responseStepBuffers.get(stepIndex) || "";
				this.responseStepBuffers.set(stepIndex, prior + update.text_delta);
			}
			if (state === "DONE") {
				const fullText = (this.responseStepBuffers.get(stepIndex) || "").trim();
				this.responseStepBuffers.delete(stepIndex);
				if (fullText) {
					this.emitAssistantText(fullText);
				}
			}
		}
	}

	private handleToolStep(
		stepIndex: number,
		state: string,
		update: NonNullable<AntigravityStepUpdateEvent["step_update"]>,
	): void {
		const toolUseId =
			stepIndex >= 0
				? `agy-tool-${stepIndex}`
				: `agy-tool-${crypto.randomUUID()}`;
		const rawName = update.tool_name || update.tool_info?.name;
		const rawParams = update.tool_info?.parameters;
		const toolName = normalizeAntigravityToolName(rawName, rawParams);
		const toolInput = normalizeAntigravityToolInput(rawParams);

		if (!this.emittedToolUseIds.has(toolUseId)) {
			this.emittedToolUseIds.add(toolUseId);
			const message: SDKAssistantMessage = {
				type: "assistant",
				message: createAssistantToolUseMessage(
					toolUseId,
					toolName,
					toolInput,
					this.activeModelName,
				),
				parent_tool_use_id: null,
				uuid: crypto.randomUUID(),
				session_id: this.sessionInfo?.sessionId || "pending",
			};
			this.pushMessage(message);
		}

		const isError =
			state === "ERROR" ||
			state === "FAILED" ||
			update.tool_info?.error !== undefined ||
			(typeof update.tool_info?.status === "string" &&
				["error", "failed", "denied"].includes(
					update.tool_info.status.toLowerCase(),
				));

		if (
			(state === "DONE" || state === "ERROR" || state === "FAILED") &&
			!this.emittedToolResultIds.has(toolUseId)
		) {
			this.emittedToolResultIds.add(toolUseId);
			const resultText = outputToString(
				update.tool_info?.output,
				update.tool_info?.error,
			);
			const message: SDKUserMessage = {
				type: "user",
				message: createUserToolResultMessage(toolUseId, resultText, isError),
				parent_tool_use_id: null,
				uuid: crypto.randomUUID(),
				session_id: this.sessionInfo?.sessionId || "pending",
			};
			this.pushMessage(message);
		}
	}

	private handleResultEvent(event: AntigravityResultEvent): void {
		const res = event.result;
		if (!res) return;

		const conversationId = res.conversation_id || event.conversation_id;
		if (conversationId && this.sessionInfo) {
			this.sessionInfo.sessionId = conversationId;
		}
		if (!this.hasInitMessage && conversationId) {
			this.emitSystemInitMessage(conversationId);
		}

		// Flush any buffered assistant text not yet emitted.
		for (const [idx, buffered] of this.responseStepBuffers.entries()) {
			const trimmed = buffered.trim();
			if (trimmed) {
				this.emitAssistantText(trimmed);
			}
			this.responseStepBuffers.delete(idx);
		}

		this.lastUsage = parseUsage(res.usage);
		this.lastNumTurns = toFiniteNumber(res.num_turns) || 1;
		const status = (res.status || "").toUpperCase();

		if (status === "SUCCESS") {
			const finalResponse =
				(typeof res.response === "string" && res.response.trim()) ||
				this.lastAssistantText ||
				"Antigravity session completed successfully";
			if (!this.lastAssistantText && finalResponse) {
				this.emitAssistantText(finalResponse);
			}
			this.pendingResultMessage = this.createSuccessResultMessage(
				finalResponse,
				res.finished_reason || null,
				res.duration_seconds,
			);
		} else {
			const errMsg =
				res.error?.trim() ||
				`Antigravity finished with status ${res.status || "ERROR"}`;
			this.resultErrorMessage = errMsg;
			this.pendingResultMessage = this.createErrorResultMessage(errMsg);
		}
	}

	private emitAssistantText(text: string): void {
		const trimmed = text.trim();
		if (!trimmed) return;
		this.lastAssistantText = trimmed;
		const message: SDKAssistantMessage = {
			type: "assistant",
			message: createAssistantTextMessage(trimmed, this.activeModelName),
			parent_tool_use_id: null,
			uuid: crypto.randomUUID(),
			session_id: this.sessionInfo?.sessionId || "pending",
		};
		this.pushMessage(message);
	}

	private emitSystemInitMessage(
		sessionId: string,
		init?: AntigravityInitEvent["init"],
	): void {
		if (this.hasInitMessage) return;
		this.hasInitMessage = true;

		const message: SDKSystemInitMessage = {
			type: "system",
			subtype: "init",
			agents: undefined,
			apiKeySource: "user",
			claude_code_version: "antigravity-cli",
			cwd: init?.cwd || this.config.workingDirectory || cwd(),
			tools: init?.tools || this.config.allowedTools || [],
			mcp_servers: (this.mcpHandle?.serverNames ?? []).map((name) => ({
				name,
				status: "connected",
			})),
			model: init?.model || this.activeModelName,
			permissionMode:
				init?.permission_mode === "always-proceed"
					? "bypassPermissions"
					: this.config.antigravityMode === "plan"
						? "plan"
						: "default",
			slash_commands: [],
			output_style: "default",
			skills: [],
			plugins: [],
			uuid: crypto.randomUUID(),
			session_id: sessionId,
		};
		this.pushMessage(message);
	}

	private createSuccessResultMessage(
		result: string,
		stopReason: string | null = null,
		durationSeconds?: number,
	): SDKResultMessage {
		const durationMs =
			typeof durationSeconds === "number" && Number.isFinite(durationSeconds)
				? Math.round(durationSeconds * 1000)
				: Math.max(Date.now() - this.startTimestampMs, 0);
		return {
			type: "result",
			subtype: "success",
			duration_ms: durationMs,
			duration_api_ms: 0,
			is_error: false,
			num_turns: this.lastNumTurns,
			result,
			stop_reason: stopReason,
			total_cost_usd: 0,
			usage: createResultUsage(this.lastUsage),
			modelUsage: {},
			permission_denials: [],
			uuid: crypto.randomUUID(),
			session_id: this.sessionInfo?.sessionId || "pending",
		};
	}

	private createErrorResultMessage(errorMessage: string): SDKResultMessage {
		return {
			type: "result",
			subtype: "error_during_execution",
			duration_ms: Math.max(Date.now() - this.startTimestampMs, 0),
			duration_api_ms: 0,
			is_error: true,
			num_turns: this.lastNumTurns,
			stop_reason: null,
			errors: [errorMessage],
			total_cost_usd: 0,
			usage: createResultUsage(this.lastUsage),
			modelUsage: {},
			permission_denials: [],
			uuid: crypto.randomUUID(),
			session_id: this.sessionInfo?.sessionId || "pending",
		};
	}

	private finalizeSession(error?: unknown): void {
		if (this.hasFinalized) return;
		this.hasFinalized = true;

		// Always clean up temporary workspace MCP config and git exclude marker.
		this.mcpHandle?.cleanup();
		this.mcpHandle = null;

		if (this.sessionInfo) {
			this.sessionInfo.isRunning = false;
		}
		this.process = null;

		if (error) {
			const normalized =
				error instanceof Error ? error : new Error(normalizeError(error));
			const errorResult = this.pendingResultMessage?.is_error
				? this.pendingResultMessage
				: this.createErrorResultMessage(normalized.message);
			this.pushMessage(errorResult);
			this.emitError(normalized);
			this.emit("complete", [...this.messages]);
			return;
		}

		const finalResult =
			this.pendingResultMessage ||
			this.createSuccessResultMessage(
				this.lastAssistantText || "Antigravity session completed successfully",
			);
		this.pushMessage(finalResult);
		this.emit("complete", [...this.messages]);
	}

	private pushMessage(message: SDKMessage): void {
		this.messages.push(message);
		this.emit("message", message);
	}

	private emitError(error: Error): void {
		this.emit("error", error);
	}
}
