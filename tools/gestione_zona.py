"""Cambia lo stato di una zona dal menu utente 03 GESTIONE ZONE (SecurLAN).

Uso (sul computer che ha il file del codice, es. quello di Homebridge):
    python3 gestione_zona.py <ip-centrale> "<nome zona>" [prova|ESCLUSO|ISOLATO|ATTIVO] [file-codice]
    Il nome deve indicare UNA sola zona (prima si cerca il nome identico, poi una parte del nome):
    se corrisponde a piu' zone, o a nessuna, lo script non cambia nulla.
    es. python3 gestione_zona.py 192.168.1.110 "Balcone Cucina" prova
        python3 gestione_zona.py 192.168.1.110 "Balcone Cucina" ESCLUSO

  prova (default): arriva alla zona, entra nella scelta del modo, stampa cosa vede ed esce
                   SENZA confermare nulla.
  ESCLUSO/ISOLATO/ATTIVO: scorre i modi e preme OFF solo quando il display mostra quel modo.

Manuale Utente pag. 25-26: codice + # -> menu; voce 03 GESTIONE ZONE; OFF -> elenco zone
(frecce per scorrere); OFF -> modi ISOLATO / TEST / ESCLUSO / ATTIVO; OFF conferma; * esce.
Il codice viene letto dal file e non viene mai stampato.
"""
import os
import re
import socket
import sys
import time

if len(sys.argv) < 3:
    raise SystemExit(__doc__)
HOST, PORT = sys.argv[1], 2101
ZONA = sys.argv[2].lower()
MODO = (sys.argv[3] if len(sys.argv) > 3 else "prova").upper()
if MODO not in ("PROVA", "ESCLUSO", "ISOLATO", "ATTIVO"):
    raise SystemExit("Modo non valido: prova, ESCLUSO, ISOLATO o ATTIVO")
FILE_CODICE = os.path.expanduser(sys.argv[4] if len(sys.argv) > 4 else "~/.homebridge/securlan-codice")

H = bytes.fromhex
IDLE = H("010457fafafae403824cc302")
CIFRE = {"0": ("af", "86"), "1": ("4c", "1d"), "2": ("80", "76"), "3": ("35", "41"), "4": ("e7", "09"),
         "5": ("ac", "a3"), "6": ("8c", "da"), "7": ("7c", "5a"), "8": ("f4", "f3"), "9": ("a4", "f2")}
OFF = H("010457fafa96e403824ceb02")
PRG = H("010457fafa2ce403824c5302")
SU = H("010457fafa8fe403824c1b02")
GIU = H("010457fafa1ae403824cb302")
ESC = H("010457fafa3ce403824c7002")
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
    k, c = CIFRE[d]
    return H("010457fafa%se403824c%s02" % (k, c))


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


ultimo = None


def scambio(s, fr):
    global ultimo
    s.sendall(fr)
    f = unesc(frame(s))
    time.sleep(0.08)
    if len(f) == 50:
        row = "".join(CH.get(b, "?") for b in f[5:37])
        ultimo = (row[:16], row[16:], f[5:37].hex(" "), f[37:48].hex(" "))
    return ultimo


def tasto(s, fr, attesa=1.0):
    scambio(s, fr)
    end = time.time() + attesa
    while time.time() < end:
        scambio(s, IDLE)
        time.sleep(0.15)
    return ultimo


def mostra(passo, d):
    print("%-26s [%s] [%s] | spie %s" % (passo, d[0], d[1], d[3]))
    if "?" in d[0] + d[1]:
        print("%-26s byte %s" % ("", d[2]))


def a_riposo(d):
    return bool(re.match(r"\s*[\dO]{1,2}/[\dO]{2}/[\dO]{2}", d[0]))


def esci(s):
    for _ in range(8):
        d = ultimo
        if a_riposo(d):
            return True
        if "ESCI" in d[1]:
            mostra("OFF (conferma uscita)", tasto(s, OFF, 1.5))
        else:
            mostra("ESC", tasto(s, ESC))
    return a_riposo(ultimo)


with open(FILE_CODICE) as fh:
    codice = fh.read().strip()
if not codice.isdigit():
    raise SystemExit("Il file del codice non contiene solo cifre")

s = socket.create_connection((HOST, PORT), timeout=10)
s.settimeout(5)
entrato = False
try:
    d = tasto(s, IDLE, 1.0)
    mostra("prima", d)
    if not a_riposo(d):
        raise SystemExit("La tastiera non mostra data e ora: non entro nel menu")
    entrato = True
    for c in codice:
        scambio(s, cifra(c))
    d = tasto(s, PRG, 1.5)
    mostra("codice + #", d)
    if not d[0].startswith("<O1>"):
        raise SystemExit("Menu non aperto")
    for _ in range(2):
        d = tasto(s, GIU)
    mostra("giu' x2", d)
    if not d[0].startswith("<O3>"):
        raise SystemExit("Attesa la voce 03 GESTIONE ZONE")
    d = tasto(s, OFF, 1.5)
    mostra("OFF (elenco zone)", d)
    # 1) legge TUTTO l'elenco (finche' torna alla prima zona), 2) sceglie, 3) ci torna
    zone = [d]
    for _ in range(250):
        d = tasto(s, GIU, 0.8)
        if d[0] + d[1] == zone[0][0] + zone[0][1]:
            break
        zone.append(d)
    else:
        raise SystemExit("Elenco zone senza fine: non cambio nulla")
    for i, z in enumerate(zone):
        print("   %3d [%s] [%s]" % (i, z[0], z[1]))
        if "?" in z[0] + z[1]:
            print("       byte %s" % z[2])
    nomi = [z[1].strip().lower() for z in zone]
    cand = [i for i, n in enumerate(nomi) if n == ZONA] or [i for i, n in enumerate(nomi) if ZONA in n]
    if len(cand) != 1:
        raise SystemExit("'%s' corrisponde a %d zone (%s): non cambio nulla" %
                         (ZONA, len(cand), ", ".join(zone[i][1].strip() for i in cand) or "nessuna"))
    for _ in range(cand[0]):
        d = tasto(s, GIU, 0.8)
    if d[1] != zone[cand[0]][1]:
        raise SystemExit("Non sono sulla zona attesa (%s): non cambio nulla" % d[1].strip())
    mostra("zona trovata", d)
    d = tasto(s, OFF, 1.5)
    mostra("OFF (scelta del modo)", d)
    if MODO == "PROVA":
        visti = [d[0] + d[1]]
        for _ in range(6):
            d = tasto(s, GIU)
            if d[0] + d[1] in visti:
                break
            visti.append(d[0] + d[1])
            mostra("giu' (modo)", d)
        print("PROVA: nessuna conferma, esco senza cambiare nulla.")
    else:
        confermato = False
        for _ in range(8):
            if MODO in (d[0] + " " + d[1]).upper():
                d = tasto(s, OFF, 1.5)
                mostra("OFF (conferma %s)" % MODO, d)
                confermato = True
                break
            d = tasto(s, GIU)
            mostra("giu' (modo)", d)
        print("Modo %s %s." % (MODO, "confermato" if confermato else "NON trovato: nessuna modifica"))
finally:
    if entrato:
        ok = esci(s)
        print("Uscito dal menu." if ok else
              "ATTENZIONE: non sono sicuro di essere uscito dal menu - controlla la tastiera (premi * e poi OFF).")
    s.close()
