'use strict';
const {test,after}=require('node:test'), assert=require('node:assert/strict');
const fs=require('node:fs'),path=require('node:path'),os=require('node:os');
const {readEnv,profile}=require('./profile.cjs');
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
function validate(edit=s=>s, conf=JSON.parse(config)){
 const file=path.join(box,'fixture.env');
 fs.writeFileSync(file,edit(e.replace('[ALLOWED_WORKSPACE_ROOTS]',ws)));
 fs.writeFileSync(path.join(cfg,'config.jsonc'),JSON.stringify(conf));
 return profile(file,cfg,repo);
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
