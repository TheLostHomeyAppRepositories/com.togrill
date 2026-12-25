# YABBA BBQ Thermometer — Manual

**YABBA** = Yet Another Bluetooth Barbecue App. A short guide to the Homey app for the **ToGrill AT-02** and the
**Typhur Sync Dual**.

🇬🇧 [English](#english) · 🇸🇪 [Svenska](#svenska)

---

## English

### How it works

The app talks to the thermometer directly over **Bluetooth LE**, with no bridge and no cloud. Alarms, limits and the timer
work the same way on both models.

| | ToGrill AT-02 | Typhur Sync Dual |
|---|---|---|
| **Probes** | up to 4, shown only while plugged in | 2, wireless |
| **Grill temperature** | the ambient (clip) sensor, if fitted | measured by each probe |
| **Target** | set in Homey | set on the base or in the Typhur app, read by Homey |
| **Min, max, timer** | set in Homey | set in Homey, named *Homey alarm* and *Homey timer* |
| **Temperatures shown in** | whole degrees | one decimal |
| **Only on this model** | grill type, taste, auto-silence | status, time left, battery per probe |

More about the Typhur is in [its own section](#typhur-sync-dual).

### Per-probe controls

| Control | Sets | Alarm fires when |
|---|---|---|
| **Target** (AT-02) | One "done" temperature. | the probe **reaches** it (`temp ≥ Target`). |
| **Max** | Upper limit. | the probe goes **over** Max (`temp > Max`). |
| **Min** | Lower limit. | the probe drops **below** Min (`temp < Min`). |
| **Timer** | Countdown in Homey, 0–360 minutes (6 hours). Shows the minutes left. The thermometer does not beep; use the Flow trigger **Probe timer elapsed**. | the timer reaches zero. |
| **Grill type** (AT-02) | Meat preset (beef, pork, fish, smoke…). | — |
| **Taste** (AT-02) | Doneness (rare → well done). | — |
| **Probe N Alarm** | — | lit while over Target/Max or under Min; clears when the temp is back in range. |

**Target vs Min/Max:** Target is a single point ("tell me when it's done"); Min/Max is a
window ("tell me if it goes outside"). For a simple "alarm when done", set only **Target**
and leave Min/Max at **0** (0 = disabled). The probe range is **0–300 °C**.

### Grill (ambient) controls

On the Typhur, and on an AT-02 with the clip sensor, you also get **Grill Min** (warn when too cold, e.g. the
fire is dying), **Grill Max** (warn when too hot), and the **High / Low Grill Temp** alarms
they drive. 0 = off. The grill range is **0–280 °C**.

### Other alarms

- **Probe Disconnected** — a reporting probe suddenly stopped (pulled out mid-cook).
  Auto-resets after 5 minutes. On the AT-02 the probe's target, min and max come back when you plug it in again. Its
  alarms start after a few steady readings, normally within a few seconds.

Bluetooth from the thermometers is not encrypted, so someone nearby could send false temperatures. Do not let a
thermometer control locks, alarms or anything else that has to be safe.

### Probe names and Climate (device settings, gear icon)

- **Name of probe 1, 2…** Shown instead of "Probe 1" on the device, and as the tag **Probe name** in Flows. Leave it
  empty for the standard name. Names set in the Typhur app cannot be read by Homey.
- **Climate:** Homey counts the thermometer as a room temperature. To avoid that, exclude the device from Climate in its
  advanced settings. The app cannot do this for you.

If the thermometer is off or out of range, the device is shown as **unavailable** after a short while. No temperature alarms
can come until it is back. Homey reconnects by itself.

### Device settings on the AT-02 (gear icon)

| Setting | What it does |
|---|---|
| **Auto-silence buzzer** | Silences the thermometer's buzzer automatically when an alarm sounds. It may beep briefly first, and only works while Homey is connected. Homey Flows and notifications are unaffected. |
| **Alarm interval** | How often (minutes) the device repeats an alarm. |
| **Firmware version / Probe count** | Read-only info reported by the device. |

### Flow cards

- **Triggers:** Probe reached target temperature · Probe disconnected · Grill temperature too high · Grill temperature
  too low · Battery low · Probe timer elapsed.
- **Conditions:** Probe temperature is above a value.
- **Actions:** Set target temperature · Set probe timer in minutes · Set probe temperature range ·
  Set grill type · Set taste.

Probe pickers in Flows list only the probes connected right now.

### Typhur Sync Dual

This is special for the **Typhur Sync Dual (WT03)**:

- **Target and cook** are set on the base or in the Typhur app, not from Homey. Homey reads the target and uses it for
  the alarm and in Flows.
- **Homey alarm min, Homey alarm max and Homey timer** are kept in Homey only. Nothing is sent to the base, and the base
  does not beep for them. 0 means off.
- **Grill temperature** is measured by each probe. Homey alarm max looks at the warmest probe, min at the coldest.
- **Only on the Typhur:** status, time left and battery per probe, and the Flow triggers *Probe status changed* and *Time
  to remove the food from the heat*. **Only on the AT-02:** grill type, taste and the Flow card for the target.
- **One at a time over Bluetooth:** if the Typhur app connects over Bluetooth, Homey loses contact. Turn off Bluetooth for
  the Typhur app on every phone that uses it (iPhone: Settings → Apps → Typhur → Bluetooth) and leave it off. The app
  then uses Wi-Fi, and both work at the same time. Homey reconnects by itself, normally within a minute or two.
- If the base asks to be paired, tap **OK** on the base within 30 seconds.

---

## Svenska

### Så fungerar appen

Appen pratar med termometern direkt via **Bluetooth LE**, utan brygga och utan moln. Larm, gränser och timer fungerar
likadant på båda modellerna.

| | ToGrill AT-02 | Typhur Sync Dual |
|---|---|---|
| **Sonder** | upp till 4, visas bara när de är inkopplade | 2, trådlösa |
| **Grilltemperatur** | omgivningssensorn (clip), om den finns | mäts av varje sond |
| **Mål** | ställs in i Homey | ställs in på basen eller i Typhur-appen, läses av Homey |
| **Min, max, timer** | ställs in i Homey | ställs in i Homey, heter *Homey-larm* och *Homey-timer* |
| **Temperaturer visas i** | hela grader | en decimal |
| **Finns bara här** | grilltyp, stekgrad, auto-tysta summer | status, tid kvar, batteri per sond |

Mer om Typhur finns i [ett eget avsnitt](#typhur-sync-dual-1).

### Reglage per sond

| Reglage | Ställer in | Larmet utlöses när |
|---|---|---|
| **Mål** (AT-02) | *En* måltemperatur ("klart vid"). | sonden **når** målet (`temp ≥ Mål`). |
| **Max** | En övre gräns. | sonden går **över** Max (`temp > Max`). |
| **Min** | En undre gräns. | sonden faller **under** Min (`temp < Min`). |
| **Timer** | Nedräkning i Homey, 0–360 minuter (6 timmar). Visar hur många minuter som är kvar. Termometern piper inte; använd Flow-utlösaren **Sondtimer löpte ut**. | timern når noll. |
| **Grilltyp** (AT-02) | Förinställning för köttet (nöt, fläsk, fisk, rök…). | — |
| **Stekgrad** (AT-02) | Stekgrad (blodig → genomstekt). | — |
| **Sond N-larm** | — | tänds när sonden är över Mål/Max eller under Min; släcks när temperaturen är tillbaka inom gränserna. |

**Mål vs Min/Max:** Mål är en punkt ("säg till när det är klart"); Min/Max är ett fönster
("säg till om det åker utanför"). Vill du bara ha "larma när klart", sätt enbart **Mål** och
lämna Min/Max på **0** (0 = avstängt). Sondintervallet är **0–300 °C**.

### Grill-/omgivningsreglage

På Typhur, och på en AT-02 med clip-sensorn, får du även **Grill min** (varna när det blir för kallt, t.ex.
elden håller på att dö), **Grill max** (varna när det blir för varmt) och larmen **Hög / Låg
grilltemperatur** som de styr. 0 = av. Grillintervallet är **0–280 °C**.

### Övriga larm

- **Sond urkopplad** — en sond som rapporterade slutade plötsligt (urdragen mitt i
  tillagningen). Återställs automatiskt efter 5 minuter. På AT-02 kommer sondens mål, min och max tillbaka när du
  sätter i den igen. Dess larm börjar gälla efter några stabila avläsningar, normalt inom några sekunder.

Termometrarnas Bluetooth är inte krypterad, så någon i närheten kan skicka falska temperaturer. Låt inte en termometer
styra lås, larm eller annat som måste vara säkert.

### Sondnamn och Klimat (enhetens inställningar, kugghjulet)

- **Namn på sond 1, 2…** Visas i stället för "Sond 1" på enheten, och som taggen **Sondnamn** i Flows. Lämna tomt för
  standardnamnet. Namn som satts i Typhur-appen kan Homey inte läsa.
- **Klimat:** Homey räknar termometern som en rumstemperatur. Vill du slippa det undantar du enheten från Klimat i dess
  avancerade inställningar. Appen kan inte göra det åt dig.

Om termometern är av eller utom räckhåll visas enheten som **otillgänglig** efter en kort stund. Inga temperaturlarm kan
komma förrän den är tillbaka. Homey ansluter igen av sig själv.

### Enhetsinställningar på AT-02 (kugghjulet)

| Inställning | Vad det gör |
|---|---|
| **Auto-tysta summer** | Tystar automatiskt termometerns summer när ett larm ljuder. Den kan pipa till kort först, och det fungerar bara medan Homey är ansluten. Homey-flöden och notiser påverkas inte. |
| **Larmintervall** | Hur ofta (minuter) enheten upprepar ett larm. |
| **Firmwareversion / Antal sonder** | Skrivskyddad info som enheten rapporterar. |

### Flow-kort

- **Utlösare:** Sond nådde måltemperatur · Sond urkopplad · Grilltemperatur för hög · Grilltemperatur för låg ·
  Batteri lågt · Sondtimer löpte ut.
- **Villkor:** Sondtemperatur är över ett värde.
- **Åtgärder:** Ange måltemperatur · Ange sond-timer i minuter · Ange sondtemperaturintervall · Ange grilltyp ·
  Ange stekgrad.

Sondväljare i Flows visar bara sonder som är anslutna just nu.

### Typhur Sync Dual

Det här är speciellt för **Typhur Sync Dual (WT03)**:

- **Mål och tillagning** ställs in på basen eller i Typhur-appen, inte från Homey. Homey läser av målet och använder det
  för larmet och i Flows.
- **Homey-larm min, Homey-larm max och Homey-timer** finns bara i Homey. Inget skickas till basen, och basen piper inte
  för dem. 0 betyder av.
- **Grilltemperaturen** mäts av varje sond. Homey-larm max tittar på den varmaste sonden, min på den kallaste.
- **Finns bara på Typhur:** status, tid kvar och batteri per sond, och Flow-utlösarna *Sondens status ändrades* och *Dags
  att ta maten från värmen*. **Finns bara på AT-02:** grilltyp, stekgrad och Flow-kortet för målet.
- **En åt gången via Bluetooth:** om Typhur-appen ansluter via Bluetooth tappar Homey kontakten. Stäng av Bluetooth för
  Typhur-appen på alla telefoner som använder den (iPhone: Inställningar → Appar → Typhur → Bluetooth) och låt det vara
  avstängt. Appen använder då Wi-Fi, och båda fungerar samtidigt. Homey ansluter igen av sig själv, normalt inom någon minut
  eller två.
- Om basen frågar om parkoppling: tryck **OK** på basen inom 30 sekunder.

---

*This app is an independent, unofficial integration and is not affiliated with ToGrill or Typhur. See
[THIRD-PARTY-NOTICES.md](../THIRD-PARTY-NOTICES.md) for attribution.*
