// The DeployMill Wall — a collaborative color + symbol grid.
// Interactions: pick a color + symbol, click an empty square to claim it. Squares
// are immutable, one per IP per UTC day, gated by Cloudflare Turnstile. The grid
// auto-grows past 70% full.
//
// Built for a fast first load that stays fast as the grid grows:
//   • GET /            — a small STATIC shell (edge-cacheable, no per-visitor data)
//   • GET /tiles       — a compact packed snapshot of claimed tiles (short edge cache)
//   • GET /tiles?since — only tiles since a watermark (tiny delta, no-store)
//   • GET /me          — per-IP placedToday (tiny, no-store, off the paint path)
//   • the grid renders on ONE <canvas> — render cost is O(canvas), not O(tiles).
// Entrypoint (the Dockerfile runs `node src/index.js`). SQLite wiring is in
// src/db.js; persistence is a mounted volume + DATABASE_URL=file:/data/wall.db.
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { db, persistent } from "./db.js";

const COLS = 40;
const CELL = 22;
const BASE_ROWS = 30;
const GROW_ROWS = 10;
const MAX_ROWS = 400;
const FILL_TRIGGER = 0.7;
const SEED_TARGET = 1423; // pre-seed the grid to this many squares on first boot

const COLORS = ["#FF5C38", "#FFD23F", "#CDFF47", "#00E5D0", "#5B8CFF", "#B57BFF", "#FF5C8A", "#ECEBE5"];
const SYMBOLS = ["●", "■", "▲", "◆", "★", "✦", "✚", "✕", "♥", "☺", "✿", "◐"];
const COLOR_SET = new Set(COLORS);
const SYMBOL_SET = new Set(SYMBOLS);
const COLOR_INDEX = new Map(COLORS.map((c, i) => [c, i]));
const SYMBOL_INDEX = new Map(SYMBOLS.map((s, i) => [s, i]));

const TURNSTILE_SITE_KEY = process.env.TURNSTILE_SITE_KEY || "";
const TURNSTILE_SECRET = process.env.TURNSTILE_SECRET || "";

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
db.exec(`CREATE INDEX IF NOT EXISTS idx_cells_time ON cells(created_at);`);

const fullTiles = db.prepare(`SELECT x, y, color, symbol FROM cells;`);
const tilesSince = db.prepare(`SELECT x, y, color, symbol FROM cells WHERE created_at > ?;`);
const insertCell = db.prepare(
  `INSERT INTO cells (x, y, color, symbol, name, ip, created_at) VALUES (?, ?, ?, ?, NULL, ?, ?);`
);
const countByIpSince = db.prepare(`SELECT COUNT(*) AS n FROM cells WHERE ip = ? AND created_at >= ?;`);
const countAll = db.prepare(`SELECT COUNT(*) AS n FROM cells;`);

function rowsFor(claimed) {
  let rows = BASE_ROWS;
  while (rows < MAX_ROWS && claimed / (COLS * rows) >= FILL_TRIGGER) rows += GROW_ROWS;
  return Math.min(rows, MAX_ROWS);
}

function startOfUtcDay() {
  const d = new Date();
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate());
}

function clientIp(c) {
  return c.req.header("x-forwarded-for")?.split(",")[0].trim() || c.req.header("x-real-ip") || "anon";
}

function placedToday(ip) {
  return countByIpSince.get(ip, startOfUtcDay()).n > 0;
}

async function verifyTurnstile(token, ip) {
  if (!TURNSTILE_SECRET) return true;
  if (!token) return false;
  try {
    const r = await fetch("https://challenges.cloudflare.com/turnstile/v0/siteverify", {
      method: "POST",
      headers: { "content-type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ secret: TURNSTILE_SECRET, response: token, remoteip: ip }),
    });
    const data = await r.json();
    return data.success === true;
  } catch {
    return false;
  }
}

// Pack claimed tiles into a flat [x,y,colorIndex,symbolIndex, ...] array — ~10x
// smaller than object JSON and trivial to draw. The full snapshot is cached in
// memory and invalidated on each placement, so reads skip the DB + rebuild.
let fullCache = null;
function fullSnapshot() {
  if (fullCache) return fullCache;
  const rows = fullTiles.all();
  const flat = [];
  for (const r of rows) flat.push(r.x, r.y, COLOR_INDEX.get(r.color) || 0, SYMBOL_INDEX.get(r.symbol) || 0);
  fullCache = { cols: COLS, rows: rowsFor(rows.length), count: rows.length, now: Date.now(), tiles: flat };
  return fullCache;
}
function packSince(ts) {
  const rows = tilesSince.all(ts);
  const flat = [];
  for (const r of rows) flat.push(r.x, r.y, COLOR_INDEX.get(r.color) || 0, SYMBOL_INDEX.get(r.symbol) || 0);
  const count = countAll.get().n;
  return { cols: COLS, rows: rowsFor(count), count, now: Date.now(), tiles: flat };
}

// One-time pre-seed so the grid looks alive on launch. Idempotent: only runs
// while the grid is below SEED_TARGET, so it fires once and never re-seeds after
// real placements push it past the target. Seeds carry a past timestamp and a
// `seed` IP, so they never affect the daily-limit or the live delta feed.
function seedIfNeeded() {
  const have = countAll.get().n;
  if (have >= SEED_TARGET) return;
  const seedRows = rowsFor(SEED_TARGET);
  const taken = new Set(fullTiles.all().map((r) => r.x + "," + r.y));
  const seedStmt = db.prepare(
    `INSERT OR IGNORE INTO cells (x, y, color, symbol, name, ip, created_at) VALUES (?, ?, ?, ?, 'seed', 'seed', ?);`
  );
  const SEED_TS = Date.UTC(2026, 5, 1);
  let added = 0;
  let guard = 0;
  db.exec("BEGIN;");
  while (have + added < SEED_TARGET && guard < SEED_TARGET * 80) {
    guard++;
    const x = Math.floor(Math.random() * COLS);
    const y = Math.floor(Math.random() * seedRows);
    const k = x + "," + y;
    if (taken.has(k)) continue;
    taken.add(k);
    const color = COLORS[Math.floor(Math.random() * COLORS.length)];
    const symbol = SYMBOLS[Math.floor(Math.random() * SYMBOLS.length)];
    seedStmt.run(x, y, color, symbol, SEED_TS + added);
    added++;
  }
  db.exec("COMMIT;");
  fullCache = null;
  console.log(`seeded ${added} cells (target ${SEED_TARGET})`);
}
seedIfNeeded();

const CLIENT_JS = `
(function(){
  var CFG = window.WALL;
  var COLS = CFG.cols, CELL = CFG.cell, colors = CFG.colors, symbols = CFG.symbols;
  var VS = String.fromCharCode(0xFE0E); // force monochrome (text) glyphs, not color emoji
  var canvas = document.getElementById('grid');
  var ctx = canvas.getContext('2d');
  var base = document.createElement('canvas');
  var bctx = base.getContext('2d');
  var statusEl = document.getElementById('status');
  var countEl = document.getElementById('count');
  var pal = document.getElementById('palette');
  var syms = document.getElementById('symbols');
  var sel = { color: colors[0], symbol: symbols[0] };
  var placed = false, rows = 0, since = 0;
  var dpr = window.devicePixelRatio || 1;
  var tiles = new Map();
  var hover = null;

  function key(x,y){ return x+','+y; }
  function setStatus(m){ statusEl.textContent = m; }

  function renderPicker(){
    pal.innerHTML=''; syms.innerHTML='';
    colors.forEach(function(col){
      var b=document.createElement('button'); b.type='button';
      b.className='swatch'+(col===sel.color?' on':''); b.style.background=col; b.title=col;
      b.onclick=function(){ sel.color=col; renderPicker(); }; pal.appendChild(b);
    });
    symbols.forEach(function(sy){
      var b=document.createElement('button'); b.type='button';
      b.className='symbtn'+(sy===sel.symbol?' on':''); b.textContent=sy; b.style.color=sel.color;
      b.onclick=function(){ sel.symbol=sy; renderPicker(); }; syms.appendChild(b);
    });
  }
  renderPicker();

  function drawTile(g,x,y,ci,si){
    g.fillStyle = colors[ci] || '#ECEBE5';
    g.font = '600 14px "IBM Plex Sans", sans-serif';
    g.textAlign='center'; g.textBaseline='middle';
    g.fillText((symbols[si]||'')+VS, x*CELL+CELL/2, y*CELL+CELL/2+1);
  }

  function sizeCanvases(r){
    rows = r;
    var w = COLS*CELL, h = rows*CELL;
    [canvas,base].forEach(function(cv){ cv.width=Math.round(w*dpr); cv.height=Math.round(h*dpr); cv.style.width=w+'px'; cv.style.height=h+'px'; });
    ctx.setTransform(dpr,0,0,dpr,0,0); bctx.setTransform(dpr,0,0,dpr,0,0);
    rebuildBase();
  }

  function rebuildBase(){
    var w = COLS*CELL, h = rows*CELL;
    bctx.clearRect(0,0,w,h);
    bctx.fillStyle='#0F0F12'; bctx.fillRect(0,0,w,h);
    bctx.strokeStyle='#33333d'; bctx.lineWidth=1; bctx.beginPath();
    for(var x=0;x<=COLS;x++){ bctx.moveTo(x*CELL+0.5,0); bctx.lineTo(x*CELL+0.5,h); }
    for(var y=0;y<=rows;y++){ bctx.moveTo(0,y*CELL+0.5); bctx.lineTo(w,y*CELL+0.5); }
    bctx.stroke();
    tiles.forEach(function(v,k){ var p=k.split(','); drawTile(bctx,+p[0],+p[1],v[0],v[1]); });
    paint();
  }

  function paint(){
    var w = COLS*CELL, h = rows*CELL;
    ctx.clearRect(0,0,w,h); ctx.drawImage(base,0,0,w,h);
    if(hover && !placed && !tiles.has(key(hover.x,hover.y))){
      ctx.strokeStyle='#FF5C38'; ctx.lineWidth=2;
      ctx.strokeRect(hover.x*CELL+1, hover.y*CELL+1, CELL-2, CELL-2);
    }
  }

  function addTiles(flat){
    for(var i=0;i+3<flat.length;i+=4){
      var x=flat[i],y=flat[i+1],ci=flat[i+2],si=flat[i+3],k=key(x,y);
      if(!tiles.has(k)){ tiles.set(k,[ci,si]); drawTile(bctx,x,y,ci,si); }
    }
    paint();
  }

  function applyData(d){
    if(d.rows && d.rows!==rows) sizeCanvases(d.rows);
    if(d.tiles && d.tiles.length) addTiles(d.tiles);
    if(typeof d.now==='number') since = d.now;
    if(countEl && typeof d.count==='number') countEl.textContent = d.count+' / '+(COLS*rows)+' squares claimed';
  }

  function cellAt(e){
    var r = canvas.getBoundingClientRect();
    var x = Math.floor((e.clientX-r.left)/CELL), y = Math.floor((e.clientY-r.top)/CELL);
    if(x<0||x>=COLS||y<0||y>=rows) return null;
    return {x:x,y:y};
  }

  canvas.addEventListener('mousemove', function(e){
    var c = cellAt(e);
    if((c&&hover&&c.x===hover.x&&c.y===hover.y)||(!c&&!hover)) return;
    hover = c; paint();
    canvas.style.cursor = (c && !placed && !tiles.has(key(c.x,c.y))) ? 'pointer' : 'default';
  });
  canvas.addEventListener('mouseleave', function(){ hover=null; paint(); });

  canvas.addEventListener('click', function(e){
    var c = cellAt(e); if(!c) return;
    if(tiles.has(key(c.x,c.y))){ setStatus('That square is taken — pick an empty one.'); return; }
    if(placed){ setStatus("You've already left your mark today."); return; }
    var token='';
    if(CFG.turnstileOn){
      token = (window.turnstile && turnstile.getResponse) ? turnstile.getResponse() : '';
      if(!token){ setStatus('Verifying you are human, click your square again in a moment.'); return; }
    }
    setStatus('Placing…');
    fetch('/place',{method:'POST',headers:{'content-type':'application/json'},
      body:JSON.stringify({x:c.x,y:c.y,color:sel.color,symbol:sel.symbol,token:token})})
    .then(function(r){return r.json();})
    .then(function(res){
      if(res.ok){ var cc=res.cell; tiles.set(key(cc.x,cc.y),[cc.ci,cc.si]); drawTile(bctx,cc.x,cc.y,cc.ci,cc.si); hover=null; placed=true; paint(); setStatus('Your mark is up. Come back tomorrow for another.'); }
      else {
        if(window.turnstile && turnstile.reset) turnstile.reset();
        if(res.reason==='taken'){ setStatus('That square was just taken — pick another.'); poll(); }
        else if(res.reason==='daily_limit'){ placed=true; paint(); setStatus("You've already left your mark today."); }
        else if(res.reason==='turnstile_failed'){ setStatus('Verification failed — give it a second and try again.'); }
        else { setStatus('Could not place that. Try again.'); }
      }
    })
    .catch(function(){ if(window.turnstile && turnstile.reset) turnstile.reset(); setStatus('Network hiccup. Try again.'); });
  });

  function poll(){ fetch('/tiles?since='+since).then(function(r){return r.json();}).then(applyData).catch(function(){}); }

  setStatus('Pick a color and a symbol, then click an empty square.');
  fetch('/tiles').then(function(r){return r.json();}).then(applyData).catch(function(){ setStatus('Could not load the wall.'); });
  fetch('/me').then(function(r){return r.json();}).then(function(m){ if(m.placedToday){ placed=true; paint(); setStatus("You've left your mark today. Come back tomorrow for another."); } }).catch(function(){});
  setInterval(poll, 5000);
})();
`;

function buildShell() {
  const cfg = JSON.stringify({ cols: COLS, cell: CELL, colors: COLORS, symbols: SYMBOLS, turnstileOn: !!TURNSTILE_SITE_KEY });
  const esc = (s) => String(s).replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");
  const tsHead = TURNSTILE_SITE_KEY
    ? `<script src="https://challenges.cloudflare.com/turnstile/v0/api.js" async defer></scr` + `ipt>`
    : "";
  const tsWidget = TURNSTILE_SITE_KEY
    ? `<div class="cf-turnstile" data-sitekey="${esc(TURNSTILE_SITE_KEY)}" data-theme="dark" data-appearance="interaction-only" data-size="flexible"></div>`
    : "";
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
${tsHead}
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
  .cf-turnstile{margin:14px 0 0;}
  .cf-turnstile:empty{margin:0;}
  #status{font-family:'JetBrains Mono',monospace;font-size:12.5px;color:var(--acc);margin:14px 0 18px;min-height:16px;}
  .count{font-family:'JetBrains Mono',monospace;font-size:12px;letter-spacing:0.1em;text-transform:uppercase;color:var(--mut);margin-bottom:12px;}
  .gridwrap{overflow-x:auto;padding-bottom:8px;margin-bottom:24px;min-height:320px;}
  #grid{display:block;image-rendering:auto;}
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
  </div>
  ${tsWidget}
  <div id="status"></div>
  <div class="count" id="count">loading…</div>
  <div class="gridwrap"><canvas id="grid"></canvas></div>
  <footer><div class="wrap">This app is real — created, coded, and deployed through DeployMill's tools by an agent. <a href="https://deploymill.com">Ship yours →</a></div></footer>
</main>
<script>window.WALL=${cfg};</script>
<script>${CLIENT_JS}</script>
</body>
</html>`;
}

const SHELL = buildShell();

const app = new Hono();

app.get("/", (c) => {
  c.header("Cache-Control", "public, max-age=60");
  return c.html(SHELL);
});

app.get("/tiles", (c) => {
  const since = c.req.query("since");
  if (since === undefined) {
    c.header("Cache-Control", "public, max-age=10, s-maxage=10");
    return c.json(fullSnapshot());
  }
  c.header("Cache-Control", "no-store");
  return c.json(packSince(Number(since) || 0));
});

app.get("/me", (c) => {
  c.header("Cache-Control", "no-store");
  return c.json({ placedToday: placedToday(clientIp(c)) });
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
  const token = String(body?.token ?? "");
  const gridRows = rowsFor(countAll.get().n);
  if (!Number.isInteger(x) || x < 0 || x >= COLS || !Number.isInteger(y) || y < 0 || y >= gridRows) {
    return c.json({ ok: false, reason: "out_of_range" }, 400);
  }
  if (!COLOR_SET.has(color) || !SYMBOL_SET.has(symbol)) {
    return c.json({ ok: false, reason: "bad_choice" }, 400);
  }
  const ip = clientIp(c);
  if (!(await verifyTurnstile(token, ip))) {
    return c.json({ ok: false, reason: "turnstile_failed" });
  }
  if (placedToday(ip)) return c.json({ ok: false, reason: "daily_limit" });
  try {
    insertCell.run(x, y, color, symbol, ip, Date.now());
  } catch {
    return c.json({ ok: false, reason: "taken" });
  }
  fullCache = null; // invalidate the cached snapshot on a new tile
  return c.json({ ok: true, cell: { x, y, ci: COLOR_INDEX.get(color) || 0, si: SYMBOL_INDEX.get(symbol) || 0 } });
});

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
console.log(`Wall listening on :${port} (sqlite ${persistent ? "persistent" : "in-memory"}, turnstile ${TURNSTILE_SECRET ? "on" : "off"})`);
