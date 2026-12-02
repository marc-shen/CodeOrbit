import {execFileSync} from 'node:child_process';
import {existsSync, readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {resolve, join} from 'node:path';
import {homedir} from 'node:os';
import dotenv from 'dotenv';

export function findings(path, content, privateValues=[]) {
  const issues=[];
  if (/(^|\/)(?:\.env(?:\..*)?|config(?:\..*)?\.json|service\.json|service\.lock|control\.sock|credentials(?:\.json)?|auth\.json|id_(?:rsa|ed25519))$/.test(path) && !/(?:^|\/)(?:\.env\.example|config(?:\.worker)?\.example\.json)$/.test(path)) issues.push('private configuration file');
  if (/(?:\.sqlite(?:[-.].*)?|\.db(?:[-.].*)?|\.log|\.pem|\.key|\.p12|\.pfx|\.bak|\.backup)$/.test(path) || /(^|\/)(?:\.codeorbit|\.codeorbit-uploads|\.codex|\.claude|\.ssh|node_modules|dist|runs)(\/|$)/.test(path)) issues.push('runtime, credentials or generated file');
  const patterns=[
    ['GitHub credential', /\b(?:gh[pousr]_[A-Za-z0-9]{30,}|github_pat_[A-Za-z0-9_]{40,})\b/g],
    ['API key', /\bsk-(?:ant-)?[A-Za-z0-9_-]{24,}\b/g],
    ['Discord token', /\b[A-Za-z0-9_-]{23,30}\.[A-Za-z0-9_-]{6}\.[A-Za-z0-9_-]{27,}\b/g],
    ['private key', /-----BEGIN (?:[A-Z]+ )?PRIVATE KEY-----/g],
    ['AWS access key', /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g],
  ];
  for(const [label,pattern] of patterns) if(pattern.test(content)) issues.push(label);
  for(const value of privateValues) if(value.length>=6 && content.includes(value)) {issues.push('value from local private configuration');break;}
  return [...new Set(issues)];
}

function privateValues() {
  const values=[homedir()];
  for(const file of ['.env',join(homedir(),'.codeorbit','config.json')]) {
    if(!existsSync(file))continue;
    const raw=file.endsWith('.json')?JSON.parse(readFileSync(file,'utf8')):dotenv.parse(readFileSync(file));
    const visit=(v,key='')=>{if(typeof v==='string'&&/token|password|secret|key|guild|user|application|directory|path/i.test(key))values.push(v);else if(Array.isArray(v))v.forEach(x=>visit(x,key));else if(v&&typeof v==='object')Object.entries(v).forEach(([k,x])=>visit(x,k));};
    visit(raw);
  }
  return values.filter(Boolean);
}

export function checkPublication() {
  const files=execFileSync('git',['ls-files','-z'],{encoding:'utf8'}).split('\0').filter(Boolean), values=privateValues();
  let failed=false;
  for(const path of files) {
    // Scan the exact staged blob; changing an ignored working file cannot hide a
    // credential that was previously added to the index.
    const blob=execFileSync('git',['show',':'+path],{maxBuffer:32*1024*1024});
    const hits=findings(path,blob.toString('utf8'),values);
    if(hits.length){failed=true;process.stderr.write(`${path}: ${hits.join(', ')}\n`);}
  }
  if(failed)throw new Error('Publication check failed. No secret values were printed.');
  console.log(`Publication check passed: ${files.length} staged files; private files and known local credentials excluded.`);
}
if(process.argv[1]&&resolve(process.argv[1])===fileURLToPath(import.meta.url))try{checkPublication();}catch(error){console.error(error.message);process.exitCode=1;}
