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
4. Under Environment add `GEMINI_API_KEY` with your key (optional: `GEMINI_MODEL`, default `gemini-3.5-flash`;
   if that model is not free for you, try `gemini-3.1-flash-lite`).
5. Deploy. Your site gets a public address; add a custom domain in the service settings if you want one.

Never put the key in `index.html` or in GitHub. It belongs only in the host's environment settings.

Usage: 3 AI calls per day in total, no matter how many people visit, far below free-tier limits.
Google may use free-tier prompts to improve its products; the prompts here contain no personal data.
Free hosts may restart and forget the cache, which just means the stories are written again.
