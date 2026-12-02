'use strict';
// Prova del plugin contro una finta centrale (frame reale di una SecurLAN, 30/11/2026).
// Uso: node test/simulazione.js  - codice di prova 1234 in una cartella temporanea
const net = require('net');
const fs = require('fs');
const os = require('os');
const path = require('path');
const plugin = require('../index.js');
const { FRAME } = plugin;

const REAL = Buffer.from(('01 84 57 47 47 af 12 17 b3 b3 17 99 5c 23 23 23 b3 ce 13 12 af d9 23 d9 23 d9 23 d9 23 d9 23 d9 23 d9 23 d9 23 47 47 47 51 51 47 47 47 47 87 47 2e 02').replace(/ /g, ''), 'hex');
const KEYNAME = new Map(Object.entries(FRAME).map(([k, v]) => [v.toString('hex'), k]));

let state = 'disarmed';
const typed = [];
// riga 1 / riga 2 come byte del display (0x55 = carattere non mappato)
const L1_USCITA = [0x55, 0x34, 0x55, 0x7e, 0xf5, 0x55, 0x23, 0x23, 0x55, 0x12, 0xc8, 0x43, 0x23, 0x23, 0x23, 0x23];
const L1_ALLARME = [0x55, 0x55, 0x55, 0x55, 0xb4, 0x60, 0x43, 0x23, 0x55, 0x12, 0xc8, 0x43, 0x23, 0x23, 0x23, 0x23];
let exitPhase = 0;
function reply() {
  const f = Buffer.from(REAL);
  if (state === 'home' && exitPhase > 0) {          // prime risposte: tempo di uscita
    exitPhase--;
    L1_USCITA.forEach((b, i) => { f[5 + i] = b; }); f[43] = 0xd0;
  } else if (state === 'home') { f[21] = 0xb3; f[25] = 0xb3; f[42] = 0x51; f[43] = 0x51; }
  if (state === 'away') { for (let i = 21; i < 37; i += 2) f[i] = 0xf5; }
  if (state === 'alarm') { L1_ALLARME.forEach((b, i) => { f[5 + i] = b; }); f[43] = 0xd0; }
  return f;
}
const conns = [];
const srv = net.createServer((s) => {
  conns.push(s);
  let buf = Buffer.alloc(0);
  s.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 12) {
      const fr = buf.subarray(0, 12); buf = buf.subarray(12);
      const k = KEYNAME.get(fr.toString('hex')) || '??';
      if (k !== 'IDLE') typed.push(k);
      if (k === 'OFF' && typed.slice(-6).join(',') === '1,2,3,4,P1,OFF' && state === 'disarmed') { state = 'home'; exitPhase = 3; }
      if (k === 'OFF' && typed.slice(-6).join(',') === '1,2,3,4,TOTAL,OFF' && state === 'disarmed') state = 'away';
      if (k === 'OFF' && typed.slice(-6).join(',') === '1,2,3,4,OFF,OFF') state = 'disarmed';
      s.write(reply());
    }
  });
});

// finto Homebridge
const updates = [];
function mkChar(name) {
  const c = { name, get: null, set: null };
  c.onGet = (f) => { c.get = f; return c; };
  c.onSet = (f) => { c.set = f; return c; };
  return c;
}
class Svc {
  constructor() { this.chars = {}; }
  getCharacteristic(n) { return (this.chars[n] ||= mkChar(n)); }
  setCharacteristic() { return this; } testCharacteristic() { return false; } addOptionalCharacteristic() {}
  updateCharacteristic(n, v) { updates.push(`${n}=${v}`); }
}
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-'));
fs.writeFileSync(path.join(tmp, 'securlan-codice'), '1234\n', { mode: 0o600 });
class HapStatusError extends Error { constructor(s) { super('HAP ' + s); } }
const handlers = {};
const svc = new Svc();
const info = new Svc();
const acc = { UUID: 'x', displayName: 'Allarme', getService: (S) => (S === 'Info' ? info : null), getServiceById: () => null, removeService() {}, addService: (S, n, sub) => (sub ? new Svc() : svc) };
const logs = [];
const log = { info: (m) => logs.push('I ' + m), warn: (m) => logs.push('W ' + m), error: (m) => logs.push('E ' + m), debug: () => {} };
let Platform;
const api = {
  registerPlatform: (a, b, P) => { Platform = P; },
  on: (ev, f) => { handlers[ev] = f; },
  hap: {
    uuid: { generate: () => 'x' },
    Service: { AccessoryInformation: 'Info', SecuritySystem: 'Sec', ContactSensor: 'CS', Switch: 'SW' },
    Characteristic: { Manufacturer: 'M', Model: 'Mo', SerialNumber: 'S', SecuritySystemCurrentState: 'Cur', SecuritySystemTargetState: 'Tgt', StatusFault: 'Fault', ContactSensorState: 'Contact', Name: 'Name', ConfiguredName: 'CName', On: 'On' },
    HapStatusError, HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 },
  },
  user: { storagePath: () => tmp },
  platformAccessory: function () { return acc; },
  registerPlatformAccessories: () => {}, unregisterPlatformAccessories: () => {},
};
plugin(api);

const wait = (ms) => new Promise((r) => setTimeout(r, ms));
srv.listen(0, '127.0.0.1', async () => {
  const port = srv.address().port;
  const p = new Platform(log, { platform: 'SecurLan', host: '127.0.0.1', port, pollSeconds: 0.1 }, api);
  handlers.didFinishLaunching();
  const cur = () => svc.chars.Cur.get();
  const set = (v) => svc.chars.Tgt.set(v);
  await wait(800);
  console.log('stato iniziale:', cur());
  set(2); await wait(150); set(0); set(1); await wait(2500); console.log('dopo Notte (+ doppio tocco):', cur(), 'tasti', typed.join(','));
  set(0); await wait(200); console.log('A casa (solo etichetta):', cur());
  set(1); await wait(800); console.log('A casa->Fuori (rifiutato):', cur(), 'target', svc.chars.Tgt.get());
  set(3); await wait(2500); console.log('dopo disinserimento:', cur(), 'tasti', typed.join(','));
  set(1); await wait(2500); console.log('dopo Fuori casa:', cur(), 'tasti', typed.join(','));
  state = 'alarm'; await wait(500); console.log('allarme:', cur());
  set(3); await wait(2000); console.log('disinserito da allarme:', cur());
  // la centrale chiude la connessione e non accetta piu' collegamenti
  srv.close();
  for (const s of conns) s.destroy();
  await wait(1500);
  console.log('caduta lato centrale -> connected =', p.alarm.panel.connected);
  p.alarm.panel.stop();
  // centrale giu'
  await wait(300);
  try { cur(); console.log('ERRORE: doveva fallire'); } catch (e) { console.log('centrale ferma ->', e.message); }
  try { set(1); console.log('ERRORE: comando accettato'); } catch (e) { console.log('comando a centrale ferma ->', e.message); }
  console.log('--- registro'); console.log(logs.join('\n'));
  console.log('codice nel registro?', logs.some((l) => l.includes('1234')));
  process.exit(0);
});
