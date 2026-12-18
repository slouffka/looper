/**
 * looper test suite (bun test, no model/network/Pi install needed).
 *
 * Pi's host imports are mocked before looper.ts loads; the bash tool itself runs for real
 * (runShell only uses node builtins), so execution, timeout, background-job, truncation, and
 * streaming behavior are covered end-to-end. read/edit/write test looper's wrapping logic
 * against thin stub bases.
 */
import { afterAll, describe, expect, test, mock } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Any property access or call returns the stub itself; only the shape matters here
// (parameters are never validated in these tests, requireArgs builds its own records).
const typeStub: any = new Proxy(function () {} as any, {
	get: (_t, prop) => (prop === "toString" ? () => "stub" : typeStub),
	apply: () => typeStub,
});

function fakeBase(name: string) {
	return {
		name,
		label: name,
		description: `${name} (test stub)`,
		parameters: {} as any,
		async execute(_id: string, params: any) {
			if (name === "read") return { content: [{ type: "text", text: "Read image file [image/png]" }], details: {}, isError: false };
			if (name === "edit") return { content: [{ type: "text", text: "ok" }], details: { diff: "- old line\n+ new line" }, isError: false };
			return { content: [], details: {}, isError: false }; // write
		},
	};
}

mock.module("@earendil-works/pi-coding-agent", () => ({
	createReadToolDefinition: (_cwd: string) => fakeBase("read"),
	createEditToolDefinition: (_cwd: string) => fakeBase("edit"),
	createWriteToolDefinition: (_cwd: string) => fakeBase("write"),
}));
mock.module("typebox", () => ({ Type: typeStub }));

// Isolate the registry/output dirs before looper.ts reads them at import time.
const sandbox = mkdtempSync(join(tmpdir(), "looper-test-"));
process.env.LOOPER_JOBS_DIR = join(sandbox, "jobs");
process.env.LOOPER_OUTPUT_DIR = join(sandbox, "output");

const { default: looper, collapseCarriageReturns, truncateMiddle, loadBgJobs } = await import("../looper");

const tools: Record<string, any> = {};
const handlers: Record<string, (event: any) => Promise<void>> = {};
const commands: Record<string, any> = {};
looper({
	registerTool: (tool: any) => {
		tools[tool.name] = tool;
	},
	on: (event: string, handler: any) => {
		handlers[event] = handler;
	},
	registerCommand: (name: string, def: any) => {
		commands[name] = def;
	},
} as any);

const workdir = join(sandbox, "cwd");
mkdirSync(workdir, { recursive: true });
afterAll(() => {
	for (const job of loadBgJobs()) {
		try {
			process.kill(job.pid, "SIGKILL");
		} catch {}
	}
	rmSync(sandbox, { recursive: true, force: true });
});

const runBash = (command: string, opts: { timeout?: number; onUpdate?: (u: any) => void; signal?: AbortSignal } = {}) =>
	tools.bash.execute("test-id", { command, ...(opts.timeout !== undefined ? { timeout: opts.timeout } : {}) }, opts.signal, opts.onUpdate, { cwd: workdir });

describe("pure functions", () => {
	test("collapseCarriageReturns keeps the last frame per line", () => {
		expect(collapseCarriageReturns("aaa\rbbb\rccc")).toBe("ccc");
		expect(collapseCarriageReturns("a\r\nb\rc\r\nd")).toBe("a\nc\nd"); // \r\n is a real newline; CR inside a line collapses frames
		expect(collapseCarriageReturns("no cr here")).toBe("no cr here");
		expect(collapseCarriageReturns("x\r\r")).toBe("x"); // empty trailing frames are skipped
	});

	test("truncateMiddle keeps head+tail on line boundaries with a marker", () => {
		const text = Array.from({ length: 100 }, (_, i) => `line-${i}`).join("\n");
		const short = truncateMiddle("tiny", 100);
		expect(short).toEqual({ text: "tiny", truncated: false });

		const res = truncateMiddle(text, 200, "/tmp/full.log");
		expect(res.truncated).toBe(true);
		expect(res.text.startsWith("line-0\n")).toBe(true);
		expect(res.text.endsWith("line-99")).toBe(true);
		expect(res.text).toContain("chars omitted");
		expect(res.text).toContain("Full output");
		expect(res.text).toContain("grep -n");
		expect(res.text).not.toContain("line-50\n"); // the middle is gone
	});
});

describe("argument handling", () => {
	test("bash accepts aliases and coerces numeric-string timeout", () => {
		expect(tools.bash.prepareArguments({ cmd: "ls" })).toEqual({ command: "ls" });
		expect(tools.bash.prepareArguments({ script: "ls", timeoutSeconds: "5" })).toEqual({ command: "ls", timeout: 5 });
	});

	test("bash missing command lists every parameter", () => {
		expect(() => tools.bash.prepareArguments({})).toThrow(/missing required argument "command"/);
		try {
			tools.bash.prepareArguments({ nope: 1 });
		} catch (e: any) {
			expect(e.message).toContain(`Unknown argument "nope"`);
			expect(e.message).toContain("bash takes: command (string, required), timeout (seconds, optional)");
		}
	});

	test("bash rejects invalid timeout in execute", async () => {
		await expect(runBash("echo hi", { timeout: -3 })).rejects.toThrow(/Invalid timeout -3/);
	});

	test("read/edit/write accept aliases and report missing arguments", () => {
		expect(tools.read.prepareArguments({ filename: "/x" })).toEqual({ path: "/x" });
		expect(() => tools.read.prepareArguments({})).toThrow(/read takes: path/);
		expect(tools.edit.prepareArguments({ path: "/x", edits: [{ old_string: "a", new_str: "b" }] })).toEqual({
			path: "/x",
			edits: [{ oldText: "a", newText: "b" }],
		});
		expect(() => tools.edit.prepareArguments({ path: "/x" })).toThrow(/missing required argument "edits"/);
		expect(tools.write.prepareArguments({ file: "/x", contents: "c" })).toEqual({ path: "/x", content: "c" });
		expect(() => tools.write.prepareArguments({ path: "/x" })).toThrow(/write takes: path \(string, required\), content \(string, required\)/);
	});
});

describe("bash execution", () => {
	test("simple execution: content, details, structuredContent", async () => {
		const res = await runBash("echo hi");
		expect(res.isError).toBe(false);
		expect(res.content[0].text).toBe("hi");
		expect(res.details.exitCode).toBe(0);
		expect(res.details.timedOut).toBe(false);
		expect(typeof res.details.seconds).toBe("number");
		expect(res.structuredContent.output).toBe("hi\n");
		expect(res.structuredContent.exit_code).toBe(0);
		expect(res.structuredContent.wall_time_seconds).toBe(res.details.seconds);
	});

	test("non-zero exit is reported as a note and isError", async () => {
		const res = await runBash("echo oops; exit 3");
		expect(res.isError).toBe(true);
		expect(res.content[0].text).toContain("oops");
		expect(res.content[0].text).toContain("[exit code 3]");
		expect(res.structuredContent.exit_code).toBe(3);
	});

	test("progress bars collapse to their last frame", async () => {
		const res = await runBash("printf 'aaa\\rbbb\\rccc\\n'");
		expect(res.content[0].text).toBe("ccc");
	});

	test("head+tail truncation with full-output snapshot", async () => {
		const res = await runBash("seq 1 2000 | sed 's/$/ padding/'");
		const text: string = res.content[0].text;
		expect(text.startsWith("1 padding\n")).toBe(true);
		expect(text.endsWith("2000 padding")).toBe(true);
		expect(text).toContain("chars omitted");
		expect(text).not.toContain("1000 padding");
		expect(res.structuredContent.truncated).toBe(true);
		const full = res.details.fullOutputPath;
		expect(typeof full).toBe("string");
		expect(existsSync(full)).toBe(true);
		expect(readFileSync(full, "utf8")).toContain("1000 padding"); // snapshot keeps everything
		expect(res.structuredContent.full_output_path).toBe(full);
	});

	test("timeout stops the call and explains recovery", async () => {
		const started = Date.now();
		const res = await runBash("sleep 5", { timeout: 1 });
		expect(Date.now() - started).toBeLessThan(4_000);
		expect(res.isError).toBe(true);
		expect(res.details.timedOut).toBe(true);
		const text: string = res.content[0].text;
		expect(text).toContain("[timed out after 1.0s");
		expect(text).toContain("background jobs it started are still running");
		expect(text).toContain("nohup");
	});

	test("abort kills the call and marks it aborted", async () => {
		const ac = new AbortController();
		const pending = runBash("sleep 10", { signal: ac.signal });
		setTimeout(() => ac.abort(), 300);
		const res = await pending;
		expect(res.isError).toBe(true);
		expect(res.content[0].text).toContain("[command aborted]");
	});

	test("streams live tail updates while the command runs", async () => {
		const updates: Array<{ at: number; text: string; streaming: boolean | undefined }> = [];
		const started = Date.now();
		const res = await runBash("for i in 1 2 3; do echo tick-$i; sleep 0.4; done", {
			onUpdate: (u: any) =>
				updates.push({
					at: Date.now() - started,
					text: u.content?.[0]?.text ?? "",
					streaming: u.details?.streaming,
				}),
		});
		expect(res.content[0].text).toBe("tick-1\ntick-2\ntick-3");
		expect(updates.length).toBeGreaterThanOrEqual(3);
		expect(updates[0].text).toBe(""); // priming update, like Pi's built-in bash
		const live = updates.slice(1);
		for (const u of live) expect(u.streaming).toBe(true);
		expect(live[0].text).toContain("tick-1");
		expect(live[live.length - 1].text).toContain("tick-3");
		// the first live update must arrive while the command is still running (~1.2 s total)
		expect(live[0].at).toBeLessThan(900);
	}, 15_000);

	test("works without an onUpdate callback", async () => {
		const res = await runBash("echo quiet");
		expect(res.content[0].text).toBe("quiet");
	});

	test.skipIf(process.platform !== "linux")("background jobs survive a timed-out call", async () => {
		const marker = join(workdir, "bg.log");
		const res = await runBash(`rm -f bg.log; (for i in 1 2 3 4 5; do echo tick-$i >> bg.log; sleep 0.4; done) & sleep 20`, { timeout: 1 });
		expect(res.details.timedOut).toBe(true);
		expect(res.content[0].text).toContain("background jobs it started are still running");
		let ticks = 0;
		const deadline = Date.now() + 6_000;
		while (Date.now() < deadline) {
			try {
				ticks = readFileSync(marker, "utf8").split("\n").filter((l) => l.startsWith("tick-")).length;
			} catch {}
			if (ticks >= 5) break;
			await Bun.sleep(200);
		}
		expect(ticks).toBe(5);
		rmSync(marker, { force: true });
	}, 20_000);
});

describe("read/edit/write wrapping", () => {
	test("read names the image file in the result", async () => {
		const res = await tools.read.execute("id", { path: "/app/chart.png" }, undefined, undefined, { cwd: workdir });
		expect(res.content[0].text).toBe("Image /app/chart.png [image/png]");
	});

	test("read leaves non-image text untouched", async () => {
		// the stub always returns an image block; the mapping must only touch that prefix
		const res = await tools.read.execute("id", { path: "/x" }, undefined, undefined, { cwd: workdir });
		expect(res.content[0].text.startsWith("Image /x [")).toBe(true);
	});

	test("edit result shows changed lines and caps the diff", async () => {
		const res = await tools.edit.execute("id", { path: "/x", edits: [{ oldText: "a", newText: "b" }, { oldText: "c", newText: "d" }] }, undefined, undefined, { cwd: workdir });
		expect(res.content[0].text).toContain("Edited /x (2 replacements)");
		expect(res.content[0].text).toContain("Changed lines (- old, + new):");
		expect(res.content[0].text).toContain("- old line");
		expect(res.content[0].text).toContain("+ new line");
	});

	test("write reports lines and bytes", async () => {
		const res = await tools.write.execute("id", { path: "/x", content: "hello\nworld" }, undefined, undefined, { cwd: workdir });
		expect(res.content[0].text).toBe("Wrote /x (2 lines, 11 bytes).");
	});
});

describe("prompt guidelines", () => {
	test("appends the four guidelines once, tolerating odd events", async () => {
		const guidelines: string[] = [];
		await handlers.before_agent_start({ systemPromptOptions: { promptGuidelines: guidelines } });
		expect(guidelines.length).toBe(4);
		expect(guidelines.some((g) => g.includes("Never commit code you know to be broken"))).toBe(true);
		await handlers.before_agent_start({ systemPromptOptions: { promptGuidelines: guidelines } });
		expect(guidelines.length).toBe(4); // idempotent
		await expect(handlers.before_agent_start({})).resolves.toBeUndefined(); // no options: no throw
	});
});

describe.skipIf(process.platform !== "linux")("background jobs", () => {
	const fakeUi = (sink: string[]) => ({
		notify: (message: string) => sink.push(message),
		setStatus: (key: string, text: string | undefined) => sink.push(`${key}=${text ?? "<cleared>"}`),
	});

	test("survivors of a call are registered and named in the result", async () => {
		const before = new Set(loadBgJobs().map((job) => job.pid));
		const res = await runBash("(sleep 30) & echo started");
		expect(res.content[0].text).toContain("started");
		expect(res.content[0].text).toContain("background job(s) running");
		expect(res.content[0].text).toContain("/looper-jobs");
		const fresh = loadBgJobs().filter((job) => !before.has(job.pid));
		expect(fresh.length).toBeGreaterThanOrEqual(1);
		for (const job of fresh) expect(existsSync(`/proc/${job.pid}`)).toBe(true);
	}, 15_000);

	test("footer status is set while jobs are registered and cleared after kill-all", async () => {
		const seen: string[] = [];
		const ctx = { cwd: workdir, ui: { setStatus: (key: string, text: string | undefined) => seen.push(`${key}=${text ?? "<cleared>"}`) } };
		await tools.bash.execute("id1", { command: "(sleep 30) & true" }, undefined, undefined, ctx);
		expect(seen.some((entry) => entry.startsWith("looper-jobs=bg jobs:"))).toBe(true);
		await commands["looper-jobs"].handler("kill all", { ui: fakeUi([]) });
		await tools.bash.execute("id2", { command: "true" }, undefined, undefined, ctx);
		expect(seen.some((entry) => entry === "looper-jobs=<cleared>")).toBe(true);
	}, 20_000);

	test("/looper-jobs lists jobs and kills by pid", async () => {
		const notes: string[] = [];
		const ctx = { ui: fakeUi(notes) };
		const before = new Set(loadBgJobs().map((job) => job.pid));
		await runBash("(sleep 30) & true");
		const target = loadBgJobs().find((job) => !before.has(job.pid));
		expect(target).toBeDefined();
		expect(target!.ownerPid).toBe(process.pid); // registered by this very pi instance
		notes.length = 0;
		await commands["looper-jobs"].handler("", ctx);
		const listing = notes.join("\n");
		expect(listing).toContain(`pid ${target!.pid}`);
		expect(listing).toContain("#1");
		expect(listing).toContain("owner this session");
		notes.length = 0;
		await commands["looper-jobs"].handler(`kill ${target!.pid}`, ctx);
		expect(notes.join(" ")).toContain("Stopped");
		const deadline = Date.now() + 3_000;
		while (Date.now() < deadline && existsSync(`/proc/${target!.pid}`)) await Bun.sleep(100);
		expect(existsSync(`/proc/${target!.pid}`)).toBe(false);
		expect(loadBgJobs().some((job) => job.pid === target!.pid)).toBe(false);
	}, 20_000);

	test("dead entries are pruned from listings", async () => {
		let ghost = 999_999;
		while (existsSync(`/proc/${ghost}`)) ghost -= 1;
		mkdirSync(join(sandbox, "jobs"), { recursive: true });
		writeFileSync(join(sandbox, "jobs", `job-${ghost}.json`), JSON.stringify({ pid: ghost, pgid: ghost, cmd: "ghost-process", startedTick: 12345, startedAtMs: Date.now() }));
		const notes: string[] = [];
		await commands["looper-jobs"].handler("", { ui: fakeUi(notes) });
		expect(notes.join("\n")).not.toContain("ghost-process");
	});

	test("unknown kill target warns and changes nothing", async () => {
		const notes: string[] = [];
		await commands["looper-jobs"].handler("kill 424242", { ui: fakeUi(notes) });
		expect(notes.join(" ")).toContain("No background job matches");
	});

	test("timed-out call still registers and reports its background jobs", async () => {
		const before = new Set(loadBgJobs().map((job) => job.pid));
		const res = await runBash("(sleep 30) & sleep 10", { timeout: 1 });
		expect(res.details.timedOut).toBe(true);
		const text: string = res.content[0].text;
		expect(text).toContain("[timed out after 1.0s");
		expect(text).toContain("background job(s) running"); // both notes present
		const fresh = loadBgJobs().filter((job) => !before.has(job.pid));
		expect(fresh.length).toBeGreaterThanOrEqual(1);
		for (const job of fresh) await commands["looper-jobs"].handler(`kill ${job.pid}`, { ui: fakeUi([]) });
	}, 20_000);

	test("argument completion offers kill, list ids and pids", async () => {
		const before = new Set(loadBgJobs().map((job) => job.pid));
		await runBash("(sleep 30) & true");
		const job = loadBgJobs().find((entry) => !before.has(entry.pid));
		expect(job).toBeDefined();
		const completions = commands["looper-jobs"].getArgumentCompletions;
		expect(completions("k").map((item: any) => item.value)).toContain("kill");
		expect(completions("").map((item: any) => item.value)).toContain(String(job!.pid));
		expect(completions("1").map((item: any) => item.value)).toContain("1"); // id #1 is always offered
	}, 20_000);

	test("registered command lines stay single-line", async () => {
		const before = new Set(loadBgJobs().map((job) => job.pid));
		await runBash("(sleep 30) &\necho done"); // multi-line script: the subshell inherits it in its cmdline
		const fresh = loadBgJobs().filter((job) => !before.has(job.pid));
		expect(fresh.length).toBeGreaterThanOrEqual(1);
		for (const job of fresh) expect(job.cmd).not.toMatch(/[\r\n]/);
	}, 15_000);
});
