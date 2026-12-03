# Sobremesa

Sobremesa is a Spanish-learning app that serves the web interface and writes a set of daily reading stories in Spanish. It uses only the server-side Gemini and/or Groq APIs. **There is no Claude/Anthropic integration or browser-side AI integration.**

## Files

- `index.html` — the app interface
- `server.js` — local web server, story generation, provider fallback, and caching
- `cache.json` — previously generated stories (keep this file to preserve the server-side story cache)
- `package.json` — start script and Node version requirement
- `.env.example` — environment variable names (put real keys in your host's secret/environment settings, never in this file)

## Run locally

1. Install Node.js 18 or newer.
2. Create a Gemini API key in Google AI Studio and/or a Groq API key in GroqCloud. Check each provider's current free-tier eligibility, model access, and rate limits; free access and quotas can change.
3. Set one or both API keys in your terminal environment, then start the server:

   **macOS / Linux**
   ```bash
   GEMINI_API_KEY="your-gemini-key" GROQ_API_KEY="your-groq-key" npm start
   ```

   **Windows PowerShell**
   ```powershell
   $env:GEMINI_API_KEY="your-gemini-key"
   $env:GROQ_API_KEY="your-groq-key"
   npm start
   ```

   You only need to set the key(s) for the provider(s) you actually use. Then open <http://localhost:3000>.

## Deploy (example: Render)

1. Upload the project files to a Git repository.
2. Create a Web Service and connect the repository.
3. Use `npm install` as the build command (there are no third-party runtime dependencies) and `npm start` as the start command.
4. Add `GEMINI_API_KEY` and/or `GROQ_API_KEY` in the host's Environment settings. Do not commit API keys to GitHub or put them in `index.html`.
5. Deploy. The service listens on the `PORT` supplied by the host.

## AI providers and models

- **Gemini:** tries `gemini-3.8-flash`, then `gemini-3.5-flash-lite` by default. Set `GEMINI_MODEL` to put an account-enabled model first. Temporary 5xx errors receive short retries; 404 models are skipped for the life of the process.
- **Groq:** tries `openai/gpt-oss-20b`, `openai/gpt-oss-120b`, then `qwen/qwen3.8-27b` by default. Set `GROQ_MODEL` to put a model first. The old Llama model IDs have been removed from the defaults because they were decommissioned for developer/free-tier use. The story prompt now includes a valid JSON example (important for Groq JSON mode), and malformed/truncated responses are recorded clearly before trying another model.
- If both keys are configured, the seven daily stories are distributed between the providers by default. If one provider fails, the other is tried as a fallback. Set `SPLIT=0` to try Gemini first for every story and Groq second.
- Groq requests are spaced by 25 seconds by default to reduce rate-limit errors. Change `GROQ_GAP_MS` if your account's current limits allow a different interval.

**Important:** The code does not guarantee that either provider will remain free, that every model is enabled for your account, or that every request will succeed. Check the current pricing and limits before deploying. The app does not include a paid Claude fallback.

## Daily stories

The server creates seven slots per day:

- 3 news-themed stories
- 1 place story
- 1 culture story
- 1 children's story
- 1 travel blog post

News stories are based on recent Spanish-language RSS headlines from BBC Mundo, El País, and DW Español. The model is instructed to write an original Spanish summary from the feed information. If the feeds cannot be loaded or no suitable headlines are available, the news slot becomes a culture story instead. Google Search grounding is off by default; set `USE_SEARCH=1` to try Gemini Search grounding for news first.

Stories are written in the background, with an 8-second gap between slots by default. The server caches generated stories in `cache.json` and keeps up to 30 days of server-side cache.

## Useful environment variables

| Variable | Default | Purpose |
|---|---:|---|
| `PORT` | `3000` | HTTP server port (hosting platforms often set this automatically) |
| `GEMINI_API_KEY` | — | Gemini API key |
| `GEMINI_MODEL` | — | Optional first-choice Gemini model override |
| `GROQ_API_KEY` | — | Groq API key |
| `GROQ_MODEL` | — | Optional first-choice Groq model override |
| `GROQ_GAP_MS` | `25000` | Minimum gap between Groq requests |
| `SPLIT` | `1` | `0` makes Gemini the preferred provider for every story |
| `USE_SEARCH` | `0` | `1` tries Gemini Google Search grounding for news before RSS feeds |
| `SLOT_DELAY_MS` | `8000` | Delay between story slots |
| `AI_TIMEOUT_MS` | `90000` | Timeout for one AI request |
| `RETRY_WAIT_MS` | `30000` | Minimum wait before the server retries a failed generation run |

## Troubleshooting

Open `/api/status` on your running site (for example, `https://your-site.example.com/api/status`). It reports active providers, configured model names, provider cooldowns, and recent errors. It never returns API keys.

- **Gemini 503 / UNAVAILABLE:** this usually means temporary service capacity or availability trouble, not necessarily a bad API key. The server retries transient 5xx errors briefly and then tries the next configured model/provider. A provider outage cannot be fixed by changing the prompt.
- **Gemini 429:** a rate or quota limit was reached. The server moves to another configured model/provider and applies a cooldown.
- **Groq 404 / model not found:** check that the model is currently listed for your account. The default model IDs in this project have been updated to currently documented models.
- **No API key set:** set at least one of `GEMINI_API_KEY` or `GROQ_API_KEY` in the environment of the machine/host running `server.js`, then restart/redeploy.
- **Groq JSON errors / `Unexpected end of JSON input`:** the story prompt must request a syntactically valid JSON object. This project now supplies a valid example, detects empty/incomplete output, and continues to another model when parsing fails. If the provider still returns truncated output, inspect the exact error in `recentErrors`.
- **Missing stories:** open `/api/status` and inspect `recentErrors`. The app's Retry button asks the server to generate missing slots again.

## Browser and privacy notes

The browser talks only to this app's `/api/stories` endpoint. API keys remain on the server and are not embedded in the HTML. The previous `window.claude` / `claude.use("sample")` browser path has been removed.

The app stores reading progress and personal learning data in the browser's local storage. The server stores generated public reading stories in `cache.json`.
