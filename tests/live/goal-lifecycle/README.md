# Live Goal lifecycle test

Drives a real Pi through a saved Goal's whole lifecycle with real coordinator and worker models:
start, live cancel, pause, resume after cancel, hard kill and resume, live pause and resume,
completion, and normal reap of every attempt. It fails on the first broken step and keeps the state
for inspection. Each step checks the result, idleness while paused, stray processes and leftover
intents.

The parent Pi uses a scripted model from `e2e-driver.ts`, so every tool call is exact. Subagents
route to `claude-bridge`, where every tier is `claude-haiku-5-5`.

```sh
node tests/live/goal-lifecycle/sequence.mjs "$PWD" my-run
```

Everything runs under a private root in `$XDG_RUNTIME_DIR` with its own HOME, tmux server, state
roots and a copy of the agent settings and extensions. Extensions under test come from the given
checkout. Claude auth is read from the real Claude config and never copied.

| Variable                | Default                                 | Meaning                                                    |
| ----------------------- | --------------------------------------- | ---------------------------------------------------------- |
| `E2E_PI_BIN`            | `pi` on PATH                            | Pi binary to run                                           |
| `E2E_AGENT_SOURCE`      | `$PI_CODING_AGENT_DIR` or `~/.pi/agent` | Agent dir to copy                                          |
| `E2E_CLAUDE_CONFIG_DIR` | `~/.claude`                             | Claude config for claude-bridge auth                       |
| `E2E_RESUME_DELAY_MS`   | `3000`                                  | Test-only delay before resume observes, like a slow parent |
| `E2E_STOP_HANG`         | unset                                   | `1`: Goal stops hang while `ROOT/stop-hangs` exists        |
| `E2E_EVIDENCE_DIR`      | `$TMPDIR/pae-goal-lifecycle`            | Where logs and snapshots go                                |
| `E2E_PARENT_MODEL`      | `e2e/driver` (scripted)                 | A real parent model as `provider/model` instead            |

Stop a kept root with `node tests/live/goal-lifecycle/ctl.mjs ROOT stop`.

`orphan-attempt.mjs` covers a Goal whose coordinator was killed, with a stopped later attempt the
Goal never recorded, as failed resumes leave behind. Resume must launch a new attempt past it.

`failed-resume.mjs` makes one resume fail after it launched a new coordinator, through a test-only
seam. The failed attempt must leave no process, even after `subagent cancel`. The goal must then
resume and pause normally, and every attempt must reap with no process left behind.

`interface.mjs` tests the Goal interface the way a user meets it. The parent is a real haiku model
(`E2E_PARENT_MODEL` defaults to `claude-bridge/claude-haiku-5-5` there) and gets plain prompts and
`/goal` commands. It covers a current goal run to completion, `/goal pause` and `/goal resume`,
`goal_wait` on a background job, `/goal clear`, and a saved goal created, started, paused, resumed,
listed, reaped, updated and deleted by plain request. Checks read files and session state, never the
model's wording. It also checks that every model turn in every session was the parent model.
Scenarios are independent, so one failure does not stop the rest.

`parent-away.mjs` stops the parent Pi while a background worker runs. The worker settles and saves
its report, then its own process ends. When the parent comes back on the same session, the worker
must count as completed with a readable report, not lost.

`quit-during-goal.mjs` starts a current goal on the scripted parent, which never finishes it, so the
goal keeps starting turns. It then sends SIGHUP, as when the terminal or tmux goes away. Pi must
exit within seconds and start at most one more turn.

`pending-worker.mjs` launches five parallel workers so the fifth waits for a free slot. A worktree
reap of an unrelated finished worker must work while it waits, and a prompt to it must be held and
reach it with its task.

`reap-after-complete.mjs` reaps a coordinator the moment it completes, once plainly and once after
pause and resume, then reads the saved Goal's status. It must read complete.

`finished-exit.mjs` checks that a finished background worker ends its process once its report is
saved, then is reaped on its own. Its completion notice carries its summary, its report stays
readable, a prompt starts a new attempt from its session, and no job or process is left behind.

`stuck-pause.mjs` makes a Goal pause time out through a test-only seam (`stop-hang-seam.mjs`): while
`ROOT/stop-hangs` exists, the coordinator's stop never confirms. A second pause must be refused with
the reason the stop isn't proven and the coordinator job to cancel. The test cancels that job, then
the pause must succeed with no intent left, and the goal must resume, pause and reap with no process
left behind. Checks of the refusal's content are recorded and the run goes on, so a run on an older
checkout reports every gap.

`blocked-complete.mjs` gives the coordinator a real external blocker: a file only the user can
create, which never appears. After three checks the coordinator reports the goal blocked with
`goal_blocked`. Once the saved goal reads blocked and the coordinator's process has ended, the
parent completes it with task evidence. It must read complete, and the coordinator must reap with no
process left behind.

`reap-busy-poll.mjs` (#253) puts other sessions' finished, long-read jobs in the shared job store on
a tmux server that accepts clients and never answers, so every probe of them waits for the tmux
timeout. A haiku worker starts a background job, reads its output and finishes. Reaping it must
succeed promptly while the job polls keep probing the hung server, and leave no worker process or
job behind. On main the reap fails with "Background job operations did not finish before cleanup
deadline".

`job-tty.mjs` (#254) starts a probe job from the scripted parent and has a haiku worker start the
same probe. Each job must report its own pane from `tty`, open `/dev/tty` and own the terminal's
foreground, which is what sudo needs to prompt, and keep its exit code. Checks read the jobs' files,
not the model's report. A job with a background child is then cancelled, and its whole process group
must stop. On main `/dev/tty` does not open.

`tests/background-job-lock-stress.mjs` (#265) is not a model test. It runs many sessions as separate
processes doing output, reap, expiry and slow session cleanup on one shared job store, while lock
waiters are killed mid-wait, then reports lock timeouts and leftover lock candidates. Point it at a
compiled background-job directory:
`node tests/background-job-lock-stress.mjs OUT/background-job [seconds] [sessions]`.
