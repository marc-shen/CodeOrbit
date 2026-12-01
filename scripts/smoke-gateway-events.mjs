// Verify actual Discord broadcasts to simultaneous direct sessions on two hosts.
import {Client, Events, GatewayIntentBits} from 'discord.js';
import {loadConfig} from '../dist/config/index.js';
const option=name=>{const i=process.argv.indexOf(name);return i<0?undefined:process.argv[i+1];};
const config=loadConfig(undefined,option('--data-dir')), channel=option('--channel'), marker=option('--marker');
if(!channel || !marker)throw new Error('--channel and --marker required');
const client=new Client({intents:[GatewayIntentBits.Guilds,GatewayIntentBits.GuildMessages,GatewayIntentBits.MessageContent]});
let timer;const done=new Promise((resolve,reject)=>{timer=setTimeout(()=>reject(new Error('No matching gateway event within 60 seconds')),60000);client.once(Events.ClientReady,()=>console.log(JSON.stringify({ready:true,device:config.deviceName})));client.on(Events.MessageCreate,message=>{if(message.channelId===channel && message.content===marker){console.log(JSON.stringify({received:true,device:config.deviceName,messageId:message.id}));resolve();}});});
try{await client.login(config.discord.token);await done;}finally{clearTimeout(timer);client.destroy();}
