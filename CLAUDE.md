# CLAUDE.md – UnderConstructionSite (feh.re)

Cloudflare Worker `underconstruction`, liefert die Startseite von feh.re: Balken, Typewriter, Besucherzähler, Snake mit Bestenliste und `/admin`.

## Deploy – Vorsicht
- **Ein Push auf `main` geht sofort live** (Cloudflare Workers Builds, nach ca. 40–70 s). Vor jedem Push Julians Okay einholen.
- Danach live prüfen. Die Seite hat keine Cache-Header, deshalb braucht der Browser ein hartes Neuladen (Strg+Shift+R).

## Aufbau
- Alles steckt in `index.js`:
  - Snake-Kern `createSnakeCore()` (läuft im Worker und im Browser)
  - HTML der Seite (`HTML` → `PAGE_HTML`) und `ADMIN_HTML`
  - Durable Object `Counter` (SQLite, Binding `COUNTER`, Instanz `"global"`)
  - Router in `fetch` am Dateiende
- `butter-chicken.html`: Rezeptseite unter `/butter-chicken`, wird in `index.js` als Text importiert
  - CSS, Schriften und Foto liegen in `public/butter-chicken-assets/` (Static Assets, `assets` in `wrangler.json`). Alles in `public/` ist öffentlich.
  - Nach Änderungen an Klassen, `butter-chicken.css` oder `tailwind.config.js` das CSS neu bauen, sonst fehlen Stile: `npx tailwindcss@3.4.17 -i butter-chicken.css -o public/butter-chicken-assets/style.css --minify`
- API-Routen:
  - `/api/visit`, `/api/config`, `/api/leaderboard`
  - `/api/game/start`, `/api/game/finish`, `/api/score`
  - `/admin/login`, `/admin/logout`, `/api/admin/*`
- Runden prüft der Server: `start` vergibt seed und tickMs, `finish` spielt die Züge mit `snakeCore.replay` nach und prüft die Spielzeit. Das Frontend darf keine Punkte melden, die der Server nicht selbst nachrechnen kann.
- Secret `ADMIN_PASSWORD` liegt als Worker-Secret bei Cloudflare, nicht im Repo.

## Stolperfallen
- Der Snake-Kern wird per `createSnakeCore.toString()` in die Seite gesetzt. wrangler (esbuild `keep_names`) fügt dabei `__name(...)`-Aufrufe ein. Deshalb steht davor ein leerer `__name`-Ersatz. **Nicht entfernen**, sonst bricht das ganze Seitenskript ab (`__name is not defined`).
- Code im Snake-Kern muss im Worker und im Browser laufen: keine Closures auf äußere Variablen, keine Browser- oder Worker-APIs.

## Testen
- Lokal: `npx wrangler dev`, die Seite läuft dann auf http://localhost:8787 mit lokalem DO-Zustand in `.wrangler/`.
- Im Browser per Playwright-MCP (Chromium) die Konsole auf Fehler prüfen und Snake einmal starten.
