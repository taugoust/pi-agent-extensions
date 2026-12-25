"""A lost saved-Goal start links its already running coordinator after the parent restarts,
instead of leaving an active coordinator behind a permanently blocked Goal.
"""

from _goal_start_fault import run_fault

ISSUE = "#929"


def run(world, args):
    run_fault(world, restart=True)
