# Background job progress

Linux background jobs are observed every two seconds. Five minutes without output growth or actual
command CPU progress produces one nonterminal stall notification for the owner. It does not
complete, cancel or kill the job. Inspect the evidence before deciding whether to stop it.

Managed jobs use cumulative output positions, so a full bounded output tail still counts new output.
CPU observation covers the recorded command and its descendants across every thread. Linux
`schedstat` supplies nanosecond runtime. Waited-child CPU and process birth identities keep exiting
or replaced descendants from looking like unchanged execution. The systemd unit and its recorded
invocation are checked before and after cgroup sampling. Cgroup CPU is included as additional
evidence, but the runner's own housekeeping is not command progress.

Adopted processes use their recorded root identity and process tree with log size and modification
evidence. Adopted panes use the known pane or foreground-job root and cached output content. They
gain no new control authority from being observed.

The `stall` evidence includes the observation interval, output count, command CPU count and its
source. Where available it also includes cgroup CPU. Notifications and their episode markers are
durable. Routine status reads and extension reloads do not replay an already queued alert. New
output or CPU progress clears the stall label. A job run gets at most one stall notice, for its
owner and for the parent, however often it goes quiet again. A stall notice still queued when its
job ends is dropped.

An idle worker waiting only on stalled jobs reports `stalledJobs` in its authenticated status. Its
parent receives a `waiting-on-stalled-jobs` notification and exposes `stalled_jobs` on the child. An
active, progressing or unavailable job prevents the solely-stalled classification. This is attention
information, never a successful task outcome or completion claim.

Failed queries, unreadable subtrees and missing CPU accounting remain unknown. Unknown gaps break
the observation interval and clear the current stall label. A fresh complete interval is required
before classifying a stall again. They do not prove progress or death.

Supervised commands run outside the local runner's process tree. Without authoritative command CPU
they remain unknown, though available authorized output evidence can clear an older episode. Legacy
systemd launch records without a saved invocation also remain unknown. They are not silently rebound
to a currently running unit. Query failures and deactivating units do not prove death. Full legacy
identity migration and cgroup-based death reconciliation remain separate work.
