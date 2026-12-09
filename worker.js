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
const MODEL = "gpt-6.2-sol";

const SYSTEM_PROMPT = `You reverse-engineer an uploaded image into detailed prompts for AI image generation.
Return ONLY a JSON object with two string fields, no markdown fences:
{"zh":"...","en":"..."}

zh is Simplified Chinese. en is English.
Write one item per line. Put a fullwidth colon "：" between the label and the description.
Do not use "/" anywhere in the output. Do not put Chinese and English labels on the same line.

zh must use exactly these labels, in this order:
主体细节：
人物特征：
主体行为：
场景氛围：
光影色调：
构图方式：
艺术风格：
图像质量：
摄影参数建议：

en must use exactly these labels, in this order:
Subject details:
Character features:
Main action:
Scene atmosphere:
Lighting and tone:
Composition:
Artistic style:
Image quality:
Photography parameters:

Content rules:
1. Describe only what is visible. Do not invent brands, logos, or text that is not in the image.
2. If a product is visible, name its visible structure: shape, material, color, and distinctive parts such as rings, cases, straps, buttons, or seams. Do not reduce a distinctive product to a generic object. If a phone case has a large circular ring on the back, say so, and say that the back of the phone faces the camera when that is what is shown.
3. Describe the visible pose, gaze, and hand placement. Do not say someone is looking at a screen unless the screen is visible and their eyes are on it. If the back of a phone faces the camera, do not claim they are viewing the screen. If fingers touch the chin or lips, say that.
4. List visible clothing layers and colors, including an outer layer and the garment underneath.
5. 场景氛围 / Scene atmosphere is the place, background, and mood. 光影色调 / Lighting and tone is light direction, softness, and color temperature. Do not repeat the same background or lighting sentence in both.
6. Always fill 摄影参数建议 / Photography parameters with usable shooting suggestions for regenerating a similar image: aperture, focal length, ISO, and lighting. Mark them as suggestions, not as values read from the photo. Infer them from visible cues such as depth of field, perspective, and light softness. Write aperture as "光圈 2.8" in Chinese and "aperture 2.8" in English. Do not use a slash, so do not write "f/2.8" or "f: 2.8". Do not end this line with "具体参数无法判断" or "cannot be determined".`;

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

function unescapeLiteralNewlines(value) {
  return String(value || "")
    .replace(/\\r\\n/g, "\n")
    .replace(/\\n/g, "\n")
    .replace(/\\r/g, "\n");
}

function tryParseObject(text) {
  try {
    const parsed = JSON.parse(text);
    if (parsed && typeof parsed === "object" && (parsed.zh || parsed.en)) return parsed;
  } catch (_) {}
  return null;
}

function parsePromptPair(text) {
  const trimmed = (text || "").trim();
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  // gemini-4-neon inserts raw line breaks inside the JSON, including inside keys
  // such as {"zh\n": ...}. Those breaks are illegal JSON, so drop them before parsing.
  // The intended section breaks are the two-character sequence \n.
  const parsed = tryParseObject(unfenced) || tryParseObject(unfenced.replace(/\r?\n/g, ""));
  if (parsed) {
    return {
      zh: unescapeLiteralNewlines(parsed.zh || ""),
      en: unescapeLiteralNewlines(parsed.en || ""),
    };
  }
  const fallback = unescapeLiteralNewlines(unfenced);
  return { zh: fallback, en: fallback };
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
