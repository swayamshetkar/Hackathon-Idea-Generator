// index.js - Cloudflare Worker (FIXED - handles truncated JSON)
// - /generate -> returns 3 ideas (JSON-only)
// - /details  -> returns a safe, detailed, project-specific plan (JSON-only)
// - KV caching (CACHE_KV), rate limiting (RATE_KV), stats (STATS_KV)
// - Gemini (Google) integration via generativelanguage API with retries/backoff
// - ROBUST extractor with JSON repair for truncated responses
// - Input validation, CORS

const PROMPT_MAX_LENGTH = 4000;
const RATE_WINDOW_SEC = 60;
const RATE_LIMIT_PER_WINDOW = 12;
const CACHE_TTL_SECONDS = 60 * 60; // 1 hour
const GEMINI_MAX_TOKENS = 8000; // INCREASED for /details
const GEMINI_TEMP = 0.35;

function jsonResponse(body, status = 200) {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": "*",
      "Access-Control-Allow-Headers": "Content-Type, Authorization, X-ADMIN-KEY",
      "Access-Control-Allow-Methods": "GET,POST,OPTIONS"
    }
  });
}

function getClientIP(request) {
  return request.headers.get("cf-connecting-ip") ||
         request.headers.get("x-forwarded-for") ||
         "unknown";
}

async function sha256hex(s) {
  const enc = new TextEncoder();
  const buf = await crypto.subtle.digest("SHA-256", enc.encode(s));
  return Array.from(new Uint8Array(buf)).map(b => b.toString(16).padStart(2, "0")).join("");
}

function validatePrompt(text) {
  if (typeof text !== "string") return { ok: false, reason: "invalid_type" };
  const trimmed = text.trim();
  if (trimmed.length === 0) return { ok: false, reason: "empty_prompt" };
  if (trimmed.length > PROMPT_MAX_LENGTH) return { ok: false, reason: "too_long" };
  return { ok: true, prompt: trimmed.replace(/\0/g, "") };
}

// KV helpers
async function kvGet(kv, key) {
  if (!kv) return null;
  try { return await kv.get(key); } catch (e) { return null; }
}
async function kvPut(kv, key, value, ttlSeconds = 0) {
  if (!kv) return;
  try {
    if (ttlSeconds) await kv.put(key, value, { expirationTtl: ttlSeconds });
    else await kv.put(key, value);
  } catch (e) { /* ignore KV errors */ }
}

// Rate limiter (KV fixed window)
async function rateAllowed(env, ip) {
  if (!env.RATE_KV) return true;
  const now = Math.floor(Date.now() / 1000);
  const window = Math.floor(now / RATE_WINDOW_SEC);
  const key = `rl:${ip}:${window}`;
  const raw = await kvGet(env.RATE_KV, key);
  const count = raw ? parseInt(raw, 10) : 0;
  if (count >= RATE_LIMIT_PER_WINDOW) return false;
  await kvPut(env.RATE_KV, key, String(count + 1), RATE_WINDOW_SEC + 5);
  return true;
}

// Stats increments
async function incStat(env, stat) {
  if (!env.STATS_KV) return;
  const key = `stats:${stat}`;
  const raw = await kvGet(env.STATS_KV, key);
  const n = raw ? parseInt(raw, 10) : 0;
  await kvPut(env.STATS_KV, key, String(n + 1), 60 * 60 * 24 * 365);
}

// ---------- Prompt builders ----------
function promptIdeas(topic) {
  return `You are a JSON-only generator. Output EXACTLY valid JSON and nothing else.
Return exactly this shape:
{
  "ideas": [
    {"id":1,"title":"...","elevator":"...","overview":"...","primary_tech_stack":["..."],"difficulty":"Medium","time_estimate_hours":24},
    {"id":2,"title":"...","elevator":"...","overview":"...","primary_tech_stack":["..."],"difficulty":"Medium","time_estimate_hours":24},
    {"id":3,"title":"...","elevator":"...","overview":"...","primary_tech_stack":["..."],"difficulty":"Medium","time_estimate_hours":24}
  ],
  "best_pick_id": 2,
  "best_pick_reason": "Balanced complexity and impact"
}
Topic: ${topic}`;
}

// SIMPLIFIED /details prompt - focuses on essential fields only
function promptDetails(title, id) {
  return `You are an AI that outputs ONLY valid JSON. NO markdown, NO backticks, NO commentary.
Return ONLY a JSON object.

Create a detailed implementation plan for: "${title}".

Output this exact JSON structure:
{
  "id": ${id},
  "title": "${title}",
  "summary": "Brief description of the project",
  "architecture": "System architecture overview",
  "backend_stack": ["Node.js", "Express"],
  "frontend_stack": ["React", "Tailwind"],
  "smart_contracts": {
    "required": true,
    "platform": "Ethereum",
    "contracts": ["TicketNFT.sol", "EventManager.sol"]
  },
  "deployment": ["Vercel", "Netlify", "Railway"],
  "phases": [
    {"phase": "Phase 1", "tasks": ["Setup project", "Design schema"], "duration": "1 week"}
  ],
  "file_structure": {
    "frontend": ["src/", "src/components/", "public/"],
    "backend": ["src/", "src/routes/", "src/models/"],
    "contracts": ["contracts/", "test/", "scripts/"]
  },
  "key_features": ["Feature 1", "Feature 2"],
  "risks": [{"risk": "Security", "mitigation": "Audit contracts"}]
}

Keep responses concise. Ensure valid JSON. Close all arrays and objects properly.`;
}

// ---------- Gemini call with retries ----------
async function callGeminiWithRetries(env, promptText, maxOutputTokens = GEMINI_MAX_TOKENS, temperature = GEMINI_TEMP) {
  const apiKey = env.GEMINI_API_KEY;
  if (!apiKey) throw new Error("GEMINI_API_KEY not set");
  const model = env.GEMINI_MODEL || "gemini-2.0-flash";
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:generateContent`;

  const body = {
    contents: [{ parts: [{ text: promptText }] }],
    generationConfig: { 
      temperature, 
      maxOutputTokens,
      stopSequences: [],
      candidateCount: 1
    }
  };

  const maxAttempts = 3;
  let attempt = 0;
  let backoff = 500;

  while (attempt < maxAttempts) {
    attempt++;
    try {
      const res = await fetch(url, {
        method: "POST",
        headers: { "Content-Type": "application/json", "x-goog-api-key": apiKey },
        body: JSON.stringify(body)
      });

      if (!res.ok) {
        const text = await res.text().catch(() => "");
        const err = new Error(`Gemini API ${res.status}: ${text.slice(0, 200)}`);
        if (res.status >= 500 || res.status === 429) throw err;
        throw err;
      }

      const json = await res.json();
      return json;
    } catch (e) {
      if (attempt >= maxAttempts) throw e;
      await new Promise(r => setTimeout(r, backoff));
      backoff *= 2;
    }
  }
  throw new Error("Gemini unreachable");
}

// ---------- Extractors ----------
function extractTextFromGemini(json) {
  try {
    const cand = json?.candidates?.[0];
    if (cand?.content?.parts && Array.isArray(cand.content.parts)) {
      return cand.content.parts.map(p => p.text || "").join("");
    }
    return json?.text || "";
  } catch (e) {
    return "";
  }
}

// ADVANCED JSON REPAIR - handles truncated responses
function repairJSON(text) {
  // Remove markdown fences
  text = text.replace(/```[\s\S]*?```/g, match => match.replace(/```json|```/g, ""));
  text = text.replace(/`{1,3}/g, "");
  text = text.replace(/\u0000/g, "");
  text = text.trim();

  // Try parsing as-is first
  try {
    return JSON.parse(text);
  } catch (e) {
    // Continue to repair
  }

  // Extract JSON object
  const firstBrace = text.indexOf('{');
  const lastBrace = text.lastIndexOf('}');
  
  if (firstBrace === -1) {
    return { __parse_error: true, reason: "no_json_found", raw: text.slice(0, 500) };
  }

  let jsonText = text.slice(firstBrace, lastBrace + 1);

  // Try parsing extracted portion
  try {
    return JSON.parse(jsonText);
  } catch (e) {
    // Attempt repair
  }

  // Count braces to detect truncation
  const openBraces = (jsonText.match(/\{/g) || []).length;
  const closeBraces = (jsonText.match(/\}/g) || []).length;
  const openBrackets = (jsonText.match(/\[/g) || []).length;
  const closeBrackets = (jsonText.match(/\]/g) || []).length;

  // Add missing closing braces/brackets
  if (openBraces > closeBraces) {
    jsonText += '}'.repeat(openBraces - closeBraces);
  }
  if (openBrackets > closeBrackets) {
    jsonText += ']'.repeat(openBrackets - closeBrackets);
  }

  // Try parsing repaired JSON
  try {
    return JSON.parse(jsonText);
  } catch (e) {
    // Last resort: try to clean up common issues
    jsonText = jsonText
      .replace(/,(\s*[}\]])/g, '$1')  // Remove trailing commas
      .replace(/([{,]\s*)(\w+):/g, '$1"$2":')  // Quote unquoted keys
      .replace(/:\s*'([^']*)'/g, ': "$1"');  // Replace single quotes

    try {
      return JSON.parse(jsonText);
    } catch (e) {
      return { 
        __parse_error: true, 
        reason: "unrepairable",
        raw: text.slice(0, 1000),
        attempted_repair: jsonText.slice(0, 1000)
      };
    }
  }
}

// ---------- MAIN HANDLER ----------
export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") return jsonResponse({}, 204);

    const url = new URL(request.url);
    const ip = getClientIP(request);

    // Rate limiter
    const allowed = await rateAllowed(env, ip);
    if (!allowed) {
      await incStat(env, "rate_limited");
      return jsonResponse({ 
        error: "RATE_LIMIT", 
        message: `Max ${RATE_LIMIT_PER_WINDOW} requests per ${RATE_WINDOW_SEC}s` 
      }, 429);
    }

    // Root
    if (url.pathname === "/" && request.method === "GET") {
      return jsonResponse({
        status: "ok",
        model: env.GEMINI_MODEL || "gemini-2.0-flash-exp",
        endpoints: ["/generate", "/details"],
        notes: "Ensure GEMINI_API_KEY is set in Worker secrets"
      });
    }

    // /generate
    if (url.pathname === "/generate" && request.method === "POST") {
      await incStat(env, "total_requests");
      let payload;
      try { 
        payload = await request.json(); 
      } catch (e) {
        return jsonResponse({ error: "BAD_REQUEST", message: "invalid_json" }, 400);
      }
      
      const { custom_prompt } = payload || {};
      const validated = validatePrompt(custom_prompt || "");
      if (!validated.ok) {
        return jsonResponse({ error: "BAD_REQUEST", reason: validated.reason }, 400);
      }

      const prompt = promptIdeas(validated.prompt);
      const key = "gen:" + await sha256hex(prompt);

      const cached = await kvGet(env.CACHE_KV, key);
      if (cached) {
        await incStat(env, "cache_hits");
        try { return jsonResponse(JSON.parse(cached)); } catch (e) { }
      }

      try {
        await incStat(env, "api_calls");
        const raw = await callGeminiWithRetries(env, prompt, 4000, 0.35);
        const text = extractTextFromGemini(raw);
        const parsed = repairJSON(text);
        
        if (parsed.__parse_error) {
          return jsonResponse({ 
            error: "PARSE_ERROR", 
            reason: parsed.reason,
            hint: "Model response was malformed or truncated",
            partial_response: parsed.raw 
          }, 502);
        }

        await kvPut(env.CACHE_KV, key, JSON.stringify(parsed), CACHE_TTL_SECONDS);

        // Record tokens
        try {
          const tokens = raw?.usageMetadata?.totalTokenCount || 0;
          if (tokens) {
            const prev = await kvGet(env.STATS_KV, "tokens_used");
            const nprev = prev ? parseInt(prev, 10) : 0;
            await kvPut(env.STATS_KV, "tokens_used", String(nprev + tokens), 60*60*24*365);
          }
        } catch (e) {}

        return jsonResponse(parsed);
      } catch (e) {
        await incStat(env, "api_errors");
        return jsonResponse({ 
          error: "SERVER_ERROR", 
          message: e.message,
          hint: "Check GEMINI_API_KEY and model availability"
        }, 502);
      }
    }

    // /details - ENHANCED ERROR HANDLING
    if (url.pathname === "/details" && request.method === "POST") {
      await incStat(env, "total_requests");
      let body;
      try { 
        body = await request.json(); 
      } catch (e) {
        return jsonResponse({ error: "BAD_REQUEST", message: "invalid_json" }, 400);
      }
      
      const idea_id = body?.idea_id || 1;
      const idea_title = body?.idea_title;
      
      if (!idea_title) {
        return jsonResponse({ 
          error: "BAD_REQUEST", 
          message: "idea_title required" 
        }, 400);
      }
      
      const validated = validatePrompt(String(idea_title));
      if (!validated.ok) {
        return jsonResponse({ error: "BAD_REQUEST", reason: validated.reason }, 400);
      }

      const prompt = promptDetails(validated.prompt, idea_id);
      const key = "det:" + await sha256hex(prompt);

      const cached = await kvGet(env.CACHE_KV, key);
      if (cached) {
        await incStat(env, "cache_hits");
        try { return jsonResponse(JSON.parse(cached)); } catch (e) {}
      }

      try {
        await incStat(env, "api_calls");
        
        // INCREASED tokens and adjusted temperature for /details
        const raw = await callGeminiWithRetries(env, prompt, 8000, 0.25);
        const text = extractTextFromGemini(raw);
        
        if (!text || text.length < 50) {
          return jsonResponse({ 
            error: "EMPTY_RESPONSE", 
            message: "Model returned empty or very short response",
            raw_length: text.length
          }, 502);
        }

        const parsed = repairJSON(text);
        
        if (parsed.__parse_error) {
          // Don't cache parse errors
          return jsonResponse({ 
            error: "PARSE_ERROR", 
            reason: parsed.reason,
            hint: "Model response was truncated or malformed. Try again.",
            partial_response: parsed.raw,
            attempted_repair: parsed.attempted_repair
          }, 502);
        }

        // Only cache successful parses
        await kvPut(env.CACHE_KV, key, JSON.stringify(parsed), CACHE_TTL_SECONDS);
        
        // Record tokens
        try {
          const tokens = raw?.usageMetadata?.totalTokenCount || 0;
          if (tokens) {
            const prev = await kvGet(env.STATS_KV, "tokens_used");
            const nprev = prev ? parseInt(prev, 10) : 0;
            await kvPut(env.STATS_KV, "tokens_used", String(nprev + tokens), 60*60*24*365);
          }
        } catch (e) {}

        return jsonResponse(parsed);
      } catch (e) {
        await incStat(env, "api_errors");
        return jsonResponse({ 
          error: "SERVER_ERROR", 
          message: e.message,
          hint: "API call failed. Check logs and retry."
        }, 502);
      }
    }

    // /_stats protected
    if (url.pathname === "/_stats" && request.method === "GET") {
      const adminKey = request.headers.get("X-ADMIN-KEY");
      if (!adminKey || adminKey !== env.GEMINI_ADMIN_KEY) {
        return jsonResponse({ error: "FORBIDDEN" }, 403);
      }
      const total = await kvGet(env.STATS_KV, "total_requests") || "0";
      const apiCalls = await kvGet(env.STATS_KV, "api_calls") || "0";
      const tokensUsed = await kvGet(env.STATS_KV, "tokens_used") || "0";
      const cacheHits = await kvGet(env.STATS_KV, "cache_hits") || "0";
      return jsonResponse({ 
        total_requests: total, 
        api_calls: apiCalls, 
        tokens_used: tokensUsed, 
        cache_hits: cacheHits 
      });
    }

    return jsonResponse({ error: "NOT_FOUND" }, 404);
  }
};
