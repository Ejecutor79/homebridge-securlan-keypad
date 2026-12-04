# homebridge-securlan-keypad

Homebridge plugin that brings a **SecurLAN** alarm panel (Evoforce srl, formerly SecurForce) into Apple Home as a HomeKit *Security System*, **locally**, with no cloud account and no extra hardware.

It talks to the panel's TCP module (port **2101**) using the same "virtual keypad" interface as the official **Secur-Keypad LE** app: the plugin behaves like a keypad, sends a "no key pressed" frame every 0.3 s (or a key press) and reads the display and LED bytes from each reply.

> **Status: experimental.** Tested on one installation only (panel with PlugIn TCP module, managed with Secur-Keypad LE): state reading, arming Home/Night (partial P1), arming Away (total), disarming, the exit-time display, the mains/anomaly lights, reading the anomaly menu and a real alarm (sirens, phone dialer, alarm memory, triggered zones read from the event memory) all work there. Use at your own risk: this plugin can arm and disarm a real alarm system.

## How it compares to other SecurLAN integrations

| Project | How it reaches the panel | Needs |
|---|---|---|
| **this plugin** | Local TCP keypad emulation (port 2101) | TCP module reachable on the LAN (the one Secur-Keypad LE uses) |
| [homebridge-securlan-cwebforce](https://github.com/riccardopezzoni/homebridge-securlan-cwebforce) | CWebForce web portal (cloud) | Panel registered on CWebForce, firmware 5.xx+ |
| [securlan_home_assistant](https://github.com/Fedenig/securlan_home_assistant) (Home Assistant) | SmartHome board HTTP API | SmartHome board installed in the panel |

If your panel has the SmartHome board or a CWebForce account, those projects expose much more (zones, outputs, sectors). This plugin is for panels that only have the TCP keypad interface.

## HomeKit mapping

| Apple Home | Panel |
|---|---|
| Home | code digits, **P1**, **OFF** (enter) — partial |
| Night | same as Home — shown as Night if requested as Night |
| Away | code digits, **TOTAL**, **OFF** (enter) — total |
| Off | code digits, **OFF**, 2 s, **OFF** (after an alarm, repeated until memory and phone call are cleared) |
| Alarm triggered | display "ALLARME ZONE" or an `A` on line 2 |

Besides the *Security System*, the accessory exposes these **contact sensors** (closed = OK, open = something to report), usable in Home automations and notifications. Every name can be changed in the plugin settings.

| Sensor | Source |
|---|---|
| **Rete** | keypad *Mains* light: steady = mains OK, slow blink = panel running on battery. |
| **Anomalia** | keypad *Anomaly* light (triangle): on = zone, system or telephone anomaly, fast blink = tamper. Also sets *Status Fault* on the Security System. |
| **Sta suonando** | open while the display shows `ALLARME` (sirens on). |
| **Telefonata in corso** | open while the idle display shows `T` between date and time (the dialer is calling, after the sirens were silenced). |
| **Allarme avvenuto** | alarm memory: opens with the alarm and stays open after disarming while the partition lights blink slowly; closes when the memory is cleared (code + OFF + OFF on the keypad, or a disarm from Home, which always sends the double OFF). |
| **Zona 1** … **Zona 8** | one per partition: opens when that partition shows `A` during an alarm, so the Home notification tells which partition triggered. Closes with the alarm memory. Rename them after your partitions (`nameZona1` … `nameZona8`). |
| **Anomalie trovate** | open when the last fault check found faults (zone or system anomalies; isolated zones are listed by the panel too). |

A second accessory, **Controllo anomalie**, is a button (a switch that turns itself off after a second): tapping it reads the fault details from the panel menu on demand, even with the anomaly light off, and updates *Anomalie trovate*. It is separate from the alarm accessory so the alarm tile in Home only shows the arming selector. Disable it with `faultButton: false`.

A third accessory, **Reset allarme**, is another button: while the panel is disarmed it clears the alarm memory and stops the phone dialer, like code + OFF + OFF on the keypad (see *After an alarm*). Disable it with `resetButton: false`.

> The status words under the tiles ("Aperto", "Chiuso", "Spento"…) are written by the Home app, not by the plugin: HomeKit only sends on/off or open/closed. In Italian the Home app makes the word agree with the accessory **name** (e.g. *Anomalie trovate* → "Aperte", feminine plural, which is correct). If the name starts with a verb, the agreement fails: a switch named "Controlla anomalie" showed "Spegnuto" instead of "Spento" (verified on macOS 26). Renamed to "Controllo anomalie" it shows "Spento". So give the button and the sensors names that start with a noun.

When the anomaly light turns on, the plugin reads the details from the user menu (01 *Anomalie zone*, 02 *Anomalie sistema*) and logs them, e.g. `Anomalie: SUPERVISIONE: Balcone Cucina (isolata)` or `Anomalie: SCADENZA: Scheda SIM`. By default it only does so while the panel is **disarmed** and the keypad is idle (date/time on the display), never in alarm or during entry/exit time, never during a command from Home; it always exits the menu. Besides, it checks the menu every `faultRecheckHours` (default 6) **also with the light off**, and 15 s after the light turns off, so *Anomalie trovate* follows the panel by itself (isolated zones, for instance, are listed without the light on). A periodic check is written to the log and the register only when the result changes. If the light turns on while the system is armed, the sensor still opens immediately and the details are read after the next disarm. With `readFaultsWhenArmed: true` the menu is read also while armed (tested on a real panel armed in partial mode: code + `#` opens the user menu and nothing else changes; still never during an alarm or entry/exit time). Disable the automatic reading with `readFaults: false`.

### After an alarm

> Disarming from Home during an alarm sends code + OFF, waits 2 s, then OFF, like on the keypad: the first OFF silences and disarms, the second one (given too early it is ignored) clears the alarm memory. Then the plugin checks the display and the lights and, while the memory or the phone call are still there, repeats code + OFF + OFF (up to 3 times; with `T` on the display the panel asks `STOP CHIAMATA ?` and the second OFF confirms). The **Reset allarme** button does the same at any time while disarmed, e.g. after the sirens were silenced from the keypad. Tapping Off in Home when the system is already disarmed does the same, if Home sends the command.

1. While the sirens sound, *Sta suonando*, *Allarme avvenuto* and the *Zona* sensors of the partitions in alarm open, and the log shows e.g. `Sta suonando: Zona 1, Zona 2`.
2. Typing the code + OFF on the keypad (or Off in Home) silences the sirens and disarms; if the dialer is calling, *Telefonata in corso* opens until the call ends or is stopped.
3. Once the panel is disarmed and idle, the plugin reads the zone list (menu 03) and the event memory (menu 04, back to the last arming event) and logs the zones that triggered by name, e.g. `Allarme da: IR Cucina, Fin Cucina Dx`. With 26 zones this takes about a minute. Disable with `readAlarmZones: false`.
4. *Allarme avvenuto* and the *Zona* sensors close when the alarm memory is cleared.

### Log and activity register

Every change is written to the Homebridge log and to an activity register (last 20 events, with date and time, kept across restarts in the status file): arming state (`Inserito Parziale (A Casa)`, `Inserito Totale (Fuori Casa)`, `Disinserito`), commands from Home (`Comando da Casa: Disinserimento`), alarm events (`Sta suonando`, `Telefonata in corso`, `Memoria allarme cancellata`, `Reset Allarme Eseguito`), mains, anomalies and connection (`Centrale Collegata`, `Centrale Non Raggiungibile` if it lasts more than a minute, `Plugin Fermato`).

- Arming follows the user manual: *"the arming keys TOTAL, P1, P2 and the disarm key OFF are always preceded by the access code"* (unless the installer enabled quick arming with a long key press). After P1/TOTAL the panel lists the partitions on line 2 and **OFF** confirms.
- Switching directly between armed modes (e.g. Home → Away) is refused: disarm first. The plugin does not press P1/TOTAL blindly while the system is armed.
- While an arming command is in progress (sequence queued or exit time running), tapping the same mode again sends nothing; tapping Off cancels what is still queued and disarms.
- If the panel does not confirm a command within `commandTimeoutSeconds` (default 90 s), Apple Home falls back to the real state.
- When the connection drops, queued commands are discarded (a command must never run hours later on reconnect) and the accessory shows *No Response*.

## The alarm code

Apple Home has no field to type an alarm code, so the plugin must know it (it is typed both to arm and to disarm, like in the official app). It is read at each command and never written to the log (while digits are typed the panel display shows `******`). There are two ways to give it:

1. **Code field in the plugin settings** (*Codice - Code*): the simplest, no terminal needed. The code is stored in Homebridge's `config.json`.
2. **Code file** (recommended if you prefer the code not to be in `config.json`): if the file exists, it takes precedence over the settings field.

```bash
# on the Homebridge machine, as the Homebridge user
( umask 077; read -r -s -p "Code: " C; echo; printf '%s\n' "$C" > ~/.homebridge/securlan-codice; unset C )
```

Default path: `securlan-codice` in the Homebridge storage folder (override with `codeFile`). The plugin warns if the file is readable by other users. Either way the code is stored in clear text: protect the machine accordingly.

## Installation

Search **homebridge-securlan** in the Plugins page of the Homebridge UI, or:

```bash
npm install -g homebridge-securlan
```

The platform name in the config is `SecurLan`. Running it on a **child bridge** is recommended. The plugin does not start until `host` is set.

## Configuration

```json
{
  "platform": "SecurLan",
  "name": "Allarme",
  "host": "192.168.1.110",
  "port": 2101
}
```

| Option | Default | Notes |
|---|---|---|
| `name` | `Allarme` | Accessory name in Apple Home |
| `host` | — (required) | Panel TCP module IP address |
| `port` | `2101` | Keypad TCP port |
| `pollSeconds` | `0.3` | Polling interval (0.1–10) |
| `code` | — | Alarm code to arm and disarm (digits only, 4–8). Optional if the code file exists |
| `codeFile` | `<storage>/securlan-codice` | File with the alarm code (a relative path is taken inside the storage folder); takes precedence over `code` |
| `commandTimeoutSeconds` | `90` | How long to wait for the panel to confirm a command (10–600) |
| `logDisplay` | `false` | Log every display/LED change (useful to study unknown states) |
| `readFaults` | `true` | Read the anomaly details from the user menu when the anomaly light turns on (only while disarmed, see below) |
| `faultRecheckHours` | `6` | Periodic fault check, also with the anomaly light off (1–168 hours, i.e. up to one week) |
| `readFaultsWhenArmed` | `false` | Also read the fault menu while the panel is armed (never during an alarm or entry/exit time) |
| `faultButton` | `true` | Add the *Controllo anomalie* button accessory |
| `nameFaultButton` | `Controllo anomalie` | Name of the button (start the name with a noun: see the note on Home status words) |
| `resetButton` | `true` | Add the *Reset allarme* button accessory |
| `nameResetButton` | `Reset allarme` | Name of the reset button |
| `nameAnomalieTrovate` | `Anomalie trovate` | Name of the "faults found" sensor |
| `readAlarmZones` | `true` | After an alarm, read the triggered zones from the event memory once disarmed |
| `nameRete` / `nameAnomalia` | `Rete` / `Anomalia` | Names of the mains and anomaly sensors |
| `nameSuona` / `nameTelefonata` / `nameMemoria` | `Sta suonando` / `Telefonata in corso` / `Allarme avvenuto` | Names of the alarm sensors |
| `nameZona1` … `nameZona8` | `Zona 1` … `Zona 8` | Names of the partition sensors |
| `statusFile` | `<storage>/securlan-stato.json` | State for other programs (status pages): see [Status file](#status-file-dashboards-and-scripts). Always written inside the storage folder; never contains the code |

## Status file (dashboards and scripts)

Besides HomeKit, the plugin keeps a readable, verbose copy of the panel state in a JSON file (`statusFile`, by default `securlan-stato.json` in the Homebridge storage folder, e.g. `~/.homebridge`). Any other program can read it: a home dashboard, a status page, a widget, a shell script. No extra connection to the panel is needed, because the plugin is the only client talking to it.

- The file is rewritten only when something changes (plus `aggiornato`, the time of the last change), and atomically: a reader never finds a half-written file.
- It never contains the alarm code.
- Texts are in Italian, as shown on the keypad.

Example:

```json
{
  "aggiornato": "2026-12-02T19:52:10.123Z",
  "centrale": "192.168.1.110",
  "collegata": true,
  "stato": "disinserito",
  "statoTesto": "Disinserito",
  "evento": null,
  "memoria": true,
  "zoneAllarme": ["Zona 1"],
  "zoneSensori": ["IR Cucina", "Fin Cucina Dx"],
  "rete": true,
  "anomalia": false,
  "guasti": [],
  "guastiLetti": null,
  "anomalieTrovate": false,
  "registro": [
    { "ora": "2026-12-02T19:49:30.000Z", "testo": "Disinserito" },
    { "ora": "2026-12-02T19:48:05.000Z", "testo": "Sta suonando" }
  ]
}
```

| Field | Meaning |
|---|---|
| `collegata` | The plugin is connected to the panel |
| `stato` / `statoTesto` | `parziale`, `totale`, `notte`, `disinserito`, `allarme` (or `null` before the first reading) and the matching text |
| `evento` | `Sta suonando` (sirens on), `Telefonata in corso` (dialer calling) or `null` |
| `memoria` | Alarm memory: an alarm happened and has not been cleared yet |
| `zoneAllarme` | Partition sensors (`Zona 1…8` or their configured names) that went into alarm |
| `zoneSensori` | Names of the zones that caused the alarm, read from the panel's event memory |
| `rete` / `anomalia` | Mains power and anomaly light |
| `guasti` / `guastiLetti` / `anomalieTrovate` | Anomaly details read from the user menu, when they were read, and whether any was found |
| `registro` | Latest events, newest first (up to 20), each with `ora` (ISO time) and `testo` |

For a quick look from a terminal on the Homebridge machine:

```sh
python3 -m json.tool ~/.homebridge/securlan-stato.json
```

> **Security note.** The arming state tells whether the house is empty, and the event log shows your habits. If you show this file on a web page, keep it on your home network or behind authentication (VPN, Tailscale, HTTPS with a password). Do not publish it on an open page.

## Protocol notes

What is known so far, for anyone who wants to extend the plugin:

- **Keypad → panel**: 12-byte frames, `01 04 57 fa fa <key> e4 03 82 4c <checksum> 02`. The checksum has **not** been decoded, so only recorded frames are sent (digits 0–9, OFF, P1, TOTAL, idle, and the menu keys #, up, down, *). Inside the user menu the official app sends **different codes** for the same keys (e.g. P2 idle = `0a`, menu down = `1a`). See `FRAME` in `index.js`.
- **Panel → keypad**: frames delimited by `0x01` … `0x02`, with escaping `03 xx` → `xx ^ 0x80`. After unescaping: 50 bytes, `f[1] = 0x84`.
  - `f[5..36]`: the two 16-character display lines, with a custom charset (map in `CHARS`: the whole alphabet in upper and lower case, digits and `< > - / : . * ' → # ! , @ & + = [ ] ( ) ?`; `0x12` is both `0` and `O`; in the description editor a blank is `0x72`, shown as `_`). The last letters and symbols were mapped by typing them into a user code description (menu 06, F2) and reading the display.
  - `f[37..47]`: the keypad's indicator lights, **two per byte**. Codes (first light / second light): `47` off/off, `51` on/off, `7b` slow/off, `d0` fast/off, `c1` on/on, `a7` on/fast, `04` fast/fast, `9a` slow/slow, `5b` off/slow. Verified on one panel: `f[40]` = Mains + Battery, `f[41]` = Anomaly + Exclusion, `f[42]` = partitions 1+2, `f[43]` = 3+4; `f[44]`/`f[45]` presumably 5+6 and 7+8. After an alarm, the partitions that triggered blink slowly (alarm memory) until it is cleared. `f[46..47]` follow the keypad buzzer. Inside menus these bytes take other values, so they are only read while the display shows date and time. **The arming state is read from the display, not from these bytes.**
  - `f[48]`: checksum.
- State from the display (user manual p. 10): line 1 containing "ALLARME" → alarm in progress; line 1 showing date and time → line 2 has one character per partition: `A` alarm, `T`/`t` total (forced), `1`/`2`/`P` partial 1/2/1+2, `-` disarmed, `Ø` (decoded `*`) or `?` not ready, `!` siren delay, `<`/`>` entry/exit time (state kept until it ends). After an alarm, the idle line 1 shows a letter between date and time: `S` sirens, `T` phone dialer (seen during a real alarm; other letters unknown). Any other text (code entry, menus) keeps the previous state and is logged once with its raw bytes.

## Changelog

See [CHANGELOG.md](CHANGELOG.md).

## Tools for contributors

- `tools/leggi_stato.py <panel-ip> [seconds]` — read only: prints every display/light change with the raw display bytes.
- `tools/leggi_anomalie.py <panel-ip> [sistema|zone] [code-file]` — reads the anomaly lists from the user menu (read only) and exits.
- `tools/esplora_caratteri.py <panel-ip> [events|codici] [code-file]` — read only: scrolls the user menu names, the zone list and the event memory (or, with `codici`, the user code descriptions of menu 06), and lists the display bytes not yet in the charset.
- `tools/gestione_zona.py <panel-ip> "<zone name>" [prova|ESCLUSO|ISOLATO|ATTIVO] [code-file]` — changes one zone's state from menu 03 (reads the whole zone list first; does nothing if the name matches more than one zone). `prova` only shows the options.
- `tools/prova_tasto.py <panel-ip> [P1|TOTAL|OFF] [seconds]` — holds one key for some seconds and prints every display/LED change (never sends digits).
- `tools/cattura_app.py <panel-ip>` — a logging bridge: point the official app at the computer running it (port 2101) and it prints every key frame the app sends, plus the panel's display. Digits are printed only as "cifra". This is how new keys (P2, #, *, …) can be recorded.
- `node test/simulazione.js` — runs the plugin against a fake panel (no Homebridge needed): arming, disarming, alarm, connection loss.
- `node test/menu_anomalie.js` — fake panel with lights and anomaly menu: mains/anomaly sensors, the automatic fault reading and the re-check after the light turns off.
- `node test/anomalie_inserito.js` — fake armed panel with the anomaly light on: no keys may be sent until it is disarmed, then the faults are read (`node test/anomalie_inserito.js anche-inserito` for `readFaultsWhenArmed`).
- `node test/allarme.js` — replays a real alarm (display and lights recorded on 2026-12-02) plus the zone list and event memory menus: alarm sensors, partition sensors, zone names, disarm from Home (the fake panel ignores a second OFF sent too early, like the real one), phone call stopped and memory cleared with the *Reset allarme* button.

Contributions are welcome, especially: decoding the checksum (to send any key), live per-zone status (open/closed) as HomeKit sensors, and confirmation that it works with other firmware versions.

## Credits

The keypad protocol was reverse-engineered by the author's brother for a Home Assistant MQTT bridge; this plugin ports it to Homebridge.

SecurLAN, Secur-Keypad and Evoforce are trademarks of their respective owners. This project is not affiliated with or endorsed by Evoforce srl.

## License

MIT
