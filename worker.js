// Bangladesh AI — Complete Cloudflare Worker v6
// Required bindings: AI, DB
// Optional variable: PAID_FEATURES_ENABLED = true

const GOOGLE_CLIENT_ID = "980156306366-eu19st1m3o8950jjmtt8mgu2eal0uv5i.apps.googleusercontent.com";

const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const VISION_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";

const IMAGE_EDIT_MODEL = "xai/grok-imagine-image";
const VIDEO_MODEL = "xai/grok-imagine-video";

const ORIGIN = "https://bangladeshai2026.github.io";
const FREE_DAILY_LIMIT = 50;

// =====================================
// COMMON
// =====================================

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
    .map(b => b.toString(16).padStart(2, "0")).join("");
}

async function passwordHash(password, salt) {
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
    .map(b => b.toString(16).padStart(2, "0")).join("");
}

function sameHash(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }
  return diff === 0;
}

async function createTables(env) {
  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS auth_limits (
      key TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL,
      started INTEGER NOT NULL
    )
  `).run();

  await env.DB.prepare(`
    CREATE TABLE IF NOT EXISTS daily_usage (
      user_id TEXT NOT NULL,
      usage_date TEXT NOT NULL,
      requests INTEGER DEFAULT 0,
      PRIMARY KEY(user_id, usage_date)
    )
  `).run();
}

async function rateLimit(request, env) {
  await createTables(env);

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
  if (!token) return null;

  const session = await env.DB.prepare(`
    SELECT user_id FROM sessions
    WHERE token_hash=? AND expires_at>datetime('now')
  `).bind(await hash(token)).first();

  if (!session) return null;

  return await env.DB.prepare(`
    SELECT id,email,name FROM users WHERE id=?
  `).bind(session.user_id).first();
}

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
    result.choices?.[0]?.message?.content,
    result.choices?.[0]?.text
  ];

  for (const item of candidates) {
    if (typeof item === "string" && item.trim()) return item.trim();

    if (Array.isArray(item)) {
      const combined = item.map(x =>
        typeof x === "string" ? x : x?.text || ""
      ).join("").trim();

      if (combined) return combined;
    }
  }

  return "";
}

// =====================================
// FREE PLAN AND USAGE
// =====================================

async function checkFreeUsage(user, env) {
  if (!user) {
    return {
      allowed: true,
      remaining: null,
      plan: "guest"
    };
  }

  await createTables(env);

  const date = new Date().toISOString().slice(0, 10);

  const row = await env.DB.prepare(`
    SELECT requests FROM daily_usage
    WHERE user_id=? AND usage_date=?
  `).bind(user.id, date).first();

  const used = Number(row?.requests || 0);

  if (used >= FREE_DAILY_LIMIT) {
    return {
      allowed: false,
      remaining: 0,
      plan: "free"
    };
  }

  await env.DB.prepare(`
    INSERT INTO daily_usage (user_id,usage_date,requests)
    VALUES (?,?,1)
    ON CONFLICT(user_id,usage_date)
    DO UPDATE SET requests=requests+1
  `).bind(user.id, date).run();

  return {
    allowed: true,
    remaining: FREE_DAILY_LIMIT - used - 1,
    plan: "free"
  };
}

function paidAllowed(body, env) {
  return env.PAID_FEATURES_ENABLED === "true" &&
    body.confirmPaid === true;
}

// =====================================
// AI
// =====================================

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

ব্যক্তিগত তথ্য অনুমান করবে না।
অজানা তথ্য বানিয়ে বলবে না।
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
    max_tokens: 1800
  });

  const answer = textOf(result);
  if (!answer) throw new Error("AI থেকে উত্তর পাওয়া যায়নি");

  return answer;
}

// =====================================
// INTERNET SEARCH
// =====================================

function decodeHTML(value) {
  return String(value || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<[^>]*>/g, " ")
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&nbsp;/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function xmlValue(item, tag) {
  const match = item.match(
    new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", "i")
  );
  return decodeHTML(match?.[1] || "");
}

function safeURL(value) {
  try {
    const url = new URL(value);
    return ["http:", "https:"].includes(url.protocol)
      ? url.href
      : "";
  } catch {
    return "";
  }
}

async function searchRSS(url, source) {
  const res = await fetch(url, {
    headers: { "User-Agent": "Mozilla/5.0 BangladeshAI/1.0" },
    signal: AbortSignal.timeout(10000)
  });

  if (!res.ok) throw new Error(source + " HTTP " + res.status);

  const xml = await res.text();
  const items = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
  const results = [];

  for (const match of items) {
    const item = match[1];

    const news = {
      title: xmlValue(item, "title"),
      url: safeURL(xmlValue(item, "link")),
      snippet: xmlValue(item, "description").slice(0, 700),
      source,
      publishedAt: xmlValue(item, "pubDate") || null
    };

    if (news.title && news.url &&
        !results.some(x => x.url === news.url)) {
      results.push(news);
    }

    if (results.length >= 10) break;
  }

  return results;
}

async function searchWeb(query) {
  const encoded = encodeURIComponent(query);

  const providers = [
    () => searchRSS(
      "https://news.google.com/rss/search?q=" +
      encoded + "&hl=bn&gl=BD&ceid=BD:bn",
      "Google News"
    ),
    () => searchRSS(
      "https://www.bing.com/news/search?format=rss&q=" +
      encoded,
      "Bing News"
    )
  ];

  const jobs = await Promise.allSettled(
    providers.map(fn => fn())
  );

  const results = [];
  const errors = [];

  for (const job of jobs) {
    if (job.status === "fulfilled") {
      for (const item of job.value) {
        if (!results.some(x => x.url === item.url)) {
          results.push(item);
        }
      }
    } else {
      errors.push(String(job.reason?.message || job.reason));
    }
  }

  return {
    results: results.slice(0, 12),
    errors
  };
}

// =====================================
// PAID AI FEATURES
// =====================================

async function runPaidImageEdit(env, body) {
  if (!paidAllowed(body, env)) {
    return response({
      error: "Paid feature চালু নেই অথবা confirmation দেওয়া হয়নি।"
    }, 403);
  }

  if (!body.prompt || !body.image) {
    return response({
      error: "ছবি এবং edit prompt দিতে হবে"
    }, 400);
  }

  const result = await env.AI.run(IMAGE_EDIT_MODEL, {
    prompt: String(body.prompt).slice(0, 2000),
    image: String(body.image).replace(/^data:[^,]*,/, "")
  });

  return response({
    success: true,
    result,
    message: "Image edit request সম্পন্ন"
  });
}

async function runVideoAI(env, body) {
  if (!paidAllowed(body, env)) {
    return response({
      error: "Paid video feature চালু নেই অথবা confirmation দেওয়া হয়নি।"
    }, 403);
  }

  if (!body.prompt) {
    return response({ error: "Video prompt দিন" }, 400);
  }

  const operation = ["generate", "edit", "extend"].includes(body.operation)
    ? body.operation
    : "generate";

  const input = {
    prompt: String(body.prompt).slice(0, 2000),
    _operation: operation,
    duration: Math.min(15, Math.max(1, Number(body.duration || 5))),
    aspect_ratio: body.aspect_ratio || "16:9",
    resolution: body.resolution || "480p"
  };

  if (body.image) input.image = body.image;
  if (body.video) input.video = body.video;

  const result = await env.AI.run(VIDEO_MODEL, input);

  return response({
    success: true,
    result,
    message: "Video request পাঠানো হয়েছে"
  });
}

// =====================================
// MAIN HANDLER
// =====================================

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: headers()
    });
  }

  if (path === "/" && method === "GET") {
    return response({
      status: "online",
      app: "Bangladesh AI",
      version: "6.0",
      message: "Backend is running"
    });
  }

  if (!env.DB || !env.AI) {
    return response({
      error: "DB অথবা AI binding পাওয়া যায়নি"
    }, 500);
  }

  // =====================================
  // SIGNUP / LOGIN
  // =====================================

  if ([
    "/v1/auth/signup", "/v1/auth/login",
    "/api/auth/signup", "/api/auth/login"
  ].includes(path)) {
    if (method !== "POST") {
      return response({ error: "Method not allowed" }, 405);
    }

    if (!(await rateLimit(request, env))) {
      return response({ error: "১৫ মিনিট পরে আবার চেষ্টা করুন" }, 429);
    }

    const body = await request.json();
    const email = String(body.email || "").trim().toLowerCase();
    const password = String(body.password || "");

    if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return response({ error: "সঠিক Email দিন" }, 400);
    }

    if (password.length < 12 || password.length > 128) {
      return response({ error: "Password 12-128 অক্ষরের হতে হবে" }, 400);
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

      await env.DB.prepare(`
        INSERT INTO users (id,email,name,password_hash)
        VALUES (?,?,?,?)
      `).bind(
        user.id, user.email, user.name, salt + ":" + digest
      ).run();

      return createSession(env, user);
    }

    if (!existing?.password_hash) {
      return response({ error: "Email অথবা Password ভুল" }, 401);
    }

    const [salt, stored] = existing.password_hash.split(":");
    const entered = await passwordHash(password, salt);

    if (!sameHash(entered, stored)) {
      return response({ error: "Email অথবা Password ভুল" }, 401);
    }

    return createSession(env, existing);
  }

  // =====================================
  // GOOGLE LOGIN
  // =====================================

  if (["/api/auth/google", "/v1/auth/google"].includes(path) &&
      method === "POST") {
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

    if (google.aud !== GOOGLE_CLIENT_ID ||
        String(google.email_verified) !== "true") {
      return response({ error: "Google verification failed" }, 401);
    }

    const email = google.email.toLowerCase();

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

    return createSession(env, user);
  }

  // =====================================
  // USER / LOGOUT
  // =====================================

  if (["/api/auth/me", "/v1/auth/me"].includes(path) &&
      method === "GET") {
    const user = await getUser(request, env);

    return user
      ? response({ success: true, user })
      : response({ error: "Not logged in" }, 401);
  }

  if (["/api/auth/logout", "/v1/auth/logout"].includes(path) &&
      method === "POST") {
    const token = getToken(request);

    if (token) {
      await env.DB.prepare(
        "DELETE FROM sessions WHERE token_hash=?"
      ).bind(await hash(token)).run();
    }

    return response({ success: true });
  }

  // =====================================
  // MEMORY
  // =====================================

  if (["/api/memory", "/v1/memory"].includes(path)) {
    const user = await getUser(request, env);
    if (!user) return response({ error: "Login required" }, 401);

    if (method === "GET") {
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

    if (method === "POST") {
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

      return response({ success: true });
    }

    if (method === "DELETE") {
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

      return response({ success: true });
    }
  }

  // =====================================
  // DAILY PLAN STATUS
  // =====================================

  if (path === "/v1/plan" && method === "GET") {
    const user = await getUser(request, env);

    if (!user) {
      return response({
        success: true,
        plan: "guest",
        dailyLimit: FREE_DAILY_LIMIT
      });
    }

    await createTables(env);
    const date = new Date().toISOString().slice(0, 10);

    const row = await env.DB.prepare(`
      SELECT requests FROM daily_usage
      WHERE user_id=? AND usage_date=?
    `).bind(user.id, date).first();

    const used = Number(row?.requests || 0);

    return response({
      success: true,
      plan: "free",
      used,
      dailyLimit: FREE_DAILY_LIMIT,
      remaining: Math.max(0, FREE_DAILY_LIMIT - used)
    });
  }

  if (method !== "POST") {
    return response({ error: "Endpoint not found" }, 404);
  }

  const body = await request.json();

  // =====================================
  // CHAT
  // =====================================

  if (["/api/chat", "/v1/chat"].includes(path)) {
    const user = await getUser(request, env);
    const usage = await checkFreeUsage(user, env);

    if (!usage.allowed) {
      return response({
        error: "আজকের Free AI limit শেষ হয়েছে",
        plan: "free",
        dailyLimit: FREE_DAILY_LIMIT
      }, 429);
    }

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
        `${m.role === "assistant" ? "AI" : "User"}: ${
          String(m.content || "").slice(0, 3000)
        }`
      ).join("\n")
      : "";

    const prompt = body.message || body.prompt || "";

    if (!String(prompt).trim()) {
      return response({ error: "Message is empty" }, 400);
    }

    const answer = await askAI(
      env,
      `${history}\nব্যবহারকারীর প্রশ্ন: ${prompt}`,
      `সংরক্ষিত স্মৃতি:\n${memory || "নেই"}`
    );

    return response({
      success: true,
      answer,
      reply: answer,
      message: answer,
      text: answer,
      content: answer,
      remaining: usage.remaining,
      user: user ? { name: user.name, email: user.email } : null
    });
  }

  // =====================================
  // HSC TUTOR / AGRICULTURE
  // =====================================

  if (path === "/v1/learn") {
    const subject = body.subject === "agriculture"
      ? "বাংলাদেশের কৃষি, ফসল, মাটি ও রোগবালাই"
      : "বাংলাদেশ HSC পাঠ্যক্রম";

    const answer = await askAI(
      env,
      body.question || body.prompt,
      `তুমি ${subject} বিষয়ে শিক্ষক।
সহজভাবে ধাপে ধাপে বুঝিয়ে দাও।
প্রয়োজনে উদাহরণ ও অনুশীলনী দাও।`
    );

    return response({ success: true, answer });
  }

  // =====================================
  // CODING
  // =====================================

  if (path === "/v1/code/review") {
    const answer = await askAI(
      env,
      `কোড:\n${body.code || ""}
সমস্যা: ${body.prompt || "কোড পরীক্ষা করো"}`,
      "Bug, security সমস্যা এবং সমাধান বুঝিয়ে দাও।"
    );

    return response({ success: true, answer });
  }

  // =====================================
  // AI AGENT
  // =====================================

  if (path === "/v1/agents/run") {
    if (body.requireConfirmation !== true) {
      return response({ error: "Confirmation প্রয়োজন" }, 400);
    }

    const answer = await askAI(
      env,
      `কাজ: ${body.task}
ইতিহাস: ${JSON.stringify(body.history || []).slice(0, 8000)}`,
      "কাজটি সম্পন্ন করার ধাপে ধাপে পরিকল্পনা দাও। বাইরের action execute করবে না।"
    );

    return response({
      success: true,
      answer,
      actionsExecuted: false
    });
  }

  // =====================================
  // DOCUMENT READING
  // =====================================

  if (path === "/v1/documents") {
    const content = String(body.text || "");

    if (!content) {
      return response({ error: "Document text পাওয়া যায়নি" }, 400);
    }

    if (content.length > 30000) {
      return response({
        error: "ডকুমেন্ট ৩০,০০০ অক্ষরের বেশি। ছোট অংশে ভাগ করে পাঠান।"
      }, 413);
    }

    const answer = await askAI(
      env,
      `ফাইল: ${body.filename || "document"}
প্রশ্ন: ${body.question || body.prompt || "বিশ্লেষণ করো"}
ডকুমেন্ট:
${content}`,
      "ডকুমেন্টে নেই এমন তথ্য বানিয়ে বলবে না।"
    );

    return response({ success: true, answer });
  }

  // =====================================
  // LIVE INTERNET RESEARCH
  // =====================================

  if (path === "/v1/research") {
    const query = String(
      body.query || body.question || body.prompt || ""
    ).trim();

    if (!query) {
      return response({ error: "সার্চ প্রশ্ন লিখুন" }, 400);
    }

    if (query.length > 500) {
      return response({ error: "সার্চ প্রশ্ন ৫০০ অক্ষরের মধ্যে দিন" }, 400);
    }

    const search = await searchWeb(query);
    const results = search.results;

    if (!results.length) {
      return response({
        success: false,
        error: "কোনো সার্চ ফলাফল পাওয়া যায়নি",
        details: search.errors
      }, 502);
    }

    const sources = results.map((item, index) =>
      `${index + 1}. ${item.title}
Source: ${item.source}
Date: ${item.publishedAt || "Unknown"}
URL: ${item.url}
Description: ${item.snippet}`
    ).join("\n\n");

    const answer = await askAI(
      env,
      `প্রশ্ন: ${query}

সার্চ ফলাফল:
${sources}

শুধু পাওয়া তথ্যের ভিত্তিতে উত্তর দাও।
উৎসের নাম ও URL উল্লেখ করো।
কোনো খবর বা তারিখ বানিয়ে বলবে না।`,
      "তুমি Bangladesh AI Live Research Assistant।"
    );

    return response({
      success: true,
      answer,
      results,
      searchErrors: search.errors
    });
  }

  // =====================================
  // IMAGE GENERATION
  // =====================================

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

  // =====================================
  // IMAGE UNDERSTANDING
  // =====================================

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

    return response({
      success: true,
      answer
    });
  }

  // =====================================
  // IMAGE EDITING
  // Paid model integration — provider support
  // must be verified before enabling.
  // =====================================

  if (path === "/v1/images/edit") {
    return await runPaidImageEdit(env, body);
  }

  // =====================================
  // VIDEO GENERATE / EDIT / EXTEND
  // Paid model integration — provider support
  // must be verified before enabling.
  // =====================================

  if ([
    "/v1/media/generate",
    "/v1/media/edit",
    "/v1/media/extend"
  ].includes(path)) {
    if (path.endsWith("/edit")) body.operation = "edit";
    if (path.endsWith("/extend")) body.operation = "extend";

    return await runVideoAI(env, body);
  }

  // =====================================
  // VIDEO TRANSCRIPT SUMMARY
  // =====================================

  if (path === "/v1/media/summarize") {
    const content = String(body.text || body.transcript || "");

    if (!content) {
      return response({
        error: "ভিডিওর transcript/text পাওয়া যায়নি"
      }, 400);
    }

    const answer = await askAI(
      env,
      `ভিডিওর transcript:\n${content.slice(0, 30000)}
প্রশ্ন: ${body.question || "ভিডিওটি সংক্ষেপ করো"}`,
      "শুধু দেওয়া transcript-এর ভিত্তিতে উত্তর দাও।"
    );

    return response({ success: true, answer });
  }

  // =====================================
  // VOICE TRANSCRIPTION PLACEHOLDER
  // =====================================

  if (path === "/v1/voice/transcribe") {
    if (body.text) {
      return response({
        success: true,
        text: String(body.text),
        answer: String(body.text)
      });
    }

    return response({
      error: "এই Worker-এ সরাসরি Audio transcription service যুক্ত নেই"
    }, 501);
  }

  return response({
    error: "Endpoint not found",
    path
  }, 404);
}

// =====================================
// WORKER ENTRY
// =====================================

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
