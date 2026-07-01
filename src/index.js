// The DeployMill Wall — a collaborative color + symbol grid.
// Each visitor picks a color and a symbol and claims ONE empty square. Squares
// are immutable once claimed, and each IP may claim one square per UTC day.
// Entrypoint (the Dockerfile runs `node src/index.js`). SQLite wiring is in
// src/db.js; persistence comes from a mounted volume + DATABASE_URL=file:/data/wall.db.
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { db, persistent } from "./db.js";

const COLS = 40;
const ROWS = 28;
const COLORS = ["#FF5C38", "#FFD23F", "#CDFF47", "#00E5D0", "#5B8CFF", "#B57BFF", "#FF5C8A", "#ECEBE5"];
const SYMBOLS = ["●", "■", "▲", "◆", "★", "✦", "✚", "✕", "♥", "☺", "✿", "◐"];
const COLOR_SET = new Set(COLORS);
const SYMBOL_SET = new Set(SYMBOLS);

db.exec(`
  CREATE TABLE IF NOT EXISTS cells (
    x          INTEGER NOT NULL,
    y          INTEGER NOT NULL,
    color      TEXT NOT NULL,
    symbol     TEXT NOT NULL,
    name       TEXT,
    ip         TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    PRIMARY KEY (x, y)
  );
`);
db.exec(`CREATE INDEX IF NOT EXISTS idx_cells_ip_time ON cells(ip, created_at);`);

const allCells = db.prepare(`SELECT x, y, color, symbol, name FROM cells;`);
const insertCell = db.prepare(
  `INSERT INTO cells (x, y, color, symbol, name, ip, created_at) VALUES (?, ?, ?, ?, ?, ?, ?);`
);
const countByIpSince = db.prepare(
  `SELECT COUNT(*) AS n FROM cells WHERE ip = ? AND created_at >= ?;`
);
const countAll = db.prepare(`SELECT COUNT(*) AS n FROM cells;`);

function esc(s) {
  return String(s)
    .replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;").replace(/'/g, "&#39;");
}

// Midnight UTC today, in ms — the window for the "one square per IP per day" cap.
function startOfUtcDay() {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function clientIp(c) {
  return (
    c.req.header("x-forwarded-for")?.split(",")[0].trim() ||
    c.req.header("x-real-ip") ||
    "anon"
  );
}

function placedToday(ip) {
  return countByIpSince.get(ip, startOfUtcDay()).n > 0;
}

const CLIENT_JS = `
(function(){
  var CFG = window.WALL;
  var grid = document.getElementById('grid');
  var statusEl = document.getElementById('status');
  var pal = document.getElementById('palette');
  var syms = document.getElementById('symbols');
  var nameEl = document.getElementById('wname');
  var sel = { color: CFG.colors[0], symbol: CFG.symbols[0] };
  var placed = CFG.placedToday;

  function renderPicker(){
    pal.innerHTML=''; syms.innerHTML='';
    CFG.colors.forEach(function(col){
      var b=document.createElement('button');
      b.type='button'; b.className='swatch'+(col===sel.color?' on':'');
      b.style.background=col; b.title=col;
      b.onclick=function(){ sel.color=col; renderPicker(); };
      pal.appendChild(b);
    });
    CFG.symbols.forEach(function(sy){
      var b=document.createElement('button');
      b.type='button'; b.className='symbtn'+(sy===sel.symbol?' on':'');
      b.textContent=sy; b.style.color=sel.color;
      b.onclick=function(){ sel.symbol=sy; renderPicker(); };
      syms.appendChild(b);
    });
  }
  renderPicker();

  function setStatus(m){ statusEl.textContent=m; }
  setStatus(placed ? "You've left your mark today. Come back tomorrow for another." : 'Pick a color and a symbol, then click an empty square.');

  function fill(cell,c){ cell.classList.add('filled'); cell.style.color=c.color; cell.textContent=c.symbol; if(c.name) cell.title=c.name; }

  grid.addEventListener('click', function(e){
    var cell = e.target.closest('.cell');
    if(!cell || cell.classList.contains('filled')) return;
    if(placed){ setStatus("You've already left your mark today."); return; }
    var x=+cell.dataset.x, y=+cell.dataset.y;
    setStatus('Placing…');
    fetch('/place',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({x:x,y:y,color:sel.color,symbol:sel.symbol,name:(nameEl.value||'').slice(0,24)})})
      .then(function(r){return r.json();})
      .then(function(res){
        if(res.ok){ fill(cell,res.cell); placed=true; setStatus('Your mark is up. Come back tomorrow for another.'); }
        else if(res.reason==='taken'){ setStatus('That square was just taken — pick another.'); refresh(); }
        else if(res.reason==='daily_limit'){ placed=true; setStatus("You've already left your mark today."); }
        else { setStatus('Could not place that. Try again.'); }
      })
      .catch(function(){ setStatus('Network hiccup. Try again.'); });
  });

  function refresh(){
    fetch('/state').then(function(r){return r.json();}).then(function(s){
      s.cells.forEach(function(c){
        var cell=grid.querySelector('.cell[data-x="'+c.x+'"][data-y="'+c.y+'"]');
        if(cell && !cell.classList.contains('filled')) fill(cell,c);
      });
    }).catch(function(){});
  }
  setInterval(refresh, 5000);
})();
`;

function page(isPlaced) {
  const rows = allCells.all();
  const claimed = new Map(rows.map((r) => [r.x + "," + r.y, r]));
  const { n } = countAll.get();
  let cells = "";
  for (let y = 0; y < ROWS; y++) {
    for (let x = 0; x < COLS; x++) {
      const c = claimed.get(x + "," + y);
      if (c) {
        cells += `<div class="cell filled" data-x="${x}" data-y="${y}" style="color:${esc(c.color)}" title="${esc(c.name || "anon")}">${esc(c.symbol)}</div>`;
      } else {
        cells += `<div class="cell" data-x="${x}" data-y="${y}"></div>`;
      }
    }
  }
  const cfg = JSON.stringify({ cols: COLS, rows: ROWS, colors: COLORS, symbols: SYMBOLS, placedToday: isPlaced });
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>The DeployMill Wall</title>
<meta name="description" content="A collaborative grid, built and deployed on DeployMill by an AI agent. Pick a color and a symbol and claim your square." />
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Big+Shoulders+Display:wght@700;800;900&family=JetBrains+Mono:wght@400;500;700&family=IBM+Plex+Sans:wght@400;500&display=swap" rel="stylesheet">
<style>
  :root{--acc:#FF5C38;--bg:#0B0B0D;--ink:#ECEBE5;--line:#26262C;--mut:#86868F;--card:#131316;}
  *{box-sizing:border-box;}
  body{margin:0;background:var(--bg);color:var(--ink);font-family:'IBM Plex Sans',sans-serif;-webkit-font-smoothing:antialiased;}
  a{color:var(--acc);text-decoration:none;}
  ::selection{background:var(--acc);color:var(--bg);}
  .wrap{max-width:1080px;margin:0 auto;padding:0 24px;}
  header{border-bottom:1px solid var(--line);}
  .top{display:flex;align-items:center;justify-content:space-between;height:60px;gap:16px;font-family:'JetBrains Mono',monospace;font-size:12.5px;letter-spacing:0.06em;color:var(--mut);}
  .brand{display:flex;align-items:center;gap:10px;}
  .brand b{width:14px;height:14px;background:var(--acc);display:inline-block;}
  .hero{padding:clamp(32px,5vw,56px) 0 20px;}
  .eyebrow{font-family:'JetBrains Mono',monospace;font-size:11.5px;letter-spacing:0.16em;text-transform:uppercase;color:var(--mut);}
  h1{font-family:'Big Shoulders Display',sans-serif;font-weight:900;font-size:clamp(44px,9vw,104px);line-height:0.86;letter-spacing:0.01em;text-transform:uppercase;margin:8px 0 0;}
  h1 span{color:var(--acc);}
  .sub{font-size:16px;line-height:1.5;color:#B4B4BC;max-width:560px;margin:16px 0 0;}
  .bar{display:flex;flex-wrap:wrap;align-items:center;gap:18px 26px;margin:26px 0 6px;padding:16px 0;border-top:1px solid var(--line);border-bottom:1px solid var(--line);}
  .grp{display:flex;align-items:center;gap:10px;}
  .grp .lab{font-family:'JetBrains Mono',monospace;font-size:11px;letter-spacing:0.1em;text-transform:uppercase;color:var(--mut);}
  #palette,#symbols{display:flex;flex-wrap:wrap;gap:6px;}
  .swatch{width:26px;height:26px;border:2px solid transparent;cursor:pointer;padding:0;}
  .swatch.on{border-color:var(--ink);}
  .symbtn{width:30px;height:30px;background:var(--card);border:1px solid var(--line);cursor:pointer;font-size:15px;line-height:1;display:grid;place-items:center;}
  .symbtn.on{border-color:var(--acc);}
  #wname{font-family:'IBM Plex Sans',sans-serif;font-size:14px;color:var(--ink);background:var(--card);border:1px solid var(--line);padding:8px 11px;width:150px;}
  #wname:focus{outline:none;border-color:var(--acc);}
  #status{font-family:'JetBrains Mono',monospace;font-size:12.5px;color:var(--acc);margin:2px 0 18px;min-height:16px;}
  .gridwrap{overflow-x:auto;padding-bottom:8px;margin-bottom:24px;}
  #grid{display:grid;grid-template-columns:repeat(${COLS},22px);gap:2px;width:max-content;}
  .cell{width:22px;height:22px;background:var(--card);border:1px solid #1b1b1f;display:grid;place-items:center;font-size:13px;line-height:1;}
  .cell:not(.filled){cursor:pointer;}
  .cell:not(.filled):hover{outline:1px solid var(--acc);outline-offset:-1px;}
  .cell.filled{cursor:default;}
  .count{font-family:'JetBrains Mono',monospace;font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:var(--mut);margin-bottom:12px;}
  footer{border-top:1px solid var(--line);padding:24px 0;font-family:'JetBrains Mono',monospace;font-size:11.5px;color:var(--mut);}
</style>
</head>
<body>
<header><div class="wrap top">
  <span class="brand"><b></b> THE WALL</span>
  <span>built on <a href="https://deploymill.com">DeployMill</a></span>
</div></header>
<main class="wrap">
  <section class="hero">
    <div class="eyebrow">A live demo · deployed by an agent</div>
    <h1>Leave your <span>mark.</span></h1>
    <p class="sub">Pick a color and a symbol, then claim one square on the grid. It's saved to a real database on a real volume — this whole app was built and shipped on DeployMill by an AI agent. One square per person per day.</p>
  </section>
  <div class="bar">
    <div class="grp"><span class="lab">Color</span><div id="palette"></div></div>
    <div class="grp"><span class="lab">Symbol</span><div id="symbols"></div></div>
    <div class="grp"><span class="lab">Name</span><input id="wname" maxlength="24" placeholder="optional" autocomplete="off" /></div>
  </div>
  <div id="status"></div>
  <div class="count">${n} square${n === 1 ? "" : "s"} claimed${persistent ? "" : " · (ephemeral — volume not mounted)"}</div>
  <div class="gridwrap"><div id="grid">${cells}</div></div>
  <footer><div class="wrap">This app is real — created, coded, and deployed through DeployMill's tools by an agent. <a href="https://deploymill.com">Ship yours →</a></div></footer>
</main>
<script>window.WALL=${cfg};</script>
<script>${CLIENT_JS}</script>
</body>
</html>`;
}

const app = new Hono();

app.get("/", (c) => c.html(page(placedToday(clientIp(c)))));

app.get("/state", (c) => {
  return c.json({ placedToday: placedToday(clientIp(c)), cells: allCells.all() });
});

app.post("/place", async (c) => {
  let body;
  try {
    body = await c.req.json();
  } catch {
    return c.json({ ok: false, reason: "bad_request" }, 400);
  }
  const x = Number(body?.x);
  const y = Number(body?.y);
  const color = String(body?.color ?? "");
  const symbol = String(body?.symbol ?? "");
  const name = String(body?.name ?? "").trim().slice(0, 24) || null;
  if (!Number.isInteger(x) || x < 0 || x >= COLS || !Number.isInteger(y) || y < 0 || y >= ROWS) {
    return c.json({ ok: false, reason: "out_of_range" }, 400);
  }
  if (!COLOR_SET.has(color) || !SYMBOL_SET.has(symbol)) {
    return c.json({ ok: false, reason: "bad_choice" }, 400);
  }
  const ip = clientIp(c);
  if (placedToday(ip)) return c.json({ ok: false, reason: "daily_limit" });
  try {
    insertCell.run(x, y, color, symbol, name, ip, Date.now());
  } catch {
    // PRIMARY KEY (x,y) collision — the square was already claimed.
    return c.json({ ok: false, reason: "taken" });
  }
  return c.json({ ok: true, cell: { x, y, color, symbol, name } });
});

// Health endpoint — deploymill probes this after every deploy (200 = healthy).
app.get("/healthz", (c) => {
  try {
    db.prepare("SELECT 1;").get();
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ ok: false, error: String(err) }, 503);
  }
});

const port = Number(process.env.PORT) || 3000;
serve({ fetch: app.fetch, port });
console.log(`Wall listening on :${port} (sqlite ${persistent ? "persistent" : "in-memory"})`);
