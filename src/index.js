// The DeployMill Wall — a public collaborative message wall.
// Entrypoint (the Dockerfile runs `node src/index.js`). SQLite wiring is in
// src/db.js; persistence comes from the `database: { provider: "sqlite" }` block
// in .deploymill/project.json (reconcile provisions the volume + DATABASE_URL).
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { db, persistent } from "./db.js";

// Schema runs at boot. CREATE TABLE IF NOT EXISTS is idempotent, so it doubles
// as a trivial migration.
db.exec(`
  CREATE TABLE IF NOT EXISTS posts (
    id         INTEGER PRIMARY KEY,
    name       TEXT NOT NULL DEFAULT 'anon',
    body       TEXT NOT NULL,
    created_at INTEGER NOT NULL
  );
`);

const insertPost = db.prepare(
  `INSERT INTO posts (name, body, created_at) VALUES (?, ?, ?);`
);
const recentPosts = db.prepare(
  `SELECT name, body, created_at FROM posts ORDER BY id DESC LIMIT 200;`
);
const countPosts = db.prepare(`SELECT COUNT(*) AS n FROM posts;`);

const app = new Hono();

// --- helpers ---------------------------------------------------------------
function esc(s) {
  return String(s)
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

function ago(ts) {
  const s = Math.max(0, Math.floor((Date.now() - ts) / 1000));
  if (s < 60) return "just now";
  const m = Math.floor(s / 60);
  if (m < 60) return m + "m ago";
  const h = Math.floor(m / 60);
  if (h < 24) return h + "h ago";
  return Math.floor(h / 24) + "d ago";
}

// Best-effort per-IP cooldown to slow spam. In-memory, resets on restart —
// enough to blunt a hammering loop without a real rate-limit dependency.
const lastPost = new Map();
const COOLDOWN_MS = 4000;
function cooldownOk(ip) {
  const now = Date.now();
  const prev = lastPost.get(ip) || 0;
  if (now - prev < COOLDOWN_MS) return false;
  lastPost.set(ip, now);
  return true;
}

const NAME_MAX = 32;
const BODY_MAX = 240;

// --- page ------------------------------------------------------------------
function page(notice) {
  const rows = recentPosts.all();
  const { n } = countPosts.get();
  const cards = rows
    .map(
      (r) => `
      <li class="note">
        <p class="note-body">${esc(r.body)}</p>
        <div class="note-meta"><span class="note-name">${esc(r.name)}</span><span class="note-time">${ago(r.created_at)}</span></div>
      </li>`
    )
    .join("");
  const empty = rows.length
    ? ""
    : `<li class="note note-empty"><p class="note-body">Nobody's left a mark yet. Be the first.</p></li>`;
  const noticeHtml = notice
    ? `<div class="notice">${esc(notice)}</div>`
    : "";
  return `<!doctype html>
<html lang="en">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>The DeployMill Wall</title>
<meta name="description" content="A public collaborative wall, built and deployed on DeployMill by an AI agent. Leave your mark." />
<link rel="preconnect" href="https://fonts.googleapis.com">
<link rel="preconnect" href="https://fonts.gstatic.com" crossorigin>
<link href="https://fonts.googleapis.com/css2?family=Big+Shoulders+Display:wght@700;800;900&family=JetBrains+Mono:wght@400;500;700&family=IBM+Plex+Sans:wght@400;500&display=swap" rel="stylesheet">
<style>
  :root{--acc:#FF5C38;--bg:#0B0B0D;--ink:#ECEBE5;--line:#26262C;--mut:#86868F;--card:#131316;}
  *{box-sizing:border-box;}
  body{margin:0;background:var(--bg);color:var(--ink);font-family:'IBM Plex Sans',sans-serif;-webkit-font-smoothing:antialiased;}
  a{color:inherit;}
  ::selection{background:var(--acc);color:var(--bg);}
  .wrap{max-width:1080px;margin:0 auto;padding:0 24px;}
  header{border-bottom:1px solid var(--line);}
  .top{display:flex;align-items:center;justify-content:space-between;height:60px;gap:16px;}
  .brand{display:flex;align-items:center;gap:10px;font-family:'JetBrains Mono',monospace;font-size:12.5px;letter-spacing:0.06em;color:var(--mut);}
  .brand b{width:14px;height:14px;background:var(--acc);display:inline-block;}
  .brand a{color:var(--acc);text-decoration:none;}
  .hero{padding:clamp(36px,6vw,72px) 0 28px;}
  .eyebrow{font-family:'JetBrains Mono',monospace;font-size:11.5px;letter-spacing:0.16em;text-transform:uppercase;color:var(--mut);}
  h1{font-family:'Big Shoulders Display',sans-serif;font-weight:900;font-size:clamp(48px,10vw,120px);line-height:0.86;letter-spacing:0.01em;text-transform:uppercase;margin:10px 0 0;}
  h1 span{color:var(--acc);}
  .sub{font-size:17px;line-height:1.5;color:#B4B4BC;max-width:560px;margin:18px 0 0;}
  form{margin:28px 0 0;display:grid;grid-template-columns:220px 1fr auto;gap:12px;align-items:start;}
  @media(max-width:680px){form{grid-template-columns:1fr;}}
  input,textarea{font-family:'IBM Plex Sans',sans-serif;font-size:15px;color:var(--ink);background:var(--card);border:1px solid var(--line);padding:14px 15px;width:100%;}
  input:focus,textarea:focus{outline:none;border-color:var(--acc);}
  textarea{resize:vertical;min-height:52px;}
  .hp{position:absolute;left:-9999px;width:1px;height:1px;overflow:hidden;}
  button{font-family:'JetBrains Mono',monospace;font-weight:700;font-size:13px;text-transform:uppercase;letter-spacing:0.04em;color:var(--bg);background:var(--acc);border:0;padding:14px 22px;cursor:pointer;white-space:nowrap;transition:filter .15s;}
  button:hover{filter:brightness(1.12);}
  .notice{margin:16px 0 0;font-family:'JetBrains Mono',monospace;font-size:12.5px;color:var(--acc);}
  .count{margin:40px 0 16px;font-family:'JetBrains Mono',monospace;font-size:12px;letter-spacing:0.12em;text-transform:uppercase;color:var(--mut);border-top:1px solid var(--line);padding-top:24px;}
  .grid{list-style:none;margin:0 0 64px;padding:0;display:grid;grid-template-columns:repeat(auto-fill,minmax(240px,1fr));gap:14px;}
  .note{background:var(--card);border:1px solid var(--line);border-left:3px solid var(--acc);padding:18px 18px 14px;display:flex;flex-direction:column;gap:12px;}
  .note-empty{border-left-color:var(--line);color:var(--mut);}
  .note-body{margin:0;font-size:15px;line-height:1.5;white-space:pre-wrap;word-break:break-word;}
  .note-meta{display:flex;align-items:baseline;justify-content:space-between;gap:10px;font-family:'JetBrains Mono',monospace;font-size:11.5px;}
  .note-name{color:var(--acc);}
  .note-time{color:var(--mut);}
  footer{border-top:1px solid var(--line);padding:24px 0;font-family:'JetBrains Mono',monospace;font-size:11.5px;color:var(--mut);}
  footer a{color:var(--acc);text-decoration:none;}
</style>
</head>
<body>
<header><div class="wrap top">
  <span class="brand"><b></b> THE WALL</span>
  <span class="brand">built on <a href="https://deploymill.com">DeployMill</a></span>
</div></header>
<main class="wrap">
  <section class="hero">
    <div class="eyebrow">A live demo · deployed by an agent</div>
    <h1>Leave your <span>mark.</span></h1>
    <p class="sub">This whole page was built and shipped on DeployMill by an AI agent, database and all. Post something and watch it stick, it's saved to a real database on a real volume.</p>
    <form method="post" action="/post">
      <input name="name" maxlength="${NAME_MAX}" placeholder="your name (optional)" autocomplete="off" />
      <textarea name="body" maxlength="${BODY_MAX}" placeholder="say something…" required></textarea>
      <input class="hp" name="website" tabindex="-1" autocomplete="off" aria-hidden="true" />
      <button type="submit">Post ▸</button>
    </form>
    ${noticeHtml}
  </section>
  <div class="count">${n} mark${n === 1 ? "" : "s"} on the wall${persistent ? "" : " · (ephemeral — DB not provisioned)"}</div>
  <ul class="grid">${empty}${cards}</ul>
</main>
<footer><div class="wrap">This app is real. It was created, coded, and deployed through DeployMill's tools by an agent. <a href="https://deploymill.com">Ship yours →</a></div></footer>
</body>
</html>`;
}

app.get("/", (c) => c.html(page("")));

app.post("/post", async (c) => {
  const form = await c.req.parseBody();
  // Honeypot: real users never fill a hidden field. Silently accept + drop.
  if (form.website) return c.redirect("/");
  const ip =
    c.req.header("x-forwarded-for")?.split(",")[0].trim() ||
    c.req.header("x-real-ip") ||
    "anon";
  if (!cooldownOk(ip)) return c.html(page("Easy there — one post every few seconds."));
  const body = String(form.body ?? "").trim().slice(0, BODY_MAX);
  if (!body) return c.html(page("Write something first."));
  const name = (String(form.name ?? "").trim().slice(0, NAME_MAX)) || "anon";
  insertPost.run(name, body, Date.now());
  return c.redirect("/");
});

// Health endpoint — deploymill probes this after every deploy (200 = healthy).
// Running SELECT 1 fails the gate if the DB wiring is broken instead of shipping.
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
