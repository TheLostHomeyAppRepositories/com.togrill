'use strict';

// Update from v1.6.3, the version in the App Store before this one: the real v1.6.3 driver
// (from the git tag) runs first, and this version takes over what it left behind.
const test = require('node:test');
const assert = require('node:assert');
const path = require('node:path');
const Module = require('node:module');
const { execFileSync } = require('node:child_process');
const { count, settle, togrill } = require('./helpers');
const { Device } = require('homey');
const At02 = require('../drivers/at02/device');

const OLD = 'v1.6.3';
const root = path.join(__dirname, '..');
const many = async () => { for (let i = 0; i < 40; i++) await settle(); };
const copy = x => JSON.parse(JSON.stringify(x));

const show = file => execFileSync('git', ['show', `${OLD}:${file}`], { cwd: root, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
function loadOld(file, needs = {}) {
  const m = new Module(path.join(root, file));
  m.require = id => { if (!(id in needs)) throw new Error(`Unexpected require ${id}`); return needs[id]; };
  m._compile(show(file), path.join(root, `${OLD}-${path.basename(file)}`));
  return m.exports;
}

let old = null;
try { show('app.json'); old = {}; } catch { /* a copy without the git tag */ }
if (old) {
  old.protocol = loadOld('lib/togrill-protocol.js');
  old.Device = loadOld('drivers/at02/device.js', { homey: { Device }, '../../lib/togrill-protocol': old.protocol });
  old.manifest = JSON.parse(show('app.json'));
}
const skip = old ? false : `needs the git tag ${OLD}`;

// No Bluetooth here: the readings are handed over by frame().
async function start(device) {
  device._connect = async () => {};
  device._startWatchdog = () => {};
  await device.onInit(); await many();
  return device;
}
async function frame(device, protocol, probes) {
  const t = c => (c === null ? [0xFF, 0xFF] : [...protocol.tempToBytes(c)]);
  const all = [0, 1, 2, 3].flatMap(i => t(probes[i] ?? null));
  device._lastRawHex = null;
  device._onRaw(protocol.wrapPayload(Buffer.from([0xA1, ...all, 0xFF, 0xFF, 0xFF, 0xFF, ...t(20)]))); await many();
}
const read = async (device, probes) => { for (let i = 0; i < 3; i++) await frame(device, togrill, probes); };

// A thermometer paired and used in v1.6.3. probes: the temperatures it last saw, null = never connected.
async function used(probes) {
  const { capabilities } = old.manifest.drivers.find(d => d.id === 'at02');
  const device = await start(new old.Device({ driverId: 'at02', values: Object.fromEntries(capabilities.map(c => [c, null])), store: { peripheralUuid: 'x' } }));
  if (probes) await frame(device, old.protocol, probes);
  const set = { target_temperature: 60, togrill_min: 5, togrill_max: 110, togrill_timer: 600, togrill_grill_type: 'fish', togrill_taste: 'medium' };
  for (const [c, v] of Object.entries(set)) if (device.hasCapability(`${c}.probe1`)) device.values[`${c}.probe1`] = v;
  device.values['togrill_max.ambient'] = 250;
  assert.deepEqual(device.errors, []);
  return device;
}
function handOver(before) {
  const device = new At02({ driverId: 'at02', values: copy(before.values), settings: copy(before.settings), store: copy(before.store) });
  device.options = copy(before.options);
  return device;
}
function checkRanges(device, n) {
  const range = c => { const o = device.options[`${c}.probe${n}`]; return [o?.min, o?.max, o?.units]; };
  for (const c of ['target_temperature', 'togrill_min', 'togrill_max']) assert.deepEqual(range(c), [0, 300, '°C'], `${c} ${n}`);
  assert.deepEqual(range('togrill_timer'), [0, 360, 'min'], `timer ${n}`);
}
const kept = device => ['target_temperature', 'togrill_min', 'togrill_max', 'togrill_timer', 'togrill_grill_type', 'togrill_taste'].map(c => device.values[`${c}.probe1`]);
const KEPT = [60, 5, 110, 0, 'fish', 'medium'];  // the timer was in seconds and starts over

test('update from v1.6.3: values stay, the new ranges apply and alerts work', { skip }, async () => {
  const before = await used([30]);
  assert.equal(before.options['target_temperature.probe1'].max, 120);  // the old driver really ran
  const device = await start(handOver(before));
  assert.deepEqual(device.getCapabilities().sort(), before.getCapabilities().sort());
  assert.deepEqual(kept(device), KEPT);
  assert.equal(device.values['togrill_max.ambient'], 250);
  checkRanges(device, 1);
  await read(device, [30, 25]);
  checkRanges(device, 2);  // plugged in for the first time after the update
  assert.deepEqual(kept(device), KEPT);
  assert.deepEqual(device.fired, []);
  await frame(device, togrill, [61, 25]);
  assert.equal(count(device, 'probe_reached_target'), 1);
  assert.deepEqual(device.errors, []);
  device._stopProbeControl();
});

test('update from v1.6.3: a thermometer that was never connected, or has no probe plugged in', { skip }, async () => {
  for (const probes of [null, []]) {
    const before = await used(probes);
    const device = await start(handOver(before));
    if (!probes) for (let n = 1; n <= 4; n++) checkRanges(device, n);
    await read(device, [30]);
    checkRanges(device, 1);
    assert.ok(!device.hasCapability('target_temperature.probe2'));
    assert.deepEqual([device.fired.filter(f => f.probe !== undefined), device.errors], [[], []]);
    device._stopProbeControl();
  }
});

test('update from v1.6.3: an interrupted change of the ranges is finished at the next start', { skip }, async () => {
  const first = handOver(await used([30]));
  const { setCapabilityOptions } = first; let calls = 0;
  first.setCapabilityOptions = async function (...args) {
    if (++calls === 4) throw new Error('Homey is busy');
    return setCapabilityOptions.apply(this, args);
  };
  await start(first); first._stopProbeControl();
  assert.ok(calls >= 4 && first.errors.length === 1 && !first.store.migrated_v170);
  const device = await start(handOver(first));
  assert.equal(device.store.migrated_v170, true);
  assert.deepEqual(kept(device), KEPT); checkRanges(device, 1);
  device._stopProbeControl();
});

test('update from v1.6.3: the ranges are changed once, and a timer from an old Flow survives a restart', { skip }, async () => {
  const first = await start(handOver(await used([30])));
  first._write = async () => {};
  await first.setTimer(0, 120);  // the card "set_probe_timer" from v1.6.3 gives seconds
  assert.equal(first.values['togrill_timer.probe1'], 2);
  first._stopProbeControl();
  const again = handOver(first); let calls = 0;
  again.setCapabilityOptions = async () => { calls++; };
  await start(again);
  assert.equal(calls, 0);
  assert.equal(again.values['togrill_timer.probe1'], 2);
  assert.deepEqual(kept(again).slice(0, 3), [60, 5, 110]);
  again._stopProbeControl();
});
