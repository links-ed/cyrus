import type { AgentRunnerConfig, SDKMessage } from "cyrus-core";

export type AntigravityMode = "auto" | "accept-edits" | "plan";

export interface AntigravityRunnerConfig extends AgentRunnerConfig {
	/** Path to the `agy` CLI executable (defaults to `AGY_BIN` or `"agy"`). */
	antigravityPath?: string;
	/** Reasoning effort level passed to `agy --effort` (e.g., low, medium, high, xhigh, max). */
	antigravityEffort?: string;
	/** Extra workspace directories passed via `--add-dir` (e.g. shared rules/skills workspace). */
	antigravityAddDirs?: string[];
	/** Execution mode passed to `agy --mode` (defaults to `"auto"`). */
	antigravityMode?: AntigravityMode;
	/** Run `agy` with `--no-server` for isolated per-session workspace MCP config (defaults to true). */
	isolatedServer?: boolean;
	/** Optional inactivity timeout in milliseconds before terminating a stalled process. */
	inactivityTimeoutMs?: number;
	/** Extra environment variables for the child process. */
	env?: Record<string, string>;
}

export interface AntigravitySessionInfo {
	sessionId: string | null;
	startedAt: Date;
	isRunning: boolean;
}

export interface AntigravityUsage {
	input_tokens?: number;
	output_tokens?: number;
	thinking_tokens?: number;
	cache_read_tokens?: number;
	total_tokens?: number;
}

export interface AntigravityInitPayload {
	model?: string;
	agent?: string;
	cwd?: string;
	tools?: string[];
	permission_mode?: string;
}

export interface AntigravityToolInfo {
	name?: string;
	parameters?: Record<string, unknown>;
	output?: unknown;
	error?: unknown;
	status?: string;
}

export interface AntigravitySubagentInfo {
	role?: string;
	type_name?: string;
	conversation_id?: string;
	status?: string;
}

export interface AntigravityStepUpdatePayload {
	conversation_id?: string;
	step_index?: number;
	state?: string;
	step_type?: string;
	tool_name?: string;
	text_delta?: string;
	duration_seconds?: number;
	usage?: AntigravityUsage;
	tool_info?: AntigravityToolInfo;
	subagent_info?: AntigravitySubagentInfo;
}

export interface AntigravityResultPayload {
	conversation_id?: string;
	status?: string;
	response?: string;
	error?: string;
	finished_reason?: string;
	duration_seconds?: number;
	num_turns?: number;
	usage?: AntigravityUsage;
}

export interface AntigravityInitEvent {
	event: "init";
	conversation_id?: string;
	init?: AntigravityInitPayload;
}

export interface AntigravityStepUpdateEvent {
	event: "step_update";
	conversation_id?: string;
	step_update?: AntigravityStepUpdatePayload;
}

export interface AntigravityResultEvent {
	event: "result";
	conversation_id?: string;
	result?: AntigravityResultPayload;
}

export interface AntigravityUnknownEvent {
	event: string;
	conversation_id?: string;
	[key: string]: unknown;
}

export type AntigravityStreamEvent =
	| AntigravityInitEvent
	| AntigravityStepUpdateEvent
	| AntigravityResultEvent
	| AntigravityUnknownEvent;

export interface AntigravityRunnerEvents {
	message: (message: SDKMessage) => void;
	error: (error: Error) => void;
	complete: (messages: SDKMessage[]) => void;
	streamEvent: (event: AntigravityStreamEvent) => void;
}
