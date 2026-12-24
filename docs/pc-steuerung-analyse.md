# PC-Steuerung: Analyse, Tests und Verbesserungen

_Stand: 2026-12-24 · Grundlage: Code (`app/src`, `app/src-tauri`) auf Basis von 2.9.17 und ein Test auf diesem Windows-Gerät._

Gemeint sind die Werkzeuge `os_*`, mit denen ein Modell Programme, Fenster, Bildschirm und Terminal des Computers bedient. Den internen Browser beschreibt [browser-steuerung-analyse.md](browser-steuerung-analyse.md).

## Kurzfassung

| #   | Befund im Stand 2.9.17                                                                                                                                                                           | Jetzt                                                                                                                             |
| --- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| 1   | Der gewählte Bildschirm wurde mit einer Kennung gespeichert, die Windows bei jedem Neustart neu vergibt. Auf diesem PC war die gespeicherte Auswahl dadurch ungültig und die Steuerung gesperrt. | Gespeichert wird zusätzlich die Kennung des Bildschirms selbst                                                                    |
| 2   | Mit getrennten Eingaben ließen sich nur klassische Windows-Textfelder und Schaltflächen bedienen.                                                                                                | `os_ui_read` und `os_ui_action` lesen und bedienen Felder, Knöpfe, Menüs und Listen über die Windows-Bedienungshilfen             |
| 3   | Programme ließen sich nicht starten.                                                                                                                                                             | `os_app_open` startet nach Startmenü-Name oder öffnet einen lokalen Pfad                                                          |
| 4   | Fenster ließen sich nur auflisten.                                                                                                                                                               | `os_window_control`: nach vorne holen, minimieren, maximieren, verschieben, auf Luczors Bildschirm holen, schließen               |
| 5   | Terminalbefehle gab es nur innerhalb eines Projekts.                                                                                                                                             | `os_terminal_run` (PowerShell, cmd, sonst sh) mit Zeitlimit, Ausgabe und Rückgabewert                                             |
| 6   | Ziehen mit der Maus, Schreiben in die Zwischenablage, Bild auf/ab und F-Tasten fehlten.                                                                                                          | `os_drag`, `os_write_clipboard`, erweiterte Tasten                                                                                |
| 7   | Ein einziges nicht lesbares Fenster ließ die ganze Fensterliste scheitern.                                                                                                                       | Das Fenster wird übersprungen                                                                                                     |
| 8   | Luczor konnte sein eigenes Fenster bedienen, also auch eigene Freigaben anklicken.                                                                                                               | Eigene Fenster sind gesperrt                                                                                                      |
| 9   | Eingaben an Programme mit Administratorrechten verschwanden ohne Meldung.                                                                                                                        | Klare Ablehnung mit Grund                                                                                                         |
| 10  | Das Modell bekam technische Fehlercodes. Nach einem Fehlschlag war derselbe Aufruf dauerhaft gesperrt.                                                                                           | Fehlertext mit nächstem Schritt. Eine Wiederholung ist erlaubt, wenn nachweislich nichts passiert ist oder das Ergebnis feststeht |
| 11  | Das lokale Modell bekam bei Aufträgen zu Programmen selten die passenden Werkzeuge angeboten.                                                                                                    | Programm-, Fenster- und Terminalaufträge bekommen sie gemeinsam, auch bei Folgeaufträgen                                          |

## Sicherheit

- Jedes neue Werkzeug braucht die normale Freigabe. Im Modus „Beobachten“ sind alle verändernden Werkzeuge gesperrt. Im uneingeschränkten Modus laufen sie **ohne Rückfrage**, auch Terminalbefehle.
- `os_terminal_run` ist keine Sandbox. Der Befehl hat die Rechte des angemeldeten Nutzers, keine Administratorrechte. Der Not-Aus beendet einen laufenden Befehl.
- Passwortfelder werden nie ausgelesen. Eingegebene Texte und Inhalte für die Zwischenablage werden nicht archiviert.
- Schließen bittet das Programm nur darum. Es wird nie ein Prozess beendet.
- Fensterinhalte und Terminalausgaben gelten als fremde Daten, nicht als Anweisungen.

## Geprüft

`scripts/test-desktop-control-native.ps1` öffnet ein eigenes Testfenster und bedient nur dieses:

| Prüfung                                                        | Ergebnis                                                     |
| -------------------------------------------------------------- | ------------------------------------------------------------ |
| Bildschirmauswahl nach geänderter Kennung und geändertem Namen | bleibt gültig                                                |
| Fensterliste                                                   | 11 Fenster in 18 ms                                          |
| Programmkatalog                                                | 260 startbare Programme gefunden                             |
| Bedienelemente lesen                                           | 13 Elemente in 0,7 s                                         |
| Text setzen, Kontrollkästchen, Liste                           | ausgeführt und am Zustand bestätigt, rund 0,4 s für den Text |
| Passwortfeld, gesperrter Knopf                                 | Wert verborgen, Aktion abgelehnt                             |
| Minimieren, wiederherstellen, verschieben, füllen, schließen   | bestätigt                                                    |
| Fokus des Nutzers                                              | unverändert                                                  |
| Terminal: Ausgabe, Umlaute, Not-Aus                            | bestätigt                                                    |

Mit `-Programs` startet dasselbe Skript echte Programme und übernimmt kurz Maus und Tastatur. Der Lauf auf diesem PC dauerte 16 Sekunden:

| Programm | Ergebnis                                                                                                                                                                       |
| -------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| Rechner  | gestartet, 7 + 8 = 15 über die Schaltflächen gerechnet, geschlossen                                                                                                            |
| Explorer | eigenen Testordner geöffnet, Datei gefunden und ausgewählt, geschlossen                                                                                                        |
| Editor   | Text ohne Maus und Fokus gesetzt; im gemeinsamen Modus geklickt, Strg+A, getippt, per Ziehen markiert und gelöscht; Frage nach dem Speichern mit „Nicht speichern“ beantwortet |

Dazu kommen 40 Rust-Tests, Typprüfung, ESLint, Clippy und der gesamte Vitest-Lauf (4.378 bestanden). Ein Test des Laufarchivs mit 1.000 Runden überschritt im Gesamtlauf sein Limit von 60 Sekunden und bestand einzeln.

## Nicht geprüft

- Andere Programme als Editor, Rechner und Explorer, zum Beispiel Excel
- Schreiben in die Zwischenablage am echten System, weil es deren Inhalt ersetzt hätte
- Ein vollständiger Auftrag mit dem lokalen Modell
- Die installierte App. Die Änderungen sind erst nach einem neuen Build darin enthalten.
- Linux und macOS. Programme starten, Fenster verwalten und die neuen Bedienaktionen gibt es bisher nur unter Windows.

## Grenzen

- Nach dem Update muss der Bildschirm einmal unter Einstellungen, Bildschirmsteuerung neu gewählt und gespeichert werden. Die alte Auswahl enthält keine dauerhafte Kennung, und Luczor rät nicht.
- Zeichenflächen, Spiele und manche Spezialprogramme melden keine Bedienelemente. Dort bleiben Bildschirmaufnahme und gemeinsamer Modus.
- Programme mit Administratorrechten kann Luczor nicht bedienen.
