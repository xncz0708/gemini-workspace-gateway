'use strict';
// Read only non-secret policy inputs. Do not load .env as shell or JS, or open auth.json.
const fs = require('node:fs'), p = require('node:path'), os = require('node:os');
function stop(message) { throw new Error(message); }
const fixed = {
  HOST:'127.0.0.1', PORT:'7676',
  GEMINI_WORKSPACE_REQUIRE_ALLOWED_ROOTS:'1', GEMINI_WORKSPACE_DISABLE_UNISOLATED_TOOLS:'1',
  GEMINI_WORKSPACE_ALLOW_SYMLINK_ESCAPE:'0', GEMINI_WORKSPACE_BACKENDS_ENABLED:'0',
  GEMINI_WORKSPACE_CODE_MODE:'0', GEMINI_WORKSPACE_WINDOWS_SHELL:'pwsh',
  GEMINI_WORKSPACE_COLLAPSE_MUTATING_TOOLS:'1', GEMINI_WORKSPACE_CODE_MODE_MAX_CALLS:'256',
};
function readEnv(text) {
  const out = Object.create(null);
  for (const ln of text.replace(/^\uFEFF/,'').split(/\r?\n/)) {
    const s=ln.trim(); if (!s || s.startsWith('#')) continue;
    const m=/^([A-Z_][A-Z0-9_]*)=([^\r\n]*)$/.exec(s);
    if (!m || Object.hasOwn(out,m[1]) || (!Object.hasOwn(fixed,m[1]) && m[1]!=='GEMINI_WORKSPACE_ALLOWED_ROOTS'))
      stop('Unrecognised, secret, duplicate or malformed .env setting; use the local example.');
    out[m[1]]=m[2].trim();
  }
  for (const [k,v] of Object.entries(fixed)) if (out[k]!==v) stop('Missing or unsafe .env setting: '+k);
  if (!out.GEMINI_WORKSPACE_ALLOWED_ROOTS || out.GEMINI_WORKSPACE_ALLOWED_ROOTS.includes('[ALLOWED_WORKSPACE_ROOTS]'))
    stop('Set an explicit, existing project directory in GEMINI_WORKSPACE_ALLOWED_ROOTS.');
  return out;
}
function contained(a,b) {
  const rel=p.relative(b,a); return rel==='' || (rel!=='..' && !rel.startsWith('..'+p.sep) && !p.isAbsolute(rel));
}
function profile(envPath, configDir, repo) {
 const [major,minor]=process.versions.node.split('.').map(Number);
 if (process.platform!=='win32' || major<22 || major>=27 || (major===22 && minor<19)) stop('Requires native Windows and a supported Node version (>=22.19 <27).');
 const env=readEnv(fs.readFileSync(envPath,'utf8'));
 const roots=env.GEMINI_WORKSPACE_ALLOWED_ROOTS.split(';').map(s=>s.trim());
 const canonical=s=>fs.realpathSync.native(s);
 const home=canonical(os.homedir()), rootRepo=canonical(repo), privateDir=canonical(configDir);
 const sensitive=[rootRepo,privateDir,...Object.values({sys:process.env.SystemRoot,pf:process.env.ProgramFiles,pf86:process.env['ProgramFiles(x86)'],pd:process.env.ProgramData}),...['AppData','.ssh','.config','.aws','.azure','.codex','.claude','.agents','.gemini','.gemini-workspace','.gnupg','.kube'].map(s=>p.join(home,s))]
    .filter(s=>s && fs.existsSync(s)).map(canonical);
 for(const r of roots) {
   if(!/^[A-Z]:\\/i.test(r) || /[<>"|?*\x00-\x1f]/.test(r) || r.slice(2).includes(':') || r.split('\\').some(s=>s==='..' || s==='.' || /[ .]$/.test(s)) || !fs.statSync(r).isDirectory()) stop('Invalid or missing root; use plain local absolute directories.');
   const real=canonical(r); if (real.toLowerCase()!==p.resolve(r).toLowerCase()) stop('Mapped roots, links and junctions are not allowed for the launcher.');
   if (contained(home,real)||sensitive.some(s=>contained(real,s)||contained(s,real))) stop('An allowed root overlaps the service, the user profile, or protected data.');
 }
 let cfg; try { cfg=JSON.parse(fs.readFileSync(p.join(configDir,'config.jsonc'),'utf8').replace(/^\uFEFF/,'')); }
 catch {stop('config.jsonc missing or invalid; use the strict-JSON local service example.');}
 const sv=cfg.server;
 if (!sv || sv.host!=='127.0.0.1' || sv.port!==7676 || sv.publicBaseUrl!=='http://127.0.0.1:7676' || sv.trustProxy!==false || !Array.isArray(sv.allowedHosts)||sv.allowedHosts.length)
   stop('Config must pin loopback host, issuer and port, disable proxy trust, and have zero extra allowed hosts.');
 if(cfg.storage?.stateDir!=='~/.gemini-workspace/state' || cfg.skills?.enabled!==false || cfg.codeMode?.enabled!==false || cfg.activity?.enabled!==false || cfg.ui?.enabled!==false) stop('Use the hardened local service profile: private state; skills, activity, dashboard and Code Mode off.');
 if (!fs.existsSync(p.join(repo,'dist','cli.js')) || !fs.existsSync(p.join(repo,'dist','platform','paths.js'))) stop('Native restricted build missing. Build the port first, not the upstream service.');
 return { roots, env, privateDir };
}
module.exports={readEnv,profile};
if(require.main===module) {
 try {
   const x=profile(process.argv[2],process.argv[3],process.argv[4]);
   // Emit only the already-validated non-secret allowlist and fixed settings for the launcher.
   process.stdout.write(JSON.stringify(x.env));
 } catch(e) { process.stderr.write(e.code ? 'A required local file or directory is inaccessible or absent.\n' : String(e.message)+'\n'); process.exitCode=1; }
}
