# Packaged desktop benchmark (Electron vs. Tauri)

Run both builds on the same Apple Silicon Mac, from a logged-in desktop terminal.
Install the Xcode Command Line Tools, quit both apps and other WebKit apps
(Safari, etc.), and keep background activity low. Use equivalent, already
onboarded app profiles/workspaces and the same model/settings. Leave the local
model server running and already warmed. Do not run this on a shared desktop:
macOS can launch WebKit XPC helpers outside the application's parent tree.

```sh
sudo -v
bun scripts/desktop-bench/cli.ts \
  --electron-app '/path/to/Electron MARS.app' \
  --tauri-app '/path/to/Tauri MARS.app' \
  --cold-runs 5 --warm-runs 5 --interleave \
  --chat-hook '/path/to/your/chat-workload.sh' \
  --output "$HOME/mars-desktop-results"
```

The chat hook runs after idle sampling on **every** launch. Make it reset to
an equivalent chat state, submit the same prompt using the same model, and
return at the same checkpoint (e.g. after a reply isn't streaming anymore).
Its environment includes `BENCH_APP` (`electron`/`tauri`), `BENCH_APP_PATH`,
`BENCH_APP_PID`, and `BENCH_PHASE`. Or replace the hook with `--manual-chat`
and use the same chat interaction at the prompt on each run; sampling begins
after `--chat-settle-ms` (default 30 seconds in manual mode).

## Protocol and interpretation

- **Cold:** Quit/reap the last run, run `sudo -n /usr/sbin/purge`, and capture
  the process baseline just before timing launch. The harness fails if purge
  is unavailable, rather than silently calling a restart cold. It does not
  clear persistent application state or claim equivalence to rebooting.
  **Warm:** Relaunch a terminated, recently run app without purging; an
  unmeasured priming launch is used if necessary. `--interleave` alternates
  which app goes first each round.
- **Window:** The timer stops on the first on-screen, nontransparent,
  layer-zero window for the app PID at exactly 1280×800 logical points
  (outer size; configurable). Current Tauri source config defaults to
  1280×840 logical content points, so the probe can normalize a visible
  main-sized window externally via Accessibility. Grant the launching
  terminal Accessibility access and use a display large enough for the target.
  Startup includes any time spent normalizing the geometry. For startup
  comparisons without that cost, use packaged builds already opening at the
  same target outer size.
- **Memory:** Sample every run after the idle settle and again after the chat
  settle. Include the root, descendants and WebKit helpers with matching app
  metadata or newly spawned, launchd-parented helper PIDs absent from the
  prelaunch snapshot. JSON records the attribution for each PID. Delta-only
  attribution is an inference on a quiet desktop; it cannot distinguish
  simultaneous unattributed WebKit launches. Delta-only helpers are not
  signaled; if they outlive the app, the harness stops instead of guessing.
  Exclude known model servers and all their descendants; use repeated
  `--exclude NAME` for other servers. Physical footprint (macOS `top`
  MEM, with `footprint`/`vmmap` fallback) and `ps` RSS are summed separately,
  with per-process samples and categories. RSS double-counts shared pages;
  summed per-process physical footprint is not system-wide unique memory.
- **Gate:** Compare medians from this invocation only. Tauri must reduce
  cold-start time by ≥15% and idle physical footprint **and** idle RSS by
  ≥20%; memory statistics use all cold and warm runs. The JSON has raw
  runs, mean, median, nearest-rank p95, min/max, and the separate gate
  results. A failed performance gate is reported in both files, not a CLI
  execution error. No previous baseline is used.

## Linux X11

Use a dedicated X11 desktop with a window manager and install `wmctrl`,
`xwininfo`, `xprop`, and `xdotool`. The same command works with packaged
Linux executables or unpacked app directories in place of the macOS bundles.
Set `DISPLAY` if the desktop is not on `:0`. The geometry target is in X11
pixels including window manager decorations; resize time is included.

Linux cold launches attempt a non-interactive filesystem cache drop with
`sudo -n`. If unavailable (for example, in a container), the benchmark
continues and records the failure for each affected launch in both reports;
these samples are restarts, not cache-cold measurements. They remain in the
launch table but not the cold summary. The cold gate is unavailable if any
cache drop failed, since the two arms no longer have complete pairs.

Linux memory uses the app's process ancestry and launch session. RSS, PSS
(proportional set size), and private clean plus dirty are read from
`/proc/<pid>/smaps_rollup`. If unavailable, `/proc/<pid>/status` provides RSS
and anonymous RSS as a private-footprint approximation; whole-tree PSS is
unavailable if any process needs this fallback. The private footprint
replaces macOS physical footprint in the memory gate.

## Fixture mode

```sh
bun scripts/desktop-bench/cli.ts --dry-run --output /tmp/mars-example
bun test scripts/desktop-bench
```

Override the synthetic data with `--dry-run --fixture path.json`. The
fixture format is `{"runs":[{"app":"electron","phase":"cold","startupMs":1274,
"idle":{"physicalBytes":524288000,"rssBytes":618659840},
"chat":{"physicalBytes":555745280,"rssBytes":650117120}}]}` (also accepts
`"tauri"` and `"warm"`). Fixture samples drive the report regardless of
the run counts requested on the CLI. Fixture gates are illustrative only.
