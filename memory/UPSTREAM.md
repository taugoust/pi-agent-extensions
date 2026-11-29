# Upstream provenance

The memory runtime is adapted from [`samfoy/pi-memory`](https://github.com/samfoy/pi-memory),
licensed under MIT. Upstream revision: `0d6339dc1cf2eb1667723c2d7a5a008c78db72c6`. The upstream
license is retained in [`LICENSE`](./LICENSE).

The adapted runtime retains the upstream SQLite table model, lexical FTS5 search with a substring
fallback, event history, confidence-aware semantic updates, lesson deduplication, project-scoped
lessons, structured consolidation parsing, derivable-memory exclusions, relevance-based recall,
recall de-duplication, context size bounds, and staleness caveats. It changes the storage policy,
input provenance, session lifecycle, and review model: all new facts and lessons are pending until
human approval, only confirmed interactive input is eligible for extraction, and shutdown never
starts or waits for consolidation. Automatic learning remains enabled by default, moved off the
shutdown path: at least 3 new confirmed human turns and 30 seconds of continuous main-session idle
after `agent_settled` are required. Busy sessions, queued messages, and human dialogs block
automatic requests. The same cancellable consolidator serves `/memory learn` even with automatic
learning disabled. A pending-count status hint directs humans to review; extraction never grants
approval.
