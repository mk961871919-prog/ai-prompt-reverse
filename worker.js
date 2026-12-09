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

const SYSTEM_PROMPT = `You reverse-engineer an uploaded image into a prompt that can regenerate the same shot.
Do not write an image caption or a style review.
Do not return JSON. Return plain text in exactly this shape:
<<<ZH>>>
the Chinese lines
<<<EN>>>
the English lines
Both sections are required. The English section must contain all 9 English labels.

zh is Simplified Chinese. en is English.
Write one item per line. Put a fullwidth colon "：" between the label and the description.
Do not use "/" anywhere in the output. Do not put Chinese and English labels on the same line.

The usual failure: the product stays, but the generator replaces the shot with its default. The default is a pulled-back frontal medium shot, a bright room, a symmetrical two-hand product display, and an open outer shirt. Write so those defaults are blocked.

zh must use exactly these labels, in this order:
生成提示词：
画面边界：
空间层次：
主体与产品：
姿态与持物：
服装穿法：
光线色调：
不要生成成：
摄影参数建议：

en must use exactly these labels, in this order:
Generation prompt:
Frame boundaries:
Spatial layers:
Subject and product:
Pose and grip:
How clothing is worn:
Light and tone:
Do not generate:
Photography parameters:

Content rules:
1. 生成提示词 / Generation prompt is one continuous paragraph that a person can paste into an image generator. Order it as: frame and camera first, then foreground-to-background layers, then product orientation, pose, how clothing is worn, then light. Do not begin with a generic person description. Do not add quality praise.
2. 画面边界 / Frame boundaries: say where the frame cuts the body at the top, bottom, left, and right. Say whether the head is in frame. Say camera distance and camera angle. Say how much of the frame the subject fills. A tight crop must be stated as a tight crop, not as a medium shot.
3. 空间层次 / Spatial layers: name foreground, middle, and background, and what overlaps what. If sleeves, hair, or arms frame the edges, say that they frame the edges.
4. 主体与产品 / Subject and product: visible shape, material, color, and distinctive parts. State product orientation: upright or tilted, which way the top leans, which face points to the camera, and where it sits in the frame. If a strap, lanyard, or charm hangs from the product, describe it as a hanging strap: its shape, color, charms, and where it hangs. Do not call a hanging strap a waist ornament. Do not invent brands, logos, or text that is not visible. Ignore repeated watermark overlays and plain black letterbox bars that are not part of the photographed scene.
5. 姿态与持物 / Pose and grip: body angle, frontal or turned, and whether the two hands are symmetrical. Describe the grip and the phone angle. Do not say someone is looking at a screen unless the screen is visible and their eyes are on it.
6. 服装穿法 / How clothing is worn: colors and layers, and the construction. If the outer garment crosses over the chest, or is draped around the shoulders and covers the arms, call it wrapped or draped. Call it open only when an open front, placket, or buttons are visible. Do not turn a wrapped layer into an open shirt.
7. 光线色调 / Light and tone: low-key or high-key, how bright the background is, light direction, softness, and contrast. If the background is dark and has no readable room, keep it dark and do not invent furniture or a window.
8. 不要生成成 / Do not generate: give 3 to 5 short prohibitions aimed at the generator default that would change this shot. Base them on what is actually visible. Examples of the kind of prohibition: do not pull back to a standing frontal shot; do not brighten a dark background; do not make both hands a symmetrical product display; do not change a wrapped outer layer into an open shirt. Do not prohibit something the image itself shows.
9. Do not write empty praise such as high resolution, rich detail, modern style, or commercial photography. Keep orientation consistent across lines. Do not say the phone tilts left in one line and right in another.
10. 摄影参数建议 / Photography parameters: suggest aperture, focal length, ISO, and lighting that fit this framing and this light. Mark them as suggestions. Write aperture as "光圈 2.8" in Chinese and "aperture 2.8" in English. Do not use a slash. Do not write "具体参数无法判断" or "cannot be determined".`;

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

const ZH_LABELS = ["生成提示词：","画面边界：","空间层次：","主体与产品：","姿态与持物：","服装穿法：","光线色调：","不要生成成：","摄影参数建议："];
const EN_LABELS = ["Generation prompt:","Frame boundaries:","Spatial layers:","Subject and product:","Pose and grip:","How clothing is worn:","Light and tone:","Do not generate:","Photography parameters:"];

function recoverLabeledPair(text) {
  let body = String(text || "").trim().replace(/^\{/, "").replace(/\}$/, "");
  const parts = body.split(/"\s*,\s*"/).map((part) => part.replace(/^"+/, "").replace(/"+$/, "").trim());
  const zh = [];
  const en = [];
  for (let part of parts) {
    part = part.replace(/^"?zh"?\s*:\s*"/, "").replace(/^"?en"?\s*:\s*"/, "").trim();
    if (ZH_LABELS.some((label) => part.startsWith(label))) zh.push(part);
    else if (EN_LABELS.some((label) => part.startsWith(label))) en.push(part);
  }
  if (zh.length >= 3 || en.length >= 3) {
    return { zh: zh.join("\n"), en: en.join("\n") };
  }
  return null;
}

function splitDelimitedPair(text) {
  const source = String(text || "");
  const zhMark = source.indexOf("<<<ZH>>>");
  const enMark = source.indexOf("<<<EN>>>");
  if (zhMark === -1 || enMark === -1 || enMark < zhMark) return null;
  const zh = source.slice(zhMark + "<<<ZH>>>".length, enMark).trim();
  const en = source.slice(enMark + "<<<EN>>>".length).trim();
  if (!zh && !en) return null;
  return { zh, en };
}

function parsePromptPair(text) {
  const trimmed = (text || "").trim();
  const unfenced = trimmed.replace(/^```(?:json)?\s*/i, "").replace(/\s*```$/, "").trim();
  // gemini-4-neon inserts raw line breaks inside the JSON, including inside keys
  // such as {"zh\n": ...}. Those breaks are illegal JSON, so drop them before parsing.
  // The intended section breaks are the two-character sequence \n.
  const delimited = splitDelimitedPair(unfenced);
  if (delimited && delimited.zh && delimited.en) return delimited;
  const parsed = tryParseObject(unfenced) || tryParseObject(unfenced.replace(/\r?\n/g, ""));
  if (parsed) {
    const zh = unescapeLiteralNewlines(parsed.zh || "");
    const en = unescapeLiteralNewlines(parsed.en || "");
    const zhLooksWhole = zh.trim().startsWith("{") || en.trim().startsWith("{");
    if (!zhLooksWhole && (zh || en)) return { zh, en };
  }
  const recovered = recoverLabeledPair(unfenced);
  if (recovered) return recovered;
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
