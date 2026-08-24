# Rate Limiting (Basic) — Supabase Edge Functions

A basic per-API-key rate limiter added on top of the API Key System project.
Same gatekeeper Edge Function, one extra check: how many times has this key
been used in the current minute, and should this request be blocked.

This builds directly on the API Key System repo — you need that project
working first. The `key_hash` computed there to validate a key is reused
here as the identifier to count requests against.

---

## How it works

```
Request arrives with x-api-key header
        │
        ▼
Hash the key (same SHA-256 hashing used at generation time)
        │
        ▼
Look up hash in api_keys table
        │
        ├─ No match  → 401 Unauthorized  (stop here — invalid keys are
        │                                 never counted toward a limit)
        ▼
   Match found — key is valid
        │
        ▼
Round current time down to the start of this minute (the "window")
        │
        ▼
Look up (key_hash, window_start) in rate_limits table
        │
        ├─ No row yet        → insert row, count = 1  → 200 OK
        ├─ Row exists, under limit → increment count   → 200 OK
        └─ Row exists, at limit    → 429 Too Many Requests
```

The core rule: **authenticate first, then rate-limit.** A garbage/invalid
key should never consume a slot in the rate-limit table — it isn't a real
customer yet, so there's nothing to meter.

This is a **fixed window** limiter — the simplest algorithm. It resets
cleanly at each minute boundary but allows a burst right at the edge of two
windows (e.g. 5 requests at 11:00:59 and another 5 at 11:01:00). That
trade-off is fine for a first pass; a sliding window or token bucket
algorithm fixes it later.

---

## Repo structure

```
api-key-system/
├── README.md
└── supabase/
    ├── api_keys_table.sql
    ├── generate_api_key_function.sql
    ├── rate_limits_table.sql                # new: rate limit counter table
    └── functions/
        └── check-key/
            └── index.ts                     # gatekeeper, now with rate limiting
```

---

## Step-by-step process

### 1. Create the `rate_limits` table
Open the **SQL Editor** in the Supabase dashboard, paste and run
[`03_rate_limits_table.sql`](./supabase/03_rate_limits_table.sql):

```sql
create table rate_limits (
  key_hash text not null,
  window_start timestamptz not null,
  request_count int not null default 1,
  primary key (key_hash, window_start)
);
```

Each row means: "this key made N requests during this specific 1-minute
window." The primary key on `(key_hash, window_start)` is what makes the
insert-or-update lookup in the function work correctly.

### 2. Update the gatekeeper function
Replace the contents of `functions/check-key/index.ts` with the version
below. The only change from the base API Key System project is the block
inserted **after** the key is validated and **before** the success response.

```typescript
import { createClient } from 'jsr:@supabase/supabase-js@2'

Deno.serve(async (req) => {
  const apiKey = req.headers.get('x-api-key')

  if (!apiKey) {
    return new Response(JSON.stringify({ error: 'Missing API key' }), {
      headers: { 'Content-Type': 'application/json' },
      status: 401,
    })
  }

  const encoder = new TextEncoder()
  const data = encoder.encode(apiKey)
  const hashBuffer = await crypto.subtle.digest('SHA-256', data)
  const hashArray = Array.from(new Uint8Array(hashBuffer))
  const keyHash = hashArray.map((b) => b.toString(16).padStart(2, '0')).join('')

  const supabase = createClient(
    Deno.env.get('SUPABASE_URL')!,
    Deno.env.get('SUPABASE_SERVICE_ROLE_KEY')!
  )

  // Validate the key first
  const { data: keyRow } = await supabase
    .from('api_keys')
    .select('id, user_id')
    .eq('key_hash', keyHash)
    .single()

  if (!keyRow) {
    return new Response(JSON.stringify({ error: 'Invalid API key' }), {
      headers: { 'Content-Type': 'application/json' },
      status: 401,
    })
  }

  // Then check the rate limit — only real keys reach this point
  const now = new Date()
  const windowStart = new Date(Math.floor(now.getTime() / 60000) * 60000).toISOString()
  const LIMIT = 5 // requests per minute

  const { data: existing } = await supabase
    .from('rate_limits')
    .select('request_count')
    .eq('key_hash', keyHash)
    .eq('window_start', windowStart)
    .maybeSingle()

  if (existing) {
    if (existing.request_count >= LIMIT) {
      return new Response(JSON.stringify({ error: 'Rate limit exceeded' }), {
        headers: { 'Content-Type': 'application/json' },
        status: 429,
      })
    }

    await supabase
      .from('rate_limits')
      .update({ request_count: existing.request_count + 1 })
      .eq('key_hash', keyHash)
      .eq('window_start', windowStart)
  } else {
    await supabase
      .from('rate_limits')
      .insert({ key_hash: keyHash, window_start: windowStart, request_count: 1 })
  }

  // Key is valid and under the limit — do the real work
  return new Response(JSON.stringify({ message: 'Your API key is valid!' }), {
    headers: { 'Content-Type': 'application/json' },
    status: 200,
  })
})
```

### 3. Redeploy
Dashboard: open `check-key` → paste the updated code → **Deploy**.

CLI:
```bash
supabase functions deploy check-key --no-verify-jwt
```

("Verify JWT" should already be off from the base project — this function
still does its own custom auth via the `x-api-key` header.)

### 4. Test it

***Send the same valid key 5 times in a row — all should return 200:***
```powershell
curl.exe -i https://YOUR_PROJECT_REF.supabase.co/functions/v1/check-key -H "x-api-key: sk_live_your_real_key_here"
```
Run this exact command 5 times (up arrow + Enter repeats it in most
terminals). Expected each time:
```
HTTP/1.1 200 OK
...
{"message":"Your API key is valid!"}
```

***Send it a 6th time within the same minute — should return 429:***
```
HTTP/1.1 429 Too Many Requests
...
{"error":"Rate limit exceeded"}
```

***Wait until the clock ticks into the next minute, send again — back to 200:***
`window_start` has moved forward, so the counter for the new window starts
fresh at 1.

***Sanity check — an invalid key should never trigger a 429, only 401:***
```powershell
curl.exe -i https://YOUR_PROJECT_REF.supabase.co/functions/v1/check-key -H "x-api-key: sk_live_totally_made_up_1234"
```
This should return `401 Invalid API key` even after 10+ attempts — never
`429` — confirming invalid keys are rejected before they ever reach the
rate-limit check.

---

## Troubleshooting notes

**`Uncaught SyntaxError: Illegal return statement`**
A `return` statement ended up outside the `Deno.serve(async (req) => { ... })`
wrapper — usually from a stray extra `}` earlier in the file, or the
rate-limit block getting pasted above the `Deno.serve(...)` line instead of
inside it. Fix: delete the whole file's contents and paste in the complete
version above fresh, so there's exactly one `Deno.serve` wrapper and no
orphaned braces.

**6th request still returns 200 instead of 429**
Double check `LIMIT` is set to the value you expect, and that you're
sending requests fast enough to land in the same `window_start` — if
there's a long pause between requests, you may have crossed into the next
minute without noticing, resetting the count.

**A wrong/fake key returns 429 instead of 401**
This means the rate-limit block is running **before** the key-validation
block. Re-check the order in your file — validation of `keyRow` must happen
first, so invalid keys are always rejected with 401 before they can ever be
counted.

**Getting a 500 error**
Check **Edge Functions → check-key → Logs** in the dashboard for the actual
runtime error — most often a mismatched column name or the `rate_limits`
table not existing yet because Step 1 wasn't run.

---

## Known limitation (per-key, not per-user)

This limits **per API key**, not per customer. Because generating a new key
is free and instant, a user can bypass their own limit by simply making a
new key and switching to it. Closing that gap means adding a second check
keyed on `user_id` (from `keyRow.user_id`) in addition to `key_hash`, since
a user's identity can't be regenerated the way a key can.

---

## Security/design principles this project demonstrates

- **Authenticate before you meter** — never spend effort or storage
  rate-limiting a request that isn't even from a real customer
- **Fixed window limiting** — the simplest rate-limit algorithm; understand
  its edge-of-window burst weakness before reaching for something fancier
- **Reuse, don't recompute** — the same `keyHash` used for auth is reused as
  the rate-limit identifier, no need to hash twice
- **Fail closed** — when in doubt (limit hit), reject the request rather
  than letting it through

---

## Next steps

- [ ] Implement the same limiter three ways (fixed window, sliding window,
      token bucket) and compare behavior under bursty traffic
- [ ] Add a per-`user_id` limit alongside the per-key limit, to close the
      "just make a new key" bypass
- [ ] Add a scheduled cleanup job (`pg_cron`) to delete old `rate_limits`
      rows so the table doesn't grow forever:
      ```sql
      select cron.schedule(
        'cleanup-old-rate-limits',
        '0 * * * *',
        $$ delete from rate_limits where window_start < now() - interval '1 hour' $$
      );
      ```
- [ ] Return rate-limit headers on every response (`X-RateLimit-Limit`,
      `X-RateLimit-Remaining`) so well-behaved clients can self-throttle
      instead of hitting 429s
- [ ] Fix the read-then-write race condition on `request_count` by moving
      the increment into a single atomic Postgres function
      (`UPDATE ... SET request_count = request_count + 1 RETURNING ...`)
      instead of a separate select + update from the Edge Function