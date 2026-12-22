# Warum das lokale Modell den Browser nicht für Recherche nutzen konnte

_Stand: 2026-12-22 · Grundlage: Code (`app/src`, `app/src-tauri`), gespeicherte Chats und Tool-Statistik dieses Geräts._

## Kurzfassung

Weder das Modell noch RAM oder VRAM waren die Ursache. Es gab fünf Hindernisse:

| #   | Ursache                                                                                                                                 | Behoben durch                                                          |
| --- | --------------------------------------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------- |
| 1   | Der interne Browser verlangte einen lokalen Projektordner. Ein „Chat ohne Projekt" hat keinen.                                          | Eigene Browser-Freigabe je Chat-Lauf                                   |
| 2   | Der Browser verlangte zusätzlich ein geprüftes Serverkonto (`captureWorkflowAccess`).                                                   | Gleiche Freigabe, ohne Serverkonto                                     |
| 3   | Im normalen Chat gab es keine Websuche. `research_search`/`research_read` existieren nur in der Deep-Recherche.                         | Neue Werkzeuge `web_search` und `web_read`                             |
| 4   | Startete WebView2 langsamer als 3 Sekunden, brach `browser_open` ab. Danach war derselbe Aufruf im Lauf gesperrt.                       | 12 Sekunden Startzeit, eigener Fehlercode, Wiederholung wieder möglich |
| 5   | Eine Linkliste scheiterte auf jeder Seite mit mehreren Links (`browser_target_ambiguous`). Davon war auch die Deep-Recherche betroffen. | Ein Scan darf mehrere Elemente auflisten                               |

Belege aus `luczor.tool-usage.json`: `browser_open` 12 Fehler bei 15 Aufrufen, `browser_dom_scan` 20 Fehler bei 30 Aufrufen. In einem Chat nennt das Modell den fehlenden Ordner selbst als Grund.

### Korrekturen gegenüber der ersten Fassung

- **Nicht alle 12 Fehler stammen vom fehlenden Ordner.** Die Fehlschläge dauerten im Mittel rund 1,7 Sekunden. Ein fehlender Ordner fällt sofort auf. Ein Chat nennt zudem einen anderen Fehlercode (`workflow_browser_host_boundary_unavailable`).
- **`browser_panel_host_unavailable` hatte eine andere Ursache.** Das Hauptfenster war immer als Ausweichziel vorgesehen. Der Fehler entstand nur, wenn sich Luczor ein bereits geschlossenes Playground-Fenster gemerkt hatte.
- **Die native Freigabe gilt je Lauf, nicht je Chat.** Eine einmalige Freigabe für den ganzen Chat ist damit nicht möglich und wurde nicht gebaut.
- Dass der 3-Sekunden-Abbruch auf diesem Gerät durch hohe Last ausgelöst wurde, ist eine Vermutung und nicht nachgewiesen.

### Fund beim Test auf dem Gerät

Die fünfte Ursache fiel erst im echten WebView2 auf. `browser_dom_scan` verlangte, dass ein Selektor genau ein Element trifft. `research_search` und `research_read` suchen Links mit dem Selektor `a` und mussten deshalb auf jeder Seite mit mehreren Links abbrechen. Die bisherigen Tests bildeten den Browser nach und zeigten das nicht. Ob auch das Modell im Chat daran gescheitert ist, lässt sich aus den gespeicherten Daten nicht ablesen.

## Was umgesetzt wurde

### Stufe A: Websuche und Lesen im normalen Chat

- `web_search {query}` öffnet die DuckDuckGo-HTML-Seite im internen Browser und liefert bis zu zehn Treffer mit Titel, Adresse und Textauszug.
- `web_read {url, offset?, snapshot_id?, max_chars?}` liest eine öffentliche Seite und liefert Text, Titel, Datum und Links. Lange Seiten werden in Teilen gelesen.
- Beide öffnen und schließen die Seite selbst. Hat der Lauf bereits selbst eine Seite geöffnet, wird sie mitbenutzt und bleibt offen.
- Lokale Adressen, Intranet, `file://` und Adressen mit Zugangsdaten werden abgelehnt, auch nach einer Weiterleitung.
- Verlangt die Suchmaschine eine Bestätigung, meldet `web_search` das als `web_search_blocked`. Luczor umgeht die Abfrage nicht. Der Nutzer kann sie im Browser selbst erledigen.
- Ein fehlgeschlagener Abruf darf wiederholt werden. Nach drei (`web_search`) oder fünf (`web_read`) Fehlschlägen in Folge pausiert das Werkzeug für den Lauf.
- Bei Rechercheaufträgen stehen beide Werkzeuge vorn in der Auswahl. Das Modell muss sie nicht erst suchen. Passt kein anderes Werkzeug besser, werden sie auch ohne Stichwort wie „Internet" angeboten.
- Das Leseergebnis fordert das Modell auf, die gelesene Adresse als Quelle zu nennen.

Code: [web.ts](../src/services/tools/web.ts), [webReads.ts](../src/services/tools/webReads.ts), [focusedTools.ts](../src/services/inference/focusedTools.ts), [agent.ts](../src/services/agent.ts), [toolRecovery.ts](../src/services/tools/toolRecovery.ts)

### Stufe B: Browser ohne Projektordner

- Ein Chat ohne bereiten Ordner bekommt je Lauf eine native Freigabe mit einem privaten Verzeichnis unter `chat-browser` im lokalen Luczor-Datenordner. Sie endet mit dem Lauf oder mit dem Schließen der letzten Seite.
- Ein Chat mit Ordner nutzt weiter seinen Ordner.
- `project_path` bleibt ohne Ordner gesperrt und meldet `workspace_not_bound`.
- Terminal und Modellaufgaben bleiben an einen Ordner gebunden.

Code: [chatBrowserScope.ts](../src/services/tools/chatBrowserScope.ts), [toolSessionCoordinator.ts](../src/services/tools/toolSessionCoordinator.ts), [browser.ts](../src/services/tools/browser.ts)

### Stufe C: Robusterer Browser

- WebView2 hat 12 statt 3 Sekunden zum Starten. Ein Abbruch heißt jetzt `workflow_browser_start_timeout`.
- Scheitert der Start, bevor eine Seite geladen wurde, gilt der Aufruf als nicht ausgeführt und darf wiederholt werden.
- Ein Scan mit Selektor listet alle passenden Elemente auf oder liefert eine leere Liste. Klicken, Ausfüllen und Lesen verlangen weiterhin genau ein Ziel.
- Ein geschlossenes Playground-Fenster wird vergessen. Der Browser öffnet sich dann im Hauptfenster.

Code: [workflow_browser.rs](../src-tauri/src/commands/workflow_browser.rs), [workflow_browser_script.js](../src-tauri/src/commands/workflow_browser_script.js), [browser_panel.rs](../src-tauri/src/commands/browser_panel.rs), [chat_playground.rs](../src-tauri/src/commands/chat_playground.rs)

## Was unverändert bleibt

- Im Modus „Handeln" braucht jeder Aufruf eine Freigabe. Im Modus „Beobachten" sind beide Werkzeuge gesperrt.
- Gelesene Seiteninhalte gehen nicht an externe Modelle.
- Die native Prüfung der Freigaben wurde nicht gelockert.

## Geprüft

- Isolierter Live-Test im echten WebView2 dieses Geräts (`scripts/test-research-native.ps1 -LivePublic`): Freigabe ohne Projektordner, öffentliche Seite lesen, DuckDuckGo-Suche mit 30 Treffer-Links.
- Installiertes Qwen3 14B mit dem echten Systemprompt und der Werkzeugauswahl der App, Treffer und Seiteninhalt vorgegeben: Es ruft bei Recherchefragen `web_search` und danach `web_read` auf, antwortet aus dem gelesenen Text und nennt die Adresse. Bei einer Begrüßung sucht es nicht.
- **Nicht geprüft:** ein kompletter Chat mit dem lokalen Modell in der installierten App. Dafür ist ein neuer Build nötig.

## Bekannte Grenzen

- **Zwei Chats gleichzeitig:** Es gibt nur einen internen Browser. Nutzen zwei Läufe zugleich `browser_*`, können sie sich gegenseitig blockieren, bis einer abgebrochen wird. Das war schon vorher so. `web_search` und `web_read` sperren dabei weder Projekt noch Desktop.
- **Verzeichnisse bleiben liegen:** Jeder Lauf ohne Ordner hinterlässt ein kleines Verzeichnis unter `chat-browser`. Ein automatisches Aufräumen gibt es noch nicht.
- **Kein Text aus PDF und Video:** `web_read` meldet dafür `web_page_empty`.
- **Linux:** Die längere Startzeit gilt nur für Windows.
