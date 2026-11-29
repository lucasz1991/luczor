# Funktionssteuerung, Erinnerungen und Computerzugriff

Stand: 6. September 2026. Die Beschreibung bezieht sich auf den lokalen Quellcode.

## Bedienung

Unter **Einstellungen → Ausführung & Freigaben** zeigt die durchsuchbare Übersicht die registrierten Werkzeuge für Projekte und Aufgaben, Dateien, Computer, Coding-Agenten und Erinnerungen. Die Liste wird aus derselben Registrierung wie die Modellwerkzeuge erzeugt. Sie zeigt die Freigaberegel für den aktuellen Chatmodus und die im Formular ausgewählten Einstellungen; sie ersetzt keine Prüfung von Projektordner, Gerätezugriff oder Modellverbindung.

- **Beobachten:** Datenverändernde Werkzeuge bleiben gesperrt. Sensible Lesezugriffe können eine Einzelbestätigung verlangen.
- **Handeln:** Werkzeuge folgen ihrer jeweiligen Freigaberegel. Die Option zur automatischen Ausführung überspringt nur die Bestätigung erlaubter datenverändernder Werkzeuge. Sensible Lesezugriffe behalten ihre Bestätigung.
- **Vollzugriff:** Einzelbestätigungen entfallen innerhalb der vorhandenen Werkzeug- und Projektgrenzen.
- **Not-Aus:** Alle neuen Werkzeugausführungen sind gesperrt.

Eine gespeicherte Änderung der Ausführungsoption gilt vor dem nächsten Werkzeugaufruf, auch innerhalb eines laufenden Auftrags. Bereits gestartete Betriebssystemaktionen lassen sich damit nicht rückwirkend zurücknehmen. Modus, Abbruch und Not-Aus werden vor der Ausführung erneut geprüft.

## Erinnerungsabruf

Mit `memory_recall` kann der Agent gezielt nach Projekt- oder Benutzererinnerungen suchen. Beispielsweise: „Welche Entscheidung haben wir zum Exportformat getroffen?“ Der Projektzugriff ist an das aktive Projekt gebunden; das Modell kann kein fremdes Projekt über einen Dateipfad oder eine Projekt-ID auswählen. Das Werkzeug liefert höchstens 20 passende Einträge innerhalb eines begrenzten Antwortumfangs.

Die gemeinsame Abrufschicht berücksichtigt Inhalt, Tags und technische Funktionsschlüssel. Unpassende rein lexikalische Treffer werden entfernt; vom Server erneut gegen SQL geprüfte semantische Treffer bleiben zulässig. Inhaltsdubletten und doppelte Funktionsfassungen werden zusammengeführt. Lokale Datenschutzentscheidungen, vorgemerkte Löschungen und noch nicht synchronisierte Ersatzfassungen haben Vorrang vor verspäteten Serverantworten. Nach einem Kontowechsel wird das Ergebnis eines alten Abrufs verworfen.

Unter **Server** befinden sich Quelle, automatische Kontextergänzung, automatische Erinnerungsvorschläge und Trefferzahl. Der Schalter „Eigene Vorlieben, Entscheidungen und Regeln ohne Bestätigung nutzen" (Standard: an) lässt den lokalen Gedächtniskontext ausdrücklich formulierte eigene Vorgaben aus Projektchats („ich bevorzuge …", „ab jetzt …", „in diesem Projekt immer …", „wir haben … entschieden", „merke dir …") schon vor der Bestätigung wie Erinnerungen verwenden, auch im Startkontext jedes Zugs; andere Formulierungen erst, wenn die Leerlauf-Klassifikation oder der Nutzer sie als Vorliebe, Entscheidung oder Regel eingeordnet hat. Sie bleiben Vorschläge, die angenommen oder verworfen werden können, sind für das Modell als unbestätigt und mit Datum gekennzeichnet (bei Widerspruch gilt die neuere) und gehen weder an externe Modelle noch in Werkzeugergebnisse. Unabhängig vom Schalter erscheinen wie bisher passende unbestätigte Auszüge des Projekts als gekennzeichnete Hinweise. Die Trefferzahl kann zwischen 0 und 20 liegen. Der gezielte Abruf und der Projektstart verwenden die verbesserte gemeinsame Abrufschicht. Der erfolgreiche serverseitige `/context/ask`-Pfad behält seine eigene SQL-/Cognee-Auswahl; bei dessen Ausfall greift die lokale Abrufschicht. SQL bleibt die gemeinsame maßgebliche Datenquelle, Cognee eine abgeleitete semantische Projektion.

Private lokale Daten werden durch diese Erweiterung nicht automatisch für externe Modelle freigegeben. Flüchtige Werkzeugargumente und Ergebnisse werden für das gespeicherte Chatarchiv redigiert. Die aktuelle Freigabeanzeige und die laufende Modellrunde erhalten weiterhin die benötigten Inhalte. Beim Wiederladen sind redigierte, zuvor noch laufende Werkzeugvorschläge als abgebrochen markiert.

## Vorschläge, Kontrolle und Schutz des Gedächtnisses

Stand: 29. November 2026.

**Vorschläge** (Kontextspalte → Projekt): Die Liste zeigt die echte Anzahl offener Vorschläge, filtert nach „Von mir“ und „Assistent“ und blättert in Schritten von 20. Mehrfach Gesagtes steht oben („3× gesagt“). Ein Vorschlag lässt sich vor dem Übernehmen bearbeiten, für dieses Projekt oder für alle Projekte übernehmen, oder verwerfen; verworfener Text wird nicht erneut vorgeschlagen. Markierte Vorschläge lassen sich gesammelt übernehmen oder verwerfen. Übernommene Einträge nutzt Luczor in allen Chats des Projekts (bzw. in allen Projekten); sie bleiben auf diesem Gerät. Aus Antworten des Assistenten entstehen nur Vorschläge für Absätze mit einem Ergebnis oder einer Entscheidung; unbestätigte Assistenten-Vorschläge laufen nach 14 Tagen ab. Pro Nachricht entstehen höchstens 6 Vorschläge aus eigenen Nachrichten und 4 aus Antworten; Auszüge des laufenden Chats werden nicht zusätzlich eingeblendet.

**Kontrolle:** Auf der Gedächtnis-Seite lässt sich eine Erinnerung korrigieren (die neue Fassung ersetzt die alte), als „nicht mehr gültig“ markieren und wieder gültig machen, zurück zu einem Vorschlag machen oder vergessen. Nach jeder Aktion gibt es 10 Sekunden lang „Rückgängig“; „Vergessen“ wird erst danach ausgeführt und löscht auch eine synchronisierte Serverkopie. In der Kontextansicht lassen sich verwendete Erinnerungen direkt mit „Stimmt nicht – vergessen“ entfernen und Vorschläge übernehmen.

**Merken durch das Modell:** `memory_remember` wird nie automatisch ausgeführt. Die Freigabekarte sagt, dass der Text dauerhaft als private Erinnerung auf diesem Gerät gespeichert wird. Ohne persönliche Freigabe (etwa im Vollzugriff) entsteht nur ein Vorschlag; bei ausgeschalteten Erinnerungsvorschlägen wird nichts gespeichert.

**Claude als Hauptmodell:** Werkzeuge laufen dann als externe Route. Ergebnisse, die das Gerät nicht verlassen sollen (Gerätedaten, private Erinnerungen, lokale Zusammenfassungen), gehen nicht an Claude; Claude erhält stattdessen den Hinweis, dass das Ergebnis lokal bleibt. Ausnahmen sind Werkzeuge mit eigener Außenregel: Die Erinnerungssuche liefert nur teilbare Erinnerungen (und nichts, wenn der Server-Speicher ausgeschaltet ist), Datei- und Repository-Lesen folgt der Repository-Freigaberegel. Freigabekarten nennen in diesem Fall Claude als Empfänger.

**Speicherdatei:** Das verschlüsselte Gedächtnis wird über eine temporäre Datei atomar ersetzt; eine Sicherungsgeneration bleibt erhalten und wird nach dem Vergessen sofort erneuert. Ist die Datei beschädigt, nutzt Luczor die Sicherung und meldet das; ohne lesbare Sicherung bleibt das Gedächtnis gesperrt, bis „Neu beginnen“ gewählt wird – die beschädigte Datei bleibt dabei als Kopie im App-Datenordner. Fehlt der Schlüssel im Schlüsselspeicher des Betriebssystems, erzeugt Luczor keinen neuen, sondern meldet das Problem.

**Diagnose:** Der Diagnose-Mitschnitt enthält keine Erinnerungstexte, keine Inhalte der Leerlauf-Pflege und keine Inhalte lokaler Werkzeuge mehr, nur Kennungen, Längen und Fehlercodes. Das Ausschalten der Diagnose löscht den Mitschnitt. Bittet die Server-Administration um einen Diagnosebericht, wird er erst nach „Senden“ im Hinweisbalken übertragen; unbeantwortete Anfragen verfallen nach 24 Stunden.

**Leerlauf-Pflege:** Sie bearbeitet nur Aufträge des Projekts, für das das lokale Modell gerade geladen ist; Aufträge anderer Projekte warten, ohne Versuche zu verbrauchen, und können das Chatmodell nicht mehr in eine Abkühlpause schicken.

## Computeranalyse und Steuerung

`os_environment` liefert native Bildschirm-IDs, Positionen, Auflösung, Skalierungsfaktoren, Fenstergeometrien und Systemmetriken. Die Antwort unterscheidet vollständige, teilweise und fehlende Daten (`ready`, `partial`, `unavailable`) und nennt den Zustand jeder Quelle. Teilweise Ergebnisse bleiben für das Modell nutzbar, ohne vollständigen Erfolg vorzutäuschen.

`os_screen_capture` erfasst standardmäßig den tatsächlichen Hauptbildschirm. Mit `monitor_id` aus der Umgebungsanalyse lässt sich ein anderer Bildschirm wählen. Eine fehlgeschlagene neue Aufnahme entfernt eine zuvor angezeigte Aufnahme. Das Bild bleibt in der lokalen Oberfläche; sein Bildinhalt wird dem Modell nicht automatisch visuell übergeben.

Auf Windows verwendet die Mauspositionierung physische Desktopkoordinaten über [`SetPhysicalCursorPos`](https://learn.microsoft.com/en-us/windows/win32/api/winuser/nf-winuser-setphysicalcursorpos). Dadurch werden auch Bildschirme mit negativen Ursprüngen unterstützt. Vor einer positionierten Eingabe werden Koordinaten, Bildschirmgrenzen und Klickparameter geprüft; vor dem Klick muss die Maus die Zielposition erreicht haben. Fenster-IDs und Geometrien sind Beobachtungsdaten; diese Erweiterung führt keine zielgebundene Fenstersteuerung oder automatische Bilderkennung ein.

## Abnahmegrenzen

Die ergänzte [Projekt-Agentenzentrale](agent-hub.md) verbindet verwaltete Codex-Aufträge, lokale Modellagenten, Desktop-Übergabe und überprüfte ChatGPT-/Codex-Erinnerungsimporte. Der Funktionskatalog umfasst damit 38 Werkzeuge.

Automatische Tests und ein nativer Lesetest prüfen die Verträge und Bildschirm-/Fenstererkennung. Eine echte Maus-/Tastaturaktion, visuelle Modellinterpretation, produktive Modellinferenz und eine installierte Endnutzerfassung benötigen eine gesonderte interaktive Abnahme. Die lokalen Änderungen installieren oder veröffentlichen keine neue App-Version.
