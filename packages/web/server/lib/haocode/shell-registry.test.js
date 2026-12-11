import { afterEach, describe, expect, test } from 'bun:test';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { createShellRegistry } from './shell-registry.js';

const roots = [];
const registries = [];

afterEach(async () => {
  while (registries.length) await registries.pop().stopAll();
  while (roots.length) await fs.rm(roots.pop(), { recursive: true, force: true });
});

const createRegistry = async () => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'hao-work-shells-'));
  roots.push(root);
  const registry = createShellRegistry({ outputDir: path.join(root, 'shells'), logger: { warn() {}, error() {} } });
  registries.push(registry);
  return { registry, directory: root };
};

// The command is a string the user's shell runs, so the program text is
// single-quoted for it.
const nodeCommand = (source) => `"${process.execPath}" -e '${source}'`;

const start = (registry, directory, id, command) => registry.start({
  id,
  sessionID: 'ses_1',
  messageID: `msg_${id}`,
  directory,
  command,
});

const waitFor = async (callback, timeoutMs = 3000) => {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const value = await callback();
    if (value) return value;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error('Timed out waiting for a shell registry state.');
};

const isAlive = (pid) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

// The commands below are written for a POSIX shell.
const shellTest = process.platform === 'win32' ? test.skip : test;

describe('shell registry', () => {
  shellTest('captures both streams and the exit code', async () => {
    const { registry, directory } = await createRegistry();

    const { info, whenSettled } = await start(
      registry,
      directory,
      'sh_1',
      nodeCommand('process.stdout.write("out"); process.stderr.write("err"); process.exit(3)'),
    );
    expect(info).toMatchObject({ id: 'sh_1', status: 'running', cwd: directory, command: expect.any(String), metadata: { sessionID: 'ses_1' } });
    expect(info.pid).toBeGreaterThan(0);
    expect(info.time.started).toBeGreaterThan(0);
    expect(info.time.completed).toBeUndefined();

    const settled = await whenSettled;
    expect(settled.info).toMatchObject({ id: 'sh_1', status: 'exited', exit: 3 });
    expect(settled.info.time.completed).toBeGreaterThan(0);
    // Two pipes reach one file, so only the set of bytes is ordered.
    expect(settled.output).toHaveLength(6);
    expect(settled.output.replace('out', '')).toBe('err');
    expect(registry.get('sh_1')).toEqual(settled.info);
    expect(registry.list()).toEqual([settled.info]);
  });

  shellTest('pages output by byte cursor without splitting a character', async () => {
    const { registry, directory } = await createRegistry();
    await (await start(registry, directory, 'sh_2', nodeCommand('process.stdout.write("a😀b")'))).whenSettled;

    // The emoji is four bytes. A three-byte page ends before it, and the next
    // read starts on it.
    const first = await registry.output('sh_2', { cursor: 0, limit: 3 });
    expect(first).toEqual({ output: 'a', cursor: 1, size: 6, truncated: false });
    const second = await registry.output('sh_2', { cursor: first.cursor, limit: 3 });
    expect(second).toEqual({ output: '😀', cursor: 5, size: 6, truncated: false });
    const third = await registry.output('sh_2', { cursor: second.cursor, limit: 3 });
    expect(third).toEqual({ output: 'b', cursor: 6, size: 6, truncated: false });
    const done = await registry.output('sh_2', { cursor: third.cursor });
    expect(done).toEqual({ output: '', cursor: 6, size: 6, truncated: false });

    // A cursor the caller worked out for itself may land inside a character.
    // A page that holds only the rest of that character starts after it, and
    // the cursor leaves those bytes behind.
    expect(await registry.output('sh_2', { cursor: 2, limit: 3 })).toEqual({ output: '', cursor: 5, size: 6, truncated: false });
    expect(await registry.output('sh_2', { cursor: 5, limit: 3 })).toEqual({ output: 'b', cursor: 6, size: 6, truncated: false });
  });

  shellTest('waits for the rest of a character a running command has only started', async () => {
    const { registry, directory } = await createRegistry();

    const { whenSettled } = await start(
      registry,
      directory,
      'sh_8',
      nodeCommand('process.stdout.write(Buffer.from([0xF0, 0x9F])); setTimeout(() => process.stdout.write(Buffer.from([0x98, 0x80])), 400)'),
    );
    await waitFor(async () => (await registry.output('sh_8')).size === 2);
    // Half an emoji is on disk and the rest is on its way.
    expect(await registry.output('sh_8', { cursor: 0 })).toEqual({ output: '', cursor: 0, size: 2, truncated: false });

    await whenSettled;
    expect(await registry.output('sh_8', { cursor: 0 })).toEqual({ output: '😀', cursor: 4, size: 4, truncated: false });
  });

  shellTest('leaves the cursor at the end of a capture that was cut inside a character', async () => {
    const { registry, directory } = await createRegistry();
    // A command that ended on the first half of a four-byte character, as a
    // capture cut at its cap does.
    await (await start(registry, directory, 'sh_9', nodeCommand('process.stdout.write(Buffer.from([0x61, 0xF0, 0x9F]))'))).whenSettled;

    expect(await registry.output('sh_9', { cursor: 0 })).toEqual({ output: 'a', cursor: 3, size: 3, truncated: false });
    expect(await registry.output('sh_9', { cursor: 3 })).toEqual({ output: '', cursor: 3, size: 3, truncated: false });
  });

  shellTest('answers a cursor past the end with an empty page at the end', async () => {
    const { registry, directory } = await createRegistry();
    await (await start(registry, directory, 'sh_3', nodeCommand('process.stdout.write("hello")'))).whenSettled;

    // The reader asks for the size this way before reading the tail.
    expect(await registry.output('sh_3', { cursor: Number.MAX_SAFE_INTEGER })).toEqual({ output: '', cursor: 5, size: 5, truncated: false });
    expect(await registry.output('sh_3', { cursor: -1 })).toEqual({ output: 'hello', cursor: 5, size: 5, truncated: false });
  });

  shellTest('keeps the beginning of an output that outgrows the cap', async () => {
    const { registry, directory } = await createRegistry();

    const { whenSettled } = await start(registry, directory, 'sh_4', nodeCommand('process.stdout.write("x".repeat(600000))'));
    const settled = await whenSettled;

    expect(settled.output).toHaveLength(512 * 1024);
    const page = await registry.output('sh_4', { cursor: 0, limit: 512 * 1024 });
    expect(page).toMatchObject({ cursor: 512 * 1024, size: 512 * 1024, truncated: true });
  });

  shellTest('removing a running command kills it and reports the stop', async () => {
    const { registry, directory } = await createRegistry();

    const { info, whenSettled } = await start(registry, directory, 'sh_5', 'sleep 30');
    expect(await registry.remove('sh_5')).toBe(true);

    const settled = await whenSettled;
    expect(settled.info).toMatchObject({ id: 'sh_5', status: 'killed', signal: 'SIGTERM' });
    await waitFor(async () => !isAlive(info.pid));
    expect(registry.get('sh_5')).toBeNull();
    expect(registry.list()).toEqual([]);
    // The output file goes with it.
    await expect(fs.stat(path.join(directory, 'shells', 'sh_5.log'))).rejects.toMatchObject({ code: 'ENOENT' });
    // A second removal has nothing left to remove.
    expect(await registry.remove('sh_5')).toBe(false);
  });

  shellTest('stopAll kills what is still running and leaves nothing behind', async () => {
    const { registry, directory } = await createRegistry();

    const running = await start(registry, directory, 'sh_6', 'sleep 30');
    const finished = await start(registry, directory, 'sh_7', nodeCommand('process.stdout.write("done")'));
    await finished.whenSettled;

    await registry.stopAll();

    expect((await running.whenSettled).info).toMatchObject({ status: 'killed', signal: 'SIGKILL' });
    await waitFor(async () => !isAlive(running.info.pid));
    expect(registry.list().map((entry) => [entry.id, entry.status]).sort()).toEqual([['sh_6', 'killed'], ['sh_7', 'exited']]);
  });

  shellTest('has nothing to say about a command it never started', async () => {
    const { registry } = await createRegistry();
    expect(registry.get('sh_missing')).toBeNull();
    expect(await registry.output('sh_missing')).toBeNull();
    expect(await registry.remove('sh_missing')).toBe(false);
  });
});
