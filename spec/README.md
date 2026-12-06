# Reference models

Each directory here is a Quint model. `system` describes the whole harness at a high level, and the
others each describe one part in detail. A model describes how that part should behave. It is
checked on its own, and its differential tests replay model traces against the real code to find
where the two disagree.

| Model                                  | What it covers                                                                    |
| -------------------------------------- | --------------------------------------------------------------------------------- |
| [system](system/README.md)             | The whole system in the user's terms: workers, jobs, worktrees, Goals and Paseo   |
| [lifecycle](lifecycle/README.md)       | Subagent attempts, the saved Goal, worktrees, background jobs and worker requests |
| [verification](verification/README.md) | Runtime verification gates, their jobs, accepted delivery and reap                |
| [launch](launch/README.md)             | The worker launch commit: lock, intent, gate, manifest and name claim             |
| [job-store](job-store/README.md)       | The background-job store across Pi processes: locks, results and removal          |
| [delivery](delivery/README.md)         | Quiet-state wake delivery and the guidance brokers                                |

## Running them

Run everything, like a test suite:

```sh
nix run .#spec
```

That runs every model's checks, then its differential tests, against the working tree, and ends with
a summary. Narrow it down:

```sh
nix run .#spec -- lifecycle            # one model
nix run .#spec -- --model              # model checks only
nix run .#spec -- --diff               # differential tests only
```

`nix flake check` runs the same suites as separate checks, `spec-<model>` and `spec-<model>-diff`.
In the nix sandbox the differential tests that need tmux or a Pi binary are skipped.

## Testing more deeply

The default differential run is sized for `nix flake check`. Two slower modes look harder:

```sh
nix run .#spec -- --long               # many more and longer traces, with a fresh random seed
nix run .#spec -- --sensitivity        # plant known bugs in the real code and count the caught ones
```

`--long` prints its seed. Rerun a failure with
`nix run .#spec -- <model> --diff --long --seed <seed>`.

`--sensitivity` measures the differential tests themselves. Each model lists realistic bugs in
`diff/planted.json`. Each one is planted in a copy of the working tree and the differential tests
run there. A bug counts as caught when they report an unexpected mismatch. A bug they miss fails the
run unless its entry says why with `"missed"`, so every blind spot is written down. See
`lib/sensitivity.mjs` for the format.

## What a failure means

- A model check fails: the model breaks one of its own rules, or a change made a state unreachable.
  Fix the model.
- A differential test reports an unexpected rule: the real code does something the model doesn't
  allow. Either the code has a bug (file an issue and list the rule in `diff/expected.json` with
  it), or the model is wrong (fix the model).
- A differential test reports a stale rule: a listed mismatch no longer happens, usually because the
  bug was fixed. Remove the entry.

## Adding a model

Create `spec/<name>/` with a `check.mjs` that accepts `--out DIR`. Add `diff/run.mjs` for
differential tests, accepting `--out DIR` and `--sandbox`. The flake picks both up on its own. See
[lifecycle](lifecycle/README.md) for the conventions.
