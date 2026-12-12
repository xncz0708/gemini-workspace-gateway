'use strict';
// Read only non-secret policy inputs. Do not load .env as shell or JS, or open auth.json.
const fs = require('node:fs'), p = require('node:path'), os = require('node:os');
function stop(message) { throw new Error(message); }
// Profile selected by GEMINI_WORKSPACE_SERVICE_PROFILE in .env; absent means local-restricted.
const restrictedFixed = {
  HOST:'127.0.0.1', PORT:'7676',
  GEMINI_WORKSPACE_REQUIRE_ALLOWED_ROOTS:'1', GEMINI_WORKSPACE_DISABLE_UNISOLATED_TOOLS:'1',
  GEMINI_WORKSPACE_ALLOW_SYMLINK_ESCAPE:'0', GEMINI_WORKSPACE_BACKENDS_ENABLED:'0',
  GEMINI_WORKSPACE_CODE_MODE:'0', GEMINI_WORKSPACE_WINDOWS_SHELL:'pwsh',
  GEMINI_WORKSPACE_COLLAPSE_MUTATING_TOOLS:'1', GEMINI_WORKSPACE_CODE_MODE_MAX_CALLS:'256',
};
const hostedFixed = {
  HOST:'127.0.0.1',
  GEMINI_WORKSPACE_DISABLE_UNISOLATED_TOOLS:'0', GEMINI_WORKSPACE_ALLOW_SYMLINK_ESCAPE:'0',
  GEMINI_WORKSPACE_BACKENDS_ENABLED:'1', GEMINI_WORKSPACE_CODE_MODE:'1',
  GEMINI_WORKSPACE_WINDOWS_SHELL:'pwsh', GEMINI_WORKSPACE_COLLAPSE_MUTATING_TOOLS:'0',
};
const profileKey='GEMINI_WORKSPACE_SERVICE_PROFILE';
const hostedOnlyKeys=['GEMINI_WORKSPACE_PUBLIC_BASE_URL'];
const restrictedOnlyKeys=['GEMINI_WORKSPACE_ALLOWED_ROOTS','GEMINI_WORKSPACE_REQUIRE_ALLOWED_ROOTS','GEMINI_WORKSPACE_CODE_MODE_MAX_CALLS'];
const oauthDefaultRedirectHosts=['gemini.google.com','oauth-redirect.googleusercontent.com','oauth-redirect-sandbox.googleusercontent.com','oauth-redirect-test.googleusercontent.com','chatgpt.com','localhost','127.0.0.1'];
function readEnv(text) {
  const known=new Set([...Object.keys(restrictedFixed),...Object.keys(hostedFixed),'PORT',profileKey,...restrictedOnlyKeys,...hostedOnlyKeys]);
  const raw=Object.create(null);
  for (const ln of text.replace(/^\uFEFF/,'').split(/\r?\n/)) {
    const s=ln.trim(); if (!s || s.startsWith('#')) continue;
    const m=/^([A-Z_][A-Z0-9_]*)=([^\r\n]*)$/.exec(s);
    if (!m || Object.hasOwn(raw,m[1]) || !known.has(m[1]))
      stop('Unrecognised, secret, duplicate or malformed .env setting; use a profile example.');
    raw[m[1]]=m[2].trim();
  }
  const name=raw[profileKey]===undefined?'local-restricted':raw[profileKey];
  if (name!=='local-restricted' && name!=='hosted') stop(profileKey+' must be local-restricted or hosted.');
  const out=Object.create(null);
  if (name==='hosted') {
    for (const k of restrictedOnlyKeys) if (raw[k]!==undefined) stop('Setting not permitted in the hosted profile: '+k);
    for (const [k,v] of Object.entries(raw)) if (/^\[[A-Z_][A-Z0-9_]*\]$/.test(v)) stop('Template sentinel remains in .env: replace the bracketed placeholder for '+k+'.');
    for (const [k,v] of Object.entries(hostedFixed)) { if (raw[k]!==undefined && raw[k]!==v) stop('Missing or unsafe .env setting: '+k); out[k]=v; }
    const port=raw.PORT;
    if (!/^[0-9]{1,5}$/.test(port||'') || +port<1 || +port>65535) stop('Set a numeric hosted listen port (1-65535) in PORT.');
    out.PORT=port;
    const url=raw.GEMINI_WORKSPACE_PUBLIC_BASE_URL;
    if (!/^https:\/\/[A-Za-z0-9](?:[A-Za-z0-9.-]*[A-Za-z0-9])?$/.test(url||''))
      stop('GEMINI_WORKSPACE_PUBLIC_BASE_URL must be the public https Funnel host with no path, port or trailing slash.');
    out.GEMINI_WORKSPACE_PUBLIC_BASE_URL=url;
  } else {
    if (raw.GEMINI_WORKSPACE_PUBLIC_BASE_URL!==undefined) stop('Setting not permitted in the local-restricted profile: GEMINI_WORKSPACE_PUBLIC_BASE_URL.');
    for (const [k,v] of Object.entries(restrictedFixed)) { if (raw[k]!==undefined && raw[k]!==v) stop('Missing or unsafe .env setting: '+k); out[k]=v; }
    if (!raw.GEMINI_WORKSPACE_ALLOWED_ROOTS || raw.GEMINI_WORKSPACE_ALLOWED_ROOTS.includes('[ALLOWED_WORKSPACE_ROOTS]'))
      stop('Set an explicit, existing project directory in GEMINI_WORKSPACE_ALLOWED_ROOTS.');
    for (const [k,v] of Object.entries(raw)) if (/^\[[A-Z_][A-Z0-9_]*\]$/.test(v)) stop('Template sentinel remains in .env: replace the bracketed placeholder for '+k+'.');
    out.GEMINI_WORKSPACE_ALLOWED_ROOTS=raw.GEMINI_WORKSPACE_ALLOWED_ROOTS;
  }
  if (raw[profileKey]!==undefined) out[profileKey]=raw[profileKey];
  return out;
}
function assertTunnel(raw, publicBaseUrl, port) {
  let snap; try { snap=JSON.parse(String(raw).replace(/^\uFEFF/,'')); } catch { stop('Tailscale serve status is not valid JSON; hosted launch refused.'); }
  if (!snap || typeof snap!=='object') stop('Tailscale serve status is unknown or empty; hosted launch refused.');
  const host=(()=>{ try { return new URL(publicBaseUrl).hostname.toLowerCase(); } catch { stop('Invalid hosted public base URL.'); } })();
  const key=host+':443';
  const tcpKeys=snap.TCP?Object.keys(snap.TCP):[];
  if (tcpKeys.length!==1 || tcpKeys[0]!=='443' || snap.TCP['443'].HTTPS!==true) stop('Tailscale must serve exactly HTTPS on port 443; hosted launch refused.');
  const webKeys=snap.Web?Object.keys(snap.Web):[];
  if (webKeys.length!==1 || webKeys[0].toLowerCase()!==key) stop('No single serve handler for '+key+'; hosted launch refused.');
  const handler=snap.Web[webKeys[0]];
  const proxy=handler && handler.Handlers && handler.Handlers['/'] && handler.Handlers['/'].Proxy;
  if (typeof proxy!=='string' || proxy!=='http://127.0.0.1:'+port) stop('Serve handler for '+key+' does not proxy to http://127.0.0.1:'+port+'; hosted launch refused.');
  const funnelKeys=snap.AllowFunnel?Object.keys(snap.AllowFunnel):[];
  if (funnelKeys.length!==1 || funnelKeys[0].toLowerCase()!==key || snap.AllowFunnel[funnelKeys[0]]!==true)
    stop('Funnel is not enabled exactly for '+key+'; hosted launch refused.');
}
function contained(a,b) {
  const rel=p.relative(b,a); return rel==='' || (rel!=='..' && !rel.startsWith('..'+p.sep) && !p.isAbsolute(rel));
}
function profile(envPath, configDir, repo) {
 const [major,minor]=process.versions.node.split('.').map(Number);
 if (process.platform!=='win32' || major<22 || major>=27 || (major===22 && minor<19)) stop('Requires native Windows and a supported Node version (>=22.19 <27).');
 const env=readEnv(fs.readFileSync(envPath,'utf8'));
 const hosted=env[profileKey]==='hosted';
 const canonical=s=>fs.realpathSync.native(s);
 const home=canonical(os.homedir()), rootRepo=canonical(repo), privateDir=canonical(configDir);
 const sensitive=[rootRepo,privateDir,...Object.values({sys:process.env.SystemRoot,pf:process.env.ProgramFiles,pf86:process.env['ProgramFiles(x86)'],pd:process.env.ProgramData}),...['AppData','.ssh','.config','.aws','.azure','.codex','.claude','.agents','.gemini','.gemini-workspace','.gnupg','.kube'].map(s=>p.join(home,s))]
    .filter(s=>s && fs.existsSync(s)).map(canonical);
 let roots=null;
 if (!hosted) {
   roots=env.GEMINI_WORKSPACE_ALLOWED_ROOTS.split(';').map(s=>s.trim());
   for(const r of roots) {
     if(!/^[A-Z]:\\/i.test(r) || /[<>"|?*\x00-\x1f]/.test(r) || r.slice(2).includes(':') || r.split('\\').some(s=>s==='..' || s==='.' || /[ .]$/.test(s)) || !fs.statSync(r).isDirectory()) stop('Invalid or missing root; use plain local absolute directories.');
     const real=canonical(r); if (real.toLowerCase()!==p.resolve(r).toLowerCase()) stop('Mapped roots, links and junctions are not allowed for the launcher.');
     if (contained(home,real)||sensitive.some(s=>contained(real,s)||contained(s,real))) stop('An allowed root overlaps the service, the user profile, or protected data.');
   }
 }
 let cfg; try { cfg=JSON.parse(fs.readFileSync(p.join(configDir,'config.jsonc'),'utf8').replace(/^\uFEFF/,'')); }
 catch {stop('config.jsonc missing or invalid; use the strict-JSON profile example.');}
 const sv=cfg.server;
 if (hosted) {
   const url=env.GEMINI_WORKSPACE_PUBLIC_BASE_URL;
   if (!sv || sv.host!=='127.0.0.1' || sv.port!==7676 || sv.publicBaseUrl!==url || sv.trustProxy!=='loopback' || !Array.isArray(sv.allowedHosts)||sv.allowedHosts.length)
     stop('Hosted config must pin loopback host, config port 7676, the public https URL from .env, loopback proxy trust, and zero extra allowed hosts.');
   if (cfg.storage?.stateDir!=='~/.gemini-workspace/state') stop('Hosted state must stay in ~/.gemini-workspace/state.');
   for (const k of ['skills','codeMode','ui','activity']) if (cfg[k]?.enabled===false) stop('Hosted profile keeps '+k+' enabled (upstream default).');
   const lg=cfg.logging;
   if (lg!==undefined) {
     if (lg.level!=='info' && lg.level!=='debug') stop('Hosted logging must emit the recorded info events: set logging.level to info or debug.');
     if (lg.requests!==true || lg.toolCalls!==true || lg.shellCommands===true || lg.assets===true)
       stop('Hosted logging must record requests and tool calls, and must not record shell commands or assets.');
   }
   if (cfg.oauth?.allowedRedirectHosts!==undefined && (!Array.isArray(cfg.oauth.allowedRedirectHosts) || oauthDefaultRedirectHosts.some(d=>!cfg.oauth.allowedRedirectHosts.includes(d))))
     stop('oauth.allowedRedirectHosts, if present, must include every upstream default redirect host.');
 } else {
   if (!sv || sv.host!=='127.0.0.1' || sv.port!==7676 || sv.publicBaseUrl!=='http://127.0.0.1:7676' || sv.trustProxy!==false || !Array.isArray(sv.allowedHosts)||sv.allowedHosts.length)
     stop('Config must pin loopback host, issuer and port, disable proxy trust, and have zero extra allowed hosts.');
   if(cfg.storage?.stateDir!=='~/.gemini-workspace/state' || cfg.skills?.enabled!==false || cfg.codeMode?.enabled!==false || cfg.activity?.enabled!==false || cfg.ui?.enabled!==false) stop('Use the hardened local service profile: private state; skills, activity, dashboard and Code Mode off.');
 }
 if (!fs.existsSync(p.join(repo,'dist','cli.js')) || !fs.existsSync(p.join(repo,'dist','platform','paths.js'))) stop('Native restricted build missing. Build the port first, not the upstream service.');
 return { profile: hosted?'hosted':'local-restricted', roots, env, privateDir };
}
module.exports={readEnv,assertTunnel,profile};
if(require.main===module) {
 try {
   if (process.argv[2]==='--tunnel') {
     const file=process.argv[3];
     const raw=file==='-' ? fs.readFileSync(0,'utf8') : fs.readFileSync(file,'utf8');
     assertTunnel(raw,process.argv[4],process.argv[5]);
     process.stdout.write(JSON.stringify({ok:true}));
     return;
   }
   const x=profile(process.argv[2],process.argv[3],process.argv[4]);
   // Emit only the already-validated non-secret allowlist and fixed settings for the launcher.
   process.stdout.write(JSON.stringify(x));
 } catch(e) { process.stderr.write(e.code ? 'A required local file or directory is inaccessible or absent.\n' : String(e.message)+'\n'); process.exitCode=1; }
}
