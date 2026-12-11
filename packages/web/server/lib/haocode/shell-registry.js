// Running shell commands behind `POST /api/session/:id/shell` and the
// `/api/shell` routes.
//
// A command runs in the session's directory with the user's shell, its combined
// output streams to a file under the store, and the registry keeps what the
// wire needs: the shell info, a byte-cursor reader for the output, and a
// promise that settles with the final info and output when the command ends.
//
// Nothing here decides what a command means; the caller owns the transcript
// record and the events. Output capture stops at a cap and keeps the beginning,
// which is what `truncated` reports.

import { spawn } from 'node:child_process';
import { createWriteStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';

const MAX_OUTPUT_BYTES = 512 * 1024;
const DEFAULT_OUTPUT_PAGE_BYTES = 64 * 1024;
const MAX_OUTPUT_PAGE_BYTES = 512 * 1024;
const MAX_EXITED_SHELLS = 20;
const KILL_ESCALATION_MS = 5_000;
// The most bytes a character that starts inside a page can still need.
const MAX_CHARACTER_TAIL_BYTES = 3;

export const defaultShellPath = () => (process.platform === 'win32'
  ? (process.env.ComSpec || 'cmd.exe')
  : (process.env.SHELL || '/bin/sh'));

// A page must not start or end inside a UTF-8 character: the reader would
// otherwise show a replacement character where the bytes were merely split.
const continuationByte = (byte) => (byte & 0xC0) === 0x80;

// How many bytes a character that starts with this byte takes, or 0 when the
// byte cannot start one.
const characterLength = (byte) => (byte < 0x80
  ? 1
  : continuationByte(byte)
    ? 0
    : byte >= 0xF0 ? 4 : byte >= 0xE0 ? 3 : 2);

const alignedStart = (buffer) => {
  let skip = 0;
  while (skip < buffer.length && skip < 3 && continuationByte(buffer[skip])) skip += 1;
  return skip;
};

const alignedEnd = (buffer) => {
  for (let back = 1; back <= 4 && back <= buffer.length; back += 1) {
    const byte = buffer[buffer.length - back];
    if (continuationByte(byte)) continue;
    return back >= characterLength(byte) ? buffer.length : buffer.length - back;
  }
  // Only continuation bytes at the end: the character they belong to starts
  // before this page (or before the capture cap cut it off).
  return Math.max(0, buffer.length - 4);
};

export const createShellRegistry = ({ outputDir, logger = console, spawnImpl = spawn }) => {
  const shells = new Map();

  const info = (shell) => {
    const time = { started: shell.startedAt };
    if (shell.completedAt) time.completed = shell.completedAt;
    const entry = {
      id: shell.id,
      status: shell.status,
      command: shell.command,
      cwd: shell.cwd,
      shell: shell.shell,
      file: shell.file,
      metadata: { sessionID: shell.sessionID },
      time,
    };
    if (shell.pid !== undefined) entry.pid = shell.pid;
    if (shell.exit !== undefined && shell.exit !== null) entry.exit = shell.exit;
    if (shell.signal) entry.signal = shell.signal;
    return entry;
  };

  // Exited commands are history the transcript already holds; keeping all of
  // them would grow the registry and the output directory without bound.
  const evictExited = () => {
    const exited = [...shells.values()].filter((shell) => shell.settled);
    while (exited.length > MAX_EXITED_SHELLS) {
      const oldest = exited.shift();
      shells.delete(oldest.id);
      fs.rm(oldest.file, { force: true }).catch(() => {});
    }
  };

  const finalize = (shell, { status, exit = null, signal = null, keepKillTimer = false }) => {
    if (shell.settled) return shell.settlePromise;
    shell.settled = true;
    shell.status = status;
    shell.completedAt = Date.now();
    if (exit !== null && exit !== undefined) shell.exit = exit;
    if (signal) shell.signal = signal;
    // A command a caller stopped may ignore SIGTERM, so its escalation to
    // SIGKILL stays armed; one that ended on its own has nothing to escalate.
    if (!keepKillTimer) clearTimeout(shell.killTimer);
    const done = async () => {
      let output = '';
      try {
        output = await fs.readFile(shell.file, 'utf8');
      } catch (error) {
        if (error?.code !== 'ENOENT') logger.warn?.(`[HaoCode compat] shell ${shell.id} output could not be read: ${error.message}`);
      }
      shell.resolveSettled({ info: info(shell), output });
    };
    if (shell.stream) shell.stream.end(() => { void done(); });
    else void done();
    evictExited();
    return shell.settlePromise;
  };

  const kill = (shell) => {
    if (shell.exited || !shell.child) return;
    try {
      shell.child.kill('SIGTERM');
    } catch (error) {
      logger.warn?.(`[HaoCode compat] shell ${shell.id} could not be signalled: ${error.message}`);
      return;
    }
    // A command that traps SIGTERM would otherwise outlive the stop.
    shell.killTimer = setTimeout(() => {
      if (shell.exited) return;
      try { shell.child.kill('SIGKILL'); } catch { /* already gone */ }
    }, KILL_ESCALATION_MS);
    shell.killTimer.unref?.();
  };

  // `whenSettled` resolves once, with the final info and the captured output.
  // The caller attaches to it after it has recorded the command, so a command
  // that ends at once still settles in order.
  const start = async ({ id, sessionID, messageID, directory, command, startedAt = Date.now() }) => {
    await fs.mkdir(outputDir, { recursive: true, mode: 0o700 });
    const shell = {
      id,
      sessionID,
      messageID,
      command,
      cwd: directory,
      shell: defaultShellPath(),
      file: path.join(outputDir, `${id}.log`),
      status: 'running',
      startedAt,
      completedAt: null,
      pid: undefined,
      exit: undefined,
      signal: undefined,
      size: 0,
      truncated: false,
      stream: null,
      child: null,
      exited: false,
      settled: false,
      settlePromise: null,
      resolveSettled: null,
      killTimer: null,
    };
    shell.settlePromise = new Promise((resolve) => { shell.resolveSettled = resolve; });
    shells.set(id, shell);
    shell.stream = createWriteStream(shell.file, { flags: 'a', mode: 0o600 });
    shell.stream.on('error', (error) => {
      logger.warn?.(`[HaoCode compat] shell ${id} output stream failed: ${error.message}`);
    });
    const append = (chunk) => {
      // A command that was settled by a stop can still emit a last chunk.
      if (shell.settled) return;
      if (shell.size >= MAX_OUTPUT_BYTES) {
        shell.truncated = true;
        return;
      }
      const room = MAX_OUTPUT_BYTES - shell.size;
      const slice = chunk.length > room ? chunk.subarray(0, room) : chunk;
      shell.size += slice.length;
      if (slice.length < chunk.length) shell.truncated = true;
      shell.stream.write(slice);
    };
    try {
      shell.child = spawnImpl(command, {
        shell: shell.shell,
        cwd: directory,
        env: process.env,
        windowsHide: true,
      });
    } catch (error) {
      // A command that cannot start is a command that ended at once.
      append(Buffer.from(`${error.message}\n`));
      void finalize(shell, { status: 'exited', exit: null });
      return { info: info(shell), whenSettled: shell.settlePromise };
    }
    shell.pid = shell.child.pid;
    shell.child.stdout?.on('data', append);
    shell.child.stderr?.on('data', append);
    shell.child.on('error', (error) => {
      shell.exited = true;
      append(Buffer.from(`${error.message}\n`));
      void finalize(shell, { status: 'exited', exit: null });
    });
    shell.child.on('close', (code, signal) => {
      shell.exited = true;
      void finalize(shell, { status: signal ? 'killed' : 'exited', exit: code, signal });
    });
    return { info: info(shell), whenSettled: shell.settlePromise };
  };

  const output = async (id, { cursor, limit } = {}) => {
    const shell = shells.get(id);
    if (!shell) return null;
    const size = shell.size;
    const requested = Number.isFinite(Number(cursor)) && Number(cursor) > 0 ? Math.floor(Number(cursor)) : 0;
    const start = Math.min(requested, size);
    const wanted = Number.isFinite(Number(limit)) && Number(limit) > 0
      ? Math.min(Math.floor(Number(limit)), MAX_OUTPUT_PAGE_BYTES)
      : DEFAULT_OUTPUT_PAGE_BYTES;
    const length = Math.max(0, Math.min(wanted, size - start));
    if (length === 0) return { output: '', cursor: start, size, truncated: shell.truncated };
    const handle = await fs.open(shell.file, 'r');
    let buffer;
    try {
      // A few bytes past the page are read with it, so a character the page
      // would cut in half can be returned whole.
      buffer = Buffer.alloc(length + MAX_CHARACTER_TAIL_BYTES);
      const { bytesRead } = await handle.read(buffer, 0, buffer.length, start);
      buffer = buffer.subarray(0, bytesRead);
    } finally {
      await handle.close();
    }
    const page = buffer.subarray(0, length);
    const skip = alignedStart(page);
    let end = skip + alignedEnd(page.subarray(skip));
    // A page whose first character runs past it would return nothing, and the
    // next read would start on that same character. It takes the rest of the
    // character instead, so a page smaller than a character still moves on.
    if (end === skip && end < page.length) {
      const needed = characterLength(buffer[end]);
      if (needed > 0 && buffer.length - end >= needed) end += needed;
    }
    // A command that ended with its capture cut inside a character will never
    // have the rest of it. The cursor moves past those bytes, so a reader that
    // pages to the end gets there.
    const tailLength = end < buffer.length ? characterLength(buffer[end]) : 0;
    const atCutTail = shell.settled
      && end < buffer.length
      && start + buffer.length === size
      && (tailLength === 0 || buffer.length - end < tailLength);
    return {
      output: buffer.subarray(skip, end).toString('utf8'),
      cursor: atCutTail ? size : start + end,
      size,
      truncated: shell.truncated,
    };
  };

  // Removes a command from the registry. A running one is killed and settles
  // as `killed` first, so the caller's transcript record still gets its end.
  const remove = async (id) => {
    const shell = shells.get(id);
    if (!shell) return false;
    shells.delete(id);
    kill(shell);
    await finalize(shell, { status: 'killed', signal: 'SIGTERM', keepKillTimer: true });
    await fs.rm(shell.file, { force: true }).catch(() => {});
    return true;
  };

  const stopAll = async () => {
    const running = [...shells.values()].filter((shell) => !shell.settled);
    for (const shell of running) {
      // The server is going down, so a command that may never report its exit
      // is not waited for, and nothing is left running behind it.
      try { shell.child?.kill('SIGKILL'); } catch { /* already gone */ }
    }
    await Promise.allSettled(running.map((shell) => finalize(shell, { status: 'killed', signal: 'SIGKILL' })));
  };

  return {
    start,
    list: () => [...shells.values()].map(info),
    get: (id) => {
      const shell = shells.get(id);
      return shell ? info(shell) : null;
    },
    output,
    remove,
    stopAll,
  };
};
