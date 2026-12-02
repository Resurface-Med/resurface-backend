// Talking to the model, and the two things that reliably go wrong when you do:
// the far end being busy, and the reply not being the shape you asked for.

const GEMINI_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/interactions";

// Worth trying again: the request was fine and the far end was busy. A quota
// error clears within the minute, and an overloaded model is Google running
// short of capacity for a popular free-tier model rather than anything about
// this request.
export const TRANSIENT = new Set([429, 500, 502, 503, 504]);

/* Shared free-tier 429 circuit: after Google says slow down, skip further
   calls from this instance for a minute so retries do not multiply RPD. */
let coolUntil = 0;
const COOL_MS = 60_000;

function providerCool() {
  return Date.now() < coolUntil;
}
function tripCool() {
  coolUntil = Date.now() + COOL_MS;
}
/** For tests. */
export function resetProviderCool() { coolUntil = 0; }

async function once({ apiKey, model, system, input, schema, maxOutputTokens, thinkingLevel, timeoutMs }) {
  const payload = { model, system_instruction: system, input };
  if (schema) {
    payload.response_format = { type: "text", mime_type: "application/json", schema };
  }

  // Interactions puts thinking_level flat on generation_config (not nested
  // thinking_config). Gemini 3.x defaults to medium/high thinking when this is
  // omitted — fine for generating a lecture of MCQs, lethal for a mid-quiz
  // one-liner that should land in under a second.
  const gen = {};
  if (maxOutputTokens) gen.max_output_tokens = maxOutputTokens;
  if (thinkingLevel) gen.thinking_level = thinkingLevel;
  if (Object.keys(gen).length) payload.generation_config = gen;

  // Optional per-attempt deadline. Without one, a single slow upstream call
  // runs until the platform kills the function, and the student sees
  // "Failed to fetch" — no status, no message — because nothing ever got to
  // reply. With one, the attempt fails as a 504, which is retried like any
  // other transient failure and, if that fails too, becomes a real error.
  let r;
  try {
    r = await fetch(GEMINI_ENDPOINT, {
      method: "POST",
      headers: { "x-goog-api-key": apiKey, "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch (e) {
    return { ok: false, status: 504, message: e?.message };
  }

  if (!r.ok) {
    const err = await r.json().catch(() => ({}));
    return { ok: false, status: r.status, message: err?.error?.message };
  }
  const data = await r.json();
  return { ok: true, text: extractText(data), usage: readUsage(data) };
}

/**
 * What the call cost, in whichever shape the API reports it.
 *
 * Interactions is newer than generateContent and names these differently
 * again, so every spelling either has used is accepted and the provider's
 * own object is carried along beside the normalised numbers. If a field name
 * here is wrong, the raw object still lands in the log and says so.
 */
function readUsage(data) {
  const u = data?.usage || data?.usageMetadata || data?.usage_metadata;
  if (!u || typeof u !== "object") return null;
  /* Interactions reports these as total_input_tokens / total_output_tokens,
     which matched none of the generateContent spellings and is why these
     two columns were null while the total came through. Found by reading
     the raw object back out of the log, which is what it is there for. */
  const input = u.total_input_tokens ?? u.input_tokens ?? u.inputTokenCount
    ?? u.promptTokenCount ?? u.prompt_tokens ?? null;
  const output = u.total_output_tokens ?? u.output_tokens ?? u.outputTokenCount
    ?? u.candidatesTokenCount ?? u.completion_tokens ?? null;
  const total = u.total_tokens ?? u.totalTokenCount ?? u.totalTokens
    ?? (input != null && output != null ? input + output : null);
  return { input, output, total, raw: u };
}

/** Pulls the text out of a response, whichever shape the API returned it in. */
function extractText(data) {
  if (typeof data?.output_text === "string" && data.output_text) return data.output_text;

  const fromSteps = (data?.steps || [])
    .flatMap(s => s?.content || s?.parts || [])
    .map(c => c?.text)
    .filter(Boolean)
    .join("");
  if (fromSteps) return fromSteps;

  // Classic generateContent shape, in case the endpoint is pointed back at it.
  return (data?.candidates?.[0]?.content?.parts || [])
    .map(p => p?.text)
    .filter(Boolean)
    .join("");
}

/**
 * Up to two retries on a transient failure, backing off.
 *
 * Both failure modes are bursty rather than sustained: the free tier's
 * per-minute quota is shared across every user, so it is hit when several
 * people act at once, and model overload clears on Google's side in seconds.
 * Waiting briefly turns most of both into a slower answer instead of an error.
 *
 * Two and no more — this runs inside a serverless invocation with its own
 * timeout, and the call itself already takes seconds.
 *
 * `fast: true` is for mid-quiz tutor replies: one short retry only. Sitting
 * through 1.2s + 2.5s of sleep while the student stares at "Thinking…" is
 * worse than a clean fail-and-retry.
 */
export async function callGemini(args) {
  if (providerCool()) {
    return { ok: false, status: 429, message: "provider cool-down" };
  }
  let last = await once(args);
  if (last.status === 429) tripCool();
  const waits = args.fast ? [400] : [1200, 2500];

  for (const wait of waits) {
    /* Do not retry 429 — that burns the shared free-tier day budget. */
    if (last.ok || last.status === 429 || !TRANSIENT.has(last.status)) return last;
    if (providerCool()) return { ok: false, status: 429, message: "provider cool-down" };
    await new Promise(r => setTimeout(r, wait));
    last = await once(args);
    if (last.status === 429) tripCool();
  }
  return last;
}

/** Tolerates markdown fences, which the schema should make impossible anyway. */
export function parseJson(text) {
  const clean = String(text)
    .replace(/^```json\s*/i, "")
    .replace(/^```\s*/i, "")
    .replace(/```\s*$/i, "")
    .trim();
  try { return JSON.parse(clean); }
  catch { return null; }
}

/**
 * Turns an upstream failure into something safe to show a person.
 *
 * Never echo the provider's message for an auth or quota problem: one leaks
 * account details and the other named Google's internal model in a student's
 * error box. Both are ours to explain, not theirs to read.
 */
export function upstreamError(result, origin, json, doing = "using this") {
  if (result.status === 401 || result.status === 403) {
    return json({ error: "Server API key was rejected." }, 500, origin);
  }
  if (result.status === 429) {
    return json({ error: `Everyone's ${doing} at once right now. Give it a minute and try again.` }, 429, origin);
  }
  if (TRANSIENT.has(result.status)) {
    return json({ error: "The model is busy at the moment. It usually clears in a minute — try again." }, 503, origin);
  }
  return json({ error: result.message || `Upstream error ${result.status}` }, result.status, origin);
}

/**
 * The same call, streamed (2026-10-28): text arrives as it is written, so
 * a tutor reply starts showing after the model's thinking instead of after
 * the whole answer. One quick retry if the far end is busy before anything
 * has been sent, as callGemini's fast mode.
 *
 * @returns {Promise<{ ok: false, status: number, message?: string }
 *   | { ok: true, chunks: AsyncGenerator<string>, usage: () => object | null }>}
 */
export async function streamGemini(args) {
  if (providerCool()) {
    return { ok: false, status: 429, message: "provider cool-down" };
  }
  let r = await openStream(args);
  if (r.status === 429) tripCool();
  if (!r.ok && r.status !== 429 && TRANSIENT.has(r.status)) {
    await new Promise(res => setTimeout(res, 400));
    if (providerCool()) return { ok: false, status: 429, message: "provider cool-down" };
    r = await openStream(args);
    if (r.status === 429) tripCool();
  }
  return r;
}

async function openStream({ apiKey, model, system, input, maxOutputTokens, thinkingLevel, timeoutMs }) {
  const gen = {};
  if (maxOutputTokens) gen.max_output_tokens = maxOutputTokens;
  if (thinkingLevel) gen.thinking_level = thinkingLevel;
  const payload = { model, system_instruction: system, input, stream: true };
  if (Object.keys(gen).length) payload.generation_config = gen;
  let res;
  try {
    res = await fetch(GEMINI_ENDPOINT, {
      method: "POST",
      headers: { "x-goog-api-key": apiKey, "content-type": "application/json" },
      body: JSON.stringify(payload),
      signal: timeoutMs ? AbortSignal.timeout(timeoutMs) : undefined,
    });
  } catch (e) {
    return { ok: false, status: 504, message: e?.message };
  }
  if (!res.ok) {
    const err = await res.json().catch(() => ({}));
    return { ok: false, status: res.status, message: err?.error?.message };
  }
  let usage = null;
  async function* chunks() {
    const reader = res.body.getReader();
    const dec = new TextDecoder();
    let buf = "";
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      buf += dec.decode(value, { stream: true });
      let cut;
      while ((cut = buf.indexOf("\n\n")) >= 0) {
        const block = buf.slice(0, cut);
        buf = buf.slice(cut + 2);
        const line = block.split("\n").find(l => l.startsWith("data:"));
        if (!line) continue;
        const raw = line.slice(5).trim();
        if (!raw || raw === "[DONE]") continue;
        let ev;
        try { ev = JSON.parse(raw); } catch { continue; }
        if (ev.event_type === "step.delta" && ev.delta?.type === "text" && ev.delta.text) yield ev.delta.text;
        else if (ev.event_type === "interaction.completed") usage = readUsage(ev.interaction);
      }
    }
  }
  return { ok: true, chunks: chunks(), usage: () => usage };
}
