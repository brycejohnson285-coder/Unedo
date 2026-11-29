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
- If Google Search is not available to your key, the 3 news slots become culture stories
  instead of failing.

## If stories don't appear
Open `/api/status` on your site (for example https://your-site.onrender.com/api/status).
It shows which AI is set, which models are tried, and the last error from Google, with no keys.

## Keeping and clearing stories
Each browser keeps news for 7 days under Explore > Noticias archivadas, and other stories for 30 days.
Bookmarked stories are never deleted. To change the 7/30 days, edit `prune()` in index.html.
