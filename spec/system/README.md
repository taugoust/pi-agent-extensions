# System model

The top-level model of the harness, written in the user's terms. It says what should happen across
the whole system: workers, background jobs, worktrees, Goals and Paseo. The other models in `spec/`
describe single parts in much more detail. Where one of them disagrees with this model, one of the
two is wrong.

`state.qnt` has the state and every move. `system.qnt` has the actions, the rules and the witnesses.
`scenarios.qnt` tells short stories step by step. Run the checks with
`nix develop .#quint --command node spec/system/check.mjs`.

## Actors

- **The user** may do anything after confirming. No guard blocks the user.
- **A session** is the root chat or a worker during a turn. It launches workers, starts jobs, reads
  their output, and cancels, resumes, keeps and reaps its own children.
- **The harness** does background work nobody asks for: it starts workers, delivers results, wakes
  waiting sessions, stops orphans and cleans up.
- **Paseo** shows workers in its pill. Archiving one there goes through the harness.
- **The environment**: a process crashes, a job exits, a pull request merges.

## A worker's life

Unborn, then Launching, Running, and possibly Waiting while its own jobs or children finish. It ends
as Finished (with an outcome), Cancelled or Lost (its process died). Reaped means cleaned up. A
Cancelled, Lost, Finished or Reaped worker can be resumed, which starts a new attempt from its saved
conversation.

## Rules

1. Only a session in a turn starts work. A waiting, stopped or gone worker launches nothing.
2. A turn that ends while its jobs or children still run makes the worker wait. A job exit or a
   child's result gives it a new turn.
3. A waiting worker with nothing left to wait for gets a new turn. This happens when the user ends
   its last child or job.
4. Cancelling a worker cancels everything under it and stops their jobs.
5. A cancelled worker stays stopped until someone resumes it. A stopped job's exit doesn't wake it.
6. A worker whose parent is gone stops itself and everything under it.
7. A dead worker's running jobs are stopped.
8. The final result goes to the parent. Once the parent has it, or the parent is gone, the worker is
   reaped on its own, whatever its outcome. The parent may keep it instead, until the parent itself
   is gone.
9. Reaping leaves nothing behind: the pane closes, the Paseo agent is archived and its jobs are
   reaped. A worker is only reaped once its children are.
10. A job's output is kept until its owner reads it, or until its owner can't read it anymore.
11. A worktree with uncommitted or unmerged work is only removed by the user. A clean, merged
    worktree of a reaped worker is removed on its own.
12. A Goal runs only while its coordinator does. Stopping the coordinator pauses the Goal, and
    resuming the Goal resumes the coordinator. If the coordinator crashes, the harness restarts it
    up to twice, then pauses the Goal and tells the user. A Goal completes only with its work
    merged. Only the root chat starts Goals.
13. Ending a worker from Paseo's pill is the same as the user ending it in Pi: it and everything
    under it are cancelled and reaped through the harness.
14. Paseo's pill shows what each worker is doing: working while it launches, runs or waits, done
    once it ended, and nothing once it's reaped.
15. **Nothing left over.** Once the harness and Paseo have nothing left to do, the only things
    remaining are live work, children their parent kept, unread job output and worktrees with
    unmerged or uncommitted work.

## How it's checked

- **Safety rules** hold in every reachable state, over random runs.
- **Nothing left over** (`atRestClean`) checks rule 15 in every state where the harness and Paseo
  have nothing left to do. That catches cleanup that never happens, which a plain safety rule can't.
- **Witnesses** prove that interesting states can be reached, like a reaped grandchild or a resumed
  Goal.
- **Mutations** plant real bugs and expect a rule to catch them. They include today's issues:
  pae#435 (a cancelled worker wakes up), pae#436 (reap leaves jobs behind), pae#437 (only completed
  workers are reaped) and paseo#46 (the pill keeps old rows as working).

## Not in the model yet

Guidance questions and answers, verification gates, accounts and models, several hosts, a restart of
the root Pi process, Paseo's detach, and worktrees shared by several workers. The delivery and
launch internals stay in their own models.
