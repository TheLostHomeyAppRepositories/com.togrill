# Test before a release

Nothing goes to GitHub or Athom before every point is OK, or the owner has accepted what is left.
Report what was run, on which commit, and what was not tested.

## 1. Automatic (seconds)

`npm test`: no failures. None skipped either: `test/update.test.js` runs the real v1.6.3 driver and needs the git tag `v1.6.3`. It covers both thermometers with a pretend Homey: a full cook, alarms, timer, lost probe,
battery, probe names, Flow tags, broken Bluetooth data, texts in English and Swedish, version, pictures, and that
devices and Flows from v1.6.3 keep working. Bugs we know of are in `test/known-bugs.test.js` and count as `todo`.
Then `homey app validate --level publish`.

A fixed bug gets a test that has been seen failing without the fix.

## 2. Review

`/security-review` or `/code-review high`, report only. Each finding is proved with a test before it is called
confirmed, and marked as new or already live. The owner picks what to fix. Changed code: start again at 1.

## 3. Texts in step

Each changelog line is checked against the manual and the store text, in both languages.

## 4. On the real thermometers (owner, about 15 minutes, plus one real cook)

| # | Do | Pass |
|---|---|---|
| 1 | Both probes side by side for 5 minutes | at most 2 °C apart |
| 2 | Target 28, warm to 30, on each thermometer | one notice at 28 |
| 3 | Let it cool to 26 | the alarm clears, no notice |
| 4 | Homey timer 2 minutes on each | counts down to 0 |
| 5 | Pull the AT-02 probe for 20 seconds, put it back | "Probe disconnected" on, then off |
| 6 | Turn the thermometer off and on | Homey reconnects by itself |
| 7 | A name on a probe | shown on the device and in the notice |
| 8 | Update over the installed store version | devices, settings and Flows are kept |
| 9 | One real cook with both for at least 1 hour | no lost contact, right alert |

## 5. Release

Version and changelog, commit check, merge, tag, push and submission: each step with the owner's OK. After approval,
check name, version, links and pictures in the App Store.
