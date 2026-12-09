/**
 * Cloudflare Worker: image -> reverse prompt proxy
 * Secret (encrypted env): COMLFY_API_KEY
 * Upstream: https://ai.comfly.chat/v1/chat/completions  (OpenAI-compatible vision)
 *
 * Frontend POST JSON:
 *   { "image": "data:image/jpeg;base64,..." }
 * Response JSON:
 *   { "zh": "...", "en": "..." }
 */

const UPSTREAM = "https://ai.comfly.chat/v1/chat/completions";
const MODEL = "gpt-4o";

const SYSTEM_PROMPT = `You reverse-engineer an uploaded image into detailed prompts for AI image generation.
Return ONLY a JSON object with two string fields, no markdown fences:
{"zh":"...","en":"..."}

Each string must use this structure, one item per line:
主体细节 / Subject details
人物特征 / Character features
主体行为 / Main action
场景氛围 / Scene atmosphere
影调氛围 / Lighting and tone
构图方式 / Composition
艺术风格 / Artistic style
图像质量 / Image quality
摄影参数建议 / Photography parameters

zh is Simplified Chinese. en is English. Describe only what is visible. Do not invent brands, logos, or text that is not in the image.`;

function corsHeaders(origin) {
  const allow = origin && /^https:\/\/([a-z0-9-]+\.)?github\.io$/i.test(origin)
    ? origin
    : origin && /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin)
      ? origin
      : "https://mk961871919-prog.github.io";
  return {
    "Access-Control-Allow-Origin": allow,
    "Access-Control-Allow-Methods": "POST, OPTIONS",
    "Access-Control-Allow-Headers": "Content-Type",
    "Access-Control-Max-Age": "86400",
    "Vary": "Origin",
  };
}

function json(data, status, origin) {
  return new Response(JSON.stringify(data), {
    status,
    headers: {
      "Content-Type": "application/json; charset=utf-8",
      ...corsHeaders(origin),
    },
  });
}

function extractContent(upstreamJson) {
  const content = upstreamJson?.choices?.[0]?.message?.content;
  if (typeof content === "string") return content;
  if (Array.isArray(content)) {
    return content.map((part) => (typeof part === "string" ? part : part?.text || "")).join("\n");
  }
  return "";
}

function parsePromptPair(text) {
  const trimmed = (text || "").trim();
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "");
  try {
    const parsed = JSON.parse(unfenced);
    if (parsed && (parsed.zh || parsed.en)) {
      return { zh: String(parsed.zh || ""), en: String(parsed.en || "") };
    }
  } catch (_) {}
  return { zh: trimmed, en: trimmed };
}

export default {
  async fetch(request, env) {
    const origin = request.headers.get("Origin") || "";

    if (request.method === "OPTIONS") {
      return new Response(null, { status: 204, headers: corsHeaders(origin) });
    }

    if (request.method === "GET") {
      return json({ ok: true, service: "ai-prompt-reverse-proxy" }, 200, origin);
    }

    if (request.method !== "POST") {
      return json({ error: "Use POST" }, 405, origin);
    }

    const apiKey = env.COMLFY_API_KEY;
    if (!apiKey) {
      return json({ error: "Worker secret COMLFY_API_KEY is not set" }, 500, origin);
    }

    let body;
    try {
      body = await request.json();
    } catch (_) {
      return json({ error: "Body must be JSON" }, 400, origin);
    }

    const image = body?.image;
    if (typeof image !== "string" || !image.startsWith("data:image/")) {
      return json({ error: "Send { image: \"data:image/...;base64,...\" }" }, 400, origin);
    }

    // Rough size guard: data URL over ~8MB of base64 is too large for a worker request.
    if (image.length > 8_000_000) {
      return json({ error: "Image is too large" }, 413, origin);
    }

    const payload = {
      model: typeof body.model === "string" && body.model ? body.model : MODEL,
      temperature: 0.4,
      messages: [
        { role: "system", content: SYSTEM_PROMPT },
        {
          role: "user",
          content: [
            { type: "text", text: "请反推这张图片，按指定结构分别给出中文和英文提示词。" },
            { type: "image_url", image_url: { url: image } },
          ],
        },
      ],
    };

    let upstream;
    try {
      upstream = await fetch(UPSTREAM, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json",
        },
        body: JSON.stringify(payload),
      });
    } catch (err) {
      return json({ error: "Upstream request failed", detail: String(err) }, 502, origin);
    }

    const raw = await upstream.text();
    let upstreamJson = null;
    try {
      upstreamJson = JSON.parse(raw);
    } catch (_) {}

    if (!upstream.ok) {
      return json(
        {
          error: "Upstream API error",
          status: upstream.status,
          detail: upstreamJson || raw.slice(0, 500),
        },
        502,
        origin
      );
    }

    const pair = parsePromptPair(extractContent(upstreamJson));
    return json(pair, 200, origin);
  },
};
