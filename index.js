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

// Spie della tastiera nel frame di risposta: ogni byte contiene DUE spie (prova del 02/12/2026):
//   f[40] Rete + Batteria   f[41] Anomalia + Esclusione   f[42] partizioni 1+2   f[43] 3+4
//   f[44] 5+6   f[45] 7+8 (ipotesi: non viste accese)
// Valori visti (prima spia / seconda): 47 spenta/spenta, 51 accesa/spenta, 7b lenta/spenta,
// d0 veloce/spenta, c1 accesa/accesa, a7 accesa/veloce, 04 veloce/veloce, 9a lenta/lenta.
// Lampeggio lento di una partizione = memoria di allarme avvenuto (Manuale Utente pag. 8 e 63).
const LED_OFF = 0x47, LED_ON = 0x51;
// spie delle partizioni in lampeggio lento (memoria di allarme): 7b lenta/spenta, 5b spenta/lenta
// (visto il 03/12/2026 con la sola partizione 2), 9a lenta/lenta. Accesa fissa (51, c1) non e' memoria.
const LED_MEMORIA = new Set([0x7b, 0x5b, 0x9a]);
const memoriaDa = (p) => p.ledPartizioni.some((b) => LED_MEMORIA.has(b));
const LED_PAIRS = new Map([
  [0x47, ['spenta', 'spenta']], [0x51, ['accesa', 'spenta']], [0x7b, ['lenta', 'spenta']],
  [0xd0, ['veloce', 'spenta']], [0xc1, ['accesa', 'accesa']], [0xa7, ['accesa', 'veloce']],
  [0x04, ['veloce', 'veloce']], [0x9a, ['lenta', 'lenta']], [0x5b, ['spenta', 'lenta']],
]);

const WAIT = Symbol('WAIT');   // pausa in una sequenza: si continua a interrogare
const WAIT_LUNGO = Symbol('WAIT_LUNGO');   // pausa lunga: il secondo OFF del disinserimento
const WAIT_MS = 500;
const WAIT_LUNGO_MS = 2000;   // prova del 03/12/2026: dopo un allarme il secondo OFF a 0,5 s non cancella la memoria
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
    ledPartizioni: [...f.subarray(42, 46)],    // spie delle partizioni 1-8, due per byte
    // riga 1 a riposo: "O2/12/26 T 19:49" - lettera tra data e ora (ipotesi: S sirene, T telefonata)
    segnale: DATE_LINE.test(line1) ? line1.charAt(9).trim() : '',
    rowHex: f.subarray(5, 37).toString('hex').replace(/(..)(?!$)/g, '$1 '),
    leds: f.subarray(37, 49).toString('hex').replace(/(..)(?!$)/g, '$1 '),
  };
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

/** Numero dalle impostazioni, con valore di riserva e limiti (Node: un timer oltre ~24,8 giorni scatta subito). */
const entro = (v, riserva, min, max) => {
  const n = Number(v);
  return Math.min(max, Math.max(min, Number.isFinite(n) && n > 0 ? n : riserva));
};

// Testi: stati normali con le iniziali maiuscole, messaggi di allarme solo con la prima maiuscola
const STATI_TESTO = ['Inserito Parziale (A Casa)', 'Inserito Totale (Fuori Casa)', 'Inserito Parziale (Notte)', 'Disinserito', 'Sta suonando'];
const REGISTRO_MAX = 20;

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
    // dopo un allarme il secondo OFF (cancella la memoria / ferma la telefonata) va dato dopo un paio di secondi
    this._enqueue([...this._digits(code), FRAME.OFF, WAIT_LUNGO, FRAME.OFF]);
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
            if (fr === WAIT || fr === WAIT_LUNGO) {
              const end = Date.now() + (fr === WAIT ? WAIT_MS : WAIT_LUNGO_MS);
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
  readAnomalies(code, anchesInserito = false) {
    return new Promise((resolve) => {
      if (!this.connected) {
        resolve({ ok: false, voci: [], motivo: 'centrale non collegata' });
        return;
      }
      const timer = setTimeout(() => resolve({ ok: false, voci: [], motivo: 'lettura interrotta' }), 90000);
      this.queue.push(async () => {
        const r = await this._menuAnomalie(code, anchesInserito);
        clearTimeout(timer);
        resolve(r);
      });
    });
  }

  async _menuAnomalie(code, anchesInserito) {
    this.busy = true;
    try {
      return await this._menuAnomalieInner(code, anchesInserito);
    } finally {
      this.busy = false;
    }
  }

  async _menuAnomalieInner(code, anchesInserito) {
    let p = await this._settle(600);
    if (!p || !p.idle) return { ok: false, voci: [], motivo: 'tastiera non a riposo' };
    // mai in allarme o con tempo di ingresso/uscita (stato null); a impianto inserito solo se
    // l'utente l'ha abilitato (readFaultsWhenArmed: provato il 02/12/2026 in parziale, nessun effetto)
    const ok = p.state === 'disarmed' || (anchesInserito && (p.state === 'armed_home' || p.state === 'armed_away'));
    if (!ok) return { ok: false, voci: [], motivo: 'impianto non disinserito', rimanda: true };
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

  // ------------------------------------------------------------------------
  // Zone che hanno fatto scattare l'allarme (prova del 02/12/2026), solo lettura:
  //   menu 03 GESTIONE ZONE, OFF -> elenco "<RO17> WE2-O1 ->A" + "IR Cucina" (giu' per scorrere, * esce)
  //   menu 04 MEMORIA EVENTI, OFF -> "O18> O2/12 19:48" + "ALLARME   ZR.O17" (dal piu' recente)
  //   si legge fino all'inserimento ("ON:") che precede l'allarme. ZR.nnn = zona Rnnn, ZF.nnn = ZF-nnn.
  // ------------------------------------------------------------------------

  /** Accoda la lettura; risolve con { ok, zone: [nome...], motivo }. */
  readAlarmZones(code, anchesInserito = false) {
    return new Promise((resolve) => {
      if (!this.connected) {
        resolve({ ok: false, zone: [], motivo: 'centrale non collegata' });
        return;
      }
      const timer = setTimeout(() => resolve({ ok: false, zone: [], motivo: 'lettura interrotta' }), 180000);
      this.queue.push(async () => {
        this.busy = true;
        let r;
        try {
          r = await this._menuZoneAllarme(code, anchesInserito);
        } finally {
          this.busy = false;
        }
        clearTimeout(timer);
        resolve(r);
      });
    });
  }

  async _menuZoneAllarme(code, anchesInserito) {
    let p = await this._settle(600);
    if (!p || !p.idle) return { ok: false, zone: [], motivo: 'tastiera non a riposo' };
    const ok = p.state === 'disarmed' || (anchesInserito && (p.state === 'armed_home' || p.state === 'armed_away'));
    if (!ok) return { ok: false, zone: [], motivo: 'impianto non disinserito', rimanda: true };
    const norm = (t) => t.replace(/O/g, '0');
    let entrato = false;
    try {
      entrato = true;
      for (const d of code) await this._exchange(FRAME[d]);
      p = await this._key(FRAME.MENU_PRG, 1500);
      if (!p.line1.startsWith('<O1>')) return { ok: false, zone: [], motivo: `menu non aperto (${p.line1.trim()})` };
      for (let i = 0; i < 2; i++) p = await this._key(FRAME.MENU_GIU);
      if (!p.line1.startsWith('<O3>')) return { ok: false, zone: [], motivo: 'voce 03 non trovata' };
      // 1) elenco zone: codice -> nome
      const nomi = new Map();
      p = await this._key(FRAME.OFF, 1500);
      const prima = p.line1 + p.line2;
      for (let i = 0; i < 250; i++) {
        const m = p.line1.match(/^<\s*(ZF-|R)([\dO]{2,3})>/);
        if (m) nomi.set((m[1] === 'R' ? 'ZR' : 'ZF') + norm(m[2]).padStart(3, '0'), p.line2.trim());
        p = await this._key(FRAME.MENU_GIU, 800);
        if (p.line1 + p.line2 === prima) break;
      }
      p = await this._key(FRAME.MENU_ESC);
      if (p.line1.startsWith('<O3>')) p = await this._key(FRAME.MENU_GIU);
      if (!p.line1.startsWith('<O4>')) return { ok: false, zone: [], motivo: 'voce 04 non trovata' };
      // 2) memoria eventi, dal piu' recente fino all'inserimento
      p = await this._key(FRAME.OFF, 1500);
      const codici = [];
      const visti = new Set();
      for (let i = 0; i < 40; i++) {
        const riga = p.line1 + p.line2;
        if (visti.has(riga)) break;
        visti.add(riga);
        const a = p.line2.match(/ALLARME\s+(Z[FR])\.([\dO]{3})/);
        if (a) {
          const c = a[1] + norm(a[2]);
          if (!codici.includes(c)) codici.push(c);
        }
        if (/^ON:/.test(p.line2.trim()) && codici.length) break;
        p = await this._key(FRAME.MENU_GIU, 800);
      }
      await this._key(FRAME.MENU_ESC);
      // in ordine di tempo: il primo evento in memoria e' il piu' recente
      const zone = codici.reverse().map((c) => nomi.get(c) || c);
      return { ok: true, zone };
    } finally {
      if (entrato) await this._esciMenu();
    }
  }

  /**
   * Dopo un allarme, a impianto disinserito: codice + OFF, due secondi, OFF (come sulla tastiera)
   * finche' la memoria (spie in lampeggio lento) e la telefonata (T sul display) non spariscono.
   * Con la T la centrale chiede "STOP CHIAMATA ?" e il secondo OFF conferma. Al massimo 3 tentativi.
   */
  resetAlarm(code) {
    return new Promise((resolve) => {
      if (!this.connected) {
        resolve({ ok: false, motivo: 'centrale non collegata' });
        return;
      }
      const timer = setTimeout(() => resolve({ ok: false, motivo: 'reset interrotto' }), 60000);
      this.queue.push(async () => {
        this.busy = true;
        let r;
        try {
          r = await this._resetAlarm(code);
        } finally {
          this.busy = false;
        }
        clearTimeout(timer);
        resolve(r);
      });
    });
  }

  async _resetAlarm(code) {
    for (let tentativo = 1; tentativo <= 3; tentativo++) {
      let p = await this._settle(1500);
      for (let i = 0; i < 4 && p && !p.idle; i++) p = await this._settle(1000);
      if (!p || !p.idle) return { ok: false, motivo: 'tastiera non a riposo' };
      if (p.state !== 'disarmed') return { ok: false, motivo: 'impianto non disinserito' };
      if (!memoriaDa(p) && p.segnale !== 'T') return { ok: true, tentativi: tentativo - 1 };
      for (const d of code) await this._exchange(FRAME[d]);
      await this._key(FRAME.OFF, WAIT_LUNGO_MS);
      await this._key(FRAME.OFF, 2500);
    }
    const p = await this._settle(1500);
    const ok = !!(p && p.idle && !memoriaDa(p) && p.segnale !== 'T');
    return ok ? { ok, tentativi: 3 } : { ok, motivo: 'memoria o telefonata ancora attive dopo 3 tentativi' };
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
    const prendi = (uuid, nome) => {
      let a = this.cached.find((x) => x.UUID === uuid);
      if (!a) {
        a = new this.api.platformAccessory(nome, uuid);
        this.api.registerPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, [a]);
      }
      return a;
    };
    const uuid = this.api.hap.uuid.generate(`securlan:${host}`);
    const acc = prendi(uuid, this.config.name || 'Allarme');
    // pulsante "Controllo anomalie" in un accessorio a parte: nella scheda dell'antifurto
    // Casa mostrerebbe l'interruttore accanto al selettore, senza nome
    const uuidTasto = this.api.hap.uuid.generate(`securlan:${host}:controlla`);
    const tasto = this.config.faultButton !== false ? prendi(uuidTasto, this.config.nameFaultButton || 'Controllo anomalie') : null;
    const uuidReset = this.api.hap.uuid.generate(`securlan:${host}:reset`);
    const reset = this.config.resetButton !== false ? prendi(uuidReset, this.config.nameResetButton || 'Reset allarme') : null;
    const tenere = [uuid, tasto && uuidTasto, reset && uuidReset].filter(Boolean);
    const stale = this.cached.filter((a) => !tenere.includes(a.UUID));
    if (stale.length) this.api.unregisterPlatformAccessories(PLUGIN_NAME, PLATFORM_NAME, stale);
    this.alarm = new AlarmAccessory(this, acc, host, tasto, reset);
  }
}

class AlarmAccessory {
  constructor(platform, accessory, host, accTasto, accReset) {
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
    this.commandTimeoutMs = entro(config.commandTimeoutSeconds, 90, 10, 600) * 1000;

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
    this.faultRecheckMs = entro(config.faultRecheckHours, 6, 1, 168) * 3600 * 1000;
    this.faultTimer = null;
    this.faultRetries = 0;
    this.faultDeferred = false;     // lettura rimandata perche' l'impianto era inserito
    this.readFaultsWhenArmed = config.readFaultsWhenArmed === true;
    this.faultManual = false;       // lettura chiesta con il pulsante

    // allarme: sirene, telefonata, memoria e partizioni ("zone") in allarme
    this.suona = false;
    this.telefonata = false;
    this.memoria = false;
    this.zoneAllarme = new Set();   // indici 0-7 delle partizioni con la A sul display
    this.nomiZone = [];
    for (let i = 1; i <= 8; i++) this.nomiZone.push(String(config[`nameZona${i}`] || `Zona ${i}`));
    this.registro = this._caricaRegistro();
    this.readAlarmZones = config.readAlarmZones !== false;
    this.zonePending = false;       // dopo un allarme: leggere dalla memoria eventi le zone scattate
    this.zoneSensori = [];          // nomi delle zone lette dalla memoria eventi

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

    // allarme: aperto = sta suonando / telefonata in corso / memoria di allarme / partizione in allarme
    this.svcSuona = this._contatto(accessory, 'suona', config.nameSuona || 'Sta suonando');
    this.svcTelefonata = this._contatto(accessory, 'telefonata', config.nameTelefonata || 'Telefonata in corso');
    this.svcMemoria = this._contatto(accessory, 'memoria', config.nameMemoria || 'Allarme avvenuto');
    this.svcZone = this.nomiZone.map((n, i) => this._contatto(accessory, `zona${i + 1}`, n));
    this.svcSuona.getCharacteristic(Characteristic.ContactSensorState).onGet(() => this._value(this.suona ? 1 : 0));
    this.svcTelefonata.getCharacteristic(Characteristic.ContactSensorState).onGet(() => this._value(this.telefonata ? 1 : 0));
    this.svcMemoria.getCharacteristic(Characteristic.ContactSensorState).onGet(() => this._value(this.memoria ? 1 : 0));
    this.svcZone.forEach((sv, i) => sv.getCharacteristic(Characteristic.ContactSensorState)
      .onGet(() => this._value(this.zoneAllarme.has(i) ? 1 : 0)));

    // "Anomalie trovate": aperto se l'ultimo controllo dal menu ha trovato anomalie (zone o sistema)
    this.anomalieTrovate = null;
    this.svcTrovate = this._contatto(accessory, 'trovate', config.nameAnomalieTrovate || 'Anomalie trovate');
    this.svcTrovate.getCharacteristic(Characteristic.ContactSensorState).onGet(() => (this.anomalieTrovate ? 1 : 0));

    // pulsante "Controllo anomalie" (interruttore che torna spento da solo)
    const vecchio = accessory.getServiceById(Service.Switch, 'leggi');   // 1.2.0 di prova: era dentro l'allarme
    if (vecchio) accessory.removeService(vecchio);
    if (accTasto) {
      const nome = config.nameFaultButton || 'Controllo anomalie';
      accTasto.getService(Service.AccessoryInformation)
        .setCharacteristic(Characteristic.Manufacturer, 'Evoforce')
        .setCharacteristic(Characteristic.Model, 'SecurLAN')
        .setCharacteristic(Characteristic.SerialNumber, `${host}-controlla`);
      const tasto = accTasto.getServiceById(Service.Switch, 'leggi') || accTasto.addService(Service.Switch, nome, 'leggi');
      tasto.setCharacteristic(Characteristic.Name, nome);
      if (Characteristic.ConfiguredName) {
        if (!tasto.testCharacteristic(Characteristic.ConfiguredName)) tasto.addOptionalCharacteristic(Characteristic.ConfiguredName);
        tasto.setCharacteristic(Characteristic.ConfiguredName, nome);
      }
      tasto.getCharacteristic(Characteristic.On)
        .onGet(() => false)
        .onSet((v) => {
          if (!v) return;
          setTimeout(() => tasto.updateCharacteristic(Characteristic.On, false), 1000);
          this._leggiOra();
        });
    }

    // pulsante "Reset allarme": cancella memoria e telefonata come codice + OFF + OFF sulla tastiera
    if (accReset) {
      const nome = config.nameResetButton || 'Reset allarme';
      accReset.getService(Service.AccessoryInformation)
        .setCharacteristic(Characteristic.Manufacturer, 'Evoforce')
        .setCharacteristic(Characteristic.Model, 'SecurLAN')
        .setCharacteristic(Characteristic.SerialNumber, `${host}-reset`);
      const sw = accReset.getServiceById(Service.Switch, 'reset') || accReset.addService(Service.Switch, nome, 'reset');
      sw.setCharacteristic(Characteristic.Name, nome);
      if (Characteristic.ConfiguredName) {
        if (!sw.testCharacteristic(Characteristic.ConfiguredName)) sw.addOptionalCharacteristic(Characteristic.ConfiguredName);
        sw.setCharacteristic(Characteristic.ConfiguredName, nome);
      }
      sw.getCharacteristic(Characteristic.On)
        .onGet(() => false)
        .onSet((v) => {
          if (!v) return;
          setTimeout(() => sw.updateCharacteristic(Characteristic.On, false), 1000);
          this._resetOra('pulsante');
        });
    }

    this.panel = new Panel({
      host,
      port: Number(config.port) || 2101,
      pollMs: entro(config.pollSeconds, 0.3, 0.1, 10) * 1000,
    });
    this.panel.on('update', (p) => this._onUpdate(p));
    this.panel.on('connection', (ok, why) => {
      this.svc.updateCharacteristic(Characteristic.StatusFault, this._fault());
      for (const sv of [this.svcAnomalia, this.svcRete, this.svcSuona, this.svcTelefonata, this.svcMemoria, this.svcTrovate, ...this.svcZone]) {
        sv.updateCharacteristic(Characteristic.StatusFault, ok ? 0 : 1);
      }
      // il modulo TCP chiude la connessione circa ogni ora e si ricollega in ~20 s (visto il 03/12/2026):
      // le cadute brevi non vanno nel registro, solo quelle che durano piu' di un minuto
      if (ok) {
        if (this.cadutaTimer) {
          clearTimeout(this.cadutaTimer);
          this.cadutaTimer = null;
          this.log.debug(`Centrale ricollegata dopo una breve caduta (${host})`);
        } else {
          this._evento(`Centrale Collegata (${host})`);
        }
      } else if (why === 'plugin fermato') {
        if (this.cadutaTimer) clearTimeout(this.cadutaTimer);
        this._evento('Plugin Fermato');   // arresto o riavvio di Homebridge
      } else if (!this.cadutaTimer && this.registro.length && this.registro[0].testo.startsWith('Centrale Non Raggiungibile')) {
        // gia' segnalata: nulla
      } else if (!this.cadutaTimer) {
        this.log.debug(`Centrale non raggiungibile (${why || 'motivo sconosciuto'}): attendo la riconnessione`);
        this.cadutaTimer = setTimeout(() => {
          this.cadutaTimer = null;
          if (!this.panel.connected) this._evento(`Centrale Non Raggiungibile (${why || 'motivo sconosciuto'})`, 'warn');
        }, 60000);
        if (this.cadutaTimer.unref) this.cadutaTimer.unref();
      }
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
      statoTesto: this.current === null ? null : STATI_TESTO[this.current],
      evento: this.suona ? 'Sta suonando' : this.telefonata ? 'Telefonata in corso' : null,
      memoria: this.memoria,
      zoneAllarme: [...this.zoneAllarme].sort().map((i) => this.nomiZone[i]),
      zoneSensori: this.zoneSensori,
      rete: this.reteOk,
      anomalia: this.anomalia,
      guasti: this.guasti,
      guastiLetti: this.guastiLetti || null,
      anomalieTrovate: this.anomalieTrovate,
      registro: this.registro,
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

  /** Ultime attivita' (per la pagina di stato): riprese dal file di stato dopo un riavvio. */
  _caricaRegistro() {
    try {
      const d = JSON.parse(fs.readFileSync(this.statusFile, 'utf8'));
      if (Array.isArray(d.registro)) return d.registro.filter((r) => r && r.ora && r.testo).slice(0, REGISTRO_MAX);
    } catch (e) { /* nessun file o file non valido: registro vuoto */ }
    return [];
  }

  /** Aggiunge un'attivita' al registro (la piu' recente per prima) e la scrive nel log. */
  _evento(testo, livello = 'info') {
    if (this.registro.length && this.registro[0].testo === testo) return;   // niente doppioni di fila
    this.registro.unshift({ ora: new Date().toISOString(), testo });
    this.registro.length = Math.min(this.registro.length, REGISTRO_MAX);
    this.log[livello](testo);
    this._saveStatus();
  }

  /** Dopo un allarme, a impianto disinserito: nomi delle zone scattate dalla memoria eventi. */
  _scheduleZoneRead(ms) {
    if (this.zoneTimer) clearTimeout(this.zoneTimer);
    this.zoneTimer = setTimeout(() => {
      this.zoneTimer = null;
      this._readZones().catch((e) => {
        this.log.error(`Lettura zone dell'allarme: ${e && e.message}`);
        this._scheduleZoneRead(10 * 60000);
      });
    }, ms);
  }

  async _readZones() {
    if (!this.zonePending || !this.panel.connected) return;
    if (this.cmdTimer || this.panel.queue.length || this.suona) {
      this._scheduleZoneRead(60000);
      return;
    }
    if (this.current !== 3) return;   // riparte al prossimo disinserimento
    const code = this._readCode();
    if (!code) return;
    const r = await this.panel.readAlarmZones(code, false);
    if (!r.ok) {
      if (this.current === 3) this._scheduleZoneRead(r.rimanda ? 2 * 60000 : 10 * 60000);
      this.log.info(`Lettura zone dell'allarme non riuscita (${r.motivo})`);
      return;
    }
    this.zonePending = false;
    this.zoneSensori = r.zone;
    this._evento(r.zone.length ? `Allarme da: ${r.zone.join(', ')}` : 'Allarme da: zona non trovata in memoria eventi', 'warn');
  }

  /** Cancella memoria di allarme e telefonata (pulsante o dopo un disinserimento da Casa). */
  async _resetOra(perche) {
    if (this.resetInCorso) return;
    if (!this.panel.connected) {
      if (perche === 'pulsante') this.log.warn('Reset allarme: centrale non collegata');
      return;
    }
    if (perche === 'pulsante' && !this.memoria && !this.telefonata) {
      this._evento('Reset Allarme: Niente da Cancellare');
      return;
    }
    if (perche === 'pulsante' && this.current !== 3) {
      this._evento('Reset Allarme non eseguito: impianto non disinserito', 'warn');
      return;
    }
    const code = this._readCode();
    if (!code) return;
    this.resetInCorso = true;
    try {
      const r = await this.panel.resetAlarm(code);
      if (r.ok) {
        if (r.tentativi) this._evento('Reset Allarme Eseguito');
      } else {
        this._evento(`Reset Allarme non riuscito (${r.motivo})`, 'warn');
      }
    } catch (e) {
      this.log.error(`Reset allarme: ${e && e.message}`);
    } finally {
      this.resetInCorso = false;
    }
  }

  /** Pulsante "Controllo anomalie": lettura subito, anche con la spia spenta. */
  _leggiOra() {
    this.faultManual = true;
    this._scheduleFaultRead(500, true);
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
        this._evento(reteOk ? 'Rete 220 V Presente' : 'Rete 220 V Assente (Centrale a Batteria)', reteOk ? 'info' : 'warn');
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
        this._evento(p.ledAnomalia === 0xd0 ? 'Manomissione (Spia Anomalia Lampeggiante)' : 'Spia Anomalia Accesa', 'warn');
        this._scheduleFaultRead(prima === null ? 15000 : 5000);
      } else {
        if (prima !== null) {
          this._evento('Anomalie Rientrate');
          this._scheduleFaultRead(15000);   // aggiorna subito "Anomalie trovate" (le zone isolate restano)
        } else {
          this._scheduleFaultRead(60000);   // avvio di Homebridge: primo controllo, poi ogni faultRecheckHours
        }
      }
      this._saveStatus();
    }
  }

  _scheduleFaultRead(ms, forzata = false) {
    if (!this.readFaults && !forzata) return;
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
    const manuale = this.faultManual;
    this.faultManual = false;
    if (!this.panel.connected) {
      this._scheduleFaultRead(10 * 60000, manuale);
      return;
    }
    // non durante un comando da Casa
    if (this.cmdTimer || this.panel.queue.length) {
      this.faultManual = manuale;
      this._scheduleFaultRead(60000, manuale);
      return;
    }
    // il codice + # si digita solo a impianto disinserito: se e' inserito la lettura
    // riparte al disinserimento (vedi _onUpdate); il sensore Anomalia funziona comunque
    const inserito = this.current === 0 || this.current === 1 || this.current === 2;
    if (this.current !== 3 && !(inserito && this.readFaultsWhenArmed)) {
      if (!this.faultDeferred) this.log.info('Lettura anomalie rimandata al disinserimento (impianto inserito)');
      this.faultDeferred = true;
      return;
    }
    const code = this._readCode();
    if (!code) return;
    const r = await this.panel.readAnomalies(code, this.readFaultsWhenArmed);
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
      const prima = this.guastiTesto;
      this.guastiTesto = r.voci.join(' | ');
      if (this.anomalieTrovate !== (r.voci.length > 0)) {
        this.anomalieTrovate = r.voci.length > 0;
        this.svcTrovate.updateCharacteristic(this.C.ContactSensorState, this.anomalieTrovate ? 1 : 0);
      }
      this._saveStatus();
      // nel registro solo se e' cambiato qualcosa o se la lettura e' stata chiesta col pulsante
      const testo = `Anomalie: ${r.voci.length ? this.guastiTesto : 'Nessuna nei Menu 01/02'}`;
      if (manuale || prima !== this.guastiTesto) this._evento(testo, r.voci.length ? 'warn' : 'info');
      else this.log.debug(`Controllo periodico, invariato: ${testo}`);
      this._scheduleFaultRead(this.faultRecheckMs);   // controllo periodico, anche a spia spenta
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
    this._onAllarme(p);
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

    this.log.debug(`Display: ${line} | LED ${p.leds}`);
    if (cur !== 4) this._evento(STATI_TESTO[cur]);   // "Sta suonando" lo registra _onAllarme con le zone
    this.current = cur;
    this.svc.updateCharacteristic(this.C.SecuritySystemCurrentState, cur);
    if (cur !== 4) this._setTargetFromCurrent();
    if (cur === 3 && this.faultDeferred) {
      this.faultDeferred = false;
      this._scheduleFaultRead(15000);
    }
    if (cur === 3 && this.zonePending) this._scheduleZoneRead(20000);
    this._saveStatus();
  }

  /**
   * Sirene, telefonata, memoria di allarme e partizioni in allarme (prova del 02/12/2026):
   *   allarme in corso  -> riga 1 "ALLARME ZONE", riga 2 con A sulle partizioni in allarme
   *   dopo codice + OFF -> disinserito, spie delle partizioni in lampeggio lento (memoria)
   *   riga 1 a riposo   -> "O2/12/26 T 19:49": T = telefonata in corso (ipotesi), S = sirene (ipotesi)
   *   codice + OFF + OFF (anche il disinserimento da Casa) cancella la memoria
   */
  _onAllarme(p) {
    const C = this.C.ContactSensorState;
    if (p.state === 'triggered') {
      const nuove = [];
      for (let i = 0; i < 8; i++) {
        if (p.line2.charAt(i * 2) === 'A' && !this.zoneAllarme.has(i)) {
          this.zoneAllarme.add(i);
          nuove.push(i);
          this.svcZone[i].updateCharacteristic(C, 1);
        }
      }
      const iniziato = !this.suona;
      if (iniziato) {
        this.suona = true;
        this.svcSuona.updateCharacteristic(C, 1);
        this.zonePending = this.readAlarmZones;
        this.zoneSensori = [];
      }
      if (!this.memoria) {
        this.memoria = true;
        this.svcMemoria.updateCharacteristic(C, 1);
      }
      if (iniziato || nuove.length) {
        const zone = [...this.zoneAllarme].sort().map((i) => this.nomiZone[i]);
        this._evento(`Sta suonando${zone.length ? ': ' + zone.join(', ') : ''}`, 'warn');
      }
      return;
    }
    if (p.state !== null && this.suona) {
      this.suona = false;
      this.svcSuona.updateCharacteristic(C, 0);
      this._evento('Sirene ferme', 'warn');
    }
    if (!p.idle) return;
    const tel = p.segnale === 'T';
    if (tel !== this.telefonata) {
      this.telefonata = tel;
      this.svcTelefonata.updateCharacteristic(C, tel ? 1 : 0);
      this._evento(tel ? 'Telefonata in corso' : 'Telefonata terminata', tel ? 'warn' : 'info');
    }
    // memoria: a impianto disinserito, spie delle partizioni in lampeggio lento (LED_MEMORIA)
    if (p.state === 'disarmed') {
      const mem = memoriaDa(p);
      if (mem !== this.memoria) {
        this.memoria = mem;
        this.svcMemoria.updateCharacteristic(C, mem ? 1 : 0);
        if (mem) {
          this._evento('Allarme avvenuto (memoria sulla tastiera)', 'warn');
        } else {
          for (const i of this.zoneAllarme) this.svcZone[i].updateCharacteristic(C, 0);
          this.zoneAllarme.clear();
          this._evento('Memoria allarme cancellata');
        }
      }
    }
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
      if (cur === 3 && !armPending) {
        // gia' disinserito: se resta la memoria o la telefonata, "Disinserito" in Casa le cancella
        if (this.memoria || this.telefonata) this._resetOra('casa');
        return;
      }
      const code = this._readCode();
      if (!code) throw this._fail();
      this._evento('Comando da Casa: Disinserimento');
      this.panel.clearQueue();
      this.panel.disarm(code);
      // dopo un allarme: controllo memoria e telefonata e, se servono, altri codice + OFF + OFF
      if (cur === 4 || this.suona || this.memoria || this.telefonata) setTimeout(() => this._resetOra('casa'), 3000);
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
      this._evento(`Comando da Casa: ${partial ? 'Inserimento Parziale' : 'Inserimento Totale'}`);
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
