# Changelog

## 1.2.1 — 2026-12-04
- Limits on every configurable time, in the settings schema and in the code (out-of-range values are clamped): `faultRecheckHours` 1–168, `pollSeconds` 0.1–10, `commandTimeoutSeconds` 10–600. Node timers longer than about 24.8 days fire immediately, so a very large `faultRecheckHours` could have turned into a tight loop (suggested by the Homebridge reviewer).
- **Periodic fault check also with the anomaly light off**: every `faultRecheckHours` (default 6, only while disarmed), at start-up (after 1 minute) and 15 s after the light turns off. *Anomalie trovate* now closes by itself when the faults are gone (before, it changed only with a reading, and with the light off there was none). A periodic check goes to the log and the register only when the result changes.
- **Disarm from Home during an alarm now clears the alarm memory and stops the phone dialer** (tested on 2026-12-03: the second OFF was sent 0.5 s after the first and the panel ignored it, so *Allarme avvenuto*, the *Zona* sensor and the call stayed on). The second OFF now comes after 2 s, and afterwards the plugin checks the display and lights and repeats code + OFF + OFF while memory or call remain (max 3 times; `STOP CHIAMATA ?` is confirmed).
- New **Reset allarme** button (separate accessory, option `resetButton`, name `nameResetButton`): clears memory and call on demand while disarmed.
- Alarm memory is now recognised only from slowly blinking partition lights (`7b`, `5b`, `9a`); other values of those lights no longer open *Allarme avvenuto* (on 2026-12-03 it opened and closed within 4 s several times while disarmed, with no alarm).
- Short disconnections of the TCP module (about once an hour, reconnecting in ~20 s) are no longer written to the log and the activity register; only those lasting more than a minute are.
- The fault button is now named **Controllo anomalie** by default (was *Controlla anomalie*). The Italian Home app makes the status word agree with the accessory name, and with a name starting with a verb it showed "Spegnuto" instead of "Spento". Existing installations keep the name already set in Home; rename it there if needed. README note on Home status words updated.

## 1.2.0 — 2026-12-02
- **Alarm sensors** (from a real alarm recorded on 2026-12-02): *Sta suonando* (open while the display shows ALLARME), *Telefonata in corso* (open while the idle display shows `T` between date and time), *Allarme avvenuto* (alarm memory: opens with the alarm, stays open while the partition lights blink slowly after disarming, closes when the memory is cleared with code + OFF + OFF or a disarm from Home).
- **8 partition sensors** *Zona 1*…*Zona 8* (renamable in the settings): the ones whose partition shows `A` during the alarm open, so the Home notification tells which partition triggered. They close with the alarm memory.
- **Triggered zones by name**: after an alarm, once the panel is disarmed, the plugin reads the zone list (menu 03) and the event memory (menu 04, back to the arming event) and logs e.g. `Allarme da: IR Cucina, Fin Cucina Dx`. Option `readAlarmZones` (on by default).
- **Activity register**: the last 20 events (arming state, alarm with partitions, sirens stopped, phone call, memory cleared, mains, anomalies, commands from Home) with date and time, kept in the status file across restarts and written to the log. Normal states in Title Case, alarm messages in sentence case.
- Fault details are read from the user menu **only while the panel is disarmed** by default; new option `readFaultsWhenArmed` (off by default) also allows it while armed (never during an alarm or entry/exit time). Tested on a real panel armed in partial mode: the menu opens and nothing else changes.
- New **"Controlla anomalie" button** (switch that turns itself off) to read the fault details on demand, even with the anomaly light off, and new sensor **"Anomalie trovate"**, open when the last check found faults (zone or system; isolated zones are listed by the panel too). The button is a separate accessory, so the alarm tile in Home shows only the arming selector. Options `faultButton`, `nameFaultButton`, `nameAnomalieTrovate`.
- Keypad lights decoded in **pairs** (two lights per byte: mains + battery, anomaly + exclusion, partitions 1+2, 3+4, …).
- **Status file** extended: `statoTesto`, `evento`, `memoria`, `zoneAllarme`, `zoneSensori`, `anomalieTrovate`, `registro` (besides the previous fields). Documented field by field in the README, with a security note for anyone showing it on a web page.
- Log messages rewritten: `Centrale Collegata`, `Centrale Non Raggiungibile (reason)`, `Plugin Fermato` on a Homebridge restart (instead of a misleading "unreachable"), `Comando da Casa: Inserimento Parziale / Inserimento Totale / Disinserimento`, `Anomalie: …`.
- Disarming from Home still sends code + OFF + OFF, so it also clears the alarm memory.
- README: all the new sensors and options, what happens after an alarm, the activity register, the status file, the light codes in pairs.
- New tests: `test/allarme.js` (replay of the real alarm and a disarm from Home), `test/anomalie_inserito.js` (armed panel: no keys until disarm; `anche-inserito` for the new option).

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
