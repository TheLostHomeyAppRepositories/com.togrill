'use strict';

// A lost probe, a faulty reading or a silent link must never cost the user an alert.
const test = require('node:test');
const assert = require('node:assert');
const { at02, typhurDual, count, settle, togrill } = require('./helpers');

const many = async () => { for (let i = 0; i < 40; i++) await settle(); };
const FAULTS = [[0xEF, 0xFF], [0xF0, 0x00], [0x80, 0x00]];
const frame = (hi, lo) => [0xA1, hi, lo, ...Array(10).fill(0xFF), 0, 200];

test('ToGrill AT-02: a probe pulled out and put back keeps its target and limits', async () => {
  const t = at02(); const v = t.device.values;
  await t.target(60); v['togrill_min.probe1'] = 5; v['togrill_max.probe1'] = 70; v['togrill_taste.probe1'] = 'medium';
  await t.read(40); await t.lost(); await many();
  assert.ok(!('target_temperature.probe1' in v));
  await t.read(45); await many();
  assert.deepEqual(['target_temperature', 'togrill_min', 'togrill_max', 'togrill_taste'].map(c => v[`${c}.probe1`]), [60, 5, 70, 'medium']);
  await t.read(65);
  assert.equal(count(t.device, 'probe_reached_target'), 1);
  t.device._stopProbeControl();
});

test('ToGrill AT-02: pulled out and put back at once, nothing disappears', async () => {
  const t = at02(); await t.target(60); await t.read(40);
  await Promise.all([t.lost(), t.read(45)]); await many();
  assert.equal(t.device.values['target_temperature.probe1'], 60);
  t.device._stopProbeControl();
});

test('ToGrill AT-02: faulty readings are skipped, but not for more than a minute', async ctx => {
  for (const [hi, lo] of FAULTS) {
    const t = at02(); await t.target(60); await t.read(40);
    await t.packet(frame(hi, lo)); await many();
    assert.equal(count(t.device, 'probe_disconnected'), 0);
    assert.equal(t.device.values['measure_temperature.probe1'], 40);
    await t.read(65);
    assert.equal(count(t.device, 'probe_reached_target'), 1);
    await t.packet(frame(hi, lo));
    const later = Date.now() + 61_000;
    const clock = ctx.mock.method(Date, 'now', () => later);
    await t.packet(frame(hi, lo)); await many();
    assert.equal(count(t.device, 'probe_disconnected'), 1);
    clock.mock.restore();
    t.device._stopProbeControl();
  }
});

test('Typhur Sync Dual: the disconnected alarm stays on while one probe is still lost', async () => {
  const { device } = typhurDual();
  const both = async (a, b) => {
    device._onMessage({ cmdType: 'WT03:status:report', cmdData: { batteryValue: 90, probes: [{ probeColor: 'dark', cookingState: a }, { probeColor: 'bright', cookingState: b }] } });
    await many();
  };
  const alarm = () => device.values['alarm_generic.probe_disconnected'];
  await both('cooking', 'cooking'); await both('lost', 'lost'); assert.equal(alarm(), true);
  await both('lost', 'cooking'); assert.equal(alarm(), true);
  await both('cooking', 'cooking'); assert.equal(alarm(), false);
  device._stopProbeControl();
});

test('Typhur Sync Dual: short dropouts do not repeat the alert, a new cook does', async () => {
  const t = typhurDual(); await t.target(60); await t.read(62);
  for (let i = 0; i < 3; i++) { await t.lost(); await t.read(62); }
  assert.equal(count(t.device, 'probe_reached_target'), 1);
  await t.report({ cookingState: 'charging' }); await t.read(62);
  assert.equal(count(t.device, 'probe_reached_target'), 2);
  t.device._stopProbeControl();
});

test('Typhur Sync Dual: a base that forgot Homey is asked again at the next start', async () => {
  const { device } = typhurDual({ store: { paired: true, userId: '1'.repeat(18) } });
  const asked = [];
  device._trust = async (_, mode) => { asked.push(mode); return [{ success: mode === 'pair', errorCode: 1 }]; };
  device._send = async () => {};
  assert.equal(await device._startSession(), false);
  assert.deepEqual(asked, ['direct']);        // not at once: it lights up the base
  assert.equal(await device._startSession(), true);
  assert.deepEqual(asked, ['direct', 'direct', 'pair']);
});

test('Typhur Sync Dual: a silent link is dropped and connected again', async ctx => {
  const { device, read } = typhurDual();
  let dropped = 0; let retries = 0;
  Object.assign(device, { _session: true, _peripheral: { disconnect: async () => { dropped++; } }, _send: async () => {}, _retry: () => { retries++; } });
  await read(45);
  const start = Date.now(); let minutes = 0;
  ctx.mock.method(Date, 'now', () => start + minutes * 60_000);
  for (minutes = 1; minutes <= 2; minutes++) device._askIfQuiet();
  assert.equal(dropped, 0);
  for (minutes = 3; minutes <= 6; minutes++) device._askIfQuiet();
  assert.deepEqual([dropped, retries, device._peripheral, device._session], [1, 1, null, false]);
});

test('ToGrill AT-02: a silent link is dropped, and a late goodbye does not touch the new link', async ctx => {
  ctx.mock.timers.enable({ apis: ['setInterval', 'setTimeout', 'Date'], now: 1e12 });
  const { device, packet } = at02();
  Object.assign(device.homey, { setInterval, clearInterval, setTimeout, clearTimeout });
  const links = [];
  device.homey.ble = { find: async () => ({ connect: async () => {
    const link = { dropped: 0, once: (_, goodbye) => { link.goodbye = goodbye; }, disconnect: async () => { link.dropped++; } };
    links.push(link); return link;
  } }) };
  Object.assign(device, { setAvailable: async () => {}, getStoreValue: () => 'x', _subscribe: async () => { device._writeChar = { write: async () => {} }; device._startPoll(); } });
  await device._connect();
  const run = async s => { for (let i = 0; i < s / 10; i++) { ctx.mock.timers.tick(10_000); for (let j = 0; j < 10; j++) await Promise.resolve(); } };
  await run(100); await packet([0xA0, 90, 0, 11, 0, 0xC0, 5]); await run(100);
  assert.equal(links[0].dropped, 0);          // it answered, so it stays
  await run(60);
  assert.equal(links[0].dropped, 1);
  assert.equal(device._peripheral, null);
  await device._connect();
  links[0].goodbye();
  assert.equal(device._peripheral, links[1]);
  device._stopPoll();
});

test('ToGrill AT-02: no contact is shown after two failed attempts, not as an old temperature', async () => {
  const { device } = at02({ store: { peripheralUuid: 'x' } });
  const shown = []; let near = false;
  device.homey.ble = {
    find: async () => { if (!near) throw new Error('not found'); return { connect: async () => ({ once() {} }) }; },
    discover: async () => [],
  };
  Object.assign(device, {
    _failures: 0, _subscribe: async () => {},
    setAvailable: async () => { shown.push('ok'); }, setUnavailable: async text => { shown.push(text); },
  });
  const lost = device.homey.__('errors.no_contact');
  await device._connect(); assert.deepEqual(shown, []);   // one failed attempt is normal
  await device._connect(); await device._connect(); assert.deepEqual(shown, [lost]);
  near = true; await device._connect(); assert.deepEqual(shown, [lost, 'ok']);
  near = false; device._peripheral = null;
  await device._connect(); assert.equal(shown.length, 2);
  await device._connect(); assert.deepEqual(shown, [lost, 'ok', lost]);
});

// Seen live 2026-12-25: "Peripheral Not Found" on every request, without a disconnect.
test('ToGrill AT-02: a link that refuses requests is dropped after two in a row, not after one', async ctx => {
  ctx.mock.timers.enable({ apis: ['setInterval', 'Date'], now: 1e12 });
  const { device } = at02();
  Object.assign(device.homey, { setInterval, clearInterval });
  let dropped = 0; let works = true;
  device._peripheral = { disconnect: async () => { dropped++; } };
  device._writeChar = { write: async () => { if (!works) throw new Error('Peripheral Not Found'); } };
  device._startPoll();
  const poll = async () => { ctx.mock.timers.tick(10_000); for (let j = 0; j < 20; j++) await Promise.resolve(); };
  for (const ok of [true, false, true, false]) { works = ok; await poll(); }
  assert.equal(dropped, 0);
  await poll();
  assert.equal(dropped, 1);
  assert.equal(device._peripheral, null);
  device._stopPoll();
});

// Seen live 2026-12-25: the probe was back with a temperature, but the alarm stayed on.
test('ToGrill AT-02: the disconnected alarm ends when the probe is back, whatever probe number the thermometer names', async () => {
  for (const named of [0, 1, 0xFF]) {
    const event = [0xA5, named, 0x06];
    for (const order of ['before', 'after', 'both']) {  // than the temperatures
      const t = at02(); await t.read(40); await many();
      const alarm = () => t.device.values['alarm_generic.probe_disconnected'];
      if (order !== 'after') await t.packet(event);
      await t.lost(); await many();
      if (order !== 'before') await t.packet(event);
      assert.equal(alarm(), true, `${named} ${order}`);
      assert.deepEqual(t.device.fired.filter(f => f.id === 'probe_disconnected').map(f => f.probe), [1], `${named} ${order}`);
      await t.read(41); await many();
      assert.equal(alarm(), false, `${named} ${order}`);
      t.device._stopProbeControl();
    }
  }
});

// The AT-02 counts its probes from 1 in this event: it said 1 when probe 1 was pulled out.
test('ToGrill AT-02: with two probes, only the one that was pulled out is reported', async () => {
  const t = at02();
  const frame = one => t.packet([0xA1, ...one, 0, 200, ...Array(8).fill(0xFF), 0, 200]);
  await frame([1, 144]); await many();
  await t.packet([0xA5, 1, 0x06]); await many();
  await frame([0xFF, 0xFF]); await many();
  assert.deepEqual(t.device.fired.filter(f => f.id === 'probe_disconnected').map(f => f.probe), [1]);
  await frame([1, 144]); await many();
  assert.equal(t.device.values['alarm_generic.probe_disconnected'], false);
  t.device._stopProbeControl();
});

test('ToGrill AT-02: the timer shows the time left, or 0, when the probe is back', async () => {
  const t = at02(); await t.read(40); await many();
  await t.lost(); await many(); await t.read(41); await many();
  assert.equal(t.device.values['togrill_timer.probe1'], 0);
  await t.device._startTimer(0, 300);
  await t.lost(); await many(); await t.read(41); await many();
  assert.equal(t.device.values['togrill_timer.probe1'], 5);
  assert.equal(count(t.device, 'probe_timer_elapsed'), 0);
  t.device._stopProbeControl();
});

// Seen live 2026-12-25: Homey warned "listener was already registered" for six controls each time a probe came back.
test('ToGrill AT-02: a control is connected once, and still works when the probe is back', async () => {
  const t = at02(); const { device } = t;
  const sent = []; device._write = async bytes => { sent.push(bytes); };
  for (const cap of device.getCapabilities()) device._registerListenerFor(cap);
  await t.read(40); await many();
  for (let i = 0; i < 2; i++) { await t.lost(); await many(); await t.read(41); await many(); }
  for (const c of ['target_temperature', 'togrill_min', 'togrill_max', 'togrill_timer', 'togrill_grill_type', 'togrill_taste']) {
    assert.equal(device.listeners[`${c}.probe1`]?.length, 1, c);
  }
  sent.length = 0;
  await device.listeners['target_temperature.probe1'][0](65);
  assert.deepEqual(sent, [togrill.encodeTarget(0, 65)]);
  device._stopProbeControl();
});

// Seen live 2026-12-25: while the plug was pushed in, the AT-02 sent one reading of 138.2, then nothing, then the right 30.2.
test('ToGrill AT-02: a false reading while a probe is plugged in gives no alert', async () => {
  const false138 = t => t.once(138.2);
  const endings = {
    'then unplugged':       async t => { await false138(t); await t.lost(); },
    'then right':           async t => { await false138(t); },
    'after two right ones': async t => { await t.once(30); await t.once(30); await false138(t); },
    'then faulty':          async t => { await false138(t); for (let i = 0; i < 5; i++) await t.packet(frame(...FAULTS[0])); },
  };
  for (const [name, plugIn] of Object.entries(endings)) {
    for (const first of [true, false]) {  // plugged in for the first time, or put back
      const t = at02(); await t.target(60);
      if (!first) { await t.read(30); await many(); await t.lost(); await many(); }
      await plugIn(t); await many();
      await t.read(30.2); await many();
      assert.equal(count(t.device, 'probe_reached_target'), 0, `${name} ${first}`);
      assert.equal(t.device.values['alarm_generic.probe1'], false, `${name} ${first}`);
      await t.once(61);
      assert.equal(count(t.device, 'probe_reached_target'), 1, `${name} ${first}: the real alert comes at once`);
      t.device._stopProbeControl();
    }
  }
});

test('ToGrill AT-02: food that is done when the probe is put back gives one alert, at the third reading', async () => {
  const t = at02(); await t.target(60); await t.read(30); await many(); await t.lost(); await many();
  await t.once(65); await many(); await t.once(65); await many();
  assert.equal(count(t.device, 'probe_reached_target'), 0);
  await t.once(65); await t.once(65);
  assert.equal(count(t.device, 'probe_reached_target'), 1);
  assert.equal(t.device.values['alarm_generic.probe1'], true);
  t.device._stopProbeControl();
});

// ── Found in the review of 2026-12-25 ─────────────────────────────────────

const FAR = [0xA1, 0xEF, 0xFF, ...Array(10).fill(0xFF), 0, 200];  // probe 1 faulty
const back = async (t, target = 60) => { await t.target(target); await t.read(30); await many(); await t.lost(); await many(); };
// A Bluetooth link that can be watched. The intervals are run by hand.
function radio(device) {
  const intervals = new Map(); const timeouts = new Map(); let id = 0;
  device.homey = {
    ...device.homey,
    setInterval: fn => { intervals.set(++id, fn); return id; }, clearInterval: i => intervals.delete(i),
    setTimeout: fn => { timeouts.set(++id, fn); return id; }, clearTimeout: i => timeouts.delete(i),
  };
  device.store.peripheralUuid = 'x'; device._failures = 0;
  device.setAvailable = async () => {}; device.setUnavailable = async () => {};
  const tick = () => Promise.all([...intervals.values()].map(fn => fn()));
  const link = (during = async () => {}, write = async () => {}) => {
    const p = { drops: 0, once() {}, async disconnect() { p.drops++; } };
    const char = uuid => ({ uuid, write, discoverDescriptors: async () => { await during(); return []; }, subscribeToNotifications: async () => {} });
    p.discoverServices = async () => [{ uuid: togrill.SERVICE_UUID, discoverCharacteristics: async () => [char(togrill.NOTIFY_UUID), char(togrill.WRITE_UUID)] }];
    device.homey.ble = { find: async () => ({ connect: async () => p }) };
    return p;
  };
  const timeUp = async () => { const all = [...timeouts.values()]; timeouts.clear(); for (const fn of all) fn(); await many(); };
  return { tick, link, timeUp };
}

test('ToGrill AT-02: a new link is not dropped by the requests of the old one', async () => {
  const { device } = at02(); const { tick, link } = radio(device);
  link(); await device._connect();
  device._peripheral = null; device._writeChar = null; device._lastHeard = Date.now() - 300_000;  // gone for 5 minutes
  const fresh = link(tick); await device._connect();  // the interval runs while the link is being set up
  assert.equal(fresh.drops, 0); assert.equal(device._peripheral, fresh);
});

test('ToGrill AT-02: a late error from the old link does not drop the new one', async () => {
  const { device } = at02(); const { tick, link } = radio(device);
  let refuse; let mode = 'ok';
  const old = link(undefined, () => ({ ok: async () => {}, no: async () => { throw new Error('x'); }, hang: () => new Promise((_, r) => { refuse = r; }) })[mode]());
  await device._connect();
  mode = 'no'; await tick(); mode = 'hang'; const late = tick(); await settle();
  assert.equal(old.drops, 0);
  device._peripheral = null; device._writeChar = null;
  const fresh = link(); await device._connect();
  refuse(new Error('late')); await late;
  assert.equal(fresh.drops, 0); assert.equal(device._peripheral, fresh);
});

test('ToGrill AT-02: after a break in the link a probe has to be steady again, and a fault starts over', async () => {
  const t = at02(); const { device } = t; const { link } = radio(device);
  await t.target(60); await t.read(30); await many();
  link(); await device._connect();
  await t.once(138.2); await t.read(30); await many();
  assert.equal(count(device, 'probe_reached_target'), 0);
  await t.packet(FAR); device._faultSince[0] = Date.now() - 180_000; device._lastHeard = Date.now() - 179_000;  // the link went a second later
  device._peripheral = null; link(); await device._connect();
  await t.packet(FAR); await many();
  assert.equal(count(device, 'probe_disconnected'), 0);
  await t.read(61);
  assert.equal(count(device, 'probe_reached_target'), 1);
  device._stopProbeControl();
});

test('ToGrill AT-02: a false reading gives no alert when Homey is slow to add the controls', async () => {
  const t = at02(); const { device } = t; await back(t);
  let go; const gate = new Promise(r => { go = r; }); const { addCapability } = device;
  device.addCapability = async function (cap) { await gate; return addCapability.call(this, cap); };
  await t.once(138.2); for (const c of [30.2, 30.3, 30.4]) await t.once(c);
  go(); await many();
  assert.equal(count(device, 'probe_reached_target'), 0);
  assert.equal(device.values['measure_temperature.probe1'], 30.4);
  await t.once(61);
  assert.equal(count(device, 'probe_reached_target'), 1);
  device._stopProbeControl();
});

test('ToGrill AT-02: the own alarm of the thermometer gives no extra alert while a probe is put back', async () => {
  const alarm = { probe: 0, alarmType: 1, grillType: 0, taste: 0 };
  const t = at02(); const { device } = t; await back(t);
  let go; const gate = new Promise(r => { go = r; }); const { addCapability } = device;
  device.addCapability = async function (cap) { await gate; return addCapability.call(this, cap); };
  await t.once(65); device._onAlarmDetail(alarm);
  await t.once(65); await t.once(65); device._onAlarmDetail(alarm);  // steady, but the target is not back yet
  assert.equal(count(device, 'probe_reached_target'), 0);
  go(); await many(); await t.read(65); await many();
  assert.equal(count(device, 'probe_reached_target'), 1);
  device._stopProbeControl();
  const u = at02(); await u.read(65); await many(); u.device._onAlarmDetail(alarm);  // no target in Homey
  assert.equal(count(u.device, 'probe_reached_target'), 1);
  u.device._stopProbeControl();
});

test('ToGrill AT-02: what a Flow sets while the probe is out applies when it is back', async () => {
  const t = at02(); const { device } = t; const v = device.values; const sent = [];
  device._write = async b => { sent.push(b); };
  v['togrill_grill_type.probe1'] = 'beef'; v['togrill_taste.probe1'] = 'medium';
  await back(t);
  await device.setTarget(0, 90); await device.setRange(0, 5, 110); sent.length = 0; await device.setGrillType(0, 'fish');
  assert.deepEqual(sent, [togrill.encodeGrillTaste(0, togrill.GRILL_TYPES.fish, togrill.TASTES.medium)]);
  await t.read(65); await many();
  assert.deepEqual(['target_temperature', 'togrill_min', 'togrill_max', 'togrill_grill_type', 'togrill_taste'].map(c => v[`${c}.probe1`]), [90, 5, 110, 'fish', 'medium']);
  assert.equal(count(device, 'probe_reached_target'), 0);
  assert.deepEqual(device.errors, []);
  device._stopProbeControl();
});

test('ToGrill AT-02: the target is not lost when Homey is busy or the app stops while a probe is put back', async () => {
  const t = at02(); const { device } = t; const key = 'target_temperature.probe1'; await back(t);
  const { setCapabilityOptions } = device;
  device.setCapabilityOptions = async function (cap, o) { if (cap === key) throw new Error('busy'); return setCapabilityOptions.call(this, cap, o); };
  await t.read(40); await many();
  assert.equal(device.values[key], 60);
  device.setCapabilityOptions = setCapabilityOptions;
  device.values[key] = null;  // the app stopped before the value was back
  await t.lost(); await many(); await t.read(40); await many();
  assert.equal(device.values[key], 60);
  device.values[key] = null; device._connect = async () => {}; device._startWatchdog = () => {};
  await device.onInit();
  assert.equal(device.values[key], 60);
  device._stopProbeControl();
});

test('ToGrill AT-02: the Bluetooth address stays out of the log', async () => {
  const { device } = at02(); const { link } = radio(device); const lines = [];
  device.log = (...a) => lines.push(a.join(' '));
  const no = async () => { throw new Error('Peripheral Not Found: aabbccddeeff'); };
  link(no); await device._connect();
  const cccd = { uuid: '2902', read: no };
  const p = link(); const { discoverServices } = p;
  p.discoverServices = async () => { const [s] = await discoverServices(); const get = s.discoverCharacteristics; return [{ ...s, discoverCharacteristics: async () => (await get()).map(c => ({ ...c, discoverDescriptors: async () => [cccd] })) }]; };
  await device._connect();
  device._write = no;
  await assert.rejects(device.onSettings({ newSettings: { alarm_interval: 5 }, changedKeys: ['alarm_interval'] }));
  assert.ok(lines.some(l => l.includes('CCCD read')) && device.errors.length > 0);
  assert.doesNotMatch([...lines, ...device.errors].join('\n'), /aabbccddeeff/);
});

test('ToGrill AT-02: a cook alerts also when Homey could not show the kept target, min or max again', async () => {
  for (const [cap, limit, food] of [['target_temperature', 60, 65], ['togrill_max', 60, 65], ['togrill_min', 50, 40]]) {
    const t = at02(); const { device } = t; const key = `${cap}.probe1`;
    device.values[key] = limit; await t.read(55); await many(); await t.lost(); await many();
    const { setCapabilityValue } = device;
    device.setCapabilityValue = async function (c, v) { if (c === key) throw new Error('busy'); return setCapabilityValue.call(this, c, v); };
    await t.read(55); await many(); await t.read(food); await many();
    assert.equal(device.values[key], null);
    assert.equal(device.values['alarm_generic.probe1'], true, cap);
    if (cap === 'target_temperature') assert.equal(count(device, 'probe_reached_target'), 1);
    device._stopProbeControl();
  }
});

test('ToGrill AT-02: the own alarm of the thermometer is only left to Homey when Homey has the target', async () => {
  const alarm = probe => ({ probe, alarmType: 1, grillType: 0, taste: 0 });
  const alerts = async (targets, plugged, named) => {
    const t = at02(); const { device } = t;
    for (const n of [1, 2]) device.values[`target_temperature.probe${n}`] = targets[n - 1];
    const both = p => t.packet([0xA1, ...[0, 1].flatMap(i => (p[i] ? [...togrill.tempToBytes(p[i])] : [0xFF, 0xFF])), ...Array(8).fill(0xFF), 0, 200]);
    await both([30, 30]); await many(); await both(plugged); await many();
    device._onAlarmDetail(alarm(named)); await many(); device._stopProbeControl();
    return count(device, 'probe_reached_target');
  };
  assert.equal(await alerts([null, null], [65], 0), 1);   // at once, also at the first reading
  assert.equal(await alerts([60, null], [55], 0), 0);     // the app alerts at 60
  assert.equal(await alerts([60, null], [], 0), 0);       // on its way back: the app alerts when it is steady
  // The number in this message is not known to match the plug: never lose an alarm for it.
  assert.equal(await alerts([null, 70], [65], 1), 1);
  assert.equal(await alerts([null, null], [65], 1), 1);
  assert.equal(await alerts([60, 70], [55], 1), 0);
});

test('ToGrill AT-02: a link that hangs during setup is given up, and the next one works', async () => {
  const { device } = at02(); const { link, timeUp } = radio(device);
  let release; const hung = link(() => (release ? undefined : new Promise(r => { release = r; })));
  let closed; hung.disconnect = () => new Promise(r => { closed = r; });
  const attempt = device._connect(); await many(); await timeUp();
  assert.equal(device._connecting, true);  // no new attempt until the old link is closed
  closed(); await attempt;
  assert.deepEqual([device._connecting, device._peripheral], [false, null]);
  const fresh = link(); await device._connect();
  const { _writeChar, _pollTimer } = device;
  release(); await many();  // the old attempt wakes up after all
  assert.equal(fresh.drops, 0);
  assert.deepEqual([device._peripheral === fresh, device._writeChar === _writeChar, device._pollTimer === _pollTimer], [true, true, true]);
});

test('ToGrill AT-02: a broken probe counts as disconnected after a minute, also when the link comes and goes', async t0 => {
  const t = at02(); const { device } = t; const { link } = radio(device);
  let now = Date.now(); t0.mock.method(Date, 'now', () => now);
  link(); await device._connect(); await t.read(55); await many();
  for (let i = 0; i < 3; i++) {
    for (let s = 0; s < 25; s++) { await t.packet(FAR); now += 1000; }
    now += 200_000; device._peripheral = null; link(); await device._connect();  // no contact: does not count
    if (i === 1) assert.equal(count(device, 'probe_disconnected'), 0);
  }
  await many();
  assert.equal(count(device, 'probe_disconnected'), 1);
  device._stopProbeControl();
});

test('ToGrill AT-02: failed attempts to connect do not add to the time a faulty probe may have', async t0 => {
  const t = at02(); const { device } = t; const { link } = radio(device);
  let now = Date.now(); t0.mock.method(Date, 'now', () => now);
  await t.packet(FAR); const began = now;
  for (let i = 0; i < 6; i++) { now += 10_000; link().discoverServices = async () => { throw new Error('x'); }; await device._connect(); }
  assert.equal(device._faultSince[0], began + 60_000);
});

test('ToGrill AT-02: short links are enough for an alert', async () => {
  const t = at02(); const { device } = t; const { link } = radio(device);
  await t.target(60); await t.read(58); await many();
  link(); await device._connect(); await t.once(61); await many();
  assert.equal(count(device, 'probe_reached_target'), 1);
  device._stopProbeControl();
});

test('ToGrill AT-02: what the user or a Flow has set wins while the controls come back', async () => {
  const t = at02(); const { device } = t; const v = device.values; const old = {};
  device._write = async () => {};
  v['togrill_grill_type.probe1'] = 'beef'; v['togrill_taste.probe1'] = 'medium';
  // Homey may still answer with the old value of a removed control.
  const { getCapabilityValue, removeCapability, setCapabilityOptions } = device;
  device.getCapabilityValue = function (c) { return getCapabilityValue.call(this, c) ?? (c in v ? null : old[c] ?? null); };
  device.removeCapability = async function (c) { old[c] = v[c]; return removeCapability.call(this, c); };
  await back(t); await device.setTarget(0, 90);
  device.setCapabilityOptions = async function (c, o) {
    if (c === 'togrill_grill_type.probe1') device._onAlarmDetail({ probe: 0, alarmType: 0, grillType: 0, taste: 0 });
    if (c === 'togrill_max.probe1') await device.setRange(0, 0, 95);
    return setCapabilityOptions.call(this, c, o);
  };
  await t.read(65); await many();
  assert.deepEqual(['target_temperature', 'togrill_max', 'togrill_grill_type', 'togrill_taste'].map(c => v[`${c}.probe1`]), [90, 95, 'beef', 'medium']);
  assert.equal(count(device, 'probe_reached_target'), 0);
  device._stopProbeControl();
});
