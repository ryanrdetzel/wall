# The DeployMill Wall

A collaborative color + symbol grid. Pick a color and a symbol, then claim one square on a shared grid. One square per person per day.

Built and deployed on [DeployMill](https://deploymill.com) entirely by an AI agent, and used as the live demo on the landing page:

**https://wall-detzel.deploymill.app**

## Stack

- Node 24 + [Hono](https://hono.dev)
- Persistent SQLite via the built-in `node:sqlite`, on a mounted volume
- Cloudflare Turnstile for (invisible) bot protection
- Canvas rendering + a compact packed tile snapshot, so the first load stays fast as the grid fills

All secrets (the Turnstile secret, the database URL) are injected at runtime via environment variables and the DeployMill secret vault. None are committed to this repo.
