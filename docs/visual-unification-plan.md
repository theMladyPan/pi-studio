# Visual unification: evidence and migration plan

**Approved for implementation.** Put first-party app visual values behind shared semantic CSS tokens, preserving appearance during extraction. Adopt the approved defaults in a separately reviewable step. See [ADR 003](adr/003-share-app-visual-tokens.md) for the architectural choice and the [implementation packets](../.agents/plans/visual-unification.md) for file ownership and acceptance criteria. The source inventory below comes from static inspection of `f714b17`; it is not a screenshot baseline.

## Evidence by surface

| Surface | Current ownership and risk |
| --- | --- |
| Board chrome, cards, drawers, Explorer | [`public/index.html:8–1791`](../public/index.html#L8) contains the main CSS block. The root mixes palette and mono font with rail and terminal dimensions. Focus rings and several borders compensate for board zoom. Explorer declares Seti and Codicon at [line 1457](../public/index.html#L1457); the phone layout starts at [line 1712](../public/index.html#L1712). A mechanical extraction must preserve source order and zoom math. |
| Welcome and Settings | [`public/welcome.css:3`](../public/welcome.css#L3) has its own surface colors, accent, status names, mono and sans stacks, and scrollbars. Its mobile rules start at [line 1349](../public/welcome.css#L1349). Do not infer equivalent roles from matching names or hex values. |
| Git Graph | [`gitgraph.css:1–59`](../public/client/gitgraph/gitgraph.css#L1) duplicates most of the board root and Codicon but diverges on muted text, red, typography and focus. It is a separate document with a [same-origin style/font policy](../server/routes/gitgraph.ts#L25); load shared tokens in its head, not only on the parent board. [Lane colors](../public/client/gitgraph/host.js#L484) come from [server configuration](../server/git/gitgraph/config.ts#L196), so preserve repo overrides and keep that contract separate from the UI chrome migration. |
| Kontainer | [`kontainer-drawer.css:5`](../public/client/kontainer-drawer.css#L5) duplicates board values as `--k-*`, and also has local color variants. The [context menu](../public/client/kontainer-drawer.js#L86) and [submenu](../public/client/kontainer-drawer.js#L625) are moved under `document.body`; they cannot inherit drawer-only aliases. Check both detached nodes as well as the drawer. |
| Unlock | [`public/unlock.html:8–17`](../public/unlock.html#L8) defines its own inline palette, font, form and sizing. [`server/main.ts:410–448`](../server/main.ts#L410) has a distinct password prompt branch, a plain no-password message branch, and the shared static CSS route. Verify a signed-out browser can load the chosen URL before migrating the form. |
| Renderers and runtime layout | [`board.js:556`](../public/client/board.js#L556) already reads CSS values to measure text; [`board.js:1550`](../public/client/board.js#L1550) has board arrow ink, [`:1741`](../public/client/board.js#L1741) Mermaid defaults, [`:1774`](../public/client/board.js#L1774) chart colors, [`:1933`](../public/client/board.js#L1933) Chart.js defaults, and [`:6428`](../public/client/board.js#L6428) minimap colors. [`terminal-drawer.js:173`](../public/client/terminal-drawer.js#L173) hardcodes a font stack. By contrast, values such as [`--term`](../public/client/drawer-common.js#L21), [`--zoom`](../public/client/board.js#L1532), and [`--composer-h`](../public/client/board.js#L9047) are runtime geometry, not design tokens. |
| Separate delivery and content boundaries | [GitHub Pages publishes only `site/`](../.github/workflows/pages.yml#L31). [PDF figures](../server/pdf/figures.ts#L6) deliberately render for white paper in a restricted document. [HTML cards](../public/client/board.js#L2366) and [plugin panels](plugins.md#L129) are sandboxed; they own their contents. The app can style their surrounding chrome without crossing those boundaries. Leave vendored styles untouched. |

## Approved design contract

All names in the last column use the `--studio-` prefix. Defaults below describe the converged appearance, not permission to change computed styles in the extraction phase.

| Role | Approved default | Token suffix |
| --- | --- | --- |
| Page / panel / raised / inset / hover | `#0d1117` / `#161b22` / `#1c2128` / `#090d13` / `#21262d` | `color-page`, `color-panel`, `color-raised`, `color-inset`, `color-surface-hover` |
| Decorative divider / emphasized divider / visible field edge | `#30363d` / `#3d444d` / `#657285` | `color-divider`, `color-divider-emphasis`, `color-control-border` |
| Main / muted text / text on solid actions | `#e6edf3` / `#9da6b1` / page color | `color-text`, `color-text-muted`, `color-on-solid` |
| Action and focus / success / warning | `#58a6ff` / `#3fb950` / `#d29922` | `color-accent`, `color-success`, `color-warning` |
| Error text / destructive fill / needs answer | `#ff9189` / `#f85149` / `#db61a2` | `color-danger-text`, `color-danger-strong`, `color-needs-human` |
| Selected / warning / danger / needs-answer tint | Mix the matching hue at 12% with transparency; use strong red for danger tint | `color-accent-subtle`, `color-warning-subtle`, `color-danger-subtle`, `color-needs-human-subtle` |
| Control border / focus width / focus offset / disabled control opacity | `1px` / `2px` / `2px` / `.45` | `border-width`, `focus-width`, `focus-offset`, `disabled-opacity` |
| Card / popover shadow | `0 8px 24px rgb(1 4 9 / .5)` / `0 18px 40px rgb(0 0 0 / .55)` | `shadow-card`, `shadow-popover` |
| Inline / control / panel / pill corners | `4px` / `6px` / `10px` / `999px` | `radius-small`, `radius-control`, `radius-panel`, `radius-pill` |
| Spacing scale | `4px` / `8px` / `12px` / `16px` / `24px` | `space-xs`, `space-s`, `space-m`, `space-l`, `space-xl` |
| Label / dense / UI / title size | `12px` / `13px` / `14px` / `16px` | `type-label`, `type-dense`, `type-ui`, `type-title` |
| UI / mono line height | `1.5` / `1.45` | `leading-ui`, `leading-code` |
| UI font | `system-ui, -apple-system, "Segoe UI", sans-serif` | `font-ui` |
| Mono font | `ui-monospace, SFMono-Regular, "SF Mono", Menlo, Consolas, "DejaVu Sans Mono", monospace` | `font-mono` |

Share the existing Codicon and Seti declarations without merging their glyph sets. Keep terminal metrics and the Unlock field’s 16px size during migration. `#657285` gives a visible edge on panel, raised and hover fills (3.54:1, 3.31:1 and 3.12:1 respectively); do not substitute decorative dividers for that boundary. Dark text on the destructive fill measures 5.65:1. These checks cover those pairs only. Check translucent states over their actual backing surfaces.

## Migration sequence

1. **Capture a baseline and classify literals.** Capture desktop and mobile app surfaces and their interactive states before changing CSS. Inventory shared design choices separately from local layout, runtime state, data/configuration colors, and renderer exceptions. Agree which visible differences should converge; otherwise preserve them. In particular, compare Welcome accent and font fallback order, Git Graph muted/danger text, and unlock form contrast.
2. **Establish the contract and pilot it.** Add a proposed `/client/styles/tokens.css` and shared font declarations. Introduce role names such as `--studio-color-text-muted`, `--studio-color-control-accent`, and `--studio-font-mono`; use scoped compatibility aliases rather than changing all computed values in one pass. Pilot on board + Kontainer: their existing palette overlap gives a parity check. Validate drawer submenus and link order before removing `--k-*` aliases. The server already serves `/client/…css`, and [release staging copies `public/` recursively](../bin/build-release.mjs#L135); verify both delivery paths rather than introducing a bundler.
3. **Migrate the remaining app documents.** Move board rules out of HTML without reordering their cascade relative to Kontainer and xterm. Adopt tokens in Welcome/Settings and Git Graph, including its embedded document, and then Unlock. Use one Codicon declaration for both consumers; audit glyph names and sizes separately so font sharing does not change layout. Introduce opt-in recipes for repeated controls, scrollbar and focus only where their states match; keep the board’s zoom-adjusted focus and each page’s overrides.
4. **Connect JS renderers.** Resolve tokens from the relevant element, not unconditionally from the document root. For renderers that require concrete paint values, ensure the output is a color in a supported format rather than an unresolved `var()` or color expression. Preserve explicit chart/diagram settings and Git Graph lane overrides. Verify lazy renderer initialization, typography measurements, and canvas output. Do not rename data-driven custom properties as part of this pass.
5. **Retire aliases and prevent drift.** Remove obsolete definitions only after each surface passes parity checks. Start a scoped check for new raw design literals and undefined tokens in migrated first-party rules, excluding vendor code, generated and user content, dynamic values, and named exceptions. Prefer a parser or a narrow allowlist to a blanket regex ban on numbers or hex values. Add the token ownership rules to contributor documentation once the contract is adopted.

## Verification and rollout

- Run `npm run check` per migration branch. Add route assertions for the new CSS path, MIME type, and signed-out availability if Unlock links it. Exercise Git Graph’s same-origin font/CSS loading and check packaged assets from a staged release.
- Compare fixed-state before/after screenshots and computed styles: desktop board at default and fitted zoom; phone card picker and drawer; Welcome shelf, Settings, and folder picker; Kontainer drawer and detached submenu; Git Graph standalone and framed; Unlock with a configured password; and the board’s fonts, charts, Mermaid, minimap, and terminal. Include hover, focus, disabled, warning, and error states where relevant. Mask volatile content rather than widening pixel tolerances indiscriminately.
- Land independently revertible slices. Keep migration parity and any chosen restyle in separate commits. No intentional visible changes until they are reviewed explicitly.

Each worker inventories the dynamic selectors, asset boundaries and exceptions in their own slice before editing. The [implementation packets](../.agents/plans/visual-unification.md) assign five disjoint write scopes and specify the evidence required before the coordinator may merge.
