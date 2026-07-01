// This file is THE entrypoint — the Dockerfile runs `node src/index.js`. To
// change what the app does, edit (or import into) this file; a new file
// elsewhere won't run unless the Dockerfile's COPY/CMD point at it.
// The SQLite wiring lives in src/db.js. See AGENTS.md for the full contract.
import { serve } from "@hono/node-server";
import { Hono } from "hono";
import { timingSafeEqual } from "node:crypto";
import { db, persistent } from "./db.js";

// Schema + seed run at boot. CREATE TABLE IF NOT EXISTS is idempotent, so this
// is safe to re-run on every start (it doubles as a trivial migration).
db.exec(`
  CREATE TABLE IF NOT EXISTS visits (
    id    INTEGER PRIMARY KEY CHECK (id = 1),
    count INTEGER NOT NULL DEFAULT 0
  );
`);
db.exec(`INSERT OR IGNORE INTO visits (id, count) VALUES (1, 0);`);

const bump = db.prepare(`UPDATE visits SET count = count + 1 WHERE id = 1;`);
const read = db.prepare(`SELECT count FROM visits WHERE id = 1;`);

const app = new Hono();

// Starter landing page with a live persistence demo. It's one self-contained
// block — replace it wholesale when you build the real app (keep/re-add the
// badge markers below on the free tier).
app.get("/", (c) => {
  // A persistent counter: increment on every load. If sqlite is provisioned the
  // number keeps climbing across restarts and redeploys; on the in-memory
  // fallback it resets to 1 each time the container restarts.
  bump.run();
  const { count } = read.get();
  const mode = persistent
    ? "Persisting to a file on a deploymill volume — this number survives restarts and redeploys."
    : "Ephemeral in-memory fallback — provision sqlite to make this number persist.";
  return c.html(
    `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1" />
  <title>wall</title>
  <style>
    *{box-sizing:border-box}
    body{margin:0;min-height:100vh;display:grid;place-items:center;padding:24px;
      font:16px/1.6 system-ui,-apple-system,Segoe UI,Roboto,sans-serif;color:#0b1220;
      background:radial-gradient(1100px 600px at 50% -10%,#eef2fb,#e5e9f4)}
    .card{width:100%;max-width:34rem;padding:40px;text-align:center;background:#fff;
      border:1px solid rgba(11,18,32,.08);border-radius:20px;box-shadow:0 18px 50px rgba(11,18,32,.10)}
    .spark{font-size:36px;line-height:1}
    h1{margin:16px 0 4px;font-size:27px;letter-spacing:-.02em}
    .count{margin:14px 0 6px;font-size:44px;font-weight:700;letter-spacing:-.03em}
    .count span{font-size:14px;font-weight:500;color:#667085;display:block;letter-spacing:0}
    p{margin:0 auto;max-width:27rem;color:#475467}
    .hint{margin-top:20px;font-size:14px;color:#667085}
    code{font-family:ui-monospace,SFMono-Regular,Menlo,monospace;font-size:13px;
      background:#f1f4f9;padding:2px 6px;border-radius:6px;color:#1f2937}
  </style>
</head>
<body>
  <main class="card">
    <div class="spark">🚀</div>
    <h1>wall</h1>
    <div class="count">${count}<span>page views</span></div>
    <p>${mode}</p>
    <p class="hint">node:sqlite on Node 24. Edit <code>src/index.js</code> to build your app — see <code>AGENTS.md</code>.</p>
  </main>
  
</body>
</html>`
  );
});

// Health endpoint — deploymill's canonical "is this deploy good?" signal.
// deploy / rollback / get_app_health and auto-rollback all probe this path and
// treat 200 as the ONLY healthy response. Here we prove the database is actually
// reachable, so a broken DB wiring fails the gate instead of shipping.
app.get("/healthz", (c) => {
  try {
    db.prepare("SELECT 1;").get();
    return c.json({ ok: true });
  } catch (err) {
    return c.json({ ok: false, error: String(err) }, 503);
  }
});

// --- Scheduled-jobs receiver -------------------------------------------------
// POST /_system/tick is where deploymill delivers scheduled "ticks". When your
// app declares schedules in .deploymill/project.json (e.g.
//   "schedules": [{ "name": "daily-digest", "cron": "0 8 * * *" }]
// ), deploymill registers the cron and, on a due minute, POSTs this endpoint
// with `Authorization: Bearer <DM_SCHEDULE_TICK_SECRET>` (an env var deploymill
// injects automatically) and a JSON body { job, scheduledTime }. Ticks are
// at-least-once, so handlers MUST be idempotent — "do the work for whoever is
// DUE", not "fire exactly once".
// See deploymill's deploymill://guides/schedules for the full contract.

const TICK_SECRET = process.env.DM_SCHEDULE_TICK_SECRET ?? "";

function tokenOk(header) {
  if (!TICK_SECRET || !header?.startsWith("Bearer ")) return false;
  const a = Buffer.from(header.slice(7));
  const b = Buffer.from(TICK_SECRET);
  // Length guard is required: timingSafeEqual throws on a length mismatch.
  return a.length === b.length && timingSafeEqual(a, b);
}

// Register your scheduled handlers here, keyed by the schedule `name` from
// .deploymill/project.json. Handlers MUST be idempotent (a tick can fire more
// than once). An app with no schedules is never ticked; an unknown job returns
// 404 — that's the "you declared a schedule but didn't add its handler" signal.
const handlers = {
  // "daily-digest": async () => { /* ... */ },
};

app.post("/_system/tick", async (c) => {
  if (!tokenOk(c.req.header("authorization"))) return c.json({ error: "unauthorized" }, 401);
  const { job } = await c.req.json();
  const handler = handlers[job];
  if (!handler) return c.json({ error: "unknown_job", job }, 404);
  await handler();
  return c.json({ ok: true, job });
});

const port = Number(process.env.PORT) || 3000;
serve({ fetch: app.fetch, port });
console.log(`Listening on :${port} (sqlite ${persistent ? "persistent" : "in-memory"})`);
