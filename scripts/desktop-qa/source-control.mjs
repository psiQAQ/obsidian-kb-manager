import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, relative, resolve } from 'node:path';
import { newIdentity, writeIdentity } from '../../src/kb/catalog.ts';
import { json, launchDesktop, pluginId, prepareRun, trustFixture, until, workspaceScratch } from '../desktop-qa-host.mjs';

const [directory, revision] = process.argv.slice(2);
assert(directory && /^[a-f0-9]{7,40}$/u.test(revision ?? ''), 'Pass the built plugin directory and its source commit');
assert.equal(process.platform, 'win32', 'This test requires Obsidian for Windows');
const executable = process.env.KB_QA_OBSIDIAN ?? join(process.env.LOCALAPPDATA, 'Programs', 'Obsidian', 'Obsidian.exe');
const library = 'Notes';
const fixture = await prepareRun(await workspaceScratch(), { label: 'source-control', artifact: resolve(directory), libraries: [library] });
const parent = join(fixture.vault, library);
const cache = 'scratch-renderer';
const child = join(parent, cache, 'engine');
const identity = newIdentity(library, '', { id: 'directory', version: '1' });
const note = 'Observation.md';
const oldLine = 'Original desktop observation.';
const newLine = 'Revised desktop observation.';
const original = '# Observation\n\n' + oldLine + '\n';
const revised = original.replace(oldLine, newLine);
const baselineMessage = 'Baseline notes';
const commitMessage = 'Revise desktop observation';
const report = { revision, pluginVersion: fixture.manifest.version };
const receipt = join(fixture.run, 'source-control.json');
process.stdout.write('Source control desktop QA: ' + fixture.run + '\n');

// A Git environment inherited from a hook or another checkout can override -C.
const gitEnv = Object.fromEntries(Object.entries(process.env).filter(([key]) => !/^GIT_/iu.test(key)));
gitEnv.GIT_CONFIG_GLOBAL = join(fixture.run, 'isolated.gitconfig');
gitEnv.GIT_CONFIG_NOSYSTEM = '1';
function git(cwd, ...args) {
	return execFileSync('git', ['--no-optional-locks', '-C', cwd, ...args], { env: gitEnv, encoding: 'utf8', windowsHide: true });
}

async function seedRepositories() {
	await mkdir(child, { recursive: true });
	await writeFile(gitEnv.GIT_CONFIG_GLOBAL, '[user]\n\tname = Desktop QA\n\temail = qa@example.invalid\n');
	git(child, 'init', '--template=', '-b', 'main');
	const engine = join(child, 'engine.txt');
	await writeFile(engine, 'baseline\n');
	git(child, 'add', '--', 'engine.txt');
	git(child, 'commit', '-m', 'Child baseline');
	await writeFile(engine, 'staged\n');
	git(child, 'add', '--', 'engine.txt');
	await writeFile(engine, 'unstaged\n');
	await writeFile(join(child, 'untracked.txt'), 'untracked\n');

	git(parent, 'init', '--template=', '-b', 'main');
	git(parent, 'config', 'branch.main.vscode-merge-base', 'origin/main');
	await writeFile(join(parent, 'kb.toml'), writeIdentity('version = 1\n', identity));
	await writeFile(join(parent, '.gitignore'), '/kb.toml\n/.log/\n/' + cache + '/\n');
	await writeFile(join(parent, note), original);
	git(parent, 'add', '--', '.gitignore', note);
	git(parent, 'commit', '-m', baselineMessage);
	assert.equal(git(parent, 'check-ignore', '--', cache + '/engine/').trimEnd(), cache + '/engine/');
	assert.equal(git(parent, 'status', '--porcelain=v1', '-uall'), '');
	return git(parent, 'rev-parse', 'HEAD').trimEnd();
}

async function childSnapshot() {
	const head = git(child, 'rev-parse', 'HEAD').trimEnd();
	const status = git(child, 'status', '--porcelain=v1', '-uall').trimEnd();
	const files = {};
	// Include the raw index, refs, objects and untracked files as well as the tracked working copy.
	for (const entry of await readdir(child, { recursive: true, withFileTypes: true })) {
		if (entry.isDirectory()) continue;
		assert(entry.isFile(), 'Unexpected child repository entry: ' + entry.name);
		const path = join(entry.parentPath, entry.name);
		files[relative(child, path)] = createHash('sha256').update(await readFile(path)).digest('hex');
	}
	return { head, status, files };
}

let desktop;
const observe = (label, fn, ...args) => until(() => desktop.evaluate(fn, ...args), label, 20000);
function click(selector, label) {
	return observe(label ?? selector, (selector, label) => {
		const button = [...document.querySelectorAll(selector)].find(button =>
			button.checkVisibility() && !button.disabled && (label === null || button.textContent.trim() === label));
		if (button) { button.click(); return true; }
	}, selector, label ?? null);
}
async function openChanges() {
	await desktop.evaluate(async (id, libraryId) => {
		const view = await window.app.plugins.getPlugin(id).openManager();
		await view.showLibrary(libraryId, 'changes');
	}, pluginId, identity.id);
}
async function checkChanges(staged, working) {
	const paths = await observe('staged and working tree paths', (stagedCount, workingCount) => {
		const panel = document.querySelector('.kb-library-git');
		const error = panel?.querySelector('.kb-git-error');
		if (error) throw Error(error.textContent);
		const sections = [...panel?.querySelectorAll('details') ?? []];
		function pathsIn(label) {
			const section = sections.find(el => el.querySelector(':scope > summary')?.textContent === label);
			return section && [...section.querySelectorAll('.kb-workspace-file')].map(el => el.dataset.path);
		}
		const staged = pathsIn('Staged changes (' + stagedCount + ')');
		const working = pathsIn('Working tree changes (' + workingCount + ')');
		if (staged && working) return { staged, working };
	}, staged.length, working.length);
	assert.deepEqual(paths, { staged, working });
	return paths;
}

async function exercisePanel(baseline, childBefore) {
	await openChanges();
	report.cleanBefore = await checkChanges([], []);
	await desktop.evaluate(async (path, before, after) => {
		const file = window.app.vault.getFileByPath(path);
		if (!file || await window.app.vault.read(file) !== before) throw Error('Unexpected fixture note: ' + path);
		await window.app.vault.modify(file, after);
	}, library + '/' + note, original, revised);
	await openChanges();
	report.modified = await checkChanges([], [note]);
	await click('.kb-workspace-file-name');
	report.diff = await observe('visible removed and added lines', () => {
		const lines = kind => [...document.querySelectorAll('.kb-diff-' + kind + ' code')]
			.filter(el => el.checkVisibility()).map(el => el.textContent);
		const removed = lines('removed'), added = lines('added');
		if (removed.length && added.length) return { removed, added };
	});
	assert.deepEqual(report.diff, { removed: [oldLine], added: [newLine] });

	await openChanges();
	await checkChanges([], [note]);
	await click('.kb-workspace-file button[aria-label="Stage · ' + note + '"]');
	await click('.modal button', 'Stage whole files');
	report.staged = await checkChanges([note], []);
	assert.equal(git(parent, 'rev-parse', 'HEAD').trimEnd(), baseline);
	assert.equal(git(parent, 'diff', '--cached', '--name-only').trimEnd(), note);
	assert.equal(git(parent, 'show', ':' + note), revised);
	assert.deepEqual(await childSnapshot(), childBefore, 'Staging changed the ignored child repository');

	await desktop.evaluate(message => {
		const field = document.querySelector('.kb-workspace-commit textarea');
		field.value = message;
		field.dispatchEvent(new Event('input', { bubbles: true }));
	}, commitMessage);
	await click('.kb-workspace-commit button', 'Preview commit');
	report.previewFiles = await observe('commit preview', message => {
		const preview = document.querySelector('.kb-commit-preview');
		if (preview?.querySelector('textarea')?.value === message)
			return [...preview.querySelectorAll('.kb-commit-file-list li span:first-child')].map(el => el.textContent);
	}, commitMessage);
	assert.deepEqual(report.previewFiles, [note]);
	await click('.kb-commit-preview button', 'Commit staged changes');
	const head = await observe('commit receipt', () =>
		document.querySelector('.kb-commit-preview')?.innerText.match(/Committed ([0-9a-f]{40})/u)?.[1]);
	assert.equal(git(parent, 'rev-parse', 'HEAD').trimEnd(), head);
	for (const type of ['rawKeyDown', 'keyUp'])
		await desktop.call('Input.dispatchKeyEvent', { type, key: 'Escape', code: 'Escape', windowsVirtualKeyCode: 27 });
	await observe('dismissed commit receipt', () => !document.querySelector('.kb-commit-preview'));
	report.cleanAfter = await checkChanges([], []);

	await click('.kb-library-git button', 'History');
	report.history = await observe('commit history', () => {
		const rows = [...document.querySelectorAll('.kb-history-row')].filter(el => el.checkVisibility());
		if (rows.length) return rows.map(el => ({ oid: el.dataset.oid, subject: el.querySelector('.kb-history-subject')?.textContent }));
	});
	assert.deepEqual(report.history, [{ oid: head, subject: commitMessage }, { oid: baseline, subject: baselineMessage }]);
	await click('.kb-history-row[data-oid="' + head + '"]');
	report.historyFiles = await observe('selected commit files', () => {
		const files = [...document.querySelectorAll('.kb-history-file-name')].filter(el => el.checkVisibility());
		if (files.length) return files.map(el => el.textContent);
	});
	assert.deepEqual(report.historyFiles, [note]);
	assert.equal(git(parent, 'rev-list', '--parents', '-1', head).trimEnd(), head + ' ' + baseline);
	assert.equal(git(parent, 'diff-tree', '--no-commit-id', '--name-status', '-r', head).trimEnd(), 'M\t' + note);
	assert.equal(git(parent, 'show', 'HEAD:' + note), revised);
	assert.equal(git(parent, 'status', '--porcelain=v1', '-uall'), '');
}

try {
	const baseline = await seedRepositories();
	const childBefore = await childSnapshot();
	assert.deepEqual(childBefore.status.split('\n'), ['MM engine.txt', '?? untracked.txt']);
	try {
		desktop = await launchDesktop(fixture, executable);
		await trustFixture(desktop, { requireTrustPrompt: true });
		report.host = await observe('ready workspace', id => window.app.workspace.layoutReady && ({
			obsidian: window.require('electron').ipcRenderer.sendSync('version'),
			plugin: window.app.plugins.getPlugin(id)?.manifest.version,
		}), pluginId);
		assert.equal(report.host.plugin, fixture.manifest.version);
		await exercisePanel(baseline, childBefore);
	} finally {
		await desktop?.close();
	}
	assert.deepEqual(await childSnapshot(), childBefore, 'The ignored child repository changed');
	report.child = { head: childBefore.head, status: childBefore.status, verifiedFiles: Object.keys(childBefore.files).length };
	report.status = 'Passed';
} catch (error) {
	report.status = 'Failed';
	report.error = error.stack;
	throw error;
} finally {
	await json(receipt, report);
	process.stdout.write(report.status + ' ' + receipt + '\n');
}
