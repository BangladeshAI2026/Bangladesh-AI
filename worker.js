// Bangladesh AI — Cloudflare Worker API
// Required bindings: AI (Workers AI), DB (D1)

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
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map(b => b.toString(16).padStart(2, "0"))
    .join("");
}

async function getUser(request, env) {
  const token = getToken(request);
  if (!token || !env.DB) return null;

  const tokenHash = await hash(token);

  const session = await env.DB.prepare(
    "SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > datetime('now')"
  ).bind(tokenHash).first();

  if (!session) return null;

  return await env.DB.prepare(
    "SELECT id, email, name FROM users WHERE id = ?"
  ).bind(session.user_id).first();
}

function textOf(result) {
  return result?.response ||
    result?.result?.response ||
    result?.description ||
    (typeof result === "string" ? result : "") ||
    "দুঃখিত, উত্তর তৈরি করা যায়নি।";
}

async function askAI(env, prompt, systemExtra = "") {
  if (!env.AI) {
    throw new Error("Workers AI binding (AI) পাওয়া যায়নি");
  }

  const result = await env.AI.run(MODEL, {
    messages: [
      {
        role: "system",
        content: `তুমি Bangladesh AI, বাংলাদেশের মানুষের সহায়ক AI।
প্রথমে সহজ বাংলায় উত্তর দেবে।
ব্যবহারকারী ইংরেজি চাইলে ইংরেজিতে দেবে।
নিজেকে ChatGPT বলবে না।
প্রতিষ্ঠাতা সম্পর্কে জিজ্ঞেস করলে বলবে: Ekrami Ahmed (Antor)।
নিজে থেকে প্রতিষ্ঠাতার নাম বলবে না।
${systemExtra}`
      },
      {
        role: "user",
        content: String(prompt || "").slice(0, 30000)
      }
    ],
    max_tokens: 1400
  });

  return textOf(result);
}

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
      message: "Backend is running"
    });
  }

  if (!env.DB || !env.AI) {
    return response({
      error: "Database (DB) অথবা Workers AI (AI) binding নেই"
    }, 500);
  }

  // GOOGLE LOGIN
  if (path === "/api/auth/google" && method === "POST") {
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
      google.email_verified !== "true" ||
      !google.sub ||
      !google.email
    ) {
      return response({
        error: "Google account verification failed"
      }, 401);
    }

    const userId = google.sub;
    const name = google.name || google.email;

    await env.DB.prepare(
      "INSERT INTO users (id,email,name) VALUES (?,?,?) ON CONFLICT(id) DO UPDATE SET email=excluded.email,name=excluded.name"
    ).bind(userId, google.email, name).run();

    const token = crypto.randomUUID() + crypto.randomUUID();

    await env.DB.prepare(
      "INSERT INTO sessions (token_hash,user_id,expires_at) VALUES (?,?,datetime('now','+30 days'))"
    ).bind(await hash(token), userId).run();

    return response({
      success: true,
      token,
      user: {
        id: userId,
        email: google.email,
        name
      }
    });
  }

  // AUTH ME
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
        "DELETE FROM sessions WHERE token_hash = ?"
      ).bind(await hash(token)).run();
    }

    return response({
      success: true,
      message: "Logout হয়েছে"
    });
  }

  // EMAIL PASSWORD AUTH NOT YET ENABLED
  if (
    path === "/v1/auth/signup" ||
    path === "/v1/auth/login"
  ) {
    return response({
      error: "Email/password account চালু করতে নিরাপদ password database migration প্রয়োজন।"
    }, 501);
  }

  // MEMORY GET
  if (path === "/api/memory" && method === "GET") {
    const user = await getUser(request, env);

    if (!user) {
      return response({ error: "Login required" }, 401);
    }

    const result = await env.DB.prepare(
      "SELECT memory_key,memory_value,updated_at FROM memories WHERE user_id=? ORDER BY updated_at DESC"
    ).bind(user.id).all();

    return response({
      success: true,
      memories: result.results || []
    });
  }

  // MEMORY SAVE
  if (path === "/api/memory" && method === "POST") {
    const user = await getUser(request, env);

    if (!user) {
      return response({ error: "Login required" }, 401);
    }

    const body = await request.json();

    if (!body.key || typeof body.value !== "string") {
      return response({
        error: "key and value required"
      }, 400);
    }

    await env.DB.prepare(
      "INSERT INTO memories (user_id,memory_key,memory_value) VALUES (?,?,?) ON CONFLICT(user_id,memory_key) DO UPDATE SET memory_value=excluded.memory_value,updated_at=CURRENT_TIMESTAMP"
    ).bind(
      user.id,
      body.key,
      body.value.slice(0, 5000)
    ).run();

    return response({
      success: true,
      message: "Memory saved"
    });
  }

  // MEMORY DELETE
  if (path === "/api/memory" && method === "DELETE") {
    const user = await getUser(request, env);

    if (!user) {
      return response({ error: "Login required" }, 401);
    }

    const body = await request.json();

    if (body.key) {
      await env.DB.prepare(
        "DELETE FROM memories WHERE user_id=? AND memory_key=?"
      ).bind(user.id, body.key).run();
    } else {
      await env.DB.prepare(
        "DELETE FROM memories WHERE user_id=?"
      ).bind(user.id).run();
    }

    return response({
      success: true,
      message: "Memory deleted"
    });
  }

  if (method !== "POST") {
    return response({ error: "Endpoint not found" }, 404);
  }

  let body;

  try {
    body = await request.json();
  } catch {
    return response({
      error: "সঠিক JSON request পাঠান"
    }, 400);
  }

  // AI CHAT
  if (path === "/api/chat" || path === "/v1/chat") {
    const user = await getUser(request, env);
    let memoryText = "";

    if (user) {
      const saved = await env.DB.prepare(
        "SELECT memory_key,memory_value FROM memories WHERE user_id=?"
      ).bind(user.id).all();

      memoryText = (saved.results || [])
        .map(m => `${m.memory_key}: ${m.memory_value}`)
        .join("\n");
    }

    const history = Array.isArray(body.history)
      ? body.history.slice(-12)
          .map(m => `${m.role === "assistant" ? "AI" : "User"}: ${String(m.content || "").slice(0, 3000)}`)
          .join("\n")
      : "";

    const prompt = body.message || body.prompt || "";

    if (!String(prompt).trim()) {
      return response({ error: "Message is empty" }, 400);
    }

    const answer = await askAI(
      env,
      `${history}\nব্যবহারকারীর প্রশ্ন: ${prompt}`,
      `প্রাসঙ্গিক সংরক্ষিত স্মৃতি: ${memoryText || "নেই"}`
    );

    return response({
      success: true,
      answer,
      reply: answer,
      user: user
        ? { name: user.name, email: user.email }
        : null
    });
  }

  // HSC TUTOR AND AGRICULTURE
  if (path === "/v1/learn") {
    const subject = body.subject === "agriculture"
      ? "বাংলাদেশের কৃষি, ফসল, মাটি, রোগবালাই ও কৃষি সম্প্রসারণ"
      : "বাংলাদেশ HSC পাঠ্যক্রম ও পরীক্ষার প্রস্তুতি";

    const answer = await askAI(
      env,
      body.question || body.prompt,
      `তুমি ${subject} বিষয়ে শিক্ষক/সহায়ক। ধাপে ধাপে সহজভাবে বুঝিয়ে দাও।`
    );

    return response({ success: true, answer });
  }

  // CODING ASSISTANT
  if (path === "/v1/code/review") {
    const answer = await askAI(
      env,
      `কোড/সমস্যা:\n${body.code || body.prompt}\n\nঅনুরোধ: ${body.prompt || "কোড পরীক্ষা করে উন্নতির পরামর্শ দাও"}`,
      "তুমি একজন coding assistant। নিরাপত্তা, bug ও ব্যবহারযোগ্য সমাধান ব্যাখ্যা করো।"
    );

    return response({ success: true, answer });
  }

  // AI AGENT PLANNING
  if (path === "/v1/agents/run") {
    if (body.requireConfirmation !== true) {
      return response({
        error: "Agent action-এর আগে confirmation আবশ্যক"
      }, 400);
    }

    const answer = await askAI(
      env,
      `কাজ: ${body.task}\nইতিহাস: ${JSON.stringify(body.history || []).slice(0, 8000)}\nকোনো বাইরের account-এ action নিও না; শুধু পরিকল্পনা ও ধাপ দাও।`,
      "তুমি AI planning assistant। বাস্তবে কোনো external action execute করতে পারো না; নিরাপদ step-by-step plan দাও।"
    );

    return response({
      success: true,
      answer,
      actionsExecuted: false
    });
  }

  // PDF / DOCUMENT TEXT ANALYSIS
  if (path === "/v1/documents") {
    const content = String(body.text || "");

    if (!content) {
      return response({
        error: "Document text পাওয়া যায়নি"
      }, 400);
    }

    if (content.length > 120000) {
      return response({
        error: "এই request-এ সর্বোচ্চ 120000 অক্ষর পাঠানো যাবে; ছোট অংশে ভাগ করুন"
      }, 413);
    }

    const answer = await askAI(
      env,
      `ফাইল: ${body.filename || "document"}\nপ্রশ্ন: ${body.question || body.prompt || "এই ডকুমেন্টটি বিশ্লেষণ করো"}\nডকুমেন্টের লেখা:\n${content}`,
      "ডকুমেন্টে যা নেই তা বানিয়ে বলবে না। উদ্ধৃতি/তথ্য ও অনুমান আলাদা করবে।"
    );

    return response({ success: true, answer });
  }

  // INTERNET SEARCH NOT CONFIGURED
  if (path === "/v1/research") {
    return response({
      error: "Live Internet Search চালু করতে আলাদা Search API/provider key এবং secret configuration লাগবে।"
    }, 501);
  }

  // IMAGE GENERATION
  if (path === "/v1/images/generate") {
    if (!body.prompt) {
      return response({
        error: "ছবি তৈরির prompt দিন"
      }, 400);
    }

    const result = await env.AI.run(IMAGE_MODEL, {
      prompt: String(body.prompt).slice(0, 2000)
    });

    let bytes = result;

    if (result && result.image) {
      bytes = result.image;
    }

    if (!(bytes instanceof Uint8Array)) {
      return response({
        error: "Image model-এর response format অপ্রত্যাশিত"
      }, 502);
    }

    const binary = String.fromCharCode(...bytes);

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
    const bytes = Uint8Array.from(
      atob(raw),
      c => c.charCodeAt(0)
    );

    const answer = await env.AI.run(VISION_MODEL, {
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

    return response({
      success: true,
      answer: textOf(answer)
    });
  }

  // IMAGE EDITING NEEDS EXTERNAL PROVIDER
  if (path === "/v1/images/edit") {
    return response({
      error: "ছবি Edit করার জন্য আলাদা image-edit provider/API key লাগবে।"
    }, 501);
  }

  // VIDEO ANALYSIS NEEDS MEDIA PROCESSING SERVICE
  if (path === "/v1/media/summarize") {
    return response({
      error: "Video frame/audio extraction service এখনো configure করা হয়নি।"
    }, 501);
  }

  // VOICE
  if (path === "/v1/voice/transcribe") {
    if (body.text) {
      return response({
        success: true,
        text: String(body.text),
        answer: String(body.text),
        message: "Browser voice input text গ্রহণ করা হয়েছে"
      });
    }

    return response({
      error: "Audio transcription provider এখনো configure করা হয়নি"
    }, 501);
  }

  return response({
    error: "Endpoint not found",
    path
  }, 404);
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (error) {
      return response({
        error: "Server error",
        details: error?.message || String(error)
      }, 500);
    }
  }
};
