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
