const GOOGLE_CLIENT_ID="980156306366-eu19st1m3o8950jjmtt8mgu2eal0uv5i.apps.googleusercontent.com";
const MODEL="@cf/google/gemma-4-26b-a4b-it";
const IMAGE_MODEL="@cf/black-forest-labs/flux-1-schnell";
const VISION_MODEL="@cf/meta/llama-3.2-11b-vision-instruct";
const IMAGE_EDIT_MODEL="xai/grok-imagine-image";
const VIDEO_MODEL="xai/grok-imagine-video";
const ORIGIN="https://bangladeshai2026.github.io";
const FREE_DAILY_LIMIT=50;
const MAX_DOC_CHARS=30000;

function headers(){
 return {
  "Content-Type":"application/json; charset=utf-8",
  "Access-Control-Allow-Origin":ORIGIN,
  "Access-Control-Allow-Methods":"GET, POST, PUT, DELETE, OPTIONS",
  "Access-Control-Allow-Headers":"Content-Type, Authorization",
  "Vary":"Origin"
 };
}

function response(data,status=200){
 return new Response(JSON.stringify(data),{status,headers:headers()});
}

function getToken(req){
 const a=req.headers.get("Authorization")||"";
 return a.startsWith("Bearer ")?a.slice(7):null;
}

async function hash(value){
 const d=await crypto.subtle.digest("SHA-256",new TextEncoder().encode(String(value)));
 return [...new Uint8Array(d)].map(b=>b.toString(16).padStart(2,"0")).join("");
}

async function passwordHash(password,salt){
 const key=await crypto.subtle.importKey(
  "raw",new TextEncoder().encode(String(password)),
  {name:"PBKDF2"},false,["deriveBits"]
 );
 const bits=await crypto.subtle.deriveBits({
  name:"PBKDF2",salt:new TextEncoder().encode(String(salt)),
  iterations:100000,hash:"SHA-256"
 },key,256);
 return [...new Uint8Array(bits)].map(b=>b.toString(16).padStart(2,"0")).join("");
}

function sameHash(a,b){
 if(!a||!b||a.length!==b.length)return false;
 let diff=0;
 for(let i=0;i<a.length;i++)diff|=a.charCodeAt(i)^b.charCodeAt(i);
 return diff===0;
}

async function ensureTables(env){
 await env.DB.batch([
  env.DB.prepare("CREATE TABLE IF NOT EXISTS auth_limits (key TEXT PRIMARY KEY, attempts INTEGER NOT NULL, started INTEGER NOT NULL)"),
  env.DB.prepare("CREATE TABLE IF NOT EXISTS usage_daily (usage_key TEXT PRIMARY KEY, used INTEGER NOT NULL, day TEXT NOT NULL)")
 ]);
}

async function rateLimit(req,env){
 await ensureTables(env);
 const ip=req.headers.get("CF-Connecting-IP")||"unknown";
 const key=await hash(ip);
 const now=Date.now();
 const windowMs=15*60*1000;

 const r=await env.DB.prepare(`
  INSERT INTO auth_limits(key,attempts,started) VALUES(?,1,?)
  ON CONFLICT(key) DO UPDATE SET
  attempts=CASE WHEN started<? THEN 1 ELSE attempts+1 END,
  started=CASE WHEN started<? THEN ? ELSE started END
  RETURNING attempts
 `).bind(key,now,now-windowMs,now-windowMs,now).first();

 return (r?.attempts||0)<=10;
}

async function createSession(env,user){
 const token=crypto.randomUUID()+crypto.randomUUID();
 await env.DB.prepare(`
  INSERT INTO sessions(token_hash,user_id,expires_at)
  VALUES(?,?,datetime('now','+30 days'))
 `).bind(await hash(token),user.id).run();

 return response({
  success:true,token,
  user:{id:user.id,email:user.email,name:user.name}
 });
}

async function getUser(req,env){
 const token=getToken(req);
 if(!token||!env.DB)return null;

 const s=await env.DB.prepare(`
  SELECT user_id FROM sessions
  WHERE token_hash=? AND expires_at>datetime('now')
 `).bind(await hash(token)).first();

 if(!s)return null;
 return env.DB.prepare(
  "SELECT id,email,name FROM users WHERE id=?"
 ).bind(s.user_id).first();
}

function textOf(r){
 if(typeof r==="string")return r.trim();
 if(!r||typeof r!=="object")return "";

 const candidates=[
  r.response,r.text,r.content,r.output_text,
  r.result?.response,r.result?.text,r.result?.content,
  r.message?.content,r.choices?.[0]?.message?.content,
  r.choices?.[0]?.text
 ];

 for(const x of candidates){
  if(typeof x==="string"&&x.trim())return x.trim();
  if(Array.isArray(x)){
   const s=x.map(p=>typeof p==="string"?p:p?.text||p?.content||"").join("").trim();
   if(s)return s;
  }
 }
 return "";
}

async function askAI(env,prompt,extra=""){
 if(!env.AI)throw new Error("Workers AI binding পাওয়া যায়নি");

 const r=await env.AI.run(MODEL,{
  messages:[
   {
    role:"system",
    content:`তুমি Bangladesh AI। বাংলাদেশের মানুষের সহায়ক AI।
সহজ বাংলায় উত্তর দেবে; ইংরেজি চাইলে ইংরেজিতে।
নিজেকে ChatGPT বলবে না।
ব্যক্তিগত তথ্য অনুমান করবে না।
জানা না থাকলে বলবে জানা নেই।
প্রতিষ্ঠাতা সম্পর্কে জানতে চাইলে বলবে Ekrami Ahmed (Antor)।
নিজে থেকে প্রতিষ্ঠাতার নাম বলবে না।
${extra}`
   },
   {role:"user",content:String(prompt||"").slice(0,30000)}
  ],
  max_tokens:1400
 });

 const answer=textOf(r);
 if(!answer)throw new Error("AI থেকে খালি উত্তর এসেছে");
 return answer;
}

function decodeHTML(v){
 return String(v||"")
 .replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g,"$1")
 .replace(/<script[\s\S]*?<\/script>/gi,"")
 .replace(/<style[\s\S]*?<\/style>/gi,"")
 .replace(/<[^>]*>/g," ")
 .replace(/&amp;/g,"&")
 .replace(/&quot;/g,'"')
 .replace(/&#39;|&apos;/g,"'")
 .replace(/&lt;/g,"<")
 .replace(/&gt;/g,">")
 .replace(/&nbsp;/g," ")
 .replace(/&#(\d+);/g,(_,n)=>String.fromCharCode(Number(n)))
 .replace(/\s+/g," ").trim();
}

function xmlValue(item,tag){
 const m=item.match(new RegExp("<"+tag+"(?:\\s[^>]*)?>([\\s\\S]*?)</"+tag+">","i"));
 return decodeHTML(m?.[1]||"");
}

function cleanNewsURL(v){
 try{
  const u=new URL(v,"https://duckduckgo.com");
  const target=u.searchParams.get("uddg");
  const out=target?new URL(target):u;
  if(!["http:","https:"].includes(out.protocol))return "";
  return out.href;
 }catch{return "";}
}

function relevant(n){
 const t=(n.title+" "+n.snippet+" "+n.url).toLowerCase();
 return !!n.title&&n.title.length>=5&&!!n.url&&
 !["microsoft support","windows support","facebook.com","instagram.com"].some(x=>t.includes(x));
}

function isBangladeshNewsQuery(q){
 return ["বাংলাদেশ","দেশের খবর","আজকের খবর","সর্বশেষ খবর","জাতীয় খবর","রাজনীতি","ঢাকা","bangladesh","latest news","today news"]
 .some(x=>q.toLowerCase().includes(x));
}

async function rssSearch(url,source){
 const r=await fetch(url,{
  headers:{
   "User-Agent":"Mozilla/5.0",
   "Accept":"application/rss+xml, application/xml, text/xml"
  },
  signal:AbortSignal.timeout(10000)
 });

 if(!r.ok)throw new Error(source+" HTTP "+r.status);

 const xml=await r.text();
 const rows=[...xml.matchAll(/<item\b[^>]*>([\s\S]*?)<\/item>/gi)];
 const out=[];

 for(const m of rows){
  const item=m[1];
  const n={
   title:xmlValue(item,"title"),
   url:cleanNewsURL(xmlValue(item,"link")),
   snippet:xmlValue(item,"description").slice(0,700),
   source,
   publishedAt:xmlValue(item,"pubDate")||null
  };

  if(relevant(n)&&!out.some(x=>x.url===n.url))out.push(n);
  if(out.length>=10)break;
 }
 return out;
}

async function gdeltSearch(q){
 const u=new URL("https://api.gdeltproject.org/api/v2/doc/doc");

 u.search=new URLSearchParams({
  query:q,
  mode:"artlist",
  maxrecords:"10",
  format:"json",
  timespan:"3d",
  sort:"datedesc"
 });

 const r=await fetch(u,{
  signal:AbortSignal.timeout(10000)
 });

 if(!r.ok)throw new Error("GDELT HTTP "+r.status);

 const data=await r.json();

 return (data.articles||[]).map(a=>({
  title:a.title,
  url:cleanNewsURL(a.url),
  snippet:"",
  source:a.domain||"GDELT",
  publishedAt:a.seendate||null
 })).filter(relevant);
}

async function searchWeb(query){
 const q=query;
 const bd=isBangladeshNewsQuery(q);

 const jobs=[
  ["Google News Bangla",()=>rssSearch(
   "https://news.google.com/rss/search?"+
   new URLSearchParams({
    q:bd?q+" বাংলাদেশ":q,
    hl:"bn",gl:"BD",ceid:"BD:bn"
   }),"Google News"
  )],

  ["Google News English",()=>rssSearch(
   "https://news.google.com/rss/search?"+
   new URLSearchParams({
    q,hl:"en-US",gl:"BD",ceid:"BD:en"
   }),"Google News"
  )],

  ["Bing News",()=>rssSearch(
   "https://www.bing.com/news/search?format=rss&q="+encodeURIComponent(q),
   "Bing News"
  )],

  ["DuckDuckGo",async()=>{
   const r=await fetch(
    "https://lite.duckduckgo.com/lite/?q="+encodeURIComponent(q),
    {
     headers:{"User-Agent":"Mozilla/5.0"},
     signal:AbortSignal.timeout(10000)
    }
   );

   if(!r.ok)throw new Error("DuckDuckGo HTTP "+r.status);

   const html=await r.text();
   const out=[];

   for(const row of html.matchAll(/<tr[^>]*>([\s\S]*?)<\/tr>/gi)){
    const a=row[1].match(/<a[^>]+href=["']([^"']+)["'][^>]*>([\s\S]*?)<\/a>/i);
    if(!a)continue;

    const n={
     title:decodeHTML(a[2]),
     url:cleanNewsURL(a[1]),
     snippet:"",
     source:"DuckDuckGo",
     publishedAt:null
    };

    if(relevant(n)&&!out.some(x=>x.url===n.url))out.push(n);
    if(out.length>=10)break;
   }
   return out;
  }]
 ];

 if(bd){
  jobs.unshift(
   ["Prothom Alo",()=>rssSearch(
    "https://www.prothomalo.com/feed/",
    "Prothom Alo"
   )],
   ["The Daily Star",()=>rssSearch(
    "https://www.thedailystar.net/top-news/rss.xml",
    "The Daily Star"
   )]
  );
 }

 const settled=await Promise.allSettled(jobs.map(x=>x[1]()));
 const results=[];
 const errors=[];

 settled.forEach((s,i)=>{
  if(s.status==="fulfilled"){
   for(const n of s.value){
    if(n.url&&!results.some(x=>x.url===n.url))results.push(n);
   }
  }else{
   errors.push(jobs[i][0]+": "+String(s.reason?.message||s.reason));
  }
 });

 if(!results.length){
  try{
   results.push(...await gdeltSearch(q));
  }catch(e){
   errors.push("GDELT: "+String(e.message||e));
  }
 }

 return {results:results.slice(0,12),errors};
}

function b64Bytes(data){
 const raw=String(data||"").replace(/^data:[^,]*,/,"");
 const binary=atob(raw);
 const bytes=new Uint8Array(binary.length);
 for(let i=0;i<binary.length;i++)bytes[i]=binary.charCodeAt(i);
 return bytes;
}

function bytesToDataURL(bytes,mime="image/png"){
 let binary="";
 for(let i=0;i<bytes.length;i+=0x8000){
  binary+=String.fromCharCode(...bytes.subarray(i,i+0x8000));
 }
 return "data:"+mime+";base64,"+btoa(binary);
}

function paidEnabled(env){
 return String(env.PAID_FEATURES_ENABLED||"").toLowerCase()==="true";
}

function paidGate(body,env){
 if(!paidEnabled(env))return "Paid AI এখনো enable করা হয়নি।";
 if(body.confirmPaid!==true)return "confirmPaid:true প্রয়োজন।";
 return null;
}

async function checkFreeUsage(req,env,user){
 await ensureTables(env);

 const ip=req.headers.get("CF-Connecting-IP")||"unknown";
 const identity=user?.id||await hash(ip);
 const day=new Date().toISOString().slice(0,10);
 const key=identity+":"+day;

 const r=await env.DB.prepare(`
  INSERT INTO usage_daily(usage_key,used,day) VALUES(?,1,?)
  ON CONFLICT(usage_key) DO UPDATE SET
  used=used+1,day=excluded.day RETURNING used
 `).bind(key,day).first();

 return {
  used:r?.used||1,
  limit:FREE_DAILY_LIMIT,
  allowed:(r?.used||1)<=FREE_DAILY_LIMIT
 };
}

async function handle(req,env){
 const url=new URL(req.url);
 const path=url.pathname;
 const method=req.method;

 if(method==="OPTIONS"){
  return new Response(null,{status:204,headers:headers()});
 }

 if(path==="/"&&method==="GET"){
  return response({
   status:"online",
   app:"Bangladesh AI",
   version:"6.2",
   search:"Google News, Bing, DuckDuckGo, GDELT, Bangladesh RSS",
   paidFeaturesEnabled:paidEnabled(env)
  });
 }

 if(!env.DB||!env.AI){
  return response({error:"DB অথবা AI binding পাওয়া যায়নি"},500);
 }

 if([
  "/v1/auth/signup","/v1/auth/login",
  "/api/auth/signup","/api/auth/login"
 ].includes(path)){

  if(method!=="POST")return response({error:"Method not allowed"},405);

  if(!(await rateLimit(req,env))){
   return response({error:"অনেকবার চেষ্টা করেছেন। ১৫ মিনিট পরে চেষ্টা করুন।"},429);
  }

  const b=await req.json();
  const email=String(b.email||"").trim().toLowerCase();
  const password=String(b.password||"");

  if(email.length>254||!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(email)){
   return response({error:"সঠিক Email দিন"},400);
  }

  if(password.length<12||password.length>128){
   return response({error:"Password 12 থেকে 128 অক্ষরের হতে হবে"},400);
  }

  const old=await env.DB.prepare(
   "SELECT id,email,name,password_hash FROM users WHERE email=?"
  ).bind(email).first();

  if(path.endsWith("/signup")){
   if(old)return response({error:"এই Email দিয়ে account আছে"},409);

   const salt=crypto.randomUUID();
   const digest=await passwordHash(password,salt);
   const user={
    id:crypto.randomUUID(),
    email,
    name:email.split("@")[0]
   };

   try{
    await env.DB.prepare(
     "INSERT INTO users(id,email,name,password_hash) VALUES(?,?,?,?)"
    ).bind(user.id,email,user.name,salt+":"+digest).run();
   }catch(e){
    return response({error:"Account তৈরি করা যায়নি"},409);
   }

   return createSession(env,user);
  }

  if(!old?.password_hash){
   return response({error:"Email অথবা Password ভুল"},401);
  }

  const [salt,stored]=old.password_hash.split(":");

  if(!salt||!sameHash(await passwordHash(password,salt),stored)){
   return response({error:"Email অথবা Password ভুল"},401);
  }

  return createSession(env,old);
 }

 if(["/api/auth/google","/v1/auth/google"].includes(path)&&method==="POST"){
  const b=await req.json();

  if(!b.credential)return response({error:"Google credential missing"},400);

  const vr=await fetch(
   "https://oauth2.googleapis.com/tokeninfo?id_token="+encodeURIComponent(b.credential)
  );

  if(!vr.ok)return response({error:"Invalid Google login"},401);

  const g=await vr.json();

  if(
   g.aud!==GOOGLE_CLIENT_ID||
   String(g.email_verified)!=="true"||
   !g.sub||!g.email
  ){
   return response({error:"Google verification failed"},401);
  }

  const email=g.email.toLowerCase();

  const old=await env.DB.prepare(
   "SELECT id FROM users WHERE email=?"
  ).bind(email).first();

  if(old&&old.id!==g.sub){
   return response({error:"এই Email অন্য account-এ ব্যবহার হয়েছে"},409);
  }

  const user={
   id:g.sub,
   email,
   name:g.name||email
  };

  await env.DB.prepare(`
   INSERT INTO users(id,email,name) VALUES(?,?,?)
   ON CONFLICT(id) DO UPDATE SET
   email=excluded.email,name=excluded.name
  `).bind(user.id,email,user.name).run();

  return createSession(env,user);
 }

 if(["/api/auth/me","/v1/auth/me"].includes(path)&&method==="GET"){
  const user=await getUser(req,env);
  return user?response({success:true,user}):
   response({error:"Not logged in"},401);
 }

 if(["/api/auth/logout","/v1/auth/logout"].includes(path)&&method==="POST"){
  const t=getToken(req);
  if(t){
   await env.DB.prepare(
    "DELETE FROM sessions WHERE token_hash=?"
   ).bind(await hash(t)).run();
  }
  return response({success:true,message:"Logout হয়েছে"});
 }

 if(["/api/memory","/v1/memory"].includes(path)){
  const user=await getUser(req,env);

  if(!user)return response({error:"Login required"},401);

  if(method==="GET"){
   const r=await env.DB.prepare(
    "SELECT memory_key,memory_value,updated_at FROM memories WHERE user_id=? ORDER BY updated_at DESC"
   ).bind(user.id).all();

   return response({success:true,memories:r.results||[]});
  }

  if(method==="POST"){
   const b=await req.json();

   if(!b.key||typeof b.value!=="string"){
    return response({error:"key and value required"},400);
   }

   await env.DB.prepare(`
    INSERT INTO memories(user_id,memory_key,memory_value)
    VALUES(?,?,?)
    ON CONFLICT(user_id,memory_key) DO UPDATE SET
    memory_value=excluded.memory_value,
    updated_at=CURRENT_TIMESTAMP
   `).bind(
    user.id,
    String(b.key).slice(0,200),
    b.value.slice(0,5000)
   ).run();

   return response({success:true,message:"Memory saved"});
  }

  if(method==="DELETE"){
   const b=await req.json();

   if(b.key){
    await env.DB.prepare(
     "DELETE FROM memories WHERE user_id=? AND memory_key=?"
    ).bind(user.id,b.key).run();
   }else{
    await env.DB.prepare(
     "DELETE FROM memories WHERE user_id=?"
    ).bind(user.id).run();
   }

   return response({success:true,message:"Memory deleted"});
  }

  return response({error:"Method not allowed"},405);
 }

 if(method!=="POST"){
  return response({error:"Endpoint not found",path},404);
 }

 const body=await req.json();

 if(path==="/v1/plan"){
  const user=await getUser(req,env);
  const usage=await checkFreeUsage(req,env,user);

  return response({
   success:true,
   currency:"BDT",
   free:{
    dailyLimit:FREE_DAILY_LIMIT,
    used:usage.used,
    remaining:Math.max(0,usage.limit-usage.used)
   },
   paid:{
    enabled:paidEnabled(env),
    requiresExplicitConfirmation:true,
    paymentGatewayConnected:false
   }
  });
 }

 if(path==="/api/chat"||path==="/v1/chat"){
  const user=await getUser(req,env);
  const mode=body.mode==="paid"?"paid":"free";

  if(mode==="paid"){
   const gate=paidGate(body,env);
   if(gate)return response({error:gate},402);
  }else{
   const usage=await checkFreeUsage(req,env,user);
   if(!usage.allowed){
    return response({
     error:"আজকের Free AI limit শেষ।",
     usage
    },429);
   }
  }

  let memory="";

  if(user){
   const saved=await env.DB.prepare(
    "SELECT memory_key,memory_value FROM memories WHERE user_id=?"
   ).bind(user.id).all();

   memory=(saved.results||[])
   .map(m=>m.memory_key+": "+m.memory_value)
   .join("\n");
  }

  const history=Array.isArray(body.history)?
   body.history.slice(-12).map(m=>
    (m.role==="assistant"?"AI":"User")+": "+
    String(m.content||"").slice(0,3000)
   ).join("\n"):"";

  const prompt=body.message||body.prompt||"";

  if(!String(prompt).trim()){
   return response({error:"Message is empty"},400);
  }

  const answer=await askAI(
   env,
   history+"\nব্যবহারকারীর প্রশ্ন: "+prompt,
   "সংরক্ষিত স্মৃতি: "+(memory||"নেই")
  );

  return response({
   success:true,
   answer,
   reply:answer,
   message:answer,
   text:answer,
   content:answer,
   mode,
   user:user?{name:user.name,email:user.email}:null
  });
 }

 if(path==="/v1/learn"){
  const subject=body.subject==="agriculture"?
   "বাংলাদেশের কৃষি, ফসল, মাটি ও রোগবালাই":
   "বাংলাদেশ HSC পাঠ্যক্রম";

  const answer=await askAI(
   env,
   body.question||body.prompt,
   `তুমি ${subject} বিষয়ে শিক্ষক। ধাপে ধাপে বুঝিয়ে দাও।`
  );

  return response({success:true,answer});
 }

 if(path==="/v1/code/review"){
  const answer=await askAI(
   env,
   "কোড:\n"+(body.code||"")+
   "\nসমস্যা: "+(body.prompt||"কোড পরীক্ষা করো"),
   "Bug ও নিরাপত্তা সমস্যা বুঝিয়ে দাও।"
  );

  return response({success:true,answer});
 }

 if(path==="/v1/agents/run"){
  if(body.requireConfirmation!==true){
   return response({error:"Confirmation প্রয়োজন"},400);
  }

  const answer=await askAI(
   env,
   "কাজ: "+body.task+
   "\nইতিহাস: "+JSON.stringify(body.history||[]).slice(0,8000),
   "শুধু পরিকল্পনা দাও। বাইরের action execute করো না।"
  );

  return response({
   success:true,answer,actionsExecuted:false
  });
 }

 if(path==="/v1/documents"){
  const content=String(body.text||"");

  if(!content){
   return response({error:"Document text পাওয়া যায়নি"},400);
  }

  if(content.length>MAX_DOC_CHARS){
   return response({
    error:"সর্বোচ্চ ৩০,০০০ অক্ষর পাঠান। বড় PDF ভাগ করে পাঠাতে হবে।"
   },413);
  }

  const answer=await askAI(
   env,
   `ফাইল: ${body.filename||"document"}
প্রশ্ন: ${body.question||body.prompt||"বিশ্লেষণ করো"}
ডকুমেন্ট:
${content}`,
   "ডকুমেন্টে যা নেই তা বানিয়ে বলবে না।"
  );

  return response({success:true,answer});
 }

 if(path==="/v1/research"){
  const q=String(
   body.query||body.question||body.prompt||""
  ).trim();

  if(!q)return response({error:"সার্চ করার প্রশ্ন লিখুন"},400);

  if(q.length>500){
   return response({error:"সার্চ প্রশ্ন ৫০০ অক্ষরের মধ্যে দিন"},400);
  }

  const s=await searchWeb(q);
  const results=s.results;

  if(!results.length){
   return response({
    success:false,
    error:"কোনো নির্ভরযোগ্য সার্চ ফলাফল পাওয়া যায়নি।",
    details:s.errors
   },502);
  }

  const sources=results.map((x,i)=>
   `${i+1}. ${x.title}
প্রকাশক: ${x.source}
প্রকাশের সময়: ${x.publishedAt||"সময় পাওয়া যায়নি"}
URL: ${x.url}
বিবরণ: ${x.snippet||"বিবরণ পাওয়া যায়নি"}`
  ).join("\n\n");

  let answer="";

  try{
   answer=await askAI(
    env,
    `ব্যবহারকারীর প্রশ্ন: ${q}
সার্চ ফলাফল:
${sources.slice(0,9000)}

শুধু পাওয়া ফলাফলের ভিত্তিতে উত্তর দাও।
তথ্য বা তারিখ বানাবে না।
উৎস ও URL উল্লেখ করো।`,
    "তুমি Bangladesh AI Live Research Assistant।"
   );
  }catch(e){
   console.error("SEARCH_AI_ERROR:",e.message);

   answer="সর্বশেষ পাওয়া তথ্য:\n\n"+
   results.slice(0,5).map((x,i)=>
    `${i+1}. ${x.title}\n`+
    `উৎস: ${x.source}\n`+
    `প্রকাশ: ${x.publishedAt||"সময় পাওয়া যায়নি"}\n`+
    `${x.url}`
   ).join("\n\n");
  }

  return response({
   success:true,
   answer,
   results,
   providerCount:[...new Set(results.map(x=>x.source))].length,
   searchErrors:s.errors
  });
 }

 if(path==="/v1/images/generate"){
  if(!body.prompt){
   return response({error:"ছবি তৈরির prompt দিন"},400);
  }

  const r=await env.AI.run(IMAGE_MODEL,{
   prompt:String(body.prompt).slice(0,2000)
  });

  const bytes=r?.image||r;

  if(!(bytes instanceof Uint8Array)){
   return response({error:"Image response পাওয়া যায়নি"},502);
  }

  return response({
   success:true,
   imageUrl:bytesToDataURL(bytes),
   answer:"ছবি তৈরি হয়েছে",
   mode:"free-model"
  });
 }

 if(path==="/v1/images/understand"){
  if(!body.image)return response({error:"ছবি পাওয়া যায়নি"},400);

  const bytes=b64Bytes(body.image);

  const r=await env.AI.run(VISION_MODEL,{
   messages:[{
    role:"user",
    content:[
     {
      type:"text",
      text:String(body.prompt||"ছবিটি বর্ণনা করো")
     },
     {
      type:"image",
      image:[...bytes]
     }
    ]
   }],
   max_tokens:900
  });

  const answer=textOf(r);

  if(!answer)throw new Error("ছবির AI থেকে উত্তর পাওয়া যায়নি");

  return response({success:true,answer});
 }

 if(path==="/v1/images/edit"){
  const gate=paidGate(body,env);

  if(gate)return response({error:gate},402);

  if(!body.prompt||!body.image){
   return response({error:"prompt এবং image প্রয়োজন"},400);
  }

  const image=String(body.image).replace(/^data:[^,]*,/,"");

  const r=await env.AI.run(IMAGE_EDIT_MODEL,{
   prompt:String(body.prompt).slice(0,2000),
   image
  });

  const result=r?.result||r;

  const imageUrl=
   result?.image||
   result?.url||
   result?.image_url||
   r?.image||
   r?.url;

  if(!imageUrl){
   return response({
    error:"Image Edit API থেকে image URL পাওয়া যায়নি",
    providerResponse:result
   },502);
  }

  return response({
   success:true,
   imageUrl,
   answer:"Image edit request সম্পন্ন হয়েছে",
   mode:"paid"
  });
 }

 if([
  "/v1/media/generate",
  "/v1/media/edit",
  "/v1/media/extend"
 ].includes(path)){

  const gate=paidGate(body,env);

  if(gate)return response({error:gate},402);

  if(!body.prompt){
   return response({error:"ভিডিওর prompt লিখুন"},400);
  }

  const operation=path.endsWith("/edit")?"edit":
   path.endsWith("/extend")?"extend":"generate";

  const input={
   _operation:operation,
   prompt:String(body.prompt).slice(0,2000),
   duration:Math.min(15,Math.max(1,Number(body.duration)||5)),
   resolution:body.resolution==="720p"?"720p":"480p",
   aspect_ratio:body.aspect_ratio||"16:9"
  };

  if(operation==="edit"||operation==="extend"){
   if(!body.videoUrl){
    return response({error:"videoUrl প্রয়োজন"},400);
   }
   input.video=body.videoUrl;
  }

  if(body.image){
   input.image=String(body.image).replace(/^data:[^,]*,/,"");
  }

  const r=await env.AI.run(VIDEO_MODEL,input);
  const result=r?.result||r;

  const videoUrl=
   result?.video||
   result?.url||
   result?.video_url||
   r?.video||
   r?.url;

  if(!videoUrl){
   return response({
    error:"Video API থেকে video URL পাওয়া যায়নি",
    providerResponse:result
   },502);
  }

  return response({
   success:true,
   videoUrl,
   answer:"ভিডিও প্রসেসিং সম্পন্ন হয়েছে",
   operation,
   mode:"paid"
  });
 }

 if(path==="/v1/media/summarize"){
  const content=String(body.transcript||body.text||"");

  if(!content){
   return response({
    error:"ভিডিও transcript/text পাঠাতে হবে; raw video analysis যুক্ত হয়নি।"
   },501);
  }

  const answer=await askAI(
   env,
   "ভিডিওর transcript:\n"+
   content.slice(0,25000)+
   "\nপ্রশ্ন: "+(body.prompt||"ভিডিওটি সংক্ষেপ করো"),
   "শুধু transcript-এর তথ্য ব্যবহার করো।"
  );

  return response({success:true,answer});
 }

 if(path==="/v1/voice/transcribe"){
  if(body.text){
   return response({
    success:true,
    text:String(body.text),
    answer:String(body.text)
   });
  }

  return response({
   error:"Audio transcription provider এখনো যুক্ত হয়নি"
  },501);
 }

 return response({error:"Endpoint not found",path},404);
}

export default {
 async fetch(req,env){
  try{
   return await handle(req,env);
  }catch(error){
   console.error(
    "WORKER_ERROR:",
    error?.name,
    error?.message,
    error?.stack
   );

   return response({
    error:"Server error",
    detail:String(error?.message||error),
    name:String(error?.name||"Error")
   },500);
  }
 }
};
