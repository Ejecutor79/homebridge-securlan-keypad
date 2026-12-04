'use strict';
// Finta centrale con spie e menu anomalie, per provare la parte "guasti" del plugin.
// Uso: node test/menu_anomalie.js  (circa 60 s)
const net = require('net'); const fs = require('fs'); const os = require('os'); const path = require('path');
const plugin = require('../index.js');
const { FRAME, CHARS } = plugin;
const INV = new Map([...CHARS].map(([b, c]) => [c, b]));
const enc = (t) => [...t.padEnd(16).slice(0, 16)].map((c) => (c === '0' ? 0x12 : INV.get(c) ?? 0x23));
const KEY = new Map(Object.entries(FRAME).map(([k, v]) => [v.toString('hex'), k]));
let rete = 0x51, anomalia = 0x47, screen = 'idle', idx = 0, typed = [];
const ZONE = [['<SUPERVISIONE>→I', 'Balcone Cucina'], ['<SUPERVISIONE>→A', 'Guasto Balc Cuci']];
function lines() {
  switch (screen) {
    case 'idle': return ['30/11/26   19:20', '- - - - - - - - '];
    case 'm1': return ['<01>', 'ANOMALIE ZONE'];
    case 'm2': return ['<02>', 'ANOMALIE SISTEMA'];
    case 'z': return ZONE[idx];
    case 's': return ['   <ANOMALIE>', '- NON  TROVATE -'];
    case 'esci': return ['<PROGRAMMAZIONE>', 'ESCI DAL MENU ? '];
  }
}
function reply() {
  const [a, b] = lines();
  const f = Buffer.from([0x01, 0x84, 0x57, 0x47, 0x47, ...enc(a), ...enc(b), 0x47, 0x47, 0x47, rete, anomalia, 0x47, 0x47, 0x47, 0x47, 0x47, 0x47, 0x2e, 0x02]);
  // escape dei byte 01/02/03 interni
  const out = [f[0]];
  for (let i = 1; i < f.length - 1; i++) { if (f[i] <= 3) out.push(0x03, f[i] ^ 0x80); else out.push(f[i]); }
  out.push(0x02); return Buffer.from(out);
}
function key(k) {
  if (k === 'IDLE') return;
  typed.push(k);
  if (screen === 'idle' && k === 'MENU_PRG' && typed.slice(-5, -1).join('') === '1234') screen = 'm1';
  else if (screen === 'm1' && k === 'MENU_GIU') screen = 'm2';
  else if (screen === 'm2' && k === 'MENU_SU') screen = 'm1';
  else if (screen === 'm1' && k === 'OFF') { screen = 'z'; idx = 0; }
  else if (screen === 'z' && k === 'MENU_GIU') idx = (idx + 1) % ZONE.length;
  else if (screen === 'z' && k === 'MENU_ESC') screen = 'm1';
  else if (screen === 'm2' && k === 'OFF') screen = 's';
  else if (screen === 's' && k === 'MENU_ESC') screen = 'm2';
  else if ((screen === 'm1' || screen === 'm2') && k === 'MENU_ESC') screen = 'esci';
  else if (screen === 'esci' && k === 'OFF') screen = 'idle';
  else if (screen === 'esci' && k === 'MENU_ESC') screen = 'm1';
}
const srv = net.createServer((s) => {
  let buf = Buffer.alloc(0);
  s.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 12) { const fr = buf.subarray(0, 12); buf = buf.subarray(12); key(KEY.get(fr.toString('hex')) || '??'); s.write(reply()); }
  });
});
// finto Homebridge
const upd = [];
const mk = () => { const c = {}; c.onGet = (f) => { c.get = f; return c; }; c.onSet = (f) => { c.set = f; return c; }; return c; };
class Svc { constructor(n) { this.n = n; this.ch = {}; } getCharacteristic(k) { return (this.ch[k] ||= mk()); } setCharacteristic() { return this; } testCharacteristic() { return false; } addOptionalCharacteristic() {} updateCharacteristic(k, v) { upd.push(`${this.n}.${k}=${v}`); } }
const svcs = {};
const acc = { UUID: 'x', displayName: 'Allarme', getService: (S) => (S === 'Info' ? (svcs.info ||= new Svc('info')) : null), getServiceById: () => null, removeService() {}, addService: (S, name, sub) => (svcs[sub || 'sec'] = new Svc(sub || 'sec')) };
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'hb-')); fs.writeFileSync(path.join(tmp, 'securlan-codice'), '1234\n', { mode: 0o600 });
class HapStatusError extends Error {}
const logs = []; const log = { info: (m) => logs.push('I ' + m), warn: (m) => logs.push('W ' + m), error: (m) => logs.push('E ' + m), debug() {} };
let P; const h = {};
const api = { registerPlatform: (a, b, X) => { P = X; }, on: (e, f) => { h[e] = f; },
  hap: { uuid: { generate: () => 'x' }, Service: { AccessoryInformation: 'Info', SecuritySystem: 'Sec', ContactSensor: 'CS', Switch: 'SW' },
    Characteristic: { Manufacturer: 1, Model: 2, SerialNumber: 3, SecuritySystemCurrentState: 'Cur', SecuritySystemTargetState: 'Tgt', StatusFault: 'Fault', ContactSensorState: 'Contact', Name: 'Name', ConfiguredName: 'CName', On: 'On' },
    HapStatusError, HAPStatus: { SERVICE_COMMUNICATION_FAILURE: -70402 } },
  user: { storagePath: () => tmp }, platformAccessory: function () { return acc; }, registerPlatformAccessories() {}, unregisterPlatformAccessories() {} };
plugin(api);
const wait = (ms) => new Promise((r) => setTimeout(r, ms));
srv.listen(0, '127.0.0.1', async () => {
  const p = new P(log, { host: '127.0.0.1', port: srv.address().port, pollSeconds: 0.1 }, api); h.didFinishLaunching();
  await wait(800);
  console.log('iniziale: rete', svcs.rete.ch.Contact.get(), 'anomalia', svcs.anomalia.ch.Contact.get(), 'fault', svcs.sec.ch.Fault.get());
  rete = 0x7b; await wait(500); console.log('senza 220V: rete', svcs.rete.ch.Contact.get());
  rete = 0x51; anomalia = 0x51; await wait(500);
  console.log('anomalia: sensore', svcs.anomalia.ch.Contact.get(), 'fault', svcs.sec.ch.Fault.get());
  await wait(30000);   // lettura automatica dopo 15 s
  console.log('schermo finale:', screen, '| tasti:', typed.filter((t) => t !== 'IDLE').join(','));
  anomalia = 0x47; await wait(500); console.log('anomalia rientrata: sensore', svcs.anomalia.ch.Contact.get(), 'fault', svcs.sec.ch.Fault.get());
  const prima = typed.filter((t) => t === 'MENU_PRG').length;
  await wait(35000);   // a spia spenta il plugin rilegge dopo 15 s: le zone isolate restano, "Anomalie trovate" resta aperto
  console.log('riletto a spia spenta:', typed.filter((t) => t === 'MENU_PRG').length > prima, '| anomalie trovate', svcs.trovate.ch.Contact.get(), '| schermo', screen);
  p.alarm.panel.stop(); console.log('--- registro'); console.log(logs.join('\n')); console.log('codice nel registro?', logs.some((l) => l.includes('1234'))); process.exit(0);
});
