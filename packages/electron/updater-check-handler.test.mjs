import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import test from 'node:test';
import vm from 'node:vm';

// Evaluate the real dispatcher without booting Electron or the embedded server.
const main = readFileSync(new URL('./main.mjs', import.meta.url), 'utf8');
const start = main.indexOf('const handleInvoke = async ');
assert.notEqual(start, -1);
const end = main.indexOf('\n};', start);
assert.notEqual(end, -1);
const dispatcher = new vm.Script(`${main.slice(start, end + 3)}\nhandleInvoke;`);

const APP_VERSION = '2.8.0';

const createInvoke = () => {
  const calls = { check: null, notes: null };
  const invoke = dispatcher.runInNewContext({
    app: { isPackaged: true },
    autoUpdater: {},
    state: { updateCheck: null, updaterChannel: 'stable', pendingUpdate: null },
    APP_VERSION,
    readUpdateChannel: () => 'stable',
    applyUpdaterChannel: () => {},
    assertUpdaterCapability: () => {},
    checkForDesktopUpdate: async (args) => {
      calls.check = args;
      return { available: false, updateInfo: null, nextVersion: args.currentVersion, pendingUpdate: null };
    },
    parseRelevantChangelogNotes: async (from, to) => {
      calls.notes = [from, to];
      return null;
    },
  });
  return { invoke, calls };
};

// The installed version reaches the check, the notes range and the reply. A
// build that names it only inside the check call throws before it can answer.
test('the update check reports the installed version and scopes the notes to it', async () => {
  const { invoke, calls } = createInvoke();
  const result = await invoke(null, 'desktop_check_for_updates');
  assert.equal(result.currentVersion, APP_VERSION);
  assert.equal(calls.check.currentVersion, APP_VERSION);
  assert.deepEqual(calls.notes, [APP_VERSION, APP_VERSION]);
});
