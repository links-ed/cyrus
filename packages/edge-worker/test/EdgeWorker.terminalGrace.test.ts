import { describe, expect, it, vi } from "vitest";
import { EdgeWorker } from "../src/EdgeWorker.js";
import { GlobalSessionRegistry } from "../src/GlobalSessionRegistry.js";

/**
 * When an agent marks its own issue Done, Linear reports the terminal state
 * while the agent is still finishing its final response.
 * `worktreeCleanup.terminalGracePeriodMs` lets such sessions finish instead
 * of being force-stopped with a "Session stopped" notice.
 */
function makeWorker(terminalGracePeriodMs?: number) {
	let running = true;
	const runner = {
		isRunning: vi.fn(() => running),
		stop: vi.fn(() => {
			running = false;
		}),
	};
	const session = {
		id: "session-1",
		status: "active",
		issueContext: { issueId: "issue-1", issueIdentifier: "LIN-1" },
		workspace: { path: "/tmp/worktrees/LIN-1", isGitWorktree: true },
		agentRunner: runner,
	};
	const repository = { id: "repo-1", name: "Repo" };
	const registry = new GlobalSessionRegistry();
	const agentSessionManager = {
		getSessionsByIssueId: vi.fn(() => [session]),
		requestSessionStop: vi.fn(),
		createResponseActivity: vi.fn(async () => {}),
		removeSession: vi.fn(),
	};
	const deleteWorktree = vi.fn(async () => {});
	const worker = Object.assign(Object.create(EdgeWorker.prototype), {
		config: {
			repositories: [],
			...(terminalGracePeriodMs === undefined
				? {}
				: { worktreeCleanup: { terminalGracePeriodMs } }),
		},
		logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
		agentSessionManager,
		globalSessionRegistry: registry,
		sessionRepositories: new Map([["session-1", "repo-1"]]),
		repositories: new Map([["repo-1", repository]]),
		gitService: { deleteWorktree },
	});
	const handle = () =>
		worker.handleIssueStateChangeMessage({
			workItemId: "issue-1",
			workItemIdentifier: "LIN-1",
		});
	const finishNaturally = () => {
		running = false;
		registry.emit("sessionCompleted", session.id, session);
	};
	return {
		handle,
		finishNaturally,
		runner,
		agentSessionManager,
		deleteWorktree,
		repository,
		registry,
	};
}

describe("EdgeWorker terminal state grace period", () => {
	it("stops running sessions immediately without a grace period", async () => {
		const f = makeWorker();

		await f.handle();

		expect(f.agentSessionManager.requestSessionStop).toHaveBeenCalledWith(
			"session-1",
		);
		expect(f.runner.stop).toHaveBeenCalledOnce();
		expect(f.agentSessionManager.createResponseActivity).toHaveBeenCalledWith(
			"session-1",
			"Session stopped — LIN-1 was marked as Done or Canceled.",
		);
		expect(f.agentSessionManager.removeSession).toHaveBeenCalledWith(
			"session-1",
		);
		expect(f.deleteWorktree).toHaveBeenCalledWith(
			"LIN-1",
			expect.objectContaining({ repositories: [f.repository] }),
		);
	});

	it("lets a session that finishes within the grace period end naturally", async () => {
		const f = makeWorker(5_000);

		const handled = f.handle();
		setTimeout(f.finishNaturally, 20);
		const startedAt = Date.now();
		await handled;

		expect(Date.now() - startedAt).toBeLessThan(2_000);
		expect(f.runner.stop).not.toHaveBeenCalled();
		expect(f.agentSessionManager.requestSessionStop).not.toHaveBeenCalled();
		expect(f.agentSessionManager.createResponseActivity).not.toHaveBeenCalled();
		expect(f.agentSessionManager.removeSession).toHaveBeenCalledWith(
			"session-1",
		);
		expect(f.deleteWorktree).toHaveBeenCalledOnce();
		expect(f.registry.listenerCount("sessionCompleted")).toBe(0);
	});

	it("force-stops a session still running when the grace period expires", async () => {
		const f = makeWorker(100);

		await f.handle();

		expect(f.agentSessionManager.requestSessionStop).toHaveBeenCalledWith(
			"session-1",
		);
		expect(f.runner.stop).toHaveBeenCalledOnce();
		expect(f.agentSessionManager.createResponseActivity).toHaveBeenCalledWith(
			"session-1",
			"Session stopped — LIN-1 was marked as Done or Canceled.",
		);
		expect(f.deleteWorktree).toHaveBeenCalledOnce();
		expect(f.registry.listenerCount("sessionCompleted")).toBe(0);
	});

	it("does not wait when no session is running", async () => {
		const f = makeWorker(60_000);
		f.runner.isRunning.mockReturnValue(false);

		await f.handle();

		expect(f.runner.stop).not.toHaveBeenCalled();
		expect(f.agentSessionManager.createResponseActivity).not.toHaveBeenCalled();
		expect(f.deleteWorktree).toHaveBeenCalledOnce();
	});
});
