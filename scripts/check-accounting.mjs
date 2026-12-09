/**
 * Generic consistency self-check for config/mcp_backends.json (multi-backend).
 *
 * Verifies:
 *   - valid JSONC syntax
 *   - no duplicate backend ids
 *   - no overlap between expose and deny within any backend
 *   - no duplicate tool names within expose or across enabled backends
 *   - every exposed tool has a toolLabels entry (and no orphan labels)
 *   - optional stdio command existence check when --check-paths is passed
 *
 * Usage:
 *   node scripts/check-accounting.mjs [path/to/mcp_backends.json] [--check-paths]
 */
import { existsSync, readFileSync } from "node:fs";
import { parse, printParseErrorCode } from "jsonc-parser";

const args = process.argv.slice(2);
const checkPaths = args.includes("--check-paths");
const positional = args.filter((a) => !a.startsWith("--"));

const defaultPath = existsSync("config/mcp_backends.json")
  ? "config/mcp_backends.json"
  : "config/mcp_backends.example.json";
const path = positional[0] ?? defaultPath;
const text = readFileSync(path, "utf8");

const errors = [];
const config = parse(text, errors, { allowTrailingComma: true, disallowComments: false });
if (errors.length) {
  for (const err of errors) {
    console.error(`JSONC 解析错误 @offset ${err.offset}: ${printParseErrorCode(err.error)}`);
  }
  process.exit(1);
}

const backends = Array.isArray(config?.backends) ? config.backends : [];
if (!backends.length) {
  console.error("没有找到任何 backend 配置");
  process.exit(1);
}

const problems = [];
const seenBackendIds = new Set();
const globalExposedOwner = new Map();
let totalEnabled = 0;
let totalExposed = 0;

console.log(`文件          : ${path}`);
console.log(`后端总数      : ${backends.length}`);

for (const backend of backends) {
  const id = String(backend.id ?? "(unnamed)");
  const enabled = backend.enabled !== false;
  if (seenBackendIds.has(id)) {
    problems.push(`重复 backend id: ${id}`);
  }
  seenBackendIds.add(id);

  const expose = Array.isArray(backend.expose) ? backend.expose : [];
  const deny = Array.isArray(backend.deny) ? backend.deny : [];
  const labels = Object.keys(backend.toolLabels ?? {});

  const overlap = expose.filter((name) => deny.includes(name));
  const unlabeled = expose.filter((name) => !labels.includes(name));
  const orphanLabels = labels.filter((name) => !expose.includes(name));
  const duplicates = [...new Set(expose.filter((name, i) => expose.indexOf(name) !== i))];

  if (overlap.length) problems.push(`[${id}] expose 与 deny 重叠: ${overlap.join(", ")}`);
  if (unlabeled.length) problems.push(`[${id}] 暴露但未打标: ${unlabeled.join(", ")}`);
  if (orphanLabels.length) problems.push(`[${id}] 标签指向未暴露的工具: ${orphanLabels.join(", ")}`);
  if (duplicates.length) problems.push(`[${id}] expose 内重复: ${duplicates.join(", ")}`);

  if (enabled) {
    totalEnabled += 1;
    totalExposed += expose.length;
    for (const name of expose) {
      const prev = globalExposedOwner.get(name);
      if (prev && prev !== id) {
        problems.push(`跨后端工具名冲突 "${name}": ${prev} vs ${id}`);
      } else {
        globalExposedOwner.set(name, id);
      }
    }
    if (checkPaths && backend.transport === "stdio" && typeof backend.command === "string") {
      if (backend.command.startsWith("/") && !existsSync(backend.command)) {
        problems.push(`[${id}] stdio command 不存在: ${backend.command}`);
      }
    }
  }

  console.log(
    `  - ${id} (${enabled ? "enabled" : "disabled"}, ${backend.transport}): `
      + `expose=${expose.length}, deny=${deny.length}, toolLabels=${labels.length}`,
  );
}

console.log(`已启用后端    : ${totalEnabled}，对外暴露工具合计: ${totalExposed}`);

if (problems.length) {
  console.error("\nFAIL");
  for (const p of problems) console.error(`  - ${p}`);
  process.exit(1);
}

console.log("\nOK: 后端白名单与标签配置自洽");
