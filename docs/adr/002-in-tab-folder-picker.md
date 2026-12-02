# ADR 002: Replace host folder dialog with an in-tab folder picker

## Context

The welcome shelf's `browse…` button asked the daemon to open a folder dialog on the host machine (`POST /pick-folder`, which spawns `zenity` on the server host). On a headless host there is no dialog to show, and when pi-studio is reached from a remote browser the dialog opens on the host's display, where the person at the keyboard cannot see or click it.

## Decision

The welcome shelf opens an in-tab folder picker instead, backed by the daemon's existing `GET /browse` listing. It works from any browser over any link, with no desktop dependency on the host. `POST /pick-folder` stays on the server for backward compatibility, so callers that still use it keep working.

## Consequences

Listings are capped at 200 entries per directory, with server-side `?q=` filtering and a dotfiles toggle, so a long folder answers with a short list and a note instead of stalling the page. The settings `editor` field's `POST /pick-file` dialog is a separate path and is unchanged for now.

## Sources

- Owner decision in thread `3a75bb24`.
