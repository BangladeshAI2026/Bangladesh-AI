// Bangladesh AI — Complete Cloudflare Worker v12.1
// Required Cloudflare bindings: AI (Workers AI), DB (D1)
// Optional variables: PAID_FEATURES_ENABLED="false"
// Existing routes retained; fixes include Agent syntax, non-consuming /v1/plan,
// safer auth, memory limits, robust search fallbacks, and clearer feature status.
// Existing v10.3 routes are retained. v11.0 adds account/privacy/admin/org/document
// workflow routes and configurable provider adapters. Unconfigured providers stay disabled.
// Optional Worker secrets/vars: OCR_API_URL, OCR_API_KEY, IMAGE_EDIT_API_URL,
// IMAGE_EDIT_API_KEY, VIDEO_API_URL, VIDEO_API_KEY, VOICE_API_URL, VOICE_API_KEY,
// ADMIN_EMAILS (comma-separated), EMAIL_API_URL/EMAIL_API_KEY, PAYMENT_API_URL/PAYMENT_API_KEY, PAID_FEATURES_ENABLED="false" by default.

const GOOGLE_CLIENT_ID = "980156306366-eu19st1m3o8950jjmtt8mgu2eal0uv5i.apps.googleusercontent.com";
const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const IMAGE_MODEL = "@cf/black-forest-labs/flux-1-schnell";
const VISION_MODEL = "@cf/meta/llama-3.2-11b-vision-instruct";
const ORIGIN = "https://bangladeshai2026.github.io";
const FREE_DAILY_LIMIT = 50;
const MAX_DOC_CHARS = 120000;
const MAX_RESEARCH_QUERY_CHARS = 1500;
const MAX_CHAT_CHARS = 30000;
const MAX_BODY_BYTES = 72 * 1024 * 1024;
const EMAIL_RE = /^[^\s@]+@[^\s@]+\.[^\s@]+$/;

function headers() {
  return {
    "Content-Type": "application/json; charset=utf-8",
    "Access-Control-Allow-Origin": ORIGIN,
    "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type, Authorization, X-Request-ID",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin"
  };
}
function response(data, status = 200) {
  return new Response(JSON.stringify(data), { status, headers: headers() });
}

async function readJSON(req) {
  const declared = Number(req.headers.get("Content-Length") || 0);
  if (declared > MAX_BODY_BYTES) {
    const e = new Error("Request body সর্বোচ্চ ৭২ MB হতে পারে।"); e.status = 413; throw e;
  }
  if (!req.body) return {};
  const reader = req.body.getReader();
  const chunks = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > MAX_BODY_BYTES) {
        try { await reader.cancel(); } catch {}
        const e = new Error("Request body সর্বোচ্চ ৭২ MB হতে পারে।"); e.status = 413; throw e;
      }
      chunks.push(value);
    }
  } finally {
    try { reader.releaseLock(); } catch {}
  }
  if (!total) return {};
  const bytes = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) { bytes.set(chunk, offset); offset += chunk.byteLength; }
  try {
    const parsed = JSON.parse(new TextDecoder().decode(bytes));
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) {
      const e = new Error("JSON object পাঠান।"); e.status = 400; throw e;
    }
    return parsed;
  } catch (e) {
    if (e.status) throw e;
    const err = new Error("Request JSON সঠিক নয়।"); err.status = 400; throw err;
  }
}
async function enforceQuota(req, env) {
  const user = await getUser(req, env);
  const usage = await consumeUsage(req, env, user);
  return { user, usage };
}
function quotaExceeded(usage) {
  return response({ success: false, error: "আজকের Free AI limit শেষ। দৈনিক সীমা ৫০টি AI request।", usage }, 429);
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
  const key = await crypto.subtle.importKey("raw", new TextEncoder().encode(String(password)), { name: "PBKDF2" }, false, ["deriveBits"]);
  const bits = await crypto.subtle.deriveBits({ name: "PBKDF2", salt: new TextEncoder().encode(String(salt)), iterations: 150000, hash: "SHA-256" }, key, 256);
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
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS users (id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT, password_hash TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS sessions (token_hash TEXT PRIMARY KEY, user_id TEXT NOT NULL, expires_at TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS memories (user_id TEXT NOT NULL, memory_key TEXT NOT NULL, memory_value TEXT NOT NULL, updated_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(user_id, memory_key))`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS auth_limits (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, started INTEGER NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS usage_daily (usage_key TEXT PRIMARY KEY, used INTEGER NOT NULL, day TEXT NOT NULL)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS user_settings (user_id TEXT PRIMARY KEY, language TEXT DEFAULT 'bn', notifications TEXT DEFAULT 'all', mfa_enabled INTEGER DEFAULT 0, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS consent_records (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, consent_type TEXT NOT NULL, consent_version TEXT NOT NULL, granted INTEGER NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS data_requests (id TEXT PRIMARY KEY, user_id TEXT NOT NULL, request_type TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', details TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS organizations (id TEXT PRIMARY KEY, name TEXT NOT NULL, owner_user_id TEXT NOT NULL, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS memberships (org_id TEXT NOT NULL, user_id TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', created_at TEXT DEFAULT CURRENT_TIMESTAMP, PRIMARY KEY(org_id,user_id))`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS organization_settings (org_id TEXT PRIMARY KEY, retention_days INTEGER DEFAULT 365, sso_enabled INTEGER DEFAULT 0, updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS org_invites (id TEXT PRIMARY KEY, org_id TEXT NOT NULL, email TEXT NOT NULL, role TEXT NOT NULL DEFAULT 'member', token_hash TEXT NOT NULL, expires_at TEXT NOT NULL, status TEXT NOT NULL DEFAULT 'pending', created_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS audit_logs (id TEXT PRIMARY KEY, actor_user_id TEXT, action TEXT NOT NULL, target TEXT, details TEXT, created_at TEXT DEFAULT CURRENT_TIMESTAMP)`),
    env.DB.prepare(`CREATE TABLE IF NOT EXISTS user_roles (user_id TEXT PRIMARY KEY, role TEXT NOT NULL DEFAULT 'user', updated_at TEXT DEFAULT CURRENT_TIMESTAMP)`)
  ]);
  // Safe migration: CREATE TABLE IF NOT EXISTS does not add columns to old tables.
  const sessionColumns = await env.DB.prepare("PRAGMA table_info(sessions)").all();
  if (!(sessionColumns.results || []).some(column => column.name === "created_at")) {
    await env.DB.prepare("ALTER TABLE sessions ADD COLUMN created_at TEXT").run();
  }
  await env.DB.prepare("UPDATE sessions SET created_at=CURRENT_TIMESTAMP WHERE created_at IS NULL OR created_at=''").run();
}
function bangladeshDateKey(value = new Date()) {
  const d = value instanceof Date ? value : new Date(value);
  if (!Number.isFinite(d.getTime())) return "";
  const p = new Intl.DateTimeFormat("en-CA", { timeZone: "Asia/Dhaka", year: "numeric", month: "2-digit", day: "2-digit" }).formatToParts(d);
  const g = k => p.find(x => x.type === k)?.value;
  return `${g("year")}-${g("month")}-${g("day")}`;
}
function banglaDate(value) {
  if (!value) return "প্রকাশের সময় পাওয়া যায়নি";
  const d = new Date(value);
  if (!Number.isFinite(d.getTime())) return "প্রকাশের সময় পাওয়া যায়নি";
  return new Intl.DateTimeFormat("bn-BD", { timeZone: "Asia/Dhaka", day: "numeric", month: "long", year: "numeric", hour: "numeric", minute: "2-digit", hour12: true }).format(d) + " (বাংলাদেশ সময়)";
}
async function rateLimit(req, env) {
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const key = await hash("auth:" + ip);
  const now = Date.now(), cutoff = now - 15 * 60 * 1000;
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
  await env.DB.prepare(`INSERT INTO sessions(token_hash,user_id,expires_at) VALUES(?,?,datetime('now','+30 days'))`).bind(await hash(token), user.id).run();
  return response({ success: true, token, user: { id: user.id, email: user.email, name: user.name } });
}
async function getUser(req, env) {
  const token = getToken(req);
  if (!token || !env.DB) return null;
  const s = await env.DB.prepare(`SELECT user_id FROM sessions WHERE token_hash=? AND expires_at>datetime('now')`).bind(await hash(token)).first();
  if (!s) return null;
  return env.DB.prepare(`SELECT id,email,name FROM users WHERE id=?`).bind(s.user_id).first();
}
function textOf(r) {
  if (typeof r === "string") return r.trim();
  if (!r || typeof r !== "object") return "";
  const vals = [r.response,r.text,r.content,r.output_text,r.result?.response,r.result?.text,r.result?.content,r.message?.content,r.choices?.[0]?.message?.content,r.choices?.[0]?.text];
  for (const v of vals) {
    if (typeof v === "string" && v.trim()) return v.trim();
    if (Array.isArray(v)) {
      const t = v.map(x => typeof x === "string" ? x : x?.text || x?.content || "").join("").trim();
      if (t) return t;
    }
  }
  return "";
}
async function askAI(env, prompt, extra = "") {
  if (!env.AI) throw new Error("Workers AI binding পাওয়া যায়নি");
  const system = `তুমি Bangladesh AI। সহজ, পরিষ্কার ও স্বাভাবিক বাংলায় উত্তর দেবে; ব্যবহারকারী ইংরেজি চাইলে ইংরেজিতে দেবে। নিজেকে ChatGPT বলবে না। ব্যক্তিগত তথ্য অনুমান বা বানাবে না। সংরক্ষিত তথ্য না থাকলে বলবে যে নির্ভরযোগ্য ব্যক্তিগত তথ্য নেই। প্রতিষ্ঠাতা সম্পর্কে সরাসরি জিজ্ঞেস করলে বলবে: Ekrami Ahmed (Antor)। নিজে থেকে প্রতিষ্ঠাতার নাম বলবে না। অজানা তথ্য অজানা বলবে। গণিত, সময়/কোণ, হিসাব বা যুক্তির প্রশ্নে ধাপে ধাপে হিসাব করে শেষে ফল যাচাই করবে। ${extra}`;
  const messages=[{role:"system",content:system},{role:"user",content:String(prompt||"").slice(0,MAX_CHAT_CHARS)}];
  let last;
  for(const model of [MODEL,"@cf/meta/llama-3.3-70b-instruct-fp8-fast"]) {
    try { const r=await env.AI.run(model,{messages,max_tokens:4096}); const answer=textOf(r); if(answer)return answer; last=new Error("AI থেকে খালি উত্তর এসেছে"); }
    catch(e){last=e;}
  }
  throw new Error("AI মডেল বর্তমানে সাড়া দিচ্ছে না: "+String(last?.message||""));
}
function decodeHTML(v) {
  return String(v || "").replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/<script[\s\S]*?<\/script>/gi, "").replace(/<style[\s\S]*?<\/style>/gi, "").replace(/<[^>]*>/g, " ").replace(/&amp;/g, "&").replace(/&quot;/g, '"').replace(/&#39;|&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&nbsp;/g, " ").replace(/\s+/g, " ").trim();
}
function xmlValue(item, tag) {
  const t = tag.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const m = item.match(new RegExp("<(?:[a-z0-9_-]+:)?" + t + "(?:\\s[^>]*)?>([\\s\\S]*?)</(?:[a-z0-9_-]+:)?" + t + "\\s*>", "i"));
  return decodeHTML(m?.[1] || "");
}
function cleanNewsURL(v) {
  if (!v) return "";
  try {
    let u = new URL(v, "https://news.google.com");
    const target = u.searchParams.get("uddg") || u.searchParams.get("url");
    if (target) { try { u = new URL(target); } catch {} }
    return ["http:","https:"].includes(u.protocol) ? u.href : "";
  } catch { return ""; }
}
function relevant(x) { return Boolean(x.title && x.title.length >= 5 && x.url && /^https?:\/\//i.test(x.url)); }
function isBangladeshNewsQuery(q) {
  return ["বাংলাদেশ","দেশের খবর","আজকের খবর","সর্বশেষ খবর","জাতীয় খবর","রাজনীতি","ঢাকা","bangladesh","latest news","today news","আজকের সর্বশেষ"].some(w => String(q || "").toLowerCase().includes(w));
}
function isLatestQuery(q) { return ["আজ","সর্বশেষ","সাম্প্রতিক","গত ২৪","today","latest","breaking","recent","২৪ ঘণ্টা"].some(w => String(q || "").toLowerCase().includes(w)); }
function isTodayQuery(q) { return ["আজ","today","আজকের"].some(w => String(q || "").toLowerCase().includes(w)); }
function newsTimestamp(v) {
  if (!v) return NaN;
  const d = Date.parse(v);
  if (Number.isFinite(d)) return d;
  const m = String(v).match(/^(\d{4})(\d{2})(\d{2})T(\d{2})(\d{2})(\d{2})Z$/);
  return m ? Date.UTC(+m[1], +m[2]-1, +m[3], +m[4], +m[5], +m[6]) : NaN;
}
function normalizeTitle(t) { return String(t || "").toLowerCase().replace(/\s+-\s+[^-]{2,60}$/, "").replace(/[^\p{L}\p{N}\s]/gu, " ").replace(/\s+/g, " ").trim(); }
function isDuplicate(a,b) { if (a.url === b.url) return true; const x=normalizeTitle(a.title), y=normalizeTitle(b.title); return Boolean(x && y && (x===y || (x.length>20 && y.length>20 && (x.includes(y)||y.includes(x))))); }
function bangladeshScore(x) {
  const s = (x.title+" "+x.snippet+" "+x.url).toLowerCase();
  const domains = ["prothomalo.com","jugantor.com","kalerkantho.com","ittefaq.com.bd","bd-pratidin.com","thedailystar.net","bdnews24.com","banglatribune.com","somoynews.tv","tbsnews.net","dhakatribune.com","risingbd.com","gov.bd","teletalk.com.bd","bpsc.gov.bd","bb.org.bd","bbs.gov.bd","mof.gov.bd","nbr.gov.bd","dae.gov.bd","brri.gov.bd","bari.gov.bd","ais.gov.bd"];
  const terms = ["বাংলাদেশ","ঢাকা","চট্টগ্রাম","বরিশাল","খুলনা","রাজশাহী","সিলেট","রংপুর","ময়মনসিংহ","নারায়ণগঞ্জ","গাজীপুর","প্রধানমন্ত্রী","জাতীয় সংসদ","bangladesh","dhaka"];
  let n = domains.some(d=>s.includes(d)) ? 3 : 0;
  for (const t of terms) if (s.includes(t)) n += 2;
  return n;
}
async function rssSearch(url, source, max=15) {
  const r = await fetch(url, { headers: { "User-Agent":"Mozilla/5.0 BangladeshAI/10.0", "Accept":"application/rss+xml, application/atom+xml, application/xml, text/xml" }, signal: AbortSignal.timeout(12000) });
  if (!r.ok) throw new Error(source+" HTTP "+r.status);
  const xml = await r.text(), out=[];
  for (const m of xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)) {
    const it=m[1], x={ title:xmlValue(it,"title"), url:cleanNewsURL(xmlValue(it,"link")), snippet:xmlValue(it,"description").slice(0,700), source, publishedAt:xmlValue(it,"pubDate")||xmlValue(it,"published")||xmlValue(it,"updated")||null };
    if (relevant(x) && !out.some(y=>y.url===x.url)) out.push(x);
    if (out.length>=max) break;
  }
  if (out.length<max) for (const m of xml.matchAll(/<entry\b[^>]*>([\s\S]*?)<\/entry>/gi)) {
    const it=m[1], lm=it.match(/<link\b[^>]*href=["']([^"']+)["'][^>]*\/?>/i);
    const x={ title:xmlValue(it,"title"), url:cleanNewsURL(lm?.[1]||""), snippet:xmlValue(it,"summary").slice(0,700), source, publishedAt:xmlValue(it,"published")||xmlValue(it,"updated")||null };
    if (relevant(x) && !out.some(y=>y.url===x.url)) out.push(x);
    if (out.length>=max) break;
  }
  return out;
}
async function gdeltSearch(query) {
  const u=new URL("https://api.gdeltproject.org/api/v2/doc/doc");
  u.search=new URLSearchParams({query,mode:"artlist",maxrecords:"20",format:"json",timespan:"7d",sort:"datedesc"});
  const r=await fetch(u,{signal:AbortSignal.timeout(12000)});
  if(!r.ok) throw new Error("GDELT HTTP "+r.status);
  const d=await r.json();
  return (d.articles||[]).map(x=>({title:x.title||"",url:cleanNewsURL(x.url),snippet:"",source:x.domain||"GDELT",publishedAt:x.seendate||null})).filter(relevant);
}
async function duckSearch(q) {
  const r=await fetch("https://lite.duckduckgo.com/lite/?q="+encodeURIComponent(q),{headers:{"User-Agent":"Mozilla/5.0"},signal:AbortSignal.timeout(12000)});
  if(!r.ok) throw new Error("DuckDuckGo HTTP "+r.status);
  const html=await r.text(),out=[];
  for(const row of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)){
    const m=row[1].match(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i); if(!m) continue;
    const x={title:decodeHTML(m[2]),url:cleanNewsURL(m[1]),snippet:"",source:"DuckDuckGo",publishedAt:null};
    if(relevant(x)&&!out.some(y=>y.url===x.url)) out.push(x);
    if(out.length>=10) break;
  }
  return out;
}
function filterAndRankNews(items, query, category="general", filters={}) {
  const allowedDomains=safeDomainList(filters.domains), from=filters.dateFrom?Date.parse(filters.dateFrom+"T00:00:00Z"):NaN, to=filters.dateTo?Date.parse(filters.dateTo+"T23:59:59Z"):NaN;
  const bd=category==="jobs"||isBangladeshNewsQuery(query), latest=isLatestQuery(query), today=isTodayQuery(query), now=Date.now(), todayKey=bangladeshDateKey(), seen=[], out=[];
  for(const item of items){
    const x={...item}; if(!relevant(x)) continue;
    const ts=newsTimestamp(x.publishedAt);
    if(allowedDomains.length && !allowedDomains.some(d=>{try{const h=new URL(x.url).hostname.toLowerCase();return h===d||h.endsWith("."+d)}catch{return false}})) continue;
    if(Number.isFinite(from) && (!Number.isFinite(ts)||ts<from)) continue;
    if(Number.isFinite(to) && (!Number.isFinite(ts)||ts>to)) continue;
    // Strictly label only timestamp-verified current results as today's/latest.
    if(latest && (!Number.isFinite(ts)||ts>now+300000||now-ts>86400000)) continue;
    if(today && (!Number.isFinite(ts)||bangladeshDateKey(ts)!==todayKey)) continue;
    if(bd && bangladeshScore(x)===0) continue;
    if(seen.some(y=>isDuplicate(y,x))) continue;
    x.timestamp=Number.isFinite(ts)?ts:null;
    x.publishedBangla=x.timestamp?banglaDate(x.timestamp):"প্রকাশের সময় যাচাই করা যায়নি";
    seen.push(x); out.push(x);
  }
  out.sort((a,b)=>bd?(bangladeshScore(b)-bangladeshScore(a))||((b.timestamp||0)-(a.timestamp||0)):((b.timestamp||0)-(a.timestamp||0)));
  return out;
}
async function searchWeb(query, category="general", filters={}) {
  const bd=category==="jobs"||isBangladeshNewsQuery(query), latest=isLatestQuery(query);
  let q=String(query||"");
  if(category==="jobs") q+=" Bangladesh চাকরি নিয়োগ বিজ্ঞপ্তি official recruitment circular site:gov.bd OR site:teletalk.com.bd OR site:bpsc.gov.bd";
  else if(bd) q+=" Bangladesh";
  if(latest) q+=" when:1d";
  const jobs=[
    ["Google News বাংলা",()=>rssSearch("https://news.google.com/rss/search?"+new URLSearchParams({q,hl:"bn",gl:"BD",ceid:"BD:bn"}),"Google News বাংলা")],
    ["Google News English",()=>rssSearch("https://news.google.com/rss/search?"+new URLSearchParams({q,hl:"en-US",gl:"BD",ceid:"BD:en"}),"Google News English")],
    ["Bing News",()=>rssSearch("https://www.bing.com/news/search?format=rss&q="+encodeURIComponent(q),"Bing News")],
    ["DuckDuckGo",()=>duckSearch(q)]
  ];
  if(bd&&category!=="jobs") jobs.unshift(
    ["Prothom Alo",()=>rssSearch("https://www.prothomalo.com/feed/","প্রথম আলো",20)],
    ["The Daily Star",()=>rssSearch("https://www.thedailystar.net/top-news/rss.xml","The Daily Star",20)],
    ["Jugantor",()=>rssSearch("https://www.jugantor.com/feed/rss.xml","যুগান্তর",20)],
    ["Kaler Kantho",()=>rssSearch("https://www.kalerkantho.com/rss.xml","কালের কণ্ঠ",20)],
    ["Ittefaq",()=>rssSearch("https://www.ittefaq.com.bd/feed","ইত্তেফাক",20)],
    ["BDNews24",()=>rssSearch("https://bangla.bdnews24.com/feed","বিডিনিউজ২৪",20)]
  );
  const settled=await Promise.allSettled(jobs.map(x=>x[1]()));
  const raw=[],errors=[];
  settled.forEach((r,i)=>r.status==="fulfilled"?raw.push(...r.value):errors.push(jobs[i][0]+": "+String(r.reason?.message||r.reason)));
  let results=filterAndRankNews(raw,query,category,filters);
  if(results.length<5) try {
    const extra=await gdeltSearch(category==="jobs"?q+" Bangladesh jobs recruitment":bd?"Bangladesh "+q:q);
    results=filterAndRankNews([...raw,...extra],query,category,filters);
  } catch(e) { errors.push("GDELT: "+String(e.message||e)); }
  return {results:results.slice(0,15),errors,checkedProviders:jobs.length};
}
function formatNews(results,count=5) {
  const selected=results.slice(0,count);
  if(!selected.length) return "এই নির্দিষ্ট সময়ের মধ্যে যাচাইযোগ্য খবর পাওয়া যায়নি। কোনো খবর বা তারিখ বানিয়ে দেখানো হচ্ছে না।";
  return "সার্চে পাওয়া যাচাইযোগ্য খবর:\n\n"+selected.map((x,i)=>`${i+1}. ${x.title}\nউৎস: ${x.source}\nপ্রকাশ: ${x.publishedBangla}\n${x.snippet?"সংক্ষেপ: "+x.snippet+"\n":""}লিংক: ${x.url}`).join("\n\n");
}
function b64Bytes(data) {
  const raw=String(data||"").replace(/^data:[^,]*,/,"");
  const bin=atob(raw),bytes=new Uint8Array(bin.length);
  for(let i=0;i<bin.length;i++) bytes[i]=bin.charCodeAt(i);
  return bytes;
}
function bytesToDataURL(bytes,mime="image/png") {
  let bin="";
  for(let i=0;i<bytes.length;i+=0x8000) bin+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
  return "data:"+mime+";base64,"+btoa(bin);
}
function paidEnabled(env) { return String(env.PAID_FEATURES_ENABLED||"").toLowerCase()==="true"; }
async function usageKeys(req, user, day) {
  const ip = req.headers.get("CF-Connecting-IP") || "unknown";
  const ipHash = await hash(ip);
  const keys = ["ip:" + ipHash + ":" + day];
  if (user?.id) keys.push("user:" + user.id + ":" + day);
  // Preserve counts created by the previous v12.0 key scheme during rollout.
  keys.push((user?.id || ipHash) + ":" + day);
  return [...new Set(keys)];
}
async function readUsage(req,env,user) {
  const day = bangladeshDateKey();
  const keys = await usageKeys(req,user,day);
  const placeholders = keys.map(() => "?").join(",");
  const rows = await env.DB.prepare(
    `SELECT used FROM usage_daily WHERE usage_key IN (${placeholders}) AND day=?`
  ).bind(...keys,day).all();
  const used = Math.max(0,...(rows.results||[]).map(x=>Number(x.used)||0));
  return {used,limit:FREE_DAILY_LIMIT,allowed:used<FREE_DAILY_LIMIT};
}
async function consumeUsage(req,env,user) {
  const day = bangladeshDateKey();
  const keys = await usageKeys(req,user,day);
  const current = await readUsage(req,env,user);
  if (!current.allowed) return current;
  for (const key of keys) {
    await env.DB.prepare(
      "INSERT OR IGNORE INTO usage_daily(usage_key,used,day) VALUES(?,?,?)"
    ).bind(key,current.used,day).run();
    await env.DB.prepare(
      "UPDATE usage_daily SET used=MAX(used,?) WHERE usage_key=? AND day=?"
    ).bind(current.used,key,day).run();
  }
  const updated = [];
  for (const key of keys) {
    const row = await env.DB.prepare(
      "UPDATE usage_daily SET used=used+1 WHERE usage_key=? AND day=? AND used<? RETURNING used"
    ).bind(key,day,FREE_DAILY_LIMIT).first();
    if (!row) return readUsage(req,env,user);
    updated.push(Number(row.used)||0);
  }
  return {used:Math.max(...updated),limit:FREE_DAILY_LIMIT,allowed:true};
}
async function requireAI(env) { if(!env.AI) throw new Error("Workers AI binding পাওয়া যায়নি"); }
async function isAdmin(user,env) {
  if(!user) return false;
  const allow=String(env.ADMIN_EMAILS||"").split(",").map(x=>x.trim().toLowerCase()).filter(Boolean);
  if(allow.includes(String(user.email||"").toLowerCase())) return true;
  const row=await env.DB.prepare("SELECT role FROM user_roles WHERE user_id=?").bind(user.id).first();
  return row?.role==="admin";
}
async function audit(env,user,action,target="",details={}) {
  try { await env.DB.prepare("INSERT INTO audit_logs(id,actor_user_id,action,target,details) VALUES(?,?,?,?,?)").bind(crypto.randomUUID(),user?.id||null,String(action).slice(0,100),String(target).slice(0,300),JSON.stringify(details).slice(0,4000)).run(); } catch(e) { console.error("AUDIT_WRITE_FAILED",e?.message); }
}
function safeDomainList(value) {
  return String(value||"").split(/[;,\s]+/).map(x=>x.trim().toLowerCase().replace(/^https?:\/\//,"").replace(/\/$/,"")).filter(x=>/^(?:[a-z0-9-]+\.)*[a-z0-9-]+\.[a-z]{2,}$/i.test(x)).slice(0,20);
}
async function configuredProvider(env,urlKey,keyKey,payload,timeout=90000) {
  const endpoint=String(env[urlKey]||"").trim(),secret=String(env[keyKey]||"").trim();
  if(!endpoint||!secret) return {configured:false};
  let u; try { u=new URL(endpoint); } catch { throw new Error(urlKey+" সঠিক URL নয়"); }
  if(u.protocol!=="https:") throw new Error(urlKey+" অবশ্যই HTTPS হতে হবে");
  const r=await fetch(u.href,{method:"POST",headers:{"Content-Type":"application/json","Authorization":"Bearer "+secret},body:JSON.stringify(payload),signal:AbortSignal.timeout(timeout)});
  const raw=await r.text(); let data; try{data=JSON.parse(raw)}catch{data={text:raw.slice(0,4000)}};
  if(!r.ok) throw new Error("Provider HTTP "+r.status+": "+String(data.error||data.message||raw).slice(0,500));
  return {configured:true,data};
}
async function handle(req,env) {
  const url=new URL(req.url),path=url.pathname,method=req.method;
  if(method==="OPTIONS") return new Response(null,{status:204,headers:headers()});
  if(path==="/"&&method==="GET") return response({
    status:"online",app:"Bangladesh AI",version:"12.1",database:Boolean(env.DB),workersAI:Boolean(env.AI),paidFeaturesEnabled:paidEnabled(env),
    searchProviders:["Google News Bangla","Google News English","Bing News","DuckDuckGo","GDELT","Bangladesh RSS"],
    features:["AI Chat","Live Web Research","Bangladesh News Search","D1 Login","Google Login","User-controlled Memory","Chat History Context","HSC Tutor","Agriculture Assistant","Job Search","Coding Assistant","AI Agent Planning","PDF Text Analysis","Image Generation","Image Understanding","Account Sessions","Privacy Consent","Data Export Request","Organization Basics","Admin Health"]
  });
  if(path==="/v1/research"&&method==="POST") {
    try {
      const b=await readJSON(req),q=String(b.query||b.question||b.prompt||"").trim(),cat=b.category==="jobs"?"jobs":"general";
      if(!q) return response({success:false,error:"সার্চ করার প্রশ্ন লিখুন"},400);
      if(q.length>MAX_RESEARCH_QUERY_CHARS) return response({success:false,error:"সার্চ প্রশ্ন সর্বোচ্চ ১৫০০ অক্ষর হতে পারে। অপ্রয়োজনীয় অংশ বাদ দিয়ে আবার চেষ্টা করুন।"},400);
      if(/শিক্ষা|কৃষি|প্রযুক্তি|education|agriculture|technology/i.test(q) && /খবর|news/i.test(q) && /প্রতিটি|করে|each/i.test(q)) {
        if(!env.DB) return response({success:false,error:"Quota যাচাইয়ের জন্য D1 DB binding প্রয়োজন।"},503);
        await ensureTables(env);
        const quota=await enforceQuota(req,env); if(!quota.usage.allowed) return quotaExceeded(quota.usage);
        const sectors=[["শিক্ষা","Bangladesh শিক্ষা education"],["কৃষি","Bangladesh কৃষি agriculture"],["প্রযুক্তি","Bangladesh প্রযুক্তি technology"]];
        const n=/[৩3]\s*(?:টি)?\s*করে/.test(q)?3:5;
        const all=await Promise.all(sectors.map(async ([name,term])=>{const x=await searchWeb(term,"general");return {name,items:x.results.slice(0,n),errors:x.errors};}));
        return response({success:true,answer:all.map(x=>x.name+"\n"+formatNews(x.items,n)).join("\n\n"),results:all.flatMap(x=>x.items),searchErrors:all.flatMap(x=>x.errors),usage:quota.usage});
      }
      const inferredDomains = cat === "jobs"
        ? "gov.bd,teletalk.com.bd,bpsc.gov.bd,police.gov.bd,army.mil.bd,navy.mil.bd,airforce.mil.bd"
        : /অর্থনীতি|বাজেট|জিডিপি|মূল্যস্ফীতি|মুদ্রাস্ফীতি|রাজস্ব|কর|এনবিআর|বাংলাদেশ ব্যাংক|economic|budget|gdp|inflation|revenue|tax|nbr|bangladesh bank/i.test(q)
          ? "bb.org.bd,bbs.gov.bd,mof.gov.bd,nbr.gov.bd,planning.gov.bd"
          : "";
      const filters={dateFrom:String(b.dateFrom||""),dateTo:String(b.dateTo||""),domains:String(b.domains||inferredDomains)};
      if(filters.dateFrom && !/^\d{4}-\d{2}-\d{2}$/.test(filters.dateFrom)) return response({success:false,error:"তারিখের format সঠিক নয়"},400);
      if(filters.dateTo && !/^\d{4}-\d{2}-\d{2}$/.test(filters.dateTo)) return response({success:false,error:"তারিখের format সঠিক নয়"},400);
      for(const value of [filters.dateFrom,filters.dateTo].filter(Boolean)){const d=new Date(value+"T00:00:00Z");if(!Number.isFinite(d.getTime())||d.toISOString().slice(0,10)!==value)return response({success:false,error:"বাস্তব ক্যালেন্ডার তারিখ দিন"},400)}
      if(filters.dateFrom&&filters.dateTo&&filters.dateFrom>filters.dateTo)return response({success:false,error:"শুরুর তারিখ শেষ তারিখের পরে হতে পারবে না"},400);
      if(!env.DB) return response({success:false,error:"Quota যাচাইয়ের জন্য D1 DB binding প্রয়োজন।"},503);
      await ensureTables(env);
      const quota=await enforceQuota(req,env);
      if(!quota.usage.allowed) return quotaExceeded(quota.usage);
      const s=await searchWeb(q,cat,filters),items=s.results||[];
      const cm=q.match(/([০-৯0-9]+)\s*(?:টি|টা)?\s*খবর/);
      const map={"০":"0","১":"1","২":"2","৩":"3","৪":"4","৫":"5","৬":"6","৭":"7","৮":"8","৯":"9"};
      const count=cm?Math.min(10,Math.max(1,Number(cm[1].replace(/[০-৯]/g,d=>map[d])))):5;
      let answer;
      if(!items.length) answer="দুঃখিত, সার্চ উৎস থেকে যাচাইযোগ্য ফলাফল পাওয়া যায়নি। কোনো খবর বা তারিখ বানিয়ে দেখানো হচ্ছে না।";
      else if(cat==="jobs"||isBangladeshNewsQuery(q)||isLatestQuery(q)) answer=formatNews(items,count);
      else {
        const snippets=items.slice(0,10).map((x,i)=>`${i+1}. ${x.title}\nউৎস: ${x.source}\nপ্রকাশ: ${x.publishedBangla}\nলিংক: ${x.url}\n${x.snippet||""}`).join("\n\n");
        try { answer=await askAI(env,`প্রশ্ন: ${q}\n\nসার্চ ফলাফল:\n${snippets}`,"শুধু সার্চ ফলাফলের তথ্য ব্যবহার করবে; তথ্য, তারিখ বা উৎস বানাবে না।"); }
        catch { answer=formatNews(items,count); }
      }
      return response({success:true,answer,results:items,providerCount:[...new Set(items.map(x=>x.source))].length,checkedProviders:s.checkedProviders,searchErrors:s.errors||[],usage:quota.usage,bangladeshTime:new Date().toLocaleString("bn-BD",{timeZone:"Asia/Dhaka"})});
    } catch(e) {
      console.error("RESEARCH_ERROR",e);
      return response({success:false,answer:"Live Web Search এই মুহূর্তে কাজ করছে না। কিছুক্ষণ পরে আবার চেষ্টা করুন।",results:[],error:String(e.message||e)},e?.status||502);
    }
  }
  if(path==="/v1/feature-status"&&method==="GET") return response({success:true,version:"12.1",limits:{dailyFreeRequests:FREE_DAILY_LIMIT,quotaScope:"account_and_ip",maxRequestBodyBytes:MAX_BODY_BYTES},features:{chat:{enabled:Boolean(env.AI),dailyFreeLimit:FREE_DAILY_LIMIT},research:{enabled:true,queryLimit:MAX_RESEARCH_QUERY_CHARS,sourcePageFetch:false},jobs:{enabled:true,officialDomainFilter:true},hsc:{enabled:Boolean(env.AI)},agriculture:{enabled:Boolean(env.AI),officialSourceRequired:true},documents:{enabled:Boolean(env.AI),maxCharacters:MAX_DOC_CHARS,requiresBrowserTextExtraction:true,ocrConfigured:Boolean(env.OCR_API_URL&&env.OCR_API_KEY)},imageGeneration:{enabled:Boolean(env.AI)},imageUnderstanding:{enabled:Boolean(env.AI),modelLicenseMayRequireDashboardAcceptance:true},imageEditing:{enabled:paidEnabled(env)&&Boolean(env.IMAGE_EDIT_API_URL&&env.IMAGE_EDIT_API_KEY)},video:{enabled:paidEnabled(env)&&Boolean(env.VIDEO_API_URL&&env.VIDEO_API_KEY)},voiceTranscription:{enabled:Boolean(env.VOICE_API_URL&&env.VOICE_API_KEY)},agent:{enabled:Boolean(env.AI),execution:false,planningOnly:true},mfa:{enabled:false},passwordReset:{enabled:false},billing:{enabled:false},email:{enabled:Boolean(env.EMAIL_API_URL&&env.EMAIL_API_KEY)}}});
  if(!env.DB) return response({error:"D1 DB binding পাওয়া যায়নি"},500);
  if(!env.AI) return response({error:"Workers AI binding পাওয়া যায়নি"},500);
  await ensureTables(env);

  // Read-only account, usage, organization and admin status endpoints.
  if(path==="/v1/plan"&&method==="GET") {
    const user=await getUser(req,env),u=await readUsage(req,env,user);
    return response({success:true,currency:"BDT",free:{dailyLimit:u.limit,used:u.used,remaining:Math.max(0,u.limit-u.used)},paid:{enabled:paidEnabled(env),requiresExplicitConfirmation:true,paymentGatewayConnected:Boolean(env.PAYMENT_API_URL&&env.PAYMENT_API_KEY)}});
  }
  if(path==="/v1/auth/sessions"&&method==="GET") {
    const user=await getUser(req,env); if(!user) return response({error:"Login required"},401);
    const rows=await env.DB.prepare("SELECT token_hash,expires_at,created_at FROM sessions WHERE user_id=? AND expires_at>datetime('now') ORDER BY created_at DESC").bind(user.id).all();
    const current=getToken(req),currentHash=current?await hash(current):"";
    return response({success:true,sessions:(rows.results||[]).map(x=>({current:x.token_hash===currentHash,expiresAt:x.expires_at,createdAt:x.created_at}))});
  }
  if(path==="/v1/auth/mfa/status"&&method==="GET") {
    const user=await getUser(req,env); if(!user) return response({error:"Login required"},401);
    const row=await env.DB.prepare("SELECT mfa_enabled FROM user_settings WHERE user_id=?").bind(user.id).first();
    return response({success:true,enabled:Boolean(row?.mfa_enabled),available:false,message:"MFA enrollment provider/setup এখনো configure করা হয়নি।"});
  }
  if(path==="/v1/organizations/me"&&method==="GET") {
    const user=await getUser(req,env); if(!user) return response({error:"Login required"},401);
    const rows=await env.DB.prepare("SELECT o.id,o.name,m.role FROM memberships m JOIN organizations o ON o.id=m.org_id WHERE m.user_id=?").bind(user.id).all();
    return response({success:true,organizations:rows.results||[]});
  }
  if(path==="/v1/organizations/usage"&&method==="GET") {
    const user=await getUser(req,env); if(!user) return response({error:"Login required"},401);
    const rows=await env.DB.prepare("SELECT o.id,o.name,m.role FROM memberships m JOIN organizations o ON o.id=m.org_id WHERE m.user_id=?").bind(user.id).all();
    if(!rows.results?.length) return response({success:true,organizations:[],message:"কোনো organization membership নেই"});
    return response({success:true,organizations:rows.results.map(x=>({id:x.id,name:x.name,role:x.role,usageReportingConfigured:false}))});
  }
  if(path==="/v1/admin/health"&&method==="GET") {
    return response({success:true,app:"Bangladesh AI",version:"12.1",database:Boolean(env.DB),workersAI:Boolean(env.AI),ocrConfigured:Boolean(env.OCR_API_URL&&env.OCR_API_KEY),imageEditConfigured:Boolean(env.IMAGE_EDIT_API_URL&&env.IMAGE_EDIT_API_KEY),videoConfigured:Boolean(env.VIDEO_API_URL&&env.VIDEO_API_KEY),voiceConfigured:Boolean(env.VOICE_API_URL&&env.VOICE_API_KEY),paymentConfigured:Boolean(env.PAYMENT_API_URL&&env.PAYMENT_API_KEY),paidFeaturesEnabled:paidEnabled(env)});
  }
  if(path==="/v1/admin/dashboard"&&method==="GET") {
    const user=await getUser(req,env); if(!(await isAdmin(user,env))) return response({error:"Admin permission required"},403);
    const users=await env.DB.prepare("SELECT COUNT(*) AS total FROM users").first();
    const requests=await env.DB.prepare("SELECT COUNT(*) AS pending FROM data_requests WHERE status='pending'").first();
    return response({success:true,users:users?.total||0,pendingDataRequests:requests?.pending||0,providers:{workersAI:Boolean(env.AI),ocr:Boolean(env.OCR_API_URL&&env.OCR_API_KEY),imageEdit:Boolean(env.IMAGE_EDIT_API_URL&&env.IMAGE_EDIT_API_KEY),video:Boolean(env.VIDEO_API_URL&&env.VIDEO_API_KEY),payment:Boolean(env.PAYMENT_API_URL&&env.PAYMENT_API_KEY)}});
  }
  if(path==="/v1/admin/audit-logs"&&method==="GET") {
    const user=await getUser(req,env); if(!(await isAdmin(user,env))) return response({error:"Admin permission required"},403);
    const rows=await env.DB.prepare("SELECT action,target,details,created_at FROM audit_logs ORDER BY created_at DESC LIMIT 100").all();
    return response({success:true,logs:rows.results||[]});
  }
  if(path==="/v1/billing/portal"&&method==="GET") {
    const user=await getUser(req,env); if(!user) return response({error:"Login required"},401);
    if(!paidEnabled(env)||!env.PAYMENT_API_URL||!env.PAYMENT_API_KEY) return response({success:false,error:"Payment Gateway এখনো configure করা হয়নি; কোনো payment নেওয়া হচ্ছে না।"},501);
    return response({success:false,error:"নির্দিষ্ট Payment Provider-এর checkout/portal contract configure করতে হবে।"},501);
  }

  if(["/v1/auth/signup","/v1/auth/login","/api/auth/signup","/api/auth/login"].includes(path)) {
    if(method!=="POST") return response({error:"Method not allowed"},405);
    if(!(await rateLimit(req,env))) return response({error:"অনেকবার চেষ্টা করেছেন। ১৫ মিনিট পরে চেষ্টা করুন।"},429);
    const b=await readJSON(req),email=String(b.email||"").trim().toLowerCase(),password=String(b.password||"");
    if(email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)) return response({error:"সঠিক Email দিন"},400);
    if(password.length<8||password.length>128) return response({error:"Password ৮ থেকে ১২৮ অক্ষরের হতে হবে"},400);
    const old=await env.DB.prepare("SELECT id,email,name,password_hash FROM users WHERE email=?").bind(email).first();
    if(path.endsWith("/signup")) {
      if(old) return response({error:"এই Email দিয়ে account আছে"},409);
      const salt=crypto.randomUUID(),digest=await passwordHash(password,salt),user={id:crypto.randomUUID(),email,name:String(b.name||email.split("@")[0]).slice(0,100)};
      await env.DB.prepare("INSERT INTO users(id,email,name,password_hash) VALUES(?,?,?,?)").bind(user.id,email,user.name,salt+":"+digest).run();
      return createSession(env,user);
    }
    if(!old?.password_hash) return response({error:"Email অথবা Password ভুল"},401);
    const [salt,stored]=old.password_hash.split(":");
    if(!salt||!stored||!sameHash(await passwordHash(password,salt),stored)) return response({error:"Email অথবা Password ভুল"},401);
    return createSession(env,old);
  }
  if(["/api/auth/google","/v1/auth/google"].includes(path)&&method==="POST") {
    const b=await readJSON(req);
    if(!b.credential) return response({error:"Google credential missing"},400);
    const vr=await fetch("https://oauth2.googleapis.com/tokeninfo?id_token="+encodeURIComponent(b.credential),{signal:AbortSignal.timeout(12000)});
    if(!vr.ok) return response({error:"Invalid Google login"},401);
    const g=await vr.json();
    if(g.aud!==GOOGLE_CLIENT_ID||String(g.email_verified)!=="true"||!g.sub||!g.email) return response({error:"Google verification failed"},401);
    const email=g.email.toLowerCase(),old=await env.DB.prepare("SELECT id,email,name,password_hash FROM users WHERE email=?").bind(email).first();
    let user;
    if(old) {
      user={id:old.id,email,name:g.name||old.name||email};
      await env.DB.prepare("UPDATE users SET name=? WHERE id=?").bind(user.name,user.id).run();
    } else {
      user={id:g.sub,email,name:g.name||email};
      await env.DB.prepare("INSERT INTO users(id,email,name) VALUES(?,?,?)").bind(user.id,email,user.name).run();
    }
    return createSession(env,user);
  }
  if(["/api/auth/me","/v1/auth/me"].includes(path)&&method==="GET") {
    const user=await getUser(req,env);
    return user?response({success:true,user}):response({error:"Not logged in"},401);
  }
  if(["/api/auth/logout","/v1/auth/logout"].includes(path)&&method==="POST") {
    const token=getToken(req);
    if(token) await env.DB.prepare("DELETE FROM sessions WHERE token_hash=?").bind(await hash(token)).run();
    return response({success:true,message:"Logout হয়েছে"});
  }
  if(["/api/memory","/v1/memory"].includes(path)) {
    const user=await getUser(req,env);
    if(!user) return response({error:"Login required"},401);
    if(method==="GET") {
      const r=await env.DB.prepare("SELECT memory_key,memory_value,updated_at FROM memories WHERE user_id=? ORDER BY updated_at DESC").bind(user.id).all();
      return response({success:true,memories:r.results||[]});
    }
    if(method==="POST") {
      const b=await readJSON(req),key=String(b.key||"").trim(),value=typeof b.value==="string"?b.value.trim():"";
      if(!key||!value) return response({error:"key and value required"},400);
      await env.DB.prepare(`INSERT INTO memories(user_id,memory_key,memory_value) VALUES(?,?,?) ON CONFLICT(user_id,memory_key) DO UPDATE SET memory_value=excluded.memory_value,updated_at=CURRENT_TIMESTAMP`).bind(user.id,key.slice(0,200),value.slice(0,5000)).run();
      return response({success:true,message:"Memory saved"});
    }
    if(method==="DELETE") {
      const b=await readJSON(req);
      if(b.key) await env.DB.prepare("DELETE FROM memories WHERE user_id=? AND memory_key=?").bind(user.id,String(b.key)).run();
      else await env.DB.prepare("DELETE FROM memories WHERE user_id=?").bind(user.id).run();
      return response({success:true,message:"Memory deleted"});
    }
    return response({error:"Method not allowed"},405);
  }
  if(method!=="POST") return response({error:"Endpoint not found",path},404);
  const body=await readJSON(req);

  if(path==="/v1/plan"&&method==="POST") {
    const user=await getUser(req,env),u=await readUsage(req,env,user);
    return response({success:true,currency:"BDT",free:{dailyLimit:u.limit,used:u.used,remaining:Math.max(0,u.limit-u.used)},paid:{enabled:paidEnabled(env),requiresExplicitConfirmation:true,paymentGatewayConnected:Boolean(env.PAYMENT_API_URL&&env.PAYMENT_API_KEY)}});
  }
  if(path==="/v1/auth/sessions/revoke-others") {
    const user=await getUser(req,env); if(!user) return response({error:"Login required"},401);
    const token=getToken(req); if(!token) return response({error:"Current session missing"},401);
    const currentHash=await hash(token);
    await env.DB.prepare("DELETE FROM sessions WHERE user_id=? AND token_hash<>?").bind(user.id,currentHash).run();
    await audit(env,user,"auth.sessions_revoked","other_sessions",{});
    return response({success:true,message:"অন্য সব session revoke করা হয়েছে"});
  }
  if(["/v1/auth/verify-email","/v1/auth/password/reset/confirm","/v1/auth/mfa/enroll","/v1/auth/mfa/verify"].includes(path)) {
    return response({success:false,error:"এই security flow-এর email delivery / MFA provider ও verification policy এখনো configure করা হয়নি; নিরাপত্তার কারণে request সম্পন্ন করা হয়নি।"},501);
  }
  if(path==="/v1/settings/privacy") {
    const user=await getUser(req,env); if(!user) return response({error:"Login required"},401);
    if(body.consent!==true) return response({error:"Privacy consent required"},400);
    const notifications=["all","security","none"].includes(body.notifications)?body.notifications:"all";
    await env.DB.prepare(`INSERT INTO user_settings(user_id,notifications,updated_at) VALUES(?,?,CURRENT_TIMESTAMP) ON CONFLICT(user_id) DO UPDATE SET notifications=excluded.notifications,updated_at=CURRENT_TIMESTAMP`).bind(user.id,notifications).run();
    await env.DB.prepare("INSERT INTO consent_records(id,user_id,consent_type,consent_version,granted) VALUES(?,?,?,?,1)").bind(crypto.randomUUID(),user.id,"privacy","1.0").run();
    await audit(env,user,"privacy.consent","privacy",{notifications});
    return response({success:true,message:"Privacy preference সংরক্ষণ হয়েছে"});
  }
  if(path==="/v1/account/export") {
    const user=await getUser(req,env); if(!user) return response({error:"Login required"},401);
    const [memories,settings,consents]=await Promise.all([
      env.DB.prepare("SELECT memory_key,memory_value,updated_at FROM memories WHERE user_id=?").bind(user.id).all(),
      env.DB.prepare("SELECT language,notifications,mfa_enabled,updated_at FROM user_settings WHERE user_id=?").bind(user.id).first(),
      env.DB.prepare("SELECT consent_type,consent_version,granted,created_at FROM consent_records WHERE user_id=? ORDER BY created_at DESC").bind(user.id).all()
    ]);
    await audit(env,user,"account.export","self",{});
    return response({success:true,exportedAt:new Date().toISOString(),user,memories:memories.results||[],settings:settings||{},consents:consents.results||[],note:"এই export-এ browser-local chat history বা external provider-এর retained data নেই।"});
  }
  if(path==="/v1/account/delete-request") {
    const user=await getUser(req,env); if(!user) return response({error:"Login required"},401);
    if(body.confirm!==true) return response({error:"Explicit confirmation required"},400);
    const id=crypto.randomUUID();
    await env.DB.prepare("INSERT INTO data_requests(id,user_id,request_type,status,details) VALUES(?,?,?,'pending',?)").bind(id,user.id,"account_deletion",JSON.stringify({email:user.email})).run();
    await audit(env,user,"account.delete_requested",id,{});
    return response({success:true,requestId:id,message:"Account deletion request pending review; account এখনই মুছে ফেলা হয়নি।"});
  }
  if(path==="/v1/auth/password/reset/request") {
    const email=String(body.email||"").trim().toLowerCase();
    if(!EMAIL_RE.test(email)) return response({error:"সঠিক email দিন"},400);
    if(!env.EMAIL_API_URL||!env.EMAIL_API_KEY) return response({success:false,error:"Password recovery-এর জন্য EMAIL_API_URL ও EMAIL_API_KEY এবং নির্দিষ্ট email provider contract configure করতে হবে।"},501);
    return response({success:false,error:"Email provider adapter এখনো নির্বাচন করা হয়নি; password reset email পাঠানো হয়নি।"},501);
  }
  if(path==="/v1/organizations") {
    const user=await getUser(req,env); if(!user) return response({error:"Login required"},401);
    const name=String(body.name||"").trim(); if(name.length<2||name.length>120) return response({error:"Organization name ২-১২০ অক্ষরের মধ্যে দিন"},400);
    const id=crypto.randomUUID();
    await env.DB.prepare("INSERT INTO organizations(id,name,owner_user_id) VALUES(?,?,?)").bind(id,name,user.id).run();
    await env.DB.prepare("INSERT INTO memberships(org_id,user_id,role) VALUES(?,?, 'owner')").bind(id,user.id).run();
    await env.DB.prepare("INSERT INTO organization_settings(org_id) VALUES(?)").bind(id).run();
    await audit(env,user,"organization.created",id,{name});
    return response({success:true,organization:{id,name,role:"owner"}});
  }
  if(path==="/v1/organizations/settings") {
    const user=await getUser(req,env); if(!user) return response({error:"Login required"},401);
    const orgId=String(body.orgId||"");
    const member=await env.DB.prepare("SELECT role FROM memberships WHERE org_id=? AND user_id=?").bind(orgId,user.id).first();
    if(!member||!['owner','admin'].includes(member.role)) return response({error:"Organization owner/admin permission required"},403);
    const requestedDays=Number(body.retentionDays??365);
    if(!Number.isFinite(requestedDays)) return response({error:"সঠিক retentionDays দিন"},400);
    const days=Math.min(3650,Math.max(30,Math.floor(requestedDays)));
    await env.DB.prepare(`INSERT INTO organization_settings(org_id,retention_days,sso_enabled,updated_at) VALUES(?,?,0,CURRENT_TIMESTAMP) ON CONFLICT(org_id) DO UPDATE SET retention_days=excluded.retention_days,updated_at=CURRENT_TIMESTAMP`).bind(orgId,days).run();
    await audit(env,user,"organization.settings_updated",orgId,{retentionDays:days});
    return response({success:true,message:"Organization retention setting সংরক্ষণ হয়েছে",retentionDays:days,ssoEnabled:false});
  }
  if(path==="/v1/organizations/invites") {
    const user=await getUser(req,env); if(!user) return response({error:"Login required"},401);
    const email=String(body.email||"").trim().toLowerCase(); if(!EMAIL_RE.test(email)) return response({error:"সঠিক email দিন"},400);
    const membership=await env.DB.prepare("SELECT o.id,o.name,m.role FROM memberships m JOIN organizations o ON o.id=m.org_id WHERE m.user_id=? AND m.role IN ('owner','admin') LIMIT 1").bind(user.id).first();
    if(!membership) return response({error:"Organization owner/admin permission required"},403);
    const id=crypto.randomUUID(),token=crypto.randomUUID()+crypto.randomUUID();
    await env.DB.prepare("INSERT INTO org_invites(id,org_id,email,role,token_hash,expires_at,status) VALUES(?,?,?,?,?,datetime('now','+7 days'),'pending')").bind(id,membership.id,email,["admin","member"].includes(body.role)?body.role:"member",await hash(token)).run();
    await audit(env,user,"organization.invite_created",id,{email,role:body.role||"member"});
    return response({success:true,inviteId:id,status:"pending_email_delivery",message:"Invite record তৈরি হয়েছে; Email provider না থাকায় invitation email পাঠানো হয়নি।"});
  }
  if(path==="/v1/documents/ocr") {
    const file=String(body.file||""); if(!file) return response({error:"OCR-এর জন্য page image প্রয়োজন"},400);
    let bytes; try { bytes=b64Bytes(file); } catch { return response({error:"OCR image data সঠিক নয়"},400); }
    if(bytes.length>8*1024*1024) return response({error:"OCR page image সর্বোচ্চ ৮ MB"},413);
    if(!env.OCR_API_URL||!env.OCR_API_KEY) return response({success:false,error:"OCR Provider configure করা হয়নি। OCR_API_URL ও OCR_API_KEY Worker Secret-এ যোগ করুন।"},501);
    const quota=await enforceQuota(req,env); if(!quota.usage.allowed) return quotaExceeded(quota.usage);
    const call=await configuredProvider(env,"OCR_API_URL","OCR_API_KEY",{image:file,mimeType:String(body.mimeType||"image/jpeg"),language:"ben+eng",filename:String(body.filename||"document-page")});
    const text=String(call.data.text||call.data.extractedText||call.data.answer||"");
    if(!text.trim()) return response({success:false,error:"OCR Provider থেকে text পাওয়া যায়নি"},502);
    return response({success:true,text,pages:[{page:Number(body.page||1),text}],usage:quota.usage});
  }

  if(["/api/chat","/v1/chat"].includes(path)) {
    await requireAI(env);
    const user=await getUser(req,env);
    if(body.mode==="paid") return response({error:"Paid AI এখনো এই Worker-এ চালু করা হয়নি।"},402);
    const prompt=String(body.message||body.prompt||"").trim();
    if(!prompt) return response({error:"Message is empty"},400);
    const usage=await consumeUsage(req,env,user);
    if(!usage.allowed) return response({error:"আজকের Free AI limit শেষ।",usage},429);
    let memory="";
    if(user) {
      const saved=await env.DB.prepare("SELECT memory_key,memory_value FROM memories WHERE user_id=? ORDER BY updated_at DESC LIMIT 30").bind(user.id).all();
      memory=(saved.results||[]).map(x=>x.memory_key+": "+x.memory_value).join("\n").slice(0,12000);
    }
    const hist=body.history||body.messages||body.chatHistory||[];
    const history=Array.isArray(hist)?hist.slice(-12).map(x=>(["assistant","ai","bot"].includes(String(x.role||x.type).toLowerCase())?"AI":"User")+": "+String(x.content||x.text||x.message||"").slice(0,2500)).join("\n"):"";
    const extra=memory?"ব্যবহারকারীর নিজে সংরক্ষণ করা তথ্য:\n"+memory:"ব্যবহারকারীর কোনো সংরক্ষিত ব্যক্তিগত তথ্য নেই; পরিচয় অনুমান করবে না।";
    const answer=await askAI(env,(history?"আগের কথোপকথন:\n"+history+"\n\n":"")+"ব্যবহারকারীর প্রশ্ন:\n"+prompt,extra);
    return response({success:true,response:answer,answer,reply:answer,message:answer,text:answer,content:answer,mode:"free",usage:{used:usage.used,limit:usage.limit,remaining:Math.max(0,usage.limit-usage.used)},user:user?{name:user.name,email:user.email}:null});
  }
  if(path==="/v1/learn") {
    await requireAI(env);
    const q=String(body.question||body.prompt||"").trim();
    if(!q) return response({error:"প্রশ্ন লিখুন"},400);
    const quota=await enforceQuota(req,env); if(!quota.usage.allowed) return quotaExceeded(quota.usage);
    const agriculture=["agriculture","কৃষি"].includes(String(body.subject||body.mode).toLowerCase());
    if(agriculture) {
      const domains="dae.gov.bd,brri.gov.bd,bari.gov.bd,ais.gov.bd,bamis.gov.bd";
      const s=await searchWeb(q+" Bangladesh official crop advisory", "general", {domains});
      const items=(s.results||[]).slice(0,8);
      if(!items.length) return response({success:true,answer:"এই প্রশ্নের জন্য নির্ভরযোগ্য সরকারি কৃষি উৎস থেকে যাচাইযোগ্য তথ্য পাওয়া যায়নি। তাই নির্দিষ্ট কীটনাশক/ছত্রাকনাশকের নাম, মাত্রা, সার প্রয়োগের পরিমাণ বা ফলনের হিসাব অনুমান করে বলছি না। ফসলের নাম, জাত, বয়স, আক্রান্ত অংশের পরিষ্কার ছবি ও এলাকার তথ্যসহ স্থানীয় উপসহকারী কৃষি কর্মকর্তা বা কৃষি কল সেন্টার ১৬১২৩-এ যোগাযোগ করুন।",results:[],sourceStatus:"no_verified_official_source",searchErrors:s.errors||[]});
      const evidence=items.map((x,i)=>`${i+1}. ${x.title}
প্রতিষ্ঠান/উৎস: ${x.source}
লিংক: ${x.url}
প্রকাশ: ${x.publishedBangla}
সারাংশ: ${x.snippet||"সার্চ ফলাফলে বিস্তারিত বিবরণ নেই"}`).join("\n\n");
      const answer=await askAI(env,"কৃষি প্রশ্ন: "+q+"\n\nসরকারি উৎস থেকে পাওয়া তথ্য:\n"+evidence,"তুমি বাংলাদেশের কৃষি সহায়ক। কেবল প্রদত্ত উৎসের তথ্যকে প্রমাণ হিসেবে ব্যবহার করবে। রোগ নির্ণয় নিশ্চিত না হলে সম্ভাবনা হিসেবে বলবে। উৎসে স্পষ্টভাবে না থাকলে কীটনাশক/ছত্রাকনাশকের ব্র্যান্ড, ডোজ, মিশ্রণ, সার কেজি/একর, ফলন বা খরচের সংখ্যা দেবে না। ব্যাকটেরিয়া ও ছত্রাকজনিত রোগ গুলিয়ে ফেলবে না। উৎসের লিংক ও প্রতিষ্ঠান উল্লেখ করবে। উৎস অপর্যাপ্ত হলে তা স্পষ্ট বলবে এবং স্থানীয় কৃষি কর্মকর্তার পরামর্শ নিতে বলবে.");
      return response({success:true,answer,results:items,sourceStatus:"official_sources_found",searchErrors:s.errors||[],usage:quota.usage});
    }
    const answer=await askAI(env,q,"তুমি বাংলাদেশের HSC পাঠ্যক্রমের একজন সহায়ক শিক্ষক। বিষয় ও বোর্ডের পাঠ্যক্রম অনুযায়ী ধাপে ধাপে ব্যাখ্যা, সংজ্ঞা, উদাহরণ, পরীক্ষার উপযোগী উত্তর ও অনুশীলনী দাও। পাঠ্যবইয়ের নির্দিষ্ট উদ্ধৃতি বা পৃষ্ঠা নম্বর নিশ্চিত না হলে বানাবে না। প্রশ্নের বিষয় অস্পষ্ট হলে প্রয়োজনীয় একটি প্রশ্ন করবে।");
    return response({success:true,answer,subject:"hsc",usage:quota.usage});
  }
  if(path==="/v1/jobs") {
    const q=String(body.query||body.question||body.prompt||"বাংলাদেশের সর্বশেষ চাকরির নিয়োগ বিজ্ঞপ্তি").trim();
    if(q.length>MAX_RESEARCH_QUERY_CHARS) return response({error:"সার্চ প্রশ্ন সর্বোচ্চ ১৫০০ অক্ষরের মধ্যে দিন"},400);
    const quota=await enforceQuota(req,env); if(!quota.usage.allowed) return quotaExceeded(quota.usage);
    const domains=String(body.domains||"gov.bd,teletalk.com.bd,bpsc.gov.bd,police.gov.bd,army.mil.bd,navy.mil.bd,airforce.mil.bd");
    const s=await searchWeb(q+" official recruitment circular application deadline qualification", "jobs", {domains});
    const answer=s.results.length?"শুধু নির্দিষ্ট সরকারি/নিয়োগ-সংশ্লিষ্ট ডোমেইনে পাওয়া ফলাফল দেখানো হলো। আবেদন করার আগে মূল বিজ্ঞপ্তি ও deadline খুলে যাচাই করুন.\n\n"+formatNews(s.results,10):"নির্ধারিত সরকারি/নিয়োগ-সংশ্লিষ্ট ডোমেইনে যাচাইযোগ্য বিজ্ঞপ্তি পাওয়া যায়নি। কোনো পদ, বেতন, যোগ্যতা বা deadline অনুমান করে দেখানো হচ্ছে না।";
    return response({success:true,answer,results:s.results,searchErrors:s.errors,sourcePolicy:"official_domain_filter",verifiedApplicationStatus:false,usage:quota.usage});
  }
  if(path==="/v1/code/review") {
    await requireAI(env);
    const code=String(body.code||"");
    if(!code.trim()) return response({error:"কোড পাওয়া যায়নি"},400);
    if(code.length>22000) return response({error:"কোড ২২,০০০ অক্ষরের মধ্যে দিন"},413);
    const quota=await enforceQuota(req,env); if(!quota.usage.allowed) return quotaExceeded(quota.usage);
    const answer=await askAI(env,"কোড:\n"+code+"\nসমস্যা:\n"+String(body.prompt||"কোড পরীক্ষা করো"),"প্রথমে সংক্ষেপে সমস্যা চিহ্নিত করো। তারপর প্রয়োজন হলে সম্পূর্ণ সংশোধিত কোড একটিমাত্র সম্পূর্ণ code block-এ দাও; মাঝপথে কেটো না, placeholder বা অসম্পূর্ণ অংশ রেখো না। কোড না চাইলে শুধু ব্যাখ্যা দাও।");
    return response({success:true,answer,usage:quota.usage});
  }
  if(path==="/v1/agents/run") {
    await requireAI(env);
    if(body.requireConfirmation!==true) return response({error:"Confirmation প্রয়োজন"},400);
    const task=String(body.task||"").trim();
    if(!task) return response({error:"কাজের বিবরণ দিন"},400);
    const quota=await enforceQuota(req,env); if(!quota.usage.allowed) return quotaExceeded(quota.usage);
    const answer=await askAI(env,"শুধু এই নতুন কাজটি বিবেচনা করো; আগের কোনো কাজ বা কথোপকথন ব্যবহার করবে না.\nব্যবহারকারীর কাজ:\n"+task,"কাজটি সম্পন্ন করার ধাপে ধাপে পরিকল্পনা দাও। বাইরের কোনো কাজ execute করবে না। কাজ সম্পন্ন হয়েছে বলে দাবি করবে না। কোনো নাম, পরিবার, লক্ষ্য বা ব্যক্তিগত তথ্য অনুমান করবে না।");
    return response({success:true,answer,actionsExecuted:false,usage:quota.usage});
  }
  if(path==="/v1/documents") {
    await requireAI(env);
    const content=String(body.text||"");
    if(!content.trim()) return response({error:"Document text পাওয়া যায়নি"},400);
    if(content.length>MAX_DOC_CHARS) return response({error:"সর্বোচ্চ ১২০,০০০ অক্ষর পাঠান। বড় PDF ভাগ করে পাঠাতে হবে।"},413);
    const quota=await enforceQuota(req,env); if(!quota.usage.allowed) return quotaExceeded(quota.usage);
    const question=String(body.question||body.prompt||"ডকুমেন্ট বিশ্লেষণ করো");
    const chunks=content.match(/[\s\S]{1,20000}/g)||[];
    const parts=[];
    for(let i=0;i<chunks.length;i++){parts.push(await askAI(env,`অংশ ${i+1}/${chunks.length}। প্রশ্ন: ${question}\n${chunks[i]}`,"শুধু এই অংশের প্রাসঙ্গিক তথ্য দাও; না থাকলে তা বলো।"));}
    const answer=parts.length===1?parts[0]:await askAI(env,`প্রশ্ন: ${question}\nঅংশভিত্তিক বিশ্লেষণ:\n${parts.join("\n\n").slice(0,24000)}`,"শুধু প্রদত্ত অংশগুলোর তথ্য থেকে উত্তর দাও।");
    return response({success:true,answer,usage:quota.usage,document:{characters:content.length,chunkCount:chunks.length,processedAllChunks:true,sourcePageLabelsPreserved:/পৃষ্ঠা\s*\d+/.test(content)}});
  }
  if(path==="/v1/images/generate") {
    await requireAI(env);
    if(!body.prompt) return response({error:"ছবি তৈরির prompt দিন"},400);
    const quota=await enforceQuota(req,env); if(!quota.usage.allowed) return quotaExceeded(quota.usage);
    const r=await env.AI.run(IMAGE_MODEL,{prompt:String(body.prompt).slice(0,2000)});
    const img=r?.image||r?.result?.image||r?.result?.response||r?.response||r;
    let bytes=null;
    if(img instanceof Response) bytes=new Uint8Array(await img.arrayBuffer());
    else if(typeof img==="string") return response({success:true,imageUrl:img.startsWith("data:")?img:"data:image/png;base64,"+img,answer:"ছবি তৈরি হয়েছে",usage:quota.usage});
    else if(img instanceof Uint8Array) bytes=img;
    else if(img instanceof ArrayBuffer) bytes=new Uint8Array(img);
    else if(ArrayBuffer.isView(img)) bytes=new Uint8Array(img.buffer,img.byteOffset,img.byteLength);
    if(!bytes?.length) return response({error:"Image response পাওয়া যায়নি",format:typeof img},502);
    return response({success:true,imageUrl:bytesToDataURL(bytes),answer:"ছবি তৈরি হয়েছে",mode:"Workers AI",usage:quota.usage});
  }
  if(path==="/v1/images/understand") {
    await requireAI(env);
    if(!body.image) return response({error:"ছবি পাওয়া যায়নি"},400);
    let bytes; try { bytes=b64Bytes(body.image); } catch { return response({error:"Image data সঠিক নয়"},400); }
    if(bytes.length>8*1024*1024) return response({error:"ছবির সাইজ ৮ MB-এর মধ্যে রাখুন"},413);
    const quota=await enforceQuota(req,env); if(!quota.usage.allowed) return quotaExceeded(quota.usage);
    let r;
    try { r=await env.AI.run(VISION_MODEL,{messages:[{role:"user",content:[{type:"text",text:String(body.prompt||"ছবিটি বর্ণনা করো").slice(0,3000)},{type:"image",image:[...bytes]}]}],max_tokens:900}); }
    catch(e) {
      const msg=String(e?.message||e);
      if(/license|5016|consent|agree|domicile/i.test(msg)) return response({success:false,error:"Cloudflare Workers AI-এর Vision model চালাতে Cloudflare Dashboard-এ model-এর License/Terms আপনাকে নিজে পড়ে গ্রহণ করতে হতে পারে। Bangladesh AI আপনার হয়ে কোনো license বা domicile declaration গ্রহণ করবে না।",code:"VISION_MODEL_CONSENT_REQUIRED"},424);
      throw e;
    }
    const answer=textOf(r);
    if(!answer) throw new Error("ছবির AI থেকে উত্তর পাওয়া যায়নি");
    return response({success:true,answer,usage:quota.usage});
  }
  if(path==="/v1/images/edit") {
    if(!paidEnabled(env)) return response({success:false,error:"Image Edit বন্ধ আছে। Provider setup ও PAID_FEATURES_ENABLED=true না করা পর্যন্ত কোনো paid request যাবে না।"},501);
    if(!body.image||!body.prompt) return response({error:"ছবি ও edit prompt প্রয়োজন"},400);
    if(!env.IMAGE_EDIT_API_URL||!env.IMAGE_EDIT_API_KEY) return response({success:false,error:"IMAGE_EDIT_API_URL / IMAGE_EDIT_API_KEY configure করা হয়নি"},501);
    const quota=await enforceQuota(req,env); if(!quota.usage.allowed) return quotaExceeded(quota.usage);
    const call=await configuredProvider(env,"IMAGE_EDIT_API_URL","IMAGE_EDIT_API_KEY",{prompt:String(body.prompt).slice(0,2000),image:String(body.image),mimeType:String(body.mimeType||"image/png")});
    if(!call.configured) return response({success:false,error:"IMAGE_EDIT_API_URL / IMAGE_EDIT_API_KEY configure করা হয়নি"},501);
    return response({success:true,...call.data,answer:call.data.answer||"ছবি এডিটের অনুরোধ সম্পন্ন হয়েছে",usage:quota.usage});
  }
  if(["/v1/media/generate","/v1/media/edit","/v1/media/extend"].includes(path)) {
    if(!paidEnabled(env)) return response({success:false,error:"Video AI বন্ধ আছে। Provider setup ও PAID_FEATURES_ENABLED=true না করা পর্যন্ত কোনো paid request যাবে না।"},501);
    if(!env.VIDEO_API_URL||!env.VIDEO_API_KEY) return response({success:false,error:"VIDEO_API_URL / VIDEO_API_KEY configure করা হয়নি"},501);
    const quota=await enforceQuota(req,env); if(!quota.usage.allowed) return quotaExceeded(quota.usage);
    const call=await configuredProvider(env,"VIDEO_API_URL","VIDEO_API_KEY",{action:path.split("/").pop(),prompt:String(body.prompt||body.task||"").slice(0,3000),video:body.video||null,mimeType:body.mimeType||null});
    if(!call.configured) return response({success:false,error:"VIDEO_API_URL / VIDEO_API_KEY configure করা হয়নি"},501);
    return response({success:true,...call.data,answer:call.data.answer||"Video provider request accepted",usage:quota.usage});
  }
  if(path==="/v1/media/summarize") {
    await requireAI(env);
    const content=String(body.transcript||body.text||"");
    if(!content.trim()) return response({success:false,error:"Raw video analysis চালু হয়নি। ভিডিওর transcript বা text পাঠান।"},501);
    const quota=await enforceQuota(req,env); if(!quota.usage.allowed) return quotaExceeded(quota.usage);
    const answer=await askAI(env,"ভিডিওর transcript:\n"+content.slice(0,25000)+"\nপ্রশ্ন:\n"+String(body.prompt||"ভিডিওটি সংক্ষেপ করো"),"শুধু transcript-এর তথ্য ব্যবহার করবে।");
    return response({success:true,answer,usage:quota.usage});
  }
  if(path==="/v1/voice/transcribe") {
    if(body.text) return response({success:true,text:String(body.text),answer:String(body.text)});
    if(body.audio&&env.VOICE_API_URL&&env.VOICE_API_KEY) {
      const quota=await enforceQuota(req,env); if(!quota.usage.allowed) return quotaExceeded(quota.usage);
      const call=await configuredProvider(env,"VOICE_API_URL","VOICE_API_KEY",{audio:String(body.audio),mimeType:String(body.mimeType||"audio/webm"),language:String(body.language||"bn-BD")});
      const text=String(call.data.text||call.data.transcript||call.data.answer||"");
      if(text) return response({success:true,text,answer:text});
      return response({success:false,error:"Voice provider থেকে transcript পাওয়া যায়নি"},502);
    }
    return response({success:false,error:"Backend audio transcription যুক্ত হয়নি। Browser-এর microphone speech recognition ব্যবহার করুন; server audio চাইলে VOICE_API_URL/KEY configure করুন।"},501);
  }
  return response({error:"Endpoint not found",path},404);
}
export default {
  async fetch(req,env) {
    try { return await handle(req,env); }
    catch(e) {
      console.error("WORKER_ERROR",e?.name,e?.message,e?.stack);
      const status=error?.status||500;
      const safeError=[400,413,429].includes(status)?String(error?.message||"Request গ্রহণ করা যায়নি"):"Server error হয়েছে। কিছুক্ষণ পরে আবার চেষ্টা করুন।";
      return response({success:false,error:safeError,requestId:crypto.randomUUID()},status);
    }
  }
};
