import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { test } from "node:test";
import {
  pruneIdleBackgroundTasks,
  type ManagedTaskRecord,
  type SessionNoticeItem,
} from "./agy-command-runner.js";

function makeRecord(overrides: Partial<ManagedTaskRecord>): ManagedTaskRecord {
  const proc = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {
    stdio: "ignore",
  });
  return {
    taskId: "sess/task-1",
    stepIndex: 1,
    commandLine: "sleep 60",
    toolSummary: "Test task",
    isDaemon: false,
    startTimeIsoUtc: new Date().toISOString(),
    lastProgressMs: 1_000,
    status: "RUNNING",
    exitCode: 0,
    terminatedBySignal: null,
    proc,
    cleanChunks: [],
    cleanByteLength: 0,
    logPath: "/tmp/test.log",
    logUri: "file:///tmp/test.log",
    stepOutputPath: "/tmp/out.txt",
    waiters: new Set(),
    backgrounded: true,
    fullResultDeliveredViaStatus: false,
    killedByUser: false,
    ...overrides,
  };
}

test("pruneIdleBackgroundTasks reaps stale non-daemon tasks and spares daemon/active tasks", () => {
  const stale = makeRecord({ taskId: "s/task-1", stepIndex: 1, lastProgressMs: 1_000, isDaemon: false });
  const daemon = makeRecord({ taskId: "s/task-2", stepIndex: 2, lastProgressMs: 1_000, isDaemon: true });
  const fresh = makeRecord({ taskId: "s/task-3", stepIndex: 3, lastProgressMs: 950_000, isDaemon: false });

  const tasks = new Map<number, ManagedTaskRecord>([
    [1, stale],
    [2, daemon],
    [3, fresh],
  ]);
  const notices: SessionNoticeItem[] = [];

  try {
    const reaped = pruneIdleBackgroundTasks(tasks, 1_000_000, 900_000, (n) => notices.push(n));
    assert.equal(reaped, 1);
    assert.equal(stale.status, "CANCELED");
    assert.equal(daemon.status, "RUNNING");
    assert.equal(fresh.status, "RUNNING");
    assert.equal(notices.length, 1);
    assert.match(notices[0]!.text, /automatically canceled after/i);
  } finally {
    try { stale.proc.kill("SIGKILL"); } catch { /* ignore */ }
    try { daemon.proc.kill("SIGKILL"); } catch { /* ignore */ }
    try { fresh.proc.kill("SIGKILL"); } catch { /* ignore */ }
  }
});
