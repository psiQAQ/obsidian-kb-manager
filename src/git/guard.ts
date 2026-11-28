import {attributesPath} from './markdown-attributes.ts';
import {inspectDirectories,restrictionMessage,supportedAttributes,within} from './worktree.ts';
import { tr, fromEnglish } from '../i18n.ts';
import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import { statIfPresent } from '../fs/vault.ts';
import {gitResult} from './network-native.ts';

function safeRef(ref:string) {
	return ref.startsWith('refs/') && !ref.includes('..') && !ref.includes('@{') &&
		!/[\\:~^?*[\s]/u.test(ref) && ref.split('/').every(p=>p && !p.startsWith('.') && !p.endsWith('.') && !p.endsWith('.lock'));
}

async function checkRefContents(file:string,packed:boolean) {
	const invalid=()=>new Error(fromEnglish('Invalid local Git reference: ','库内 Git 引用无效：')+path.basename(file));
	if(!packed && (await fs.stat(file)).size>8192)throw invalid();
	const value=(await fs.readFile(file,'utf8')).trimEnd();
	if(!packed){
		if(!/^[0-9a-f]{40}$/u.test(value) && !(value.startsWith('ref: ') && safeRef(value.slice(5))))throw invalid();
		return;
	}
	for(const line of value.split(/\r?\n/u)){
		if(!line || line.startsWith('#') || /^\^[0-9a-f]{40}$/u.test(line))continue;
		const fields=line.match(/^([0-9a-f]{40}) (.+)$/u);
		if(!fields?.[2] || !safeRef(fields[2]))throw invalid();
	}
}

// Only self-contained repositories and ordinary stage-zero index entries are writable.
export function verifyIndex(index: Buffer, merging:boolean|'resolved'=false, inspectPaths=false) {
	const tracked=new Set<string>(),submodules:string[]=[];
	if (index.toString('ascii',0,4)!=='DIRC' || index.readUInt32BE(4)!==2) throw new Error(fromEnglish('Unsupported Git index format','不支持此 Git 索引格式'));
	let offset=12;
	for(let i=0;i<index.readUInt32BE(8);i++){
		const mode=index.readUInt32BE(offset+24);
		const flags=index.readUInt16BE(offset+60);
		const end=index.indexOf(0,offset+62);
		if(end<0 || end>=index.length-20) throw new Error(fromEnglish('Invalid Git index','Git 索引无效'));
		const name=index.toString('utf8',offset+62,end);
		if(mode===0o160000 && !inspectPaths)throw new Error(restrictionMessage({path:name,kind:'submodule'}));
		if ((flags & (merging===true ? 0xc000 : 0xf000)) || ![0o100644,0o100755,0o160000].includes(mode)) throw new Error(fromEnglish('Special or conflicted Git index entry','Git 索引含特殊条目或未解决冲突'));
		if(name.includes('\\') || name.split('/').some(part=>!part || part==='.' || part==='..' || part.toLowerCase()==='.git') || path.win32.isAbsolute(name)){
			throw new Error(fromEnglish('Unsafe Git index path','Git 索引路径不安全'));
		}
		offset+=Math.ceil((end-offset+1)/8)*8;
		if(inspectPaths)tracked.add(name);
		if(mode===0o160000)submodules.push(name);
	}
	while(offset<index.length-20){
		const signature=index.toString('ascii',offset,offset+4);
		if(signature!=='TREE' && !(merging && signature==='REUC'))throw new Error(fromEnglish('Unsupported index extension: ','不支持的索引扩展：')+signature);
		offset+=8+index.readUInt32BE(offset+4);
	}
	if(offset!==index.length-20) throw new Error(fromEnglish('Invalid Git index size','Git 索引大小无效'));
	return {tracked,submodules};
}

export type GraphWriteState = 'detached'|'cherry-pick'|'revert'|'rebase'|'merge';
export async function guardGit(dir: string, ownLocks: ReadonlySet<string> = new Set(), historyOnly = false, merging:boolean|'resolved'=false, graphState?:GraphWriteState) {
	return (await inspectGit(dir,ownLocks,historyOnly?'history':'strict',merging,graphState)).branch;
}

export function inspectWorktree(dir:string,ownLocks:ReadonlySet<string>=new Set(),graphState?:GraphWriteState,merging:boolean|'resolved'=false){
	return inspectGit(dir,ownLocks,'scoped',merging,graphState);
}

async function inspectGit(dir:string,ownLocks:ReadonlySet<string>,scope:'strict'|'history'|'scoped',merging:boolean|'resolved',graphState?:GraphWriteState){
	const historyOnly=scope==='history';
	const gitdir=path.join(dir,'.git');
	if(!(await statIfPresent(gitdir))?.isDirectory())throw new Error(tr('需要独立的库内 .git 目录','A standalone .git directory is required in this library'));
	for(const name of ['index.lock','HEAD.lock','MERGE_HEAD','CHERRY_PICK_HEAD','REVERT_HEAD','rebase-merge','rebase-apply','sequencer',
		'commondir','gitdir','worktrees','objects/info/alternates','config.worktree','shallow','info/attributes']){
		if(merging===true && name==='MERGE_HEAD')continue;
		if((graphState==='cherry-pick' && name==='CHERRY_PICK_HEAD') || (graphState==='revert' && name==='REVERT_HEAD') ||
			(graphState==='rebase' && name==='rebase-merge') || (graphState==='merge' && name==='MERGE_HEAD'))continue;
		if(!historyOnly && !ownLocks.has(path.join(gitdir,name)) && await statIfPresent(path.join(gitdir,name)))throw new Error(tr('Git 写入受阻：','Git write blocked by: ')+name);
	}
	async function checkTree(root: string, metadata: boolean) {
		const dirs=[root];
		for(const parent of dirs)for(const entry of await fs.readdir(parent,{withFileTypes:true})){
			const name=entry.name.toLowerCase();
			if(!metadata && parent===root && name==='.git')continue;
			if(!metadata && parent===root && entry.name===attributesPath && entry.isFile()){
				if(await supportedAttributes(path.join(parent,entry.name)))continue;
			}
			if(entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory()) || (!metadata && ['.git','.gitattributes','.gitmodules'].includes(name)) ||
				(metadata && !historyOnly && name.endsWith('.lock') && !ownLocks.has(path.join(parent,entry.name))))throw new Error(tr('特殊仓库路径：','Unsupported repository path: ')+path.relative(dir,path.join(parent,entry.name)));
			if(entry.isDirectory())dirs.push(path.join(parent,entry.name));
			else if(metadata && !name.endsWith('.lock')){
				const file=path.join(parent,entry.name);
				const relative=path.relative(gitdir,file).split(path.sep).join('/');
				const immutable=/^objects\/(?:[0-9a-f]{2}\/[0-9a-f]{38}|pack\/pack-[0-9a-f]{40}\.(?:pack|idx|rev))$/u.test(relative);
				if(!historyOnly && !immutable && (await fs.lstat(file)).nlink!==1)
					throw new Error(fromEnglish('Linked Git metadata: ','Git 元数据含外部硬链接：')+relative);
				if(file.startsWith(path.join(gitdir,'refs')+path.sep))await checkRefContents(file,false);
				else if(parent===gitdir && entry.name==='packed-refs')await checkRefContents(file,true);
			}
		}
	}
	await checkTree(gitdir,true);
	const config=await fs.readFile(path.join(gitdir,'config'),'utf8');
	if(!historyOnly && /^\s*\[\s*(?:filter|include|includeif|extensions)\b|^\s*(?:worktree|attributesfile|sparsecheckout|bare\s*=\s*true|autocrlf\s*=\s*(?:true|input))\b/imu.test(config)){
		throw new Error(tr('特殊 Git 配置，请用原有 Git 工作流保存版本','Unsupported Git configuration. Use the existing Git workflow to commit.'));
	}
	const head=(await fs.readFile(path.join(gitdir,'HEAD'),'utf8')).trim();
	const detached=(historyOnly || graphState==='detached' || graphState==='rebase') && /^[a-f0-9]{40}$/u.test(head);
	const branch=detached?'HEAD':head.match(/^ref: refs\/heads\/(.+)$/u)?.[1];
	if(!branch || !safeRef('refs/heads/'+branch))throw new Error(tr('不支持的 HEAD 或分支路径','Unsupported HEAD or branch path'));
	const index=path.join(gitdir,'index');
	const entries=!historyOnly && await statIfPresent(index)
		? verifyIndex(await fs.readFile(index),(graphState && graphState!=='detached') || merging,scope==='scoped') : undefined;
	// A staged removal or replacement of a gitlink no longer appears in the index.
	if(scope==='scoped'){
		const raw=await gitResult(dir,['diff','--cached','--raw','--no-renames','--no-ext-diff','--ignore-submodules=none','-z','--']);
		const fields=raw.stdout.toString('utf8').split('\0'),submodules=new Set(entries?.submodules),staged:string[]=[];
		for(let i=0;i+1<fields.length;i+=2){
			const file=fields[i+1]!;
			staged.push(file);
			if(fields[i]!.startsWith(':160000 '))submodules.add(file);
		}
		const restrictions=await inspectDirectories(dir,entries?.tracked??new Set(),[...submodules]);
		for(const item of restrictions){
			if(item.kind==='nested' && staged.some(file=>within(file,item.path) || within(item.path,file)))item.staged=true;
		}
		return {branch,restrictions};
	}
	if(scope==='strict')await checkTree(dir,false);
	if(merging===true && !/^[0-9a-f]{40}$/u.test((await fs.readFile(path.join(gitdir,'MERGE_HEAD'),'utf8')).trim()))
		throw new Error(tr('仅支持双亲合并','Only two-parent merges are supported'));
	return {branch,restrictions:[]};
}
