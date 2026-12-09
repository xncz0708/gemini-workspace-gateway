import assert from "node:assert/strict";
import { test } from "node:test";
import { McpBackends, maybeCompressScreenshotResult } from "./mcp-backends.js";

test("passes through screenshots <= 120 KB untouched", async () => {
  const smallPng = Buffer.alloc(64 * 1024, 0x41).toString("base64");
  const input = {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ status: "ok", width: 1920, height: 1080, image_b64: smallPng }),
      },
    ],
  };
  let called = false;
  const out = await maybeCompressScreenshotResult("take_screenshot", input, async () => {
    called = true;
    return null;
  });
  assert.equal(called, false);
  assert.equal(out.content[0]!.text, input.content[0]!.text);
});

test("compresses screenshots > 120 KB while preserving physical width/height coordinates", async () => {
  const bigPng = Buffer.alloc(300 * 1024, 0x42).toString("base64");
  const smallJpg = Buffer.alloc(60 * 1024, 0x43);
  const input = {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          status: "ok",
          width: 2560,
          height: 1440,
          screen_resolution: { width: 2560, height: 1440 },
          image_b64: bigPng,
        }),
      },
    ],
  };

  const out = await maybeCompressScreenshotResult("inspect_desktop_overview", input, async () => ({
    data: smallJpg,
    mimeType: "image/jpeg",
    width: 1280,
    height: 720,
  }));

  const parsed = JSON.parse(out.content[0]!.text) as Record<string, unknown>;
  assert.equal(parsed.width, 2560);
  assert.equal(parsed.height, 1440);
  assert.equal(parsed.image_format, "image/jpeg");
  assert.equal(parsed.compressed_width, 1280);
  assert.equal(parsed.compressed_height, 720);
  assert.equal(parsed.image_b64, smallJpg.toString("base64"));
  assert.match(String(parsed.note), /physical screen coordinates/i);
});

test("falls back to original image when compressor fails, times out, or produces larger output", async () => {
  const bigPng = Buffer.alloc(200 * 1024, 0x44).toString("base64");
  const input = {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({ status: "ok", width: 1920, height: 1080, image_b64: bigPng }),
      },
    ],
  };

  const onNull = await maybeCompressScreenshotResult("take_screenshot", input, async () => null);
  assert.equal(onNull.content[0]!.text, input.content[0]!.text);

  const onLarger = await maybeCompressScreenshotResult("take_screenshot", input, async () => ({
    data: Buffer.alloc(250 * 1024, 0x45),
    mimeType: "image/jpeg",
    width: 1280,
    height: 720,
  }));
  assert.equal(onLarger.content[0]!.text, input.content[0]!.text);

  const onThrow = await maybeCompressScreenshotResult("take_screenshot", input, async () => {
    throw new Error("boom");
  });
  assert.equal(onThrow.content[0]!.text, input.content[0]!.text);
});

test("skips re-compression when backend already returns image/jpeg", async () => {
  const bigJpg = Buffer.alloc(200 * 1024, 0x46).toString("base64");
  const input = {
    content: [
      {
        type: "text" as const,
        text: JSON.stringify({
          status: "ok",
          width: 1920,
          height: 1080,
          image_format: "image/jpeg",
          image_b64: bigJpg,
        }),
      },
    ],
  };
  let called = false;
  const out = await maybeCompressScreenshotResult("take_screenshot", input, async () => {
    called = true;
    return null;
  });
  assert.equal(called, false);
  assert.equal(out.content[0]!.text, input.content[0]!.text);
});

test("config/mcp_backends.example.json parses with 3600000ms idleRecycleMs and 14 exposed tools", () => {
  const loaded = McpBackends.loadConfig("config/mcp_backends.example.json");
  assert.equal(loaded.idleRecycleMs, 3600000);
  assert.equal(loaded.definitions.length, 1);
  assert.equal(loaded.definitions[0]!.expose?.length, 14);
});
