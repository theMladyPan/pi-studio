# ADR 005: Manage scratch per Studio agent

**Status:** Accepted · **Approval:** The workspace owner approved the per-agent layout and 24-hour expiry in board thread `bd5c038a`.

## Context

Temporary build output from several concurrent agents filled the user's `/tmp` quota and blocked file uploads. Asking agents to choose a temporary directory does not change where command-line tools write by default.

## Decision

Studio assigns each agent a private directory under the user's cache root, with an absolute-path override for a separate disk. Each daemon boot has its own namespace. Inside it, the full thread ID identifies the agent and keeps its scratch separate from other agents and workspace state. Studio sets the standard temporary directory variables and exposes a separate path for bulky disposable output.

On POSIX, Studio checks agent process groups before removing scratch. It can reclaim retired directories as soon as the process group stops, and other directories after 24 hours of verified inactivity. A new daemon can reclaim crash leftovers after verifying that the old daemon and agent process group have gone. Unknown ownership or process state blocks deletion.

## Consequences

Agents must move deliverables and review evidence to the workspace before handing them off. Scratch is neither a sandbox nor a size limit. Tools that ignore the temporary directory settings need an explicit path, and jobs that leave the agent's process group must use storage with their own lifecycle. A crash during process launch can leave unverifiable scratch for manual review.
