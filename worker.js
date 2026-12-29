// Bangladesh AI — Complete Cloudflare Worker
// Required Bindings: AI, DB

const GOOGLE_CLIENT_ID = "980156306366-eu19st1m3o8950jjmtt8mgu2eal0uv5i.apps.googleusercontent.com";
const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const VISION_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";
const ORIGIN = "https://bangladeshai2026.github.io";

function headers() {
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Vary": "Origin"
  };
}

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: headers()
  });
}

function getToken(request) {
  const auth = request.headers.get("Authorization") || "";
  return auth.startsWith("Bearer ") ? auth.slice(7) : null;
}

async function hash(value) {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(value)
  );

  return [...new Uint8Array(digest)]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

// PASSWORD HASH
async function passwordHash(password, salt) {
  try {
    const key = await crypto.subtle.importKey(
      "raw",
      new TextEncoder().encode(String(password)),
      { name: "PBKDF2" },
      false,
      ["deriveBits"]
    );

    const bits = await crypto.subtle.deriveBits({
      name: "PBKDF2",
      salt: new TextEncoder().encode(String(salt)),
      iterations: 100000,
      hash: "SHA-256"
    }, key, 256);

    return [...new Uint8Array(bits)]
      .map(b => b.toString(16).padStart(2, "0"))
      .join("");
  } catch (error) {
    console.error("PASSWORD_HASH_DIAGNOSTIC:", error?.name, error?.message);
    throw new Error("PASSWORD_HASH_FAILED: " + String(error?.message || error));
  }
}

function sameHash(a, b) {
  if (a.length !== b.length) return false;
  let diff = 0;

  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return diff === 0;
}

// AUTH RATE LIMIT
async function rateLimit(request, env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS auth_limits (
      key TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL,
      started INTEGER NOT NULL
    )
  `).run();

  const ip = request.headers.get("CF-Connecting-IP") || "unknown";
  const key = await hash(ip);
  const now = Date.now();
  const window = 15 * 60 * 1000;

  const result = await env.DB.prepare(`
    INSERT INTO auth_limits (key,attempts,started)
    VALUES (?,1,?)
    ON CONFLICT(key) DO UPDATE SET
      attempts = CASE WHEN started < ? THEN 1 ELSE attempts + 1 END,
      started = CASE WHEN started < ? THEN ? ELSE started END
    RETURNING attempts
  `).bind(key, now, now - window, now - window, now).first();

  return result.attempts <= 10;
}

async function createSession(env, user) {
  const token = crypto.randomUUID() + crypto.randomUUID();

  await env.DB.prepare(`
    INSERT INTO sessions (token_hash,user_id,expires_at)
    VALUES (?,?,datetime('now','+30 days'))
  `).bind(await hash(token), user.id).run();

  return response({
    success: true,
    token,
    user: {
      id: user.id,
      email: user.email,
      name: user.name
    }
  });
}

async function getUser(request, env) {
  const token = getToken(request);
  if (!token || !env.DB) return null;

  const session = await env.DB.prepare(`
    SELECT user_id FROM sessions
    WHERE token_hash=? AND expires_at>datetime('now')
  `).bind(await hash(token)).first();

  if (!session) return null;

  return await env.DB.prepare(`
    SELECT id,email,name FROM users WHERE id=?
  `).bind(session.user_id).first();
}

// AI RESPONSE READER
function textOf(result) {
  if (typeof result === "string") return result.trim();
  if (!result || typeof result !== "object") return "";

  const candidates = [
    result.response,
    result.text,
    result.content,
    result.output_text,
    result.result?.response,
    result.result?.text,
    result.result?.content,
    result.message?.content,
    result.choices?.[0]?.message?.content,
    result.choices?.[0]?.text
  ];

  for (const item of candidates) {
    if (typeof item === "string" && item.trim()) return item.trim();

    if (Array.isArray(item)) {
      const combined = item.map(part => {
        if (typeof part === "string") return part;
        return part?.text || part?.content || "";
      }).join("").trim();

      if (combined) return combined;
    }
  }

  return "";
}

// MAIN AI
async function askAI(env, prompt, extra = "") {
  if (!env.AI) throw new Error("Workers AI binding পাওয়া যায়নি");

  const result = await env.AI.run(MODEL, {
    messages: [
      {
        role: "system",
        content: `তুমি Bangladesh AI।
বাংলাদেশের মানুষের সহায়ক AI।
সহজ বাংলায় উত্তর দেবে।
ইংরেজি চাইলে ইংরেজিতে উত্তর দেবে।
নিজেকে ChatGPT বলবে না।
প্রতিষ্ঠাতা সম্পর্কে জানতে চাইলে বলবে:
Ekrami Ahmed (Antor)।
নিজে থেকে প্রতিষ্ঠাতার নাম বলবে না।
${extra}`
      },
      {
        role: "user",
        content: String(prompt || "").slice(0, 30000)
      }
    ],
    max_tokens: 1400
  });

  const answer = textOf(result);

  if (!answer) {
    console.error("AI_EMPTY_RESPONSE:", JSON.stringify(result).slice(0, 3000));
    throw new Error("AI থেকে খালি উত্তর এসেছে।");
  }

  return answer;
}

// =====================================
// IMPROVED LIVE INTERNET SEARCH
// =====================================

function decodeHTML(value) {
  return String(value || "")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/&#(\d+);/g, (_, n) => String.fromCharCode(Number(n)))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) =>
      String.fromCharCode(parseInt(n, 16))
    )
    .replace(/\s+/g, " ")
    .trim();
}

function decodeURL(value) {
  let result = String(value || "");

  try {
    result = decodeURIComponent(result.replace(/\+/g, "%20"));
  } catch {}

  return result;
}

// SEARCH METHOD 1: BING RSS
async function searchBing(query) {
  const url =
    "https://www.bing.com/search?format=rss&q=" +
    encodeURIComponent(query);

  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0",
      "Accept": "application/rss+xml, application/xml, text/xml"
    },
    signal: AbortSignal.timeout(10000)
  });

  if (!res.ok) throw new Error("Bing HTTP " + res.status);

  const xml = await res.text();
  const items = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
  const results = [];

  for (const match of items) {
    const item = match[1];

    const titleMatch = item.match(/<title[^>]*>([\s\S]*?)<\/title>/i);
    const linkMatch = item.match(/<link[^>]*>([\s\S]*?)<\/link>/i);
    const descMatch = item.match(/<description[^>]*>([\s\S]*?)<\/description>/i);

    const title = decodeHTML(titleMatch?.[1] || "");
    const target = decodeHTML(linkMatch?.[1] || "").trim();
    const snippet = decodeHTML(descMatch?.[1] || "");

    if (!title || !/^https?:\/\//i.test(target)) continue;

    results.push({
      title,
      url: target,
      snippet,
      source: "Bing"
    });

    if (results.length >= 6) break;
  }

  return results;
}

// SEARCH METHOD 2: DUCKDUCKGO HTML
async function searchDuckDuckGo(query) {
  const url =
    "https://html.duckduckgo.com/html/?q=" +
    encodeURIComponent(query);

  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 Chrome/120 Safari/537.36",
      "Accept": "text/html,application/xhtml+xml"
    },
    signal: AbortSignal.timeout(10000)
  });

  if (!res.ok) throw new Error("DuckDuckGo HTTP " + res.status);

  const html = await res.text();

  const links = [
    ...html.matchAll(
      /<a\b[^>]*class=["'][^"']*result__a[^"']*["'][^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
    )
  ];

  const results = [];

  for (const match of links) {
    try {
      let target = match[1].replace(/&amp;/g, "&");
      const title = decodeHTML(match[2]);

      const parsed = new URL(target, "https://duckduckgo.com");

      const redirected = parsed.searchParams.get("uddg");
      if (redirected) target = redirected;

      target = decodeURL(target);

      if (
        title &&
        /^https?:\/\//i.test(target) &&
        !results.some(item => item.url === target)
      ) {
        results.push({
          title,
          url: target,
          snippet: "",
          source: "DuckDuckGo"
        });
      }

      if (results.length >= 6) break;
    } catch {
      continue;
    }
  }

  return results;
}

// SEARCH METHOD 3: DUCKDUCKGO LITE
async function searchDuckDuckGoLite(query) {
  const url =
    "https://lite.duckduckgo.com/lite/?q=" +
    encodeURIComponent(query);

  const res = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0",
      "Accept": "text/html"
    },
    signal: AbortSignal.timeout(10000)
  });

  if (!res.ok) throw new Error("DuckDuckGo Lite HTTP " + res.status);

  const html = await res.text();
  const links = [
    ...html.matchAll(/<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi)
  ];

  const results = [];

  for (const match of links) {
    try {
      let target = match[1].replace(/&amp;/g, "&");
      const title = decodeHTML(match[2]);

      if (!title || title.length < 3) continue;

      const parsed = new URL(target, "https://lite.duckduckgo.com");
      const redirected = parsed.searchParams.get("uddg");

      if (redirected) target = redirected;

      if (
        /^https?:\/\//i.test(target) &&
        !target.includes("duckduckgo.com") &&
        !results.some(item => item.url === target)
      ) {
        results.push({
          title,
          url: target,
          snippet: "",
          source: "DuckDuckGo Lite"
        });
      }

      if (results.length >= 6) break;
    } catch {
      continue;
    }
  }

  return results;
}

// COMBINE SEARCH PROVIDERS
async function searchWeb(query) {
  const providers = [
    searchBing(query),
    searchDuckDuckGo(query),
    searchDuckDuckGoLite(query)
  ];

  const settled = await Promise.allSettled(providers);
  const results = [];
  const errors = [];

  for (let i = 0; i < settled.length; i++) {
    const item = settled[i];

    if (item.status === "fulfilled") {
      for (const result of item.value) {
        if (
          result.url &&
          !results.some(existing => existing.url === result.url)
        ) {
          results.push(result);
        }
      }
    } else {
      errors.push(String(item.reason?.message || item.reason));
    }
  }

  console.log("SEARCH_RESULTS:", results.length);
  console.log("SEARCH_ERRORS:", JSON.stringify(errors));

  return {
    results: results.slice(0, 10),
    errors
  };
}

// =====================================
// REQUEST HANDLER
// =====================================

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: headers() });
  }

  if (path === "/" && method === "GET") {
    return response({
      status: "online",
      app: "Bangladesh AI",
      message: "Backend is running",
      search: "multi-provider"
    });
  }

  if (!env.DB || !env.AI) {
    return response({ error: "DB অথবা AI binding পাওয়া যায়নি" }, 500);
  }

  // EMAIL SIGNUP AND LOGIN
  if ([
    "/v1/auth/signup",
    "/v1/auth/login",
    "/api/auth/signup",
    "/api/auth/login"
  ].includes(path)) {
    if (method !== "POST") {
      return response({ error: "Method not allowed" }, 405);
    }

    if (!(await rateLimit(request, env))) {
      return response({
        error: "অনেকবার চেষ্টা করেছেন। ১৫ মিনিট পরে আবার চেষ্টা করুন।"
      }, 429);
    }

    const body = await request.json();
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");

    if (
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      return response({ error: "সঠিক Email দিন" }, 400);
    }

    if (password.length < 12 || password.length > 128) {
      return response({
        error: "Password 12 থেকে 128 অক্ষরের হতে হবে"
      }, 400);
    }

    const existing = await env.DB.prepare(`
      SELECT id,email,name,password_hash FROM users WHERE email=?
    `).bind(email).first();

    if (path.endsWith("/signup")) {
      if (existing) {
        return response({ error: "এই Email দিয়ে account আছে" }, 409);
      }

      const salt = crypto.randomUUID();
      const digest = await passwordHash(password, salt);

      const user = {
        id: crypto.randomUUID(),
        email,
        name: email.split("@")[0]
      };

      try {
        await env.DB.prepare(`
          INSERT INTO users (id,email,name,password_hash)
          VALUES (?,?,?,?)
        `).bind(
          user.id,
          user.email,
          user.name,
          salt + ":" + digest
        ).run();
      } catch (error) {
        console.error("SIGNUP_DATABASE_ERROR:", error);
        return response({ error: "Account তৈরি করা যায়নি" }, 409);
      }

      return await createSession(env, user);
    }

    if (!existing || !existing.password_hash) {
      return response({ error: "Email অথবা Password ভুল" }, 401);
    }

    const [salt, stored] = existing.password_hash.split(":");

    if (!salt || !stored) {
      return response({ error: "Email অথবা Password ভুল" }, 401);
    }

    const entered = await passwordHash(password, salt);

    if (!sameHash(entered, stored)) {
      return response({ error: "Email অথবা Password ভুল" }, 401);
    }

    return await createSession(env, existing);
  }

  // GOOGLE LOGIN
  if (
    (path === "/api/auth/google" || path === "/v1/auth/google") &&
    method === "POST"
  ) {
    const body = await request.json();

    if (!body.credential) {
      return response({ error: "Google credential missing" }, 400);
    }

    const verify = await fetch(
      "https://oauth2.googleapis.com/tokeninfo?id_token=" +
      encodeURIComponent(body.credential)
    );

    if (!verify.ok) {
      return response({ error: "Invalid Google login" }, 401);
    }

    const google = await verify.json();

    if (
      google.aud !== GOOGLE_CLIENT_ID ||
      String(google.email_verified) !== "true" ||
      !google.sub ||
      !google.email
    ) {
      return response({ error: "Google verification failed" }, 401);
    }

    const email = google.email.toLowerCase();

    const existing = await env.DB.prepare(
      "SELECT id FROM users WHERE email=?"
    ).bind(email).first();

    if (existing && existing.id !== google.sub) {
      return response({
        error: "এই Email অন্য account-এ ব্যবহার হয়েছে"
      }, 409);
    }

    const user = {
      id: google.sub,
      email,
      name: google.name || email
    };

    await env.DB.prepare(`
      INSERT INTO users (id,email,name)
      VALUES (?,?,?)
      ON CONFLICT(id) DO UPDATE SET
      email=excluded.email,
      name=excluded.name
    `).bind(user.id, user.email, user.name).run();

    return await createSession(env, user);
  }

  // CURRENT USER
  if (
    (path === "/api/auth/me" || path === "/v1/auth/me") &&
    method === "GET"
  ) {
    const user = await getUser(request, env);

    return user
      ? response({ success: true, user })
      : response({ error: "Not logged in" }, 401);
  }

  // LOGOUT
  if (
    (path === "/api/auth/logout" || path === "/v1/auth/logout") &&
    method === "POST"
  ) {
    const token = getToken(request);

    if (token) {
      await env.DB.prepare(
        "DELETE FROM sessions WHERE token_hash=?"
      ).bind(await hash(token)).run();
    }

    return response({ success: true, message: "Logout হয়েছে" });
  }

  // MEMORY GET
  if (
    (path === "/api/memory" || path === "/v1/memory") &&
    method === "GET"
  ) {
    const user = await getUser(request, env);
    if (!user) return response({ error: "Login required" }, 401);

    const result = await env.DB.prepare(`
      SELECT memory_key,memory_value,updated_at
      FROM memories WHERE user_id=?
      ORDER BY updated_at DESC
    `).bind(user.id).all();

    return response({
      success: true,
      memories: result.results || []
    });
  }

  // MEMORY SAVE
  if (
    (path === "/api/memory" || path === "/v1/memory") &&
    method === "POST"
  ) {
    const user = await getUser(request, env);
    if (!user) return response({ error: "Login required" }, 401);

    const body = await request.json();

    if (!body.key || typeof body.value !== "string") {
      return response({ error: "key and value required" }, 400);
    }

    await env.DB.prepare(`
      INSERT INTO memories (user_id,memory_key,memory_value)
      VALUES (?,?,?)
      ON CONFLICT(user_id,memory_key)
      DO UPDATE SET
      memory_value=excluded.memory_value,
      updated_at=CURRENT_TIMESTAMP
    `).bind(
      user.id,
      String(body.key).slice(0, 200),
      body.value.slice(0, 5000)
    ).run();

    return response({ success: true, message: "Memory saved" });
  }

  // MEMORY DELETE
  if (
    (path === "/api/memory" || path === "/v1/memory") &&
    method === "DELETE"
  ) {
    const user = await getUser(request, env);
    if (!user) return response({ error: "Login required" }, 401);

    const body = await request.json();

    if (body.key) {
      await env.DB.prepare(`
        DELETE FROM memories WHERE user_id=? AND memory_key=?
      `).bind(user.id, body.key).run();
    } else {
      await env.DB.prepare(`
        DELETE FROM memories WHERE user_id=?
      `).bind(user.id).run();
    }

    return response({ success: true, message: "Memory deleted" });
  }

  if (method !== "POST") {
    return response({ error: "Endpoint not found" }, 404);
  }

  const body = await request.json();

  // AI CHAT
  if (path === "/api/chat" || path === "/v1/chat") {
    const user = await getUser(request, env);
    let memory = "";

    if (user) {
      const saved = await env.DB.prepare(`
        SELECT memory_key,memory_value
        FROM memories WHERE user_id=?
      `).bind(user.id).all();

      memory = (saved.results || [])
        .map(m => `${m.memory_key}: ${m.memory_value}`)
        .join("\n");
    }

    const history = Array.isArray(body.history)
      ? body.history.slice(-12).map(m =>
          `${m.role === "assistant" ? "AI" : "User"}: ${String(m.content || "").slice(0, 3000)}`
        ).join("\n")
      : "";

    const prompt = body.message || body.prompt || "";

    if (!String(prompt).trim()) {
      return response({ error: "Message is empty" }, 400);
    }

    const answer = await askAI(
      env,
      `${history}\nব্যবহারকারীর প্রশ্ন: ${prompt}`,
      `সংরক্ষিত স্মৃতি: ${memory || "নেই"}`
    );

    return response({
      success: true,
      answer,
      reply: answer,
      message: answer,
      text: answer,
      content: answer,
      user: user ? { name: user.name, email: user.email } : null
    });
  }

  // HSC TUTOR AND AGRICULTURE
  if (path === "/v1/learn") {
    const subject = body.subject === "agriculture"
      ? "বাংলাদেশের কৃষি, ফসল, মাটি ও রোগবালাই"
      : "বাংলাদেশ HSC পাঠ্যক্রম";

    const answer = await askAI(
      env,
      body.question || body.prompt,
      `তুমি ${subject} বিষয়ে শিক্ষক। সহজভাবে ধাপে ধাপে বুঝিয়ে দাও।`
    );

    return response({ success: true, answer });
  }

  // CODING ASSISTANT
  if (path === "/v1/code/review") {
    const answer = await askAI(
      env,
      `কোড:\n${body.code || ""}
সমস্যা: ${body.prompt || "কোড পরীক্ষা করো"}`,
      "Bug ও নিরাপত্তা সমস্যা বুঝিয়ে দাও।"
    );

    return response({ success: true, answer });
  }

  // AI AGENT PLANNING
  if (path === "/v1/agents/run") {
    if (body.requireConfirmation !== true) {
      return response({ error: "Confirmation প্রয়োজন" }, 400);
    }

    const answer = await askAI(
      env,
      `কাজ: ${body.task}
ইতিহাস: ${JSON.stringify(body.history || []).slice(0, 8000)}`,
      "শুধু পরিকল্পনা দাও। বাইরের কোনো action execute করো না।"
    );

    return response({
      success: true,
      answer,
      actionsExecuted: false
    });
  }

  // DOCUMENT ANALYSIS
  if (path === "/v1/documents") {
    const content = String(body.text || "");

    if (!content) {
      return response({ error: "Document text পাওয়া যায়নি" }, 400);
    }

    if (content.length > 30000) {
      return response({ error: "ছোট অংশে ভাগ করে পাঠান" }, 413);
    }

    const answer = await askAI(
      env,
      `ফাইল: ${body.filename || "document"}
প্রশ্ন: ${body.question || body.prompt || "বিশ্লেষণ করো"}
ডকুমেন্ট:
${content}`,
      "ডকুমেন্টে যা নেই তা বানিয়ে বলবে না।"
    );

    return response({ success: true, answer });
  }

  // LIVE INTERNET SEARCH
  if (path === "/v1/research") {
    const query = String(
      body.query || body.question || body.prompt || ""
    ).trim();

    if (!query) {
      return response({ error: "সার্চ করার প্রশ্ন লিখুন" }, 400);
    }

    if (query.length > 500) {
      return response({ error: "সার্চ প্রশ্ন ৫০০ অক্ষরের মধ্যে দিন" }, 400);
    }

    const search = await searchWeb(query);
    const results = search.results;

    if (!results.length) {
      console.error("ALL_SEARCH_PROVIDERS_FAILED:", search.errors);

      return response({
        success: false,
        error: "কোনো সার্চ ফলাফল পাওয়া যায়নি",
        details: search.errors
      }, 502);
    }

    const sources = results.map((item, index) =>
      `${index + 1}. ${item.title}
URL: ${item.url}
বিবরণ: ${item.snippet || "বিবরণ পাওয়া যায়নি"}
সার্চ উৎস: ${item.source}`
    ).join("\n\n");

    const answer = await askAI(
      env,
      `ব্যবহারকারীর প্রশ্ন: ${query}

ইন্টারনেট সার্চের ফলাফল:
${sources}

ফলাফলের ভিত্তিতে সহজ বাংলায় উত্তর দাও।
তথ্য না থাকলে অনুমান করবে না।
সাম্প্রতিক তথ্যের তারিখ জানা না থাকলে তা উল্লেখ করবে।
প্রাসঙ্গিক উৎসের URL উল্লেখ করবে।`,
      "তুমি Bangladesh AI-এর Live Research Assistant। সার্চ ফলাফলের বাইরে থেকে বর্তমান খবর বানিয়ে বলবে না।"
    );

    return response({
      success: true,
      answer,
      results,
      providerCount: [...new Set(results.map(x => x.source))].length
    });
  }

  // IMAGE GENERATION
  if (path === "/v1/images/generate") {
    if (!body.prompt) {
      return response({ error: "ছবি তৈরির prompt দিন" }, 400);
    }

    const result = await env.AI.run(IMAGE_MODEL, {
      prompt: String(body.prompt).slice(0, 2000)
    });

    const bytes = result.image || result;

    if (!(bytes instanceof Uint8Array)) {
      return response({ error: "Image response পাওয়া যায়নি" }, 502);
    }

    let binary = "";

    for (const byte of bytes) {
      binary += String.fromCharCode(byte);
    }

    return response({
      success: true,
      imageUrl: "data:image/png;base64," + btoa(binary),
      answer: "ছবি তৈরি হয়েছে"
    });
  }

  // IMAGE UNDERSTANDING
  if (path === "/v1/images/understand") {
    if (!body.image) {
      return response({ error: "ছবি পাওয়া যায়নি" }, 400);
    }

    const raw = String(body.image).replace(/^data:[^,]*,/, "");
    const bytes = Uint8Array.from(atob(raw), c => c.charCodeAt(0));

    const result = await env.AI.run(VISION_MODEL, {
      messages: [{
        role: "user",
        content: [
          {
            type: "text",
            text: String(body.prompt || "ছবিটি বর্ণনা করো")
          },
          {
            type: "image",
            image: [...bytes]
          }
        ]
      }],
      max_tokens: 900
    });

    const answer = textOf(result);

    if (!answer) throw new Error("ছবির AI থেকে উত্তর পাওয়া যায়নি");

    return response({ success: true, answer });
  }

  // IMAGE EDITING — NOT CONNECTED
  if (path === "/v1/images/edit") {
    return response({
      error: "Image Edit API এখনো যুক্ত হয়নি"
    }, 501);
  }

  // VIDEO AI — NOT CONNECTED
  if (path === "/v1/media/summarize") {
    return response({
      error: "Video processing service এখনো যুক্ত হয়নি"
    }, 501);
  }

  // VOICE
  if (path === "/v1/voice/transcribe") {
    if (body.text) {
      return response({
        success: true,
        text: String(body.text),
        answer: String(body.text)
      });
    }

    return response({
      error: "Audio transcription API এখনো যুক্ত হয়নি"
    }, 501);
  }

  return response({
    error: "Endpoint not found",
    path
  }, 404);
}

// CLOUDFLARE WORKER ENTRY
export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (error) {
      console.error(
        "WORKER_ERROR:",
        error?.name,
        error?.message,
        error?.stack
      );

      return response({
        error: "Server error",
        detail: String(error?.message || error),
        name: String(error?.name || "Error")
      }, 500);
    }
  }
};
