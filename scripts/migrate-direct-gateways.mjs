// Offline, explicit one-time migration from SSH worker to an independent gateway.
import {existsSync, readFileSync, writeFileSync} from 'node:fs';
import {join} from 'node:path';
import {DatabaseSync} from 'node:sqlite';
import {loadConfig} from '../dist/config/index.js';
import {Store} from '../dist/store/store.js';
import {exportHost, importHost, ensureIdle} from '../dist/store/migrate-gateway.js';
import {routeTopic, readRoute} from '../dist/bot/routing.js';
import {machineId} from '../dist/hosts/registry.js';
const option = name => {const i=process.argv.indexOf(name);return i<0?undefined:process.argv[i+1];};
const config = loadConfig(option('--config'), option('--data-dir'));
if (existsSync(join(config.dataDir,'service.lock'))) throw new Error('Stop this device service before migrating.');
const store = new Store(join(config.dataDir,'state.sqlite'));
const backup = () => {
  const filename=join(config.dataDir,`before-direct-gateway-${Date.now()}.sqlite`);
  const db=new DatabaseSync(join(config.dataDir,'state.sqlite'));db.prepare('VACUUM INTO ?').run(filename);db.close();process.stderr.write(`Backup: ${filename}\n`);
};
try {
  ensureIdle(store);
  const mode=process.argv[2];
  if(mode==='export') process.stdout.write(JSON.stringify(exportHost(store,option('--host'))));
  else if(mode==='import') {
    backup(); const chunks=[];for await (const c of process.stdin) chunks.push(c);
    const data=JSON.parse(Buffer.concat(chunks).toString());importHost(store,config,data);
    process.stdout.write(JSON.stringify({imported:true,bindings:data.records.bindings.filter(b=>b.active).map(b=>b.channelId)})+'\n');
  } else if(mode==='claim') {
    if(!config.deviceName || !config.discord.token) throw new Error('Configure deviceName and Discord credentials first.');
    // No automatic startup claiming: only this explicit migration command may
    // turn legacy local bindings into channel topics without a new slash bind.
    for(const binding of store.all('bindings').filter(b=>b.active && (store.get('projects',b.projectId)?.hostId??'local')==='local')) {
      const url=`https://discord.com/api/v10/channels/${binding.channelId}`;
      const headers={Authorization:`Bot ${config.discord.token}`,'Content-Type':'application/json'};
      let response=await fetch(url,{headers});if(!response.ok)throw new Error(`Read channel: HTTP ${response.status}`);
      const channel=await response.json();if(channel.type!==0 || channel.guild_id!==binding.guildId)throw new Error('Channel mismatch.');
      const route={host:config.deviceName,device:machineId(store),binding:binding.id}, current=readRoute(channel.topic);
      if(current && (current.device!==route.device || current.binding!==route.binding)) throw new Error('Channel already belongs to another binding; refusing migration claim.');
      const topic=routeTopic(channel.topic,route);if(topic!==channel.topic){response=await fetch(url,{method:'PATCH',headers,body:JSON.stringify({topic})});if(!response.ok)throw new Error(`Write channel: HTTP ${response.status}`);}
      console.log(JSON.stringify({claimed:binding.channelId,device:config.deviceName}));
    }
  } else if(mode==='retire') {
    backup();const host=option('--host');if(!host)throw new Error('--host required');
    store.transaction(()=>{for(const b of store.all('bindings').filter(b=>b.active && store.get('projects',b.projectId)?.hostId===host))store.put('bindings',{...b,active:false});store.delete('hosts',host);});
    console.log(JSON.stringify({retired:host}));
  } else throw new Error('Use export --host NAME | import < export.json | claim | retire --host NAME');
} finally {store.close();}
