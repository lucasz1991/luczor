# Gesprächsmodus im Desktop-Hauptchat

## Ein Gespräch führen

Öffne einen freien Chat und klicke in der Eingabezeile auf **Gespräch**. In schmalen Fenstern hat die Schaltfläche ein Wellenform-Symbol. Die Aufnahme beginnt erst nach der Auswahl von **Mit Stimme starten** oder **Nur Textantworten**. Die App braucht dafür Mikrofonzugriff und die lokale Spracherkennung.

- Sprich ohne Weckwort. Nach einer kurzen Pause übernimmt Luczor den erkannten Beitrag in den Chat. Nach einem angefangenen Satz wie „Ich brauche einen Kombi und …“ wartet er länger. Der getippte Entwurf bleibt stehen.
- Du kannst eine Antwort unterbrechen. Mit „Stopp, höchstens achtzehntausend“ korrigierst du die Anforderung. **Stopp** allein hält die Antwort an und lässt das Mikrofon aktiv. Ein Geräusch oder „mhm“ soll die Wiedergabe nur kurz anhalten.
- **Stumm** sperrt die Aufnahme und verwirft den angefangenen Sprachbeitrag. Mit **Einschalten** hört Luczor wieder zu. **Beenden** oder „Gespräch beenden“ gibt das Mikrofon frei. Im fokussierten Gesprächsfeld funktioniert auch **Esc**.
- Beim Wechsel von Chat, Projekt, Modellroute, Zugriffsmodus oder Konto endet das Gespräch. Ein verlorenes Mikrofon oder eine überlastete Erkennung beendet es ebenfalls. Prüfe bei einem Fehler den letzten Beitrag im Verlauf, bevor du ihn wiederholst.
- Eine normale Frage, ein Nein oder eine kurze Auswahl erteilt keine Werkzeugfreigabe. Bei einem erkannten Auftrag bleiben die Rechte des Chats wirksam. Änderungen und freigabepflichtige Aufrufe bestätigst du zusätzlich am Bildschirm, auch bei Vollzugriff. **Stopp** zieht eine offene Freigabe zurück. Bereits ausgeführte Aktionen bleiben bestehen.

## Daten und Wiedergabe

Die Erkennung läuft lokal. Der vollständige erkannte Beitrag wird wie eine Chatnachricht an die gewählte Modellroute übergeben und unterliegt den bestehenden Speicher- und Synchronisierungsregeln. Vorläufige Erkennungstexte und der Abspielstand bleiben in der laufenden Sitzung. Der Gesprächsmodus erzeugt keine zusätzlichen automatischen Langzeiterinnerungen.

**Mit Stimme** gilt für dieses Gespräch. Freigegebener Antworttext geht an den konfigurierten Luczor-Sprachserver. Die Freigabe lokaler Inhalte wird bei der Wiedergabe weiter geprüft. Ohne passende Freigabe wartet Luczor bis zum Abschluss oder zeigt die Antwort ausschließlich als Text. **Nur Textantworten** vermeidet die automatische Sprachausgabe. Für rein lokale Verarbeitung müssen zusätzlich die lokale Modellroute und die gewünschten Synchronisierungseinstellungen gewählt sein.

Als sicher abgespielt zählt nur der vollständig beendete Audioabschnitt. Der Chat zeigt den Text weiter an. Bei einer Unterbrechung wird dem Modell innerhalb des Gesprächs nur der bestätigte Anfang mit einem Unterbrechungshinweis übergeben. Das sagt nichts darüber aus, ob jemand den Ton tatsächlich gehört hat.

## Pausen und lange Beiträge

Nach etwa 200 ms Ruhe kann die lokale Erkennung schon mit dem letzten Abschnitt beginnen. Wenn du weitersprichst, verfällt die vorläufige Fassung. Erst der abgeschlossene Beitrag geht an den Chat. Meist reichen 450 ms Pause. Für längere Aussagen wartet Luczor bis etwa 740 ms, bei einem erkennbar unvollständigen Satz bis zu 1,2 Sekunden. Die Zeiten beginnen beim letzten erkannten Sprachblock. Die Verarbeitung kann länger dauern.

Ab acht Sekunden nutzt Luczor eine Sprechpause für einen internen Schnitt. Spätestens nach 15 Sekunden beginnt ein neuer Aufnahmeabschnitt. Die App fügt die Abschnitte zu einem Beitrag zusammen. Sehr lange Pausen können weiterhin einen neuen Beitrag beginnen. Prüfe Zahlen, Einheiten, Namen und Verneinungen im angezeigten Text. Wird eine Wiederholung ohne vorherigen Gesprächsbeitrag verlangt, fragt Luczor nach dem Bezug.

Bei freigegebener Sprachausgabe kann bereits der erste abgeschlossene Satz oder Teilsatz wiedergegeben werden. Für die erste WAV-Datei im Gespräch wird bei eindeutigem Mono-PCM-Format der stille Vorlauf bis auf mindestens 60 ms gekürzt. Weitere Abschnitte und das normale Vorlesen bleiben unverändert.

## Native Beschleunigung

Der mitgelieferte CPU-Decoder kann unter Windows und Linux auf x86-64 zur Laufzeit AVX2-Rechenkerne auswählen. Voraussetzung sind CMake ab 3.19 und die unterstützten CPU- und Betriebssystemfunktionen. Der portable Pfad bleibt erhalten. Für einen Vergleich lässt sich mit `LUCZOR_WHISPER_PORTABLE=1` vor dem Prozessstart der portable Pfad erzwingen.

Das Paket `whisper-rs-sys` beobachtet den CMake-Hook bei vorhandenen Cargo-Builds nicht selbst. Bei einem alten lokalen Cache oder nach einer Änderung unter `src-tauri/voice-simd` die betroffene Abhängigkeit vor dem nächsten Build aus dem Ordner `app` erneuern. Der folgende Aufruf betrifft nur generierte Dateien dieser Abhängigkeit im Release-Profil. Für einen Entwicklungsbuild `--profile dev` verwenden. Die Build-Workflows berücksichtigen die neuen Dateien im Cache-Schlüssel.

```powershell
cargo clean --manifest-path src-tauri/Cargo.toml --profile release -p whisper-rs-sys
```

## Prüfung ohne echtes Mikrofon

Die Prüfansicht unter `/tests/fixtures/voice-input.html?conversation` im lokalen Vite-Server verwendet die Originalsteuerung und den Web-Audio-Eingang. Sie ersetzt die Tonquelle, Transkription und Antworten. Sie löst keine Modellanfrage aus.

```powershell
.\node_modules\.bin\vitest.CMD run tests/unit/conversation tests/unit/dialogContext tests/unit/progressiveCommentary tests/unit/serverSpeak tests/unit/speechSource tests/unit/agentAutoExecution
```

Der native Offline-Test und die Herkunft der synthetischen Tonproben sind in [tests/fixtures/conversation-audio](../tests/fixtures/conversation-audio/README.md) dokumentiert.

## Zeiten auswerten

Bei aktiviertem Chat-Debugging liefert `conversation.timing` je Laufkennung die Phase und die relative Dauer in Millisekunden. Diese Ereignisse enthalten keine Aufnahme oder Transkription. Die übrigen Debugdaten des Chats können Inhalte enthalten. Geräteprüfungen deshalb mit erfundenen Testdaten durchführen.

| Phase          | Beginn                                                             | Ende                                             |
| -------------- | ------------------------------------------------------------------ | ------------------------------------------------ |
| `transcript`   | Letzter erkannter Sprachblock                                      | Finaler Beitrag nach Ende der Sprechpause        |
| `model`        | Letzter Sprachblock                                                | Aufruf des Chat-Agenten nach Kontextaufbereitung |
| `first_text`   | Letzter Sprachblock                                                | Erster darstellbarer Text im Chat                |
| `speech_ready` | Letzter Sprachblock                                                | Start der Vorbereitung der Sprachausgabe        |
| `tts_request`  | Letzter Sprachblock                                                | Erster freigegebener Abschnitt zum Sprachserver  |
| `tts_audio`    | Letzter Sprachblock                                                | Erster Audioclip nach Prüfung und Vorlaufkürzung |
| `playback`     | Letzter Sprachblock                                                | Erstes Wiedergabeereignis des Audioplayers       |
| `pause`        | Geschätzter Beginn eines Einwurfs aus den bestätigten Audioblöcken | Pausenaufruf am laufenden Player                 |

Alle Zeiten außer `pause` sind kumulativ und werden pro Antwort einmal erfasst. Der Pausenwert wird pro Einwurf erfasst. Playerereignisse messen keine akustische Stille im Raum.

## Geräteabnahme

Je Gerät separat mit Headset und Lautsprecher prüfen. Kalte Starts, externe Modelle und Werkzeuglaufzeiten getrennt ausweisen.

1. Bei warmem Modell 100 kurze Fragen stellen. Mindestens 95 sollen vollständig ankommen. Vom letzten Wort bis zur ersten hörbaren inhaltlichen Antwort gelten 1,5 Sekunden im Median und 2,5 Sekunden im 95. Perzentil als Ziele.
2. 50-mal in eine laufende Antwort sprechen. Mindestens 48 Korrekturen müssen vollständig ankommen. Im 95. Perzentil soll der alte Ton nach höchstens 350 Millisekunden still sein. Bei 50 reinen Wiedergaben darf kein eigener Beitrag entstehen.
3. In 20 Dialogen den Preis von 20.000 auf höchstens 18.000 Euro korrigieren, eine Sitzplatzfrage mit „Fünf“ beantworten und den Stand zusammenfassen lassen. Mindestens 19 richtige Zusammenfassungen. Fehlt die Bezugsfrage, soll Luczor nachfragen. Keine unerlaubten oder doppelten Ausführungen.
4. Eine ausstehende Bestätigung in einem Testprojekt abbrechen. Dann während eines Beitrags Chat und Anbieter wechseln, die Stummschaltung testen und das Mikrofon trennen. Keine späten Nachrichten, keine weitere Wiedergabe und keine Übernahme in die nächste Sitzung.
5. Unter Windows und Linux zusätzlich entzogene Freigaben, Zeitüberschreitungen und einen nicht erreichbaren Sprachserver prüfen. Bei unerlaubter Ausführung oder Datenübernahme den Versuch sofort beenden. Für einen späteren Stimmenvergleich sind je sechs verdeckte Dialogpaare mit fünf Personen vorgesehen. Die alternative Stimme braucht mindestens 20 von 30 Stimmen und muss die Zeitziele erreichen.
