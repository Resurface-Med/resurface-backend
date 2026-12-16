# resurface-backend

API for Resurface. Next.js 16 on Vercel. The model key lives here, not in the
browser bundle.

Related repos: `resurface-app`, `resurface-landing`.

Live at **api.tryresurface.com**.

---

## Where this sits

```
resurface-app (browser)
      │  Authorization: Bearer <supabase session>
      ▼
  this service ── verifies the token with Supabase
               └── GEMINI_API_KEY ──▶ Gemini (gemini-3.5-flash-lite)
                       (ANTHROPIC_API_KEY is used only when no Gemini key is set)
```

The app parses uploads (PowerPoint, PDF, images) in the browser and sends the
extracted content here. This service never sees the file, only the content
bound for the model. The app ships no question bank.

## Running locally

```bash
npm install
cp .env.example .env.local
npm run dev            # http://localhost:3001
```

`ALLOWED_ORIGINS` must include the app's dev origin (`http://localhost:5173`)
or the browser will block every response. It is a union with the built-in
list, not a replacement.

## Routes the app calls

| Method | Path | Notes |
| --- | --- | --- |
| `POST` | `/api/generate` | Writes multiple-choice questions. Requires a signed-in session. |
| `POST` | `/api/explain` | Resurface AI: why an answer was wrong, or a question about a note. Same session. |
| `GET` | `/api/keepalive` | Wakes Postgres. Requires `Authorization: Bearer $CRON_SECRET`, not a user session. |

`/api/generate` takes `{ userContent, count, avoid }`. `userContent` is the
extracted lecture. `count` is clamped to 50. `avoid` is stems already in the
deck, so a second pass does not write the same questions.

The prompt is built in this service (`lib/prompt.js`). The client cannot
supply it, so the route can only write the questions the prompt allows.

A few other routes live in `app/api/` (push, mail, MCP). They are not part of
studying, and the app does not call them.

## Known gaps

- The per-minute throttle is in memory and resets when an instance goes cold.
  The daily generation cap is counted in Postgres.
- Every signed-in request checks the token with Supabase (`auth.getUser`),
  which is a round-trip. Verifying the JWT locally would remove it.
