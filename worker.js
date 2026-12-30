// Bangladesh AI — Complete Cloudflare Worker v9.0
// Required Bindings:
// AI = Cloudflare Workers AI
// DB = Cloudflare D1 Database
//
// Supported:
// Chat, Login, Google Login, D1 Memory, Live Search,
// HSC Tutor, Agriculture Assistant, Coding, AI Agent Plan,
// PDF text analysis, Image Generation, Image Understanding.
//
// Note:
// Raw video analysis, real audio transcription and image editing
// are not enabled in this version. No unverified paid model is called.

const GOOGLE_CLIENT_ID = "980156306366-eu19st1m3o8950jjmtt8mgu2eal0uv5i.apps.googleusercontent.com";

const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const VISION_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";

const ORIGIN = "https://bangladeshai2026.github.io";
const FREE_DAILY_LIMIT = 50;
const MAX_DOC_CHARS = 30000;

/* =====================================================
   BASIC HELPERS
===================================================== */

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

function getToken(req) {
  const value = req.headers.get("Authorization") || "";
  return value.startsWith("Bearer ") ? value.slice(7) : null;
}

async function hash(value) {
  const result = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(String(value))
  );

  return [...new Uint8Array(result)]
    .map(x => x.toString(16).padStart(2, "0"))
    .join("");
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
    .map(x => x.toString(16).padStart(2, "0"))
    .join("");
}

function sameHash(a, b) {
  if (!a || !b || a.length !== b.length) return false;

  let diff = 0;

  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return diff === 0;
}

/* =====================================================
   D1 DATABASE TABLES
===================================================== */

async function ensureTables(env) {
  if (!env.DB) {
    throw new Error("D1 DB binding পাওয়া যায়নি");
  }

  await env.DB.batch([
    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        email TEXT UNIQUE NOT NULL,
        name TEXT,
        password_hash TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),

    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS sessions (
        token_hash TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),

    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS memories (
        user_id TEXT NOT NULL,
        memory_key TEXT NOT NULL,
        memory_value TEXT NOT NULL,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(user_id, memory_key)
      )
    `),

    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS auth_limits (
        key TEXT PRIMARY KEY,
        attempts INTEGER NOT NULL,
        started INTEGER NOT NULL
      )
    `),

    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS usage_daily (
        usage_key TEXT PRIMARY KEY,
        used INTEGER NOT NULL,
        day TEXT NOT NULL
      )
    `)
  ]);
}

/* =====================================================
   BANGLADESH DATE
===================================================== */

function bangladeshDateKey(value = new Date()) {
  const date = value instanceof Date ? value : new Date(value);

  if (!Number.isFinite(date.getTime())) return "";

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(date);

  const get = key => parts.find(x => x.type === key)?.value;

  return `${get("year")}-${get("month")}-${get("day")}`;
}

function banglaDate(value) {
  if (!value) return "প্রকাশের সময় পাওয়া যায়নি";

  const date = new Date(value);

  if (!Number.isFinite(date.getTime())) {
    return "প্রকাশের সময় পাওয়া যায়নি";
  }

  return new Intl.DateTimeFormat("bn-BD", {
    timeZone: "Asia/Dhaka",
    day: "numeric",
    month: "long",
    year: "numeric",
    hour: "numeric",
    minute: "2-digit",
    hour12: true
  }).format(date) + " (বাংলাদেশ সময়)";
}

/* =====================================================
   RATE LIMIT
===================================================== */

async function rateLimit(req, env) {
  await ensureTables(env);

  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const key = await hash(ip);
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;

  const result = await env.DB.prepare(`
    INSERT INTO auth_limits(key, attempts, started)
    VALUES(?, 1, ?)
    ON CONFLICT(key) DO UPDATE SET
      attempts = CASE
        WHEN started < ? THEN 1
        ELSE attempts + 1
      END,
      started = CASE
        WHEN started < ? THEN ?
        ELSE started
      END
    RETURNING attempts
  `).bind(
    key,
    now,
    now - windowMs,
    now - windowMs,
    now
  ).first();

  return (result?.attempts || 0) <= 10;
}

/* =====================================================
   AUTHENTICATION
===================================================== */

async function createSession(env, user) {
  const token = crypto.randomUUID() + crypto.randomUUID();

  await env.DB.prepare(`
    INSERT INTO sessions(token_hash, user_id, expires_at)
    VALUES(?, ?, datetime('now', '+30 days'))
  `).bind(
    await hash(token),
    user.id
  ).run();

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

  const session = await env.DB.prepare(`
    SELECT user_id
    FROM sessions
    WHERE token_hash = ?
      AND expires_at > datetime('now')
  `).bind(await hash(token)).first();

  if (!session) return null;

  return env.DB.prepare(`
    SELECT id, email, name
    FROM users
    WHERE id = ?
  `).bind(session.user_id).first();
}

/* =====================================================
   AI RESPONSE HELPERS
===================================================== */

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

  for (const value of candidates) {
    if (typeof value === "string" && value.trim()) {
      return value.trim();
    }

    if (Array.isArray(value)) {
      const text = value.map(item =>
        typeof item === "string"
          ? item
          : item?.text || item?.content || ""
      ).join("").trim();

      if (text) return text;
    }
  }

  return "";
}

async function askAI(env, prompt, extra = "") {
  if (!env.AI) {
    throw new Error("Workers AI binding পাওয়া যায়নি");
  }

  const systemPrompt = `
তুমি Bangladesh AI। তুমি বাংলাদেশের মানুষের জন্য একটি সহায়ক AI।

নিয়ম:
১. সহজ, পরিষ্কার ও স্বাভাবিক বাংলায় উত্তর দেবে।
২. ব্যবহারকারী ইংরেজি চাইলে ইংরেজিতে উত্তর দেবে।
৩. নিজেকে ChatGPT বলে পরিচয় দেবে না।
৪. ব্যক্তিগত তথ্য কখনো অনুমান করবে না।
৫. ব্যবহারকারীর নাম, পরিবার, বয়স, ঠিকানা, পেশা,
   লক্ষ্য বা সম্পর্ক নিজে থেকে তৈরি করবে না।
৬. কোনো ব্যক্তিগত তথ্য বর্তমান কথোপকথন বা
   স্পষ্টভাবে দেওয়া সংরক্ষিত স্মৃতিতে না থাকলে
   বলবে: "আপনার সম্পর্কে নির্ভরযোগ্যভাবে সংরক্ষিত
   ব্যক্তিগত তথ্য আমার কাছে নেই।"
৭. কোনো স্মৃতি না থাকলে মিথ্যা স্মৃতি তৈরি করবে না।
৮. প্রতিষ্ঠাতা সম্পর্কে সরাসরি জিজ্ঞেস করলে বলবে:
   Ekrami Ahmed (Antor)।
৯. নিজে থেকে প্রতিষ্ঠাতার নাম বলবে না।
১০. তথ্য জানা না থাকলে পরিষ্কারভাবে জানাবে।

${extra}
`;

  const result = await env.AI.run(MODEL, {
    messages: [
      {
        role: "system",
        content: systemPrompt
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
    throw new Error("AI থেকে খালি উত্তর এসেছে");
  }

  return answer;
}

/* =====================================================
   LIVE WEB SEARCH
===================================================== */

function decodeHTML(value) {
  return String(value || "")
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
  const safeTag = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

  const match = item.match(
    new RegExp(
      "<(?:[a-z0-9_-]+:)?" + safeTag +
      "(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-z0-9_-]+:)?" +
      safeTag + "\\s*>",
      "i"
    )
  );

  return decodeHTML(match?.[1] || "");
}

function cleanNewsURL(value) {
  if (!value) return "";

  try {
    let url = new URL(value, "https://news.google.com");

    const target =
      url.searchParams.get("uddg") ||
      url.searchParams.get("url");

    if (target) {
      try {
        url = new URL(target);
      } catch {}
    }

    if (!["http:", "https:"].includes(url.protocol)) return "";

    return url.href;
  } catch {
    return "";
  }
}

function relevant(item) {
  return Boolean(
    item.title &&
    item.title.length >= 5 &&
    item.url &&
    /^https?:\/\//i.test(item.url)
  );
}

function isBangladeshNewsQuery(query) {
  const q = String(query || "").toLowerCase();

  return [
    "বাংলাদেশ",
    "দেশের খবর",
    "আজকের খবর",
    "সর্বশেষ খবর",
    "জাতীয় খবর",
    "রাজনীতি",
    "ঢাকা",
    "bangladesh",
    "latest news",
    "today news",
    "আজকের সর্বশেষ"
  ].some(word => q.includes(word));
}

function isLatestQuery(query) {
  const q = String(query || "").toLowerCase();

  return [
    "আজ",
    "সর্বশেষ",
    "সাম্প্রতিক",
    "গত ২৪",
    "today",
    "latest",
    "breaking",
    "recent",
    "২৪ ঘণ্টা"
  ].some(word => q.includes(word));
}

function isTodayQuery(query) {
  const q = String(query || "").toLowerCase();

  return ["আজ", "today", "আজকের"]
    .some(word => q.includes(word));
}

function newsTimestamp(value) {
  if (!value) return NaN;

  const direct = Date.parse(value);

  if (Number.isFinite(direct)) return direct;

  const match = String(value).match(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/
  );

  if (match) {
    return Date.UTC(
      Number(match[1]),
      Number(match[2]) - 1,
      Number(match[3]),
      Number(match[4]),
      Number(match[5]),
      Number(match[6])
    );
  }

  return NaN;
}

function normalizeTitle(title) {
  return String(title || "")
    .toLowerCase()
    .replace(/\s+-\s+[^-]{2,60}$/, "")
    .replace(/[^\p{L}\p{N}\s]/gu, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function isDuplicate(a, b) {
  if (a.url === b.url) return true;

  const x = normalizeTitle(a.title);
  const y = normalizeTitle(b.title);

  if (!x || !y) return false;
  if (x === y) return true;

  return x.length > 20 &&
    y.length > 20 &&
    (x.includes(y) || y.includes(x));
}

function bangladeshScore(item) {
  const text = (
    item.title + " " +
    item.snippet + " " +
    item.url
  ).toLowerCase();

  const domains = [
    "prothomalo.com",
    "jugantor.com",
    "kalerkantho.com",
    "ittefaq.com.bd",
    "bd-pratidin.com",
    "thedailystar.net",
    "bdnews24.com",
    "banglatribune.com",
    "somoynews.tv",
    "tbsnews.net",
    "dhakatribune.com",
    "risingbd.com"
  ];

  const terms = [
    "বাংলাদেশ",
    "ঢাকা",
    "চট্টগ্রাম",
    "বরিশাল",
    "খুলনা",
    "রাজশাহী",
    "সিলেট",
    "রংপুর",
    "ময়মনসিংহ",
    "নারায়ণগঞ্জ",
    "গাজীপুর",
    "প্রধানমন্ত্রী",
    "জাতীয় সংসদ",
    "bangladesh",
    "dhaka"
  ];

  let score = domains.some(x => text.includes(x)) ? 3 : 0;

  for (const term of terms) {
    if (text.includes(term)) score += 2;
  }

  return score;
}

/* =====================================================
   RSS AND ATOM PARSER
===================================================== */

async function rssSearch(url, source, max = 15) {
  const result = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0 BangladeshAI/9.0",
      "Accept": "application/rss+xml, application/atom+xml, application/xml, text/xml"
    },
    signal: AbortSignal.timeout(12000)
  });

  if (!result.ok) {
    throw new Error(source + " HTTP " + result.status);
  }

  const xml = await result.text();
  const out = [];

  // Standard RSS items
  const rssItems = [
    ...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)
  ];

  for (const match of rssItems) {
    const item = match[1];

    const news = {
      title: xmlValue(item, "title"),
      url: cleanNewsURL(xmlValue(item, "link")),
      snippet: xmlValue(item, "description").slice(0, 700),
      source,
      publishedAt:
        xmlValue(item, "pubDate") ||
        xmlValue(item, "published") ||
        xmlValue(item, "updated") ||
        null
    };

    if (relevant(news) && !out.some(x => x.url === news.url)) {
      out.push(news);
    }

    if (out.length >= max) break;
  }

  // Atom entries
  if (out.length < max) {
    const atomEntries = [
      ...xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)
    ];

    for (const match of atomEntries) {
      const item = match[1];

      const linkMatch = item.match(
        /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i
      );

      const news = {
        title: xmlValue(item, "title"),
        url: cleanNewsURL(linkMatch?.[1] || ""),
        snippet: xmlValue(item, "summary").slice(0, 700),
        source,
        publishedAt:
          xmlValue(item, "published") ||
          xmlValue(item, "updated") ||
          null
      };

      if (relevant(news) && !out.some(x => x.url === news.url)) {
        out.push(news);
      }

      if (out.length >= max) break;
    }
  }

  return out;
}

/* =====================================================
   OTHER SEARCH PROVIDERS
===================================================== */

async function gdeltSearch(query) {
  const url = new URL("https://api.gdeltproject.org/api/v2/doc/doc");

  url.search = new URLSearchParams({
    query,
    mode: "artlist",
    maxrecords: "20",
    format: "json",
    timespan: "7d",
    sort: "datedesc"
  });

  const result = await fetch(url, {
    signal: AbortSignal.timeout(12000)
  });

  if (!result.ok) {
    throw new Error("GDELT HTTP " + result.status);
  }

  const data = await result.json();

  return (data.articles || []).map(item => ({
    title: item.title || "",
    url: cleanNewsURL(item.url),
    snippet: "",
    source: item.domain || "GDELT",
    publishedAt: item.seendate || null
  })).filter(relevant);
}

async function duckSearch(query) {
  const result = await fetch(
    "https://lite.duckduckgo.com/lite/?q=" +
      encodeURIComponent(query),
    {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(12000)
    }
  );

  if (!result.ok) {
    throw new Error("DuckDuckGo HTTP " + result.status);
  }

  const html = await result.text();
  const out = [];

  for (const row of html.matchAll(
    /<tr[^>]*>([\s\S]*?)<\/tr>/gi
  )) {
    const match = row[1].match(
      /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i
    );

    if (!match) continue;

    const news = {
      title: decodeHTML(match[2]),
      url: cleanNewsURL(match[1]),
      snippet: "",
      source: "DuckDuckGo",
      publishedAt: null
    };

    if (relevant(news) && !out.some(x => x.url === news.url)) {
      out.push(news);
    }

    if (out.length >= 10) break;
  }

  return out;
}

/* =====================================================
   FILTER AND RANK SEARCH RESULTS
===================================================== */

function filterAndRankNews(results, query, category = "general") {
  const bd =
    category === "jobs" ||
    isBangladeshNewsQuery(query);

  const latest = isLatestQuery(query);
  const today = isTodayQuery(query);

  const now = Date.now();
  const todayKey = bangladeshDateKey();

  const seen = [];
  const filtered = [];

  for (const item of results) {
    const news = { ...item };

    if (!relevant(news)) continue;

    const timestamp = newsTimestamp(news.publishedAt);

    // Strict latest filter: unknown dates are not presented as latest.
    if (latest) {
      if (!Number.isFinite(timestamp)) continue;
      if (timestamp > now + 300000) continue;
      if (now - timestamp > 86400000) continue;
    }

    // Strict today filter: only Bangladesh calendar date.
    if (today) {
      if (!Number.isFinite(timestamp)) continue;
      if (bangladeshDateKey(timestamp) !== todayKey) continue;
    }

    if (bd && bangladeshScore(news) === 0) continue;

    if (seen.some(old => isDuplicate(old, news))) continue;

    news.timestamp = Number.isFinite(timestamp)
      ? timestamp
      : null;

    news.publishedBangla = news.timestamp
      ? banglaDate(news.timestamp)
      : "প্রকাশের সময় যাচাই করা যায়নি";

    seen.push(news);
    filtered.push(news);
  }

  filtered.sort((a, b) => {
    if (bd) {
      const scoreDiff =
        bangladeshScore(b) - bangladeshScore(a);

      if (scoreDiff !== 0) return scoreDiff;
    }

    return (b.timestamp || 0) - (a.timestamp || 0);
  });

  return filtered;
}

/* =====================================================
   SEARCH ORCHESTRATOR
===================================================== */

async function searchWeb(query, category = "general") {
  const bd =
    category === "jobs" ||
    isBangladeshNewsQuery(query);

  const latest = isLatestQuery(query);

  let searchTerms = String(query || "");

  if (category === "jobs") {
    searchTerms += " Bangladesh চাকরি নিয়োগ বিজ্ঞপ্তি";
  } else if (bd) {
    searchTerms += " Bangladesh";
  }

  if (latest) searchTerms += " when:1d";

  const jobs = [
    [
      "Google News বাংলা",
      () => rssSearch(
        "https://news.google.com/rss/search?" +
        new URLSearchParams({
          q: searchTerms,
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
          q: searchTerms,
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
        encodeURIComponent(searchTerms),
        "Bing News"
      )
    ],
    [
      "DuckDuckGo",
      () => duckSearch(searchTerms)
    ]
  ];

  if (bd && category !== "jobs") {
    jobs.unshift(
      [
        "Prothom Alo",
        () => rssSearch(
          "https://www.prothomalo.com/feed/",
          "প্রথম আলো",
          20
        )
      ],
      [
        "The Daily Star",
        () => rssSearch(
          "https://www.thedailystar.net/top-news/rss.xml",
          "The Daily Star",
          20
        )
      ],
      [
        "Jugantor",
        () => rssSearch(
          "https://www.jugantor.com/feed/rss.xml",
          "যুগান্তর",
          20
        )
      ],
      [
        "Kaler Kantho",
        () => rssSearch(
          "https://www.kalerkantho.com/rss.xml",
          "কালের কণ্ঠ",
          20
        )
      ],
      [
        "Ittefaq",
        () => rssSearch(
          "https://www.ittefaq.com.bd/feed",
          "ইত্তেফাক",
          20
        )
      ],
      [
        "BDNews24",
        () => rssSearch(
          "https://bangla.bdnews24.com/feed",
          "বিডিনিউজ২৪",
          20
        )
      ]
    );
  }

  const settled = await Promise.allSettled(
    jobs.map(item => item[1]())
  );

  const raw = [];
  const errors = [];

  settled.forEach((result, index) => {
    if (result.status === "fulfilled") {
      raw.push(...result.value);
    } else {
      errors.push(
        jobs[index][0] + ": " +
        String(result.reason?.message || result.reason)
      );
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
            : searchTerms
      );

      results = filterAndRankNews(
        [...raw, ...extra],
        query,
        category
      );
    } catch (error) {
      errors.push(
        "GDELT: " + String(error.message || error)
      );
    }
  }

  return {
    results: results.slice(0, 15),
    errors,
    checkedProviders: jobs.length
  };
}

/* =====================================================
   NEWS FORMAT
===================================================== */

function formatNews(results, count = 5) {
  const selected = results.slice(0, count);

  if (!selected.length) {
    return "এই নির্দিষ্ট সময়ের মধ্যে যাচাইযোগ্য খবর পাওয়া যায়নি। " +
      "সার্চ উৎসে নতুন ফলাফল না থাকায় কোনো খবর বানিয়ে দেখানো হচ্ছে না।";
  }

  return "সার্চে পাওয়া যাচাইযোগ্য খবর:\n\n" +
    selected.map((item, index) =>
      `${index + 1}. ${item.title}\n` +
      `উৎস: ${item.source}\n` +
      `প্রকাশ: ${item.publishedBangla}\n` +
      (item.snippet ? `সংক্ষেপ: ${item.snippet}\n` : "") +
      `লিংক: ${item.url}`
    ).join("\n\n");
}

/* =====================================================
   IMAGE HELPERS
===================================================== */

function b64Bytes(data) {
  const raw = String(data || "").replace(/^data:[^,]*,/, "");
  const binary = atob(raw);
  const bytes = new Uint8Array(binary.length);

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes;
}

function bytesToDataURL(bytes, mime = "image/png") {
  let binary = "";

  for (let i = 0; i < bytes.length; i += 0x8000) {
    binary += String.fromCharCode(
      ...bytes.subarray(i, i + 0x8000)
    );
  }

  return "data:" + mime + ";base64," + btoa(binary);
}

/* =====================================================
   USAGE LIMIT
===================================================== */

function paidEnabled(env) {
  return String(env.PAID_FEATURES_ENABLED || "")
    .toLowerCase() === "true";
}

async function checkFreeUsage(req, env, user) {
  await ensureTables(env);

  const ip =
    req.headers.get("CF-Connecting-IP") || "unknown";

  const identity = user?.id || await hash(ip);
  const day = bangladeshDateKey();
  const key = identity + ":" + day;

  const result = await env.DB.prepare(`
    INSERT INTO usage_daily(usage_key, used, day)
    VALUES(?, 1, ?)
    ON CONFLICT(usage_key) DO UPDATE SET
      used = used + 1,
      day = excluded.day
    RETURNING used
  `).bind(key, day).first();

  const used = result?.used || 1;

  return {
    used,
    limit: FREE_DAILY_LIMIT,
    allowed: used <= FREE_DAILY_LIMIT
  };
}

/* =====================================================
   MAIN REQUEST HANDLER
===================================================== */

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

  /* ---------------- HEALTH CHECK ---------------- */

  if (path === "/" && method === "GET") {
    return response({
      status: "online",
      app: "Bangladesh AI",
      version: "9.0",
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
        "HSC Tutor",
        "Agriculture Assistant",
        "Coding Assistant",
        "AI Agent Planning",
        "PDF Text Analysis",
        "Image Generation",
        "Image Understanding"
      ]
    });
  }

  /* ---------------- LIVE RESEARCH ---------------- */

  if (path === "/v1/research" && method === "POST") {
    try {
      const body = await req.json();

      const query = String(
        body.query ||
        body.question ||
        body.prompt ||
        ""
      ).trim();

      const category =
        body.category === "jobs" ? "jobs" : "general";

      if (!query) {
        return response({
          success: false,
          error: "সার্চ করার প্রশ্ন লিখুন"
        }, 400);
      }

      if (query.length > 500) {
        return response({
          success: false,
          error: "সার্চ প্রশ্ন ৫০০ অক্ষরের মধ্যে দিন"
        }, 400);
      }

      const search = await searchWeb(query, category);
      const results = search.results || [];

      const countMatch = query.match(
        /([০-৯0-9]+)\s*(?:টি|টা)?\s*খবর/
      );

      const digits = {
        "০": "0", "১": "1", "২": "2",
        "৩": "3", "৪": "4", "৫": "5",
        "৬": "6", "৭": "7", "৮": "8",
        "৯": "9"
      };

      const count = countMatch
        ? Math.min(
            10,
            Math.max(
              1,
              Number(
                countMatch[1].replace(
                  /[০-৯]/g,
                  digit => digits[digit]
                )
              )
            )
          )
        : 5;

      let answer;

      if (!results.length) {
        answer =
          "দুঃখিত, এই মুহূর্তে সার্চ উৎসগুলো থেকে " +
          "যাচাইযোগ্য ফলাফল পাওয়া যায়নি। " +
          "তাই কোনো খবর বা তারিখ বানিয়ে দেখানো হচ্ছে না।";
      } else if (
        category === "jobs" ||
        isBangladeshNewsQuery(query) ||
        isLatestQuery(query)
      ) {
        answer = formatNews(results, count);
      } else {
        const sources = results.slice(0, 10).map(
          (item, index) =>
            `${index + 1}. ${item.title}\n` +
            `উৎস: ${item.source}\n` +
            `প্রকাশ: ${item.publishedBangla}\n` +
            `লিংক: ${item.url}\n` +
            `${item.snippet || ""}`
        ).join("\n\n");

        try {
          answer = await askAI(
            env,
            `ব্যবহারকারীর প্রশ্ন: ${query}\n\n` +
            `সার্চ ফলাফল:\n${sources}`,
            "শুধু সার্চ ফলাফলের তথ্য ব্যবহার করবে। " +
            "কোনো তথ্য, তারিখ বা উৎস বানাবে না।"
          );
        } catch (error) {
          console.error(
            "SEARCH_AI_FALLBACK:",
            error.message
          );

          answer = formatNews(results, count);
        }
      }

      return response({
        success: true,
        answer,
        results,
        providerCount: [
          ...new Set(results.map(x => x.source))
        ].length,
        checkedProviders: search.checkedProviders,
        searchErrors: search.errors || [],
        bangladeshTime: new Date().toLocaleString(
          "bn-BD",
          { timeZone: "Asia/Dhaka" }
        )
      });

    } catch (error) {
      console.error("RESEARCH_ERROR:", error.message);

      return response({
        success: true,
        answer:
          "Live Web Search এই মুহূর্তে কাজ করছে না। " +
          "কিছুক্ষণ পরে আবার চেষ্টা করুন।",
        results: [],
        error: String(error.message || error)
      });
    }
  }

  /* ---------------- DATABASE REQUIRED ---------------- */

  if (!env.DB) {
    return response({
      error: "D1 DB binding পাওয়া যায়নি"
    }, 500);
  }

  // Ensure every required table exists before auth/memory routes.
  await ensureTables(env);

  /* ===================================================
     EMAIL SIGNUP / LOGIN
  =================================================== */

  if ([
    "/v1/auth/signup",
    "/v1/auth/login",
    "/api/auth/signup",
    "/api/auth/login"
  ].includes(path)) {
    if (method !== "POST") {
      return response({
        error: "Method not allowed"
      }, 405);
    }

    if (!(await rateLimit(req, env))) {
      return response({
        error:
          "অনেকবার চেষ্টা করেছেন। ১৫ মিনিট পরে চেষ্টা করুন।"
      }, 429);
    }

    const body = await req.json();

    const email = String(body.email || "")
      .trim()
      .toLowerCase();

    const password = String(body.password || "");

    if (
      email.length > 254 ||
      !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)
    ) {
      return response({
        error: "সঠিক Email দিন"
      }, 400);
    }

    if (password.length < 12 || password.length > 128) {
      return response({
        error:
          "Password 12 থেকে 128 অক্ষরের হতে হবে"
      }, 400);
    }

    const old = await env.DB.prepare(`
      SELECT id, email, name, password_hash
      FROM users
      WHERE email = ?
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
        name: email.split("@")[0]
      };

      await env.DB.prepare(`
        INSERT INTO users(id, email, name, password_hash)
        VALUES(?, ?, ?, ?)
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

    if (!salt || !stored) {
      return response({
        error: "Account password data সঠিক নয়"
      }, 401);
    }

    const check = await passwordHash(password, salt);

    if (!sameHash(check, stored)) {
      return response({
        error: "Email অথবা Password ভুল"
      }, 401);
    }

    return createSession(env, old);
  }

  /* ===================================================
     GOOGLE LOGIN
  =================================================== */

  if (
    ["/api/auth/google", "/v1/auth/google"].includes(path) &&
    method === "POST"
  ) {
    const body = await req.json();

    if (!body.credential) {
      return response({
        error: "Google credential missing"
      }, 400);
    }

    const verify = await fetch(
      "https://oauth2.googleapis.com/tokeninfo?id_token=" +
      encodeURIComponent(body.credential),
      { signal: AbortSignal.timeout(12000) }
    );

    if (!verify.ok) {
      return response({
        error: "Invalid Google login"
      }, 401);
    }

    const google = await verify.json();

    if (
      google.aud !== GOOGLE_CLIENT_ID ||
      String(google.email_verified) !== "true" ||
      !google.sub ||
      !google.email
    ) {
      return response({
        error: "Google verification failed"
      }, 401);
    }

    const email = google.email.toLowerCase();

    const old = await env.DB.prepare(`
      SELECT id, email, name
      FROM users
      WHERE email = ?
    `).bind(email).first();

    if (old && old.id !== google.sub) {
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
      INSERT INTO users(id, email, name)
      VALUES(?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        email = excluded.email,
        name = excluded.name
    `).bind(
      user.id,
      user.email,
      user.name
    ).run();

    return createSession(env, user);
  }

  /* ===================================================
     AUTH ME
  =================================================== */

  if (
    ["/api/auth/me", "/v1/auth/me"].includes(path) &&
    method === "GET"
  ) {
    const user = await getUser(req, env);

    if (!user) {
      return response({
        error: "Not logged in"
      }, 401);
    }

    return response({
      success: true,
      user
    });
  }

  /* ===================================================
     LOGOUT
  =================================================== */

  if (
    ["/api/auth/logout", "/v1/auth/logout"].includes(path) &&
    method === "POST"
  ) {
    const token = getToken(req);

    if (token) {
      await env.DB.prepare(`
        DELETE FROM sessions
        WHERE token_hash = ?
      `).bind(await hash(token)).run();
    }

    return response({
      success: true,
      message: "Logout হয়েছে"
    });
  }

  /* ===================================================
     USER-CONTROLLED MEMORY
  =================================================== */

  if (["/api/memory", "/v1/memory"].includes(path)) {
    const user = await getUser(req, env);

    if (!user) {
      return response({
        error: "Login required"
      }, 401);
    }

    if (method === "GET") {
      const result = await env.DB.prepare(`
        SELECT memory_key, memory_value, updated_at
        FROM memories
        WHERE user_id = ?
        ORDER BY updated_at DESC
      `).bind(user.id).all();

      return response({
        success: true,
        memories: result.results || []
      });
    }

    if (method === "POST") {
      const body = await req.json();

      if (
        !body.key ||
        typeof body.value !== "string"
      ) {
        return response({
          error: "key and value required"
        }, 400);
      }

      const key = String(body.key).trim();
      const value = body.value.trim();

      if (!key || !value) {
        return response({
          error: "Memory key/value খালি রাখা যাবে না"
        }, 400);
      }

      await env.DB.prepare(`
        INSERT INTO memories(
          user_id,
          memory_key,
          memory_value
        )
        VALUES(?, ?, ?)
        ON CONFLICT(user_id, memory_key)
        DO UPDATE SET
          memory_value = excluded.memory_value,
          updated_at = CURRENT_TIMESTAMP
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
      const body = await req.json();

      if (body.key) {
        await env.DB.prepare(`
          DELETE FROM memories
          WHERE user_id = ?
            AND memory_key = ?
        `).bind(
          user.id,
          String(body.key)
        ).run();
      } else {
        await env.DB.prepare(`
          DELETE FROM memories
          WHERE user_id = ?
        `).bind(user.id).run();
      }

      return response({
        success: true,
        message: "Memory deleted"
      });
    }

    return response({
      error: "Method not allowed"
    }, 405);
  }

  /* ===================================================
     POST ROUTES BELOW
  =================================================== */

  if (method !== "POST") {
    return response({
      error: "Endpoint not found",
      path
    }, 404);
  }

  const body = await req.json();

  /* ===================================================
     PLAN / FREE USAGE
  =================================================== */

  if (path === "/v1/plan") {
    const user = await getUser(req, env);
    const usage = await checkFreeUsage(req, env, user);

    return response({
      success: true,
      currency: "BDT",
      free: {
        dailyLimit: FREE_DAILY_LIMIT,
        used: usage.used,
        remaining: Math.max(
          0,
          usage.limit - usage.used
        )
      },
      paid: {
        enabled: paidEnabled(env),
        requiresExplicitConfirmation: true,
        paymentGatewayConnected: false
      }
    });
  }

  /* ===================================================
     AI CHAT
  =================================================== */

  if (["/api/chat", "/v1/chat"].includes(path)) {
    if (!env.AI) {
      return response({
        error: "Workers AI binding পাওয়া যায়নি"
      }, 500);
    }

    const user = await getUser(req, env);
    const mode = body.mode === "paid" ? "paid" : "free";

    if (mode === "paid") {
      return response({
        error:
          "Paid AI এখনো এই Worker-এ চালু করা হয়নি।"
      }, 402);
    }

    const usage = await checkFreeUsage(req, env, user);

    if (!usage.allowed) {
      return response({
        error: "আজকের Free AI limit শেষ।",
        usage
      }, 429);
    }

    let memory = "";

    if (user) {
      const saved = await env.DB.prepare(`
        SELECT memory_key, memory_value
        FROM memories
        WHERE user_id = ?
        ORDER BY updated_at DESC
      `).bind(user.id).all();

      memory = (saved.results || [])
        .map(item =>
          item.memory_key + ": " + item.memory_value
        )
        .join("\n");
    }

    const history = Array.isArray(body.history)
      ? body.history.slice(-12).map(item => {
          const role =
            item.role === "assistant" ? "AI" : "User";

          return role + ": " +
            String(item.content || "").slice(0, 3000);
        }).join("\n")
      : "";

    const prompt = String(
      body.message || body.prompt || ""
    ).trim();

    if (!prompt) {
      return response({
        error: "Message is empty"
      }, 400);
    }

    const extra = memory
      ? "ব্যবহারকারীর নিজে সংরক্ষণ করা তথ্য নিচে দেওয়া হলো। " +
        "শুধু এগুলোকে সংরক্ষিত ব্যক্তিগত তথ্য হিসেবে ব্যবহার করবে।\n" +
        memory
      : "ব্যবহারকারীর কোনো সংরক্ষিত ব্যক্তিগত তথ্য নেই। " +
        কোনো নাম, পরিবার, লক্ষ্য বা পরিচয় অনুমান করবে না।";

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
        ? {
            name: user.name,
            email: user.email
          }
        : null
    });
  }

  /* ===================================================
     HSC / AGRICULTURE
  =================================================== */

  if (path === "/v1/learn") {
    if (!env.AI) {
      return response({
        error: "Workers AI binding পাওয়া যায়নি"
      }, 500);
    }

    const subject =
      body.subject === "agriculture"
        ? "বাংলাদেশের কৃষি, ফসল, মাটি, সার, সেচ ও রোগবালাই"
        : "বাংলাদেশের HSC পাঠ্যক্রম";

    const question = String(
      body.question || body.prompt || ""
    ).trim();

    if (!question) {
      return response({
        error: "প্রশ্ন লিখুন"
      }, 400);
    }

    const answer = await askAI(
      env,
      question,
      `তুমি ${subject} বিষয়ে একজন সহায়ক শিক্ষক। ` +
      "ধাপে ধাপে সহজ ভাষায় বুঝিয়ে দাও। " +
      "প্রয়োজনে উদাহরণ দাও। ভুল তথ্য নিশ্চিতভাবে বলবে না।"
    );

    return response({
      success: true,
      answer
    });
  }

  /* ===================================================
     CODING ASSISTANT
  =================================================== */

  if (path === "/v1/code/review") {
    if (!env.AI) {
      return response({
        error: "Workers AI binding পাওয়া যায়নি"
      }, 500);
    }

    const answer = await askAI(
      env,
      "কোড:\n" +
      String(body.code || "").slice(0, 20000) +
      "\nসমস্যা:\n" +
      String(body.prompt || "কোড পরীক্ষা করো"),
      "কোডের Bug, নিরাপত্তা সমস্যা ও সমাধান ব্যাখ্যা করো।"
    );

    return response({
      success: true,
      answer
    });
  }

  /* ===================================================
     AI AGENT — PLANNING ONLY
  =================================================== */

  if (path === "/v1/agents/run") {
    if (!env.AI) {
      return response({
        error: "Workers AI binding পাওয়া যায়নি"
      }, 500);
    }

    if (body.requireConfirmation !== true) {
      return response({
        error: "Confirmation প্রয়োজন"
      }, 400);
    }

    const answer = await askAI(
      env,
      "ব্যবহারকারীর কাজ:\n" +
      String(body.task || "") +
      "\nআগের কথোপকথন:\n" +
      JSON.stringify(body.history || []).slice(0, 8000),
      "কাজটি সম্পন্ন করার পরিকল্পনা দাও। " +
      বাইরের কোনো কাজ execute করবে না। " +
      "কাজ সম্পন্ন হয়েছে বলে দাবি করবে না।"
    );

    return response({
      success: true,
      answer,
      actionsExecuted: false
    });
  }

  /* ===================================================
     PDF / DOCUMENT TEXT ANALYSIS
  =================================================== */

  if (path === "/v1/documents") {
    if (!env.AI) {
      return response({
        error: "Workers AI binding পাওয়া যায়নি"
      }, 500);
    }

    const content = String(body.text || "");

    if (!content.trim()) {
      return response({
        error: "Document text পাওয়া যায়নি"
      }, 400);
    }

    if (content.length > MAX_DOC_CHARS) {
      return response({
        error:
          "সর্বোচ্চ ৩০,০০০ অক্ষর পাঠান। " +
          "বড় PDF ভাগ করে পাঠাতে হবে।"
      }, 413);
    }

    const answer = await askAI(
      env,
      `ফাইল: ${body.filename || "document"}

প্রশ্ন:
${body.question || body.prompt || "ডকুমেন্ট বিশ্লেষণ করো"}

ডকুমেন্ট:
${content}`,
      "ডকুমেন্টে নেই এমন তথ্য বানিয়ে বলবে না।"
    );

    return response({
      success: true,
      answer
    });
  }

  /* ===================================================
     IMAGE GENERATION
  =================================================== */

  if (path === "/v1/images/generate") {
    if (!env.AI) {
      return response({
        error: "Workers AI binding পাওয়া যায়নি"
      }, 500);
    }

    if (!body.prompt) {
      return response({
        error: "ছবি তৈরির prompt দিন"
      }, 400);
    }

    const result = await env.AI.run(IMAGE_MODEL, {
      prompt: String(body.prompt).slice(0, 2000)
    });

    const image = result?.image || result;

    let bytes = null;

    if (image instanceof Uint8Array) {
      bytes = image;
    } else if (image instanceof ArrayBuffer) {
      bytes = new Uint8Array(image);
    } else if (ArrayBuffer.isView(image)) {
      bytes = new Uint8Array(
        image.buffer,
        image.byteOffset,
        image.byteLength
      );
    }

    if (!bytes || !bytes.length) {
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

  /* ===================================================
     IMAGE UNDERSTANDING
  =================================================== */

  if (path === "/v1/images/understand") {
    if (!env.AI) {
      return response({
        error: "Workers AI binding পাওয়া যায়নি"
      }, 500);
    }

    if (!body.image) {
      return response({
        error: "ছবি পাওয়া যায়নি"
      }, 400);
    }

    const bytes = b64Bytes(body.image);

    const result = await env.AI.run(VISION_MODEL, {
      messages: [
        {
          role: "user",
          content: [
            {
              type: "text",
              text: String(
                body.prompt || "ছবিটি বর্ণনা করো"
              ).slice(0, 3000)
            },
            {
              type: "image",
              image: [...bytes]
            }
          ]
        }
      ],
      max_tokens: 900
    });

    const answer = textOf(result);

    if (!answer) {
      throw new Error("ছবির AI থেকে উত্তর পাওয়া যায়নি");
    }

    return response({
      success: true,
      answer
    });
  }

  /* ===================================================
     IMAGE EDIT — HONESTLY DISABLED
  =================================================== */

  if (path === "/v1/images/edit") {
    return response({
      success: false,
      error:
        "ছবি এডিট ফিচার এখনো চালু হয়নি। " +
        "এই Worker-এ যাচাইকৃত Image Editing model যুক্ত নেই। " +
        "এখন ছবি বিশ্লেষণ ও ছবি তৈরি ব্যবহার করতে পারবেন।"
    }, 501);
  }

  /* ===================================================
     VIDEO GENERATION / EDIT / EXTEND
  =================================================== */

  if ([
    "/v1/media/generate",
    "/v1/media/edit",
    "/v1/media/extend"
  ].includes(path)) {
    return response({
      success: false,
      error:
        "ভিডিও তৈরি, এডিট ও Extend ফিচার এখনো চালু হয়নি। " +
        "যাচাইকৃত Video AI provider যুক্ত করা হয়নি।"
    }, 501);
  }

  /* ===================================================
     VIDEO SUMMARY — TRANSCRIPT ONLY
  =================================================== */

  if (path === "/v1/media/summarize") {
    if (!env.AI) {
      return response({
        error: "Workers AI binding পাওয়া যায়নি"
      }, 500);
    }

    const content = String(
      body.transcript || body.text || ""
    );

    if (!content.trim()) {
      return response({
        success: false,
        error:
          "Raw video analysis এখনো চালু হয়নি। " +
          "ভিডিওর transcript বা text পাঠাতে হবে।"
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

    return response({
      success: true,
      answer
    });
  }

  /* ===================================================
     VOICE
  =================================================== */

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
      error:
        "Backend audio transcription এখনো যুক্ত হয়নি। " +
        "Browser-এর microphone speech recognition ব্যবহার করুন।"
    }, 501);
  }

  /* ===================================================
     UNKNOWN ROUTE
  =================================================== */

  return response({
    error: "Endpoint not found",
    path
  }, 404);
}

/* =====================================================
   WORKER ENTRY POINT
===================================================== */

export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch (error) {
      console.error(
        "WORKER_ERROR:",
        error?.name,
        error?.message,
        error?.stack
      );

      return response({
        success: false,
        error: "Server error",
        detail: String(error?.message || error),
        name: String(error?.name || "Error")
      }, 500);
    }
  }
};
