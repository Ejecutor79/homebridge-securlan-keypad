"""Registra i tasti che Secur-Keypad LE manda alla centrale SecurLAN.

Fa da ponte: l'app si collega a questo Mac (porta 2101) invece che alla centrale,
il ponte inoltra tutto alla centrale in entrambe le direzioni e stampa:
  - ogni frame tasto inviato dall'app (diverso da "nessun tasto"), con quante volte e' ripetuto;
  - ogni cambio del display della centrale, per vedere l'effetto del tasto.
Le cifre vengono stampate solo come "cifra" (il codice non compare mai).

Uso (su un computer della rete di casa; si chiude da solo dopo 10 minuti):
    python3 cattura_app.py <ip-centrale>
Nell'app: profilo della centrale con l'indirizzo IP di QUESTO computer e porta 2101
(telefono sul Wi-Fi di casa). Finita la prova, rimettere l'indirizzo della centrale.
"""
import socket
import sys
import threading
import time

if len(sys.argv) < 2:
    raise SystemExit("Uso: python3 cattura_app.py <ip-centrale>")
PANEL = (sys.argv[1], 2101)
LISTEN = ("0.0.0.0", 2101)
DURATA_MAX = 600

NOTI = {
    "010457fafafae403824cc302": "IDLE",
    "010457fafa96e403824ceb02": "OFF",
    "010457fafa27e403824c3102": "P1",
    "010457fafaabe403824cc602": "TOTAL",
}
CIFRE = {"af", "4c", "80", "35", "e7", "ac", "8c", "7c", "f4", "a4"}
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

t0 = time.time()
lock = threading.Lock()


def out(msg):
    with lock:
        print("%6.1fs %s" % (time.time() - t0, msg), flush=True)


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


def frames(buf):
    """Estrae i frame completi 0x01 ... 0x02 dal buffer."""
    res = []
    while b"\x02" in buf:
        e = buf.index(b"\x02")
        st = buf.rfind(b"\x01", 0, e)
        if st != -1:
            res.append(bytes(buf[st:e + 1]))
        del buf[:e + 1]
    return res


def nome_tasto(raw):
    h = raw.hex()
    if h in NOTI:
        return NOTI[h]
    f = unesc(raw)
    if len(f) >= 6 and f[:5].hex() == "010457fafa" and f[5:6].hex() in CIFRE and len(raw) == 12:
        return "cifra"
    return "SCONOSCIUTO " + raw.hex(" ")


def app_to_panel(app, panel, stop):
    buf, ultimo, ripetizioni = bytearray(), None, 0
    try:
        while not stop.is_set():
            d = app.recv(512)
            if not d:
                break
            panel.sendall(d)
            buf.extend(d)
            for raw in frames(buf):
                n = nome_tasto(raw)
                if n == ultimo:
                    ripetizioni += 1
                    continue
                if ultimo not in (None, "IDLE"):
                    out("   ... %s ripetuto %d volte" % (ultimo, ripetizioni))
                ultimo, ripetizioni = n, 1
                if n != "IDLE":
                    out("APP -> tasto: %s" % n)
    except OSError:
        pass
    stop.set()


def panel_to_app(app, panel, stop):
    buf, ultimo = bytearray(), None
    try:
        while not stop.is_set():
            d = panel.recv(512)
            if not d:
                break
            app.sendall(d)
            buf.extend(d)
            for raw in frames(buf):
                f = unesc(raw)
                if len(f) != 50:
                    continue
                row = "".join(CH.get(b, "?") for b in f[5:37])
                if row != ultimo:
                    ultimo = row
                    out("CENTRALE display: [%s] [%s] | LED %s" % (row[:16], row[16:], f[37:48].hex(" ")))
    except OSError:
        pass
    stop.set()


srv = socket.socket(socket.AF_INET, socket.SOCK_STREAM)
srv.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
srv.bind(LISTEN)
srv.listen(1)
srv.settimeout(5)
print("Ponte in ascolto sulla porta %d verso la centrale %s: nell'app imposta l'IP di questo computer, porta %d. Ctrl+C per finire." % (LISTEN[1], PANEL[0], LISTEN[1]), flush=True)
try:
    while time.time() - t0 < DURATA_MAX:
        try:
            app, addr = srv.accept()
        except socket.timeout:
            continue
        out("App collegata da %s" % addr[0])
        panel = socket.create_connection(PANEL, timeout=10)
        app.settimeout(None)
        panel.settimeout(None)
        stop = threading.Event()
        th = [threading.Thread(target=app_to_panel, args=(app, panel, stop), daemon=True),
              threading.Thread(target=panel_to_app, args=(app, panel, stop), daemon=True)]
        for t in th:
            t.start()
        while not stop.is_set() and time.time() - t0 < DURATA_MAX:
            time.sleep(0.2)
        for s in (app, panel):
            try:
                s.close()
            except OSError:
                pass
        out("App scollegata")
except KeyboardInterrupt:
    pass
finally:
    srv.close()
print("Fine", flush=True)
