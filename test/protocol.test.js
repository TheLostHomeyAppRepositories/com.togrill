'use strict';

// Everything over Bluetooth is untrusted: broken data may give an error, never a crash or a wrong value.
const test = require('node:test');
const assert = require('node:assert');
const { at02, typhurDual, count, togrill, typhur, settle } = require('./helpers');

let seed = 20261225;
const rnd = n => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return (seed >> 8) % n; };
const noise = n => Buffer.from(Array.from({ length: n }, () => rnd(256)));

test('AT-02: temperatures survive the trip both ways', () => {
  for (let c = -40; c <= 300; c += 0.1) {
    const v = Math.round(c * 10) / 10;
    assert.equal(togrill.bytesToTemp(...togrill.tempToBytes(v)), v);
  }
  assert.equal(togrill.bytesToTemp(0xFF, 0xFF), null);
});

test('AT-02: target and range are sent in the right bytes', () => {
  assert.equal(togrill.encodeTarget(0, 48).toString('hex').slice(8, -2), 'a3000101e00000');
  assert.equal(togrill.encodeRange(1, 50, 60).toString('hex').slice(8, -2), 'a3010001f40258');
});

test('AT-02: 5000 broken packets never crash the driver', async () => {
  const { device } = at02();
  for (let i = 0; i < 5000; i++) {
    device._lastRawHex = null;
    device._onRaw(i % 2 ? noise(rnd(30)) : togrill.wrapPayload(Buffer.concat([Buffer.from([0xA0 + rnd(9)]), noise(rnd(16))])));
  }
  await settle();
  device._stopProbeControl();
});

test('Typhur: envelope and frames survive the trip in every frame size', () => {
  const message = { cmdType: 'x', text: 'åäö'.repeat(150) };
  for (const size of [20, 180, 250]) {
    const a = new typhur.FrameAssembler();
    const out = typhur.buildFrames(typhur.packEnvelope(message), 250, size).flatMap(f => a.feed(f));
    assert.equal(out.length, 1);
    assert.deepEqual(typhur.unpackEnvelope(out[0]), message);
  }
});

test('Typhur: one changed byte is always refused', () => {
  const good = typhur.packEnvelope({ cmdType: 'x', n: 123 });
  for (let i = 0; i < good.length; i++) {
    const bad = Buffer.from(good); bad[i] ^= 0x01;
    assert.throws(() => typhur.unpackEnvelope(bad), undefined, `byte ${i}`);
  }
});

test('Typhur: too much data is refused and the next message works', () => {
  const a = new typhur.FrameAssembler();
  assert.throws(() => { for (let i = 0; i < 1000; i++) a.feed(Buffer.concat([Buffer.from([0x4D, 0x10, i & 255, 200]), noise(200)])); }, /Too much data/);
  a.reset();
  assert.equal(typhur.buildFrames(typhur.packEnvelope({ ok: 1 }), 0, 180).flatMap(f => a.feed(f)).length, 1);
});

test('Typhur: 5000 broken notifications and strange field types never crash the driver', async () => {
  const { device, report } = typhurDual();
  for (let i = 0; i < 5000; i++) device._onData(noise(rnd(60)));
  device._assembler.reset();
  for (const probes of [null, 'x', [null], [{ probeColor: '__proto__' }], [{ probeColor: 'dark', curTemperature: 'hot', cookingState: 5, setParams: 'x' }]]) {
    device._onMessage({ cmdType: 'WT03:status:report', cmdData: { probes, batteryValue: {} } });
    await settle();
  }
  await report({ cookingState: 'cooking', curTemperature: 1184, curAmbientTemperature: 2480 });
  assert.equal(device.values['measure_temperature.probe1'], 48);
  assert.equal(device.values['measure_temperature.ambient1'], 120);
});

const food = (hi, lo) => [0xA1, hi, lo, ...Array(10).fill(0xFF), 0, 200];

test('AT-02: frozen food at -18 °C is shown as -18', async () => {
  const t = at02(); await t.packet(food(0x80, 0xB4));
  assert.equal(t.device.values['measure_temperature.probe1'], -18);
});

test('AT-02: an error code from the probe is not a temperature', async () => {
  for (const [hi, lo] of [[0xEF, 0xFF], [0xF0, 0x00], [0x80, 0x00]]) {
    const t = at02(); await t.target(48); await t.read(20); await t.packet(food(hi, lo));
    t.device._stopProbeControl();
    assert.equal(count(t.device, 'probe_reached_target'), 0);
  }
});
