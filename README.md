# agy-patches

Local binary patches for `agy` and Antigravity on macOS arm64.

Both clients can reject your account locally even with a valid OAuth token: after the auth result arrives, the client turns a non-matching tier into a rejection (a message like `... not currently available in your location`). These patches remove only that local rejection. OAuth, tokens, model selection and network traffic are untouched; server responses are not modified.

Nothing is hardcoded — no versions, no SHA-256, no absolute offsets. The scripts scan for characteristic ARM64 instruction sequences and verify their semantics before changing anything.

## Requirements

- macOS on arm64
- [Bun](https://bun.sh)

## Usage

```bash
./patch.ts            # show state, patch CLI, GUI or both
./patch.ts --check    # report state only, change nothing
./patch.ts -y         # assume defaults for all prompts
./patch.ts --help
```

The interactive run shows the state of the installed CLI and GUI binaries and offers to patch CLI, GUI or both (Enter patches everything available). Before any change, a timestamped backup is created in `~/.agy-patches/backups/`.

When patching the GUI, the script offers to quit Antigravity, waits for it to exit, applies the patch, re-signs ad-hoc, verifies with `codesign`, and offers to relaunch the app. The CLI is signed and verified automatically.

## Where the patch goes

### CLI — `~/.local/bin/agy`

The script looks for:

```text
cbnz x1, error
cbz  x0, success
ldrb w2, [x0, #8]
tbnz w2, #0, success
```

It decodes the relative branches and checks that `cbz` and `tbnz` really target one and the same `success`, while the error branch differs. Then `tbnz` is replaced with an unconditional `b success`. The preceding `cbnz x1` check is kept, so OAuth errors are still reported.

### GUI — `/Applications/Antigravity.app/Contents/Resources/bin/language_server`

The script looks for:

```text
b.gt success
cbnz x0, rejection
success:
```

The first branch must target the instruction right after `cbnz`. That `cbnz` — the one matching a non-empty `IneligibleTier.GetReasonMessage` — is replaced with `b success`. Config-fetch, `OnboardUser` and `GetUserStatus` errors are handled by other branches. `app.asar` and the interface JavaScript are not modified.

## Protection against a wrong patch

- Zero or multiple matches is an error: the file is not changed.
- Matching opcodes is not enough: registers, conditions and relative branch targets are verified.
- An already-patched file is recognized by the unconditional branch to the same `success`; re-running does not rewrite the binary.
- A backup is created and byte-compared against the source before writing.
- The patched file is written next to the target and atomically renamed into place. This matters for a signed Mach-O: macOS caches the signature by vnode, so changing a file in place can produce `Code Signature Invalid` on the next launch.

If a compiler change moves the sequence or reassigns registers, the script stops safely — then update the pattern for the new build.

## Signing the GUI

Modifying `language_server` invalidates Google's original signature. All nested components are re-signed with a local ad-hoc signature; entitlements are preserved.

Hardened runtime is not kept: on the tested macOS 15 it rejected loading the Electron Framework with `mapping process and mapped file (non-platform) have different Team IDs` even after moving every component to ad-hoc. `--deep` keeps the main process and the frameworks consistent. SIP and security settings are not changed. Permissions tied to the app signature may be asked again.

## Manual runs

```bash
bun cli/patch.ts --check   # or run without --check to patch
bun gui/patch.ts --check   # or run without --check to patch
```

Check a copy without touching the installed app:

```bash
bun gui/patch.ts --target /full/path/to/copy/language_server
```

After patching the CLI manually, sign it: `codesign --force --sign - ~/.local/bin/agy`. For the GUI, see the signing section.

## Verification

- Dynamic search verified on original and patched binaries, relocated instruction sequences, and ambiguous files with two matches.
- End-to-end on the current build (agy 1.5.25, December 2026): the patched CLI passes the eligibility check and completes a real request.
- Full GUI scenario via REA: the `ineligible` screen is gone, model selection works, and responses arrive.
  REA evidence: `ev_d228ebef97ada2eb5aebbd0aeec5f751b3de33fb4013dd4c254517a14c99e671`.

## Updates and rollback

The `agy` auto-updater, `agy update` and Antigravity updates overwrite the respective patch — run `./patch.ts` again. The auto-updater can replace the binary between runs; if `--check` shows `original` again, re-apply the patch.

To roll back: quit the app, restore the needed `.original` from `~/.agy-patches/backups/` as a new file, and re-sign. This restores the code but not Google's signatures; for a full restore, reinstall the original app. Backups keep binaries only, not the whole `.app` or nested `_CodeSignature`s.

## Development

```bash
bun install
bun run typecheck    # tsc --noEmit
```
