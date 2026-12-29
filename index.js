import BUTTER_CHICKEN_HTML from "./butter-chicken.html";

import { DurableObject } from "cloudflare:workers";

// Spielfeld 14 x 14 = 196 Felder, Start mit 3 Segmenten -> maximal 193 Punkte.
// Alles darüber kann nicht gespielt worden sein.
const MAX_SCORE = 14 * 14 - 3;

// ---------------------------------------------------------------------------
// Snake-Kern: die komplette Spiellogik ohne DOM. Der Server nutzt ihn zum
// Nachspielen eingereichter Runden, und derselbe Quelltext wird beim Ausliefern
// in die Seite eingesetzt (siehe PAGE_HTML). Browser und Server rechnen dadurch
// garantiert identisch. Keine Backticks/"${" verwenden und nichts von außen
// referenzieren, weil der Quelltext per toString() übertragen wird.
// ---------------------------------------------------------------------------
function createSnakeCore() {
  var N = 14;
  var DIRS = { up: [0, -1], down: [0, 1], left: [-1, 0], right: [1, 0] };
  function hasDir(d) { return Object.prototype.hasOwnProperty.call(DIRS, d); }

  // mulberry32: kleiner, deterministischer Zufallsgenerator aus einem 32-Bit-Seed
  function makeRng(seed) {
    var a = seed >>> 0;
    return function () {
      a = (a + 0x6D2B79F5) >>> 0;
      var t = a;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }
  // Futter auf ein zufälliges freies Feld; false, wenn das Feld voll ist (gewonnen)
  function placeFood(g) {
    var taken = new Uint8Array(N * N);
    for (var i = 0; i < g.snake.length; i++) taken[g.snake[i].y * N + g.snake[i].x] = 1;
    var free = [];
    for (var c = 0; c < N * N; c++) if (!taken[c]) free.push(c);
    if (!free.length) { g.food = null; return false; }
    var pick = free[Math.floor(g.rand() * free.length)];
    g.food = { x: pick % N, y: Math.floor(pick / N) };
    return true;
  }
  function newGame(seed) {
    var g = {
      rand: makeRng(seed),
      snake: [{ x: 5, y: 7 }, { x: 4, y: 7 }, { x: 3, y: 7 }],
      dir: { x: 1, y: 0 },
      food: null, score: 0, tick: 0, over: false, won: false
    };
    placeFood(g);
    return g;
  }
  // Ein Spielzug. d = neue Richtung für diesen Zug oder null.
  function step(g, d) {
    if (g.over) return 'over';
    if (d) {
      if (!hasDir(d)) return 'invalid';
      var v = DIRS[d];
      if (v[0] === -g.dir.x && v[1] === -g.dir.y) return 'invalid'; // keine 180°-Wende
      g.dir = { x: v[0], y: v[1] };
    }
    g.tick++;
    var head = { x: g.snake[0].x + g.dir.x, y: g.snake[0].y + g.dir.y };
    var dead = head.x < 0 || head.y < 0 || head.x >= N || head.y >= N;
    for (var i = 0; i < g.snake.length && !dead; i++) {
      if (g.snake[i].x === head.x && g.snake[i].y === head.y) dead = true;
    }
    if (dead) { g.over = true; return 'dead'; }
    g.snake.unshift(head);
    if (g.food && head.x === g.food.x && head.y === g.food.y) {
      g.score++;
      if (!placeFood(g)) { g.over = true; g.won = true; return 'won'; }
    } else {
      g.snake.pop();
    }
    return 'ok';
  }
  // Spielt eine Runde aus Seed + Zügen [[zug, richtung], ...] bis zum Ende nach.
  function replay(seed, moves, maxTicks) {
    var g = newGame(seed);
    var mi = 0;
    while (!g.over) {
      if (g.tick >= maxTicks) return { error: 'game too long' };
      var d = null;
      if (mi < moves.length && moves[mi][0] === g.tick) { d = moves[mi][1]; mi++; }
      if (step(g, d) === 'invalid') return { error: 'invalid move' };
    }
    if (mi !== moves.length) return { error: 'moves after game end' };
    return { score: g.score, ticks: g.tick, won: g.won };
  }
  return { N: N, DIRS: DIRS, newGame: newGame, step: step, replay: replay };
}
const snakeCore = createSnakeCore();

// Regeln für eingereichte Runden
const GAME_TTL_MS = 60 * 60 * 1000;          // eine Runde muss binnen 60 min eingereicht werden
const CLAIM_TTL_MS = 30 * 60 * 1000;         // Leaderboard-Eintrag binnen 30 min nach Rundenende
const MAX_PAUSES = 5;                        // mehr Pausen -> Runde zählt nicht
const RATE_LIMIT_WINDOW_MS = 10 * 60 * 1000; // Spam-Bremse: höchstens ...
const RATE_LIMIT_MAX_STARTS = 60;            // ... 60 Rundenstarts pro IP in 10 min
const MAX_FINISH_BODY_BYTES = 2 * 1024 * 1024;
const VALID_DIRS = new Set(["up", "down", "left", "right"]);

// Hinweis: Das Client-Script unten nutzt bewusst keine Backticks und kein "${...}",
// damit es sicher in diesem Template-Literal stehen kann.
const HTML = `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Im Aufbau | feh.re</title>
  <style>
    :root {
      --bg: #0f172a;
      --card: #1e293b;
      --text: #f8fafc;
      --muted: #94a3b8;
      --yellow: #facc15;
      --track: #334155;
    }
    * { box-sizing: border-box; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      background-color: var(--bg);
      color: var(--text);
      display: flex;
      align-items: center;
      justify-content: center;
      min-height: 100vh;
      margin: 0;
      padding: 1rem;
      text-align: center;
    }
    .card {
      width: 100%;
      max-width: 420px;
      background-color: var(--card);
      border-radius: 12px;
      box-shadow: 0 10px 25px rgba(0,0,0,0.3);
      overflow: hidden;
    }
    .stripes {
      height: 14px;
      background: repeating-linear-gradient(
        -45deg, var(--yellow) 0 14px, #111827 14px 28px);
      background-size: 39.6px 100%;
      animation: slide 1.2s linear infinite;
    }
    @keyframes slide { to { background-position: 39.6px 0; } }
    .content { padding: 2rem 2rem 2.2rem; }
    h1 { margin: 0 0 .6rem; font-size: 1.8rem; }
    .emoji {
      display: inline-block;
      cursor: pointer;
      user-select: none;
      transition: transform .2s;
    }
    .emoji:hover { transform: rotate(-12deg) scale(1.15); }
    p { color: var(--muted); line-height: 1.5; margin: 0 0 1.4rem; }
    .progress-head {
      display: flex;
      justify-content: space-between;
      font-size: .85rem;
      color: var(--muted);
      margin-bottom: .4rem;
    }
    .track {
      height: 12px;
      background: var(--track);
      border-radius: 999px;
      overflow: hidden;
    }
    .bar {
      height: 100%;
      width: 0%;
      border-radius: 999px;
      background: linear-gradient(90deg, #f59e0b, var(--yellow));
      transition: width .6s ease-out;
    }
    .status {
      min-height: 1.5em;
      margin: .9rem 0 0;
      font-size: .9rem;
      color: var(--muted);
      font-family: ui-monospace, SFMono-Regular, Menlo, monospace;
    }
    .caret {
      display: inline-block;
      width: .5ch;
      border-right: 2px solid var(--yellow);
      margin-left: 2px;
      animation: blink 1s steps(1) infinite;
    }
    @keyframes blink { 50% { border-color: transparent; } }
    .hint { margin: 1.4rem 0 0; font-size: .75rem; opacity: .6; }
    .visitors {
      margin: .5rem 0 0;
      font-size: .8rem;
      color: var(--muted);
      opacity: 0;
      transition: opacity .6s ease;
    }
    .visitors.show { opacity: 1; }
    .visitors b { color: var(--yellow); font-variant-numeric: tabular-nums; }

    /* Snake */
    #game { display: none; margin-top: 1.4rem; }
    #game.open { display: block; }
    #board {
      display: block;
      margin: 0 auto;
      width: 100%;
      max-width: 280px;
      aspect-ratio: 1;
      background: #0b1220;
      border: 2px solid var(--track);
      border-radius: 8px;
      touch-action: none;
    }
    .score { margin: .6rem 0 .2rem; font-size: .85rem; color: var(--muted); }
    .game-note { min-height: 1.1em; margin: 0 0 .3rem; font-size: .72rem; color: var(--muted); }
    .pad {
      display: grid;
      grid-template-columns: repeat(3, 48px);
      grid-template-rows: repeat(2, 44px);
      gap: 6px;
      justify-content: center;
      margin-top: .5rem;
    }
    .pad button {
      background: var(--track);
      color: var(--text);
      border: 0;
      border-radius: 8px;
      font-size: 1.1rem;
      cursor: pointer;
    }
    .pad button:active { background: #475569; }
    .pad .up { grid-column: 2; grid-row: 1; }
    .pad .left { grid-column: 1; grid-row: 2; }
    .pad .down { grid-column: 2; grid-row: 2; }
    .pad .right { grid-column: 3; grid-row: 2; }
    .close {
      margin-top: .8rem;
      background: none;
      border: 0;
      color: var(--muted);
      font-size: .8rem;
      text-decoration: underline;
      cursor: pointer;
    }

    /* Leaderboard */
    .lb-panel {
      margin-top: 1rem;
      text-align: left;
      background: #0b1220;
      border: 1px solid var(--track);
      border-radius: 8px;
      padding: .7rem .8rem;
    }
    .lb-head {
      display: flex;
      justify-content: space-between;
      align-items: center;
      font-size: .85rem;
      margin-bottom: .4rem;
    }
    .lb-gear {
      background: none;
      border: 0;
      color: var(--muted);
      cursor: pointer;
      font-size: .95rem;
      line-height: 1;
      padding: .1rem .3rem;
    }
    .lb-gear:hover { color: var(--text); }
    .lb-list { list-style: none; margin: 0; padding: 0; font-size: .82rem; }
    .lb-empty { color: var(--muted); padding: .2rem 0; }
    .lb-row {
      display: flex;
      gap: .5rem;
      padding: .2rem 0;
      border-top: 1px solid var(--track);
    }
    .lb-row:first-child { border-top: 0; }
    .lb-rank { color: var(--muted); width: 1.4rem; flex: none; }
    .lb-name { flex: 1; overflow: hidden; text-overflow: ellipsis; white-space: nowrap; }
    .lb-score { color: var(--yellow); font-variant-numeric: tabular-nums; }
    .lb-form {
      margin-top: .7rem;
      background: #0b1220;
      border: 1px solid var(--track);
      border-radius: 8px;
      padding: .7rem .8rem;
      text-align: left;
    }
    .lb-form-text { color: var(--text); font-size: .82rem; margin: 0 0 .5rem; }
    .lb-input {
      width: 100%;
      background: var(--track);
      border: 0;
      border-radius: 6px;
      color: var(--text);
      padding: .45rem .6rem;
      font-size: .85rem;
      margin-bottom: .5rem;
    }
    .lb-form-actions { display: flex; gap: .5rem; }
    .lb-form-actions button {
      flex: 1;
      border: 0;
      border-radius: 6px;
      padding: .45rem .5rem;
      font-size: .8rem;
      cursor: pointer;
    }
    .lb-yes { background: var(--yellow); color: #111827; font-weight: 600; }
    .lb-no { background: var(--track); color: var(--text); }

    @media (prefers-reduced-motion: reduce) {
      .stripes, .caret { animation: none; }
      .bar { transition: none; }
    }
  </style>
</head>
<body>
  <div class="card">
    <div class="stripes"></div>
    <div class="content">
      <h1><span class="emoji" id="egg" title="Klick mich">🚧</span> Under Construction</h1>
      <p>Hier entsteht gerade etwas Neues. Schau bald wieder vorbei!</p>

      <div class="progress-head"><span>Aufbau</span><span id="pct">0 %</span></div>
      <div class="track"><div class="bar" id="bar"></div></div>
      <div class="status"><span id="msg"></span><span class="caret"></span></div>

      <div id="game">
        <canvas id="board" width="280" height="280"></canvas>
        <div class="score" id="score">Punkte: 0</div>
        <div class="game-note" id="gameNote"></div>
        <div class="pad">
          <button class="up" data-d="up" aria-label="hoch">▲</button>
          <button class="left" data-d="left" aria-label="links">◀</button>
          <button class="down" data-d="down" aria-label="runter">▼</button>
          <button class="right" data-d="right" aria-label="rechts">▶</button>
        </div>

        <div class="lb-panel">
          <div class="lb-head">
            <span>🏆 Bestenliste</span>
            <button class="lb-gear" id="lbGear" title="Leaderboard-Einstellungen" aria-label="Leaderboard-Einstellungen">⚙</button>
          </div>
          <ol class="lb-list" id="lbList"><li class="lb-empty">Lädt …</li></ol>
        </div>

        <div class="lb-form" id="lbForm" hidden>
          <p class="lb-form-text" id="lbFormText">Im Leaderboard erscheinen?</p>
          <input class="lb-input" id="lbNickname" maxlength="20" placeholder="Dein Name">
          <div class="lb-form-actions">
            <button class="lb-yes" id="lbOptIn">Ja, zeig mich</button>
            <button class="lb-no" id="lbOptOut">Lieber nicht</button>
          </div>
        </div>

        <button class="close" id="close">Spiel schließen</button>
      </div>

      <p class="hint">Tipp: Klick auf die 🚧 …</p>
      <p class="visitors" id="visitors" hidden>Du bist Besucher Nr. <b id="count"></b></p>
    </div>
    <div class="stripes"></div>
  </div>

  <script>
  /*SNAKE_CORE*/
  (function () {
    // ---- Besucherzähler ----
    // Pro Browser-Sitzung wird nur einmal gezählt (Reload zählt nicht doppelt).
    function animateCount(el, to, duration) {
      var start = null;
      function frame(ts) {
        if (!start) start = ts;
        var p = Math.min(1, (ts - start) / duration);
        var eased = 1 - Math.pow(1 - p, 3);
        el.textContent = Math.round(to * eased).toLocaleString('de-DE');
        if (p < 1) requestAnimationFrame(frame);
      }
      requestAnimationFrame(frame);
    }
    (function () {
      var countedAlready = false;
      try { countedAlready = sessionStorage.getItem('counted') === '1'; } catch (e) {}
      var visitorsEl = document.getElementById('visitors');
      function showVisitors(d, animate) {
        if (!d || typeof d.count !== 'number') return;
        var countEl = document.getElementById('count');
        if (animate) animateCount(countEl, d.count, 900);
        else countEl.textContent = d.count.toLocaleString('de-DE');
        visitorsEl.hidden = false;
        requestAnimationFrame(function () { visitorsEl.classList.add('show'); });
      }
      // Anzeige: aktueller Stand, zählt nicht mit
      fetch('/api/visit').then(function (r) { return r.json(); })
        .then(function (d) { showVisitors(d, true); })
        .catch(function () {});

      // Zählen: erst bei echter Interaktion, und nur einmal pro Sitzung
      if (countedAlready) return;
      var EVENTS = ['pointerdown', 'keydown', 'touchstart', 'scroll'];
      var done = false;
      function countVisit() {
        if (done) return;
        done = true;
        EVENTS.forEach(function (ev) { window.removeEventListener(ev, countVisit, true); });
        fetch('/api/visit', { method: 'POST' })
          .then(function (r) { return r.json(); })
          .then(function (d) {
            showVisitors(d, false);
            try { sessionStorage.setItem('counted', '1'); } catch (e) {}
          })
          .catch(function () {});
      }
      EVENTS.forEach(function (ev) {
        window.addEventListener(ev, countVisit, { capture: true, passive: true });
      });
    })();

    // ---- Fortschrittsbalken ----
    var bar = document.getElementById('bar');
    var pctEl = document.getElementById('pct');
    var pct = 0;
    function setPct(v) {
      pct = v;
      bar.style.width = v + '%';
      pctEl.textContent = v + ' %';
    }
    setTimeout(function () { setPct(63); }, 300);
    setInterval(function () {
      if (pct < 99) setPct(pct + 1);
    }, 6000);

    // ---- Typewriter ----
    var lines = [
      'Schrauben festziehen …',
      'Kaffee kochen …',
      'Pixel polieren …',
      'Bagger tanken …',
      'Server streicheln …',
      'Fast fertig. Wirklich. …'
    ];
    var msg = document.getElementById('msg');
    var li = 0, ci = 0, deleting = false;
    function tick() {
      var full = lines[li];
      if (!deleting) {
        ci++;
        msg.textContent = full.slice(0, ci);
        if (ci === full.length) { deleting = true; return setTimeout(tick, 1400); }
        return setTimeout(tick, 60);
      }
      ci--;
      msg.textContent = full.slice(0, ci);
      if (ci === 0) { deleting = false; li = (li + 1) % lines.length; return setTimeout(tick, 300); }
      setTimeout(tick, 25);
    }
    tick();

    // ---- Spielkonfiguration (Fallback, falls der Server keine Runde vergeben kann) ----
    var snakeTickMs = 140;
    fetch('/api/config').then(function (r) { return r.json(); })
      .then(function (d) { if (d && d.snakeTickMs) snakeTickMs = d.snakeTickMs; })
      .catch(function () {});

    // ---- Leaderboard: Hilfsfunktionen ----
    var LB_KEY = 'snakeLbPrefs';
    var CID_KEY = 'snakeClientId';
    function getClientId() {
      try {
        var id = localStorage.getItem(CID_KEY);
        if (!id) {
          id = (crypto.randomUUID ? crypto.randomUUID() : (Date.now() + '-' + Math.random().toString(16).slice(2)));
          localStorage.setItem(CID_KEY, id);
        }
        return id;
      } catch (e) { return 'temp-' + Math.random().toString(16).slice(2); }
    }
    function getPrefs() {
      try { var raw = localStorage.getItem(LB_KEY); return raw ? JSON.parse(raw) : null; } catch (e) { return null; }
    }
    function setPrefs(p) { try { localStorage.setItem(LB_KEY, JSON.stringify(p)); } catch (e) {} }
    function postJson(path, body) {
      return fetch(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body || {})
      }).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (d) { return { ok: r.ok, data: d || {} }; });
      });
    }

    function renderLeaderboard(entries) {
      var list = document.getElementById('lbList');
      list.innerHTML = '';
      if (!entries || !entries.length) {
        var empty = document.createElement('li');
        empty.className = 'lb-empty';
        empty.textContent = 'Noch keine Einträge.';
        list.appendChild(empty);
        return;
      }
      entries.forEach(function (e, i) {
        var row = document.createElement('li');
        row.className = 'lb-row';
        var rank = document.createElement('span'); rank.className = 'lb-rank'; rank.textContent = (i + 1) + '.';
        var name = document.createElement('span'); name.className = 'lb-name'; name.textContent = e.nickname;
        var sc = document.createElement('span'); sc.className = 'lb-score'; sc.textContent = e.score;
        row.appendChild(rank); row.appendChild(name); row.appendChild(sc);
        list.appendChild(row);
      });
    }
    function loadLeaderboard() {
      fetch('/api/leaderboard').then(function (r) { return r.json(); })
        .then(function (d) { renderLeaderboard(d && d.entries); })
        .catch(function () {});
    }

    // Letzte beendete Runde: { gameId, verified: Promise<{ok, score}>, claimed }
    var lastRound = null;
    // Eintrag senden. Punkte kommen nur aus einer vom Server bestätigten Runde;
    // ohne bestätigte Runde wird nur der Name geändert bzw. der Eintrag entfernt.
    function claimScore(optIn, nickname) {
      var body = { clientId: getClientId(), nickname: nickname, optIn: optIn };
      function send(gameId) {
        if (gameId) body.gameId = gameId;
        return postJson('/api/score', body).then(function (res) {
          if (res.ok && res.data.entries) renderLeaderboard(res.data.entries);
        }).catch(function () {});
      }
      var round = lastRound;
      if (optIn && round && round.gameId && !round.claimed) {
        round.claimed = true;
        return round.verified.then(function (v) { return send(v && v.ok ? round.gameId : null); });
      }
      return send(null);
    }

    var lbForm = document.getElementById('lbForm');
    var lbFormText = document.getElementById('lbFormText');
    var lbNickname = document.getElementById('lbNickname');
    var pendingScore = 0;

    function openLbForm(mode) {
      var prefs = getPrefs();
      lbNickname.value = (prefs && prefs.nickname) || '';
      lbFormText.textContent = mode === 'settings'
        ? 'Leaderboard-Einstellungen:'
        : 'Punktzahl ' + pendingScore + ' – im Leaderboard erscheinen?';
      lbForm.hidden = false;
    }
    function closeLbForm() { lbForm.hidden = true; }

    document.getElementById('lbOptIn').addEventListener('click', function () {
      var nickname = (lbNickname.value || '').trim().slice(0, 20) || 'Anonym';
      setPrefs({ optIn: true, nickname: nickname });
      claimScore(true, nickname);
      closeLbForm();
    });
    document.getElementById('lbOptOut').addEventListener('click', function () {
      var prefs = getPrefs();
      var nickname = (prefs && prefs.nickname) || 'Anonym';
      setPrefs({ optIn: false, nickname: nickname });
      claimScore(false, nickname);
      closeLbForm();
    });
    document.getElementById('lbGear').addEventListener('click', function () {
      if (!lbForm.hidden) { closeLbForm(); return; }
      openLbForm('settings');
    });

    function handleRoundEnd(roundInfo, sc, ranked) {
      pendingScore = sc;
      lastRound = roundInfo;
      var prefs = getPrefs();
      if (prefs && prefs.optIn) {
        claimScore(true, prefs.nickname || 'Anonym');
      } else if (!prefs && sc > 0 && ranked) {
        openLbForm('gameover');
      }
      roundInfo.verified.then(loadLeaderboard);
    }

    // ---- Snake ----
    var game = document.getElementById('game');
    var canvas = document.getElementById('board');
    var ctx = canvas.getContext('2d');
    var scoreEl = document.getElementById('score');
    var noteEl = document.getElementById('gameNote');
    var N = snakeCore.N, S = canvas.width / N;
    var DIR_NAMES = { '0,-1': 'up', '0,1': 'down', '-1,0': 'left', '1,0': 'right' };
    var MAX_PAUSES = 5;
    var g = null;            // Spielzustand aus dem Snake-Kern
    var round = null;        // { gameId, tickMs, moves, pauses, ranked }
    var running = false, starting = false, paused = false;
    var pendingDir = null, loopTimer = null, countdownTimer = null, nextAt = 0, pauseStart = 0;
    var startDir = null;     // erste Eingabe, wird nach dem Rundenstart als erster Zug genutzt

    function setNote(t) { noteEl.textContent = t || ''; }
    function curDirName() { return DIR_NAMES[g.dir.x + ',' + g.dir.y]; }

    function draw(title, sub) {
      ctx.fillStyle = '#0b1220';
      ctx.fillRect(0, 0, canvas.width, canvas.height);
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      if (g) {
        if (g.food) {
          ctx.font = (S - 4) + 'px serif';
          ctx.fillText('🔩', g.food.x * S + S / 2, g.food.y * S + S / 2 + 1);
        }
        for (var i = 0; i < g.snake.length; i++) {
          ctx.fillStyle = i === 0 ? '#facc15' : '#f59e0b';
          ctx.fillRect(g.snake[i].x * S + 1, g.snake[i].y * S + 1, S - 2, S - 2);
        }
      }
      if (title) {
        ctx.fillStyle = 'rgba(15,23,42,.8)';
        ctx.fillRect(0, 0, canvas.width, canvas.height);
        ctx.fillStyle = '#f8fafc';
        ctx.font = 'bold 20px system-ui, sans-serif';
        ctx.fillText(title, canvas.width / 2, canvas.height / 2 - 10);
        if (sub) {
          ctx.font = '14px system-ui, sans-serif';
          ctx.fillText(sub, canvas.width / 2, canvas.height / 2 + 16);
        }
      }
    }

    // Neue Runde: der Server vergibt Spiel-ID, Seed (Futterpositionen) und Tempo.
    function startRound() {
      if (starting) return;
      starting = true;
      running = false;
      stopLoop();
      setNote('Neue Runde …');
      postJson('/api/game/start')
        .catch(function () { return { ok: false, data: {} }; })
        .then(function (res) {
          starting = false;
          if (!game.classList.contains('open')) return;
          var d = res.data || {};
          if (res.ok && d.gameId) {
            round = { gameId: d.gameId, tickMs: d.tickMs, moves: [], pauses: [], ranked: true };
            setNote('');
            beginRound(d.seed);
          } else {
            round = { gameId: null, tickMs: snakeTickMs, moves: [], pauses: [], ranked: false };
            setNote(d.error === 'rate limited'
              ? 'Viele Runden hintereinander – diese zählt nicht fürs Leaderboard.'
              : 'Offline – diese Runde zählt nicht fürs Leaderboard.');
            beginRound(Math.floor(Math.random() * 4294967296));
          }
        });
    }
    function beginRound(seed) {
      g = snakeCore.newGame(seed);
      pendingDir = null;
      // Richtung der Start-Eingabe übernehmen (außer 180°-Wende zur Startrichtung)
      if (startDir) {
        var sv = snakeCore.DIRS[startDir];
        if (!(sv[0] === -g.dir.x && sv[1] === -g.dir.y)) pendingDir = startDir;
        startDir = null;
      }
      paused = false;
      scoreEl.textContent = 'Punkte: 0';
      draw();
      running = true;
      nextAt = performance.now() + round.tickMs;
      schedule();
    }
    // Driftfreie Schleife: jeder Zug ist an die echte Zeit gekoppelt, damit die
    // Spieldauer exakt zur Zuganzahl passt (der Server prüft das).
    function schedule() { loopTimer = setTimeout(loop, Math.max(0, nextAt - performance.now())); }
    function stopLoop() {
      clearTimeout(loopTimer); loopTimer = null;
      clearTimeout(countdownTimer); countdownTimer = null;
    }
    function loop() {
      if (!running || paused) return;
      var d = null;
      if (pendingDir && pendingDir !== curDirName()) {
        d = pendingDir;
        round.moves.push([g.tick, d]);
      }
      pendingDir = null;
      snakeCore.step(g, d);
      scoreEl.textContent = 'Punkte: ' + g.score;
      if (g.over) { endRound(); return; }
      draw();
      nextAt += round.tickMs;
      schedule();
    }
    function endRound() {
      running = false;
      stopLoop();
      draw(g.won ? 'Gewonnen! 🏆' : 'Game over', 'Tippen / Taste für neue Runde');
      var finished = round;
      var verified;
      if (finished.gameId && finished.ranked) {
        verified = postJson('/api/game/finish', {
          gameId: finished.gameId, moves: finished.moves, pauses: finished.pauses
        }).then(function (res) {
          if (!res.ok) setNote('Runde konnte nicht bestätigt werden – zählt nicht fürs Leaderboard.');
          return { ok: res.ok, score: res.data.score };
        }).catch(function () {
          setNote('Runde konnte nicht bestätigt werden – zählt nicht fürs Leaderboard.');
          return { ok: false };
        });
      } else {
        verified = Promise.resolve({ ok: false });
      }
      handleRoundEnd({ gameId: finished.gameId, verified: verified, claimed: false }, g.score, !!(finished.gameId && finished.ranked));
    }

    // Auto-Pause, wenn der Tab in den Hintergrund geht; weiter mit 3-2-1-Countdown.
    function pauseRound() {
      if (!running) return;
      if (paused) { clearTimeout(countdownTimer); draw('Pause', 'Geht weiter, wenn du zurück bist'); return; }
      paused = true;
      stopLoop();
      pauseStart = performance.now();
      draw('Pause', 'Geht weiter, wenn du zurück bist');
    }
    function resumeRound() {
      if (!running || !paused) return;
      clearTimeout(countdownTimer);
      var n = 3;
      (function count() {
        if (!running || !paused || document.hidden) return;
        if (n === 0) {
          var ms = Math.round(performance.now() - pauseStart);
          if (round.ranked) {
            round.pauses.push([g.tick, ms]);
            if (round.pauses.length > MAX_PAUSES) {
              round.ranked = false;
              setNote('Zu viele Pausen – diese Runde zählt nicht fürs Leaderboard.');
            }
          }
          paused = false;
          draw();
          nextAt = performance.now() + round.tickMs;
          schedule();
          return;
        }
        draw(String(n), 'Weiter in …');
        n--;
        countdownTimer = setTimeout(count, 1000);
      })();
    }
    document.addEventListener('visibilitychange', function () {
      if (document.hidden) pauseRound(); else resumeRound();
    });

    function turn(d) {
      if (!Object.prototype.hasOwnProperty.call(snakeCore.DIRS, d)) return;
      // Steht das Spiel (frisch geöffnet oder nach Game over), startet die erste Eingabe die Runde.
      // Die Runde wird erst jetzt beim Server angefordert, weil er die Spieldauer ab dem Start misst.
      if (!running) {
        if (!game.classList.contains('open')) return;
        startDir = d;
        if (!starting) startRound();
        return;
      }
      if (paused) return;
      var v = snakeCore.DIRS[d];
      if (v[0] === -g.dir.x && v[1] === -g.dir.y) return; // keine 180°-Wende
      pendingDir = d;
    }
    function openGame() {
      game.classList.add('open');
      running = false;
      startDir = null;
      // Vorschau: Startposition der Schlange, Futter kommt mit dem Rundenstart
      g = snakeCore.newGame(0);
      g.food = null;
      scoreEl.textContent = 'Punkte: 0';
      setNote('');
      draw('Bereit?', 'Pfeiltaste, WASD oder Tippen zum Start');
      loadLeaderboard();
      game.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
    function closeGame() {
      game.classList.remove('open');
      running = false;
      paused = false;
      startDir = null;
      stopLoop();
      closeLbForm();
    }

    document.getElementById('egg').addEventListener('click', function () {
      if (game.classList.contains('open')) closeGame(); else openGame();
    });
    document.getElementById('close').addEventListener('click', closeGame);

    var pad = document.querySelectorAll('.pad button');
    for (var b = 0; b < pad.length; b++) {
      pad[b].addEventListener('click', function (e) { turn(e.currentTarget.getAttribute('data-d')); });
    }

    // Tastatur: Pfeile / WASD, Konami-Code öffnet das Spiel
    var keyMap = {
      ArrowUp: 'up', ArrowDown: 'down', ArrowLeft: 'left', ArrowRight: 'right',
      w: 'up', s: 'down', a: 'left', d: 'right'
    };
    var konami = ['ArrowUp','ArrowUp','ArrowDown','ArrowDown','ArrowLeft','ArrowRight','ArrowLeft','ArrowRight','b','a'];
    var kpos = 0;
    document.addEventListener('keydown', function (e) {
      if (e.key === konami[kpos]) {
        kpos++;
        if (kpos === konami.length) { kpos = 0; if (!game.classList.contains('open')) openGame(); }
      } else {
        kpos = (e.key === konami[0]) ? 1 : 0;
      }
      var d = keyMap[e.key];
      if (d && game.classList.contains('open')) { e.preventDefault(); turn(d); }
    });

    // Wischen auf dem Spielfeld
    var tx = 0, ty = 0;
    canvas.addEventListener('touchstart', function (e) {
      tx = e.touches[0].clientX; ty = e.touches[0].clientY;
      if (!running) turn('right');
    }, { passive: true });
    canvas.addEventListener('touchend', function (e) {
      var dx = e.changedTouches[0].clientX - tx;
      var dy = e.changedTouches[0].clientY - ty;
      if (Math.max(Math.abs(dx), Math.abs(dy)) < 20) return;
      if (Math.abs(dx) > Math.abs(dy)) turn(dx > 0 ? 'right' : 'left');
      else turn(dy > 0 ? 'down' : 'up');
    }, { passive: true });
  })();
  </script>
</body>
</html>`;

// Hauptseite mit eingesetztem Snake-Kern (derselbe Code, den der Server zum Nachspielen nutzt).
// wrangler bündelt mit esbuild und "keep_names", das fügt in den Quelltext Aufrufe wie
// __name(fn, "fn") ein. Im Browser gibt es __name nicht, deshalb ein leerer Ersatz davor.
const PAGE_HTML = HTML.replace(
  "/*SNAKE_CORE*/",
  () => "var __name = __name || function (f) { return f; };\n" +
    "var snakeCore = (" + createSnakeCore.toString() + ")();"
);

const ADMIN_HTML = `<!DOCTYPE html>
<html lang="de">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Admin | feh.re</title>
  <style>
    :root {
      --bg: #0f172a;
      --card: #1e293b;
      --text: #f8fafc;
      --muted: #94a3b8;
      --yellow: #facc15;
      --track: #334155;
      --danger: #f87171;
    }
    * { box-sizing: border-box; }
    body {
      font-family: system-ui, -apple-system, sans-serif;
      background-color: var(--bg);
      color: var(--text);
      margin: 0;
      padding: 1.2rem;
    }
    .wrap { max-width: 720px; margin: 0 auto; }
    h1 { font-size: 1.4rem; margin: 0 0 1.2rem; }
    h2 { font-size: 1rem; margin: 0 0 .6rem; color: var(--yellow); }
    .card {
      background: var(--card);
      border-radius: 10px;
      padding: 1.1rem 1.2rem;
      margin-bottom: 1rem;
      box-shadow: 0 6px 18px rgba(0,0,0,.25);
    }
    .row { display: flex; justify-content: space-between; align-items: center; gap: .6rem; flex-wrap: wrap; }
    .muted { color: var(--muted); font-size: .85rem; }
    input, button { font: inherit; }
    input[type="text"], input[type="password"], input[type="number"] {
      background: var(--track);
      border: 0;
      border-radius: 6px;
      color: var(--text);
      padding: .5rem .6rem;
      width: 100%;
    }
    button {
      background: var(--yellow);
      color: #111827;
      font-weight: 600;
      border: 0;
      border-radius: 6px;
      padding: .5rem .9rem;
      cursor: pointer;
    }
    .btn-secondary { background: var(--track); color: var(--text); font-weight: 400; }
    .btn-small { padding: .3rem .6rem; font-size: .8rem; font-weight: 400; background: var(--track); color: var(--text); }
    .btn-danger { background: transparent; color: var(--danger); border: 1px solid var(--danger); }
    table { width: 100%; border-collapse: collapse; font-size: .85rem; }
    th, td { text-align: left; padding: .4rem .3rem; border-bottom: 1px solid var(--track); vertical-align: middle; }
    th { color: var(--muted); font-weight: 500; }
    .cell-input { background: var(--track); border: 0; border-radius: 4px; color: var(--text); padding: .3rem .4rem; width: 100%; }
    .cell-input-num { width: 5.5rem; }
    .error { color: var(--danger); font-size: .85rem; min-height: 1.2em; margin: .4rem 0 0; }
    .big-number { font-size: 2.2rem; font-weight: 700; color: var(--yellow); font-variant-numeric: tabular-nums; }
    .hint { font-size: .8rem; color: var(--muted); margin: .3rem 0 .8rem; }
    form.inline { display: flex; gap: .5rem; align-items: flex-end; flex-wrap: wrap; }
    form.inline > div { flex: 1; min-width: 120px; }
    label { font-size: .8rem; color: var(--muted); display: block; margin-bottom: .2rem; }
  </style>
</head>
<body>
  <div class="wrap">
    <h1>🔧 Admin – underconstruction</h1>

    <div class="card" id="loginView">
      <h2>Anmelden</h2>
      <form id="loginForm">
        <input type="password" id="passwordInput" placeholder="Passwort" autocomplete="current-password" required>
        <p class="error" id="loginError"></p>
        <button type="submit">Anmelden</button>
      </form>
    </div>

    <div id="panelView" hidden>
      <div class="row" style="margin-bottom:1rem;">
        <span class="muted">Angemeldet</span>
        <button class="btn-secondary" id="logoutBtn">Abmelden</button>
      </div>

      <div class="card">
        <h2>Besucherzähler</h2>
        <div class="row">
          <div class="big-number" id="counterValue">0</div>
          <button id="resetBtn">Zurücksetzen</button>
        </div>
        <p class="hint">Beim Zurücksetzen wird der alte Stand in der Historie gesichert und bleibt wiederherstellbar.</p>
        <table>
          <thead><tr><th>Zeitpunkt</th><th>Wert</th><th>Aktion</th><th></th></tr></thead>
          <tbody id="historyBody"></tbody>
        </table>
      </div>

      <div class="card">
        <h2>Snake-Leaderboard</h2>
        <table>
          <thead><tr><th>Name</th><th>Punkte</th><th>Zuletzt</th><th></th></tr></thead>
          <tbody id="lbBody"></tbody>
        </table>
        <p class="hint">Neuen Eintrag hinzufügen:</p>
        <form class="inline" id="addEntryForm">
          <div><label>Name</label><input type="text" id="newNickname" maxlength="20" required></div>
          <div><label>Punkte</label><input type="number" id="newScore" min="0" value="0" required></div>
          <button type="submit">Hinzufügen</button>
        </form>
      </div>

      <div class="card">
        <h2>Snake-Geschwindigkeit</h2>
        <p class="hint">Millisekunden pro Spielzug. Kleinerer Wert = schnelleres Spiel (empfohlen: 80–200).</p>
        <form class="inline" id="configForm">
          <div><label>Tick in ms</label><input type="number" id="tickInput" min="40" max="500" required></div>
          <button type="submit">Speichern</button>
        </form>
      </div>
    </div>
  </div>

  <script>
  (function () {
    function qs(id) { return document.getElementById(id); }
    var loginView = qs('loginView');
    var panelView = qs('panelView');
    var loginForm = qs('loginForm');
    var loginError = qs('loginError');
    var state = null;

    function fmtDate(ms) {
      try { return new Date(ms).toLocaleString('de-DE'); } catch (e) { return String(ms); }
    }
    function api(path, opts) {
      opts = opts || {};
      opts.headers = Object.assign({ 'content-type': 'application/json' }, opts.headers || {});
      return fetch(path, opts).then(function (r) {
        return r.json().catch(function () { return {}; }).then(function (d) {
          return { ok: r.ok, status: r.status, data: d };
        });
      });
    }
    function showLogin(msg) {
      panelView.hidden = true;
      loginView.hidden = false;
      loginError.textContent = msg || '';
    }
    function showPanel() {
      loginView.hidden = true;
      panelView.hidden = false;
    }

    function renderCounter() {
      qs('counterValue').textContent = state.count.toLocaleString('de-DE');
      var tbody = qs('historyBody');
      tbody.innerHTML = '';
      if (!state.history.length) {
        var tr = document.createElement('tr');
        var td = document.createElement('td');
        td.colSpan = 4; td.textContent = 'Noch keine Einträge.'; td.className = 'muted';
        tr.appendChild(td); tbody.appendChild(tr);
      }
      state.history.forEach(function (h) {
        var tr = document.createElement('tr');
        var tdTime = document.createElement('td'); tdTime.textContent = fmtDate(h.at);
        var tdVal = document.createElement('td'); tdVal.textContent = h.n.toLocaleString('de-DE');
        var tdKind = document.createElement('td'); tdKind.textContent = h.kind === 'reset' ? 'Reset' : 'Restore';
        var tdAction = document.createElement('td');
        var btn = document.createElement('button');
        btn.className = 'btn-small'; btn.textContent = 'Wiederherstellen';
        btn.addEventListener('click', function () { restoreCounter(h.id); });
        tdAction.appendChild(btn);
        tr.appendChild(tdTime); tr.appendChild(tdVal); tr.appendChild(tdKind); tr.appendChild(tdAction);
        tbody.appendChild(tr);
      });
    }

    function resetCounter() {
      if (!confirm('Besucherzähler wirklich auf 0 zurücksetzen? Der alte Stand bleibt in der Historie erhalten.')) return;
      api('/api/admin/reset-counter', { method: 'POST' }).then(function (res) {
        if (res.ok) { state.count = res.data.count; state.history = res.data.history; renderCounter(); }
        else alert(res.data.error || 'Fehler beim Zurücksetzen');
      });
    }
    function restoreCounter(id) {
      if (!confirm('Diesen Stand wiederherstellen? Der aktuelle Stand wird zuvor gesichert.')) return;
      api('/api/admin/restore-counter', { method: 'POST', body: JSON.stringify({ historyId: id }) }).then(function (res) {
        if (res.ok) { state.count = res.data.count; state.history = res.data.history; renderCounter(); }
        else alert(res.data.error || 'Fehler beim Wiederherstellen');
      });
    }

    function renderLeaderboard() {
      var tbody = qs('lbBody');
      tbody.innerHTML = '';
      if (!state.leaderboard.length) {
        var tr = document.createElement('tr');
        var td = document.createElement('td');
        td.colSpan = 4; td.textContent = 'Noch keine Einträge.'; td.className = 'muted';
        tr.appendChild(td); tbody.appendChild(tr);
      }
      state.leaderboard.forEach(function (e) {
        var tr = document.createElement('tr');
        var nameInput = document.createElement('input');
        nameInput.className = 'cell-input'; nameInput.value = e.nickname; nameInput.maxLength = 20;
        var scoreInput = document.createElement('input');
        scoreInput.className = 'cell-input cell-input-num'; scoreInput.type = 'number'; scoreInput.value = e.score;
        var tdName = document.createElement('td'); tdName.appendChild(nameInput);
        var tdScore = document.createElement('td'); tdScore.appendChild(scoreInput);
        var tdUpdated = document.createElement('td'); tdUpdated.textContent = fmtDate(e.updated_at); tdUpdated.className = 'muted';
        var tdActions = document.createElement('td');
        var saveBtn = document.createElement('button'); saveBtn.className = 'btn-small'; saveBtn.textContent = 'Speichern';
        saveBtn.addEventListener('click', function () {
          api('/api/admin/leaderboard/save', {
            method: 'POST',
            body: JSON.stringify({ clientId: e.client_id, nickname: nameInput.value, score: scoreInput.value })
          }).then(function (res) {
            if (res.ok) { state.leaderboard = res.data.entries; renderLeaderboard(); }
            else alert(res.data.error || 'Fehler beim Speichern');
          });
        });
        var delBtn = document.createElement('button'); delBtn.className = 'btn-small btn-danger'; delBtn.textContent = 'Löschen';
        delBtn.addEventListener('click', function () {
          if (!confirm('Eintrag von "' + e.nickname + '" löschen?')) return;
          api('/api/admin/leaderboard/delete', { method: 'POST', body: JSON.stringify({ clientId: e.client_id }) })
            .then(function (res) {
              if (res.ok) { state.leaderboard = res.data.entries; renderLeaderboard(); }
              else alert(res.data.error || 'Fehler beim Löschen');
            });
        });
        tdActions.appendChild(saveBtn); tdActions.appendChild(delBtn);
        tr.appendChild(tdName); tr.appendChild(tdScore); tr.appendChild(tdUpdated); tr.appendChild(tdActions);
        tbody.appendChild(tr);
      });
    }

    qs('addEntryForm').addEventListener('submit', function (ev) {
      ev.preventDefault();
      api('/api/admin/leaderboard/save', {
        method: 'POST',
        body: JSON.stringify({ nickname: qs('newNickname').value, score: qs('newScore').value })
      }).then(function (res) {
        if (res.ok) {
          state.leaderboard = res.data.entries; renderLeaderboard();
          qs('newNickname').value = ''; qs('newScore').value = '0';
        } else alert(res.data.error || 'Fehler beim Hinzufügen');
      });
    });

    function renderConfig() { qs('tickInput').value = state.config.snakeTickMs; }
    qs('configForm').addEventListener('submit', function (ev) {
      ev.preventDefault();
      api('/api/admin/config', { method: 'POST', body: JSON.stringify({ snakeTickMs: qs('tickInput').value }) })
        .then(function (res) {
          if (res.ok) { state.config = res.data; renderConfig(); }
          else alert(res.data.error || 'Fehler beim Speichern');
        });
    });

    qs('resetBtn').addEventListener('click', resetCounter);
    qs('logoutBtn').addEventListener('click', function () {
      api('/admin/logout', { method: 'POST' }).then(function () { showLogin(); state = null; });
    });

    loginForm.addEventListener('submit', function (ev) {
      ev.preventDefault();
      var pw = qs('passwordInput').value;
      api('/admin/login', { method: 'POST', body: JSON.stringify({ password: pw }) }).then(function (res) {
        if (res.ok) { qs('passwordInput').value = ''; boot(); }
        else showLogin(res.data.error || 'Login fehlgeschlagen');
      });
    });

    function boot() {
      api('/api/admin/state').then(function (res) {
        if (!res.ok) { showLogin(); return; }
        state = res.data;
        showPanel();
        renderCounter();
        renderLeaderboard();
        renderConfig();
      });
    }
    boot();
  })();
  </script>
</body>
</html>`;

// ---------------------------------------------------------------------------
// Durable Object mit SQLite-Speicher: Besucherzähler + Historie, Leaderboard,
// Spielkonfiguration. Ein einziger globaler Namespace ("global") reicht für
// diese kleine Seite.
// ---------------------------------------------------------------------------
export class Counter extends DurableObject {
  constructor(ctx, env) {
    super(ctx, env);
    this.sql = ctx.storage.sql;
    this.sql.exec("CREATE TABLE IF NOT EXISTS visits (id INTEGER PRIMARY KEY CHECK (id = 1), n INTEGER NOT NULL)");
    this.sql.exec("INSERT OR IGNORE INTO visits (id, n) VALUES (1, 0)");
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS visit_history (" +
      "id INTEGER PRIMARY KEY AUTOINCREMENT, n INTEGER NOT NULL, kind TEXT NOT NULL, at INTEGER NOT NULL)"
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS leaderboard (" +
      "client_id TEXT PRIMARY KEY, nickname TEXT NOT NULL, score INTEGER NOT NULL, updated_at INTEGER NOT NULL)"
    );
    this.sql.exec(
      "CREATE TABLE IF NOT EXISTS games (" +
      "id TEXT PRIMARY KEY, seed INTEGER NOT NULL, tick_ms INTEGER NOT NULL, started_at INTEGER NOT NULL, " +
      "ip TEXT NOT NULL, status TEXT NOT NULL, score INTEGER, finished_at INTEGER)"
    );
    this.sql.exec("CREATE INDEX IF NOT EXISTS games_ip_started ON games (ip, started_at)");
    this.sql.exec("CREATE TABLE IF NOT EXISTS config (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
    this.sql.exec("INSERT OR IGNORE INTO config (key, value) VALUES ('snakeTickMs', '140')");
  }

  // ---- Besucherzähler ----
  read() {
    return this.sql.exec("SELECT n FROM visits WHERE id = 1").one().n;
  }
  async get() { return this.read(); }
  async increment() {
    this.sql.exec("UPDATE visits SET n = n + 1 WHERE id = 1");
    return this.read();
  }

  // ---- Admin: Counter-Historie ----
  history() {
    return this.sql.exec("SELECT id, n, kind, at FROM visit_history ORDER BY at DESC, id DESC LIMIT 50").toArray();
  }
  async resetCounter() {
    const current = this.read();
    const now = Date.now();
    this.sql.exec("INSERT INTO visit_history (n, kind, at) VALUES (?, 'reset', ?)", current, now);
    this.sql.exec("UPDATE visits SET n = 0 WHERE id = 1");
    return { count: this.read(), history: this.history() };
  }
  async restoreCounter(historyId) {
    const rows = this.sql.exec("SELECT n FROM visit_history WHERE id = ?", historyId).toArray();
    if (!rows.length) throw new Error("Historie nicht gefunden");
    const current = this.read();
    const now = Date.now();
    this.sql.exec("INSERT INTO visit_history (n, kind, at) VALUES (?, 'restore', ?)", current, now);
    this.sql.exec("UPDATE visits SET n = ? WHERE id = 1", rows[0].n);
    return { count: this.read(), history: this.history() };
  }

  // ---- Leaderboard ----
  topScores(limit) {
    return this.sql.exec(
      "SELECT nickname, score FROM leaderboard WHERE score <= ? ORDER BY score DESC, updated_at ASC LIMIT ?",
      MAX_SCORE, limit || 10
    ).toArray();
  }
  allScores() {
    return this.sql.exec(
      "SELECT client_id, nickname, score, updated_at FROM leaderboard ORDER BY score DESC, updated_at ASC"
    ).toArray();
  }
  // ---- Festung: Runden werden vom Server vergeben und nachgespielt ----
  async startGame(ipHash) {
    const now = Date.now();
    this.sql.exec("DELETE FROM games WHERE started_at < ?", now - 24 * 60 * 60 * 1000);
    const recent = this.sql.exec(
      "SELECT COUNT(*) AS c FROM games WHERE ip = ? AND started_at > ?", ipHash, now - RATE_LIMIT_WINDOW_MS
    ).one().c;
    if (recent >= RATE_LIMIT_MAX_STARTS) return { error: "rate limited" };
    const id = crypto.randomUUID();
    const seed = crypto.getRandomValues(new Uint32Array(1))[0];
    const tickMs = this.getConfig().snakeTickMs;
    this.sql.exec(
      "INSERT INTO games (id, seed, tick_ms, started_at, ip, status) VALUES (?, ?, ?, ?, ?, 'started')",
      id, seed, tickMs, now, ipHash
    );
    return { gameId: id, seed, tickMs };
  }

  async finishGame(gameId, moves, pauses) {
    const now = Date.now();
    const rows = this.sql.exec(
      "SELECT seed, tick_ms, started_at, status FROM games WHERE id = ?", gameId
    ).toArray();
    if (!rows.length) return { error: "unknown game" };
    const gm = rows[0];
    if (gm.status !== "started") return { error: "game already submitted" };

    // Ab hier ist die Runde verbraucht, egal wie die Prüfung ausgeht (kein Durchprobieren).
    const reject = (reason) => {
      this.sql.exec("UPDATE games SET status = 'rejected', finished_at = ? WHERE id = ?", now, gameId);
      return { error: reason };
    };
    const elapsed = now - gm.started_at;
    if (elapsed > GAME_TTL_MS) return reject("game expired");

    const maxTicks = Math.ceil(GAME_TTL_MS / gm.tick_ms) + 50;
    const invalid = validateRound(moves, pauses, maxTicks);
    if (invalid) return reject(invalid);

    const result = snakeCore.replay(gm.seed, moves, maxTicks);
    if (result.error) return reject(result.error);

    // Zeitprüfung: aktive Spielzeit muss zur echten Dauer passen (Pausen abgezogen).
    const pauseTotal = pauses.reduce((sum, p) => sum + p[1], 0);
    const activeMs = result.ticks * gm.tick_ms;
    if (elapsed < activeMs * 0.9 + pauseTotal - 2000) return reject("too fast");
    if (elapsed > activeMs * 1.15 + pauseTotal + 5000) return reject("too slow");

    this.sql.exec(
      "UPDATE games SET status = 'verified', score = ?, finished_at = ? WHERE id = ?", result.score, now, gameId
    );
    return { score: result.score, ticks: result.ticks, won: result.won };
  }

  // Leaderboard-Eintrag: Punkte nur aus einer bestätigten Runde, Name jederzeit änderbar.
  async claimScore(clientId, nickname, optIn, gameId) {
    if (!optIn) {
      this.sql.exec("DELETE FROM leaderboard WHERE client_id = ?", clientId);
      return { entries: this.topScores() };
    }
    if (gameId) {
      const now = Date.now();
      const rows = this.sql.exec("SELECT status, score, finished_at FROM games WHERE id = ?", gameId).toArray();
      if (!rows.length || rows[0].status !== "verified" || now - rows[0].finished_at > CLAIM_TTL_MS) {
        return { error: "game not claimable" };
      }
      this.sql.exec("UPDATE games SET status = 'claimed' WHERE id = ?", gameId);
      const score = rows[0].score;
      const existing = this.sql.exec("SELECT score FROM leaderboard WHERE client_id = ?", clientId).toArray();
      const best = existing.length ? Math.max(existing[0].score, score) : score;
      this.sql.exec(
        "INSERT INTO leaderboard (client_id, nickname, score, updated_at) VALUES (?, ?, ?, ?) " +
        "ON CONFLICT(client_id) DO UPDATE SET nickname = excluded.nickname, score = excluded.score, updated_at = excluded.updated_at",
        clientId, nickname, best, now
      );
    } else {
      // Ohne Runde: nur den Namen eines bestehenden Eintrags ändern, Punkte bleiben unangetastet.
      this.sql.exec("UPDATE leaderboard SET nickname = ? WHERE client_id = ?", nickname, clientId);
    }
    return { entries: this.topScores() };
  }
  async saveLeaderboardEntry(clientId, nickname, score) {
    const id = clientId || ("admin-" + crypto.randomUUID().slice(0, 8));
    this.sql.exec(
      "INSERT INTO leaderboard (client_id, nickname, score, updated_at) VALUES (?, ?, ?, ?) " +
      "ON CONFLICT(client_id) DO UPDATE SET nickname = excluded.nickname, score = excluded.score, updated_at = excluded.updated_at",
      id, nickname, score, Date.now()
    );
    return this.allScores();
  }
  async deleteLeaderboardEntry(clientId) {
    this.sql.exec("DELETE FROM leaderboard WHERE client_id = ?", clientId);
    return this.allScores();
  }

  // ---- Spielkonfiguration ----
  getConfig() {
    const rows = this.sql.exec("SELECT key, value FROM config").toArray();
    const cfg = {};
    for (const r of rows) cfg[r.key] = r.value;
    return { snakeTickMs: Number(cfg.snakeTickMs) || 140 };
  }
  async setSnakeTickMs(ms) {
    this.sql.exec(
      "INSERT INTO config (key, value) VALUES ('snakeTickMs', ?) " +
      "ON CONFLICT(key) DO UPDATE SET value = excluded.value",
      String(ms)
    );
    return this.getConfig();
  }

  async adminState() {
    return {
      count: this.read(),
      history: this.history(),
      leaderboard: this.allScores(),
      config: this.getConfig(),
    };
  }
}

// ---------------------------------------------------------------------------
// Hilfsfunktionen: Antworten, Validierung, Admin-Session (HMAC-signiertes Cookie)
// ---------------------------------------------------------------------------
const json = (body, status, extraHeaders) =>
  new Response(JSON.stringify(body), {
    status: status || 200,
    headers: Object.assign(
      { "content-type": "application/json", "cache-control": "no-store" },
      extraHeaders || {}
    ),
  });

function clampInt(v, min, max, fallback) {
  const n = Math.trunc(Number(v));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}
function sanitizeNickname(v) {
  const s = (typeof v === "string" ? v : "").trim().slice(0, 20);
  return s || "Anonym";
}
// Form der eingereichten Züge/Pausen prüfen, bevor nachgespielt wird.
function validateRound(moves, pauses, maxTicks) {
  if (!Array.isArray(moves) || moves.length > maxTicks) return "invalid moves";
  let last = -1;
  for (const m of moves) {
    if (!Array.isArray(m) || m.length !== 2 || !Number.isInteger(m[0]) || m[0] <= last ||
        typeof m[1] !== "string" || !VALID_DIRS.has(m[1])) return "invalid moves";
    last = m[0];
  }
  if (!Array.isArray(pauses) || pauses.length > MAX_PAUSES) return "invalid pauses";
  let lastPause = -1;
  for (const p of pauses) {
    if (!Array.isArray(p) || p.length !== 2 || !Number.isInteger(p[0]) || p[0] < lastPause ||
        !Number.isInteger(p[1]) || p[1] < 0 || p[1] > GAME_TTL_MS) return "invalid pauses";
    lastPause = p[0];
  }
  return null;
}
const GAME_ID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
async function hashIp(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode("feh.re:" + ip));
  return Array.from(new Uint8Array(digest).slice(0, 8), (b) => b.toString(16).padStart(2, "0")).join("");
}

function sanitizeClientId(v) {
  if (typeof v !== "string") return null;
  const s = v.trim();
  if (!/^[A-Za-z0-9_-]{6,64}$/.test(s)) return null;
  return s;
}

function b64urlEncode(buf) {
  const bytes = new Uint8Array(buf);
  let bin = "";
  for (let i = 0; i < bytes.length; i++) bin += String.fromCharCode(bytes[i]);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}
function b64urlDecode(str) {
  str = str.replace(/-/g, "+").replace(/_/g, "/");
  while (str.length % 4) str += "=";
  const bin = atob(str);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return bytes.buffer;
}
function getCookie(request, name) {
  const header = request.headers.get("Cookie") || "";
  const parts = header.split(/;\s*/);
  for (const part of parts) {
    const idx = part.indexOf("=");
    if (idx === -1) continue;
    if (part.slice(0, idx) === name) return decodeURIComponent(part.slice(idx + 1));
  }
  return null;
}

const SESSION_TTL_MS = 12 * 60 * 60 * 1000; // 12 Stunden
async function getHmacKey(env) {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(env.ADMIN_PASSWORD || ""));
  return crypto.subtle.importKey("raw", digest, { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);
}
async function createSessionCookie(env) {
  const exp = String(Date.now() + SESSION_TTL_MS);
  const key = await getHmacKey(env);
  const sig = await crypto.subtle.sign("HMAC", key, new TextEncoder().encode(exp));
  const token = exp + "." + b64urlEncode(sig);
  return "admin_session=" + token + "; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=" + (SESSION_TTL_MS / 1000);
}
const CLEAR_SESSION_COOKIE = "admin_session=; HttpOnly; Secure; SameSite=Strict; Path=/; Max-Age=0";
async function isAdminRequest(request, env) {
  if (!env.ADMIN_PASSWORD) return false;
  const token = getCookie(request, "admin_session");
  if (!token) return false;
  const dot = token.indexOf(".");
  if (dot === -1) return false;
  const exp = Number(token.slice(0, dot));
  if (!exp || exp < Date.now()) return false;
  try {
    const key = await getHmacKey(env);
    const sig = b64urlDecode(token.slice(dot + 1));
    return await crypto.subtle.verify("HMAC", key, sig, new TextEncoder().encode(token.slice(0, dot)));
  } catch (e) {
    return false;
  }
}
async function passwordMatches(env, candidate) {
  if (!env.ADMIN_PASSWORD || typeof candidate !== "string") return false;
  const enc = new TextEncoder();
  const [a, b] = await Promise.all([
    crypto.subtle.digest("SHA-256", enc.encode(env.ADMIN_PASSWORD)),
    crypto.subtle.digest("SHA-256", enc.encode(candidate)),
  ]);
  const x = new Uint8Array(a), y = new Uint8Array(b);
  let diff = 0;
  for (let i = 0; i < x.length; i++) diff |= x[i] ^ y[i];
  return diff === 0;
}

export default {
  async fetch(request, env) {
    const url = new URL(request.url);
    const { pathname } = url;
    const stub = env.COUNTER.getByName("global");

    // ---- Öffentlich: Besucherzähler ----
    if (pathname === "/api/visit") {
      if (request.method !== "GET" && request.method !== "POST") return json({ error: "method not allowed" }, 405);
      try {
        // Bots, Crawler und Link-Vorschauen zählen nicht mit
        const ua = request.headers.get("user-agent") || "";
        const isBot = !ua || /bot|crawl|spider|slurp|preview|facebookexternalhit|headless|curl|wget|python|go-http|monitor/i.test(ua);
        const count = request.method === "POST" && !isBot ? await stub.increment() : await stub.get();
        return json({ count });
      } catch (e) {
        return json({ count: null }, 503);
      }
    }

    // ---- Öffentlich: Spielkonfiguration ----
    if (pathname === "/api/config" && request.method === "GET") {
      try { return json(await stub.getConfig()); }
      catch (e) { return json({ snakeTickMs: 140 }); }
    }

    // ---- Öffentlich: Leaderboard lesen ----
    if (pathname === "/api/leaderboard" && request.method === "GET") {
      try { return json({ entries: await stub.topScores(10) }); }
      catch (e) { return json({ entries: [] }); }
    }

    // ---- Öffentlich: Runde starten (Server vergibt ID + Seed) ----
    if (pathname === "/api/game/start" && request.method === "POST") {
      try {
        const res = await stub.startGame(await hashIp(request));
        if (res.error) return json(res, 429);
        return json(res);
      } catch (e) {
        return json({ error: "storage error" }, 503);
      }
    }

    // ---- Öffentlich: Runde einreichen (Server spielt nach und rechnet selbst) ----
    if (pathname === "/api/game/finish" && request.method === "POST") {
      const len = Number(request.headers.get("content-length") || 0);
      if (len > MAX_FINISH_BODY_BYTES) return json({ error: "too large" }, 413);
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: "invalid json" }, 400); }
      if (typeof body.gameId !== "string" || !GAME_ID_RE.test(body.gameId)) return json({ error: "invalid gameId" }, 400);
      try {
        const res = await stub.finishGame(body.gameId, body.moves, body.pauses);
        return res.error ? json(res, 400) : json(res);
      } catch (e) {
        return json({ error: "storage error" }, 503);
      }
    }

    // ---- Öffentlich: Leaderboard-Eintrag (nur aus bestätigter Runde) ----
    // Eine Punktzahl im Request wird bewusst ignoriert.
    if (pathname === "/api/score" && request.method === "POST") {
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: "invalid json" }, 400); }
      const clientId = sanitizeClientId(body.clientId);
      if (!clientId) return json({ error: "invalid clientId" }, 400);
      const nickname = sanitizeNickname(body.nickname);
      const optIn = body.optIn === true;
      let gameId = null;
      if (body.gameId !== undefined && body.gameId !== null) {
        if (typeof body.gameId !== "string" || !GAME_ID_RE.test(body.gameId)) return json({ error: "invalid gameId" }, 400);
        gameId = body.gameId;
      }
      try {
        const res = await stub.claimScore(clientId, nickname, optIn, gameId);
        return res.error ? json(res, 400) : json(res);
      } catch (e) {
        return json({ error: "storage error" }, 503);
      }
    }

    // ---- Admin: Login/Logout ----
    if (pathname === "/admin/login" && request.method === "POST") {
      if (!env.ADMIN_PASSWORD) return json({ error: "Admin ist nicht konfiguriert" }, 503);
      let body;
      try { body = await request.json(); } catch (e) { return json({ error: "invalid json" }, 400); }
      if (!(await passwordMatches(env, body.password))) return json({ error: "Falsches Passwort" }, 401);
      return json({ ok: true }, 200, { "set-cookie": await createSessionCookie(env) });
    }
    if (pathname === "/admin/logout" && request.method === "POST") {
      return json({ ok: true }, 200, { "set-cookie": CLEAR_SESSION_COOKIE });
    }

    // ---- Admin: API (geschützt) ----
    if (pathname.startsWith("/api/admin/")) {
      if (!(await isAdminRequest(request, env))) return json({ error: "unauthorized" }, 401);

      if (pathname === "/api/admin/state" && request.method === "GET") {
        try { return json(await stub.adminState()); }
        catch (e) { return json({ error: "storage error" }, 503); }
      }

      if (pathname === "/api/admin/reset-counter" && request.method === "POST") {
        try { return json(await stub.resetCounter()); }
        catch (e) { return json({ error: "storage error" }, 503); }
      }

      if (pathname === "/api/admin/restore-counter" && request.method === "POST") {
        let body;
        try { body = await request.json(); } catch (e) { return json({ error: "invalid json" }, 400); }
        const historyId = clampInt(body.historyId, 1, Number.MAX_SAFE_INTEGER, null);
        if (!historyId) return json({ error: "invalid historyId" }, 400);
        try { return json(await stub.restoreCounter(historyId)); }
        catch (e) { return json({ error: String((e && e.message) || e) }, 400); }
      }

      if (pathname === "/api/admin/leaderboard/save" && request.method === "POST") {
        let body;
        try { body = await request.json(); } catch (e) { return json({ error: "invalid json" }, 400); }
        const rawClientId = typeof body.clientId === "string" && body.clientId.trim() ? body.clientId.trim() : null;
        const clientId = rawClientId ? sanitizeClientId(rawClientId) : null;
        if (rawClientId && !clientId) return json({ error: "invalid clientId" }, 400);
        const nickname = sanitizeNickname(body.nickname);
        const score = clampInt(body.score, 0, 999999, 0);
        try { return json({ entries: await stub.saveLeaderboardEntry(clientId, nickname, score) }); }
        catch (e) { return json({ error: "storage error" }, 503); }
      }

      if (pathname === "/api/admin/leaderboard/delete" && request.method === "POST") {
        let body;
        try { body = await request.json(); } catch (e) { return json({ error: "invalid json" }, 400); }
        if (!body.clientId || typeof body.clientId !== "string") return json({ error: "invalid clientId" }, 400);
        try { return json({ entries: await stub.deleteLeaderboardEntry(body.clientId) }); }
        catch (e) { return json({ error: "storage error" }, 503); }
      }

      if (pathname === "/api/admin/config" && request.method === "POST") {
        let body;
        try { body = await request.json(); } catch (e) { return json({ error: "invalid json" }, 400); }
        const raw = Math.trunc(Number(body.snakeTickMs));
        if (!Number.isFinite(raw) || raw < 40 || raw > 500) {
          return json({ error: "Wert muss zwischen 40 und 500 liegen" }, 400);
        }
        try { return json(await stub.setSnakeTickMs(raw)); }
        catch (e) { return json({ error: "storage error" }, 503); }
      }

      return json({ error: "not found" }, 404);
    }

    // ---- Rezeptseite ----
    if (pathname === "/butter-chicken" || pathname === "/butter-chicken/") {
      return new Response(BUTTER_CHICKEN_HTML, { headers: { "content-type": "text/html;charset=UTF-8" } });
    }

    // ---- Admin-Oberfläche ----
    if (pathname === "/admin") {
      return new Response(ADMIN_HTML, { headers: { "content-type": "text/html;charset=UTF-8" } });
    }

    // ---- Hauptseite ----
    return new Response(PAGE_HTML, { headers: { "content-type": "text/html;charset=UTF-8" } });
  },
};
