import { lstat, readdir } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { scopedPath } from "../../platform/paths.js";

export interface InspectPathsInput {
  cwd: string;
  paths: string[];
  listDepth?: number;
  maxEntriesPerDir?: number;
  includeHidden?: boolean;
  maxChars?: number;
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return p;
}

function formatIso(ms: number): string {
  return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z");
}

function formatMode(mode: number): string {
  return (mode & 0o777).toString(8).padStart(3, "0");
}

async function listDirEntries(
  dirPath: string,
  depth: number,
  maxEntries: number,
  includeHidden: boolean,
  indent: string,
  lines: string[],
  budget: { remaining: number },
): Promise<void> {
  if (depth <= 0 || budget.remaining <= 0) return;
  let names: string[];
  try {
    names = await readdir(dirPath);
  } catch (err) {
    lines.push(`${indent}[unreadable: ${err instanceof Error ? err.message : String(err)}]`);
    return;
  }
  const filtered = includeHidden ? names : names.filter((n) => !n.startsWith("."));
  filtered.sort((a, b) => a.localeCompare(b));
  const shown = filtered.slice(0, maxEntries);
  for (const name of shown) {
    if (budget.remaining <= 0) {
      lines.push(`${indent}... [truncated by maxChars]`);
      return;
    }
    const full = path.join(dirPath, name);
    try {
      scopedPath(full);
      const st = await lstat(full);
      const kind = st.isDirectory() ? "dir" : st.isSymbolicLink() ? "link" : "file";
      const line = `${indent}- ${name}${kind === "dir" ? "/" : ""} [${kind}, ${st.size}B, ${formatIso(st.mtimeMs)}]`;
      lines.push(line);
      budget.remaining -= line.length + 1;
      if (kind === "dir" && depth > 1 && budget.remaining > 0) {
        await listDirEntries(full, depth - 1, Math.min(maxEntries, 20), includeHidden, indent + "  ", lines, budget);
      }
    } catch (err) {
      const line = `${indent}- ${name} [stat error: ${err instanceof Error ? err.message : String(err)}]`;
      lines.push(line);
      budget.remaining -= line.length + 1;
    }
  }
  if (filtered.length > shown.length) {
    const more = `${indent}... (+${filtered.length - shown.length} more entries)`;
    lines.push(more);
    budget.remaining -= more.length + 1;
  }
}

export async function runInspectPaths(input: InspectPathsInput): Promise<{ text: string; isError?: boolean }> {
  const cwd = path.resolve(expandHome(input.cwd));
  const rawPaths = Array.isArray(input.paths) ? input.paths : [];
  if (rawPaths.length === 0) {
    return { text: "Error: 'paths' must contain at least 1 path.", isError: true };
  }
  const listDepth = Math.max(0, Math.min(2, Number.isInteger(input.listDepth) ? (input.listDepth as number) : 1));
  const maxEntries = Math.max(
    1,
    Math.min(100, Number.isInteger(input.maxEntriesPerDir) ? (input.maxEntriesPerDir as number) : 40),
  );
  const includeHidden = input.includeHidden !== false;
  const maxChars = Math.max(500, Math.min(8800, Number.isInteger(input.maxChars) ? (input.maxChars as number) : 8000));
  const budget = { remaining: maxChars };
  const lines: string[] = [];

  for (const raw of rawPaths.slice(0, 40)) {
    if (budget.remaining <= 0) {
      lines.push("... [truncated by maxChars]");
      break;
    }
    const expanded = expandHome(String(raw));
    const resolved = path.isAbsolute(expanded) ? path.resolve(expanded) : path.resolve(cwd, expanded);
    try {
      scopedPath(resolved);
      const st = await lstat(resolved);
      const kind = st.isDirectory() ? "dir" : st.isSymbolicLink() ? "link" : "file";
      const header = `${raw} => ${kind} | ${st.size}B | mode=${formatMode(st.mode)} | mtime=${formatIso(st.mtimeMs)}`;
      lines.push(header);
      budget.remaining -= header.length + 1;
      if (kind === "dir" && listDepth > 0 && budget.remaining > 0) {
        await listDirEntries(resolved, listDepth, maxEntries, includeHidden, "  ", lines, budget);
      }
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code;
      if (!code) return { text: `Error: ${err instanceof Error ? err.message : String(err)}`, isError: true };
      const line = code === "ENOENT" ? `${raw} => missing` : `${raw} => error (${code})`;
      lines.push(line);
      budget.remaining -= line.length + 1;
    }
  }

  let out = lines.join("\n");
  if (Buffer.byteLength(out, "utf8") > 8800) {
    out = out.slice(0, maxChars) + "\n... [truncated]";
  }
  return { text: out };
}
