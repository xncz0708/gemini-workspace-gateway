import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "v31-agy-"));
const usageCounter = join(dir, "usage-calls.txt");
const argsLog = join(dir, "agy-args.txt");
const fakeAgy = join(dir, "fake-agy");
const fakePandoc = join(dir, "fake-pandoc");

writeFileSync(
  fakeAgy,
  [
    "#!/usr/bin/env bash",
    "if [ \"$1\" = \"usage\" ]; then",
    `  echo "call" >> "${usageCounter}"`,
    "  echo '{\"command\":{\"data\":{\"groups\":[{\"name\":\"Gemini Models\",\"buckets\":[{\"remaining_fraction\":0.85}]}]}}}'",
    "  exit 0",
    "fi",
    `printf '%s\\n' \"$*\" > "${argsLog}"`,
    "sleep 0.2",
    "echo '{\"conversation_id\":\"v31-conv\",\"status\":\"SUCCESS\",\"response\":\"v31-ok\",\"usage\":{\"input_tokens\":1}}'",
  ].join("\n"),
  "utf8",
);
chmodSync(fakeAgy, 0o755);

writeFileSync(
  fakePandoc,
  [
    "#!/usr/bin/env bash",
    "IN=\"$1\"",
    "OUT=\"$5\"",
    "if [ \"${FAKE_PANDOC_FAIL:-0}\" = \"1\" ]; then",
    "  echo 'mock pandoc error' >&2",
    "  exit 2",
    "fi",
    "echo \"PLAIN_TEXT_FROM:$(basename \"$IN\")\" > \"$OUT\"",
  ].join("\n"),
  "utf8",
);
chmodSync(fakePandoc, 0o755);

process.env.GEMINI_WORKSPACE_AGY_EXE = fakeAgy;
process.env.GEMINI_WORKSPACE_AGY_PANDOC = fakePandoc;
process.env.GEMINI_WORKSPACE_AGY_TMP = dir;

const {
  _configureAgyDispatchForTests,
  agyDispatchToolDefinitions,
  callAgyDispatchTool,
} = await import("./agy-dispatch.js");

if (process.platform === "win32") {
  const agyFixture = join(dir, "fake-agy.cjs");
  const pandocFixture = join(dir, "fake-pandoc.cjs");
  writeFileSync(agyFixture, [
    'const fs = require("node:fs");',
    'if (process.argv[2] === "usage") { fs.appendFileSync(' + JSON.stringify(usageCounter) + ', "call\\n"); console.log(JSON.stringify({command:{data:{groups:[{name:"Gemini Models", buckets:[{remaining_fraction:0.85}]}]}}})); }',
    'else { fs.writeFileSync(' + JSON.stringify(argsLog) + ', process.argv.slice(2).join(" ")); setTimeout(() => console.log(JSON.stringify({conversation_id:"v31-conv",status:"SUCCESS",response:"v31-ok",usage:{input_tokens:1}})), 200); }',
  ].join("\n"));
  writeFileSync(pandocFixture, [
    'if (process.env.FAKE_PANDOC_FAIL === "1") { console.error("mock pandoc error"); process.exit(2); }',
    'require("node:fs").writeFileSync(process.argv[6], "PLAIN_TEXT_FROM:" + require("node:path").basename(process.argv[2]));',
  ].join("\n"));
  _configureAgyDispatchForTests({ spawnCli: (cmd, args, options) => spawn(process.execPath,
    [cmd === fakePandoc ? pandocFixture : agyFixture, ...args], options) });
}

const text = (r: Awaited<ReturnType<typeof callAgyDispatchTool>>) =>
  r.content.map((c) => c.text).join("");
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

after(() => {
  _configureAgyDispatchForTests({ now: undefined, resetQuota: true, resetOptions: true, spawnCli: undefined });
  rmSync(dir, { recursive: true, force: true });
});

test("schema exposes wait_s and docx_files without redundant include_steps", () => {
  const defs = agyDispatchToolDefinitions();
  const dispatchProps = defs[0]!.inputSchema.properties as Record<string, unknown>;
  const checkProps = defs[1]!.inputSchema.properties as Record<string, unknown>;
  assert.ok("docx_files" in dispatchProps);
  assert.ok("wait_s" in checkProps);
  assert.ok(!("include_steps" in checkProps));
});

test("rejects conflicting model + effort and orchestrator + effort before spawning", async () => {
  const conflict = await callAgyDispatchTool("dispatch_to_agy", {
    prompt: "test",
    model: "gemini-4-hydrogen-low",
    effort: "high",
  });
  assert.equal(conflict.isError, true);
  assert.match(text(conflict), /conflicts with effort/i);

  const orch = await callAgyDispatchTool("dispatch_to_agy", {
    prompt: "test",
    model: "gemini-pro-orchestrator",
    effort: "low",
  });
  assert.equal(orch.isError, true);
  assert.match(text(orch), /Orchestrator/i);

  const badEffort = await callAgyDispatchTool("dispatch_to_agy", {
    prompt: "test",
    effort: "turbo",
  });
  assert.equal(badEffort.isError, true);
  assert.match(text(badEffort), /invalid effort/i);
});

test("quota uses 5-min fresh cache, 5-15m stale-while-revalidate, and >15m blocking refresh", async () => {
  let fakeNow = 1_000_000;
  _configureAgyDispatchForTests({ now: () => fakeNow, resetQuota: true });
  writeFileSync(usageCounter, "", "utf8");

  const usageCalls = () => readFileSync(usageCounter, "utf8").split("\n").filter(Boolean).length;

  // Cold call: 1 usage spawn
  const r1 = await callAgyDispatchTool("dispatch_to_agy", { prompt: "p1", timeout_s: 60 });
  assert.notEqual(r1.isError, true);
  assert.equal(usageCalls(), 1);

  // Within 5 min (4 min later): cache hit, 0 extra spawns
  fakeNow += 4 * 60_000;
  const r2 = await callAgyDispatchTool("dispatch_to_agy", { prompt: "p2", timeout_s: 60 });
  assert.notEqual(r2.isError, true);
  assert.equal(usageCalls(), 1);

  // 7 min total (between 5m and 15m): returns immediately using stale cache + triggers 1 background refresh
  fakeNow += 3 * 60_000;
  const r3 = await callAgyDispatchTool("dispatch_to_agy", { prompt: "p3", timeout_s: 60 });
  assert.notEqual(r3.isError, true);
  await wait(300);
  assert.equal(usageCalls(), 2);

  // >15 min after refresh (20 min later): blocking refresh
  fakeNow += 20 * 60_000;
  const r4 = await callAgyDispatchTool("dispatch_to_agy", { prompt: "p4", timeout_s: 60 });
  assert.notEqual(r4.isError, true);
  assert.equal(usageCalls(), 3);
});

test("docx_files converts via pandoc, injects path into prompt, cleans up temp files, and validates errors", async () => {
  const docxPath = join(dir, "sample-paper.docx");
  writeFileSync(docxPath, "dummy docx bytes", "utf8");

  const ok = await callAgyDispatchTool("dispatch_to_agy", {
    prompt: "分析这篇文档",
    docx_files: [docxPath],
    timeout_s: 60,
  });
  assert.notEqual(ok.isError, true);
  const body = JSON.parse(text(ok)) as { status: string; antigravity?: { response?: string } };
  assert.equal(body.status, "done");
  assert.equal(body.antigravity?.response, "v31-ok");

  const passedArgs = readFileSync(argsLog, "utf8");
  assert.match(passedArgs, /docx-job_/);
  assert.ok(!readdirSync(dir).some((f) => f.startsWith("docx-job_")), "converted txt cleaned up after done");

  // Validation error: non-docx extension
  const txtPath = join(dir, "plain.txt");
  writeFileSync(txtPath, "hello", "utf8");
  const badExt = await callAgyDispatchTool("dispatch_to_agy", {
    prompt: "bad ext",
    docx_files: [txtPath],
  });
  assert.equal(badExt.isError, true);
  assert.match(text(badExt), /not a \.docx file/i);

  // Validation error: missing docx
  const missing = await callAgyDispatchTool("dispatch_to_agy", {
    prompt: "missing",
    docx_files: [join(dir, "missing.docx")],
  });
  assert.equal(missing.isError, true);
  assert.match(text(missing), /not found/i);

  // Pandoc failure must return error and leave no leftover docx temp files
  process.env.FAKE_PANDOC_FAIL = "1";
  const failed = await callAgyDispatchTool("dispatch_to_agy", {
    prompt: "fail pandoc",
    docx_files: [docxPath],
  });
  process.env.FAKE_PANDOC_FAIL = "0";
  assert.equal(failed.isError, true);
  assert.match(text(failed), /failed to convert/i);
  assert.ok(!readdirSync(dir).some((f) => f.startsWith("docx-job_")), "no leftover temp txt on pandoc error");
});
