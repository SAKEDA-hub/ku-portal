#!/usr/bin/env node
'use strict';

// Copies private upload/media bytes to a separate staging storage root.
// Default mode only verifies a manifest; apply never overwrites differing files.
const fs=require('node:fs');
const path=require('node:path');
const crypto=require('node:crypto');

process.on('uncaughtException',error=>{
  const message=String(error?.message||'');
  const safe=/^(?:Unknown argument: --[a-z-]+|--source must name an existing data directory|Set --dest or KU_FILE_STORAGE_DIR to a staging storage directory|Set KU_PG_ALLOW_FILE_COPY=1 to explicitly copy staging files|File copy blocked by \d+ issue\(s\); resolve the dry-run findings first|Staging destination contains a symbolic link)$/.test(message);
  process.stderr.write(`[postgres-file-copy] ${safe?message:'Copy stopped; verify staging storage, then rerun the dry-run. Previously copied files were not removed.'}\n`);
  process.exitCode=1;
});

const args=process.argv.slice(2);
const apply=args.includes('--apply');
let source=path.resolve(process.env.KU_DATA_DIR||path.join(__dirname,'..','data'));
let destination=process.env.KU_FILE_STORAGE_DIR||'';
for(let i=0;i<args.length;i++) {
  if(args[i]==='--source'&&args[i+1]) source=path.resolve(args[++i]);
  else if(args[i]==='--dest'&&args[i+1]) destination=path.resolve(args[++i]);
  else if(args[i]!=='--apply'&&args[i]!=='--dry-run') throw new Error(`Unknown argument: ${args[i]}`);
}
if(!fs.existsSync(source)||!fs.statSync(source).isDirectory()) throw new Error('--source must name an existing data directory');
if(!destination) throw new Error('Set --dest or KU_FILE_STORAGE_DIR to a staging storage directory');
destination=path.resolve(destination);

const issues=[];
const addIssue=(code,count=1)=>{if(count>0)issues.push({code,count});};
const compact=list=>{
  const totals=new Map();
  for(const item of list) totals.set(item.code,(totals.get(item.code)||0)+item.count);
  return [...totals].map(([code,count])=>({code,count}));
};
const isWithin=(base,candidate)=>{
  const relative=path.relative(base,candidate);
  return relative===''||(!relative.startsWith('..'+path.sep)&&relative!=='..'&&!path.isAbsolute(relative));
};
const overlaps=(a,b)=>isWithin(a,b)||isWithin(b,a);
function hashFile(file) { return crypto.createHash('sha256').update(fs.readFileSync(file)).digest('hex'); }
function noSymlinkPath(candidate) {
  const resolved=path.resolve(candidate), parsed=path.parse(resolved);
  let current=parsed.root;
  for(const segment of resolved.slice(parsed.root.length).split(path.sep).filter(Boolean)) {
    current=path.join(current,segment);
    try { if(fs.lstatSync(current).isSymbolicLink()) { addIssue('storage_symlink_present'); return false; } }
    catch(error) { if(error.code!=='ENOENT') { addIssue('storage_path_unreadable'); return false; } }
  }
  return true;
}
if(overlaps(source,destination)) addIssue('source_destination_overlap');
if(!destination.split(path.sep).some(part=>/(?:_staging|_test|-staging|-test)$/i.test(part))) addIssue('destination_not_named_staging_or_test');
noSymlinkPath(source);
noSymlinkPath(destination);
try { if(fs.existsSync(destination)&&!fs.lstatSync(destination).isDirectory()) addIssue('destination_root_not_directory'); }
catch { addIssue('destination_root_unreadable'); }

const manifests=[];
function scan(scope) {
  const base=path.join(source,scope);
  if(!fs.existsSync(base)) return;
  let stat;
  try { stat=fs.lstatSync(base); } catch { addIssue('source_path_unreadable'); return; }
  if(stat.isSymbolicLink()||!stat.isDirectory()) { addIssue('source_scope_not_regular_directory'); return; }
  function visit(dir) {
    let entries;
    try { entries=fs.readdirSync(dir,{withFileTypes:true}); } catch { addIssue('source_path_unreadable'); return; }
    for(const entry of entries) {
      const full=path.join(dir,entry.name), relative=path.relative(base,full).split(path.sep).join('/');
      if(entry.isSymbolicLink()) { addIssue('source_symlink_present'); continue; }
      if(entry.isDirectory()) visit(full);
      else if(entry.isFile()) {
        try {
          const fileStat=fs.lstatSync(full);
          if(!fileStat.isFile()||fileStat.isSymbolicLink()) { addIssue('source_file_not_regular'); continue; }
          const key=`${scope}/${relative}`;
          const target=path.join(destination,scope,...relative.split('/'));
          const record={source:full,target,key,size:fileStat.size,sha256:hashFile(full),status:'copy'};
          try {
            const targetStat=fs.lstatSync(target);
            if(targetStat.isSymbolicLink()||!targetStat.isFile()) { addIssue('destination_entry_not_regular'); record.status='blocked'; }
            else if(hashFile(target)===record.sha256) record.status='already-present';
            else { addIssue('destination_file_hash_mismatch'); record.status='blocked'; }
          } catch(error) {
            if(error.code!=='ENOENT') { addIssue('destination_path_unreadable'); record.status='blocked'; }
          }
          manifests.push(record);
        } catch { addIssue('source_file_unreadable'); }
      } else addIssue('source_entry_type_unsupported');
    }
  }
  visit(base);
}
for(const scope of ['uploads','exam-media','results-files']) scan(scope);

const toCopy=manifests.filter(row=>row.status==='copy');
if(apply) {
  if(process.env.KU_PG_ALLOW_FILE_COPY!=='1') throw new Error('Set KU_PG_ALLOW_FILE_COPY=1 to explicitly copy staging files');
  if(issues.length) throw new Error(`File copy blocked by ${issues.reduce((sum,row)=>sum+row.count,0)} issue(s); resolve the dry-run findings first`);
  fs.mkdirSync(destination,{recursive:true,mode:0o700});
  if(!noSymlinkPath(destination)) throw new Error('Staging destination contains a symbolic link');
  fs.chmodSync(destination,0o700);
  let copied=0, alreadyPresent=0;
  for(const row of manifests) {
    if(row.status==='already-present') { fs.chmodSync(row.target,0o600); alreadyPresent++; continue; }
    const directory=path.dirname(row.target);
    fs.mkdirSync(directory,{recursive:true,mode:0o700});
    if(!noSymlinkPath(directory)) throw new Error('Staging destination contains a symbolic link');
    fs.chmodSync(directory,0o700);
    const temp=path.join(directory,`.ku-copy-${crypto.randomUUID()}.tmp`);
    let fd;
    try {
      fd=fs.openSync(temp,'wx',0o600);
      fs.writeFileSync(fd,fs.readFileSync(row.source));
      fs.fsyncSync(fd);
      fs.closeSync(fd); fd=null;
      fs.linkSync(temp,row.target); // exclusive create: never replaces an existing path
      fs.unlinkSync(temp);
      if(hashFile(row.target)!==row.sha256) throw new Error('Copied file checksum mismatch');
      copied++;
    } finally {
      if(fd!==undefined&&fd!==null) fs.closeSync(fd);
      fs.rmSync(temp,{force:true});
    }
  }
  process.stdout.write(JSON.stringify({mode:'copied-staging-files',files:{total:manifests.length,copied,alreadyPresent,bytesCopied:toCopy.reduce((sum,row)=>sum+row.size,0)},verifiedSha256:true,sourceUnchanged:true},null,2)+'\n');
} else {
  process.stdout.write(JSON.stringify({mode:'read-only-dry-run',files:{total:manifests.length,toCopy:toCopy.length,alreadyPresent:manifests.filter(row=>row.status==='already-present').length,bytesToCopy:toCopy.reduce((sum,row)=>sum+row.size,0)},issues:compact(issues),writes:{files:0}},null,2)+'\n');
  if(issues.length) process.exitCode=2;
}
