# End-to-end VM tests

`checks.<system>.e2e-*` boot NixOS VMs that run the real Pi and the extensions the way users get
them, through the Home Manager module, under systemd user and tmux. Everything is offline and needs
no credentials. Each check is one VM, so the set runs in parallel on one builder.

```sh
nix build -L .#checks.x86_64-linux.e2e-subagent
nix flake check   # includes every e2e-* check on Linux
```

Run the whole VM set with `--keep-going`, so a real failure does not stop the other checks. Limit
concurrent VMs on a shared builder to avoid CPU contention. Only the reload check builds a deploy
specialization. Scoped source inputs keep result notes from rebuilding runtime bundles.

```sh
time timeout 1800 nix build -L --no-link --keep-going --max-jobs 4 \
  $(nix eval --json .#checks.x86_64-linux --apply builtins.attrNames | \
    jq -r '.[] | select(startswith("e2e-")) | ".#checks.x86_64-linux.\(.)"')
```

## How it works

- `default.nix` is the shared test lib. `mkTest` builds one VM. `checks.nix` lists the checks.
- The VM installs Pi 1.10.0 (the `nixpkgs-pi` production build) and the extensions with
  `programs.pi` from `nix/module.nix`. A specialisation changes one Nix-managed default, so the
  reload scenarios can deploy with `switch-to-configuration` and reload-on-deploy sees a real
  deploy. It also switches the stable extension links between real A and B bundles.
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
| `e2e-jobs-guidance` | parent and worker jobs, guidance, notify_parent, descendant prompt #923       |
| `e2e-goals`         | saved Goals: create, start, pause, resume, blocked, complete, clear           |
| `e2e-reload`        | mid-run reload in both orders, bundle A→B and a waiting coordinator #925      |
| `e2e-faults`        | #896/#900 controls, signals, sockets, parent restart, load and slow Git       |
| `e2e-bugs`          | #894 #895 #897 #899 #901 #902 #929 #934, regressions #903 #906                |
| `e2e-routing`       | #909, with the accounts and idle-context-warning extensions                   |
| `e2e-idle-decision` | #913, a busy status snapshot must not lose the decision                       |
| `e2e-stalls`        | #915 and #918, real quiet/burst/quiet periods and a cancelled queued stall    |
| `e2e-fuzz-1`…`6`    | model-based fuzzing, one replayable seed per VM                               |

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
moves. Replay a failing seed with the interactive driver below and `E2E_DEV_ARGS="--seed 7"`. The
six CI seeds each run 12 steps in a separate check, so a slow seed does not serialize the rest.
`seed-<seed>-result.json` records its result, failure and runtime. Both the result and replay trace
are also printed as `E2E_FUZZ_*_JSON` lines, so failed Nix builds retain them in `nix log`. Pure
model guards are queried in one REPL expression. This keeps the same ordered operation choices
without reparsing each guard.

The runtime publishes a waiting notice when a delivered worker still owns a running job. The Quint
system model has no move for that progress notice. The driver accepts it only in the model's Waiting
phase. It still requires a distinct final delivery after cancellation or completion. The failures in
seeds 1, 3 and 4 are tracked in #920, #931 and #934. They are not expected-failure tests.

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

## Deployed bundle probe

The VM fixture builds real A and B bundles from the tested revision. Only the test-built copies of
`tui-worker-extension.ts` get a passive module-load marker. No production source, policy or guard is
changed. The deploy specialization switches Home Manager's stable extension links from A to B. The
#925 scenario checks the marker after reload, then checks that a coordinator in `goal_wait` still
owns its running child and receives that child's completion. A separate passive marker at
`launchSuccessor` entry lets the resume race prove which boundary it reached. The driver creates
that race only through real process signals and tmux commands.

The VM does not load Paseo or `paseo-bridge-pi`. Bridge reload handoff issues #108/#109 are not
covered here.
