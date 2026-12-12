import { execFileSync, spawn, type SpawnOptions } from "node:child_process";
import { existsSync, statSync } from "node:fs";
import { isAbsolute, join } from "node:path";
import { isWindows } from "./paths.js";

export function spawnHidden(bin: string, args: readonly string[], options: SpawnOptions) {
  return spawn(bin, args, { ...options, windowsHide: true });
}

export function windowsSystemBinary(file: string, env = process.env): string {
  return join(env.SystemRoot || "C:\\Windows", "System32", file);
}

export function findWindowsExe(name: string, env = process.env): string | undefined {
  if (!isWindows) return undefined;
  if (isAbsolute(name)) {
    return /\.exe$/i.test(name) && existsSync(name) && statSync(name).isFile() ? name : undefined;
  }
  if (!/^[\w-]+(?:\.exe)?$/i.test(name)) return undefined;
  try {
    const exeName = /\.exe$/i.test(name) ? name : name + ".exe";
    return execFileSync(windowsSystemBinary("where.exe", env), ["$PATH:" + exeName], {
      env, encoding: "utf8", windowsHide: true, timeout: 1500, stdio: ["ignore", "pipe", "ignore"],
    }).split(/\r?\n/).map((line) => line.trim()).find((line) => isAbsolute(line) && /\.exe$/i.test(line));
  } catch { return undefined; }
}

export function resolveNativeAgy(env: NodeJS.ProcessEnv = process.env): string {
  const override = env.GEMINI_WORKSPACE_AGY_BIN?.trim() || env.GEMINI_WORKSPACE_AGY_EXE?.trim();
  if (override) return findWindowsExe(override, env) ?? override;
  const found = findWindowsExe("agy", env);
  if (found) return found;
  for (const base of [env.LOCALAPPDATA, env.ProgramFiles]) {
    if (!base) continue;
    for (const relative of ["agy/bin/agy.exe", "Google/Antigravity/agy.exe"]) {
      const path = join(base, relative);
      if (existsSync(path)) return path;
    }
  }
  return "agy.exe";
}

export function resolveStdioInvocation(command: string, args: string[]): { command: string; args: string[] } {
  if (!isWindows) return { command, args };
  if (/\.(cmd|bat)$/i.test(command)) {
    throw new Error("Use the native executable or node.exe plus a direct JS entry point, not a .cmd/.bat shim");
  }
  return { command: findWindowsExe(command) ?? command, args };
}
