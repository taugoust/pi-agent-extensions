"""The worker reloads first, then a deploy reloads the parent mid-run. Wakes, guidance and
results still work."""

from _reload import reload_mid_run


def run(world, args):
    reload_mid_run(world, parent_first=False)
