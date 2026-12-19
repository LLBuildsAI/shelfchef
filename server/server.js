/* ShelfChef Cloud — tiny zero-dependency proxy.
   Holds the ONE owner API key server-side so app users never enter a key.
   POST /scan {image: dataUrl, zone, deviceId} -> {ingredients, scansRemaining}
   GET  /health -> {ok:true}
   Env: OPENAI_API_KEY or GEMINI_API_KEY (one required), PORT (default 8787),
        FREE_SCANS_PER_DAY (default 5, per device; 0 = unlimited),
        MAX_IMAGE_MB (default 6). */
"use strict";
const http = require("http");

const PORT = Number(process.env.PORT || 8787);
const FREE = Number(process.env.FREE_SCANS_PER_DAY ?? 5);
const MAX_BYTES = Number(process.env.MAX_IMAGE_MB || 6) * 1024 * 1024 * 1.4; // base64 overhead
const PROMPT = "You are a kitchen inventory scanner. Identify every distinct food ingredient visible in this photo of a fridge/freezer/cabinet/shelf. " +
  "Reply with ONLY a JSON array, no markdown, of objects {\"name\": lowercase singular generic ingredient name, \"brand\": brand name if readable on label else \"\", \"qty\": short quantity estimate, \"confidence\": 0.0-1.0, \"box\": [ymin,xmin,ymax,xmax] bounding box in 0-1000 coordinates}. " +
  "Read brand names off labels when visible. Be specific: name the exact product type, never generic labels like canned food or canned soup. Ignore non-food items and duplicates. If nothing is identifiable, reply [].";

/* Per-device daily metering (in-memory; swap for Redis/DB when scaling).
   Also a crude per-IP burst limit to blunt abuse. */
const usage = new Map();   // deviceId -> {day, count}
const bursts = new Map();  // ip -> [timestamps]
function meter(deviceId, ip) {
  const now = Date.now();
  const hits = (bursts.get(ip) || []).filter(t => now - t < 60000);
  if (hits.length >= 40) return { error: "Too many scans — wait a minute and try again.", status: 429 };
  hits.push(now); bursts.set(ip, hits);
  if (!FREE) return { remaining: null };
  const day = new Date().toISOString().slice(0, 10);
  const u = usage.get(deviceId) || { day, count: 0 };
  if (u.day !== day) { u.day = day; u.count = 0; }
  if (u.count >= FREE) return { error: `Daily free cloud scans used (${FREE}). Quick-tap, barcode and voice adding are always free.`, status: 429 };
  u.count++; usage.set(deviceId, u);
  return { remaining: FREE - u.count };
}

function parseList(text) {
  const m = String(text).match(/\[[\s\S]*\]/);
  if (!m) return [];
  try { return JSON.parse(m[0]).filter(x => x && x.name).map(x => ({
    name: String(x.name).toLowerCase().trim(), brand: String(x.brand || "").trim(), qty: String(x.qty || "1"),
    confidence: Math.max(0, Math.min(1, Number(x.confidence) || 0.8)),
    box: Array.isArray(x.box) && x.box.length === 4 ? x.box.map(Number) : null })); }
  catch (e) { return []; }
}

async function scanOpenAI(image) {
  const res = await fetch("https://api.openai.com/v1/chat/completions", {
    method: "POST",
    headers: { "Content-Type": "application/json", "Authorization": "Bearer " + process.env.OPENAI_API_KEY },
    body: JSON.stringify({ model: process.env.OPENAI_MODEL || "gpt-4o-mini", max_tokens: 900,
      messages: [{ role: "user", content: [
        { type: "text", text: PROMPT }, { type: "image_url", image_url: { url: image } } ] }] })
  });
  if (!res.ok) throw new Error("Vision provider error " + res.status + ": " + (await res.text()).slice(0,300));
  const j = await res.json();
  return parseList(j.choices && j.choices[0] && j.choices[0].message.content);
}
async function scanGemini(image) {
  const model = process.env.GEMINI_MODEL || "gemini-flash-latest"; // free-tier Flash, vision-capable
  const res = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent?key=${encodeURIComponent(String(process.env.GEMINI_API_KEY).trim())}`, {
    method: "POST", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ generationConfig: { temperature: 0, maxOutputTokens: 700, thinkingConfig: { thinkingBudget: 0 } }, contents: [{ parts: [{ text: PROMPT },
      { inline_data: { mime_type: (image.match(/data:([^;]+)/) || [])[1] || "image/jpeg",
                       data: image.split(",")[1] || "" } } ] }] })
  });
  if (!res.ok) throw new Error("Vision provider error " + res.status + ": " + (await res.text()).slice(0,300));
  const j = await res.json();
  const parts = j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts || [];
  return parseList(parts.map(p => p.text || "").join("\n"));
}

function send(res, status, obj) {
  res.writeHead(status, { "Content-Type": "application/json",
    "Access-Control-Allow-Origin": "*", "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Allow-Methods": "GET,POST,OPTIONS" });
  res.end(JSON.stringify(obj));
}

http.createServer((req, res) => {
  if (req.method === "OPTIONS") return send(res, 204, {});
  if (req.method === "GET" && (req.url === "/health" || req.url === "/"))
    return send(res, 200, { ok: true, configured: !!(process.env.OPENAI_API_KEY || process.env.GEMINI_API_KEY) });
  if (req.method !== "POST" || req.url !== "/scan") return send(res, 404, { error: "Not found" });
  if (!process.env.OPENAI_API_KEY && !process.env.GEMINI_API_KEY)
    return send(res, 503, { error: "ShelfChef Cloud is not configured yet." });

  let body = "", tooBig = false;
  req.on("data", chunk => { body += chunk; if (body.length > MAX_BYTES) { tooBig = true; req.destroy(); } });
  req.on("end", async () => {
    if (tooBig) return send(res, 413, { error: "Photo too large — try again closer." });
    let j; try { j = JSON.parse(body); } catch (e) { return send(res, 400, { error: "Bad request" }); }
    if (!j.image || !String(j.image).startsWith("data:image/"))
      return send(res, 400, { error: "Send a photo to scan." });
    const deviceId = String(j.deviceId || "unknown").slice(0, 64);
    const m = meter(deviceId, req.socket.remoteAddress || "?");
    if (m.error) return send(res, m.status, { error: m.error });
    try {
      const ingredients = process.env.OPENAI_API_KEY ? await scanOpenAI(j.image) : await scanGemini(j.image);
      send(res, 200, { ingredients, scansRemaining: m.remaining });
    } catch (e) { console.error("scan error:", e.message); send(res, 502, { error: "Scan failed: " + e.message }); }
  });
}).listen(PORT, () => console.log(`ShelfChef Cloud on :${PORT} (free scans/day/device: ${FREE || "unlimited"})`));
