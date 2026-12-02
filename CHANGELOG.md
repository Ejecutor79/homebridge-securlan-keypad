# Changelog

## 1.1.5 — 2026-12-02
- Fault details are read from the user menu **only while the panel is disarmed** (date and time on line 1 and every partition `-`, not ready or siren delay). If the anomaly light turns on while the system is armed, in alarm or during entry/exit time, the plugin types nothing: the *Anomalia* sensor and *Status Fault* still update from the light, and the details are read about 15 s after the next disarm. The same check is repeated right before the code is typed.
- New test `test/anomalie_inserito.js`: armed panel with the anomaly light on (no keys sent), then disarm (faults read).

## 1.1.4 — 2026-12-01
- The status file is always written inside the Homebridge storage folder: a relative `statusFile` is resolved there (not in the current working directory), and a path outside it is ignored with a warning. A relative `codeFile` is also resolved inside the storage folder.

## 1.1.3 — 2026-12-01
- **Complete display charset**: added `J Q X Y b f j k q v w y z` and `# ! , @ & + = [ ] ( ) _`, in the plugin and in all tools (mapped by typing them into a user code description, menu 06).
- `config.schema.json`: required fields (`name`, `host`) listed in a `required` array at object level, as JSON Schema requires.
- `package.json`: keyword `supports-hap` (the plugin exposes its accessories over HAP).
- `tools/esplora_caratteri.py codici`: read-only scan of the user code descriptions (menu 06), to map the remaining display characters.

## 1.1.2 — 2026-11-30
- Optional **Code** field in the plugin settings, so the plugin can be set up entirely from the Homebridge UI. The code file, when present, still takes precedence (and keeps the code out of `config.json`). The code is never logged.
- No default panel address: without `host` the plugin logs an error and does not start.
- Settings form in Italian and English.
- README: install from npm.

## 1.1.1 — 2026-11-30
- The two contact sensors now have their own names in Apple Home (`ConfiguredName`): **Rete** and **Anomalia** (configurable with `nameRete` / `nameAnomalia`).
- The plugin writes its state to `securlan-stato.json` in the Homebridge storage folder (arming state, mains, anomaly, fault list, time of the last reading) for other tools such as status pages. Written atomically, never contains the code.
- `author` and repository links in `package.json`.

## 1.1.0 — 2026-11-30
- New contact sensors **Rete** (mains 220 V, from the keypad Mains light) and **Anomalia** (from the Anomaly light); *Status Fault* on the Security System when the anomaly light is on.
- When the anomaly light turns on, the plugin reads the details from the user menu (01 *Anomalie zone*, 02 *Anomalie sistema*) and logs them, e.g. `SUPERVISIONE: Balcone Cucina (isolata)`. Only while the keypad is idle, never during a Home command, always exits the menu; repeated every `faultRecheckHours` (default 6) while the light stays on. Option `readFaults`.
- Complete display charset (upper case, lower case, `< > . ' →`).
- State from line 2 per the user manual: `A` = alarm, `t` = forced total, `P` = partial 1+2, `<`/`>` = entry/exit time, `Ø`/`?` = not ready.
- New tools: `leggi_stato.py`, `leggi_anomalie.py`, `esplora_caratteri.py`, `gestione_zona.py` (refuses ambiguous zone names). New test `test/menu_anomalie.js`.

## 1.0.2 — 2026-11-30
- First public release: SecurLAN panel in Apple Home as a Security System via the TCP keypad interface (port 2101). Arming Home/Night (code, P1, OFF) and Away (code, TOTAL, OFF), disarming (code, OFF, OFF), state read from the display.
