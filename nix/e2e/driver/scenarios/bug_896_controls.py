"""One silent worker cannot hold owner-wide reads or a fresh launch behind its refresh.
The real #906 bounds are tested separately from the retained launching compatibility regression.
"""

from e2e import (Hang, Outcome, SocketHijack, Violation, children, completion_wake, launch,
                 runtime_of, wait_until)

ISSUE = "#896 #900"
READ_SECONDS = 1.5  # The product refresh budget is 500ms. Allow VM and tool-loop overhead.
LAUNCH_SECONDS = 3


def bounded(parent, world, args, deadline):
    call = parent.start_call("subagent", args)
    try:
        return call.wait(deadline)
    except Violation:
        # The missed deadline stays recorded as a failure. Drain its eventual result so the
        # remaining controls also run on the pre-fix revision instead of being skipped.
        world.soft(f"{args.get('operation', 'launch')} missed its {deadline}s responsiveness bound")
        return call.wait(15)


def run(world, args):
    parent = world.start_parent()
    workers = []
    for index in range(4):
        channel = f"busy{index}"
        world.agent(channel).play([Hang()])
        workers.append(launch(parent, channel))
    for worker in workers:
        world.agent(worker.channel).wait_mark("hang")
    runtime = runtime_of(parent, workers[0])
    with SocketHijack(runtime["controlSocket"], "silent") as proxy:
        count = 0
        for operation in ("list", "tasks", "status"):
            wait_until(lambda: proxy.accepted > count, 10,
                       "the blocked refresh to enter its socket")
            count = proxy.accepted
            params = {"operation": operation}
            if operation == "status":
                params["job_id"] = workers[-1].job_id
            result = bounded(parent, world, params, READ_SECONDS)
            if result.is_error:
                world.soft(f"#896. {operation} refused while an unrelated worker was slow")
            elif result.get("stale_view") is not True:
                world.soft(f"#896. {operation} did not identify its cached view")

        wait_until(lambda: proxy.accepted > count, 10, "a blocked refresh before the fresh launch")
        fresh = world.agent("fresh").play([Outcome()])
        result = bounded(parent, world, {"task": "E2E_DRIVE:fresh A responsive launch.",
                                        "acceptance": ["Finish the scripted steps"],
                                        "background": True}, LAUNCH_SECONDS)
        if result.is_error:
            world.soft("#900. A fresh launch was refused behind another worker's refresh")
            fresh.stop()
        else:
            found = children(result)
            if not found or not result.find("job_id"):
                raise Violation("the accepted launch returned no child identity")
            completion_wake(parent, result.find("job_id"), child_id=found[0]["child_id"])
