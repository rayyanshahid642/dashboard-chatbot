# dashboard-chatbot

A single-page chat UI that talks to an [n8n](https://n8n.io) workflow through a Vercel serverless proxy.

```
webhook-dashboard/
├── index.html        # chat frontend (static, no build step)
├── api/chat.js       # Vercel function — forwards messages to the n8n webhook
├── dev-server.cjs    # zero-dependency local dev server (node dev-server.cjs)
├── package.json
├── .env.example      # template for local dev
└── .gitignore
```

## How it works

```
browser ──POST /api/chat──▶ Vercel function (api/chat.js) ──POST──▶ n8n webhook
        ◀──── reply ──────                     ◀──── reply ──────
```

- `WEBHOOK_URL` is stored **only** as a server-side environment variable, so the
  webhook address never appears in the page source.
- The function forwards `{ sessionId, message, sentAt, source: "chat" }` and
  relays the upstream status/body back to the browser.
- The frontend handles JSON (`reply`/`message`/`text`/… or raw JSON), plain-text
  replies, and errors (404, 5xx, network).

## Ban handling

When the agent decides the rules were broken (rude, time wasting, …) it replies
with the exact keyword `Ban`:

1. `api/chat.js` recognises that reply and **never relays it** to the browser.
2. If an IP blocklist store is configured (`REDIS_URL`, or Upstash REST env
   vars — see below), the caller's IP is saved as the key `ban:<ip>` = `1`
   and every later request from that IP gets `403 { "banned": true }` without
   calling n8n at all.
3. The frontend shows a simple full-screen "Access restricted" view and
   remembers it in `localStorage`. On load it also asks `GET /api/chat` whether
   the current IP is banned.

Only the exact reply `Ban` (trimmed) counts — e.g. `"Ban please"` or
`"Banned"` are treated as normal chat replies. Without the optional store the
banned screen is browser-local only (clearing site data bypasses it).

## Environment variables

| Name          | Required | Description                                              |
| ------------- | -------- | -------------------------------------------------------- |
| `WEBHOOK_URL` | yes      | n8n **production** webhook URL (workflow must be active) |
| `REDIS_URL` (also `KV_URL` or any `*_REDIS_URL`, e.g. `IP_REDIS_URL`) | no | Standard Redis connection string (`redis://…` / `rediss://…`, e.g. the **Redis** Redis Cloud integration on Vercel Marketplace) — enables persistent IP bans |
| `UPSTASH_REDIS_REST_URL` / `UPSTASH_REDIS_REST_TOKEN` (or `KV_REST_API_URL` / `KV_REST_API_TOKEN`) | no | Upstash Redis REST / Vercel KV credentials — alternative store for persistent IP bans |

If both a REST store and `REDIS_URL` are present, the REST store is used. Only
one is needed. Without any of them, the ban is browser-only.

## Deploy on Vercel

1. Push this folder to a GitHub repository.
2. In Vercel: **Add New → Project → Import** the repo (no framework preset needed).
3. Add `WEBHOOK_URL` under **Settings → Environment Variables** (Production + Preview).
4. Deploy. Every `git push` redeploys automatically.

> **Important:** use the production webhook URL (`https://<instance>/webhook/<id>`),
> not the `/webhook-test/<id>` URL — test URLs only listen while the n8n editor
> is in "Listen for test event" mode and will 404 once deployed.

If the n8n webhook node has CORS restrictions, no extra config is needed for the
proxy (it calls n8n server-to-server). Direct browser calls would need the Vercel
domain in the node's allowed origins.

## Local development

No dependencies needed:

```bash
cp .env.example .env        # put your webhook URL in .env
npm run dev                 # = node dev-server.cjs → http://localhost:3000
```

`dev-server.cjs` serves `index.html` and routes `POST /api/chat` to the same
`api/chat.js` handler Vercel runs.

Alternatively, with the Vercel CLI: `npm i -g vercel`, then `vercel dev` (it
reads the same `.env`).

> Testing against the n8n **test** webhook (`/webhook-test/<id>`)? It only
> answers while the workflow editor is in "Listen for test event" mode —
> otherwise the proxy relays n8n's 404 and the chat shows "workflow isn't
> listening right now". That's expected; use the production URL for deployment.
