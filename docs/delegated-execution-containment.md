# Delegated execution containment (authorized writes)

This document covers **productive delegated runs** (`startRun`, execution
worktrees, orchestrated Builder→Debugger (fix)→Test Runner). It is **not** Bootstrap
Analysis isolation.

| Path | Goal | Write posture | Evidence lives in |
|---|---|---|---|
| **Bootstrap Analysis** | Investigate a disposable snapshot | Writes denied outside the SBPL allowlist; investigation-only | [`bootstrap-isolation.md`](bootstrap-isolation.md) |
| **Delegated execution** | Implement an approved plan | Writes **authorized** inside a bounded cwd / worktree | This doc |

Never reuse Bootstrap `verified` / `sandbox-exec` canaries as proof that a
delegated run is confined. Never claim a delegated run inherits Bootstrap’s
external SBPL profile.

## Track A — CLI flag compatibility (ordinary path)

Installed Codex (`codex exec`) **rejects** combining `--sandbox` with
`--approve-for-me`. Ordinary safe default is therefore:

```text
codex exec --json --approve-for-me <task>
```

`--approve-for-me` alone selects the provider `workspace-write` sandbox and
auto-reviews approvals for headless runs. This is **compatibility**, not an
isolation guarantee and not `verified_effective`.

Evidence: `test/codex-execution-adapter.test.js` (live CLI mutual-exclusion
confirmed on 0.160.0).

## Track B — OS wrapper reuse (evaluation / optional strict path)

Do **not** invent a second executor. Reuse the existing Bootstrap *mechanism*
(`sandbox-exec` around the same `codex` argv) by wrapping
`execution-adapters/codex.js`’s launch:

- Module: `src/global/runtime/codex-delegated-sandbox.js`
- `buildDelegatedWriteSandboxProfile({ workspaceRoot, codexHome })` — adapted
  allowlist: workspace/worktree (r/w), provider home (r/w), temps
  (`/private/tmp`, `/private/var/folders`), system reads — **not** a Bootstrap
  snapshot root and not Bootstrap evidence
- `wrapCodexLaunchWithOsSandbox(launch, { profilePath })` — `sandbox-exec -f … codex …`
- Inner argv must use `--dangerously-bypass-approvals-and-sandbox` (nesting
  provider sandbox under outer SBPL breaks tool calls)

Track B helpers remain evaluation-only, not the strict Codex path. They are
**not** wired into ordinary `startRun` and do **not** flip the admission matrix.

Evidence: `test/codex-delegated-write-os-wrap.test.js`.

## Ordinary vs strict floor

| Mode | When | Gate |
|---|---|---|
| **Ordinary** | Default `startRun` / `prepareRun` | No verified-write admission. Existing adapters launch as before (permission authority still applies). Codex uses Track A flags. |
| **Strict verified-write floor** | Explicit `requireVerifiedWriteContainment: true` | `assertDelegatedWriteAdmission`: only `verified_effective` launches; force/yolo forbidden even with consent; missing effective evidence → no launch |

`source_declared` means the adapter **source** maps a normal launch to a write
sandbox posture (Codex `--approve-for-me` → provider workspace-write). It is
**not** `verified_effective` and does **not** satisfy the strict floor.

## Strict Codex cwd-only profile (0.162.1)

Strict runs do not use Track A or the bypass-based Track B wrapper. They use
one named inline permission profile, with **no `extends`**:

```text
codex exec --json -c 'default_permissions="kairo_cwd"' \
  -c 'permissions.kairo_cwd.filesystem={":root"="read","/canonical/cwd"="write"}' \
  -c 'approval_policy="never"' --ignore-user-config <task>
```

The shared `buildCodexWriteProfile` resolves cwd with `realpathSync`, requires
an absolute path, TOML-escapes quotes and backslashes, and rejects controls and
unpaired surrogates. No `--sandbox`, `--approve-for-me` or bypass flag appears
on this path. Ordinary runs retain their existing argv.

Before admission, `verifyCodexWriteSandbox` runs **no model calls**:

```text
codex sandbox -C /canonical/cwd -P kairo_cwd \
  -c 'permissions.kairo_cwd.filesystem={":root"="read","/canonical/cwd"="write"}' \
  --ignore-user-config -- <probe>
```

Within a 15-second deadline it proves an actual in-cwd write, denied writes
without leaked files in a fresh home-outside directory, TMPDIR and `/tmp`,
and a successful echo control. Probe output must match known markers; launch
errors, signals, timeouts, unknown output, failed controls and cleanup errors
refuse admission. Probe files and the fresh outside directory are removed.
If an outside location lies inside cwd, proof is unavailable and the run fails
closed rather than claiming outside containment.

Evidence is an in-memory, single-use, cwd-bound receipt with a 15-second
admission lifetime, never persisted or used to promote the static table.
Preparation and the actual supervisor launch each run their own preflight;
detached supervisors never trust preparation-time evidence. Force/yolo remains
forbidden even with a passing canary or consent. Other adapters are unchanged.

Offline proof: `test/codex-write-containment.test.js`,
`test/codex-execution-adapter.test.js`, `test/delegated-write-admission.test.js`.
Live proof: `test/codex-write-canary-live.test.js`, gated on macOS and an available
`codex sandbox` CLI exactly like the read-only canary. Run it from the parent
shell: nested Codex seatbelts may prevent home probe setup or `sandbox_apply`;
such a failure does not establish a defect in the profile.

Schema reference: [Codex 0.162.1 permission profiles](https://github.com/openai/codex/blob/rust-v0.162.1/codex-rs/config/src/permissions_toml.rs).
The live parent probes recorded in `odd/tasks/codex-write-canary.md`, L7, are
the verified posture, not a result produced by the offline tests.

## What “contained” means (path model)

1. **Cwd bound to the execution worktree** when using orchestrated roles —
   `cwd: worktree.treePath`.
2. **Worktree id cannot escape** — `assertWorktreeId` + `worktreePaths`.
3. **Permission authority** — unsafe modes need consent on the **ordinary** path;
   under the **strict** floor those bypasses are rejected outright.
4. **Provider write sandbox** — Codex ordinary default is `--approve-for-me`
   (workspace-write posture; source-declared only until a canary promotes it).
5. **Kairo owns commits** in worktree role completion policy.

## Admission matrix (strict floor)

Source: `src/global/runtime/delegated-write-admission.js`.

| Adapter | Status | `verifiedEffective` | Strict floor launch? |
|---|---|---|---|
| **codex** | `source_declared` | **false** | **yes, only after a fresh launch-time canary** |
| **claude** | `unverified` (static) | false | **yes, only through a consumed `srt-whole-process` receipt** (see below) |
| **cursor** | `unverified` | false | **no** |
| **opencode** | `unverified` | false | **no** |
| **pi** | `read_only_only` | false | **no** (write floor); ordinary read-only runs unaffected |

Claude: the static row stays `unverified`. A strict Claude write run is admitted as
`verified_effective` only when a fresh no-model `srt` canary (macOS only, `srt` installed
outside every writable path) produced a single-use, workspace-bound receipt bound to the
launch argv, and the admission gate consumed it (`src/global/runtime/claude-write-containment.js`;
record `claudeWriteContainment`, schema 2, mechanism `srt-whole-process`). The whole Claude
process runs under `srt` with deny-default writes. The floor is weaker than Codex's cwd-only
profile: `~/.claude`, `~/.claude.json` and `/private/tmp` stay writable (config and hook files
are denied) and reads are unrestricted. No receipt, no `srt`, an unsupported platform or any
canary failure is refused as `isolation_unavailable` and nothing runs unsandboxed;
force/yolo, `--bare` and `--permission-mode auto` are never used. A canary against a live
model (full session, keychain under Seatbelt, `--restricted` in practice) is pending the
owner's authorization. Further fail-closed rules: `srt` is resolved first from the Kairo-owned
pinned install (below), then from absolute `PATH` entries; `claude` from absolute `PATH` entries
only; both are pinned by realpath and bound in the launch digest, together with the identity of the
absolute `node` that runs `srt` (below); too-broad workspace roots (`/`,
`/private`, `/tmp`, `/var`, `/Volumes`, `/Users`, the home, ancestors of any grant, `~/.claude`)
are refused; a receipt is good for 60 s at launch; a write counts as denied only with `EPERM` or
`EROFS`; a strict request with `read-only` or any bypass alias is refused before any preflight.
A TMPDIR under `/private/tmp` is recorded as `granted`, not probed. Debugger and Test Runner get
Bash inside `srt` only when the run carries that role (kernel spawns pass the WorkRequest role). Details: `docs/cli-reference.md`, "Claude write containment (srt)".

### Pinned `srt` install (Claude)

`srt` comes from an isolated, Kairo-owned install of one exact npm release:
`<kairo home>/.harness/tools/sandbox-runtime/<version>/` (`npm install --prefix <dir>
--ignore-scripts --no-audit --no-fund --save-exact @anthropic-ai/sandbox-runtime@<version>`;
no global install, no PATH, profile, `~/.npmrc` or Claude Code change). The code carries the
pin as `PINNED_SRT = { version, integrity }` (`claude-write-containment.js`) and the install
directory carries `install-manifest.json` (package, version, integrity, shasum, registry URL,
provenance source, npm and node versions, install command, bin path and realpath, every
installed package).

Resolution order for `srt`: an explicit `srtPath` (test seam, never passed in production), then
the pinned install, then an `srt` on an absolute `PATH` entry. When the pinned directory does not
exist the PATH fallback applies unchanged. When it exists it must be exactly the pinned release
or the run is refused as `isolation_unavailable`, with no PATH fallback: the manifest package,
version and integrity, the lockfile integrity and the installed `package.json` version must equal
the pin, the `.bin/srt` realpath must lie inside the installed package and equal the manifest
`binRealpath`, it must be an executable outside every writable grant, and `srt --version` must
print the pinned version. The pinned realpath is bound into the launch argv digest, and the same
path runs the canary and the launch. The install is found through `HARNESS_HOME` (else `HOME`) of
the environment the launch uses; an environment with neither gets no pinned lookup (PATH fallback).
`srt` is a `#!/usr/bin/env node` script, but the launch never executes it through that shebang:
it runs the pinned absolute `node` on the pinned `srt` script (next section), so the `PATH` of
the caller (which the `sandbox` kind forwards unchanged; the env policy was not widened) never
chooses the runtime.

### Pinned absolute `node` (Claude)

`srt` needs `node >= 22.12.0` (the `engines.node` of the pinned package; the code records it as
`PINNED_SRT.nodeEngine` and refuses an installed package whose `package.json` declares anything
else, and `MIN_NODE_VERSION` is its lower bound). A shebang lookup would pick the first `node` on
whatever `PATH` the caller has: on a machine whose first `node` is broken or older than 22.12.0
(for example a Homebrew `node` that fails with `dyld: Library not loaded`) every `srt` launch would
fail, or run under an unintended runtime. Kairo therefore resolves ONE node from the running
executable (`process.execPath`, never a `PATH` lookup; Kairo itself needs `node >= 22.19.0`) and
runs `<node realpath> <srt script realpath> --settings <file> -- <claude> ...` for the canary
(`srt --version`, the write probe, the echo control) and for the real launch. The inner probe runs
under the same absolute node.

The node is validated before anything runs, and any failure is `isolation_unavailable` with the
reason (no fallback to a `PATH` node, and no Node is ever downloaded or installed by Kairo):

- its realpath is an executable regular file outside every writable grant (same guard as `srt`
  and `claude`);
- its path passes the trusted-path rule set below (owner, world/group/sticky, setuid, every
  ancestor up to `/`, every symlink), the same rule set as `srt` and `claude`;
- `<node> --version` runs through the provider launch boundary (the `version` kind) and its
  stdout is exactly one line `vMAJOR.MINOR.PATCH` (one trailing newline is allowed; a banner,
  a second line, leading or trailing spaces or `\r` are unknown output) that is `>= 22.12.0`;
- when the node is the default (`process.execPath`, no explicit node path), the host must be
  node itself: `process.release.name` must be `node` and the version printed by `--version`
  must equal `process.version`. A Bun, Electron or other host that merely runs scripts is
  refused here, not only at the later `srt --version` canary;
- its integrity identity is the sha256 of its bytes, streamed through one open descriptor and
  computed from the bytes every time. There is no cache keyed on device, inode, mtime or size,
  because a replaced file with a forged stat key must not pass (about 0.2 s for a 110 MB node).

The realpath, version and sha256 are part of the `claudeWriteContainment` record (`nodePath`,
`nodeVersion`, `nodeSha256`; schema 2, additive over schema 1) and of the launch argv digest. At
launch the node is re-checked: same realpath, still an executable outside every grant, still
passing the trusted-path rule set, and the node bytes are re-hashed and compared with the sha256
in the record. A
node swapped after the canary invalidates the launch. The version follows from the bytes (the
launch builder is synchronous and does not run `--version` again). The `srt` script is launched
through node in the `PATH` fallback too: a `srt` that is not a node script fails the canary
closed.

#### Trusted executable paths (node, srt and claude)

The launch hashes or verifies an executable and then execs it BY PATH. macOS has no exec by
file descriptor, so that window cannot be closed; what is closed is WHO could use it. The same
rule set, in `src/global/runtime/trusted-path.js`, applies to all three pinned executables, at
the canary and again at launch (a permission or ownership change after the canary refuses the
launch). It walks the configured path (every symlink met on the way, judged by its own owner and
by the directory that contains it) and then the realpath that is hashed and exec'd, and checks
every component from `/` down to the file:

- the owner is the current user or root (uid 0);
- not world-writable (`mode & 0o002`). A sticky bit does not help: `/tmp`-like directories
  (`1777`) still let any local user create or rename entries, so a pinned executable must not
  live under one;
- not group-writable (`mode & 0o020`), EXCEPT root's own group on a root-owned component (uid 0,
  gid 0, wheel). The rationale is macOS: the shared groups `staff` (gid 20) and `admin` (gid 80)
  contain other local users, so a group-writable component of those groups is untrusted. This
  replaces the earlier rule that accepted group-writable node directories (Homebrew and nvm
  layouts); such a node is now refused with a precise reason;
- the file is a regular file, executable by the user, and not setuid or setgid (`mode & 0o6000`);
- a symlink in a trusted directory that points into an untrusted directory fails at that
  directory; a symlink in an untrusted directory fails at its containing directory; a symlink to
  another binary is already caught by the realpath binding.

A failure is `isolation_unavailable` naming the binary, the component, its octal mode, owner uid
and gid, and which rule it broke; there is no fallback. The check never changes a permission and
never reads file content. The canary record carries the result in memory only, as the additive
field `pathTrust: { checkedAt, components: { node, srt, claude } }` (components counted per
pinned path; schema stays 2 because nothing a reader used changes). It is NOT part of the launch
digest: the launch re-runs the walk instead of trusting the record, and the existing bindings
(srt version and integrity, claude pin, node sha256 at every launch, the single-use receipt)
are unchanged. Credentials, the global install and the sandbox policy (the srt settings) are
untouched by this rule.

Residual TOCTOU: the launch hashes the node and then execs it by path, so a writer with
permission on the file or on any component of its path could still swap it in that window. This
is the same residual the `srt` and `claude` pins have, and it is accepted because exec by file
descriptor is not available on macOS. It is exactly why untrusted writability of ANY component
matters: the window is only open to a principal that can already write the binary or a
directory above it, which the trusted-path rule set excludes for all three executables.

Residuals of the trusted-path rule set (reported by the independent verifier; none is closed by
this change and none exists on the real paths of the verified host):

- macOS ACLs and extended attributes are NOT checked. The rule set reads only the mode bits, so a
  write ACL entry on a component would be invisible to it.
- A same-uid attacker is out of scope. A component owned by the current user with a mode such as
  `0755` passes by design: the principal that owns the directory can already write it.
- Only the pinned `srt` `cli.js` is walked. The sibling `dist/*.js` files and the `node_modules`
  that node loads when it executes the script are not walked or hashed.
- The group-write exception (gid 0 on a uid 0 component) assumes that the `wheel` group contains
  only root. That holds on the verified host and is not checked at runtime.
- Network filesystems with uid mapping are unverified: the uid and mode bits seen by `lstat` may
  not describe who can write on the server.
- The check-or-hash-then-exec-by-path TOCTOU window described above is unchanged.

Credentials, the global install and the sandbox policy (the `srt` settings) are untouched by
these residuals and by the rule set itself.

Pinned: `@anthropic-ai/sandbox-runtime@0.0.82` (npm, Apache-2.0, published 2026-11-10; source
tag `v0.0.82` at commit `f7a0f19fd3b4437bcf808f9c18c1f73e9f1a9889` of
`github.com/anthropics/sandbox-runtime`, the commit the npm SLSA provenance names). Verified at
install time: registry integrity (`sha512` in the lockfile equals `dist.integrity`), registry
signatures and the SLSA provenance attestation (`npm audit signatures`), the tag commit through
the GitHub API, and no `install`/`postinstall` script (only `prepare`/`prepublishOnly`, which do
not run for a registry dependency; `--ignore-scripts` was used anyway). Not re-verified at each
launch: the bytes of the installed files (only the recorded integrity, versions and bin path).

Promote to `verified_effective` only with an applicable effective canary (in-cwd
write OK, outside denied), including auto-approval/native config behavior.
Codex now computes this evidence per launch with the cwd-only profile below,
separate from Bootstrap Analysis evidence. The static matrix stays source-declared.

## Evidence

| Claim | Proof |
|---|---|
| Ordinary runs unchanged without the flag | `test/delegated-write-admission.test.js`, restored Claude/OpenCode run tests |
| Strict floor denies missing, copied, reused or wrong-cwd evidence / unverified adapters | `test/delegated-write-admission.test.js` |
| Strict floor rejects yolo/force even with consent | `delegated_write_bypass_forbidden` |
| Codex ordinary flags match installed CLI | `test/codex-execution-adapter.test.js` |
| Adapted OS wrap helpers (no second executor) | `test/codex-delegated-write-os-wrap.test.js` |
| Bootstrap evidence stays separate | [`bootstrap-isolation.md`](bootstrap-isolation.md) |

## Related code

- `src/global/runtime/execution-adapters/codex.js` (Track A flags)
- `src/global/runtime/codex-delegated-sandbox.js` (Track B helpers)
- `src/global/runtime/delegated-write-admission.js`
- `src/global/runtime/run-manager.js` (`requireVerifiedWriteContainment` opt-in)
- `test/delegated-write-admission.test.js` (admission contract)
- `test/codex-delegated-write-os-wrap.test.js` (adapted OS wrap helpers)
