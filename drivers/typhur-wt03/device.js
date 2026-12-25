'use strict';

const crypto      = require('crypto');
const ProbeDevice = require('../../lib/probe-device');
const protocol    = require('../../lib/typhur-protocol');

const RECONNECT_MIN_MS = 10_000;
const RECONNECT_MAX_MS = 60_000;
const STATUS_MS        = 60_000;   // ask for a status only when nothing came for this long
const SILENT_MS        = 180_000;  // no status for this long: the link is dead
const RECEIPT_MS       = 10_000;
const CONFIRM_MS       = 35_000;   // time to tap OK on the base
const FRAGMENT_MS      = 50;
const BIG_FRAME        = 180;      // much faster, the base itself sends 250 bytes
const SMALL_FRAME      = 20;       // works on every Bluetooth link
const STATES = ['standby', 'searching', 'charging', 'charged', 'cooking', 'ready', 'remove', 'resting',
  'overheat', 'error', 'lost'];
const WAITING_FOR_OK   = 10;       // receipt error code
const BATTERY_WARN     = 20;
const NO_USER          = '000000000000000000';

class TyphurDevice extends ProbeDevice {

  async onInit() {
    this._initProbeControl();
    this._assembler   = new protocol.FrameAssembler();
    this._pending     = new Map();   // cmdId → function that receives the receipt
    this._peripheral  = null;
    this._connecting  = false;
    this._stopped     = false;
    this._retryMs     = RECONNECT_MIN_MS;
    this._lastStatus  = 0;
    this._maxFrame    = BIG_FRAME;
    this._failures    = 0;
    this._session     = false;
    this._trgState    = this.homey.flow.getDeviceTriggerCard('typhur_state_changed');
    this._trgRemove   = this.homey.flow.getDeviceTriggerCard('typhur_remove_from_heat');
    if (!protocol.hasZstd()) {
      await this.setUnavailable(this.homey.__('typhur.old_homey'));
      return;
    }
    await this._syncCapabilities();
    this._registerControls();
    await this.setSettings({  // labels in the language of the Homey
      info_read:  this.homey.__('typhur.setting_read'),
      info_set:   this.homey.__('typhur.setting_set'),
      info_homey: this.homey.__('typhur.setting_homey'),
      info_app:   this.homey.__('typhur.setting_app'),
    }).catch(this.error);
    await this._resumeTimers(2);
    this._statusTimer = this.homey.setInterval(() => this._askIfQuiet(), STATUS_MS);
    this._connect().catch(this.error);
  }

  // A device added with an older version gets the newer capabilities here.
  async _syncCapabilities() {
    const { capabilities, capabilitiesOptions } = this.driver.manifest;
    for (const cap of capabilities) {
      if (this.hasCapability(cap)) continue;
      await this.addCapability(cap);
      if (capabilitiesOptions[cap]) await this.setCapabilityOptions(cap, this._named(cap, capabilitiesOptions[cap]));
    }
  }

  _fullOptions(cap) {
    return this.driver.manifest.capabilitiesOptions[cap];
  }

  // Min, max and timer live in Homey. The base never gets them.
  _registerControls() {
    for (const cap of this.getCapabilities().filter(c => c.startsWith('togrill_'))) {
      if (this.getCapabilityValue(cap) === null) this.setCapabilityValue(cap, 0).catch(this.error);
      const timer = cap.match(/^togrill_timer\.probe(\d)$/);
      this.registerCapabilityListener(cap, async value => {
        if (timer) await this._startTimer(Number(timer[1]) - 1, value * 60);
      });
    }
  }

  // ── Flow cards shared with the AT-02, registered in its driver ────────────

  async setRange(probeIdx, minC, maxC) {
    await this._storeProbeValue('togrill_min', probeIdx, minC);
    await this._storeProbeValue('togrill_max', probeIdx, maxC);
  }

  getProbeChoices(includeAmbient = false) {
    const has = cap => typeof this.getCapabilityValue(`measure_temperature.${cap}`) === 'number';
    const out = [1, 2].filter(n => has(`probe${n}`)).map(n => ({ id: String(n), name: this._probeName(n) }));
    if (includeAmbient) {
      out.push(...[1, 2].filter(n => has(`ambient${n}`))
        .map(n => ({ id: `ambient${n}`, name: `Grill (ambient) – ${this._probeName(n)}` })));
    }
    return out;
  }

  // The target is set on the base or in the Typhur app.
  _targetOf(n) {
    return this.getCapabilityValue(`measure_temperature.target${n}`);
  }

  async onDeleted() { await this._stop(); }

  async onUninit() { await this._stop(); }

  async _stop() {
    this._stopped = true;
    this.homey.clearInterval(this._statusTimer);
    this.homey.clearTimeout(this._retryTimer);
    this._stopProbeControl();
    if (this._peripheral) await this._peripheral.disconnect().catch(() => {});
  }

  // ── Connection ────────────────────────────────────────────────────────────

  async _connect() {
    if (this._connecting || this._peripheral || this._stopped) return;
    this._connecting = true;
    let peripheral = null;
    try {
      const ad = await this.homey.ble.find(this.getStoreValue('peripheralUuid'));
      this.log(`Found, rssi=${ad.rssi}, connecting`);
      peripheral = await ad.connect();
      peripheral.once('disconnect', () => this._onDisconnect(peripheral));
      this._peripheral = peripheral;
      // Data from an earlier subscription must not mix with this one.
      const link = {};
      this._link = link;
      this._assembler.reset();
      this._sequence = 0;
      this._seqNo    = 0;

      const services = await peripheral.discoverServices();
      const service  = services.find(s => shortUuid(s.uuid) === protocol.SERVICE_UUID);
      if (!service) throw new Error(`Service not found, has: ${services.map(s => shortUuid(s.uuid)).join(', ')}`);
      const chars  = await service.discoverCharacteristics();
      const notify = chars.find(c => shortUuid(c.uuid) === protocol.NOTIFY_UUID);
      this._write  = chars.find(c => shortUuid(c.uuid) === protocol.WRITE_UUID);
      if (!notify || !this._write) throw new Error('Characteristics not found');
      await notify.subscribeToNotifications(data => {
        if (this._link === link) this._onData(data);
      });

      if (!await this._startSession()) {
        // Pairing must not loop: it lights up the base every time.
        this._stopped = true;
        this.homey.clearInterval(this._statusTimer);
        await this.setUnavailable(this.homey.__('typhur.not_paired'));
        return;
      }
      this._retryMs  = RECONNECT_MIN_MS;
      this._failures = 0;
      await this.setAvailable();
      this.log('Session started');
      await this._send('device:status:request', {});
    } catch (err) {
      this.error(`Connect failed: ${this._reason(err)}`);
      this._maxFrame = this._maxFrame === BIG_FRAME ? SMALL_FRAME : BIG_FRAME;
      // One failed attempt is normal, for example when the phone app just let go.
      if (++this._failures === 2) await this.setUnavailable(this.homey.__('typhur.no_contact')).catch(this.error);
    } finally {
      this._connecting = false;
      if (this._stopped || !this._session) {
        if (peripheral) await peripheral.disconnect().catch(() => {});
        this._peripheral = null;
      }
      if (!this._peripheral) this._retry();
    }
  }

  _onDisconnect(peripheral) {
    if (this._peripheral !== peripheral) return;
    this.log('Disconnected');
    this._peripheral = null;
    this._session    = false;
    for (const done of [...this._pending.values()]) done(null);
    if (!this._connecting) this._retry();
  }

  _retry() {
    if (this._stopped) return;
    this.homey.clearTimeout(this._retryTimer);
    this.log(`Next attempt in ${this._retryMs / 1000} s`);
    this._retryTimer = this.homey.setTimeout(() => this._connect().catch(this.error), this._retryMs);
    this._retryMs = Math.min(this._retryMs * 2, RECONNECT_MAX_MS);
  }

  _askIfQuiet() {
    const quiet = Date.now() - this._lastStatus;
    if (!this._session || quiet < STATUS_MS) return;
    if (quiet >= SILENT_MS) {  // the link can die without a disconnect
      this.log('No status from the base, connecting again');
      const peripheral = this._peripheral;
      this._onDisconnect(peripheral);
      peripheral.disconnect().catch(() => {});
      return;
    }
    this._send('device:status:request', {}).catch(err => this.error(`Status request failed: ${this._reason(err)}`));
  }

  // ── Session. The user ID can be a Typhur account ID: never log it. ────────

  async _startSession() {
    this._session = false;
    let userId = this.getStoreValue('userId') || NO_USER;
    for (let attempt = 0; attempt < 2; attempt++) {
      const [receipt] = await this._trust(userId, 'direct');
      if (!receipt) throw new Error('No reply to the session request');
      this.log(`Direct session: success=${receipt.success} error=${receipt.errorCode} names an owner=${!!receipt.userId}`);
      if (receipt.success) return this._trusted(userId);
      if (!receipt.userId || receipt.userId === userId) break;
      userId = receipt.userId;
    }
    if (this.getStoreValue('paired')) {
      await this.setStoreValue('paired', false);  // ask the base at the next start, as the text says
      return false;
    }

    userId = Array.from({ length: 18 }, (_, i) => crypto.randomInt(i ? 0 : 1, 10)).join('');
    this.log('Asking the base to pair, waiting for OK on the base');
    const [first, second] = await this._trust(userId, 'pair');
    const receipt = first?.errorCode === WAITING_FOR_OK ? second : first;
    this.log(`Pairing: success=${!!receipt?.success} error=${receipt?.errorCode}`);
    if (!receipt?.success) return false;
    await this._trusted(userId);
    await this._send('BT:Pair:Result', { result: 'success' });
    return true;
  }

  async _trusted(userId) {
    await this.setStoreValue('userId', userId);
    await this.setStoreValue('paired', true);
    this._session    = true;
    this._lastStatus = Date.now();
    return true;
  }

  // Resolves with the receipts: one, or two when the base first waits for OK.
  async _trust(userId, mode) {
    const command = this._command('BT:apply:trust', {
      userId, deviceModel: 'Homey', mode, lengthUnit: 'cm', temperatureUnit: 'C', weightUnit: 'g',
    });
    const receipts = [];
    let timer;
    const answer = new Promise(resolve => {
      const wait = ms => { timer = this.homey.setTimeout(() => resolve(receipts), ms); };
      this._pending.set(command.cmdId, receipt => {
        this.homey.clearTimeout(timer);
        if (receipt) receipts.push(receipt);
        if (receipt?.errorCode === WAITING_FOR_OK && receipts.length === 1) wait(CONFIRM_MS);
        else resolve(receipts);
      });
      wait(RECEIPT_MS);
    });
    try {
      await this._sendCommand(command);
      return await answer;
    } finally {
      this.homey.clearTimeout(timer);
      this._pending.delete(command.cmdId);
    }
  }

  // ── Sending ───────────────────────────────────────────────────────────────

  _command(type, data) {
    return protocol.buildCommand(type, data, {
      seqNo:    ++this._seqNo,
      deviceId: this.getStoreValue('peripheralUuid').replace(/[^0-9a-f]/gi, '').toUpperCase(),
    });
  }

  async _send(type, data) {
    await this._sendCommand(this._command(type, data));
  }

  // One message at a time, so that frames never mix.
  async _sendCommand(command) {
    const job = (this._queue || Promise.resolve()).then(async () => {
      if (!this._peripheral) throw new Error('Not connected');
      const frames = protocol.buildFrames(protocol.packEnvelope(command), this._sequence, this._maxFrame);
      this._sequence = (this._sequence + frames.length) & 0xFF;
      this.log(`→ ${command.cmdType} in ${frames.length} frame(s)`);
      for (const frame of frames) {
        await this._write.write(frame);
        await new Promise(resolve => this.homey.setTimeout(resolve, FRAGMENT_MS));
      }
    });
    this._queue = job.catch(() => {});
    return job;
  }

  // ── Receiving ─────────────────────────────────────────────────────────────

  _onData(data) {
    try {
      for (const payload of this._assembler.feed(data)) this._onMessage(protocol.unpackEnvelope(payload));
    } catch (err) {
      this.error(`Message ignored: ${err.message}`);
    }
  }

  _onMessage(message) {
    const type = typeof message.cmdType === 'string' ? message.cmdType.slice(0, 40) : '?';
    if (type === 'device:cmd:receipt') {
      const receipt = protocol.parseReceipt(message);
      for (const [cmdId, done] of this._pending) {
        // The base may shorten the ID it sends back.
        if (receipt.cmdId?.length >= 8 && (cmdId.startsWith(receipt.cmdId) || receipt.cmdId.startsWith(cmdId))) {
          done(receipt);
          break;
        }
      }
    } else if (type.endsWith(':status:report')) {
      this._lastStatus = Date.now();
      this._onStatus(protocol.parseStatus(message)).catch(this.error);
    }
  }

  async _onStatus(status) {
    const battery = this.getCapabilityValue('measure_battery');
    await this._set('measure_battery', status.battery);
    if (status.battery !== null && status.battery < BATTERY_WARN && (battery === null || battery >= BATTERY_WARN)) {
      this._trgBatteryLow.trigger(this, { battery_level: status.battery }, {}).catch(this.error);
    }

    const ambients = [];
    for (const n of [1, 2]) {
      const probe = status.probes[n] || {};
      const lost  = !probe.state || probe.state === 'lost';
      const food    = lost ? null : probe.food ?? null;
      const ambient = lost ? null : probe.ambient ?? null;
      await this._set(`measure_temperature.probe${n}`, food);
      await this._set(`measure_temperature.ambient${n}`, ambient);
      await this._set(`measure_temperature.target${n}`, probe.target ?? null);
      await this._set(`measure_battery.probe${n}`, probe.battery ?? null);
      await this._set(`typhur_time_left.probe${n}`, probe.timeLeft ?? null);
      await this._setState(n, STATES.includes(probe.state) ? probe.state : 'unknown');

      if (ambient !== null) ambients.push(ambient);
      if (food !== null) {
        this._evaluateProbeAlarms(n - 1, food);
      } else {  // in the charger or lost
        if (!lost) this._probeTargetReached.delete(n - 1);  // a short dropout is still the same cook
        await this._set(`alarm_generic.probe${n}`, false);
      }
    }
    if (ambients.length) {
      this._evaluateAmbientAlarms(Math.max(...ambients), Math.min(...ambients));
    } else {
      await this._set('alarm_generic.ambient_high', false);
      await this._set('alarm_generic.ambient_low', false);
    }
  }

  // The base sends a status every few seconds; only changes are passed on.
  async _set(cap, value) {
    if (this.getCapabilityValue(cap) !== value) await this.setCapabilityValue(cap, value);
  }

  async _setState(n, state) {
    const cap  = `typhur_state.probe${n}`;
    const prev = this.getCapabilityValue(cap);
    if (prev === state) return;
    await this.setCapabilityValue(cap, state);
    if (prev === null || prev === undefined) return;  // first reading, nothing has changed
    this.log(`Probe ${n}: ${prev} → ${state}`);
    this._trgState.trigger(this, { ...this._probeTokens(n), state }, {}).catch(this.error);
    if (state === 'lost') {
      this._raiseProbeDisconnected();
      this._trgDisconnected.trigger(this, this._probeTokens(n), {}).catch(this.error);
    } else if (prev === 'lost' && this.getCapabilityValue(`typhur_state.probe${3 - n}`) !== 'lost') {
      this._clearProbeDisconnected();
    }
    if (state === 'remove') this._trgRemove.trigger(this, this._probeTokens(n), {}).catch(this.error);
  }

}

function shortUuid(uuid) {
  return uuid.toLowerCase().replace(/-/g, '').replace(/^0000([0-9a-f]{4})00001000800000805f9b34fb$/, '$1');
}

module.exports = TyphurDevice;
