"""Resume finishes or visibly refuses within its deadline when an automatic reap starts after
admission and then sticks in a tmux process that ignores SIGTERM.
"""

from _resume_race import race

ISSUE = "#903 #911"


def run(world, args):
    race(world, stuck=True)
