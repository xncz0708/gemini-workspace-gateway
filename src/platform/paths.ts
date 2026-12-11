import { lstatSync, realpathSync, statSync } from "node:fs";
import { chmod } from "node:fs/promises";
import { homedir, tmpdir } from "node:os";
import { basename, delimiter, dirname, isAbsolute, join, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";

export const isWindows = process.platform === "win32";
export const getHomeDir = homedir;
export const getTempRoot = tmpdir;

export function expandTilde(p: string): string {
  if (p === "~") return getHomeDir();
  return /^~[\\/]/.test(p) ? join(getHomeDir(), p.slice(2)) : p;
}

function comparisonKey(p: string): string {
  if (!isWindows) return p;
  return p.replace(/^\\\\\?\\UNC\\/i, "\\\\")
    .replace(/^\\\\\?\\/, "").replaceAll("/", "\\").toLowerCase();
}

export function canonicalisePath(p: string): string {
  let current = resolve(expandTilde(p));
  const suffix: string[] = [];
  for (;;) {
    try {
      return join(realpathSync.native(current), ...suffix.reverse());
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
      // A broken link or junction is not equivalent to a missing ordinary path.
      try { lstatSync(current); throw err; }
      catch (probe) { if (probe === err || (probe as NodeJS.ErrnoException).code !== "ENOENT") throw probe; }
      const parent = dirname(current);
      if (parent === current) throw err;
      suffix.push(basename(current));
      current = parent;
    }
  }
}

function contained(candidate: string, root: string): boolean {
  const target = comparisonKey(candidate);
  const base = comparisonKey(root);
  return target === base || target.startsWith(base.endsWith(sep) ? base : base + sep);
}

export function isPathInsideRoot(targetPath: string, rootPath: string): boolean {
  try { return contained(canonicalisePath(targetPath), realpathSync.native(rootPath)); }
  catch { return false; }
}

export function canonicalDirectoryKey(dir: string): string {
  return comparisonKey(realpathSync.native(dir));
}

export function preserveFileModeSafe(file: string, mode: number): Promise<void> {
  return isWindows ? Promise.resolve() : chmod(file, mode);
}

export function toolsRestricted(): boolean {
  return process.env.GEMINI_WORKSPACE_DISABLE_UNISOLATED_TOOLS === "1";
}

function guardWindowsPath(p: string): void {
  if (!isWindows) return;
  // Permit the extended-length spelling only for ordinary drive paths.
  // Validate without changing the spelling passed to filesystem APIs.
  p = p.replace(/^\\\\\?\\(?=[a-z]:[\\/])/i, "");
  if (!/^[a-z]:[\\/]/i.test(p) || p.slice(2).includes(":")
    || p.slice(3).split(/[\\/]/).some((part) => /[ .]$/.test(part)
      || /^(con|prn|aux|nul|com[1-9¹²³]|lpt[1-9¹²³])(?:\.|$)/i.test(part))) {
    throw new Error("Workspace path is not a conventional local Windows filesystem path");
  }
}

export function configuredRoots(): string[] | undefined {
  const raw = process.env.GEMINI_WORKSPACE_ALLOWED_ROOTS;
  if (raw === undefined && process.env.GEMINI_WORKSPACE_REQUIRE_ALLOWED_ROOTS !== "1" && !toolsRestricted()) {
    return undefined;
  }
  const roots = (raw ?? "").split(delimiter).map((s) => expandTilde(s.trim())).filter(Boolean);
  if (roots.length === 0) throw new Error("GEMINI_WORKSPACE_ALLOWED_ROOTS must contain existing workspace directories");
  for (const root of roots) {
    guardWindowsPath(root);
    if (!isAbsolute(root) || !statSync(root).isDirectory()) {
      throw new Error("GEMINI_WORKSPACE_ALLOWED_ROOTS entries must be absolute existing directories");
    }
    guardWindowsPath(realpathSync.native(root));
  }
  return roots;
}

export function scopedPath(input: string, base?: string): string {
  const roots = configuredRoots();
  if (!roots) return input;
  const expanded = input.startsWith("file://") ? fileURLToPath(input) : expandTilde(input);
  if (!isAbsolute(expanded) && base === undefined) throw new Error("Workspace path must be absolute");
  // Validate namespace even if path.resolve would have hidden it.
  if (isWindows && (isAbsolute(expanded) || expanded.includes(":"))) guardWindowsPath(expanded);
  const lexical = resolve(base ?? "", expanded);
  guardWindowsPath(lexical);
  const canonical = canonicalisePath(lexical);
  guardWindowsPath(canonical);
  const withinReal = roots.some((root) => contained(canonical, realpathSync.native(root)));
  const escape = !toolsRestricted() && process.env.GEMINI_WORKSPACE_ALLOW_SYMLINK_ESCAPE === "1"
    && roots.some((root) => contained(lexical, resolve(root)));
  if (!withinReal && !escape) throw new Error("Path is outside the allowed workspace roots");
  if (toolsRestricted()) {
    // Hardlinks can reference a file also reachable outside the allowlist.
    try {
      const info = statSync(canonical);
      if (info.isFile() && info.nlink > 1) throw new Error("Workspace files with multiple hard links are not allowed");
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code !== "ENOENT") throw err;
    }
  }
  return canonical;
}
