# Project Board

Gemeinsame Projekt-Boards direkt auf deinem Home Assistant.

Jedes Board besteht aus Bereichen, die du frei hinzufügen, umbenennen und sortieren kannst:

- **Tafel** – zeichnen mit Stift, Marker und Radierer (Kreidetafel, dunkel oder weiß).
- **Pinnwand** – Notizen, Bilder und Dateien frei anheften und verschieben.
- **Raster** – Spalten und Zeilen mit Karten (Titel, Untertitel, Text, Farbe, Anhänge). Karten per Drag & Drop verschieben.
- **Text** – Titel, Untertitel, Absätze, Listen und Aufgaben.

Alle Änderungen erscheinen sofort bei allen, die das Board geöffnet haben.

## Zugriff

### Für Home-Assistant-Benutzer
Über den Eintrag **Project Board** in der Seitenleiste (auch von unterwegs über deine normale Home-Assistant-Adresse).
Home Assistant prüft die Anmeldung. Nur hier kann man Boards löschen und Gastlinks verwalten.

Tipp: Für Kolleginnen und Kollegen kannst du in Home Assistant eigene Benutzer **ohne Admin-Rechte** anlegen.

### Für Gäste ohne Home-Assistant-Konto (optional)
1. In Cloudflare Zero Trust → *Networks → Tunnels →* dein Tunnel → *Public Hostname* hinzufügen:
   - Subdomain z. B. `board`, Domain deine Domain
   - Service: `HTTP` → `0f1ea6d7-project-board:8100` (Hostname steht in der App-Info)
2. In dieser App unter *Konfiguration* `public_url` setzen, z. B. `https://board.example.de`.
3. App neu starten. Im Board oben auf **Gastlink** klicken und den Link teilen.

Jeder Gastlink gilt nur für **ein** Board und kann jederzeit widerrufen oder neu erzeugt werden.
Optional gibt `guest_password` (mind. 10 Zeichen) Gästen Zugriff auf **alle** Boards.

## Optionen

| Option | Bedeutung |
|---|---|
| `public_url` | Öffentliche Gast-Adresse (https://…), wird für Gastlinks verwendet |
| `guest_password` | Optional: Passwort für Gäste, Zugriff auf alle Boards (mind. 10 Zeichen) |
| `max_upload_mb` | Maximale Dateigröße pro Upload (Standard 25 MB) |
| `guests_can_create_boards` | Dürfen Gäste mit Passwort neue Boards anlegen? |

## Sicherheit

- Ingress-Zugriff wird nur vom Home-Assistant-Proxy angenommen.
- Gäste brauchen einen geheimen Link-Schlüssel (192 Bit) oder das Passwort; Fehlversuche werden gebremst.
- Strenge Content-Security-Policy, keine Fremd-Skripte, Nutzereingaben werden nie als HTML eingefügt.
- Hochgeladene Dateien werden nur als Download ausgeliefert (außer PNG/JPEG/GIF/WebP), in einer Sandbox.
- Daten liegen in `/data` der App und sind in Home-Assistant-Backups enthalten.
