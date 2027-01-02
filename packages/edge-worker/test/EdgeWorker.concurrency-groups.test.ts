import { beforeEach, describe, expect, it, vi } from "vitest";
import { EdgeWorker } from "../src/EdgeWorker.js";
import type { SessionSemaphore } from "../src/RunnerConcurrency.js";
import {
	cleanPostTurnArtifacts,
	killWorktreeProcesses,
} from "../src/WorktreeCleanupService.js";

vi.mock("../src/WorktreeCleanupService.js", () => ({
	cleanPostTurnArtifacts: vi.fn(async () => ({
		removedDirs: [],
		removedDerivedData: [],
	})),
	killWorktreeProcesses: vi.fn(async () => 0),
	reapStaleWorktreesAndLogs: vi.fn(),
}));

const mobileRepo = {
	id: "habbit",
	name: "habbit",
	repositoryPath: "/repos/habbit",
	concurrencyGroup: "mobile",
};
const otherMobileRepo = {
	id: "mobile-apps",
	name: "mobile-apps",
	repositoryPath: "/repos/mobile-apps",
	concurrencyGroup: "mobile",
	postTurnBuildDirs: [],
};
const webRepo = {
	id: "web",
	name: "web",
	repositoryPath: "/repos/web",
	concurrencyGroup: "web",
};

function makeWorker(config: Record<string, unknown>, sessions: any[] = []) {
	const worker = Object.assign(Object.create(EdgeWorker.prototype), {
		config: { repositories: [], ...config },
		logger: { info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() },
		groupSlots: new Map<string, SessionSemaphore>(),
		repositories: new Map(
			[mobileRepo, otherMobileRepo, webRepo].map((repo) => [repo.id, repo]),
		),
		agentSessionManager: { getAllSessions: vi.fn(() => sessions) },
	});
	worker.syncConcurrencyGroups(config.concurrencyGroups);
	return worker;
}

describe("EdgeWorker concurrency groups", () => {
	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("resolves one slot per configured group in sorted order", () => {
		const worker = makeWorker({ concurrencyGroups: { web: 2, mobile: 1 } });

		const slots = worker.resolveGroupSlots([
			webRepo,
			mobileRepo,
			otherMobileRepo,
		]);

		expect(slots).toEqual([
			worker.groupSlots.get("mobile"),
			worker.groupSlots.get("web"),
		]);
		expect(slots.map((slot: SessionSemaphore) => slot.currentLimit)).toEqual([
			1, 2,
		]);
	});

	it("ignores groups without a configured limit", () => {
		const worker = makeWorker({ concurrencyGroups: { mobile: 1 } });

		expect(worker.resolveGroupSlots([webRepo])).toEqual([]);
		expect(worker.logger.warn).toHaveBeenCalledOnce();
	});

	it("updates limits on reload and uncaps removed groups", () => {
		const worker = makeWorker({ concurrencyGroups: { mobile: 1, web: 3 } });
		const mobile = worker.groupSlots.get("mobile");

		worker.syncConcurrencyGroups({ mobile: 2 });

		expect(worker.groupSlots.get("mobile")).toBe(mobile);
		expect(mobile.currentLimit).toBe(2);
		expect(worker.groupSlots.get("web").currentLimit).toBe(
			Number.POSITIVE_INFINITY,
		);
	});
});

describe("EdgeWorker post-turn cleanup", () => {
	const workspacePath = "/cyrus/worktrees/LIN-7";

	beforeEach(() => {
		vi.clearAllMocks();
	});

	it("kills leftovers and removes build dirs, repo list overriding the global one", async () => {
		const worker = makeWorker({
			worktreeCleanup: { postTurnBuildDirs: ["node_modules"] },
		});

		await worker.runPostTurnCleanup({
			sessionId: "s1",
			repositories: [mobileRepo, otherMobileRepo],
			workspacePath,
		});

		expect(killWorktreeProcesses).toHaveBeenCalledWith(
			workspacePath,
			worker.logger,
		);
		expect(cleanPostTurnArtifacts).toHaveBeenCalledWith(
			workspacePath,
			["node_modules"],
			expect.objectContaining({ logger: worker.logger }),
		);
	});

	it("skips build dir deletion when the repository disables it", async () => {
		const worker = makeWorker({
			worktreeCleanup: { postTurnBuildDirs: ["node_modules"] },
		});

		await worker.runPostTurnCleanup({
			sessionId: "s1",
			repositories: [otherMobileRepo],
			workspacePath,
		});

		expect(killWorktreeProcesses).toHaveBeenCalledOnce();
		expect(cleanPostTurnArtifacts).not.toHaveBeenCalled();
	});

	it("leaves the worktree alone while another session is running in it", async () => {
		const worker = makeWorker(
			{ worktreeCleanup: { postTurnBuildDirs: ["node_modules"] } },
			[
				{
					id: "s2",
					workspace: { path: workspacePath },
					agentRunner: { isRunning: () => true },
				},
			],
		);

		await worker.runPostTurnCleanup({
			sessionId: "s1",
			repositories: [mobileRepo],
			workspacePath,
		});

		expect(killWorktreeProcesses).not.toHaveBeenCalled();
		expect(cleanPostTurnArtifacts).not.toHaveBeenCalled();
	});

	it("never touches a repository checkout used as the workspace", async () => {
		const worker = makeWorker({
			worktreeCleanup: { postTurnBuildDirs: ["node_modules"] },
		});

		await worker.runPostTurnCleanup({
			sessionId: "s1",
			repositories: [mobileRepo],
			workspacePath: mobileRepo.repositoryPath,
		});

		expect(killWorktreeProcesses).not.toHaveBeenCalled();
		expect(cleanPostTurnArtifacts).not.toHaveBeenCalled();
	});

	it("does nothing when orphan killing is disabled and no dirs are configured", async () => {
		const worker = makeWorker({
			worktreeCleanup: { killOrphanProcesses: false },
		});

		await worker.runPostTurnCleanup({
			sessionId: "s1",
			repositories: [mobileRepo],
			workspacePath,
		});

		expect(killWorktreeProcesses).not.toHaveBeenCalled();
		expect(cleanPostTurnArtifacts).not.toHaveBeenCalled();
	});
});
