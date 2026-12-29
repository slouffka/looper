/**
 * looper test suite (bun test, no model/network/Pi install needed).
 *
 * Pi's host imports are mocked before looper.ts loads; the bash tool itself runs for real
 * (runShell only uses node builtins), so execution, timeout, background-job, truncation, and
 * streaming behavior are covered end-to-end. read/edit/write test looper's wrapping logic
 * against thin stub bases.
 */
import { afterAll, describe, expect, test, mock } from "bun:test";
import { spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

// Any property access or call returns the stub itself; only the shape matters here
// (parameters are never validated in these tests, requireArgs builds its own records).
const typeStub: any = new Proxy(function () {} as any, {
	get: (_t, prop) => (prop === "toString" ? () => "stub" : typeStub),
	apply: () => typeStub,
});

// cwd each stub base was created with (for the ctx.cwd-honoring test)
const seenCwds: Record<string, string[]> = {};

function fakeBase(name: string, cwd?: string) {
	if (cwd !== undefined) (seenCwds[name] ||= []).push(cwd);
	return {
		name,
		label: name,
		description: `${name} (test stub)`,
		parameters: {} as any,
		async execute(_id: string, params: any) {
			if (name === "read") {
				const isImage = typeof params?.path === "string" && /\.(png|jpe?g|gif|webp|bmp)$/i.test(params.path);
				if (isImage) {
					const image = { type: "image", mimeType: "image/png", data: "aW1hZ2U=" };
					const note = params.path === "[named].png" ? "Read image file [named].png [image/png]" : "Read image file [image/png]\n[resize hint]";
					return { content: [{ type: "text", text: note }, image], structuredContent: { ...image, note }, details: undefined };
				}
				const text = params.path === "notes.txt" ? "Read image file [image/png]\nTranscript" : "plain text content";
				return { content: [{ type: "text", text }], structuredContent: text, details: undefined };
			}
			if (name === "edit") {
				const filler = "- removed line\n+ added line\n".repeat(150); // > EDIT_SNIPPET_CHARS, exercises the diff cap
				return { content: [{ type: "text", text: "ok" }], details: { diff: `- old line\n+ new line\n${filler}` }, isError: false };
			}
			return { content: [], details: {}, isError: false }; // write
		},
	};
}

mock.module("@earendil-works/pi-coding-agent", () => ({
	// Match Pi's Windows env transport. Exercise the real Git Bash and taskkill executables.
	SHELL_COMMAND_ENV_VAR: "PI_BASH_COMMAND",
	getShellConfig: (path?: string) => ({
		shell: path || join(process.env.ProgramFiles!, "Git", "bin", "bash.exe"),
		args: ["-c", 'eval -- "$PI_BASH_COMMAND"'],
		commandTransport: "env",
	}),
	createReadToolDefinition: (cwd: string) => fakeBase("read", cwd),
	createEditToolDefinition: (cwd: string) => ({
		...fakeBase("edit", cwd),
		// Pi appends a legacy top-level replacement to the recognized edits array.
		prepareArguments(args: any) {
			if (typeof args?.oldText !== "string" || typeof args.newText !== "string") return args;
			const { oldText, newText, edits, ...rest } = args;
			return { ...rest, edits: [...(Array.isArray(edits) ? edits : []), { oldText, newText }] };
		},
	}),
	createWriteToolDefinition: (cwd: string) => fakeBase("write", cwd),
}));
mock.module("typebox", () => ({ Type: typeStub }));

// Isolate the registry/output dirs before looper.ts reads them at import time.
const sandbox = mkdtempSync(join(tmpdir(), "looper-test-"));
process.env.LOOPER_JOBS_DIR = join(sandbox, "jobs");
process.env.LOOPER_OUTPUT_DIR = join(sandbox, "user's output");

const { default: looper, collapseCarriageReturns, truncateMiddle, loadBgJobs, gcStaleSnapshots, isSameAliveJob } = await import("../looper");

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

	test("truncateMiddle edges: empty, exact fit, one giant line, tiny limit", () => {
		expect(truncateMiddle("", 10)).toEqual({ text: "", truncated: false });
		const exact = "a".repeat(50);
		expect(truncateMiddle(exact, 50)).toEqual({ text: exact, truncated: false });
		// a single 10k line with a 100 limit: cut inside the line, head+tail both present
		const oneLine = "x".repeat(10_000);
		const res = truncateMiddle(oneLine, 100);
		expect(res.truncated).toBe(true);
		expect(res.text).toContain("chars omitted");
		expect(res.text.length).toBeLessThanOrEqual(100 + 200); // marker adds bounded slack
		// limit smaller than any useful content: still bounded, still marked
		const tiny = truncateMiddle(oneLine, 5);
		expect(tiny.truncated).toBe(true);
		expect(tiny.text.length).toBeLessThan(300);
	});

	test("collapseCarriageReturns edges: empty and CR-only", () => {
		expect(collapseCarriageReturns("")).toBe("");
		expect(collapseCarriageReturns("\r")).toBe("");
		expect(collapseCarriageReturns("\r\r\r")).toBe("");
	});

	test.skipIf(process.platform !== "linux")("isSameAliveJob: alive self, reused tick, missing pid", () => {
		const self = { pid: process.pid, pgid: process.pid, cmd: "self", startedTick: 0, startedAtMs: Date.now() };
		// real startedTick of this process from /proc, then a wrong one on purpose
		const stat = readFileSync(`/proc/${process.pid}/stat`, "utf8");
		const realTick = Number(stat.slice(stat.lastIndexOf(")") + 2).split(" ")[19]);
		expect(isSameAliveJob({ ...self, startedTick: realTick })).toBe(true);
		expect(isSameAliveJob({ ...self, startedTick: realTick + 1 })).toBe(false); // pid reused
		expect(isSameAliveJob({ ...self, pid: 999_999, startedTick: realTick })).toBe(false); // gone
	}, 10_000);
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

	test("edit resolves aliases in singleton and JSON-encoded edits", () => {
		const item = { old_string: "alpha", new_str: "" };
		for (const edits of [item, JSON.stringify(item), JSON.stringify([item])]) {
			expect(tools.edit.prepareArguments({ file: "a.txt", edits })).toEqual({
				path: "a.txt",
				edits: [{ oldText: "alpha", newText: "" }],
			});
		}
		expect(item).toEqual({ old_string: "alpha", new_str: "" });
	});

	test("edit keeps the nested replacement when Pi appends a top-level edit", () => {
		const args = { path: "a.txt", old_string: "alpha", new_string: "x", edits: { old_string: "beta", new_string: "y" } };
		expect(tools.edit.prepareArguments(args)).toEqual({
			path: "a.txt",
			edits: [{ oldText: "beta", newText: "y" }, { oldText: "alpha", newText: "x" }],
		});
	});

	test("edit rejects malformed lists before Pi can apply only the top-level edit", () => {
		for (const edits of ["[{", "null", 7]) {
			expect(() => tools.edit.prepareArguments({ path: "a.txt", edits, old: "a", new: "b" })).toThrow(/edits/);
		}
		expect(() => tools.edit.prepareArguments({ edits: "[{" })).toThrow(/missing required argument "path".*edit takes:/);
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

	test("stdout and stderr are combined in order", async () => {
		const res = await runBash("echo out; echo err >&2; echo more");
		const text: string = res.content[0].text;
		expect(text).toContain("out");
		expect(text).toContain("err");
		expect(text).toContain("more");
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
		// The displayed commands must work even for a temp directory with spaces and quotes.
		const arg = text.match(/grep -n PATTERN (.*?), or print/)![1];
		const lookup = await runBash(`grep -n '^1000 padding$' ${arg}`);
		expect(lookup.content[0].text).toBe("1000:1000 padding");
	});

	test("huge output is bounded in memory, head+tail kept", async () => {
		// 9 MB single-line output: the file is streamed, never held whole; the result stays small
		const res = await runBash("printf 'prefix:'; head -c 9000000 /dev/zero | tr '\\0' 'x'; printf ':suffix'");
		const text: string = res.content[0].text;
		expect(text.startsWith("prefix:")).toBe(true);
		expect(text.endsWith(":suffix")).toBe(true);
		expect(text).toContain("8988014 chars omitted (lines 1-1 of 1)");
		expect(text.length).toBeLessThan(20_000); // head+tail only, never the whole 9 MB
		expect(res.structuredContent.truncated).toBe(true);
	}, 60_000);

	test("a CR after a multi-megabyte frame restores the preceding lines and their counts", async () => {
		// End the fifth 1 MiB chunk with CR. The next chunk replaces the entire long frame.
		const bytes = 5 * 1024 * 1024 - "top\n".length - 1;
		const res = await runBash(`printf 'top\\n'; head -c ${bytes} /dev/zero | tr '\\0' 'x'; printf '\\rdone\\r\\nend\\r\\r'`);
		expect(res.structuredContent.output).toBe("top\ndone\nend");
		expect(res.structuredContent.truncated).toBe(false);
		expect(res.details.fullOutputPath).toBeUndefined();
	}, 30_000);

	test("output just over the limit truncates with exact counts", async () => {
		// 13 000 chars > 12 000 limit: the marker must report the true omitted count
		const res = await runBash("head -c 13000 /dev/zero | tr '\\0' 'y'");
		const text: string = res.content[0].text;
		expect(text).toMatch(/\[\.\.\. \d+ chars omitted/);
		expect(text.length).toBeLessThan(13_500);
		expect(res.structuredContent.truncated).toBe(true);
	}, 30_000);

	test("output just under the limit is returned whole", async () => {
		const res = await runBash("head -c 11999 /dev/zero | tr '\\0' 'z'");
		expect(res.content[0].text).toBe("z".repeat(11999));
		expect(res.structuredContent.truncated).toBe(false);
	}, 30_000);

	test("huge output takes the fast path: no full pass, approximate marker", async () => {
		// 70 MB > FAST_PATH_BYTES: byte-level head/tail only, "~70 MB omitted" marker
		const res = await runBash("head -c 70000000 /dev/zero | tr '\\0' 'w'");
		const text: string = res.content[0].text;
		expect(text).toContain("~70 MB omitted");
		expect(text.length).toBeLessThan(20_000);
		expect(res.structuredContent.truncated).toBe(true);
		expect(existsSync(res.details.fullOutputPath)).toBe(true);
	}, 60_000);

	test("huge output retains both ends of a long line between two newlines", async () => {
		// The 4,000 / 8,000 character cuts each fall in the middle of a surrogate pair.
		const res = await runBash("printf 'header\\n%03992d🚀' 0; head -c 70000000 /dev/zero | tr '\\0' 'x'; printf '🚀%07995dend\\n' 0");
		const output = res.structuredContent.output;
		expect(output.startsWith("header\n000")).toBe(true);
		expect(output.endsWith("000end\n")).toBe(true);
		expect(Buffer.from(output).toString("utf8")).toBe(output);
		expect(output).toContain("~70 MB omitted");
		expect(output.length).toBeLessThan(20_000);
	}, 60_000);

	test("huge CR output that collapses small is NOT marked truncated (review bug 2)", async () => {
		// 20 000 progress frames: raw output is ~240 KB, collapsed output is one short line.
		// The old code flagged truncated:true and saved a full snapshot for this; now it must not.
		const res = await runBash("for i in $(seq 1 20000); do printf 'progress %d\\r' $i; done");
		expect(res.content[0].text).toContain("progress 20000");
		expect(res.structuredContent.truncated).toBe(false);
		expect(res.details.fullOutputPath).toBeUndefined();
		expect(res.structuredContent.output).toBe(res.content[0].text); // capped output, not raw
	}, 30_000);

	test("timeout stops the call and explains recovery", async () => {
		const started = Date.now();
		const res = await runBash("sleep 5", { timeout: 1 });
		expect(Date.now() - started).toBeLessThan(4_000);
		expect(res.isError).toBe(true);
		expect(res.details.timedOut).toBe(true);
		const text: string = res.content[0].text;
		expect(text).toContain("[timed out after 1.0s");
		if (process.platform === "win32") {
			expect(text).toContain("entire command tree");
			expect(text).not.toContain("still running");
			return;
		}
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

	test("a cancellation before launch cannot run the command", async () => {
		const marker = join(workdir, "should-not-exist");
		for (const beforeCall of [true, false]) {
			const ac = new AbortController();
			const reason = new Error("cancelled before launch");
			if (beforeCall) ac.abort(reason);
			const pending = runBash("echo ran > should-not-exist", {
				signal: ac.signal,
				// Pi can cancel synchronously during the initial empty update, too.
				onUpdate: () => ac.abort(reason),
			});
			await expect(pending).rejects.toThrow(reason);
			expect(existsSync(marker)).toBe(false);
		}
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

	test("live stream keeps multi-byte characters intact (no U+FFFD)", async () => {
		const updates: string[] = [];
		const res = await runBash("for i in 1 2 3; do echo 'привет мир 🚀'; sleep 0.3; done", {
			onUpdate: (u: any) => updates.push(u.content?.[0]?.text ?? ""),
		});
		expect(res.content[0].text).toContain("привет мир 🚀");
		for (const u of updates) expect(u).not.toContain("\uFFFD");
	}, 15_000);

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

describe.skipIf(process.platform !== "win32")("Windows Git Bash", () => {
	test("keeps long multiline commands intact and runs them in the requested cwd", async () => {
		const res = await runBash(`# ${"x".repeat(10_000)}\nprintf '%s' 'Привет 🚀' > "hello world.txt"\ncat "hello world.txt"`);
		expect(res.structuredContent.output).toBe("Привет 🚀");
		expect(readFileSync(join(workdir, "hello world.txt"), "utf8")).toBe("Привет 🚀");
		expect(commands["looper-jobs"]).toBeUndefined();
	});

	for (const reason of ["abort", "timeout"]) {
		test(`${reason} stops descendants as well as the shell`, async () => {
			const ac = new AbortController();
			const marker = `leaked-${reason}`;
			const res = await runBash(`(echo ready; sleep 2; echo leaked > ${marker}) & wait`, {
				signal: ac.signal,
				timeout: reason === "timeout" ? 1 : 5,
				onUpdate: (u) => {
					if (reason === "abort" && u.content[0]?.text.includes("ready")) ac.abort();
				},
			});
			expect(res.structuredContent.output).toContain("ready");
			expect(res.content[0].text).toContain(reason === "abort" ? "[command aborted]" : "[timed out");
			expect(res.content[0].text).not.toContain("taskkill failed");
			await Bun.sleep(2200);
			expect(existsSync(join(workdir, marker))).toBe(false);
		}, 10_000);
	}
});

describe("read/edit/write wrapping", () => {
	test("read names the image literally in both notes and keeps hints and image data", async () => {
		const res = await tools.read.execute("id", { path: "/app/$&.png" }, undefined, undefined, { cwd: workdir });
		const note = "Image /app/$&.png [image/png]\n[resize hint]";
		expect(res.content[0].text).toBe(note);
		expect(res.content[1]).toEqual({ type: "image", mimeType: "image/png", data: "aW1hZ2U=" });
		expect(res.structuredContent).toEqual({ ...res.content[1], note });
	});

	test("read preserves a transcript that starts with Pi's image header", async () => {
		const res = await tools.read.execute("id", { path: "notes.txt" }, undefined, undefined, { cwd: workdir });
		expect(res.content[0].text).toBe("Read image file [image/png]\nTranscript");
		expect(res.structuredContent).toBe(res.content[0].text);
	});

	test("read keeps Pi's already named image notes", async () => {
		const res = await tools.read.execute("id", { path: "[named].png" }, undefined, undefined, { cwd: workdir });
		expect(res.content[0].text).toBe("Read image file [named].png [image/png]");
		expect(res.structuredContent.note).toBe(res.content[0].text);
	});

	test("read leaves non-image text untouched", async () => {
		// the stub returns a plain-text block for non-image paths; the mapping must not touch it
		const res = await tools.read.execute("id", { path: "/x" }, undefined, undefined, { cwd: workdir });
		expect(res.content[0].text).toBe("plain text content");
	});

	test("edit result shows changed lines and caps the diff", async () => {
		const res = await tools.edit.execute("id", { path: "/x", edits: [{ oldText: "a", newText: "b" }, { oldText: "c", newText: "d" }] }, undefined, undefined, { cwd: workdir });
		expect(res.content[0].text).toContain("Edited /x (2 replacements)");
		expect(res.content[0].text).toContain("Changed lines (- old, + new):");
		expect(res.content[0].text).toContain("- old line");
		expect(res.content[0].text).toContain("+ new line");
		expect(res.content[0].text).toContain("[... diff cut"); // the long diff is capped
	});

	test("write reports lines and bytes", async () => {
		const res = await tools.write.execute("id", { path: "/x", content: "hello\nworld" }, undefined, undefined, { cwd: workdir });
		expect(res.content[0].text).toBe("Wrote /x (2 lines, 11 bytes).");
	});

	test("read/edit/write honor a ctx.cwd that changed since registration", async () => {
		// registration captured process.cwd(); a later call with a different ctx.cwd must recreate the base there
		await tools.read.execute("id", { path: "/x" }, undefined, undefined, { cwd: workdir });
		await tools.edit.execute("id", { path: "/x", edits: [{ oldText: "a", newText: "b" }] }, undefined, undefined, { cwd: workdir });
		await tools.write.execute("id", { path: "/x", content: "c" }, undefined, undefined, { cwd: workdir });
		for (const name of ["read", "edit", "write"]) {
			const seen = seenCwds[name] ?? [];
			expect(seen.at(-1)).toBe(workdir);
		}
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

	// Use plain async commands for the registry tests. Bash 5.2 can reset SIGINT when it
	// optimizes a single-command subshell like (sleep 30) &, unlike Bash 5.3.
	test("survivors of a call are registered and named in the result", async () => {
		const before = new Set(loadBgJobs().map((job) => job.pid));
		const res = await runBash("sleep 30 & echo started");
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
		await tools.bash.execute("id1", { command: "sleep 30 & true" }, undefined, undefined, ctx);
		expect(seen.some((entry) => entry.startsWith("looper-jobs=bg jobs:"))).toBe(true);
		await commands["looper-jobs"].handler("kill all", { ui: fakeUi([]) });
		await tools.bash.execute("id2", { command: "true" }, undefined, undefined, ctx);
		expect(seen.some((entry) => entry === "looper-jobs=<cleared>")).toBe(true);
	}, 20_000);

	test("/looper-jobs lists jobs and kills by pid", async () => {
		const notes: string[] = [];
		const ctx = { ui: fakeUi(notes) };
		const before = new Set(loadBgJobs().map((job) => job.pid));
		await runBash("sleep 30 & true");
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
		const res = await runBash("sleep 30 & sleep 10", { timeout: 1 });
		expect(res.details.timedOut).toBe(true);
		const text: string = res.content[0].text;
		expect(text).toContain("[timed out after 1.0s");
		expect(text).toContain("background job(s) running"); // both notes present
		const fresh = loadBgJobs().filter((job) => !before.has(job.pid));
		expect(fresh.length).toBeGreaterThanOrEqual(1);
		for (const job of fresh) await commands["looper-jobs"].handler(`kill ${job.pid}`, { ui: fakeUi([]) });
	}, 20_000);

	test("argument completion offers runnable kill commands", async () => {
		const before = new Set(loadBgJobs().map((job) => job.pid));
		await runBash("sleep 30 & true");
		const job = loadBgJobs().find((entry) => !before.has(entry.pid));
		expect(job).toBeDefined();
		const id = loadBgJobs().findIndex((entry) => entry.pid === job!.pid) + 1;
		const completions = commands["looper-jobs"].getArgumentCompletions;
		const values = (prefix: string) => completions(prefix).map((item: any) => item.value);
		expect(values("k")).toContain("kill");
		expect(values("kill ")).toContain(`kill ${id}`); // id completion is directly runnable
		expect(values("kill ")).toContain(`kill ${job!.pid}`);
		expect(values("kill ")).toContain("kill all");
	}, 20_000);

	test("registered command lines stay single-line", async () => {
		const before = new Set(loadBgJobs().map((job) => job.pid));
		await runBash("(sleep 30 & wait) &\necho done"); // keep the subshell and its multi-line cmdline alive
		const fresh = loadBgJobs().filter((job) => !before.has(job.pid));
		expect(fresh.length).toBeGreaterThanOrEqual(1);
		for (const job of fresh) expect(job.cmd).not.toMatch(/[\r\n]/);
	}, 15_000);

	// finds a live pid whose cmdline contains `needle`, or undefined
	const findByCmd = (needle: string): number | undefined => {
		for (const entry of readdirSync("/proc")) {
			if (!/^\d+$/.test(entry)) continue;
			try {
				if (readFileSync(`/proc/${entry}/cmdline`, "utf8").includes(needle)) return Number(entry);
			} catch {}
		}
		return undefined;
	};

	test("kill takes the job's whole process tree, not just its pid", async () => {
		// a waiting subshell job with two sleeping children: killing the job must not orphan them
		// (the subshell stays alive on `wait`, so the registration cannot race it into a zombie)
		const before = new Set(loadBgJobs().map((job) => job.pid));
		await runBash("(sleep 48 & sleep 49 & wait) & echo started");
		const job = loadBgJobs().find((entry) => !before.has(entry.pid) && entry.cmd.includes("wait"));
		expect(job).toBeDefined();
		await commands["looper-jobs"].handler(`kill ${job!.pid}`, { ui: fakeUi([]) });
		const deadline = Date.now() + 3_000;
		while (Date.now() < deadline && (existsSync(`/proc/${job!.pid}`) || findByCmd("sleep 48") !== undefined || findByCmd("sleep 49") !== undefined)) await Bun.sleep(100);
		expect(existsSync(`/proc/${job!.pid}`)).toBe(false);
		expect(findByCmd("sleep 48")).toBeUndefined(); // children died with the job, not orphaned
		expect(findByCmd("sleep 49")).toBeUndefined();
	}, 20_000);

	test("kill escalates a TERM-ignoring child after its wrapper exits", async () => {
		// The wrapper exits on TERM. Its child then belongs to a different parent, so
		// looking up the wrapper's descendants again after the grace period misses it.
		const res = await runBash(`
			( (trap '' TERM INT; echo "$BASHPID" > resistant.pid; exec sleep 30) & wait ) &
			echo "$!"
			sleep 30 & echo "$!"
			until [ -s resistant.pid ]; do sleep 0.01; done
		`, { timeout: 3 });
		const [wrapperPid, siblingPid] = res.structuredContent.output.trim().split("\n").map(Number);
		const childPid = Number(readFileSync(join(workdir, "resistant.pid"), "utf8"));
		const jobs = loadBgJobs();
		const child = jobs.find((job) => job.pid === childPid)!;
		const sibling = jobs.find((job) => job.pid === siblingPid)!;
		expect(child).toBeDefined();
		expect(sibling).toBeDefined();
		try {
			await commands["looper-jobs"].handler(`kill ${wrapperPid}`, { ui: fakeUi([]) });
			expect(isSameAliveJob(child)).toBe(false);
			expect(isSameAliveJob(sibling)).toBe(true); // same process group, outside the selected tree
		} finally {
			for (const job of [child, sibling]) if (isSameAliveJob(job)) process.kill(job.pid, "SIGKILL");
			rmSync(join(workdir, "resistant.pid"), { force: true });
		}
	}, 15_000);

	test("kill never signals a job whose pid was reused (stale startedTick)", async () => {
		// a live victim process + a registry entry pointing at it with the WRONG startedTick:
		// the guard must refuse to signal it and prune the stale entry instead
		const victim = spawn("sleep", ["30"], { stdio: "ignore" });
		mkdirSync(join(sandbox, "jobs"), { recursive: true });
		writeFileSync(
			join(sandbox, "jobs", `job-${victim.pid}.json`),
			JSON.stringify({ pid: victim.pid, pgid: victim.pid, cmd: "victim", startedTick: 1, startedAtMs: Date.now() }),
		);
		const notes: string[] = [];
		await commands["looper-jobs"].handler(`kill ${victim.pid}`, { ui: fakeUi(notes) });
		expect(notes.join(" ")).toContain("No background job matches"); // pruned before selection
		expect(existsSync(`/proc/${victim.pid}`)).toBe(true); // victim untouched
		victim.kill("SIGKILL");
	}, 15_000);

	test("abort tears down the whole group, including background jobs (documented)", async () => {
		const ac = new AbortController();
		const pending = runBash("(sleep 46) & sleep 10", { signal: ac.signal });
		setTimeout(() => ac.abort(), 300);
		const res = await pending;
		expect(res.isError).toBe(true);
		expect(res.content[0].text).toContain("[command aborted]");
		const deadline = Date.now() + 3_000;
		while (Date.now() < deadline && findByCmd("sleep 46") !== undefined) await Bun.sleep(100);
		expect(findByCmd("sleep 46")).toBeUndefined(); // abort kills the group, unlike a timeout
	}, 15_000);
});

describe("snapshot cleanup", () => {
	test("gcStaleSnapshots removes only old .full.log files", () => {
		const dir = process.env.LOOPER_OUTPUT_DIR as string;
		mkdirSync(dir, { recursive: true });
		const stale = join(dir, "run-123-45.full.log");
		const fresh = join(dir, "run-123-46.full.log");
		const keep = ["run-123-47.log", "server.full.log", "run-backup-1.full.log", "app-run-123-45.full.log"];
		const twoDaysAgo = new Date(Date.now() - 48 * 3600 * 1000);
		writeFileSync(fresh, "x");
		for (const path of [stale, ...keep.map((file) => join(dir, file))]) {
			writeFileSync(path, "x");
			utimesSync(path, twoDaysAgo, twoDaysAgo);
		}
		gcStaleSnapshots(24 * 3600 * 1000);
		expect(existsSync(stale)).toBe(false);
		expect(existsSync(fresh)).toBe(true);
		for (const file of keep) expect(readFileSync(join(dir, file), "utf8")).toBe("x");
	});
});
