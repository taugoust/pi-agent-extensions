"""Give up the pane's controlling terminal, then exec the background-job runner.

tmux makes the pane process (this one, then the runner) the session leader that owns the
pane terminal. A terminal belongs to one session only, so the job can take it as its
controlling terminal (for /dev/tty and sudo prompts) only after the runner lets it go.
exec keeps the pid, so the runner stays the pane process.
"""

import fcntl
import os
import signal
import sys
import termios


def release_terminal():
    # The session leader's TIOCNOTTY hangs up its own process group; ignore that once.
    previous = signal.signal(signal.SIGHUP, signal.SIG_IGN)
    try:
        fcntl.ioctl(0, termios.TIOCNOTTY)
    except OSError:
        pass
    finally:
        signal.signal(signal.SIGHUP, previous)


def main():
    if len(sys.argv) < 2:
        sys.stderr.write("usage: release-terminal.py COMMAND [ARG...]\n")
        sys.exit(125)
    if os.isatty(0):
        release_terminal()
    # Python ignores these at startup; the runner and job get the usual defaults.
    signal.signal(signal.SIGPIPE, signal.SIG_DFL)
    signal.signal(signal.SIGXFSZ, signal.SIG_DFL)
    os.execv(sys.argv[1], sys.argv[1:])


main()
