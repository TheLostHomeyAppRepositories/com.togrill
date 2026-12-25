'use strict';

const Homey = require('homey');

const MAX_TIMER_MIN = 360;           // 6 hours
const TIMER_LATE_MS = 60 * 60_000;   // a timer that ran out while the app was stopped still fires within this time
const MAX_NAME = 30;
const PROBE_DISCONNECT_RESET_MS = 5 * 60_000;  // auto-clear a stuck probe-disconnect alarm after 5 min

// What every thermometer in this app has in common: the timer, the alarms and their
// Flow triggers. The thermometer's own driver handles the Bluetooth part.
class ProbeDevice extends Homey.Device {

  _initProbeControl() {
    this._countdowns           = {};         // probe number → handle of its next countdown step
    this._probeTargetReached   = new Set();  // probe indices currently at or over their target
    this._probeDisconnectTimer = null;

    this._trgReachedTarget = this.homey.flow.getDeviceTriggerCard('probe_reached_target');
    this._trgDisconnected  = this.homey.flow.getDeviceTriggerCard('probe_disconnected');
    this._trgAmbientCrit   = this.homey.flow.getDeviceTriggerCard('ambient_critical');
    this._trgGrillLow      = this.homey.flow.getDeviceTriggerCard('grill_temp_low');
    this._trgBatteryLow    = this.homey.flow.getDeviceTriggerCard('battery_low');
    this._trgTimerElapsed  = this.homey.flow.getDeviceTriggerCard('probe_timer_elapsed');
  }

  _stopProbeControl() {
    if (this._probeDisconnectTimer) this.homey.clearTimeout(this._probeDisconnectTimer);
    for (const handle of Object.values(this._countdowns)) this.homey.clearTimeout(handle);
  }

  // Homey puts the Bluetooth address of the thermometer in its error texts. Keep it out of the log.
  _reason(err) {
    return String(err?.message ?? err).replace(/\b(?:[0-9a-f]{2}[:-]?){5}[0-9a-f]{2}\b/gi, '…');
  }

  // The target and limits the alarms compare with.
  _limitOf(base, n) {
    return this.getCapabilityValue(`${base}.probe${n}`);
  }

  _targetOf(n) {
    return this._limitOf('target_temperature', n);
  }

  // Only the AT-02 has a buzzer that Homey can silence.
  async _autoSilenceBuzzer() {}

  async _storeProbeValue(base, probeIdx, value) {
    const cap = `${base}.probe${probeIdx + 1}`;
    if (this.hasCapability(cap)) await this.setCapabilityValue(cap, value).catch(this.error);
  }

  // ── Probe names ───────────────────────────────────────────────────────────
  // The user names the probes in the device settings. Without a name it is "Probe 1".

  _customName(n, settings = this.getSettings()) {
    return String(settings[`name_${n}`] ?? '').trim().slice(0, MAX_NAME);
  }

  _probeName(n) {
    return this._customName(n) || this.homey.__('probe_name', { n });
  }

  _probeTokens(n) {
    return { probe: n, name: this._probeName(n) };
  }

  // The options of a capability, with the probe's own name in the texts.
  _named(cap, opts, settings) {
    const n    = probeOf(cap);
    const name = n && this._customName(n, settings);
    if (!name) return opts;
    const out = { ...opts };
    for (const key of ['title', 'insightsTitleTrue', 'insightsTitleFalse']) {
      if (!opts[key]) continue;
      out[key] = Object.fromEntries(Object.entries(opts[key])
        .map(([lang, text]) => [lang, text.replace(new RegExp(`(probe|sond) ${n}`, 'i'), () => name)]));
    }
    return out;
  }

  async onSettings({ newSettings, changedKeys }) {
    if (!this._unsaved && !changedKeys.some(key => /^name_\d$/.test(key))) return;
    // A new object for every save, so that an earlier _applyNames() sees that it is outdated.
    this._unsaved = { ...this._unsaved };
    for (const key of changedKeys) this._unsaved[key] = newSettings[key];
    // Not awaited: Homey saves the settings when this function is done, the titles follow.
    this._applyNames(this._unsaved, { ...newSettings, ...this._unsaved }).catch(this.error);
  }

  // Changing the titles while Homey saves makes Homey put back the old settings.
  // So the new values are saved once more when all titles are done.
  async _applyNames(unsaved, settings) {
    try {
      for (const cap of this.getCapabilities()) {
        if (this._unsaved !== unsaved) return;  // saved again meanwhile, that run does it all
        if (`name_${probeOf(cap)}` in unsaved) {
          await this.setCapabilityOptions(cap, this._named(cap, this._fullOptions(cap), settings)).catch(this.error);
        }
      }
      if (this._unsaved === unsaved) await this.setSettings(unsaved);
    } finally {
      if (this._unsaved === unsaved) this._unsaved = null;
    }
  }

  // ── Timer ─────────────────────────────────────────────────────────────────
  // Homey counts down, not the thermometer. The end time is stored, so a restart or
  // a lost connection doesn't matter.

  async _startTimer(probeIdx, seconds) {
    if (!Number.isFinite(seconds) || seconds < 0 || seconds > MAX_TIMER_MIN * 60) {
      throw new Error(`Timer must be 0-${MAX_TIMER_MIN} minutes`);
    }
    const n = probeIdx + 1;
    await this.setStoreValue(`timer_end_${n}`, seconds > 0 ? Date.now() + seconds * 1000 : null);
    await this._stepTimer(n);
  }

  // Show the minutes left and plan the next step, or finish the timer.
  async _stepTimer(n) {
    this.homey.clearTimeout(this._countdowns[n]);
    delete this._countdowns[n];
    const end  = this.getStoreValue(`timer_end_${n}`);
    const left = end ? end - Date.now() : 0;
    if (left > 0) {
      this._countdowns[n] = this.homey.setTimeout(
        () => this._stepTimer(n).catch(this.error), left % 60_000 || 60_000);
    } else if (end) {
      await this.setStoreValue(`timer_end_${n}`, null);
      if (left > -TIMER_LATE_MS) {
        this._trgTimerElapsed.trigger(this, this._probeTokens(n), {}).catch(this.error);
      }
    }
    await this._storeProbeValue('togrill_timer', n - 1, Math.max(0, Math.ceil(left / 60_000)));
  }

  // Continue countdowns that were running before a restart.
  async _resumeTimers(probes) {
    for (let n = 1; n <= probes; n++) if (this.getStoreValue(`timer_end_${n}`)) await this._stepTimer(n);
  }

  async setTimer(probeIdx, seconds) {
    return this._startTimer(probeIdx, seconds);
  }

  // ── Alarms ────────────────────────────────────────────────────────────────

  // Compare the grill (ambient) temperature against the user-set Grill Min/Max
  // and drive the high/low alarms. A threshold of 0 means "disabled". Triggers
  // fire only on the false→true edge so we don't spam Flows on every ~1 Hz update.
  _evaluateAmbientAlarms(ambient, coldest = ambient) {
    if (ambient === null || ambient === undefined) return;
    this._lastAmbient = ambient;

    const max = this.getCapabilityValue('togrill_max.ambient') ?? 0;
    const high = max > 0 && ambient > max;
    if (this.hasCapability('alarm_generic.ambient_high')) {
      const prev = this.getCapabilityValue('alarm_generic.ambient_high');
      this.setCapabilityValue('alarm_generic.ambient_high', high).catch(this.error);
      if (high && !prev) {
        this._trgAmbientCrit.trigger(this, { temperature: ambient }, {}).catch(this.error);
        this._autoSilenceBuzzer();
      }
    }

    const min = this.getCapabilityValue('togrill_min.ambient') ?? 0;
    const low = min > 0 && coldest < min;
    if (this.hasCapability('alarm_generic.ambient_low')) {
      const prev = this.getCapabilityValue('alarm_generic.ambient_low');
      this.setCapabilityValue('alarm_generic.ambient_low', low).catch(this.error);
      if (low && !prev) {
        this._trgGrillLow.trigger(this, { temperature: coldest }, {}).catch(this.error);
        this._autoSilenceBuzzer();
      }
    }
  }

  // Compare an active probe's live temperature against its user-set Target, Min and Max
  // and drive the per-probe alarm (alarm_generic.probeN). This mirrors the grill
  // (ambient) alarm evaluation: the device fires its own A5/A8 alarm events too,
  // but being request/response it doesn't reliably push them, so we evaluate here
  // on every temperature frame instead of trusting an unsolicited event to arrive.
  // The alarm reflects the live state (clears when the temp drops back below the
  // thresholds); the "reached target" Flow fires only on the false→true edge.
  _evaluateProbeAlarms(i, tempC) {
    if (tempC === null || tempC === undefined) return;
    const n   = i + 1;
    const cap = `alarm_generic.probe${n}`;
    if (!this.hasCapability(cap)) return;

    // Target/Min/Max of 0 (or unset) means "no threshold", so they don't alarm.
    const target = this._targetOf(n) ?? 0;
    const max    = this._limitOf('togrill_max', n) ?? 0;
    const min    = this._limitOf('togrill_min', n) ?? 0;

    const reachedTarget = target > 0 && tempC >= target;
    const overMax       = max    > 0 && tempC >  max;
    const underMin      = min    > 0 && tempC <  min;
    const alarm         = reachedTarget || overMax || underMin;

    const prev = this.getCapabilityValue(cap);
    if (alarm !== prev) this.setCapabilityValue(cap, alarm).catch(this.error);
    if (alarm && !prev) this._autoSilenceBuzzer();

    // Edge-triggered "reached target" Flow so it fires once per crossing, not on
    // every ~1 Hz frame while the probe sits at or above the target.
    const prevReached = this._probeTargetReached.has(i);
    if (reachedTarget && !prevReached) {
      this._probeTargetReached.add(i);
      this._trgReachedTarget.trigger(this, this._probeTokens(n), {}).catch(this.error);
    } else if (!reachedTarget) {
      this._probeTargetReached.delete(i);
    }
  }

  // Raise the dashboard alarm and arm a 5-minute auto-reset. The reset stops the
  // alarm latching forever on an empty/unused probe slot; a genuinely new
  // disconnect re-raises it (and re-arms the timer). Reconnection clears it
  // immediately via _clearProbeDisconnected().
  _raiseProbeDisconnected() {
    this.setCapabilityValue('alarm_generic.probe_disconnected', true).catch(this.error);
    if (this._probeDisconnectTimer) this.homey.clearTimeout(this._probeDisconnectTimer);
    this._probeDisconnectTimer = this.homey.setTimeout(() => {
      this._probeDisconnectTimer = null;
      this.log('Probe-disconnect alarm auto-reset after 5 min');
      this.setCapabilityValue('alarm_generic.probe_disconnected', false).catch(this.error);
    }, PROBE_DISCONNECT_RESET_MS);
  }

  _clearProbeDisconnected() {
    if (this._probeDisconnectTimer) {
      this.homey.clearTimeout(this._probeDisconnectTimer);
      this._probeDisconnectTimer = null;
    }
    this.setCapabilityValue('alarm_generic.probe_disconnected', false).catch(this.error);
  }

}

// 'togrill_min.probe2' → '2', nothing for a capability that belongs to no probe
function probeOf(cap) {
  return cap.match(/\.(?:probe|ambient|target)(\d)$/)?.[1];
}

ProbeDevice.MAX_TIMER_MIN = MAX_TIMER_MIN;

module.exports = ProbeDevice;
