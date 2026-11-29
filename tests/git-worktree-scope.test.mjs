import test from 'node:test';
import assert from 'node:assert/strict';
import * as fs from 'node:fs/promises';
import path from 'node:path';
import {execFileSync} from 'node:child_process';
import {previewVersion,saveVersion,history} from '../src/git/versions.ts';
import {changeIndex,fileComparison} from '../src/git/index-actions.ts';
import {changePlan,applyChange} from '../src/git/network.ts';
import {advancedPreview,applyAdvanced} from '../src/git/history-advanced.ts';
import {historyWorktree,readGraphPage,snapshotHistory} from '../src/git/history-graph.ts';
import {compareHistory} from '../src/git/index-history.ts';
import {vaultDisk} from './fixtures/vault-disk.mjs';
import {defaults,discover,newIdentity,writeIdentity} from '../src/kb/catalog.ts';
import {registerVaultLibrary} from '../src/registry/discovery.ts';
import {readRepositoryIdentity,writeRepositoryIdentity} from '../src/git/identity.ts';

const git=(dir,...args)=>execFileSync('git',['--no-optional-locks','-C',dir,...args],{windowsHide:true,encoding:'utf8'}).trimEnd();
async function init(dir){
	await fs.mkdir(dir,{recursive:true});
	git(dir,'init','-q','--template=','-b','main');
	for(const [key,value] of [['core.autocrlf','false'],['user.name','Tester'],['user.email','qa@example.invalid']])git(dir,'config',key,value);
	await fs.writeFile(path.join(dir,'note.md'),'original\n');
	git(dir,'add','note.md');git(dir,'commit','-qm','initial');
}
async function fixture(t){
	const root=path.resolve('.tmp');
	await fs.mkdir(root,{recursive:true});
	const dir=await fs.mkdtemp(path.join(root,'worktree-scope-'));
	t.after(()=>fs.rm(dir,{recursive:true,force:true,maxRetries:5,retryDelay:100}));
	await init(dir);
	return dir;
}
const files=preview=>preview.changes.map(item=>item.file);
const write=(dir,file,contents)=>fs.writeFile(path.join(dir,file),contents);
async function childState(dir){
	return [git(dir,'rev-parse','HEAD'),await fs.readFile(path.join(dir,'.git/index')),
		git(dir,'status','--porcelain=v1'),await fs.readFile(path.join(dir,'note.md'))];
}

test('VS Code merge-base metadata allows change and history previews while other keys still require review',async t=>{
	const dir=await fixture(t),head=git(dir,'rev-parse','HEAD');
	git(dir,'config','branch.main.vscode-merge-base','origin/main');
	git(dir,'config','branch.topic/notes.vscode-merge-base','origin/main');
	assert.deepEqual(files(await previewVersion(dir)),[]);
	await write(dir,'note.md','edited note\n');
	assert.deepEqual(files(await previewVersion(dir)),['note.md']);
	const snapshot=await snapshotHistory(dir);
	assert.equal(snapshot.head,head);
	assert.equal((await readGraphPage(dir,snapshot.tips,0,5))[0].oid,head);
	for(const key of ['branch.main.vscode-other','branch.main.mergeoptions','core.hookspath']){
		git(dir,'config',key,'unknown');
		const review=/手动核对的 Git 配置|Git configuration that needs manual review/u;
		await assert.rejects(previewVersion(dir),review);
		await assert.rejects(snapshotHistory(dir),review);
		git(dir,'config','--unset',key);
	}
});

test('ignored repository stays untouched through preview, staging and commit',async t=>{
	const vault=await fixture(t),dir=path.join(vault,'Notes'),disk=vaultDisk(vault,'.test-config');
	const cache='tools/arbitrary-output',child=path.join(dir,cache,'generator');
	await init(dir);
	await write(dir,'kb.toml',writeIdentity('version = 1\n',newIdentity('Notes','',{id:'llm-wiki',version:'1'})));
	await registerVaultLibrary(disk,defaults,'Notes');
	await write(dir,'.gitignore','/'+cache+'/\n/kb.toml\n');git(dir,'add','.gitignore');git(dir,'commit','-qm','ignore build output');
	await init(child);await write(child,'note.md','staged');git(child,'add','note.md');await write(child,'note.md','working');
	const before=await childState(child);
	assert.deepEqual(files(await previewVersion(dir)),[]);
	await write(dir,'note.md','parent edit');
	const working=await previewVersion(dir);
	assert.deepEqual(files(working),['note.md']);
	const lock=path.join(dir,'.git/index.lock'),index=await fs.readFile(path.join(dir,'.git/index'));
	await fs.writeFile(lock,'external lock',{flag:'wx'});
	await assert.rejects(previewVersion(dir),/index.lock/);
	await assert.rejects(changeIndex(dir,working,'stage',['note.md']),/index.lock/);
	await assert.rejects(saveVersion(dir,working,'locked'),/index.lock/);
	assert.deepEqual(await fs.readFile(path.join(dir,'.git/index')),index);
	assert.equal(await fs.readFile(lock,'utf8'),'external lock');await fs.unlink(lock);
	await changeIndex(dir,working,'stage',['note.md']);
	const staged=await previewVersion(dir);assert.ok(staged.staged);
	await saveVersion(dir,staged,'parent only');
	assert.equal(git(dir,'diff-tree','--no-commit-id','--name-only','-r','HEAD'),'note.md');
	assert.deepEqual(files(await previewVersion(dir)),[]);
	assert.equal(await historyWorktree(dir),undefined);
	assert.deepEqual(await childState(child),before);
	assert.deepEqual((await discover(disk,defaults)).map(lib=>[lib.location,lib.git]),[['Notes','local']]);
});

test('tracked paths survive later ignores and nested negation follows Git',async t=>{
	const dir=await fixture(t),nested=path.join(dir,'drafts');
	await fs.mkdir(nested);await write(dir,'drafts/old.md','seed');git(dir,'add','drafts/old.md');git(dir,'commit','-qm','track first');
	await write(dir,'.gitignore','drafts/\n');git(dir,'add','.gitignore');git(dir,'commit','-qm','ignore directory');
	await write(dir,'drafts/old.md','longer edit');
	for(const state of ['M','D']){
		if(state==='D')await fs.unlink(path.join(nested,'old.md'));
		const p=await previewVersion(dir);
		assert.deepEqual(files(p),['drafts/old.md']);assert.equal(p.changes[0].work===0,state==='D');
		assert.equal(git(dir,'status','--porcelain').trim(),state+' drafts/old.md');
		await changeIndex(dir,p,'stage',['drafts/old.md']);
		const staged=await previewVersion(dir);assert.ok(staged.staged);
		assert.equal(git(dir,'diff','--cached','--name-status'),state+'\tdrafts/old.md');
		await changeIndex(dir,staged,'unstage',['drafts/old.md']);
	}
	await fs.mkdir(path.join(dir,'notes'));await write(dir,'notes/.gitignore','*.md\n!keep.md\n');
	await write(dir,'notes/keep.md','keep');await write(dir,'notes/skip.md','skip');
	await fs.mkdir(path.join(dir,'out','kept'),{recursive:true});await write(dir,'out/kept/visible.md','keep');
	await write(dir,'.gitignore','drafts/\nout/*\n!out/kept/\n');
	assert.deepEqual(files(await previewVersion(dir)),git(dir,'status','--porcelain','-uall').split('\n').map(row=>row.slice(3)).sort());
	await init(path.join(dir,'out','kept','repo'));
	assert.deepEqual((await previewVersion(dir)).restrictions,[{path:'out/kept/repo',kind:'nested'}]);
});

test('visible embedded repository is excluded from staging while the parent remains writable',async t=>{
	const dir=await fixture(t),child=path.join(dir,'vendor');
	await init(child);await write(dir,'note.md','parent');
	const p=await previewVersion(dir);
	assert.deepEqual(files(p),['note.md']);assert.deepEqual(p.restrictions,[{path:'vendor',kind:'nested'}]);
	assert.equal((await fileComparison(dir,p,'note.md',false)).after.toString(),'parent');
	assert.ok((await history(dir)).entries.length);
	await assert.rejects(changeIndex(dir,p,'stage',['vendor']),/vendor/u);
	await saveVersion(dir,p,'smart commit');
	assert.equal(git(dir,'diff-tree','--no-commit-id','-r','--name-only','HEAD'),'note.md');
});

test('a nested checkout over indexed paths cannot hide staged content in a parent commit',async t=>{
	const dir=await fixture(t),vendor=path.join(dir,'vendor');
	await fs.mkdir(vendor);await write(vendor,'tracked.md','parent original');
	git(dir,'add','vendor/tracked.md');git(dir,'commit','-qm','tracked path');
	await write(vendor,'tracked.md','parent staged');git(dir,'add','vendor/tracked.md');
	await init(vendor);await write(dir,'note.md','other edit');const head=git(dir,'rev-parse','HEAD');
	const p=await previewVersion(dir);
	assert.deepEqual(files(p),['note.md']);assert.equal(p.restrictions[0].path,'vendor');
	await assert.rejects(saveVersion(dir,p,'must not publish hidden staged content'),/vendor/);
	assert.equal(git(dir,'rev-parse','HEAD'),head);assert.equal(git(dir,'show',':vendor/tracked.md'),'parent staged');
});

test('submodule index is read-only while parent changes and history remain readable',async t=>{
	const dir=await fixture(t),child=path.join(dir,'component');
	await init(child);
	git(dir,'update-index','--add','--cacheinfo','160000',git(child,'rev-parse','HEAD'),'component');
	await write(dir,'.gitmodules','[submodule "component"]\n\tpath = component\n\turl = https://example.invalid/component\n');
	git(dir,'add','.gitmodules');git(dir,'commit','-qm','register component');
	git(dir,'config','submodule.component.active','true');git(dir,'config','submodule.component.url','https://example.invalid/component');
	git(dir,'submodule','absorbgitdirs','--','component');
	await write(dir,'note.md','parent');
	const p=await previewVersion(dir),head=git(dir,'rev-parse','HEAD'),index=await fs.readFile(path.join(dir,'.git/index'));
	assert.deepEqual(p.restrictions,[{path:'component',kind:'submodule'}]);assert.deepEqual(files(p),['note.md']);
	assert.equal((await fileComparison(dir,p,'note.md',false)).after.toString(),'parent');
	assert.equal((await history(dir)).entries[0].oid,head);
	assert.deepEqual((await compareHistory(dir,{kind:'commit',oid:head},{kind:'working'})).map(item=>item.file),['note.md']);
	await assert.rejects(changeIndex(dir,p,'stage',['note.md']),/component/);
	await assert.rejects(saveVersion(dir,p,'blocked'),/component/);
	const identity=await readRepositoryIdentity(dir);
	await assert.rejects(writeRepositoryIdentity(dir,identity,{...identity.local,name:'Blocked'}),/component/);
	assert.deepEqual(await fs.readFile(path.join(dir,'.git/index')),index);assert.equal(git(dir,'rev-parse','HEAD'),head);
	git(dir,'rm','--cached','component');
	const removed=await previewVersion(dir);
	assert.deepEqual(removed.restrictions,p.restrictions);
	await assert.rejects(saveVersion(dir,removed,'removed gitlink'),/component/);
});

test('switch and restore recheck an ignored write destination after preview',async t=>{
	const dir=await fixture(t);
	await write(dir,'.gitignore','/build/\n/outside/\n');git(dir,'add','.gitignore');git(dir,'commit','-qm','ignore');
	const parent=path.join(dir,'build','session'),file='build/session/new.md';
	git(dir,'switch','-qc','incoming');await fs.mkdir(parent,{recursive:true});await write(dir,file,'incoming');
	git(dir,'add','-f',file);git(dir,'commit','-qm','incoming file');const oid=git(dir,'rev-parse','HEAD');
	git(dir,'switch','-q','main');const before=git(dir,'rev-parse','HEAD');
	await init(path.join(dir,'build','cache'));
	const sw=await changePlan(dir,'refs/heads/incoming'),restore=await advancedPreview(dir,{action:'restore',oid,file});
	const outside=path.join(dir,'outside');await fs.mkdir(outside);
	await fs.symlink(outside,parent,process.platform==='win32'?'junction':'dir');
	for(const action of [()=>applyChange(dir,sw,'switch','ff-only'),()=>applyChange(dir,sw,'pull','ff-only'),()=>applyAdvanced(dir,restore)]){
		await assert.rejects(action,/build/u);assert.equal(git(dir,'rev-parse','HEAD'),before);
		assert.deepEqual(await fs.readdir(outside),[]);
	}
	await fs.unlink(parent);await init(parent);
	await assert.rejects(applyChange(dir,sw,'switch','ff-only'),/build/u);
	await assert.rejects(applyAdvanced(dir,restore),/build/u);
	assert.equal(git(dir,'rev-parse','HEAD'),before);
});

test('an existing ignored file cannot be overwritten by restore',async t=>{
	const dir=await fixture(t);
	await write(dir,'old.md','archived');git(dir,'add','old.md');git(dir,'commit','-qm','old');
	const oid=git(dir,'rev-parse','HEAD');
	git(dir,'rm','old.md');await write(dir,'.gitignore','/old.md\n');git(dir,'add','.gitignore');git(dir,'commit','-qm','ignore old file');
	const plan=await advancedPreview(dir,{action:'restore',oid,file:'old.md'});
	await write(dir,'old.md','private working copy');
	await assert.rejects(applyAdvanced(dir,plan),/old\.md/);
	assert.equal(await fs.readFile(path.join(dir,'old.md'),'utf8'),'private working copy');
	assert.equal(git(dir,'ls-files','old.md'),'');
});
