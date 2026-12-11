import assert from "node:assert/strict";
import test from "node:test";
import { handleChat } from "../src/index.js";

const ORIGIN = "https://wondrix.online";

function chatRequest(body = { messages: [{ role: "user", content: "Hello" }] }) {
  return new Request("https://api.wondrix.online/api/chat", {
    method: "POST",
    headers: { Origin: ORIGIN, "Content-Type": "application/json" },
    body: JSON.stringify(body),
  });
}

function okReply(text) {
  return new Response(
    JSON.stringify({ choices: [{ message: { content: text } }] }),
    { status: 200, headers: { "Content-Type": "application/json" } },
  );
}

test("uses Groq first and sends the key only server-side", async () => {
  const calls = [];
  const fetchImpl = async (url, options) => {
    calls.push({ url, options });
    return okReply("Hello from Groq");
  };
  const res = await handleChat(chatRequest(), { GROQ_API_KEY: "test-key" }, fetchImpl);
  assert.equal(res.status, 200);
  const data = await res.json();
  assert.equal(data.reply, "Hello from Groq");
  assert.equal(calls.length, 1);
  assert.match(calls[0].url, /api\.groq\.com/);
  assert.equal(calls[0].options.headers.Authorization, "Bearer test-key");
  const sent = JSON.parse(calls[0].options.body);
  assert.equal(sent.model, "openai/gpt-oss-20b");
  assert.equal(sent.reasoning_effort, "low");
});

test("falls through silently when a provider is rate-limited", async () => {
  let call = 0;
  const fetchImpl = async () => {
    call += 1;
    if (call === 1) return new Response("rate limited", { status: 429 });
    return okReply("Second model answered");
  };
  const res = await handleChat(chatRequest(), { GROQ_API_KEY: "test-key" }, fetchImpl);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).reply, "Second model answered");
  assert.equal(call, 2);
});

test("works with Workers AI alone, no API keys configured", async () => {
  const env = { AI: { run: async () => ({ response: "Workers AI answered" }) } };
  const res = await handleChat(chatRequest(), env, async () => {
    throw new Error("fetch should not be called");
  });
  assert.equal(res.status, 200);
  assert.equal((await res.json()).reply, "Workers AI answered");
});

test("reaches OpenRouter free router as the last fallback", async () => {
  const urls = [];
  const fetchImpl = async (url) => {
    urls.push(url);
    if (url.includes("groq.com")) return new Response("busy", { status: 503 });
    return okReply("OpenRouter answered");
  };
  const env = {
    GROQ_API_KEY: "g",
    OPENROUTER_API_KEY: "o",
    AI: { run: async () => { throw new Error("allocation used"); } },
  };
  const res = await handleChat(chatRequest(), env, fetchImpl);
  assert.equal(res.status, 200);
  assert.equal((await res.json()).reply, "OpenRouter answered");
  assert.ok(urls.at(-1).includes("openrouter.ai"));
});

test("never exposes quota wording when every provider is unavailable", async () => {
  const env = {
    GROQ_API_KEY: "g",
    OPENROUTER_API_KEY: "o",
    AI: { run: async () => { throw new Error("daily allocation used up"); } },
  };
  const fetchImpl = async () => new Response("daily limit reached", { status: 429 });
  const res = await handleChat(chatRequest(), env, fetchImpl);
  assert.equal(res.status, 503);
  const text = await res.text();
  assert.deepEqual(JSON.parse(text), { error: "busy" });
  assert.doesNotMatch(text, /daily|quota|limit|ran out/i);
});

test("rejects other origins and caps answer length", async () => {
  const bad = new Request("https://api.wondrix.online/api/chat", {
    method: "POST",
    headers: { Origin: "https://example.com", "Content-Type": "application/json" },
    body: JSON.stringify({ messages: [{ role: "user", content: "Hi" }] }),
  });
  assert.equal((await handleChat(bad, {}, async () => okReply("x"))).status, 403);

  let sent;
  const fetchImpl = async (_url, options) => {
    sent = JSON.parse(options.body);
    return okReply("ok");
  };
  await handleChat(
    chatRequest({ messages: [{ role: "user", content: "Hi" }], maxTokens: 100000 }),
    { GROQ_API_KEY: "g" },
    fetchImpl,
  );
  assert.ok(sent.max_completion_tokens <= 450);
});

test("health reports which providers are configured, without secrets", async () => {
  const req = new Request("https://api.wondrix.online/health", {
    headers: { Origin: ORIGIN },
  });
  const res = await handleChat(req, { GROQ_API_KEY: "secret-value", AI: {} });
  const text = await res.text();
  assert.equal(res.status, 200);
  assert.doesNotMatch(text, /secret-value/);
  assert.equal(JSON.parse(text).providers.groq, true);
});
