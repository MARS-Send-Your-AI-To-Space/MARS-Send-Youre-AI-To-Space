# Wave 3 gate log — BASES-1 (1 January 2027)

Scope: ROADMAP B1–B3 (real Bases direct attach, worker process/CLI, limits, local
consent, control, worker builds, self-hosted relay with end-to-end encryption, signed
installer/checksum verification, Windows worker target). B4 "Run on" picker, B5 Docker
sandbox, SSH attach and Google Colab G0–G4 are out of scope and not claimed. The
`apps/desktop` Rust app and Bases v1 files (`worker.ts`, `hub.ts`, `protocol.ts`,
`sandbox.ts`, `bases/index.ts`) were not changed.

## Gate summary

| Gate | Label | Evidence | Notes / unverified |
| --- | --- | --- | --- |
| B1 — real two-process direct attach | **Met with notes** | `attach.e2e.test.ts` 13 pass (12 required assertions + reconnect): wrong pin sends nothing; same safety phrase; folder consent deny/EOF/yes; read/write/diff/tree hash with `..`, symlink and bad `expected_sha256` refused with no change; `read_only`/`read_write`/`full` policy plus per-command approval; join key reuse/expiry and elevated `full` refusal (including resume with an existing `full` config); oversized >256 KiB file refusal; secret scans; offline `conformance.test.ts` unchanged. `framing.test.ts` 12, `transport.test.ts` 8, `pairing/framing/transport` suites pass. | Runs on Linux loopback. The host listener in the attach test is `HostBaseService` inside the test process; the worker is a real spawned `mars worker start` CLI child. `mars bases host` and `mars bases relay` were smoke-started and stopped cleanly on loopback but the full pairing journey was not repeated through the `mars bases host` CLI process. Client-side `connectMutualTls` observes `secureConnect` then close for a revoked cert; the host rejects at the TLS handshake and no session frame is accepted. |
| B2 — limits, local consent, control, builds | **Met with notes** | Real `ExecRunner` in `process-runner.ts` (7 tests: timeout, truncation, cancellation, spawn failure, env masking, etc.); execute timeout default 120 s / max 3600 s and output cap default 1 MiB aligned; "Ask on this computer" allowed and denied paths tested in `attach.e2e.test.ts`, including `job_cancel` while the local prompt is open so a later `y` cannot spawn; Stop everything cancels running and pending work; local stop and SIGINT/SIGTERM win and write audit; lost command start is never retried; reconnect after dropped socket/kill uses fresh session ids and no stale live status; worker builds for `bun-linux-x64`, `bun-linux-arm64`, `bun-darwin-x64`, `bun-darwin-arm64`, `bun-windows-x64` compiled with Bun 1.4.4 and a signed manifest of SHA-256 checksums. | Runtime verification is Linux only; macOS and Windows artifacts were compiled and manifest-verified, not run on those OSes. The Windows worker's path validation/folder consent is POSIX-only, so Windows runtime folder grants are not supported yet (build/verify only). No macOS notarization or Windows Authenticode signing (operator credentials needed). Worker-level pause is covered by offline `execute.ts` pause/startOnce and the wire `stop_all`/local stop paths; there is no separate worker pause frame in the protocol. |
| B3 — relay, E2E encryption, installer, Windows worker | **Partial** | `relay.test.ts` 8 pass: host-signed tickets bind base/channel/expiry, forged/tampered/expired/wrong-host tickets refused, local relay forwards sealed frames end to end, relay memory/logs contain no plaintext/paths/commands/keys, captured relay frames cannot be decrypted, wrong host identity refused, revoke closes the live channel at once and blocks future tickets, state `0700`/`0600`. Relay CLI smoke: `mars bases relay --port 0 --state ... --host-key ...` starts, prints pin, stops cleanly. `scripts/worker-artifacts.test.ts` 7 pass: valid artifact passes; modified bytes, wrong signature, missing artifact, insecure `http://` URL, and unverified execution paths rejected; installer never executes artifact. Windows build target compiled (`mars-worker-windows-x64.exe`, ~115 MB) and verified against the signed manifest with a test key. | **Partial — not wired:** `HostBaseService`/`WorkerRuntime` and the join line still use pinned direct TLS; `RelayPeer` is the working host/worker relay endpoint library tested end to end, and the join-line relay address switch is not implemented. The Windows path policy/grant consent requires POSIX `/...` paths, so Windows runtime folder grants are not usable yet (build/verify only). Download over real HTTPS was not exercised against a network (tests cover local files and reject non-TLS URLs; no internet calls). No production signing keys, final domain, hosted relay service, or release artifacts were created. Real Windows runtime and macOS runtime remain untested. |
| B4 — "Run on" picker | **Not started / blocked** | — | Out of scope for BASES-1. |
| B5 — Docker sandbox | **Not started / blocked** | — | Out of scope for BASES-1. |
| G0–G4 — Google Colab | **Blocked** | — | No Google Cloud project, OAuth client or Colab account available; unchanged. |

## Checks run

Commands were run in the chat workspace with Bun 1.4.4:

- `bunx tsc --noEmit` — exit 0.
- `bunx biome check .` — exit 0 (final run: 127 warnings, 170 infos, 0 errors; warnings are
  pre-existing style diagnostics plus non-null assertions in new tests).
- `bun test packages/workbench/src/bases` — exit 0: 156 pass, 1 skip, 0 fail (10 files,
  2164 expect calls), including `attach.e2e.test.ts` 13 pass, 0 fail.
- `bun test apps/cli/src/cli-help.test.ts apps/cli/src/cli.test.ts` — exit 0: 31 pass,
  0 fail (22 snapshots, 550 expects). Note: the repository has
  `apps/cli/src/cli-help.test.ts`, not `help.test.ts`.
- `bun test scripts/worker-artifacts.test.ts` — exit 0: 7 pass, 0 fail (83 expects).
- `bun run audit:sources` — exit 0: 30 source entries validated offline.
- `bun test apps/shell/test/static-scan.test.ts` — exit 0: 1 pass, 0 fail (586 expects).
- `MARS_WORKER_SIGNING_KEY_FILE=<temp test key> bash scripts/build-worker.sh` — exit 0;
  compiled all five targets, printed SHA-256 checksums, wrote signed `manifest.json` and
  `manifest.json.sig`. `bun scripts/verify-worker-artifact.ts verify ... --target` (via
  `--public-key @<temp public key>`) — exit 0 for the Windows artifact.
  `dist/worker/mars-worker-linux-x64 --help` — exit 0; `... stop` with a fresh
  `MARS_WORKER_HOME` — exit 1 with "No running worker was found." (expected).
- CLI smoke: `bun apps/cli/src/main.ts bases host --port 0 --state <temp>` — exit 0 on
  SIGINT, printed host pin, join line and expiry; `bun apps/cli/src/main.ts bases relay
  --port 0 --state <temp> --host-key <test key>` — exit 0 on SIGINT, printed relay
  address and certificate pin.
- `bun run check` — exit 1 at the `test` stage (the `&&` chain stopped before
  `smoke:execution check:team build`). The parallel test stage ran 4063 tests across 327
  files in 325 s: 4006 pass, 53 skip, 4 fail. Lint, typecheck and source audit passed in
  that run. Failures:
  1. `packages/execution/src/chat-ui-mold.test.ts` — "runtime advertises typed mold
     tools..." timed out at 5000 ms under parallel load; re-run alone: 2 pass, 0 fail
     (2.36 s).
  2. `packages/tasks/src/index.test.ts` — "appends 2000 events..." timed out at 30 000 ms
     under parallel load; re-run alone: 1 pass, 0 fail (5.85 s).
  3. `apps/shell/test/verification-example.test.ts` — environment-only: expected
     "Docker is not running or access is denied" but this VM reports "Docker CLI is not
     installed or executable" (`dockerHost` missing socket); Docker is absent here.
  4. `packages/optimization/src/optimization.test.ts` — environment-only:
     `worker_unavailable: GEPA worker venv missing`, no GEPA Python venv in this VM.
  Run separately after the failure: `bun run smoke:execution` exit 0;
  `bun run check:team` exit 0 (8 pass, 0 fail, 1 skipped offline case); `bun run build`
  exit 0. No assertions were weakened or skipped for these failures.
- After the audit fixes (elevated `full` refusal on resume/exec, `job_cancel` aborting
  an open local prompt, host `error` frame settling pending execute, doc corrections)
  the focused checks were re-run: `bunx tsc --noEmit` exit 0, `bunx biome check` on
  changed files exit 0, `bun test packages/workbench/src/bases` 156 pass, 1 skip, 0
  fail (2164 expects). The 325 s full `bun run check` above was run before those final
  fixes and was not repeated; its four test failures and environment-only causes are
  recorded above.
