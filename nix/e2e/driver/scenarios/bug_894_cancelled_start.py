"""Cancelling a start's caller after its coordinator launches does not report a no-effect failure
or leave the saved Goal detached from that live coordinator.
"""

from _goal_start_fault import run_fault

ISSUE = "#894"


def run(world, args):
    run_fault(world, restart=False)
