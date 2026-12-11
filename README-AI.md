# Wondrix AI — stacked free fallback

Wondrix chat is free for visitors and must never tell them they ran out of
chat for the day. There is no single legitimate unlimited free model, so the
assistant stacks several free providers behind a small Cloudflare Worker
proxy and falls through silently when one is busy or rate-limited.

## How it works

```
Browser (index.html, no API key)
  -> Cloudflare Worker proxy (worker/src/index.js)
       1. Groq openai/gpt-oss-20b        (free tier, low reasoning)
       2. Groq openai/gpt-oss-120b       (free tier)
       3. Cloudflare Workers AI 8B       (free daily allocation, no key)
       4. Cloudflare Workers AI 70B      (only if the 8B model fails)
       5. Google Gemini                  (optional, if configured)
       6. OpenRouter openrouter/free     (free router, always current)
```

- Providers are tried **one at a time**. The old code raced up to 3 models
  per message and burned free quota about 3x faster.
- Answer length is capped and history is trimmed, so free token allowances
  last much longer.
- If every provider is unavailable, visitors only see "I'm busy right now.
  Please send that again in a moment." Provider and quota details are never
  shown.
- Simple greetings, maths, jokes, time/date and the Discover collection are
  still answered locally in the browser at zero quota cost.

## Security — read this first

The previous OpenRouter key was hard-coded in the public `index.html`, so it
must be treated as leaked:

1. **Revoke/delete that old key** in OpenRouter. Removing it from the file
   is not enough — it remains in public git history.
2. Never put a provider key in this repo, in `index.html`, or in chat.
   Keys belong only in Cloudflare Worker secrets.
3. Create fresh keys in your own Groq and OpenRouter accounts. Free tiers
   are rate-limited; that is expected, and the fallback stack is what makes
   the site feel unlimited at normal traffic.

## Deploy the proxy

You need a free Cloudflare account. From the `worker/` folder:

```bash
npm install
npx wrangler login
npx wrangler secret put GROQ_API_KEY
npx wrangler secret put OPENROUTER_API_KEY
npm run deploy
```

Workers AI works with no key at all, so the proxy answers even before the
secrets above are added — the keys simply add much more free capacity in
front of it.

Optional Gemini fallback: create a key in Google AI Studio, then:

```bash
npx wrangler secret put GEMINI_API_KEY
```

and set `GEMINI_MODEL` in `worker/wrangler.toml` to a current free
Flash-Lite model ID, then deploy again.

## Point the site at the proxy

`index.html` calls `https://api.wondrix.online/api/chat` by default.

- If `wondrix.online` DNS is on Cloudflare, uncomment the `routes` line in
  `worker/wrangler.toml` and deploy — the default URL then works unchanged.
- Otherwise, deploy first, copy the `workers.dev` URL Wrangler prints, and
  set `AI_PROXY_URL` near the top of the script in `index.html` to
  `https://<your-worker>.workers.dev/api/chat`.

Check it is live:

```bash
curl https://api.wondrix.online/health
```

That returns which providers are configured (booleans only, never secrets).

## Tests

```bash
cd worker
npm test
```

The tests cover provider order, silent fallthrough on rate limits,
Workers-AI-only operation, the OpenRouter last resort, origin checks,
answer-length caps, and that quota wording never reaches visitors.

## Fair-use note

The Worker paces each IP address so one visitor or script cannot drain the
shared free allowances for everyone. For stronger protection, add a
Cloudflare rate-limiting rule and/or Turnstile on the Worker route. If
traffic grows beyond what free tiers can carry, the same proxy can take a
paid provider key later without changing the website.
