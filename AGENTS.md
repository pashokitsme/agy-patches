# agy-patches

Universal binary patcher for agy (CLI) and Antigravity (GUI) on macOS/Linux/Windows.
Bun + TypeScript, zero runtime deps. Entry point: `patch.ts`; tool definitions:
`cli/patch.ts`, `gui/patch.ts`; shared logic in `lib/`.

## Commands

- `bunx tsc --noEmit` — typecheck (must stay clean)
- `bun test test/` — test suite
- `./patch.ts --check` — live state of discovered targets
- `bunx github:pashokitsme/agy-patches` — run without cloning (if bunx serves a
  stale copy: `rm -rf ~/.bun/install/cache/.bunx-*/agy-patches@github@*`)

## Patterns and invariants (do not regress)

- **TCC reset on re-sign (macOS GUI).** Ad-hoc re-signing changes the code
  identity macOS TCC keys permissions to; grants made against Google's
  original signature stop matching (app re-prompts, "granted" entries denied
  at runtime). Therefore `resetTcc` (lib/sign.ts) runs right after `signGui`
  and **only when something was actually patched** (wired in `patchTool`,
  patch.ts; locked by test/sign.test.ts). Never drop, reorder, or move it out
  of the changed-only branch.
- **Quarantine strip on re-sign (macOS GUI).** The ad-hoc signature is no
  longer notarized, but the bundle keeps `com.apple.quarantine`, so Gatekeeper
  blocks the next launch ("Apple could not verify ... free of malware").
  `clearQuarantine` (lib/sign.ts) runs `xattr -dr com.apple.quarantine` on the
  bundle in the same changed-only branch, right after `resetTcc` (no-fail when
  the attribute is absent; locked by test/sign.test.ts). Keep it inside the
  changed-only branch and after the re-sign.
- **Never trust the host.** Container format and architecture come from the
  file header (lib/container.ts), never `process.arch`/`process.platform`
  (Win-on-ARM64 emulation lies).
- **Semantic gate location.** Gates are found by pclntab function names plus
  branch-target/semantics verification; uniqueness is required — ambiguous or
  zero matches are errors, the file is not touched.
- **Atomic writes.** Backup -> temp copy in the same directory -> verify each
  site -> fsync -> rename (lib/atomic.ts). Never edit the target in place.
- **Platform specifics.** Windows/Linux: no re-sign. WSL-share targets
  (`\\wsl.localhost`, `\\wsl$`) need no app stop. macOS: `codesign --force
  --deep --sign -` on the bundle after a GUI patch.
- **Bun's parseArgs does not dash-case option names** (unlike Node):
  multi-word flags need a literal quoted key (`"collect-logs"`).
- **Style.** Comments, commit messages and docs: impersonal/neutral
  imperative, no first-person or gendered verbs.
