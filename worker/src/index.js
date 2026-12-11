// Wondrix AI proxy — stacked free-provider fallback.
//
// The browser never sees an API key. Keys live only as Cloudflare Worker
// secrets (GROQ_API_KEY, OPENROUTER_API_KEY, optional GEMINI_API_KEY).
// Workers AI needs no key at all: it uses the AI binding in wrangler.toml.
//
// Providers are tried ONE AT A TIME, in order, and only move to the next
// when the previous one fails or is rate-limited. Nothing is raced, so a
// single user message never burns several providers' free quota at once.
// Users are never told a daily allowance ran out: if every provider is
// unavailable the proxy returns a plain "busy" error and the site asks
// them to send again in a moment.

const DEFAULT_ORIGINS = [
  "https://wondrix.online",
  "https://www.wondrix.online",
];

const MAX_MESSAGES = 8;
const MAX_TOTAL_CHARS = 9000;
const MAX_TOKENS_CAP = 450;
const PROVIDER_TIMEOUT_MS = 14000;

// Simple per-IP pacing so one visitor/script cannot drain the shared free
// allowances for everyone. This is per Worker isolate (best effort); for
// hard limits, add a Cloudflare rate-limiting rule on the Worker route.
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_PER_WINDOW = 30;
const rateBuckets = new Map();

function allowedOrigin(request, env) {
  const origin = request.headers.get("Origin") || "";
  const configured = String(env.ALLOWED_ORIGINS || "")
    .split(",")
    .map((s) => s.trim())
    .filter(Boolean);
  const allowed = configured.length ? configured : DEFAULT_ORIGINS;
  if (allowed.includes(origin)) return origin;
  // Local development only.
  if (/^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/.test(origin)) return origin;
  return "";
}

function corsHeaders(origin) {
  return origin
    ? {
        "Access-Control-Allow-Origin": origin,
        "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type",
        "Access-Control-Max-Age": "86400",
        Vary: "Origin",
      }
    : {};
}

function json(body, status, origin) {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json", ...corsHeaders(origin) },
  });
}

function rateLimited(request) {
  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const now = Date.now();
  const bucket = (rateBuckets.get(ip) || []).filter(
    (t) => now - t < RATE_WINDOW_MS,
  );
  bucket.push(now);
  rateBuckets.set(ip, bucket);
  if (rateBuckets.size > 5000) rateBuckets.clear();
  return bucket.length > RATE_MAX_PER_WINDOW;
}

function cleanMessages(input) {
  if (!Array.isArray(input)) return null;
  const messages = [];
  let total = 0;
  for (const item of input.slice(-MAX_MESSAGES)) {
    if (!item || typeof item.content !== "string") continue;
    const role = ["system", "user", "assistant"].includes(item.role)
      ? item.role
      : "user";
    const content = item.content.trim().slice(0, 4000);
    if (!content) continue;
    total += content.length;
    if (total > MAX_TOTAL_CHARS) break;
    messages.push({ role, content });
  }
  return messages.some((m) => m.role === "user") ? messages : null;
}

function stripThinking(text) {
  return String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, " ")
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, " ")
    .trim();
}

async function fetchWithTimeout(fetchImpl, url, options, timeoutMs) {
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), timeoutMs);
  try {
    return await fetchImpl(url, { ...options, signal: ctrl.signal });
  } finally {
    clearTimeout(timer);
  }
}

// Any OpenAI-compatible chat-completions provider (Groq, Gemini, OpenRouter).
async function openAiCompatible(fetchImpl, { url, apiKey, model, messages, maxTokens, extra = {}, headers = {}, tokenField = "max_tokens" }) {
  const res = await fetchWithTimeout(
    fetchImpl,
    url,
    {
      method: "POST",
      headers: {
        Authorization: `Bearer ${apiKey}`,
        "Content-Type": "application/json",
        ...headers,
      },
      body: JSON.stringify({
        model,
        messages,
        temperature: 0.4,
        [tokenField]: maxTokens,
        ...extra,
      }),
    },
    PROVIDER_TIMEOUT_MS,
  );
  if (!res.ok) throw new Error(`provider ${res.status}`);
  const data = await res.json();
  const reply = stripThinking(data?.choices?.[0]?.message?.content);
  if (!reply) throw new Error("provider empty reply");
  return reply;
}

async function workersAi(env, model, messages, maxTokens) {
  const result = await env.AI.run(model, {
    messages,
    max_tokens: maxTokens,
    temperature: 0.4,
  });
  const reply = stripThinking(result?.response);
  if (!reply) throw new Error("workers-ai empty reply");
  return reply;
}

// Ordered provider stack. Each entry is skipped when its key/binding is
// not configured, so the Worker works with any subset — including none of
// the keys, as long as the Workers AI binding is present.
export function providerStack(env, fetchImpl, messages, maxTokens) {
  const stack = [];
  if (env.GROQ_API_KEY) {
    for (const model of ["openai/gpt-oss-20b", "openai/gpt-oss-120b"]) {
      stack.push({
        name: `groq:${model}`,
        run: () =>
          openAiCompatible(fetchImpl, {
            url: "https://api.groq.com/openai/v1/chat/completions",
            apiKey: env.GROQ_API_KEY,
            model,
            messages,
            maxTokens,
            // Low reasoning = faster answers and far fewer tokens burned.
            extra: { reasoning_effort: "low" },
            tokenField: "max_completion_tokens",
          }),
      });
    }
  }
  if (env.AI && typeof env.AI.run === "function") {
    // Small/fast model first to stretch the daily free Neuron allocation;
    // the larger model is only reached if the small one fails.
    for (const model of [
      "@cf/meta/llama-3.1-8b-instruct-fast",
      "@cf/meta/llama-3.3-70b-instruct-fp8-fast",
    ]) {
      stack.push({
        name: `workers-ai:${model}`,
        run: () => workersAi(env, model, messages, maxTokens),
      });
    }
  }
  if (env.GEMINI_API_KEY && env.GEMINI_MODEL) {
    stack.push({
      name: `gemini:${env.GEMINI_MODEL}`,
      run: () =>
        openAiCompatible(fetchImpl, {
          url: "https://generativelanguage.googleapis.com/v1beta/openai/chat/completions",
          apiKey: env.GEMINI_API_KEY,
          model: env.GEMINI_MODEL,
          messages,
          maxTokens,
        }),
    });
  }
  if (env.OPENROUTER_API_KEY) {
    stack.push({
      name: "openrouter:openrouter/free",
      run: () =>
        openAiCompatible(fetchImpl, {
          url: "https://openrouter.ai/api/v1/chat/completions",
          apiKey: env.OPENROUTER_API_KEY,
          // The free router always picks a currently-available free model,
          // so retired model IDs can never break Wondrix again.
          model: "openrouter/free",
          messages,
          maxTokens,
          headers: {
            "HTTP-Referer": "https://wondrix.online",
            "X-Title": "WONDRIX",
          },
        }),
    });
  }
  return stack;
}

export async function handleChat(request, env, fetchImpl = fetch) {
  const origin = allowedOrigin(request, env);
  const url = new URL(request.url);

  if (request.method === "OPTIONS") {
    return new Response(null, { status: 204, headers: corsHeaders(origin) });
  }

  if (url.pathname === "/health" || url.pathname === "/api/health") {
    return json(
      {
        ok: true,
        providers: {
          groq: Boolean(env.GROQ_API_KEY),
          workersAi: Boolean(env.AI),
          gemini: Boolean(env.GEMINI_API_KEY && env.GEMINI_MODEL),
          openrouter: Boolean(env.OPENROUTER_API_KEY),
        },
      },
      200,
      origin,
    );
  }

  if (request.method !== "POST" || !["/api/chat", "/chat"].includes(url.pathname)) {
    return json({ error: "not_found" }, 404, origin);
  }
  if (!origin) return json({ error: "origin_not_allowed" }, 403, origin);
  if (rateLimited(request)) return json({ error: "busy" }, 429, origin);

  let payload;
  try {
    payload = await request.json();
  } catch {
    return json({ error: "bad_request" }, 400, origin);
  }

  const messages = cleanMessages(payload?.messages);
  if (!messages) return json({ error: "bad_request" }, 400, origin);

  const requested = Number(payload?.maxTokens) || 400;
  const maxTokens = Math.max(64, Math.min(MAX_TOKENS_CAP, requested));

  const failures = [];
  for (const provider of providerStack(env, fetchImpl, messages, maxTokens)) {
    try {
      const reply = await provider.run();
      return json({ reply, provider: provider.name }, 200, origin);
    } catch (err) {
      // Never surface provider/quota details to visitors.
      failures.push(`${provider.name}: ${err?.message || "failed"}`);
    }
  }

  console.warn("wondrix-ai all providers unavailable", failures.join(" | "));
  return json({ error: "busy" }, 503, origin);
}

export default {
  fetch(request, env) {
    return handleChat(request, env);
  },
};
