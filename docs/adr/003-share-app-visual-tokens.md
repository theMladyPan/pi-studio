# ADR 003: Share first-party app visual tokens

**Status:** Accepted · **Date:** 2026-12-01 · **Approval:** Workspace owner approved the revised “Unified app style proposal” in board thread `9bf1516a`.

## Context

The board, Welcome/Settings, Git Graph, Kontainer drawer, and password prompt are first-party UI, but they do not share a visual definition. The board and Git Graph use `#58a6ff` for `--accent`, while Welcome uses `#3b82f6` with the same variable name. Conversely, Git Graph uses `--red` for the lighter `#ff9189` that the board calls `--red-soft`. Both documents declare Codicon. Charts, diagrams, the minimap, and the terminal accept presentation options through JavaScript, so changing CSS alone does not reach them. See the [inventory and migration plan](../visual-unification-plan.md).

## Decision

Create one canonical, dependency-free CSS entry point for first-party app tokens, backed by the existing `/client/` static asset route. Each document links it before its local styles, including Git Graph when served standalone or in the board. Keep component layout and behavior where they are owned. Define a small set of semantic roles for typography, surfaces, text, controls, status, spacing, radii, borders, shadows, and app-owned visualization defaults. Keep shared font stacks and icon font declarations with the shared assets. Extract common control, focus, and scrollbar recipes separately from the tokens; scope them or opt in rather than adding global selectors blindly.

Existing differences remain explicit, scoped aliases during extraction. Adopt the [approved visual defaults](../visual-unification-plan.md#approved-design-contract) separately from parity-preserving extraction so rendering regressions can be distinguished from deliberate changes. App-owned JavaScript rendering reads resolved token values via a small shared adapter where the rendering API requires literal colors or font families. User-provided colors and third-party assets retain their own values. Runtime sizes, zoom, layout geometry, and responsive thresholds are not visual tokens. This proposal does not change the Git Graph configuration contract, theme sandboxed content, or make the separately published site or print renderer depend on the daemon stylesheet.

## Rationale and consequences

Extracting all rules into one stylesheet would reduce the number of files, but it would not resolve conflicting meanings or reach canvas and terminal options. It would also turn selector and cascade ownership into a shared concern. A shared token contract centralizes the choices while keeping CSS local to each surface. A generated cross-runtime token package would also serve the site and print renderer, but adds build and packaging work without a demonstrated need for those distinct surfaces to share their live appearance.

The approach adds a stylesheet request to each document that does not already link it; static responses currently use `no-store`. It also makes careless edits to shared tokens capable of changing several surfaces at once. Per-surface screenshots and computed-style checks are needed; route and smoke tests alone cannot verify visual parity. Revisit the CSS-first decision if independently built surfaces need the same tokens at build time or multiple themes require a generated contract.
