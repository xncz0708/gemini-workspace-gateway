/**
 * Accounting self-check for config/mcp_backends.json.
 *
 * The backend config is three lists that must always sum to the bridge's real
 * tool count: expose + deny + commented-out must equal 71. Getting this wrong
 * is silent — the gateway starts fine and simply hides tools.
 *
 * Run from the repo root (needs node_modules for jsonc-parser):
 *   node scripts/check-accounting.mjs
 */
import { existsSync, readFileSync } from "node:fs";
import { parse, printParseErrorCode } from "jsonc-parser";

const EXPECTED_TOTAL = 71;

const defaultPath = existsSync("config/mcp_backends.json")
  ? "config/mcp_backends.json"
  : "config/mcp_backends.example.json";
const path = process.argv[2] ?? defaultPath;
const text = readFileSync(path, "utf8");

const errors = [];
const config = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
if (errors.length) {
  for (const err of errors) {
    console.error(`JSONC 解析错误 @offset ${err.offset}: ${printParseErrorCode(err.error)}`);
  }
  process.exit(1);
}

const backend = config.backends?.[0];
if (!backend) {
  console.error("没有找到 backends[0]");
  process.exit(1);
}

const expose = backend.expose ?? [];
const deny = backend.deny ?? [];
const labels = Object.keys(backend.toolLabels ?? {});

// Count commented-out tool names, which are the deliberately reserved slots.
const reserved = [...text.matchAll(/^\s*\/\/\s*"([a-z][a-z0-9_]*)",?\s*$/gm)]
  .map((m) => m[1])
  .filter((name) => !expose.includes(name) && !deny.includes(name));

const overlap = expose.filter((name) => deny.includes(name));
const unlabeled = expose.filter((name) => !labels.includes(name));
const orphanLabels = labels.filter((name) => !expose.includes(name));
const duplicates = [...new Set(expose.filter((name, i) => expose.indexOf(name) !== i))];

const total = expose.length + deny.length + reserved.length;

console.log(`文件        : ${path}`);
console.log(`expose      : ${expose.length}`);
console.log(`deny        : ${deny.length}`);
console.log(`留白(注释)  : ${reserved.length}${reserved.length ? ` → ${reserved.join(", ")}` : ""}`);
console.log(`合计        : ${total} (期望 ${EXPECTED_TOTAL})`);
console.log(`toolLabels  : ${labels.length}`);

const problems = [];
if (overlap.length) problems.push(`expose 与 deny 重叠: ${overlap.join(", ")}`);
if (unlabeled.length) problems.push(`暴露但未打标: ${unlabeled.join(", ")}`);
if (orphanLabels.length) problems.push(`标签指向未暴露的工具: ${orphanLabels.join(", ")}`);
if (duplicates.length) problems.push(`expose 内重复: ${duplicates.join(", ")}`);
if (total !== EXPECTED_TOTAL) problems.push(`合计 ${total} ≠ ${EXPECTED_TOTAL}`);

if (problems.length) {
  console.error("\nFAIL");
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log("\nOK: 账目自洽");
