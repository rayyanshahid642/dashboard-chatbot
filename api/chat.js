// Vercel serverless proxy for the dashboard-chatbot.
//
// The browser POSTs to /api/chat; this function forwards the message to the
// n8n webhook whose URL lives only in the WEBHOOK_URL environment variable
// (configured in Vercel → Project → Settings → Environment Variables).
//
// Upstream responses (status + body) are relayed back so the frontend's
// existing error handling (404, non-OK, plain-text, JSON) keeps working.
//
// Ban handling
// ------------
// When the agent replies with the exact keyword "Ban" (moderation decision),
// the proxy does NOT relay that text. It records the caller's IP in an
// optional Redis store (Upstash REST / Vercel KV) and answers 403
// { banned: true }. Every request checks the store first, so a banned IP never
// reaches the n8n workflow again.
//
//   REDIS_URL                         (Redis Cloud / any standard Redis, redis:// or rediss://)
//   UPSTASH_REDIS_REST_URL/TOKEN      (or KV_REST_API_URL/TOKEN for Upstash REST / Vercel KV)
//
// Without those env vars the IP isn't remembered server-side, but the browser
// still shows the banned screen (and the "Ban" reply is still never relayed).

const UPSTREAM_TIMEOUT_MS = 60_000;
const STORE_TIMEOUT_MS = 3_000;
const MAX_MESSAGE_LENGTH = 2000; // matches the textarea maxlength in index.html
const BAN_TEXT = "Ban";
const BAN_KEY_PREFIX = "ban:";

/* ---------------- client IP ---------------- */

function getClientIp(req) {
  const xff = req.headers["x-forwarded-for"];
  const forwarded = Array.isArray(xff) ? xff[0] : xff;
  const raw = forwarded || req.headers["x-real-ip"] || req.socket?.remoteAddress || "";
  return String(raw).split(",")[0].trim().replace(/^::ffff:/, "");
}

/* ---------------- request body ---------------- */

async function readJsonBody(req) {
  if (req.body !== undefined && req.body !== null) {
    if (typeof req.body === "string") {
      try { return JSON.parse(req.body); } catch { return null; }
    }
    if (Buffer.isBuffer(req.body)) {
      try { return JSON.parse(req.body.toString("utf8")); } catch { return null; }
    }
    if (typeof req.body === "object") return req.body;
  }

  // Fallback for runtimes/servers that don't pre-parse the body.
  const chunks = [];
  for await (const chunk of req) {
    chunks.push(typeof chunk === "string" ? Buffer.from(chunk) : chunk);
  }
  const raw = Buffer.concat(chunks).toString("utf8");
  if (!raw) return null;
  try { return JSON.parse(raw); } catch { return null; }
}

/* ---------------- ban detection ---------------- */

// Pull the reply text out of whatever the workflow returns — same key order
// the frontend uses, so "plain text Ban", { reply: "Ban" }, [{ output: "Ban" }]
// and nested shapes all match.
function extractReply(data) {
  if (data == null) return null;

  if (typeof data === "string") return data;

  if (Array.isArray(data)) {
    for (const item of data) {
      const reply = extractReply(item);
      if (reply != null) return reply;
    }
    return null;
  }

  if (typeof data === "object") {
    const keys = ["reply", "message", "text", "output", "response", "answer", "content", "result"];
    for (const k of keys) {
      const v = data[k];
      if (typeof v === "string" && v.trim()) return v;
      if (v && typeof v === "object") {
        const reply = extractReply(v);
        if (reply != null) return reply;
      }
    }
  }

  return null;
}

function isBanReply(data) {
  const reply = extractReply(data);
  return typeof reply === "string" && reply.trim() === BAN_TEXT;
}

/* ---------------- optional persistent IP blocklist ----------------
   Two backends are supported, picked automatically from env vars:

   1. Standard Redis (Redis Cloud / any `redis://` or `rediss://` URL):
        REDIS_URL  (also KV_URL or any *_REDIS_URL, e.g. IP_REDIS_URL)
   2. Upstash Redis REST / Vercel KV:
        UPSTASH_REDIS_REST_URL + UPSTASH_REDIS_REST_TOKEN
        (or KV_REST_API_URL + KV_REST_API_TOKEN)

   REST wins if both are present. Without either, bans stay browser-only. */

function banStoreConfig() {
  const restUrl = process.env.UPSTASH_REDIS_REST_URL || process.env.KV_REST_API_URL;
  const restToken = process.env.UPSTASH_REDIS_REST_TOKEN || process.env.KV_REST_API_TOKEN;
  if (restUrl && restToken) {
    return { type: "rest", url: restUrl.replace(/\/+$/, ""), token: restToken };
  }

  // Standard Redis connection URLs. Marketplace integrations often prefix the
  // variable with the database name (e.g. IP_REDIS_URL), so accept any
  // *_REDIS_URL variable as well as the conventional REDIS_URL / KV_URL names.
  const candidates = [process.env.REDIS_URL, process.env.KV_URL];
  for (const [key, value] of Object.entries(process.env)) {
    if (/(?:^|_)REDIS_URL$/i.test(key)) candidates.push(value);
  }
  for (const value of candidates) {
    if (typeof value === "string" && /^rediss?:\/\//i.test(value.trim())) {
      return { type: "tcp", url: value.trim() };
    }
  }

  return null;
}

// Reuse one connection across warm invocations.
let tcpClient = null;
let tcpClientUrl = null;

function getTcpClient(url) {
  const live = tcpClient && tcpClientUrl === url &&
    ["wait", "connect", "connecting", "ready"].includes(tcpClient.status);
  if (live) return tcpClient;

  const Redis = require("ioredis");
  const client = new Redis(url, {
    lazyConnect: true,
    enableReadyCheck: false,
    enableOfflineQueue: false,
    connectTimeout: STORE_TIMEOUT_MS,
    commandTimeout: STORE_TIMEOUT_MS,
    maxRetriesPerRequest: 1,
    retryStrategy: () => null   // never reconnect in the background
  });
  client.on("error", (err) => console.error("api/chat: redis connection error:", err?.message || err));
  tcpClient = client;
  tcpClientUrl = url;
  return client;
}

async function tcpStoreCommand(url, command) {
  const [op, ...args] = command;
  let client = null;
  try {
    client = getTcpClient(url);
    if (client.status === "wait") await client.connect();

    if (op === "GET") {
      return { ok: true, configured: true, result: await client.get(args[0]) };
    }
    if (op === "SET") {
      await client.set(args[0], args[1]);
      return { ok: true, configured: true, result: "OK" };
    }
    return { ok: false, configured: true };
  } catch (err) {
    console.error("api/chat: ban store error:", err?.message || err);
    try { if (client) client.disconnect(); } catch { /* ignore */ }
    if (tcpClient === client) { tcpClient = null; tcpClientUrl = null; }
    return { ok: false, configured: true };
  }
}

// Runs one command against whichever store is configured. Never throws: a
// broken or unconfigured store must not take the chat down.
async function banStoreCommand(command) {
  const config = banStoreConfig();
  if (!config) return { ok: false, configured: false };
  if (config.type === "tcp") return tcpStoreCommand(config.url, command);

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), STORE_TIMEOUT_MS);
  try {
    const res = await fetch(config.url, {
      method: "POST",
      headers: {
        Authorization: `Bearer ${config.token}`,
        "Content-Type": "application/json"
      },
      body: JSON.stringify(command),
      signal: controller.signal
    });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    const json = await res.json();
    if (json && json.error) throw new Error(json.error);
    return { ok: true, configured: true, result: json?.result ?? null };
  } catch (err) {
    console.error("api/chat: ban store error:", err?.message || err);
    return { ok: false, configured: true };
  } finally {
    clearTimeout(timeout);
  }
}

async function isIpBanned(ip) {
  if (!ip) return false;
  const { ok, result } = await banStoreCommand(["GET", BAN_KEY_PREFIX + ip]);
  return ok && result != null;
}

async function banIp(ip) {
  if (!ip) return;
  await banStoreCommand(["SET", BAN_KEY_PREFIX + ip, "1"]);
}

/* ---------------- handler ---------------- */

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  const clientIp = getClientIp(req);

  // Lightweight status check: lets the page show the banned screen on load.
  // `store` is a non-sensitive hint about which blocklist backend is active.
  if (req.method === "GET") {
    const config = banStoreConfig();
    const store = !config ? "none" : config.type === "tcp" ? "redis" : "rest";
    return res.status(200).json({ banned: await isIpBanned(clientIp), store });
  }

  if (req.method !== "POST") {
    res.setHeader("Allow", "GET, POST");
    return res.status(405).json({ error: "Method not allowed" });
  }

  if (await isIpBanned(clientIp)) {
    return res.status(403).json({ error: "banned", banned: true });
  }

  const webhookUrl = process.env.WEBHOOK_URL;
  if (!webhookUrl) {
    console.error("api/chat: WEBHOOK_URL environment variable is not set");
    return res.status(500).json({ error: "Chat backend is not configured." });
  }

  const body = await readJsonBody(req);
  const message = typeof body?.message === "string" ? body.message.trim() : "";
  if (!message) {
    return res.status(400).json({ error: "A non-empty 'message' field is required." });
  }
  if (message.length > MAX_MESSAGE_LENGTH) {
    return res.status(413).json({ error: `Message is too long (max ${MAX_MESSAGE_LENGTH} characters).` });
  }

  const sessionId = typeof body.sessionId === "string"
    ? body.sessionId.slice(0, 64)
    : "";

  // Forward only the fields the workflow expects — nothing else from the client.
  const payload = {
    sessionId,
    message,
    sentAt: new Date().toISOString(),
    source: "chat"
  };

  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), UPSTREAM_TIMEOUT_MS);

  try {
    const upstream = await fetch(webhookUrl, {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        "Accept": "application/json"
      },
      body: JSON.stringify(payload),
      signal: controller.signal
    });

    const raw = await upstream.text();

    let data = raw;
    try { if (raw) data = JSON.parse(raw); } catch { /* plain-text upstream reply */ }

    // The agent's moderation verdict — never shown as a chat bubble.
    if (upstream.ok && isBanReply(data)) {
      await banIp(clientIp);
      return res.status(403).json({ error: "banned", banned: true });
    }

    if (typeof data === "string") {
      const trimmed = data.trim();
      if (!trimmed) return res.status(upstream.status).end();
      return res.status(upstream.status).type("text/plain; charset=utf-8").send(trimmed);
    }

    return res.status(upstream.status).json(data);
  } catch (err) {
    if (err && err.name === "AbortError") {
      console.error("api/chat: upstream timed out");
      return res.status(504).json({ error: "The assistant took too long to respond." });
    }
    console.error("api/chat: upstream request failed:", err?.message || err);
    return res.status(502).json({ error: "Could not reach the chat workflow." });
  } finally {
    clearTimeout(timeout);
  }
};
