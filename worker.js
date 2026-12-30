// Bangladesh AI — Complete Cloudflare Worker v8.0
// Bindings: AI (Workers AI), DB (D1 Database)

const GOOGLE_CLIENT_ID = "980156306366-eu19st1m3o8950jjmtt8mgu2eal0uv5i.apps.googleusercontent.com";
const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const VISION_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";
const IMAGE_EDIT_MODEL = "xai/grok-imagine-image";
const VIDEO_MODEL = "xai/grok-imagine-video";
const ORIGIN = "https://bangladeshai2026.github.io";
const FREE_DAILY_LIMIT = 50;
const MAX_DOC_CHARS = 30000;

/* ---------------- BASIC HELPERS ---------------- */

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
  const a = req.headers.get("Authorization") || "";
  return a.startsWith("Bearer ") ? a.slice(7) : null;
}

async function hash(value) {
  const d = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(String(value))
  );
  return [...new Uint8Array(d)]
    .map(b => b.toString(16).padStart(2, "0"))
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
    .map(b => b.toString(16).padStart(2, "0"))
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

async function ensureTables(env) {
  if (!env.DB) throw new Error("D1 DB binding পাওয়া যায়নি");

  await env.DB.batch([
    env.DB.prepare("CREATE TABLE IF NOT EXISTS auth_limits (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, started INTEGER NOT NULL)"),
    env.DB.prepare("CREATE TABLE IF NOT EXISTS usage_daily (usage_key TEXT PRIMARY KEY, used INTEGER NOT NULL, day TEXT NOT NULL)")
  ]);
}

async function rateLimit(req, env) {
  await ensureTables(env);

  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const key = await hash(ip);
  const now = Date.now();
  const windowMs = 15 * 60 * 1000;

  const r = await env.DB.prepare(`
    INSERT INTO auth_limits(key,attempts,started)
    VALUES(?,1,?)
    ON CONFLICT(key) DO UPDATE SET
    attempts=CASE WHEN started<? THEN 1 ELSE attempts+1 END,
    started=CASE WHEN started<? THEN ? ELSE started END
    RETURNING attempts
  `).bind(key, now, now - windowMs, now - windowMs, now).first();

  return (r?.attempts || 0) <= 10;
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

  return env.DB.prepare(
    "SELECT id,email,name FROM users WHERE id=?"
  ).bind(s.user_id).first();
}

/* ---------------- AI ---------------- */

function textOf(r) {
  if (typeof r === "string") return r.trim();
  if (!r || typeof r !== "object") return "";

  const candidates = [
    r.response, r.text, r.content, r.output_text,
    r.result?.response, r.result?.text,
    r.result?.content, r.message?.content,
    r.choices?.[0]?.message?.content,
    r.choices?.[0]?.text
  ];

  for (const x of candidates) {
    if (typeof x === "string" && x.trim()) return x.trim();

    if (Array.isArray(x)) {
      const s = x.map(p =>
        typeof p === "string" ? p : p?.text || p?.content || ""
      ).join("").trim();

      if (s) return s;
    }
  }

  return "";
}

async function askAI(env, prompt, extra = "") {
  if (!env.AI) {
    throw new Error("Workers AI binding পাওয়া যায়নি");
  }

  const r = await env.AI.run(MODEL, {
    messages: [
      {
        role: "system",
        content: `তুমি Bangladesh AI। বাংলাদেশের মানুষের সহায়ক AI।
সহজ বাংলায় উত্তর দেবে।
ইংরেজি চাইলে ইংরেজিতে উত্তর দেবে।
নিজেকে ChatGPT বলবে না।
ব্যক্তিগত তথ্য অনুমান করবে না।
জানা না থাকলে বলবে জানা নেই।
প্রতিষ্ঠাতা সম্পর্কে জানতে চাইলে বলবে Ekrami Ahmed (Antor)।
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

  const answer = textOf(r);
  if (!answer) throw new Error("AI থেকে খালি উত্তর এসেছে");
  return answer;
}

/* ---------------- BANGLADESH TIME ---------------- */

function bangladeshDateKey(value = new Date()) {
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return "";

  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: "Asia/Dhaka",
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(d);

  const get = k => parts.find(p => p.type === k)?.value;
  return `${get("year")}-${get("month")}-${get("day")}`;
}

function banglaDate(value) {
  if (!value) return "সময় পাওয়া যায়নি";

  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return "সময় পাওয়া যায়নি";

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

/* ---------------- LIVE SEARCH ---------------- */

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
  const m = item.match(
    new RegExp("<" + tag + "(?:\\s[^>]*)?>([\\s\\S]*?)</" + tag + ">", "i")
  );
  return decodeHTML(m?.[1] || "");
}

function cleanNewsURL(v) {
  if (!v) return "";

  try {
    const u = new URL(v, "https://duckduckgo.com");
    const target = u.searchParams.get("uddg");
    const out = target ? new URL(target) : u;

    if (!["http:", "https:"].includes(out.protocol)) return "";
    return out.href;
  } catch {
    return "";
  }
}

function relevant(n) {
  const t = (n.title + " " + n.snippet + " " + n.url).toLowerCase();

  return !!n.title &&
    n.title.length >= 5 &&
    !!n.url &&
    !["microsoft support", "windows support"].some(x => t.includes(x));
}

function isBangladeshNewsQuery(q) {
  return [
    "বাংলাদেশ", "দেশের খবর", "আজকের খবর",
    "সর্বশেষ খবর", "জাতীয় খবর", "রাজনীতি",
    "ঢাকা", "bangladesh", "latest news",
    "today news", "আজকের সর্বশেষ"
  ].some(x => q.toLowerCase().includes(x));
}

function isLatestQuery(q) {
  return [
    "আজ", "সর্বশেষ", "সাম্প্রতিক", "গত ২৪",
    "today", "latest", "breaking", "recent", "২৪ ঘণ্টা"
  ].some(x => q.toLowerCase().includes(x));
}

function isTodayQuery(q) {
  return ["আজ", "today", "আজকের"]
    .some(x => q.toLowerCase().includes(x));
}

function newsTimestamp(value) {
  if (!value) return NaN;

  const t = Date.parse(value);
  if (Number.isFinite(t)) return t;

  const m = String(value).match(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/
  );

  if (m) {
    return Date.UTC(
      Number(m[1]), Number(m[2]) - 1,
      Number(m[3]), Number(m[4]),
      Number(m[5]), Number(m[6])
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

  if (x.length > 20 && y.length > 20 && (x.includes(y) || y.includes(x))) {
    return true;
  }

  return false;
}

function bangladeshScore(n) {
  const t = (n.title + " " + n.snippet + " " + n.url).toLowerCase();

  const domains = [
    "prothomalo.com", "jugantor.com", "kalerkantho.com",
    "ittefaq.com.bd", "bd-pratidin.com", "thedailystar.net",
    "bdnews24.com", "banglatribune.com", "somoynews.tv",
    "tbsnews.net", "dhakatribune.com", "risingbd.com"
  ];

  const terms = [
    "বাংলাদেশ", "ঢাকা", "চট্টগ্রাম", "বরিশাল",
    "খুলনা", "রাজশাহী", "সিলেট", "রংপুর",
    "ময়মনসিংহ", "নারায়ণগঞ্জ", "গাজীপুর",
    "প্রধানমন্ত্রী", "জাতীয় সংসদ", "bangladesh", "dhaka"
  ];

  let score = domains.some(d => t.includes(d)) ? 3 : 0;
  for (const term of terms) if (t.includes(term)) score += 2;
  return score;
}

async function rssSearch(url, source, max = 15) {
  const r = await fetch(url, {
    headers: {
      "User-Agent": "Mozilla/5.0",
      "Accept": "application/rss+xml, application/xml, text/xml"
    },
    signal: AbortSignal.timeout(10000)
  });

  if (!r.ok) throw new Error(source + " HTTP " + r.status);

  const xml = await r.text();
  const rows = [...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
  const out = [];

  for (const m of rows) {
    const item = m[1];

    const n = {
      title: xmlValue(item, "title"),
      url: cleanNewsURL(xmlValue(item, "link")),
      snippet: xmlValue(item, "description").slice(0, 700),
      source,
      publishedAt: xmlValue(item, "pubDate") || null
    };

    if (relevant(n) && !out.some(x => x.url === n.url)) out.push(n);
    if (out.length >= max) break;
  }

  return out;
}

async function gdeltSearch(q) {
  const u = new URL("https://api.gdeltproject.org/api/v2/doc/doc");

  u.search = new URLSearchParams({
    query: q,
    mode: "artlist",
    maxrecords: "20",
    format: "json",
    timespan: "1d",
    sort: "datedesc"
  });

  const r = await fetch(u, { signal: AbortSignal.timeout(10000) });
  if (!r.ok) throw new Error("GDELT HTTP " + r.status);

  const data = await r.json();

  return (data.articles || []).map(a => ({
    title: a.title,
    url: cleanNewsURL(a.url),
    snippet: "",
    source: a.domain || "GDELT",
    publishedAt: a.seendate || null
  })).filter(relevant);
}

async function duckSearch(q) {
  const r = await fetch(
    "https://lite.duckduckgo.com/lite/?q=" + encodeURIComponent(q),
    {
      headers: { "User-Agent": "Mozilla/5.0" },
      signal: AbortSignal.timeout(10000)
    }
  );

  if (!r.ok) throw new Error("DuckDuckGo HTTP " + r.status);

  const html = await r.text();
  const out = [];

  for (const row of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)) {
    const a = row[1].match(
      /<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i
    );

    if (!a) continue;

    const n = {
      title: decodeHTML(a[2]),
      url: cleanNewsURL(a[1]),
      snippet: "",
      source: "DuckDuckGo",
      publishedAt: null
    };

    if (relevant(n) && !out.some(x => x.url === n.url)) out.push(n);
    if (out.length >= 10) break;
  }

  return out;
}

function filterAndRankNews(results, q) {
  const bd = isBangladeshNewsQuery(q);
  const latest = isLatestQuery(q);
  const today = isTodayQuery(q);
  const now = Date.now();
  const todayKey = bangladeshDateKey();
  const seen = [];
  const filtered = [];

  for (const item of results) {
    const n = { ...item };
    if (!relevant(n)) continue;

    const timestamp = newsTimestamp(n.publishedAt);

    if (latest) {
      if (!Number.isFinite(timestamp)) continue;
      if (timestamp > now + 300000) continue;
      if (now - timestamp > 86400000) continue;
    }

    if (today && bangladeshDateKey(timestamp) !== todayKey) continue;
    if (bd && bangladeshScore(n) === 0) continue;
    if (seen.some(old => isDuplicate(old, n))) continue;

    n.timestamp = Number.isFinite(timestamp) ? timestamp : null;
    n.publishedBangla = n.timestamp ? banglaDate(n.timestamp) : "সময় পাওয়া যায়নি";

    seen.push(n);
    filtered.push(n);
  }

  filtered.sort((a, b) => {
    if (bd) {
      const diff = bangladeshScore(b) - bangladeshScore(a);
      if (Math.abs(diff) >= 3) return diff;
    }
    return (b.timestamp || 0) - (a.timestamp || 0);
  });

  return filtered;
}

async function searchWeb(query) {
  const q = query;
  const bd = isBangladeshNewsQuery(q);
  const latest = isLatestQuery(q);
  const searchTerms = bd
    ? q + " বাংলাদেশ " + (latest ? "when:1d" : "")
    : q + (latest ? " when:1d" : "");

  const jobs = [
    ["Google News Bangla", () => rssSearch(
      "https://news.google.com/rss/search?" +
      new URLSearchParams({
        q: searchTerms, hl: "bn", gl: "BD", ceid: "BD:bn"
      }),
      "Google News বাংলা"
    )],
    ["Google News English", () => rssSearch(
      "https://news.google.com/rss/search?" +
      new URLSearchParams({
        q: bd ? q + " Bangladesh " + (latest ? "when:1d" : "") : searchTerms,
        hl: "en-US", gl: "BD", ceid: "BD:en"
      }),
      "Google News English"
    )],
    ["Bing News", () => rssSearch(
      "https://www.bing.com/news/search?format=rss&q=" + encodeURIComponent(q),
      "Bing News"
    )],
    ["DuckDuckGo", () => duckSearch(q)]
  ];

  if (bd) {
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

  settled.forEach((s, i) => {
    if (s.status === "fulfilled") raw.push(...s.value);
    else errors.push(jobs[i][0] + ": " + String(s.reason?.message || s.reason));
  });

  let results = filterAndRankNews(raw, q);

  if (results.length < 5) {
    try {
      const extra = await gdeltSearch(bd ? "Bangladesh" : q);
      results = filterAndRankNews([...raw, ...extra], q);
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
    return "নির্দিষ্ট সময়ের মধ্যে যাচাইযোগ্য খবর পাওয়া যায়নি।";
  }

  return "সর্বশেষ যাচাইযোগ্য খবর:\n\n" +
    selected.map((x, i) =>
      `${i + 1}. ${x.title}\n` +
      `উৎস: ${x.source}\n` +
      `প্রকাশ: ${x.publishedBangla || banglaDate(x.publishedAt)}\n` +
      `${x.snippet ? "সংক্ষেপ: " + x.snippet + "\n" : ""}` +
      `${x.url}`
    ).join("\n\n");
}

/* ---------------- IMAGE HELPERS ---------------- */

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
    binary += String.fromCharCode(...bytes.subarray(i, i + 0x8000));
  }

  return "data:" + mime + ";base64," + btoa(binary);
}

/* ---------------- PLAN / USAGE ---------------- */

function paidEnabled(env) {
  return String(env.PAID_FEATURES_ENABLED || "").toLowerCase() === "true";
}

function paidGate(body, env) {
  if (!paidEnabled(env)) return "Paid AI এখনো enable করা হয়নি।";
  if (body.confirmPaid !== true) return "confirmPaid:true প্রয়োজন।";
  return null;
}

async function checkFreeUsage(req, env, user) {
  await ensureTables(env);

  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const identity = user?.id || await hash(ip);
  const day = bangladeshDateKey();
  const key = identity + ":" + day;

  const r = await env.DB.prepare(`
    INSERT INTO usage_daily(usage_key,used,day)
    VALUES(?,1,?)
    ON CONFLICT(usage_key) DO UPDATE SET
    used=used+1,day=excluded.day
    RETURNING used
  `).bind(key, day).first();

  return {
    used: r?.used || 1,
    limit: FREE_DAILY_LIMIT,
    allowed: (r?.used || 1) <= FREE_DAILY_LIMIT
  };
}

/* ---------------- MAIN HANDLER ---------------- */

async function handle(req, env) {
  const url = new URL(req.url);
  const path = url.pathname;
  const method = req.method;

  if (method === "OPTIONS") {
    return new Response(null, { status: 204, headers: headers() });
  }

  if (path === "/" && method === "GET") {
    return response({
      status: "online",
      app: "Bangladesh AI",
      version: "8.0",
      search: ["Google News", "Bing", "DuckDuckGo", "GDELT", "Bangladesh RSS"],
      features: [
        "Live News", "Today Filter", "24 Hour Filter",
        "Bangla Date", "Duplicate Filter", "Multi Source"
      ],
      paidFeaturesEnabled: paidEnabled(env)
    });
  }

  /*
    IMPORTANT:
    Research route is processed BEFORE the DB/AI binding check.
    Therefore news search does not require AI or D1.
  */

  if (path === "/v1/research" && method === "POST") {
    try {
      const body = await req.json();
      const q = String(body.query || body.question || body.prompt || "").trim();

      if (!q) return response({ error: "সার্চ করার প্রশ্ন লিখুন" }, 400);
      if (q.length > 500) return response({ error: "সার্চ প্রশ্ন ৫০০ অক্ষরের মধ্যে দিন" }, 400);

      const s = await searchWeb(q);
      const results = s.results || [];

      if (!results.length) {
        return response({
          success: false,
          answer: "দুঃখিত, এই মুহূর্তে যাচাইযোগ্য খবর পাওয়া যায়নি।",
          error: "কোনো সার্চ ফলাফল পাওয়া যায়নি।",
          details: s.errors || [],
          checkedProviders: s.checkedProviders
        }, 200);
      }

      const countMatch = q.match(/([০-৯0-9]+)\s*(?:টি|টা)?\s*খবর/);
      const digits = {
        "০": "0", "১": "1", "২": "2", "৩": "3", "৪": "4",
        "৫": "5", "৬": "6", "৭": "7", "৮": "8", "৯": "9"
      };

      const count = countMatch
        ? Math.min(10, Math.max(1, Number(
            countMatch[1].replace(/[০-৯]/g, d => digits[d])
          )))
        : 5;

      const newsQuery = isBangladeshNewsQuery(q);
      const latest = isLatestQuery(q);
      let answer = "";

      if (newsQuery && latest) {
        answer = formatNews(results, count);
      } else {
        const sources = results.slice(0, 10).map((x, i) =>
          `${i + 1}. ${x.title}\nউৎস: ${x.source}\nপ্রকাশ: ${x.publishedBangla}\nলিংক: ${x.url}\n${x.snippet || ""}`
        ).join("\n\n");

        try {
          answer = await askAI(
            env,
            `ব্যবহারকারীর প্রশ্ন: ${q}\nসার্চ ফলাফল:\n${sources}`,
            "শুধু সার্চ ফলাফলের তথ্য ব্যবহার করবে। তথ্য বা তারিখ বানাবে না।"
          );
        } catch (e) {
          console.error("SEARCH_AI_FALLBACK:", e.message);
          answer = formatNews(results, count);
        }
      }

      return response({
        success: true,
        answer,
        results,
        providerCount: [...new Set(results.map(x => x.source))].length,
        checkedProviders: s.checkedProviders,
        bangladeshTime: new Date().toLocaleString("bn-BD", {
          timeZone: "Asia/Dhaka"
        }),
        searchErrors: s.errors || []
      });

    } catch (e) {
      console.error("RESEARCH_ERROR:", e.message);

      return response({
        success: false,
        error: "Live Web Search সমস্যা হয়েছে",
        detail: String(e.message || e)
      }, 200);
    }
  }

  /* Other features require D1 */
  if (!env.DB) {
    return response({ error: "D1 DB binding পাওয়া যায়নি" }, 500);
  }

  /* ---------------- AUTH ---------------- */

  if ([
    "/v1/auth/signup", "/v1/auth/login",
    "/api/auth/signup", "/api/auth/login"
  ].includes(path)) {
    if (method !== "POST") return response({ error: "Method not allowed" }, 405);

    if (!(await rateLimit(req, env))) {
      return response({ error: "অনেকবার চেষ্টা করেছেন। ১৫ মিনিট পরে চেষ্টা করুন।" }, 429);
    }

    const b = await req.json();
    const email = String(b.email || "").trim().toLowerCase();
    const password = String(b.password || "");

    if (email.length > 254 || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) {
      return response({ error: "সঠিক Email দিন" }, 400);
    }

    if (password.length < 12 || password.length > 128) {
      return response({ error: "Password 12 থেকে 128 অক্ষরের হতে হবে" }, 400);
    }

    const old = await env.DB.prepare(
      "SELECT id,email,name,password_hash FROM users WHERE email=?"
    ).bind(email).first();

    if (path.endsWith("/signup")) {
      if (old) return response({ error: "এই Email দিয়ে account আছে" }, 409);

      const salt = crypto.randomUUID();
      const digest = await passwordHash(password, salt);
      const user = {
        id: crypto.randomUUID(),
        email,
        name: email.split("@")[0]
      };

      await env.DB.prepare(
        "INSERT INTO users(id,email,name,password_hash) VALUES(?,?,?,?)"
      ).bind(user.id, email, user.name, salt + ":" + digest).run();

      return createSession(env, user);
    }

    if (!old?.password_hash) {
      return response({ error: "Email অথবা Password ভুল" }, 401);
    }

    const [salt, stored] = old.password_hash.split(":");
    const check = await passwordHash(password, salt);

    if (!sameHash(check, stored)) {
      return response({ error: "Email অথবা Password ভুল" }, 401);
    }

    return createSession(env, old);
  }

  /* ---------------- GOOGLE LOGIN ---------------- */

  if (["/api/auth/google", "/v1/auth/google"].includes(path) && method === "POST") {
    const b = await req.json();
    if (!b.credential) return response({ error: "Google credential missing" }, 400);

    const vr = await fetch(
      "https://oauth2.googleapis.com/tokeninfo?id_token=" +
      encodeURIComponent(b.credential)
    );

    if (!vr.ok) return response({ error: "Invalid Google login" }, 401);

    const g = await vr.json();

    if (
      g.aud !== GOOGLE_CLIENT_ID ||
      String(g.email_verified) !== "true" ||
      !g.sub || !g.email
    ) {
      return response({ error: "Google verification failed" }, 401);
    }

    const email = g.email.toLowerCase();
    const old = await env.DB.prepare(
      "SELECT id FROM users WHERE email=?"
    ).bind(email).first();

    if (old && old.id !== g.sub) {
      return response({ error: "এই Email অন্য account-এ ব্যবহার হয়েছে" }, 409);
    }

    const user = {
      id: g.sub,
      email,
      name: g.name || email
    };

    await env.DB.prepare(`
      INSERT INTO users(id,email,name)
      VALUES(?,?,?)
      ON CONFLICT(id) DO UPDATE SET
      email=excluded.email,name=excluded.name
    `).bind(user.id, email, user.name).run();

    return createSession(env, user);
  }

  if (["/api/auth/me", "/v1/auth/me"].includes(path) && method === "GET") {
    const user = await getUser(req, env);
    return user ? response({ success: true, user }) : response({ error: "Not logged in" }, 401);
  }

  if (["/api/auth/logout", "/v1/auth/logout"].includes(path) && method === "POST") {
    const t = getToken(req);
    if (t) {
      await env.DB.prepare(
        "DELETE FROM sessions WHERE token_hash=?"
      ).bind(await hash(t)).run();
    }
    return response({ success: true, message: "Logout হয়েছে" });
  }

  /* ---------------- MEMORY ---------------- */

  if (["/api/memory", "/v1/memory"].includes(path)) {
    const user = await getUser(req, env);
    if (!user) return response({ error: "Login required" }, 401);

    if (method === "GET") {
      const r = await env.DB.prepare(
        "SELECT memory_key,memory_value,updated_at FROM memories WHERE user_id=? ORDER BY updated_at DESC"
      ).bind(user.id).all();

      return response({ success: true, memories: r.results || [] });
    }

    if (method === "POST") {
      const b = await req.json();
      if (!b.key || typeof b.value !== "string") {
        return response({ error: "key and value required" }, 400);
      }

      await env.DB.prepare(`
        INSERT INTO memories(user_id,memory_key,memory_value)
        VALUES(?,?,?)
        ON CONFLICT(user_id,memory_key)
        DO UPDATE SET memory_value=excluded.memory_value,
        updated_at=CURRENT_TIMESTAMP
      `).bind(
        user.id,
        String(b.key).slice(0, 200),
        b.value.slice(0, 5000)
      ).run();

      return response({ success: true, message: "Memory saved" });
    }

    if (method === "DELETE") {
      const b = await req.json();

      if (b.key) {
        await env.DB.prepare(
          "DELETE FROM memories WHERE user_id=? AND memory_key=?"
        ).bind(user.id, b.key).run();
      } else {
        await env.DB.prepare(
          "DELETE FROM memories WHERE user_id=?"
        ).bind(user.id).run();
      }

      return response({ success: true, message: "Memory deleted" });
    }

    return response({ error: "Method not allowed" }, 405);
  }

  if (method !== "POST") {
    return response({ error: "Endpoint not found", path }, 404);
  }

  const body = await req.json();

  /* ---------------- PLAN ---------------- */

  if (path === "/v1/plan") {
    const user = await getUser(req, env);
    const usage = await checkFreeUsage(req, env, user);

    return response({
      success: true,
      currency: "BDT",
      free: {
        dailyLimit: FREE_DAILY_LIMIT,
        used: usage.used,
        remaining: Math.max(0, usage.limit - usage.used)
      },
      paid: {
        enabled: paidEnabled(env),
        requiresExplicitConfirmation: true,
        paymentGatewayConnected: false
      }
    });
  }

  /* ---------------- AI CHAT ---------------- */

  if (["/api/chat", "/v1/chat"].includes(path)) {
    if (!env.AI) return response({ error: "Workers AI binding পাওয়া যায়নি" }, 500);

    const user = await getUser(req, env);
    const mode = body.mode === "paid" ? "paid" : "free";

    if (mode === "paid") {
      const gate = paidGate(body, env);
      if (gate) return response({ error: gate }, 402);
    } else {
      const usage = await checkFreeUsage(req, env, user);
      if (!usage.allowed) return response({ error: "আজকের Free AI limit শেষ।", usage }, 429);
    }

    let memory = "";

    if (user) {
      const saved = await env.DB.prepare(
        "SELECT memory_key,memory_value FROM memories WHERE user_id=?"
      ).bind(user.id).all();

      memory = (saved.results || [])
        .map(m => m.memory_key + ": " + m.memory_value)
        .join("\n");
    }

    const history = Array.isArray(body.history)
      ? body.history.slice(-12).map(m =>
          (m.role === "assistant" ? "AI" : "User") + ": " +
          String(m.content || "").slice(0, 3000)
        ).join("\n")
      : "";

    const prompt = body.message || body.prompt || "";
    if (!String(prompt).trim()) return response({ error: "Message is empty" }, 400);

    const answer = await askAI(
      env,
      history + "\nব্যবহারকারীর প্রশ্ন: " + prompt,
      "সংরক্ষিত স্মৃতি: " + (memory || "নেই")
    );

    return response({
      success: true,
      answer,
      reply: answer,
      message: answer,
      text: answer,
      content: answer,
      mode,
      user: user ? { name: user.name, email: user.email } : null
    });
  }

  /* ---------------- HSC / AGRICULTURE ---------------- */

  if (path === "/v1/learn") {
    if (!env.AI) return response({ error: "Workers AI binding পাওয়া যায়নি" }, 500);

    const subject = body.subject === "agriculture"
      ? "বাংলাদেশের কৃষি, ফসল, মাটি ও রোগবালাই"
      : "বাংলাদেশ HSC পাঠ্যক্রম";

    const answer = await askAI(
      env,
      body.question || body.prompt,
      `তুমি ${subject} বিষয়ে শিক্ষক। ধাপে ধাপে বুঝিয়ে দাও।`
    );

    return response({ success: true, answer });
  }

  /* ---------------- CODING ---------------- */

  if (path === "/v1/code/review") {
    if (!env.AI) return response({ error: "Workers AI binding পাওয়া যায়নি" }, 500);

    const answer = await askAI(
      env,
      "কোড:\n" + (body.code || "") + "\nসমস্যা: " + (body.prompt || "কোড পরীক্ষা করো"),
      "Bug ও নিরাপত্তা সমস্যা বুঝিয়ে দাও।"
    );

    return response({ success: true, answer });
  }

  /* ---------------- AI AGENT ---------------- */

  if (path === "/v1/agents/run") {
    if (!env.AI) return response({ error: "Workers AI binding পাওয়া যায়নি" }, 500);
    if (body.requireConfirmation !== true) return response({ error: "Confirmation প্রয়োজন" }, 400);

    const answer = await askAI(
      env,
      "কাজ: " + body.task + "\nইতিহাস: " + JSON.stringify(body.history || []).slice(0, 8000),
      "শুধু পরিকল্পনা দাও। বাইরের action execute করো না।"
    );

    return response({ success: true, answer, actionsExecuted: false });
  }

  /* ---------------- PDF / DOCUMENT ---------------- */

  if (path === "/v1/documents") {
    if (!env.AI) return response({ error: "Workers AI binding পাওয়া যায়নি" }, 500);

    const content = String(body.text || "");
    if (!content) return response({ error: "Document text পাওয়া যায়নি" }, 400);
    if (content.length > MAX_DOC_CHARS) {
      return response({ error: "সর্বোচ্চ ৩০,০০০ অক্ষর পাঠান। বড় PDF ভাগ করে পাঠাতে হবে।" }, 413);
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

  /* ---------------- IMAGE GENERATION ---------------- */

  if (path === "/v1/images/generate") {
    if (!env.AI) return response({ error: "Workers AI binding পাওয়া যায়নি" }, 500);
    if (!body.prompt) return response({ error: "ছবি তৈরির prompt দিন" }, 400);

    const r = await env.AI.run(IMAGE_MODEL, {
      prompt: String(body.prompt).slice(0, 2000)
    });

    const bytes = r?.image || r;
    if (!(bytes instanceof Uint8Array)) {
      return response({ error: "Image response পাওয়া যায়নি" }, 502);
    }

    return response({
      success: true,
      imageUrl: bytesToDataURL(bytes),
      answer: "ছবি তৈরি হয়েছে",
      mode: "free-model"
    });
  }

  /* ---------------- IMAGE UNDERSTANDING ---------------- */

  if (path === "/v1/images/understand") {
    if (!env.AI) return response({ error: "Workers AI binding পাওয়া যায়নি" }, 500);
    if (!body.image) return response({ error: "ছবি পাওয়া যায়নি" }, 400);

    const bytes = b64Bytes(body.image);

    const r = await env.AI.run(VISION_MODEL, {
      messages: [{
        role: "user",
        content: [
          { type: "text", text: String(body.prompt || "ছবিটি বর্ণনা করো") },
          { type: "image", image: [...bytes] }
        ]
      }],
      max_tokens: 900
    });

    const answer = textOf(r);
    if (!answer) throw new Error("ছবির AI থেকে উত্তর পাওয়া যায়নি");

    return response({ success: true, answer });
  }

  /* ---------------- PAID IMAGE EDIT ---------------- */

  if (path === "/v1/images/edit") {
    const gate = paidGate(body, env);
    if (gate) return response({ error: gate }, 402);
    if (!env.AI) return response({ error: "Workers AI binding পাওয়া যায়নি" }, 500);

    if (!body.prompt || !body.image) {
      return response({ error: "prompt এবং image প্রয়োজন" }, 400);
    }

    const image = String(body.image).replace(/^data:[^,]*,/, "");

    const r = await env.AI.run(IMAGE_EDIT_MODEL, {
      prompt: String(body.prompt).slice(0, 2000),
      image
    });

    const result = r?.result || r;
    const imageUrl = result?.image || result?.url || result?.image_url || r?.image || r?.url;

    if (!imageUrl) {
      return response({
        error: "Image Edit API থেকে image URL পাওয়া যায়নি",
        providerResponse: result
      }, 502);
    }

    return response({
      success: true,
      imageUrl,
      answer: "Image edit request সম্পন্ন হয়েছে",
      mode: "paid"
    });
  }

  /* ---------------- VIDEO GENERATION / EDIT / EXTEND ---------------- */

  if ([
    "/v1/media/generate",
    "/v1/media/edit",
    "/v1/media/extend"
  ].includes(path)) {
    const gate = paidGate(body, env);
    if (gate) return response({ error: gate }, 402);
    if (!env.AI) return response({ error: "Workers AI binding পাওয়া যায়নি" }, 500);
    if (!body.prompt) return response({ error: "ভিডিওর prompt লিখুন" }, 400);

    const operation = path.endsWith("/edit")
      ? "edit"
      : path.endsWith("/extend") ? "extend" : "generate";

    const input = {
      _operation: operation,
      prompt: String(body.prompt).slice(0, 2000),
      duration: Math.min(15, Math.max(1, Number(body.duration) || 5)),
      resolution: body.resolution === "720p" ? "720p" : "480p",
      aspect_ratio: body.aspect_ratio || "16:9"
    };

    if (operation === "edit" || operation === "extend") {
      if (!body.videoUrl) return response({ error: "videoUrl প্রয়োজন" }, 400);
      input.video = body.videoUrl;
    }

    if (body.image) input.image = String(body.image).replace(/^data:[^,]*,/, "");

    const r = await env.AI.run(VIDEO_MODEL, input);
    const result = r?.result || r;
    const videoUrl = result?.video || result?.url || result?.video_url || r?.video || r?.url;

    if (!videoUrl) {
      return response({
        error: "Video API থেকে video URL পাওয়া যায়নি",
        providerResponse: result
      }, 502);
    }

    return response({
      success: true,
      videoUrl,
      answer: "ভিডিও প্রসেসিং সম্পন্ন হয়েছে",
      operation,
      mode: "paid"
    });
  }

  /* ---------------- VIDEO SUMMARY ---------------- */

  if (path === "/v1/media/summarize") {
    if (!env.AI) return response({ error: "Workers AI binding পাওয়া যায়নি" }, 500);

    const content = String(body.transcript || body.text || "");
    if (!content) {
      return response({
        error: "ভিডিও transcript/text পাঠাতে হবে; raw video analysis যুক্ত হয়নি।"
      }, 501);
    }

    const answer = await askAI(
      env,
      "ভিডিওর transcript:\n" + content.slice(0, 25000) +
      "\nপ্রশ্ন: " + (body.prompt || "ভিডিওটি সংক্ষেপ করো"),
      "শুধু transcript-এর তথ্য ব্যবহার করো।"
    );

    return response({ success: true, answer });
  }

  /* ---------------- VOICE ---------------- */

  if (path === "/v1/voice/transcribe") {
    if (body.text) {
      return response({
        success: true,
        text: String(body.text),
        answer: String(body.text)
      });
    }

    return response({
      error: "Audio transcription provider এখনো যুক্ত হয়নি"
    }, 501);
  }

  return response({ error: "Endpoint not found", path }, 404);
}

/* ---------------- WORKER ENTRY ---------------- */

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
        error: "Server error",
        detail: String(error?.message || error),
        name: String(error?.name || "Error")
      }, 500);
    }
  }
};
