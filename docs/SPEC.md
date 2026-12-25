# YABBA BBQ Thermometer (`com.togrill`): spec for the ToGrill AT-02

Status 2026-12-24: built and approved by the owner. T3 seen up to 150 °C; T4 (200 °C) and the timer Flow trigger are not seen live yet.
Sections 1-5 describe the app as it is after v1.7.0. Section 6 is the work order.

## 1. Overview

The app connects Homey directly to a ToGrill AT-02 over Bluetooth LE, shows the temperatures and lets the user
set target, min, max, timer, grill type and taste per probe.

- The thermometer decides: measured temperatures, its own buzzer.
- The app decides: the timer countdown, which probes are shown, the alarms for target/max and grill min/max, the Flow triggers.

## 2. File tree

| File | Responsible for |
|---|---|
| `app.js` | Starts the app, nothing else. |
| `lib/togrill-protocol.js` | Packs and unpacks Bluetooth packets. No Homey code. |
| `lib/probe-device.js` | Shared by all thermometers: timer, alarms and their Flow triggers. |
| `drivers/at02/driver.js` | Pairing and Flow card listeners. |
| `drivers/at02/device.js` | Connection, polling, alarms, capabilities, migrations. |
| `drivers/at02/driver.compose.json` | Capabilities and their options for newly paired devices. |
| `drivers/at02/driver.flow.compose.json` | Flow cards only the AT-02 has. |
| `.homeycompose/flow/` | Flow cards shared with the Typhur. |
| `drivers/at02/driver.settings.compose.json` | Device settings. |
| `.homeycompose/capabilities/*.json` | The app's own capabilities. |
| `.homeycompose/app.json` | Manifest source. `app.json` is generated from it. |
| `docs/MANUAL.md` | User manual, en + sv. |

## 3. Data model and state

N is 1-4. The probe index in packets is N - 1.

| Name | Type and range | Written by | Empty value |
|---|---|---|---|
| `measure_temperature.probeN` | number, °C | device frame A1 | probe not connected |
| `measure_temperature.ambient` | number, °C | device frame A1 | no grill sensor |
| `target_temperature.probeN` | number, **0-300** °C, step 1 | user | 0 or null = off |
| `togrill_min.probeN` | number, **0-300** °C, step 1 | user | 0 or null = off |
| `togrill_max.probeN` | number, **0-300** °C, step 1 | user | 0 or null = off |
| `togrill_min.ambient`, `togrill_max.ambient` | number, 0-280 °C, step 1 | user | 0 = off |
| `togrill_timer.probeN` | number, **0-360 minutes**, step 1 | user, app | 0 or null = no timer. Shows the minutes left, rounded up |
| store `timer_end_N` | number, end time in ms since 1970 | **new**, `_startTimer` | null: no timer running |
| `togrill_grill_type.probeN`, `togrill_taste.probeN` | enum | user, device frame A8 | `none` |
| `alarm_generic.probeN` | boolean | app | - |
| setting `name_N` | text, first 30 characters used | user | empty = "Probe N" / "Sond N". Typhur: N is 1-2 |
| store `peripheralUuid` | string | pairing | the device must be paired again |
| store `scales_v151` | boolean | migration v1.5.1 | migration not run |
| store `migrated_v170` | boolean | **new**, migration v1.7.0 | migration not run |

Packets (big-endian, temperature x 10, the top bit is the sign; FFFF, 8000, EFFF and F000 mean no temperature):

- Target `[A3, idx, 01, t_hi, t_lo, 00, 00]`
- Range `[A3, idx, 00, min_hi, min_lo, max_hi, max_lo]`
- Timer: nothing is sent. The AT-02 answers `[A7, idx, 00 or 01, s_hi, s_lo]` with `A7 01` but never starts a
  countdown (tested 2026-12-24).

## 4. Function contracts

`lib/togrill-protocol.js`: `encodeTimer` is removed, nothing uses it.

`drivers/at02/device.js`:

- `_capOpts(cap)` returns the options of a capability:
  - `measure_temperature.probeN`, `measure_temperature.ambient` (**new**): `{ decimals: 0 }`, display only
  - `target_temperature.probeN`: `{ min: 0, max: 300, step: 1, units: '°C', decimals: 0, uiComponent: 'slider' }`
  - `togrill_min.probeN`, `togrill_max.probeN`: `{ min: 0, max: 300, step: 1, units: '°C' }`
  - `togrill_timer.probeN` (**new**): `{ min: 0, max: 360, step: 1, units: 'min' }`
  - `togrill_min.ambient`, `togrill_max.ambient`: unchanged, 0-280
  - `alarm_generic.*`: own `insightsTitleTrue` / `insightsTitleFalse` in en + sv
  - anything else: `null`
- `_migrateScales_v170()` (**new**), called in `onInit` right after `_migrateScales_v151()`:
  1. Return if store `migrated_v170` is true.
  2. For each capability in `_probeCaps(1..4)` and `_ambientCaps()` that the device has and that has `_capOpts`: call
     `setCapabilityOptions(cap, { title, ...numOpts })`.
  3. For each `togrill_timer.probeN` the device has: set the value to 0. Old values are seconds and cannot be told
     apart from minutes. Only the shown value is reset; nothing is sent to the thermometer.
  4. If every step worked, set store `migrated_v170` to true. If any step failed, log it and leave the flag unset so
     the next start tries again. Running it twice does no harm.
- `_evaluateProbeAlarms(i, tempC)`: the only place that turns a probe alarm on or off while the probe is connected.
  On when temp >= target, temp > max or temp < min (0 = off for each). Alarm events from the thermometer only
  call this function; they never set the alarm themselves.
  AT-02: a probe that was just plugged in decides no alarm until it has given 3 readings in a row, at most 10 °C apart
  (`_steady`). While the plug is pushed in, the thermometer can send a false temperature (138.2 °C seen).
- `_startTimer(probeIdx, seconds)` (**new**): throw unless `seconds` is a finite number in 0-21600. Store the end time
  (null for 0), then `_stepTimer(N)`. Works without a connection to the thermometer.
- `_stepTimer(n)` (**new**): show the minutes left, rounded up, and plan the next step at the next whole minute left.
  At zero: clear the stored end time, show 0 and fire `probe_timer_elapsed`, unless the timer ran out more than
  60 minutes ago while the app was stopped. `onInit` calls it for every stored end time.
- `_registerListenerFor(cap)`: `togrill_timer` calls `_startTimer(i, minutes * 60)`. Each control is registered once (`_listening`): Homey keeps the
  listener when a probe's controls are removed and added again.
- `setTimer(probeIdx, seconds)`: used by both timer cards.
- `onDeleted`, `onUninit`: clear the countdown handles.

`drivers/at02/driver.js`, Flow action cards:

- `set_probe_timer` (seconds, 0-7200): same arguments, now counted by Homey, marked `"deprecated": true`. It keeps working in
  existing flows but is no longer offered for new ones.
- `set_probe_timer_minutes` (**new**): arguments `probe` (autocomplete) and `minutes` (number, 0-360, step 1).
  Calls `device.setTimer(Number(probe.id) - 1, minutes * 60)`.
  - en: "Set timer for [[probe]] to [[minutes]] minutes"
  - sv: "Ange timer för [[probe]] till [[minutes]] minuter"

## 5. What must stay true after every change

1. The timer runs in Homey only. It survives a restart and a lost connection, and fires once.
2. A device paired with an older version keeps working without being paired again.
3. A flow that uses an old card keeps doing exactly what it did.
4. `_capOpts()`, `driver.compose.json` and the files in `.homeycompose/capabilities/` give the same ranges.
5. `togrill_rssi.json` and `togrill_target.json` stay in the app (see the comment above `_migrateCaps_v161`).
6. 0 always means "off".
7. English and Swedish are both complete.
8. AT-02: target, min, max, grill type and taste of a probe that is unplugged are kept in store `kept_<capability>`
   and set again when it is back. The timer keeps counting and shows the time left, or 0.
   A Flow that sets one of them meanwhile changes the kept value. An empty value never replaces a kept one, and `onInit`
   restores a kept value to an empty control (`_restoreKept`, `_keptValue`, `_storeProbeValue`).
   The alarms use the kept value if the control is empty (`_limitOf`).
   Every new link stops the old requests. A probe that was steady is steady again if its first reading is within 10 °C of
   the last one. Time without contact does not count in `_faultSince`. A setup (`_subscribe`) that takes over 60 seconds
   (`SETUP_MS`) is given up and tried again.
   The thermometer's own alarm fires the trigger at once, except when Homey has the target: then the app decides.
9. AT-02: an error code keeps the last temperature for up to 1 minute, then the probe counts as disconnected.
10. AT-02: no answer for 2 minutes, or two refused requests in a row (about 20 seconds) = the link is dropped
    and connected again. Two failed connection attempts in a row = the device is shown as unavailable
    (`errors.no_contact`) until it is connected again, same as the Typhur.
11. AT-02: only the temperatures decide that a probe is disconnected or back. The thermometer's own event (A5 06) counts
    the probes from 1 (seen live 2026-12-25) and only silences the buzzer. The alarm ends when the lost probes are back,
    or after 5 minutes.

## 6. Work order v1.7.0

**Why.** Long cooks need more than 2 hours, and minutes are easier than seconds. The probe sliders stop at 120 °C.

| | Before | After |
|---|---|---|
| Timer on the device page | seconds, 0-7200 | minutes, 0-360 |
| Timer in Flow | seconds | new card in minutes; the old one is hidden but works |
| Probe target, min, max | 0-120 °C | 0-300 °C |
| Grill min, max | 0-280 °C | unchanged |

300 °C is the range stated for the AT-02 sensor in its manual, according to search extracts; the manual page itself
could not be opened. The Flow cards already allow 300. The probe's handle is stated to withstand 250 °C.

### Step 0: test on the real thermometer before the version is released

| Test | Send | Pass |
|---|---|---|
| T1 | timer 2 min with the current packet | it counts down, beeps, and `probe_timer_elapsed` fires |
| T2 | timer 21600 s | the display shows 6 h and counts down |
| T3 | target 200 °C | the display shows 200 |
| T4 | range max 200 °C | the display shows 200 |

- T1 fails: the reference library sends byte 2 of the timer packet as `01`, our app sends `00`. Try `01`, and update
  section 3 if that is what works.
- T2 fails: stop and ask the owner. Do not build an app-side timer without a decision.
- T3 or T4 fails: use the highest value the thermometer accepts, and update sections 3 and 4.

Result 2026-12-24: T1 failed with byte 2 = `00` and `01`, so T2 fell away. The owner decided that Homey counts down.
T3 was seen up to 150 °C. T4 is not done.

### Files to change

`device.js`, `driver.js`, `driver.compose.json`, `driver.flow.compose.json`, `togrill_timer.json` (range, unit and the
description that says seconds), `togrill_min.json`, `togrill_max.json`, `docs/MANUAL.md` (range en + sv, timer in
minutes), changelog en + sv, version 1.7.0 in `.homeycompose/app.json` and `package.json`.

### Test cases

1. Slider at 90 min: shows 90, then 89 after one minute. Nothing is sent to the thermometer.
2. Slider at 0 while a timer runs: it stops and no Flow fires.
3. New Flow card, 45 min: the device page shows 45.
4. Old Flow card, 600 s: shows 10 and fires after 10 minutes. Restart in the middle: it still fires on time.
5. Target 200 °C on probe 1: payload `A3 00 01 07 D0 00 00`.
6. Install over v1.6.3: sliders get the new ranges, target/min/max keep their values, the timer shows 0.
7. Restart after the update: the migration does not run again.
8. Unplug and replug a probe: its sliders come back with the new ranges.

### Out of scope

- Typhur or any other thermometer.

### Included fix: Flow does not update the target (existing bug)

`set_target_temperature`, `set_probe_range` and `set_probe_timer` send the value to the thermometer but do not update
the value in Homey. The app's own alarm compares with the value in Homey, so a target set by a Flow is not used by
that alarm, and the device page shows the old target. Found by reading the code, not tested live.
Fix, approved: `setTarget` and `setRange` also set the matching capabilities after the write, through
`_storeProbeValue(base, probeIdx, value)`, which skips a capability the device does not have.

## 7. Work order v1.8.0: probe names, both thermometers

**Why.** "Salmon is done" says more than "probe 1 is done". The names set in the Typhur app are not sent over Bluetooth
(tested 2026-12-25), so the names are kept in Homey.

| | Before | After |
|---|---|---|
| Titles on the device page, probe alarm texts | Probe 1 | the name, when one is set |
| Flow triggers with token `probe` (five) | number | also token `name`; `probe` is unchanged |
| Probe picker in Flows | "Probe 1", always English | the name, else "Probe 1" / "Sond 1". The saved id is unchanged |

Contracts in `lib/probe-device.js`, shared by both drivers:

- `_probeName(n)`: the name from setting `name_N`, else the text `probe_name` in the language of the Homey.
- `_probeTokens(n)`: `{ probe: n, name }`, used by every trigger that has the token `probe`.
- `_named(cap, opts, settings)`: a copy of the options with "Probe N" / "Sond N" in the texts replaced by the name.
  No name, or a capability without a probe number: the options unchanged.
- `_fullOptions(cap)`: implemented by each driver, all options of a capability with its standard title.
- `onSettings`: for each changed `name_N`, set the options again on that probe's capabilities, after the settings are saved,
  then save the changed settings once more (`_applyNames`). Without that Homey ended up with empty names (seen live
  2026-12-25). A new save while the titles are being changed takes over from the earlier one.

Test cases: name set, changed and cleared; a name with `$&`; a probe plugged in after the name was set (AT-02); an old
device without the setting.

Out of scope: reading or writing names in the thermometers.

Not possible: exclude from Climate by default (owner's wish). Homey's own setting `climate_exclude` is ignored without an
error when the app calls `setSettings` (tested 2026-12-25), and the manifest has no such option. The user sets it.
