/**
 * looper: Pi extension that grafts the Harness-Leaderboard findings (huggingface/oppi) onto Pi 1.10,
 * tuned for an interactive + autonomous workflow instead of leaderboard runs.
 *
 * What it changes (everything else stays Pi's):
 *   bash   default timeout (LOOPER_BASH_TIMEOUT, 300 s), stated in description + prompt. On timeout
 *          Linux keeps background jobs running. Windows uses Git Bash and stops the process tree
 *          on both timeout and abort. Output goes to a file, not a
 *          pipe, so a chatty background job can neither block the call nor die of SIGPIPE. Output
 *          over LOOPER_MAX_OUTPUT_CHARS (12000) keeps 1/3 head + 2/3 tail on line boundaries, with
 *          the full output saved and a grep/sed hint. Carriage-return progress bars collapse. While
 *          the command runs, the file is polled and a throttled rolling tail streams live into the
 *          TUI via onUpdate snapshots (the returned result replaces them on completion). The output
 *          file is streamed, never held whole: only the head+tail slices the result keeps stay in
 *          memory, however large the output is. Beyond FAST_PATH_BYTES (64 MiB) the exact-count
 *          pass is skipped: byte-level slices on line boundaries, approximate-size marker.
 *   read   Pi's read, but an image result names its file.
 *   edit   Pi's multi-edit, but the result shows the changed lines (no bare "success").
 *   write  Pi's write, but the result says what was written.
 *   all    common argument aliases (file_path, cmd, old_string, timeoutSeconds, ...) are accepted;
 *          a missing argument is reported with every parameter the tool takes.
 *   bg     when a call ends, its process group is scanned (Linux /proc): survivors that ignore
 *          SIGINT are background jobs — registered under LOOPER_JOBS_DIR, counted in the footer, and
 *          named in the result; /looper-jobs lists and stops them.
 *   prompt Pi's system prompt is kept (cache-friendly); four rule bullets are appended via
 *          systemPromptOptions.promptGuidelines: facts-over-assumptions, background-job pattern,
 *          "low-risk reversible choice -> proceed and report" for autonomous stretches, and a
 *          guardrail: never commit known-broken code; reverting is not a substitute for fixing.
 *
 * Settings (environment): LOOPER_BASH_TIMEOUT (seconds, default 300),
 * LOOPER_MAX_OUTPUT_CHARS (default 12000), LOOPER_OUTPUT_DIR (default /tmp/looper-output),
 * LOOPER_JOBS_DIR (default /tmp/looper-jobs). On Windows use the system temp directory instead
 * of /tmp and optionally set LOOPER_BASH_PATH to the Git Bash executable.
 */
import { execFile, spawn, spawnSync, type ChildProcess } from "node:child_process";
import { closeSync, copyFileSync, existsSync, mkdirSync, openSync, readFileSync, readSync, readdirSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	createEditToolDefinition,
	createReadToolDefinition,
	createWriteToolDefinition,
	getShellConfig,
	SHELL_COMMAND_ENV_VAR,
	type ExtensionAPI,
} from "@earendil-works/pi-coding-agent";
import { Type } from "typebox";

const num = (name: string, fallback: number) => {
	const value = Number(process.env[name]);
	return Number.isFinite(value) && value > 0 ? value : fallback;
};
const DEFAULT_TIMEOUT_S = num("LOOPER_BASH_TIMEOUT", 300);
const MAX_TIMEOUT_S = 24 * 3600;
const MAX_OUTPUT_CHARS = num("LOOPER_MAX_OUTPUT_CHARS", 12_000);
const WINDOWS = process.platform === "win32";
const TEMP_ROOT = WINDOWS ? tmpdir() : "/tmp";
const OUTPUT_DIR = process.env.LOOPER_OUTPUT_DIR || join(TEMP_ROOT, "looper-output");
const KILL_GRACE_MS = 2_000;
const EDIT_SNIPPET_CHARS = 3_000;
const STREAM_UPDATE_MS = 100; // live-view throttle for bash output, same as Pi's built-in bash
const STREAM_READ_CHUNK = 1_048_576; // max bytes drained from the output file per poll
// Bounded final read: the output file is streamed and collapsed line by line; only the slices the
// final result can keep are held in memory — the first HEAD_KEEP and the last TAIL_KEEP collapsed
// chars — however large the file or any single line is.
const HEAD_KEEP = Math.floor(MAX_OUTPUT_CHARS / 3) + 2;
const TAIL_KEEP = MAX_OUTPUT_CHARS - Math.floor(MAX_OUTPUT_CHARS / 3) + 2;
// Beyond this size the exact-count pass (one full stream, needed for "lines X-Y of Z") is not
// worth its time: byte-level head/tail slices and an approximate size marker instead.
const FAST_PATH_BYTES = 64 * 1024 * 1024;
const JOBS_DIR = process.env.LOOPER_JOBS_DIR || join(TEMP_ROOT, "looper-jobs");
const bgJobFile = (pid: number) => join(JOBS_DIR, `job-${pid}.json`);
const LINUX_PROC = process.platform === "linux" && existsSync("/proc/self/stat");

const BASH_GUIDELINE = WINDOWS
	? `Use Git Bash syntax on Windows. Commands time out after ${DEFAULT_TIMEOUT_S}s unless a larger timeout (seconds) is passed. Timeout and abort stop the entire process tree, including background jobs`
	: `bash commands are stopped after ${DEFAULT_TIMEOUT_S}s unless a larger timeout (seconds) is passed; long servers/jobs go to the background instead: nohup CMD > /tmp/NAME.log 2>&1 &`;

// ---------------------------------------------------------------------------------------------
// System prompt guidelines (appended to Pi's own prompt; the prompt itself is never replaced)
// ---------------------------------------------------------------------------------------------

const LOOPER_GUIDELINES = [
	"Prefer the facts the task and its files give you (dates, versions, paths, data) over your own assumptions.",
	WINDOWS
		? "For long Git Bash commands, set an appropriate timeout in seconds. Background jobs are not tracked on Windows."
		: "Start servers and long jobs in the background: nohup CMD > /tmp/NAME.log 2>&1 & . They keep running after the call returns.",
	"When a choice is low-risk and reversible, pick the sound option, proceed, and report it in the summary instead of stopping to ask.",
	"Never commit code you know to be broken: fix it or roll it back first; a commit is not a checkpoint for broken work, and reverting is not a substitute for fixing a failure you introduced.",
];

// ---------------------------------------------------------------------------------------------
// Argument aliases: what models from other harnesses send. Unknown keys are left for Pi's validator.
// ---------------------------------------------------------------------------------------------

function alias(args: unknown, map: Record<string, string>): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const out: Record<string, unknown> = { ...(args as Record<string, unknown>) };
	for (const [from, to] of Object.entries(map)) {
		if (from in out && !(to in out)) out[to] = out[from];
		if (from in out) delete out[from];
	}
	return out;
}

/**
 * After aliasing: a missing required argument fails here with a message that lists every parameter,
 * instead of reaching Pi's validator, which names only the missing one.
 */
function requireArgs(tool: string, args: unknown, params: Record<string, string>, required: string[]): unknown {
	if (!args || typeof args !== "object" || Array.isArray(args)) return args;
	const given = args as Record<string, unknown>;
	const missing = required.filter((name) => given[name] === undefined);
	if (missing.length === 0) return args;
	const unknown = Object.keys(given).filter((k) => !(k in params));
	const expected = Object.entries(params)
		.map(([name, type]) => `${name} (${type}${required.includes(name) ? ", required" : ", optional"})`)
		.join(", ");
	throw new Error(
		`${tool}: missing required argument ${missing.map((m) => `"${m}"`).join(", ")}.` +
			(unknown.length ? ` Unknown argument ${unknown.map((u) => `"${u}"`).join(", ")}.` : "") +
			` ${tool} takes: ${expected}.`,
	);
}

const PATH_ALIASES = { file_path: "path", filePath: "path", filename: "path", file: "path", absolute_path: "path" };
const EDIT_ALIASES = { old_string: "oldText", new_string: "newText", old_str: "oldText", new_str: "newText", old: "oldText", new: "newText" };

// Pi accepts singleton and JSON-encoded edits. Normalize before it merges a top-level
// replacement, otherwise an unrecognized edits value can be silently discarded.
function normalizeEdits(edits: unknown): unknown[] {
	if (typeof edits === "string") {
		try {
			edits = JSON.parse(edits);
		} catch {
			// Report invalid JSON together with other unsupported shapes below.
		}
	}
	if (Array.isArray(edits)) return edits.map((edit) => alias(edit, EDIT_ALIASES));
	if (edits && typeof edits === "object") return [alias(edits, EDIT_ALIASES)];
	throw new Error('edit: invalid "edits". Expected a replacement {oldText, newText} or a list of replacements.');
}

// ---------------------------------------------------------------------------------------------
// Output shaping
// ---------------------------------------------------------------------------------------------

/** Keep what a terminal would show: text after the last carriage return on each line (progress bars). */
export function collapseCarriageReturns(text: string): string {
	if (!text.includes("\r")) return text;
	return text
		.replace(/\r\n/g, "\n")
		.split("\n")
		.map((line) => {
			const parts = line.split("\r");
			for (let i = parts.length - 1; i >= 0; i--) if (parts[i] !== "") return parts[i];
			return "";
		})
		.join("\n");
}

const countLines = (text: string) => (text === "" ? 0 : text.split("\n").length - (text.endsWith("\n") ? 1 : 0));

function snapshotHint(fullPath?: string, lines?: number): string {
	if (!fullPath) return "";
	// Keep the native path for Pi, but give Bash a quoted argument it can use verbatim.
	const path = WINDOWS ? fullPath.replaceAll("\\", "/") : fullPath;
	const arg = `'${path.replaceAll("'", "'\\''")}'`;
	const count = lines === undefined ? "" : ` (${lines} lines)`;
	return ` Full output${count}: ${fullPath}. Search it with grep -n PATTERN ${arg}, or print a range with sed -n 'START,ENDp' ${arg}.`;
}

/**
 * Cut `text` to about `limit` chars, keeping 1/3 head and 2/3 tail on line boundaries, with a marker
 * in the middle. `fullPath` is where the complete output is saved.
 */
export function truncateMiddle(text: string, limit: number, fullPath?: string): { text: string; truncated: boolean } {
	if (text.length <= limit) return { text, truncated: false };
	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;
	let headEnd = text.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) headEnd = headBudget; // one very long line: cut inside it
	else headEnd += 1;
	let tailStart = text.indexOf("\n", text.length - tailBudget);
	if (tailStart === -1 || tailStart - (text.length - tailBudget) > tailBudget / 2) tailStart = text.length - tailBudget;
	else tailStart += 1;
	const head = text.slice(0, headEnd);
	const tail = text.slice(tailStart);
	const firstOmitted = countLines(head) + (head.endsWith("\n") || head === "" ? 1 : 0);
	const totalLines = countLines(text);
	const lastOmitted = totalLines - countLines(tail) + (tail.startsWith("\n") ? 0 : text[tailStart - 1] === "\n" ? 0 : 1);
	const omittedChars = tailStart - headEnd;
	if (omittedChars <= 0) return { text: text.slice(0, limit), truncated: true }; // line boundaries left nothing to omit
	const where = snapshotHint(fullPath, totalLines);
	const marker = `${head.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${totalLines}).${where} ...]\n`;
	return { text: head + marker + tail, truncated: true };
}

// ---------------------------------------------------------------------------------------------
// Processes
// ---------------------------------------------------------------------------------------------

const SIGINT_BIT = 1n << 1n; // signal 2 -> bit 1 of the SigIgn mask

/** Pids in process group `pgid` (Linux: /proc; elsewhere: ps). */
function groupMembers(pgid: number): number[] {
	if (existsSync("/proc/self/stat")) {
		const pids: number[] = [];
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				const stat = readFileSync(`/proc/${entry}/stat`, "utf8");
				const fields = stat.slice(stat.lastIndexOf(")") + 2).split(" ");
				if (Number(fields[2]) === pgid) pids.push(Number(entry)); // state ppid pgrp ...
			} catch {}
		}
		return pids;
	}
	const ps = spawnSync("ps", ["-A", "-o", "pid=,pgid="], { encoding: "utf8" });
	return (ps.stdout || "")
		.split("\n")
		.map((line) => line.trim().split(/\s+/).map(Number))
		.filter(([pid, group]) => group === pgid && pid > 0)
		.map(([pid]) => pid);
}

/**
 * A process the shell started with `&`: a non-interactive shell runs asynchronous commands with
 * SIGINT ignored, and an ignored signal stays ignored across exec. (Linux only; elsewhere: false.)
 */
function isBackgroundJob(pid: number): boolean {
	try {
		const status = readFileSync(`/proc/${pid}/status`, "utf8");
		const mask = /SigIgn:\s*([0-9a-f]+)/.exec(status)?.[1];
		return mask !== undefined && (BigInt(`0x${mask}`) & SIGINT_BIT) !== 0n;
	} catch {
		return false;
	}
}

const signal = (pid: number, sig: NodeJS.Signals) => {
	try {
		process.kill(pid, sig);
	} catch {}
};

type ProcessIdentity = Pick<BgJob, "pid" | "startedTick">;

/** Snapshot descendants before signalling any wrappers, which can exit and orphan their children. */
function signalJobTrees(roots: ProcessIdentity[], sig: NodeJS.Signals): ProcessIdentity[] {
	if (!LINUX_PROC || !roots.length) return [];
	const children = new Map<number, ProcessIdentity[]>();
	for (const entry of readdirSync("/proc")) {
		if (!/^\d+$/.test(entry)) continue;
		const pid = Number(entry);
		const fields = procStatFields(pid);
		if (!fields || fields[0] === "Z") continue;
		const ppid = Number(fields[1]);
		const kids = children.get(ppid) ?? [];
		kids.push({ pid, startedTick: Number(fields[19]) });
		children.set(ppid, kids);
	}

	const tree = new Map<number, ProcessIdentity>();
	const queue = [...roots];
	for (const proc of queue) {
		if (tree.has(proc.pid) || !isSameAliveJob(proc)) continue;
		tree.set(proc.pid, proc);
		for (const kid of children.get(proc.pid) ?? []) queue.push(kid);
	}
	for (const proc of tree.values()) if (isSameAliveJob(proc)) signal(proc.pid, sig);
	return [...tree.values()];
}

/** Stop the foreground part of a command: SIGINT to the group (background jobs ignore it), then SIGKILL what is left of the foreground. */
async function stopForeground(pgid: number, exited: () => boolean): Promise<void> {
	signal(-pgid, "SIGINT");
	const deadline = Date.now() + KILL_GRACE_MS;
	while (!exited() && Date.now() < deadline) await new Promise((r) => setTimeout(r, 50));
	if (exited()) return; // the shell is gone: a reused pgid must not receive SIGKILL
	for (const pid of groupMembers(pgid)) if (!isBackgroundJob(pid)) signal(pid, "SIGKILL");
	signal(pgid, "SIGKILL"); // the shell itself
}

// ---------------------------------------------------------------------------------------------
// Background job registry: survivors of a call's process group that ignore SIGINT are jobs the
// user meant to keep running. They stay visible instead: footer counter, result note, /looper-jobs.
// ---------------------------------------------------------------------------------------------

interface BgJob {
	pid: number;
	pgid: number;
	ownerPid?: number; // pi instance that registered this job (absent in pre-ownerPid entries)
	cmd: string;
	startedTick: number; // /proc starttime — guards against pid reuse
	startedAtMs: number; // approx wall-clock start, for "up ~Xs" display
}

/** /proc/<pid>/stat fields after ") ": state ppid pgrp ... starttime is field 22 (index 19). */
function procStatFields(pid: number): string[] | undefined {
	try {
		const stat = readFileSync(`/proc/${pid}/stat`, "utf8");
		return stat.slice(stat.lastIndexOf(")") + 2).split(" ");
	} catch {
		return undefined;
	}
}

const procState = (pid: number) => procStatFields(pid)?.[0];

function procStartTick(pid: number): number | undefined {
	const fields = procStatFields(pid);
	const tick = fields ? Number(fields[19]) : NaN;
	return Number.isFinite(tick) ? tick : undefined;
}

/** Kernel USER_HZ (starttime ticks per second): this process's starttime ticks divided by how long ago it started, measured in seconds since boot. */
let userHz = 0;
function procHz(): number {
	if (!userHz) {
		try {
			const tick = procStartTick(process.pid);
			const atStart = parseFloat(readFileSync("/proc/uptime", "utf8")) - process.uptime();
			const hz = tick !== undefined && atStart > 0 ? tick / atStart : 0;
			userHz = hz >= 1 ? Math.round(hz) : 100; // CONFIG_HZ is a round number (100/250/300/1000)
		} catch {
			userHz = 100;
		}
	}
	return userHz;
}

function procCmdline(pid: number): string {
	try {
		return readFileSync(`/proc/${pid}/cmdline`, "utf8").split("\0").filter(Boolean).join(" ").replace(/[\r\n\t]+/g, " ").trim();
	} catch {
		return "";
	}
}

/** One JSON file per job (job-<pid>.json): concurrent pi sessions never overwrite each other's entries. */
export function loadBgJobs(): BgJob[] {
	const jobs: BgJob[] = [];
	let entries: string[] = [];
	try {
		entries = readdirSync(JOBS_DIR);
	} catch {
		return jobs;
	}
	for (const entry of entries) {
		if (!/^job-\d+\.json$/.test(entry)) continue;
		try {
			const job = JSON.parse(readFileSync(join(JOBS_DIR, entry), "utf8"));
			if (job && typeof job.pid === "number") jobs.push(job);
		} catch {}
	}
	return jobs.sort((a, b) => a.startedAtMs - b.startedAtMs); // oldest first: stable #id numbering
}

function addBgJob(job: BgJob): void {
	try {
		mkdirSync(JOBS_DIR, { recursive: true });
		const file = bgJobFile(job.pid);
		const tmp = `${file}.${process.pid}.tmp`;
		writeFileSync(tmp, JSON.stringify(job, null, 2));
		renameSync(tmp, file); // atomic: concurrent sessions never read a half-written entry
	} catch {}
}

function removeBgJob(pid: number): void {
	try {
		unlinkSync(bgJobFile(pid));
	} catch {}
}

/** Drop full-output snapshots older than maxAgeMs; they are never cleaned otherwise. */
export function gcStaleSnapshots(maxAgeMs = 24 * 3600 * 1000): void {
	try {
		const cutoff = Date.now() - maxAgeMs;
		for (const entry of readdirSync(OUTPUT_DIR)) {
			// LOOPER_OUTPUT_DIR may also contain logs from other applications.
			if (!/^run-\d+-\d+\.full\.log$/.test(entry)) continue;
			const stale = join(OUTPUT_DIR, entry);
			try {
				if (statSync(stale).mtimeMs < cutoff) unlinkSync(stale);
			} catch {}
		}
	} catch {}
}

/** True while the job's process is alive, not a zombie, and the pid was not reused. */
export function isSameAliveJob(job: ProcessIdentity): boolean {
	const fields = procStatFields(job.pid);
	return !!fields && fields[0] !== "Z" && Number(fields[19]) === job.startedTick;
}

/** Drop entries whose process is gone or a zombie, or whose pid was reused (starttime must match). */
function pruneBgJobs(): BgJob[] {
	if (!LINUX_PROC) return [];
	return loadBgJobs().filter((job) => {
		const alive = isSameAliveJob(job);
		if (!alive) removeBgJob(job.pid);
		return alive;
	});
}

/** Register the call's surviving SIGINT-ignoring group members as background jobs. Linux only. */
function registerBgSurvivors(pgid: number): BgJob[] {
	if (!LINUX_PROC) return [];
	const fresh: BgJob[] = [];
	try {
		const known = new Map(loadBgJobs().map((job) => [job.pid, job.startedTick]));
		const bootMs = Date.now() - parseFloat(readFileSync("/proc/uptime", "utf8")) * 1000;
		for (const pid of groupMembers(pgid)) {
			const state = procState(pid);
			if (state === undefined || state === "Z" || !isBackgroundJob(pid)) continue;
			const tick = procStartTick(pid);
			if (tick === undefined) continue;
			if (known.get(pid) === tick) continue; // already registered; a reused pid gets a fresh entry
			const job: BgJob = { pid, pgid, ownerPid: process.pid, cmd: procCmdline(pid), startedTick: tick, startedAtMs: bootMs + (tick / procHz()) * 1000 };
			fresh.push(job);
			addBgJob(job);
		}
	} catch {}
	return fresh;
}

let runCounter = 0;

interface ShellRun {
	exitCode: number | null;
	signal: NodeJS.Signals | null;
	timedOut: boolean;
	aborted: boolean;
	treeKillFailed: boolean;
	seconds: number;
	bounded: BoundedOutput;
	outputFile: string;
	bgJobs: BgJob[];
}

/** Bounded pieces of the collapsed output: what the final result may keep, plus exact totals. */
export interface BoundedOutput {
	head: string; // first HEAD_KEEP collapsed characters
	tail: string; // last TAIL_KEEP collapsed characters
	totalChars: number; // collapsed characters in the whole output, newlines included (bytes on the fast path)
	totalLines: number;
	exact: boolean; // false on the fast path: totals are approximate, marker drops line numbers
}

function humanBytes(n: number): string {
	// decimal units: a human-readable marker, not a filesystem listing
	const units = ["B", "KB", "MB", "GB", "TB"];
	let v = n;
	let u = 0;
	while (v >= 1000 && u < units.length - 1) {
		v /= 1000;
		u += 1;
	}
	return `${v >= 10 || u === 0 ? Math.round(v) : v.toFixed(1)} ${units[u]}`;
}

/**
 * Bounded read of the output file: stream it in chunks, collapse CRs line by line, keep only the
 * head/tail slices the final result can use, and count exactly. The whole file is never held in
 * memory. Equivalent to collapseCarriageReturns + truncateMiddle, without the full read.
 */
function collectOutput(outputFile: string): BoundedOutput {
	const size = statSync(outputFile).size;
	if (size > FAST_PATH_BYTES) return collectOutputFast(outputFile, size);
	const fd = openSync(outputFile, "r");
	const decoder = new TextDecoder();
	const chunk = Buffer.alloc(STREAM_READ_CHUNK);
	let head = "";
	let tail = "";
	let totalChars = 0;
	let totalLines = 0;
	// Keep the state at the last newline so a new CR frame can replace even a huge line.
	// The head is a prefix, so its old length is enough to restore it.
	let lineStart = 0;
	let tailAtLineStart = "";
	let pendingCR = false;
	const absorb = (s: string) => {
		if (!s) return;
		if (head.length < HEAD_KEEP) head += s.slice(0, HEAD_KEEP - head.length);
		tail = (tail + s).slice(-TAIL_KEEP); // rolling tail: newest content stays at the end
		totalChars += s.length;
	};
	const feed = (text: string) => {
		let start = 0;
		while (start < text.length) {
			const cr = text.indexOf("\r", start);
			const end = cr === -1 ? text.length : cr;
			const part = text.slice(start, end);
			// CRLF and empty frames keep the previous frame, even across chunk boundaries.
			if (pendingCR && part && !part.startsWith("\n")) {
				head = head.slice(0, lineStart);
				tail = tailAtLineStart;
				totalChars = lineStart;
			}
			// Batch complete lines together. Only the last, unfinished line can still change.
			let cut = 0;
			for (let nl = part.indexOf("\n"); nl !== -1; nl = part.indexOf("\n", cut)) {
				totalLines++;
				cut = nl + 1;
			}
			if (cut) {
				absorb(part.slice(0, cut));
				lineStart = totalChars;
				tailAtLineStart = tail;
			}
			// Skip superseded progress frames without copying the rolling tail for each one.
			pendingCR = cr !== -1;
			start = end;
			while (text[start] === "\r") start++;
			if (start === text.length || text[start] === "\n") absorb(part.slice(cut));
		}
	};
	try {
		for (;;) {
			let got = 0;
			while (got < chunk.length) {
				const n = readSync(fd, chunk, got, chunk.length - got, null);
				if (n <= 0) break;
				got += n;
			}
			if (got > 0) feed(decoder.decode(chunk.subarray(0, got), { stream: true }));
			if (got < chunk.length) break; // EOF
		}
		feed(decoder.decode()); // flush a partial multi-byte sequence at EOF
	} finally {
		closeSync(fd);
	}
	if (totalChars > lineStart) totalLines++; // the file ended mid-line
	return { head, tail, totalChars, totalLines, exact: true };
}

/**
 * Fast path for huge outputs: decode two byte windows without splitting UTF-8 characters.
 * Align to lines once, when the final character budgets are known.
 */
function collectOutputFast(outputFile: string, size: number): BoundedOutput {
	const fd = openSync(outputFile, "r");
	try {
		const headLen = Math.min(65_536, size);
		const tailLen = Math.min(262_144, size);
		const headBuf = Buffer.alloc(headLen);
		const tailBuf = Buffer.alloc(tailLen);
		let got = 0;
		while (got < headLen) {
			const n = readSync(fd, headBuf, got, headLen - got, got);
			if (n <= 0) break;
			got += n;
		}
		let tgot = 0;
		while (tgot < tailLen) {
			const n = readSync(fd, tailBuf, tgot, tailLen - tgot, size - tailLen + tgot);
			if (n <= 0) break;
			tgot += n;
		}
		// Leave an incomplete final character buffered, and skip initial continuation bytes.
		const head = new TextDecoder().decode(headBuf.subarray(0, got), { stream: true });
		let start = 0;
		while (start < tgot && (tailBuf[start] & 0xc0) === 0x80) start++;
		const tail = tailBuf.toString("utf8", start, tgot);
		return { head, tail, totalChars: size, totalLines: 0, exact: false };
	} finally {
		closeSync(fd);
	}
}

/**
 * Rebuild the final output text from the bounded pieces, applying the same head+tail cut
 * truncateMiddle would apply to the whole collapsed text.
 */
export function assembleBoundedOutput(b: BoundedOutput, fullPath?: string): { text: string; truncated: boolean } {
	const limit = MAX_OUTPUT_CHARS;
	const headBudget = Math.floor(limit / 3);
	const tailBudget = limit - headBudget;
	if (!b.exact) {
		// As on the exact path, keep a partial line if aligning would discard most of a
		// window. In particular a single final newline must not erase the entire tail.
		let headPortion = b.head.slice(0, headBudget);
		const h = headPortion.lastIndexOf("\n");
		if (h >= headPortion.length / 2) headPortion = headPortion.slice(0, h + 1);
		else if (/[\uD800-\uDBFF]$/.test(headPortion)) headPortion = headPortion.slice(0, -1);
		let tailPortion = b.tail.slice(-tailBudget);
		const t = tailPortion.indexOf("\n");
		if (t >= 0 && t < tailPortion.length / 2) {
			tailPortion = tailPortion.slice(t + 1);
		} else if (/^[\uDC00-\uDFFF]/.test(tailPortion)) {
			tailPortion = tailPortion.slice(1);
		}
		const where = snapshotHint(fullPath);
		const marker = `${headPortion.endsWith("\n") ? "" : "\n"}[... ~${humanBytes(b.totalChars)} omitted.${where} ...]\n`;
		return { text: headPortion + marker + tailPortion, truncated: true };
	}
	if (b.totalChars <= TAIL_KEEP) return { text: b.tail, truncated: false }; // tail is the whole text
	if (b.totalChars <= HEAD_KEEP + TAIL_KEEP) {
		// head and tail overlap: the whole collapsed text is recoverable
		const whole = b.head + b.tail.slice(HEAD_KEEP + TAIL_KEEP - b.totalChars);
		if (whole.length <= limit) return { text: whole, truncated: false };
		return truncateMiddle(whole, limit, fullPath);
	}
	// head and tail are disjoint: apply the same cut directly on the pieces
	let headEnd = b.head.lastIndexOf("\n", headBudget);
	if (headEnd < headBudget / 2) headEnd = headBudget; // one very long line: cut inside it
	else headEnd += 1;
	const tailLocal = TAIL_KEEP - tailBudget; // tail's index of the virtual text's cut point
	let tailStart = b.tail.indexOf("\n", tailLocal);
	if (tailStart === -1 || tailStart - tailLocal > tailBudget / 2) tailStart = tailLocal;
	else tailStart += 1;
	const headPortion = b.head.slice(0, headEnd);
	const tailPortion = b.tail.slice(tailStart);
	const omittedChars = b.totalChars - TAIL_KEEP + tailStart - headEnd;
	const firstOmitted = countLines(headPortion) + (headPortion.endsWith("\n") || headPortion === "" ? 1 : 0);
	const lastOmitted = b.totalLines - countLines(tailPortion) + (tailPortion.startsWith("\n") ? 0 : b.tail[tailStart - 1] === "\n" ? 0 : 1);
	const where = snapshotHint(fullPath, b.totalLines);
	const marker = `${headPortion.endsWith("\n") ? "" : "\n"}[... ${omittedChars} chars omitted (lines ${firstOmitted}-${Math.max(firstOmitted, lastOmitted)} of ${b.totalLines}).${where} ...]\n`;
	return { text: headPortion + marker + tailPortion, truncated: true };
}

/** Live-view callback: receives the CR-collapsed rolling tail of everything written so far. */
type StreamTail = (tailText: string) => void;

function shellLaunch(command: string) {
	if (!WINDOWS) return { shell: "bash", args: ["-c", command], env: process.env };
	// Pi finds Git Bash even when System32's WSL launcher is first on PATH. Its env transport
	// preserves long and multiline commands that the Windows Bash argv parser can truncate.
	const config = getShellConfig(process.env.LOOPER_BASH_PATH);
	if (config.commandTransport !== "env") {
		throw new Error("Looper needs native Git Bash on Windows. Install Git for Windows or set LOOPER_BASH_PATH to Git\\bin\\bash.exe.");
	}
	return { shell: config.shell, args: config.args, env: { ...process.env, [SHELL_COMMAND_ENV_VAR]: command } };
}

/** Windows has no negative-pid group signals. Wait for taskkill before collecting the output. */
function stopWindowsTree(child: ChildProcess): Promise<boolean> {
	const taskkill = join(process.env.SystemRoot || "C:\\Windows", "System32", "taskkill.exe");
	return new Promise((resolve) => {
		execFile(taskkill, ["/PID", String(child.pid), "/T", "/F"], { windowsHide: true, timeout: KILL_GRACE_MS }, (error) => {
			// A missing or blocked taskkill must not turn a timeout into an indefinite wait.
			if (error && child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
			resolve(!error);
		});
	});
}

async function runShell(command: string, cwd: string, timeoutS: number, abort?: AbortSignal, onStream?: StreamTail): Promise<ShellRun> {
	const launch = shellLaunch(command);
	mkdirSync(OUTPUT_DIR, { recursive: true });
	const outputFile = join(OUTPUT_DIR, `run-${process.pid}-${++runCounter}.log`);
	const fd = openSync(outputFile, "w");
	const started = Date.now();
	// stdout and stderr go to a file, not a pipe: a background job that keeps the descriptor can
	// write to it forever without blocking this call or getting SIGPIPE when the call returns.
	let child: ChildProcess;
	try {
		child = spawn(launch.shell, launch.args, { cwd, detached: !WINDOWS, windowsHide: true, stdio: ["ignore", fd, fd], env: launch.env });
	} finally {
		closeSync(fd);
	}
	let exited = false;
	let timedOut = false;
	let aborted = false;
	let windowsStop: Promise<boolean> | undefined;
	const done = new Promise<{ code: number | null; sig: NodeJS.Signals | null }>((resolve, reject) => {
		child.once("error", reject);
		child.once("exit", (code, sig) => {
			exited = true;
			resolve({ code, sig });
		});
	});
	const pgid = child.pid as number;
	const stop = () => {
		if (exited || !pgid) return;
		if (WINDOWS) windowsStop ??= stopWindowsTree(child);
		else if (aborted) signal(-pgid, "SIGKILL");
		else void stopForeground(pgid, () => exited);
	};
	const timer = setTimeout(() => {
		timedOut = true;
		stop();
	}, timeoutS * 1000);
	const onAbort = () => {
		aborted = true;
		stop();
	};
	abort?.addEventListener("abort", onAbort, { once: true });
	// Live view: poll the output file and hand the caller a throttled rolling tail. The reads never
	// block the child (it writes through its own fd); without a callback this stays a no-op.
	let streamTimer: ReturnType<typeof setInterval> | undefined;
	let readFd: number | undefined;
	if (onStream) {
		try {
			const rf = openSync(outputFile, "r");
			readFd = rf;
			const decoder = new TextDecoder();
			let streamed = "";
			let offset = 0;
			let dirty = false;
			let lastEmitAt = 0;
			streamTimer = setInterval(() => {
				try {
					const size = statSync(outputFile).size;
					if (size > offset) {
						const want = Math.min(size - offset, STREAM_READ_CHUNK);
						const chunk = Buffer.alloc(want);
						let got = 0;
						while (got < want) {
							const n = readSync(rf, chunk, got, want - got, offset + got);
							if (n <= 0) break;
							got += n;
						}
						offset += got;
						if (got > 0) {
							// { stream: true } keeps a multi-byte character split across chunk boundaries intact
							streamed += decoder.decode(chunk.subarray(0, got), { stream: true });
							dirty = true;
						}
					}
					if (streamed.length > MAX_OUTPUT_CHARS * 2) {
						// rolling tail: keep the newest MAX_OUTPUT_CHARS, drop the partial first line
						streamed = streamed.slice(-MAX_OUTPUT_CHARS);
						const nl = streamed.indexOf("\n");
						if (nl !== -1) streamed = streamed.slice(nl + 1);
					}
					if (dirty && Date.now() - lastEmitAt >= STREAM_UPDATE_MS) {
						dirty = false;
						lastEmitAt = Date.now();
						onStream(collapseCarriageReturns(streamed));
					}
				} catch {}
			}, STREAM_UPDATE_MS);
		} catch {
			// no live view; the final result is unaffected
		}
	}
	try {
		const { code, sig } = await done;
		const treeKillFailed = windowsStop !== undefined && !(await windowsStop);
		// Linux: anything in the group still alive and ignoring SIGINT is a background job we left behind.
		const bgJobs = registerBgSurvivors(pgid);
		// only what was written up to now: background jobs may keep appending
		const bounded = collectOutput(outputFile);
		return {
			exitCode: code,
			signal: sig,
			timedOut,
			aborted,
			treeKillFailed,
			seconds: (Date.now() - started) / 1000,
			bounded,
			outputFile,
			bgJobs,
		};
	} finally {
		clearTimeout(timer);
		abort?.removeEventListener("abort", onAbort);
		if (streamTimer) clearInterval(streamTimer);
		if (readFd !== undefined) {
			try {
				closeSync(readFd);
			} catch {}
		}
	}
}

function formatSeconds(s: number): string {
	return s < 60 ? `${s.toFixed(1)}s` : `${Math.floor(s / 60)}m${String(Math.round(s % 60)).padStart(2, "0")}s`;
}

// ---------------------------------------------------------------------------------------------
// Tools
// ---------------------------------------------------------------------------------------------

function bashTool() {
	return {
		name: "bash",
		label: "bash",
		description: `Run a bash command in a fresh shell in the working directory and return its combined stdout and stderr. ${BASH_GUIDELINE}. Output over ${MAX_OUTPUT_CHARS} chars keeps the start and end, and the full output is saved to a file.`,
		promptSnippet: "Execute bash commands (ls, grep, find, etc.)",
		promptGuidelines: [BASH_GUIDELINE, "You can inspect PI_* environment variables for current model and session details."],
		parameters: Type.Object({
			command: Type.String({ description: "Bash command to run" }),
			timeout: Type.Optional(Type.Number({ description: `Seconds before the command is stopped (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S})` })),
		}),
		prepareArguments: (args: unknown) => {
			const out = alias(args, { cmd: "command", script: "command", timeout_seconds: "timeout", timeoutSeconds: "timeout", timeout_sec: "timeout" }) as Record<string, unknown>;
			if (out && typeof out.timeout === "string" && /^\d+(\.\d+)?$/.test(out.timeout)) out.timeout = Number(out.timeout);
			return requireArgs("bash", out, { command: "string", timeout: "seconds" }, ["command"]);
		},
		async execute(_id: string, params: { command: string; timeout?: number }, abort: AbortSignal | undefined, onUpdate: ((update: { content: Array<{ type: "text"; text: string }>; details?: Record<string, unknown> }) => void) | undefined, ctx: { cwd?: string; ui?: { setStatus?: (key: string, text: string | undefined) => void } } | undefined) {
			const requested = params.timeout;
			if (requested !== undefined && (!Number.isFinite(requested) || requested <= 0)) {
				throw new Error(`Invalid timeout ${requested}: give a positive number of seconds (default ${DEFAULT_TIMEOUT_S}, max ${MAX_TIMEOUT_S}).`);
			}
			const timeoutS = Math.min(requested ?? DEFAULT_TIMEOUT_S, MAX_TIMEOUT_S);
			const cwd = ctx?.cwd || process.cwd();
			if (!existsSync(cwd)) throw new Error(`Working directory does not exist: ${cwd}`);
			// Live view while the command runs, same contract as Pi's built-in bash: prime with an
			// empty partial, push throttled rolling-tail snapshots; the returned result replaces them.
			let onStream: StreamTail | undefined;
			if (onUpdate) {
				onUpdate({ content: [], details: undefined });
				onStream = (tailText) => onUpdate({ content: [{ type: "text", text: tailText }], details: { streaming: true } });
			}
			// Abort events are not replayed to runShell's listener. Check after the initial update,
			// which may itself cancel the call, before creating a log or starting any process.
			abort?.throwIfAborted();
			const run = await runShell(params.command, cwd, timeoutS, abort, onStream);
			let fullPath: string | undefined;
			try {
				if (run.bounded.totalChars > MAX_OUTPUT_CHARS) {
					fullPath = run.outputFile.replace(/\.log$/, ".full.log");
					copyFileSync(run.outputFile, fullPath); // a snapshot: background jobs may still append to the original
				}
			} finally {
				try {
					unlinkSync(run.outputFile);
				} catch {}
			}
			const cut = assembleBoundedOutput(run.bounded, fullPath);
			const output = cut.text;
			const notes: string[] = [];
			if (run.aborted) notes.push("[command aborted]");
			else if (run.timedOut && WINDOWS)
				notes.push(`[timed out after ${formatSeconds(timeoutS)}: Windows stops the entire command tree, including background jobs. Retry with a larger timeout (seconds) if needed.]`);
			else if (run.timedOut)
				notes.push(
					`[timed out after ${formatSeconds(timeoutS)}: the command was stopped; background jobs it started are still running. If it needs longer, run it again with a larger timeout (seconds), or in the background (nohup CMD > /tmp/NAME.log 2>&1 &) and check the log.]`,
				);
			else if (run.exitCode !== 0) notes.push(run.exitCode === null ? `[killed by ${run.signal}]` : `[exit code ${run.exitCode}]`);
			if (run.treeKillFailed) notes.push("[taskkill failed. Some child processes may still be running.]");
			if (!run.timedOut && run.seconds >= 30) notes.push(`[took ${formatSeconds(run.seconds)}]`);
			if (run.bgJobs.length) {
				notes.push(
					`[left ${run.bgJobs.length} background job(s) running: ${run.bgJobs.map((job) => `pid ${job.pid} (${job.cmd.slice(0, 60) || "unknown"})`).join("; ")}. The user can list and stop them with /looper-jobs.]`,
				);
			}
			const bgTotal = pruneBgJobs().length;
			ctx?.ui?.setStatus?.("looper-jobs", bgTotal > 0 ? `bg jobs: ${bgTotal} — /looper-jobs` : undefined);
			const body = output.trim() === "" ? "(no output)" : output.replace(/\n+$/, "");
			const text = notes.length ? `${body}\n${notes.join(" ")}` : body;
			return {
				content: [{ type: "text" as const, text }],
				details: { exitCode: run.exitCode, timedOut: run.timedOut, seconds: run.seconds, fullOutputPath: fullPath },
				structuredContent: { output, truncated: cut.truncated, exit_code: run.exitCode ?? -1, wall_time_seconds: run.seconds, ...(fullPath ? { full_output_path: fullPath } : {}) },
				isError: run.aborted || run.timedOut || run.exitCode !== 0,
			};
		},
	};
}

function readTool(cwd: string) {
	const base = createReadToolDefinition(cwd);
	return {
		...base,
		description:
			"Read a text file (up to 2000 lines or 50KB per call; use offset/limit for more) or an image (jpg, png, gif, webp, bmp), which is returned with its path.",
		prepareArguments: (args: unknown) =>
			requireArgs("read", alias(args, { ...PATH_ALIASES, start_line: "offset", line: "offset", lines: "limit", max_lines: "limit" }), { path: "string", offset: "first line, 1-based", limit: "number of lines" }, ["path"]),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			// honor a cwd that changed since registration (the base captures its cwd at creation)
			const tool = ctx?.cwd && ctx.cwd !== cwd ? createReadToolDefinition(ctx.cwd) : base;
			const result = await tool.execute(id, params, abort, onUpdate, ctx);
			// Pi returns a string for text files, even if they start with an image header.
			const image = result.structuredContent;
			if (!image || typeof image !== "object" || !("type" in image) || image.type !== "image") return result;
			// Only Pi's unnamed header needs a path. Keep any resize hints after it.
			const header = `Read image file [${image.mimeType}]`;
			if (typeof image.note !== "string" || (image.note !== header && !image.note.startsWith(`${header}\n`))) return result;
			const note = `Image ${params.path} [${image.mimeType}]${image.note.slice(header.length)}`;
			const content = result.content.map((block) =>
				block.type === "text" && block.text === image.note ? { ...block, text: note } : block,
			);
			return { ...result, content, structuredContent: { ...image, note } };
		},
	};
}

function editTool(cwd: string) {
	const base = createEditToolDefinition(cwd);
	return {
		...base,
		parameters: Type.Object({
			path: Type.String({ description: "Path to the file to edit (relative or absolute)" }),
			edits: Type.Array(Type.Object({ oldText: Type.String(), newText: Type.String() })),
		}),
		description:
			"Edit one file by exact text replacement. Each edits[].oldText must match exactly once in the original file (keep it small but unique); edits must not overlap. Put all changes to one file in a single call. The result shows the changed lines.",
		prepareArguments: (args: unknown) => {
			const out = alias(args, { ...PATH_ALIASES, ...EDIT_ALIASES }) as Record<string, unknown>;
			if (out?.path !== undefined && out.edits !== undefined) out.edits = normalizeEdits(out.edits);
			const prepared = base.prepareArguments ? base.prepareArguments(out) : out;
			return requireArgs("edit", prepared, { path: "string", edits: "list of {oldText, newText}" }, ["path", "edits"]);
		},
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			// honor a cwd that changed since registration (the base captures its cwd at creation)
			const tool = ctx?.cwd && ctx.cwd !== cwd ? createEditToolDefinition(ctx.cwd) : base;
			const result: any = await tool.execute(id, params, abort, onUpdate, ctx);
			const diff: string = result.details?.diff ?? "";
			let snippet = diff.length > EDIT_SNIPPET_CHARS ? `${diff.slice(0, EDIT_SNIPPET_CHARS)}\n[... diff cut; read the file to see the rest]` : diff;
			snippet = snippet ? `\n${snippet}` : "";
			const n = params.edits?.length ?? 1;
			return { ...result, content: [{ type: "text", text: `Edited ${params.path} (${n} replacement${n === 1 ? "" : "s"}). Changed lines (- old, + new):${snippet}` }] };
		},
	};
}

function writeTool(cwd: string) {
	const base = createWriteToolDefinition(cwd);
	return {
		...base,
		prepareArguments: (args: unknown) =>
			requireArgs("write", alias(args, { ...PATH_ALIASES, contents: "content", text: "content", data: "content" }), { path: "string", content: "string" }, ["path", "content"]),
		async execute(id: string, params: any, abort: any, onUpdate: any, ctx: any) {
			// honor a cwd that changed since registration (the base captures its cwd at creation)
			const tool = ctx?.cwd && ctx.cwd !== cwd ? createWriteToolDefinition(ctx.cwd) : base;
			const result = await tool.execute(id, params, abort, onUpdate, ctx);
			const content: string = params.content ?? "";
			const lines = countLines(content);
			return { ...result, content: [{ type: "text", text: `Wrote ${params.path} (${lines} line${lines === 1 ? "" : "s"}, ${Buffer.byteLength(content)} bytes).` }] };
		},
	};
}

// ---------------------------------------------------------------------------------------------
// Registration
// ---------------------------------------------------------------------------------------------

export default function looper(pi: ExtensionAPI) {
	const cwd = process.cwd();
	gcStaleSnapshots();
	pi.registerTool(bashTool() as any);
	pi.registerTool(readTool(cwd) as any);
	pi.registerTool(editTool(cwd) as any);
	pi.registerTool(writeTool(cwd) as any);
	pi.on("before_agent_start", async (event: any) => {
		const guidelines = event.systemPromptOptions?.promptGuidelines;
		if (!Array.isArray(guidelines)) return;
		for (const g of LOOPER_GUIDELINES) if (!guidelines.includes(g)) guidelines.push(g);
	});
	if (WINDOWS) return; // The /proc registry and its controls are Linux-only.
	pi.registerCommand("looper-jobs", {
		description: "List background jobs left by bash calls and stop them: /looper-jobs kill <id|pid> | all",
		getArgumentCompletions: (prefix: string) => {
			const jobs = pruneBgJobs();
			const items = [
				{ value: "kill", label: "kill — stop selected jobs" },
				...jobs.flatMap((job, i) => [
					{ value: `kill ${i + 1}`, label: `#${i + 1} pid ${job.pid} ${job.cmd.slice(0, 40)}` },
					{ value: `kill ${job.pid}`, label: `kill pid ${job.pid}` },
				]),
				{ value: "kill all", label: "kill all background jobs" },
			];
			return items.filter((item) => item.value.startsWith(prefix));
		},
		handler: async (args: string, ctx: any) => {
			const ui = ctx?.ui;
			const notify = (message: string, type: "info" | "warning" | "error" = "info") => {
				if (typeof ui?.notify === "function") ui.notify(message, type);
			};
			const ownerLabel = (job: BgJob) => (job.ownerPid === process.pid ? "this session" : job.ownerPid !== undefined ? `pi ${job.ownerPid}` : "?");
			const refreshStatus = () => {
				const total = pruneBgJobs().length;
				if (typeof ui?.setStatus === "function") ui.setStatus("looper-jobs", total > 0 ? `bg jobs: ${total} — /looper-jobs` : undefined);
			};
			const parts = args.trim().split(/\s+/).filter(Boolean);
			if (parts[0] !== "kill") {
				const jobs = pruneBgJobs();
				if (!jobs.length) notify("No background jobs running.", "info");
				else
					notify(
						jobs.map((job, i) => `#${i + 1}  pid ${job.pid}  owner ${ownerLabel(job)}  up ~${formatSeconds((Date.now() - job.startedAtMs) / 1000)}  ${job.cmd || "(unknown command)"}`).join("\n") +
							`\nStop with: /looper-jobs kill <id|pid>   (or: /looper-jobs kill all)`,
					"info",
				);
				refreshStatus();
				return;
			}
			const targets = parts.slice(1);
			if (!targets.length) {
				notify("Usage: /looper-jobs kill <id|pid> [more...]  or  /looper-jobs kill all", "warning");
				return;
			}
			const jobs = pruneBgJobs();
			const selected: BgJob[] = [];
			if (targets[0] === "all") selected.push(...jobs);
			else
				for (const target of targets) {
					const n = Number(target);
					const job = Number.isFinite(n) ? jobs.find((j, i) => j.pid === n || i + 1 === n) : undefined;
					if (!job) notify(`No background job matches "${target}".`, "warning");
					else if (!selected.includes(job)) selected.push(job);
				}
			if (!selected.length) {
				refreshStatus();
				return;
			}
			const jobDesc = (job: BgJob) => `pid ${job.pid}${job.cmd ? ` (${job.cmd.slice(0, 40)})` : ""}`;
			const tree = signalJobTrees(selected, "SIGTERM");
			const deadline = Date.now() + KILL_GRACE_MS;
			while (Date.now() < deadline && tree.some(isSameAliveJob)) {
				await new Promise((r) => setTimeout(r, 50));
			}
			// Each survivor is now a root, including reparented children. Rescan for new descendants too.
			signalJobTrees(tree.filter(isSameAliveJob), "SIGKILL");
			await new Promise((r) => setTimeout(r, 300)); // let the kernel reap before the next prune
			// Drop the gone entries; a job that survived SIGKILL (EPERM, D state) stays listed.
			for (const job of selected) if (!LINUX_PROC || !isSameAliveJob(job)) removeBgJob(job.pid);
			notify(`Stopped ${selected.length} background job(s): ${selected.map(jobDesc).join(", ")}.`, "info");
			refreshStatus();
		},
	});
}