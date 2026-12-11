import { afterEach, describe, expect, test } from 'bun:test';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';

import { findProjectFiles } from './fs-find.js';

const execFileAsync = promisify(execFile);
const roots = [];

afterEach(async () => {
  while (roots.length) await fs.rm(roots.pop(), { recursive: true, force: true });
});

const createProject = async (files) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hao-work-fs-find-'));
  roots.push(root);
  for (const [relative, contents] of Object.entries(files)) {
    const target = path.join(root, relative);
    await fs.mkdir(path.dirname(target), { recursive: true });
    await fs.writeFile(target, contents);
  }
  return root;
};

const paths = (entries) => entries.map((entry) => entry.path);

describe('findProjectFiles', () => {
  test('ranks a file name match above a path match and a scattered one', async () => {
    const project = await createProject({
      'readme.md': '',
      'docs/guide/readme-old.md': '',
      'src/readme/intro.md': '',
      'src/r-e-a-d-m-e.txt': '',
      'src/unrelated.js': '',
    });

    const found = await findProjectFiles({ directory: project, query: 'README', type: 'file' });

    expect(found).toEqual([
      { path: 'readme.md', type: 'file' },
      { path: 'docs/guide/readme-old.md', type: 'file' },
      { path: 'src/readme/intro.md', type: 'file' },
      { path: 'src/r-e-a-d-m-e.txt', type: 'file' },
    ]);
  });

  test('offers the directories its files live in', async () => {
    const project = await createProject({
      'src/nested/deep.js': '',
      'src/app.js': '',
      'top.js': '',
    });

    expect(await findProjectFiles({ directory: project, query: '', type: 'directory' })).toEqual([
      { path: 'src', type: 'directory' },
      { path: 'src/nested', type: 'directory' },
    ]);
    expect(await findProjectFiles({ directory: project, query: 'nested' })).toEqual([
      { path: 'src/nested', type: 'directory' },
      { path: 'src/nested/deep.js', type: 'file' },
    ]);
  });

  test('stops at the requested number of matches', async () => {
    const project = await createProject({ 'a/one.ts': '', 'b/two.ts': '', 'c/three.ts': '' });

    expect(paths(await findProjectFiles({ directory: project, query: '.ts', type: 'file', limit: 2 }))).toEqual(['a/one.ts', 'b/two.ts']);
    expect(paths(await findProjectFiles({ directory: project, query: '.ts', type: 'file', limit: 1 }))).toEqual(['a/one.ts']);
    // A limit that is not a positive number leaves the default in place.
    expect(paths(await findProjectFiles({ directory: project, query: '.ts', type: 'file', limit: 0 }))).toHaveLength(3);
    expect(paths(await findProjectFiles({ directory: project, query: '.ts', type: 'file', limit: 'many' }))).toHaveLength(3);
  });

  test('lets git decide what belongs to the project', async () => {
    const project = await createProject({
      'tracked.txt': 'kept',
      '.gitignore': '*.log\nignored-dir/\n',
      'debug.log': 'ignored',
      'ignored-dir/inside.txt': 'ignored',
      'fresh.txt': 'untracked but not ignored',
    });
    await execFileAsync('git', ['init', '-q'], { cwd: project });
    await execFileAsync('git', ['add', 'tracked.txt', '.gitignore'], { cwd: project });
    // A tracked file deleted from the work tree is still in git's index, and
    // the composer cannot read it.
    await fs.rm(path.join(project, 'tracked.txt'));

    const found = await findProjectFiles({ directory: project, query: '', type: 'file' });

    expect(paths(found).sort()).toEqual(['.gitignore', 'fresh.txt']);
  });

  test('walks a directory that is not a work tree without following links or build output', async () => {
    const project = await createProject({
      'src/app.js': '',
      'node_modules/pkg/app.js': '',
      'dist/app.js': '',
    });
    await fs.symlink(project, path.join(project, 'src', 'loop'), 'dir');

    const found = await findProjectFiles({ directory: project, query: 'app.js', type: 'file' });

    expect(paths(found)).toEqual(['src/app.js']);
  });
});
