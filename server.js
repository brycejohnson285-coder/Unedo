// Sobremesa server: no dependencies, needs Node 18 or newer.
// Serves index.html and writes each day's stories in the background:
//   3 news stories (Gemini + Google Search), 2 culture/place stories (shown on Today),
//   1 kids' story and 1 travel blog (added to Explore).
// Providers: set GEMINI_API_KEY and/or GROQ_API_KEY. Both offer usage-limited free access;
// check each provider's current plan and limits. With both keys, stories are split and providers back each other up.
// Keys stay here on the server, never in the web page.
const http = require("http");
const fs = require("fs");
const path = require("path");

const PORT = process.env.PORT || 3000;
const GEMINI_KEY = process.env.GEMINI_API_KEY;
const GEMINI_MODELS = [...new Set([process.env.GEMINI_MODEL, "gemini-3.8-flash", "gemini-3.5-flash-lite"].filter(Boolean))];
const deadModels = new Set(); // models Google says no longer exist (404); skipped from then on
const GROQ_KEY = process.env.GROQ_API_KEY;
const GROQ_MODELS = [...new Set([process.env.GROQ_MODEL, "openai/gpt-oss-20b", "openai/gpt-oss-120b", "qwen/qwen3.8-27b"].filter(Boolean))];
const USE_SEARCH = process.env.USE_SEARCH === "1"; // Google Search grounding is off by default: free keys are usually refused, and news comes from RSS feeds
const RETRY_WAIT = Number(process.env.RETRY_WAIT_MS || 30000); // minimum gap before a retry is allowed
const AI_TIMEOUT = Number(process.env.AI_TIMEOUT_MS || 90000); // an AI that hangs this long counts as failed, so the other one takes over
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
for (const d of Object.keys(cache.days)) state[d] = { stories: cache.days[d], pending: false, t: 0, done: cache.days[d].length, failed: 0, fallbacks: 0, total: SLOTS.length };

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

// Grammar points, by level. Each story is built around one of them (chosen by day and slot, so they rotate)
// and the "Frase útil" box teaches it with a one-line tip.
const GRAMMAR = [
  { lvl: "A2", f: "ir a + infinitivo", m: "to be going to (near future)", tip: "Plans: Voy a viajar en verano.", ex: "Voy a visitar Cusco." },
  { lvl: "A2", f: "tener que + infinitivo", m: "to have to", tip: "Obligation: Tengo que estudiar hoy.", ex: "Tenemos que salir temprano." },
  { lvl: "A2", f: "hay que + infinitivo", m: "one must (general rule)", tip: "Impersonal 'you must': Hay que reservar con tiempo.", ex: "Hay que probar el mole." },
  { lvl: "A2", f: "soler + infinitivo", m: "to usually do", tip: "Habits: Suelo desayunar a las ocho.", ex: "Suelen cenar muy tarde." },
  { lvl: "A2", f: "empezar a + infinitivo", m: "to start doing", tip: "Beginning an action: Empezó a llover.", ex: "Empecé a aprender español." },
  { lvl: "A2", f: "estar + gerundio", m: "to be doing (right now)", tip: "Ongoing action: Está cocinando.", ex: "Están bailando en la plaza." },
  { lvl: "A2", f: "hace + tiempo + que", m: "it has been ... since", tip: "Hace dos años que vivo aquí.", ex: "Hace tres días que llueve." },
  { lvl: "A2", f: "antes de / después de + infinitivo", m: "before / after doing", tip: "Antes de salir, cierra la puerta.", ex: "Después de comer, dimos un paseo." },
  { lvl: "A2", f: "más / menos ... que", m: "more / less ... than", tip: "Comparisons: Lima es más grande que Cusco.", ex: "Este café es más fuerte que ese." },
  { lvl: "A2", f: "ser y estar", m: "to be (what it is vs how it is)", tip: "Ser = identity or traits; estar = state or location.", ex: "La sopa es peruana, pero está fría." },
  { lvl: "A2", f: "volver a + infinitivo", m: "to do again", tip: "Repeat an action: Volví a llamarla.", ex: "Quiero volver a viajar." },
  { lvl: "A2", f: "seguir + gerundio", m: "to keep doing", tip: "Continuing: Sigue lloviendo.", ex: "Sigo estudiando español." },
  { lvl: "A2", f: "me gusta / me encanta + infinitivo", m: "I like / love doing", tip: "Likes: Me encanta caminar.", ex: "Me encanta cocinar con mi abuela." },
  { lvl: "A2", f: "acabar de + infinitivo", m: "to have just done", tip: "Recent past: Acabo de llegar.", ex: "Acabamos de comer." },
  { lvl: "B1", f: "pretérito e imperfecto juntos", m: "past tenses together", tip: "Imperfect sets the scene (hacía sol); preterite moves the story (llegó un tren).", ex: "Llovía cuando salimos." },
  { lvl: "B1", f: "pretérito perfecto (he / has / ha + participio)", m: "present perfect", tip: "Experiences up to now: He visitado Chile dos veces.", ex: "Nunca he probado el ceviche." },
  { lvl: "B1", f: "futuro simple", m: "will (future)", tip: "Predictions and plans: Mañana lloverá.", ex: "Viajaré a Bogotá en mayo." },
  { lvl: "B1", f: "condicional para aconsejar (podrías, deberías)", m: "would / should for advice", tip: "Soft advice: Deberías probar la arepa.", ex: "Podrías visitar el mercado." },
  { lvl: "B1", f: "imperativo", m: "commands and instructions", tip: "Tú commands: Mira, prueba, ven.", ex: "Prueba el mezcal despacio." },
  { lvl: "B1", f: "se impersonal / pasiva refleja", m: "'se' for general statements", tip: "Se habla español aquí = Spanish is spoken here.", ex: "Se come muy bien en Oaxaca." },
  { lvl: "B1", f: "cuando + subjuntivo", m: "when (a future event)", tip: "Future time uses the subjunctive: Cuando llegue, te llamo.", ex: "Cuando vaya a Lima, comeré ceviche." },
  { lvl: "B1", f: "para que + subjuntivo", m: "so that", tip: "Purpose with a new subject: Te lo explico para que lo entiendas.", ex: "Habla despacio para que todos entiendan." },
  { lvl: "B1", f: "tal vez / quizás + subjuntivo", m: "maybe", tip: "Doubt: Tal vez llueva mañana.", ex: "Quizás vayamos a la playa." },
  { lvl: "B1", f: "ojalá + subjuntivo", m: "I hope / if only", tip: "Wishes: Ojalá haga buen tiempo.", ex: "Ojalá pueda viajar pronto." },
  { lvl: "B1", f: "llevar + gerundio", m: "to have been doing for a period", tip: "Llevo dos años estudiando español.", ex: "Lleva una hora esperando." },
  { lvl: "B1", f: "dejar de + infinitivo", m: "to stop doing", tip: "Dejé de fumar = I quit smoking.", ex: "Dejó de llover." },
  { lvl: "B1", f: "estar a punto de + infinitivo", m: "to be about to", tip: "Estoy a punto de salir.", ex: "El tren está a punto de llegar." },
  { lvl: "B1", f: "echar de menos / darse cuenta de", m: "to miss / to realize", tip: "Echo de menos a mi familia. Me di cuenta de que era tarde.", ex: "Echo de menos el café de casa." },
  { lvl: "B1", f: "valer la pena / tener ganas de", m: "to be worth it / to feel like", tip: "Vale la pena visitarlo. Tengo ganas de viajar.", ex: "Vale la pena subir al castillo." },
  { lvl: "B2", f: "si + imperfecto de subjuntivo, condicional", m: "hypotheticals (If I had..., I would...)", tip: "Si tuviera tiempo, viajaría más.", ex: "Si pudiera, viviría junto al mar." },
  { lvl: "B2", f: "pluscuamperfecto (había + participio)", m: "past before another past", tip: "Cuando llegué, ya habían salido.", ex: "Ya había cenado cuando llamaste." },
  { lvl: "B2", f: "condicional perfecto (habría + participio)", m: "would have", tip: "Habría ido, pero no tenía tiempo.", ex: "Habríamos llegado antes sin el tráfico." },
  { lvl: "B2", f: "aunque + subjuntivo", m: "even if (uncertain)", tip: "Aunque llueva, saldremos = even if it rains.", ex: "Aunque sea caro, vale la pena." },
  { lvl: "B2", f: "a pesar de que / a pesar de + infinitivo", m: "despite / even though", tip: "A pesar de la lluvia, fuimos.", ex: "A pesar de ser pequeño, es famoso." },
  { lvl: "B2", f: "no solo ... sino también", m: "not only ... but also", tip: "No solo canta, sino también compone.", ex: "No solo es bonito, sino también barato." },
  { lvl: "B2", f: "voz pasiva (ser + participio)", m: "passive voice", tip: "El puente fue construido en 1900.", ex: "La iglesia fue fundada en 1650." },
  { lvl: "B2", f: "lo que / lo cual", m: "what / which (relative clauses)", tip: "Lo que más me gusta es el ambiente.", ex: "Llegó tarde, lo cual no me sorprendió." },
  { lvl: "B2", f: "cuanto más ... más ...", m: "the more ... the more ...", tip: "Cuanto más practico, más aprendo.", ex: "Cuanto más camino, mejor me siento." },
  { lvl: "B2", f: "se me olvidó / se me cayó", m: "accidental 'se' (it slipped my mind)", tip: "Se me olvidó el paraguas.", ex: "Se me perdió la llave." },
  { lvl: "B2", f: "es importante / es necesario que + subjuntivo", m: "impersonal opinions + subjunctive", tip: "Es importante que descanses.", ex: "Es necesario que reserves hoy." },
  { lvl: "B2", f: "como si + imperfecto de subjuntivo", m: "as if", tip: "Habla como si lo supiera todo.", ex: "Camina como si tuviera prisa." },
];
function grammarFor(date, i, lvl) {
  const pool = GRAMMAR.filter((g) => g.lvl === lvl);
  return pool[(dayNumber(date) * 2 + i * 3) % pool.length];
}

function tail(slot, avoid, pick, g) {
  const schema = `{"cat":"categoría en español","t":"titular en español","e":"un emoji","secs":[{"h":"encabezado o cadena vacía","p":["párrafo en español"]}],"ph":{"ex":"ejemplo breve que usa el punto gramatical"},"w":{"palabra en el texto":"English meaning"},"hang":{"a":"palabra relacionada","c":"pista en español en una oración","m":"English meaning"},"bub":{"g":[["palabra1","palabra2","palabra3"],["palabra4","palabra5","palabra6"],["palabra7","palabra8","palabra9"]],"n":["grupo 1","grupo 2","grupo 3"],"o":"otra palabra"}}`;
  const pickField = pick ? ` Add the numeric field "pick" with the zero-based index of the selected headline.` : "";
  return `Length: ${slot.len}. Level: ${LEVELS[slot.lvl]}. True, well-known facts only. Do not reuse any of these already-covered titles: ${avoid}. Each section has a short heading (empty string for the first section) and 1-2 paragraphs. Use a natural mix of tenses for the level. GRAMMAR FOCUS: build the story so that it uses "${g.f}" (${g.m}) naturally at least twice, with different verbs, and copy one such phrase exactly as written into the glossary "w". Do not use acabar de + infinitive unless it is the grammar focus, and avoid repeating the same filler constructions. Return ONLY one valid JSON object, with double-quoted keys and string values, no markdown or surrounding commentary. Follow this valid JSON shape and replace every example value with real content: ${schema}. In "w", include 14 to 18 useful words or short phrases copied exactly from the story, lowercase, with short English meanings. In "bub.g", include three groups of exactly three single Spanish words, each group sharing a subject related to the story. In "hang.a", use 4 to 16 lowercase letters/spaces. ${pickField}`;
}

function buildPrompt(date, slot, country, avoid, g) {
  const intro = {
    news: `Use Google Search to find a real news item from the last 7 days from or about ${country}, on this theme: ${slot.topic}. Write an ORIGINAL summary in your own words (never copy sentences from articles): who, what, where, when and why it matters. Do not invent details. If nothing from the last 7 days exists, use the most recent verifiable item and say when it happened.`,
    place: `Write a vivid, informative piece about ${slot.topic} in ${country} that teaches a learner something real about the country.`,
    culture: `Write about ${slot.topic} in ${country}, with concrete details.`,
    kids: `Write an original children's story (cuento infantil) with a named main character, a simple plot, some repetition and a gentle moral, in the spirit of classic Spanish-language kids' tales. The setting can be anywhere in the Spanish-speaking world (consider ${country}).`,
    travel: `Write a first-person travel blog post about visiting ${country}: concrete places to see, things to eat, practical tips and small personal moments, in a warm informal voice.`,
  }[slot.kind];
  return `You write for a Spanish-learning app. Today is ${date}. ${intro} ${tail(slot, avoid, false, g)}`;
}

function buildFeedPrompt(date, slot, avoid, items, g) {
  const list = items.map((it, i) => `${i}. [${it.src}] ${it.title} - ${it.desc}`).join("\n");
  return `You write for a Spanish-learning app. Today is ${date}. Below are recent headlines with short summaries from Spanish-language news feeds. Choose ONE item about Spain or Latin America that fits this theme: ${slot.topic}. If none fits exactly, choose the most interesting item about the Spanish-speaking world. Write an ORIGINAL summary in your own words (never copy sentences), using ONLY facts stated in the chosen item; do not invent details, names or numbers. ${tail(slot, avoid, true, g)}\n\nHeadlines:\n${list}`;
}

function parseJsonObject(text) {
  const raw = String(text || "").trim();
  if (!raw) throw new Error("AI returned an empty response instead of JSON");
  const a = raw.indexOf("{"), b = raw.lastIndexOf("}");
  if (a < 0 || b < a) throw new Error(`AI response did not contain a complete JSON object (received ${raw.length} characters)`);
  try {
    const parsed = JSON.parse(raw.slice(a, b + 1));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) throw new Error("top-level JSON value was not an object");
    return parsed;
  } catch (e) {
    throw new Error(`AI returned invalid or incomplete JSON: ${String(e.message || e).slice(0, 180)}`);
  }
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

async function askGemini(prompt, grounded, quick) {
  const errs = [];
  const maxAttempts = quick ? 1 : 3;
  for (const model of GEMINI_MODELS) {
    if (deadModels.has(model)) continue;
    for (let attempt = 0; attempt < maxAttempts; attempt++) {
      try {
        const body = { contents: [{ parts: [{ text: prompt }] }] };
        if (grounded) body.tools = [{ google_search: {} }];
        else body.generationConfig = { responseMimeType: "application/json" };
        const r = await fetch(`https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`, {
          method: "POST",
          headers: { "x-goog-api-key": GEMINI_KEY, "content-type": "application/json" },
          signal: AbortSignal.timeout(AI_TIMEOUT),
          body: JSON.stringify(body),
        });
        if (r.ok) {
          const j = await r.json();
          const c = (j.candidates && j.candidates[0]) || {};
          const output = ((c.content && c.content.parts) || []).map((p) => p.text || "").join("");
          const chunks = (c.groundingMetadata && c.groundingMetadata.groundingChunks) || [];
          const sources = chunks.map((g) => g.web).filter((w) => w && /^https:\/\//.test(w.uri || "")).slice(0, 3).map((w) => ({ n: String(w.title || "fuente").slice(0, 60), u: w.uri }));
          return { obj: parseJsonObject(output), sources };
        }
        const msg = (await r.text()).replace(/\s+/g, " ").slice(0, 180);
        errs.push(`${model} ${r.status}: ${msg}`);
        if (r.status === 404) { deadModels.add(model); break; }
        if (grounded) break; // Search grounding is optional; caller falls back to RSS headlines.
        if ([500, 502, 503, 504].includes(r.status) && attempt + 1 < maxAttempts) {
          await sleep(1500 * (attempt + 1));
          continue;
        }
        if (r.status === 429 || [400, 403].includes(r.status)) break;
        break;
      } catch (e) {
        errs.push(`${model}: ${String(e.message || e).slice(0, 160)}`);
        if (grounded || attempt + 1 >= maxAttempts) break;
        await sleep(1500 * (attempt + 1));
      }
    }
    if (grounded) break;
  }
  throw new Error("Gemini failed - " + (errs.join(" | ") || "no configured model was available"));
}

async function askGroq(prompt) {
  const errs = [];
  for (const model of GROQ_MODELS) {
    if (deadModels.has("groq:" + model)) continue;
    for (const json of [true, false]) {
      const body = { model, messages: [{ role: "user", content: prompt }], temperature: 0.5, max_tokens: 4500 };
      if (json) body.response_format = { type: "json_object" };
      const r = await fetch("https://api.groq.com/openai/v1/chat/completions", {
        method: "POST",
        headers: { authorization: `Bearer ${GROQ_KEY}`, "content-type": "application/json" },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(AI_TIMEOUT),
      });
      if (r.ok) {
        const j = await r.json();
        const choice = j.choices && j.choices[0];
        const output = choice && choice.message && choice.message.content || "";
        if (choice && choice.finish_reason === "length") {
          errs.push(`Groq ${model}: response hit the output-token limit and was truncated`);
          break;
        }
        try {
          return { obj: parseJsonObject(output), sources: [] };
        } catch (e) {
          errs.push(`Groq ${model}: ${e.message}`);
          break; // try the next model instead of failing the whole provider immediately
        }
      }
      const msg = (await r.text()).replace(/\s+/g, " ").slice(0, 180);
      errs.push(`Groq ${model} ${r.status}: ${msg}`);
      if (r.status === 404 || /decommissioned|no longer supported/i.test(msg)) {
        deadModels.add("groq:" + model);
        break;
      }
      if (r.status === 400 && json && /json|response_format/i.test(msg)) continue;
      if (r.status === 429) throw new Error("Groq failed - " + errs.join(" | "));
      // Try the next configured model for model-specific or temporary server errors.
      break;
    }
  }
  throw new Error("Groq failed - " + (errs.join(" | ") || "no configured model was available"));
}

// Every provider that has a key is used. Story i prefers provider (i mod count), so the work is split,
// and if that provider fails (limit reached, outage) the next one takes over, so a story is rarely lost.
const PROVIDERS = [];
if (GEMINI_KEY) PROVIDERS.push({ name: "gemini", ask: (p) => askGemini(p, false, PROVIDERS.length > 1), gap: 0, last: 0, cool: 0 });
if (GROQ_KEY) PROVIDERS.push({ name: "groq", ask: askGroq, gap: Number(process.env.GROQ_GAP_MS || 25000), last: 0, cool: 0 }); // gap respects Groq's per-minute token limit
const PROVIDER = PROVIDERS.length ? PROVIDERS.map((p) => p.name).join(" + ") : "none";

// A story only counts if it is complete and usable; otherwise it is treated as a failure and the next AI tries.
function validStory(o) {
  if (!o || !o.t || !o.cat || !Array.isArray(o.secs) || !o.w || typeof o.w !== "object") return false;
  const txt = o.secs.map((s) => (s && Array.isArray(s.p) ? s.p.join(" ") : "")).join(" ").toLowerCase();
  return txt.length > 20 && Object.keys(o.w).filter((k) => txt.includes(String(k).toLowerCase())).length >= 4;
}

const recentErrors = []; // shown on /api/status so a missing story can be diagnosed

async function askAny(prompt, i) {
  const n = PROVIDERS.length, order = [];
  const start = process.env.SPLIT === "0" ? 0 : i; // SPLIT=0: always try Gemini first, then Groq as backup
  for (let k = 0; k < n; k++) order.push(PROVIDERS[(start + k) % n]);
  let ready = order.filter((p) => p.cool <= Date.now());
  if (!ready.length) {
    const nextAvailable = Math.min(...order.map((p) => p.cool));
    const cooldownMs = Math.max(0, nextAvailable - Date.now());
    if (cooldownMs > 60000) {
      throw new Error(`All AI providers are cooling down; try again in about ${Math.ceil(cooldownMs / 60000)} minute(s)`);
    }
    await sleep(cooldownMs);
    ready = order.filter((p) => p.cool <= Date.now());
  }
  const errs = [];
  for (const p of ready) {
    const wait = p.last + p.gap - Date.now();
    if (wait > 0) await sleep(wait);
    try {
      const out = await p.ask(prompt);
      if (!validStory(out.obj)) throw new Error(`${p.name} returned an incomplete story`);
      p.last = Date.now();
      out.by = p.name;
      return out;
    } catch (e) {
      p.last = Date.now();
      errs.push(e.message);
      if (/\b429\b/.test(e.message)) p.cool = Date.now() + (/per day|daily|PerDay|RPD|TPD/i.test(e.message) ? 6 * 36e5 : 90e3);
      else if (/timeout|aborted|\b5\d\d\b/i.test(e.message)) p.cool = Date.now() + 45e3; // slow or down: go straight to the other AI for a bit
      recentErrors.push({ at: new Date().toISOString(), story: i, ai: p.name, error: e.message.slice(0, 220) });
      if (recentErrors.length > 12) recentErrors.shift();
      console.error(`${p.name} failed on story ${i}:`, e.message.slice(0, 200));
    }
  }
  throw new Error(errs.join(" || ").slice(0, 700));
}

async function makeStory(date, i, avoid) {
  const slot = SLOTS[i], country = COUNTRIES[(dayNumber(date) * 5 + i * 3) % COUNTRIES.length];
  const note = (e) => { state[date].detail = e.message.slice(0, 700); };
  const g = grammarFor(date, i, slot.lvl);
  let kind = slot.kind, res = null;
  if (kind === "news") {
    if (USE_SEARCH && GEMINI_KEY && Date.now() > groundBlockedUntil) {
      try { res = await askGemini(buildPrompt(date, slot, country, avoid, g), true); }
      catch (e) { groundBlockedUntil = Date.now() + 6 * 36e5; console.error("Google Search grounding refused; using news feeds for 6h:", e.message); note(e); }
    }
    if (!res) {
      try {
        const items = await loadHeadlines();
        if (items.length >= 5) {
          const r = await askAny(buildFeedPrompt(date, slot, avoid, items, g), i);
          const it = items[Number(r.obj.pick)];
          res = { obj: r.obj, sources: it ? [{ n: it.src, u: it.link }] : [], by: r.by };
        }
      } catch (e) { console.error("news from feeds failed:", e.message); note(e); }
    }
    if (!res) kind = "culture";
  }
  if (!res) res = await askAny(buildPrompt(date, { ...slot, kind }, country, avoid, g), i);
  return { ...res.obj, ph: { f: g.f, m: g.m, tip: g.tip, ex: (res.obj.ph && res.obj.ph.ex) || g.ex }, i, k: kind, lvl: slot.lvl, src: res.sources, by: res.by };
}

async function run(date, idx = SLOTS.map((_, i) => i)) {
  const st = state[date], avoid = recentTitles().join(" | ") || "none";
  for (let n = 0; n < idx.length; n++) {
    const i = idx[n];
    try {
      const s = await makeStory(date, i, avoid);
      st.stories.push(s);
      if (s.k !== SLOTS[i].kind) st.fallbacks++; // e.g. a news slot that had to become a culture story
    } catch (e) { console.error(`slot ${i} failed:`, e.message); st.detail = e.message.slice(0, 700); st.failed++; }
    st.done++;
    if (n < idx.length - 1) await sleep(DELAY);
  }
  st.pending = false; st.t = Date.now();
  if (!st.stories.length) { st.error = "generation failed"; return; }
  if (idx.length !== SLOTS.length && st.stories.length !== SLOTS.length) return; // partial runs (the browser already had the rest) are not cached
  cache.days[date] = st.stories;
  for (const k of Object.keys(cache.days).sort().slice(0, -30)) { delete cache.days[k]; delete state[k]; }
  try { fs.writeFileSync(CACHE_FILE, JSON.stringify(cache)); } catch {}
}

function ensureRun(date, retry, have = []) {
  let st = state[date];
  const missing = SLOTS.map((_, i) => i).filter((i) => !have.includes(i));
  if (!st || (!st.pending && !st.stories.length && st.total && Date.now() - st.t > RETRY_WAIT)) {
    // The browser tells us which stories it already has, so a server restart never re-writes (and re-pays for) those.
    if (!missing.length) return { stories: [], pending: false, error: null, detail: null, done: 0, failed: 0, fallbacks: 0, total: 0 };
    st = state[date] = { stories: [], pending: true, error: null, detail: null, t: Date.now(), done: 0, failed: 0, fallbacks: 0, total: missing.length };
    run(date, missing).catch((e) => { st.pending = false; st.error = e.message; });
  } else if (retry && !st.pending && st.stories.length && st.stories.length < SLOTS.length && Date.now() - st.t > RETRY_WAIT) {
    // "Retry" from the page: write only the stories that are missing
    const got = new Set(st.stories.map((s) => s.i)), miss = SLOTS.map((_, i) => i).filter((i) => !got.has(i) && !have.includes(i));
    if (miss.length) {
      Object.assign(st, { pending: true, error: null, failed: 0, fallbacks: 0, done: 0, total: miss.length, t: Date.now() });
      run(date, miss).catch((e) => { st.pending = false; st.error = e.message; });
    }
  }
  return st;
}

const json = (res, code, obj, extra = {}) => { res.writeHead(code, { "content-type": "application/json", ...extra }); res.end(JSON.stringify(obj)); };

http.createServer((req, res) => {
  const url = new URL(req.url, "http://localhost");
  if (url.pathname === "/api/stories") {
    const date = normalizeDate(url.searchParams.get("date"));
    if (!date) return json(res, 400, { error: "bad date" });
    if (PROVIDER === "none") return json(res, 500, { error: "No API key set", detail: "Set GEMINI_API_KEY and/or GROQ_API_KEY in the server environment.", pending: false, stories: [] });
    const have = (url.searchParams.get("have") || "").split(",").filter(Boolean).map(Number).filter((n) => Number.isInteger(n) && n >= 0 && n < SLOTS.length);
    const st = ensureRun(date, url.searchParams.get("retry") === "1", have);
    return json(res, 200, { date, stories: st.stories, pending: st.pending, progress: { done: st.done, total: st.total, failed: st.failed, fallbacks: st.fallbacks }, lastError: st.detail, error: st.stories.length ? null : st.error, detail: st.stories.length ? null : st.detail }, { "cache-control": "no-store" });
  }
  if (url.pathname === "/api/status") {
    return json(res, 200, { provider: PROVIDER, searchGroundingPaused: Date.now() < groundBlockedUntil, recentErrors, providers: PROVIDERS.map((p) => ({ name: p.name, coolingDownSec: Math.max(0, Math.round((p.cool - Date.now()) / 1000)) })), models: { gemini: GEMINI_KEY ? GEMINI_MODELS : undefined, groq: GROQ_KEY ? GROQ_MODELS : undefined }, days: Object.keys(state).sort().map((d) => ({ date: d, stories: state[d].stories.length, kinds: state[d].stories.map((s) => s.k), writtenBy: state[d].stories.map((s) => s.by), done: state[d].done, failed: state[d].failed, pending: state[d].pending, error: state[d].error, detail: state[d].detail })) });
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
