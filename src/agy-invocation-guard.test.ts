import assert from "node:assert/strict";
import { test } from "node:test";
import { executeRunCommand } from "./agy-command-runner.js";
import { findAgyInvocation } from "./agy-invocation-guard.js";

const blocked = (cmd: string) => assert.ok(findAgyInvocation(cmd), `should block: ${cmd}`);
const allowed = (cmd: string) => assert.equal(findAgyInvocation(cmd), undefined, `should allow: ${cmd}`);

test("blocks direct agy invocations in every common spelling", () => {
  blocked("agy -p \"hello\"");
  blocked("agy.exe -p hello");
  blocked("/mnt/c/Users/alice/AppData/Local/agy/bin/agy.exe -p hi");
  blocked("C:\\Users\\alice\\AppData\\Local\\agy\\bin\\agy.exe -p hi");
  blocked("\"C:\\Program Files\\agy\\agy.exe\" -p hi");
  blocked("./agy usage --json");
});

test("blocks agy behind wrappers, shells and pipeline segments", () => {
  blocked("env -u https_proxy -u HTTPS_PROXY agy -p hi");
  blocked("sudo -E agy -p hi");
  blocked("nice -n 5 agy usage");
  blocked("cd /mnt/d/workspace && agy -p hi");
  blocked("echo start; agy -p hi");
  blocked("cat notes.txt | agy -p hi");
  blocked("cmd.exe /c agy.exe -p hi");
  blocked("bash -lc \"agy -p hi\"");
  blocked("powershell -Command \"& 'C:\\Tools\\agy.exe' -p hi\"");
});

test("never blocks legitimate paths that merely contain 'agy'", () => {
  // Pandoc writing into an agy-tmp directory must remain allowed.
  allowed("pandoc input.docx -t plain -o /mnt/d/temp/agy-tmp/doc.txt");
  allowed("pandoc \"D:\\docs\\draft.docx\" -t plain -o \"D:\\temp\\agy-tmp\\draft.txt\"");
  allowed("ls -la /mnt/d/temp/agy-tmp/");
  allowed("cat /mnt/d/temp/agy-tmp/probe.txt");
  allowed("cd /mnt/d/workspace/gemini-workspace-gateway && git status");
  allowed("node /mnt/d/workspace/gemini-antigravity-bridge/server.py");
  allowed("python -m pytest /mnt/d/temp/agy-tmp/tests");
  allowed("rg -n agy /mnt/d/workspace/gemini-workspace-gateway/src");
  allowed("echo agy");
  allowed("git commit -m \"dispatch agy via gateway\"");
});

test("reports the matched executable, not just a boolean", () => {
  const match = findAgyInvocation("cd /tmp && \"/mnt/c/Users/x/agy/bin/agy.exe\" usage");
  assert.ok(match);
  assert.match(match.token, /agy\.exe$/);
});

test("run_command refuses an agy command before spawning anything", async () => {
  // The guard runs before any session/step bookkeeping, so a stub context is
  // enough to prove the wiring: nothing is spawned, nothing is written.
  await assert.rejects(
    () => executeRunCommand({} as never, { CommandLine: "agy usage --json" }, 1_000),
    /Blocked by gateway policy/,
  );
});
