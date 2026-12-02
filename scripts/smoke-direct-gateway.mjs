import assert from 'node:assert/strict';
import {randomUUID} from 'node:crypto';
import {mkdtempSync, writeFileSync, rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, dirname} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {loadConfig} from '../dist/config/index.js';
import {call} from '../dist/api.js';
import {receiveDiscordAttachments} from '../dist/core/uploads.js';
const option = name => {const i=process.argv.indexOf(name);return i<0?undefined:process.argv[i+1];};
const config=loadConfig(undefined,option('--data-dir')), channel=option('--channel');
if(!channel || !process.argv.includes('--allow-send')) throw new Error('--channel and --allow-send required');
const rpc=(action,params={})=>call(config.dataDir,action,params);
const wait=async check=>{const deadline=Date.now()+120000;while(!await check()){if(Date.now()>deadline)throw new Error('Smoke timed out');await new Promise(r=>setTimeout(r,200));}};
const readBox=runId=>{const d=new DatabaseSync(join(config.dataDir,'state.sqlite'),{readOnly:true});try{const row=d.prepare('SELECT data FROM outbox WHERE id=?').get(runId);return row?JSON.parse(row.data):undefined;}finally{d.close();}};
const delivered=async run=>{await wait(async()=>{const r=await rpc('run',{run:run.id}),b=readBox(run.id);return ['succeeded','failed','cancelled','interrupted'].includes(r.state)&&!r.holdsSlot&&b?.state==='sent'&&b.revision===b.sentRevision;});const result=await rpc('run',{run:run.id});assert.equal(result.state,'succeeded',result.error);assert.equal(result.hostId,'local');return result;};
const get=async path=>{const r=await fetch('https://discord.com/api/v10'+path,{headers:{Authorization:`Bot ${config.discord.token}`},signal:AbortSignal.timeout(15000)});if(!r.ok)throw new Error('Discord HTTP '+r.status);return r.json();};
const status=await rpc('status',{channel}), previous=status.binding.defaultAgentId;
assert.equal(status.hosts[0].id,config.deviceName);assert.equal(status.project.hostId??'local','local');
const tag=randomUUID().slice(0,8), runs=[], dir=mkdtempSync(join(tmpdir(),'codeorbit-direct-'));let agent, received;
try {
  const shell=await rpc('sh',{channel,command:`printf CODEORBIT_DIRECT_${tag}; pwd`});runs.push(shell);const done=await delivered(shell);assert(done.output.includes(tag));assert(done.output.includes(status.project.path));
  const content=Buffer.from('Direct Discord gateway · 中文附件\n'+tag);const path=join(dir,'网关验证.txt');writeFileSync(path,content);
  const file=await rpc('file',{channel,path});runs.push(file);await delivered(file);
  const messages=await Promise.all(readBox(file.id).messageIds.map(id=>get(`/channels/${channel}/messages/${id}`)));
  const attachment=messages.flatMap(m=>m.attachments).find(a=>(a.title??a.filename)==='网关验证.txt');assert(attachment);
  const response=await fetch(attachment.url,{signal:AbortSignal.timeout(15000)});assert(response.ok);assert.deepEqual(Buffer.from(await response.arrayBuffer()),content);
  // The source is a real Discord CDN attachment posted by this smoke, not an
  // impersonated user event. Gateway authorization/routing has separate tests.
  received=await receiveDiscordAttachments(status.project.path,[{id:attachment.id,name:attachment.title??attachment.filename,url:attachment.url,size:attachment.size,contentType:attachment.content_type}]);
  assert.equal(received[0].size,content.length);
  if(process.argv.includes('--allow-model')) {
    agent=await rpc('agent.start',{channel,backend:'codex',name:'direct-'+tag,permission:'read-only'});
    await rpc('model.set',{channel,agent:agent.id,model:'gpt-6.2-sol'});
    const run=await rpc('send',{channel,agent:agent.name,text:`Read the local file at ${JSON.stringify(received[0].path)}. Reply with UPLOADED_ followed immediately by the last line of that file. Do not modify files or read any other file.`});runs.push(run);const result=await delivered(run);assert(result.output.includes('UPLOADED_'+tag));
  }
  console.log(JSON.stringify({passed:true,device:config.deviceName,channel,shell:true,attachment:true,receivedAttachment:true,codexReadAttachment:Boolean(agent),runs:runs.map(r=>r.id)}));
} finally {
  for(const run of runs){let current=await rpc('run',{run:run.id});if(!['succeeded','failed','cancelled','interrupted'].includes(current.state)||current.holdsSlot){await rpc('cancel',{run:run.id,all:true});await wait(async()=>!(await rpc('run',{run:run.id})).holdsSlot);}await rpc('withdraw',{run:run.id});await wait(()=>{const b=readBox(run.id);return b?.state==='sent'&&b.revision===b.sentRevision;});}
  if(agent && previous)await rpc('switch',{channel,agent:previous});rmSync(dir,{recursive:true,force:true});
  if(received?.length)rmSync(dirname(received[0].path),{recursive:true,force:true});
}
