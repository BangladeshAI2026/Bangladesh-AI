// Bangladesh AI — Complete Cloudflare Worker v11.3
// Required bindings: AI (Workers AI), DB (D1)
// Optional: ADMIN_EMAILS, PAID_FEATURES_ENABLED=false
// Optional providers: OCR, IMAGE_EDIT, VIDEO, VOICE, EMAIL, PAYMENT
// Existing routes retained. Paid providers remain disabled until configured.

const GOOGLE_CLIENT_ID =
  "980156306366-eu19st1m3o8950jjmtt8mgu2eal0uv5i.apps.googleusercontent.com";

const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const FALLBACK_MODEL =
  "@cf/meta/llama-3.3-70b-instruct-fp8-fast";
const IMAGE_MODEL =
  "@cf/black-forest-labs/flux-1-schnell";
const VISION_MODEL =
  "@cf/meta/llama-3.2-11b-vision-instruct";

const ORIGIN =
  "https://bangladeshai2026.github.io";

const FREE_DAILY_LIMIT = 50;
const MAX_DOC_CHARS = 120000;
const MAX_CHAT_CHARS = 30000;
const MAX_BODY_BYTES = 12 * 1024 * 1024;

const EMAIL_RE =
  /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function headers() {
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": ORIGIN,
    "Access-Control-Allow-Methods":
      "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers":
      "Content-Type, Authorization, X-Request-ID",
    "Access-Control-Max-Age": "86400",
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
  const value =
    req.headers.get("Authorization") || "";

  return value.startsWith("Bearer ")
    ? value.slice(7)
    : null;
}

async function hash(value) {
  const bytes = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(String(value))
  );

  return [...new Uint8Array(bytes)]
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

  const bits = await crypto.subtle.deriveBits(
    {
      name: "PBKDF2",
      salt: new TextEncoder().encode(String(salt)),
      iterations: 150000,
      hash: "SHA-256"
    },
    key,
    256
  );

  return [...new Uint8Array(bits)]
    .map(x => x.toString(16).padStart(2, "0"))
    .join("");
}

function sameHash(a, b) {
  if (!a || !b || a.length !== b.length) {
    return false;
  }

  let diff = 0;

  for (let i = 0; i < a.length; i++) {
    diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  }

  return diff === 0;
}

async function readJSON(req) {
  const size = Number(
    req.headers.get("Content-Length") || 0
  );

  if (size > MAX_BODY_BYTES) {
    const error = new Error(
      "Request অনেক বড়। সর্বোচ্চ ১২ MB পাঠান।"
    );
    error.status = 413;
    throw error;
  }

  try {
    return await req.json();
  } catch {
    const error = new Error(
      "Request-এর JSON সঠিক নয়।"
    );
    error.status = 400;
    throw error;
  }
}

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
    `),

    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS user_settings (
        user_id TEXT PRIMARY KEY,
        language TEXT DEFAULT 'bn',
        notifications TEXT DEFAULT 'all',
        mfa_enabled INTEGER DEFAULT 0,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),

    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS consent_records (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        consent_type TEXT NOT NULL,
        consent_version TEXT NOT NULL,
        granted INTEGER NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),

    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS data_requests (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        request_type TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        details TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),

    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS organizations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),

    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS memberships (
        org_id TEXT NOT NULL,
        user_id TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP,
        PRIMARY KEY(org_id, user_id)
      )
    `),

    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS organization_settings (
        org_id TEXT PRIMARY KEY,
        retention_days INTEGER DEFAULT 365,
        sso_enabled INTEGER DEFAULT 0,
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),

    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS org_invites (
        id TEXT PRIMARY KEY,
        org_id TEXT NOT NULL,
        email TEXT NOT NULL,
        role TEXT NOT NULL DEFAULT 'member',
        token_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'pending',
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),

    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS audit_logs (
        id TEXT PRIMARY KEY,
        actor_user_id TEXT,
        action TEXT NOT NULL,
        target TEXT,
        details TEXT,
        created_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `),

    env.DB.prepare(`
      CREATE TABLE IF NOT EXISTS user_roles (
        user_id TEXT PRIMARY KEY,
        role TEXT NOT NULL DEFAULT 'user',
        updated_at TEXT DEFAULT CURRENT_TIMESTAMP
      )
    `)
  ]);

  const columns = await env.DB.prepare(
    "PRAGMA table_info(sessions)"
  ).all();

  if (
    !(columns.results || [])
      .some(x => x.name === "created_at")
  ) {
    await env.DB.prepare(
      "ALTER TABLE sessions ADD COLUMN created_at TEXT"
    ).run();
  }

  await env.DB.prepare(`
    UPDATE sessions
    SET created_at = CURRENT_TIMESTAMP
    WHERE created_at IS NULL OR created_at = ''
  `).run();
}

function bangladeshDateKey(value = new Date()) {
  const date = value instanceof Date
    ? value
    : new Date(value);

  if (!Number.isFinite(date.getTime())) {
    return "";
  }

  const parts = new Intl.DateTimeFormat(
    "en-CA",
    {
      timeZone: "Asia/Dhaka",
      year: "numeric",
      month: "2-digit",
      day: "2-digit"
    }
  ).formatToParts(date);

  const get = key =>
    parts.find(x => x.type === key)?.value;

  return `${get("year")}-${get("month")}-${get("day")}`;
}

function banglaDate(value) {
  if (!value) {
    return "প্রকাশের সময় পাওয়া যায়নি";
  }

  const date = new Date(value);

  if (!Number.isFinite(date.getTime())) {
    return "প্রকাশের সময় পাওয়া যায়নি";
  }

  return new Intl.DateTimeFormat(
    "bn-BD",
    {
      timeZone: "Asia/Dhaka",
      day: "numeric",
      month: "long",
      year: "numeric",
      hour: "numeric",
      minute: "2-digit",
      hour12: true
    }
  ).format(date) + " (বাংলাদেশ সময়)";
}

async function rateLimit(req, env, action = "auth") {
  const ip =
    req.headers.get("CF-Connecting-IP") ||
    "unknown";

  const key = await hash(action + ":" + ip);
  const now = Date.now();
  const cutoff = now - 15 * 60 * 1000;

  const row = await env.DB.prepare(`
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
    cutoff,
    cutoff,
    now
  ).first();

  return (row?.attempts || 0) <= 10;
}

async function createSession(env, user) {
  const token =
    crypto.randomUUID() +
    crypto.randomUUID();

  await env.DB.prepare(`
    INSERT INTO sessions(
      token_hash,
      user_id,
      expires_at
    )
    VALUES(?, ?, datetime('now','+30 days'))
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
  `).bind(
    await hash(token)
  ).first();

  if (!session) return null;

  return env.DB.prepare(`
    SELECT id, email, name
    FROM users
    WHERE id = ?
  `).bind(
    session.user_id
  ).first();
}

async function isAdmin(user, env) {
  if (!user) return false;

  const emails = String(
    env.ADMIN_EMAILS || ""
  )
    .split(",")
    .map(x => x.trim().toLowerCase())
    .filter(Boolean);

  if (
    emails.includes(
      String(user.email || "").toLowerCase()
    )
  ) {
    return true;
  }

  const row = await env.DB.prepare(`
    SELECT role
    FROM user_roles
    WHERE user_id = ?
  `).bind(user.id).first();

  return row?.role === "admin";
}

async function audit(
  env,
  user,
  action,
  target = "",
  details = {}
) {
  try {
    await env.DB.prepare(`
      INSERT INTO audit_logs(
        id,
        actor_user_id,
        action,
        target,
        details
      )
      VALUES(?, ?, ?, ?, ?)
    `).bind(
      crypto.randomUUID(),
      user?.id || null,
      String(action).slice(0, 100),
      String(target).slice(0, 300),
      JSON.stringify(details).slice(0, 4000)
    ).run();
  } catch (error) {
    console.error(
      "AUDIT_WRITE_FAILED",
      error?.message
    );
  }
}

function textOf(result) {
  if (typeof result === "string") {
    return result.trim();
  }

  if (!result || typeof result !== "object") {
    return "";
  }

  const values = [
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

  for (const value of values) {
    if (
      typeof value === "string" &&
      value.trim()
    ) {
      return value.trim();
    }

    if (Array.isArray(value)) {
      const text = value
        .map(x =>
          typeof x === "string"
            ? x
            : x?.text || x?.content || ""
        )
        .join("")
        .trim();

      if (text) return text;
    }
  }

  return "";
}

async function requireAI(env) {
  if (!env.AI) {
    throw new Error(
      "Workers AI binding পাওয়া যায়নি"
    );
  }
}

async function askAI(env, prompt, extra = "") {
  await requireAI(env);

  const system =
    `তুমি Bangladesh AI। ` +
    `সহজ, পরিষ্কার ও স্বাভাবিক বাংলায় উত্তর দেবে। ` +
    `ব্যবহারকারী ইংরেজি চাইলে ইংরেজিতে দেবে। ` +
    `নিজেকে ChatGPT বলবে না। ` +
    `ব্যক্তিগত তথ্য অনুমান বা বানাবে না। ` +
    `সংরক্ষিত তথ্য না থাকলে বলবে যে ` +
    `নির্ভরযোগ্য ব্যক্তিগত তথ্য নেই। ` +
    `প্রতিষ্ঠাতা সম্পর্কে সরাসরি জিজ্ঞেস করলে ` +
    `বলবে: Ekrami Ahmed (Antor)। ` +
    `নিজে থেকে প্রতিষ্ঠাতার নাম বলবে না। ` +
    `অজানা তথ্য অজানা বলবে। ` +
    `গণিত ও হিসাব ধাপে ধাপে করবে এবং ` +
    `শেষে ফল যাচাই করবে। ${extra}`;

  const messages = [
    {
      role: "system",
      content: system
    },
    {
      role: "user",
      content: String(prompt || "")
        .slice(0, MAX_CHAT_CHARS)
    }
  ];

  let lastError;

  for (
    const model of [MODEL, FALLBACK_MODEL]
  ) {
    try {
      const result = await env.AI.run(
        model,
        {
          messages,
          max_tokens: 4096
        }
      );

      const answer = textOf(result);

      if (answer) return answer;

      lastError = new Error(
        "AI থেকে খালি উত্তর এসেছে"
      );
    } catch (error) {
      lastError = error;
    }
  }

  throw new Error(
    "AI মডেল বর্তমানে সাড়া দিচ্ছে না: " +
    String(lastError?.message || "")
  );
}

// -----------------------------
// WEB SEARCH
// -----------------------------

function decodeHTML(value) {
  return String(value || "")
    .replace(
      /<!\[CDATA\[([\s\S]*?)\]\]>/g,
      "$1"
    )
    .replace(
      /<script[\s\S]*?<\/script>/gi,
      ""
    )
    .replace(
      /<style[\s\S]*?<\/style>/gi,
      ""
    )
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
  const safeTag = tag.replace(
    /[.*+?^${}()|[\]\\]/g,
    "\\$&"
  );

  const match = item.match(
    new RegExp(
      "<(?:[a-z0-9_-]+:)?" +
      safeTag +
      "(?:\\s[^>]*)?>([\\s\\S]*?)</" +
      "(?:[a-z0-9_-]+:)?" +
      safeTag +
      "\\s*>",
      "i"
    )
  );

  return decodeHTML(match?.[1] || "");
}

function cleanURL(value) {
  if (!value) return "";

  try {
    let url = new URL(
      value,
      "https://duckduckgo.com"
    );

    const target =
      url.searchParams.get("uddg") ||
      url.searchParams.get("url");

    if (target) {
      try {
        url = new URL(target);
      } catch {}
    }

    if (
      !["http:", "https:"]
        .includes(url.protocol)
    ) {
      return "";
    }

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

function isLatestQuery(query) {
  return [
    "আজ",
    "আজকের",
    "সর্বশেষ",
    "সাম্প্রতিক",
    "গত ২৪",
    "today",
    "latest",
    "breaking",
    "recent",
    "২৪ ঘণ্টা"
  ].some(x =>
    String(query || "")
      .toLowerCase()
      .includes(x)
  );
}

function isTodayQuery(query) {
  return [
    "আজ",
    "আজকের",
    "today"
  ].some(x =>
    String(query || "")
      .toLowerCase()
      .includes(x)
  );
}

function isNewsQuery(query) {
  return [
    "খবর",
    "সংবাদ",
    "news",
    "breaking",
    "headline",
    "শিরোনাম"
  ].some(x =>
    String(query || "")
      .toLowerCase()
      .includes(x)
  );
}

function isBangladeshQuery(query) {
  return [
    "বাংলাদেশ",
    "দেশের",
    "ঢাকা",
    "বরিশাল",
    "ভোলা",
    "চট্টগ্রাম",
    "খুলনা",
    "রাজশাহী",
    "সিলেট",
    "রংপুর",
    "bangladesh",
    "dhaka",
    "bhola"
  ].some(x =>
    String(query || "")
      .toLowerCase()
      .includes(x)
  );
}

function newsTimestamp(value) {
  if (!value) return NaN;

  const timestamp = Date.parse(value);

  if (Number.isFinite(timestamp)) {
    return timestamp;
  }

  const match = String(value).match(
    /^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/
  );

  return match
    ? Date.UTC(
        +match[1],
        +match[2] - 1,
        +match[3],
        +match[4],
        +match[5],
        +match[6]
      )
    : NaN;
}

function normalizeTitle(title) {
  return String(title || "")
    .toLowerCase()
    .replace(
      /\s+-\s+[^-]{2,60}$/,
      ""
    )
    .replace(
      /[^\p{L}\p{N}\s]/gu,
      " "
    )
    .replace(/\s+/g, " ")
    .trim();
}

function isDuplicate(a, b) {
  if (a.url === b.url) return true;

  const x = normalizeTitle(a.title);
  const y = normalizeTitle(b.title);

  return Boolean(
    x &&
    y &&
    (
      x === y ||
      (
        x.length > 20 &&
        y.length > 20 &&
        (
          x.includes(y) ||
          y.includes(x)
        )
      )
    )
  );
}

function safeDomainList(value) {
  return String(value || "")
    .split(/[;,\s]+/)
    .map(x =>
      x.trim()
        .toLowerCase()
        .replace(/^https?:\/\//, "")
        .replace(/\/$/, "")
    )
    .filter(x =>
      /^(?:[a-z0-9-]+\.)*[a-z0-9-]+\.[a-z]{2,}$/i
        .test(x)
    )
    .slice(0, 20);
}

async function rssSearch(
  url,
  source,
  max = 15
) {
  const result = await fetch(url, {
    headers: {
      "User-Agent":
        "Mozilla/5.0 BangladeshAI/11.3",
      "Accept":
        "application/rss+xml, application/atom+xml, application/xml, text/xml"
    },
    signal: AbortSignal.timeout(12000)
  });

  if (!result.ok) {
    throw new Error(
      source + " HTTP " + result.status
    );
  }

  const xml = await result.text();
  const output = [];

  for (
    const match of xml.matchAll(
      /<item\b[^>]*>([\s\S]*?)<\/item>/gi
    )
  ) {
    const item = match[1];

    const entry = {
      title: xmlValue(item, "title"),
      url: cleanURL(
        xmlValue(item, "link")
      ),
      snippet: xmlValue(
        item,
        "description"
      ).slice(0, 700),
      source,
      publishedAt:
        xmlValue(item, "pubDate") ||
        xmlValue(item, "published") ||
        xmlValue(item, "updated") ||
        null
    };

    if (
      relevant(entry) &&
      !output.some(x => x.url === entry.url)
    ) {
      output.push(entry);
    }

    if (output.length >= max) break;
  }

  if (output.length < max) {
    for (
      const match of xml.matchAll(
        /<entry\b[^>]*>([\s\S]*?)<\/entry>/gi
      )
    ) {
      const item = match[1];

      const link = item.match(
        /<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i
      );

      const entry = {
        title: xmlValue(item, "title"),
        url: cleanURL(link?.[1] || ""),
        snippet: xmlValue(
          item,
          "summary"
        ).slice(0, 700),
        source,
        publishedAt:
          xmlValue(item, "published") ||
          xmlValue(item, "updated") ||
          null
      };

      if (
        relevant(entry) &&
        !output.some(x => x.url === entry.url)
      ) {
        output.push(entry);
      }

      if (output.length >= max) break;
    }
  }

  return output;
}

async function duckSearch(query) {
  const endpoints = [
    "https://html.duckduckgo.com/html/?q=",
    "https://lite.duckduckgo.com/lite/?q="
  ];

  const output = [];

  for (const endpoint of endpoints) {
    try {
      const result = await fetch(
        endpoint + encodeURIComponent(query),
        {
          headers: {
            "User-Agent":
              "Mozilla/5.0",
            "Accept": "text/html"
          },
          signal: AbortSignal.timeout(10000)
        }
      );

      if (!result.ok) continue;

      const html = await result.text();

      for (
        const match of html.matchAll(
          /<a\b[^>]*href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/gi
        )
      ) {
        const title = decodeHTML(match[2]);
        const url = cleanURL(match[1]);

        const entry = {
          title,
          url,
          snippet: "",
          source: "DuckDuckGo",
          publishedAt: null
        };

        if (!relevant(entry)) continue;

        if (
          /duckduckgo\.com\/(about|settings|privacy|feedback)/i
            .test(url)
        ) {
          continue;
        }

        if (
          !output.some(x => x.url === url)
        ) {
          output.push(entry);
        }

        if (output.length >= 15) break;
      }

      if (output.length) break;
    } catch {}
  }

  return output;
}

async function gdeltSearch(query) {
  const url = new URL(
    "https://api.gdeltproject.org/api/v2/doc/doc"
  );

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
    throw new Error(
      "GDELT HTTP " + result.status
    );
  }

  const data = await result.json();

  return (data.articles || [])
    .map(x => ({
      title: x.title || "",
      url: cleanURL(x.url),
      snippet: "",
      source: x.domain || "GDELT",
      publishedAt: x.seendate || null
    }))
    .filter(relevant);
}

function filterResults(
  items,
  query,
  category = "general",
  filters = {}
) {
  const domains =
    safeDomainList(filters.domains);

  const from = filters.dateFrom
    ? Date.parse(
        filters.dateFrom + "T00:00:00Z"
      )
    : NaN;

  const to = filters.dateTo
    ? Date.parse(
        filters.dateTo + "T23:59:59Z"
      )
    : NaN;

  const strictTime =
    category === "news" &&
    isLatestQuery(query);

  const today =
    category === "news" &&
    isTodayQuery(query);

  const now = Date.now();
  const output = [];

  for (const item of items) {
    if (!relevant(item)) continue;

    const timestamp =
      newsTimestamp(item.publishedAt);

    if (domains.length) {
      try {
        const hostname = new URL(
          item.url
        ).hostname.toLowerCase();

        if (
          !domains.some(
            domain =>
              hostname === domain ||
              hostname.endsWith("." + domain)
          )
        ) {
          continue;
        }
      } catch {
        continue;
      }
    }

    if (
      Number.isFinite(from) &&
      (
        !Number.isFinite(timestamp) ||
        timestamp < from
      )
    ) {
      continue;
    }

    if (
      Number.isFinite(to) &&
      (
        !Number.isFinite(timestamp) ||
        timestamp > to
      )
    ) {
      continue;
    }

    if (
      strictTime &&
      (
        !Number.isFinite(timestamp) ||
        timestamp > now + 300000 ||
        now - timestamp > 86400000
      )
    ) {
      continue;
    }

    if (
      today &&
      (
        !Number.isFinite(timestamp) ||
        bangladeshDateKey(timestamp) !==
        bangladeshDateKey()
      )
    ) {
      continue;
    }

    if (
      output.some(x =>
        isDuplicate(x, item)
      )
    ) {
      continue;
    }

    output.push({
      ...item,
      timestamp:
        Number.isFinite(timestamp)
          ? timestamp
          : null,
      publishedBangla:
        Number.isFinite(timestamp)
          ? banglaDate(timestamp)
          : "প্রকাশের সময় যাচাই করা যায়নি"
    });
  }

  if (category === "news") {
    output.sort(
      (a, b) =>
        (b.timestamp || 0) -
        (a.timestamp || 0)
    );
  }

  return output;
}

async function searchWeb(
  query,
  category = "general",
  filters = {}
) {
  const original = String(query || "");
  const bangladesh =
    isBangladeshQuery(original);

  let searchQuery = original;

  if (
    category === "jobs" &&
    !bangladesh
  ) {
    searchQuery +=
      " Bangladesh চাকরি নিয়োগ";
  }

  if (
    category === "news" &&
    isLatestQuery(original)
  ) {
    searchQuery += " when:1d";
  }

  const providers = [
    [
      "DuckDuckGo",
      () => duckSearch(searchQuery)
    ],
    [
      "Google News",
      () => rssSearch(
        "https://news.google.com/rss/search?" +
        new URLSearchParams({
          q: searchQuery,
          hl: bangladesh ? "bn" : "en-US",
          gl: bangladesh ? "BD" : "US",
          ceid: bangladesh ? "BD:bn" : "US:en"
        }),
        "Google News"
      )
    ]
  ];

  if (category === "news") {
    providers.push([
      "Bing News",
      () => rssSearch(
        "https://www.bing.com/news/search?format=rss&q=" +
        encodeURIComponent(searchQuery),
        "Bing News"
      )
    ]);
  }

  const settled = await Promise.allSettled(
    providers.map(x => x[1]())
  );

  const raw = [];
  const errors = [];

  settled.forEach((result, index) => {
    if (result.status === "fulfilled") {
      raw.push(...result.value);
    } else {
      errors.push(
        providers[index][0] +
        ": " +
        String(
          result.reason?.message ||
          result.reason
        )
      );
    }
  });

  let results = filterResults(
    raw,
    original,
    category,
    filters
  );

  if (
    category === "news" &&
    results.length < 5
  ) {
    try {
      const extra = await gdeltSearch(
        bangladesh
          ? "Bangladesh"
          : original
      );

      results = filterResults(
        [...raw, ...extra],
        original,
        category,
        filters
      );
    } catch (error) {
      errors.push(
        "GDELT: " +
        String(error?.message || error)
      );
    }
  }

  return {
    results: results.slice(0, 15),
    errors,
    checkedProviders: providers.length
  };
}

function formatResults(
  results,
  count = 5
) {
  const selected = results.slice(0, count);

  if (!selected.length) {
    return (
      "সার্চ উৎস থেকে যাচাইযোগ্য ফলাফল " +
      "পাওয়া যায়নি। কোনো তথ্য বা তারিখ " +
      "বানিয়ে দেখানো হচ্ছে না।"
    );
  }

  return selected
    .map(
      (item, index) =>
        `${index + 1}. ${item.title}\n` +
        `উৎস: ${item.source}\n` +
        `প্রকাশ: ${item.publishedBangla}\n` +
        (
          item.snippet
            ? `সংক্ষেপ: ${item.snippet}\n`
            : ""
        ) +
        `লিংক: ${item.url}`
    )
    .join("\n\n");
}

// -----------------------------
// FILE HELPERS
// -----------------------------

function b64Bytes(data) {
  const raw = String(data || "")
    .replace(/^data:[^,]*,/, "");

  const binary = atob(raw);
  const bytes = new Uint8Array(
    binary.length
  );

  for (let i = 0; i < binary.length; i++) {
    bytes[i] = binary.charCodeAt(i);
  }

  return bytes;
}

function bytesToDataURL(
  bytes,
  mime = "image/png"
) {
  let binary = "";

  for (
    let i = 0;
    i < bytes.length;
    i += 0x8000
  ) {
    binary += String.fromCharCode(
      ...bytes.subarray(i, i + 0x8000)
    );
  }

  return (
    "data:" +
    mime +
    ";base64," +
    btoa(binary)
  );
}

function paidEnabled(env) {
  return String(
    env.PAID_FEATURES_ENABLED || ""
  ).toLowerCase() === "true";
}

async function readUsage(
  req,
  env,
  user
) {
  const ip =
    req.headers.get("CF-Connecting-IP") ||
    "unknown";

  const identity =
    user?.id || await hash(ip);

  const day = bangladeshDateKey();
  const key = identity + ":" + day;

  const row = await env.DB.prepare(`
    SELECT used
    FROM usage_daily
    WHERE usage_key = ?
    AND day = ?
  `).bind(key, day).first();

  const used = row?.used || 0;

  return {
    used,
    limit: FREE_DAILY_LIMIT,
    allowed: used < FREE_DAILY_LIMIT
  };
}

async function consumeUsage(
  req,
  env,
  user
) {
  const ip =
    req.headers.get("CF-Connecting-IP") ||
    "unknown";

  const identity =
    user?.id || await hash(ip);

  const day = bangladeshDateKey();
  const key = identity + ":" + day;

  await env.DB.prepare(`
    INSERT OR IGNORE INTO usage_daily(
      usage_key,
      used,
      day
    )
    VALUES(?, 0, ?)
  `).bind(key, day).run();

  const row = await env.DB.prepare(`
    UPDATE usage_daily
    SET used = used + 1
    WHERE usage_key = ?
    AND day = ?
    AND used < ?
    RETURNING used
  `).bind(
    key,
    day,
    FREE_DAILY_LIMIT
  ).first();

  if (!row) {
    const current = await readUsage(
      req,
      env,
      user
    );

    return {
      ...current,
      allowed: false
    };
  }

  return {
    used: row.used,
    limit: FREE_DAILY_LIMIT,
    allowed: true
  };
}

async function configuredProvider(
  env,
  urlKey,
  keyKey,
  payload,
  timeout = 90000
) {
  const endpoint = String(
    env[urlKey] || ""
  ).trim();

  const secret = String(
    env[keyKey] || ""
  ).trim();

  if (!endpoint || !secret) {
    return { configured: false };
  }

  let url;

  try {
    url = new URL(endpoint);
  } catch {
    throw new Error(
      urlKey + " সঠিক URL নয়"
    );
  }

  if (url.protocol !== "https:") {
    throw new Error(
      urlKey + " অবশ্যই HTTPS হতে হবে"
    );
  }

  const result = await fetch(url.href, {
    method: "POST",
    headers: {
      "Content-Type": "application/json",
      "Authorization": "Bearer " + secret
    },
    body: JSON.stringify(payload),
    signal: AbortSignal.timeout(timeout)
  });

  const raw = await result.text();
  let data;

  try {
    data = JSON.parse(raw);
  } catch {
    data = {
      text: raw.slice(0, 4000)
    };
  }

  if (!result.ok) {
    throw new Error(
      "Provider HTTP " +
      result.status +
      ": " +
      String(
        data.error ||
        data.message ||
        raw
      ).slice(0, 500)
    );
  }

  return {
    configured: true,
    data
  };
}

// -----------------------------
// MAIN WORKER
// -----------------------------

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
      version: "11.3",
      database: Boolean(env.DB),
      workersAI: Boolean(env.AI),
      paidFeaturesEnabled: paidEnabled(env),
      searchProviders: [
        "Google News",
        "Bing News",
        "DuckDuckGo",
        "GDELT"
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
        "Image Understanding",
        "Account Sessions",
        "Privacy Consent",
        "Data Export Request",
        "Organization Basics",
        "Admin Health"
      ]
    });
  }

  if (
    path === "/v1/research" &&
    method === "POST"
  ) {
    try {
      const body = await readJSON(req);

      const query = String(
        body.query ||
        body.question ||
        body.prompt ||
        ""
      ).trim();

      if (!query) {
        return response({
          success: false,
          error: "সার্চ করার প্রশ্ন লিখুন"
        }, 400);
      }

      if (query.length > 500) {
        return response({
          success: false,
          error:
            "সার্চ প্রশ্ন ৫০০ অক্ষরের মধ্যে দিন"
        }, 400);
      }

      const category =
        body.category === "jobs"
          ? "jobs"
          : (
              body.category === "news" ||
              isNewsQuery(query)
            )
            ? "news"
            : "general";

      const filters = {
        dateFrom: String(
          body.dateFrom || ""
        ),
        dateTo: String(
          body.dateTo || ""
        ),
        domains: String(
          body.domains || ""
        )
      };

      if (
        filters.dateFrom &&
        !/^\d{4}-\d{2}-\d{2}$/
          .test(filters.dateFrom)
      ) {
        return response({
          success: false,
          error: "তারিখের format সঠিক নয়"
        }, 400);
      }

      if (
        filters.dateTo &&
        !/^\d{4}-\d{2}-\d{2}$/
          .test(filters.dateTo)
      ) {
        return response({
          success: false,
          error: "তারিখের format সঠিক নয়"
        }, 400);
      }

      const search = await searchWeb(
        query,
        category,
        filters
      );

      const items = search.results || [];
      let answer;

      if (!items.length) {
        answer =
          "দুঃখিত, সার্চ উৎস থেকে যাচাইযোগ্য " +
          "ফলাফল পাওয়া যায়নি। কোনো তথ্য " +
          "বা তারিখ বানিয়ে দেখানো হচ্ছে না।";
      } else if (
        category === "news" ||
        category === "jobs"
      ) {
        answer = formatResults(items, 10);
      } else {
        const sources = items
          .slice(0, 10)
          .map(
            (item, index) =>
              `${index + 1}. ${item.title}\n` +
              `উৎস: ${item.source}\n` +
              `লিংক: ${item.url}\n` +
              `${item.snippet || ""}`
          )
          .join("\n\n");

        try {
          answer = await askAI(
            env,
            `প্রশ্ন: ${query}\n\n` +
            `সার্চ ফলাফল:\n${sources}`,
            `শুধু প্রদত্ত সার্চ ফলাফলের তথ্য ব্যবহার করবে। ` +
            `তথ্য, তারিখ, গবেষণা বা উৎস বানাবে না। ` +
            `গবেষণামূলক উত্তরে তথ্যের সীমাবদ্ধতা বলবে ` +
            `এবং ব্যবহার করা উৎসের সরাসরি লিংক দেবে।`
          );

          answer +=
            "\n\nসার্চ উৎস:\n" +
            formatResults(
              items.slice(0, 10),
              10
            );
        } catch {
          answer = formatResults(items, 10);
        }
      }

      return response({
        success: true,
        answer,
        results: items,
        providerCount:
          [...new Set(
            items.map(x => x.source)
          )].length,
        checkedProviders:
          search.checkedProviders,
        searchErrors:
          search.errors || [],
        bangladeshTime:
          new Date().toLocaleString(
            "bn-BD",
            { timeZone: "Asia/Dhaka" }
          )
      });
    } catch (error) {
      console.error(
        "RESEARCH_ERROR",
        error
      );

      return response({
        success: false,
        answer:
          "Live Web Search এই মুহূর্তে " +
          "কাজ করছে না। কিছুক্ষণ পরে আবার " +
          "চেষ্টা করুন।",
        results: [],
        error: String(
          error?.message || error
        )
      }, error.status || 502);
    }
  }

  if (!env.DB) {
    return response({
      error: "D1 DB binding পাওয়া যায়নি"
    }, 500);
  }

  if (!env.AI) {
    return response({
      error: "Workers AI binding পাওয়া যায়নি"
    }, 500);
  }

  await ensureTables(env);

  // -----------------------------
  // PLAN
  // -----------------------------

  if (
    path === "/v1/plan" &&
    ["GET", "POST"].includes(method)
  ) {
    const user = await getUser(req, env);
    const usage = await readUsage(
      req,
      env,
      user
    );

    return response({
      success: true,
      currency: "BDT",
      free: {
        dailyLimit: usage.limit,
        used: usage.used,
        remaining: Math.max(
          0,
          usage.limit - usage.used
        )
      },
      paid: {
        enabled: paidEnabled(env),
        requiresExplicitConfirmation: true,
        paymentGatewayConnected: Boolean(
          env.PAYMENT_API_URL &&
          env.PAYMENT_API_KEY
        )
      }
    });
  }

  // -----------------------------
  // ACCOUNT STATUS
  // -----------------------------

  if (
    path === "/v1/auth/sessions" &&
    method === "GET"
  ) {
    const user = await getUser(req, env);

    if (!user) {
      return response({
        error: "Login required"
      }, 401);
    }

    const rows = await env.DB.prepare(`
      SELECT
        token_hash,
        expires_at,
        created_at
      FROM sessions
      WHERE user_id = ?
      AND expires_at > datetime('now')
      ORDER BY created_at DESC
    `).bind(user.id).all();

    const token = getToken(req);
    const currentHash = token
      ? await hash(token)
      : "";

    return response({
      success: true,
      sessions: (rows.results || [])
        .map(x => ({
          current:
            x.token_hash === currentHash,
          expiresAt: x.expires_at,
          createdAt: x.created_at
        }))
    });
  }

  if (
    path === "/v1/auth/mfa/status" &&
    method === "GET"
  ) {
    const user = await getUser(req, env);

    if (!user) {
      return response({
        error: "Login required"
      }, 401);
    }

    const row = await env.DB.prepare(`
      SELECT mfa_enabled
      FROM user_settings
      WHERE user_id = ?
    `).bind(user.id).first();

    return response({
      success: true,
      enabled: Boolean(row?.mfa_enabled),
      available: false,
      message:
        "MFA provider এখনো configure করা হয়নি।"
    });
  }

  if (
    path === "/v1/organizations/me" &&
    method === "GET"
  ) {
    const user = await getUser(req, env);

    if (!user) {
      return response({
        error: "Login required"
      }, 401);
    }

    const rows = await env.DB.prepare(`
      SELECT o.id, o.name, m.role
      FROM memberships m
      JOIN organizations o
      ON o.id = m.org_id
      WHERE m.user_id = ?
    `).bind(user.id).all();

    return response({
      success: true,
      organizations: rows.results || []
    });
  }

  if (
    path === "/v1/organizations/usage" &&
    method === "GET"
  ) {
    const user = await getUser(req, env);

    if (!user) {
      return response({
        error: "Login required"
      }, 401);
    }

    const rows = await env.DB.prepare(`
      SELECT o.id, o.name, m.role
      FROM memberships m
      JOIN organizations o
      ON o.id = m.org_id
      WHERE m.user_id = ?
    `).bind(user.id).all();

    return response({
      success: true,
      organizations:
        (rows.results || []).map(x => ({
          id: x.id,
          name: x.name,
          role: x.role,
          usageReportingConfigured: false
        }))
    });
  }

  // -----------------------------
  // ADMIN SECURITY
  // -----------------------------

  if (
    path === "/v1/admin/health" &&
    method === "GET"
  ) {
    const user = await getUser(req, env);

    if (!(await isAdmin(user, env))) {
      return response({
        error: "Admin permission required"
      }, 403);
    }

    return response({
      success: true,
      app: "Bangladesh AI",
      version: "11.3",
      database: Boolean(env.DB),
      workersAI: Boolean(env.AI),
      ocrConfigured: Boolean(
        env.OCR_API_URL &&
        env.OCR_API_KEY
      ),
      imageEditConfigured: Boolean(
        env.IMAGE_EDIT_API_URL &&
        env.IMAGE_EDIT_API_KEY
      ),
      videoConfigured: Boolean(
        env.VIDEO_API_URL &&
        env.VIDEO_API_KEY
      ),
      voiceConfigured: Boolean(
        env.VOICE_API_URL &&
        env.VOICE_API_KEY
      ),
      paymentConfigured: Boolean(
        env.PAYMENT_API_URL &&
        env.PAYMENT_API_KEY
      ),
      paidFeaturesEnabled: paidEnabled(env)
    });
  }

  if (
    path === "/v1/admin/dashboard" &&
    method === "GET"
  ) {
    const user = await getUser(req, env);

    if (!(await isAdmin(user, env))) {
      return response({
        error: "Admin permission required"
      }, 403);
    }

    const users = await env.DB.prepare(`
      SELECT COUNT(*) AS total
      FROM users
    `).first();

    const requests = await env.DB.prepare(`
      SELECT COUNT(*) AS pending
      FROM data_requests
      WHERE status = 'pending'
    `).first();

    return response({
      success: true,
      users: users?.total || 0,
      pendingDataRequests:
        requests?.pending || 0,
      providers: {
        workersAI: Boolean(env.AI),
        ocr: Boolean(
          env.OCR_API_URL &&
          env.OCR_API_KEY
        ),
        imageEdit: Boolean(
          env.IMAGE_EDIT_API_URL &&
          env.IMAGE_EDIT_API_KEY
        ),
        video: Boolean(
          env.VIDEO_API_URL &&
          env.VIDEO_API_KEY
        ),
        payment: Boolean(
          env.PAYMENT_API_URL &&
          env.PAYMENT_API_KEY
        )
      }
    });
  }

  if (
    path === "/v1/admin/audit-logs" &&
    method === "GET"
  ) {
    const user = await getUser(req, env);

    if (!(await isAdmin(user, env))) {
      return response({
        error: "Admin permission required"
      }, 403);
    }

    const rows = await env.DB.prepare(`
      SELECT
        action,
        target,
        details,
        created_at
      FROM audit_logs
      ORDER BY created_at DESC
      LIMIT 100
    `).all();

    return response({
      success: true,
      logs: rows.results || []
    });
  }

  if (
    path === "/v1/billing/portal" &&
    method === "GET"
  ) {
    const user = await getUser(req, env);

    if (!user) {
      return response({
        error: "Login required"
      }, 401);
    }

    if (
      !paidEnabled(env) ||
      !env.PAYMENT_API_URL ||
      !env.PAYMENT_API_KEY
    ) {
      return response({
        success: false,
        error:
          "Payment Gateway configure করা হয়নি; " +
          "কোনো payment নেওয়া হচ্ছে না।"
      }, 501);
    }

    return response({
      success: false,
      error:
        "নির্দিষ্ট Payment Provider-এর " +
        "checkout contract configure করতে হবে।"
    }, 501);
  }

  // -----------------------------
  // EMAIL / PASSWORD LOGIN
  // -----------------------------

  if (
    [
      "/v1/auth/signup",
      "/v1/auth/login",
      "/api/auth/signup",
      "/api/auth/login"
    ].includes(path)
  ) {
    if (method !== "POST") {
      return response({
        error: "Method not allowed"
      }, 405);
    }

    if (
      !(await rateLimit(req, env))
    ) {
      return response({
        error:
          "অনেকবার চেষ্টা করেছেন। " +
          "১৫ মিনিট পরে চেষ্টা করুন।"
      }, 429);
    }

    const body = await readJSON(req);

    const email = String(
      body.email || ""
    ).trim().toLowerCase();

    const password = String(
      body.password || ""
    );

    if (
      email.length > 254 ||
      !EMAIL_RE.test(email)
    ) {
      return response({
        error: "সঠিক Email দিন"
      }, 400);
    }

    if (
      password.length < 8 ||
      password.length > 128
    ) {
      return response({
        error:
          "Password ৮ থেকে ১২৮ অক্ষরের হতে হবে"
      }, 400);
    }

    const old = await env.DB.prepare(`
      SELECT
        id,
        email,
        name,
        password_hash
      FROM users
      WHERE email = ?
    `).bind(email).first();

    if (path.endsWith("/signup")) {
      if (old) {
        return response({
          error:
            "এই Email দিয়ে account আছে"
        }, 409);
      }

      const salt = crypto.randomUUID();

      const digest = await passwordHash(
        password,
        salt
      );

      const user = {
        id: crypto.randomUUID(),
        email,
        name: String(
          body.name ||
          email.split("@")[0]
        ).slice(0, 100)
      };

      await env.DB.prepare(`
        INSERT INTO users(
          id,
          email,
          name,
          password_hash
        )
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

    const [salt, stored] =
      old.password_hash.split(":");

    if (
      !salt ||
      !stored ||
      !sameHash(
        await passwordHash(
          password,
          salt
        ),
        stored
      )
    ) {
      return response({
        error: "Email অথবা Password ভুল"
      }, 401);
    }

    return createSession(env, old);
  }

  // -----------------------------
  // GOOGLE LOGIN
  // -----------------------------

  if (
    [
      "/api/auth/google",
      "/v1/auth/google"
    ].includes(path) &&
    method === "POST"
  ) {
    const body = await readJSON(req);

    if (!body.credential) {
      return response({
        error: "Google credential missing"
      }, 400);
    }

    const verification = await fetch(
      "https://oauth2.googleapis.com/tokeninfo?id_token=" +
      encodeURIComponent(body.credential),
      {
        signal: AbortSignal.timeout(12000)
      }
    );

    if (!verification.ok) {
      return response({
        error: "Invalid Google login"
      }, 401);
    }

    const google = await verification.json();

    if (
      google.aud !== GOOGLE_CLIENT_ID ||
      String(google.email_verified) !==
        "true" ||
      !google.sub ||
      !google.email
    ) {
      return response({
        error: "Google verification failed"
      }, 401);
    }

    const email =
      google.email.toLowerCase();

    const old = await env.DB.prepare(`
      SELECT
        id,
        email,
        name,
        password_hash
      FROM users
      WHERE email = ?
    `).bind(email).first();

    let user;

    if (old) {
      user = {
        id: old.id,
        email,
        name:
          google.name ||
          old.name ||
          email
      };

      await env.DB.prepare(`
        UPDATE users
        SET name = ?
        WHERE id = ?
      `).bind(
        user.name,
        user.id
      ).run();
    } else {
      user = {
        id: google.sub,
        email,
        name: google.name || email
      };

      await env.DB.prepare(`
        INSERT INTO users(id, email, name)
        VALUES(?, ?, ?)
      `).bind(
        user.id,
        email,
        user.name
      ).run();
    }

    return createSession(env, user);
  }

  if (
    [
      "/api/auth/me",
      "/v1/auth/me"
    ].includes(path) &&
    method === "GET"
  ) {
    const user = await getUser(req, env);

    return user
      ? response({
          success: true,
          user
        })
      : response({
          error: "Not logged in"
        }, 401);
  }

  if (
    [
      "/api/auth/logout",
      "/v1/auth/logout"
    ].includes(path) &&
    method === "POST"
  ) {
    const token = getToken(req);

    if (token) {
      await env.DB.prepare(`
        DELETE FROM sessions
        WHERE token_hash = ?
      `).bind(
        await hash(token)
      ).run();
    }

    return response({
      success: true,
      message: "Logout হয়েছে"
    });
  }

  // -----------------------------
  // MEMORY
  // -----------------------------

  if (
    [
      "/api/memory",
      "/v1/memory"
    ].includes(path)
  ) {
    const user = await getUser(req, env);

    if (!user) {
      return response({
        error: "Login required"
      }, 401);
    }

    if (method === "GET") {
      const rows = await env.DB.prepare(`
        SELECT
          memory_key,
          memory_value,
          updated_at
        FROM memories
        WHERE user_id = ?
        ORDER BY updated_at DESC
      `).bind(user.id).all();

      return response({
        success: true,
        memories: rows.results || []
      });
    }

    if (method === "POST") {
      const body = await readJSON(req);

      const key = String(
        body.key || ""
      ).trim();

      const value =
        typeof body.value === "string"
          ? body.value.trim()
          : "";

      if (!key || !value) {
        return response({
          error: "key and value required"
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
          memory_value =
            excluded.memory_value,
          updated_at =
            CURRENT_TIMESTAMP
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
      const body = await readJSON(req)
        .catch(() => ({}));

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

  if (method !== "POST") {
    return response({
      error: "Endpoint not found",
      path
    }, 404);
  }

  const body = await readJSON(req);

  // -----------------------------
  // ACCOUNT SECURITY
  // -----------------------------

  if (
    path ===
    "/v1/auth/sessions/revoke-others"
  ) {
    const user = await getUser(req, env);

    if (!user) {
      return response({
        error: "Login required"
      }, 401);
    }

    const token = getToken(req);

    if (!token) {
      return response({
        error: "Current session missing"
      }, 401);
    }

    await env.DB.prepare(`
      DELETE FROM sessions
      WHERE user_id = ?
      AND token_hash <> ?
    `).bind(
      user.id,
      await hash(token)
    ).run();

    await audit(
      env,
      user,
      "auth.sessions_revoked",
      "other_sessions"
    );

    return response({
      success: true,
      message:
        "অন্য সব session revoke করা হয়েছে"
    });
  }

  if (
    [
      "/v1/auth/verify-email",
      "/v1/auth/password/reset/confirm",
      "/v1/auth/mfa/enroll",
      "/v1/auth/mfa/verify"
    ].includes(path)
  ) {
    return response({
      success: false,
      error:
        "এই security flow-এর email delivery / " +
        "MFA provider এখনো configure করা হয়নি।"
    }, 501);
  }

  if (
    path ===
    "/v1/auth/password/reset/request"
  ) {
    if (
      !(await rateLimit(
        req,
        env,
        "password-reset"
      ))
    ) {
      return response({
        error:
          "অনেকবার চেষ্টা করেছেন। পরে চেষ্টা করুন।"
      }, 429);
    }

    const email = String(
      body.email || ""
    ).trim().toLowerCase();

    if (!EMAIL_RE.test(email)) {
      return response({
        error: "সঠিক email দিন"
      }, 400);
    }

    if (
      !env.EMAIL_API_URL ||
      !env.EMAIL_API_KEY
    ) {
      return response({
        success: false,
        error:
          "Password recovery-এর জন্য " +
          "EMAIL_API_URL ও EMAIL_API_KEY " +
          "configure করতে হবে।"
      }, 501);
    }

    return response({
      success: false,
      error:
        "Email provider adapter নির্বাচন করা হয়নি; " +
        "password reset email পাঠানো হয়নি।"
    }, 501);
  }

  // -----------------------------
  // PRIVACY
  // -----------------------------

  if (path === "/v1/settings/privacy") {
    const user = await getUser(req, env);

    if (!user) {
      return response({
        error: "Login required"
      }, 401);
    }

    if (body.consent !== true) {
      return response({
        error: "Privacy consent required"
      }, 400);
    }

    const notifications =
      ["all", "security", "none"]
        .includes(body.notifications)
        ? body.notifications
        : "all";

    await env.DB.prepare(`
      INSERT INTO user_settings(
        user_id,
        notifications,
        updated_at
      )
      VALUES(?, ?, CURRENT_TIMESTAMP)

      ON CONFLICT(user_id)
      DO UPDATE SET
        notifications =
          excluded.notifications,
        updated_at =
          CURRENT_TIMESTAMP
    `).bind(
      user.id,
      notifications
    ).run();

    await env.DB.prepare(`
      INSERT INTO consent_records(
        id,
        user_id,
        consent_type,
        consent_version,
        granted
      )
      VALUES(?, ?, ?, ?, 1)
    `).bind(
      crypto.randomUUID(),
      user.id,
      "privacy",
      "1.0"
    ).run();

    await audit(
      env,
      user,
      "privacy.consent",
      "privacy",
      { notifications }
    );

    return response({
      success: true,
      message:
        "Privacy preference সংরক্ষণ হয়েছে"
    });
  }

  if (path === "/v1/account/export") {
    const user = await getUser(req, env);

    if (!user) {
      return response({
        error: "Login required"
      }, 401);
    }

    const [
      memories,
      settings,
      consents
    ] = await Promise.all([
      env.DB.prepare(`
        SELECT
          memory_key,
          memory_value,
          updated_at
        FROM memories
        WHERE user_id = ?
      `).bind(user.id).all(),

      env.DB.prepare(`
        SELECT
          language,
          notifications,
          mfa_enabled,
          updated_at
        FROM user_settings
        WHERE user_id = ?
      `).bind(user.id).first(),

      env.DB.prepare(`
        SELECT
          consent_type,
          consent_version,
          granted,
          created_at
        FROM consent_records
        WHERE user_id = ?
        ORDER BY created_at DESC
      `).bind(user.id).all()
    ]);

    await audit(
      env,
      user,
      "account.export",
      "self"
    );

    return response({
      success: true,
      exportedAt:
        new Date().toISOString(),
      user,
      memories: memories.results || [],
      settings: settings || {},
      consents: consents.results || [],
      note:
        "Browser-local chat history ও " +
        "external provider data এই export-এ নেই।"
    });
  }

  if (
    path ===
    "/v1/account/delete-request"
  ) {
    const user = await getUser(req, env);

    if (!user) {
      return response({
        error: "Login required"
      }, 401);
    }

    if (body.confirm !== true) {
      return response({
        error:
          "Explicit confirmation required"
      }, 400);
    }

    const id = crypto.randomUUID();

    await env.DB.prepare(`
      INSERT INTO data_requests(
        id,
        user_id,
        request_type,
        status,
        details
      )
      VALUES(?, ?, ?, 'pending', ?)
    `).bind(
      id,
      user.id,
      "account_deletion",
      JSON.stringify({
        email: user.email
      })
    ).run();

    await audit(
      env,
      user,
      "account.delete_requested",
      id
    );

    return response({
      success: true,
      requestId: id,
      message:
        "Account deletion request pending review; " +
        "account এখনই মুছে ফেলা হয়নি।"
    });
  }

  // -----------------------------
  // ORGANIZATION
  // -----------------------------

  if (path === "/v1/organizations") {
    const user = await getUser(req, env);

    if (!user) {
      return response({
        error: "Login required"
      }, 401);
    }

    const name = String(
      body.name || ""
    ).trim();

    if (
      name.length < 2 ||
      name.length > 120
    ) {
      return response({
        error:
          "Organization name ২-১২০ অক্ষরের মধ্যে দিন"
      }, 400);
    }

    const id = crypto.randomUUID();

    await env.DB.batch([
      env.DB.prepare(`
        INSERT INTO organizations(
          id,
          name,
          owner_user_id
        )
        VALUES(?, ?, ?)
      `).bind(id, name, user.id),

      env.DB.prepare(`
        INSERT INTO memberships(
          org_id,
          user_id,
          role
        )
        VALUES(?, ?, 'owner')
      `).bind(id, user.id),

      env.DB.prepare(`
        INSERT INTO organization_settings(
          org_id
        )
        VALUES(?)
      `).bind(id)
    ]);

    await audit(
      env,
      user,
      "organization.created",
      id,
      { name }
    );

    return response({
      success: true,
      organization: {
        id,
        name,
        role: "owner"
      }
    });
  }

  if (
    path ===
    "/v1/organizations/settings"
  ) {
    const user = await getUser(req, env);

    if (!user) {
      return response({
        error: "Login required"
      }, 401);
    }

    const orgId = String(
      body.orgId || ""
    );

    const member = await env.DB.prepare(`
      SELECT role
      FROM memberships
      WHERE org_id = ?
      AND user_id = ?
    `).bind(
      orgId,
      user.id
    ).first();

    if (
      !member ||
      !["owner", "admin"]
        .includes(member.role)
    ) {
      return response({
        error:
          "Organization owner/admin permission required"
      }, 403);
    }

    const days = Math.min(
      3650,
      Math.max(
        30,
        Number(body.retentionDays || 365)
      )
    );

    if (!Number.isFinite(days)) {
      return response({
        error: "সঠিক retentionDays দিন"
      }, 400);
    }

    await env.DB.prepare(`
      INSERT INTO organization_settings(
        org_id,
        retention_days,
        sso_enabled,
        updated_at
      )
      VALUES(?, ?, 0, CURRENT_TIMESTAMP)

      ON CONFLICT(org_id)
      DO UPDATE SET
        retention_days =
          excluded.retention_days,
        updated_at =
          CURRENT_TIMESTAMP
    `).bind(orgId, days).run();

    await audit(
      env,
      user,
      "organization.settings_updated",
      orgId,
      { retentionDays: days }
    );

    return response({
      success: true,
      message:
        "Organization retention setting সংরক্ষণ হয়েছে",
      retentionDays: days,
      ssoEnabled: false
    });
  }

  if (
    path ===
    "/v1/organizations/invites"
  ) {
    const user = await getUser(req, env);

    if (!user) {
      return response({
        error: "Login required"
      }, 401);
    }

    const email = String(
      body.email || ""
    ).trim().toLowerCase();

    if (!EMAIL_RE.test(email)) {
      return response({
        error: "সঠিক email দিন"
      }, 400);
    }

    const membership = await env.DB.prepare(`
      SELECT o.id, o.name, m.role
      FROM memberships m
      JOIN organizations o
      ON o.id = m.org_id
      WHERE m.user_id = ?
      AND m.role IN ('owner', 'admin')
      LIMIT 1
    `).bind(user.id).first();

    if (!membership) {
      return response({
        error:
          "Organization owner/admin permission required"
      }, 403);
    }

    const id = crypto.randomUUID();

    const token =
      crypto.randomUUID() +
      crypto.randomUUID();

    const role =
      ["admin", "member"]
        .includes(body.role)
        ? body.role
        : "member";

    await env.DB.prepare(`
      INSERT INTO org_invites(
        id,
        org_id,
        email,
        role,
        token_hash,
        expires_at,
        status
      )
      VALUES(
        ?, ?, ?, ?, ?,
        datetime('now','+7 days'),
        'pending'
      )
    `).bind(
      id,
      membership.id,
      email,
      role,
      await hash(token)
    ).run();

    await audit(
      env,
      user,
      "organization.invite_created",
      id,
      { email, role }
    );

    return response({
      success: true,
      inviteId: id,
      status: "pending_email_delivery",
      message:
        "Invite record তৈরি হয়েছে; " +
        "invitation email পাঠানো হয়নি।"
    });
  }

  // -----------------------------
  // OCR
  // -----------------------------

  if (path === "/v1/documents/ocr") {
    const file = String(
      body.file || ""
    );

    if (!file) {
      return response({
        error:
          "OCR-এর জন্য page image প্রয়োজন"
      }, 400);
    }

    let bytes;

    try {
      bytes = b64Bytes(file);
    } catch {
      return response({
        error: "Image data সঠিক নয়"
      }, 400);
    }

    if (
      bytes.length > 8 * 1024 * 1024
    ) {
      return response({
        error:
          "OCR page image সর্বোচ্চ ৮ MB"
      }, 413);
    }

    if (
      !env.OCR_API_URL ||
      !env.OCR_API_KEY
    ) {
      return response({
        success: false,
        error:
          "OCR Provider configure করা হয়নি।"
      }, 501);
    }

    const call = await configuredProvider(
      env,
      "OCR_API_URL",
      "OCR_API_KEY",
      {
        image: file,
        mimeType: String(
          body.mimeType ||
          "image/jpeg"
        ),
        language: "ben+eng",
        filename: String(
          body.filename ||
          "document-page"
        )
      }
    );

    const text = String(
      call.data.text ||
      call.data.extractedText ||
      call.data.answer ||
      ""
    );

    if (!text.trim()) {
      return response({
        success: false,
        error:
          "OCR Provider থেকে text পাওয়া যায়নি"
      }, 502);
    }

    return response({
      success: true,
      text,
      pages: [
        {
          page: Number(body.page || 1),
          text
        }
      ]
    });
  }

  // -----------------------------
  // AI CHAT + MEMORY
  // -----------------------------

  if (
    [
      "/api/chat",
      "/v1/chat"
    ].includes(path)
  ) {
    await requireAI(env);

    const user = await getUser(req, env);

    if (body.mode === "paid") {
      return response({
        error:
          "Paid AI এখনো চালু করা হয়নি।"
      }, 402);
    }

    const prompt = String(
      body.message ||
      body.prompt ||
      ""
    ).trim();

    if (!prompt) {
      return response({
        error: "Message is empty"
      }, 400);
    }

    if (
      prompt.length > MAX_CHAT_CHARS
    ) {
      return response({
        error:
          "Message ৩০,০০০ অক্ষরের মধ্যে দিন"
      }, 413);
    }

    const usage = await consumeUsage(
      req,
      env,
      user
    );

    if (!usage.allowed) {
      return response({
        error:
          "আজকের Free AI limit শেষ।",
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
        LIMIT 30
      `).bind(user.id).all();

      memory = (saved.results || [])
        .map(
          x =>
            x.memory_key +
            ": " +
            x.memory_value
        )
        .join("\n")
        .slice(0, 12000);
    }

    const historyInput =
      body.history ||
      body.messages ||
      body.chatHistory ||
      [];

    const history =
      Array.isArray(historyInput)
        ? historyInput
            .slice(-8)
            .map(x => {
              const role =
                [
                  "assistant",
                  "ai",
                  "bot"
                ].includes(
                  String(
                    x.role ||
                    x.type
                  ).toLowerCase()
                )
                  ? "AI"
                  : "User";

              const text = String(
                x.content ||
                x.text ||
                x.message ||
                ""
              ).slice(0, 1000);

              return role + ": " + text;
            })
            .join("\n")
        : "";

    const extra = memory
      ? (
          "ব্যবহারকারীর নিজে সংরক্ষণ করা তথ্য:\n" +
          memory
        )
      : (
          "ব্যবহারকারীর কোনো সংরক্ষিত " +
          "ব্যক্তিগত তথ্য নেই; পরিচয় অনুমান করবে না।"
        );

    const answer = await askAI(
      env,
      (
        history
          ? "আগের কথোপকথন:\n" +
            history +
            "\n\n"
          : ""
      ) +
      "ব্যবহারকারীর বর্তমান প্রশ্ন:\n" +
      prompt,
      extra
    );

    return response({
      success: true,
      response: answer,
      answer,
      reply: answer,
      message: answer,
      text: answer,
      content: answer,
      mode: "free",
      usage: {
        used: usage.used,
        limit: usage.limit,
        remaining: Math.max(
          0,
          usage.limit - usage.used
        )
      },
      user: user
        ? {
            name: user.name,
            email: user.email
          }
        : null
    });
  }

  // -----------------------------
  // HSC + AGRICULTURE
  // -----------------------------

  if (path === "/v1/learn") {
    await requireAI(env);

    const question = String(
      body.question ||
      body.prompt ||
      ""
    ).trim();

    if (!question) {
      return response({
        error: "প্রশ্ন লিখুন"
      }, 400);
    }

    const subject =
      [
        "agriculture",
        "কৃষি"
      ].includes(
        String(
          body.subject ||
          body.mode
        ).toLowerCase()
      )
        ? (
            "বাংলাদেশের কৃষি, ফসল, " +
            "মাটি, সার, সেচ ও রোগবালাই"
          )
        : "বাংলাদেশের HSC পাঠ্যক্রম";

    const answer = await askAI(
      env,
      question,
      `তুমি ${subject} বিষয়ে ` +
      `একজন সহায়ক শিক্ষক। ধাপে ধাপে ` +
      `সহজ ভাষায় বুঝিয়ে দাও, উদাহরণ দাও, ` +
      `প্রয়োজনে অনুশীলনী ও উত্তর দাও। ` +
      `ভুল তথ্য নিশ্চিতভাবে বলবে না।`
    );

    return response({
      success: true,
      answer
    });
  }

  // -----------------------------
  // JOB SEARCH
  // -----------------------------

  if (path === "/v1/jobs") {
    const query = String(
      body.query ||
      body.question ||
      body.prompt ||
      "বাংলাদেশের সর্বশেষ চাকরির নিয়োগ বিজ্ঞপ্তি"
    ).trim();

    if (query.length > 500) {
      return response({
        error:
          "সার্চ প্রশ্ন ৫০০ অক্ষরের মধ্যে দিন"
      }, 400);
    }

    const search = await searchWeb(
      query,
      "jobs"
    );

    const answer = search.results.length
      ? (
          "চাকরির সার্চ ফলাফল:\n\n" +
          formatResults(
            search.results,
            10
          ) +
          "\n\nআবেদনের আগে মূল নিয়োগ বিজ্ঞপ্তি, " +
          "যোগ্যতা ও আবেদনের শেষ তারিখ " +
          "সংশ্লিষ্ট প্রতিষ্ঠানের ওয়েবসাইটে যাচাই করুন।"
        )
      : (
          "এই মুহূর্তে সার্চ থেকে যাচাইযোগ্য " +
          "চাকরির ফলাফল পাওয়া যায়নি।"
        );

    return response({
      success: true,
      answer,
      results: search.results,
      searchErrors: search.errors
    });
  }

  // -----------------------------
  // CODE REVIEW
  // -----------------------------

  if (path === "/v1/code/review") {
    await requireAI(env);

    const code = String(
      body.code || ""
    );

    const question = String(
      body.prompt ||
      "কোড পরীক্ষা করো"
    );

    if (!code.trim()) {
      return response({
        error: "কোড পাওয়া যায়নি"
      }, 400);
    }

    if (code.length > 22000) {
      return response({
        error:
          "একবারে সর্বোচ্চ ২২,০০০ অক্ষরের " +
          "কোড পরীক্ষা করা যাবে।"
      }, 413);
    }

    const answer = await askAI(
      env,
      "কোড:\n" +
      code +
      "\nসমস্যা:\n" +
      question,
      `প্রথমে সংক্ষেপে সমস্যা চিহ্নিত করো। ` +
      `তারপর প্রয়োজন হলে সম্পূর্ণ সংশোধিত কোড ` +
      `একটিমাত্র সম্পূর্ণ code block-এ দাও। ` +
      `Placeholder বা অসম্পূর্ণ অংশ রেখো না। ` +
      `উত্তর মডেলের output limit-এর মধ্যে ` +
      `সম্ভব না হলে স্পষ্টভাবে সীমাবদ্ধতা বলবে।`
    );

    return response({
      success: true,
      answer
    });
  }

  // -----------------------------
  // AI AGENT
  // -----------------------------

  if (path === "/v1/agents/run") {
    await requireAI(env);

    if (
      body.requireConfirmation !== true
    ) {
      return response({
        error: "Confirmation প্রয়োজন"
      }, 400);
    }

    const task = String(
      body.task || ""
    ).trim();

    if (!task) {
      return response({
        error: "কাজের বিবরণ দিন"
      }, 400);
    }

    const answer = await askAI(
      env,
      "শুধু এই নতুন কাজটি বিবেচনা করো; " +
      "আগের কোনো কাজ বা কথোপকথন " +
      "ব্যবহার করবে না।\n" +
      "ব্যবহারকারীর কাজ:\n" +
      task,
      `কাজটি সম্পন্ন করার ধাপে ধাপে পরিকল্পনা দাও। ` +
      `বাইরের কোনো কাজ execute করবে না। ` +
      `কাজ সম্পন্ন হয়েছে বলে দাবি করবে না। ` +
      `ব্যক্তিগত তথ্য অনুমান করবে না।`
    );

    return response({
      success: true,
      answer,
      actionsExecuted: false
    });
  }

  // -----------------------------
  // PDF / DOCUMENT ANALYSIS
  // -----------------------------

  if (path === "/v1/documents") {
    await requireAI(env);

    const content = String(
      body.text || ""
    );

    if (!content.trim()) {
      return response({
        error:
          "Document text পাওয়া যায়নি"
      }, 400);
    }

    if (
      content.length > MAX_DOC_CHARS
    ) {
      return response({
        error:
          "সর্বোচ্চ ১২০,০০০ অক্ষর পাঠান। " +
          "বড় PDF ভাগ করে পাঠাতে হবে।"
      }, 413);
    }

    const question = String(
      body.question ||
      body.prompt ||
      "ডকুমেন্ট বিশ্লেষণ করো"
    );

    const chunks =
      content.match(
        /[\s\S]{1,20000}/g
      ) || [];

    const parts = [];

    for (
      let i = 0;
      i < chunks.length;
      i++
    ) {
      const answer = await askAI(
        env,
        `অংশ ${i + 1}/${chunks.length}\n` +
        `প্রশ্ন: ${question}\n\n` +
        chunks[i],
        `শুধু এই অংশের প্রাসঙ্গিক তথ্য দাও। ` +
        `না থাকলে তা বলো।`
      );

      parts.push(answer);
    }

    let answer;

    if (parts.length === 1) {
      answer = parts[0];
    } else {
      answer = await askAI(
        env,
        `প্রশ্ন: ${question}\n\n` +
        `অংশভিত্তিক বিশ্লেষণ:\n` +
        parts.join("\n\n")
          .slice(0, 24000),
        `শুধু প্রদত্ত অংশগুলোর তথ্য থেকে ` +
        `সমন্বিত উত্তর দাও।`
      );
    }

    return response({
      success: true,
      answer,
      analyzedParts: chunks.length
    });
  }

  // -----------------------------
  // IMAGE GENERATION
  // -----------------------------

  if (
    path ===
    "/v1/images/generate"
  ) {
    await requireAI(env);

    if (!body.prompt) {
      return response({
        error:
          "ছবি তৈরির prompt দিন"
      }, 400);
    }

    const result = await env.AI.run(
      IMAGE_MODEL,
      {
        prompt: String(body.prompt)
          .slice(0, 2000)
      }
    );

    const image =
      result?.image ||
      result?.result?.image ||
      result?.result?.response ||
      result?.response ||
      result;

    let bytes = null;

    if (image instanceof Response) {
      bytes = new Uint8Array(
        await image.arrayBuffer()
      );
    } else if (
      typeof image === "string"
    ) {
      return response({
        success: true,
        imageUrl:
          image.startsWith("data:")
            ? image
            : "data:image/png;base64," +
              image,
        answer: "ছবি তৈরি হয়েছে"
      });
    } else if (
      image instanceof Uint8Array
    ) {
      bytes = image;
    } else if (
      image instanceof ArrayBuffer
    ) {
      bytes = new Uint8Array(image);
    } else if (
      ArrayBuffer.isView(image)
    ) {
      bytes = new Uint8Array(
        image.buffer,
        image.byteOffset,
        image.byteLength
      );
    }

    if (!bytes?.length) {
      return response({
        error:
          "Image response পাওয়া যায়নি",
        format: typeof image
      }, 502);
    }

    return response({
      success: true,
      imageUrl: bytesToDataURL(bytes),
      answer: "ছবি তৈরি হয়েছে",
      mode: "Workers AI"
    });
  }

  // -----------------------------
  // IMAGE UNDERSTANDING
  // -----------------------------

  if (
    path ===
    "/v1/images/understand"
  ) {
    await requireAI(env);

    if (!body.image) {
      return response({
        error: "ছবি পাওয়া যায়নি"
      }, 400);
    }

    let bytes;

    try {
      bytes = b64Bytes(body.image);
    } catch {
      return response({
        error: "Image data সঠিক নয়"
      }, 400);
    }

    if (
      bytes.length > 8 * 1024 * 1024
    ) {
      return response({
        error:
          "ছবির সাইজ ৮ MB-এর মধ্যে রাখুন"
      }, 413);
    }

    const result = await env.AI.run(
      VISION_MODEL,
      {
        messages: [
          {
            role: "user",
            content: [
              {
                type: "text",
                text: String(
                  body.prompt ||
                  "ছবিটি বর্ণনা করো"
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
      }
    );

    const answer = textOf(result);

    if (!answer) {
      throw new Error(
        "ছবির AI থেকে উত্তর পাওয়া যায়নি"
      );
    }

    return response({
      success: true,
      answer
    });
  }

  // -----------------------------
  // IMAGE EDIT
  // -----------------------------

  if (path === "/v1/images/edit") {
    if (!paidEnabled(env)) {
      return response({
        success: false,
        error:
          "Image Edit বন্ধ আছে। Provider setup ও " +
          "PAID_FEATURES_ENABLED=true না করা পর্যন্ত " +
          "কোনো paid request যাবে না।"
      }, 501);
    }

    if (!body.image || !body.prompt) {
      return response({
        error:
          "ছবি ও edit prompt প্রয়োজন"
      }, 400);
    }

    const call = await configuredProvider(
      env,
      "IMAGE_EDIT_API_URL",
      "IMAGE_EDIT_API_KEY",
      {
        prompt: String(body.prompt)
          .slice(0, 2000),
        image: String(body.image),
        mimeType: String(
          body.mimeType ||
          "image/png"
        )
      }
    );

    if (!call.configured) {
      return response({
        success: false,
        error:
          "Image Edit Provider configure করা হয়নি"
      }, 501);
    }

    return response({
      success: true,
      ...call.data,
      answer:
        call.data.answer ||
        "ছবি এডিটের অনুরোধ সম্পন্ন হয়েছে"
    });
  }

  // -----------------------------
  // VIDEO AI
  // -----------------------------

  if (
    [
      "/v1/media/generate",
      "/v1/media/edit",
      "/v1/media/extend"
    ].includes(path)
  ) {
    if (!paidEnabled(env)) {
      return response({
        success: false,
        error:
          "Video AI বন্ধ আছে। Provider setup ও " +
          "PAID_FEATURES_ENABLED=true না করা পর্যন্ত " +
          "কোনো paid request যাবে না।"
      }, 501);
    }

    const call = await configuredProvider(
      env,
      "VIDEO_API_URL",
      "VIDEO_API_KEY",
      {
        action: path.split("/").pop(),
        prompt: String(
          body.prompt ||
          body.task ||
          ""
        ).slice(0, 3000),
        video: body.video || null,
        mimeType:
          body.mimeType || null
      }
    );

    if (!call.configured) {
      return response({
        success: false,
        error:
          "Video Provider configure করা হয়নি"
      }, 501);
    }

    return response({
      success: true,
      ...call.data,
      answer:
        call.data.answer ||
        "Video provider request accepted"
    });
  }

  if (
    path ===
    "/v1/media/summarize"
  ) {
    await requireAI(env);

    const content = String(
      body.transcript ||
      body.text ||
      ""
    );

    if (!content.trim()) {
      return response({
        success: false,
        error:
          "Raw video analysis চালু হয়নি। " +
          "ভিডিওর transcript বা text পাঠান।"
      }, 501);
    }

    const answer = await askAI(
      env,
      "ভিডিওর transcript:\n" +
      content.slice(0, 25000) +
      "\nপ্রশ্ন:\n" +
      String(
        body.prompt ||
        "ভিডিওটি সংক্ষেপ করো"
      ),
      "শুধু transcript-এর তথ্য ব্যবহার করবে।"
    );

    return response({
      success: true,
      answer
    });
  }

  // -----------------------------
  // VOICE
  // -----------------------------

  if (
    path ===
    "/v1/voice/transcribe"
  ) {
    if (body.text) {
      return response({
        success: true,
        text: String(body.text),
        answer: String(body.text)
      });
    }

    if (
      body.audio &&
      env.VOICE_API_URL &&
      env.VOICE_API_KEY
    ) {
      const call = await configuredProvider(
        env,
        "VOICE_API_URL",
        "VOICE_API_KEY",
        {
          audio: String(body.audio),
          mimeType: String(
            body.mimeType ||
            "audio/webm"
          ),
          language: String(
            body.language ||
            "bn-BD"
          )
        }
      );

      const text = String(
        call.data.text ||
        call.data.transcript ||
        call.data.answer ||
        ""
      );

      if (text) {
        return response({
          success: true,
          text,
          answer: text
        });
      }

      return response({
        success: false,
        error:
          "Voice provider থেকে transcript পাওয়া যায়নি"
      }, 502);
    }

    return response({
      success: false,
      error:
        "Backend audio transcription যুক্ত হয়নি। " +
        "Browser microphone speech recognition " +
        "ব্যবহার করুন।"
    }, 501);
  }

  return response({
    error: "Endpoint not found",
    path
  }, 404);
}

// -----------------------------
// EXPORT
// -----------------------------

export default {
  async fetch(req, env) {
    try {
      return await handle(req, env);
    } catch (error) {
      console.error(
        "WORKER_ERROR",
        error?.name,
        error?.message,
        error?.stack
      );

      return response({
        success: false,
        error:
          "Server error: " +
          String(error?.message || error),
        name: String(
          error?.name || "Error"
        )
      }, error?.status || 500);
    }
  }
};
