import { execFileSync, spawn } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readdirSync,
	realpathSync,
	rmSync,
	utimesSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	argsReferencePath,
	cleanPostTurnArtifacts,
	findWorktreeProcessPids,
	killWorktreeProcesses,
	parsePsOutput,
	realStatusChanges,
	reapStaleWorktreesAndLogs,
} from "../src/WorktreeCleanupService.js";

const logger: any = {
	debug: vi.fn(),
	info: vi.fn(),
	warn: vi.fn(),
	error: vi.fn(),
	withContext: vi.fn().mockReturnThis(),
};

function git(cwd: string, ...args: string[]): string {
	return execFileSync(
		"git",
		[
			"-c",
			"user.name=Test",
			"-c",
			"user.email=test@example.com",
			"-c",
			"commit.gpgsign=false",
			"-c",
			"init.defaultBranch=main",
			...args,
		],
		{ cwd, stdio: "pipe" },
	).toString();
}

function write(path: string, content = "x"): void {
	mkdirSync(dirname(path), { recursive: true });
	writeFileSync(path, content);
}

const DAY_MS = 24 * 60 * 60 * 1000;

function makeOld(path: string, ageDays: number): void {
	const time = new Date(Date.now() - ageDays * DAY_MS);
	utimesSync(path, time, time);
}

let base: string;

beforeEach(() => {
	vi.clearAllMocks();
	base = realpathSync(mkdtempSync(join(tmpdir(), "cyrus-cleanup-test-")));
});

afterEach(() => {
	rmSync(base, { recursive: true, force: true });
});

describe("cleanPostTurnArtifacts", () => {
	function makeRepo(): string {
		const repo = join(base, "worktrees", "LIN-1");
		mkdirSync(repo, { recursive: true });
		git(repo, "init", "-q");
		write(join(repo, ".gitignore"), "node_modules\nbuild/\nDerivedData/\n");
		write(join(repo, "src", "index.ts"), "export {};");
		write(join(repo, "tracked", "build", "keep.txt"));
		git(repo, "add", ".gitignore", "src");
		git(repo, "add", "-f", "tracked/build/keep.txt");
		git(repo, "commit", "-qm", "init");

		write(join(repo, "node_modules", "pkg", "index.js"));
		write(join(repo, "android", "app", "build", "out.apk"));
		write(join(repo, "ios", "DerivedData", "Build", "x.o"));
		write(join(repo, "cache", "data.bin"));
		return repo;
	}

	it("removes git-ignored build dirs and keeps tracked or non-ignored ones", async () => {
		const repo = makeRepo();

		const result = await cleanPostTurnArtifacts(
			repo,
			["node_modules", "android/app/build", "DerivedData", "build", "cache"],
			{ cleanXcodeDerivedData: false, logger },
		);

		expect(result.removedDirs.sort()).toEqual([
			"android/app/build",
			"ios/DerivedData",
			"node_modules",
		]);
		expect(existsSync(join(repo, "node_modules"))).toBe(false);
		expect(existsSync(join(repo, "android", "app", "build"))).toBe(false);
		expect(existsSync(join(repo, "ios", "DerivedData"))).toBe(false);
		// Ignored by pattern but holds a tracked file → kept.
		expect(existsSync(join(repo, "tracked", "build", "keep.txt"))).toBe(true);
		// Matches a pattern but is not git-ignored → kept.
		expect(existsSync(join(repo, "cache", "data.bin"))).toBe(true);
		expect(existsSync(join(repo, "src", "index.ts"))).toBe(true);
		expect(existsSync(join(repo, ".git"))).toBe(true);
	});

	it("rejects patterns that escape the worktree or target .git", async () => {
		const repo = makeRepo();
		write(join(base, "worktrees", "outside", "x"));

		const result = await cleanPostTurnArtifacts(
			repo,
			["../outside", "/etc", ".git", "./"],
			{ cleanXcodeDerivedData: false, logger },
		);

		expect(result.removedDirs).toEqual([]);
		expect(existsSync(join(base, "worktrees", "outside", "x"))).toBe(true);
		expect(existsSync(join(repo, ".git"))).toBe(true);
	});

	it("does nothing outside a git repository", async () => {
		const plain = join(base, "plain");
		write(join(plain, "node_modules", "x"));

		const result = await cleanPostTurnArtifacts(plain, ["node_modules"], {
			cleanXcodeDerivedData: false,
			logger,
		});

		expect(result.removedDirs).toEqual([]);
		expect(existsSync(join(plain, "node_modules", "x"))).toBe(true);
	});

	it("cleans sub-worktrees of a multi-repo workspace", async () => {
		const workspace = join(base, "worktrees", "LIN-2");
		const repo = join(workspace, "web");
		mkdirSync(repo, { recursive: true });
		git(repo, "init", "-q");
		write(join(repo, ".gitignore"), "node_modules\n");
		git(repo, "add", ".gitignore");
		git(repo, "commit", "-qm", "init");
		write(join(repo, "node_modules", "x"));

		const result = await cleanPostTurnArtifacts(workspace, ["node_modules"], {
			cleanXcodeDerivedData: false,
			logger,
		});

		expect(result.removedDirs).toEqual(["web/node_modules"]);
	});
});

describe("orphan process matching", () => {
	const path = "/home/u/.cyrus/worktrees/LIN-51";

	it("matches the worktree path only at a path boundary", () => {
		expect(argsReferencePath(`node ${path}/server.js`, path)).toBe(true);
		expect(argsReferencePath(`vite --root ${path}`, path)).toBe(true);
		expect(argsReferencePath(`gradle --project-dir=${path}`, path)).toBe(true);
		expect(argsReferencePath(`node "${path}/x"`, path)).toBe(true);
		expect(argsReferencePath(`node ${path}1/server.js`, path)).toBe(false);
		expect(argsReferencePath(`node ${path}-old/server.js`, path)).toBe(false);
		expect(argsReferencePath(`node /private${path}/x`, path)).toBe(false);
	});

	it("parses ps output and never targets itself, its ancestors or init", () => {
		const entries = parsePsOutput(
			[
				"    1     0 /sbin/launchd",
				"  100     1 /bin/zsh -c cd /home/u/.cyrus/worktrees/LIN-51",
				"  200   100 node cyrus /home/u/.cyrus/worktrees/LIN-51",
				"  300   200 node /home/u/.cyrus/worktrees/LIN-51/dev-server.js",
				"  400     1 node /home/u/.cyrus/worktrees/LIN-511/dev-server.js",
				"  500     1 gradle daemon /home/u/.cyrus/worktrees/LIN-51",
				"  600     1 /Applications/Visual Studio Code.app/Contents/MacOS/Electron /home/u/.cyrus/worktrees/LIN-51",
				"  601     1 /Applications/Antigravity.app/Contents/MacOS/Antigravity /home/u/.cyrus/worktrees/LIN-51",
			].join("\n"),
		);

		expect(findWorktreeProcessPids(entries, [path], 200)).toEqual([300, 500]);
	});

	it.skipIf(process.platform === "win32")(
		"kills processes referencing the worktree and spares look-alike paths",
		async () => {
			const worktree = join(base, "worktrees", "LIN-51");
			const lookAlike = join(base, "worktrees", "LIN-511");
			mkdirSync(worktree, { recursive: true });
			mkdirSync(lookAlike, { recursive: true });
			const keepAlive = "setInterval(() => {}, 1000)";
			const target = spawn(process.execPath, ["-e", keepAlive, worktree], {
				stdio: "ignore",
			});
			const bystander = spawn(process.execPath, ["-e", keepAlive, lookAlike], {
				stdio: "ignore",
			});
			const exited = new Promise((resolve) => target.once("exit", resolve));
			try {
				await new Promise((resolve) => setTimeout(resolve, 200));

				const killed = await killWorktreeProcesses(worktree, logger);

				expect(killed).toBe(1);
				await exited;
				expect(bystander.exitCode).toBeNull();
				expect(bystander.signalCode).toBeNull();
			} finally {
				target.kill("SIGKILL");
				bystander.kill("SIGKILL");
			}
		},
	);
});

describe("realStatusChanges", () => {
	it("ignores untracked files Cyrus itself writes into worktrees", () => {
		expect(
			realStatusChanges(
				[
					"?? .claude/settings.local.json",
					"?? .agents/mcp_config.json",
					" M src/index.ts",
					"?? notes.md",
				].join("\n"),
			),
		).toEqual([" M src/index.ts", "?? notes.md"]);
	});
});

describe("reapStaleWorktreesAndLogs", () => {
	it("prunes old issue log folders but keeps top-level logs, active and recent folders", async () => {
		const cyrusHome = join(base, "cyrus");
		const logs = join(cyrusHome, "logs");
		for (const name of ["OLD-1", "ACTIVE-1", "NEW-1"]) {
			write(join(logs, name, "session.jsonl"));
		}
		write(join(logs, "cyrus.log"));
		for (const path of [
			join(logs, "OLD-1", "session.jsonl"),
			join(logs, "OLD-1"),
			join(logs, "ACTIVE-1", "session.jsonl"),
			join(logs, "ACTIVE-1"),
			join(logs, "cyrus.log"),
		]) {
			makeOld(path, 30);
		}

		const result = await reapStaleWorktreesAndLogs({
			cyrusHome,
			activeWorkspacePaths: new Set(),
			activeIssueIdentifiers: new Set(["ACTIVE-1"]),
			logRetentionDays: 14,
			gitService: { deleteWorktree: vi.fn() },
			logger,
		});

		expect(result).toEqual({ removedLogs: 1, removedWorktrees: 0 });
		expect(readdirSync(logs).sort()).toEqual([
			"ACTIVE-1",
			"NEW-1",
			"cyrus.log",
		]);
	});

	it("removes only clean, pushed, idle worktrees", async () => {
		const cyrusHome = join(base, "cyrus");
		const worktrees = join(cyrusHome, "worktrees");
		const origin = join(base, "origin.git");
		const repo = join(base, "repo");
		mkdirSync(origin, { recursive: true });
		git(origin, "init", "-q", "--bare");
		git(base, "clone", "-q", origin, repo);
		write(join(repo, "README.md"), "hello");
		git(repo, "add", "README.md");
		git(repo, "commit", "-qm", "init");
		git(repo, "push", "-q", "origin", "HEAD:main");
		git(repo, "fetch", "-q", "origin");

		const addWorktree = (name: string) => {
			const path = join(worktrees, name);
			git(repo, "worktree", "add", "-q", "-b", name, path, "origin/main");
			return path;
		};
		const clean = addWorktree("CLEAN-1");
		write(join(clean, ".claude", "settings.local.json"));
		write(join(clean, ".agents", "mcp_config.json"));
		const dirty = addWorktree("DIRTY-1");
		write(join(dirty, "README.md"), "edited");
		const unpushed = addWorktree("UNPUSHED-1");
		write(join(unpushed, "feature.ts"), "export {};");
		git(unpushed, "add", "feature.ts");
		git(unpushed, "commit", "-qm", "local only");
		const active = addWorktree("ACTIVE-1");
		const recent = addWorktree("RECENT-1");

		for (const path of [clean, dirty, unpushed, active]) {
			makeOld(path, 30);
			makeOld(join(path, ".git"), 30);
			const gitDir = join(repo, ".git", "worktrees", path.split("/").pop()!);
			for (const file of ["index", "HEAD", join("logs", "HEAD")]) {
				if (existsSync(join(gitDir, file))) makeOld(join(gitDir, file), 30);
			}
		}

		const deleteWorktree = vi.fn(async (name: string) => {
			rmSync(join(worktrees, name), { recursive: true, force: true });
		});
		const result = await reapStaleWorktreesAndLogs({
			cyrusHome,
			activeWorkspacePaths: new Set([active]),
			activeIssueIdentifiers: new Set(),
			staleWorktreeDays: 7,
			gitService: { deleteWorktree },
			logger,
		});

		expect(result).toEqual({ removedLogs: 0, removedWorktrees: 1 });
		expect(deleteWorktree).toHaveBeenCalledExactlyOnceWith("CLEAN-1");
		expect(existsSync(dirty)).toBe(true);
		expect(existsSync(unpushed)).toBe(true);
		expect(existsSync(active)).toBe(true);
		expect(existsSync(recent)).toBe(true);
	});

	it("does nothing when no retention is configured", async () => {
		const cyrusHome = join(base, "cyrus");
		write(join(cyrusHome, "logs", "OLD-1", "x"));
		makeOld(join(cyrusHome, "logs", "OLD-1"), 365);

		const result = await reapStaleWorktreesAndLogs({
			cyrusHome,
			activeWorkspacePaths: new Set(),
			activeIssueIdentifiers: new Set(),
			gitService: { deleteWorktree: vi.fn() },
			logger,
		});

		expect(result).toEqual({ removedLogs: 0, removedWorktrees: 0 });
		expect(existsSync(join(cyrusHome, "logs", "OLD-1"))).toBe(true);
	});
});
