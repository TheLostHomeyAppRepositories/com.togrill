'use strict';

const ProbeDevice = require('../../lib/probe-device');
const protocol    = require('../../lib/togrill-protocol');

const { MAX_TIMER_MIN } = ProbeDevice;

const RECONNECT_MS   = 10_000;
const POLL_MS        = 10_000;   // fallback read-poll interval
const SILENT_MS      = 120_000;  // no answer for this long: the link is dead
const SETUP_MS       = 60_000;   // the setup of a new link that takes longer than this hangs
const FAULT_MS       = 60_000;   // a probe may give faulty readings this long before it counts as disconnected
const STEADY_READINGS = 3;  // readings in a row before a probe that was just plugged in can alarm
const STEADY_C = 10;        // °C they may differ from one to the next
const BATTERY_WARN   = 20;
const DEFAULT_MIN_C  = 20;
const DEFAULT_MAX_C  = 100;

const KEPT = /^(target_temperature|togrill_(min|max|grill_type|taste))\.probe/;

const ALARM_TEXTS = {
  'alarm_generic.ambient_high': {
    insightsTitleTrue:  { en: 'The grill is too hot',         sv: 'Grillen är för varm' },
    insightsTitleFalse: { en: 'The grill is no longer too hot', sv: 'Grillen är inte längre för varm' },
  },
  'alarm_generic.ambient_low': {
    insightsTitleTrue:  { en: 'The grill is too cold',         sv: 'Grillen är för kall' },
    insightsTitleFalse: { en: 'The grill is no longer too cold', sv: 'Grillen är inte längre för kall' },
  },
  'alarm_generic.probe_disconnected': {
    insightsTitleTrue:  { en: 'A probe was disconnected',        sv: 'En sond kopplades ur' },
    insightsTitleFalse: { en: 'Probe disconnected alarm is over', sv: 'Larmet om urkopplad sond är över' },
  },
};

class ToGrillDevice extends ProbeDevice {

  // ── Lifecycle ────────────────────────────────────────────────────────────

  async onInit() {
    this.log(`Device init: "${this.getName()}"`);

    this._initProbeControl();
    this._peripheral      = null;
    this._notifyChar      = null;
    this._writeChar       = null;
    this._reconnectTimer  = null;
    this._pollTimer       = null;
    this._deviceStatus    = null;
    this._listening       = new Set();  // capabilities that already have a listener
    this._disconnectedSet = new Set();
    this._connectErr      = null;
    this._failures        = 0;         // failed connection attempts in a row
    this._connecting      = false;     // guard against overlapping _connect() attempts
    this._lastRawHex      = null;
    this._lastRawTime     = 0;  // tracks which probe indices are currently disconnected
    this._lastAmbient     = null;  // last grill (ambient) temp, for threshold re-evaluation
    this._prevActive      = new Set();  // probe indices that reported a temp on the previous frame
    this._faultSince      = {};         // probe index → time of its first faulty reading in a row
    this._steady          = {};         // probe index → good readings in a row since it was plugged in
    this._lastChannels    = [];         // last raw A1 channel temps (null = unplugged)
    this._visSig          = null;       // signature of the currently-shown probe/ambient set
    this._lastBattery     = null;       // last known battery %, preserved across the battery-cap migration
    this._autoSilence     = this.getSetting('auto_silence') === true;  // auto-silence the device buzzer on alarms


    // Migration: add capabilities introduced in updates to already-paired
    // devices (new caps only auto-apply to freshly-paired devices otherwise).
    await this._ensureCapabilities();
    await this._migrateCaps_v161();
    await this._migrateScales_v151();
    await this._migrateScales_v170();

    // The app can have stopped while a probe's controls were being added.
    for (const cap of this.getCapabilities()) await this._restoreKept(cap).catch(this.error);

    // Register capability listeners for every control capability that currently
    // exists. Capabilities hidden for unplugged probes get their listener when
    // _setCapVisible() adds them, so we only register what's present now.
    for (let n = 1; n <= 4; n++) {
      for (const { cap } of this._probeCaps(n)) this._registerListenerFor(cap);
    }
    for (const { cap } of this._ambientCaps()) this._registerListenerFor(cap);

    // Initialise the grill thresholds to 0 (= disabled) when unset.
    for (const cap of ['togrill_min.ambient', 'togrill_max.ambient']) {
      if (this.hasCapability(cap) && this.getCapabilityValue(cap) == null) {
        await this.setCapabilityValue(cap, 0).catch(() => {});
      }
    }

    // Continue countdowns that were running before a restart.
    await this._resumeTimers(4);

    this._startWatchdog();
    await this._connect();
  }

  async onAdded() {
    this.log(`Device "${this.getName()}" added`);
    await this.setSettings({ ble_uuid: this.getStoreValue('peripheralUuid') || 'Unknown' })
      .catch(() => {});
  }

  async onDeleted() {
    this._stopWatchdog();
    this._stopPoll();
    this._stopProbeControl();
    if (this._peripheral) {
      await this._peripheral.disconnect().catch(() => {});
      this._peripheral = null;
    }
  }

  async onUninit() {
    this._stopWatchdog();
    this._stopPoll();
    this._stopProbeControl();
    if (this._peripheral) {
      await this._peripheral.disconnect().catch(() => {});
      this._peripheral = null;
    }
  }

  // Ensure the always-present base capabilities exist on already-paired devices.
  // The per-probe and ambient capabilities are NOT added here — their visibility
  // is driven dynamically by _syncProbeVisibility() so unplugged probes and a
  // missing grill sensor stay hidden instead of cluttering the device view.
  async _ensureCapabilities() {
    const base = {
      'measure_battery':                  null,  // system capability — uses its own title
      'alarm_generic.probe_disconnected': { en: 'Probe Disconnected', sv: 'Sond urkopplad' },
    };
    for (const [cap, title] of Object.entries(base)) {
      if (!this.hasCapability(cap)) {
        try {
          await this.addCapability(cap);
          if (title) await this.setCapabilityOptions(cap, { title, ...(this._capOpts(cap) || {}) });
          this.log(`Added capability ${cap}`);
        } catch (e) {
          this.error(`addCapability ${cap} failed: ${e.message}`);
        }
      }
    }
  }

  // The complete set of capabilities this driver defines, base + per-probe +
  // ambient. Built from the same sources that drive visibility so it can never
  // drift from what the manifest declares. Anything on a paired device that is
  // NOT in this set is an orphan from an older version.
  _knownCapabilities() {
    const set = new Set([
      'measure_battery',                  // system battery indicator
      'alarm_generic.probe_disconnected', // always-present base alarm
    ]);
    for (let n = 1; n <= 4; n++) for (const { cap } of this._probeCaps(n)) set.add(cap);
    for (const { cap } of this._ambientCaps()) set.add(cap);
    return set;
  }

  // Converge battery + target temperature to their final system capabilities and
  // retire signal strength entirely, then sweep away any capability this driver no
  // longer defines:
  //   battery → system measure_battery           (standard indicator + Insights)
  //   target  → system target_temperature.probeN
  //   signal  → REMOVED (both togrill_rssi and the short-lived measure_signal_strength
  //             are swept away; peripheral.updateRssi() isn't supported on this
  //             firmware, so a reading would just freeze and look broken)
  // Using the system capabilities is a certification requirement (use the built-in
  // capability when one fits). Source states handled: v1.5.x (togrill_battery +
  // togrill_rssi + togrill_target) and the v1.6.2 beta (measure_signal_strength).
  //
  // IMPORTANT: the custom capability DEFINITIONS (.homeycompose/capabilities/
  // togrill_rssi.json + togrill_target.json) MUST stay in the app even though no
  // driver references them any more. A paired device still lists them in its
  // stored capability set; if the app no longer defines a capability the device
  // has, Homey can't validate the device's capability array and EVERY
  // add/remove/setCapabilityValue throws "Invalid Capability" — which jams this
  // migration and even blocks measure_temperature from being added. Only delete
  // those two definition files in a LATER release, once every device has migrated.
  //
  // This MUST run every boot and be idempotent — it is NOT guarded by a one-shot
  // store flag. The previous flag-guarded version is exactly why the orphan
  // survived: once the flag was set (e.g. by v1.6.0, or after a removeCapability
  // silently failed), the cleanup early-returned forever and the crash recurred.
  async _migrateCaps_v161() {
    try {
      // Preserve values across the two known renames before the sweep removes
      // the legacy capabilities. measure_battery is always present (added by
      // _ensureCapabilities), so we only copy the value into it.
      if (this.hasCapability('togrill_battery')) {
        const v = this.getCapabilityValue('togrill_battery');
        if (v != null) this._lastBattery = v;
      }
      if (this._lastBattery != null && this.hasCapability('measure_battery')) {
        await this.setCapabilityValue('measure_battery', this._lastBattery).catch(() => {});
      }
      // Signal strength is retired — no value to preserve. Any leftover
      // togrill_rssi / measure_signal_strength is dropped by the sweep below.

      // Target temperature: custom togrill_target.probeN → system target_temperature.probeN.
      // Only migrate the probe slots that currently exist (visibility adds/removes
      // the rest at runtime); copy the value before the sweep drops the old cap.
      for (let n = 1; n <= 4; n++) {
        const oldCap = `togrill_target.probe${n}`;
        const newCap = `target_temperature.probe${n}`;
        if (!this.hasCapability(oldCap)) continue;
        const v = this.getCapabilityValue(oldCap);
        if (!this.hasCapability(newCap)) {
          await this.addCapability(newCap)
            .catch(e => this.error(`addCapability ${newCap} failed: ${e.message}`));
          const opts = { title: { en: `Target – Probe ${n}`, sv: `Mål – Sond ${n}` }, ...(this._capOpts(newCap) || {}) };
          await this.setCapabilityOptions(newCap, opts).catch(() => {});
          this._registerListenerFor(newCap);
        }
        if (v != null) await this.setCapabilityValue(newCap, v).catch(() => {});
      }

      // Self-healing sweep: drop every capability the driver no longer defines.
      // Hidden probe caps are simply absent from getCapabilities(), so this never
      // fights _syncProbeVisibility(); known caps are kept regardless.
      const known = this._knownCapabilities();
      for (const cap of this.getCapabilities()) {
        if (!known.has(cap)) {
          await this.removeCapability(cap)
            .then(() => this.log(`Removed orphan capability ${cap}`))
            .catch(e => this.error(`removeCapability ${cap} failed: ${e.message}`));
        }
      }
    } catch (e) {
      this.error(`Capability migration failed: ${e.message}`);
    }
  }

  // The capabilities belonging to one probe, in display order (grouped per probe
  // so the whole probe appears/disappears as one block). Titles are applied when
  // the capability is (re-)added at runtime.
  _probeCaps(n) {
    return [
      { cap: `measure_temperature.probe${n}`, title: { en: `Probe ${n}`,           sv: `Sond ${n}` } },
      { cap: `target_temperature.probe${n}`,  title: { en: `Target – Probe ${n}`,  sv: `Mål – Sond ${n}` } },
      { cap: `togrill_min.probe${n}`,         title: { en: `Min – Probe ${n}`,     sv: `Min – Sond ${n}` } },
      { cap: `togrill_max.probe${n}`,         title: { en: `Max – Probe ${n}`,     sv: `Max – Sond ${n}` } },
      { cap: `togrill_timer.probe${n}`,       title: { en: `Timer – Probe ${n}`,   sv: `Timer – Sond ${n}` } },
      { cap: `togrill_grill_type.probe${n}`,  title: { en: `Grill Type – Probe ${n}`, sv: `Grilltyp – Sond ${n}` } },
      { cap: `togrill_taste.probe${n}`,       title: { en: `Taste – Probe ${n}`,   sv: `Stekgrad – Sond ${n}` } },
      { cap: `alarm_generic.probe${n}`,       title: { en: `Probe ${n} Alarm`,     sv: `Sond ${n}-larm` } },
    ];
  }

  // The grill (ambient) capability block — shown only when the device reports an
  // ambient sensor.
  _ambientCaps() {
    return [
      { cap: 'measure_temperature.ambient', title: { en: 'Grill Temp',     sv: 'Grilltemperatur' } },
      { cap: 'togrill_min.ambient',         title: { en: 'Grill Min',      sv: 'Grill min' } },
      { cap: 'togrill_max.ambient',         title: { en: 'Grill Max',      sv: 'Grill max' } },
      { cap: 'alarm_generic.ambient_high',  title: { en: 'High Grill Temp', sv: 'Hög grilltemperatur' } },
      { cap: 'alarm_generic.ambient_low',   title: { en: 'Low Grill Temp',  sv: 'Låg grilltemperatur' } },
    ];
  }

  // Numeric slider range per capability instance. Meat probes go up to 300 °C (the
  // sensor's range); the grill (ambient) sensor goes up to 280 °C. The timer is in
  // minutes and shows the time left.
  // Applied both when a capability is (re-)added at runtime and by the migration
  // for already-paired devices, since Homey doesn't push manifest option changes
  // to capability instances that already exist.
  _capOpts(cap) {
    // Measured temperatures are shown in whole degrees.
    // Only the display changes, the value itself keeps its tenths.
    if (cap.startsWith('measure_temperature.')) return { decimals: 0 };
    // Own texts in the Homey log instead of "Generic alarm activated".
    const alarm = cap.match(/^alarm_generic\.probe(\d)$/);
    if (alarm) {
      const n = alarm[1];
      return {
        insightsTitleTrue:  { en: `Probe ${n} alarm`,      sv: `Larm för sond ${n}` },
        insightsTitleFalse: { en: `Probe ${n} alarm over`, sv: `Larmet för sond ${n} är över` },
      };
    }
    if (ALARM_TEXTS[cap]) return ALARM_TEXTS[cap];
    if (/^target_temperature\.probe\d$/.test(cap)) {
      // System target_temperature defaults to 4–35 °C / thermostat UI; override to
      // the BBQ-probe range and keep the slider UX the custom cap used.
      return { min: 0, max: 300, step: 1, units: '°C', decimals: 0, uiComponent: 'slider' };
    }
    if (/^togrill_(?:min|max)\.probe\d$/.test(cap)) {
      return { min: 0, max: 300, step: 1, units: '°C' };
    }
    if (/^togrill_timer\.probe\d$/.test(cap)) {
      return { min: 0, max: MAX_TIMER_MIN, step: 1, units: 'min' };
    }
    if (cap === 'togrill_min.ambient' || cap === 'togrill_max.ambient') {
      return { min: 0, max: 280, step: 1, units: '°C' };
    }
    return null;
  }

  _fullOptions(cap) {
    const n = Number(cap.slice(-1));
    const { title } = this._probeCaps(n).find(c => c.cap === cap);
    return { title, ...this._capOpts(cap) };
  }

  // v1.5.1: tightened the temperature slider ranges (probe 0–120, grill 0–280).
  // Existing capability instances keep their old options until we set them again.
  async _migrateScales_v151() {
    if (this.getStoreValue('scales_v151')) return;
    try {
      const caps = [];
      for (let n = 1; n <= 4; n++) caps.push(...this._probeCaps(n));
      caps.push(...this._ambientCaps());
      for (const { cap, title } of caps) {
        const num = this._capOpts(cap);
        if (num && this.hasCapability(cap)) {
          await this.setCapabilityOptions(cap, { ...(title ? { title } : {}), ...num }).catch(() => {});
        }
      }
      await this.setStoreValue('scales_v151', true);
      this.log('Applied v1.5.1 temperature scales');
    } catch (e) {
      this.error(`Scale migration failed: ${e.message}`);
    }
  }

  // v1.7.0: probe sliders up to 300 °C and the timer in minutes instead of seconds.
  // Old timer values are seconds and can't be told apart from minutes, so the shown
  // value is reset to 0 (nothing is sent to the thermometer). The flag is only set
  // when every step worked; running this twice does no harm.
  // Also sets whole degrees and the alarm texts.
  async _migrateScales_v170() {
    if (this.getStoreValue('migrated_v170')) return;
    try {
      const caps = [];
      for (let n = 1; n <= 4; n++) caps.push(...this._probeCaps(n));
      caps.push(...this._ambientCaps());
      caps.push({ cap: 'alarm_generic.probe_disconnected', title: { en: 'Probe Disconnected', sv: 'Sond urkopplad' } });
      for (const { cap, title } of caps) {
        const num = this._capOpts(cap);
        if (!num || !this.hasCapability(cap)) continue;
        await this.setCapabilityOptions(cap, { ...(title ? { title } : {}), ...num });
        if (cap.startsWith('togrill_timer.')) await this.setCapabilityValue(cap, 0);
      }
      await this.setStoreValue('migrated_v170', true);
      this.log('Applied v1.7.0 scales (probe 0–300 °C, timer 0–360 min)');
    } catch (e) {
      this.error(`v1.7.0 scale migration failed, will retry at next start: ${e.message}`);
    }
  }

  // Re-evaluate the grill (ambient) alarms after a Grill Min/Max change. Deferred
  // one tick so the new capability value is committed first. Monitored app-side
  // (the device has no protocol support for ambient thresholds).
  _reEvalGrill() {
    this.homey.setTimeout(() => {
      if (this._lastAmbient != null) this._evaluateAmbientAlarms(this._lastAmbient);
    }, 100);
  }

  // Wire the right capability listener for a settable capability, once.
  // Called at init for existing caps and by _setCapVisible() when one is added.
  // Homey keeps the listener when a capability is removed, so a re-added one still has it.
  _registerListenerFor(cap) {
    if (!this.hasCapability(cap) || this._listening.has(cap)) return;
    this._listening.add(cap);
    // Target temperature now uses the system capability (own postfix per probe).
    const tgt = cap.match(/^target_temperature\.probe(\d)$/);
    if (tgt) {
      const i = Number(tgt[1]) - 1;
      if (this.hasCapability(cap)) this.registerCapabilityListener(cap, v => this._setTarget(i, v));
      return;
    }
    const probe = cap.match(/^(togrill_(?:timer|min|max|grill_type|taste))\.probe(\d)$/);
    if (probe) {
      const i = Number(probe[2]) - 1;
      const handlers = {
        togrill_timer:      v => this._startTimer(i, v * 60),
        togrill_min:        v => this._setMin(i, v),
        togrill_max:        v => this._setMax(i, v),
        togrill_grill_type: v => this._setGrillType(i, v),
        togrill_taste:      v => this._setTaste(i, v),
      };
      if (this.hasCapability(cap)) this.registerCapabilityListener(cap, handlers[probe[1]]);
      return;
    }
    if ((cap === 'togrill_min.ambient' || cap === 'togrill_max.ambient') && this.hasCapability(cap)) {
      this.registerCapabilityListener(cap, async () => { this._reEvalGrill(); });
    }
  }

  // Add a capability (with its title) if it should be shown, or remove it if it
  // should be hidden. Homey appends runtime-added capabilities at the end of the
  // tile order, so we group per probe to keep that ordering intuitive.
  async _setCapVisible(cap, want, title) {
    const has = this.hasCapability(cap);
    if (want && !has) {
      try {
        await this.addCapability(cap);
        const opts = { ...(title ? { title } : {}), ...(this._capOpts(cap) || {}) };
        if (Object.keys(opts).length) {
          await this.setCapabilityOptions(cap, this._named(cap, opts))
            .catch(e => this.error(`setCapabilityOptions ${cap} failed: ${e.message}`));
        }
        this._registerListenerFor(cap);
        await this._restoreKept(cap, true);
        if (cap.startsWith('togrill_timer.')) await this._stepTimer(Number(cap.slice(-1)));  // time left, or 0
      } catch (e) { this.error(`addCapability ${cap} failed: ${e.message}`); }
    } else if (!want && has) {
      try {
        // What the user has set comes back together with the probe.
        const value = this.getCapabilityValue(cap) ?? null;
        if (KEPT.test(cap) && value !== null) await this.setStoreValue(`kept_${cap}`, value);
        await this.removeCapability(cap);
      } catch (e) { this.error(`removeCapability ${cap} failed: ${e.message}`); }
    }
  }

  async _restoreKept(cap, always = false) {
    if (!KEPT.test(cap) || !this.hasCapability(cap)) return;
    if (!always && (this.getCapabilityValue(cap) ?? null) !== null) return;
    const kept = this.getStoreValue(`kept_${cap}`) ?? null;
    if (kept !== null) await this.setCapabilityValue(cap, kept);
  }

  // What the user has set for a probe, also while its controls are hidden.
  _keptValue(base, i) {
    const cap = `${base}.probe${i + 1}`;
    const shown = this.hasCapability(cap) ? this.getCapabilityValue(cap) : null;
    return shown ?? this.getStoreValue(`kept_${cap}`) ?? null;
  }

  // The alarms also work if Homey could not show the value again.
  _limitOf(base, n) {
    return this._keptValue(base, n - 1);
  }

  // Set by a Flow, also while the probe is unplugged or just coming back.
  async _storeProbeValue(base, i, value) {
    const cap = `${base}.probe${i + 1}`;
    if (KEPT.test(cap)) await this.setStoreValue(`kept_${cap}`, value);
    await super._storeProbeValue(base, i, value);
  }

  // Show only the probes that are currently plugged in (reporting a temperature),
  // and the grill (ambient) block only when the device has that sensor. Called
  // whenever the set of active probes or the ambient flag changes.
  async _syncProbeVisibility(active, hasAmbient) {
    for (let n = 1; n <= 4; n++) {
      const want = active.has(n - 1);
      for (const { cap, title } of this._probeCaps(n)) {
        await this._setCapVisible(cap, want, title);
      }
    }
    for (const { cap, title } of this._ambientCaps()) {
      await this._setCapVisible(cap, hasAmbient, title);
    }
  }

  // ── BLE connection ────────────────────────────────────────────────────────

  // Homey documents no time limit for its Bluetooth calls.
  async _withTimeout(promise) {
    let timer;
    const limit = new Promise((_, reject) => { timer = this.homey.setTimeout(() => reject(new Error('No answer in time')), SETUP_MS); });
    try {
      return await Promise.race([promise, limit]);
    } finally {
      this.homey.clearTimeout(timer);
    }
  }

  async _connect() {
    // Re-entrancy guard: a BLE connect on this firmware can take ~15 s, longer
    // than the 10 s reconnect watchdog — without this the watchdog (and the
    // post-disconnect retry) fire a second _connect() mid-flight, so two parallel
    // connections race and trip "Peripheral disconnected during service discovery".
    if (this._connecting) {
      this.log('Connect already in progress — skipping duplicate attempt');
      return;
    }
    const uuid = this.getStoreValue('peripheralUuid');
    if (!uuid) {
      this._connectErr = 'No BLE UUID stored — delete and re-pair the device';
      this.error(this._connectErr);
      return;
    }

    this._connecting = true;
    try {
      this.log('Connecting…');

      // find() returns a cached advertisement or runs a short scan.
      // If it throws, fall back to a full discover() scan so we get fresh results.
      let ad;
      try {
        ad = await this.homey.ble.find(uuid);
      } catch (findErr) {
        this.log(`find() failed (${this._reason(findErr)}) — running discover() as fallback`);
        const all = await this.homey.ble.discover([], 10000);
        this.log(`discover() found ${all.length} device(s)`);
        ad = all.find(a => a.uuid === uuid);
        if (!ad) {
          // Never name the devices found: they can belong to other people.
          throw new Error('Thermometer not found while scanning — it may be out of range, asleep, or still connected to another app or phone');
        }
      }

      this._stopPoll();  // the requests of the old link must not touch the new one
      const peripheral = await ad.connect();
      this._peripheral = peripheral;
      // A probe can have been moved while there was no contact: it is steady again if the first reading
      // agrees with the last one. The time without contact does not count as a fault.
      for (const i of Object.keys(this._steady)) this._steady[i] = Math.min(this._steady[i], STEADY_READINGS - 1);
      for (const i of Object.keys(this._faultSince)) this._faultSince[i] += Date.now() - this._lastHeard;
      this._lastHeard = Date.now();

      peripheral.once('disconnect', () => {
        if (this._peripheral !== peripheral) return;  // an old link, already replaced
        this.log('BLE disconnected — scheduling immediate reconnect');
        this._peripheral = null;
        this._notifyChar = null;
        this._writeChar  = null;
        // Reconnect after 2 s to give the device time to re-advertise.
        // The watchdog also covers persistent failures.
        this.homey.setTimeout(() => {
          if (!this._peripheral) this._connect().catch(e => this.error(`Reconnect failed: ${this._reason(e)}`));
        }, 2000);
      });

      await this._withTimeout(this._subscribe(peripheral));
      this._connectErr = null;
      this._failures   = 0;
      await this.setAvailable();
      this.log('Connected and subscribed');
    } catch (err) {
      this._connectErr = this._reason(err);
      this.error(`Connect failed: ${this._connectErr}`);
      const unfinished = this._peripheral;
      this._peripheral = null;
      this._notifyChar = null;
      this._writeChar  = null;
      // Wait for it, or it could close the next link.
      if (unfinished) await this._withTimeout(unfinished.disconnect()).catch(() => {});
      // One failed attempt is normal. After two, do not show an old temperature as if it were current.
      if (++this._failures === 2) await this.setUnavailable(this.homey.__('errors.no_contact')).catch(this.error);
    } finally {
      this._connecting = false;
    }
  }

  async _subscribe(peripheral) {
    // An attempt that was given up must not touch the link that replaced it.
    const check = () => { if (this._peripheral !== peripheral) throw new Error('The link was lost during setup'); };
    const services = await peripheral.discoverServices();
    this.log(`Services: [${services.map(s => s.uuid).join(', ')}]`);

    const service = services.find(s => _uuidMatch(s.uuid, protocol.SERVICE_UUID));
    if (!service) throw new Error(`Service not found. Has: [${services.map(s => s.uuid).join(', ')}]`);

    const chars = await service.discoverCharacteristics();
    this.log(`Chars: [${chars.map(c => c.uuid).join(', ')}]`);

    const notifyChar = chars.find(c => _uuidMatch(c.uuid, protocol.NOTIFY_UUID));
    if (!notifyChar) throw new Error(`Notify char not found. Has: [${chars.map(c => c.uuid).join(', ')}]`);

    // Hold the write characteristic object directly. Calling peripheral.write()
    // with a dashed UUID fails ("no service found") because the SDK stores UUIDs
    // without dashes — using the char object sidesteps that lookup entirely.
    const writeChar = chars.find(c => _uuidMatch(c.uuid, protocol.WRITE_UUID));
    if (!writeChar) throw new Error(`Write char not found. Has: [${chars.map(c => c.uuid).join(', ')}]`);
    check();
    this._writeChar = writeChar;

    // Read CCCD before subscribe to see its current state
    try {
      const descs = await notifyChar.discoverDescriptors();
      this.log(`Descriptors: [${descs.map(d => d.uuid).join(', ')}]`);
      const cccd = descs.find(d => _uuidMatch(d.uuid, '2902'));
      if (cccd) {
        try {
          const before = await cccd.read();
          this.log(`CCCD before subscribe: 0x${before.toString('hex')} (0100=notify, 0200=indicate, 0000=off)`);
        } catch (e) {
          this.log(`CCCD read: ${this._reason(e)}`);
        }
      }
    } catch (e) {
      this.log(`Descriptor step: ${this._reason(e)}`);
    }

    check();
    this._notifyChar = notifyChar;
    await notifyChar.subscribeToNotifications(data => this._onRaw(data));
    this.log('subscribeToNotifications() resolved');

    // Read CCCD after subscribe — tells us what subscribeToNotifications actually set
    try {
      const descs = await notifyChar.discoverDescriptors();
      const cccd  = descs.find(d => _uuidMatch(d.uuid, '2902'));
      if (cccd) {
        try {
          const after = await cccd.read();
          this.log(`CCCD after subscribe:  0x${after.toString('hex')} (0100=notify, 0200=indicate)`);
        } catch (e) {
          this.log(`CCCD read after: ${this._reason(e)}`);
        }
      }
    } catch (e) {}

    check();
    // The AT-02 does not stream A0/A1 on its own — it answers requests.
    // Kick off one status + one temperature request now; replies arrive via _onRaw.
    await this._requestStatus();
    await this._requestTemperatures();

    check();
    this._startPoll();
  }

  _startWatchdog() {
    this._stopWatchdog();
    this._reconnectTimer = this.homey.setInterval(async () => {
      if (!this._peripheral) {
        this.log('Reconnect watchdog: attempting connection…');
        await this._connect();
      }
    }, RECONNECT_MS);
  }

  _stopWatchdog() {
    if (this._reconnectTimer) {
      this.homey.clearInterval(this._reconnectTimer);
      this._reconnectTimer = null;
    }
  }

  _startPoll() {
    this._stopPoll();
    let tick   = 0;
    let failed = 0;  // refused requests in a row
    this._lastHeard = Date.now();
    this._pollTimer = this.homey.setInterval(async () => {
      const peripheral = this._peripheral;
      if (!peripheral || !this._writeChar) return;
      if (Date.now() - this._lastHeard > SILENT_MS) {
        this._dropLink();
        return;
      }
      try {
        // Ask for fresh temperatures every tick; refresh status (battery,
        // probe count) less often — once per ~6 ticks (~1 min at 10s).
        await this._requestTemperatures();
        if (tick % 6 === 0) await this._requestStatus();
        // Re-silence the buzzer each cycle while an alarm is still active, to
        // quiet the device's periodic re-rings (every alarm_interval minutes).
        if (this._autoSilence && this._anyAlarmActive()) await this._autoSilenceBuzzer();
        tick++;
        failed = 0;
      } catch (e) {
        this.log(`POLL request failed: ${this._reason(e)}`);
        if (++failed === 2 && this._peripheral === peripheral) this._dropLink();
      }
    }, POLL_MS);
  }

  // The link can die without a disconnect. The watchdog then connects again.
  _dropLink() {
    this.log('No answer from the thermometer, connecting again');
    const peripheral = this._peripheral;
    this._peripheral = null;
    this._notifyChar = null;
    this._writeChar  = null;
    peripheral.disconnect().catch(() => {});
  }

  _stopPoll() {
    if (this._pollTimer) {
      this.homey.clearInterval(this._pollTimer);
      this._pollTimer = null;
    }
  }

  // ── Notification dispatch ─────────────────────────────────────────────────

  // The AT-02 repeats each packet several times in rapid succession.
  // Deduplicate: same raw bytes within 500 ms = one logical event.
  _onRaw(data) {
    const hex = Buffer.isBuffer(data) ? data.toString('hex') : String(data);
    const now  = Date.now();
    this._lastHeard = now;
    if (hex === this._lastRawHex && now - this._lastRawTime < 500) return;
    this._lastRawHex  = hex;
    this._lastRawTime = now;
    this._onNotify(data);
  }

  _onNotify(raw) {
    let packet;
    try {
      packet = protocol.parseNotification(raw);
    } catch (err) {
      this.error(`Packet parse failed: ${err.message}  raw=${Buffer.isBuffer(raw) ? raw.toString('hex') : String(raw)}`);
      return;
    }
    this.log(`← ${JSON.stringify(packet)}`);
    switch (packet.type) {
      case 'status':       return this._onStatus(packet);
      case 'temperatures': return this._onTemperatures(packet);
      case 'probe_event':  return this._onProbeEvent(packet);
      case 'alarm_detail': return this._onAlarmDetail(packet);
      case 'command_ack':  return this.log(`Command ack: 0x${(packet.command ?? 0).toString(16)}`);
      default:
        this.log(`Unknown packet: ${packet.type}`);
    }
  }

  // ── Probe-disconnected alarm ──────────────────────────────────────────────

  // ── Packet handlers ───────────────────────────────────────────────────────

  _onStatus(p) {
    const probeCountChanged = !this._deviceStatus
      || this._deviceStatus.probeCount !== p.probeCount
      || this._deviceStatus.hasAmbient !== p.hasAmbient;
    this._deviceStatus = p;
    // Probe count / ambient flag affect which capabilities should be shown —
    // force the next temperature frame to re-evaluate visibility.
    if (probeCountChanged) this._visSig = null;
    this._lastBattery = p.battery;
    const prevBattery = this.getCapabilityValue('measure_battery');
    this.setCapabilityValue('measure_battery', p.battery).catch(this.error);
    this.setSettings({
      firmware_version: p.version,
      probe_count:      String(p.probeCount),
      ...(p.alarmInterval != null ? { alarm_interval: p.alarmInterval } : {}),
    }).catch(() => {});

    // Once per drop below the limit, not at every status.
    if (p.battery < BATTERY_WARN && (prevBattery === null || prevBattery >= BATTERY_WARN)) {
      this._trgBatteryLow
        .trigger(this, { battery_level: p.battery }, {})
        .catch(this.error);
    }
  }

  async _onTemperatures(p) {
    const probeNames = ['probe1', 'probe2', 'probe3', 'probe4'];
    // Default to "has ambient" until the device tells us otherwise, so we never
    // hide the grill sensor while the status frame is still pending.
    const hasAmbient = this._deviceStatus ? this._deviceStatus.hasAmbient : true;

    // The grill (ambient) sensor is always the LAST channel; the probe slots are
    // the leading channels (with 0xFFFF/null filler for empty ports). Scan ALL
    // four probe slots directly instead of trusting the device's reported
    // probe_count — otherwise a probe moved to a higher port (e.g. port 4) is
    // never read when the count is lower, so it never shows up. Empty/filler
    // slots read null and are simply treated as "not connected".
    const probeSlots = (hasAmbient && p.channels.length > 0)
      ? p.channels.length - 1
      : p.channels.length;
    const nProbes = Math.min(4, probeSlots);

    // A faulty reading is not an unplugged probe: keep the last temperature for a while.
    for (let i = 0; i < nProbes; i++) {
      if (!p.faulty.includes(i)) {
        delete this._faultSince[i];
      } else {
        this._faultSince[i] ??= Date.now();
        if (Date.now() - this._faultSince[i] < FAULT_MS) p.channels[i] = this._lastChannels[i] ?? null;
      }
    }

    // Which probes are plugged in right now, read straight from the raw frame so
    // it works even when a probe's capabilities are currently hidden.
    const active = new Set();
    for (let i = 0; i < nProbes; i++) {
      if (p.channels[i] !== null) active.add(i);
    }

    // While a plug is pushed in, the thermometer can send a false temperature. No alarm
    // is decided until the probe has given a few readings in a row that agree.
    for (let i = 0; i < nProbes; i++) {
      const steady = this._steady[i] ?? 0;
      if (!active.has(i)) delete this._steady[i];
      else if (steady >= STEADY_READINGS) continue;
      else if (p.faulty.includes(i)) this._steady[i] = 0;
      else this._steady[i] = steady && Math.abs(p.channels[i] - this._lastChannels[i]) <= STEADY_C ? steady + 1 : 1;
    }
    this._lastChannels = p.channels;

    // Edge-triggered probe-disconnected alarm: only a probe that WAS reporting
    // and now isn't counts as a real mid-cook disconnection. Probes that were
    // never plugged in simply stay hidden (see _syncProbeVisibility) and never
    // raise the alarm.
    for (let i = 0; i < nProbes; i++) {
      const wasActive = this._prevActive.has(i);
      const isActive  = active.has(i);
      if (wasActive && !isActive) {
        // A probe that just went away can't be "over target" any more — clear its
        // cook alarm and target-reached state so it doesn't latch on forever.
        this._probeTargetReached.delete(i);
        if (this.hasCapability(`alarm_generic.probe${i + 1}`)) {
          this.setCapabilityValue(`alarm_generic.probe${i + 1}`, false).catch(this.error);
        }
        if (!this._disconnectedSet.has(i)) {
          this._disconnectedSet.add(i);
          this._raiseProbeDisconnected();
          this._trgDisconnected.trigger(this, this._probeTokens(i + 1), {}).catch(this.error);
        }
      } else if (isActive && this._disconnectedSet.has(i)) {
        this._disconnectedSet.delete(i);
        if (this._disconnectedSet.size === 0) this._clearProbeDisconnected();
      }
    }
    this._prevActive = active;

    // Show/hide probe and ambient capabilities only when the visible set changes,
    // to avoid churning the tile order on every poll.
    const sig = [...active].sort().join(',') + `|amb:${hasAmbient}`;
    if (sig !== this._visSig) {
      this._visSig = sig;
      this.log(`Visible probes: [${[...active].map(i => i + 1).join(', ') || 'none'}] `
        + `(channels=${JSON.stringify(p.channels)}, ambient=${hasAmbient})`);
      // One change at a time, or a probe that comes straight back could lose its controls.
      this._visJob = (this._visJob ?? Promise.resolve()).then(() => this._syncProbeVisibility(active, hasAmbient));
      await this._visJob;
      p = { ...p, channels: this._lastChannels };  // newer readings can have come in the meantime
    }

    // Push the live temperatures for the probes that are shown.
    for (const i of active) {
      if (p.channels[i] === null) continue;
      const cap = `measure_temperature.${probeNames[i]}`;
      if (this.hasCapability(cap)) this.setCapabilityValue(cap, p.channels[i]).catch(this.error);
      this._evaluateProbeAlarms(i, p.channels[i]);
    }

    // Ambient channel. The AT-02 always reports it as the LAST channel of the
    // A1 frame (confirmed on-device: heating the clip sensor moved channel 6 of
    // 7, while probe channels stayed flat). The slots between the probes and the
    // ambient are 0xFFFF filler, so index it from the end.
    if (hasAmbient && p.channels.length > nProbes) {
      const ambient = p.channels[p.channels.length - 1];
      if (ambient !== null && this.hasCapability('measure_temperature.ambient')) {
        this.setCapabilityValue('measure_temperature.ambient', ambient).catch(this.error);
        this._evaluateAmbientAlarms(ambient);
      }
    }
  }

  // Auto-silence: when enabled in settings, send the global buzzer-silence
  // command (A5 05) so the physical device stops beeping. The AT-02 has no
  // persistent mute, so this is re-sent on every alarm edge and on each poll
  // while an alarm is still active. No-op unless the setting is on. Homey Flows
  // and notifications are independent of this and keep firing.
  async _autoSilenceBuzzer() {
    if (!this._autoSilence) return;
    try {
      await this._write(protocol.encodeAckAlarm());
    } catch (e) {
      this.log(`Auto-silence failed: ${this._reason(e)}`);
    }
  }

  // True while any dashboard alarm (probe target/max, grill high/low, probe
  // disconnected) is currently raised.
  _anyAlarmActive() {
    const caps = ['alarm_generic.ambient_high', 'alarm_generic.ambient_low', 'alarm_generic.probe_disconnected'];
    for (let n = 1; n <= 4; n++) caps.push(`alarm_generic.probe${n}`);
    return caps.some(c => this.hasCapability(c) && this.getCapabilityValue(c) === true);
  }

  _evaluateProbeAlarms(i, tempC) {
    if ((this._steady[i] ?? 0) >= STEADY_READINGS) super._evaluateProbeAlarms(i, tempC);
  }

  _onProbeEvent(p) {
    // Note: the protocol has no "probe connected" event — reconnection is
    // detected when a probe channel reports a real temperature again
    // (see _onTemperatures), which clears the alarm.
    switch (p.message) {
      case 'probe_disconnected':
        // The temperatures come every second and show which probe is gone, see _onTemperatures.
        // Not used here: this event counts the probes from 1, the temperatures from 0.
        this._autoSilenceBuzzer();
        break;
      case 'above_max':
      case 'below_min':
      case 'probe_alarm':
        // The app alone decides the alarm state, from the thresholds in Homey. Setting
        // it here as well made the alarm flicker: on here, off at the next reading.
        this._evaluateProbeAlarms(p.probe, this._lastChannels[p.probe]);
        this._autoSilenceBuzzer();
        break;
      case 'probe_timer_alarm':  // Homey runs the timer, see _startTimer
        this._autoSilenceBuzzer();
        break;
    }
  }

  _onAlarmDetail(p) {
    // Reflect the device's current cooking preset for the probes we expose (1-4).
    const n = p.probe + 1;
    if (n >= 1 && n <= 4) {
      if (this.hasCapability(`togrill_grill_type.probe${n}`)) {
        this.setCapabilityValue(`togrill_grill_type.probe${n}`, protocol.grillTypeId(p.grillType)).catch(this.error);
      }
      if (this.hasCapability(`togrill_taste.probe${n}`)) {
        this.setCapabilityValue(`togrill_taste.probe${n}`, protocol.tasteId(p.taste)).catch(this.error);
      }
    }

    if (p.alarmType === 1) {
      this._evaluateProbeAlarms(p.probe, this._lastChannels[p.probe]);
      // With a target in Homey, _evaluateProbeAlarms fires the Flow trigger. If the named probe is not plugged in,
      // the number may not match the plug: then all probes that are plugged in need a target in Homey.
      const inHomey = i => !!this._targetOf(i + 1);
      const covered = this._prevActive.has(p.probe) || [...this._prevActive].every(inHomey);
      if (!inHomey(p.probe) || !covered) {
        this._trgReachedTarget.trigger(this, this._probeTokens(p.probe + 1), {}).catch(this.error);
      }
      this._autoSilenceBuzzer();
    }
  }

  // ── Write helpers ─────────────────────────────────────────────────────────

  async _write(buf) {
    if (!this._peripheral || !this._writeChar) {
      this.log('Write: not connected — reconnecting…');
      await this._connect();
    }
    if (!this._peripheral || !this._writeChar) {
      // Surface a clean message to the UI; _connectErr may contain the full list
      // of nearby BLE devices from a failed scan, which must stay in logs only.
      this.log(`Write aborted — not connected (${this._connectErr || 'unknown'})`);
      throw new Error(this.homey.__('errors.not_connected') || 'Device not connected');
    }
    this.log(`→ ${buf.toString('hex')}`);
    // Write via the characteristic object, NOT peripheral.write(uuid, uuid, buf):
    // the SDK can't resolve dashed UUIDs and throws "no service found".
    await this._writeChar.write(buf);
  }

  // ── Data requests (request/response — device replies on the notify char) ──────

  async _requestStatus() {
    await this._write(protocol.encodeRequestStatus());
  }

  async _requestTemperatures() {
    await this._write(protocol.encodeRequestTemperatures());
  }

  async _setTarget(probeIdx, tempC) {
    await this._write(protocol.encodeTarget(probeIdx, tempC));
  }

  async _setMin(probeIdx, minC) {
    const maxC = this.getCapabilityValue(`togrill_max.probe${probeIdx + 1}`) ?? DEFAULT_MAX_C;
    await this._write(protocol.encodeRange(probeIdx, minC, maxC));
  }

  async _setMax(probeIdx, maxC) {
    const minC = this.getCapabilityValue(`togrill_min.probe${probeIdx + 1}`) ?? DEFAULT_MIN_C;
    await this._write(protocol.encodeRange(probeIdx, minC, maxC));
  }

  // Grill type + taste share one A3/0x03 packet, so sending one must preserve the
  // other probe-local value. Read the sibling capability and write both together.
  async _setGrillType(probeIdx, grillId) {
    const tId = this._keptValue('togrill_taste', probeIdx) ?? 'none';
    await this._write(protocol.encodeGrillTaste(
      probeIdx, protocol.GRILL_TYPES[grillId] ?? 0, protocol.TASTES[tId] ?? 0));
  }

  async _setTaste(probeIdx, tasteIdValue) {
    const gId = this._keptValue('togrill_grill_type', probeIdx) ?? 'none';
    await this._write(protocol.encodeGrillTaste(
      probeIdx, protocol.GRILL_TYPES[gId] ?? 0, protocol.TASTES[tasteIdValue] ?? 0));
  }

  // Public API for flow action cards in driver.js. After a successful write the value
  // is also stored in Homey, because the app's own alarms compare with it.
  async setTarget(probeIdx, tempC) {
    await this._setTarget(probeIdx, tempC);
    await this._storeProbeValue('target_temperature', probeIdx, tempC);
  }

  async setRange(probeIdx, minC, maxC) {
    await this._write(protocol.encodeRange(probeIdx, minC, maxC));
    await this._storeProbeValue('togrill_min', probeIdx, minC);
    await this._storeProbeValue('togrill_max', probeIdx, maxC);
  }

  async setGrillType(probeIdx, grillId) {
    await this._setGrillType(probeIdx, grillId);
    await this._storeProbeValue('togrill_grill_type', probeIdx, grillId);
  }

  async setTaste(probeIdx, tasteIdValue) {
    await this._setTaste(probeIdx, tasteIdValue);
    await this._storeProbeValue('togrill_taste', probeIdx, tasteIdValue);
  }

  // Connected probes for Flow autocomplete — a probe counts as connected when it
  // currently reports a temperature. Optionally include the grill (ambient) sensor.
  getProbeChoices(includeAmbient = false) {
    const out = [];
    for (let i = 1; i <= 4; i++) {
      const t = this.getCapabilityValue(`measure_temperature.probe${i}`);
      if (t !== null && t !== undefined) out.push({ id: String(i), name: this._probeName(i) });
    }
    if (includeAmbient) {
      const a = this.getCapabilityValue('measure_temperature.ambient');
      if (a !== null && a !== undefined) out.push({ id: 'ambient', name: 'Grill (ambient)' });
    }
    return out;
  }

  // Device-settings UI: write alarm interval (minutes) to the device when changed,
  // and track the auto-silence toggle (applied on the next alarm / poll).
  async onSettings({ newSettings, changedKeys }) {
    if (changedKeys.includes('auto_silence')) {
      this._autoSilence = newSettings.auto_silence === true;
      this.log(`Auto-silence buzzer: ${this._autoSilence ? 'on' : 'off'}`);
      // If turned on while an alarm is already sounding, silence it right away.
      if (this._autoSilence && this._anyAlarmActive()) this._autoSilenceBuzzer();
    }
    if (changedKeys.includes('alarm_interval')) {
      const interval = Number(newSettings.alarm_interval);
      try {
        await this._write(protocol.encodeAlarmSettings(0, interval));  // 0 = °C, keep unit
        this.log(`Alarm interval set to ${interval} min`);
      } catch (e) {
        this.error(`Failed to write alarm interval: ${this._reason(e)}`);
        throw new Error(this.homey.__('errors.not_connected') || 'Device not connected');
      }
    }
    await super.onSettings({ newSettings, changedKeys });
  }

}

// Normalise a UUID to bare lowercase hex for comparison.
// Handles both full 128-bit ('0000cee0-0000-1000-8000-00805f9b34fb')
// and short 16-bit ('cee0') forms that Homey may use.
function _uuidMatch(a, b) {
  const norm = u => u.toLowerCase().replace(/-/g, '')
    .replace(/^0000([0-9a-f]{4})00001000800000805f9b34fb$/, '$1');
  return norm(a) === norm(b);
}

module.exports = ToGrillDevice;
