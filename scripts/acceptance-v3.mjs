/**
 * v3 acceptance run — drives the gateway over its stdio entrypoint, exactly the
 * way a local MCP client would, and prints one JSON verdict per check.
 *
 * Run from the repo or runtime dir so node resolves node_modules:
 *   node scripts/acceptance-v3.mjs
 *
 * Optional env overrides:
 *   GEMINI_WORKSPACE_STDIO_BIN=/path/to/bin/mcp-stdio.js
 *   GEMINI_WORKSPACE_AGY_TMP=/mnt/d/temp/agy-tmp
 */
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";

const __dirname = dirname(fileURLToPath(import.meta.url));
const repoRoot = resolve(__dirname, "..");
const stdioBin = process.env.GEMINI_WORKSPACE_STDIO_BIN || join(repoRoot, "bin/mcp-stdio.js");
const agyTmpDir = process.env.GEMINI_WORKSPACE_AGY_TMP || join(tmpdir(), "gemini-workspace-agy-tmp");

const OLD_TOOLS = [
  "run_agent_task",
  "send_spark_to_antigravity_task",
  "inject_message",
  "list_antigravity_conversations",
  "get_antigravity_agent_report",
  "get_agent_status",
  "terminate_task",
];

const results = [];
const record = (name, ok, detail) => {
  results.push({ name, ok, detail });
  console.error(`${ok ? "PASS" : "FAIL"}  ${name}${detail ? ` — ${detail}` : ""}`);
};

const textOf = (res) => (res?.content ?? []).map((c) => (c.type === "text" ? c.text : `[${c.type}]`)).join("\n");

const transport = new StdioClientTransport({
  command: "node",
  args: [stdioBin],
  env: { ...process.env },
  stderr: "inherit",
});

const client = new Client({ name: "v3-acceptance", version: "1.0.0" }, { capabilities: {} });
await client.connect(transport);

try {
  // ── 1. tool inventory ─────────────────────────────────────────────────────
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name);
  const stillThere = OLD_TOOLS.filter((n) => names.includes(n));
  record("7 个旧反重力工具已消失", stillThere.length === 0, stillThere.length ? `仍在: ${stillThere.join(",")}` : "");
  record(
    "dispatch_to_agy / check_agy_task 已注册",
    names.includes("dispatch_to_agy") && names.includes("check_agy_task"),
    `共 ${names.length} 个工具`,
  );
  const bridgeCount = names.filter((n) => ![
    "read_file", "write_file", "edit_file", "run_command", "manage_task",
    "batch_search", "apply_edits", "read_slices", "quick_outline", "run_checks",
    "execute", "poll_execution", "cancel_execution",
    "dispatch_to_agy", "check_agy_task",
  ].includes(n)).length;
  record("腿 B 暴露数 = 14", bridgeCount === 14, `实际 ${bridgeCount}`);

  // ── 2. side door: must block agy, must allow agy-tmp ─────────────────────
  const blocked = await client.callTool({
    name: "run_command",
    arguments: { CommandLine: "agy usage --json", toolSummary: "Probe agy", WaitMsBeforeAsync: 500 },
  });
  record(
    "侧门拦截 agy（run_command）",
    Boolean(blocked.isError) && /Blocked by gateway policy/.test(textOf(blocked)),
    textOf(blocked).split("\n")[0],
  );

  const blockedExe = await client.callTool({
    name: "run_command",
    arguments: {
      CommandLine: "/mnt/c/Users/alice/AppData/Local/agy/bin/agy.exe usage --json",
      toolSummary: "Probe agy exe",
      WaitMsBeforeAsync: 500,
    },
  });
  record("侧门拦截绝对路径 agy.exe", Boolean(blockedExe.isError), textOf(blockedExe).split("\n")[0]);

  const allowed = await client.callTool({
    name: "run_command",
    arguments: {
      CommandLine: `mkdir -p "${agyTmpDir}" && pandoc --version | head -1 > "${agyTmpDir}/pandoc-ok.txt" && cat "${agyTmpDir}/pandoc-ok.txt"`,
      toolSummary: "Pandoc into agy-tmp",
      WaitMsBeforeAsync: 8000,
    },
  });
  const allowedText = textOf(allowed);
  record(
    "放行 pandoc → agy-tmp 写入",
    !allowed.isError && /pandoc/i.test(allowedText),
    allowedText.slice(0, 120).replace(/\n/g, " "),
  );

  // ── 3. dispatch + poll, end to end ───────────────────────────────────────
  const dispatched = await client.callTool({
    name: "dispatch_to_agy",
    arguments: {
      prompt: "只回复四个字：收到任务。不要调用任何工具，不要解释。",
      model: "gemini-4-hydrogen-low",
      timeout_s: 180,
    },
  });
  const dispatchText = textOf(dispatched);
  let dispatchPayload = null;
  try {
    dispatchPayload = JSON.parse(dispatchText);
  } catch {
    /* keep null */
  }
  record(
    "dispatch_to_agy 立即返回 job_id",
    !dispatched.isError && Boolean(dispatchPayload?.job_id),
    dispatched.isError ? dispatchText.slice(0, 300) : `job=${dispatchPayload?.job_id} status=${dispatchPayload?.status}`,
  );

  let final = null;
  if (dispatchPayload?.job_id) {
    const jobId = dispatchPayload.job_id;
    // v3.1: single long-poll call (wait_s=25) should return done without manual sleep.
    const poll = await client.callTool({ name: "check_agy_task", arguments: { job_id: jobId, wait_s: 25 } });
    const pollText = textOf(poll);
    try {
      final = JSON.parse(pollText);
    } catch {
      final = { status: "unparsable", raw: pollText.slice(0, 300) };
    }
    const deadline = Date.now() + 180_000;
    while (final?.status === "running" && Date.now() < deadline) {
      console.error(`  … running ${final.elapsed_s}s`);
      const nextPoll = await client.callTool({ name: "check_agy_task", arguments: { job_id: jobId, wait_s: 25 } });
      try {
        final = JSON.parse(textOf(nextPoll));
      } catch {
        final = { status: "unparsable", raw: textOf(nextPoll).slice(0, 300) };
        break;
      }
    }
    record(
      "check_agy_task 长轮询端到端跑通",
      final?.status === "done" && Boolean(final?.antigravity?.response),
      final ? `status=${final.status} exit=${final.exit_code} elapsed=${final.elapsed_s}s resp=${JSON.stringify((final.antigravity?.response ?? "").slice(0, 40))}` : "超时未完成",
    );
  }

  const failed = results.filter((r) => !r.ok);
  console.log(JSON.stringify({ ok: failed.length === 0, total: results.length, failed: failed.length, results }, null, 2));
  process.exitCode = failed.length === 0 ? 0 : 1;
} finally {
  await client.close().catch(() => {});
}
