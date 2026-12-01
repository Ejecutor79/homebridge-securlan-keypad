"""Prova di un tasto della tastiera virtuale SecurLAN, fuori da Homebridge.

Uso:
    python3 prova_tasto.py <ip-centrale> [tasto] [secondi]
    es.  python3 prova_tasto.py 192.168.1.110 P1 3
    (da un altro computer:  ssh utente@server 'python3 - 192.168.1.110 P1 3' < prova_tasto.py)

Argomenti: IP della centrale, tasto (P1, TOTAL, OFF) e secondi di pressione (frame ripetuto,
come un dito tenuto sul tasto). Legge il display 2 s prima e 10 s dopo e stampa ogni cambio.
Non invia mai cifre: il codice non passa da qui. Senza codice P1/TOTAL agiscono solo se
l'"inserimento rapido" e' abilitato dal tecnico.
"""
import socket
import sys
import time

PORT = 2101
if len(sys.argv) < 2:
    raise SystemExit("Uso: python3 prova_tasto.py <ip-centrale> [P1|TOTAL|OFF] [secondi]")
HOST = sys.argv[1]
KEYS = {
    "IDLE": "010457fafafae403824cc302",
    "P1": "010457fafa27e403824c3102",
    "TOTAL": "010457fafaabe403824cc602",
    "OFF": "010457fafa96e403824ceb02",
}
CH = {0x23: " ", 0x12: "O", 0xb3: "1", 0x99: "2", 0xaf: "3", 0x5f: "4", 0x03: "5", 0x5c: "6",
      0xce: "7", 0xe2: "8", 0xe8: "9", 0x13: ":", 0x17: "/", 0xd9: "-", 0x80: "*", 0x54: ".",
      0x0d: "<", 0x89: ">", 0xae: "?", 0x7f: "→",
      0x38: "A", 0x46: "B", 0xcb: "C", 0x9a: "D", 0x43: "E", 0xd8: "F", 0x77: "G", 0xb7: "H",
      0x7e: "I", 0xc9: "K", 0x01: "L", 0x60: "M", 0xc8: "N", 0x1f: "P", 0xb4: "R", 0x34: "S",
      0xf5: "T", 0xe3: "U", 0x81: "V", 0x53: "W", 0x32: "Z",
      0xa2: "a", 0x74: "c", 0xe0: "d", 0xb2: "e", 0xfd: "g", 0xc6: "h", 0x8a: "i", 0x6e: "l",
      0x11: "n", 0x18: "o", 0xde: "r", 0x76: "s", 0xdc: "t", 0x3f: "u", 0x70: "m", 0x36: "p", 0xbc: "x", 0x88: "'",
      0xc0: "J", 0xb0: "Q", 0x75: "X", 0x4a: "Y", 0x4b: "b", 0xf0: "f", 0xea: "j", 0x67: "k",
      0x90: "q", 0x39: "v", 0x16: "w", 0xc2: "y", 0x2d: "z", 0x14: "#", 0xa7: "!", 0x0f: ",",
      0x5b: "@", 0x96: "&", 0x44: "+", 0xef: "=", 0x92: "[", 0x6c: "]", 0xfb: "(", 0x22: ")", 0x72: "_"}

key = sys.argv[2].upper() if len(sys.argv) > 2 else "P1"
hold = float(sys.argv[3]) if len(sys.argv) > 3 else 3.0
if key not in KEYS or key == "IDLE":
    raise SystemExit("Tasto non valido: usa P1, TOTAL o OFF")
IDLE = bytes.fromhex(KEYS["IDLE"])
KEY = bytes.fromhex(KEYS[key])


def unesc(f):
    o, i = bytearray(), 0
    while i < len(f):
        if f[i] == 3 and i + 1 < len(f):
            o.append(f[i + 1] ^ 0x80)
            i += 2
        else:
            o.append(f[i])
            i += 1
    return bytes(o)


buf = bytearray()


def frame(s):
    while True:
        while b"\x02" in buf:
            e = buf.index(b"\x02")
            st = buf.rfind(b"\x01", 0, e)
            raw = bytes(buf[st:e + 1]) if st != -1 else None
            del buf[:e + 1]
            if raw:
                return raw
        d = s.recv(512)
        if not d:
            raise SystemExit("la centrale ha chiuso la connessione")
        buf.extend(d)


s = socket.create_connection((HOST, PORT), timeout=10)
s.settimeout(5)
print("Collegato a %s:%d (connessione accettata) - tasto %s tenuto %.1f s" % (HOST, PORT, key, hold))
t0, last = time.time(), None


def giro(fr, fase):
    global last
    s.sendall(fr)
    f = unesc(frame(s))
    if len(f) != 50:
        print("frame di %d byte" % len(f))
        return
    row = "".join(CH.get(b, "?") for b in f[5:37])
    sig = (row, f[37:48].hex(" "))
    if sig != last:
        last = sig
        print("%5.1fs %-6s | [%s] [%s] | LED %s" % (time.time() - t0, fase, row[:16], row[16:], sig[1]))
    time.sleep(0.08)


try:
    end = time.time() + 2
    while time.time() < end:
        giro(IDLE, "prima")
        time.sleep(0.2)
    end = time.time() + hold
    while time.time() < end:
        giro(KEY, key)
    end = time.time() + 10
    while time.time() < end:
        giro(IDLE, "dopo")
        time.sleep(0.2)
finally:
    s.close()
print("Fine")
