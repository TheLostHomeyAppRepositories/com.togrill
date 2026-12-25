'use strict';

// What the user relies on during a cook. The same tests run on both thermometers.
const test = require('node:test');
const assert = require('node:assert');
const { both, at02, typhurDual, count } = require('./helpers');

const range = (a, b) => Array.from({ length: Math.abs(b - a) + 1 }, (_, i) => a + i * Math.sign(b - a));

for (const [model, make] of Object.entries(both)) {
  test(`${model}: salmon to 48 °C gives one alert at 48, not before`, async () => {
    const t = make(); await t.target(48);
    for (const c of range(8, 47)) await t.read(c);
    assert.equal(count(t.device, 'probe_reached_target'), 0);
    assert.equal(t.device.values['alarm_generic.probe1'], false);
    for (const c of range(48, 55)) await t.read(c);
    assert.equal(count(t.device, 'probe_reached_target'), 1);
    assert.equal(t.device.values['alarm_generic.probe1'], true);
    assert.deepEqual(t.device.errors, []);
  });

  test(`${model}: the alarm clears when it cools, and a new cook alerts again`, async () => {
    const t = make(); await t.target(28);
    for (const c of [24, 29, 26]) await t.read(c);
    assert.equal(t.device.values['alarm_generic.probe1'], false);
    await t.read(30);
    assert.equal(count(t.device, 'probe_reached_target'), 2);
  });

  test(`${model}: no target means no alert`, async () => {
    const t = make();
    for (const c of [20, 150, 290]) await t.read(c);
    assert.equal(count(t.device, 'probe_reached_target'), 0);
    assert.equal(t.device.values['alarm_generic.probe1'], false);
  });

  test(`${model}: min and max alarm outside the limits only`, async () => {
    const t = make();
    t.device.values['togrill_min.probe1'] = 50; t.device.values['togrill_max.probe1'] = 60;
    for (const [c, on] of [[49, true], [50, false], [60, false], [61, true], [55, false]]) {
      await t.read(c);
      assert.equal(t.device.values['alarm_generic.probe1'], on, `${c} °C`);
    }
  });

  test(`${model}: grill too hot and too cold alert once each`, async () => {
    const t = make();
    t.device.values['togrill_min.ambient'] = 100; t.device.values['togrill_max.ambient'] = 150;
    for (const g of [120, 151, 155, 120, 99, 95, 120]) await t.read(20, g);
    assert.equal(count(t.device, 'ambient_critical'), 1);
    assert.equal(count(t.device, 'grill_temp_low'), 1);
    assert.equal(t.device.values['alarm_generic.ambient_high'], false);
    assert.equal(t.device.values['alarm_generic.ambient_low'], false);
  });

  test(`${model}: a lost probe alerts once and clears when it is back`, async () => {
    const t = make(); await t.read(40); await t.lost(); await t.lost();
    assert.equal(count(t.device, 'probe_disconnected'), 1);
    assert.equal(t.device.values['alarm_generic.probe_disconnected'], true);
    await t.read(41);
    assert.equal(t.device.values['alarm_generic.probe_disconnected'], false);
    t.device._stopProbeControl();
  });

  test(`${model}: low battery alerts once per drop below 20 %`, async () => {
    const t = make();
    for (const b of [25, 20, 19, 18, 18, 30, 19]) await t.status(b);
    assert.equal(count(t.device, 'battery_low'), 2);
  });

  test(`${model}: the timer counts down in minutes, fires once and survives a restart`, async ctx => {
    ctx.mock.timers.enable({ apis: ['setTimeout', 'Date'], now: 1e12 });
    const t = make();
    Object.assign(t.device.homey, { setTimeout, clearTimeout });
    await t.device.setTimer(0, 120);
    const flush = async () => { for (let i = 0; i < 10; i++) await Promise.resolve(); };
    assert.equal(t.device.values['togrill_timer.probe1'], 2);
    ctx.mock.timers.tick(60_000); await flush();
    assert.equal(t.device.values['togrill_timer.probe1'], 1);
    t.device._stopProbeControl();            // the app stops
    ctx.mock.timers.tick(90_000); await flush();
    assert.equal(count(t.device, 'probe_timer_elapsed'), 0);
    await t.device._resumeTimers(1);         // and starts again, after the timer ran out
    assert.equal(count(t.device, 'probe_timer_elapsed'), 1);
    assert.equal(t.device.values['togrill_timer.probe1'], 0);
    await t.device._resumeTimers(1);
    assert.equal(count(t.device, 'probe_timer_elapsed'), 1);
    for (const bad of [-1, 21601, NaN, '60']) await assert.rejects(t.device.setTimer(0, bad));
  });
}

test('ToGrill AT-02: its own alarm message does not alert twice', async () => {
  const t = at02(); await t.target(48); await t.read(48);
  await t.packet([0xA8, 0, 1, 1, 0xE0, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.equal(count(t.device, 'probe_reached_target'), 1);
});

test('Typhur Sync Dual: messages delivered twice are read once', async () => {
  const t = typhurDual(); await t.target(48);
  await t.read(47, 20, 2); await t.read(48, 20, 2);
  assert.equal(count(t.device, 'probe_reached_target'), 1);
  assert.deepEqual(t.device.errors, []);
});

test('Typhur Sync Dual: a probe in the charger never alarms', async () => {
  const t = typhurDual(); t.device.values['togrill_min.probe1'] = 50;
  await t.report({ cookingState: 'charging', curTemperature: null, curAmbientTemperature: null });
  assert.equal(t.device.values['alarm_generic.probe1'], false);
});
