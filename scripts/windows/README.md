# Native Windows: service profiles

Two launcher profiles share these scripts. `scripts/windows\.env` selects one with
`GEMINI_WORKSPACE_SERVICE_PROFILE`; an absent key means **local-restricted**.
The profile preflight (`profile.cjs`) refuses anything else, refuses cross-profile
keys, and refuses template sentinels, so a template `.env` cannot start.

- **local-restricted** — loopback only (127.0.0.1:7676), explicit workspace roots,
  shell/task tools, Code Mode, backends, skills, dashboard and activity all
  disabled, raw output discarded, and launch/install refused while any Tailscale
  Serve/Funnel configuration exists. This profile is a convenience for local
  MCP clients, not a sandbox: an allowlisted file editor can still change files
  in its work area, and it is not safe to expose through any proxy.
- **hosted** — the full upstream service (all workspace/filesystem/git/terminal
  and aggregated-MCP tools, Code Mode, skills, dashboard, activity, Python
  desktop bridge) on 127.0.0.1 with a configured listen `PORT` (7677 here),
  reachable publicly through an **existing** Tailscale Funnel that must already
  proxy `https://<node>.ts.net:443` → `http://127.0.0.1:<PORT>` and nothing
  else. The launcher and installer verify the Serve/Funnel snapshot against the
  public URL and port (read-only `tailscale serve status --json`) and refuse to
  start or install on any mismatch, unknown state, extra handler, or missing
  Funnel. Neither script ever changes Tailscale.

The gateway's user-facing names (consent page, dashboard titles, `/healthz`,
serverInfo) default to **Windows Gateway** on Windows. To change them, set the
plain process environment variable **GEMINI_WORKSPACE_SERVER_NAME** to a
non-empty value before starting the gateway; it is deliberately not an `.env`
key, which the profile preflight would refuse as unrecognised.

## What protects the hosted profile, and what does not

- Single-owner OAuth: consent requires the high-entropy owner token from
  `%USERPROFILE%\.gemini-workspace\auth.json`; refresh tokens live in SQLite
  under `state\`. Only the Windows owner can read these files (owner-only ACLs).
- The service binds to 127.0.0.1 only and trusts proxy hops from loopback
  (`trustProxy: "loopback"`); it runs non-elevated in the owner's interactive
  session (Task Scheduler "Run only when user is logged on", never a Windows
  service), so it inherits no admin rights.
- It does NOT protect against: the owner's own Gemini Web session being the
  attack surface — a consent approval hands Gemini the full unrestricted tool
  set, including shell command execution in the user session and every file the
  user can read or write. Windows user-session isolation is not a sandbox;
  anything the user can do, a tool call can do. Log entries record request
  metadata and tool names (with truncated session ids, duration and error
  flag); `tool_call` records **tool name only** — tool arguments are not
  logged, and shell command text is only ever logged if `logging.shellCommands`
  is true, which this profile pins to false. `http_request` records method,
  path, status, duration, loopback-derived client ip, host header and user
  agent; request and response bodies are not logged. Config, OAuth state and
  logs sit in the user profile; anyone with the user's Windows account or a
  Funnel-level ACL change can reach them.

## Files and storage

- `scripts/windows\.env` — profile selection, `HOST`, `PORT`, and (hosted only)
  `GEMINI_WORKSPACE_PUBLIC_BASE_URL`. Not committed (git-ignored); copies of
  the templates are kept, so an upgrade never edits it.
- `%USERPROFILE%\.gemini-workspace\` — owner-only directory:
  `auth.json` (owner token), `config.jsonc` (strict JSON service config),
  `mcp_backends.json` (optional aggregated-MCP backends),
  `state\` (SQLite OAuth/state), `logs\`, `bridge-venv\` (desktop bridge).
- Service event log: `logs\service.log` (1 MiB, then `.previous`), marker
  lines only (start, `Listening on loopback:<port>.`, exit code, failures).
- Hosted raw gateway output: `logs\service-<yyyyMMdd>.log`, the gateway's
  structured JSON lines (stdout+stderr), pruned at each start to at most
  14 files and 64 MiB total (oldest day files removed first). The restricted
  profile keeps byte-for-byte discard-only behaviour for raw output.

## Prepare once, as the owner (both profiles)

1. Build the native port with Node >=22.19 and <27 and its pinned pnpm version.
   Verify the tests passed for that checkout. Never point the launcher at an
   unmodified upstream build.
2. Restricted: copy **config.example.env** to **.env**, replace
   `[ALLOWED_WORKSPACE_ROOTS]` with existing ordinary local directories
   (semicolons; no quotes, shares, junctions or credentials — no roots means
   no service), and copy **config.example.jsonc** to
   **%USERPROFILE%\.gemini-workspace\config.jsonc**.
   Hosted: copy **config.hosted.example.env** to **.env** and set `PORT` and
   `GEMINI_WORKSPACE_PUBLIC_BASE_URL` to the Funnel values, and copy
   **config.hosted.example.jsonc** to `%USERPROFILE%\.gemini-workspace\config.jsonc`
   with the same public URL (preflight refuses a mismatch).
3. Initialise the gateway's private OAuth store locally with its built CLI if
   not already initialised. Never print or paste the owner token into chat;
   use **copy-owner-token.ps1** to put it on the clipboard for the consent page
   (it prints only the token length and refuses to run until `auth.json` is
   owner-only).
4. Review port ownership: 7676 must be free for the restricted profile; the
   hosted Funnel must already proxy to the hosted `PORT`. In a new profile,
   install-task applies owner-only ACLs to the service directory, `state`,
   `logs`, `auth.json`, `config.jsonc` and `mcp_backends.json` (idempotent,
   verified, no recursion — children inherit). For an existing profile, back up
   config privately first; inspect and reconcile rather than overwrite.

## Operator commands

From the built checkout, in a non-admin owner shell:

    .\scripts\windows\install-task.ps1 -WhatIf     # dry run; hosted preflight runs at real install only
    .\scripts\windows\install-task.ps1             # register (no start), verify tunnel/ACLs
    .\scripts\windows\install-task.ps1 -Start      # register and start immediately
    Start-ScheduledTask -TaskPath '\' -TaskName 'GeminiWorkspaceGateway'   # start
    .\scripts\windows\doctor.ps1                   # read-only status
    .\scripts\windows\setup-funnel.ps1 -StatusOnly # read-only Serve/Funnel report
    Stop-ScheduledTask -TaskPath '\' -TaskName 'GeminiWorkspaceGateway'    # stop
    .\scripts\windows\uninstall-task.ps1           # stop, disable, remove task

Install registers a **limited current-user interactive logon task** (hidden,
ignore duplicates, three one-minute failure retries, battery/AC, no time
limit) and never starts it unless `-Start`. The task's principal is matched by
SID, so `<user>`, `<MACHINE>\<user>` and the SID form are all accepted as the
same owner and any other principal is refused. If Windows policy disallows user
registration or script execution, stop; do not weaken policy. Hosted install
additionally requires a valid hosted profile, `auth.json`, and the Funnel
precondition. The wrapper starts hidden; every pre-start failure is written to
`logs\service.log` before exit.

For foreground troubleshooting start a fresh `powershell.exe -NoProfile -File`
with the launcher's full path; never dot-source it. The hosted launcher
persists the gateway's JSON lines as described above; the restricted launcher
discards them and prints only markers and counts.

Doctor is read-only and credential-free. It checks the real Node version, a
memory-only SQLite probe, built files, profile policy, OAuth database OS
readability (not private rows), exact task ownership/state/last result,
listener and identified `/healthz` response. Hosted adds: hosted-port health
(Code Mode and dashboard on), the Funnel precondition, and backend command
presence for any backend listed in `mcp_backends.json`. Restricted reports
`Funnel/HTTPS: public exposure prohibited`; hosted reports that public exposure
is expected via the existing Funnel. Missing services are unverified, not
passes. The local URL is `http://127.0.0.1:<port>/mcp`; no diagnostic sends
credentials or follows redirects.

## Redeploy after a code change, and rollback

1. `Stop-ScheduledTask` (or `uninstall-task.ps1`), rebuild the checkout, then
   `Start-ScheduledTask` — or just reinstall with
   `install-task.ps1` (re-registration keeps config, OAuth state and logs).
2. Rollback: `uninstall-task.ps1 -WhatIf`, then without `-WhatIf`. It disables
   and stops only the current user's matching task; the wrapper's Windows Job
   closes its children when it exits. No image-name kill, unrelated process,
   unrelated task, private state or config is changed; an absent task is a
   no-op. Restore an earlier privately backed-up `config.jsonc` yourself.
3. Funnel rollback: neither profile changes Tailscale, so there is nothing to
   undo there; retracting or moving the Funnel is a manual, reviewed Tailscale
   operation, after which the hosted precondition correctly refuses to start.

**Public Gemini Web (hosted):** the Funnel must already exist and match
exactly; `setup-funnel.ps1` never publishes or retracts. The restricted
profile's prohibition stands: do not register a public address from the
restricted local build.

## Backend examples (documentation only)

The live example has an empty backends array; desktop_mcp.py, keyboard, screen
and clipboard adapters are omitted. The restricted profile pins
BACKENDS_ENABLED=0 even if a separate backend file is present; hosted enables
backends via `mcp_backends.json` (doctor checks listed commands exist).
Disabled sketches for a **separate, reviewed, isolated** deployment:

    // {"id":"ticket-reader","enabled":false,"transport":"stdio",
    //  "command":"C:\\TrustedTools\\ticket-reader.exe",
    //  "expose":["get_issue","list_issue_comments"]}

Confirm real backend binary, transport names and tool schemas before use. Do
not enable desktop control, broad write scopes or credential files beyond what
the owner explicitly consents to on the Gemini side.

## Repeat just the operations checks

    node --test .\scripts\windows\profile.test.cjs
    powershell -NoProfile -File .\scripts\windows\test-ops.ps1
    pwsh -NoProfile -File .\scripts\windows\test-ops.ps1
    powershell -NoProfile -File .\scripts\windows\test-job.ps1
    pwsh -NoProfile -File .\scripts\windows\test-job.ps1

Fixtures use synthetic config, disposable directories, synthetic Serve/Funnel
snapshots and no real OAuth. The Scheduler controls are mocked: no live logon,
public endpoint or machine-level deployment is certified by these tests.
test-job starts only a short-lived, hidden synthetic child and confirms that
owner exit removes it.
