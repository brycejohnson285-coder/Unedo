# Sobremesa

Four files: `index.html` (the app), `server.js` (serves it and writes the daily stories),
`package.json`, and this README. No packages to install.

## Run it on your computer
1. Install Node 18 or newer.
2. Get a free API key in Google AI Studio (Gemini API). Free tier: no card needed; check the Gemini
   pricing and rate-limit pages in AI Studio to confirm which models are free for your account.
   (To use Claude instead, which is paid, set `ANTHROPIC_API_KEY` and skip the Gemini key.)
3. In this folder:  
   Mac/Linux: `GEMINI_API_KEY=your-key node server.js`  
   Windows (PowerShell): `$env:GEMINI_API_KEY="your-key"; node server.js`
4. Open http://localhost:3000. The first visit each day takes about a minute while the stories are written;
   after that everyone gets the same cached stories for the day.

## Put it online (example: Render)
1. Make a free GitHub account, create a new repository, and upload these four files.
2. On render.com choose New > Web Service, connect that repository.
3. Build command: `npm install`. Start command: `npm start`.
4. Under Environment add `GEMINI_API_KEY` with your key (optional: `GEMINI_MODEL`; the server tries `gemini-3.8-flash`, then `gemini-3.5-flash`, then
   `gemini-3.1-flash-lite` and skips any model Google says is retired).
5. Deploy. Your site gets a public address; add a custom domain in the service settings if you want one.

Never put the key in `index.html` or in GitHub. It belongs only in the host's environment settings.

Usage: 3 AI calls per day in total, no matter how many people visit, far below free-tier limits.
Google may use free-tier prompts to improve its products; the prompts here contain no personal data.
Free hosts may restart and forget the cache, which just means the stories are written again.

## What it writes each day (about 2 minutes, in the background)
- Today tab: 3 news stories (Gemini with Google Search, one each for sports/entertainment,
  politics/economy/society, science/tech/health), plus 1 place story and 1 culture story.
  Different countries and levels (A2 to B2) and lengths each day.
- Explore tab: 1 kids' story and 1 travel blog added each day (no news there).
- If Google Search is refused for your key (free keys often hit a quota), the server stops retrying it
  for 6 hours and builds the news stories from public Spanish-language RSS feeds (BBC Mundo, El País,
  DW Español) instead. The AI writes its own summary and the story links back to the article.
  If the feeds are unreachable too, the news slots become culture stories.
- Stories are spaced about 8 seconds apart to stay under free-tier per-minute limits
  (change with `SLOT_DELAY_MS`), so a full day takes roughly 2 to 4 minutes.

## If stories don't appear
Open `/api/status` on your site (for example https://your-site.onrender.com/api/status).
It shows which AI is set, which models are tried, and the last error from Google, with no keys.

## Keeping and clearing stories
Each browser keeps news for 7 days under Explore > Noticias archivadas, and other stories for 30 days.
Bookmarked stories are never deleted. To change the 7/30 days, edit `prune()` in index.html.

## Using more than one AI (splits the work, covers for limits)
Add any of these environment variables on the host (all optional, use as many as you have):
- `GEMINI_API_KEY`  (Google, free tier)
- `GROQ_API_KEY`    (Groq, free tier; model `llama-3.3-70b-versatile`, change with `GROQ_MODEL`)
- `ANTHROPIC_API_KEY` (Claude, paid)

With two or more, the day's 7 stories are shared between them (story 1 to the first AI, story 2 to the
second, and so on). If one hits a limit or has an outage, the other writes that story, and the one that
failed is skipped for a short while. Groq calls are spaced 25 seconds apart to respect its per-minute
token limit (`GROQ_GAP_MS`). `/api/status` shows which AIs are active and who wrote each story.

News comes from the RSS feeds, not Google Search, so it does not depend on search quota. To try
Gemini's Google Search for news instead, set `USE_SEARCH=1`.

## Why it should not re-write stories
Each time the page opens it tells the server which of today's 7 stories this browser already has.
The server only writes the missing ones, and spends nothing if the browser has all 7, even after a
server restart. (Render's free plan forgets everything when it sleeps, so without this the server
would write the whole day again.) Opening on a new device or after clearing browser data will still
need the full set.
