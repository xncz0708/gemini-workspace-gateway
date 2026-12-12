/**
 * Deterministic tests for the job registry: concurrency cap, one-job-per-
 * conversation lock, minimal running payload and prompt spilling.
 *
 * A fake `agy` executable replaces the real one so these run offline and spend
 * no quota. Env must be set before the module resolves its options, hence the
 * dynamic import at the bottom.
 */
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { chmodSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, test } from "node:test";

const dir = mkdtempSync(join(tmpdir(), "fake-agy-"));
const fake = join(dir, "fake-agy");
writeFileSync(
  fake,
  [
    "#!/usr/bin/env bash",
    // The test harness issues `usage --json` first (quota fuse); everything
    // else is print mode. Sleep is driven by an env var so each test can pick
    // how long a job should stay in the running state.
    "if [ \"$1\" = \"usage\" ]; then",
    "  echo '{\"command\":{\"data\":{\"groups\":[{\"name\":\"Gemini Models\",\"buckets\":[{\"remaining_fraction\":0.69}]}]}}}'",
    "  exit 0",
    "fi",
    "sleep \"${FAKE_AGY_SLEEP:-2}\"",
    "echo '{\"conversation_id\":\"fake-conv\",\"status\":\"SUCCESS\",\"response\":\"ok\",\"usage\":{\"input_tokens\":1}}'",
  ].join("\n"),
  "utf8",
);
chmodSync(fake, 0o755);

process.env.GEMINI_WORKSPACE_AGY_EXE = fake;
process.env.GEMINI_WORKSPACE_AGY_TMP = dir;
process.env.FAKE_AGY_SLEEP = "2";

const { callAgyDispatchTool, _configureAgyDispatchForTests } = await import("./agy-dispatch.js");
if (process.platform === "win32") {
  const fixture = join(dir, "fake-agy.cjs");
  writeFileSync(fixture, [
    'if (process.argv[2] === "usage") { console.log(JSON.stringify({command:{data:{groups:[{name:"Gemini Models", buckets:[{remaining_fraction:0.69}]}]}}})); }',
    'else setTimeout(() => console.log(JSON.stringify({conversation_id:"fake-conv",status:"SUCCESS",response:"ok",usage:{input_tokens:1}})), Number(process.env.FAKE_AGY_SLEEP || "2") * 1000);',
  ].join("\n"));
  _configureAgyDispatchForTests({ spawnCli: (_cmd, args, options) => spawn(process.execPath, [fixture, ...args], options) });
}

type ToolResult = Awaited<ReturnType<typeof callAgyDispatchTool>>;
interface Body {
  job_id: string;
  status: string;
  elapsed_s: number;
  prompt_spilled_to_file?: boolean;
  antigravity?: { response?: string };
}

const text = (r: ToolResult): string => r.content.map((c) => c.text).join("");
const body = (r: ToolResult): Body => JSON.parse(text(r)) as Body;
const wait = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

after(() => {
  _configureAgyDispatchForTests({ spawnCli: undefined });
  rmSync(dir, { recursive: true, force: true });
});

test("running jobs answer with job_id, status and elapsed_s only", async () => {
  process.env.FAKE_AGY_SLEEP = "2";
  const res = await callAgyDispatchTool("dispatch_to_agy", { prompt: "hello", timeout_s: 60 });
  const started = body(res);
  assert.equal(started.status, "running");

  const running = body(await callAgyDispatchTool("check_agy_task", { job_id: started.job_id, wait_s: 0 }));
  assert.deepEqual(Object.keys(running).sort(), ["elapsed_s", "job_id", "status"]);
  assert.equal(running.status, "running");

  const done = body(await callAgyDispatchTool("check_agy_task", { job_id: started.job_id, wait_s: 10 }));
  assert.equal(done.status, "done");
  assert.equal(done.antigravity?.response, "ok");
});

test("check_agy_task respects short wait_s and still returns running when exceeded", async () => {
  process.env.FAKE_AGY_SLEEP = "3";
  const res = await callAgyDispatchTool("dispatch_to_agy", { prompt: "slow", timeout_s: 60 });
  const started = body(res);
  assert.equal(started.status, "running");

  const stillRunning = body(await callAgyDispatchTool("check_agy_task", { job_id: started.job_id, wait_s: 0.4 }));
  assert.equal(stillRunning.status, "running");

  const done = body(await callAgyDispatchTool("check_agy_task", { job_id: started.job_id, wait_s: 10 }));
  assert.equal(done.status, "done");
  assert.equal(done.antigravity?.response, "ok");
});

test("concurrency cap and per-conversation lock both refuse cleanly", async () => {
  process.env.FAKE_AGY_SLEEP = "6";
  const first = await callAgyDispatchTool("dispatch_to_agy", {
    prompt: "a",
    conversation_id: "conv-lock",
    timeout_s: 60,
  });
  assert.equal(body(first).status, "running");

  const sameConversation = await callAgyDispatchTool("dispatch_to_agy", {
    prompt: "b",
    conversation_id: "conv-lock",
    timeout_s: 60,
  });
  assert.equal(sameConversation.isError, true);
  assert.match(text(sameConversation), /already has a running job/);

  const second = await callAgyDispatchTool("dispatch_to_agy", { prompt: "c", timeout_s: 60 });
  assert.equal(body(second).status, "running");

  const third = await callAgyDispatchTool("dispatch_to_agy", { prompt: "d", timeout_s: 60 });
  assert.equal(third.isError, true);
  assert.match(text(third), /already running \(limit 2\)/);

  await wait(7_000);
  for (const res of [first, second]) {
    const polled = body(await callAgyDispatchTool("check_agy_task", { job_id: body(res).job_id }));
    assert.equal(polled.status, "done");
  }
});

test("an oversized prompt is spilled to a temp file and cleaned up afterwards", async () => {
  process.env.FAKE_AGY_SLEEP = "2";
  const prompt = "任务".repeat(4_000); // 8000 chars, above the 6000 threshold
  const res = await callAgyDispatchTool("dispatch_to_agy", { prompt, timeout_s: 60 });
  assert.equal(body(res).prompt_spilled_to_file, true);
  assert.ok(readdirSync(dir).some((f) => f.startsWith("prompt-")), "spill file exists while running");

  await wait(2_500);
  const polled = body(await callAgyDispatchTool("check_agy_task", { job_id: body(res).job_id }));
  assert.equal(polled.status, "done");
  assert.ok(!readdirSync(dir).some((f) => f.startsWith("prompt-")), "spill file removed after the turn");
});
