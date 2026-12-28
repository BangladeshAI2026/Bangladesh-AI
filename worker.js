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

    if (request.method === "GET" && url.pathname === "/") {
      return json({
        status: "online",
        app: "Bangladesh AI",
        message: "Backend is running"
      });
    }

    if (request.method !== "POST" || url.pathname !== "/api/chat") {
      return json({ error: "Not found" }, 404);
    }

    if (!env.AI) {
      return json({
        error: "Workers AI binding is missing"
      }, 503);
    }

    try {
      const body = await request.json();

      const messages = Array.isArray(body.messages)
        ? body.messages
        : [{
            role: "user",
            content: String(body.message || "")
          }];

      const safeMessages = messages
        .filter(m =>
          m &&
          ["user", "assistant"].includes(m.role) &&
          typeof m.content === "string"
        )
        .slice(-12)
        .map(m => ({
          role: m.role,
          content: m.content.slice(0, 12000)
        }));

      if (!safeMessages.length) {
        return json({
          error: "Please send a message"
        }, 400);
      }

      const result = await env.AI.run(
        "@cf/google/gemma-4-26b-a4b-it",
        {
          messages: [
            {
              role: "system",
              content:
                "You are Bangladesh AI, a helpful Bangla-first AI assistant. " +
                "Answer clearly, accurately and politely. " +
                "Use Bengali when the user speaks Bengali. " +
                "If asked who created Bangladesh AI, say exactly: " +
                "Bangladesh AI-এর প্রতিষ্ঠাতা ও নির্মাতা Ekrami Ahmed (Antor)। " +
                "Do not mention the founder unless asked."
            },
            ...safeMessages
          ],
          chat_template_kwargs: {
            enable_thinking: false
          }
        }
      );

      const answer =
        result?.choices?.[0]?.message?.content ||
        result?.response ||
        "";

      if (!answer) {
        return json({
          error: "AI returned an empty answer"
        }, 502);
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
