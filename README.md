<p align="center">
  <img src="public/favicon.svg" width="88" height="88" alt="">
</p>

<h1 align="center">pi-studio</h1>

<p align="center">
  Try it once, and you will never go back to classical chat harness.<br>
  Batteries included.
</p>

<p align="center">
  <img alt="Node 22.18 or newer" src="https://img.shields.io/badge/node-%E2%89%A522.18-2ea44f?style=flat-square&logo=nodedotjs&logoColor=white">
  <img alt="Zero runtime dependencies" src="https://img.shields.io/badge/dependencies-zero-1f6feb?style=flat-square">
  <img alt="Listens on loopback" src="https://img.shields.io/badge/local-loopback-1f6feb?style=flat-square">
</p>

<p align="center">
  <img src="docs/media/board.png" width="100%" alt="A pi-studio board: thirteen cards of a document audit — two thread cards, and eleven note cards with tables and charts that the threads posted beside themselves — with the activity rail on the left.">
  <br>
  <sub>Two threads and the eleven cards they posted beside themselves. The rail on the left is every
       command, edit and thought as it happens.</sub>
</p>

Type into a card and the agent answers there. `steer` puts a correction into a run that is still going,
`queue` waits behind it, and the rail lists what the agent is doing while it does it.

## Install it

```bash
curl -fsSL https://github.com/theMladyPan/pi-studio/releases/latest/download/install.sh | sh
pi-studio
```

The script installs the latest release for the current user and nothing else: the app in
`~/.local/share/pi-studio`, one folder per version, and a `pi-studio` command in `~/.local/bin`. It
needs no `sudo`, writes nothing outside your home folder and edits no shell startup file, so
`~/.local/bin` has to be on your `PATH` already for the command to answer. It checks the release's
published sha256 before it installs anything, and a failed check leaves the copy you already had alone.
It installs only the release it names: the archive has to be the official build of that exact version
and tag, and an older release never replaces a newer installed copy.

Node 22.18 or newer has to be on that machine already, and the installer stops without it. The
installer ends with the same report as `pi-studio doctor`, covering the required and optional
runtime dependencies it found and what to do about any gaps. It installs none of these dependencies
and installs no npm packages. A release is compiled JavaScript, so the Node you have does not have
to read TypeScript.

```bash
pi-studio doctor
```

Run it again after changing the setup. The exit code is 1 if a required check fails, otherwise 0:
only the Node on `PATH`, git for repository features, and the Pi install used to start threads count.
`pi-studio doctor --json` marks optional rows with `optional: true`; they do not affect the overall
`ok` value or exit code.

- **Kontainer:** Lists Docker and Podman Unix sockets in selection order, default first, using the
  invoking environment (including a Unix `DOCKER_HOST`). Finding a socket does not verify the engine
  is reachable: doctor does not connect to it. A Docker or Podman CLI alone is not enough.
- **Markdown PDF figures:** Looks for Chromium or another supported browser on `PATH` without
  launching it. Text PDFs still work without it; charts and diagrams fall back to descriptions.
- **Terminal drawer:** Looks for `script` (from util-linux) or `socat` on `PATH` without running
  either. Without a helper the drawer cannot start a shell.

In the home screen’s **Settings**, choose a **model** for threads on new boards. On an existing board,
use the board’s Settings for new threads or the model chip to change a specific thread. Studio does
not ship a model assignment. The **helper model** is optional: without one, threads use their opening
words as a title, and model-assisted Git actions are unavailable.

Studio runs native **Pi** threads and optionally supports **agy**, the Google Antigravity CLI. Install
and sign in to `agy` on the Studio host, under the account running Studio. Put `agy` on that account’s
`PATH` or set `PI_STUDIO_AGY_BIN` in the daemon’s environment. Studio talks to `agy` through the Agent
Client Protocol (ACP) and serves its board tools through a loopback HTTP MCP endpoint.

Use the **Pi / agy** tabs in the model picker (**Quick → Model** on mobile). Browsing a tab changes
nothing until you select a model. After a thread starts, it keeps its harness, but you can still change
its model and thinking effort. For agy, the picker and mobile context view show the Ultra quota when
available. In an agy thread, send `/usage` to refresh it. The transcript drawer and conversation fork
are unavailable for agy threads.

### From a checkout

```bash
npm ci                    # the locked development dependencies, for the checks and the build
node server.ts            # prints the URL and opens the crossroads in your browser
node server.ts --no-open  # for a service, or when you open it yourself

npm run start             # this machine only, plain http, opens the browser (127.0.0.1, --no-tls)
npm run dev               # the same, watching the code and not opening a browser
npm run dev:alt           # the same, against a second state folder (pi-studio-dev)
npm run server            # every interface (--host 0.0.0.0), for another computer on the network
```

The `npm` commands name their own address and TLS, so a publish choice saved in the settings page or a
certificate generated for the LAN cannot turn a local start into an HTTPS one that a browser warns on.
`npm run start`, `npm run dev` and `npm run dev:alt` always answer on `127.0.0.1` over plain http;
`npm run server` publishes beyond loopback and uses TLS there when a certificate is configured. A plain
`node server.ts` still reads the settings publish choice, but a generated certificate alone no longer
forces HTTPS on a loopback-only start; `--no-tls` (or `PI_STUDIO_TLS=0`) switches TLS off anywhere.

With the repository in `PATH`, `./bin/pi-studio` is the same start in one word.
`npm run install:local` builds the release tree from your own source and installs it the way the
download does. What it installs reads custom, so `pi-studio update` refuses to replace it with a
release until you pass `--replace-custom`. Running the `.ts` sources is the development path and is
the stricter case: that one needs a Node whose build reads TypeScript.

### Where Node comes from

The release needs Node 22.18 or newer and nothing else about it, because the published files are
JavaScript; a distribution build is fine. Running the `.ts` sources is where a fresh Ubuntu fails, and
it fails differently on each release. 24.04 ships Node 18, below the version above, so `node server.ts`
answers `node: command not found` unless another Node is already on the path; pi brings an official one
there, but adds only its own `bin` to the login path. 26.04 ships 22.22, which passes every version
check and still cannot run the sources, because the distribution builds Node with TypeScript support
compiled out: `node server.ts` answers `Node.js is not compiled with TypeScript support` when asked to
strip types, and `ERR_UNKNOWN_FILE_EXTENSION` when it is not asked. Both read like a fault in this
repository.

So the Node to have for the sources is an official build — the archive from nodejs.org, or a version
manager — and a machine where pi brought one needs that folder on the path ahead of the distribution's:

```bash
export PATH="$HOME/.local/share/pi-node/current/bin:$PATH"
```

## Everyday commands

```bash
pi-studio --version                # the version, the commit and whether the build is official
pi-studio password                 # set or change the master password for remote unlock
pi-studio service install          # run as a per-user systemd service on fixed port 4801, on every interface
pi-studio service status           # is the service installed and running
pi-studio service remove           # stop and delete the service; boards and state stay
pi-studio plugins reload           # restart every registered plugin in the running daemon, from the file as it stands
pi-studio update                   # the latest official release, checked before it is installed
pi-studio update --replace-custom  # replace a copy you built from your own source
pi-studio uninstall
```

`service install` needs Linux and no `sudo`: it writes your own systemd unit, switches on
staying up after logout, starts the board on port 4801 and prints the address. As a service the
board listens on every interface — LAN and NetBird addresses included — because a reverse proxy on
another machine cannot dial this machine's loopback. Point that proxy (NetBird, Caddy, nginx) at
the machine's LAN or overlay address on port 4801, for example `http://192.168.1.114:4801/` or
`http://100.1.1.136:4801/`, and open the board through the proxy's address. The proxy must carry
WebSocket upgrades and pass the original host and protocol on, which is what marks the login
cookie as secure. The proxy must overwrite (not pass through) the `X-Forwarded-Host` header a
client may carry, because the board trusts that header to know its own address. Listening on every
interface means anyone on the LAN who reaches the port can try the board, so keep it to a network
you trust or behind the proxy, and run `service install --host 127.0.0.1` to go back to this
machine only. `service install --port <n>` picks another fixed port instead.

A systemd service never sees your login shell's environment, and pi reads its provider keys
(`OPENROUTER_API_KEY` and friends) from there — so the install copies the keys it finds in the
shell it runs from into `pi-studio.env` beside the unit (mode `0600`, never in the unit file),
and the service reads them back from there. That is what lets the agents the daemon spawns find
their keys. Change a key in your shell and run `service install` once more to carry it over;
`service remove` deletes the keys file along with the unit. Stop the
service with `service remove` before `uninstall`, which refuses while it runs; `update` installs
the new version beside the running one, so reinstall the service (`service remove`, then
`service install`) to pick it up. If the fixed port is taken by something else, the service keeps
retrying in the open — free the port or reinstall with another `--port`.

### Temporary files from agents

Studio gives every agent a private scratch directory under
`~/.cache/pi-studio/agent-scratch/<daemon-id>/<thread-id>/`. If `XDG_CACHE_HOME` is set,
Studio uses it instead of `~/.cache`. To put scratch on another disk, set
`PI_STUDIO_AGENT_SCRATCH_ROOT` to an absolute path in the daemon's environment. Studio creates
that directory if needed. If it already exists, it must belong to the daemon's user and must not
be accessible to other users. Keep the root on a local filesystem. Do not share it between hosts
or containers with separate process namespaces. Use a short path if a tool creates Unix sockets
under `TMPDIR`.

Agents get `TMPDIR` for ordinary temporary files and `PI_STUDIO_LARGE_TMP` for bulky build output,
downloads, and test fixtures. Tools that ignore those variables need explicit output paths. Save
anything worth keeping in the workspace: on systems with POSIX process groups, Studio sweeps scratch
without prompting once a retired agent's process group has exited, or after 24 hours of verified
inactivity. Studio leaves directories it cannot verify alone. Scratch is not a storage quota or a
sandbox; processes that deliberately leave the agent's process group must not keep writing to it.

### Master password (remote unlock)

`pi-studio password` sets a master password on this machine, on the terminal, with echo off. The
daemon stores only a salted scrypt hash of it, never the password itself. After that, opening the
board signed out across your reverse proxy lands on a password form: your password manager fills
it in one click (Bitwarden autofills the field), and the daemon trades a correct password for the
same 30-day session cookie the printed link mints. The password never rides the address bar or
the proxy logs — it travels only in the POST body, and hosting needs the same HTTPS your cookie
already wants.

The printed link keeps working everywhere as break-glass, so a password can never lock you out of
your own machine. Wrong passwords are throttled: after five, the form waits out a lock that starts
at a minute and doubles, and a request from another site cannot try passwords or trip that lock —
a plain scripted client could only keep the form waiting, never open it. `pi-studio password remove` takes it back. Changing or removing it leaves browsers that are
already signed in signed in until the daemon restarts, so restart it right after a change if that
bothers you. `pi-studio password --state <folder>` sets it in an instance that uses that state folder.

### Publish address and plain http

The crossroads settings page has a **general** group: tick each address the daemon publishes on
(this machine only, any of the machine's real interfaces, or all interfaces at once), and whether
plain http may be spoken there. Both take effect the next time the daemon starts. Plain http is allowed by default, so
an existing NetBird/RPC setup keeps working until you turn it off deliberately. Loopback always serves
plain http, so the printed local link never breaks.

With plain http off and a TLS certificate configured, the main port speaks HTTPS beyond loopback:
either your own pair (`--tls-cert`/`--tls-key` or `PI_STUDIO_TLS_CERT`/`PI_STUDIO_TLS_KEY`) or the
self-signed pair the **generate certificate** button in that same group writes for this machine's
addresses — no environment needed. A generated pair takes effect at the next start and a browser may
ask to trust it; generating again replaces it. The port below it answers plain http on this machine
only, and that plain link is the one printed first, so opening the board on this machine never asks a
browser to trust the self-signed certificate; plain http from other addresses answers with a `308`
redirect to HTTPS. With plain http off and no TLS, the daemon refuses to start beyond loopback rather
than serving the board in the clear. The daemon needs no reverse proxy for this: Node's own HTTPS is
the TLS endpoint.

`update` refuses a downgrade, and refuses to replace a custom build unless you ask it to with
`--replace-custom`. The new version is unpacked and tried before anything is switched over, the earlier
version folders stay on disk, and a running daemon keeps running on the old one until you restart it.
`uninstall` refuses while a managed copy is running and removes only what it installed: the version
folders and the launcher. Boards, sessions, prompt edits, the cloned source, Node and `pi` all stay
where they are. None of this uses `sudo` and none of it edits `PATH`.

## Dictate into a thread draft

Dictation is **Off** by default and currently implemented only for OpenAI. It is unreleased; a
paid OpenAI session and real-device mobile tests are still pending. Dictation does not change the
thread's model.

**Before you enable it:** Studio relays microphone audio to OpenAI while you record, before you
press **Send**. OpenAI may bill your API project separately from any chat subscription and may
retain audio under its [API data controls](https://developers.openai.com/api/docs/guides/your-data).
Not sending the draft does not undo the audio already relayed.
The Logs panel shows dictation session outcomes, timings, and failure categories, not audio, draft
transcripts, credentials, or raw provider errors.

1. In **Crossroads → Settings → API keys**, add a dedicated OpenAI key. Use Studio's own HTTPS
   listener or a signed-in tab on local loopback; a TLS-terminating reverse proxy is not accepted for
   key changes. You can replace or remove the key there without restarting. **Configured** means Studio
   can read the key locally; it does not verify your OpenAI key or model. On the same secure
   connection, the API keys section shows a recognized prefix and the last four characters for
   keys long enough to mask safely; the rest of the key is never shown.

   For shell provisioning instead, run on the Studio host as the daemon's user. The
   daemon reads `audio/openai.key` in its global state directory, not Pi's credentials or the service
   environment. The default is `~/.local/state/pi-studio/audio/openai.key`; use the daemon's actual
   state directory if it uses an absolute `XDG_STATE_HOME` (with the `pi-studio` subdirectory),
   `--state`, or `PI_STUDIO_STATE`. The state directory must belong to the daemon user and must not
   be writable by group or others. The `audio` directory must be private, and `openai.key` must be a
   regular file owned by the daemon user, with mode `0600` and no links.

   In Bash on Linux, paste the key at the hidden prompt, not into a command or shell history:

   ```bash
   (
     set +x
     set +a
     set -e
     umask 077
     state_dir="$HOME/.local/state/pi-studio"  # Change this if your daemon uses another state directory.
     audio_dir="$state_dir/audio"
     [[ ! -L "$audio_dir" ]]
     install -d -m 700 -- "$audio_dir"
     tmp=$(mktemp "$audio_dir/.openai.key.XXXXXX")
     trap 'rm -f -- "$tmp"' EXIT
     unset audio_key
     IFS= read -rsp 'OpenAI API key: ' audio_key
     printf '\n' >&2
     [[ -n "$audio_key" ]]
     printf '%s\n' "$audio_key" > "$tmp"
     unset audio_key
     mv -fT -- "$tmp" "$audio_dir/openai.key"
   )
   ```

2. In **Crossroads → Settings → Audio → Transcription model**, select the bundled OpenAI live
   transcription model. Studio lists it out of the box and never selects it for you. Choose **Off**
   to disable dictation. No model list file is required.

   To offer additional [compatible Realtime models](https://developers.openai.com/api/docs/guides/realtime-transcription),
   the daemon user can add a JSON array of `openai/<model-id>` strings to `audio/models.json` in
   Studio's state directory. Use a private `audio` directory (mode `0700`) and a file that group and
   other users cannot write. Reopen Settings to pick up changes. An existing model outside the list
   stays selected until you change it.
3. Open or reload the board in a browser with microphone support. Plain HTTP works on loopback
   (`localhost` or `127.0.0.1`) in the browser running on the daemon machine. From another device,
   use HTTPS with a certificate the browser trusts; plain LAN HTTP cannot capture the microphone.
   If you use a reverse proxy, it must forward WebSocket upgrades.

On desktop, click the mic in the thread composer to start and click again to stop. Or activate a
thread card and hold bare `m` while no editor has focus; release it to stop. On mobile, tap the
mic once to start and again to stop, or press and hold to record until you lift your finger, even
if it has moved off the button. Allow microphone access when prompted and wait for the
**recording** status before speaking.

The final transcript is appended to the current editable draft, including any text you typed while
recording. Review it and press **Send** yourself; stopping never sends a message to the thread.
Bare `m` no longer toggles the minimap, even with dictation off. The map is still under
**Board settings → Canvas → Overview map**.

## Put stickers on a card

Press and hold the heading of a thread or note to open its sticker wheel. On Classic, start dragging
without pausing to move the card. With the keyboard, focus the heading and press **Enter**.

Pick any mix of the eight stickers. Pick one again to remove it. Select **Done** when finished, or
slide to a single sticker and release to toggle it in one gesture. Select an existing sticker to
reopen the wheel. The board saves stickers with the card. **Merge** and **Revisit later** are visual
reminders; they do not merge a branch or schedule a notification.

## What lives where

Two kinds of state, and the difference matters the day a folder moves.

- **The project's own state lives in the project.** The first time a folder is opened, the daemon makes
  `.pi-studio` inside it, holding `board.json`, `sessions/` (one pi transcript per thread) and
  `gitgraph.json`. That folder and `.agents/` are kept out of `git status` through the repository's
  local `info/exclude`, never a tracked `.gitignore`. Worktrees are where they were: a thread works in
  `<repo>/.agents/<id>` on a branch of its own.
- **The machine's records live under XDG state**, in `~/.local/state/pi-studio`: the daemon token and
  port, the list of opened folders, and the prompt edits. `--state <folder>` or `PI_STUDIO_STATE` moves
  that folder only, which is what lets a development instance keep records of its own.

A folder that is moved or cloned elsewhere does not bring its state with it: no path is rewritten, so a
registered folder that is gone reads as missing instead of quietly opening an empty board. One opened
folder has one `.pi-studio`, so two daemons must not work on the same project folder at once. Where
`.pi-studio` cannot be made or written — a read-only folder, a link standing at that path — the board
refuses to open and says why, rather than accepting work it could not save.

Boards and sessions an older pi-studio kept under `~/.pi/agent/state/pi-studio` are imported once, by
copy, the next time their folder is opened: the board, the whole session files and the Git view state,
with ids and history intact. The old files stay where they are. The import is recorded in
`.pi-studio/legacy-import.json` inside the folder and in `legacy-import.json` under the machine's state,
so it happens once; delete that folder's `.pi-studio`, or just those markers, and the next open copies
the old files again.

### A second instance

`--state` moves the machine's records, which is what lets a development instance run beside the stable
one. Each keeps its own token, port and list of folders:

```bash
pi-studio                                                        # stable
node server.ts --no-open --state ~/.pi/agent/state/pi-studio-dev  # a second one
npm run dev:alt                                                  # the same, watching the code
```

A daemon whose folder is not the usual one names itself after that folder: in its console line, in the
board header next to the workspace, and in the browser tab title (`pi - pi-studio · pi-studio-dev`).
The board's id follows the folder, so the same repository opened in both is one board with two daemons
writing the same files — which is why the two instances belong to different folders.

## Prompt edits survive an update

Every prompt the studio ships — the board conventions, the roles, the modes, the flows, the verbosity
and audience files — is edited on its settings page. The edit is kept under the machine's state folder,
with the shipped default it was based on pinned beside it, so an update replaces the defaults and never
your words. When an update changes a prompt you have edited, `pi-studio update` writes a report under
`prompt-update-reports/` that puts your copy, the old default and the new one side by side with diffs.
Nothing is merged and no screen shows it: the report is a file, and a thread can read it and settle each
prompt with you.

## Plugins

A plugin is a program of its own that the daemon starts and talks to over its own pipes. It can read a
board, post notes, drive threads, follow the runs they produce, and put a panel of its own in the toolbox,
drawn in a frame sandboxed away from the board. It runs as you and is handed no token, and the daemon
starts one only when you name it in `~/.local/state/pi-studio/plugins.json`: nothing is installed,
downloaded or asked for, and a folder you open can never register one.

The repository ships no plugin of its own: a row names an executable you already have, or a plugin
folder an install of your own carries. A panel a plugin puts on the board is served by the daemon from
the files that plugin declared, in a frame with no origin of its own.

`docs/plugins.md` has the protocol, the methods a plugin may call, the rules for a panel and how a
package that ships one is staged, and `examples/plugins/scratch-card` is the whole system written in
Rust.

## From another computer

`--host 0.0.0.0` (or `PI_STUDIO_HOST`) puts the board on every address the machine answers on, which is
what another computer on the same network needs:

```bash
node server.ts --no-open --host 0.0.0.0
```

or `npm run server`, which is that same line.

The console prints the local link first and then one link per address (`also on https://192.168.…` when
TLS is on, `also on http://192.168.…` when it is not), so the line to open on the other machine is
already there, token and all. On this machine the printed local link is plain http on the port below
the HTTPS one; the HTTPS port itself answers plain http with nothing at all, so typing it there needs
the `https://` and a browser that trusts the certificate, or the printed local link instead. Nothing
else changes: the agents,
the files and the saved conversations stay on the machine that runs the daemon, and a tab on any device
watches the same board.

Anyone holding that link can ask an agent to run anything on that machine, and the traffic is plain
http. Keep it to a network you trust, or put a tunnel in front of it. The folder dialog belongs to the
daemon's own screen: from another machine, type the path when it offers the field instead.

## How it works

```mermaid
flowchart LR
  tab["browser tab<br>the board"]
  daemon["pi-studio daemon<br>loopback, one token"]
  agent["Pi RPC or agy ACP<br>one child per running thread"]
  tree["git worktree<br>a branch per thread"]
  state["project folder<br>.pi-studio: board, sessions"]

  tab -- "type, steer, answer" --> daemon
  daemon -- "prompt and steer" --> agent
  agent -- "cards, notes, questions" --> daemon
  agent -- "commits" --> tree
  daemon -- "writes the board file" --> state
```

**Workspaces** are folders you have opened before. The crossroads at `/` lists them, previews the
selected one, and opens it as a board in a tab of its own (`/w/<id>`); asking again reuses that tab.
The folder dialog is the machine's own, through `zenity`. A workspace's board, its threads and their
layout live in that folder's own `.pi-studio/board.json`, and the list of folders you have opened lives
in the machine's state folder.

**Scratch** is the first row of that list. A folder in the machine's temp spot, made again whenever it
is gone, for the question that deserves no project and for the scripts that are all thrash. Its threads
work there directly, because it is not a repository and there is no branch to cut. The `empty` button on
its row stops whatever is running, then deletes the files and the cards and keeps the settings; it asks
twice, and the first press only arms it for four seconds.

**Threads** are cards. A thread is created with `+` and starts its agent on the first message. Pi
writes its session under the folder’s own `.pi-studio/sessions/`; agy manages its own session data.

**Notes, sources and questions** are what a thread draws beside itself: a table or a chart, a file opened
at the line that matters, a question with buttons it needs answered. The board keeps each one where it
was put.

**Steering** redirects a Pi run in progress. For agy, **Queue next** puts the message next in line
without interrupting the current run.

**Worktrees** keep the threads out of each other's way. In a repository, each thread works in its own
worktree on a branch of its own.

**The whole graph is a drawer away.** In a repository, `g` on the board rolls that repository down over
it as the full graph: every branch, every commit, the commit details pane and the diff. The page and its
client are pi-studio's own, in `public/gitgraph.html` and `public/client/gitgraph/`, so nothing has to be
installed for it and nothing is read out of an editor. A workspace with no repository gets a sentence on
the page instead of a blank drawer, and the rest of the board keeps working.

It speaks the message protocol of [Git Graph Libre](https://github.com/PlohnenSoftware/git-graph-libre)
(PlohnenSoftware, AGPL-3.0-or-later), which in turn descends from
[Git Graph](https://github.com/mhutchie/vscode-git-graph) by Michael Hutchison — the shape of every
command and reply here, and the graph the board draws, come from that lineage. The code is pi-studio's
own; this paragraph is a thank-you, not a licence.

**A boss thread** spawns children instead of working. It decides what the work needs — on `auto` the
steps are its own, and a flow a human pinned is a recipe it follows — and gives each child one role;
[docs/boss-and-subagents.md](docs/boss-and-subagents.md) draws the three flows and says what each role
may do.

The daemon listens on loopback unless told otherwise, and every data route needs the token it printed.

## Checks

```bash
npm ci           # once; the checks and the build use the locked dev dependencies
npm run check    # syntax, imports, tsc, node --test and the smoke suite, run in parallel; scoped by the hash cache
npm run check -- --full  # whole test suite, for merging into main
npm test         # the unit and route tests on their own
npm run smoke    # two daemons against scratch folders; exits 1 on the first failure
npm run package  # the release assets: the tarball, its .sha256 and install.sh, under release/
```

## Releases

Versions are ZeroVer (`0.MINOR.PATCH`) and the notes for each one are in [CHANGELOG.md](CHANGELOG.md).
Work lands on `dev`; merging `dev` into `main` and tagging that merge with an annotated
`v0.MINOR.PATCH` is what publishes. The tag starts `.github/workflows/release.yml`, which proves the
tag, `package.json` and `package-lock.json` name one version, runs the full check gate, builds
`pi-studio-<version>.tar.gz` with its `.sha256` and `install.sh`, and uploads those three to a draft
release before publishing it as the latest. The notes it publishes are the dated `CHANGELOG.md` section
for that version: a version without one, or whose notes still carry a thread marker such as
`[t-c70e4c65]`, is refused rather than published with a placeholder. A published version is never
replaced: a broken release is repaired with a new version.

## FAQ

**Settings says "could not read the settings document from the daemon: forbidden" — and `/workspaces` and `/events` return 403 too?**
The browser has no session cookie for that hostname. The token link trades the token for a 30-day cookie per hostname; opening the board without it, or on a different host or port than the one you signed in on, leaves the data routes with nothing to check against and they answer 403. Open the token link (printed at boot, also kept in `daemon.json`) through the exact address you will keep using, once per address.

## Layout

```
server.ts         the entry: reads argv and starts the daemon
server/           the daemon, one module per subject
  main.ts         the request handler and the route table
  routes/         one file per route group, board routes under routes/board/
  store.ts        the boards in memory, on disk, and the three shapes they load from
  cards.ts        the wire shape of a card; bus.ts the fan-out to every open tab
  child/          the `pi` child: its argv, its prompts, its output, its turns
  git/            the repository
    gitgraph/     the answers the Git Graph page asks for: its dispatch, its reads, its writes
  worktrees/      making a thread's worktree, naming its branch, retiring it
  paths.ts        every path and the JSON io; types.ts the shapes that cross a boundary
public/           the board client: index.html with its styles, welcome.html for the crossroads
  client/         board.js, and beside it mermaid 11.17.2 and Chart.js 4.6.1, MIT, fetched the
                  first time a card carries a fence they draw
  gitgraph.html   the graph page a tab or the drawer loads, its client modules under
                  client/gitgraph/, and the drawer the board rolls down (client/git-drawer.js)
bridge/           the extension a child loads so a thread can draw on its board
bin/pi-studio     the launcher: `--version`, `update`, `uninstall`, then the daemon
bin/manage.mjs    the managed copy: version folders, the update, the uninstall
bin/build-release.mjs  the release build: compiled JavaScript staged into the tree an install copies
bin/install.mjs   `npm run install:local`: build that tree, then install it for this user
bin/smoke.mjs     two daemons against scratch folders, and the routes a change can break
bin/check-imports.mjs  every import resolves, and every client module is served
.github/workflows/release.yml  an annotated version tag checked, built and published
.github/workflows/pages.yml    `site/` published as the project page
test/             node --test: the restore paths, git, worktrees, the child, the routes
docs/             settled plans and briefs; docs/media holds the picture above
TODO.md           the one list of what is open: a fix, a feature, a chore
STATE.md          what works, and what does not work yet
```

What is still open lives in [TODO.md](TODO.md); what works, and what does not, is in
[STATE.md](STATE.md).

pi-studio began as the dashboard extension, which was a view of one pi session and could never
supervise more than one agent.
