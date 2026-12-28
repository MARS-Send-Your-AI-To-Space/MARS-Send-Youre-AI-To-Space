# MARS Desktop

The desktop opens a new, light-by-default workspace: a narrow navigation rail,
Bots sidebar, Needs you queue, and session list. Settings, Customizations, Help,
and the local profile live at the bottom of the rail. This is a MARS-branded
rebuild based on Devin's public product reference, not a signed-in or pixel-verified
copy of Devin Next.

## Open and try it

Use Bun 1.4.4 and the repository's locked dependencies.

```sh
bun install --frozen-lockfile --ignore-scripts
bun run --cwd apps/shell native:install
bun run --cwd apps/shell package
```

On Linux, install the generated `apps/shell/dist/installers/*.deb`, then open
**MARS** from the application launcher. On macOS, packaging on a Mac produces a
DMG for that Mac's architecture; open it and drag MARS into Applications.
On Windows x64, install the generated `*-windows-x64-setup.exe` and open
**MARS** from the Start menu. Packaging on Windows requires NSIS 3.11
(`makensis` on PATH, or set `MARS_MAKENSIS` to its full path). Protected
local MCP servers are not available on Windows.
The packaged app includes its own workbench and a demo project. Use the native
Project menu to open your own project or set up the verification sandbox.

For a browser preview of the **same renderer**, without packaging:

```sh
bun run --cwd apps/shell preview
```

Open port 4173. This preview can create bots, save/search session drafts, edit the
local profile, change themes, and install built-in workspace mods. It cannot run
agents, store model keys, install agent tools, or fabricate AI responses. Those
operations require the installed desktop app and its native bridge.

## Assistant cancellation contract

Show Stop only if `typeof marsAssistant.cancel === "function"`. Electron
omits this optional method. Use a fresh UUID as `turnId` for each send or
interaction. Tauri's `cancel(turnId): Promise<boolean>` sends
`{ action: "cancel", turnId }` to `assistant_request`. True means the
matching turn accepted cancellation; false means there was no matching
cancellable turn (including one already committing). Wait for the original
request before starting another. On cancellation it resolves to
`{ ok: false, error: "Reply stopped." }` after the provider process exits.
Keep the draft and discard the preview: neither the prompt nor the partial
reply is committed. Prior completed turns remain unchanged.

## Working with the app

- **Bots:** create a reusable name, description, instructions, and color. Bot
  instructions are included in sent requests. Deleting a bot keeps its sessions.
- **Sessions:** save a draft or send a request. Agent sessions use the existing
  task engine; Chat uses the existing assistant bridge. Sending a chat requires
  explicit consent to transmit its message/history to the model provider.
- **Permissions:** Read is selected initially; file edits and command execution
  are off. Choose host checks before starting a session. No checks means no
  verified result. The host enforces permissions, budgets, and verdicts.
- **Session details:** inspect changes and host checks. A completed task is not
  necessarily verified. Verified patches can be saved through the existing
  native patch handoff, which rechecks the candidate and patch digest.
- **Needs you:** model setup plus paused/failed tasks from the live workbench.
- **Mods:** Compact layout, Focus mode, and Midnight are local appearance mods.
  The Tools & skills library uses the existing verified native installer and
  permission dialog; it is not an arbitrary-code marketplace.
- **Settings:** connect/manage the OpenRouter key through the native key window.
  Keys are never written to renderer local storage.
- **Customizations → Appearance:** choose Light, Dark, Mars, or System. Mars pairs
  warm charcoal and rust surfaces with copper accents and ivory text. Your
  choice is saved on this device; the default remains Light.

Bots, profile, appearance, installed workspace-mod IDs, and local drafts use
`mars.desktop.v1` in local storage. Workbench task state and assistant chat history
remain host-managed. The new entry point does not import the retired workbench
screen/controller; those modules remain solely to preserve backend regression
coverage during the UI replacement.

**Team Chat.** Launch MARS with `MARS_DESKTOP_TEAM_URL` set to your MARS Team
service's base URL and `MARS_DESKTOP_TEAM_TOKEN` supplied by your launcher or
secret manager. The desktop only accepts loopback by default. To opt in to a
remote service, use HTTPS and set `MARS_DESKTOP_TEAM_ALLOW_REMOTE=1`. Without a
connection there are no conversations or demo messages. The token is used by
the main process only. With an authorized repository and its checkout open in
MARS, use **Mention / quote code** to find a path at the current commit. Add a
suffix such as `source.ts:10-20` to quote only those lines, or prefix the path
with `repo-id::` to choose a specific authorized repository or fork. Long
paths are searched by prefix; select the full path in the results.
Choose **Inspect** on a quote to see the original lines at the pinned commit.
On Team servers with tracking enabled, the preview also shows whether the
code changed or moved, including its new location when known. **Refresh**
checks the registered repository's committed HEAD again, ignoring unsaved
and staged edits. It never replaces the original quote.

**Knowledge.** On Linux with anchored procfs reads, the bundled local workbench
indexes TypeScript, JavaScript, Python and Go in the selected read-approved
session's workspace in memory.
Select a function to see direct callers and possible impact up to three hops.
Open **Rename preview**, enter a new name and choose **Preview** to see each
indexed change by file, line and column. Repeated uses appear separately even
when they share a caller. This does not change files or check for name clashes.
The view refreshes when it sees a newer task revision; use **Re-index** for
intermediate edits. Unsaved editor buffers and the original checkout are not
the task workspace. The index follows named and const functions with relative
imports in TypeScript/JavaScript, Python functions with local imports and
direct class references, and Go package functions and receiver methods within
the same directory.
Dynamic dispatch, external packages and custom import paths can be missed.
It reads up to 80 files (128 KiB each, 1 MiB total) and shows up to 180 nodes,
360 relationships and 4,096 rename locations across the index. A partial
index warns of omitted evidence. No project code runs or leaves the device.

To use a Graphify graph instead, set `MARS_DESKTOP_GRAPHIFY_WRAPPER` to the absolute
path of an operator-installed, OS-sandboxed wrapper for the pinned graphify
CLI. The wrapper is not read from project settings. A Graphify graph appears only
when an approved session has built one for its current workspace revision;
saved memory can still appear independently.

**Editor.** Unsaved editor tabs persist per project in the local desktop
profile. The Editor's recovery notice appears after relaunch until the
recovered edits are saved or discarded.

**Rewind a local edit.** Open the text files you want to protect in Editor
before applying a reviewed agent patch locally. Keep them open and choose
**Refresh** afterward. For each changed file, select its tab and choose
**Preview rewind** to see the reverse diff. **Back to editor** cancels;
**Edit files → Restore file** writes only that file. Unsaved edits, a changed
disk hash, or an incomplete preview block restore. No Git reset is involved.

One previous version per open tab is held in memory. Each save, restore, or
refresh that loads a change replaces it; closing the tab or window drops it.
Only versions the editor saw are available, not intermediate external writes,
created or deleted files, or changes inside isolated task workspaces.

## Shortcuts

| Shortcut | Action |
| --- | --- |
| Ctrl/⌘ K | Search sessions |
| Ctrl/⌘ N | New session |
| Ctrl/⌘ Enter | Send request |
| Escape | Close a dialog or the profile menu |

## Optional Supabase session sync

In the installed desktop, sign in to a local account, open the project you
want to pair, then use **Profile → Cloud sync → Send email code**. Read
the data notice and choose **Verify and sync this project**. On a second
device, open the matching project under a local profile and verify the same
email. Local names and passwords need not match. A local profile pairs with
one verified identity and one project; all devices using that email share
one library. Choose a different local profile and email for a separate library.

- Chats are resumable. Diverging offline exchanges become separate chats;
  the local branch is marked “Offline copy”. In **My Sessions**, open a
  personal task from another device to review its request as a new draft.
  Running tasks, approvals, logs, files, keys, team messages, bots and
  unsent drafts aren't transferred. Requests and messages can include pasted
  code, sensitive text and bot instructions. The service can read this
  content; this is not end-to-end encryption.
- Before uploading chats, MARS masks recognized credentials and configured
  provider keys in titles, messages and form submissions, including in older
  conversations. This leaves the original local history intact. Detection
  is not exhaustive; don't paste secrets into chats or task requests.
- Sync runs on connection, periodically while using the workspace, and via
  **Sync now**. Check Profile before switching devices. The shared library
  is bounded to 50 chats, 200 task summaries and about 8 MB. An exceeded
  limit or a detected provider key pauses uploads; local history holds up to
  100 chats so even a full import leaves space for new conversations.
- **Turn off on this device** removes the saved login, not local history,
  the identity binding or the server copy. Only the original identity and
  project can reconnect. The refresh token uses the OS key store where
  available; otherwise verify again after restart. Deleting the Supabase
  Auth user cascades to the server copy, not to device copies.
- **Remove my cloud copy** in **Profile → Cloud sync** asks you to confirm
  the linked account and project. It removes all synced chats and personal
  task summaries for that account, not the account or any device's local
  history. The server keeps only the account ID and two counters so offline
  and in-flight updates cannot restore the copy. If removal isn't confirmed,
  reconnect and retry it.
- Sync pauses on each device, including devices that reconnect after another
  has resumed. Signing in again does not undo the pause. **Resume sync →
  Resume and upload** opts just that device back in and can upload previously
  deleted history from its local copy. Leave it paused to keep that data local.

### Service operator

1. Use a dedicated Supabase project. Apply [sessions.sql](cloud/sessions.sql)
   in the SQL editor, including on existing installations before enabling
   removal. The upgrade preserves existing libraries. Keep row-level security
   enabled: users can read only their own row and write only through the
   account-scoped RPCs. Saves check both the revision and the deletion
   generation. Older desktops can sync until the first removal; upgrade
   them before resuming. Do not clear a library by deleting its row.
2. Enable email OTP with email confirmations and new email signups. Include
   `{{ .Token }}` in both **Confirm signup** and **Magic link** email templates.
   Configure SMTP for non-team addresses and appropriate Auth rate limits.
3. For normal desktop launches, set GitHub Actions **Variables** (not secrets)
   before building Desktop installers: `MARS_SUPABASE_URL` (HTTPS project
   origin) and `MARS_SUPABASE_PUBLISHABLE_KEY` (public `sb_publishable_` key).
   Packaged builds default to Google and GitHub when this pair is present.
   Optionally set `MARS_SUPABASE_PROVIDERS` to the enabled comma-separated
   subset of `google,github,apple,azure`. These values are public in the
   installer. Never supply a service key or an OAuth secret.
   Untagged builds warn and produce local-only installers if all three
   variables are absent. Tagged releases (including manual dispatch with
   a tag) require cloud configuration by default. To intentionally publish
   offline, set the Actions variable `MARS_DESKTOP_RELEASE_MODE=local`
   and clear all three settings. Remove that override before switching
   back to cloud. A cloud build summary confirms configuration only, not
   hosted schema compatibility, OAuth redirects or two-device sync.
   For local packaging, use the same names with `MARS_PACKAGE_` in place of
   `MARS_` during `bun run --cwd apps/shell package`. Omit all three for
   an unconfigured installer; incomplete or invalid build settings fail
   packaging. Changing defaults requires rebuilding, not a user shell setup.
   At launch an explicit URL or key overrides the whole package configuration:
   provide both and the desired providers (otherwise email only). A partial
   pair disables cloud sync. Setting just the provider list overrides only
   the bundled choices; an empty runtime list selects email only.
4. For optional browser sign-in enable Google and GitHub in Supabase Auth
   → Providers. Use the provider callback shown there (normally
   `https://<project>.supabase.co/auth/v1/callback`) in each provider console.
   Keep provider secrets in Supabase only. Under URL Configuration add
   `http://127.0.0.1:*/mars-auth/*` to Redirect URLs for the ephemeral
   loopback port and single-use path. Append `,apple,azure` to the provider
   list for Apple and Microsoft once configured.
   For Microsoft require verified emails and configure the `xms_edov`
   optional claim as described in [Supabase's Azure guide](https://supabase.com/docs/guides/auth/social-login/auth-azure).
5. In Profile → Cloud sync choose a provider. The system browser handles
   signup or login without a new cloud password. Check the account and
   project in MARS before confirming sync. This does not replace local
   profile unlock. If the browser closes early, cancel in Profile and retry.
6. Verify with disposable accounts before rollout. No hosted setup or user
   enrollment runs as part of the build.

For an isolated test from the repository root run
`bash apps/shell/cloud/test.sh` with Docker Compose, curl, OpenSSL and Bun.
This creates a disposable local PostgreSQL, GoTrue, Mailpit and PostgREST
stack on loopback ports 19425–19427 and removes it afterward. Do not deploy
the test stack or its test-only database roles.
