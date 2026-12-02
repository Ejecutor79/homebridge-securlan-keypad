# homebridge-securlan-keypad

Homebridge plugin that brings a **SecurLAN** alarm panel (Evoforce srl, formerly SecurForce) into Apple Home as a HomeKit *Security System*, **locally**, with no cloud account and no extra hardware.

It talks to the panel's TCP module (port **2101**) using the same "virtual keypad" interface as the official **Secur-Keypad LE** app: the plugin behaves like a keypad, sends a "no key pressed" frame every 0.3 s (or a key press) and reads the display and LED bytes from each reply.

> **Status: experimental.** Tested on one installation only (panel with PlugIn TCP module, managed with Secur-Keypad LE): state reading, arming Home/Night (partial P1), arming Away (total), disarming, the exit-time display, the mains/anomaly lights and reading the anomaly menu all work there. Use at your own risk: this plugin can arm and disarm a real alarm system.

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
| Off | code digits, **OFF**, wait for the confirmation prompt, **OFF** |
| Alarm triggered | display "ALLARME ZONE" or an `A` on line 2 |

Besides the *Security System*, the accessory exposes two **contact sensors** (closed = OK, open = problem), usable in Home automations and notifications:

| Sensor | Source |
|---|---|
| **Anomalia** | keypad *Anomaly* light (triangle): on = zone, system or telephone anomaly, fast blink = tamper. Also sets *Status Fault* on the Security System. |
| **Rete** | keypad *Mains* light: steady = mains OK, slow blink = panel running on battery. |

When the anomaly light turns on, the plugin reads the details from the user menu (01 *Anomalie zone*, 02 *Anomalie sistema*) and logs them, e.g. `Anomalie allarme: SUPERVISIONE: Balcone Cucina (isolata)` or `SCADENZA: Scheda SIM`. It only does so while the panel is **disarmed** and the keypad is idle (date/time on the display), never while armed, in alarm or during entry/exit time, never during a command from Home; it always exits the menu and repeats every `faultRecheckHours` while the light stays on. If the light turns on while the system is armed, the sensor still opens immediately and the details are read after the next disarm. Disable with `readFaults: false`.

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
| `pollSeconds` | `0.3` | Polling interval (min 0.1) |
| `code` | — | Alarm code to arm and disarm (digits only, 4–8). Optional if the code file exists |
| `codeFile` | `<storage>/securlan-codice` | File with the alarm code (a relative path is taken inside the storage folder); takes precedence over `code` |
| `commandTimeoutSeconds` | `90` | How long to wait for the panel to confirm a command |
| `logDisplay` | `false` | Log every display/LED change (useful to study unknown states) |
| `readFaults` | `true` | Read the anomaly details from the user menu when the anomaly light turns on (only while disarmed) |
| `faultRecheckHours` | `6` | Re-read interval while the anomaly light stays on |
| `nameAnomalia` / `nameRete` | `Anomalia` / `Rete` | Names of the two contact sensors |
| `statusFile` | `<storage>/securlan-stato.json` | State for other programs (status pages): arming state, mains, anomaly, faults. Always written inside the storage folder; never contains the code |

## Protocol notes

What is known so far, for anyone who wants to extend the plugin:

- **Keypad → panel**: 12-byte frames, `01 04 57 fa fa <key> e4 03 82 4c <checksum> 02`. The checksum has **not** been decoded, so only recorded frames are sent (digits 0–9, OFF, P1, TOTAL, idle, and the menu keys #, up, down, *). Inside the user menu the official app sends **different codes** for the same keys (e.g. P2 idle = `0a`, menu down = `1a`). See `FRAME` in `index.js`.
- **Panel → keypad**: frames delimited by `0x01` … `0x02`, with escaping `03 xx` → `xx ^ 0x80`. After unescaping: 50 bytes, `f[1] = 0x84`.
  - `f[5..36]`: the two 16-character display lines, with a custom charset (map in `CHARS`: the whole alphabet in upper and lower case, digits and `< > - / : . * ' → # ! , @ & + = [ ] ( ) ?`; `0x12` is both `0` and `O`; in the description editor a blank is `0x72`, shown as `_`). The last letters and symbols were mapped by typing them into a user code description (menu 06, F2) and reading the display.
  - `f[37..47]`: the keypad's indicator lights (`0x47` off, `0x51` on, `0x7b` slow blink, `0xd0` fast blink). Verified on one panel: `f[40]` = Mains, `f[41]` = Anomaly. Inside menus these bytes take other values, so they are only read while the display shows date and time. **The arming state is read from the display, not from these bytes.**
  - `f[48]`: checksum.
- State from the display (user manual p. 10): line 1 containing "ALLARME" → alarm in progress; line 1 showing date and time → line 2 has one character per partition: `A` alarm, `T`/`t` total (forced), `1`/`2`/`P` partial 1/2/1+2, `-` disarmed, `Ø` (decoded `*`) or `?` not ready, `!` siren delay, `<`/`>` entry/exit time (state kept until it ends). Any other text (code entry, menus) keeps the previous state and is logged once with its raw bytes.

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
- `node test/menu_anomalie.js` — fake panel with lights and anomaly menu: mains/anomaly sensors and the automatic fault reading.
- `node test/anomalie_inserito.js` — fake armed panel with the anomaly light on: no keys may be sent until it is disarmed, then the faults are read.

Contributions are welcome, especially: decoding the checksum (to send any key), per-zone status (open/closed) as HomeKit sensors, and confirmation that it works with other firmware versions.

## Credits

The keypad protocol was reverse-engineered by the author's brother for a Home Assistant MQTT bridge; this plugin ports it to Homebridge.

SecurLAN, Secur-Keypad and Evoforce are trademarks of their respective owners. This project is not affiliated with or endorsed by Evoforce srl.

## License

MIT
