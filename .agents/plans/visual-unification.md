# Visual unification implementation

## Goal and boundaries

Implement [ADR 003](../../docs/adr/003-share-app-visual-tokens.md) and the [approved token contract](../../docs/visual-unification-plan.md#approved-design-contract). Centralize first-party visual choices, not component geometry. Preserve current computed styles and behavior on the first pass; land the approved normalization separately with before/after evidence. Do not change vendor styles, site/PDF delivery, sandboxed content, chart overrides, Git lane configuration, keyboard behavior, or resize/zoom geometry.

## Five worker packets

Dispatch in parallel on separate branches from the same approved commit. Use the scout model assigned by your home agent instructions, with `thinking: max` where available. Each worker starts by mapping the files and consumers in its own slice, then reports the smallest coherent diff, its checks, and any visual exceptions. Cross-slice changes go back to the coordinator with file and line evidence. Only the coordinator edits the ADR, plan or shared changelog.

| Worker | Exclusive write scope | Deliverable and acceptance evidence |
| --- | --- | --- |
| **1 · Foundations** | New `public/client/styles/tokens.css`, `public/client/styles/primitives.css`; optionally `test/visual-tokens.test.ts` | Implement the agreed names and values, shared Codicon/Seti faces, opt-in primitives, and token/CSS-route checks. The token sheet has no blanket element rules. Verify same-origin stylesheet/font paths and packaged `public/` assets; don't edit HTML or vendor files. |
| **2 · Board + Kontainer** | `public/index.html`, new `public/client/styles/board.css`, `public/client/kontainer-drawer.css` | Preserve cascade order including Kontainer and xterm. Map board rules and drawer-compatible aliases, including detached menus under `body`. Preserve zoom-adjusted focus, mobile picker, desktop layout and existing key/interactive behavior. Return computed-style and desktop/mobile/detached-menu evidence. Report JS-only changes needed to worker 5. |
| **3 · Welcome + Settings** | `public/welcome.html`, `public/welcome.css` | Link shared styles; map its existing palette, mono order and compact sizing as compatibility aliases where values differ. Exercise shelf, Settings, folder picker, native controls and mobile layout. Show approved blue and shared font/geometry changes separately from parity. |
| **4 · Git Graph + Unlock** | `public/gitgraph.html`, `public/client/gitgraph/gitgraph.css`, `public/unlock.html`; optionally `test/visual-documents.test.ts` | Link styles in each document, preserve Git Graph configured lane colors and existing CSP, and retain Unlock input size. Check Git Graph embedded and standalone, and CSS loading for a signed-out password prompt. Separate Unlock’s blue submit and other approved visual changes from extraction. |
| **5 · JavaScript renderers** | `public/client/board.js`, `public/client/terminal-drawer.js`, new `public/client/styles/resolve-tokens.js`; optionally `test/visual-renderer-tokens.test.ts` | Resolve scoped CSS roles for app-owned canvas/SVG/terminal defaults, using concrete values accepted by each library. Verify Chart.js, Mermaid, minimap and terminal initialization, fallback behavior, persisted/user renderer options and font metrics. Do not replace data-driven variables or edit CSS/HTML. |

## Integration contract

- All first-party pages use absolute same-origin `/client/styles/tokens.css` before local CSS. Where reused, link `/client/styles/primitives.css` between tokens and local CSS. Primitives opt in via `.studio-control`, `.studio-panel`, `.studio-badge`, and `.studio-focus`; avoid adding those classes during phase one if they change parity. CSS also keeps existing icon class and glyph semantics.
- Choose local compatibility aliases for mismatched values, rather than adding global tokens for temporary exceptions. If a renderer uses an approved token with a different legacy value, keep the renderer’s legacy fallback or use a surface-local compatibility role in the extraction phase; coordinate the role with owner 2. Renderer-only colors outside the approved contract must be recorded and preserved, not silently remapped to unrelated roles.
- Workers 2–5 can author against the documented API while worker 1 builds it. They must not commit stand-in foundations. Validate against the foundation commit in a temporary integration branch or during coordinator integration before claiming CSS or renderer parity.
- Submit extraction separately from the convergence patch, so the coordinator can land the first and hold the second. Record intentional differences, including field edges, typography, corners and status colors. Update the shared unreleased entry once at integration and preserve worker watermarks.

## Quality and merge gate

1. Review each diff for ownership, deliberate versus accidental changes, selector/order or asset regressions, and preservation of configurable values. Require exact failing states and file/line evidence for any requested fix; return only the failed slice to its worker. Escalate rather than merging a slice that still fails after two review cycles.
2. Require `npm ci` if needed and `npm run check` on each work branch. On the integration candidate repeat `npm run check`; use `npm run check -- --full` only if the integrated server/runtime logic qualifies as serious core work under `AGENTS.md`. Capture and compare desktop/mobile renders, computed styles, signed-out stylesheet and same-origin font paths, and staged release assets. A green route gate is not visual proof.
3. Land foundations, then reviewed consumer/renderer extraction slices, then reviewed convergence patches. Rebase on current `dev` per repository rules, preserve merge commits, and don't tag or publish. Write the outcome separately after implementation and list what was actually checked.
