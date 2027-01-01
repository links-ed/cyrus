import { execFileSync } from "node:child_process";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import {
	AntigravityMessageFormatter,
	AntigravityRunner,
	buildAntigravitySettings,
	normalizeAntigravityToolName,
	SimpleAntigravityRunner,
	setupWorkspaceMcpConfig,
	translateDisallowedToolsToDenyRules,
} from "../src/index.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const fixturePath = resolve(__dirname, "fixtures/agy-tool-and-mcp.jsonl");

const tempDirs: string[] = [];

function makeTempDir(prefix = "agy-runner-test-"): string {
	const dir = mkdtempSync(join(tmpdir(), prefix));
	tempDirs.push(dir);
	return dir;
}

function createFakeAgyBinary(
	dir: string,
	scriptBody: string,
): { binPath: string; capturePath: string } {
	const binPath = join(dir, "fake-agy.mjs");
	const capturePath = join(dir, "captured.json");
	const script = `#!/usr/bin/env node
import { readFileSync, writeFileSync, existsSync } from "node:fs";
const capturePath = ${JSON.stringify(capturePath)};
const stdin = readFileSync(0, "utf8");
const mcpExists = existsSync(process.cwd() + "/.agents/mcp_config.json");
const mcpContent = mcpExists ? readFileSync(process.cwd() + "/.agents/mcp_config.json", "utf8") : null;
writeFileSync(capturePath, JSON.stringify({ args: process.argv.slice(2), stdin, mcpExists, mcpContent, envToken: process.env.CLAUDE_CODE_OAUTH_TOKEN || null }, null, 2));
${scriptBody}
`;
	writeFileSync(binPath, script, "utf8");
	chmodSync(binPath, 0o755);
	return { binPath, capturePath };
}

afterEach(() => {
	while (tempDirs.length > 0) {
		const dir = tempDirs.pop();
		if (dir && existsSync(dir)) {
			rmSync(dir, { recursive: true, force: true });
		}
	}
});

describe("AntigravityRunner", () => {
	it("replays real agy stream-json transcript into init, tool_use, tool_result, assistant text, and result messages", async () => {
		const workDir = makeTempDir();
		const extraDir = makeTempDir("agy-extra-");
		execFileSync("git", ["init", "-q"], { cwd: workDir });

		const { binPath, capturePath } = createFakeAgyBinary(
			workDir,
			`process.stdout.write(readFileSync(${JSON.stringify(fixturePath)}, "utf8"));`,
		);

		const runner = new AntigravityRunner({
			antigravityPath: binPath,
			workingDirectory: workDir,
			cyrusHome: workDir,
			model: "gemini-4-neon-high",
			antigravityEffort: "high",
			antigravityAddDirs: [extraDir],
			appendSystemPrompt: "System instructions for Cyrus",
			disallowedTools: ["Bash(composio:*)", "AskUserQuestion"],
			mcpConfig: {
				linear: {
					type: "http",
					url: "https://mcp.linear.app/mcp",
					headers: { Authorization: "Bearer lin_test" },
				},
			},
			env: { CLAUDE_CODE_OAUTH_TOKEN: "test-oauth-token" },
		});

		const sessionInfo = await runner.start("Check sample.txt");

		expect(sessionInfo.sessionId).toBe("080c32a1-b740-4fed-a8cb-bab46c4046d6");
		expect(sessionInfo.isRunning).toBe(false);

		const messages = runner.getMessages();
		expect(messages[0]?.type).toBe("system");
		const initMsg = messages[0] as any;
		expect(initMsg.subtype).toBe("init");
		expect(initMsg.model).toBe("gemini-4-neon-high");
		expect(initMsg.mcp_servers).toEqual([
			{ name: "linear", status: "connected" },
		]);

		// Tool use + tool result for Read and MCP tool
		const assistantTools = messages
			.filter((m) => m.type === "assistant")
			.flatMap((m: any) => m.message.content)
			.filter((b: any) => b.type === "tool_use");
		expect(assistantTools.map((t: any) => t.name)).toEqual([
			"Read",
			"mcp__cyrus-test__cyrus_ping",
		]);
		expect(assistantTools[0].input.file_path).toBe("/tmp/worktree/sample.txt");

		const toolResults = messages
			.filter((m) => m.type === "user")
			.flatMap((m: any) => m.message.content)
			.filter((b: any) => b.type === "tool_result");
		expect(toolResults).toHaveLength(2);
		expect(toolResults[0].content).toBe("1 lines, 12 bytes");
		expect(toolResults[1].content).toBe("PONG_FROM_MCP");

		// Aggregated assistant text from chunked text_delta
		const assistantTexts = messages
			.filter((m) => m.type === "assistant")
			.flatMap((m: any) => m.message.content)
			.filter((b: any) => b.type === "text")
			.map((b: any) => b.text);
		expect(assistantTexts).toEqual(["hello-world"]);

		// Final result message
		const resultMsg = messages[messages.length - 1] as any;
		expect(resultMsg.type).toBe("result");
		expect(resultMsg.subtype).toBe("success");
		expect(resultMsg.is_error).toBe(false);
		expect(resultMsg.result).toBe("hello-world");
		expect(resultMsg.usage.input_tokens).toBe(18602);
		expect(resultMsg.usage.cache_read_input_tokens).toBe(13969);

		// Verify CLI args, stdin envelope, MCP injection during run, and cleanup after run
		const captured = JSON.parse(readFileSync(capturePath, "utf8"));
		expect(captured.args).toContain("--no-server");
		expect(captured.args).toContain("--model");
		expect(captured.args).toContain("gemini-4-neon-high");
		expect(captured.args).toContain("--effort");
		expect(captured.args).toContain("high");
		expect(captured.args).toContain("--add-dir");
		expect(captured.args).toContain(extraDir);
		expect(captured.envToken).toBe("test-oauth-token");

		const stdinObj = JSON.parse(captured.stdin.trim());
		expect(stdinObj.event).toBe("user");
		expect(stdinObj.message.content).toContain("System instructions for Cyrus");
		expect(stdinObj.message.content).toContain("Check sample.txt");

		// Workspace MCP config existed while agy ran, and was cleaned up afterward
		expect(captured.mcpExists).toBe(true);
		const writtenMcp = JSON.parse(captured.mcpContent);
		expect(writtenMcp.mcpServers.linear.serverUrl).toBe(
			"https://mcp.linear.app/mcp",
		);
		expect(existsSync(join(workDir, ".agents/mcp_config.json"))).toBe(false);
	});

	it("resumes an existing conversation via --conversation without duplicating system prompt", async () => {
		const workDir = makeTempDir();
		const { binPath, capturePath } = createFakeAgyBinary(
			workDir,
			`process.stdout.write(JSON.stringify({event:"result",result:{conversation_id:"conv-prev-1",status:"SUCCESS",response:"Resumed OK",num_turns:2}}) + "\\n");`,
		);

		const runner = new AntigravityRunner({
			antigravityPath: binPath,
			workingDirectory: workDir,
			cyrusHome: workDir,
			resumeSessionId: "conv-prev-1",
			appendSystemPrompt: "SHOULD NOT BE REPEATED",
		});

		const info = await runner.start("Follow-up answer");
		expect(info.sessionId).toBe("conv-prev-1");

		const captured = JSON.parse(readFileSync(capturePath, "utf8"));
		expect(captured.args).toContain("--conversation");
		expect(captured.args).toContain("conv-prev-1");
		const stdinObj = JSON.parse(captured.stdin.trim());
		expect(stdinObj.message.content).toBe("Follow-up answer");
	});

	it("emits an error result and cleans up MCP config when agy reports status ERROR", async () => {
		const workDir = makeTempDir();
		const { binPath } = createFakeAgyBinary(
			workDir,
			`process.stdout.write(JSON.stringify({event:"result",result:{conversation_id:"conv-err",status:"ERROR",response:"",error:"authentication required"}}) + "\\n"); process.exit(1);`,
		);

		const errors: Error[] = [];
		const runner = new AntigravityRunner({
			antigravityPath: binPath,
			workingDirectory: workDir,
			cyrusHome: workDir,
			mcpConfig: {
				linear: { type: "http", url: "https://mcp.linear.app/mcp" },
			},
			onError: (err) => {
				errors.push(err);
			},
		});

		await runner.start("Do work");

		expect(errors).toHaveLength(1);
		expect(errors[0]?.message).toContain("authentication required");
		const lastMsg = runner.getMessages().at(-1) as any;
		expect(lastMsg.type).toBe("result");
		expect(lastMsg.is_error).toBe(true);
		expect(existsSync(join(workDir, ".agents/mcp_config.json"))).toBe(false);
	});

	it("preserves and restores a pre-existing workspace .agents/mcp_config.json", () => {
		const workDir = makeTempDir();
		mkdirSync(join(workDir, ".agents"), { recursive: true });
		const priorPath = join(workDir, ".agents/mcp_config.json");
		const priorContent = JSON.stringify({
			mcpServers: { existing: { serverUrl: "https://example.com/mcp" } },
		});
		writeFileSync(priorPath, priorContent, "utf8");

		const handle = setupWorkspaceMcpConfig(workDir, {
			mcpConfig: {
				linear: { type: "http", url: "https://mcp.linear.app/mcp" },
			},
		});
		expect(handle).not.toBeNull();
		const merged = JSON.parse(readFileSync(priorPath, "utf8"));
		expect(Object.keys(merged.mcpServers).sort()).toEqual([
			"existing",
			"linear",
		]);

		handle?.cleanup();
		expect(readFileSync(priorPath, "utf8")).toBe(priorContent);
	});

	it("translates Cyrus disallowedTools into Antigravity permissions.deny rules", () => {
		const deny = translateDisallowedToolsToDenyRules([
			"Bash(composio:*)",
			"AskUserQuestion",
			"WebFetch",
		]);
		expect(deny).toEqual([
			"run_command(composio *)",
			"ask_question",
			"read_url_content",
		]);

		const settings = buildAntigravitySettings({
			disallowedTools: ["Bash(composio:*)"],
		});
		expect(settings.toolPermission).toBe("always-proceed");
		expect((settings.permissions as any).deny).toEqual([
			"run_command(composio *)",
		]);
	});

	it("normalizes Antigravity tool names and formats parameters for Linear timeline", () => {
		expect(normalizeAntigravityToolName("run_command")).toBe("Bash");
		expect(normalizeAntigravityToolName("edit_file")).toBe("Edit");
		expect(normalizeAntigravityToolName("mcp_linear_save_issue")).toBe(
			"mcp__linear__save_issue",
		);

		const formatter = new AntigravityMessageFormatter();
		expect(
			formatter.formatToolParameter("Bash", { CommandLine: "pnpm test" }),
		).toBe("pnpm test");
		expect(
			formatter.formatTodoWriteParameter(
				JSON.stringify({
					steps: [
						{ title: "Build", status: "done" },
						{ title: "Test", status: "in_progress" },
					],
				}),
			),
		).toBe("- [x] Build\n- [ ] Test (in progress)");
	});

	it("SimpleAntigravityRunner extracts valid classification response", async () => {
		const workDir = makeTempDir();
		const { binPath } = createFakeAgyBinary(
			workDir,
			`process.stdout.write(JSON.stringify({event:"result",result:{conversation_id:"conv-simple",status:"SUCCESS",response:"yes\\n",num_turns:1}}) + "\\n");`,
		);

		const simple = new SimpleAntigravityRunner<"yes" | "no">({
			validResponses: ["yes", "no"] as const,
			cyrusHome: workDir,
			workingDirectory: workDir,
			antigravityPath: binPath,
		} as any);

		const res = await simple.query("Is this valid?");
		expect(res.response).toBe("yes");
	});
});
