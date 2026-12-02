// Isolated real launchd/systemd lifecycle test. Never connects to Discord.
import assert from 'node:assert/strict';
import {mkdtempSync, writeFileSync, rmSync, existsSync, readFileSync, realpathSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import {execFile} from 'node:child_process';
import {promisify} from 'node:util';
import {call} from '../dist/api.js';
import {serviceHealth} from '../dist/service/manager.js';
const root=realpathSync(mkdtempSync(join(tmpdir(),'codeorbit-service-'))), config=join(root,'config.json'), cli=resolve('dist/cli/index.js');
// Exercise shell-free arguments and manager-specific escaping with a real path.
const {mkdirSync}=await import('node:fs');const dataDir=join(root,'state space % $literal');mkdirSync(dataDir);
const envFile=join(root,'empty.env');writeFileSync(envFile,'');
writeFileSync(config,JSON.stringify({deviceName:'service-smoke',discord:{enabled:false}}));
const run=async(...args)=>{const r=await promisify(execFile)(process.execPath,[cli,'--config',config,'--env-file',envFile,'--data-dir',dataDir,...args],{timeout:100000,maxBuffer:1024*1024});return r.stdout.trim()?JSON.parse(r.stdout):undefined;};
const wait=async check=>{const end=Date.now()+45000;while(!await check()){if(Date.now()>end)throw new Error('Service smoke timed out');await new Promise(r=>setTimeout(r,150));}};
let installed=false;
try{
  await run('service','install','--local','--start');installed=true;
  const status=await run('service','status');assert(status.managed);assert(status.running);
  const job=await call(dataDir,'sh',{path:root,command:'printf SERVICE_OK'});
  await wait(async()=>{const r=await call(dataDir,'run',{run:job.id});return r.state==='succeeded'&&!r.holdsSlot;});
  assert.equal((await call(dataDir,'run',{run:job.id})).output,'SERVICE_OK');
  await run('stop');await wait(async()=>!await serviceHealth(dataDir));
  await new Promise(r=>setTimeout(r,5500));assert.equal(await serviceHealth(dataDir),undefined,'A normal stop must not restart');
  await run('start','--daemon');assert((await run('service','status')).managed);
  const before=await serviceHealth(dataDir);assert(before?.managedService);process.kill(before.pid,'SIGKILL');
  await wait(async()=>{const after=await serviceHealth(dataDir);return after?.managedService===before.managedService&&after.pid!==before.pid;});
  await run('service','restart');assert((await run('service','status')).managed);
  const beforeIdle=await serviceHealth(dataDir);
  await promisify(execFile)(process.execPath,[resolve('scripts/restart-when-idle.mjs'),'--data-dir',dataDir,'--config',config,'--local'],{timeout:100000});
  const afterIdle=await serviceHealth(dataDir);assert.equal(afterIdle?.managedService,beforeIdle.managedService);assert.notEqual(afterIdle.pid,beforeIdle.pid);
  await run('service','stop');assert.equal((await run('service','status')).running,false);
  await run('service','start');assert((await run('service','status')).managed);
  const spec=JSON.parse(readFileSync(join(dataDir,'service.json'),'utf8'));
  await run('service','uninstall');installed=false;
  assert(!existsSync(spec.file));assert(!existsSync(join(dataDir,'service.json')));assert(existsSync(join(dataDir,'state.sqlite')));
  console.log(JSON.stringify({passed:true,platform:process.platform,install:true,shell:true,crashRestart:true,restart:true,idleRestart:true,stop:true,uninstall:true,dataPreserved:true}));
}catch(error){
  process.stderr.write(String(error.stderr ?? error.message)+'\n');
  if(process.platform==='linux'&&existsSync(join(dataDir,'service.json'))){
    const spec=JSON.parse(readFileSync(join(dataDir,'service.json'),'utf8'));
    const journal=await promisify(execFile)('journalctl',['--user','-u',spec.id+'.service','--no-pager','-n','60']).catch(e=>({stdout:e.stdout??'',stderr:e.stderr??''}));process.stderr.write(journal.stdout+journal.stderr);
  }
  const log=join(dataDir,'service.log');if(existsSync(log))process.stderr.write(readFileSync(log,'utf8').slice(-8000));
  throw error;
}finally{
  if(installed||existsSync(join(dataDir,'service.json')))await run('service','uninstall');
  rmSync(root,{recursive:true,force:true});
}
