// Backup and atomic multi-site writes.
//
// The patch never edits the target in place: the file is copied to a unique
// temporary in the same directory, every site is verified and rewritten
// there, fsync'd, and then the temp is renamed over the target. On Windows
// this also works around the sharing violation of in-place writes to a
// running executable; the orchestrator stops the app first regardless
// (demand paging may otherwise re-read changed pages).

import { randomBytes } from "node:crypto";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";

export interface SiteWrite {
  note: string;
  offset: number;
  original: Buffer;
  replacement: Buffer;
}

export interface ApplyResult {
  changes: Array<{ note: string; offset: number; original: string; replacement: string }>;
}

const BACKUP_ROOT = path.join(os.homedir(), ".agy-patches", "backups");

export function backupTarget(target: string): string {
  const now = new Date();
  const pad = (value: number) => String(value).padStart(2, "0");
  const stamp =
    `${now.getFullYear()}${pad(now.getMonth() + 1)}${pad(now.getDate())}` +
    `-${pad(now.getHours())}${pad(now.getMinutes())}${pad(now.getSeconds())}`;
  const backup = path.join(BACKUP_ROOT, path.basename(target), `${stamp}-${process.hrtime.bigint()}.original`);
  fs.mkdirSync(path.dirname(backup), { recursive: true });
  fs.copyFileSync(target, backup);
  const source = fs.statSync(target);
  fs.chmodSync(backup, source.mode);
  fs.utimesSync(backup, source.atime, source.mtime);
  if (!fs.readFileSync(target).equals(fs.readFileSync(backup))) {
    throw new Error(`Backup verification failed: ${backup}`);
  }
  return backup;
}

function uniqueTemporary(target: string): string {
  const directory = path.dirname(target);
  const prefix = `.${path.basename(target)}.patch-`;
  for (;;) {
    const candidate = path.join(directory, `${prefix}${randomBytes(6).toString("hex")}`);
    try {
      fs.closeSync(fs.openSync(candidate, "wx"));
      return candidate;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") {
        throw error;
      }
    }
  }
}

export function applySites(target: string, sites: readonly SiteWrite[]): ApplyResult {
  if (sites.length === 0) {
    throw new Error("no sites to apply");
  }
  const source = fs.statSync(target);
  const temporary = uniqueTemporary(target);
  const changes: ApplyResult["changes"] = [];
  try {
    fs.copyFileSync(target, temporary);
    fs.chmodSync(temporary, source.mode);
    fs.utimesSync(temporary, source.atime, source.mtime);
    const handle = fs.openSync(temporary, "r+");
    try {
      for (const site of sites) {
        const actual = Buffer.alloc(site.original.length);
        const read = fs.readSync(handle, actual, 0, actual.length, site.offset);
        if (read !== actual.length || !actual.equals(site.original)) {
          throw new Error(`Target changed while patching at 0x${site.offset.toString(16)}`);
        }
        fs.writeSync(handle, site.replacement, 0, site.replacement.length, site.offset);
        changes.push({
          note: site.note,
          offset: site.offset,
          original: site.original.toString("hex"),
          replacement: site.replacement.toString("hex"),
        });
      }
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
  return { changes };
}

// Whole-file atomic replacement with the same guarantees as applySites:
// temporary file next to the target, mode/times preserved, fsync, rename.
// Used for targets that are rebuilt as a whole (the app.asar image).
export function writeAtomic(target: string, contents: Buffer): void {
  const source = fs.statSync(target);
  const temporary = uniqueTemporary(target);
  try {
    fs.writeFileSync(temporary, contents);
    fs.chmodSync(temporary, source.mode);
    fs.utimesSync(temporary, source.atime, source.mtime);
    const handle = fs.openSync(temporary, "r+");
    try {
      fs.fsyncSync(handle);
    } finally {
      fs.closeSync(handle);
    }
    fs.renameSync(temporary, target);
  } finally {
    fs.rmSync(temporary, { force: true });
  }
}