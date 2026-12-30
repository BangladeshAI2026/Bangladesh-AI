// Bangladesh AI — Complete Cloudflare Worker v10.1
// Required bindings: AI (Workers AI), DB (D1)

const GOOGLE_CLIENT_ID = "980156306366-eu19st1m3o8950jjmtt8mgu2eal0uv5i.apps.googleusercontent.com";
const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const VISION_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";
const ORIGIN = "https://bangladeshai2026.github.io";
const FREE_DAILY_LIMIT = 50;
const MAX_DOC_CHARS = 30000;
const MAX_CHAT_CHARS = 30000;

function headers() {
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}

function response(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: headers() });
}

function getToken(req) {
  const v = req.headers.get("Authorization") || "";
  return v.startsWith("Bearer ") ? v.slice(7) : null;
}

async function hash(value) {
  const bytes = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(String(value)));
  return [...new Uint8Array(bytes)].map(x => x.toString(16).padStart(2, "0")).join("");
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
    iterations: 150000,
    hash: "SHA-256"
  }, key, 256);

  return [...new Uint8Array(bits)].map(x => x.toString(16).padStart(2, "0")).join("");
}

function sameHash(a, b) {
  if (!a || !b || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function ensureTables(env) {
  if (!env.DB) throw new Error("D1 DB binding পাওয়া যায়নি");

  await env.DB.batch([
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT UNIQUE NOT NULL,
      name TEXT,
      password_hash TEXT,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS sessions (
      token_hash TEXT PRIMARY KEY,
      user_id TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      created_at TEXT DEFAULT CURRENT_TIMESTAMP
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS memories (
      user_id TEXT NOT NULL,
      memory_key TEXT NOT NULL,
      memory_value TEXT NOT NULL,
      updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
      PRIMARY KEY(user_id, memory_key)
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS auth_limits (
      key TEXT PRIMARY KEY,
      attempts INTEGER NOT NULL,
      started INTEGER NOT NULL
    )`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS usage_daily (
      usage_key TEXT PRIMARY KEY,
      used INTEGER NOT NULL,
      day TEXT NOT NULL
    )`)
  ]);
}

function bangladeshDateKey(value = new Date()) {
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return "";

  const p = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(d);

  const g = k => p.find(x => x.type === k)?.value;
  return `${g("year")}-${g("month")}-${g("day")}`;
}

function banglaDate(value) {
  if (!value) return "প্রকাশের সময় পাওয়া যায়নি";

  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return "প্রকাশের সময় পাওয়া যায়নি";

  return new Intl.DateTimeFormat("bn-BD", {
    timeZone: "Asia/Dhaka",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true
  }).format(d) + " (বাংলাদেশ সময়)";
}

async function rateLimit(req, env) {
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const key = await hash("auth:" + ip);
  const now = Date.now();
  const cutoff = now - 15 * 60 * 1000;

  const row = await env.DB.prepare(`
    INSERT INTO auth_limits(key,attempts,started) VALUES(?,1,?)
    ON CONFLICT(key) DO UPDATE SET
      attempts=CASE WHEN started < ? THEN 1 ELSE attempts+1 END,
      started=CASE WHEN started < ? THEN ? ELSE started END
    RETURNING attempts
  `).bind(key, now, cutoff, cutoff, now).first();

  return (row?.attempts || 0) <= 10;
}

async function createSession(env, user) {
  const token = crypto.randomUUID() + crypto.randomUUID();

  await env.DB.prepare(`
    INSERT INTO sessions(token_hash,user_id,expires_at)
    VALUES(?,?,datetime('now','+30 days'))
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

async function getUser(req, env) {
  const token = getToken(req);
  if (!token || !env.DB) return null;

  const s = await env.DB.prepare(`
    SELECT user_id FROM sessions
    WHERE token_hash=? AND expires_at>datetime('now')
  `).bind(await hash(token)).first();

  if (!s) return null;

  return env.DB.prepare(`
    SELECT id,email,name FROM users WHERE id=?
  `).bind(s.user_id).first();
}

function textOf(r) {
  if (typeof r === "string") return r.trim();
  if (!r || typeof r !== "object") return "";

  const vals = [
    r.response, r.text, r.content, r.output_text,
    r.result?.response, r.result?.text, r.result?.content,
    r.message?.content, r.choices?.[0]?.message?.content,
    r.choices?.[0]?.text
  ];

  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();

    if (Array.isArray(v)) {
      const t = v.map(x =>
        typeof x === "string" ? x : x?.text || x?.content || ""
      ).join("").trim();

      if (t) return t;
    }
  }

  return "";
}

async function askAI(env, prompt, extra = "") {
  if (!env.AI) throw new Error("Workers AI binding পাওয়া যায়নি");

  const system = `তুমি Bangladesh AI। সহজ, পরিষ্কার ও স্বাভাবিক বাংলায় উত্তর দেবে; ব্যবহারকারী ইংরেজি চাইলে ইংরেজিতে দেবে। নিজেকে ChatGPT বলবে না। ব্যক্তিগত তথ্য অনুমান বা বানাবে না। সংরক্ষিত তথ্য না থাকলে বলবে যে নির্ভরযোগ্য ব্যক্তিগত তথ্য নেই। প্রতিষ্ঠাতা সম্পর্কে সরাসরি জিজ্ঞেস করলে বলবে: Ekrami Ahmed (Antor)। নিজে থেকে প্রতিষ্ঠাতার নাম বলবে না। অজানা তথ্য অজানা বলবে। ${extra}`;

  const r = await env.AI.run(MODEL, {
    messages: [
      { role: "system", content: system },
      {
        role: "user",
        content: String(prompt || "").slice(0, MAX_CHAT_CHARS)
      }
    ],
    max_tokens: 1400
  });

  const answer = textOf(r);
  if (!answer) throw new Error("AI থেকে খালি উত্তর এসেছে");

  return answer;
}

function decodeHTML(v) {
  return String(v || "")
    .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")
    .replace(/<script[\s\S]*?<\/script>/gi, "")
    .replace(/<style[\s\S]*?<\/style>/gi, "")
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
  const t = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const m = item.match(new RegExp(
    "<(?:[a-z0-9_-]+:)?" + t +
    "(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-z0-9_-]+:)?" +
    t + "\\s*>",
    "i"
  ));

  return decodeHTML(m?.[1] || "");
}

function cleanNewsURL(v) {
  if (!v) return "";

  try {
    let u = new URL(v, "https://news.google.com");
    const target = u.searchParams.get("uddg") || u.searchParams.get("url");

    if (target) {
      try {
        u = new URL(target);
      } catch {}
    }

    return ["http:", "https:"].includes(u.protocol) ? u.href : "";
  } catch {
    return "";
  }
}

function relevant(x) {
  return Boolean(
    x.title &&
    x.title.length >= 5 &&
    x.url &&
    /^https?:\/\//i.test(x.url)
  );
}

function isBangladeshNewsQuery(q) {
  return [
    "বাংলাদেশ", "দেশের খবর", "আজকের খবর", "সর্বশেষ খবর",
    "জাতীয় খবর", "রাজনীতি", "ঢাকা", "bangladesh",
    "latest news", "today news", "আজকের সর্বশেষ"
  ].some(w => String(q || "").toLowerCase().includes(w));
}

function isLatestQuery(q) {
  return [
    "আজ", "সর্বশেষ", "সাম্প্রতিক", "গত ২৪",
    "today", "latest", "breaking", "recent", "২৪ ঘণ্টা"
  ].some(w => String(q || "").toLowerCase().includes(w));
}

function isTodayQuery(q) {
  return ["আজ", "today", "আজকের"].some(w =>
    String(q || "").toLowerCase().includes(w)
  );
}

function newsTimestamp(v) {
  if (!v) return NaN;

  const d = Date.parse(v);
  if (Number.isFinite(d)) return d;

  const m = String(v).match(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/
  );

  return m
    ? Date.UTC(+m[1], +m[2] - 1, +m[3], +m[4], +m[5], +m[6])
    : NaN;
}

function normalizeTitle(t) {
  return String(t || "")
    .toLowerCase()
    .replace(/\s+-\s+[^-]{2,60}$/, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

// FIXED: isDuplicate syntax error
function isDuplicate(a, b) {
  if (a.url === b.url) return true;

  const x = normalizeTitle(a.title);
  const y = normalizeTitle(b.title);

  const similar =
    x === y ||
    (
      x.length > 20 &&
      y.length > 20 &&
      (x.includes(y) || y.includes(x))
    );

  return Boolean(x && y && similar);
}

function bangladeshScore(x) {
  const s = (x.title + " " + x.snippet + " " + x.url).toLowerCase();

  const domains = [
    "prothomalo.com", "jugantor.com", "kalerkantho.com",
    "ittefaq.com.bd", "bd-pratidin.com", "thedailystar.net",
    "bdnews24.com", "banglatribune.com", "somoynews.tv",
    "tbsnews.net", "dhakatribune.com", "risingbd.com"
  ];

  const terms = [
    "বাংলাদেশ", "ঢাকা", "চট্টগ্রাম", "বরিশাল", "খুলনা",
    "রাজশাহী", "সিলেট", "রংপুর", "ময়মনসিংহ",
    "নারায়ণগঞ্জ", "গাজীপুর", "প্রধানমন্ত্রী",
    "জাতীয় সংসদ", "bangladesh", "dhaka"
  ];

  let n = domains.some(d => s.includes(d)) ? 3 : 0;

  for (const t of terms) {
    if (s.includes(t)) n += 2;
  }

  return n;
}

async function rssSearch(url, source, max = 15) {
  const r = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 BangladeshAI/10.1",
      "Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml"
    },
    signal: AbortSignal.timeout(12000)
  });

  if (!r.ok) throw new Error(source + " HTTP " + r.status);

  const xml = await r.text();
  const out = [];

  for (const m of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const it = m[1];

    const x = {
      title: xmlValue(it, "title"),
      url: cleanNewsURL(xmlValue(it, "link")),
      snippet: xmlValue(it, "description").slice(0, 700),
      source,
      publishedAt:
        xmlValue(it, "pubDate") ||
        xmlValue(it, "published") ||
        xmlValue(it, "updated") ||
        null
    };

    if (relevant(x) && !out.some(y => y.url === x.url)) {
      out.push(x);
    }

    if (out.length >= max) break;
  }

  if (out.length < max) {
    for (const m of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
      const it = m[1];
      const lm = it.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i);

      const x = {
        title: xmlValue(it, "title"),
        url: cleanNewsURL(lm?.[1] || ""),
        snippet: xmlValue(it, "summary").slice(0, 700),
        source,
        publishedAt:
          xmlValue(it, "published") ||
          xmlValue(it, "updated") ||
          null
      };

      if (relevant(x) && !out.some(y => y.url === x.url)) {
        out.push(x);
      }

      if (out.length >= max) break;
    }
  }

  return out;
}

async function gdeltSearch(query) {
  const u = new URL("https://api.gdeltproject.org/api/v2/doc/doc");

  u.search = new URLSearchParams({
    query,
    mode: "artlist",
    maxrecords: "20",
    format: "json",
    timespan: "7d",
    sort: "datedesc"
  });

  const r = await fetch(u, {
    signal: AbortSignal.timeout(12000)
  });

  if (!r.ok) throw new Error("GDELT HTTP " + r.status);

  const d = await r.json();

  return (d.articles || []).map(x => ({
    title: x.title || "",
    url: cleanNewsURL(x.url),
    snippet: "",
    source: x.domain || "GDELT",
    publishedAt: x.seendate || null
  })).filter(relevant);
}

async function duckSearch(q) {
  const r = await fetch(
    "https://lite.duckduckgo.com/lite/?q=" + encodeURIComponent(q),
    {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(12000)
    }
  );

  if (!r.ok) throw new Error("DuckDuckGo HTTP " + r.status);

  const html = await r.text();
  const out = [];

  for (const row of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const m = row[1].match(
      /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i
    );

    if (!m) continue;

    const x = {
      title: decodeHTML(m[2]),
      url: cleanNewsURL(m[1]),
      snippet: "",
      source: "DuckDuckGo",
      publishedAt: null
    };

    if (relevant(x) && !out.some(y => y.url === x.url)) {
      out.push(x);
    }

    if (out.length >= 10) break;
  }

  return out;
}

function filterAndRankNews(items, query, category = "general") {
  const bd = category === "jobs" || isBangladeshNewsQuery(query);
  const latest = isLatestQuery(query);
  const today = isTodayQuery(query);
  const now = Date.now();
  const todayKey = bangladeshDateKey();

  const seen = [];
  const out = [];

  for (const item of items) {
    const x = { ...item };

    if (!relevant(x)) continue;

    const ts = newsTimestamp(x.publishedAt);

    if (
      latest &&
      (
        !Number.isFinite(ts) ||
        ts > now + 300000 ||
        now - ts > 86400000
      )
    ) continue;

    if (
      today &&
      (
        !Number.isFinite(ts) ||
        bangladeshDateKey(ts) !== todayKey
      )
    ) continue;

    if (bd && bangladeshScore(x) === 0) continue;

    if (seen.some(y => isDuplicate(y, x))) continue;

    x.timestamp = Number.isFinite(ts) ? ts : null;
    x.publishedBangla = x.timestamp
      ? banglaDate(x.timestamp)
      : "প্রকাশের সময় যাচাই করা যায়নি";

    seen.push(x);
    out.push(x);
  }

  out.sort((a, b) =>
    bd
      ? (bangladeshScore(b) - bangladeshScore(a)) ||
        ((b.timestamp || 0) - (a.timestamp || 0))
      : ((b.timestamp || 0) - (a.timestamp || 0))
  );

  return out;
}

async function searchWeb(query, category = "general") {
  const bd = category === "jobs" || isBangladeshNewsQuery(query);
  const latest = isLatestQuery(query);

  let q = String(query || "");

  if (category === "jobs") {
    q += " Bangladesh চাকরি নিয়োগ বিজ্ঞপ্তি";
  } else if (bd) {
    q += " Bangladesh";
  }

  if (latest) q += " when:1d";

  const jobs = [
    [
      "Google News বাংলা",
      () => rssSearch(
        "https://news.google.com/rss/search?" +
        new URLSearchParams({
          q,
          hl: "bn",
          gl: "BD",
          ceid: "BD:bn"
        }),
        "Google News বাংলা"
      )
    ],
    [
      "Google News English",
      () => rssSearch(
        "https://news.google.com/rss/search?" +
        new URLSearchParams({
          q,
          hl: "en-US",
          gl: "BD",
          ceid: "BD:en"
        }),
        "Google News English"
      )
    ],
    [
      "Bing News",
      () => rssSearch(
        "https://www.bing.com/news/search?format=rss&q=" +
        encodeURIComponent(q),
        "Bing News"
      )
    ],
    [
      "DuckDuckGo",
      () => duckSearch(q)
    ]
  ];

  if (bd && category !== "jobs") {
    jobs.unshift(
      ["Prothom Alo", () => rssSearch("https://www.prothomalo.com/feed/", "প্রথম আলো", 20)],
      ["The Daily Star", () => rssSearch("https://www.thedailystar.net/top-news/rss.xml", "The Daily Star", 20)],
      ["Jugantor", () => rssSearch("https://www.jugantor.com/feed/rss.xml", "যুগান্তর", 20)],
      ["Kaler Kantho", () => rssSearch("https://www.kalerkantho.com/rss.xml", "কালের কণ্ঠ", 20)],
      ["Ittefaq", () => rssSearch("https://www.ittefaq.com.bd/feed", "ইত্তেফাক", 20)],
      ["BDNews24", () => rssSearch("https://bangla.bdnews24.com/feed", "বিডিনিউজ২৪", 20)]
    );
  }

  const settled = await Promise.allSettled(jobs.map(x => x[1]()));
  const raw = [];
  const errors = [];

  settled.forEach((r, i) => {
    if (r.status === "fulfilled") {
      raw.push(...r.value);
    } else {
      errors.push(jobs[i][0] + ": " + String(r.reason?.message || r.reason));
    }
  });

  let results = filterAndRankNews(raw, query, category);

  if (results.length < 5) {
    try {
      const extra = await gdeltSearch(
        category === "jobs"
          ? "Bangladesh jobs recruitment"
          : bd
            ? "Bangladesh"
            : q
      );

      results = filterAndRankNews([...raw, ...extra], query, category);
    } catch (e) {
      errors.push("GDELT: " + String(e.message || e));
    }
  }

  return {
    results: results.slice(0, 15),
    errors,
    checkedProviders: jobs.length
  };
}

function formatNews(results, count = 5) {
  const selected = results.slice(0, count);

  if (!selected.length) {
    return "এই নির্দিষ্ট সময়ের মধ্যে যাচাইযোগ্য খবর পাওয়া যায়নি। কোনো খবর বা তারিখ বানিয়ে দেখানো হচ্ছে না।";
  }

  return "সার্চে পাওয়া যাচাইযোগ্য খবর:\n\n" +
    selected.map((x, i) =>
      `${i + 1}. ${x.title}\n` +
      `উৎস: ${x.source}\n` +
      `প্রকাশ: ${x.publishedBangla}\n` +
      `${x.snippet ? "সংক্ষেপ: " + x.snippet + "\n" : ""}` +
      `লিংক: ${x.url}`
    ).join("\n\n");
}

function b64Bytes(data) {
  const raw = String(data || "").replace(/^data:[^,]*,/, "");
  const bin = atob(raw);
  const bytes = new Uint8Array(bin.length);

  for (let i = 0; i < bin.length; i++) {
    bytes[i] = bin.charCodeAt(i);
  }

  return bytes;
}

function bytesToDataURL(bytes, mime = "image/png") {
  let bin = "";

  for (let i = 0; i < bytes.length; i += 0x8000) {
    bin += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }

  return "data:" + mime + ";base64," + btoa(bin);
}

function paidEnabled(env) {
  return String(env.PAID_FEATURES_ENABLED || "").toLowerCase() === "true";
}

async function readUsage(req, env, user) {
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const identity = user?.id || await hash(ip);
  const day = bangladeshDateKey();
  const key = identity + ":" + day;

  const row = await env.DB.prepare(
    "SELECT used FROM usage_daily WHERE usage_key=? AND day=?"
  ).bind(key, day).first();

  return {
    used: row?.used || 0,
    limit: FREE_DAILY_LIMIT,
    allowed: (row?.used || 0) < FREE_DAILY_LIMIT
  };
}

async function consumeUsage(req, env, user) {
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const identity = user?.id || await hash(ip);
  const day = bangladeshDateKey();
  const key = identity + ":" + day;

  const row = await env.DB.prepare(`
    INSERT INTO usage_daily(usage_key,used,day)
    VALUES(?,1,?)
    ON CONFLICT(usage_key)
    DO UPDATE SET used=used+1,day=excluded.day
    RETURNING used
  `).bind(key, day).first();

  const used = row?.used || 1;

  return {
    used,
    limit: FREE_DAILY_LIMIT,
    allowed: used <= FREE_DAILY_LIMIT
  };
}

async function requireAI(env) {
  if (!env.AI) {
    throw new Error("Workers AI binding পাওয়া যায়নি");
  }
}

async function handle(req, env) {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;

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
      version: "10.1",
      database: Boolean(env.DB),
      workersAI: Boolean(env.AI),
      paidFeaturesEnabled: paidEnabled(env),
      searchProviders: [
        "Google News Bangla",
        "Google News English",
        "Bing News",
        "DuckDuckGo",
        "GDELT",
        "Bangladesh RSS"
      ],
      features: [
        "AI Chat",
        "Live Web Research",
        "Bangladesh News Search",
        "D1 Login",
        "Google Login",
        "User-controlled Memory",
        "Chat History Context",
        "HSC Tutor",
        "Agriculture Assistant",
        "Job Search",
        "Coding Assistant",
        "AI Agent Planning",
        "PDF Text Analysis",
        "Image Generation",
        "Image Understanding"
      ]
    });
  }

  if (path === "/v1/research" && method === "POST") {
    try {
      const b = await req.json();
      const q = String(b.query || b.question || b.prompt || "").trim();
      const cat = b.category === "jobs" ? "jobs" : "general";

      if (!q) {
        return response({
          success: false,
          error: "সার্চ করার প্রশ্ন লিখুন"
        }, 400);
      }

      if (q.length > 500) {
        return response({
          success: false,
          error: "সার্চ প্রশ্ন ৫০০ অক্ষরের মধ্যে দিন"
        }, 400);
      }

      const s = await searchWeb(q, cat);
      const items = s.results || [];

      const cm = q.match(/([০-৯0-9]+)\s*(?:টি|টা)?\s*খবর/);
      const map = {
        "০": "0", "১": "1", "২": "2", "৩": "3", "৪": "4",
        "৫": "5", "৬": "6", "৭": "7", "৮": "8", "৯": "9"
      };

      const count = cm
        ? Math.min(10, Math.max(1, Number(
            cm[1].replace(/[০-৯]/g, d => map[d])
          )))
        : 5;

      let answer;

      if (!items.length) {
        answer = "দুঃখিত, সার্চ উৎস থেকে যাচাইযোগ্য ফলাফল পাওয়া যায়নি। কোনো খবর বা তারিখ বানিয়ে দেখানো হচ্ছে না।";
      } else if (
        cat === "jobs" ||
        isBangladeshNewsQuery(q) ||
        isLatestQuery(q)
      ) {
        answer = formatNews(items, count);
      } else {
        const snippets = items.slice(0, 10).map((x, i) =>
          `${i + 1}. ${x.title}\n` +
          `উৎস: ${x.source}\n` +
          `প্রকাশ: ${x.publishedBangla}\n` +
          `লিংক: ${x.url}\n` +
          `${x.snippet || ""}`
        ).join("\n\n");

        try {
          answer = await askAI(
            env,
            `প্রশ্ন: ${q}\n\nসার্চ ফলাফল:\n${snippets}`,
            "শুধু সার্চ ফলাফলের তথ্য ব্যবহার করবে; তথ্য, তারিখ বা উৎস বানাবে না।"
          );
        } catch {
          answer = formatNews(items, count);
        }
      }

      return response({
        success: true,
        answer,
        results: items,
        providerCount: [...new Set(items.map(x => x.source))].length,
        checkedProviders: s.checkedProviders,
        searchErrors: s.errors || [],
        bangladeshTime: new Date().toLocaleString("bn-BD", {
          timeZone: "Asia/Dhaka"
        })
      });

    } catch (e) {
      console.error("RESEARCH_ERROR", e);

      return response({
        success: false,
        answer: "Live Web Search এই মুহূর্তে কাজ করছে না। কিছুক্ষণ পরে আবার চেষ্টা করুন।",
        results: [],
        error: String(e.message || e)
      }, 502);
    }
  }

  if (!env.DB) {
    return response({ error: "D1 DB binding পাওয়া যায়নি" }, 500);
  }

  await ensureTables(env);

  if ([
    "/v1/auth/signup",
    "/v1/auth/login",
    "/api/auth/signup",
    "/api/auth/login"
  ].includes(path)) {
    if (method !== "POST") {
      return response({ error: "Method not allowed" }, 405);
    }

    if (!(await rateLimit(req, env))) {
      return response({
        error: "অনেকবার চেষ্টা করেছেন। ১৫ মিনিট পরে চেষ্টা করুন।"
      }, 429);
    }

    const b = await req.json();
    const email = String(b.email || "").trim().toLowerCase();
    const password = String(b.password || "");

    if (
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      return response({ error: "সঠিক Email দিন" }, 400);
    }

    if (password.length < 8 || password.length > 128) {
      return response({
        error: "Password ৮ থেকে ১২৮ অক্ষরের হতে হবে"
      }, 400);
    }

    const old = await env.DB.prepare(`
      SELECT id,email,name,password_hash
      FROM users WHERE email=?
    `).bind(email).first();

    if (path.endsWith("/signup")) {
      if (old) {
        return response({
          error: "এই Email দিয়ে account আছে"
        }, 409);
      }

      const salt = crypto.randomUUID();
      const digest = await passwordHash(password, salt);

      const user = {
        id: crypto.randomUUID(),
        email,
        name: String(b.name || email.split("@")[0]).slice(0, 100)
      };

      await env.DB.prepare(`
        INSERT INTO users(id,email,name,password_hash)
        VALUES(?,?,?,?)
      `).bind(
        user.id,
        email,
        user.name,
        salt + ":" + digest
      ).run();

      return createSession(env, user);
    }

    if (!old?.password_hash) {
      return response({
        error: "Email অথবা Password ভুল"
      }, 401);
    }

    const [salt, stored] = old.password_hash.split(":");

    if (
      !salt ||
      !stored ||
      !sameHash(await passwordHash(password, salt), stored)
    ) {
      return response({
        error: "Email অথবা Password ভুল"
      }, 401);
    }

    return createSession(env, old);
  }

  if (
    ["/api/auth/google", "/v1/auth/google"].includes(path) &&
    method === "POST"
  ) {
    const b = await req.json();

    if (!b.credential) {
      return response({ error: "Google credential missing" }, 400);
    }

    const vr = await fetch(
      "https://oauth2.googleapis.com/tokeninfo?id_token=" +
      encodeURIComponent(b.credential),
      { signal: AbortSignal.timeout(12000) }
    );

    if (!vr.ok) {
      return response({ error: "Invalid Google login" }, 401);
    }

    const g = await vr.json();

    if (
      g.aud !== GOOGLE_CLIENT_ID ||
      String(g.email_verified) !== "true" ||
      !g.sub ||
      !g.email
    ) {
      return response({
        error: "Google verification failed"
      }, 401);
    }

    const email = g.email.toLowerCase();

    const old = await env.DB.prepare(`
      SELECT id,email,name,password_hash
      FROM users WHERE email=?
    `).bind(email).first();

    let user;

    if (old) {
      user = {
        id: old.id,
        email,
        name: g.name || old.name || email
      };

      await env.DB.prepare(`
        UPDATE users SET name=? WHERE id=?
      `).bind(user.name, user.id).run();

    } else {
      user = {
        id: g.sub,
        email,
        name: g.name || email
      };

      await env.DB.prepare(`
        INSERT INTO users(id,email,name)
        VALUES(?,?,?)
      `).bind(user.id, email, user.name).run();
    }

    return createSession(env, user);
  }

  if (
    ["/api/auth/me", "/v1/auth/me"].includes(path) &&
    method === "GET"
  ) {
    const user = await getUser(req, env);

    return user
      ? response({ success: true, user })
      : response({ error: "Not logged in" }, 401);
  }

  if (
    ["/api/auth/logout", "/v1/auth/logout"].includes(path) &&
    method === "POST"
  ) {
    const token = getToken(req);

    if (token) {
      await env.DB.prepare(`
        DELETE FROM sessions WHERE token_hash=?
      `).bind(await hash(token)).run();
    }

    return response({
      success: true,
      message: "Logout হয়েছে"
    });
  }

  if (["/api/memory", "/v1/memory"].includes(path)) {
    const user = await getUser(req, env);

    if (!user) {
      return response({ error: "Login required" }, 401);
    }

    if (method === "GET") {
      const r = await env.DB.prepare(`
        SELECT memory_key,memory_value,updated_at
        FROM memories
        WHERE user_id=?
        ORDER BY updated_at DESC
      `).bind(user.id).all();

      return response({
        success: true,
        memories: r.results || []
      });
    }

    if (method === "POST") {
      const b = await req.json();
      const key = String(b.key || "").trim();
      const value = typeof b.value === "string"
        ? b.value.trim()
        : "";

      if (!key || !value) {
        return response({
          error: "key and value required"
        }, 400);
      }

      await env.DB.prepare(`
        INSERT INTO memories(user_id,memory_key,memory_value)
        VALUES(?,?,?)
        ON CONFLICT(user_id,memory_key)
        DO UPDATE SET
          memory_value=excluded.memory_value,
          updated_at=CURRENT_TIMESTAMP
      `).bind(
        user.id,
        key.slice(0, 200),
        value.slice(0, 5000)
      ).run();

      return response({
        success: true,
        message: "Memory saved"
      });
    }

    if (method === "DELETE") {
      const b = await req.json().catch(() => ({}));

      if (b.key) {
        await env.DB.prepare(`
          DELETE FROM memories
          WHERE user_id=? AND memory_key=?
        `).bind(user.id, String(b.key)).run();
      } else {
        await env.DB.prepare(`
          DELETE FROM memories WHERE user_id=?
        `).bind(user.id).run();
      }

      return response({
        success: true,
        message: "Memory deleted"
      });
    }

    return response({ error: "Method not allowed" }, 405);
  }

  if (method !== "POST") {
    return response({ error: "Endpoint not found", path }, 404);
  }

  const body = await req.json();

  if (path === "/v1/plan") {
    const user = await getUser(req, env);
    const u = await readUsage(req, env, user);

    return response({
      success: true,
      currency: "BDT",
      free: {
        dailyLimit: u.limit,
        used: u.used,
        remaining: Math.max(0, u.limit - u.used)
      },
      paid: {
        enabled: paidEnabled(env),
        requiresExplicitConfirmation: true,
        paymentGatewayConnected: false
      }
    });
  }

  if (["/api/chat", "/v1/chat"].includes(path)) {
    await requireAI(env);

    const user = await getUser(req, env);

    if (body.mode === "paid") {
      return response({
        error: "Paid AI এখনো এই Worker-এ চালু করা হয়নি।"
      }, 402);
    }

    const usage = await consumeUsage(req, env, user);

    if (!usage.allowed) {
      return response({
        error: "আজকের Free AI limit শেষ।",
        usage
      }, 429);
    }

    const prompt = String(body.message || body.prompt || "").trim();

    if (!prompt) {
      return response({ error: "Message is empty" }, 400);
    }

    let memory = "";

    if (user) {
      const saved = await env.DB.prepare(`
        SELECT memory_key,memory_value
        FROM memories
        WHERE user_id=?
        ORDER BY updated_at DESC
        LIMIT 30
      `).bind(user.id).all();

      memory = (saved.results || [])
        .map(x => x.memory_key + ": " + x.memory_value)
        .join("\n")
        .slice(0, 12000);
    }

    const history = Array.isArray(body.history)
      ? body.history.slice(-12).map(x =>
          (x.role === "assistant" ? "AI" : "User") +
          ": " + String(x.content || "").slice(0, 2500)
        ).join("\n")
      : "";

    const extra = memory
      ? "ব্যবহারকারীর নিজে সংরক্ষণ করা তথ্য:\n" + memory
      : "ব্যবহারকারীর কোনো সংরক্ষিত ব্যক্তিগত তথ্য নেই; পরিচয় অনুমান করবে না।";

    const answer = await askAI(
      env,
      (history ? "আগের কথোপকথন:\n" + history + "\n\n" : "") +
      "ব্যবহারকারীর প্রশ্ন:\n" + prompt,
      extra
    );

    return response({
      success: true,
      answer,
      reply: answer,
      message: answer,
      text: answer,
      content: answer,
      mode: "free",
      usage: {
        used: usage.used,
        limit: usage.limit,
        remaining: Math.max(0, usage.limit - usage.used)
      },
      user: user
        ? { name: user.name, email: user.email }
        : null
    });
  }

  if (path === "/v1/learn") {
    await requireAI(env);

    const q = String(body.question || body.prompt || "").trim();

    if (!q) {
      return response({ error: "প্রশ্ন লিখুন" }, 400);
    }

    const subject = body.subject === "agriculture"
      ? "বাংলাদেশের কৃষি, ফসল, মাটি, সার, সেচ ও রোগবালাই"
      : "বাংলাদেশের HSC পাঠ্যক্রম";

    const answer = await askAI(
      env,
      q,
      `তুমি ${subject} বিষয়ে একজন সহায়ক শিক্ষক। ধাপে ধাপে সহজ ভাষায় বুঝিয়ে দাও, উদাহরণ দাও, প্রয়োজনে অনুশীলনী ও উত্তর দাও। ভুল তথ্য নিশ্চিতভাবে বলবে না।`
    );

    return response({ success: true, answer });
  }

  if (path === "/v1/jobs") {
    const q = String(
      body.query ||
      body.question ||
      body.prompt ||
      "বাংলাদেশের সর্বশেষ চাকরির নিয়োগ বিজ্ঞপ্তি"
    ).trim();

    const s = await searchWeb(q, "jobs");

    return response({
      success: true,
      answer: s.results.length
        ? formatNews(s.results, 10)
        : "এখন যাচাইযোগ্য চাকরির বিজ্ঞপ্তি পাওয়া যায়নি।",
      results: s.results,
      searchErrors: s.errors
    });
  }

  if (path === "/v1/code/review") {
    await requireAI(env);

    const answer = await askAI(
      env,
      "কোড:\n" +
      String(body.code || "").slice(0, 20000) +
      "\nসমস্যা:\n" +
      String(body.prompt || "কোড পরীক্ষা করো"),
      "Bug, নিরাপত্তা সমস্যা ও সংশোধিত কোড ব্যাখ্যা করো। প্রয়োজন হলে সম্পূর্ণ সংশোধিত কোড দাও।"
    );

    return response({ success: true, answer });
  }

  if (path === "/v1/agents/run") {
    await requireAI(env);

    if (body.requireConfirmation !== true) {
      return response({ error: "Confirmation প্রয়োজন" }, 400);
    }

    const task = String(body.task || "").trim();

    if (!task) {
      return response({ error: "কাজের বিবরণ দিন" }, 400);
    }

    const answer = await askAI(
      env,
      "ব্যবহারকারীর কাজ:\n" +
      task +
      "\nআগের কথোপকথন:\n" +
      JSON.stringify(body.history || []).slice(0, 8000),
      "কাজটি সম্পন্ন করার ধাপে ধাপে পরিকল্পনা দাও। বাইরের কোনো কাজ execute করবে না। কাজ সম্পন্ন হয়েছে বলে দাবি করবে না। কোনো নাম, পরিবার, লক্ষ্য বা ব্যক্তিগত তথ্য অনুমান করবে না।"
    );

    return response({
      success: true,
      answer,
      actionsExecuted: false
    });
  }

  if (path === "/v1/documents") {
    await requireAI(env);

    const content = String(body.text || "");

    if (!content.trim()) {
      return response({
        error: "Document text পাওয়া যায়নি"
      }, 400);
    }

    if (content.length > MAX_DOC_CHARS) {
      return response({
        error: "সর্বোচ্চ ৩০,০০০ অক্ষর পাঠান। বড় PDF ভাগ করে পাঠাতে হবে।"
      }, 413);
    }

    const answer = await askAI(
      env,
      `ফাইল: ${String(body.filename || "document").slice(0, 200)}
প্রশ্ন:
${String(body.question || body.prompt || "ডকুমেন্ট বিশ্লেষণ করো")}
ডকুমেন্ট:
${content}`,
      "ডকুমেন্টে নেই এমন তথ্য বানিয়ে বলবে না। প্রয়োজন হলে পৃষ্ঠা/অংশের উল্লেখ চাইবে।"
    );

    return response({ success: true, answer });
  }

  if (path === "/v1/images/generate") {
    await requireAI(env);

    if (!body.prompt) {
      return response({
        error: "ছবি তৈরির prompt দিন"
      }, 400);
    }

    const r = await env.AI.run(IMAGE_MODEL, {
      prompt: String(body.prompt).slice(0, 2000)
    });

    const img = r?.image || r;
    let bytes = null;

    if (img instanceof Uint8Array) {
      bytes = img;
    } else if (img instanceof ArrayBuffer) {
      bytes = new Uint8Array(img);
    } else if (ArrayBuffer.isView(img)) {
      bytes = new Uint8Array(
        img.buffer,
        img.byteOffset,
        img.byteLength
      );
    }

    if (!bytes?.length) {
      return response({
        error: "Image response পাওয়া যায়নি"
      }, 502);
    }

    return response({
      success: true,
      imageUrl: bytesToDataURL(bytes),
      answer: "ছবি তৈরি হয়েছে",
      mode: "Workers AI"
    });
  }

  if (path === "/v1/images/understand") {
    await requireAI(env);

    if (!body.image) {
      return response({ error: "ছবি পাওয়া যায়নি" }, 400);
    }

    const bytes = b64Bytes(body.image);

    if (bytes.length > 8 * 1024 * 1024) {
      return response({
        error: "ছবির সাইজ ৮ MB-এর মধ্যে রাখুন"
      }, 413);
    }

    const r = await env.AI.run(VISION_MODEL, {
      messages: [{
        role: "user",
        content: [
          {
            type: "text",
            text: String(body.prompt || "ছবিটি বর্ণনা করো").slice(0, 3000)
          },
          {
            type: "image",
            image: [...bytes]
          }
        ]
      }],
      max_tokens: 900
    });

    const answer = textOf(r);

    if (!answer) {
      throw new Error("ছবির AI থেকে উত্তর পাওয়া যায়নি");
    }

    return response({ success: true, answer });
  }

  if (path === "/v1/images/edit") {
    return response({
      success: false,
      error: "ছবি এডিট এখনো চালু হয়নি; এই Worker-এ যাচাইকৃত Image Editing provider যুক্ত নেই। ছবি তৈরি ও বিশ্লেষণ চালু আছে।"
    }, 501);
  }

  if ([
    "/v1/media/generate",
    "/v1/media/edit",
    "/v1/media/extend"
  ].includes(path)) {
    return response({
      success: false,
      error: "ভিডিও তৈরি, এডিট ও Extend এখনো চালু হয়নি; যাচাইকৃত Video AI provider যুক্ত করা হয়নি।"
    }, 501);
  }

  if (path === "/v1/media/summarize") {
    await requireAI(env);

    const content = String(body.transcript || body.text || "");

    if (!content.trim()) {
      return response({
        success: false,
        error: "Raw video analysis চালু হয়নি। ভিডিওর transcript বা text পাঠান।"
      }, 501);
    }

    const answer = await askAI(
      env,
      "ভিডিওর transcript:\n" +
      content.slice(0, 25000) +
      "\nপ্রশ্ন:\n" +
      String(body.prompt || "ভিডিওটি সংক্ষেপ করো"),
      "শুধু transcript-এর তথ্য ব্যবহার করবে।"
    );

    return response({ success: true, answer });
  }

  if (path === "/v1/voice/transcribe") {
    if (body.text) {
      return response({
        success: true,
        text: String(body.text),
        answer: String(body.text)
      });
    }

    return response({
      success: false,
      error: "Backend audio transcription যুক্ত হয়নি। Browser-এর microphone speech recognition ব্যবহার করুন।"
    }, 501);
  }

  return response({
    error: "Endpoint not found",
    path
  }, 404);
}

export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch (e) {
      console.error(
        "WORKER_ERROR",
        e?.name,
        e?.message,
        e?.stack
      );

      return response({
        success: false,
        error: "Server error",
        detail: String(e?.message || e),
        name: String(e?.name || "Error")
      }, 500);
    }
  }
};
