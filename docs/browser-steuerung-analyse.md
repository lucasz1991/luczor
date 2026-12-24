# Browsersteuerung: Analyse, Tests und Verbesserungen

_Stand: 2026-12-24 · Grundlage: Code (`app/src`, `app/src-tauri`), Messungen mit dem echten Seitenskript in Chromium (Edge ohne Fenster) und der Live-Test im WebView2 dieses Geräts._

Gemeint sind die Werkzeuge `browser_*`, mit denen ein Modell im internen Browser Seiten öffnet, Elemente findet, klickt, Felder füllt und Text liest. Die Recherche-Werkzeuge `web_search` und `web_read` beschreibt [browser-recherche-analyse.md](browser-recherche-analyse.md).

## Kurzfassung

Die Steuerung funktionierte auf einfachen Seiten, scheiterte aber an Mustern, die auf echten Websites üblich sind. Gemessen wurde zuerst der Stand von 2.9.17, danach derselbe Ablauf mit den Änderungen.

| #   | Befund im Stand 2.9.17                                                                                                                                      | Jetzt                                                                                              |
| --- | ----------------------------------------------------------------------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------- |
| 1   | Ein Suchfeld ohne Knopf ließ sich füllen, aber nicht absenden. Es gab keine Enter-Taste.                                                                    | `browser_fill` mit `submit: true`, neues Werkzeug `browser_press`                                  |
| 2   | Ein Seitendialog (`alert`, `confirm`) blockierte den Browser. Der Klick hing bis zur Zeitgrenze, der Dialog blieb offen.                                    | Der Dialog wird sofort beantwortet und im Ergebnis gemeldet                                        |
| 3   | Ein Knopf unter einem Cookie-Banner scheiterte erst nach 15 Sekunden und ohne Grund.                                                                        | Nach 2,5 Sekunden mit `browser_target_covered`; der Scan nennt das Banner mit seinen Schaltflächen |
| 4   | Nach einem Klick auf einen Link zeigte die Beobachtung bei langsamen Servern noch die alte Seite.                                                           | Die Aktion wartet, bis die neue Seite da ist                                                       |
| 5   | Eine Seite mit einem hängenden Bild oder Tracker endete nach 15 Sekunden in `workflow_browser_navigation_timeout`.                                          | Sie gilt 2,5 Sekunden nach dem Aufbau als benutzbar                                                |
| 6   | Absende-Knöpfe hatten keinen Namen. Auswahlfelder hießen wie ihre Optionen. Versteckte Checkboxen und anklickbare `div` fehlten.                            | Namen, Zustand und diese Elemente werden erkannt                                                   |
| 7   | Ein Klick löste nur `click()` aus. Menüs, die auf `mousedown` reagieren, öffneten nicht.                                                                    | Vollständige Mausfolge vor dem Klick                                                               |
| 8   | Die Beobachtung nach jeder Aktion war 8.000 bis 18.000 Zeichen groß. Die ersten 40 Einträge waren oft nur Menü-Links.                                       | Etwa halbe Größe bei 50 Einträgen; Menü-Links stehen am Ende                                       |
| 9   | `browser_dom_read` lieferte nur den Anfang langer Texte, ohne Fortsetzung.                                                                                  | Lesen in Teilen mit `offset` und `next_offset`                                                     |
| 10  | Ein fehlendes Ziel wurde 15 Sekunden lang gesucht.                                                                                                          | 5 Sekunden                                                                                         |
| 11  | Nannte ein Auftrag eine Adresse, aber keines der Wörter Browser, Web oder Seite, bekam das lokale Modell kein Werkzeug zum Klicken oder Eingeben angeboten. | Eine Adresse, das Wort Browser oder eine offene Browsersitzung genügen                             |

## Messwerte

| Ablauf                                            | Vorher                           | Nachher                          |
| ------------------------------------------------- | -------------------------------- | -------------------------------- |
| Klick auf einen verdeckten Knopf                  | Fehler nach 15 s, Grund unklar   | Fehler nach 2,5 s mit Grund      |
| Klick, der ein `alert` öffnet                     | hängt bis zur Zeitgrenze         | 0,4 s, Dialog gemeldet           |
| Klick auf einen Link, Server antwortet nach 1,5 s | Beobachtung zeigt die alte Seite | neue Seite nach 2,2 s (WebView2) |
| Seite mit hängendem Bild öffnen                   | Zeitüberschreitung               | benutzbar nach 3,1 s (WebView2)  |
| Beobachtung Testshop (48 Elemente)                | 9.552 Zeichen                    | 4.628 Zeichen                    |
| Beobachtung Wikipedia-Hauptseite (50 Elemente)    | 12.265 Zeichen                   | 5.978 Zeichen                    |
| Beobachtung heise.de (50 Elemente)                | 18.415 Zeichen                   | 7.636 Zeichen                    |
| Beobachtung tagesschau.de (50 Elemente)           | 11.152 Zeichen                   | 5.597 Zeichen                    |

Die Zeichenzahlen vergleichen dieselbe Seite und dieselben Elemente im bisherigen Rohformat und in der neuen Ansicht für das Modell.

Die Werkzeugbeschreibungen sind nicht kleiner geworden: 16.262 statt 15.955 Zeichen, weil ein Werkzeug dazugekommen ist. Die elf bisherigen sind zusammen 9 % kürzer.

## Was geändert wurde

### Seitenskript (`workflow_browser_script.js`)

- **Namen:** Absende-Knöpfe heißen wie ihre Aufschrift. Ein Feld in einem umschließenden `label` heißt nur wie der Beschriftungstext. Links und Knöpfe, die nur ein Bild zeigen, heißen wie dessen Alternativtext.
- **Mehr Elemente:** Versteckte Checkboxen und Radioknöpfe werden über ihre sichtbare Beschriftung gelistet und angeklickt. Elemente mit `onclick` oder Zeigercursor erscheinen als `clickable`.
- **Weniger Rauschen:** Seitenbereiche wie `banner` oder `navigation` und Bilder innerhalb von Links stehen nicht mehr in der Liste. Eine Überschrift, die selbst ein Link ist, erscheint einmal. Menü-Links aus Kopf, Fuß und Seitenleiste stehen nach dem Inhalt.
- **Zustand:** `filled`, `type`, `required`, `checked` und bei Auswahlfeldern `selected`. Der Inhalt eines Feldes steht weiterhin nie im Scan.
- **Klick:** Vor `click()` laufen die Ereignisse `pointerdown`, `mousedown`, `pointerup`, `mouseup`. Ein mehrzeiliger Link wird in seiner ersten Zeile getroffen.
- **Fehlergründe:** `browser_target_covered`, `_hidden`, `_disabled`, `_readonly`, `_moving`, `_outside_viewport` statt eines Sammelcodes.
- **Überlagerungen:** Der Scan meldet eine Ebene über der Seite als `overlay` mit ihren Schaltflächen. Das gilt auch für die Ebene, die den letzten Klick aufgehalten hat.
- **Tasten:** `Enter` sendet ein Formular oder aktiviert, `Space` schaltet um, `Escape` schließt einen `dialog`, `PageDown`, `PageUp`, `Home` und `End` blättern. Die Tastenereignisse erreichen zusätzlich die Seite.
- **Auswahl:** Eine Option wird über ihren Wert oder ihre sichtbare Beschriftung gewählt.
- **Kürzere Referenzen:** `ref:1t1g2s8_7` statt rund 30 Zeichen.

### Nativer Teil (`workflow_browser.rs`)

- **Warten nach einer Aktion:** Nach Klick, Eingabe, Auswahl und Tastendruck wartet der Browser, bis sich der Seiteninhalt 250 ms nicht mehr ändert. Hat die Aktion einen Seitenwechsel ausgelöst, wartet er bis zu 10 Sekunden auf die neue Seite.
- **Hintergrundanfragen (Windows, Nachtrag 24.12.):** Seiten mit Livewire, Vue oder React zeigen das Ergebnis eines Klicks erst, wenn eine `fetch`- oder XHR-Anfrage beantwortet ist. Die Aktion wartet jetzt bis zu 8 Sekunden auf Anfragen, die nach ihr begonnen haben. Vorher zeigte die Beobachtung die alte Seite, und das Modell hielt den Klick für wirkungslos. Fehlt die Antwort dann noch, steht das im Hinweis der Beobachtung. Unter Linux gilt weiter nur die Ruhezeit.
- **Benutzbare Seite:** Öffnen und Navigieren gelingen auch, wenn eine Ressource hängt. Das Ergebnis trägt dann `readiness: interactive`. `web_read` meldet in diesem Fall weiter `still_loading`, wartet aber nicht mehr bis zu 30 Sekunden.
- **Dialoge (Windows):** Ein Hinweis wird bestätigt, die Frage beim Verlassen einer Seite wird bejaht, eine Rückfrage wird abgelehnt. Mit `accept_dialog: true` am Klick wird die Rückfrage bejaht. Eine Texteingabe im Dialog wird abgebrochen. Jeder Dialog steht mit Text und Antwort im Ergebnis.
- **Geduld nach Grund:** Ein verdecktes, verstecktes oder deaktiviertes Ziel wird 2,5 Sekunden lang erneut geprüft, ein fehlendes 5 Sekunden, ein sich bewegendes bis zur Zeitgrenze. Wer `timeout_ms` angibt, bestimmt die Wartezeit selbst.
- **Neue Aktion `press`** mit fester Tastenliste. Freier Text ist nicht möglich.

### Werkzeuge für das Modell (`tools/browser.ts`, `tools/browserView.ts`)

- **Kompakte Ansicht:** Jedes Element trägt Referenz, Rolle, Name und nur den Zustand, der vom Normalfall abweicht. Link-Ziele auf derselben Website sind relativ, sehr lange entfallen. Namen sind auf 100 Zeichen begrenzt.
- **Neu:** `browser_press`, `submit` an `browser_fill`, `accept_dialog` an `browser_click`, `offset` und `max_chars` an `browser_dom_read`.
- **Hinweise bei Fehlern:** Für ein verdecktes, verstecktes oder deaktiviertes Ziel und für eine fehlende Option steht in der Fehlermeldung, was als Nächstes zu tun ist.

### Werkzeugauswahl für das lokale Modell (`inference/focusedTools.ts`)

Das lokale Modell sieht je Anfrage höchstens 8 der 97 Werkzeuge. Welche das sind, entscheidet der Wortlaut des Auftrags. Bisher zählten dafür nur die Wörter Browser, Web, URL, Internet und Seite. Eine Adresse im Auftrag zählte nicht, eine bereits geöffnete Seite auch nicht.

| Auftrag                                                      | Vorher angeboten                                            | Jetzt angeboten                                                  |
| ------------------------------------------------------------ | ----------------------------------------------------------- | ---------------------------------------------------------------- |
| „Melde mich auf http://… für den Newsletter an"              | `browser_open`, `browser_status`, sonst Fremdes             | Öffnen, Scannen, Klicken, Eingeben, Auswählen, Lesen, `web_read` |
| „Gehe auf http://… und lege den Bohrhammer in den Warenkorb" | `os_open_url` (externer Browser), kein internes Öffnen      | wie oben                                                         |
| „Klick auf Kontakt." nach geöffneter Seite                   | `os_click` (Maus des Betriebssystems), kein `browser_click` | Scannen, Klicken, Eingeben, Auswählen zuerst                     |
| „Fasse https://… zusammen."                                  | kein `web_read`                                             | `web_read` und die Bedienwerkzeuge                               |

- **Adresse oder das Wort Browser:** Das Modell bekommt Öffnen, Scannen, Klicken, Eingeben, Auswählen und Lesen zusammen angeboten, bei einer Adresse zusätzlich `web_read`.
- **Offene Sitzung:** Liegt die letzte Browseraktion höchstens zwölf Nachrichten zurück und wurde der Browser nicht geschlossen, stehen Scannen, Klicken, Eingeben und Auswählen vorn. Das kostet einen fremden Folgeauftrag vier der acht Plätze.
- **Datei-Aufträge bleiben, wie sie waren.** Nennt ein Auftrag eine Datei, einen Ordner oder Code, zählt eine zitierte Adresse nicht als Seite. Die Adresse hinter dem @ einer E-Mail zählt ebenfalls nicht.
- **Externer Browser:** Nennt ein Auftrag Chrome, Firefox, Edge oder den Desktop, bleibt es bei der bisherigen Auswahl. Ein fremdes Fenster erreichen diese Werkzeuge nicht.
- `browser_press` gehört nicht zum festen Satz. Das Absenden deckt `submit` an `browser_fill` ab, die Taste lädt das Modell bei Bedarf über `tools_select` nach.

## Was unverändert bleibt

- Jede Browseraktion braucht im Modus „Handeln" eine Freigabe. Im Modus „Beobachten" sind die Werkzeuge gesperrt.
- Die Steuerung bewegt weder die Maus noch die Tastatur des Betriebssystems. Alles läuft im internen Browser.
- Seiteninhalte gelten als nicht vertrauenswürdige Daten. Das Skript läuft in einer eigenen, von der Seite getrennten Umgebung.
- Feldinhalte, auch Passwörter, erscheinen nicht im Scan.

## Geprüft

- **Echtes Chromium, 28 Szenarien** mit dem Seitenskript und einer Nachbildung des nativen Ablaufs: alle bestanden. Dieselben Szenarien zeigten vorher die Befunde aus der Kurzfassung.
- **Live im WebView2 dieses Geräts** (`scripts/test-browser-panel-native.ps1`, neue Zeile `NATIVE_BROWSER_CONTROL_OK`): Namen und Zustand, Banner, Dialoge, Menü auf `mousedown`, versteckte Checkbox, Auswahl per Beschriftung, Absenden, Enter, langsamer Link, hängende Ressource. Die Testseite liegt unter `tests/native/browser-control-fixture.html`.
- **Bestehende Live-Prüfungen** laufen weiter durch: isolierte Abnahme (`-Isolated`) und Recherche gegen das öffentliche Web (`test-research-native.ps1 -LivePublic`, 30 Treffer-Links).
- **Unit-Tests:** 4.343 Vitest-Tests bestanden, 5 sind im Projekt übersprungen. Unter der Last des Rechners brachen parallele Läufe an Zeitgrenzen ab, nacheinander ausgeführt bestehen alle. 18 Rust-Tests im Browsermodul, Typprüfung, ESLint, Clippy und `cargo fmt` ohne Fehler.
- **Nicht geprüft:** ob das lokale Modell die Werkzeuge richtig aufruft. Die Grafikkarte war während der gesamten Arbeit durch das Modell der laufenden App belegt und ausgelastet (20 von 24 GB), der freie Arbeitsspeicher von rund 5 GB reichte auch nicht für einen Lauf auf dem Prozessor. Geprüft ist nur, welche Werkzeuge das Modell angeboten bekommt.
- **Nicht geprüft:** die installierte App. Sie enthält die Änderungen erst nach einem neuen Build.
- **Nicht geprüft:** Linux. Der Code für WebKitGTK wurde angepasst, aber auf diesem Gerät weder übersetzt noch ausgeführt.

## Bekannte Grenzen

- **Zustimmungs-Dialoge fremder Anbieter:** Liegt die Ebene in einem Rahmen einer anderen Website, zum Beispiel auf heise.de, kann der Browser sie nicht bedienen. Der Scan meldet das. Text lässt sich meist trotzdem lesen.
- **Spät nachgeladene Inhalte:** Baut eine Seite erst nach einer Ruhepause weiter, fehlt das in der ersten Beobachtung. Ein weiterer `browser_dom_scan` zeigt es.
- **Tasten sind nachgebildet:** `Tab` wechselt den Fokus nicht. Text wird mit `browser_fill` eingegeben, nicht Taste für Taste.
- **Dialoge unter Linux** verhalten sich wie bisher.
- **Gespeicherte Workflows** haben keinen eigenen Schritt für einen Tastendruck. Sie nutzen aber das neue Warten, die Dialogbehandlung und den robusteren Klick.
