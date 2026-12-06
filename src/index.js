/**
 * Telegram bidirectional translator on Cloudflare Workers.
 * Chinese -> English; other languages -> Simplified Chinese.
 * Private-chat reply advisor (参谋) uses Workers AI chat models.
 * Secrets: TELEGRAM_BOT_TOKEN, WEBHOOK_SECRET (wrangler secret put).
 */

const MAX_TG_LEN = 4096;
const BOT_USERNAME = "Kjxseekerbot";
const HELP_TEXT =
  "我是实时翻译机器人，会自动做中英双向翻译，并回复在原消息下面：\n" +
  "• 中文消息会翻译成英文；\n" +
  "• 英文或其他语言会翻译成简体中文。\n\n" +
  "用法：\n" +
  "• 私聊：直接发送要翻译的文字即可。\n" +
  "• 群聊：请把我设为管理员，或在 @BotFather 发送 /setprivacy 选择 Disable，" +
  "否则我只能看到命令和回复我的消息。\n" +
  "• 图片、视频的说明文字也会翻译。\n" +
  "• 命令、没有文字的内容不会翻译。\n\n" +
  "回复参谋（仅私聊）：\n" +
  "把对方的话发给我，我会给出 2–3 条英文回复建议，每条下面附中文译文。" +
  "如果对方用的是英文，还会先用一句话说明对方的意思。\n" +
  "• 发送 /cy 或 /advise，后面跟上对方的话；\n" +
  "• 或先转发 / 回复那条消息，再发送 /cy；\n" +
  "• 发送 /cy_on 后，私聊里每条文字都会给出建议（此时不再自动翻译）；\n" +
  "• 发送 /cy_off 可关闭持续参谋，恢复自动翻译。\n\n" +
  "发送 /start 或 /help 可再次查看说明。";

const ADVISE_HINT =
  "请把对方的话放在 /cy 后面发给我，例如：\n" +
  "/cy Thank you, you make me feel safe.\n\n" +
  "也可以先转发或回复那条消息，再发送 /cy。";

const ADVISOR_SYSTEM =
  "你是私聊回复参谋。用户会贴上对方刚发来的话（可能是英文或中文），请帮他想回复。\n" +
  "场景多为浪漫或友好的对话，语气要自然、温暖、得体，不要油腻、不要过度承诺、" +
  "不要把关系往对方尚未表达的亲密程度去推。\n" +
  "严格按下面格式输出，不要前言后语，不要用 Markdown：\n\n" +
  "【仅当对方原话主要是英文时，先写一行】\n" +
  "对方意思：<一句话中文，说明对方在说什么、语气如何>\n\n" +
  "建议 1：\n" +
  "<准备直接发出去的英文回复，1到3句，口语自然>\n" +
  "<上面这句英文的中文译文>\n\n" +
  "建议 2：\n" +
  "<英文回复>\n" +
  "<中文译文>\n\n" +
  "建议 3：\n" +
  "<英文回复>\n" +
  "<中文译文>\n\n" +
  "要求：给出 2 或 3 条建议，语气略有差别（例如一条真诚、一条轻松、一条稍含蓄）。" +
  "英文回复要像真人在聊天软件里打的，不要文绉绉，不要像翻译腔。" +
  "除非对方也在用表情，否则不要堆表情。" +
  "不要提及你是人工智能或参谋。";

// Primary: Qwen 3.8 27B (strong Chinese). Fallbacks stay on the Workers free plan.
const ADVISOR_MODELS = [
  {
    id: "@cf/qwen/qwen3.8-27b",
    options: {
      max_tokens: 700,
      temperature: 0.7,
      // Top-level enable_thinking is ignored; these models default to thinking on.
      chat_template_kwargs: { enable_thinking: false },
      reasoning_effort: "low",
    },
  },
  {
    id: "@cf/zai-org/glm-4.7-flash",
    options: {
      max_tokens: 700,
      temperature: 0.7,
      chat_template_kwargs: { enable_thinking: false },
    },
  },
  {
    id: "@cf/meta/llama-3.1-8b-instruct-fp8",
    options: { max_tokens: 700, temperature: 0.7 },
  },
];

// Telegram webhook read-timeout is short; each model is capped so we can fall back.
const MODEL_TIMEOUT_MS = 25_000;
const ADVISOR_BUDGET_MS = 55_000;
const UPDATE_CLAIM_TTL_SEC = 600;

const BROWSER_HEADERS = {
  "User-Agent":
    "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36",
  Accept: "*/*",
};

function hasLetters(text) {
  return /\p{L}/u.test(text);
}

function isMostlyChinese(text) {
  const letters = [...text].filter((ch) => /\p{L}/u.test(ch));
  if (!letters.length) return false;
  const cjk = letters.filter((ch) => ch >= "\u4e00" && ch <= "\u9fff").length;
  return cjk / letters.length >= 0.5;
}

function isChineseLang(lang) {
  if (!lang) return false;
  return lang.toLowerCase().replaceAll("_", "-").split("-")[0] === "zh";
}

function isEnglishLang(lang) {
  if (!lang) return false;
  return lang.toLowerCase().replaceAll("_", "-").split("-")[0] === "en";
}

function splitMessage(text, limit = MAX_TG_LEN) {
  if (text.length <= limit) return [text];
  const parts = [];
  let rest = text;
  while (rest) {
    if (rest.length <= limit) {
      parts.push(rest);
      break;
    }
    let cut = rest.lastIndexOf("\n", limit);
    if (cut < limit / 2) cut = rest.lastIndexOf(" ", limit);
    if (cut < limit / 2) cut = limit;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, "");
  }
  return parts;
}

async function httpGetJson(url, timeoutMs = 12000) {
  const resp = await fetch(url, {
    headers: BROWSER_HEADERS,
    signal: AbortSignal.timeout(timeoutMs),
  });
  if (!resp.ok) throw new Error(`http ${resp.status}`);
  return resp.json();
}

function parseGtx(data) {
  if (!Array.isArray(data) || !data.length) throw new Error("unexpected gtx payload");
  const chunks = data[0] || [];
  const parts = [];
  for (const item of chunks) {
    if (Array.isArray(item) && item[0]) parts.push(item[0]);
  }
  const lang = typeof data[2] === "string" ? data[2] : null;
  return [parts.join(""), lang];
}

function parseClients5(data) {
  if (!Array.isArray(data) || !data.length) throw new Error("unexpected clients5 payload");
  const first = data[0];
  if (Array.isArray(first) && typeof first[0] === "string") {
    const lang = typeof first[1] === "string" ? first[1] : null;
    if (data.every((x) => Array.isArray(x) && typeof x[0] === "string")) {
      return [data.map((x) => x[0]).join(""), lang];
    }
    return [first[0], lang];
  }
  if (Array.isArray(first) && Array.isArray(first[0])) return parseGtx(data);
  throw new Error("unexpected clients5 payload");
}

async function translateClients5(text, tl) {
  const url = new URL("https://clients5.google.com/translate_a/t");
  url.searchParams.set("client", "dict-chrome-ex");
  url.searchParams.set("sl", "auto");
  url.searchParams.set("tl", tl);
  url.searchParams.set("q", text);
  return parseClients5(await httpGetJson(url.toString()));
}

async function translateGtx(text, tl) {
  const url = new URL("https://translate.googleapis.com/translate_a/single");
  url.searchParams.set("client", "gtx");
  url.searchParams.set("sl", "auto");
  url.searchParams.set("tl", tl);
  url.searchParams.set("dt", "t");
  url.searchParams.set("q", text);
  return parseGtx(await httpGetJson(url.toString()));
}

async function translateMyMemory(text, tl) {
  const url = new URL("https://api.mymemory.translated.net/get");
  url.searchParams.set("q", text);
  url.searchParams.set("langpair", `autodetect|${tl}`);
  const data = await httpGetJson(url.toString());
  const resp = data.responseData || {};
  const translated = resp.translatedText || "";
  if (data.responseStatus !== 200 && data.responseStatus !== "200") {
    throw new Error(`mymemory status ${data.responseStatus}`);
  }
  if (translated.toUpperCase() === "PLEASE SELECT TWO DISTINCT LANGUAGES") {
    return [text, tl.split("-")[0]];
  }
  let lang = resp.detectedLanguage;
  if (lang && typeof lang === "object") lang = lang.language || lang.code;
  return [translated, typeof lang === "string" ? lang : null];
}

const BACKENDS = [
  ["clients5", translateClients5],
  ["mymemory", translateMyMemory],
  ["gtx", translateGtx],
];

async function translateWorkersAI(env, text, tl) {
  if (!env || !env.AI) throw new Error("no AI binding");
  const target = String(tl).toLowerCase().startsWith("zh") ? "chinese" : "english";
  const resp = await env.AI.run("@cf/meta/m2m100-1.2b", {
    text,
    target_lang: target,
  });
  const translated =
    resp && typeof resp.translated_text === "string" ? resp.translated_text.trim() : "";
  if (!translated) throw new Error("workers-ai empty");
  return [translated, null];
}

async function translate(text, tl, env) {
  let lastError = null;
  const backends = [];
  if (env && env.AI) {
    backends.push(["workers-ai", () => translateWorkersAI(env, text, tl)]);
  }
  for (const [name, fn] of BACKENDS) {
    backends.push([name, () => fn(text, tl)]);
  }
  for (const [name, fn] of backends) {
    try {
      const [translated, lang] = await fn();
      if (!translated) {
        lastError = `${name} empty result`;
        continue;
      }
      return [translated, lang, name];
    } catch (err) {
      lastError = `${name}: ${err && err.message ? err.message : err}`;
    }
  }
  console.log("all backends failed:", lastError);
  return [null, null, null];
}

async function translateMaybe(text, env) {
  text = text.trim();
  if (!text) return null;
  if (text.startsWith("/")) return null;
  if (!hasLetters(text)) return null;

  const toEn = isMostlyChinese(text);
  const tl = toEn ? "en" : "zh-CN";
  const chunks = text.length > 1500 ? splitMessage(text, 1500) : [text];
  const pieces = [];
  const langs = [];
  let backendUsed = null;
  for (const chunk of chunks) {
    const [translated, lang, backend] = await translate(chunk, tl, env);
    backendUsed = backend || backendUsed;
    if (lang) langs.push(lang);
    if (translated == null) return null;
    pieces.push(translated);
  }
  if (langs.length) {
    if (toEn && langs.every(isEnglishLang)) return null;
    if (!toEn && langs.every(isChineseLang)) return null;
  }
  const result = pieces.join("").trim();
  if (!result || result === text) return null;
  console.log(
    `translated via ${backendUsed} to ${tl} (src=${langs.join(",") || "?"}, in=${text.length}, out=${result.length})`,
  );
  return result;
}

async function tgCall(token, method, body) {
  const resp = await fetch(`https://api.telegram.org/bot${token}/${method}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body || {}),
    signal: AbortSignal.timeout(15000),
  });
  let data;
  try {
    data = await resp.json();
  } catch {
    throw new Error(`telegram ${method} non-json http ${resp.status}`);
  }
  return data;
}

async function sendMessage(token, chatId, text, replyTo) {
  const payload = {
    chat_id: chatId,
    text,
    allow_sending_without_reply: true,
  };
  if (replyTo != null) payload.reply_to_message_id = replyTo;
  const data = await tgCall(token, "sendMessage", payload);
  if (!data || !data.ok) throw new Error("sendMessage failed");
  return data.result || {};
}

async function sendReply(token, chatId, text, replyTo) {
  for (const part of splitMessage(text)) {
    await sendMessage(token, chatId, part, replyTo);
  }
}

async function editMessageText(token, chatId, messageId, text) {
  const data = await tgCall(token, "editMessageText", {
    chat_id: chatId,
    message_id: messageId,
    text,
  });
  return !!(data && data.ok);
}

async function sendOrEditReply(token, chatId, text, replyTo, editMessageId) {
  const parts = splitMessage(text);
  if (editMessageId != null) {
    const edited = await editMessageText(token, chatId, editMessageId, parts[0]);
    if (!edited) {
      await sendReply(token, chatId, text, replyTo);
      return;
    }
    for (const part of parts.slice(1)) {
      await sendReply(token, chatId, part, replyTo);
    }
    return;
  }
  await sendReply(token, chatId, text, replyTo);
}

function isPrivateChat(msg) {
  return ((msg && msg.chat) || {}).type === "private";
}

function messagePlainText(m) {
  if (!m) return "";
  if (typeof m.text === "string") return m.text;
  if (typeof m.caption === "string") return m.caption;
  return "";
}

function isForwarded(msg) {
  if (!msg) return false;
  return !!(
    msg.forward_date ||
    msg.forward_from ||
    msg.forward_from_chat ||
    msg.forward_origin ||
    msg.forward_sender_name
  );
}

function parseCommand(stripped, botUsername) {
  const first = stripped.split(/\s+/)[0] || "";
  if (!first.startsWith("/")) return { command: "", mentioned: "", rest: "", forMe: true };
  const parts = first.split("@");
  const command = parts[0].toLowerCase();
  const mentioned = (parts[1] || "").toLowerCase();
  const rest = stripped.slice(first.length).trim();
  const myName = String(botUsername || "").toLowerCase();
  const forMe = !mentioned || mentioned === myName;
  return { command, mentioned, rest, forMe };
}

function extractAdvisorText(msg, restAfterCommand, fromCommand) {
  const own = messagePlainText(msg).trim();
  const replied = messagePlainText(msg.reply_to_message).trim();
  const typed = fromCommand ? (restAfterCommand || "").trim() : "";
  const bodyText = !fromCommand && own && !own.startsWith("/") ? own : "";
  const extra = typed || bodyText;
  if (replied && extra && replied !== extra) {
    return { text: `【对方原话】\n${replied}\n\n【补充】\n${extra}`, source: "reply+text" };
  }
  if (replied) return { text: replied, source: "reply" };
  if (extra) return { text: extra, source: isForwarded(msg) ? "forward" : "text" };
  return null;
}

function advisorModeKey(userId) {
  return `cy:${userId}`;
}

async function isAdvisorModeOn(env, userId) {
  if (!env || !env.ADVISOR || userId == null) return false;
  try {
    const value = await env.ADVISOR.get(advisorModeKey(userId));
    return value === "1";
  } catch (err) {
    console.log("advisor kv get failed:", err && err.message ? err.message : String(err));
    return false;
  }
}

async function setAdvisorMode(env, userId, on) {
  if (!env || !env.ADVISOR) throw new Error("no KV");
  const key = advisorModeKey(userId);
  if (on) await env.ADVISOR.put(key, "1");
  else await env.ADVISOR.delete(key);
}

function summarizeAiShape(value, depth = 0) {
  if (value == null) return value;
  if (typeof value === "string") return { type: "string", len: value.length, preview: value.slice(0, 80) };
  if (typeof value !== "object") return { type: typeof value };
  if (depth >= 5) return { type: Array.isArray(value) ? "array" : "object", keys: Object.keys(value || {}), omitted: true };
  if (Array.isArray(value)) {
    return value.slice(0, 3).map((item) => summarizeAiShape(item, depth + 1));
  }
  const out = {};
  for (const [key, item] of Object.entries(value)) {
    out[key] = summarizeAiShape(item, depth + 1);
  }
  return out;
}

function extractAiText(resp) {
  if (resp == null) return "";
  if (typeof resp === "string") return resp;
  if (typeof resp.response === "string") return resp.response;
  if (typeof resp.text === "string") return resp.text;
  if (resp.result != null) {
    const inner = extractAiText(resp.result);
    if (inner) return inner;
  }
  const choices = resp.choices;
  if (Array.isArray(choices) && choices[0]) {
    const choice = choices[0];
    const message = choice.message || choice.delta || {};
    const content = message.content != null ? message.content : choice.text;
    if (typeof content === "string") return content;
    if (Array.isArray(content)) {
      return content
        .map((part) => {
          if (typeof part === "string") return part;
          if (part && typeof part.text === "string") return part.text;
          if (part && typeof part.content === "string") return part.content;
          return "";
        })
        .join("");
    }
  }
  if (resp.message && typeof resp.message.content === "string") {
    return resp.message.content;
  }
  return "";
}

function stripThinking(text) {
  return String(text || "")
    .replace(/<think>[\s\S]*?<\/think>/gi, "")
    .replace(/<thinking>[\s\S]*?<\/thinking>/gi, "")
    .trim();
}

function withTimeout(promise, ms, label) {
  let timer;
  const timeout = new Promise((_, reject) => {
    timer = setTimeout(() => reject(new Error(`${label} timed out after ${ms}ms`)), ms);
  });
  return Promise.race([Promise.resolve(promise), timeout]).finally(() => {
    if (timer) clearTimeout(timer);
  });
}

async function runAdvisorLLM(env, userText) {
  if (!env || !env.AI) throw new Error("no AI binding");
  const clipped =
    userText.length > 2500 ? `${userText.slice(0, 2500)}\n…（后文已省略）` : userText;
  const messages = [
    { role: "system", content: ADVISOR_SYSTEM },
    { role: "user", content: clipped },
  ];
  const started = Date.now();
  let lastError = null;
  for (const model of ADVISOR_MODELS) {
    const remaining = ADVISOR_BUDGET_MS - (Date.now() - started);
    if (remaining < 2000) {
      lastError = lastError ? `${lastError}; budget exhausted` : "advisor budget exhausted";
      break;
    }
    const timeoutMs = Math.min(MODEL_TIMEOUT_MS, remaining);
    const modelStarted = Date.now();
    try {
      const resp = await withTimeout(
        env.AI.run(model.id, { messages, ...model.options }),
        timeoutMs,
        model.id,
      );
      const text = stripThinking(extractAiText(resp));
      const elapsed = Date.now() - modelStarted;
      if (text) {
        console.log(
          `advisor via ${model.id} (in=${clipped.length}, out=${text.length}, ${elapsed}ms)`,
        );
        return text;
      }
      lastError = `${model.id} empty after ${elapsed}ms`;
    } catch (err) {
      const elapsed = Date.now() - modelStarted;
      lastError = `${model.id}: ${err && err.message ? err.message : err} (${elapsed}ms)`;
      console.log("advisor model failed:", lastError);
    }
  }
  throw new Error(lastError || "advisor failed");
}

async function handleAdvise(env, msg, source) {
  const chatId = msg.chat.id;
  const token = env.TELEGRAM_BOT_TOKEN;
  if (!source || !source.text || !hasLetters(source.text)) {
    await sendReply(token, chatId, ADVISE_HINT, msg.message_id);
    return;
  }
  try {
    await tgCall(token, "sendChatAction", { chat_id: chatId, action: "typing" });
  } catch {
    // ignore typing failures
  }
  let thinkingId = null;
  try {
    const sent = await sendMessage(token, chatId, "思考中…", msg.message_id);
    thinkingId = sent && sent.message_id != null ? sent.message_id : null;
  } catch (err) {
    console.log("thinking message failed:", err && err.message ? err.message : String(err));
  }
  try {
    const advice = await runAdvisorLLM(env, source.text);
    await sendOrEditReply(token, chatId, advice, msg.message_id, thinkingId);
  } catch (err) {
    console.log("advisor error:", err && err.message ? err.message : String(err));
    await sendOrEditReply(
      token,
      chatId,
      "参谋暂时没想出来，请稍后再试。群聊翻译不受影响；私聊也可以继续发文字让我翻译。",
      msg.message_id,
      thinkingId,
    );
  }
}

async function claimUpdate(env, updateId) {
  if (updateId == null || !env || !env.ADVISOR) return true;
  const key = `upd:${updateId}`;
  try {
    const existing = await env.ADVISOR.get(key);
    if (existing) return false;
    await env.ADVISOR.put(key, "1", { expirationTtl: UPDATE_CLAIM_TTL_SEC });
    return true;
  } catch (err) {
    console.log("update claim failed:", err && err.message ? err.message : String(err));
    return true;
  }
}

async function processUpdate(env, update) {
  if (!(await claimUpdate(env, update && update.update_id))) {
    console.log("skip duplicate update", update && update.update_id);
    return;
  }
  const msg = (update && (update.message || update.edited_message)) || null;
  await handleMessage(env, msg);
}

async function handleMessage(env, msg) {
  if (!msg) return;
  const sender = msg.from || {};
  if (sender.is_bot) return;
  const chatId = (msg.chat || {}).id;
  if (chatId == null) return;
  const body =
    typeof msg.text === "string"
      ? msg.text
      : typeof msg.caption === "string"
        ? msg.caption
        : null;
  if (!body) return;

  const stripped = body.trim();
  const { command, forMe, rest } = parseCommand(stripped, BOT_USERNAME);
  if (
    (command === "/start" || command === "/help") &&
    forMe
  ) {
    await sendReply(env.TELEGRAM_BOT_TOKEN, chatId, HELP_TEXT, msg.message_id);
    return;
  }

  // Reply advisor is private-chat only. Groups keep translation-only behavior.
  if (isPrivateChat(msg) && forMe) {
    if (command === "/cy_on") {
      try {
        await setAdvisorMode(env, sender.id, true);
        await sendReply(
          env.TELEGRAM_BOT_TOKEN,
          chatId,
          "已打开持续参谋模式。从下一条开始，你在私聊里发来的文字我都会给出回复建议，不再自动翻译。发送 /cy_off 可关闭。",
          msg.message_id,
        );
      } catch (err) {
        console.log("advisor cy_on failed:", err && err.message ? err.message : String(err));
        await sendReply(
          env.TELEGRAM_BOT_TOKEN,
          chatId,
          "暂时没法记住开关状态。请先用 /cy 加上对方的话来获取建议。",
          msg.message_id,
        );
      }
      return;
    }
    if (command === "/cy_off") {
      try {
        await setAdvisorMode(env, sender.id, false);
      } catch (err) {
        console.log("advisor cy_off failed:", err && err.message ? err.message : String(err));
      }
      await sendReply(
        env.TELEGRAM_BOT_TOKEN,
        chatId,
        "已关闭持续参谋模式，私聊恢复自动翻译。需要建议时，发送 /cy 加上对方的话，或回复那条消息再发 /cy。",
        msg.message_id,
      );
      return;
    }
    if (command === "/cy" || command === "/advise") {
      await handleAdvise(env, msg, extractAdvisorText(msg, rest, true));
      return;
    }
    if (!command && (await isAdvisorModeOn(env, sender.id))) {
      await handleAdvise(env, msg, extractAdvisorText(msg, "", false));
      return;
    }
  }

  const translation = await translateMaybe(body, env);
  if (!translation) return;
  await sendReply(env.TELEGRAM_BOT_TOKEN, chatId, translation, msg.message_id);
}

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    if (request.method === "GET" && url.pathname === "/health") {
      return new Response("ok");
    }

    // Local-only latency check for wrangler dev; not reachable on workers.dev.
    if (request.method === "POST" && url.pathname === "/self-test-advisor") {
      const host = url.hostname;
      if (host !== "127.0.0.1" && host !== "localhost") {
        return new Response("not found", { status: 404 });
      }
      const started = Date.now();
      try {
        let body = {};
        try {
          body = await request.json();
        } catch {
          body = {};
        }
        const onlyId = typeof body.model === "string" ? body.model : "";
        let used = "fallback-chain";
        let advice;
        if (onlyId) {
          const model = ADVISOR_MODELS.find((m) => m.id === onlyId);
          if (!model) {
            return Response.json({ ok: false, error: "unknown model" }, { status: 400 });
          }
          const messages = [
            { role: "system", content: ADVISOR_SYSTEM },
            { role: "user", content: "Thank you, you make me feel safe." },
          ];
          const resp = await withTimeout(
            env.AI.run(model.id, { messages, ...model.options }),
            MODEL_TIMEOUT_MS,
            model.id,
          );
          const shape = summarizeAiShape(resp);
          console.log("advisor raw shape", model.id, JSON.stringify(shape));
          advice = stripThinking(extractAiText(resp));
          used = model.id;
          if (!advice) {
            const err = new Error(`${model.id} empty`);
            err.shape = shape;
            throw err;
          }
        } else {
          advice = await runAdvisorLLM(env, "Thank you, you make me feel safe.");
        }
        return Response.json({
          ok: true,
          ms: Date.now() - started,
          chars: (advice || "").length,
          model: used,
          preview: String(advice || "").slice(0, 80),
        });
      } catch (err) {
        return Response.json(
          {
            ok: false,
            ms: Date.now() - started,
            error: err && err.message ? err.message : String(err),
            shape: err && err.shape ? err.shape : undefined,
          },
          { status: 500 },
        );
      }
    }

    if (request.method === "POST" && url.pathname === "/webhook") {
      const secret = request.headers.get("X-Telegram-Bot-Api-Secret-Token");
      if (!env.WEBHOOK_SECRET || secret !== env.WEBHOOK_SECRET) {
        return new Response("forbidden", { status: 403 });
      }
      if (!env.TELEGRAM_BOT_TOKEN) {
        return new Response("not configured", { status: 500 });
      }
      let update;
      try {
        update = await request.json();
      } catch {
        return new Response("bad request", { status: 400 });
      }
      const work = processUpdate(env, update).catch((err) => {
        console.log("handle error:", err && err.message ? err.message : String(err));
      });
      if (ctx && typeof ctx.waitUntil === "function") {
        ctx.waitUntil(work);
      } else {
        await work;
      }
      return new Response("ok");
    }

    return new Response("not found", { status: 404 });
  },
};

export const _test = {
  hasLetters,
  isMostlyChinese,
  translateMaybe,
  splitMessage,
  parseCommand,
  extractAdvisorText,
  extractAiText,
  stripThinking,
  isPrivateChat,
  isForwarded,
  withTimeout,
  claimUpdate,
};
