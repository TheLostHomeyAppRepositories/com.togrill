# Typhur Sync Dual (WT03) in the ToGrill app: spec

Status 2026-12-25: built as v1.8.0 on `dev/typhur`, not released. Support inside this app is decided by the owner.
The protocol is read from the source code of github.com/joeknoll/typhur-ble (MIT). See step 0 for what is tested on a Homey.

## 1. Overview

A second driver reads a Typhur Sync Dual base station over Bluetooth LE, without account or cloud.

- The base decides: temperatures, target, cook state, time left. All are read-only in Homey, because no known
  source shows how to set a target.
- The app decides: connection, conversion from °F to °C, the Flow triggers.

The AT-02 driver is not touched.

## 2. File tree

| File | Responsible for |
|---|---|
| `lib/probe-device.js` | Base class for both thermometers: timer, alarms and their Flow triggers. |
| `.homeycompose/flow/` | The Flow cards both thermometers have, filter `driver_id=at02\|typhur-wt03`. Listeners are in `drivers/at02/driver.js`. |
| `lib/typhur-protocol.js` | Packs and unpacks messages. No Homey code. |
| `drivers/typhur-wt03/driver.js` | Pairing and Flow cards. |
| `drivers/typhur-wt03/device.js` | Connection, session, status, capabilities. |
| `drivers/typhur-wt03/driver.compose.json`, `driver.flow.compose.json` | Capabilities and Flow cards. |
| `drivers/typhur-wt03/assets/` | Icon and images, own motif on white. |
| `.homeycompose/capabilities/typhur_state.json`, `typhur_time_left.json` | The two new capabilities. |

## 3. Data model and state

N is 1 (dark probe) or 2 (bright probe).

| Name | Type | Source in the status report | Empty value |
|---|---|---|---|
| `measure_temperature.probeN` | °C | `curTemperature` | null: probe lost |
| `measure_temperature.ambientN` | °C | `curAmbientTemperature` | null: probe lost |
| `measure_temperature.targetN` | °C | `setParams[0].setTemperature` | null: no cook set |
| `measure_battery` | % | `batteryValue` of the base | null |
| `measure_battery.probeN` | % | `batteryValue` of the probe | null |
| `typhur_state.probeN` | enum: standby, searching, charging, charged, cooking, ready, remove, resting, overheat, error, lost, unknown | `cookingState` | `unknown` |
| `typhur_time_left.probeN` | minutes | `curRemainedSec` / 60, rounded up | null |
| `togrill_min.probeN`, `togrill_max.probeN` | 0-300 °C | set by the user, Homey only | 0 = off |
| `togrill_min.ambient`, `togrill_max.ambient` | 0-280 °C | set by the user; coldest and hottest `ambientN` | 0 = off |
| `togrill_timer.probeN`, store `timer_end_N` | as on the AT-02 | set by the user, app | 0 = no timer |
| `alarm_generic.probeN`, `.ambient_high`, `.ambient_low`, `.probe_disconnected` | boolean | app; a probe in the charger never alarms, `lost` = disconnected | false |
| store `peripheralUuid` | string | pairing | pair again |
| setting `name_N` | text, see `SPEC.md` section 7 | user | "Probe N" |
| store `userId` | string of 18 digits | random, or named by the base | pair again |

`userId` can be the owner's Typhur account ID. It is never logged, shown or put in an error text.

Temperature: value / 10 = °F, then (°F - 32) x 5 / 9, shown with one decimal (the AT-02 shows whole degrees).

### Protocol

- Service `ffff`, write `ff01`, notify `ff02`. No encryption and no Bluetooth bonding.
- Frame: `4D | control | sequence | length | data`. Control bit 0x10 = more fragments follow, and the data then starts
  with a 2-byte little-endian count of the bytes left. The sequence starts at 0 per connection and wraps at 255.
- Envelope: `AA AA | zlen u16 | rawlen u16 | zstd(JSON) | crc16(from zlen to end of zstd) | crc16(JSON)`, little-endian,
  CRC-16/XMODEM.
- Command: `{ cmdId, cmdSeqNo, cmdType, serverTime, serverTimeSecond, deviceId, deviceType, cmdData, protocol: "BT" }`.

## 4. Function contracts

`lib/typhur-protocol.js`

- `crc16(buf)` returns the CRC-16/XMODEM number.
- `packEnvelope(json)` returns a Buffer.
- `unpackEnvelope(buf)` returns the JSON object. Throws on wrong magic, length or CRC, or if `rawlen` is over 16384.
- `buildFrames(payload, firstSequence, maxFrame)` returns an array of Buffers.
- `FrameAssembler.feed(buf)` returns complete payloads. Throws and resets if more than 32768 bytes are waiting or a
  frame is marked encrypted.
- `buildCommand(type, data, { seqNo, deviceId })` returns the command object.
- `parseReceipt(message)` returns `{ cmdId, success, errorCode, userId }`.
- `parseStatus(message)` returns `{ battery, probes: { 1: {...}, 2: {...} } }`. A missing or wrong type becomes null,
  never an exception. Probe by `probeColor`: `dark` or `probe1` = 1, `bright` or `probe2` = 2.

`drivers/typhur-wt03/driver.js`

- Pairing: scan 10 s and list bases whose name contains `WT03`, or whose manufacturer data has type number 1.
  The view `pair/start.html` comes first and says what Homey reads and what is set on the base: the user is told to close the Typhur app and to tap OK on the base within 30 seconds.

`drivers/typhur-wt03/device.js`

- `_connect()`: find, connect, subscribe to `ff02`, `_startSession()`, request status. Only one attempt at a time.
- `_startSession()`:
  1. Send `BT:apply:trust` with mode `direct` and the stored `userId`, or 18 zeros if there is none.
  2. Success: done. Refused with another `userId` in the reply: store it and try once more.
  3. Still refused, and the device was just added: create a random `userId` and send mode `pair`. Error 10 means "waiting for OK on the
     base"; wait 35 s for the next reply. On success, store the ID and send `BT:Pair:Result`.
  4. Otherwise: `setUnavailable` with a text that says how to pair again. Do not retry the pairing in a loop.
- `_onStatus(status)`: update the capabilities and fire Flow triggers when a value changes.
- Status is pushed by the base. Send `device:status:request` only if nothing has arrived for 60 s.
- Every connection has its own token; data from an older subscription is dropped, and so is a repeated frame. Without
  this, messages arrive twice after a reconnect and none can be read (seen live 2026-12-24).
- The base serves one Bluetooth client: when the phone app connects, Homey is thrown out. After two failed attempts the
  device is set unavailable with a text about the phone app, and it comes back by itself.
- Frames of 180 bytes, or 20 on every other attempt if a connection fails.
- Reconnect: 10 s, then double the wait up to 60 s. `onDeleted` and `onUninit` clear timers and disconnect.
- No status for 3 minutes, although Homey asks every minute: the link is dropped and connected again.
- Refused by the base after it was paired: store `paired` becomes false, so the next app start asks for OK on the base.
- "Probe disconnected" clears when no probe is `lost`. A `lost` probe keeps its reached target, a charger resets it.

`_targetOf(n)` returns `measure_temperature.targetN`, so the shared alarm uses the target from the base.

Shared with the AT-02, same ids: all six AT-02 triggers, `probe_temp_above`, `set_probe_timer_minutes`,
`set_probe_range`. Only on the AT-02: target, grill type, taste and the old timer card in seconds, because no command
is known that sends a target to the base.

Flow cards, for this driver only:

- Trigger `typhur_state_changed`: tokens `probe` (number), `name` (string) and `state` (string).
- Trigger `typhur_remove_from_heat`: tokens `probe` and `name`. Fires when the state becomes `remove`.

## 5. What must stay true after every change

0. The two thermometers use the same capabilities and Flow cards wherever both can do the thing. Names differ only
   where the function does: controls that never reach the base say Homey, and the target says it comes from the base.
1. The AT-02 driver works exactly as before, also when both thermometers are connected.
2. Data from the base is untrusted: sizes capped, CRC checked, types checked.
3. No account, no cloud, no network call.
4. No new npm dependency.
5. The MIT notice of typhur-ble is in `THIRD-PARTY-NOTICES.md` if any of its code is ported.

## 6. Work order v1.8.0

### Step 0: test build, before the full driver

Build only the library and a minimal driver that connects, starts a session and shows probe temperatures.
Branch `dev/typhur`, installed on the owner's Homey, never released.

| Test | Question | If it fails |
|---|---|---|
| S1 | Does Homey find the base and which name does it advertise? | adjust the filter |
| S2 | Do write and notify work, and how long are the notifications? | frames of 20 bytes |
| S3 | Does the Homey's Node have `zlib.zstdDecompressSync`? | port the decoder from typhur-ble (about 450 lines) |
| S4 | Is the session accepted, after OK on the base or with the ID the base names? | stop and report |
| S5 | Do the temperatures match the base's display, within 0.5 °C? | stop and report |
| S6 | Do AT-02 and the base stay connected together for 1 hour? | tell the owner: one at a time |
| S7 | Can the phone app still be used over Wi-Fi meanwhile? | document it in the manual |

S1-S5 must pass before the rest is built.

Result 2026-12-24: S1-S4 passed. S2: notifications of 250 bytes arrive whole. S3: built in, no decoder is ported.
S4: a base set up in the Typhur app needs no OK. S5: passed, the owner compared with the display. S6: not finished.
S7: with Bluetooth on, the phone app throws Homey out. With Bluetooth off it is not tested.

### Then

The full driver, texts in en + sv, manual, store text, images, changelog. Then a check that a paired AT-02 survives
the update.

### Risk: App Store review

Athom's guidelines say the app name should in most cases be the brand name. An app called "ToGrill BBQ Thermometer"
that also supports Typhur may be questioned. Prepare a reply; the fallback is a separate app or a neutral name.

Decided by the owner 2026-12-25: the neutral name **YABBA BBQ Thermometer** / **YABBA BBQ-termometer** (Yet Another
Bluetooth Barbecue App). App ID, capability IDs and device names are unchanged. Reply to Athom if asked (guideline 2.1.3):
one concept, barbecue thermometers over Bluetooth, with the same alarms and Flow cards for every model.

### Out of scope

Setting the target from Homey, other Typhur models, the cloud, the five separate sensors per probe.
