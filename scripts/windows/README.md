# Native Windows: local deployment

These scripts do **not** publish a Gemini Web connector. The supported service
binds to 127.0.0.1:7676, authenticates with the local owner's OAuth store and
exposes only the port's restricted tool set. An allowlisted file editor can still
change files in the work area. Choose a dedicated, disposable data/workspace
folder, not a startup script, profile, service checkout, or secrets directory.
This is not an OS sandbox and is not safe to expose through a reverse proxy.

The gateway's user-facing display name (consent page, dashboard titles,
`/healthz`, serverInfo) defaults to **Windows Gateway**. To change it, set the
plain process environment variable **GEMINI_WORKSPACE_SERVER_NAME** to a
non-empty value before starting the gateway; it is deliberately not an `.env`
key, which the profile preflight would refuse as unrecognised.

## Prepare once, as the owner

1. Build the native port with Node >=22.19 and <27 and its pinned pnpm version.
   Verify the restricted-tool tests passed for that checkout. Never point the
   launcher at an unmodified upstream build.
2. Copy **config.example.env** to **.env** beside these scripts. Replace the
   sentinel with one or more existing, ordinary local directories, separated by
   semicolons. No quotes, variable interpolation, network shares, junctions or
   credentials. No roots means no service; the template itself cannot launch.
3. Initialise the gateway's private OAuth store locally with its built CLI if
   not already initialised. Do not print or paste its password into chat or
   these files. Keep the user's private OAuth file and state outside served roots.
   In a new profile place **config.example.jsonc** at
   **%USERPROFILE%\.gemini-workspace\config.jsonc**. For an existing profile,
   back it up privately first; inspect and reconcile rather than overwrite.
   This service expects the strict-JSON subset (no comments/duplicate keys);
   the Node service consumes the same file. The service profile disables skills
   discovery, dashboard, activity records, backends and Code Mode. PORT/HOST in
   .env are checked against the real JSON host, issuer and listen-port settings.
4. Review existing reverse proxies, local tunnels and port ownership. Do not
   forward port 7676. The wrapper refuses an ambiguous or active Tailscale Serve
   configuration; it cannot inventory or contain arbitrary third-party tunnels.
   Keep private config and runtime under an owner-only trusted Windows profile.

## Operator commands (not run by installation of this source)

From the built checkout, in a non-admin owner shell:

    .\scripts\windows\install-task.ps1 -WhatIf
    .\scripts\windows\install-task.ps1
    Start-ScheduledTask -TaskPath '\' -TaskName 'GeminiWorkspaceGateway'
    .\scripts\windows\doctor.ps1

Install registers a **limited current-user interactive logon task**, never starts
it immediately. Start is optional; next logon will start it. Hidden wrapper,
ignore duplicates, three one-minute failure retries, battery/AC and no time
limit. If Windows policy disallows user registration or script execution, stop;
do not weaken policy. For foreground troubleshooting start a fresh powershell.exe
with -NoProfile -File and the launcher's full path. Do not dot-source it.
Wrapper output is reduced to start/exit, output-record counts and a fixed ready
marker. Raw stdout/stderr are deliberately not retained: they can contain
credentials or workspace content. Logs: **%USERPROFILE%\.gemini-workspace\logs**
(1 MiB plus one previous segment).

Doctor is read-only. It checks the real Node version, a memory-only SQLite
probe, built files, local-profile policy, OAuth database OS readability (not
private rows), exact task ownership, listener and identified /healthz response.
It counts installed skill-file candidates, not private instructions. Other
binary discovery is presence only. Missing services are unverified, not passes.
The local URL is http://127.0.0.1:7676/mcp. No /web/ dashboard or public URL in
this profile; the diagnostic sends no credentials and follows no redirects.

**Rollback:** run **.\scripts\windows\uninstall-task.ps1 -WhatIf**, then without
-WhatIf to remove only the current user's matching service. It disables &
stops that task; the wrapper's Windows Job closes its children when it exits.
No image-name kill, unrelated process, unrelated task, private state or config
is changed. An already absent task is a no-op. Restore an earlier privately
backed-up config yourself if you replaced one. No tunnel rollback required:
the helper creates no mapping.

**Public Gemini Web:** **setup-funnel.ps1 -StatusOnly** reads the existing Serve
configuration and only reports a coarse state; with no flags it refuses to
publish. It does not change Tailscale, read tokens or advertise a URL.
Verified isolation from the desktop, owner files, process execution and outbound
networks, an owner-approved deployment, and independent end-to-end evidence are
prerequisites for a future hosted connector. Neither OAuth nor loopback routing
alone provides them. Do not register a public address from this local build.

## Backend examples (documentation only)

The live example has an empty backends array; desktop_mcp.py, keyboard, screen
and clipboard adapters are omitted. The service pins BACKENDS_ENABLED=0 even
if a separate backend file is present. Disabled sketches for a **separate,
reviewed, isolated** deployment, not active or bundled provider integrations:

    // {"id":"ticket-reader","enabled":false,"transport":"stdio",
    //  "command":"C:\\TrustedTools\\ticket-reader.exe",
    //  "expose":["get_issue","list_issue_comments"]}
    // {"id":"deck-reader","enabled":false,"transport":"http",
    //  "url":"http://127.0.0.1:8710/mcp","expose":["list_cards"]}

Confirm real backend binary, transport names and tool schemas before use. Do not
enable arbitrary shells, desktop control, broad write scopes or credential files.

## Repeat just the operations checks

    node --test .\scripts\windows\profile.test.cjs
    pwsh -NoProfile -File .\scripts\windows\test-ops.ps1
    powershell -NoProfile -File .\scripts\windows\test-ops.ps1
    pwsh -NoProfile -File .\scripts\windows\test-job.ps1

Fixtures use synthetic config, disposable directories and no real OAuth. The
Scheduler controls are mocked: no live logon, public endpoint or machine-level
deployment is certified by these tests. test-job starts only a short-lived,
hidden synthetic child and confirms that owner exit removes it.
