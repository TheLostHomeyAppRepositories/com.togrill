'use strict';

// A pretend Homey, so that the real drivers run without a Homey or a thermometer.
const Module = require('node:module');
const manifest = require('../app.json');
const locales = { en: require('../locales/en.json'), sv: require('../locales/sv.json') };

class Device {
  constructor({ values = {}, settings = {}, store = {}, driverId, lang = 'sv' } = {}) {
    Object.assign(this, { values, settings, store, options: {}, listeners: {}, fired: [], errors: [] });
    this.driver = { manifest: manifest.drivers.find(d => d.id === driverId) };
    this.homey = {
      flow: {
        getDeviceTriggerCard: id => {
          const card = manifest.flow.triggers.find(t => t.id === id);
          if (!card) throw new Error(`No trigger ${id} in app.json`);
          return { trigger: async (device, tokens) => { this.fired.push({ id, ...tokens }); } };
        },
      },
      setTimeout, clearTimeout, setInterval, clearInterval,
      __: (key, vars = {}) => {
        const text = key.split('.').reduce((o, k) => o?.[k], locales[lang]);
        if (typeof text !== 'string') throw new Error(`Missing text ${key}`);
        return text.replace(/__(\w+)__/g, (_, k) => vars[k]);
      },
    };
    this.error = (...args) => this.errors.push(args.join(' '));
  }

  log() {}
  getName() { return 'Test'; }
  hasCapability(cap) { return cap in this.values; }
  getCapabilities() { return Object.keys(this.values); }
  getCapabilityValue(cap) { return this.values[cap] ?? null; }
  async setCapabilityValue(cap, value) {
    if (!(cap in this.values)) throw new Error(`Invalid Capability: ${cap}`);
    this.values[cap] = value;
  }
  async addCapability(cap) { this.values[cap] = null; }
  async removeCapability(cap) { delete this.values[cap]; }
  async setCapabilityOptions(cap, options) { this.options[cap] = options; }
  // Like Homey: the listener stays when the capability is removed.
  registerCapabilityListener(cap, fn) { (this.listeners[cap] ??= []).push(fn); }
  getSettings() { return this.settings; }
  getSetting(key) { return this.settings[key]; }
  async setSettings(values) { Object.assign(this.settings, values); }
  getStoreValue(key) { return this.store[key]; }
  async setStoreValue(key, value) { this.store[key] = value; }
}

const load = Module._load;
Module._load = (request, ...rest) => (request === 'homey'
  ? { Device, Driver: class {}, App: class {} } : load(request, ...rest));

const At02   = require('../drivers/at02/device');
const Typhur = require('../drivers/typhur-wt03/device');
const togrill = require('../lib/togrill-protocol');
const typhur  = require('../lib/typhur-protocol');

const settle = () => new Promise(resolve => { setImmediate(resolve); });

function values(driverId) {
  const { capabilities } = manifest.drivers.find(d => d.id === driverId);
  return Object.fromEntries(capabilities.map(c => [c, c.startsWith('alarm') ? false : c.startsWith('togrill_m') ? 0 : null]));
}

// Both thermometers behind the same three calls: target(), read(food, grill) and lost().
function at02(options = {}) {
  const device = new At02({ driverId: 'at02', values: values('at02'), ...options });
  device._initProbeControl();
  Object.assign(device, {
    _listening: new Set(), _disconnectedSet: new Set(), _prevActive: new Set(), _lastChannels: [], _faultSince: {}, _steady: {}, _visSig: null, _deviceStatus: null,
  });
  const packet = async bytes => { device._lastRawHex = null; device._onRaw(togrill.wrapPayload(Buffer.from(bytes))); await settle(); await settle(); };
  const frame = (food, grill) => packet([0xA1, ...togrill.tempToBytes(food), ...Array(10).fill(0xFF), ...togrill.tempToBytes(grill)]);
  return {
    device, packet,
    target: async t => { device.values['target_temperature.probe1'] = t; },
    once: (food, grill = 20) => frame(food, grill),
    // The AT-02 sends about one reading a second.
    read: async (food, grill = 20) => { for (let i = 0; i < 3; i++) await frame(food, grill); },
    lost: () => frame(null, 20),
    status: battery => packet([0xA0, battery, 0, 11, 0, 0xC0, 5]),
  };
}

function typhurDual(options = {}) {
  const device = new Typhur({ driverId: 'typhur-wt03', values: values('typhur-wt03'), ...options });
  device._initProbeControl();
  device._pending = new Map();
  device._assembler = new typhur.FrameAssembler();
  device._trgState  = device.homey.flow.getDeviceTriggerCard('typhur_state_changed');
  device._trgRemove = device.homey.flow.getDeviceTriggerCard('typhur_remove_from_heat');
  let target = 0;
  let seq = 0;
  const f10 = c => Math.round((c * 9 / 5 + 32) * 10);
  const report = async (probe, battery = 90, repeat = 1) => {
    const message = { cmdType: 'WT03:status:report', cmdData: { batteryValue: battery, probes: [{ probeColor: 'dark', batteryValue: 100, ...probe }] } };
    const frames = typhur.buildFrames(typhur.packEnvelope(message), seq, 180);
    seq += frames.length;
    for (const f of frames) for (let i = 0; i < repeat; i++) device._onData(f);
    await settle(); await settle();
  };
  const cook = (food, grill) => ({
    cookingState: 'cooking', curTemperature: f10(food), curAmbientTemperature: f10(grill), ...(target ? { setParams: [{ setTemperature: f10(target) }] } : {}),
  });
  return {
    device, report,
    target: async t => { target = t; },
    read: (food, grill = 20, repeat = 1) => report(cook(food, grill), 90, repeat),
    lost: () => report({ cookingState: 'lost' }),
    status: battery => report(cook(20, 20), battery),
  };
}

const count = (device, id) => device.fired.filter(f => f.id === id).length;

module.exports = { at02, typhurDual, both: { 'ToGrill AT-02': at02, 'Typhur Sync Dual': typhurDual }, count, manifest, locales, togrill, typhur, settle };
