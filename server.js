// Sobremesa server: no dependencies, needs Node 18 or newer.
// Serves index.html and writes each day's stories in the background:
//   3 news stories (Gemini + Google Search), 2 culture/place stories (shown on Today),
//   1 kids' story and 1 travel blog (added to Explore).
// Free option: GEMINI_API_KEY. Paid alternative: ANTHROPIC_API_KEY (no live news, so news slots become culture).
// Keys stay here on the server, never in the web page.
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const GEMINI_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODELS = [...new Set([process.env.GEMINI_MODEL, "gemini-3.8-flash", "gemini-3.5-flash", "gemini-3.1-flash-lite"].filter(Boolean))];
const deadModels = new Set(); // models Google says no longer exist (404); skipped from then on
const KEY = process.env.ANTHROPIC_API_KEY;
const MODEL = process.env.CLAUDE_MODEL || "claude-sonnet-5-5";
const PROVIDER = GEMINI_KEY ? "gemini" : KEY ? "claude" : "none";
const DELAY = Number(process.env.SLOT_DELAY_MS || 8000); // gap between stories keeps free-tier per-minute limits happy
const CACHE_FILE = path.join(__dirname, "cache.json");

// Free news source: public Spanish-language RSS feeds. The AI only reads the headline + summary and
// writes its own original piece; the story links back to the article.
const FEEDS = [
  { n: "BBC Mundo", u: "https://feeds.bbci.co.uk/mundo/rss.xml" },
  { n: "El País", u: "https://feeds.elpais.com/mrss-s/pages/ep/site/elpais.com/portada" },
  { n: "DW Español", u: "https://rss.dw.com/xml/rss-sp-all" },
];
let hlCache = { t: 0, items: [] };
let groundBlockedUntil = 0; // set when Google Search grounding is refused (quota), so we stop retrying it for a while

const COUNTRIES = ["España", "México", "Colombia", "Argentina", "Chile", "Perú", "Venezuela", "Ecuador", "Bolivia", "Paraguay", "Uruguay", "Cuba", "República Dominicana", "Puerto Rico", "Costa Rica", "Panamá", "Guatemala", "Honduras", "El Salvador", "Nicaragua", "Guinea Ecuatorial"];
const SLOTS = [
  { kind: "news", topic: "sports or entertainment", len: "short (about 90 words, exactly one section)", lvl: "A2" },
  { kind: "news", topic: "politics, economy or society (neutral and factual, no opinions, present more than one side where there is a debate)", len: "medium (about 180 words, 3 sections)", lvl: "B2" },
  { kind: "news", topic: "science, technology, environment, health or food", len: "medium-long (about 250 words, 3 or 4 sections)", lvl: "B1" },
  { kind: "place", topic: "a city, region, landmark or neighborhood", len: "long (about 320 words, 4 or 5 sections)", lvl: "B1" },
  { kind: "culture", topic: "a tradition, dish, music, festival or everyday custom", len: "short-medium (about 140 words, 2 sections)", lvl: "B2" },
  { kind: "kids", topic: "a children's story", len: "short (about 130 words, 2 or 3 sections)", lvl: "A2" },
  { kind: "travel", topic: "a travel blog post", len: "medium (about 220 words, 3 or 4 sections)", lvl: "B1" },
];
const LEVELS = {
  A2: "CEFR A2: short sentences and common words; present, preterite and ir a + infinitive",
  B1: "CEFR B1: clear connected sentences; preterite, imperfect, present perfect and future",
  B2: "CEFR B2: richer vocabulary and longer sentences; use the subjunctive, conditional and connectors naturally",
};

let cache = { days: {} };
try { cache = JSON.parse(fs.readFileSync(CACHE_FILE, "utf8")); } catch {}
const state = {};
for (const d of Object.keys(cache.days)) state[d] = { stories: cache.days[d], pending: false, t: 0 };

const pad = (n) => String(n).padStart(2, "0");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dayNumber = (s) => { const [y, m, d] = s.split("-").map(Number); return Math.round(Date.UTC(y, m - 1, d) / 864e5); };

// Accept YYYY-M-D from the page, only for yesterday/today/tomorrow (so nobody can run up your usage).
function normalizeDate(s) {
  if (!/^\d{4}-\d{1,2}-\d{1,2}$/.test(s || "")) return null;
  if (Math.abs(dayNumber(s) - Math.floor(Date.now() / 864e5)) > 1) return null;
  const [y, m, d] = s.split("-").map(Number);
  return `${y}-${pad(m)}-${pad(d)}`;
}

const recentTitles = () => Object.keys(cache.days).sort().slice(-5).flatMap((d) => cache.days[d].map((s) => s.t)).slice(-30);

function tail(slot, avoid, pick) {
  return `Length: ${slot.len}. Level: ${LEVELS[slot.lvl]}. True, well-known facts only. Do not reuse any of these already-covered titles: ${avoid}. Each section has a short heading (empty string for the first section) and 1-2 paragraphs. Use a natural mix of tenses for the level, and everyday constructions such as acabar de + infinitive, ir a + infinitive, llevar + gerund, tener que, volver a, seguir + gerund, hay que, tal vez + subjunctive. Return ONLY one JSON object, no markdown: {"cat": a one or two word Spanish category, "t": Spanish headline, "e": one emoji, "secs": [{"h": heading or empty string, "p": [paragraph strings]}], "ph": {"f": one everyday construction that appears in the text, e.g. acabar de + infinitivo, "m": its English meaning, "ex": a short Spanish example sentence}, "w": {14 to 18 useful words or short phrases, each copied EXACTLY as written in the text, lowercase, with a short English meaning}, "hang": {"a": a Spanish word or short phrase closely related to the story (lowercase, letters and spaces only, 4 to 16 letters), "c": a one-sentence Spanish clue for it, "m": its English meaning}, "bub": {"g": [three groups of exactly 3 single Spanish words each, every group sharing one subject related to the story], "n": [three short Spanish group names], "o": one more single word related to the theme that fits none of the groups}}.`.replace('{"cat"', '{' + (pick ? '"pick": the number of the headline you chose, ' : '') + '"cat"');
}

function buildPrompt(date, slot, country, avoid) {
  const intro = {
    news: `Use Google Search to find a real news item from the last 7 days from or about ${country}, on this theme: ${slot.topic}. Write an ORIGINAL summary in your own words (never copy sentences from articles): who, what, where, when and why it matters. Do not invent details. If nothing from the last 7 days exists, use the most recent verifiable item and say when it happened.`,
    place: `Write a vivid, informative piece about ${slot.topic} in ${country} that teaches a learner something real about the country.`,
    culture: `Write about ${slot.topic} in ${country}, with concrete details.`,
    kids: `Write an original children's story (cuento infantil) with a named main character, a simple plot, some repetition and a gentle moral, in the spirit of classic Spanish-language kids' tales. The setting can be anywhere in the Spanish-speaking world (consider ${country}).`,
    travel: `Write a first-person travel blog post about visiting ${country}: concrete places to see, things to eat, practical tips and small personal moments, in a warm informal voice.`,
  }[slot.kind];
  return `You write for a Spanish-learning app. Today is ${date}. ${intro} ${tail(slot, avoid, false)}`;
}

function buildFeedPrompt(date, slot, avoid, items) {
  const list = items.map((it, i) => `${i}. [${it.src}] ${it.title} - ${it.desc}`).join("\n");
  return `You write for a Spanish-learning app. Today is ${date}. Below are recent headlines with short summaries from Spanish-language news feeds. Choose ONE item about Spain or Latin America that fits this theme: ${slot.topic}. If none fits exactly, choose the most interesting item about the Spanish-speaking world. Write an ORIGINAL summary in your own words (never copy sentences), using ONLY facts stated in the chosen item; do not invent details, names or numbers. ${tail(slot, avoid, true)}\n\nHeadlines:\n${list}`;
}

function parseJsonObject(text) {
  const a = text.indexOf("{"), b = text.lastIndexOf("}");
  return JSON.parse(text.slice(a, b + 1));
}

const clean = (t) => String(t || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<[^>]+>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/\s+/g, " ").trim();
const tag = (x, t) => { const m = x.match(new RegExp(`<${t}[^>]*>([\\s\\S]*?)</${t}>`, "i")); return m ? m[1] : ""; };

async function loadHeadlines() {
  if (hlCache.items.length && Date.now() - hlCache.t < 30 * 60e3) return hlCache.items;
  const items = [];
  await Promise.all(FEEDS.map(async (f) => {
    try {
      const r = await fetch(f.u, { signal: AbortSignal.timeout(8000), headers: { "user-agent": "Mozilla/5.0 Sobremesa" } });
      if (!r.ok) return;
      const xml = await r.text();
      for (const m of Array.from(xml.matchAll(/<item\b[\s\S]*?<\/item>/gi)).slice(0, 15)) {
        const title = clean(tag(m[0], "title")), link = clean(tag(m[0], "link")), desc = clean(tag(m[0], "description")).slice(0, 220);
        if (title && /^https:\/\//.test(link)) items.push({ src: f.n, title, desc, link });
      }
    } catch (e) { console.error("feed failed:", f.n, e.message); }
  }));
  const pool = items.sort(() => Math.random() - 0.5).slice(0, 40);
  if (pool.length) hlCache = { t: Date.now(), items: pool };
  return pool;
}

async function askGemini(prompt, grounded) {
  const errs = [];
  let fatal = false;
  for (let round = 0; round < 2 && !fatal; round++) {
    let only429 = true;
    for (const model of GEMINI_MODELS) {
      if (deadModels.has(model)) continue;
      const body = { contents: [{ parts: [{ text: prompt }] }] };
      if (grounded) body.tools = [{ google_search: {} }]; else body.generationConfig = { responseMimeType: "application/json" };
      const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
        method: "POST",
        headers: { "x-goog-api-key": GEMINI_KEY, "content-type": "application/json" },
        body: JSON.stringify(body),
      });
      if (r.ok) {
        const j = await r.json();
        const c = (j.candidates && j.candidates[0]) || {};
        const text = ((c.content && c.content.parts) || []).map((p) => p.text || "").join("");
        const chunks = (c.groundingMetadata && c.groundingMetadata.groundingChunks) || [];
        const sources = chunks.map((g) => g.web).filter((w) => w && /^https:\/\//.test(w.uri || "")).slice(0, 3).map((w) => ({ n: String(w.title || "fuente").slice(0, 60), u: w.uri }));
        return { obj: parseJsonObject(text), sources };
      }
      const msg = (await r.text()).replace(/\s+/g, " ").slice(0, 160);
      errs.push(`${model} ${r.status}: ${msg}`);
      if (r.status === 404) deadModels.add(model);
      if (r.status !== 429) only429 = false;
      if (![400, 403, 404, 429, 500, 503].includes(r.status)) { fatal = true; break; }
      if (grounded) break; // search grounding: one attempt, the caller falls back to news feeds
    }
    if (grounded || !only429) break;
    await sleep(15000); // every model said "too many requests": wait a bit and try the chain once more
  }
  throw new Error("Gemini failed - " + (errs.join(" | ") || "no model available"));
}

async function askClaude(prompt) {
  const r = await fetch("https://api.anthropic.com/v1/messages", {
    method: "POST",
    headers: { "x-api-key": KEY, "anthropic-version": "2023-06-01", "content-type": "application/json" },
    body: JSON.stringify({ model: MODEL, max_tokens: 4000, messages: [{ role: "user", content: prompt }] }),
  });
  if (!r.ok) throw new Error(`Claude API ${r.status}: ${(await r.text()).slice(0, 300)}`);
  const j = await r.json();
  return { obj: parseJsonObject((j.content || []).filter((b) => b.type === "text").map((b) => b.text).join("")), sources: [] };
}

const ask = (prompt, grounded) => (PROVIDER === "gemini" ? askGemini(prompt, grounded) : askClaude(prompt));

async function makeStory(date, i, avoid) {
  const slot = SLOTS[i], country = COUNTRIES[(dayNumber(date) * 5 + i * 3) % COUNTRIES.length];
  const note = (e) => { state[date].detail = e.message.slice(0, 700); };
  let kind = slot.kind, res = null;
  if (kind === "news") {
    if (PROVIDER === "gemini" && Date.now() > groundBlockedUntil) {
      try { res = await ask(buildPrompt(date, slot, country, avoid), true); }
      catch (e) { groundBlockedUntil = Date.now() + 6 * 36e5; console.error("Google Search grounding refused; using news feeds for 6h:", e.message); note(e); }
    }
    if (!res) {
      try {
        const items = await loadHeadlines();
        if (items.length >= 5) {
          const r = await ask(buildFeedPrompt(date, slot, avoid, items), false);
          const it = items[Number(r.obj.pick)];
          res = { obj: r.obj, sources: it ? [{ n: it.src, u: it.link }] : [] };
        }
      } catch (e) { console.error("news from feeds failed:", e.message); note(e); }
    }
    if (!res) kind = "culture";
  }
  if (!res) res = await ask(buildPrompt(date, { ...slot, kind }, country, avoid), false);
  return { ...res.obj, i, k: kind, lvl: slot.lvl, src: res.sources };
}

async function run(date) {
  const st = state[date], avoid = recentTitles().join(" | ") || "none";
  for (let i = 0; i < SLOTS.length; i++) {
    try { st.stories.push(await makeStory(date, i, avoid)); }
    catch (e) { console.error(`slot ${i} failed:`, e.message); st.detail = e.message.slice(0, 700); }
    if (i < SLOTS.length - 1) await sleep(DELAY);
  }
  st.pending = false; st.t = Date.now();
  if (!st.stories.length) { st.error = "generation failed"; return; }
  cache.days[date] = st.stories;
  for (const k of Object.keys(cache.days).sort().slice(0, -30)) { delete cache.days[k]; delete state[k]; }
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch {}
}

function ensureRun(date) {
  let st = state[date];
  if (!st || (!st.pending && !st.stories.length && Date.now() - st.t > 30000)) {
    st = state[date] = { stories: [], pending: true, error: null, detail: null, t: Date.now() };
    run(date).catch((e) => { st.pending = false; st.error = e.message; });
  }
  return st;
}

const json = (res, code, obj, extra = {}) => { res.writeHead(code, { "content-type": "application/json", ...extra }); res.end(JSON.stringify(obj)); };

http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/api/stories") {
    const date = normalizeDate(url.searchParams.get("date"));
    if (!date) return json(res, 400, { error: "bad date" });
    if (PROVIDER === "none") return json(res, 500, { error: "No API key set", detail: "Set GEMINI_API_KEY (free) or ANTHROPIC_API_KEY on the server.", pending: false, stories: [] });
    const st = ensureRun(date);
    return json(res, 200, { date, stories: st.stories, pending: st.pending, error: st.stories.length ? null : st.error, detail: st.stories.length ? null : st.detail }, { "cache-control": "no-store" });
  }
  if (url.pathname === "/api/status") {
    return json(res, 200, { provider: PROVIDER, searchGroundingPaused: Date.now() < groundBlockedUntil, models: PROVIDER === "gemini" ? GEMINI_MODELS : [MODEL], days: Object.keys(state).sort().map((d) => ({ date: d, stories: state[d].stories.length, kinds: state[d].stories.map((s) => s.k), pending: state[d].pending, error: state[d].error, detail: state[d].detail })) });
  }
  if (url.pathname === "/" || url.pathname === "/index.html") {
    try {
      res.writeHead(200, { "content-type": "text/html; charset=utf-8", "cache-control": "no-cache" });
      return res.end(fs.readFileSync(path.join(__dirname, "index.html")));
    } catch {
      res.writeHead(500, { "content-type": "text/plain; charset=utf-8" });
      return res.end("index.html was not found. Put index.html in the same folder as server.js, then refresh.");
    }
  }
  res.writeHead(404, { "content-type": "text/plain" }); res.end("Not found");
}).listen(PORT, () => console.log(`Sobremesa running on http://localhost:${PORT} (story writer: ${PROVIDER})`));
