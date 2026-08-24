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

  // Then check the rate limit
  const now = new Date()
  const windowStart = new Date(Math.floor(now.getTime() / 60000) * 60000).toISOString()
  const LIMIT = 5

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