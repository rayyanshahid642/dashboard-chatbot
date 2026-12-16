// Vercel serverless proxy for the dashboard-chatbot.
//
// The browser POSTs to /api/chat; this function forwards the message to the
// n8n webhook whose URL lives only in the WEBHOOK_URL environment variable
// (configured in Vercel → Project → Settings → Environment Variables).
//
// Upstream responses (status + body) are relayed back so the frontend's
// existing error handling (404, non-OK, plain-text, JSON) keeps working.

const UPSTREAM_TIMEOUT_MS = 60_000;
const MAX_MESSAGE_LENGTH = 2000; // matches the textarea maxlength in index.html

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

module.exports = async function handler(req, res) {
  res.setHeader("Cache-Control", "no-store");

  if (req.method !== "POST") {
    res.setHeader("Allow", "POST");
    return res.status(405).json({ error: "Method not allowed" });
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
