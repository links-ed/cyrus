/**
 * Zero-token housekeeping for issue worktrees.
 *
 * - Kills leftover processes (dev servers, watchers, simulators' helpers)
 *   whose command line references a worktree once no session needs it.
 * - Deletes git-ignored heavy build directories inside a worktree after a
 *   turn, plus matching Xcode DerivedData folders on macOS.
 * - Prunes old issue log folders and stale, fully pushed idle worktrees.
 *
 * Every destructive step is fail-safe: when a check errors or is unsure, the
 * file or process is kept.
 */

import { execFile } from "node:child_process";
import {
	type Dirent,
	existsSync,
	lstatSync,
	readdirSync,
	readFileSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { homedir } from "node:os";
import { dirname, isAbsolute, join, relative, resolve, sep } from "node:path";
import type { ILogger } from "cyrus-core";

const DAY_MS = 24 * 60 * 60 * 1000;
const KILL_GRACE_MS = 1000;
const MAX_WALK_DEPTH = 5;
const COMMAND_TIMEOUT_MS = 15_000;

/** Untracked files Cyrus itself drops into worktrees; they are not user edits. */
const IGNORED_UNTRACKED_PATHS = [".claude/", ".agents/mcp_config.json"];

interface CommandResult {
	code: number;
	stdout: string;
}

/** Run a command without a shell. Never rejects: failures map to a non-zero code. */
function runCommand(
	file: string,
	args: readonly string[],
	cwd?: string,
): Promise<CommandResult> {
	return new Promise((resolvePromise) => {
		try {
			execFile(
				file,
				args,
				{ cwd, timeout: COMMAND_TIMEOUT_MS, maxBuffer: 16 * 1024 * 1024 },
				(error, stdout) => {
					// A numeric code is the exit status; spawn errors and timeouts are not.
					const exitCode: unknown = error?.code;
					const code =
						error === null ? 0 : typeof exitCode === "number" ? exitCode : -1;
					resolvePromise({ code, stdout: String(stdout ?? "") });
				},
			);
		} catch {
			resolvePromise({ code: -1, stdout: "" });
		}
	});
}

function git(cwd: string, args: readonly string[]): Promise<CommandResult> {
	return runCommand("git", ["-C", cwd, ...args]);
}

/** Absolute path without trailing separators, plus its realpath when different. */
function pathVariants(path: string): string[] {
	const normalized = resolve(path).replace(/\/+$/, "") || "/";
	const variants = [normalized];
	try {
		const real = realpathSync(normalized);
		if (real !== normalized) variants.push(real);
	} catch {
		// Path no longer exists — match the literal path only.
	}
	return variants;
}

function isInside(candidate: string, root: string): boolean {
	return candidate === root || candidate.startsWith(`${root}/`);
}

// ============================================================================
// Orphan processes
// ============================================================================

export interface ProcessEntry {
	pid: number;
	ppid: number;
	args: string;
}

/** Parse `ps -axo pid=,ppid=,args=` output. */
export function parsePsOutput(output: string): ProcessEntry[] {
	const entries: ProcessEntry[] = [];
	for (const line of output.split("\n")) {
		const match = /^\s*(\d+)\s+(\d+)\s+(.*)$/.exec(line);
		if (!match) continue;
		entries.push({
			pid: Number(match[1]),
			ppid: Number(match[2]),
			args: match[3] ?? "",
		});
	}
	return entries;
}

/**
 * Whether a command line references `path` as a whole path component, so
 * `/worktrees/LIN-51` matches `/worktrees/LIN-51/src` but never
 * `/worktrees/LIN-511`.
 */
export function argsReferencePath(args: string, path: string): boolean {
	let index = args.indexOf(path);
	while (index !== -1) {
		const before = index === 0 ? "" : (args[index - 1] ?? "");
		const after = args[index + path.length] ?? "";
		const startsComponent = before === "" || /[\s"'=:]/.test(before);
		const endsComponent =
			after === "" || after === "/" || /[\s"':]/.test(after);
		if (startsComponent && endsComponent) return true;
		index = args.indexOf(path, index + 1);
	}
	return false;
}

/** Desktop GUI applications/IDEs that must never be killed if a human opened a worktree file there. */
const PROTECTED_DESKTOP_APP_PATTERN =
	/\/(?:Applications|System\/Applications)\/(?:Antigravity|Visual Studio Code|Code|Cursor|Xcode|Claude|Terminal|iTerm|Finder|WebStorm|GoLand|Android Studio)\.app\//;

/**
 * PIDs whose command line references one of `paths`, excluding `selfPid`,
 * its ancestor chain (Cyrus never kills itself or whoever launched it),
 * interactive desktop IDEs/terminals, and init.
 */
export function findWorktreeProcessPids(
	entries: readonly ProcessEntry[],
	paths: readonly string[],
	selfPid: number,
): number[] {
	const byPid = new Map(entries.map((entry) => [entry.pid, entry]));
	const protectedPids = new Set<number>([selfPid]);
	let current = byPid.get(selfPid);
	while (current && current.ppid > 0 && !protectedPids.has(current.ppid)) {
		protectedPids.add(current.ppid);
		current = byPid.get(current.ppid);
	}
	return entries
		.filter(
			(entry) =>
				entry.pid > 1 &&
				!protectedPids.has(entry.pid) &&
				!PROTECTED_DESKTOP_APP_PATTERN.test(entry.args) &&
				paths.some((path) => argsReferencePath(entry.args, path)),
		)
		.map((entry) => entry.pid);
}

function isAlive(pid: number): boolean {
	try {
		process.kill(pid, 0);
		return true;
	} catch {
		return false;
	}
}

function sendSignal(pid: number, signal: NodeJS.Signals): boolean {
	try {
		process.kill(pid, signal);
		return true;
	} catch {
		return false;
	}
}

/**
 * Terminate leftover processes whose command line references the worktree.
 * SIGTERM first, SIGKILL for survivors. Unix only; a no-op on Windows.
 * Never throws. Returns the number of processes signalled.
 */
export async function killWorktreeProcesses(
	workspacePath: string,
	logger: ILogger,
): Promise<number> {
	if (process.platform !== "darwin" && process.platform !== "linux") return 0;
	try {
		const ps = await runCommand("ps", ["-axo", "pid=,ppid=,args="]);
		if (ps.code !== 0) return 0;
		const pids = findWorktreeProcessPids(
			parsePsOutput(ps.stdout),
			pathVariants(workspacePath),
			process.pid,
		);
		const signalled = pids.filter((pid) => sendSignal(pid, "SIGTERM"));
		if (signalled.length === 0) return 0;

		logger.info(
			`Sent SIGTERM to ${signalled.length} leftover process(es) in ${workspacePath}: ${signalled.join(", ")}`,
		);
		await new Promise((resolvePromise) =>
			setTimeout(resolvePromise, KILL_GRACE_MS),
		);
		const survivors = signalled.filter(
			(pid) => isAlive(pid) && sendSignal(pid, "SIGKILL"),
		);
		if (survivors.length > 0) {
			logger.info(
				`Sent SIGKILL to ${survivors.length} process(es) that ignored SIGTERM: ${survivors.join(", ")}`,
			);
		}
		return signalled.length;
	} catch (error) {
		logger.warn(
			`Failed to kill leftover processes in ${workspacePath}: ${(error as Error).message}`,
		);
		return 0;
	}
}

// ============================================================================
// Post-turn build artifacts
// ============================================================================

export interface PostTurnCleanupOptions {
	cleanXcodeDerivedData?: boolean;
	logger: ILogger;
	/** Override of ~/Library/Developer/Xcode/DerivedData (tests). */
	derivedDataRoot?: string;
}

export interface PostTurnCleanupResult {
	removedDirs: string[];
	removedDerivedData: string[];
}

/** Normalize user patterns; drop anything absolute, escaping, or touching .git. */
function normalizePatterns(patterns: readonly string[]): string[] {
	const normalized = new Set<string>();
	for (const raw of patterns) {
		const pattern = raw
			.trim()
			.replace(/\\/g, "/")
			.replace(/^(\.\/)+/, "")
			.replace(/\/+$/, "");
		if (!pattern || isAbsolute(pattern)) continue;
		const segments = pattern.split("/");
		if (
			segments.some((s) => s === "" || s === "." || s === ".." || s === ".git")
		)
			continue;
		normalized.add(pattern);
	}
	return [...normalized];
}

export function matchesBuildDirPattern(
	relativePath: string,
	name: string,
	patterns: readonly string[],
): boolean {
	return patterns.some((pattern) =>
		pattern.includes("/")
			? relativePath === pattern || relativePath.endsWith(`/${pattern}`)
			: name === pattern,
	);
}

/** Directories under `root` matching a pattern; matched dirs are not descended into. */
function findMatchingDirs(root: string, patterns: readonly string[]): string[] {
	const matches: string[] = [];
	const walk = (dir: string, depth: number) => {
		let entries: Dirent[];
		try {
			entries = readdirSync(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			// Dirent.isDirectory() is false for symlinks, so links are never followed.
			if (!entry.isDirectory() || entry.name === ".git") continue;
			const absolute = join(dir, entry.name);
			const rel = relative(root, absolute).split(sep).join("/");
			if (matchesBuildDirPattern(rel, entry.name, patterns)) {
				matches.push(absolute);
				continue;
			}
			// An unmatched node_modules is huge and never hosts build dirs worth finding.
			if (depth < MAX_WALK_DEPTH && entry.name !== "node_modules") {
				walk(absolute, depth + 1);
			}
		}
	};
	walk(root, 1);
	return matches;
}

async function isGitWorkspace(root: string): Promise<boolean> {
	const inside = await git(root, ["rev-parse", "--is-inside-work-tree"]);
	if (inside.code === 0 && inside.stdout.trim() === "true") return true;
	// Multi-repo workspaces: a plain folder whose children are worktrees.
	try {
		return readdirSync(root, { withFileTypes: true }).some(
			(entry) =>
				entry.isDirectory() && existsSync(join(root, entry.name, ".git")),
		);
	} catch {
		return false;
	}
}

/** Only git-ignored, fully untracked real directories strictly inside root. */
async function isSafeToDelete(root: string, dir: string): Promise<boolean> {
	try {
		if (lstatSync(dir).isSymbolicLink()) return false;
		if (!realpathSync(dir).startsWith(`${root}${sep}`)) return false;
	} catch {
		return false;
	}
	const cwd = dirname(dir);
	const ignored = await git(cwd, ["check-ignore", "-q", "--", dir]);
	if (ignored.code !== 0) return false;
	const tracked = await git(cwd, ["ls-files", "-z", "--", dir]);
	return tracked.code === 0 && tracked.stdout.length === 0;
}

/**
 * Delete git-ignored build directories matching `patterns` inside the
 * worktree, then (macOS) DerivedData folders built from it. Never removes
 * tracked content, `.git`, or anything outside the worktree. Never throws.
 */
export async function cleanPostTurnArtifacts(
	workspacePath: string,
	patterns: readonly string[],
	options: PostTurnCleanupOptions,
): Promise<PostTurnCleanupResult> {
	const result: PostTurnCleanupResult = {
		removedDirs: [],
		removedDerivedData: [],
	};
	const { logger } = options;
	try {
		if (!existsSync(workspacePath) || !statSync(workspacePath).isDirectory()) {
			return result;
		}
		const root = realpathSync(workspacePath);
		const normalized = normalizePatterns(patterns);

		if (normalized.length > 0 && (await isGitWorkspace(root))) {
			for (const dir of findMatchingDirs(root, normalized)) {
				if (!(await isSafeToDelete(root, dir))) continue;
				try {
					rmSync(dir, { recursive: true, force: true });
					result.removedDirs.push(relative(root, dir).split(sep).join("/"));
				} catch (error) {
					logger.warn(
						`Failed to remove build directory ${dir}: ${(error as Error).message}`,
					);
				}
			}
		}

		if (
			options.cleanXcodeDerivedData !== false &&
			process.platform === "darwin"
		) {
			result.removedDerivedData = await cleanXcodeDerivedData(
				workspacePath,
				logger,
				options.derivedDataRoot,
			);
		}

		if (result.removedDirs.length > 0 || result.removedDerivedData.length > 0) {
			logger.info(
				`Post-turn cleanup in ${workspacePath}: removed ${result.removedDirs.length} build dir(s)` +
					` and ${result.removedDerivedData.length} DerivedData folder(s)`,
			);
		}
	} catch (error) {
		logger.warn(
			`Post-turn cleanup failed in ${workspacePath}: ${(error as Error).message}`,
		);
	}
	return result;
}

// ============================================================================
// Xcode DerivedData
// ============================================================================

function defaultDerivedDataRoot(): string {
	return join(homedir(), "Library", "Developer", "Xcode", "DerivedData");
}

async function isXcodeBuilding(): Promise<boolean> {
	for (const name of ["xcodebuild", "swift-frontend"]) {
		const result = await runCommand("pgrep", ["-x", name]);
		// 1 = no match; anything else unexpected counts as "busy" (fail-safe).
		if (result.code !== 1) return true;
	}
	return false;
}

function unescapeXml(value: string): string {
	return value
		.replace(/&lt;/g, "<")
		.replace(/&gt;/g, ">")
		.replace(/&quot;/g, '"')
		.replace(/&apos;/g, "'")
		.replace(/&amp;/g, "&");
}

async function readWorkspacePath(plistPath: string): Promise<string | null> {
	let content: Buffer;
	try {
		content = readFileSync(plistPath);
	} catch {
		return null;
	}
	if (content.subarray(0, 6).toString() === "bplist") {
		const result = await runCommand("/usr/libexec/PlistBuddy", [
			"-c",
			"Print :WorkspacePath",
			plistPath,
		]);
		return result.code === 0 ? result.stdout.trim() || null : null;
	}
	const match = /<key>WorkspacePath<\/key>\s*<string>([^<]*)<\/string>/.exec(
		content.toString("utf8"),
	);
	return match?.[1] ? unescapeXml(match[1]) : null;
}

/**
 * Delete DerivedData subfolders whose `WorkspacePath` lies inside the
 * worktree. Skipped entirely while an Xcode build is running. Never throws.
 */
export async function cleanXcodeDerivedData(
	workspacePath: string,
	logger: ILogger,
	derivedDataRoot = defaultDerivedDataRoot(),
): Promise<string[]> {
	const removed: string[] = [];
	try {
		if (!existsSync(derivedDataRoot)) return removed;
		if (await isXcodeBuilding()) {
			logger.debug("Skipping DerivedData cleanup: an Xcode build is running");
			return removed;
		}
		const targets = pathVariants(workspacePath);
		for (const entry of readdirSync(derivedDataRoot, { withFileTypes: true })) {
			if (!entry.isDirectory()) continue;
			const folder = join(derivedDataRoot, entry.name);
			const recorded = await readWorkspacePath(join(folder, "info.plist"));
			if (!recorded) continue;
			const recordedPath = resolve(recorded);
			if (!targets.some((target) => isInside(recordedPath, target))) continue;
			try {
				rmSync(folder, { recursive: true, force: true });
				removed.push(folder);
			} catch (error) {
				logger.warn(
					`Failed to remove DerivedData ${folder}: ${(error as Error).message}`,
				);
			}
		}
	} catch (error) {
		logger.warn(`DerivedData cleanup failed: ${(error as Error).message}`);
	}
	return removed;
}

// ============================================================================
// Stale worktrees and logs
// ============================================================================

/** Minimal GitService surface the reaper needs. */
export interface WorktreeDeleter {
	deleteWorktree(issueIdentifier: string): Promise<void>;
}

export interface ReapOptions {
	cyrusHome: string;
	activeWorkspacePaths: ReadonlySet<string>;
	activeIssueIdentifiers: ReadonlySet<string>;
	logRetentionDays?: number;
	staleWorktreeDays?: number;
	gitService: WorktreeDeleter;
	logger: ILogger;
	/** Clock override for tests. */
	now?: number;
}

export interface ReapResult {
	removedLogs: number;
	removedWorktrees: number;
}

function mtimeOf(path: string): number {
	try {
		return statSync(path).mtimeMs;
	} catch {
		return 0;
	}
}

function listDirs(path: string): string[] {
	try {
		return readdirSync(path, { withFileTypes: true })
			.filter((entry) => entry.isDirectory())
			.map((entry) => entry.name);
	} catch {
		return [];
	}
}

/** Newest mtime among a log folder and its direct children. */
function logActivity(dir: string): number {
	let newest = mtimeOf(dir);
	try {
		for (const name of readdirSync(dir)) {
			newest = Math.max(newest, mtimeOf(join(dir, name)));
		}
	} catch {
		// Unreadable → folder mtime only.
	}
	return newest;
}

/** Git worktrees making up a workspace: the folder itself, or its children. */
function worktreesIn(workspace: string): string[] {
	if (existsSync(join(workspace, ".git"))) return [workspace];
	return listDirs(workspace)
		.map((name) => join(workspace, name))
		.filter((child) => existsSync(join(child, ".git")));
}

/** Resolve a worktree's private git dir from its `.git` file (or folder). */
function gitDirOf(worktree: string): string | null {
	const dotGit = join(worktree, ".git");
	try {
		if (statSync(dotGit).isDirectory()) return dotGit;
		const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, "utf8"));
		if (!match?.[1]) return null;
		return resolve(worktree, match[1].trim());
	} catch {
		return null;
	}
}

function worktreeActivity(workspace: string, worktrees: readonly string[]) {
	let newest = mtimeOf(workspace);
	for (const worktree of worktrees) {
		newest = Math.max(newest, mtimeOf(join(worktree, ".git")));
		const gitDir = gitDirOf(worktree);
		if (!gitDir) continue;
		for (const file of ["index", "HEAD", join("logs", "HEAD")]) {
			newest = Math.max(newest, mtimeOf(join(gitDir, file)));
		}
	}
	return newest;
}

/** `git status --porcelain` lines that represent real user edits. */
export function realStatusChanges(porcelain: string): string[] {
	return porcelain
		.split("\n")
		.filter((line) => line.trim().length > 0)
		.filter((line) => {
			if (!line.startsWith("?? ")) return true;
			const path = line.slice(3).replace(/^"|"$/g, "");
			return !IGNORED_UNTRACKED_PATHS.some((ignored) =>
				ignored.endsWith("/") ? path.startsWith(ignored) : path === ignored,
			);
		});
}

/** True only when the worktree is provably clean and fully pushed. */
async function isWorktreeDisposable(worktree: string): Promise<boolean> {
	const status = await git(worktree, [
		"status",
		"--porcelain",
		"--untracked-files=all",
	]);
	if (status.code !== 0 || realStatusChanges(status.stdout).length > 0) {
		return false;
	}

	const upstream = await git(worktree, [
		"rev-parse",
		"--abbrev-ref",
		"--symbolic-full-name",
		"@{u}",
	]);
	if (upstream.code === 0) {
		const ahead = await git(worktree, ["rev-list", "--count", "@{u}..HEAD"]);
		return ahead.code === 0 && ahead.stdout.trim() === "0";
	}
	// No upstream: HEAD must already be on some remote branch (pushed or merged).
	const remotes = await git(worktree, ["branch", "-r", "--contains", "HEAD"]);
	return remotes.code === 0 && remotes.stdout.trim().length > 0;
}

/**
 * Remove issue log folders older than `logRetentionDays` and idle worktrees
 * older than `staleWorktreeDays` that have no active session, no real
 * uncommitted edits and no unpushed commits. Never throws.
 */
export async function reapStaleWorktreesAndLogs(
	options: ReapOptions,
): Promise<ReapResult> {
	const result: ReapResult = { removedLogs: 0, removedWorktrees: 0 };
	const { logger, activeIssueIdentifiers } = options;
	const now = options.now ?? Date.now();

	if (options.logRetentionDays) {
		const logsDir = join(options.cyrusHome, "logs");
		const cutoff = now - options.logRetentionDays * DAY_MS;
		for (const name of listDirs(logsDir)) {
			if (activeIssueIdentifiers.has(name)) continue;
			const dir = join(logsDir, name);
			if (logActivity(dir) >= cutoff) continue;
			try {
				rmSync(dir, { recursive: true, force: true });
				result.removedLogs++;
			} catch (error) {
				logger.warn(
					`Failed to remove old log folder ${dir}: ${(error as Error).message}`,
				);
			}
		}
	}

	if (options.staleWorktreeDays) {
		const worktreesDir = join(options.cyrusHome, "worktrees");
		const cutoff = now - options.staleWorktreeDays * DAY_MS;
		const activePaths = new Set(
			[...options.activeWorkspacePaths].flatMap(pathVariants),
		);
		for (const name of listDirs(worktreesDir)) {
			if (activeIssueIdentifiers.has(name)) continue;
			const workspace = join(worktreesDir, name);
			if (pathVariants(workspace).some((path) => activePaths.has(path))) {
				continue;
			}
			// Plain folders carry no git state to prove they hold no user work.
			const worktrees = worktreesIn(workspace);
			if (worktrees.length === 0) continue;
			if (worktreeActivity(workspace, worktrees) >= cutoff) continue;

			let disposable = true;
			for (const worktree of worktrees) {
				if (!(await isWorktreeDisposable(worktree))) {
					disposable = false;
					break;
				}
			}
			if (!disposable) continue;

			try {
				logger.info(`Removing stale worktree ${workspace}`);
				await options.gitService.deleteWorktree(name);
				result.removedWorktrees++;
			} catch (error) {
				logger.warn(
					`Failed to remove stale worktree ${workspace}: ${(error as Error).message}`,
				);
			}
		}
	}

	if (result.removedLogs > 0 || result.removedWorktrees > 0) {
		logger.info(
			`Reaper removed ${result.removedLogs} old log folder(s) and ${result.removedWorktrees} stale worktree(s)`,
		);
	}
	return result;
}
