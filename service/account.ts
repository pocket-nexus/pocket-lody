// pocket-lody/service/account.ts — whose Lody account the service of Pocket
// Hub reads.
//
// The service keeps its synced copy of the workspace apart from the one the
// computer's Lody keeps (`~/.lody`): both write their store while they run.
// What it takes from there is the sign-in. `<dir>/credentials.json` is a link
// to the computer's while the computer is signed in, and a file of its own
// once someone signed in from a device. Lody writes a sign-in by renaming a
// new file into place, which replaces a link and leaves what it named alone.

import { existsSync, lstatSync, mkdirSync, rmSync, symlinkSync } from "node:fs";
import { join } from "node:path";

export const CREDENTIALS = "credentials.json";

/** Whether `dir`'s sign-in is the computer's, by a link to it. */
export function isLinked(dir: string): boolean {
  return lstatSync(join(dir, CREDENTIALS), { throwIfNoEntry: false })?.isSymbolicLink() ?? false;
}

/** Makes `dir` an account's folder: without a sign-in of its own it has the one
 *  of `computer`, for as long as that is there. */
export function linkAccount(dir: string, computer: string): void {
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  const file = join(dir, CREDENTIALS);
  if (existsSync(file)) return;
  if (isLinked(dir)) rmSync(file);
  const theirs = join(computer, CREDENTIALS);
  if (existsSync(theirs)) symlinkSync(theirs, file);
}
