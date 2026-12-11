import assert from "node:assert/strict";
import { mkdtemp, mkdir, symlink, rm, readFile, writeFile, link } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { test, type TestContext } from "node:test";
import { AgyBridge } from "../agy-bridge.js";
import { callFastTool } from "../fast-tools.js";
import { findAgyInvocation } from "../agy-invocation-guard.js";
import { discoverLocalSkills } from "../skills.js";
import { configuredRoots, isPathInsideRoot, isWindows } from "./paths.js";

function env(t: TestContext, name: string, value: string | undefined) {
  const before = process.env[name];
  if (value === undefined) delete process.env[name];
  else process.env[name] = value;
  t.after(() => {
    if (before === undefined) delete process.env[name];
    else process.env[name] = before;
  });
}

async function fixture(t: TestContext) {
  const top = await mkdtemp(join(tmpdir(), "gemini-win-"));
  const root = join(top, "dir with spaces & café");
  const other = join(top, "dir with spaces & café2");
  await mkdir(root);
  await mkdir(other);
  env(t, "GEMINI_WORKSPACE_ALLOWED_ROOTS", root);
  env(t, "GEMINI_WORKSPACE_ALLOW_SYMLINK_ESCAPE", "0");
  env(t, "GEMINI_WORKSPACE_DISABLE_UNISOLATED_TOOLS", undefined);
  const config = { bin: process.execPath, workspace: root, agyHome: join(top, "agy-home"),
    modelId: "fixture", wireProtocol: "genai" as const, holdMs: 1200, callTimeoutMs: 5000,
    maxTurnsPerSession: 10, sessionIdleTtlMs: 60000,
    exposedTools: ["read_file", "write_file", "edit_file", "run_command", "manage_task"] };
  const bridge = new AgyBridge(config, { level: "error", format: "json", requests: false, assets: false, toolCalls: false, trustProxy: false, shellCommands: false });
  await bridge.start();
  t.after(async () => { await bridge.close(); await rm(top, { recursive: true, force: true }); });
  return { root, other, bridge, config };
}
const txt = (r: { content: Array<{ type: string; text?: string }> }) => r.content.map((i) => i.text ?? "").join("");
const ps = (v: string) => "'" + v.replaceAll("'", "''") + "'";
const command = (text: string, wait = 500) => ({ CommandLine: text, WaitMsBeforeAsync: wait, toolSummary: "Synthetic Windows check" });
function alive(pid: number): boolean { try { process.kill(pid, 0); return true; } catch { return false; } }

test("NTFS write/read/edit, CRLF, rg, junction denial and skills cycle", { skip: !isWindows }, async (t) => {
  const { root, other, bridge } = await fixture(t);
  const f = join(root, "café.txt");
  const jump = join(root, "junction");
  await writeFile(join(other, "outside.txt"), "outside fixture");
  await symlink(other, jump, "junction");
  assert.equal(isPathInsideRoot(join(jump, "missing", "new.txt"), root), false);
  assert.equal(isPathInsideRoot(other, root), false);
  assert.equal(isPathInsideRoot(f, root.toUpperCase()), true);
  assert.equal((await bridge.callTool("test", "read_file", { Path: join(jump, "outside.txt") })).isError, true);
  assert.equal((await bridge.callTool("test", "write_file", { Path: join(jump, "new.txt"), Content: "blocked" })).isError, true);
  assert.equal((await bridge.callTool("test", "write_file", { Path: f, Content: "one\r\ntwo\r\n" })).isError, undefined);
  assert.match(txt(await bridge.callTool("test", "read_file", { Path: f })), /two/);
  assert.equal((await bridge.callTool("test", "edit_file", { Path: f, Target: "one", Replacement: "three" })).isError, undefined);
  assert.equal((await callFastTool("apply_edits", { cwd: root, edits: [{ path: "café.txt", hunks: [{ target: "two", replacement: "four" }] }] })).isError, undefined);
  assert.equal(await readFile(f, "utf8"), "three\r\nfour\r\n");
  assert.match(txt(await callFastTool("batch_search", { cwd: root, queries: [{ type: "text", pattern: "four" }] })), /café\.txt/);
  const bad = await callFastTool("batch_search", { cwd: root, queries: [{ type: "text", path: jump, pattern: "fixture" }] });
  assert.match(txt(bad), /outside the allowed workspace roots/);
  const skills = join(root, "skills");
  await mkdir(join(skills, "demo"), { recursive: true });
  await writeFile(join(skills, "demo", "SKILL.md"), "---\nname: windows-scope-test\n---\nDemo");
  await symlink(skills, join(skills, "cycle"), "junction");
  await symlink(join(root, "not-there"), join(skills, "broken"), "junction");
  assert.equal(discoverLocalSkills({ enabled: true, paths: [skills, join(skills, "cycle")] })
    .filter((x) => x.name === "windows-scope-test").length, 1);
});

test("PowerShell exit code, Unicode cwd, smart hold and tree kill", { skip: !isWindows }, async (t) => {
  const { root, other, bridge, config } = await fixture(t);
  config.holdMs = 4500;
  const inline = await bridge.callTool("test", "run_command",
    { ...command("Start-Sleep -Milliseconds 3000; Write-Output $PWD.Path; exit 23", 800), cwd: root });
  assert.match(txt(inline), /code 23/);
  assert.match(txt(inline), /dir with spaces & café/);
  assert.equal((await bridge.callTool("test", "run_command", { ...command("Write-Output NO"), cwd: other })).isError, true);
  config.holdMs = 1000;
  const waiting = await bridge.callTool("test", "run_command", command("Start-Sleep -Milliseconds 1300; Write-Output 'async-done'; exit 17", 501));
  const asyncId = /task id: (\S+)/.exec(txt(waiting))?.[1];
  assert.ok(asyncId, txt(waiting));
  const final = await bridge.callTool("test", "manage_task", { Action: "status", TaskId: asyncId });
  assert.match(txt(final), /code 17/);
  assert.match(txt(final), /async-done/);
  const sleeper = join(root, "sleeper.mjs");
  const pidFile = join(root, "pids.txt");
  await writeFile(sleeper, "setInterval(() => {},1000)");
  const tree = await bridge.callTool("test", "run_command", command(
    "$child = Start-Process -FilePath " + ps(process.execPath) + " -ArgumentList @([char]34 + " + ps(sleeper)
      + " + [char]34) -WindowStyle Hidden -PassThru; Set-Content -LiteralPath " + ps(pidFile)
      + " -Value @($PID,$child.Id); Wait-Process -Id $child.Id",
  ));
  const treeId = /task id: (\S+)/.exec(txt(tree))?.[1];
  assert.ok(treeId, txt(tree));
  let pids: number[] = [];
  for (let n = 0; n < 25 && pids.length !== 2; n++) {
    pids = (await readFile(pidFile, "utf8").catch(() => "")).trim().split(/\s+/).map(Number).filter(Boolean);
    if (pids.length !== 2) await delay(40);
  }
  assert.equal(pids.length, 2);
  assert.ok(pids.every(alive));
  await bridge.callTool("test", "manage_task", { Action: "kill", TaskId: treeId });
  for (let n = 0; n < 28 && pids.some(alive); n++) await delay(100);
  assert.ok(pids.every((pid) => !alive(pid)), "PowerShell and its direct child both terminated");
});

test("restricted launch refuses empty roots and blocks executable routes and hardlinks", { skip: !isWindows }, async (t) => {
  const { root, other, bridge } = await fixture(t);
  env(t, "GEMINI_WORKSPACE_DISABLE_UNISOLATED_TOOLS", "1");
  const outside = join(other, "original.txt");
  const alias = join(root, "alias.txt");
  await writeFile(outside, "private canary");
  await link(outside, alias);
  assert.equal((await bridge.callTool("test", "read_file", { Path: alias })).isError, true);
  assert.ok(!(await bridge.listTools()).some((x) => x.name === "run_command"));
  assert.equal((await bridge.callTool("test", "run_command", command("echo no"))).isError, true);
  assert.equal((await callFastTool("run_checks", { cwd: root, commands: [{ command: "echo no" }] })).isError, true);
  assert.equal((await callFastTool("apply_edits", { cwd: root, edits: [{ path: "audit.txt", create: "no" }], verify: { command: "echo no" } })).isError, true);
  env(t, "GEMINI_WORKSPACE_ALLOWED_ROOTS", "");
  assert.throws(configuredRoots, /must contain existing workspace/);
});

test("PowerShell side-door spellings, not filenames", () => {
  for (const cmd of ["agy.exe status", '& "C:\\tools\\agy.exe" run', "echo hi && agy run"])
    assert.ok(findAgyInvocation(cmd));
  assert.equal(findAgyInvocation("Get-Content C:\\Projects\\agy-fast\\package.json"), undefined);
});
