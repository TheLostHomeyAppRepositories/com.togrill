'use strict';

// Texts, versions, pictures and what older installations depend on.
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { both, manifest, locales } = require('./helpers');

const root = path.join(__dirname, '..');
const read = file => fs.readFileSync(path.join(root, file), 'utf8');
const files = (dir = '') => fs.readdirSync(path.join(root, dir), { withFileTypes: true }).flatMap(e => {
  const rel = path.join(dir, e.name);
  if (['node_modules', 'test'].includes(e.name)) return [];
  if (e.isDirectory() && e.name.startsWith('.') && e.name !== '.homeycompose') return [];
  return e.isDirectory() ? files(rel) : [rel];
});

test('every text exists in English and Swedish', () => {
  const walk = (value, where) => {
    if (!value || typeof value !== 'object') return;
    if ('en' in value || 'sv' in value) assert.ok(value.en?.length && value.sv?.length, where);
    for (const [k, v] of Object.entries(value)) walk(v, `${where}.${k}`);
  };
  walk(manifest, 'app.json');
  walk(JSON.parse(read('.homeychangelog.json')), 'changelog');
  const keys = o => Object.entries(o).flatMap(([k, v]) => (typeof v === 'object' ? keys(v).map(x => `${k}.${x}`) : [k])).sort();
  assert.deepEqual(keys(locales.en), keys(locales.sv));
});

test('one version everywhere, with a changelog entry', () => {
  const { version } = manifest;
  assert.equal(JSON.parse(read('package.json')).version, version);
  assert.equal(JSON.parse(read('.homeycompose/app.json')).version, version);
  assert.equal(Object.keys(JSON.parse(read('.homeychangelog.json')))[0], version);
});

test('the manual and store texts name both thermometers, in both languages', () => {
  const [en, sv] = read('docs/MANUAL.md').split('## Svenska');
  for (const text of [en, sv, read('README.txt'), read('README.sv.txt')]) {
    assert.match(text, /YABBA|AT-02/); assert.match(text, /AT-02/); assert.match(text, /Typhur Sync Dual/);
  }
  for (const file of ['README.txt', 'README.sv.txt']) {
    assert.doesNotMatch(read(file), /https?:|\*\*|^#/m);
    assert.ok(read(file).trim().split(/\n\s*\n/).length <= 2);
  }
});

test('devices and Flows from v1.6.3 keep working', () => {
  assert.equal(manifest.id, 'com.togrill');
  const cards = {
    triggers: { probe_reached_target: ['probe'], probe_disconnected: ['probe'], ambient_critical: ['temperature'], grill_temp_low: ['temperature'], battery_low: ['battery_level'], probe_timer_elapsed: ['probe'] },
    conditions: { probe_temp_above: ['device', 'probe', 'temperature'] },
    actions: { set_target_temperature: ['device', 'probe', 'temperature'], set_probe_timer: ['device', 'probe', 'seconds'], set_probe_range: ['device', 'probe', 'min_temp', 'max_temp'], set_grill_type: ['device', 'probe', 'grill_type'], set_taste: ['device', 'probe', 'taste'] },
  };
  for (const [kind, list] of Object.entries(cards)) for (const [id, names] of Object.entries(list)) {
    const card = manifest.flow[kind].find(c => c.id === id);
    assert.ok(card, id);
    const has = (kind === 'triggers' ? card.tokens : card.args).map(x => x.name);
    if (kind === 'triggers') for (const n of names) assert.ok(has.includes(n), `${id}.${n}`);
    else assert.deepEqual(has.sort(), [...names].sort(), id);
  }
  for (const c of ['togrill_min', 'togrill_max', 'togrill_timer', 'togrill_grill_type', 'togrill_taste', 'togrill_rssi', 'togrill_target']) assert.ok(manifest.capabilities[c], c);
});

test('store and driver pictures have the sizes Athom asks for', () => {
  const size = file => {
    const b = fs.readFileSync(path.join(root, file));
    if (b.readUInt32BE(0) === 0x89504E47) return [b.readUInt32BE(16), b.readUInt32BE(20)];
    for (let i = 2; i < b.length;) {
      const marker = b[i + 1];
      if (marker >= 0xC0 && marker <= 0xC2) return [b.readUInt16BE(i + 7), b.readUInt16BE(i + 5)];
      i += 2 + b.readUInt16BE(i + 2);
    }
    throw new Error(`No size in ${file}`);
  };
  const app = { small: [250, 175], large: [500, 350], xlarge: [1000, 700] };
  const driver = { small: [75, 75], large: [500, 500], xlarge: [1000, 1000] };
  for (const [k, file] of Object.entries(manifest.images)) assert.deepEqual(size(file), app[k], file);
  for (const d of manifest.drivers) for (const [k, file] of Object.entries(d.images)) assert.deepEqual(size(file), driver[k], file);
});

test('no unsafe code, private addresses, secrets or extra permissions', () => {
  assert.deepEqual(manifest.permissions, ['homey:wireless:ble']);
  assert.deepEqual(Object.keys(JSON.parse(read('package.json')).dependencies), []);
  for (const file of files().filter(f => /\.(js|json|md|txt|html)$/.test(f))) {
    const text = read(file);
    assert.doesNotMatch(text, /\b(?:192\.168|10\.\d+)\.\d+\.\d+\b|\b(?:[0-9a-f]{2}:){5}[0-9a-f]{2}\b/i, file);
    if (/\.(js|html)$/.test(file)) assert.doesNotMatch(text, /\beval\(|new Function\(/, file);
  }
  assert.ok(!files().includes('env.json'));
});

test('the pairing pages take every text from the language files', () => {
  for (const driver of ['at02/pair/list_devices.html', 'typhur-wt03/pair/start.html']) {
    const page = read(`drivers/${driver}`);
    const keys = [...page.matchAll(/data-i18n="([^"]+)"|Homey\.__\('([^']+)'\)/g)].map(m => m[1] || m[2]);
    assert.ok(keys.length >= 6, driver);
    for (const key of keys) for (const lang of ['en', 'sv']) assert.equal(typeof key.split('.').reduce((o, k) => o?.[k], locales[lang]), 'string', `${lang} ${key}`);
    const visible = page.replace(/<(style|script)[\s\S]*?<\/\1>/g, '').replace(/<[^>]+>/g, '').trim();
    assert.equal(visible, '', driver);
  }
});

test('the log never holds names or addresses of Bluetooth devices, or the Typhur user id', () => {
  for (const file of files().filter(f => /^(app|lib|drivers).*\.js$/.test(f))) {
    for (const line of read(file).split('\n').filter(l => /this\.(log|error)\(/.test(l))) {
      assert.doesNotMatch(line, /localName|\$\{uuid|\ba\.uuid|ad\.uuid|peripheralUuid|(?<!!!receipt\.)userId|RAW/, `${file}: ${line.trim()}`);
    }
  }
});

test('the address of a thermometer is removed from the error texts of Homey', async () => {
  for (const make of Object.values(both)) {
    const { device } = make({ store: { peripheralUuid: 'a1b2c3d4e5f6' } });
    Object.assign(device, { _connecting: false, _peripheral: null, _stopped: false, _failures: 0, _retry: () => {} });
    const lines = [];
    device.log = device.error = (...args) => lines.push(args.join(' '));
    device.homey.ble = { find: async () => { throw new Error('Peripheral Not Found: a1b2c3d4e5f6'); }, discover: async () => [] };
    await device._connect();
    assert.ok(lines.some(l => l.includes('Connect failed')));
    assert.doesNotMatch(lines.join('\n'), /a1b2c3d4e5f6/);
  }
});
