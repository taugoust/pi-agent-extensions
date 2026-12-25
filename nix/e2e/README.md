# End-to-end VM tests

`checks.<system>.e2e-*` boot NixOS VMs that run the real Pi and the extensions the way users get
them, through the Home Manager module, under systemd user and tmux. Everything is offline and needs
no credentials. Each check is one VM, so the set runs in parallel on one builder.

```sh
nix build -L .#checks.x86_64-linux.e2e-subagent
nix flake check   # includes every e2e-* check on Linux
```

## How it works

- `default.nix` is the shared test lib. `mkTest` builds one VM. `checks.nix` lists the checks.
- The VM installs Pi 1.10.0 (the `nixpkgs-pi` production build) and the extensions with
  `programs.pi` from `nix/module.nix`. A specialisation changes one Nix-managed default, so the
  reload scenarios can deploy with `switch-to-configuration` and reload-on-deploy sees a real
  deploy.
- The scripted provider `subagent/tui-worker-test-provider.ts` (`harness-test/mock`) has a driven
  mode behind `PI_E2E_CHANNEL_ROOT`. A conversation that names `E2E_DRIVE:<channel>` writes one
  request file per model call and waits for the driver's reply: text, tool calls, a provider error,
  a delay, or a stream that only ends when aborted. The driver plays the model of every Pi: the
  parent, each worker and Goal coordinators. So every scenario goes through the real tools.
- `driver/e2e.py` is the in-VM driver. `driver/scenarios/*.py` are the scenarios, one small file
  each. `driver/run.py` runs them in order with a fresh tmux server and state for each one, and
  prints a summary with each result and time.

## Rules every scenario checks

- Every tool call finishes or returns an error within its deadline (`DEADLINES` in `e2e.py`, 20 s
  for reads, 45 to 90 s for launches, prompts, cancels, resumes and reaps). A call that doesn't is
  reported as a hang.
- Every job or worker completion wakes its owner within 60 s (`WAKE_DEADLINE`), or a visible error
  reaches it. Wakes are matched by their structured notice (kind, job and child ID), not by words.
- Nothing is refused silently. An error result must carry a reason, and a result must match what
  happened (an accepted prompt arrives, a failed one doesn't).

Scenarios check behaviour, not wording. They never match message prose.

## Checks

| Check               | Scenarios                                                                     |
| ------------------- | ----------------------------------------------------------------------------- |
| `e2e-subagent`      | single, parallel and chain, worktree, foreground, prompt modes, cancel+resume |
| `e2e-jobs-guidance` | parent and worker background jobs, request_guidance, notify_parent            |
| `e2e-goals`         | saved Goals: create, start, pause, resume, blocked, complete, clear           |
| `e2e-reload`        | reload-on-deploy mid-run, parent first and worker first                       |
| `e2e-faults`        | SIGSTOP, SIGKILL, silent and slow control socket, parent restart, load + Git  |
| `e2e-bugs`          | one scenario per live bug: #895 #897 #899 #901 #902, regressions #903 #906    |
| `e2e-routing`       | #909, with the accounts and idle-context-warning extensions                   |
| `e2e-fuzz-a/b`      | model-based fuzzing, seeds 1-3 and 4-6                                        |

## Model-based fuzzing

`scenarios/fuzz.py` runs seeded random operations and faults against the real system and checks them
against the Quint system model (`spec/system/system.qnt`), which runs in the Quint REPL
(`driver/quint_oracle.py`) as an oracle. Each seed:

1. Picks a random operation the model allows: launch, end a turn (delivered or provider error),
   start, finish or read a job (parent or worker owned), cancel, resume, prompt, reap, crash.
2. Runs it through the real tools and applies it to the model.
3. Waits for the harness moves the model expects (start, deliver, stop a crashed worker's job, wake
   a job's owner). Each must happen within its deadline.
4. Applies every move the real system makes to the model. A move the model doesn't allow, or an
   observed status that doesn't match the model's phase, fails the seed.

Between operations it injects faults (SIGSTOP of a worker, a slow control socket, CPU load). They
must not make any tool call hang. Each seed writes `fuzz-<seed>.json` with its operations and model
moves. Replay a failing seed with the interactive driver below and `E2E_DEV_ARGS="--seed 7"`.

## Running against another revision

The driver, scenarios and provider always come from this checkout. `against.sh` installs the
extensions of another revision in the VM:

```sh
nix/e2e/against.sh 56432c5c e2e-bugs   # the scenarios against the revision before the fixes
nix/e2e/against.sh pr/910 e2e-routing  # a fetched PR head
```

## Developing scenarios

Build a check's `.driver` and run it outside the sandbox. `E2E_DEV_DRIVER` copies the driver from
the checkout into the VM, so scenario edits need no rebuild. Set `XDG_RUNTIME_DIR` to a private
directory when several drivers run at once, since each starts a VDE switch there.

```sh
nix build --out-link /tmp/e2e-driver .#checks.x86_64-linux.e2e-bugs.driver
mkdir -p /tmp/e2e-out && XDG_RUNTIME_DIR=$(mktemp -d) E2E_DEV_DRIVER=$PWD/nix/e2e/driver \
  E2E_DEV_SCENARIOS="bug_895_error_wake" E2E_DEV_TIMEOUT=3000 \
  /tmp/e2e-driver/bin/nixos-test-driver -o /tmp/e2e-out
```

Results, pane captures, request files and a `trace.jsonl` per scenario end up in
`/tmp/e2e-out/results`.
