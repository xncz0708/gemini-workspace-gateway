import assert from "node:assert/strict";
import { test } from "node:test";
import {
  agyDispatchToolDefinitions,
  buildAgyDispatchInstructions,
  callAgyDispatchTool,
  isAgyDispatchTool,
} from "./agy-dispatch.js";

const text = (r: Awaited<ReturnType<typeof callAgyDispatchTool>>) =>
  r.content.map((c) => c.text).join("");

test("exposes exactly the two async tools with Gemini-safe schemas", () => {
  const defs = agyDispatchToolDefinitions();
  assert.deepEqual(defs.map((d) => d.name), ["dispatch_to_agy", "check_agy_task"]);
  for (const d of defs) assert.ok(isAgyDispatchTool(d.name));
  assert.equal(isAgyDispatchTool("run_command"), false);

  const json = JSON.stringify(defs);
  for (const banned of ["$schema", "additionalProperties", "$defs"]) {
    assert.ok(!json.includes(banned), `schema contains ${banned}`);
  }

  const dispatch = defs[0]!;
  assert.deepEqual(dispatch.inputSchema.required, ["prompt"]);
  assert.deepEqual(defs[1]!.inputSchema.required, ["job_id"]);
});

test("instructions state the real cost model and the docx boundary", () => {
  const text = buildAgyDispatchInstructions();
  assert.match(text, /different pool/i);
  assert.match(text, /\.docx/i);
  assert.match(text, /pandoc/);
  assert.match(text, /rule out|blocks it|do not try/i);
  // The retracted "web chat and agy share a pool" claim must never resurface.
  assert.ok(!/same quota|同池|shared pool/i.test(text));
});

test("rejects an empty prompt without spawning anything", async () => {
  const res = await callAgyDispatchTool("dispatch_to_agy", { prompt: "   " });
  assert.equal(res.isError, true);
  assert.match(text(res), /prompt/);
});

test("check_agy_task reports unknown job ids clearly", async () => {
  const res = await callAgyDispatchTool("check_agy_task", { job_id: "job_deadbeef" });
  assert.equal(res.isError, true);
  assert.match(text(res), /unknown job_id/);
  assert.match(text(res), /1 hour/);
});

test("unknown tool name is refused", async () => {
  const res = await callAgyDispatchTool("dispatch_everything", {});
  assert.equal(res.isError, true);
});
