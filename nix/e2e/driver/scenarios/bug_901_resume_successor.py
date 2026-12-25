"""Resume continues a finished task when an automatic reap reserves its stopped attempt after
resume's admission check. The real tmux and Git boundaries make the race deterministic.
"""

from _resume_race import race

ISSUE = "#901"


def run(world, args):
    race(world)
