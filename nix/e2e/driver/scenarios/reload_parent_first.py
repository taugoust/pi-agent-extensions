"""A deploy reloads the parent mid-run, then the worker reloads. Wakes, guidance and results
still work."""

from _reload import reload_mid_run


def run(world, args):
    reload_mid_run(world, parent_first=True)
