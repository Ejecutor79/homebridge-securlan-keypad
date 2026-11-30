# homebridge-securlan-keypad

Homebridge plugin that brings a **SecurLAN** alarm panel (Evoforce srl, formerly SecurForce) into Apple Home as a HomeKit *Security System*, **locally**, with no cloud account and no extra hardware.

It talks to the panel's TCP module (port **2101**) using the same "virtual keypad" interface as the official **Secur-Keypad LE** app: the plugin behaves like a keypad, sends a "no key pressed" frame every 0.3 s (or a key press) and reads the display and LED bytes from each reply.

> **Status: experimental.** Tested on one installation only (panel with PlugIn TCP module, managed with Secur-Keypad LE): state reading, arming Home/Night (partial P1), arming Away (total), disarming and the exit-time display all work there. Use at your own risk: this plugin can arm and disarm a real alarm system.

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
| Alarm triggered | display "ALLARME ZONE" |

- Arming follows the user manual: *"the arming keys TOTAL, P1, P2 and the disarm key OFF are always preceded by the access code"* (unless the installer enabled quick arming with a long key press). After P1/TOTAL the panel lists the partitions on line 2 and **OFF** confirms.
- Switching directly between armed modes (e.g. Home → Away) is refused: disarm first. The plugin does not press P1/TOTAL blindly while the system is armed.
- While an arming command is in progress (sequence queued or exit time running), tapping the same mode again sends nothing; tapping Off cancels what is still queued and disarms.
- If the panel does not confirm a command within `commandTimeoutSeconds` (default 90 s), Apple Home falls back to the real state.
- When the connection drops, queued commands are discarded (a command must never run hours later on reconnect) and the accessory shows *No Response*.

## The disarm code

Apple Home has no field to type an alarm code, so the plugin must know it (it is typed both to arm and to disarm, like in the official app). The code is **not** stored in `config.json`: it lives in a separate file, read at each command and never written to the log (while digits are typed the panel display shows `******`).

```bash
# on the Homebridge machine, as the Homebridge user
( umask 077; read -r -s -p "Code: " C; echo; printf '%s\n' "$C" > ~/.homebridge/securlan-codice; unset C )
```

Default path: `securlan-codice` in the Homebridge storage folder (override with `codeFile`). The plugin warns if the file is readable by other users. The code is stored in clear text: protect the machine accordingly.

## Installation

```bash
npm install -g github:Ejecutor79/homebridge-securlan-keypad
```

If your Homebridge runs with `--strict-plugin-resolution` (official image / service install), install it in the Homebridge folder instead:

```bash
cd ~/.homebridge        # or /var/lib/homebridge
npm install github:Ejecutor79/homebridge-securlan-keypad
```

The package is called `homebridge-securlan` (the platform name in the config is `SecurLan`). Running it on a **child bridge** is recommended.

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
| `host` | — | Panel TCP module IP address |
| `port` | `2101` | Keypad TCP port |
| `pollSeconds` | `0.3` | Polling interval (min 0.1) |
| `codeFile` | `<storage>/securlan-codice` | File with the disarm code (digits only, 4–8) |
| `commandTimeoutSeconds` | `90` | How long to wait for the panel to confirm a command |
| `logDisplay` | `false` | Log every display/LED change (useful to study unknown states) |

## Protocol notes

What is known so far, for anyone who wants to extend the plugin:

- **Keypad → panel**: 12-byte frames, `01 04 57 fa fa <key> e4 03 82 4c <checksum> 02`. The checksum has **not** been decoded, so only recorded frames are sent (digits 0–9, OFF, P1, TOTAL, idle). See `FRAME` in `index.js`.
- **Panel → keypad**: frames delimited by `0x01` … `0x02`, with escaping `03 xx` → `xx ^ 0x80`. After unescaping: 50 bytes, `f[1] = 0x84`.
  - `f[5..36]`: the two 16-character display lines, with a custom charset (partial map in `CHARS`).
  - `f[37..47]`: the keypad's individual indicator lights (`0x47` off, `0x51` on, other values = blinking). Which byte is which light varies, so **the state is read from the display, not from these bytes**.
  - `f[48]`: checksum.
- State from the display: line 1 containing "ALLARME" → alarm in progress; line 1 showing date and time → line 2 has one character per sector (`-` disarmed, digit = partial program P1/P2, `T` = total); any other text (exit/entry time "USCITA"/"ENTRATA", code entry, menus) keeps the previous state and is logged once with its raw bytes.

## Tools for contributors

- `tools/prova_tasto.py <panel-ip> [P1|TOTAL|OFF] [seconds]` — holds one key for some seconds and prints every display/LED change (never sends digits).
- `tools/cattura_app.py <panel-ip>` — a logging bridge: point the official app at the computer running it (port 2101) and it prints every key frame the app sends, plus the panel's display. Digits are printed only as "cifra". This is how new keys (P2, #, *, …) can be recorded.
- `node test/simulazione.js` — runs the plugin against a fake panel (no Homebridge needed).

Contributions are welcome, especially: decoding the checksum (to send any key), the full display charset, per-zone status, and confirmation that it works with other firmware versions.

## Credits

The keypad protocol was reverse-engineered by the author's brother for a Home Assistant MQTT bridge; this plugin ports it to Homebridge.

SecurLAN, Secur-Keypad and Evoforce are trademarks of their respective owners. This project is not affiliated with or endorsed by Evoforce srl.

## License

MIT
