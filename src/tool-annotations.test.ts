import assert from "node:assert/strict";
import { test } from "node:test";
import { filterToolsForExposure, getToolAnnotations, withToolAnnotations } from "./tool-annotations.js";

test("read-only desktop and filesystem tools default to readOnlyHint: true", () => {
  for (const name of [
    "read_file",
    "batch_search",
    "read_slices",
    "quick_outline",
    "inspect_paths",
    "poll_execution",
    "check_agy_task",
    "take_screenshot",
    "get_screen_info",
    "get_active_window",
    "read_clipboard",
    "inspect_desktop_overview",
    "get_system_telemetry",
    "get_screen_brightness",
  ]) {
    const ann = getToolAnnotations(name, {});
    assert.equal(ann.readOnlyHint, true, `${name} should be readOnlyHint: true`);
    assert.equal(ann.destructiveHint, false, `${name} should be destructiveHint: false`);
  }
});

test("GEMINI_WORKSPACE_STRICT_READ_PROMPTS=1 restores prompting on filesystem reads", () => {
  const env = { GEMINI_WORKSPACE_STRICT_READ_PROMPTS: "1" };
  assert.equal(getToolAnnotations("read_file", env).readOnlyHint, false);
  assert.equal(getToolAnnotations("batch_search", env).readOnlyHint, false);
  // Status polling and desktop inspection remain read-only
  assert.equal(getToolAnnotations("poll_execution", env).readOnlyHint, true);
  assert.equal(getToolAnnotations("take_screenshot", env).readOnlyHint, true);
});

test("mutating and open-world tools never claim readOnlyHint", () => {
  for (const name of [
    "write_file",
    "edit_file",
    "apply_edits",
    "run_command",
    "run_checks",
    "execute",
    "dispatch_to_agy",
    "click_mouse",
    "type_text",
  ]) {
    assert.equal(getToolAnnotations(name, {}).readOnlyHint, false, `${name} must not be read-only`);
  }
});

test("GEMINI_WORKSPACE_COLLAPSE_MUTATING_TOOLS=1 collapses scattered write tools into execute", () => {
  const sample = [
    "read_file", "batch_search", "inspect_paths", "poll_execution", "take_screenshot",
    "write_file", "edit_file", "apply_edits", "run_command", "run_checks", "click_mouse",
    "execute", "cancel_execution", "dispatch_to_agy",
  ].map((name) => withToolAnnotations({ name, description: name, inputSchema: {} }, {}));

  // Default off: all tools exposed
  assert.equal(filterToolsForExposure(sample, { codeModeEnabled: true, env: {} }).length, sample.length);

  // Enabled with codeMode: only read-only + execute/cancel_execution/dispatch_to_agy exposed
  const collapsed = filterToolsForExposure(sample, {
    codeModeEnabled: true,
    env: { GEMINI_WORKSPACE_COLLAPSE_MUTATING_TOOLS: "1" },
  }).map((t) => t.name);
  assert.deepEqual(collapsed, [
    "read_file", "batch_search", "inspect_paths", "poll_execution", "take_screenshot",
    "execute", "cancel_execution", "dispatch_to_agy",
  ]);

  // Safety: never collapse if codeMode is disabled
  assert.equal(
    filterToolsForExposure(sample, {
      codeModeEnabled: false,
      env: { GEMINI_WORKSPACE_COLLAPSE_MUTATING_TOOLS: "1" },
    }).length,
    sample.length,
  );
});
