import type { IMessageFormatter } from "cyrus-core";

type ToolInput = Record<string, unknown>;

function asObject(input: unknown): ToolInput | null {
	if (input && typeof input === "object" && !Array.isArray(input)) {
		return input as ToolInput;
	}
	return null;
}

function safeStringify(input: unknown): string {
	try {
		return JSON.stringify(input);
	} catch {
		return String(input);
	}
}

function truncateResult(result: string, maxLength = 4000): string {
	if (result.length <= maxLength) {
		return result;
	}
	return `${result.slice(0, maxLength)}\n\n[truncated]`;
}

function getString(input: ToolInput, keys: string[]): string | null {
	for (const key of keys) {
		const value = input[key];
		if (typeof value === "string" && value.length > 0) {
			return value;
		}
	}
	return null;
}

export class AntigravityMessageFormatter implements IMessageFormatter {
	formatTodoWriteParameter(jsonContent: string): string {
		try {
			const parsed = JSON.parse(jsonContent);
			const items = Array.isArray(parsed?.todos)
				? parsed.todos
				: Array.isArray(parsed?.steps)
					? parsed.steps
					: null;
			if (!items) {
				return jsonContent;
			}

			return items
				.map((item: Record<string, unknown>) => {
					const status =
						typeof item.status === "string"
							? item.status.toLowerCase()
							: "pending";
					const content =
						typeof item.content === "string"
							? item.content
							: typeof item.title === "string"
								? item.title
								: typeof item.description === "string"
									? item.description
									: "";
					const marker =
						status === "completed" || status === "done" ? "[x]" : "[ ]";
					const suffix =
						status === "in_progress"
							? " (in progress)"
							: status === "pending"
								? " (pending)"
								: "";
					return `- ${marker} ${content}${suffix}`.trim();
				})
				.join("\n");
		} catch {
			return jsonContent;
		}
	}

	formatTaskParameter(toolName: string, toolInput: unknown): string {
		if (typeof toolInput === "string") {
			return toolInput;
		}

		const input = asObject(toolInput);
		if (!input) {
			return safeStringify(toolInput);
		}

		if (toolName === "TaskList") {
			return "List all tasks";
		}

		const taskId = getString(input, ["taskId", "id"]) || "";
		const subject =
			getString(input, ["subject", "description", "title", "Role", "Prompt"]) ||
			"";
		const status = getString(input, ["status"]) || "";

		if (toolName === "TaskCreate") {
			return subject || "Create task";
		}
		if (toolName === "TaskUpdate") {
			return [taskId ? `Task #${taskId}` : "Task", status, subject]
				.filter(Boolean)
				.join(" ");
		}
		if (toolName === "TaskGet" && taskId) {
			return subject ? `Task #${taskId}: ${subject}` : `Task #${taskId}`;
		}

		return safeStringify(toolInput);
	}

	formatToolParameter(toolName: string, toolInput: unknown): string {
		if (typeof toolInput === "string") {
			if (
				toolName.toLowerCase() === "todowrite" ||
				toolName.toLowerCase() === "update_steps"
			) {
				return this.formatTodoWriteParameter(toolInput);
			}
			return toolInput;
		}

		const input = asObject(toolInput);
		if (!input) {
			return safeStringify(toolInput);
		}

		if (
			toolName.toLowerCase() === "todowrite" ||
			toolName.toLowerCase() === "update_steps"
		) {
			return this.formatTodoWriteParameter(safeStringify(toolInput));
		}

		const command = getString(input, ["command", "CommandLine", "cmd"]);
		if (command) {
			return command;
		}

		const filePath = getString(input, [
			"file_path",
			"filePath",
			"Path",
			"TargetFile",
			"AbsolutePath",
			"path",
			"SearchPath",
			"DirectoryPath",
		]);
		if (filePath) {
			return filePath;
		}

		const url = getString(input, ["url", "Url"]);
		if (url) {
			return url;
		}

		const pattern = getString(input, ["pattern", "Query", "query", "Pattern"]);
		if (pattern) {
			return pattern;
		}

		const role = getString(input, ["Role", "TypeName", "Description"]);
		if (role) {
			return role;
		}

		return safeStringify(toolInput);
	}

	formatToolActionName(
		toolName: string,
		toolInput: unknown,
		_isError: boolean,
	): string {
		const input = asObject(toolInput);
		const description = input
			? getString(input, ["description", "toolSummary", "title", "Role"])
			: null;
		return description ? `${toolName} (${description})` : toolName;
	}

	formatToolResult(
		_toolName: string,
		_toolInput: unknown,
		result: string,
		isError: boolean,
	): string {
		const normalized = truncateResult(result || "No output");
		if (isError) {
			return `\`\`\`\n${normalized}\n\`\`\``;
		}
		return normalized;
	}
}
