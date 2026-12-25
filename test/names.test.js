'use strict';

const test = require('node:test');
const assert = require('node:assert');
const { both, at02, manifest, settle } = require('./helpers');

for (const [model, make] of Object.entries(both)) {
  test(`${model}: a probe name shows on the device and in Flows`, async () => {
    const t = make(); const { device } = t;
    const save = async values => {
      const newSettings = { ...device.settings, ...values };
      await device.onSettings({ newSettings, changedKeys: Object.keys(values) });
      device.settings = newSettings;
      for (let i = 0; i < 5; i++) await settle();
    };
    assert.equal(device._probeName(1), 'Sond 1');  // paired with an older version, no setting
    await save({ name_1: '  Salmon ' });
    for (const [cap, options] of Object.entries(device.options)) {
      assert.match(cap, /1$/);
      assert.ok(options.title.en.includes('Salmon') && options.title.sv.includes('Salmon'), cap);
      const texts = { title: 0, insightsTitleTrue: 0, insightsTitleFalse: 0 };
      assert.deepEqual({ ...options, ...texts }, { ...device._fullOptions(cap), ...texts });
    }
    await t.target(48); await t.read(48);
    assert.deepEqual(device.fired.find(f => f.id === 'probe_reached_target'), { id: 'probe_reached_target', probe: 1, name: 'Salmon' });
    assert.deepEqual(device.getProbeChoices(), [{ id: '1', name: 'Salmon' }]);
    await save({ name_1: 'A$&B' });
    assert.equal(device.options['measure_temperature.probe1'].title.sv, 'A$&B');
    await save({ name_1: 'x'.repeat(500) });
    assert.equal(device._probeName(1).length, 30);
    await save({ name_1: '' });
    assert.equal(device.options['measure_temperature.probe1'].title.sv, 'Sond 1');
  });

  // Seen live 2026-12-25: the titles changed, but Homey had empty names afterwards.
  test(`${model}: changing the titles does not wipe the saved name`, async () => {
    const { device } = make({ settings: { name_1: '', name_2: '', auto_silence: false } });
    device._autoSilenceBuzzer = async () => {};
    const old = { ...device.settings };
    const setOptions = device.setCapabilityOptions.bind(device);
    device.setCapabilityOptions = async (...args) => { await settle(); device.settings = { ...old }; return setOptions(...args); };
    const save = async values => {
      const newSettings = { ...device.settings, ...values };
      await device.onSettings({ newSettings, changedKeys: Object.keys(values) });
      device.settings = newSettings;
    };
    await save({ name_1: 'Salmon', auto_silence: true });
    await settle();
    await save({ name_1: 'Trout' });             // saved again before the titles are done
    await save({ name_2: 'Steak' });
    for (let i = 0; i < 120; i++) await settle();
    assert.deepEqual(device.settings, { name_1: 'Trout', name_2: 'Steak', auto_silence: true });
    assert.equal(device.options['measure_temperature.probe1'].title.sv, 'Trout');
    assert.equal(device.options['measure_temperature.probe2'].title.sv, 'Steak');
    assert.equal(device._probeName(1), 'Trout');
  });

  test(`${model}: every trigger sends exactly the tags it promises`, async () => {
    const t = make();
    Object.assign(t.device.values, { 'togrill_max.ambient': 100, 'togrill_min.ambient': 50 });
    await t.target(48); await t.status(50); await t.status(10); await t.read(48, 120); await t.read(40, 30); await t.lost();
    t.device._stopProbeControl();
    assert.ok(new Set(t.device.fired.map(f => f.id)).size >= 5);
    for (const { id, ...tokens } of t.device.fired) {
      const card = manifest.flow.triggers.find(c => c.id === id);
      assert.deepEqual(Object.keys(tokens).sort(), card.tokens.map(x => x.name).sort(), id);
      for (const x of card.tokens) assert.equal(typeof tokens[x.name], x.type, `${id}.${x.name}`);
    }
  });
}

test('ToGrill AT-02: a probe plugged in later gets its name', async () => {
  const { device } = at02({ settings: { name_2: 'Steak' } });
  delete device.values['togrill_max.probe2'];
  await device._setCapVisible('togrill_max.probe2', true, { en: 'Max – Probe 2', sv: 'Max – Sond 2' });
  assert.equal(device.options['togrill_max.probe2'].title.sv, 'Max – Steak');
  assert.equal(device.options['togrill_max.probe2'].max, 300);
});
