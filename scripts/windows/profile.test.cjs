'use strict';
const {test,after}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {readEnv,assertTunnel,profile}=require('./profile.cjs');
const box=fs.mkdtempSync(path.join(os.tmpdir(),'gateway-ops-test-'));
function removeFixture(dir,parent,prefix){
 if(path.dirname(path.resolve(dir))!==path.resolve(parent)||!path.basename(dir).startsWith(prefix)||fs.lstatSync(dir).isSymbolicLink()) throw Error('Invalid fixture cleanup target.');
 fs.rmSync(dir,{recursive:true,force:true});
}
after(()=>removeFixture(box,os.tmpdir(),'gateway-ops-test-'));
const roots=path.join(box,'synthetic-work'); const cfg=path.join(box,'conf'), repo=path.join(box,'fake-build');
// The OS temp directory normally sits in protected AppData, intentionally rejected
// by the service. For positive checks use a disposable child of an explicit scratch DIR.
const ws=fs.mkdtempSync(path.join(process.env.GATEWAY_TEST_SCRATCH || os.homedir(),'gateway-root-fixture-'));
after(()=>removeFixture(ws,process.env.GATEWAY_TEST_SCRATCH || os.homedir(),'gateway-root-fixture-'));
for(const dir of [roots,cfg,path.join(repo,'dist','platform')]) fs.mkdirSync(dir,{recursive:true});
fs.writeFileSync(path.join(repo,'dist','cli.js'),'// fixture');
fs.writeFileSync(path.join(repo,'dist','platform','paths.js'),'// fixture');
const e=fs.readFileSync(path.join(__dirname,'config.example.env'),'utf8');
const config=fs.readFileSync(path.join(__dirname,'config.example.jsonc'),'utf8');
const he=fs.readFileSync(path.join(__dirname,'config.hosted.example.env'),'utf8');
const hconfig=fs.readFileSync(path.join(__dirname,'config.hosted.example.jsonc'),'utf8');
const hostedHost='gw-node.example.ts.net', hostedUrl='https://'+hostedHost;
const hostedEnvText=he.replace('[HOSTED_PUBLIC_BASE_URL]',hostedUrl);
function validate(edit=s=>s, conf=JSON.parse(config)){
 const file=path.join(box,'fixture.env');
 fs.writeFileSync(file,edit(e.replace('[ALLOWED_WORKSPACE_ROOTS]',ws)));
 fs.writeFileSync(path.join(cfg,'config.jsonc'),JSON.stringify(conf));
 return profile(file,cfg,repo);
}
function validateHosted(edit=s=>s, conf){
 const file=path.join(box,'fixture-hosted.env');
 fs.writeFileSync(file,edit(hostedEnvText));
 fs.writeFileSync(path.join(cfg,'config.jsonc'),JSON.stringify(conf===undefined?JSON.parse(hconfig.replace('https://your-node.example.ts.net',hostedUrl)):conf));
 return profile(file,cfg,repo);
}
function snap(port='7677',host=hostedHost,funnel=true){
 return JSON.stringify({TCP:{'443':{HTTPS:true}},Web:{[host+':443']:{Handlers:{'/':{Proxy:'http://127.0.0.1:'+port}}}},AllowFunnel:{[host+':443']:funnel}});
}
test('template blocks; no implicit roots',()=>assert.throws(()=>readEnv(e),/explicit/));
test('safe explicit workspace accepted without auth file or backend processes',()=>assert.deepEqual(validate().roots,[ws]));
test('empty segment rejected',()=>assert.throws(()=>validate(s=>s.replace(ws,ws+';'))));
test('profile root rejected',()=>assert.throws(()=>validate(s=>s.replace(ws,os.homedir()))));
test('service code root rejected',()=>assert.throws(()=>validate(s=>s.replace(ws,repo))));
test('credential overrides rejected without echoing value',()=>assert.throws(()=>validate(s=>s+'\nGEMINI_WORKSPACE_OAUTH_OWNER_TOKEN=synthetic-secret'),e=>!e.message.includes('synthetic-secret')));
test('duplicate port rejected',()=>assert.throws(()=>validate(s=>s+'\nPORT=7676')));
test('backend toggle rejected',()=>assert.throws(()=>validate(s=>s.replace('BACKENDS_ENABLED=0','BACKENDS_ENABLED=1'))));
test('unisolated mode rejected',()=>assert.throws(()=>validate(s=>s.replace('DISABLE_UNISOLATED_TOOLS=1','DISABLE_UNISOLATED_TOOLS=0'))));
test('external bind, proxy trust, issuer, extra hosts separately rejected',()=>{
 for(const override of [{host:'0.0.0.0'},{trustProxy:true},{publicBaseUrl:'https://example.invalid'},{allowedHosts:['*']}]){
   const c=JSON.parse(config);Object.assign(c.server,override);assert.throws(()=>validate(undefined,c));
 }
});
test('Code Mode, UI, built-in skills and activity cannot be enabled',()=>{
 for(const k of ['ui','activity','skills','codeMode']){const c=JSON.parse(config);c[k].enabled=true;assert.throws(()=>validate(undefined,c));}
});
test('no desktop or other backends in example',()=>assert.deepEqual(JSON.parse(fs.readFileSync(path.join(__dirname,'mcp_backends.example.json'),'utf8')).backends,[]));
test('unknown profile value rejected',()=>assert.throws(()=>validate(s=>s.replace('GEMINI_WORKSPACE_SERVICE_PROFILE=local-restricted','GEMINI_WORKSPACE_SERVICE_PROFILE=chaos'))));
test('hosted fixture passes with hosted port and profile',()=>{
 const x=validateHosted();
 assert.equal(x.profile,'hosted');
 assert.equal(x.env.PORT,'7677');
 assert.equal(x.env.GEMINI_WORKSPACE_PUBLIC_BASE_URL,hostedUrl);
 assert.equal(x.env.GEMINI_WORKSPACE_BACKENDS_ENABLED,'1');
});
test('hosted refuses .env/config public-URL mismatch',()=>{
 const c=JSON.parse(hconfig.replace('https://your-node.example.ts.net',hostedUrl));c.server.publicBaseUrl='https://other-node.example.ts.net';
 assert.throws(()=>validateHosted(undefined,c));
});
test('hosted refuses publicBaseUrl absent or with trailing slash',()=>{
 const c=JSON.parse(hconfig.replace('https://your-node.example.ts.net',hostedUrl));delete c.server.publicBaseUrl;
 assert.throws(()=>validateHosted(undefined,c));
 const c2=JSON.parse(hconfig.replace('https://your-node.example.ts.net',hostedUrl));c2.server.publicBaseUrl=hostedUrl+'/';
 assert.throws(()=>validateHosted(undefined,c2));
});
test('hosted refuses trustProxy other than loopback',()=>{
 for(const v of [false,true]){const c=JSON.parse(hconfig.replace('https://your-node.example.ts.net',hostedUrl));c.server.trustProxy=v;assert.throws(()=>validateHosted(undefined,c));}
});
test('hosted refuses disabled skills, codeMode, ui or activity',()=>{
 for(const k of ['skills','codeMode','ui','activity']){const c=JSON.parse(hconfig.replace('https://your-node.example.ts.net',hostedUrl));c[k]={enabled:false};assert.throws(()=>validateHosted(undefined,c));}
});
test('hosted refuses restricted-only keys',()=>{
 assert.throws(()=>validateHosted(s=>s+'\nGEMINI_WORKSPACE_ALLOWED_ROOTS='+ws.replace(/\\/g,'\\\\')));
 assert.throws(()=>validateHosted(s=>s+'\nGEMINI_WORKSPACE_REQUIRE_ALLOWED_ROOTS=1'));
 assert.throws(()=>validateHosted(s=>s+'\nGEMINI_WORKSPACE_CODE_MODE_MAX_CALLS=256'));
});
test('hosted template sentinel refused',()=>assert.throws(()=>readEnv(he),/sentinel/));
test('hosted refuses non-https or pathed public URL',()=>{
 assert.throws(()=>validateHosted(s=>s.replace(hostedUrl,'http://'+hostedHost)));
 assert.throws(()=>validateHosted(s=>s.replace(hostedUrl,hostedUrl+'/app')));
 assert.throws(()=>validateHosted(s=>s.replace(hostedUrl,'https://'+hostedHost+':8443')));
});
test('hosted logging privacy contract enforced',()=>{
 const base=()=>JSON.parse(hconfig.replace('https://your-node.example.ts.net',hostedUrl));
 const bad=(mut)=>{const c=base();mut(c.logging);assert.throws(()=>validateHosted(undefined,c));};
 bad(l=>{l.requests=false}); bad(l=>{l.toolCalls=false}); bad(l=>{l.shellCommands=true}); bad(l=>{l.assets=true}); bad(l=>{l.level='warn'}); bad(l=>{l.level='silent'});
 const c=base();delete c.logging; assert.doesNotThrow(()=>validateHosted(undefined,c));
});
test('hosted oauth redirect hosts must include the upstream defaults when present',()=>{
 const base=()=>JSON.parse(hconfig.replace('https://your-node.example.ts.net',hostedUrl));
 const defaults=['gemini.google.com','oauth-redirect.googleusercontent.com','oauth-redirect-sandbox.googleusercontent.com','oauth-redirect-test.googleusercontent.com','chatgpt.com','localhost','127.0.0.1'];
 const c=base();c.oauth={allowedRedirectHosts:defaults.slice(0,3)};assert.throws(()=>validateHosted(undefined,c));
 const c2=base();c2.oauth={allowedRedirectHosts:[...defaults,'extra.example.invalid']};assert.doesNotThrow(()=>validateHosted(undefined,c2));
});
test('tunnel: matching snapshot accepted',()=>assert.doesNotThrow(()=>assertTunnel(snap(),hostedUrl,'7677')));
test('tunnel: absent or empty status refused',()=>{for(const raw of ['','{}','not-json{'])assert.throws(()=>assertTunnel(raw,hostedUrl,'7677'));});
test('tunnel: proxy to another port refused',()=>assert.throws(()=>assertTunnel(snap('7678'),hostedUrl,'7677')));
test('tunnel: without Funnel refused',()=>assert.throws(()=>assertTunnel(snap('7677',hostedHost,false),hostedUrl,'7677')));
test('tunnel: other host, extra handler or non-HTTPS 443 refused',()=>{
 assert.throws(()=>assertTunnel(snap('7677','other-node.example.ts.net'),hostedUrl,'7677'));
 const extra=JSON.parse(snap());extra.Web['second.example.ts.net:443']={Handlers:{'/':{Proxy:'http://127.0.0.1:8080'}}};
 assert.throws(()=>assertTunnel(JSON.stringify(extra),hostedUrl,'7677'));
 const tcp=JSON.parse(snap());tcp.TCP['80']={HTTP:true};assert.throws(()=>assertTunnel(JSON.stringify(tcp),hostedUrl,'7677'));
 const plain=JSON.parse(snap());plain.TCP['443']={HTTPS:false};assert.throws(()=>assertTunnel(JSON.stringify(plain),hostedUrl,'7677'));
});
