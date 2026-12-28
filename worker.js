const corsHeaders = {
  "Access-Control-Allow-Origin": "https://bangladeshai2026.github.io",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type"
};

function json(data, status = 200) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      ...corsHeaders,
      "Content-Type": "application/json; charset=utf-8"
    }
  });
}

export default {
  async fetch(request, env) {
    if (request.method === "OPTIONS") {
      return new Response(null, { headers: corsHeaders });
    }

    const url = new URL(request.url);

    if (url.pathname === "/" && request.method === "GET") {
      return json({
        status: "online",
        app: "Bangladesh AI",
        message: "Backend is running"
      });
    }

    if (url.pathname !== "/api/chat" || request.method !== "POST") {
      return json({ error: "Not found" }, 404);
    }

    if (!env.AI) {
      return json({ error: "Workers AI binding is missing" }, 503);
    }

    try {
      const body = await request.json();
      const messages = Array.isArray(body.messages)
        ? body.messages
        : [{ role: "user", content: String(body.message || "") }];

      const safeMessages = messages
        .filter(m =>
          ["user", "assistant"].includes(m.role) &&
          typeof m.content === "string"
        )
        .slice(-12);

      if (!safeMessages.length) {
        return json({ error: "Please send a message" }, 400);
      }

      const result = await env.AI.run(
        "@cf/google/gemma-4-26b-a4b-it",
        {
          messages: [
            {
              role: "system",
              content:
                "You are Bangladesh AI, a helpful Bangla-first assistant. " +
                "Answer clearly and accurately. " +
                "If asked who created Bangladesh AI, say: " +
                "Bangladesh AI-এর প্রতিষ্ঠাতা ও নির্মাতা Ekrami Ahmed (Antor)।"
            },
            ...safeMessages
          ]
        }
      );

      const answer =
        result?.choices?.[0]?.message?.content ||
        result?.response ||
        result?.output ||
        "";

      if (!answer) {
        return json({ error: "AI returned an empty answer" }, 502);
      }

      return json({ reply: answer });
    } catch (error) {
      return json({
        error: "AI request failed",
        details: String(error.message || error)
      }, 500);
    }
  }
};
