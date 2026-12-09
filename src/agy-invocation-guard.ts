/**
 * Side-door guard for leg A `run_command`.
 *
 * Leg A (this gateway) can run arbitrary shell commands. Leg B delegation to
 * the official Antigravity CLI must go through `dispatch_to_agy`, because that
 * path is the only one that:
 *   - strips the six proxy variables (otherwise the user's TUN direct route is
 *     hijacked and agy fails with `loadCodeAssist` EOF in ~0.06s),
 *   - enforces a timeout (agy's `--print-timeout` defaults to 0 = wait forever),
 *   - enforces the 8000-character prompt ceiling and the 300s/900s job budget,
 *   - keeps `--dangerously-skip-permissions` off so agy stays read-only.
 *
 * Detection must be *precise*: we only block a command whose executable is
 * literally `agy` (or a Windows launcher for it). A naive substring match on
 * "agy" would break legitimate work such as writing pandoc output to
 * `D:\temp\agy-tmp\`, or touching `gemini-antigravity-bridge`.
 */

/** Executable names (without directory) that mean "run the agy CLI". */
const AGY_EXECUTABLES = new Set([
  "agy",
  "agy.exe",
  "agy.cmd",
  "agy.bat",
  "agy.ps1",
]);

/** Commands that only wrap another command and must be skipped. */
const WRAPPERS = new Set(["sudo", "doas", "env", "command", "exec", "nohup", "time", "nice", "start"]);

/** Shells whose `-c` payload must be inspected recursively. */
const SHELLS = new Set(["sh", "bash", "zsh", "dash", "cmd", "cmd.exe", "powershell", "powershell.exe", "pwsh", "pwsh.exe"]);

/** Flags that introduce a command payload for the shell above. */
const SHELL_PAYLOAD_FLAGS = new Set(["-c", "-lc", "-ic", "-cl", "/c", "/C", "-command", "-Command", "--command"]);

const MAX_RECURSION = 3;

export interface AgyInvocationMatch {
  /** The executable token as written, e.g. `C:\...\bin\agy.exe`. */
  token: string;
  /** The segment that matched, for error messages. */
  segment: string;
}

/**
 * Split a command line into pipeline/list segments, honouring quotes.
 * Splits on `;`, `&&`, `||`, `|` and newlines. Redirections (`>`, `>>`, `<`)
 * are kept inside the segment on purpose: they are never the executable.
 */
function splitSegments(input: string): string[] {
  const segments: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;

  for (let i = 0; i < input.length; i += 1) {
    const ch = input[i] ?? "";

    if (quote) {
      current += ch;
      if (ch === quote) quote = null;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      current += ch;
      continue;
    }

    if (ch === "\\" && input[i + 1] === '"') {
      current += '"';
      i += 1;
      continue;
    }

    if (ch === "\n" || ch === ";") {
      segments.push(current);
      current = "";
      continue;
    }

    if ((ch === "&" && input[i + 1] === "&") || (ch === "|" && input[i + 1] === "|")) {
      segments.push(current);
      current = "";
      i += 1;
      continue;
    }

    // A single `|` separates pipelines; a single `&` separates background
    // jobs in bash and is also PowerShell's call operator.
    if (ch === "|" || ch === "&") {
      segments.push(current);
      current = "";
      continue;
    }

    current += ch;
  }

  segments.push(current);
  return segments.map((s) => s.trim()).filter(Boolean);
}

/** Whitespace tokenizer that strips quotes and keeps Windows backslashes. */
function splitTokens(segment: string): string[] {
  const tokens: string[] = [];
  let current = "";
  let quote: '"' | "'" | null = null;
  let started = false;

  for (let i = 0; i < segment.length; i += 1) {
    const ch = segment[i] ?? "";

    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        current += ch;
      }
      started = true;
      continue;
    }

    if (ch === '"' || ch === "'") {
      quote = ch;
      started = true;
      continue;
    }

    if (/\s/.test(ch)) {
      if (started) {
        tokens.push(current);
        current = "";
        started = false;
      }
      continue;
    }

    current += ch;
    started = true;
  }

  if (started) tokens.push(current);
  return tokens;
}

/** `C:\x\agy.exe` / `/c/x/agy` / `agy` → lowercase basename without quotes. */
function executableBasename(token: string): string {
  const cleaned = token.replace(/^["']|["']$/g, "").replace(/[\\/]+$/, "");
  const parts = cleaned.split(/[\\/]/);
  return (parts[parts.length - 1] ?? cleaned).toLowerCase();
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

/** Return the executable token of a segment, skipping wrappers and assignments. */
function firstCommandToken(segment: string): string | undefined {
  const tokens = splitTokens(segment);
  let i = 0;

  while (i < tokens.length && isEnvAssignment(tokens[i] ?? "")) i += 1;

  while (i < tokens.length) {
    const token = tokens[i] ?? "";
    if (token === "") {
      i += 1;
      continue;
    }
    if (!WRAPPERS.has(executableBasename(token))) return token;

    i += 1;
    // Skip wrapper flags, and the value of flags that take one.
    while (i < tokens.length && (tokens[i] ?? "").startsWith("-")) {
      const flag = tokens[i] ?? "";
      i += 1;
      if (["-u", "--unset", "-n", "--adjustment", "-s", "--signal"].includes(flag) && i < tokens.length) {
        i += 1;
      }
    }
    while (i < tokens.length && isEnvAssignment(tokens[i] ?? "")) i += 1;
  }

  return undefined;
}

function matchSegment(segment: string, depth: number): AgyInvocationMatch | undefined {
  const token = firstCommandToken(segment);
  if (!token) return undefined;

  if (AGY_EXECUTABLES.has(executableBasename(token))) {
    return { token, segment };
  }

  // `cmd /c agy ...`, `bash -lc "agy ..."`: inspect the payload.
  if (depth < MAX_RECURSION && SHELLS.has(executableBasename(token))) {
    const tokens = splitTokens(segment);
    const flagIndex = tokens.findIndex((t) => SHELL_PAYLOAD_FLAGS.has(t));
    if (flagIndex >= 0) {
      const payload = tokens.slice(flagIndex + 1).join(" ");
      return findAgyInvocationAt(payload, depth + 1);
    }
  }

  return undefined;
}

function findAgyInvocationAt(commandLine: string, depth: number): AgyInvocationMatch | undefined {
  for (const segment of splitSegments(commandLine)) {
    const match = matchSegment(segment, depth);
    if (match) return match;
  }
  return undefined;
}

/**
 * Returns the matching invocation when `commandLine` would execute the agy CLI,
 * otherwise undefined. Safe for `pandoc -o /mnt/d/temp/agy-tmp/x.txt`.
 */
export function findAgyInvocation(commandLine: string): AgyInvocationMatch | undefined {
  return findAgyInvocationAt(commandLine, 0);
}

export const AGY_SIDE_DOOR_MESSAGE =
  "Blocked by gateway policy: run_command must not execute the agy CLI. "
  + "Use dispatch_to_agy (async job) instead — it clears proxy variables, enforces timeouts "
  + "and keeps agy read-only. This block does not affect paths such as .../agy-tmp/.";
