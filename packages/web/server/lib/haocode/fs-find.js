// Project file search behind `GET /api/fs/find`, the route the composer's `@`
// picker reads.
//
// Git decides what belongs to the project when the directory is a work tree:
// tracked files plus untracked files that are not ignored. A directory that is
// not a work tree falls back to a bounded filesystem walk. Matching is
// case-insensitive and ranked by where the query hits (file name first, then
// the path, then a subsequence), with shorter paths first inside one rank.

import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 500;
const MAX_WALK_ENTRIES = 20_000;
const MAX_WALK_DEPTH = 16;
const GIT_TIMEOUT_MS = 10_000;
const GIT_MAX_BUFFER_BYTES = 64 * 1024 * 1024;
const SKIPPED_DIRECTORIES = new Set([
  '.cache',
  '.git',
  '.next',
  '.nuxt',
  '.turbo',
  '.venv',
  '__pycache__',
  'build',
  'coverage',
  'dist',
  'node_modules',
  'out',
  'target',
  'vendor',
]);

const toPosix = (value) => value.split(path.sep).join('/');

const gitFilePaths = async (directory) => {
  const { stdout } = await execFileAsync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard'], {
    cwd: directory,
    maxBuffer: GIT_MAX_BUFFER_BYTES,
    timeout: GIT_TIMEOUT_MS,
  });
  return stdout.split('\0').filter(Boolean);
};

// Files plus every directory a file lives in, so a `type: 'directory'` search
// has something to match.
const entriesFromGit = (filePaths) => {
  const seen = new Map();
  for (const filePath of filePaths) {
    const normalized = toPosix(filePath);
    seen.set(normalized, 'file');
    const segments = normalized.split('/');
    for (let index = 1; index < segments.length; index += 1) {
      const directoryPath = segments.slice(0, index).join('/');
      if (!seen.has(directoryPath)) seen.set(directoryPath, 'directory');
    }
  }
  return [...seen].map(([entryPath, type]) => ({ path: entryPath, type }));
};

const walkEntries = async (directory) => {
  const entries = [];
  const queue = [{ relative: '', depth: 0 }];
  while (queue.length > 0 && entries.length < MAX_WALK_ENTRIES) {
    const { relative, depth } = queue.shift();
    let dirents;
    try {
      dirents = await fs.readdir(path.join(directory, relative), { withFileTypes: true });
    } catch {
      continue;
    }
    for (const dirent of dirents) {
      if (entries.length >= MAX_WALK_ENTRIES) break;
      // A symlink can point at an ancestor and turn the walk into a loop.
      if (dirent.isSymbolicLink()) continue;
      const childRelative = relative ? `${relative}/${dirent.name}` : dirent.name;
      if (dirent.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(dirent.name)) continue;
        entries.push({ path: childRelative, type: 'directory' });
        if (depth + 1 < MAX_WALK_DEPTH) queue.push({ relative: childRelative, depth: depth + 1 });
        continue;
      }
      if (dirent.isFile()) entries.push({ path: childRelative, type: 'file' });
    }
  }
  return entries;
};

const listEntries = async (directory) => {
  try {
    return entriesFromGit(await gitFilePaths(directory));
  } catch {
    // Not a work tree, no git binary, or git refused the directory.
    return walkEntries(directory);
  }
};

const score = (entryPath, query) => {
  if (!query) return 1;
  const lower = entryPath.toLowerCase();
  const name = lower.slice(lower.lastIndexOf('/') + 1);
  if (name.startsWith(query)) return 100 - name.length;
  const nameIndex = name.indexOf(query);
  if (nameIndex >= 0) return 80 - nameIndex;
  const pathIndex = lower.indexOf(query);
  if (pathIndex >= 0) return 60 - Math.min(pathIndex, 50);
  let matched = 0;
  for (let index = 0; index < lower.length && matched < query.length; index += 1) {
    if (lower[index] === query[matched]) matched += 1;
  }
  return matched === query.length ? 40 : 0;
};

const compare = (left, right) => (
  right.score - left.score
  || left.path.length - right.path.length
  || (left.path < right.path ? -1 : left.path > right.path ? 1 : 0)
);

// A tracked file that was deleted from the work tree is still in git's index;
// offering it would hand the composer a path that cannot be read.
const stillExists = async (directory, entry) => {
  try {
    await fs.stat(path.join(directory, entry.path));
    return true;
  } catch {
    return false;
  }
};

export const findProjectFiles = async ({ directory, query = '', type = null, limit = DEFAULT_LIMIT }) => {
  const normalizedQuery = String(query ?? '').trim().toLowerCase();
  const requestedType = type === 'file' || type === 'directory' ? type : null;
  const requestedLimit = Number.isFinite(Number(limit)) && Number(limit) > 0
    ? Math.min(Math.floor(Number(limit)), MAX_LIMIT)
    : DEFAULT_LIMIT;
  const entries = (await listEntries(directory))
    .filter((entry) => !requestedType || entry.type === requestedType)
    .map((entry) => ({ ...entry, score: score(entry.path, normalizedQuery) }))
    .filter((entry) => entry.score > 0)
    .sort(compare);
  const found = [];
  // One extra round so deleted paths in the index do not shorten the answer.
  const candidates = entries.slice(0, requestedLimit * 2);
  const exists = await Promise.all(candidates.map((entry) => stillExists(directory, entry)));
  for (const [index, entry] of candidates.entries()) {
    if (found.length >= requestedLimit) break;
    if (exists[index]) found.push({ path: entry.path, type: entry.type });
  }
  return found;
};
