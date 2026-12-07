# agy-patches

Universal local binary patches for `agy` (CLI) and Antigravity (GUI) on macOS, Linux and Windows.

Both clients can reject your account locally even with a valid OAuth token: after the auth result arrives, the client turns a non-matching tier into a rejection (a message like `... not currently available in your location`). These patches remove only that local rejection. OAuth, tokens, model selection and network traffic are untouched; server responses are not modified.

Nothing is hardcoded — no versions, no SHA-256, no absolute offsets. The patcher detects the container format (Mach-O / PE / ELF) and architecture from the file header — never from the host — then scans for characteristic instruction sequences and verifies their semantics before changing anything. Go binaries are additionally narrowed by the pclntab function-name table, so a relocated gate is still found unambiguously.

## Requirements

- [Bun](https://bun.sh)
- macOS, Linux or Windows (the patcher runs on the host and patches whatever binary it finds, regardless of the host's own architecture)

## Usage

```bash
bun patch.ts            # show state, patch CLI, GUI or both
bun patch.ts --check    # report state only, change nothing
bun patch.ts --collect-logs   # diagnostics bundle: app logs, signature, TCC state
bun patch.ts -y         # assume defaults for all prompts
bun patch.ts --help
bun patch.ts --target /path/to/binary   # patch an explicit file (copy, archive extraction, ...)
```

`--collect-logs` writes `~/Desktop/antigravity-diag-<timestamp>.tar.gz` with the app logs, the app version, the codesign state, the user TCC entries and recent system log lines — the archive to send when something looks wrong. It works the same through `bunx github:pashokitsme/agy-patches --collect-logs`.

The interactive run shows the state of the installed CLI and GUI binaries in a keyboard-driven menu (up/down move, space toggles, `a` all, Enter apply, `q` quit; all available items start selected, so plain Enter means "patch everything available"). When stdin is not a TTY it falls back to numbered line prompts, so the tool also works in pipes and CI.

Before any change, a timestamped backup is created in `~/.agy-patches/backups/<name>/`. The patched file is written next to the target and atomically renamed into place. On macOS the result is re-signed ad-hoc and verified; Windows and Linux need no signing step.

## Discovery

Installed targets are found automatically, per OS:

| Tool | macOS | Linux | Windows |
| --- | --- | --- | --- |
| CLI | `~/.local/bin/agy`, `~/bin/agy`, `/usr/local/bin/agy`, ... | same, plus `PATH` | `%USERPROFILE%\.local\bin\agy.exe`, `%LOCALAPPDATA%\agy\bin\agy.exe`, scoop/Program Files variants, `PATH` |
| GUI | `/Applications/Antigravity.app/Contents/Resources/bin/language_server` (and `~/Applications`) | `~/.local/share/Antigravity/resources/bin/language_server`, `/opt/...`, `/usr/share/...` | `%LOCALAPPDATA%\Programs\Antigravity\resources\bin\language_server.exe`, scoop/Program Files variants |

`--target` overrides discovery; the tool is inferred from the file name (`agy` → CLI, `language_server` → GUI).

## Where the patch goes

### CLI — `agy`

The gate is `handleAuthResult.func1`'s post-check of the auth result.

- **arm64** (macOS/Linux): the `cbnz x1 / cbz x0 / ldrb w2, [x0, #8] / tbnz w2, #0` decision is verified (both conditional branches must target the same `success`, the error branch must differ) and `tbnz` is replaced with an unconditional `b success`. The preceding `cbnz x1` check is kept, so OAuth errors are still reported.
- **x64** (Windows/Linux): the ZF trick `cmp byte [reg+8], 0` is replaced with `test reg, reg; nop` (register is wildcarded and must match the preceding `test reg, reg`).

In Go builds the candidate is narrowed to the function named `handleAuthResult.func1` in the pclntab, which resolves lookalike sequences elsewhere in the binary.

### GUI — Antigravity `language_server`

- **arm64**: the primary gate in `authclient.ValidateAndOnboardAccount` (`b.gt success / cbnz x0, rejection`) — the `cbnz` matching a non-empty `IneligibleTier.GetReasonMessage` — is replaced with `b success`. A secondary gate in `(*PersonalAuthValidator).Validate` is patched as well when present (redundant insurance; skipped silently otherwise).
- **x64** (Windows): a 25-byte anchor locates the `jne rel32` into the rejection block, the target is verified to start with the rejection prologue, and the 6-byte instruction is replaced with six `nop`s.

`app.asar` and the interface JavaScript are not modified (verified: 2.38.0 needs no asar patch).

## Protection against a wrong patch

- Zero or multiple matches is an error: the file is not changed. Uniqueness is enforced after pclntab narrowing.
- Matching opcodes is not enough: registers, conditions and relative branch targets are verified; only executable regions are scanned.
- An already-patched file is recognized by the rewritten instruction; re-running does not rewrite the binary.
- A backup is created and byte-compared against the source before writing.
- Every site is verified and rewritten in a temporary copy, then fsync'd and atomically renamed into place. On Windows this also avoids the sharing violation of in-place writes to a running executable; the orchestrator stops the app first regardless.
- Each tool is patched independently: a failure in one does not abort the other.

If a compiler change moves the sequence or reassigns registers, the script stops safely — then update the pattern for the new build.

## Stopping and relaunching the app

When the GUI binary is being patched and Antigravity is running, you are asked to quit it first: macOS uses a graceful `osascript` quit, Windows `taskkill /F`, Linux `pkill` with a KILL fallback, and the patcher waits for the process to exit. After patching, the GUI run offers to relaunch the app (`open -a Antigravity` on macOS, the app's own `.exe` on Windows where it can be derived from the binary path).

## Signing the GUI (macOS only)

Modifying `language_server` invalidates Google's original signature. The patched binary and then the whole app bundle are re-signed with a local ad-hoc signature; entitlements are preserved.

Hardened runtime is not kept: on the tested macOS 15 it rejected loading the Electron Framework with `mapping process and mapped file (non-platform) have different Team IDs` even after moving every component to ad-hoc. `--deep` keeps the main process and the frameworks consistent. SIP and security settings are not changed. Permissions tied to the app signature may be asked again.

Windows Authenticode and Linux do not care about a stale signature, so no signing step runs there.

## Manual runs and tests

```bash
bun patch.ts --check              # state of discovered targets
bun test test/                    # unit tests (synthetic containers, gates, pclntab)
bun run typecheck                 # tsc --noEmit
```

Check a copy without touching the installed app:

```bash
bun patch.ts --target /full/path/to/copy/language_server --check
```

## Verification

- Dynamic search verified on original and patched binaries across arm64 and x64, relocated instruction sequences, and ambiguous files with multiple raw matches (pclntab narrowing).
- End-to-end on current builds (agy 1.5.25, Antigravity 2.38.0 on macOS arm64 and Windows x64): the patched clients pass the eligibility check.
- Round-trip tested on file copies: patch → byte verification → idempotent re-check.

## Updates and rollback

The `agy` auto-updater, `agy update` and Antigravity updates overwrite the respective patch — run `bun patch.ts` again. The auto-updater can replace the binary between runs; if `--check` shows `original` again, re-apply the patch.

To roll back: quit the app, restore the needed `.original` from `~/.agy-patches/backups/` as a new file, and re-sign (macOS). This restores the code but not Google's signatures; for a full restore, reinstall the original app. Backups keep binaries only, not the whole `.app` or nested `_CodeSignature`s.
