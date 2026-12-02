# ADR 004: Require explicit model assignments

**Status:** Accepted · **Date:** 2026-12-01 · **Approval:** Workspace owner directed the settings-only refactor and requested this record in board thread `b24ca31e`.

## Context

Studio supplied built-in models for threads and helper tasks, with environment overrides as another source of assignments. The built-in choices depended on providers and credentials that might not exist on the machine. They also made it hard to tell whether a thread used a saved choice or an implicit fallback. Studio already has a model picker and saved settings for these roles.

## Decision

Studio does not ship a model assignment. Home Settings supply the starting assignment for new boards. A board's settings supply the starting assignment for new threads on that board. A thread can have its own assignment, including an explicit model supplied by a caller when creating or spawning it. An assignment is a provider and model ID together. Pi's model catalogue supplies available choices; it does not choose for the user.

An unassigned thread can be created, but Studio refuses to prompt it or start an unassigned child until a model is selected. The studio-wide helper assignment is optional. Without it, a thread takes its title from the opening request, commit-message drafting reports that it needs a helper, and Git error explanations skip the model call.

Concrete model IDs in agent instructions belong in `~/.agents/AGENTS.md`, which Studio does not parse for assignments. Repository instructions and assignment logic refer to model roles or settings variables. Examples and test fixtures use fictional IDs. A provider adapter may list documented model IDs as compatible picker options when the general catalogue cannot identify them. An option is not an assignment: it must never be selected automatically or used as a fallback.

## Rationale and consequences

Replacing the built-in model with a different one would preserve a shorter setup on some machines, but would keep the dependency on a particular provider. Automatically selecting the first available model would remove the hard-coded ID while still making a choice the user did not make. Keeping environment overrides or reading the home instruction file would add another assignment source to reconcile with Settings. Using the existing settings hierarchy removes those fallbacks and makes the selected model visible where it is used.

The trade-off is one setup step before the first prompt. Existing saved assignments are preserved. Users who relied on a built-in model or a legacy model environment override must choose a model in Settings; selecting a helper remains optional. See the [setup instructions](../../README.md#install-it) and the [repository rule](../../AGENTS.md#rules-and-notes).
