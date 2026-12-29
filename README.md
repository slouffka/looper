# Looper

<p align="center">
  <img src="assets/looper.jpeg" alt="looper" width="256">
</p>

> **Experimental.** This extension replaces Pi's core tools (`bash`, `read`, `edit`, `write`)
> and appends prompt guidelines, so it can change agent behavior in ways that are not fully
> predictable. Stable operation is **not guaranteed** — test it in a disposable project first,
> and remove the extension if the agent misbehaves.

A hardening layer for Pi's four core tools (`bash`, `read`, `edit`, `write`), built from the
findings in the [Harness Leaderboard](https://huggingface.co/spaces/harness-hub/harness-leaderboard)
trajectories, as published by Hugging Face in [oppi](https://github.com/huggingface/oppi) — but
tuned for an **interactive + autonomous** workflow instead of leaderboard runs.

Oppi replaces Pi's whole system prompt and ships for Pi 1.2.0. Looper keeps Pi 1.10's prompt
(cache-friendly, works interactively) and only replaces the tools, adding four prompt guidelines.

## What looper changes

| Area | Behavior |
| --- | --- |
| `bash` timeout | Default 300 s (`LOOPER_BASH_TIMEOUT`), stated in the tool description and the prompt. A hung call can no longer eat the whole budget. |
| `bash` timeout kill | Linux sends SIGINT to the group, then SIGKILL to remaining foreground processes. Background jobs that ignore SIGINT keep running. On Windows a timeout stops the command tree, including background jobs. |
| `bash` abort | Esc stops the whole process group on Unix and the command tree on Windows. |
| `bash` output plumbing | stdout/stderr go to a file, not a pipe: a chatty background job can neither block the call nor die of SIGPIPE. |
| `bash` output shaping | Output over 12 000 chars (`LOOPER_MAX_OUTPUT_CHARS`) keeps 1/3 head + 2/3 tail, cut on line boundaries, with counts, the saved full-output path, and `grep -n` / `sed -n` hints. Carriage-return progress bars collapse to their last frame. The output file is streamed, never held whole: only the head+tail slices the result keeps stay in memory. Outputs over 64 MiB skip the exact-count pass: byte-level head/tail slices on line boundaries, and the marker reports an approximate size instead of line numbers. |
| `bash` live output | While the command runs, a rolling tail of its output streams into the TUI (throttled snapshots of the output file, progress bars collapsed); the returned result replaces it on completion. |
| background jobs visible | When a call ends, its process group is scanned (Linux `/proc`): survivors that ignore SIGINT are registered under `LOOPER_JOBS_DIR`, counted in the footer (`bg jobs: N — /looper-jobs`), and named in the result. `/looper-jobs` lists them (id, pid, owner session, uptime, command); `kill <id\|pid>` or `kill all` stops them. |
| `bash` results | Timeout/exit notes tell the model what happened and how to recover. On Windows they suggest a larger `timeout`. Runs ≥ 30 s report their duration. |
| `read` | Pi's read, but an image result names its file (`Image /app/chart.png [image/png]` instead of `Read image file [image/png]`). |
| `edit` | Pi's multi-edit, but the result shows the changed lines (diff capped at 3 000 chars) instead of a bare "Successfully replaced" — fewer re-reads. |
| `write` | The result reports lines and bytes written. |
| arguments | Common aliases are accepted (`cmd`, `script`, `file_path`, `filename`, `old_string`, `new_string`, `timeoutSeconds`, `contents`, ...). A missing required argument fails with a message listing **every** parameter the tool takes. |
| system prompt | Four guidelines supplement Pi's prompt. Prefer task and file facts over assumptions. Use `nohup ... &` for long jobs on Unix or increase the timeout on Windows. Proceed and report low-risk reversible choices. Never commit known-broken code. |

Kept from Pi: reasoning replay, sessions, compaction, the read tool's limits and its text-only
notice, edit matching and errors, structured bash results for codemode (`output`, `exit_code`,
`wall_time_seconds`, `full_output_path`).

## Settings (environment)

| Variable | Default | Meaning |
| --- | --- | --- |
| `LOOPER_BASH_TIMEOUT` | `300` | Default bash timeout in seconds (max 24 h per call). |
| `LOOPER_MAX_OUTPUT_CHARS` | `12000` | Output length before head+tail truncation kicks in. |
| `LOOPER_OUTPUT_DIR` | `/tmp/looper-output` on Unix, `%TEMP%\looper-output` on Windows | Where full command output is saved. Snapshots older than a day are removed automatically. |
| `LOOPER_BASH_PATH` | Pi shell discovery | Optional Windows path to Git's `bin\bash.exe`, useful for nonstandard installs. |
| `LOOPER_JOBS_DIR` | `/tmp/looper-jobs` | Where background jobs are registered — one JSON file per job (`job-<pid>.json`), safe across concurrent pi sessions. |

## Install

```sh
# personal install (clones the repo; looper.ts loads via its pi manifest)
pi install git:github.com/slouffka/looper

# project scope (.pi/settings.json, loads after project trust is granted)
pi install --local git:github.com/slouffka/looper

# one-off trial without touching settings
pi -e git:github.com/slouffka/looper
```

Manage with `pi list`; update with `pi update git:github.com/slouffka/looper`
(or `pi update --extensions` for all packages); remove with
`pi remove git:github.com/slouffka/looper`.

Single-file copy still works:

```sh
cp looper.ts ~/.pi/agent/extensions/looper.ts   # global
cp looper.ts .pi/extensions/looper.ts           # per project
pi -e /path/to/looper.ts                        # one-off
```

### Windows

Install [Git for Windows](https://gitforwindows.org/) and run the same `pi install` command
from PowerShell. Looper uses Pi's shell discovery for Git Bash. Commands use Bash syntax even
when you start Pi from PowerShell. For a custom Git installation, set the executable path
before launching Pi.

```powershell
$env:LOOPER_BASH_PATH = 'D:\Tools\Git\bin\bash.exe'
pi -e .\looper.ts
```

Windows uses `taskkill /T /F` on timeout and Esc. Both stop the shell and its descendants,
including jobs started with `&`. The Linux job registry and `/looper-jobs` are unavailable
in native Windows sessions. To use Linux job control, launch Pi inside WSL with Linux Bash.
The Windows WSL launcher (`System32\bash.exe`) cannot provide this control to native Pi.

## Tests

`bun test` runs `test/looper.test.ts` — no model, network, or Pi install needed (Pi's host imports
are mocked; the bash tool itself runs for real). Coverage: argument aliases and missing-argument
errors, exit codes, timeout and abort behavior, background-job survival across a timed-out call
(Linux), process-tree kill, pid-reuse guard, output cap on huge outputs, progress-bar collapsing,
head+tail truncation with full-output snapshot, live streaming with multi-byte text, snapshot GC,
edit diff output, write reporting, and prompt guideline injection.

CI runs the suite on Linux, macOS and Windows. Windows tests use a real Git Bash and check
that timeout and abort also stop descendants. Set `LOOPER_BASH_PATH` when your Git Bash is
outside `%ProgramFiles%\Git\bin`.

Also verified end-to-end against Pi 1.10.0 (`pi -e ./looper.ts --mode json`): partial
`tool_execution_update` events stream while a command runs, and the final result is unchanged.

## Background jobs

Jobs started with `&` that outlive their bash call are no longer silent. On Linux each call's process
group is scanned when the call ends; survivors that ignore SIGINT (what bash gives async jobs) are
registered under `LOOPER_JOBS_DIR` — one JSON file per job, so several pi sessions at once never
overwrite each other: a dev server left by a paused project stays visible (and killable) from your
other sessions. They become visible three ways:

- the footer shows a counter (`bg jobs: 2 — /looper-jobs`) while any are registered;
- the tool result that left them names each pid and command;
- `/looper-jobs` lists them (`#id`, pid, owner — this session or the pi that left it — uptime, command), with argument completion.

```
/looper-jobs                 # list
/looper-jobs kill 2          # stop job #2 (list id or raw pid both work)
/looper-jobs kill all        # stop everything registered
```

Stopping is SIGTERM with a 2 s grace, then SIGKILL — to the job's whole process tree, so children are never orphaned. Dead entries are pruned automatically (the
process is gone, is a zombie, or its pid was reused — starttime is verified, and a reused pid is never signalled). The footer counter
refreshes on bash calls and `/looper-jobs` invocations, not continuously.

## Known limitations

- Background-job detection and the `/looper-jobs` registry require Linux `/proc`. Detection depends
  on SIGINT being ignored. Some Bash versions reset SIGINT for a single-command subshell such as
  `(sleep 30) &`. Prefer `sleep 30 &` for that case.
- Jobs that leave their process group (`setsid`, double-fork daemons) are not tracked — the scan
  only sees members of the call's own group.
