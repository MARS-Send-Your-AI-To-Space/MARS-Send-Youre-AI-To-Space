# Bases protocol and threat model (B0)

Status: design for phase **B0** (Wave 1). This document defines the contract for
remote Bases. It is written before the code, so B1 can build against one clear spec.

What is real today, in Wave 1:

- The Rust desktop shows **Settings → Bases** and the **Add a Base** sheet on demo data.
- The sheet lists three Bases: **This computer** (Online), **Studio Mac** (Offline) and
  **Colab Base** (Not connected).
- A user can change the policy, revoke a Base, open the add flow for **Another computer**
  or **Google Colab**, and press **Simulate pairing (demo)**. That button only flips demo
  state. It opens no socket.
- This document.

What is NOT built yet in this design: no relay, no Google sign-in, no Colab worker.
Phases B2–B5 (and Colab G0–G4) are later waves. Where this document says "the worker
does X", it means the worker contract must do X.

**Port note (1 January 2027).** This document came to this repository with PR #412,
together with an offline implementation of parts of B1: pairing and join keys
(`pairing.ts`, `wordlist.ts`, `types.ts`), session execution and approvals
(`execute.ts`), and the confined workspace (`workspace.ts`). The ported worker file was
renamed from `worker.ts` to `workspace.ts` so it does not replace this repository's own
`packages/workbench/src/bases/worker.ts`. This repository's mainline already ships **MARS
Bases v1** (`bases/{hub,protocol,sandbox,worker,index}.ts` and the `mars base` CLI, PR
#408): that is the networked Bases implementation with a WebSocket hub and join tokens.
The ported modules are offline, in-process, exported from `packages/workbench/src/index.ts`
and are not wired to `mars base`. They have no socket or relay transport, and the desktop
Bases sheet still shows demo data. The implementation table in §12 describes these
ported modules only.

Related: [ROADMAP.md](ROADMAP.md) §5 (Bases), §6 (Colab Base), §7 (waves, bridge X).

---

## 1. Purpose and scope

A **Base** is a computer that runs work for Rovers and Outposts. There are three kinds:

| Kind | Example | What runs there | Phase |
| --- | --- | --- | --- |
| This computer | the desktop's own machine | built-in local worker | now (demo only) |
| Computer | "Studio Mac" on the same Wi-Fi, later over a relay | `mars worker` under the logged-in user | B1–B4 |
| Google Colab | a Colab runtime from the user's Google account | worker inside an ephemeral VM | G0–G4 |

The Outpost's brain, history and approvals stay on the MARS host. A Base only holds a granted folder and a worker process. A Rover or Drone uses a Base the way it uses a local tool: it asks for Read, Write or Execute. The worker checks the policy on its own side and refuses anything not allowed.

B0 scope: the demo UI in `apps/desktop/src/views/bases.rs`, the state actions in `apps/desktop/src/state.rs`, and this protocol. B1 starts the real work.

---

## 2. Pairing flow (B1)

### 2.1 The join line

The desktop generates this line and copies it. The user never types keys by hand.

```text
mars worker start mars-join-7kq2-x9fd-3mzp-8rtw-6hvc-2nbx-4zpq-8mta \
  --host 192.168.1.20:7443 \
  --pin 9f3a-c21e-7b04-58ad-2e61-0c73-94bb-16df
```

| Part | Format | Size | Meaning |
| --- | --- | --- | --- |
| `mars-join-…` | prefix + 8 groups of 4 lowercase base32 chars (no `0 o 1 l i u`) | 32 chars = 160 bits (at least 128 bits) | one-time bearer secret from a CSPRNG |
| `--host` | `ip:port` or `name:port` | port 7443 by default | where the worker connects out; nothing listens on the Base |
| `--pin` | 8 groups of 4 lowercase hex chars | 32 hex = 128 bits | first 128 bits of SHA-256 over the host identity public key (Ed25519, DER/SPKI) |

Rules for the join key:

- One key, one Base, one use. Default lifetime: **15 minutes**. The host may set a shorter time. The desktop shows a countdown and can cancel the key.
- The host stores only `SHA-256(join_key)`, never the key itself.
- The key is burned the moment a valid `pair_request` is accepted. A second use fails with `join_key_used`, even if the first attempt later fails.
- Treat the key like a password until it is used. Any tool that logs it is a bug. The worker deletes it from memory right after the exchange.

### 2.2 The pin check comes first

The worker connects to `--host` and starts a TLS 1.3 handshake where the host presents
its long-lived **identity key** as its certificate. Before the worker sends the join key
or any other secret, it compares the certificate fingerprint with `--pin`.

- Match: continue to `pair_request`.
- Mismatch or no TLS: stop at once. Print "Host key does not match the pin. Nothing was
  shared." Send nothing. Exit non-zero.

The host makes its identity key on first run and shows its pin in **Settings → Bases**.
A Base remembers the host key it paired with. If the host key changes later, the Base
refuses to connect and shows "Host key changed. Pair this Base again." This is fail
closed; there is no "continue anyway" button.

### 2.3 Safety phrase

Both sides derive a short phrase from the exchange:

```text
phrase_seed = HKDF-SHA256(ikm = join_key || worker_ephemeral_pub || host_ephemeral_pub,
                          salt = "mars-base-safety-v1", info = base_name, len = 8 bytes)
phrase      = word(seed[0..2]) + "-" + word(seed[2..4]) + "-" + two_digits(seed[4])
```

Example: `amber-fox-42`. The word lists are fixed in the source (256 short words, no
homophones). The desktop shows the phrase. The worker prints the same phrase in its
terminal. The person at the Base must confirm that both screens match **before** any
folder is granted or any tool call is accepted. If the phrases differ, the worker stops
and tells the user to revoke the Base on the desktop.

### 2.4 Folder consent, one folder at a time

Nothing is shared by default. After the safety phrase is confirmed:

1. The worker offers the folder where the join command was run as the first candidate.
2. The worker prints the full path and asks in the terminal:

   ```text
   MARS (Ronav's desktop) asks to access ~/Projects. Scope: read and write. Allow? [y/N]
   ```

3. No answer or anything but `y` / `yes` means no grant. The worker sends
   `folder_denied`.
4. The desktop can ask for more folders later. Each request is another local prompt.
   There is no "allow all". The home directory and the whole disk are never default
   grants. A grant for `/` or `~` needs a typed confirmation on the Base.

### 2.5 Policy pick, then online

After at least one folder is granted, the desktop picks the policy for this Base. The
default is **Full, with approvals**. The worker applies it locally and acks. Only then
does the desktop show the Base as **Online**, with name, OS, folders, policy and worker
version.

### 2.6 Sequence diagram

```text
 Desktop (host)                         Network                         Worker (Base)
      |                                                                    |
      |  create join key (15 min, single use)                              |
      |  show line: mars-join-… --host … --pin …                           |
      |                                                                    | user pastes line
      |                                                                    | worker opens TCP 7443
      |<================ TLS 1.3; host cert = identity key ===============>|
      |                                                                    | check SHA-256(pubkey) == --pin
      |                                                                    |   mismatch -> exit, send nothing
      |<------------- pair_request {join_key, worker_pub, os, nonce} ------|
      |  check hash, expiry, unused; mark used (burn key)                  |
      |  issue per-Base client key + session_id                            |
      |-------------- pair_accept {base_id, client_cert, phrase} --------->|
      |  show safety phrase                [channel is encrypted]          | print safety phrase
      |                                                                    | user checks both screens, types y
      |<--------------------- safety_confirm {session_id} ----------------|
      | user clicks "They match" in the app                                |
      |-------------- folder_request {candidate: cwd} -------------------->|
      |                                                                    | terminal: "Allow access to ~/X?"
      |<------------- grant_folder {path, mode: ro|rw, allowed: true} -----|
      |-------------- set_policy {policy} -------------------------------->| apply locally, ack
      |  Base shows Online                                                 | heartbeat every 5 s
```

Until `safety_confirm` and the desktop-side match are both in, the host drops every
frame except pairing frames. Until a folder is granted, every file request fails with
`no_grant`.

---

## 3. Two threads, two principals

| Principal | Runs as | Holds | Is trusted to |
| --- | --- | --- | --- |
| Desktop app / user | the logged-in desktop user | host identity private key, per-Base pair records, join key until burned | decide approvals, set policy, revoke |
| Host worker | the logged-in OS user on the Base | per-Base client key, grant list, policy, audit log | enforce policy locally, refuse out-of-scope calls, stop |
| Rover / Drone | a request stream from the host | nothing on the Base | ask only; every request passes the worker policy gate |

Rules for the worker process:

- Never run as root or Administrator. If started elevated, print a warning and refuse `Full, with approvals` until restarted as the normal user.
- B1 installs no service, daemon or login item. The worker runs only while the command runs. `Ctrl+C`, closing the terminal, or `mars worker stop` ends it and cancels all pending requests. Local stop always wins.
- The worker trusts no path and no command from the host. It re-checks grants, policy, canonical paths and approval tokens before any side effect.

### 3.1 Key storage

| Secret | Where it lives | Never |
| --- | --- | --- |
| Host identity private key (Ed25519) | desktop OS keychain (macOS Keychain, Windows Credential Manager, Linux Secret Service); fallback file mode 0600 | logs, telemetry, state export, crash reports |
| Join key | desktop memory + display only; host stores SHA-256 hash while unused | written to disk in clear, host logs |
| Per-Base client key | OS keychain on desktop; worker file `~/.mars/worker/keys/<base>.key` mode 0600, dir 0700 | logs, argv, environment |
| Worker config and grants | `~/.mars/worker/config.json` mode 0600 | shared folders, world-readable paths |
| Audit log | host `audit.jsonl`; copy on worker `~/.mars/worker/audit.jsonl` | secrets, env values |
| Colab OAuth tokens (G1+) | desktop OS keychain only | logs, state file, worker |

Secret values are zeroized after use. Error text names a field, never its value.

---

## 4. Transport (B2–B3)

### 4.1 Direct LAN first (B1–B2)

- The worker always dials out to `--host` on port **7443**. The Base opens no listening
  port. Same-machine tests use loopback `127.0.0.1`.
- TLS 1.3 only. The host certificate is the self-signed identity key; the worker pins it
  (`--pin` at pairing, stored fingerprint later). After pairing, the worker also presents
  its per-Base client certificate, so both sides authenticate (mutual TLS). A client key
  from a revoked Base is rejected at the handshake.
- No TLS 1.2 downgrade, no plain-text mode, no "accept invalid certificate" switch.
- mDNS discovery is optional and **off by default**. When enabled it only shows a hint
  in the UI ("Studio Mac found on this network"); pairing still needs the full line.
- One control stream per Base session. Multiple Drones on one Base share it with
  per-request ids.

### 4.2 Framing

- Every control frame: 4-byte big-endian length, then CBOR map. Max control frame is
  **1 MiB**. A larger or malformed frame is a protocol error and closes the channel.
- Every frame carries `type`, `seq` (u64, starts at 0 per session, +1 per frame),
  `req_id` where relevant, and `proto: "mars-base/1"`.
- File bodies are not control frames. They stream as chunks of 256 KiB with
  `{req_id, seq, offset, sha256, final}`. The receiver checks the running hash and the
  final size; a mismatch fails the request and changes nothing.
- Unknown `type` is a protocol error. Unknown extra fields are ignored. Enums with an
  unknown value fail closed.

**Wave 3 BASES-1 wire resolution.** Control frames use canonical CBOR (shortest
integers, definite lengths only, sorted map keys, no floats or tags, max nesting 16,
max map items 8192, max array items 65536, max text/byte string 1 MiB); duplicate keys,
trailing bytes, non-canonical encodings and unknown enum values fail closed. Before the
session key is installed, a frame is 4-byte big-endian length + canonical CBOR
`ControlFrame` (plain). After pairing, control frames are sealed CBOR envelopes
`{k: "c", v: 1, sid, seq, type, n, c}` where `n` is a fresh 16-byte nonce, `c` is
AES-256-GCM ciphertext+tag over the canonical CBOR `ControlFrame`, and associated data
is the canonical CBOR array `["control", sid, seq, type]`. Chunk frames use the sealed
envelope `{k: "f", v: 1, sid, seq, req_id, offset, sha256, final, n, c}`: `c` encrypts
the raw chunk bytes with AES-256-GCM under a fresh 16-byte nonce, associated data is
the canonical CBOR array `["chunk", sid, seq, req_id, offset, sha256, final]`, `sha256`
is the SHA-256 of the raw chunk bytes, and `final` marks the last chunk. Chunk data is
at most 256 KiB and a chunk frame at most 320 KiB (`MAX_CHUNK_FRAME_BYTES`). Sequence
numbers start at 0 for each side per session, strictly increase, and old `session_id` or
replayed/lower `seq` frames are dropped. Transport caps are 32 in-flight requests per
Base, 1 GiB per file and 4 GiB per session transferred. The worker file API itself is
stricter: `BaseWorkspace` caps each text file read/write at 256 KiB (see section 6 and
section 12 resolution).

### 4.3 Relay (B3)

For Bases outside the local network, a small MARS relay forwards bytes between host and
worker. The user can self-host it, and an existing WireGuard, Tailscale or SSH tunnel
stays supported without the relay.

- Both sides dial out to the relay over TLS. Host and worker run an end-to-end key
  exchange (X25519, per-Base long-term keys) inside that connection. The relay holds no
  Base key and cannot decrypt.
- The relay sees only: routing ids, connection times, frame sizes in fixed buckets
  (1 KiB, 16 KiB, 256 KiB, 1 MiB) and coarse time buckets. It sees no file names, paths,
  commands, output, or safety phrase.
- The relay cannot pair, approve, grant a folder or open a channel. A channel opens only
  with a host-signed ticket bound to the Base id and an expiry. Revoking a Base on the
  host makes the next ticket and the live channel fail at once.
- The join line carries the relay address in place of `--host` in B3. The pin check and
  the one-time join key are unchanged.

**Wave 3 BASES-1 implementation detail.** The relay is implemented as a library
(`RelayServer`, `RelayPeer`, `RelayTicketIssuer`, `createRelayTicket` /
`verifyRelayTicket`, `RelayTunnel`) plus the `mars bases relay` process. Host and worker
peers dial TLS 1.3 to the relay; relay control messages are 4-byte big-endian length +
canonical CBOR maps (max 1,500,000 bytes), with no plaintext, plus 1024-byte end-to-end
hello frames (4-byte length + JSON public `HelloFields`, public keys only) exchanged
inside the channel. A ticket is a CBOR map
`{v: 1, base_id, channel_id, exp, host_public_key, signature}` (no `iat`; `exp` is Unix
epoch milliseconds; `channel_id` is 32 random hex chars). The Ed25519 signature covers
the JSON transcript `[1,"mars-relay-ticket-v1",base_id,channel_id,exp,host_public_key]`;
default TTL is 60 s (max 10 min). The relay verifies signature, allowed host key and
expiry on both peer joins and refuses forged, tampered, expired or wrong-host tickets.
After pairing, data flows in padded AES-256-GCM buckets of exactly 1 KiB, 16 KiB,
256 KiB or 1 MiB (fresh 96-bit nonce per frame; per-channel key derived via X25519
HelloFields plus HKDF; fixed bucket sizes hide payload length inside the bucket). The
relay logs only `{at, event, channel_id?, role?, size_bucket?}` where `at` is rounded to
a 5 s coarse bucket and `event` is one of `open|paired|data|close|reject|revoke`; it
never sees payload bytes, keys, paths, commands or file names. Host revocation calls the
relay/issuer revocation path synchronously, closes the live channel at once and makes
all future tickets fail. The relay process persists its TLS identity under `--state`
(default `~/.mars/relay`) with a `0700` directory and `0600` file when `--state` is
given (in-memory identity when omitted); `--host-key` supplies the host public keys
that the relay accepts (at least one is required). **Current limit:** `HostBaseService`
and `WorkerRuntime` still attach directly with pinned TLS; `RelayPeer` is the working
host/worker relay transport and is tested end to end on loopback, but the CLI/join-line
switch to relay addressing is not wired (see WAVE3_GATE_LOG.md, B3 partial).

### 4.4 Heartbeat, reconnect, replay protection

- Heartbeat every 5 s each way (`{seq, ts}`). Three missed heartbeats mark the Base
  **Offline** in the UI.
- On reconnect the worker and host do a fresh TLS handshake with fresh ephemeral keys
  and a new `session_id`; counters start again at 0 for that session. Frames from an old
  session id are dropped.
- Within a session, `seq` must strictly increase. A repeated or lower `seq` is dropped
  and logged. Each frame also carries a random 128-bit `nonce` and a MAC under the
  session key (AEAD), so a captured frame cannot be replayed in a new session.
- **A lost command start is never retried.** If the channel drops after `exec_request`
  or `exec_approval` was sent and before a final `exec_output`, the host marks the
  request "outcome unknown", shows it to the user, and does not send it again. The
  worker's audit log tells the truth about what ran.

---

## 5. Permissions and approvals

### 5.1 Policies

| Policy (UI label) | Read granted folders | Write granted folders | Run commands | Notes |
| --- | --- | --- | --- | --- |
| Read only | yes | no | no | `fs_write` and `exec_request` are denied locally |
| Read and write | yes | yes, inside grants | no | every write checks path, size, expected hash |
| Full, with approvals (default) | yes | yes, inside grants | yes, each command needs desktop approval | optional "Ask on this computer" adds a local terminal yes |

The policy is enforced on the worker, not only on the host. A policy change is sent as
`set_policy`; the worker acks only after writing it to its own config.

### 5.2 Execute approval

Every Execute action asks first. The approval card shows:

- exact `argv` as a list (never a shell string; no shell by default),
- `cwd` (must be inside a granted folder or an approved temp dir),
- **env diff**: names added or changed; values are shown unless the name looks secret
  (`*KEY*`, `*TOKEN*`, `*SECRET*`, `*PASSWORD*`), in which case the value is masked,
- `timeout_secs` (default 120, max 3600) and output cap (default 1 MiB stdout+stderr),
- Base name and policy in force.

Approval tokens are single-use, random 256-bit values (`32` random bytes, base64url)
bound to `(session_id, request_hash)`, where `request_hash = SHA-256(canonical JSON of
{session_id, request_id, argv, command, cwd, env_diff, timeout_secs, output_cap, purpose, stdin_sha256})`
with undefined optional fields omitted. The worker recomputes the hash and burns the
token before spawn. A token reused, expired (5 min), or valid for a different request is
refused with `exec_denied` (`approval_already_used` on reuse). `timeout_secs` defaults to
120 and is capped at 3600; output cap defaults to 1 MiB stdout+stderr. `Optional "Ask on
this computer"` is opt-in with `ask_local` / `MARS_WORKER_ASK_LOCAL=1`; the terminal
prompt only accepts explicit `y`/`yes`, and no answer, EOF or non-interactive stdin
denies.

Limits enforced by the worker: wall time, output size (truncate with a clear marker), CPU and memory where the OS allows, no new interactive login, bounded stdin. The desktop has one button: **Stop everything on this Base**. Local `Ctrl+C` works always.

### 5.3 Files: path confinement

- Every path is canonicalized against the real filesystem before use. `..` outside a
  grant is refused. A symlink whose target resolves outside the granted folder is
  refused (`symlink_outside_grant`), including a symlink swapped in between check and
  use (open parent dir handle, then open relative name without following links).
- Writes name the file and require `expected_sha256` for replace or patch. A mismatch
  fails closed and changes nothing. Every change keeps the existing remote-workspace
  rules: revision fencing, tree hash check after each change, journaled restore,
  bounded diffs.
- Deny-list (always refused, even inside a grant, unless the user explicitly grants the
  path and confirms): `.ssh`, `.gnupg`, `.aws`, `.azure`, `.kube`, `.docker`, browser
  profiles, OS keychain files (`*.keychain*`, `Login Data`), and `.env*` files. Keys and
  worker config (`~/.mars/worker/keys`) are never in a grant.
- Device and special files are refused: `/dev`, `/proc` (except read-only stat where
  needed), named pipes, sockets, block devices, Windows `\\.\` paths, and anything that
  is not a regular file or directory.
- Secrets: the host scrubs key-shaped strings from output. The worker never sends
  environment variables unless the request asks for the diff. No file is read outside a
  grant "just to check".

---

## 6. Message types

All frames carry `proto`, `type`, `seq`, `nonce`. `req_id` is a random 64-bit id per
request. `W→H` is worker to host; `H→W` is host to worker.

| Type | Dir | Fields (summary) | Notes |
| --- | --- | --- | --- |
| `hello` | both | `proto, version, role, worker_version, os, arch, caps` | first frame after TLS; version mismatch closes the channel |
| `pair_request` | W→H | `join_key, worker_pub, nonce, device_name, os, arch, worker_version` | only over pinned TLS; host burns the key on accept |
| `pair_accept` | H→W | `base_id, session_id, client_cert, phrase_words` | host identity signature included; phrase shown on both screens |
| `safety_confirm` | W→H | `session_id, ok` | sent only after the person at the Base confirms the phrase; host also needs the desktop click |
| `folder_request` | H→W | `req_id, candidate_path` | worker prompts its terminal; never auto-grants |
| `grant_folder` | W→H | `req_id, allowed, path, mode: ro\|rw, grant_id` | `allowed:false` is `folder_denied`; path must be absolute and resolved |
| `revoke_grant` | H→W | `grant_id` | worker removes the folder from its config |
| `set_policy` | H→W | `base_id, policy` | worker acks with `policy_ack` after local write |
| `fs_list` | H→W | `req_id, grant_id, rel_path, depth` | reply `fs_result`; bounded entries (1000) |
| `fs_read` | H→W | `req_id, grant_id, rel_path, offset, len` | reply streams `file_chunk`, ends with `fs_result {sha256, size}` |
| `fs_write` | H→W | `req_id, grant_id, rel_path, mode, expected_sha256, size, body_chunks` | modes: create, replace, patch; reply `fs_result {sha256, tree_hash}` |
| `fs_result` | W→H | `req_id, ok, sha256, size, tree_hash, error?` | one error code per failure; no partial success |
| `exec_request` | H→W | `req_id, grant_id, argv, cwd, env_diff, timeout_secs, stdin_sha256` | intent only; worker checks policy and replies `exec_pending` or `exec_denied` |
| `exec_approval` | H→W | `req_id, request_hash, approval_token, approved_at, ask_local` | user said yes on desktop; single-use token; worker runs only after this |
| `exec_denied` | W→H | `req_id, reason, detail?` | policy, no grant, bad token, hash mismatch, local no |
| `exec_output` | W→H | `req_id, stream: stdout\|stderr, seq, data, done, exit_code?, cancelled?` | chunks bounded; final frame has `done:true` |
| `job_cancel` | H→W | `req_id, grace_secs` | SIGTERM then SIGKILL after grace; worker confirms in final `exec_output` |
| `heartbeat` | both | `seq, ts` | every 5 s; 3 missed marks Offline |
| `revoke` | both | `base_id, reason` | H→W normal; worker deletes the pair record and exits the channel. W→H means "this machine was revoked locally" |
| `error` | both | `req_id?, code, message` | `message` never contains secrets or paths outside grants |

`fs_list`, `fs_read` and `fs_write` are capped: at most 32 in-flight requests per Base,
1 MiB per control frame, 1 GiB per file, 4 GiB per session transferred at the transport
layer.

**File size resolution.** `BaseWorkspace` reads and diffs whole text files in memory
and caps each file read/write at 256 KiB (`MAX_FILE_BYTES`). `worker-runtime.ts` and
`host-service.ts` enforce that cap and refuse larger files with the fixed message
"The file is larger than the 256 KiB limit." The framing layer still enforces the 1 GiB
per-file / 4 GiB per-session transport caps and 256 KiB chunks. This is stricter than
the original 1 GiB per-file target; raising it requires a streaming `BaseWorkspace`
and is recorded in section 12.

**Wave 3 BASES-1 frame corrections.** Actual frames add `policy_ack` (W→H:
`base_id, policy, ok`), `fs_diff` (H→W: `req_id, grant_id, rel_path, depth`),
`fs_tree` (H→W: `req_id, grant_id`), `fs_snapshot` / `fs_restore` (H→W: `req_id,
snapshot_id?`), `exec_pending` (W→H: `req_id`), and `stop_all` (H→W, cancels all
requests and jobs; worker closes the channel and exits). `pair_accept` carries
`client_cert`, `client_key` and expiry inside the pin-verified TLS 1.3 pairing channel
(the key is never logged or written to records; the worker stores it under
`MARS_WORKER_HOME/keys` with `0700`/`0600`); `pair_request` includes `base_name` and
`cwd`. `fs_result` carries `ok` plus whichever of `entries`, `data`/`sha256`/`size`,
`sha256`/`tree_hash`/`changed`/`bytes`, `files`, `tree_hash`, `snapshot_id` apply, or
`error` (one fixed code from `WORKER_ERRORS`). `exec_request` carries `grant_id`,
`request_id`, `argv`, `cwd`, `env_diff`, `timeout_secs`, `output_cap`, `purpose` and
`stdin_sha256`; only an empty stdin (`sha256` of zero bytes) is accepted, with a 64 KiB
runner stdin bound. `exec_output` includes `stream`, `seq`, base64 `data` split into
bounded chunks, and on the final frame `done`, `exit_code`, `cancelled`, `timed_out` and
`duration_ms`. `exec_denied` includes `reason` and optional plain `detail`;
`heartbeat` includes `ts` and role; `error` uses fixed code/message strings and never
paths outside grants or secrets. The file diff/tree/snapshot endpoints stay available
through `HostBaseService` and map to `BaseWorkspace`; `fs_write` `expected_sha256` is
the hash of the file being replaced (checked by `BaseWorkspace.write` against the
current file), not the hash of the incoming bytes; the chunk `sha256` fields verify the
incoming stream, and a mismatch fails the request without changing anything.

**Transport resolution.** `MARS-CERT` fetches the host's self-signed X.509 certificate
(Ed25519 SPKI containing the long-lived host identity key); `MARS-PAIR` is TLS 1.3
server-authenticated and pin-verified; `MARS-SESSION` is mutual TLS 1.3 with the
per-Base client certificate. Client certificates are signed by the host identity key and
checked at the host TLS handshake boundary; a revoked or unknown client certificate is
closed before any session frame is accepted, while the client may observe
`secureConnect` followed by close/error (the worker treats the closed channel as
offline and does not send requests). Heartbeats run every 5 s each way; three missed
heartbeats mark the Base offline. Reconnect performs a fresh TLS handshake, a new
`session_id`, sequence counters reset to 0, and pending work is never auto-retried.

---

## 7. Threat model

| Threat | Mitigation | Residual risk |
| --- | --- | --- |
| Stolen join line | 160-bit one-time key, 15-minute expiry, burns on first accept, host stores only its hash, worker deletes it after use; user can cancel | If an attacker uses the key before the real worker, the real worker sees `join_key_used`; the attacker still must pass the safety phrase check with the desktop user. User should revoke and make a new line |
| Eavesdropper on LAN | TLS 1.3 with pinned host key and mutual auth; no plain-text mode; relay is end-to-end encrypted | Traffic size and timing are visible on the LAN |
| Man-in-the-middle | Worker checks `--pin` before sending the join key; host key change blocks reconnect until re-pairing | First pairing depends on the pin coming from a trusted screen (the desktop shows it) |
| Replay of old frames | Per-session keys, strictly increasing `seq`, random nonce, AEAD; old session ids dropped | A captured frame inside the same live session is rejected; no forward secrecy after a key leak until re-pair |
| Malicious or compromised worker | Worker only gets what is granted; host verifies every file hash and tree hash; bounded output; policy re-checked on host; nothing auto-retried | A worker that lies about command output can mislead a Rover; approvals show the exact command so the user is the last gate |
| Rover prompt-injection | Rovers are requesters, not approvers; every Execute needs a desktop approval with argv, cwd, env diff; deny-lists; untrusted text labeled | A user who clicks Approve on a harmful command is still the final authority |
| Lost or stolen Base laptop | Worker key in OS keychain/0600 file; revoke from desktop kills channel and credential; worker runs only while the command runs in B1 | Files already read stay in the Outpost; local attacker with the unlocked OS account can read granted folders |
| Revoked Base still tries | Host rejects the client key at TLS; relay tickets fail; worker deletes pair record on `revoke` | If the Base is offline during revoke, it fails closed on next contact and the user must re-pair |
| Relay operator | E2E encryption, no keys on relay, host-signed channel tickets, size/time bucketing only, self-host option | Relay can deny service or count connections per routing id |
| Colab abuse | Own Google account only, official API only, no account pools, no password stored, explicit Start click, time limits, stop kill switch | Google's terms and quotas can change; shared capacity means no guaranteed GPU |

Non-goals for B1 (honest limits):

- No OS sandbox or container isolation by default. A run without Docker is labeled
  "no OS isolation" in the approval card. Docker sandbox is B5.
- No multi-user accounts or shared Bases. One desktop, one Base, one OS user.
- No internet exposure without TLS and the pin check. No plain-text remote mode.
- No Colab Base until the G0 spike passes (see §10).
- No automatic retry of a lost command start.

---

## 8. Revocation and lifecycle

Normal revoke (desktop: **Revoke access**, not offered for **This computer**):

1. The host cancels pending approvals and marks in-flight requests cancelled.
2. The host sends `revoke` and closes the channel. It deletes the Base's pair record
   (client key, grants copy, policy) from the OS keychain and state.
3. The worker deletes the desktop fingerprint and its per-Base client key, removes the
   grants from its config, and exits the channel. Local audit log keeps a revoke entry.
4. The desktop shows the Base as **Not connected**. Reconnecting needs a new join line.
5. If the Base is offline, the host still deletes its own record. The worker fails closed
   at the next contact because its client key is rejected.

Other lifecycle rules:

- **Key rotation.** The per-Base client key rotates on every pairing. The host identity
  key rotates only on explicit user action ("Replace host key"); every Base must be
  paired again, because every pin changes.
- **Join key expiry or cancel.** The desktop drops the hash; the line stops working at
  once. No Base state changes.
- **Audit log.** Both host and worker append a local JSONL record for every pair, grant,
  policy change, approval, denial, command start/exit, revoke and protocol error.
  Records hold time, Base id, action, request hash and decision. No secrets, no env
  values, no file contents. The desktop shows the host log under the Base's activity.
- **Stop everything.** One desktop action cancels all requests and sends `job_cancel`
  for each running command on that Base. Local `Ctrl+C` does the same without the host.

---

## 9. Phases B1–B5

| Phase | Deliverables | Exit criteria |
| --- | --- | --- |
| **B1** (Wave 2) | Host client + `mars worker` (Bun executable on macOS/Linux); join key, pin check, TLS 1.3 mutual auth; direct LAN; folder consent; Read only and Read and write; diff with hash-verified trees; audit log | Two local processes attach; shared conformance tests pass; wrong pin gives zero access; join key reuse fails; symlink escape and `..` escape are refused |
| **B2** (Wave 2) | Execute with per-command approvals, limits, local consent, pause and stop, heartbeat and reconnect, revocation | Fake-host tests; stop-everything test passes; a lost start is never retried; no secret appears in logs; worker refuses elevated start |
| **B3** (Wave 3) | Relay with end-to-end encryption and host-signed tickets; signed one-line installer (bootstrap script + checksum path); Windows worker | Relay test proves it sees ciphertext only; revoke cuts access at once; self-hosted relay works |
| **B4** (Wave 3) | **Run on** picker in the Outpost and task sheet; Drones on Bases; parallel Bases in one Outpost; Base layer on the Mission Map | Two Bases run two Drones in one Outpost; map shows both; picker remembers the Base per Outpost |
| **B5** (later) | Docker sandbox on a Base with honest labels; Base usage view; copy files between Bases; attach over SSH | Sandbox label matches reality; usage view matches audit log; no regression in B1–B4 tests |

Dependencies:

- **Bridge X0–X1** (Wave 2) must land first. The desktop gets live Outposts, tasks and
  approvals from the local host before a Base can serve them. B1 can be built and tested
  as host + worker processes with a CLI harness while X is in progress, but no UI path
  is "live" until X1.
- **Colab G0** (spike) is independent of B1–B2. G1–G2 need G0 to pass and reuse the B1
  worker policy code inside the Colab runtime.
- **B3 relay** needs a hosting and cost decision (ROADMAP §10, Q4). Direct LAN works
  without it.

---

## 10. Colab Base notes (G0–G2)

A Colab Base has kind **Colab**. It is not a computer the user owns; it is a runtime in
the user's Google account, reached through Google's official Colab API (v1beta) and
OAuth 2.0 authorization code + PKCE with the `colaboratory` scope. MARS never sees the
Google password. Tokens live in the desktop OS keychain. Disconnect deletes them.

Honest labels only: "Not connected", "Starting…", "Ready — T4 GPU" (only if the API
reports that accelerator), "No GPU capacity right now", "Stopped", "Account not
eligible", "Paused — GPU quota ended". No plan-tier badges invented by MARS.

Plan limits are set by Google (January 2027 US figures): Google AI Plus 50, AI Pro 200,
AI Ultra 5x 1,000, AI Ultra 20x 2,000 Colab compute units per month. These are shared
managed runtimes, not a reserved GPU. **No public API reports the user's Google AI plan
tier or the remaining compute units.** MARS must gate on eligibility the API reports
(`runtimespecs.list`, `runtimes.create`) and must never claim "you are on Google AI Pro"
or show a usage meter it cannot read. Availability, prices and benefits vary by country.

Gates:

- **G0 (spike, must run before any G1/G2 code):** from MARS's own Google Cloud project,
  sign in, call `runtimespecs.list`, create a runtime, connect through `connectionInfo`,
  run `nvidia-smi`, stop it. Confirm in a real account that the AI-plan Colab benefit is
  honored through the API (not only on the web), and record allowlist and quota needs.
  If G0 fails, park the feature and report why.
- **G1:** desktop account UI, eligibility list, connect/disconnect, Bases card, tested
  against a fake Colab API. Tokens never in logs or state; disconnect removes access.
- **G2:** host client: explicit Start/Stop, run code with output, file transfer with
  approval, idle auto-stop (15/30/60 min, default 30), time limits, audit log. A lost
  start is not retried. Stop always works.

Colab-specific rules: one Colab Base per account at first; Start is always a click, never
at launch or in the background; when the runtime ends, show **Not connected** and never
fake a reconnect. The VM disk is ephemeral: files are lost when the runtime ends unless
they are copied back to the host with approval; the UI says so before the first upload.
Only paid-plan eligibility is used; no free-account worker use. Use only the official
API; no reverse-engineered endpoints, account sharing or pooling.

---

## 11. Open questions for B1

- Worker packaging for B1: one signed binary per OS (macOS, Linux, Windows), and how the one-line `mars worker start` command reaches it.
- Worker build: confirm the Bun compiled binary (reuses `@mars/workspaces` policy code), its size and the macOS/Linux signing path.
- Host identity key: Ed25519 is assumed. Confirm the TLS library accepts it as a self-signed certificate, or use P-256 ECDSA with the same pin scheme.
- Control encoding: CBOR is assumed. If JSON stays for debugging, both sides keep the 1 MiB cap and strict enum checks.
- "Ask on this computer": B1 ships it opt-in per Base. Decide later whether shared machines should default to on.
- Relay hosting, abuse limits and cost (ROADMAP §10, Q4): out of scope for B1.
- `revoke_grant` on the Base: B1 logs it and prints a notice in the worker terminal. Decide later if a terminal prompt is required.
- Audit log: JSONL, local only, no upload. Retention and export format to confirm.

---

## 12. Implementation status (1 January 2027, Wave 3 BASES-1)

> **Join key correction.** The join key row in §2 was corrected to 8 groups of 4 base32
> chars = 32 chars = 160 bits. The earlier 5-group example carried only 100 bits and did
> not meet the 128-bit minimum. The code (`pairing.ts`), this doc, ROADMAP §5 and the
> Bases screen now use 32 chars.

| Part | Code | Tests | Status |
| --- | --- | --- | --- |
| Canonical CBOR codec, sealed control/chunk framing, sequence replay protection, caps | `packages/workbench/src/bases/framing.ts` | `framing.test.ts` (12) | Implemented |
| Pinned TLS 1.3 transport, self-signed Ed25519 X.509 host cert, client certs, preambles, revocation at handshake | `packages/workbench/src/bases/transport.ts` | `transport.test.ts` (8) | Implemented |
| Join key, pin, safety phrase, session seal, folder consent, revoke, audit scrub | `packages/workbench/src/bases/pairing.ts`, `types.ts`, `wordlist.ts` | `pairing.test.ts` + existing suites | Implemented |
| Worker file access, confinement, secret deny-list, hash tree, diff, snapshot/restore, audit | `packages/workbench/src/bases/workspace.ts` | `workspace.test.ts` | Reused unchanged (offline module) |
| Execute approvals, limits, local consent, pause/stop, reconnect, startOnce | `packages/workbench/src/bases/execute.ts` | `execute.test.ts`, `conformance.test.ts` (12 tests) | Reused with real runner |
| Real process runner (argv, cwd, env masking, wall time, output cap, stdin bound, process group kill) | `packages/workbench/src/bases/process-runner.ts` | `process-runner.test.ts` (7) | Implemented |
| Host Base service (TLS listener, pairing, fs, exec, approvals, revoke, Stop everything, state/audit) | `packages/workbench/src/bases/host-service.ts` | `host-service` paths in `attach.e2e.test.ts` | Implemented |
| Worker runtime (pin check, pairing, prompts, mTLS, heartbeat, fs/exec, local consent, audit, stop) | `packages/workbench/src/bases/worker-runtime.ts` | `attach.e2e.test.ts` | Implemented |
| Session hello transcript binding (`mars-base-hello-v1`) | `packages/workbench/src/bases/session-hello.ts` | `session-hello.test.ts` | Implemented |
| Encrypted/persistent state (0700/0600, atomic writes, symlink refusal) | `packages/workbench/src/bases/state-store.ts` | `state-store.test.ts` | Implemented |
| Self-hosted relay, host-signed tickets, X25519 E2E tunnel, padded size buckets, coarse logs, revocation | `packages/workbench/src/bases/relay.ts` | `relay.test.ts` (8) | Implemented library + `mars bases relay`; direct CLI/join-line relay switch not wired |
| Worker CLI (`worker start`, `worker stop`), host/relay CLI | `apps/cli/src/worker.ts`, `apps/cli/src/bases.ts`, `apps/cli/src/worker-entry.ts`, `usage.ts`, `cli-help.ts`, `main.ts` | `cli-help.test.ts`, `cli.test.ts` (31), `attach.e2e.test.ts` | Implemented |
| Worker build, checksum manifest, Ed25519 manifest signing/verification, installer | `scripts/worker-artifacts.ts`, `scripts/build-worker.sh`, `scripts/verify-worker-artifact.ts`, `scripts/install-worker.sh` | `scripts/worker-artifacts.test.ts` (7) | Implemented; no production keys |
| Two-process attach over pinned TLS 1.3 on loopback | — | `packages/workbench/src/bases/attach.e2e.test.ts` (13 tests, 12 required assertions + reconnect) | Passing on Linux |

Built in Wave 3 BASES-1: real two-process direct attach on loopback (`mars worker start`
against `HostBaseService`), pinned TLS 1.3, mutual TLS, approval tokens, real bounded
command runner, local consent and Ask on this computer, Stop everything and local
stop/SIGINT, reconnect with fresh sessions, worker build/install/verify scripts for
Linux, macOS and Windows targets, and the relay library/CLI with E2E encryption.
**Not built or not wired:** direct CLI/join-line relay switching (host/worker runtime use
pinned TLS directly; `RelayPeer` is the tested relay endpoint library, so B3 is
**partial**), production signing keys, macOS notarization, Windows Authenticode signing,
real macOS/Windows runtime verification (Windows path validation/folder grants are
POSIX-only; see resolutions), B4 "Run on" picker, B5 Docker sandbox, SSH attach, Colab,
hosted relay service. See [WAVE3_GATE_LOG.md](WAVE3_GATE_LOG.md) for honest gate labels
and [WAVE2_GATE_LOG.md](WAVE2_GATE_LOG.md) for the historical addendum.

**CLI commands.**

- `mars worker start <join-line> [--name NAME] [--cwd DIR]`
- `mars worker stop`
- `mars bases host [--host 127.0.0.1] [--port 7443] [--state DIR] [--policy read_only|read_write|full] [--advertise HOST]`
- `mars bases relay [--host 127.0.0.1] [--port 7443] [--state DIR] [--host-key KEY_FILE]`

`worker start` uses `MARS_WORKER_HOME` (default `~/.mars/worker`); worker state and host
state directories use `0700` folders, `0600` files, atomic writes and symlink refusal.
A worker refuses `full` policy when running as root/Administrator. `worker stop` never
contacts the host; it signals the local worker, which cancels pending jobs/approvals,
closes the channel and writes an audit entry. Node/Bun built-ins and existing `zod` only;
no new runtime dependencies.

**Protocol resolutions recorded in Wave 3 BASES-1.**

- **Execute bounds:** default timeout 120 s, maximum 3600 s; output cap default 1 MiB
  stdout+stderr; bounded stdin (64 KiB runner cap; the current wire accepts only an
  empty stdin hash). `execute.ts`, `process-runner.ts`, tests and this doc agree.
- **Approval token/hash:** 256-bit single-use token; request hash covers session id,
  request id, command/argv, cwd, env diff, timeout, output cap, purpose and stdin hash
  (section 5.2). Reuse returns `approval_already_used`.
- **Elevated full policy:** refused at pairing, on resuming an existing `full` config,
  before every session, on `set_policy` and before executing any command when the worker
  runs as root/Administrator. `attach.e2e.test.ts` tests both fresh pairing and resume.
- **Cancellation during local consent:** `job_cancel` aborts and removes an open local
  "Ask on this computer" prompt; a later `y` cannot spawn the command
  (`attach.e2e.test.ts` test 6).
- **File size:** 256 KiB per-file cap in the reused `BaseWorkspace` file API vs 1 GiB
  transport framing cap (section 6); fixed error message for oversized files.
- **Revoked while offline:** online revoke closes the live channel immediately and the
  old client certificate is rejected at the next TLS handshake. A worker that was
  offline when revoked cannot distinguish a rejected client certificate from a network
  drop at the TLS close (no application-level rejection reason), so it keeps retrying;
  the host never accepts it. Re-pair with a new join line after clearing worker state.
- **Windows runtime path:** the single-file Windows worker artifact builds and verifies,
  but worker path validation and folder consent require POSIX absolute paths (`/...`)
  on every platform (`pairing.ts`, `framing.ts`); Windows drive/UNC paths are refused,
  and Windows runtime behavior is untested. Treat the Windows target as build/verify
  only for now.
- **Relay scope:** relay library/CLI, host-signed tickets, X25519/AES-GCM tunnel,
  padded buckets, coarse logs and revocation are implemented and tested on loopback.
  Host/worker runtime and join lines do not switch to relay transport yet; B3 stays
  partial until they do.

**Worker build and install (operator steps).** Build (never commit binaries or keys):
`MARS_WORKER_SIGNING_KEY_FILE=<operator Ed25519 PKCS8 PEM> bash scripts/build-worker.sh`
(default targets Linux x64/arm64, macOS x64/arm64, Windows x64; outputs under
git-ignored `dist/worker/`, prints SHA-256 checksums, writes `manifest.json` and
`manifest.json.sig`). Strict install path (download, verify, then run): download
`manifest.json`, `manifest.json.sig` and the target artifact over `https://`; set
`MARS_WORKER_PUBLIC_KEY=<operator Ed25519 SPKI PEM, base64url or @file>`; run
`scripts/install-worker.sh --manifest https://<host>/manifest.json --signature
https://<host>/manifest.json.sig --artifact https://<host>/<artifact> --install-dir
<dir> --target bun-linux-x64`. The installer rejects non-TLS URLs, verifies the
Ed25519 signature over the exact manifest bytes, then verifies artifact SHA-256 and
size, and only then copies the bytes into the install directory; it never executes the
artifact. The equivalent direct check is `bun scripts/verify-worker-artifact.ts verify
--manifest <file> --signature <file> --artifact <file> --public-key <key> [--target
<target>]` (exit 0 before running). One-line use after install:
`<install-dir>/mars-worker start <join-line>` (or `mars worker start <join-line>`).
Production signing keys, final download domain, macOS notarization and Windows
Authenticode signing are operator steps and are not included or claimed here.
