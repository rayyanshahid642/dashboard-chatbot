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

## Environment variables

| Name          | Required | Description                                              |
| ------------- | -------- | -------------------------------------------------------- |
| `WEBHOOK_URL` | yes      | n8n **production** webhook URL (workflow must be active) |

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
