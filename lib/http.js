// The parts every endpoint needs before it does anything useful: who is
// calling, whether their browser is allowed to, and how fast they are going.
//
// Extracted when a second endpoint arrived. Duplicating an auth check is how
// two endpoints end up disagreeing about who is allowed in.

import { createClient } from "@supabase/supabase-js";

const DEFAULT_ORIGINS = [
  "http://localhost:5173",
  "http://localhost:5174",
  "https://app.tryresurface.com",
  "https://tryresurface.com",
  "https://www.tryresurface.com",
  // The app's own Vercel name. On a network whose filter holds back the
  // young tryresurface.com (eduroam), this is how the app is reached.
  // Not resurface-app.vercel.app: that name belongs to someone else.
  "https://resurface-app-eight.vercel.app",
];

export function allowedOrigin(origin) {
  // Union, not override. ALLOWED_ORIGINS used to replace this list, which meant
  // a stale env var pointing at an old deployment silently blocked the real
  // domain — a failure that surfaces as a CORS error in someone's browser and
  // nowhere in the logs. The canonical origins are always allowed; the env var
  // can only add to them.
  const fromEnv = (process.env.ALLOWED_ORIGINS || "")
    .split(",")
    .map(s => s.trim())
    .filter(Boolean);

  const allowed = new Set([...DEFAULT_ORIGINS, ...fromEnv]);
  if (!origin) return null;
  if (allowed.has(origin)) return origin;
  // Branch previews of the app itself. Every one is a build of the app's
  // own repo on the same Vercel team, so a feature can be tried against
  // the real backend before it goes to main. Nothing else on vercel.app
  // matches.
  if (PREVIEW_ORIGIN.test(origin)) return origin;
  return null;
}

const PREVIEW_ORIGIN = /^https:\/\/resurface-app-git-[a-z0-9-]+-resurface\.vercel\.app$/;

export function corsHeaders(origin) {
  const h = {
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "content-type, authorization",
    "Access-Control-Max-Age": "86400",
    Vary: "Origin",
  };
  if (origin) h["Access-Control-Allow-Origin"] = origin;
  return h;
}

export function json(body, status, origin) {
  return Response.json(body, { status, headers: corsHeaders(origin) });
}

export function preflight(req) {
  return new Response(null, { status: 204, headers: corsHeaders(allowedOrigin(req.headers.get("origin"))) });
}

// The same public values the app ships in its bundle: enough to ask Supabase
// whether a token is valid, and useless for anything else. Defaulting them
// means a missing env var cannot silently turn every request into a 401.
const DEFAULT_SUPABASE_URL = "https://uhqpljteohitvytwfadp.supabase.co";
const DEFAULT_SUPABASE_ANON_KEY = "sb_publishable_0ZlQhc0Gn_bD5-AFIgPOrw_xKVHv8hJ";

/** An anonymous client, for calls that are not acting as a user. One per
    instance: it holds no session, so every request can share it. */
let anon = null;
export function anonClient() {
  anon ??= createClient(
    process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL,
    process.env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY,
    { auth: { persistSession: false, autoRefreshToken: false } },
  );
  return anon;
}

/**
 * Records what a model call cost.
 *
 * Written as the student whose call it was, with the token this request
 * already verified, so no service key has to exist on this side. The trade
 * is that the row is only as trustworthy as the person it belongs to —
 * fine for knowing roughly what the app is spending, not a billing ledger.
 *
 * Best effort in every direction: it never throws, never blocks the reply,
 * and a failure here must never cost a student their answer.
 */
export async function logUsage({ token, userId, kind, model, usage }) {
  if (!token || !userId || !usage) return;
  try {
    const supabase = createClient(
      process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL,
      process.env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY,
      { global: { headers: { Authorization: `Bearer ${token}` } } },
    );
    await supabase.from("ai_usage").insert({
      user_id: userId,
      kind,
      model,
      input_tokens: usage.input ?? null,
      output_tokens: usage.output ?? null,
      total_tokens: usage.total ?? null,
      raw: usage.raw ?? null,
    });
  } catch (e) {
    console.error("[usage] not recorded:", e?.message);
  }
}

/** The bearer token as sent, for handing on to a user-scoped client. */
export function bearer(req) {
  return (req.headers.get("authorization") || "").replace(/^Bearer /i, "") || null;
}

/** Resolves the bearer token to a user, or null. Supabase checks the signature. */
export async function verify(req) {
  const token = (req.headers.get("authorization") || "").replace(/^Bearer /i, "");
  if (!token) return null;

  const { data, error } = await anonClient().auth.getUser(token);
  if (error) console.error("[auth] token rejected:", error.message);
  return error ? null : data.user;
}

/**
 * Best-effort throttle, per bucket.
 *
 * Serverless instances are recycled, so this caps runaway loops rather than
 * providing real per-user quotas. Each endpoint keeps its own bucket: asking
 * for an explanation is cheap and frequent, generating a lecture's worth of
 * questions is neither, and one should not use up the other's allowance.
 *
 * Each key keeps its window, and every SWEEP_EVERY calls the keys whose
 * window has passed are dropped (2026-11-22): before, a key was only ever
 * trimmed when it was asked about again, so every person and every question
 * asked about stayed in memory for as long as the instance lived.
 */
const buckets = new Map(); /* key -> { times: number[], windowMs } */
const SWEEP_EVERY = 1000;
let calls = 0;

function recentFor(key, windowMs, now) {
  if (++calls % SWEEP_EVERY === 0) {
    for (const [k, b] of buckets) if (!b.times.length || now - b.times[b.times.length - 1] >= b.windowMs) buckets.delete(k);
  }
  return (buckets.get(key)?.times ?? []).filter(t => now - t < windowMs);
}

export function rateLimited(bucket, id, max, windowMs = 60_000) {
  const key = `${bucket}:${id}`;
  const now = Date.now();
  const recent = recentFor(key, windowMs, now);
  recent.push(now);
  buckets.set(key, { times: recent, windowMs });
  return recent.length > max;
}

/**
 * Hard quota (e.g. 3 AI asks per question). Unlike rateLimited, a blocked
 * call does not consume another slot. Still in-memory / best-effort on
 * serverless — enough to stop casual burning of the API key.
 *
 * @returns {{ allowed: boolean, used: number, remaining: number }}
 */
export function takeQuota(bucket, id, max, windowMs = 7 * 24 * 60 * 60 * 1000) {
  const key = `${bucket}:${id}`;
  const now = Date.now();
  const recent = recentFor(key, windowMs, now);
  if (recent.length >= max) {
    buckets.set(key, { times: recent, windowMs });
    return { allowed: false, used: recent.length, remaining: 0 };
  }
  recent.push(now);
  buckets.set(key, { times: recent, windowMs });
  return { allowed: true, used: recent.length, remaining: max - recent.length };
}

/** Read how many slots are used without consuming one. */
export function peekQuota(bucket, id, max, windowMs = 7 * 24 * 60 * 60 * 1000) {
  const key = `${bucket}:${id}`;
  const now = Date.now();
  const recent = recentFor(key, windowMs, now);
  buckets.set(key, { times: recent, windowMs });
  return { allowed: recent.length < max, used: recent.length, remaining: Math.max(0, max - recent.length) };
}

/** How many keys are held, for tests. */
export const heldKeys = () => buckets.size;

/**
 * Successful generate calls today (Europe/London), from ai_usage.
 * Source of truth across serverless instances; 0 if the RPC is unavailable.
 */
export async function generationsToday(token) {
  if (!token) return 0;
  try {
    const supabase = createClient(
      process.env.SUPABASE_URL || DEFAULT_SUPABASE_URL,
      process.env.SUPABASE_ANON_KEY || DEFAULT_SUPABASE_ANON_KEY,
      { global: { headers: { Authorization: `Bearer ${token}` } } },
    );
    const { data, error } = await supabase.rpc("my_ai_generations_today");
    if (error || data == null) return 0;
    return Number(data) || 0;
  } catch {
    return 0;
  }
}
