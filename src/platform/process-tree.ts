import { spawnSync, type ChildProcess } from "node:child_process";
import { isWindows } from "./paths.js";
import { windowsSystemBinary } from "./spawn-utils.js";

/** taskkill is bounded and receives only the numeric PID of a child we own. */
export function terminateWindowsPid(pid: number): boolean {
  if (!isWindows || !Number.isSafeInteger(pid) || pid <= 0) return false;
  const result = spawnSync(windowsSystemBinary("taskkill.exe"), ["/PID", String(pid), "/T", "/F"], {
    windowsHide: true, stdio: "ignore", timeout: 1600,
  });
  return result.status === 0 || result.status === 128;
}

export function terminateWindowsChild(child: ChildProcess): void {
  if (child.exitCode === null && child.signalCode === null && child.pid) {
    if (!terminateWindowsPid(child.pid)) {
      try { child.kill(); } catch { /* process already exited */ }
    }
  }
  for (const stream of child.stdio) stream?.destroy();
}
