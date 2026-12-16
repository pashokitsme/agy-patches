# agy-patches

Universal local patches for `agy` (CLI), Antigravity (GUI), and the Antigravity Electron app image (`app.asar`) on macOS, Linux and Windows.

Both clients can reject your account locally even with a valid OAuth token: after the auth result arrives, the client turns a non-matching tier into a rejection (a message like `... not currently available in your location`). These patches remove only that local rejection. OAuth, tokens, model selection and network traffic are untouched; server responses are not modified.

Nothing is hardcoded — no versions, no SHA-256, no absolute offsets. The patcher detects the container format (Mach-O / PE / ELF) and architecture from the file header — never from the host — then scans for characteristic instruction sequences and verifies their semantics before changing anything. Go binaries are additionally narrowed by the pclntab function-name table, so a relocated gate is still found unambiguously.

## Requirements

- [Bun](https://bun.sh)
- macOS, Linux or Windows (the patcher runs on the host and patches whatever binary it finds, regardless of the host's own architecture)

## Usage

```bash
bun patch.ts            # show state, patch CLI, GUI or the app.asar fix
bun patch.ts --check    # report state only, change nothing
bun patch.ts --collect-logs   # diagnostics bundle: app logs, signature, TCC state
bun patch.ts -y         # assume defaults for all prompts
bun patch.ts --help
bun patch.ts --target /path/to/binary   # patch an explicit file (copy, archive extraction, ...)
```

`--collect-logs` writes `~/Desktop/antigravity-diag-<timestamp>.tar.gz` — the archive to send when something looks wrong. It collects the app logs and the environment on every platform; the codesign state, user TCC entries and system log lines are macOS-only and skipped elsewhere. Requires `bash` (present on macOS and Linux; on Windows via Git Bash or WSL). It works the same through `bunx github:pashokitsme/agy-patches --collect-logs`.

The interactive run shows the state of the installed CLI, GUI and app.asar targets in a keyboard-driven menu (up/down move, space toggles, `a` all, Enter apply, `q` quit; all available items start selected, so plain Enter means "patch everything available"). When stdin is not a TTY it falls back to numbered line prompts, so the tool also works in pipes and CI.

Before any change, a timestamped backup is created in `~/.agy-patches/backups/<name>/`. The patched file is written next to the target and atomically renamed into place. On macOS the result is re-signed ad-hoc and verified; Windows and Linux need no signing step.

## Discovery

Installed targets are found automatically, per OS. Every existing candidate is offered as its own target (so a Windows run can patch the native binaries **and** the WSL ones in a single go); `--target` overrides discovery.

| Tool | macOS | Linux | Windows |
| --- | --- | --- | --- |
| CLI | `~/.local/bin/agy`, `~/bin/agy`, `/usr/local/bin/agy`, ... | same, plus `PATH` | `%USERPROFILE%\.local\bin\agy.exe`, `%LOCALAPPDATA%\agy\bin\agy.exe`, scoop/Program Files variants, `PATH`, **plus WSL** `\\wsl.localhost\<distro>\home\<user>\.local\bin\agy` |
| GUI | every `/Applications/Antigravity*.app` and `~/Applications/Antigravity*.app` bundle (side-by-side installs each become their own target), `Contents/Resources/bin/language_server` | `~/.antigravity-server/bin/<version>/language_server` (WSL server installed by the Windows app; newest version wins), `~/.local/share/Antigravity/resources/bin/language_server`, `/opt/...`, `/usr/share/...` | `%LOCALAPPDATA%\Programs\Antigravity\resources\bin\language_server.exe`, scoop/Program Files variants, **plus WSL** `\\wsl.localhost\<distro>\home\<user>\.antigravity-server\bin\<version>\language_server` |
| App (`app.asar`) | every `/Applications/Antigravity*.app` and `~/Applications/Antigravity*.app` bundle, `Contents/Resources/app.asar` | native install layouts, **plus the Windows-side installs seen from WSL** under `/mnt/c/...` | scoop/`%LOCALAPPDATA%`/Program Files `resources\app.asar` |

The tool is inferred from the file name (`agy` → CLI, `language_server` → GUI, `app.asar` → App).

### WSL

When the Windows Antigravity app runs agent work in WSL, it installs a Linux `language_server` into the distribution at `~/.antigravity-server/bin/<version>/` (newest version wins; older ones are left untouched). The patcher can run from **either** side:

- **Inside WSL** (Linux): the install is a local path. The write is an atomic rename, safe while the server runs. If a server process is active, stopping it is best effort (processes are matched by `argv[0]` through `/proc`, so the patcher's own command line cannot trigger a false positive, and the Windows hub may respawn the server at any moment); after patching, the patcher offers to restart a surviving server so the respawned process loads the patched code. The post-patch relaunch starts the Windows `Antigravity.exe` through WSL interop (`cmd.exe start`).
- **From Windows** (pwsh/CMD): the WSL filesystem is reached over the `\\wsl.localhost\<distro>\...` UNC share. Distributions are listed with `wsl.exe -l -q` (the share root itself is not enumerable through `readdir`); each user home under `/home` (plus `/root`) is scanned for the Linux binaries. The container is detected from the file header, so the Linux ELF is patched exactly as if run locally, and the atomic rename works over the 9P share even while the server runs. Backups go to the Windows home (`%USERPROFILE%\.agy-patches\backups`). A running WSL server keeps the old code in memory until Antigravity is restarted.

## Where the patch goes

### CLI — `agy`

The gate is `handleAuthResult.func1`'s post-check of the auth result.

- **arm64** (macOS/Linux): the `cbnz x1 / cbz x0 / ldrb w2, [x0, #8] / tbnz w2, #0` decision is verified (both conditional branches must target the same `success`, the error branch must differ) and `tbnz` is replaced with an unconditional `b success`. The preceding `cbnz x1` check is kept, so OAuth errors are still reported.
- **x64** (Windows/Linux): the ZF trick `cmp byte [reg+8], 0` is replaced with `test reg, reg; nop` (register is wildcarded and must match the preceding `test reg, reg`).

In Go builds the candidate is narrowed to the function named `handleAuthResult.func1` in the pclntab, which resolves lookalike sequences elsewhere in the binary.

### GUI — Antigravity `language_server`

- **arm64**: the primary gate in `authclient.ValidateAndOnboardAccount` (`b.gt success / cbnz x0, rejection`) — the `cbnz` matching a non-empty `IneligibleTier.GetReasonMessage` — is replaced with `b success`. A secondary gate in `(*PersonalAuthValidator).Validate` is patched as well when present (redundant insurance; skipped silently otherwise).
- **x64** (Windows/Linux): a 25-byte anchor locates the `jne rel32` into the rejection block, the target is verified to start with the rejection prologue, and the 6-byte instruction is replaced with six `nop`s.

The eligibility gate itself needs no `app.asar` or interface-JavaScript change (verified: 2.38.0); `app.asar` is patched only for the re-download fix below.

### App — `app.asar` (WSL re-download fix)

The Windows Antigravity hub re-downloads the ~240 MB WSL `language_server` on every launch when its installed-check (`dist/wsl.js` → `isServerInstalled`) mistakes a transient `wsl.exe` failure (VM still starting after idle; exit 255) for a genuinely missing file (a clean `test -x` miss exits 1 with empty stderr) — overwriting the patched binary each time. The fix replaces that function body with a hardened version: it reads the exit code, retries once after 2 s, treats only a clean miss as "not installed", and falls back to a UNC `fs.statSync` over `\\wsl.localhost\<distro>\...` for any other `wsl.exe` error.

- The fix ships as an OLD → NEW snippet pair (`fixes/isServerInstalled.old.js` / `.new.js`), not a whole-file replacement, so it survives app updates that touch other parts of `wsl.js`. If upstream rewrites the function, the tool stops safely with `upstream-changed` — re-derive the snippets from the new build.
- The asar image is rebuilt in memory: packed-file offsets are reassigned and the per-file SHA256 `integrity` (hash + 4 MiB blocks) is recomputed, so Electron's asar integrity check passes. The result is written atomically next to the target; backups land in `~/.agy-patches/backups/app.asar/`.
- The running Electron hub holds `app.asar` open, so it is stopped before patching (on Windows via `taskkill`; from WSL the Windows-side app is stopped through interop).
- Verified: applying the fix to the untouched `app.asar.orig` reproduces the deployed `app.asar` byte-for-byte (2.38.0), and two cold-VM app launches after the fix show no re-download.

## Protection against a wrong patch

- Zero or multiple matches is an error: the file is not changed. Uniqueness is enforced after pclntab narrowing.
- Matching opcodes is not enough: registers, conditions and relative branch targets are verified; only executable regions are scanned.
- An already-patched file is recognized by the rewritten instruction; re-running does not rewrite the binary.
- A backup is created and byte-compared against the source before writing.
- Every site is verified and rewritten in a temporary copy, then fsync'd and atomically renamed into place. On Windows this also avoids the sharing violation of in-place writes to a running executable; the orchestrator stops the app first regardless.
- Each tool is patched independently: a failure in one does not abort the other.

If a compiler change moves the sequence or reassigns registers, the script stops safely — then update the pattern for the new build.

## Stopping and relaunching the app

When the GUI binary or `app.asar` is being patched and Antigravity is running, you are asked to quit it first: macOS matches running processes against the target's own app bundle (a coexisting second install such as `Antigravity 2.app` does not count) and uses a graceful `osascript` quit addressed to that bundle, Windows `taskkill /F`, and Linux sends TERM (KILL as a fallback) to the processes whose `argv[0]` is the target — matched through `/proc`, so the patcher's own command line cannot trigger a false positive — then waits for them to exit. A Windows-side `app.asar` seen from WSL is stopped through `taskkill.exe` interop. On Linux the wait is best effort: the atomic rename is safe while the binary runs and the Windows hub may respawn the WSL server at any moment; after patching, the patcher offers to restart a surviving server so it loads the patched code. After patching, the run offers to relaunch the app (detached, so the patcher exits immediately): `open <bundle path>` for the target's own bundle on macOS, the app's own `.exe` on Windows where it can be derived from the target path, and on WSL the Windows `Antigravity.exe` through `cmd.exe` interop.

## Signing the GUI (macOS only)

Modifying `language_server` invalidates Google's original signature. The patched binary and then the whole app bundle are re-signed with a local ad-hoc signature; entitlements are preserved.

Hardened runtime is not kept: on the tested macOS 15 it rejected loading the Electron Framework with `mapping process and mapped file (non-platform) have different Team IDs` even after moving every component to ad-hoc. `--deep` keeps the main process and the frameworks consistent. SIP and security settings are not changed. Permissions tied to the app signature may be asked again.

Windows Authenticode and Linux do not care about a stale signature, so no signing step runs there.

### Permissions after re-signing (macOS)

macOS TCC keys permissions (Accessibility, Screen Recording, Full Disk Access, ...) to the app's code identity. The ad-hoc re-sign changes that identity, so grants made against Google's original signature stop matching: the app re-prompts for everything, and entries that look "granted" in System Settings can be denied at runtime. The patcher resets the app's TCC entries (`tccutil reset All <bundle-id>`) right after re-signing, so the next launch asks cleanly and the new grants stick. This happens only when something was actually patched.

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
- End-to-end on Linux/WSL x64 (agy 1.5.25 ELF and the Antigravity 2.38.0 WSL `language_server` ELF): both gates located via pclntab inside the expected functions; the patched binaries keep running and pass the eligibility check.
- WSL from Windows: a win32 run lists native and WSL targets through `\\wsl.localhost` (distributions via `wsl.exe -l -q`) and patches the WSL Linux ELF over the 9P share, including while the server runs (verified on Debian/WSL2 with Antigravity 2.38.0).
- Round-trip tested on file copies: patch → byte verification → idempotent re-check.

## Updates and rollback

The `agy` auto-updater, `agy update` and Antigravity updates overwrite the respective patch — run `bun patch.ts` again. The auto-updater can replace the binary between runs; if `--check` shows `original` again, re-apply the patch. An Antigravity update also replaces `app.asar` (the re-download fix is gone with it); if `--check` shows `original` again for the App target, re-run — and if it shows `upstream-changed`, the upstream `isServerInstalled` moved and the `fixes/` snippets must be re-derived from the new build.

To roll back: quit the app, restore the needed `.original` from `~/.agy-patches/backups/` as a new file, and re-sign (macOS). This restores the code but not Google's signatures; for a full restore, reinstall the original app. Backups keep binaries only, not the whole `.app` or nested `_CodeSignature`s.
