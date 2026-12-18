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
| `bash` timeout kill | Only the foreground is stopped: SIGINT to the process group (background jobs ignore it), then SIGKILL for what is left. Background jobs keep running — verified: a background job appended 5/5 ticks after a timed-out call. |
| `bash` output plumbing | stdout/stderr go to a file, not a pipe: a chatty background job can neither block the call nor die of SIGPIPE. |
| `bash` output shaping | Output over 12 000 chars (`LOOPER_MAX_OUTPUT_CHARS`) keeps 1/3 head + 2/3 tail, cut on line boundaries, with counts, the saved full-output path, and `grep -n` / `sed -n` hints. Carriage-return progress bars collapse to their last frame. |
| `bash` live output | While the command runs, a rolling tail of its output streams into the TUI (throttled snapshots of the output file, progress bars collapsed); the returned result replaces it on completion. |
| background jobs visible | When a call ends, its process group is scanned (Linux `/proc`): survivors that ignore SIGINT are registered under `LOOPER_JOBS_DIR`, counted in the footer (`bg jobs: N — /looper-jobs`), and named in the result. `/looper-jobs` lists them (id, pid, owner session, uptime, command); `kill <id\|pid>` or `kill all` stops them. |
| `bash` results | Timeout/exit notes tell the model what happened and how to recover (larger `timeout`, or `nohup CMD > /tmp/NAME.log 2>&1 &`). Runs ≥ 30 s report their duration. |
| `read` | Pi's read, but an image result names its file (`Image /app/chart.png [image/png]` instead of `Read image file [image/png]`). |
| `edit` | Pi's multi-edit, but the result shows the changed lines (diff capped at 3 000 chars) instead of a bare "Successfully replaced" — fewer re-reads. |
| `write` | The result reports lines and bytes written. |
| arguments | Common aliases are accepted (`cmd`, `script`, `file_path`, `filename`, `old_string`, `new_string`, `timeoutSeconds`, `contents`, ...). A missing required argument fails with a message listing **every** parameter the tool takes. |
| system prompt | Kept as Pi's. Four guidelines are appended: prefer task/file facts over assumptions; start long jobs with `nohup ... &`; for low-risk reversible choices, proceed and report instead of stopping to ask; never commit known-broken code — a commit is not a checkpoint for broken work, and reverting is not a substitute for fixing. |

Kept from Pi: reasoning replay, sessions, compaction, the read tool's limits and its text-only
notice, edit matching and errors, structured bash results for codemode (`output`, `exit_code`,
`wall_time_seconds`, `full_output_path`).

## Settings (environment)

| Variable | Default | Meaning |
| --- | --- | --- |
| `LOOPER_BASH_TIMEOUT` | `300` | Default bash timeout in seconds (max 24 h per call). |
| `LOOPER_MAX_OUTPUT_CHARS` | `12000` | Output length before head+tail truncation kicks in. |
| `LOOPER_OUTPUT_DIR` | `/tmp/looper-output` | Where full command output is saved. |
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

## Tests

`bun test` runs `test/looper.test.ts` — no model, network, or Pi install needed (Pi's host imports
are mocked; the bash tool itself runs for real). Coverage: argument aliases and missing-argument
errors, exit codes, timeout and abort behavior, background-job survival across a timed-out call
(Linux), progress-bar collapsing, head+tail truncation with full-output snapshot, live streaming
updates, edit diff output, write reporting, and prompt guideline injection.

Also verified end-to-end against Pi 1.10.0 (`pi -e ./looper.ts --mode json`): partial
`tool_execution_update` events stream while a command runs, and the final result is unchanged.

## Background jobs

Jobs started with `&` that outlive their bash call are no longer silent. On Linux each call's process
group is scanned when the call ends; survivors that ignore SIGINT (what bash gives async jobs) are
registered under `LOOPER_BG_DIR` — one JSON file per job, so several pi sessions at once never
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

Stopping is SIGTERM with a 2 s grace, then SIGKILL. Dead entries are pruned automatically (the
process is gone, is a zombie, or its pid was reused — starttime is verified). The footer counter
refreshes on bash calls and `/looper-jobs` invocations, not continuously.

## Known limitations

- Background-job detection and the `/looper-jobs` registry are Linux-only (`/proc`): elsewhere the
  timeout fallback still kills the whole group like Pi's built-in bash, and no jobs are registered.
- Jobs that leave their process group (`setsid`, double-fork daemons) are not tracked — the scan
  only sees members of the call's own group.
