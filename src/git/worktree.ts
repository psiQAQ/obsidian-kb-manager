import * as fs from 'node:fs/promises';
import * as path from 'node:path';
import {statIfPresent} from '../fs/paths.ts';
import {fromEnglish,tr} from '../i18n.ts';
import {attributePolicies,attributesPath} from './markdown-attributes.ts';
import {gitResult} from './network-native.ts';

export interface RestrictedPath {path:string;kind:'nested'|'submodule';staged?:true}

export function restrictionMessage(item:RestrictedPath){
	if(item.staged)return tr('嵌套仓库路径已有暂存内容，请用 Git 处理后再提交：','Resolve staged content under this nested repository in Git before committing: ')+item.path;
	return (item.kind==='submodule'
		?tr('父库含子模块，插件仅可读取：','Submodule present, repository is read-only: ')
		:tr('嵌套仓库，已排除暂存、提交和工作区写入：','Nested repository excluded from staging, commits and worktree writes: '))+item.path;
}

export function assertWritablePaths(restrictions:readonly RestrictedPath[],files:Iterable<string>=[]){
	const selected=[...files];
	for(const item of restrictions){
		if(item.kind==='submodule' || selected.some(file=>within(file,item.path) || within(item.path,file)))
			throw new Error(restrictionMessage(item));
	}
}

export function commitRestriction(restrictions:readonly RestrictedPath[]){
	return restrictions.find(item=>item.kind==='submodule' || item.staged);
}

const pathKey=(file:string)=>process.platform==='linux'?file:file.normalize('NFC').toLowerCase();
export function within(file:string,root:string){
	const name=pathKey(file),prefix=pathKey(root);
	return name===prefix || name.startsWith(prefix+'/');
}

export async function supportedAttributes(file:string){
	const stat=await fs.lstat(file);
	return stat.isFile() && stat.nlink===1 && attributePolicies.some(p=>p.length===stat.size) && attributePolicies.includes(await fs.readFile(file,'utf8'));
}

/** Ask Git about whole directory boundaries in batches. An indexed descendant always takes precedence. */
export async function inspectDirectories(dir:string,tracked:Set<string>,submodules:string[]){
	const restrictions:RestrictedPath[]=submodules.map(file=>({path:file,kind:'submodule'}));
	const trackedDirs=new Set<string>(),modules=new Set(submodules.map(pathKey));
	for(const file of tracked){
		const parts=file.split('/');let parent='';
		for(const part of parts.slice(0,-1)){
			parent=parent?parent+'/'+part:part;trackedDirs.add(pathKey(parent));
		}
	}
	let parents=[''];
	while(parents.length){
		const next:string[]=[],untracked:string[]=[];
		for(const parent of parents){
			const entries=await fs.readdir(path.join(dir,parent),{withFileTypes:true});
			if(parent && entries.some(e=>e.name.toLowerCase()==='.git')){
				restrictions.push({path:parent,kind:'nested'});continue;
			}
			for(const entry of entries){
				const name=entry.name.toLowerCase(),file=parent?parent+'/'+entry.name:entry.name;
				if(!parent && name==='.git' || modules.has(pathKey(file)))continue;
				if(!parent && entry.name===attributesPath && await supportedAttributes(path.join(dir,file)))continue;
				if(!parent && name==='.gitmodules' && modules.size && entry.isFile())continue;
				if(entry.isSymbolicLink() || (!entry.isFile() && !entry.isDirectory()) || ['.gitattributes','.gitmodules'].includes(name))
					throw new Error(tr('特殊仓库路径：','Unsupported repository path: ')+file);
				if(entry.isDirectory())(trackedDirs.has(pathKey(file))?next:untracked).push(file);
			}
		}
		if(untracked.length){
			// A trailing slash can match "dir/*" even when Git keeps the directory itself visible.
			const paths=untracked.map(file=>'./'+file);
			const result=await gitResult(dir,['check-ignore','--no-index','--stdin','-z'],{stdin:paths.join('\0')+'\0',allowedExitCodes:[0,1]});
			const ignored=new Set(result.stdout.toString('utf8').split('\0'));
			for(const [i,file] of untracked.entries())if(!ignored.has(paths[i]!))next.push(file);
		}
		parents=next;
	}
	return restrictions.sort((a,b)=>Buffer.compare(Buffer.from(a.path),Buffer.from(b.path)));
}

/** Check every existing ancestor, even when the leaf Git is about to create does not exist. */
export async function verifyWorkingFile(dir:string,file:string){
	if(path.win32.isAbsolute(file) || /[\\:\0]/u.test(file) || file.split('/').some(p=>!p || p==='.' || p==='..' || p.toLowerCase()==='.git'))
		throw new Error(fromEnglish('Invalid worktree path','工作区路径无效'));
	let target=dir;
	const parts=file.split('/');
	for(const [i,part] of parts.entries()){
		target=path.join(target,part);
		const stat=await statIfPresent(target);
		if(!stat)return;
		if(stat.isSymbolicLink() || (stat.isFile() && stat.nlink!==1))
			throw new Error(fromEnglish('Linked worktree file: ','工作区文件有外部链接：')+file);
		if(stat.isDirectory() && await statIfPresent(path.join(target,'.git')))
			throw new Error(restrictionMessage({kind:'nested',path:parts.slice(0,i+1).join('/')}));
		if(i===parts.length-1?!stat.isFile():!stat.isDirectory())
			throw new Error(tr('工作区路径类型不符：','Unexpected worktree path type: ')+file);
		if(stat.isDirectory() && await statIfPresent(path.join(target,attributesPath)))
			throw new Error(tr('特殊仓库路径：','Unsupported repository path: ')+parts.slice(0,i+1).join('/')+'/'+attributesPath);
	}
}
