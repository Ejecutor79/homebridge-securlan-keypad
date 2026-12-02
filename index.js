'use strict';
/*
 * homebridge-securlan - centrale SecurLAN (Evoforce) in Apple Casa.
 *
 * Usa la stessa interfaccia "tastiera" della app Secur-Keypad LE (modulo TCP,
 * porta 2101): il plugin simula una tastiera, invia ogni 0,3 s il frame
 * "nessun tasto" (IDLE) o un tasto, e dalla risposta legge display e LED.
 * Protocollo ricostruito da un ponte MQTT per Home Assistant (vedi README, Credits)
 * (frame dei tasti registrati dal traffico dell'app, checksum non decodificato:
 * si inviano solo i frame registrati, cosi' come sono).
 *
 * Modi Apple Casa -> centrale:
 *   A casa / Notte  -> codice, P1, invio (OFF) - parziale
 *   Fuori casa      -> codice, TOTAL, invio (OFF) - totale
 *   Disinserito     -> cifre del codice, OFF, attesa conferma, OFF
 * Il codice sta in un file a parte (default ~/.homebridge/securlan-codice,
 * permessi 600) oppure nel campo "code" delle impostazioni; il file ha la
 * precedenza. Letto a ogni comando, mai nel log.
 */

const net = require('net');
const fs = require('fs');
const path = require('path');
const { EventEmitter } = require('events');

const PLUGIN_NAME = 'homebridge-securlan';
const PLATFORM_NAME = 'SecurLan';

// ---------------------------------------------------------------------------
// Protocollo tastiera
// ---------------------------------------------------------------------------

const hex = (s) => Buffer.from(s.replace(/\s+/g, ''), 'hex');

// Frame tastiera registrati dal traffico della app ufficiale (12 byte)
const FRAME = {
  IDLE:       hex('01 04 57 fa fa fa e4 03 82 4c c3 02'),
  '0':        hex('01 04 57 fa fa af e4 03 82 4c 86 02'),
  '1':        hex('01 04 57 fa fa 4c e4 03 82 4c 1d 02'),
  '2':        hex('01 04 57 fa fa 80 e4 03 82 4c 76 02'),
  '3':        hex('01 04 57 fa fa 35 e4 03 82 4c 41 02'),
  '4':        hex('01 04 57 fa fa e7 e4 03 82 4c 09 02'),
  '5':        hex('01 04 57 fa fa ac e4 03 82 4c a3 02'),
  '6':        hex('01 04 57 fa fa 8c e4 03 82 4c da 02'),
  '7':        hex('01 04 57 fa fa 7c e4 03 82 4c 5a 02'),
  '8':        hex('01 04 57 fa fa f4 e4 03 82 4c f3 02'),
  '9':        hex('01 04 57 fa fa a4 e4 03 82 4c f2 02'),
  OFF:        hex('01 04 57 fa fa 96 e4 03 82 4c eb 02'),
  P1:         hex('01 04 57 fa fa 27 e4 03 82 4c 31 02'), // tasto P1 (parziale)
  TOTAL:      hex('01 04 57 fa fa ab e4 03 82 4c c6 02'), // tasto TOTAL (totale)
  // tasti come li manda l'app dentro il menu utente (codici diversi da quelli fuori menu)
  MENU_PRG:   hex('01 04 57 fa fa 2c e4 03 82 4c 53 02'), // '#' dopo il codice: apre il menu
  MENU_SU:    hex('01 04 57 fa fa 8f e4 03 82 4c 1b 02'),
  MENU_GIU:   hex('01 04 57 fa fa 1a e4 03 82 4c b3 02'),
  MENU_ESC:   hex('01 04 57 fa fa 3c e4 03 82 4c 70 02'), // '*': indietro / "ESCI DAL MENU ?"
};

// Spie della tastiera nel frame di risposta: 0x47 spenta, 0x51 accesa, 0x7b lampeggio lento
const LED_OFF = 0x47, LED_ON = 0x51;

const WAIT = Symbol('WAIT');   // pausa in una sequenza: si continua a interrogare
const WAIT_MS = 500;
const EXCHANGE_PAUSE_MS = 80;
const REPLY_TIMEOUT_MS = 5000;
const CONNECT_TIMEOUT_MS = 10000;
const RECONNECT_MS = 5000;

// Caratteri del display (byte -> carattere); 0x12 e' sia 0 sia O
const CHARS = new Map([
  [0x23, ' '], [0x12, 'O'], [0xb3, '1'], [0x99, '2'], [0xaf, '3'], [0x5f, '4'], [0x03, '5'],
  [0x5c, '6'], [0xce, '7'], [0xe2, '8'], [0xe8, '9'], [0x13, ':'], [0x17, '/'], [0xd9, '-'],
  [0x80, '*'], [0x54, '.'], [0x0d, '<'], [0x89, '>'], [0xae, '?'], [0x7f, '→'],
  [0x38, 'A'], [0x46, 'B'], [0xcb, 'C'], [0x9a, 'D'], [0x43, 'E'], [0xd8, 'F'], [0x77, 'G'],
  [0xb7, 'H'], [0x7e, 'I'], [0xc9, 'K'], [0x01, 'L'], [0x60, 'M'], [0xc8, 'N'], [0x1f, 'P'],
  [0xb4, 'R'], [0x34, 'S'], [0xf5, 'T'], [0xe3, 'U'], [0x81, 'V'], [0x53, 'W'], [0x32, 'Z'],
  [0xa2, 'a'], [0x74, 'c'], [0xe0, 'd'], [0xb2, 'e'], [0xfd, 'g'], [0xc6, 'h'], [0x8a, 'i'],
  [0x6e, 'l'], [0x70, 'm'], [0x11, 'n'], [0x18, 'o'], [0x36, 'p'], [0xde, 'r'], [0x76, 's'],
  [0xdc, 't'], [0x3f, 'u'], [0xbc, 'x'], [0x88, "'"],
  // mappati il 01/12/2026 scrivendoli nella descrizione di un codice (menu 06, F2)
  [0xc0, 'J'], [0xb0, 'Q'], [0x75, 'X'], [0x4a, 'Y'],
  [0x4b, 'b'], [0xf0, 'f'], [0xea, 'j'], [0x67, 'k'], [0x90, 'q'], [0x39, 'v'], [0x16, 'w'],
  [0xc2, 'y'], [0x2d, 'z'],
  [0x14, '#'], [0xa7, '!'], [0x0f, ','], [0x5b, '@'], [0x96, '&'], [0x44, '+'], [0xef, '='],
  [0x92, '['], [0x6c, ']'], [0xfb, '('], [0x22, ')'], [0x72, '_'],   // _ = spazio in modifica
]);

function unescape(f) {
  const out = [];
  for (let i = 0; i < f.length; i++) {
    if (f[i] === 0x03 && i + 1 < f.length) {
      out.push(f[i + 1] ^ 0x80);
      i++;
    } else {
      out.push(f[i]);
    }
  }
  return Buffer.from(out);
}

const DATE_LINE = /^\s*[\dO]{1,2}\/[\dO]{2}\/[\dO]{2}/;   // "3O/11/26   17:22" (0 e O stesso byte)

/**
 * Stato dal display, non dai LED (le spie cambiano da impianto a impianto).
 *   riga 1 con "ALLARME"        -> allarme in corso
 *   riga 1 con data e ora       -> riga 2, un carattere per partizione (Manuale Utente pag. 10):
 *        A = allarme   T/t = totale (t forzato)   1, 2, P = parziale 1, 2, 1+2
 *        - = disinserita   * (Ø) o ? = non pronta (zone aperte)   ! = ritardo sirene
 *        < > = tempo di ingresso / di uscita (stato invariato finche' non finisce)
 *   qualunque altra scritta     -> null (codice, menu, ...: stato invariato)
 */
function stateFromDisplay(line1, line2) {
  if (line1.includes('RME')) return 'triggered';          // "ALLARME ZONE"
  if (!DATE_LINE.test(line1)) return null;
  const sectors = [];
  for (let i = 0; i < 16; i += 2) sectors.push(line2[i]);
  if (sectors.includes('A')) return 'triggered';
  if (sectors.includes('<') || sectors.includes('>')) return null;
  if (sectors.some((c) => c === 'T' || c === 't')) return 'armed_away';
  if (sectors.some((c) => c === 'P' || /\d/.test(c))) return 'armed_home';
  if (sectors.every((c) => '-*?!'.includes(c))) return 'disarmed';
  return null;
}

/** Interpreta una risposta della centrale. null se il frame non e' quello atteso. */
function parse(raw) {
  const f = unescape(raw);
  if (f.length !== 50 || f[0] !== 0x01 || f[1] !== 0x84 || f[49] !== 0x02) return null;
  let row = '';
  for (let i = 5; i < 37; i++) row += CHARS.has(f[i]) ? CHARS.get(f[i]) : '?';
  const line1 = row.slice(0, 16);
  const line2 = row.slice(16);
  return {
    state: stateFromDisplay(line1, line2),
    line1,
    line2,
    idle: DATE_LINE.test(line1),               // tastiera a riposo (data e ora): spie affidabili
    ledRete: f[40],                            // spia Rete 220 V [verificato]
    ledAnomalia: f[41],                        // spia Anomalia (triangolo)
    rowHex: f.subarray(5, 37).toString('hex').replace(/(..)(?!$)/g, '$1 '),
    leds: f.subarray(37, 49).toString('hex').replace(/(..)(?!$)/g, '$1 '),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/**
 * Collegamento con la centrale: un solo socket, un frame inviato -> un frame letto.
 * Eventi: 'update' (risultato di parse), 'connection' (true/false, motivo).
 */
class Panel extends EventEmitter {
  constructor({ host, port, pollMs }) {
    super();
    this.host = host;
    this.port = port;
    this.pollMs = pollMs;
    this.queue = [];
    this.sock = null;
    this.buf = Buffer.alloc(0);
    this.connected = false;
    this.stopped = false;
  }

  start() {
    this._loop();
  }

  stop() {
    this.stopped = true;
    if (this.sock) this.sock.destroy();
    this._setConnected(false, 'plugin fermato');
  }

  // inserimento come nell'app: codice, tasto del modo, attesa, OFF (= invio, tasto con il simbolo ↵)
  armPartial(code) {
    this._enqueue([...this._digits(code), FRAME.P1, WAIT, FRAME.OFF]);
  }

  armTotal(code) {
    this._enqueue([...this._digits(code), FRAME.TOTAL, WAIT, FRAME.OFF]);
  }

  _digits(code) {
    return [...code].map((d) => FRAME[d]);
  }

  disarm(code) {
    // codice, OFF, la centrale chiede conferma sul display, OFF di nuovo
    this._enqueue([...this._digits(code), FRAME.OFF, WAIT, FRAME.OFF]);
  }

  _enqueue(frames) {
    if (!this.connected) throw new Error('centrale non collegata');
    this.queue.push(frames);
  }

  /** Scarta le sequenze non ancora iniziate (quella in corso viene completata). */
  clearQueue() {
    this.queue.length = 0;
  }

  async _loop() {
    while (!this.stopped) {
      try {
        await this._connect();
        this._setConnected(true);
        while (!this.stopped) {
          const seq = this.queue.shift() || [FRAME.IDLE];
          if (typeof seq === 'function') {
            await seq();
            continue;
          }
          for (const fr of seq) {
            if (fr === WAIT) {
              const end = Date.now() + WAIT_MS;
              while (Date.now() < end) await this._exchange(FRAME.IDLE);
            } else {
              await this._exchange(fr);
            }
          }
          await sleep(this.pollMs);
        }
      } catch (e) {
        if (this.sock) {
          this.sock.destroy();
          this.sock = null;
        }
        this._setConnected(false, e && e.message);
        if (!this.stopped) await sleep(RECONNECT_MS);
      }
    }
  }

  _setConnected(ok, why) {
    if (!ok) this.queue.length = 0;   // un comando non deve partire ore dopo, alla riconnessione
    if (ok === this.connected) return;
    this.connected = ok;
    this.emit('connection', ok, why);
  }

  _connect() {
    return new Promise((resolve, reject) => {
      const s = net.createConnection({ host: this.host, port: this.port });
      const timer = setTimeout(() => {
        s.destroy();
        reject(new Error('timeout di connessione'));
      }, CONNECT_TIMEOUT_MS);
      s.once('error', (e) => {
        clearTimeout(timer);
        reject(e);
      });
      s.once('connect', () => {
        clearTimeout(timer);
        s.removeAllListeners('error');
        s.on('error', () => { /* segue 'close' */ });
        s.setNoDelay(true);
        this.buf = Buffer.alloc(0);
        s.on('data', (d) => {
          this.buf = Buffer.concat([this.buf, d]);
          if (this.buf.length > 4096) this.buf = this.buf.subarray(this.buf.length - 512);
          this.emit('_chunk');
        });
        s.on('close', () => this.emit('_closed'));
        this.sock = s;
        resolve();
      });
    });
  }

  _takeFrame() {
    for (;;) {
      const end = this.buf.indexOf(0x02);
      if (end === -1) return null;
      const start = this.buf.lastIndexOf(0x01, end);
      const raw = start !== -1 ? Buffer.from(this.buf.subarray(start, end + 1)) : null;
      this.buf = this.buf.subarray(end + 1);
      if (raw) return raw;
    }
  }

  _readFrame() {
    const ready = this._takeFrame();
    if (ready) return Promise.resolve(ready);
    return new Promise((resolve, reject) => {
      const cleanup = () => {
        clearTimeout(timer);
        this.off('_chunk', onChunk);
        this.off('_closed', onClosed);
      };
      const onChunk = () => {
        const raw = this._takeFrame();
        if (raw) {
          cleanup();
          resolve(raw);
        }
      };
      const onClosed = () => {
        cleanup();
        reject(new Error('la centrale ha chiuso la connessione'));
      };
      const timer = setTimeout(() => {
        cleanup();
        reject(new Error('nessuna risposta dalla centrale'));
      }, REPLY_TIMEOUT_MS);
      this.on('_chunk', onChunk);
      this.on('_closed', onClosed);
    });
  }

  async _exchange(frame) {
    if (!this.sock || this.sock.destroyed) throw new Error('connessione chiusa');
    this.sock.write(frame);
    const raw = await this._readFrame();
    const p = parse(raw);
    if (p) {
      this.last = p;
      this.emit('update', p);
    }
    await sleep(EXCHANGE_PAUSE_MS);
    return p;
  }

  /** Interroga senza tasti per qualche istante e restituisce l'ultimo display. */
  async _settle(ms) {
    const end = Date.now() + ms;
    while (Date.now() < end) {
      await this._exchange(FRAME.IDLE);
      await sleep(150);
    }
    return this.last;
  }

  async _key(frame, ms = 1200) {
    await this._exchange(frame);
    return this._settle(ms);
  }

  // ------------------------------------------------------------------------
  // Lettura delle anomalie dal menu utente (Manuale Utente, cap. 4, menu 1 e 2)
  //   codice + #  -> "<01> ANOMALIE ZONE"   OFF -> elenco (giu' per scorrere)  * -> "<01>"
  //   giu'        -> "<02> ANOMALIE SISTEMA" OFF -> elenco                     * -> "<02>"
  //   * fino a "ESCI DAL MENU ?", OFF -> data e ora
  // Solo lettura; parte solo con la tastiera a riposo e l'impianto DISINSERITO; esce sempre dal menu.
  // ------------------------------------------------------------------------

  /** Accoda la lettura; risolve con { ok, voci: [testo...], motivo }. */
  readAnomalies(code) {
    return new Promise((resolve) => {
      if (!this.connected) {
        resolve({ ok: false, voci: [], motivo: 'centrale non collegata' });
        return;
      }
      const timer = setTimeout(() => resolve({ ok: false, voci: [], motivo: 'lettura interrotta' }), 90000);
      this.queue.push(async () => {
        const r = await this._menuAnomalie(code);
        clearTimeout(timer);
        resolve(r);
      });
    });
  }

  async _menuAnomalie(code) {
    this.busy = true;
    try {
      return await this._menuAnomalieInner(code);
    } finally {
      this.busy = false;
    }
  }

  async _menuAnomalieInner(code) {
    let p = await this._settle(600);
    if (!p || !p.idle) return { ok: false, voci: [], motivo: 'tastiera non a riposo' };
    // mai a impianto inserito, in allarme o con tempo di ingresso/uscita: solo disinserito
    if (p.state !== 'disarmed') return { ok: false, voci: [], motivo: 'impianto non disinserito', rimanda: true };
    const voci = [];
    let entrato = false;
    try {
      entrato = true;
      for (const d of code) await this._exchange(FRAME[d]);
      p = await this._key(FRAME.MENU_PRG, 1500);
      if (!p.line1.startsWith('<O1>')) return { ok: false, voci, motivo: `menu non aperto (${p.line1.trim()})` };
      voci.push(...(await this._elenco()));
      if (!this.last.line1.startsWith('<O1>')) await this._key(FRAME.MENU_ESC);
      p = await this._key(FRAME.MENU_GIU);
      if (!p.line1.startsWith('<O2>')) return { ok: false, voci, motivo: `voce 02 non trovata (${p.line1.trim()})` };
      voci.push(...(await this._elenco()));
      return { ok: true, voci };
    } finally {
      if (entrato) await this._esciMenu();
    }
  }

  /** Entra nella voce corrente (OFF) e legge le anomalie scorrendo con giu'. */
  async _elenco() {
    const menu = this.last.line1.slice(0, 4);
    let p = await this._key(FRAME.OFF, 1500);
    const voci = [];
    if (p.line2.includes('NON') || p.line1.startsWith(menu)) return voci;
    const visti = new Set();
    for (let i = 0; i < 16; i++) {
      // "<SUPERVISIONE>→I" + "Balcone Cucina" -> "SUPERVISIONE: Balcone Cucina (isolata)"
      const m = p.line1.match(/^\s*<?([^>→]*)>?\s*(?:→(\S))?/);
      const STATO_ZONA = { A: '', I: ' (isolata)', E: ' (esclusa)', T: ' (in test)' };
      const testo = `${(m ? m[1] : p.line1).trim()}: ${p.line2.trim()}${m && m[2] ? (STATO_ZONA[m[2]] ?? ` (${m[2]})`) : ''}`;
      if (/^<O\d>/.test(p.line1) || visti.has(testo)) break;
      visti.add(testo);
      voci.push(testo);
      p = await this._key(FRAME.MENU_GIU);
    }
    return voci;
  }

  /** '*' fino a "ESCI DAL MENU ?", poi OFF; true se la tastiera torna a data e ora. */
  async _esciMenu() {
    for (let i = 0; i < 6; i++) {
      const p = this.last;
      if (p && p.idle) return true;
      if (p && p.line2.includes('ESCI')) await this._key(FRAME.OFF, 1500);
      else await this._key(FRAME.MENU_ESC);
    }
    return !!(this.last && this.last.idle);
  }
}

// ---------------------------------------------------------------------------
// Homebridge
// ---------------------------------------------------------------------------

module.exports = (api) => {
  api.registerPlatform(PLUGIN_NAME, PLATFORM_NAME, SecurLanPlatform);
};

class SecurLanPlatform {
  constructor(log, config, api) {
    this.log = log;
    this.config = config || {};
    this.api = api;
    this.cached = [];
    if (!config) return;
    api.on('didFinishLaunching', () => this._setup());
    api.on('shutdown', () => this.alarm && this.alarm.panel.stop());
  }

  configureAccessory(accessory) {
    this.cached.push(accessory);
  }

  _setup() {
    const host = String(this.config.host || '').trim();
    if (!host) {
      this.log.error('Indirizzo IP della centrale non impostato (host): il plugin non parte - Panel IP address (host) not set: plugin not started');
      return;
    }
    const uuid = this.api.hap.uuid.generate(`securlan:${host}`);
    let acc = this.cached.find((a) => a.UUID === uuid);
    if (!acc) {
      acc = new this.api.platformAccessory(this.config.name || 'Allarme', uuid);
      this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [acc]);
    }
    const stale = this.cached.filter((a) => a.UUID !== uuid);
    if (stale.length) this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    this.alarm = new AlarmAccessory(this, acc, host);
  }
}

class AlarmAccessory {
  constructor(platform, accessory, host) {
    const { api, log, config } = platform;
    this.log = log;
    this.api = api;
    const { Service, Characteristic } = api.hap;
    this.C = Characteristic;

    // percorsi relativi = dentro la cartella di Homebridge; il file di stato non esce mai da li'
    const storage = path.resolve(api.user.storagePath());
    this.codeFile = path.resolve(storage, String(config.codeFile || 'securlan-codice'));
    this.configCode = config.code === undefined || config.code === null ? '' : String(config.code).trim();
    this.statusFile = path.resolve(storage, String(config.statusFile || 'securlan-stato.json'));
    if (path.relative(storage, this.statusFile).startsWith('..') || path.isAbsolute(path.relative(storage, this.statusFile))) {
      log.warn(`File di stato fuori dalla cartella di Homebridge (${config.statusFile}): uso securlan-stato.json - Status file outside the Homebridge storage folder: using the default`);
      this.statusFile = path.join(storage, 'securlan-stato.json');
    }
    this.host = host;
    this.logDisplay = !!config.logDisplay;
    this.commandTimeoutMs = (Number(config.commandTimeoutSeconds) || 90) * 1000;

    // stato HomeKit: 0 casa, 1 fuori, 2 notte, 3 disinserito, 4 allarme in corso
    this.current = null;
    this.target = null;
    this.night = false;          // l'ultimo parziale e' stato chiesto come "Notte"
    this.cmdTimer = null;
    this.lastLine = null;
    this.unseenDisplays = new Set();

    // spie (lette solo con la tastiera a riposo): null = non ancora lette
    this.reteOk = null;
    this.anomalia = null;
    this.guasti = [];            // descrizioni lette dal menu
    this.readFaults = config.readFaults !== false;
    this.faultRecheckMs = (Number(config.faultRecheckHours) || 6) * 3600 * 1000;
    this.faultTimer = null;
    this.faultRetries = 0;
    this.faultDeferred = false;     // lettura rimandata perche' l'impianto era inserito

    accessory.getService(Service.AccessoryInformation)
      .setCharacteristic(Characteristic.Manufacturer, 'Evoforce')
      .setCharacteristic(Characteristic.Model, 'SecurLAN')
      .setCharacteristic(Characteristic.SerialNumber, host);

    this.svc = accessory.getService(Service.SecuritySystem)
      || accessory.addService(Service.SecuritySystem, accessory.displayName);

    this.svc.getCharacteristic(Characteristic.SecuritySystemCurrentState)
      .onGet(() => this._value(this.current));
    this.svc.getCharacteristic(Characteristic.SecuritySystemTargetState)
      .onGet(() => this._value(this.target))
      .onSet((v) => this._setTarget(v));
    this.svc.getCharacteristic(Characteristic.StatusFault)
      .onGet(() => this._fault());

    // sensori separati (contatto: chiuso = tutto bene, aperto = problema)
    this.svcAnomalia = this._contatto(accessory, 'anomalia', config.nameAnomalia || 'Anomalia');
    this.svcRete = this._contatto(accessory, 'rete', config.nameRete || 'Rete');
    this.svcAnomalia.getCharacteristic(Characteristic.ContactSensorState)
      .onGet(() => this._value(this.anomalia === null ? null : (this.anomalia ? 1 : 0)));
    this.svcRete.getCharacteristic(Characteristic.ContactSensorState)
      .onGet(() => this._value(this.reteOk === null ? null : (this.reteOk ? 0 : 1)));

    this.panel = new Panel({
      host,
      port: Number(config.port) || 2101,
      pollMs: Math.max(100, (Number(config.pollSeconds) || 0.3) * 1000),
    });
    this.panel.on('update', (p) => this._onUpdate(p));
    this.panel.on('connection', (ok, why) => {
      if (ok) this.log.info(`Collegato alla centrale ${host}`);
      else this.log.warn(`Centrale ${host} non raggiungibile: ${why || 'motivo sconosciuto'}`);
      this.svc.updateCharacteristic(Characteristic.StatusFault, this._fault());
      for (const sv of [this.svcAnomalia, this.svcRete]) sv.updateCharacteristic(Characteristic.StatusFault, ok ? 0 : 1);
      this._saveStatus();
    });
    this.panel.start();
  }

  /** Stato per altri programmi (es. pagina di stato): scritto solo quando cambia qualcosa. */
  _saveStatus() {
    const NOMI = ['parziale', 'totale', 'notte', 'disinserito', 'allarme'];
    const st = {
      aggiornato: new Date().toISOString(),
      centrale: this.host,
      collegata: this.panel ? this.panel.connected : false,
      stato: this.current === null ? null : NOMI[this.current],
      rete: this.reteOk,
      anomalia: this.anomalia,
      guasti: this.guasti,
      guastiLetti: this.guastiLetti || null,
    };
    const json = JSON.stringify(st, null, 2);
    if (json.replace(/"aggiornato": "[^"]*",/, '') === this._lastStatus) return;
    this._lastStatus = json.replace(/"aggiornato": "[^"]*",/, '');
    try {   // scrittura atomica: chi legge non trova mai un file a meta'
      fs.writeFileSync(this.statusFile + '.tmp', json + '\n');
      fs.renameSync(this.statusFile + '.tmp', this.statusFile);
    } catch (e) {
      this.log.debug(`Stato non scritto su ${this.statusFile}: ${e.message}`);
    }
  }

  _contatto(accessory, subtype, name) {
    const { Service, Characteristic } = this.api.hap;
    const sv = accessory.getServiceById(Service.ContactSensor, subtype)
      || accessory.addService(Service.ContactSensor, name, subtype);
    sv.setCharacteristic(Characteristic.Name, name);
    // Casa (iOS 16+) mostra ConfiguredName; senza, tutti i servizi prendono il nome dell'accessorio
    if (Characteristic.ConfiguredName) {
      if (!sv.testCharacteristic(Characteristic.ConfiguredName)) sv.addOptionalCharacteristic(Characteristic.ConfiguredName);
      sv.setCharacteristic(Characteristic.ConfiguredName, name);
    }
    return sv;
  }

  _fault() {
    return !this.panel.connected || this.anomalia ? 1 : 0;
  }

  /** Spie Rete e Anomalia, solo con la tastiera a riposo (nei menu le spie hanno altri valori). */
  _onLeds(p) {
    if (!p.idle) return;
    const reteOk = p.ledRete === LED_ON;               // 0x7b = lampeggio lento = manca la 220 V
    const anomalia = p.ledAnomalia !== LED_OFF;        // accesa o lampeggiante (manomissione)
    if (reteOk !== this.reteOk) {
      if (this.reteOk !== null || !reteOk) {
        this.log[reteOk ? 'info' : 'warn'](`Rete 220 V allarme: ${reteOk ? 'presente' : 'ASSENTE (centrale a batteria)'} (spia ${p.ledRete.toString(16)})`);
      }
      this.reteOk = reteOk;
      this.svcRete.updateCharacteristic(this.C.ContactSensorState, reteOk ? 0 : 1);
      this._saveStatus();
    }
    if (anomalia !== this.anomalia) {
      const prima = this.anomalia;
      this.anomalia = anomalia;
      this.svcAnomalia.updateCharacteristic(this.C.ContactSensorState, anomalia ? 1 : 0);
      this.svc.updateCharacteristic(this.C.StatusFault, this._fault());
      if (anomalia) {
        this.log.warn(`Spia anomalia accesa${p.ledAnomalia === 0xd0 ? ' (lampeggio veloce: manomissione)' : ''}: leggo il dettaglio dal menu`);
        this._scheduleFaultRead(prima === null ? 15000 : 5000);
      } else {
        if (prima !== null) this.log.info('Spia anomalia spenta: anomalie rientrate');
        this.guasti = [];
        this.guastiLetti = null;
        this.faultDeferred = false;
        if (this.faultTimer) clearTimeout(this.faultTimer);
        this.faultTimer = null;
      }
      this._saveStatus();
    }
  }

  _scheduleFaultRead(ms) {
    if (!this.readFaults) return;
    if (this.faultTimer) clearTimeout(this.faultTimer);
    this.faultTimer = setTimeout(() => {
      this._readFaults().catch((e) => {   // nessun errore non gestito: si registra e si riprova
        this.log.error(`Lettura anomalie: ${e && e.message}`);
        this._scheduleFaultRead(30 * 60000);
      });
    }, ms);
  }

  async _readFaults() {
    this.faultTimer = null;
    if (!this.anomalia || !this.panel.connected) return;
    // non durante un comando da Casa
    if (this.cmdTimer || this.panel.queue.length) {
      this._scheduleFaultRead(60000);
      return;
    }
    // il codice + # si digita solo a impianto disinserito: se e' inserito la lettura
    // riparte al disinserimento (vedi _onUpdate); il sensore Anomalia funziona comunque
    if (this.current !== 3) {
      if (!this.faultDeferred) this.log.info('Spia anomalia accesa con impianto inserito: dettaglio letto al disinserimento');
      this.faultDeferred = true;
      return;
    }
    const code = this._readCode();
    if (!code) return;
    const r = await this.panel.readAnomalies(code);
    if (!r.ok && r.rimanda) {
      // stato cambiato nel frattempo: se e' ancora disinserito si riprova, altrimenti al disinserimento
      if (this.current === 3) this._scheduleFaultRead(2 * 60000);
      else this.faultDeferred = true;
      return;
    }
    if (r.ok) {
      this.faultRetries = 0;
      this.guasti = r.voci;
      this.guastiLetti = new Date().toISOString();
      this._saveStatus();
      this.log.warn(`Anomalie allarme: ${r.voci.length ? r.voci.join(' | ') : 'nessuna nei menu 01/02 (forse telefonica)'}`);
      this._scheduleFaultRead(this.faultRecheckMs);
    } else {
      this.faultRetries += 1;
      this.log.info(`Lettura anomalie non riuscita (${r.motivo}): riprovo tra ${this.faultRetries < 5 ? 2 : 30} minuti`);
      this._scheduleFaultRead((this.faultRetries < 5 ? 2 : 30) * 60000);
    }
  }

  _fail() {
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  _value(v) {
    if (!this.panel.connected || v === null) throw this._fail();
    return v;
  }

  _onUpdate(p) {
    this._onLeds(p);
    const line = `${p.line1.trim()} | ${p.line2.trim()}`;
    if (this.logDisplay && line + p.leds !== this.lastLine) {
      this.log.info(`Display: ${line} | LED ${p.leds}`);
    }
    this.lastLine = line + p.leds;

    if (p.state === null) {
      if (this.panel.busy) return;   // lettura anomalie in corso: schermate del menu attese
      // scritta non interpretata (USCITA, ENTRATA, menu...): stato invariato, registrata una volta
      // con i byte, per completare la mappa dei caratteri
      const key = p.line1.replace(/[\dO]/g, '#');
      if (this.unseenDisplays.size < 100 && !this.unseenDisplays.has(key)) {
        this.unseenDisplays.add(key);
        this.log.info(`Display non interpretato, stato invariato: ${line} | byte ${p.rowHex} | LED ${p.leds}`);
      }
      return;
    }

    let cur;
    switch (p.state) {
      case 'triggered': cur = 4; break;
      case 'disarmed': cur = 3; this.night = false; break;
      case 'armed_home': cur = this.night ? 2 : 0; break;
      case 'armed_away': cur = 1; break;
      default: return;
    }
    if (cur === this.current) return;

    const NOMI = ['inserito parziale (A casa)', 'inserito totale (Fuori casa)', 'inserito parziale (Notte)', 'disinserito', 'ALLARME IN CORSO'];
    this.log.info(`Stato centrale: ${NOMI[cur]} - display: ${line} | LED ${p.leds}`);
    this.current = cur;
    this.svc.updateCharacteristic(this.C.SecuritySystemCurrentState, cur);
    if (cur !== 4) this._setTargetFromCurrent();
    if (cur === 3 && this.faultDeferred && this.anomalia) {
      this.faultDeferred = false;
      this._scheduleFaultRead(15000);
    }
    this._saveStatus();
  }

  _setTargetFromCurrent() {
    if (this.cmdTimer) {
      clearTimeout(this.cmdTimer);
      this.cmdTimer = null;
    }
    if (this.current === null || this.current === 4) return;
    this.target = this.current;   // 0..3 coincidono tra stato attuale e richiesto
    this.svc.updateCharacteristic(this.C.SecuritySystemTargetState, this.target);
  }

  _readCode() {
    // 1) file del codice (consigliato: non finisce in config.json); 2) campo "code" delle impostazioni
    let st = null;
    try {
      st = fs.statSync(this.codeFile);
    } catch (e) {
      st = null;
    }
    let code;
    if (st) {
      if (st.mode & 0o077) {
        this.log.warn(`Il file del codice ${this.codeFile} e' leggibile da altri utenti: chmod 600 consigliato`);
      }
      try {
        code = fs.readFileSync(this.codeFile, 'utf8').trim();
      } catch (e) {
        this.log.error(`File del codice non leggibile (${this.codeFile}): ${e.code || e.message}`);
        return null;
      }
      if (!/^\d{4,8}$/.test(code)) {
        this.log.error(`Il file ${this.codeFile} non contiene un codice valido (solo cifre, da 4 a 8)`);
        return null;
      }
      return code;
    }
    code = this.configCode;
    if (!code) {
      this.log.error(`Codice non impostato: scrivilo nelle impostazioni del plugin (Codice - Code) o nel file ${this.codeFile}. Inserimento e disinserimento impossibili`);
      return null;
    }
    if (!/^\d{4,8}$/.test(code)) {
      this.log.error('Il codice nelle impostazioni non e\' valido (solo cifre, da 4 a 8)');
      return null;
    }
    return code;
  }

  _revertSoon() {
    setTimeout(() => this._setTargetFromCurrent(), 300);
  }

  _setTarget(v) {
    if (!this.panel.connected || this.current === null) throw this._fail();
    const cur = this.current;
    const partial = v === 0 || v === 2;
    // inserimento gia' mandato e non ancora confermato (sequenza in coda o tempo di uscita)
    const armPending = this.cmdTimer !== null && this.target !== null && this.target !== 3 && this.target !== cur;

    if (v === 3) {
      if (cur === 3 && !armPending) return;
      const code = this._readCode();
      if (!code) throw this._fail();
      this.log.info('Comando da Casa: disinserimento');
      this.panel.clearQueue();
      this.panel.disarm(code);
    } else if (armPending) {
      if ((v === 1) === (this.target === 1)) {
        // stesso modo gia' in corso: nessuna nuova sequenza, cambia solo l'etichetta A casa / Notte
        this.night = v === 2;
        this.target = v;
      } else {
        this.log.warn('Inserimento gia\' in corso con un altro modo: comando ignorato');
        const pending = this.target;
        setTimeout(() => this.svc.updateCharacteristic(this.C.SecuritySystemTargetState, pending), 300);
      }
      return;
    } else if (partial && (cur === 0 || cur === 2)) {
      // gia' in parziale: cambia solo l'etichetta A casa / Notte
      this.night = v === 2;
      this.current = v;
      this.target = v;
      this.svc.updateCharacteristic(this.C.SecuritySystemCurrentState, v);
      return;
    } else if (v === 1 && cur === 1) {
      return;
    } else if (cur !== 3) {
      // da inserito (o in allarme) a un altro modo: non si preme P1/TOTAL alla cieca
      this.log.warn('Cambio di modo con impianto inserito o in allarme non gestito: prima disinserire');
      this._revertSoon();
      return;
    } else {
      const code = this._readCode();
      if (!code) throw this._fail();
      this.night = v === 2;
      this.log.info(`Comando da Casa: inserimento ${partial ? 'parziale (codice, P1, invio)' : 'totale (codice, TOTAL, invio)'}`);
      if (partial) this.panel.armPartial(code);
      else this.panel.armTotal(code);
    }

    this.target = v;
    if (this.cmdTimer) clearTimeout(this.cmdTimer);
    this.cmdTimer = setTimeout(() => {
      this.cmdTimer = null;
      if (this.target !== this.current) {
        this.log.warn('La centrale non ha confermato il comando: ripristino lo stato reale in Casa');
        this._setTargetFromCurrent();
      }
    }, this.commandTimeoutMs);
  }
}

// per le prove fuori da Homebridge
module.exports.Panel = Panel;
module.exports.parse = parse;
module.exports.FRAME = FRAME;
module.exports.CHARS = CHARS;
