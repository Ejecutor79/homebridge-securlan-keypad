'use strict';
// Allarme vero rigiocato su una finta centrale (sequenza registrata il 02/12/2026):
// totale -> ALLARME partizione 2 -> partizioni 1 e 2 -> codice + OFF (disinserito, memoria,
// S sul display) -> telefonata (T) -> fine telefonata -> memoria cancellata.
// Poi un secondo allarme disinserito da Casa (codice, OFF, OFF).
// Dopo il disinserimento il plugin legge le zone scattate dai menu 03 e 04 (finti).
// Uso: node test/allarme.js  (circa 60 s)
const net = require('net'); const fs = require('fs'); const os = require('os'); const path = require('path');
const plugin = require('../index.js');
const { FRAME, CHARS } = plugin;
const INV = new Map([...CHARS].map(([b, c]) => [c, b]));
const enc = (t) => [...t.padEnd(16).slice(0, 16)].map((c) => (c === '0' ? 0x12 : INV.get(c) ?? 0x23));
const KEY = new Map(Object.entries(FRAME).map(([k, v]) => [v.toString('hex'), k]));

// fase -> [riga 1, riga 2, f42, f43]
const FASI = {
  totale:    ['02/12/26   19:48', 'T T T - - - - - ', 0xc1, 0x51],
  allarme1:  ['  ALLARME ZONE  ', 'T A T - - - - - ', 0xa7, 0x51],
  allarme2:  ['  ALLARME ZONE  ', 'A A T - - - - - ', 0x04, 0x51],
  tacitato:  ['02/12/26 S 19:48', '- - - - - - - - ', 0x9a, 0x47],
  telefono:  ['02/12/26 T 19:49', '- - - - - - - - ', 0x9a, 0x47],
  memoria:   ['02/12/26   19:49', '- - - - - - - - ', 0x9a, 0x47],
  pulito:    ['02/12/26   19:50', '- - - - - - - - ', 0x47, 0x47],
};
let fase = 'totale';
const typed = [];
// menu utente finto: voci, elenco zone (03) e memoria eventi (04)
const ZONE = [['<ZF-001>      →A', 'Porta Ingresso'], ['<R007> WE1-07 →A', 'Fin Cucina Dx'], ['<R017> WE2-01 →A', 'IR Cucina']];
const EVENTI = [['O01> 02/12 19:49', 'COMANDO   CU.001'], ['O02> 02/12 19:48', 'OFF:   123----- '], ['O03> 02/12 19:48', 'ALLARME   ZR.007'],
  ['O04> 02/12 19:48', 'ALLARME   ZR.017'], ['O05> 02/12 19:47', 'ON:    123----- '], ['O06> 02/12 19:34', 'OFF:   1-3----- ']];
let menu = null, voce = 1, idx = 0, stopChiamata = false, ultimoOff = 0;
function schermoMenu() {
  if (menu === 'voci') return [`<${String(voce).padStart(2, '0')}>`, ['', 'ANOMALIE ZONE', 'ANOMALIE SISTEMA', 'GESTIONE ZONE', 'MEMORIA EVENTI'][voce] || 'ALTRO'];
  if (menu === 'zone') return ZONE[idx];
  if (menu === 'eventi') return EVENTI[idx];
  return ['<PROGRAMMAZIONE>', 'ESCI DAL MENU ? '];
}
function reply() {
  const [a0, b0, l1, l2] = FASI[fase];
  const [a, b] = menu ? schermoMenu() : stopChiamata ? ['< COMUNICATORE >', 'STOP CHIAMATA ? '] : [a0, b0];
  const f = Buffer.from([0x01, 0x84, 0x57, 0x47, 0x47, ...enc(a), ...enc(b), 0x47, 0x47, 0x47, 0x51, 0x47, l1, l2, 0x47, 0x47, 0x47, 0x47, 0x2e, 0x02]);
  const out = [f[0]];
  for (let i = 1; i < f.length - 1; i++) { if (f[i] <= 3) out.push(0x03, f[i] ^ 0x80); else out.push(f[i]); }
  out.push(0x02); return Buffer.from(out);
}
function key(k) {
  if (k === 'IDLE') return;
  typed.push(k);
  if (menu === null && k === 'MENU_PRG' && typed.slice(-5, -1).join('') === '1234') { menu = 'voci'; voce = 1; return; }
  if (menu === 'voci') {
    if (k === 'MENU_GIU') voce = Math.min(voce + 1, 19);
    else if (k === 'OFF' && voce === 3) { menu = 'zone'; idx = 0; }
    else if (k === 'OFF' && voce === 4) { menu = 'eventi'; idx = 0; }
    else if (k === 'MENU_ESC') menu = 'esci';
    return;
  }
  if (menu === 'zone' || menu === 'eventi') {
    const lista = menu === 'zone' ? ZONE : EVENTI;
    if (k === 'MENU_GIU') idx = (idx + 1) % lista.length;
    else if (k === 'MENU_ESC') menu = 'voci';
    return;
  }
  if (menu === 'esci') {
    if (k === 'OFF') menu = null;
    else if (k === 'MENU_ESC') menu = 'voci';
    return;
  }
  const ultimi = typed.slice(-5).join(',');
  const ora = Date.now();
  const distanza = ora - (k === 'OFF' ? ultimoOff : 0);
  if (k === 'OFF') ultimoOff = ora;
  // come la centrale vera (03/12/2026): codice + OFF durante l'allarme tacita e disinserisce (resta la
  // memoria); il secondo OFF cancella la memoria solo se arriva dopo un paio di secondi.
  // Con la T: codice + OFF -> "STOP CHIAMATA ?", OFF conferma.
  if (k === 'OFF' && ultimi === '1,2,3,4,OFF' && fase.startsWith('allarme')) fase = 'memoria';
  else if (k === 'OFF' && ultimi === '1,2,3,4,OFF' && fase === 'telefono') stopChiamata = true;
  else if (k === 'OFF' && stopChiamata) { stopChiamata = false; fase = 'memoria'; }
  else if (k === 'OFF' && typed.slice(-6).join(',') === '1,2,3,4,OFF,OFF' && fase === 'memoria' && distanza > 1500) fase = 'pulito';
}
const srv = net.createServer((s) => {
  let buf = Buffer.alloc(0);
  s.on('data', (d) => {
    buf = Buffer.concat([buf, d]);
    while (buf.length >= 12) { const fr = buf.subarray(0, 12); buf = buf.subarray(12); key(KEY.get(fr.toString('hex')) || '??'); s.write(reply()); }
  });
});
// finto Homebridge
const mk = () => { const c = {}; c.onGet = (f) => { c.get = f; return c; }; c.onSet = (f) => { c.set = f; return c; }; return c; };
class Svc { constructor(n) { this.n = n; this.ch = {}; } getCharacteristic(k) { return (this.ch[k] ||= mk()); } setCharacteristic() { return this; } testCharacteristic() { return false; } addOptionalCharacteristic() {} updateCharacteristic() {} }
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
const c = (n) => svcs[n].ch.Contact.get();
const foto = (titolo) => console.log(`${titolo.padEnd(34)} Casa=${svcs.sec.ch.Cur.get()} suona=${c('suona')} tel=${c('telefonata')} memoria=${c('memoria')} zone=${[1, 2, 3, 4, 5, 6, 7, 8].map((i) => c('zona' + i)).join('')}`);
const errori = [];
const atteso = (cond, testo) => { if (!cond) errori.push(testo); };
srv.listen(0, '127.0.0.1', async () => {
  const p = new P(log, { host: '127.0.0.1', port: srv.address().port, pollSeconds: 0.1, readFaults: false, nameZona2: 'Volumetrici' }, api);
  h.didFinishLaunching();
  await wait(800); foto('totale'); atteso(svcs.sec.ch.Cur.get() === 1 && c('suona') === 0, 'totale');
  fase = 'allarme1'; await wait(600); foto('allarme partizione 2'); atteso(svcs.sec.ch.Cur.get() === 4 && c('suona') === 1 && c('zona2') === 1 && c('zona1') === 0, 'allarme 1');
  fase = 'allarme2'; await wait(600); foto('allarme partizioni 1 e 2'); atteso(c('zona1') === 1 && c('zona2') === 1 && c('zona3') === 0, 'allarme 2');
  fase = 'tacitato'; await wait(600); foto('codice + OFF (S, memoria)'); atteso(svcs.sec.ch.Cur.get() === 3 && c('suona') === 0 && c('memoria') === 1 && c('zona1') === 1, 'tacitato');
  fase = 'telefono'; await wait(600); foto('telefonata (T)'); atteso(c('telefonata') === 1, 'telefonata');
  fase = 'memoria'; await wait(600); foto('fine telefonata'); atteso(c('telefonata') === 0 && c('memoria') === 1, 'fine telefonata');
  fase = 'pulito'; await wait(600); foto('memoria cancellata'); atteso(c('memoria') === 0 && c('zona1') === 0 && c('zona2') === 0, 'memoria cancellata');
  await wait(45000); console.log('zone lette dalla memoria eventi, schermo menu =', menu);
  atteso(menu === null && logs.some((l) => l.includes('Allarme da: IR Cucina, Fin Cucina Dx')), 'zone dalla memoria eventi');
  // secondo allarme, disinserito da Casa
  fase = 'allarme2'; await wait(600); foto('secondo allarme');
  svcs.sec.ch.Tgt.set(3); await wait(9000); foto('disinserito da Casa'); atteso(svcs.sec.ch.Cur.get() === 3 && c('suona') === 0 && c('memoria') === 0, 'disinserito da Casa');
  await wait(45000);   // lettura zone del secondo allarme
  // terzo allarme, tacitato dalla tastiera con solo codice + OFF, poi telefonata: pulsante Reset allarme
  fase = 'allarme1'; await wait(800); fase = 'telefono'; await wait(1500); foto('tacitato, telefonata (T)');
  atteso(c('telefonata') === 1 && c('memoria') === 1, 'telefonata prima del reset');
  svcs.reset.ch.On.set(true); await wait(16000); foto('dopo Reset allarme');
  atteso(c('telefonata') === 0 && c('memoria') === 0 && c('zona2') === 0 && menu === null, 'reset allarme');
  console.log('tasti:', typed.join(','));
  const st = JSON.parse(fs.readFileSync(path.join(tmp, 'securlan-stato.json'), 'utf8'));
  console.log('--- file di stato: statoTesto =', st.statoTesto, '| evento =', st.evento, '| memoria =', st.memoria);
  console.log('--- registro (piu\' recente in alto)');
  for (const r of st.registro) console.log('  ', r.ora.slice(11, 19), r.testo);
  atteso(st.registro.some((r) => r.testo === 'Sta suonando: Zona 1, Volumetrici'), 'registro zone');
  atteso(st.registro.some((r) => r.testo === 'Telefonata in corso'), 'registro telefonata');
  atteso(!logs.some((l) => l.includes('1234')), 'codice nel registro');
  p.alarm.panel.stop();
  console.log('ESITO:', errori.length ? 'ERRORE: ' + errori.join(', ') : 'OK');
  process.exit(errori.length ? 1 : 0);
});
