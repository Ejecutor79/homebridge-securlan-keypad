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
 * permessi 600), letto a ogni comando, mai nel log.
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
};

const WAIT = Symbol('WAIT');   // pausa in una sequenza: si continua a interrogare
const WAIT_MS = 500;
const EXCHANGE_PAUSE_MS = 80;
const REPLY_TIMEOUT_MS = 5000;
const CONNECT_TIMEOUT_MS = 10000;
const RECONNECT_MS = 5000;

// Caratteri del display (byte -> carattere); 0x12 e' sia 0 sia O
const CHARS = new Map([
  [0x23, ' '], [0x12, 'O'], [0xb3, '1'], [0x99, '2'], [0xaf, '3'], [0x5f, '4'],
  [0x03, '5'], [0x5c, '6'], [0xce, '7'], [0xe2, '8'], [0x13, ':'], [0x17, '/'],
  [0xd9, '-'], [0x80, '*'], [0x54, '_'], [0x9a, 'D'], [0x7e, 'I'], [0x34, 'S'],
  [0xc8, 'N'], [0x43, 'E'], [0xb4, 'R'], [0x60, 'M'], [0xf5, 'T'],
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
 * Stato dal display, non dai LED: i byte 37-47 sono le singole spie della tastiera
 * (0x47 spenta, 0x51 accesa, altri valori = lampeggi) e cambiano da impianto a impianto.
 *   riga 1 con "ALLARME"        -> allarme in corso
 *   riga 1 con data e ora       -> riga 2, un carattere per settore:
 *                                  T = totale, cifra = parziale (P1/P2), - o * = disinserito
 *   qualunque altra scritta     -> null (USCITA, ENTRATA, codice, menu: stato invariato)
 */
function stateFromDisplay(line1, line2) {
  if (line1.includes('RME')) return 'triggered';          // "ALLARME ZONE" (A, L, Z non mappate)
  if (!DATE_LINE.test(line1)) return null;
  const sectors = [];
  for (let i = 0; i < 16; i += 2) sectors.push(line2[i]);
  if (sectors.includes('T')) return 'armed_away';
  if (sectors.some((c) => /\d/.test(c))) return 'armed_home';
  if (sectors.every((c) => c === '-' || c === '*')) return 'disarmed';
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
    if (p) this.emit('update', p);
    await sleep(EXCHANGE_PAUSE_MS);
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
    const host = this.config.host || '192.168.1.110';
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

    this.codeFile = config.codeFile || path.join(api.user.storagePath(), 'securlan-codice');
    this.logDisplay = !!config.logDisplay;
    this.commandTimeoutMs = (Number(config.commandTimeoutSeconds) || 90) * 1000;

    // stato HomeKit: 0 casa, 1 fuori, 2 notte, 3 disinserito, 4 allarme in corso
    this.current = null;
    this.target = null;
    this.night = false;          // l'ultimo parziale e' stato chiesto come "Notte"
    this.cmdTimer = null;
    this.lastLine = null;
    this.unseenDisplays = new Set();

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
      .onGet(() => (this.panel.connected ? 0 : 1));

    this.panel = new Panel({
      host,
      port: Number(config.port) || 2101,
      pollMs: Math.max(100, (Number(config.pollSeconds) || 0.3) * 1000),
    });
    this.panel.on('update', (p) => this._onUpdate(p));
    this.panel.on('connection', (ok, why) => {
      if (ok) this.log.info(`Collegato alla centrale ${host}`);
      else this.log.warn(`Centrale ${host} non raggiungibile: ${why || 'motivo sconosciuto'}`);
      this.svc.updateCharacteristic(Characteristic.StatusFault, ok ? 0 : 1);
    });
    this.panel.start();
  }

  _fail() {
    return new this.api.hap.HapStatusError(this.api.hap.HAPStatus.SERVICE_COMMUNICATION_FAILURE);
  }

  _value(v) {
    if (!this.panel.connected || v === null) throw this._fail();
    return v;
  }

  _onUpdate(p) {
    const line = `${p.line1.trim()} | ${p.line2.trim()}`;
    if (this.logDisplay && line + p.leds !== this.lastLine) {
      this.log.info(`Display: ${line} | LED ${p.leds}`);
    }
    this.lastLine = line + p.leds;

    if (p.state === null) {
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
    let st;
    try {
      st = fs.statSync(this.codeFile);
    } catch (e) {
      this.log.error(`File del codice non trovato (${this.codeFile}): inserimento e disinserimento impossibili`);
      return null;
    }
    if (st.mode & 0o077) {
      this.log.warn(`Il file del codice ${this.codeFile} e' leggibile da altri utenti: chmod 600 consigliato`);
    }
    const code = fs.readFileSync(this.codeFile, 'utf8').trim();
    if (!/^\d{4,8}$/.test(code)) {
      this.log.error(`Il file ${this.codeFile} non contiene un codice valido (solo cifre, da 4 a 8)`);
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
