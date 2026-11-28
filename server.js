// Sobremesa server: no dependencies, needs Node 18 or newer.
// It serves index.html and writes 3 fresh Spanish stories per day with an AI model.
// Free option: set GEMINI_API_KEY (Google's Gemini API has a free tier).
// Or set ANTHROPIC_API_KEY to use Claude instead (paid). Keys stay here on the server, never in the web page.
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const GEMINI_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODEL = process.env.GEMINI_MODEL || "gemini-3.5-flash";
const KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
const PROVIDER = GEMINI_KEY ? "gemini" : KEY ? "claude" : "none";
const CACHE_FILE = path.join(__dirname, "cache.json");

const TOPICS = ["food and drink", "music", "film and series", "sport", "history", "traditions and festivals", "language and expressions", "cities and travel", "science and nature", "art and literature", "everyday life", "technology and society"];
const LENGTHS = ["short (about 90 words, exactly one section)", "medium (about 180 words, 3 sections)", "long (about 320 words, 4 or 5 sections)"];

let cache = { days: {} };
try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")); } catch {}
const inflight = {};

const pad = (n) => String(n).padStart(2, "0");
const dayNumber = (s) => { const [y, m, d] = s.split("-").map(Number); return Math.round(Date.UTC(y, m - 1, d) / 864e5); };

// Accept YYYY-M-D from the page, only for yesterday/today/tomorrow (so nobody can run up your bill).
function normalizeDate(s) {
  if (!/^\d{4}-\d{1,2}-\d{1,2}$/.test(s || "")) return null;
  if (Math.abs(dayNumber(s) - Math.floor(Date.now() / 864e5)) > 1) return null;
  const [y, m, d] = s.split("-").map(Number);
  return `${y}-${pad(m)}-${pad(d)}`;
}

function recentTitles() {
  return Object.keys(cache.days).sort().slice(-7).flatMap((d) => cache.days[d].map((s) => s.t)).slice(-20);
}

function buildPrompt(date, topic, length, avoid) {
  return `You write for a Spanish-learning app for intermediate learners (B1-B2). Today is ${date}. Write ONE magazine-style story in natural Spanish about this theme from the Spanish-speaking world: ${topic}. Pick something specific and surprising, not the obvious cliché. Use true, well-known facts only, in a warm human voice. Do not repeat any of these already-covered titles: ${avoid}. Length: ${length}. Each section has a short heading (empty string for the first section) and 1-2 paragraphs. Use a mix of tenses (present, preterite, imperfect, present perfect, future, plus conditional or subjunctive where natural) and everyday constructions such as acabar de + infinitive, ir a + infinitive, llevar + gerund, tener que, volver a, seguir + gerund, hay que, tal vez + subjunctive. Return ONLY one JSON object, no markdown: {"cat": a one or two word Spanish category, "t": Spanish headline, "e": one emoji, "secs": [{"h": heading or empty string, "p": [paragraph strings]}], "ph": {"f": one everyday construction that appears in the text, e.g. acabar de + infinitivo, "m": its English meaning, "ex": a short Spanish example sentence}, "w": {14 to 18 useful words or short phrases, each copied EXACTLY as written in the text, lowercase, with a short English meaning}, "hang": {"a": a Spanish word or short phrase closely related to the story (lowercase, letters and spaces only, 4 to 16 letters), "c": a one-sentence Spanish clue for it, "m": its English meaning}, "bub": {"g": [three groups of exactly 3 single Spanish words each, every group sharing one subject related to the story], "n": [three short Spanish group names], "o": one more single word related to the theme that fits none of the groups}}.`;
}

function parseJsonObject(text) {
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  return JSON.parse(text.slice(a, b + 1));
}

async function askGemini(prompt) {
  const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${GEMINI_MODEL}:generateContent`, {
    method: "POST",
    headers: { "x-goog-api-key": GEMINI_KEY, "content-type": "application/json" },
    body: JSON.stringify({ contents: [{ parts: [{ text: prompt }] }], generationConfig: { responseMimeType: "application/json" } }),
  });
  if (!r.ok) throw new Error(`Gemini API ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  const parts = (j.candidates && j.candidates[0] && j.candidates[0].content && j.candidates[0].content.parts) || [];
  return parseJsonObject(parts.map((p) => p.text || "").join(""));
}

async function askClaude(prompt) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 4000, messages: [{ role: "user", content: prompt }] }),
  });
  if (!r.ok) throw new Error(`Claude API ${r.status}: ${(await r.text()).slice(0, 200)}`);
  const j = await r.json();
  return parseJsonObject((j.content || []).filter((b) => b.type === "text").map((b) => b.text).join(""));
}

const askModel = (prompt) => (PROVIDER === "gemini" ? askGemini(prompt) : askClaude(prompt));

async function generate(date) {
  const n = dayNumber(date), avoid = recentTitles().join(" | ") || "none";
  const results = await Promise.allSettled(LENGTHS.map((len, i) => askModel(buildPrompt(date, TOPICS[(n * 3 + i) % TOPICS.length], len, avoid))));
  const stories = results.filter((r) => r.status === "fulfilled").map((r) => r.value);
  if (!stories.length) throw new Error(results.map((r) => r.reason && r.reason.message).join(" | "));
  cache.days[date] = stories;
  const keep = Object.keys(cache.days).sort().slice(-30);
  for (const k of Object.keys(cache.days)) if (!keep.includes(k)) delete cache.days[k];
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch {}
  return stories;
}

const send = (res, code, type, body, extra = {}) => { res.writeHead(code, { "content-type": type, ...extra }); res.end(body); };

http.createServer(async (req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/api/stories") {
    const date = normalizeDate(url.searchParams.get("date"));
    if (!date) return send(res, 400, "application/json", JSON.stringify({ error: "bad date" }));
    if (PROVIDER === "none") return send(res, 500, "application/json", JSON.stringify({ error: "Set GEMINI_API_KEY (free) or ANTHROPIC_API_KEY" }));
    try {
      const stories = cache.days[date] || await (inflight[date] ||= generate(date).finally(() => delete inflight[date]));
      return send(res, 200, "application/json", JSON.stringify({ date, stories }), { "cache-control": "public, max-age=300" });
    } catch (e) {
      console.error(e.message);
      return send(res, 502, "application/json", JSON.stringify({ error: "generation failed" }));
    }
  }
  if (url.pathname === "/" || url.pathname === "/index.html") {
    try {
      return send(res, 200, "text/html; charset=utf-8", fs.readFileSync(path.join(__dirname, "index.html")), { "cache-control": "no-cache" });
    } catch {
      return send(res, 500, "text/plain; charset=utf-8", "index.html was not found. Put index.html in the same folder as server.js, then refresh.");
    }
  }
  send(res, 404, "text/plain", "Not found");
}).listen(PORT, () => console.log(`Sobremesa running on http://localhost:${PORT} (story writer: ${PROVIDER})`));
