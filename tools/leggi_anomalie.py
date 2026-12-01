"""Legge le ANOMALIE SISTEMA dal menu utente della centrale SecurLAN (prova manuale).

Uso (sul computer che ha il file del codice, es. quello di Homebridge):
    python3 leggi_anomalie.py <ip-centrale> [sistema|zone] [file-codice]
    (default: sistema = menu 02 ANOMALIE SISTEMA; zone = menu 01 ANOMALIE ZONE)
    (file-codice di default: ~/.homebridge/securlan-codice; il codice non viene mai stampato)

Sequenza (Manuale Utente, cap. 4, menu 2 ANOMALIE SISTEMA):
    codice + #        -> "< 01 > ANOMALIE ZONE"
    giu'              -> "< 02 > ANOMALIE SIST."   (solo per "sistema")
    OFF               -> entra: mostra la prima anomalia (o "NON TROVATE")
    giu' (ripetuto)   -> anomalie successive, finche' tornano uguali o si torna al menu
    * fino a "ESCI DAL MENU ?", poi OFF -> data e ora
Si ferma ed esce se un passo non mostra quello che ci si aspetta.
Tasti del menu registrati dall'app (nel menu l'app usa codici diversi da quelli fuori menu).
"""
import os
import socket
import sys
import time

if len(sys.argv) < 2:
    raise SystemExit("Uso: python3 leggi_anomalie.py <ip-centrale> [file-codice]")
HOST, PORT = sys.argv[1], 2101
MENU = (sys.argv[2] if len(sys.argv) > 2 else "sistema").lower()
if MENU not in ("sistema", "zone"):
    raise SystemExit("Menu non valido: usa sistema o zone")
FILE_CODICE = os.path.expanduser(sys.argv[3] if len(sys.argv) > 3 else "~/.homebridge/securlan-codice")

H = lambda x: bytes.fromhex(x)
IDLE = H("010457fafafae403824cc302")
CIFRE = {"0": "af", "1": "4c", "2": "80", "3": "35", "4": "e7", "5": "ac", "6": "8c", "7": "7c", "8": "f4", "9": "a4"}
CHK = {"af": "86", "4c": "1d", "80": "76", "35": "41", "e7": "09", "ac": "a3", "8c": "da", "7c": "5a", "f4": "f3", "a4": "f2"}
OFF = H("010457fafa96e403824ceb02")
MENU_PRG = H("010457fafa2ce403824c5302")   # '#' dopo il codice: apre il menu utente
MENU_SU = H("010457fafa8fe403824c1b02")
MENU_GIU = H("010457fafa1ae403824cb302")
MENU_ESC = H("010457fafa3ce403824c7002")   # '*': indietro / "ESCI DAL MENU ?"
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


def cifra(d):
    k = CIFRE[d]
    return H("010457fafa%se403824c%s02" % (k, CHK[k]))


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


def scambio(s, fr):
    s.sendall(fr)
    f = unesc(frame(s))
    time.sleep(0.08)
    return f if len(f) == 50 else None


def display(s, secondi=1.2):
    """Interroga per qualche istante e restituisce l'ultimo display (testo, byte)."""
    end, f = time.time() + secondi, None
    while time.time() < end:
        f = scambio(s, IDLE) or f
        time.sleep(0.2)
    row = "".join(CH.get(b, "?") for b in f[5:37])
    return row, f[5:37].hex(" "), f[37:48].hex(" ")


def mostra(passo, d):
    print("%-28s [%s] [%s] | spie %s" % (passo, d[0][:16], d[0][16:], d[2]))
    if "?" in d[0]:
        print("%-28s byte %s" % ("", d[1]))


def esci(s):
    """Esce dal menu: * fino a 'ESCI DAL MENU ?' (riga con MEN), poi OFF."""
    for _ in range(4):
        scambio(s, MENU_ESC)
        d = display(s)
        mostra("ESC", d)
        if "MEN" in d[0]:
            scambio(s, OFF)
            d = display(s)
            mostra("OFF (conferma uscita)", d)
            return "/" in d[0][:8]
        if "/" in d[0][:8]:
            return True
    return False


with open(FILE_CODICE) as fh:
    codice = fh.read().strip()
if not codice.isdigit():
    raise SystemExit("Il file del codice non contiene solo cifre")

s = socket.create_connection((HOST, PORT), timeout=10)
s.settimeout(5)
ok = False
nel_menu = False
try:
    d = display(s)
    mostra("prima", d)
    if "/" not in d[0][:8]:
        raise SystemExit("La tastiera non mostra data e ora: non entro nel menu")
    nel_menu = True
    for c in codice:
        scambio(s, cifra(c))
    scambio(s, MENU_PRG)
    d = display(s, 1.5)
    mostra("codice + # (menu utente)", d)
    if "IE ?ONE" not in d[0] and "ZONE" not in d[0]:
        print("Atteso '< 01 > ANOMALIE ZONE': mi fermo")
    else:
        if MENU == "sistema":
            scambio(s, MENU_GIU)
            d = display(s)
            mostra("giu' (voce 02)", d)
        voce = "O2" if MENU == "sistema" else "O1"
        if voce not in d[0][:8]:
            print("Attesa la voce %s del menu: mi fermo" % voce)
        else:
            scambio(s, OFF)
            d = display(s, 1.5)
            mostra("OFF (entra)", d)
            visti = [d[0]]
            if "NON" not in d[0]:
                for i in range(12):
                    scambio(s, MENU_GIU)
                    d = display(s)
                    # finito: anomalia gia' vista, oppure di nuovo una voce del menu ("< 0x >")
                    if d[0] in visti or d[0][:4] in ("<O%d>" % n for n in range(10)):
                        break
                    visti.append(d[0])
                    mostra("giu' (anomalia %d)" % (i + 2), d)
            ok = True
finally:
    uscito = esci(s) if nel_menu else True
    s.close()
    print("Uscito dal menu." if uscito else
          "ATTENZIONE: non sono sicuro di essere uscito dal menu - controlla la tastiera (premi * e poi OFF).")
print("Fine" + ("" if ok else " (lettura incompleta)"))
