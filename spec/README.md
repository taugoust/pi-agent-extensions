# Reference models

Each directory here is a Quint model of one part of the harness. A model describes how that part
should behave. It is checked on its own, and its differential tests replay model traces against the
real code to find where the two disagree.

| Model                                  | What it covers                                                                    |
| -------------------------------------- | --------------------------------------------------------------------------------- |
| [lifecycle](lifecycle/README.md)       | Subagent attempts, the saved Goal, worktrees, background jobs and worker requests |
| [verification](verification/README.md) | Runtime verification gates, their jobs, accepted delivery and reap                |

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
