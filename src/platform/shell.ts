import { isAbsolute, join } from "node:path";
import { existsSync } from "node:fs";
import { getHomeDir, isWindows } from "./paths.js";
import { findWindowsExe } from "./spawn-utils.js";

export function commandEnv(env: NodeJS.ProcessEnv, cwd: string): NodeJS.ProcessEnv {
  if (!isWindows) return env;
  const result = { ...env, HOME: getHomeDir(), PWD: cwd, PYTHONIOENCODING: "utf-8",
    PYTHONUTF8: "1", FORCE_COLOR: "0", NO_COLOR: "1" };
  delete (result as NodeJS.ProcessEnv).GEMINI_WORKSPACE_OAUTH_OWNER_TOKEN;
  return result;
}

export function windowsShellInvocation(command: string): { executable: string; args: string[] } {
  const configured = process.env.GEMINI_WORKSPACE_WINDOWS_SHELL?.trim() || "pwsh";
  const name = configured.toLowerCase();
  const legacy = findWindowsExe("powershell")
    ?? join(process.env.SystemRoot || "C:\\Windows", "System32", "WindowsPowerShell", "v1.0", "powershell.exe");
  if (name === "git-bash") {
    const git = findWindowsExe("git");
    const programFiles = process.env.ProgramFiles || "C:\\Program Files";
    const candidates = [git && join(git, "..", "..", "bin", "bash.exe"),
      join(programFiles, "Git", "bin", "bash.exe")];
    const executable = candidates.find((path) => path && existsSync(path));
    if (!executable) throw new Error("Git for Windows bash.exe was not found; use pwsh or configure its absolute path");
    return { executable, args: ["--noprofile", "--norc", "-c", command] };
  }
  if (!["pwsh", "powershell"].includes(name)) {
    if (!isAbsolute(configured) || !/\.exe$/i.test(configured) || !existsSync(configured)) {
      throw new Error("GEMINI_WORKSPACE_WINDOWS_SHELL must be pwsh, powershell, git-bash, or an existing absolute .exe path");
    }
    if (!/(?:[\\/])(?:pwsh|powershell)\.exe$/i.test(configured)) {
      return { executable: configured, args: ["-c", command] };
    }
  }
  const executable = name === "pwsh" ? findWindowsExe("pwsh") ?? legacy : name === "powershell" ? legacy : configured;
  const encoding = "[Console]::InputEncoding = [System.Text.UTF8Encoding]::new($false); "
    + "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new($false); "
    + "$OutputEncoding = [System.Text.UTF8Encoding]::new($false); ";
  const wrapped = encoding + command + "\nif ($?) { exit 0 }; if ($LASTEXITCODE) { exit $LASTEXITCODE }; exit 1";
  return { executable, args: ["-NoLogo", "-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", wrapped] };
}

export function shellGuidance(): string[] {
  return isWindows
    ? ["These tools run natively on Windows, using PowerShell by default (piped I/O, no interactive console).",
      "Pass absolute drive paths (e.g. D:\\Projects\\repo\\README.md). A workspace path policy is not executable or process isolation."]
    : ["These tools use the host shell. Pass absolute POSIX paths to file tools."];
}
