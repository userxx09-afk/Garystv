const test = require('node:test');
const assert = require('node:assert');
const EventEmitter = require('node:events');
const Module = require('node:module');

// A fake electron-updater, so setupUpdates runs as in the installed app.
function load() {
  const updater = Object.assign(new EventEmitter(), { installs: 0, checkForUpdates: async () => {}, quitAndInstall() { this.installs++; } });
  const orig = Module._load;
  const { setupUpdates } = require('../src/app-updates');
  const setup = (...a) => { Module._load = function (req, ...rest) { return req === 'electron-updater' ? { autoUpdater: updater } : orig.call(this, req, ...rest); }; try { setupUpdates(...a); } finally { Module._load = orig; } };
  return { updater, setupUpdates: setup };
}

test('a newer version found after an older one downloaded is not installed half-downloaded', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { updater, setupUpdates } = load();
  const core = { settings: {}, active: new Map(), getSchedule: () => [], changed() {}, note() {} };
  setupUpdates({ getVersion: () => '0.2.286', isPackaged: true }, core);
  updater.emit('update-downloaded', { version: '0.2.289' });
  updater.emit('update-available', { version: '0.2.292' }); // its download has only just started
  assert.strictEqual(core.appUpdater.status().ready, false);
  assert.throws(() => core.appUpdater.install(), /No update is ready/);
  assert.strictEqual(updater.installs, 0);
  updater.emit('update-downloaded', { version: '0.2.292' });
  core.appUpdater.install();
  assert.strictEqual(updater.installs, 1);
});

test('the same version found again stays ready', (t) => {
  t.mock.timers.enable({ apis: ['setTimeout', 'setInterval'] });
  const { updater, setupUpdates } = load();
  const core = { settings: {}, active: new Map(), getSchedule: () => [], changed() {}, note() {} };
  setupUpdates({ getVersion: () => '0.2.286', isPackaged: true }, core);
  updater.emit('update-downloaded', { version: '0.2.292' });
  updater.emit('update-available', { version: '0.2.292' });
  core.appUpdater.install();
  assert.strictEqual(updater.installs, 1);
});
