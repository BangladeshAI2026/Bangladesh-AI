const GOOGLE_CLIENT_ID = "980156306366-eu19st1m3o8950jjmtt8mgu2eal0uv5i.apps.googleusercontent.com";
const MODEL = "@cf/google/gemma-4-26b-a4b-it";
const ORIGIN = "https://bangladeshai2026.github.io";

function response(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json",
      "Access-Control-Allow-Origin": ORIGIN,
      "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
      "Access-Control-Allow-Headers": "Content-Type, Authorization"
    }
  });
}

async function hash(value) {
  const bytes = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  return [...new Uint8Array(digest)]
    .map(b => b.toString(16).padStart(2, "0")).join("");
}

function getToken(request) {
  const auth = request.headers.get("Authorization") || "";
  return auth.startsWith("Bearer ") ? auth.slice(7) : null;
}

async function getUser(request, env) {
  const token = getToken(request);
  if (!token) return null;

  const tokenHash = await hash(token);
  const session = await env.DB.prepare(
    "SELECT user_id FROM sessions WHERE token_hash = ? AND expires_at > datetime('now')"
  ).bind(tokenHash).first();

  if (!session) return null;

  return await env.DB.prepare(
    "SELECT id, email, name FROM users WHERE id = ?"
  ).bind(session.user_id).first();
}

async function handle(request, env) {
  const url = new URL(request.url);
  const path = url.pathname;
  const method = request.method;

  if (method === "OPTIONS") {
    return new Response(null, {
      status: 204,
      headers: {
        "Access-Control-Allow-Origin": ORIGIN,
        "Access-Control-Allow-Methods": "GET, POST, PUT, DELETE, OPTIONS",
        "Access-Control-Allow-Headers": "Content-Type, Authorization"
      }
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
    return response({ error: "Database or AI binding missing" }, 500);
  }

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
      return response({ error: "Google account verification failed" }, 401);
    }

    const userId = google.sub;
    const name = google.name || google.email;

    await env.DB.prepare(
      "INSERT INTO users (id, email, name) VALUES (?, ?, ?) ON CONFLICT(id) DO UPDATE SET email = excluded.email, name = excluded.name"
    ).bind(userId, google.email, name).run();

    const token = crypto.randomUUID() + crypto.randomUUID();

    await env.DB.prepare(
      "INSERT INTO sessions (token_hash, user_id, expires_at) VALUES (?, ?, datetime('now', '+30 days'))"
    ).bind(await hash(token), userId).run();

    return response({
      success: true,
      token,
      user: { id: userId, email: google.email, name }
    });
  }

  if (path === "/api/auth/me" && method === "GET") {
    const user = await getUser(request, env);
    if (!user) return response({ error: "Not logged in" }, 401);
    return response({ success: true, user });
  }

  if (path === "/api/auth/logout" && method === "POST") {
    const token = getToken(request);
    if (token) {
      await env.DB.prepare(
        "DELETE FROM sessions WHERE token_hash = ?"
      ).bind(await hash(token)).run();
    }
    return response({ success: true });
  }

  if (path === "/api/memory" && method === "GET") {
    const user = await getUser(request, env);
    if (!user) return response({ error: "Login required" }, 401);

    const result = await env.DB.prepare(
      "SELECT memory_key, memory_value, updated_at FROM memories WHERE user_id = ? ORDER BY updated_at DESC"
    ).bind(user.id).all();

    return response({ success: true, memories: result.results || [] });
  }

  if (path === "/api/memory" && method === "POST") {
    const user = await getUser(request, env);
    if (!user) return response({ error: "Login required" }, 401);

    const body = await request.json();
    if (!body.key || typeof body.value !== "string") {
      return response({ error: "key and value required" }, 400);
    }

    await env.DB.prepare(
      "INSERT INTO memories (user_id, memory_key, memory_value) VALUES (?, ?, ?) ON CONFLICT(user_id, memory_key) DO UPDATE SET memory_value = excluded.memory_value, updated_at = CURRENT_TIMESTAMP"
    ).bind(user.id, body.key, body.value).run();

    return response({ success: true, message: "Memory saved" });
  }

  if (path === "/api/memory" && method === "DELETE") {
    const user = await getUser(request, env);
    if (!user) return response({ error: "Login required" }, 401);

    const body = await request.json();

    if (body.key) {
      await env.DB.prepare(
        "DELETE FROM memories WHERE user_id = ? AND memory_key = ?"
      ).bind(user.id, body.key).run();
    } else {
      await env.DB.prepare(
        "DELETE FROM memories WHERE user_id = ?"
      ).bind(user.id).run();
    }

    return response({ success: true, message: "Memory deleted" });
  }

  if (path === "/api/chat" && method === "POST") {
    const body = await request.json();

    let messages = Array.isArray(body.messages)
      ? body.messages
      : [{ role: "user", content: body.message || "" }];

    messages = messages.slice(-12).map(m => ({
      role: m.role === "assistant" ? "assistant" : "user",
      content: String(m.content || "").slice(0, 12000)
    }));

    if (!messages.length || !messages[messages.length - 1].content.trim()) {
      return response({ error: "Message is empty" }, 400);
    }

    const user = await getUser(request, env);
    let memoryText = "";

    if (user) {
      const saved = await env.DB.prepare(
        "SELECT memory_key, memory_value FROM memories WHERE user_id = ?"
      ).bind(user.id).all();

      memoryText = (saved.results || [])
        .map(m => m.memory_key + ": " + m.memory_value)
        .join("\n");
    }

    const system = `তুমি Bangladesh AI, বাংলাদেশের মানুষের জন্য তৈরি একজন সহায়ক AI সহকারী।
প্রথমে বাংলায় উত্তর দেবে। ব্যবহারকারী ইংরেজিতে চাইলে ইংরেজিতে উত্তর দেবে।
উত্তর সহজ, সঠিক, বন্ধুত্বপূর্ণ এবং পরিষ্কার রাখবে।
নিজেকে ChatGPT বলবে না; নিজের নাম Bangladesh AI বলবে।
প্রতিষ্ঠাতা সম্পর্কে জিজ্ঞেস করলে বলবে: Bangladesh AI-এর প্রতিষ্ঠাতা ও নির্মাতা Ekrami Ahmed (Antor)।
নিজে থেকে প্রতিষ্ঠাতার নাম উল্লেখ করবে না।
ব্যবহারকারীর সংরক্ষিত তথ্য (প্রাসঙ্গিক হলে): ${memoryText || "কোনো সংরক্ষিত তথ্য নেই।"}`;

    const result = await env.AI.run(MODEL, {
      messages: [
        { role: "system", content: system },
        ...messages
      ],
      max_tokens: 1200
    });

    const answer = result.response ||
      result.result?.response ||
      "দুঃখিত, এই মুহূর্তে উত্তর তৈরি করা যাচ্ছে না।";

    return response({
      success: true,
      answer,
      user: user ? { name: user.name, email: user.email } : null
    });
  }

  return response({ error: "Endpoint not found" }, 404);
}

export default {
  async fetch(request, env) {
    try {
      return await handle(request, env);
    } catch (error) {
      return response({
        error: "Server error",
        details: error.message
      }, 500);
    }
  }
};
