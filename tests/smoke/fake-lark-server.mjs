import { createHash, randomBytes } from "node:crypto";
import { createServer } from "node:http";
import { WebSocket, WebSocketServer } from "ws";
import {
  isSyntheticAppId,
  isSyntheticAppSecret,
  validateSyntheticCredentials,
} from "./fixtures.mjs";
import {
  buildEventFrame,
  buildPongFrame,
  decodeAckFrame,
  decodeFrame,
  DEFAULT_CLIENT_CONFIG,
  encodeFrame,
  FRAME_METHOD,
  headersToMap,
  MESSAGE_TYPE,
} from "./lark-frame.mjs";

// Fetch port blocking (https://fetch.spec.whatwg.org/#port-blocking), as used by
// Node 24's Undici badPorts list. Port 0 requests an OS-assigned port here.
const FETCH_BLOCKED_PORTS = new Set([
  1, 7, 9, 11, 13, 15, 17, 19, 20, 21, 22, 23, 25, 37, 42, 43, 53, 69, 77, 79,
  87, 95, 101, 102, 103, 104, 109, 110, 111, 113, 115, 117, 119, 123, 135, 137,
  139, 143, 161, 179, 389, 427, 465, 512, 513, 514, 515, 526, 530, 531, 532,
  540, 548, 554, 556, 563, 587, 601, 636, 989, 990, 993, 995, 1719, 1720, 1723,
  2049, 3659, 4045, 4190, 5060, 5061, 6000, 6566, 6665, 6666, 6667, 6668, 6669,
  6679, 6697, 10080,
]);
const MAX_EPHEMERAL_PORT_ATTEMPTS = 20;

function sha256Hex(input) {
  return createHash("sha256").update(input).digest("hex");
}

function splitRequestUrl(rawUrl = "/") {
  const qIndex = rawUrl.indexOf("?");
  const path = qIndex >= 0 ? rawUrl.slice(0, qIndex) : rawUrl;
  const queryString = qIndex >= 0 ? rawUrl.slice(qIndex + 1) : "";
  const params = new URLSearchParams(queryString);
  const query = {};
  for (const [k, v] of params.entries()) {
    query[k] = k === "ticket" ? "[REDACTED]" : v;
  }
  return { path, params, query };
}

function parseBodyChunks(req) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    req.on("data", chunk => {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
    });
    req.on("end", () => resolve(Buffer.concat(chunks)));
    req.on("error", reject);
  });
}

function parseMultipart(raw, contentType) {
  const match = contentType?.match(/boundary=(?:"([^"]+)"|([^;\s]+))/i);
  let boundary = match?.[1] ?? match?.[2];
  if (!boundary) {
    const crlf = raw.indexOf("\r\n");
    const firstLine = (crlf >= 0 ? raw.subarray(0, crlf) : raw).toString("latin1");
    if (firstLine.startsWith("--")) boundary = firstLine.slice(2);
  }
  if (!boundary) throw new Error("Missing multipart boundary");
  const delimiter = Buffer.from("--" + boundary);
  const crlf = Buffer.from("\r\n");
  const headerSep = Buffer.from("\r\n\r\n");
  const fields = {};
  const files = {};

  let pos = raw.indexOf(delimiter);
  while (pos >= 0) {
    pos += delimiter.length;
    if (raw.subarray(pos, pos + 2).equals(Buffer.from("--"))) break;
    if (raw.subarray(pos, pos + 2).equals(crlf)) pos += 2;
    const next = raw.indexOf(delimiter, pos);
    if (next < 0) break;
    let partEnd = next;
    if (partEnd >= 2 && raw.subarray(partEnd - 2, partEnd).equals(crlf)) partEnd -= 2;
    const part = raw.subarray(pos, partEnd);
    const sep = part.indexOf(headerSep);
    if (sep >= 0) {
      const headersText = part.subarray(0, sep).toString("utf8");
      const bodyBytes = part.subarray(sep + headerSep.length);
      const nameMatch = headersText.match(/content-disposition:[^\r\n]*?\bname="([^"]+)"/i);
      const fileMatch = headersText.match(/content-disposition:[^\r\n]*?\bfilename="([^"]*)"/i);
      const fieldName = nameMatch?.[1];
      if (fieldName) {
        if (fileMatch || /content-type:/i.test(headersText) || fieldName === "image") {
          files[fieldName] = { filename: fileMatch?.[1] ?? "", bytes: new Uint8Array(bodyBytes) };
        } else {
          fields[fieldName] = bodyBytes.toString("utf8");
        }
      }
    }
    pos = next;
  }
  return { fields, files };
}

function tryJsonParse(text) {
  if (!text) return undefined;
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

const SENSITIVE_KEY_RE = /^(?:app[_-]?secret|appsecret|secret|tenant_access_token|access_token|authorization|ticket|client_assertion)$/i;

function createRedactor(getKnownItems) {
  function addVariants(pairs, rawVal, placeholder) {
    if (typeof rawVal !== "string" || rawVal.length === 0) return;
    const candidates = [
      JSON.stringify(JSON.stringify(rawVal)).slice(1, -1),
      JSON.stringify(rawVal).slice(1, -1),
      encodeURIComponent(rawVal),
      rawVal,
    ];
    const seen = new Set();
    for (const needle of candidates) {
      if (needle && !seen.has(needle)) {
        seen.add(needle);
        pairs.push({ needle, placeholder });
      }
    }
  }

  function buildReplacementPairs() {
    const known = getKnownItems();
    const pairs = [];
    for (const val of known.secrets ?? []) addVariants(pairs, val, "<redacted:secret>");
    for (const val of known.tokens ?? []) addVariants(pairs, val, "<redacted:token>");
    for (const val of known.tickets ?? []) addVariants(pairs, val, "<redacted:ticket>");
    pairs.sort((a, b) => b.needle.length - a.needle.length);
    return pairs;
  }

  function scrubSerializedString(serialized) {
    let out = String(serialized);
    for (const { needle, placeholder } of buildReplacementPairs()) {
      if (out.includes(needle)) {
        out = out.split(needle).join(placeholder);
      }
    }
    return out
      .replace(/F8-SYNTHETIC-[^\s"'&,;)}\]\\]*/g, "<redacted:secret>")
      .replace(/t-f8-[0-9a-f]+/g, "<redacted:token>")
      .replace(/\b(Bearer)\s+[^\s"'&,;)}\]\\]+/gi, "$1 <redacted:token>")
      .replace(/(app[_-]?secret|AppSecret|appSecret)\s*([:=])\s*([^\s"'&,;)}\]\\]+)/gi, "$1$2<redacted:secret>");
  }

  function redactText(text) {
    return scrubSerializedString(String(text));
  }

  function redactValue(value) {
    if (typeof value === "string") return scrubSerializedString(value);
    if (!value || typeof value !== "object") return value;
    if (Array.isArray(value)) return value.map(redactValue);
    const out = {};
    for (const [k, v] of Object.entries(value)) {
      const cleanKey = scrubSerializedString(k);
      out[cleanKey] = SENSITIVE_KEY_RE.test(k) ? "[REDACTED]" : redactValue(v);
    }
    return out;
  }

  function scrubExport(value) {
    if (value === undefined) return undefined;
    if (typeof value === "string") return scrubSerializedString(value);
    if (typeof value !== "object" || value === null) return value;
    const json = JSON.stringify(value);
    if (json === undefined) return value;
    return JSON.parse(scrubSerializedString(json));
  }

  return { scrubSerializedString, redactText, redactValue, scrubExport };
}

function parseBearerAuthorization(rawAuth, issuedTokens) {
  if (typeof rawAuth !== "string" || !rawAuth) {
    return { present: false, scheme: null, valid: false, tokenFingerprint: null };
  }
  const firstWord = rawAuth.trim().split(/\s+/, 1)[0] ?? "";
  const safeScheme = /^(?:Bearer|Basic|Digest|Token)$/i.test(firstWord) ? firstWord : "malformed";
  const exact = /^Bearer ([^\s,]+)$/.exec(rawAuth);
  if (!exact) {
    return { present: true, scheme: safeScheme, valid: false, tokenFingerprint: null };
  }
  const tok = exact[1];
  const tokenEntry = issuedTokens.get(tok) ?? null;
  return {
    present: true,
    scheme: "Bearer",
    valid: Boolean(tokenEntry),
    tokenFingerprint: tokenEntry?.fingerprint ?? null,
  };
}

function redactWsUrl(wsUrl) {
  return String(wsUrl).replace(/([?&]ticket=)[^&]*/i, "$1[REDACTED]");
}

function isProxyOrExternalRequest(req) {
  const rawUrl = req.url ?? "/";
  if (req.method === "CONNECT") return true;
  if (/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl)) return true;
  const host = req.headers?.host;
  if (typeof host === "string" && host.length > 0 && !/^127\.0\.0\.1(?::\d+)?$/i.test(host)) {
    return true;
  }
  return false;
}

function resolveDeadlineMs(deadline) {
  if (typeof deadline !== "number" || !Number.isFinite(deadline)) return 5000;
  return deadline > 1e12 ? Math.max(0, deadline - Date.now()) : Math.max(0, deadline);
}

function summarizeResponseForRecord(status, body, issuedTokens) {
  if (!body || typeof body !== "object") return { status };
  const summary = { code: body.code };
  if (typeof body.tenant_access_token === "string") {
    summary.tokenFingerprint = issuedTokens.get(body.tenant_access_token)?.fingerprint ?? sha256Hex(body.tenant_access_token).slice(0, 12);
    summary.expire = body.expire;
  }
  if (body.data && typeof body.data === "object") {
    const data = {};
    if (typeof body.data.message_id === "string") data.message_id = body.data.message_id;
    if (typeof body.data.card_id === "string") data.card_id = body.data.card_id;
    if (typeof body.data.chat_id === "string") data.chat_id = body.data.chat_id;
    if (typeof body.data.image_key === "string") data.image_key = body.data.image_key;
    if (typeof body.data.URL === "string") summary.wsUrl = redactWsUrl(body.data.URL);
    if (Object.keys(data).length > 0) summary.data = data;
  }
  if (body.bot && typeof body.bot === "object") {
    summary.bot = { open_id: body.bot.open_id, app_name: body.bot.app_name };
  }
  return summary;
}

function matchRoute(method, cleanPath) {
  if (method === "POST" && cleanPath === "/open-apis/auth/v3/tenant_access_token/internal") {
    return { routeKey: "POST /open-apis/auth/v3/tenant_access_token/internal", kind: "token", params: {} };
  }
  if (method === "POST" && cleanPath === "/callback/ws/endpoint") {
    return { routeKey: "POST /callback/ws/endpoint", kind: "ws_endpoint", params: {} };
  }
  if (method === "GET" && cleanPath === "/open-apis/bot/v3/info") {
    return { routeKey: "GET /open-apis/bot/v3/info", kind: "bot_info", params: {} };
  }
  if (method === "POST" && cleanPath === "/open-apis/im/v1/chats") {
    return { routeKey: "POST /open-apis/im/v1/chats", kind: "chat_create", params: {} };
  }
  if (method === "GET" && /^\/open-apis\/im\/v1\/chats\/[^/]+$/.test(cleanPath)) {
    const chatId = decodeURIComponent(cleanPath.slice("/open-apis/im/v1/chats/".length));
    return { routeKey: "GET /open-apis/im/v1/chats/:chat_id", kind: "chat_get", params: { chatId } };
  }
  if (method === "GET" && /^\/open-apis\/im\/v1\/chats\/[^/]+\/members$/.test(cleanPath)) {
    const chatId = decodeURIComponent(cleanPath.slice("/open-apis/im/v1/chats/".length, -"/members".length));
    return { routeKey: "GET /open-apis/im/v1/chats/:chat_id/members", kind: "chat_members", params: { chatId } };
  }
  if (method === "POST" && cleanPath === "/open-apis/im/v1/messages") {
    return { routeKey: "POST /open-apis/im/v1/messages", kind: "message_create", params: {} };
  }
  if (method === "PATCH" && /^\/open-apis\/im\/v1\/messages\/[^/]+$/.test(cleanPath)) {
    const messageId = decodeURIComponent(cleanPath.slice("/open-apis/im/v1/messages/".length));
    return { routeKey: "PATCH /open-apis/im/v1/messages/:message_id", kind: "message_patch", params: { messageId } };
  }
  if (method === "POST" && cleanPath === "/open-apis/im/v1/images") {
    return { routeKey: "POST /open-apis/im/v1/images", kind: "image_upload", params: {} };
  }
  if (method === "POST" && cleanPath === "/open-apis/cardkit/v1/cards") {
    return { routeKey: "POST /open-apis/cardkit/v1/cards", kind: "cardkit_create", params: {} };
  }
  if (method === "PUT" && /^\/open-apis\/cardkit\/v1\/cards\/[^/]+$/.test(cleanPath)) {
    const cardId = decodeURIComponent(cleanPath.slice("/open-apis/cardkit/v1/cards/".length));
    return { routeKey: "PUT /open-apis/cardkit/v1/cards/:card_id", kind: "cardkit_update", params: { cardId } };
  }
  if (method === "PATCH" && /^\/open-apis\/cardkit\/v1\/cards\/[^/]+\/settings$/.test(cleanPath)) {
    const cardId = decodeURIComponent(cleanPath.slice("/open-apis/cardkit/v1/cards/".length, -"/settings".length));
    return { routeKey: "PATCH /open-apis/cardkit/v1/cards/:card_id/settings", kind: "cardkit_settings", params: { cardId } };
  }
  if (method === "PUT" && /^\/open-apis\/cardkit\/v1\/cards\/[^/]+\/elements\/[^/]+\/content$/.test(cleanPath)) {
    const rest = cleanPath.slice("/open-apis/cardkit/v1/cards/".length, -"/content".length).split("/");
    if (rest.length === 3 && rest[1] === "elements") {
      return {
        routeKey: "PUT /open-apis/cardkit/v1/cards/:card_id/elements/:element_id/content",
        kind: "cardkit_content",
        params: { cardId: decodeURIComponent(rest[0]), elementId: decodeURIComponent(rest[2]) },
      };
    }
  }
  return null;
}

export async function startFakeLark(options = {}) {
  const host = options.host ?? "127.0.0.1";
  if (host !== "127.0.0.1") {
    throw new Error("FakeLark only listens on 127.0.0.1");
  }
  const requestedPort = options.port ?? 0;
  if (FETCH_BLOCKED_PORTS.has(Number(requestedPort))) {
    throw new Error(`FakeLark port ${requestedPort} is blocked by fetch`);
  }
  const pinnedCredentials = options.credentials
    ? validateSyntheticCredentials(options.credentials.appId, options.credentials.appSecret)
    : null;
  const botInfo = {
    openId: options.bot?.openId ?? "ou_bot_f8",
    appName: options.bot?.appName ?? "F8 Synthetic Bot",
  };
  const clientConfig = {
    ...DEFAULT_CLIENT_CONFIG,
    ...(options.clientConfig ?? {}),
  };
  const serviceId = Number(options.serviceId ?? 1);
  const deviceId = String(options.deviceId ?? "f8");

  let closed = false;
  let requestSeq = 0;
  let wsSeq = 0;
  let wsConnSeq = 0;
  let messageSeq = 0;
  let cardSeq = 0;
  let chatSeq = 0;
  let imageSeq = 0;

  const activeSockets = new Set();
  const activeWsClients = new Set();
  const activeTimers = new Set();

  const requests = [];
  const knownSecrets = new Set();
  if (pinnedCredentials?.appSecret) {
    knownSecrets.add(pinnedCredentials.appSecret);
  }
  const issuedTokens = new Map();
  const issuedTickets = new Map();
  const { scrubSerializedString, redactText, redactValue, scrubExport } = createRedactor(() => ({
    secrets: knownSecrets,
    tokens: issuedTokens.keys(),
    tickets: issuedTickets.keys(),
  }));
  const uploads = [];
  const chats = new Map();
  const messages = [];
  const messageById = new Map();
  const patches = [];
  const cards = new Map();
  const cardkitOps = [];
  const memberLookups = [];
  const pings = [];
  const pongs = [];
  const wsOpens = [];
  const wsCloses = [];
  const emittedEvents = [];
  const acks = [];
  const cardActions = [];

  const pendingAcks = new Map();
  const requestWaiters = new Set();
  const wsOpenWaiters = new Set();
  const pingWaiters = new Set();
  const wsCloseWaiters = new Set();

  const handlers = new Map();
  const queuedResponses = new Map();
  if (options.overrides) {
    for (const [key, val] of Object.entries(options.overrides)) {
      if (typeof val === "function") handlers.set(key, val);
      else queuedResponses.set(key, [val]);
    }
  }

  function setChat(chatId, info = {}) {
    const existing = chats.get(chatId);
    const members = Array.isArray(info.members)
      ? info.members.map(m =>
          typeof m === "string"
            ? { member_id_type: "open_id", member_id: m, name: m }
            : { member_id_type: m.member_id_type ?? "open_id", member_id: m.member_id, name: m.name ?? m.member_id }
        )
      : existing?.members ?? [];
    const next = {
      chatId,
      name: info.name ?? existing?.name ?? chatId,
      external: info.external ?? existing?.external ?? false,
      uuid: info.uuid ?? existing?.uuid ?? null,
      createdSeq: existing?.createdSeq ?? null,
      members,
    };
    chats.set(chatId, next);
    return next;
  }

  if (options.chats) {
    for (const [chatId, info] of Object.entries(options.chats)) {
      setChat(chatId, info);
    }
  }

  function credentialsMatch(appId, sec) {
    if (!isSyntheticAppId(appId) || !isSyntheticAppSecret(sec)) return false;
    if (pinnedCredentials) {
      return appId === pinnedCredentials.appId && sec === pinnedCredentials.appSecret;
    }
    return true;
  }

  function createDeadlineWaiter(set, check, deadline, label) {
    const existing = check();
    if (existing !== undefined) return Promise.resolve(existing);
    if (closed) return Promise.reject(new Error(scrubSerializedString(`FakeLark closed before ${label}`)));
    const timeoutMs = resolveDeadlineMs(deadline);
    return new Promise((resolve, reject) => {
      const entry = {
        check,
        resolve: val => {
          cleanup();
          resolve(val);
        },
        reject: err => {
          cleanup();
          reject(err);
        },
        timer: undefined,
      };
      const cleanup = () => {
        set.delete(entry);
        if (entry.timer !== undefined) {
          clearTimeout(entry.timer);
          activeTimers.delete(entry.timer);
          entry.timer = undefined;
        }
      };
      entry.timer = setTimeout(() => {
        entry.reject(new Error(scrubSerializedString(`Timed out after deadline (${timeoutMs}ms) waiting for ${label}`)));
      }, timeoutMs);
      activeTimers.add(entry.timer);
      set.add(entry);
    });
  }

  function notifyWaiters(set) {
    for (const waiter of [...set]) {
      try {
        const result = waiter.check();
        if (result !== undefined) waiter.resolve(result);
      } catch (err) {
        waiter.reject(err);
      }
    }
  }

  function rejectAllWaiters(err) {
    for (const set of [requestWaiters, wsOpenWaiters, pingWaiters, wsCloseWaiters]) {
      for (const waiter of [...set]) {
        waiter.reject(err);
      }
      set.clear();
    }
    for (const [seqId, waiter] of pendingAcks.entries()) {
      clearTimeout(waiter.timer);
      activeTimers.delete(waiter.timer);
      waiter.reject(err);
      pendingAcks.delete(seqId);
    }
    for (const timer of activeTimers) {
      clearTimeout(timer);
    }
    activeTimers.clear();
  }

  function nextOverride(routeKey, exactKey) {
    for (const k of [exactKey, routeKey]) {
      const q = queuedResponses.get(k);
      if (q && q.length > 0) return { kind: "response", value: q.shift() };
    }
    for (const k of [exactKey, routeKey]) {
      const h = handlers.get(k);
      if (h) return { kind: "handler", value: h };
    }
    return null;
  }

  let port = 0;

  async function handleHttpRequest(req, res) {
    const method = (req.method ?? "GET").toUpperCase();
    const { path: cleanPath, query, params: queryParams } = splitRequestUrl(req.url ?? "/");
    const authRecord = parseBearerAuthorization(req.headers.authorization, issuedTokens);

    if (isProxyOrExternalRequest(req)) {
      const rawBody = await parseBodyChunks(req).catch(() => Buffer.alloc(0));
      const rawText = rawBody.length > 0 ? rawBody.toString("utf8") : "";
      const parsedRejectedBody = rawText ? tryJsonParse(rawText) ?? rawText : {};
      const record = scrubExport({
        seq: ++requestSeq,
        method,
        path: redactText(cleanPath),
        routeKey: null,
        query: redactValue(query),
        registered: false,
        auth: authRecord,
        body: redactValue(parsedRejectedBody),
        responseStatus: 400,
        responseSummary: { code: 400 },
        receivedAt: Date.now(),
      });
      requests.push(record);
      notifyWaiters(requestWaiters);
      res.writeHead(400, { "content-type": "application/json" });
      res.end(JSON.stringify({ code: 400, msg: "outbound_forwarding_disabled" }));
      return;
    }

    const rawBody = await parseBodyChunks(req);
    const contentType = String(req.headers["content-type"] ?? "");
    const route = matchRoute(method, cleanPath);

    let parsedBody = {};
    let multipart = null;
    if (route?.kind === "image_upload" && /multipart\/form-data/i.test(contentType)) {
      multipart = parseMultipart(rawBody, contentType);
      parsedBody = { ...multipart.fields };
    } else if (rawBody.length > 0) {
      const text = rawBody.toString("utf8");
      parsedBody = tryJsonParse(text) ?? text;
    }

    let status = 200;
    let headers = { "content-type": "application/json" };
    let body = { code: 0, msg: "ok", data: {} };

    const exactKey = `${method} ${cleanPath}`;
    if (!route) {
      status = 404;
      body = { code: 404, msg: "unregistered_endpoint" };
    } else if (route.kind === "token") {
      const id = parsedBody?.app_id;
      const sec = parsedBody?.app_secret;
      if (isSyntheticAppSecret(sec)) knownSecrets.add(sec);
      if (!credentialsMatch(id, sec)) {
        status = 400;
        body = { code: 10014, msg: "invalid_synthetic_credentials" };
      } else {
        const override = nextOverride(route.routeKey, exactKey);
        if (override) {
          const custom = override.kind === "handler"
            ? await override.value({ method, path: cleanPath, query, body: parsedBody, params: route.params })
            : override.value;
          status = custom.status ?? 200;
          headers = { ...headers, ...(custom.headers ?? {}) };
          body = custom.body;
        } else {
          const tok = `t-f8-${randomBytes(12).toString("hex")}`;
          const fingerprint = sha256Hex(tok).slice(0, 12);
          issuedTokens.set(tok, { appId: id, fingerprint, issuedAt: Date.now() });
          status = 200;
          body = { code: 0, msg: "ok", tenant_access_token: tok, expire: 7200 };
        }
      }
    } else if (route.kind === "ws_endpoint") {
      const id = parsedBody?.AppID;
      const sec = parsedBody?.AppSecret;
      if (isSyntheticAppSecret(sec)) knownSecrets.add(sec);
      if (!credentialsMatch(id, sec)) {
        status = 403;
        body = { code: 514, msg: "invalid_synthetic_credentials", data: {} };
      } else {
        const override = nextOverride(route.routeKey, exactKey);
        if (override) {
          const custom = override.kind === "handler"
            ? await override.value({ method, path: cleanPath, query, body: parsedBody, params: route.params })
            : override.value;
          status = custom.status ?? 200;
          headers = { ...headers, ...(custom.headers ?? {}) };
          body = custom.body;
        } else {
          const ticket = randomBytes(12).toString("hex");
          issuedTickets.set(ticket, { appId: id, issuedAt: Date.now() });
          // Note: leading f8=1 ensures SDK 1.76.0 querystring.parse(URL) does not swallow service_id into the URL prefix.
          const wsUrl = `ws://127.0.0.1:${port}/ws?f8=1&service_id=${serviceId}&device_id=${encodeURIComponent(deviceId)}&ticket=${ticket}`;
          status = 200;
          body = {
            code: 0,
            msg: "ok",
            data: {
              URL: wsUrl,
              ClientConfig: clientConfig,
            },
          };
        }
      }
    } else if (!authRecord.valid) {
      status = 401;
      body = { code: 99991663, msg: "invalid_access_token" };
    } else {
      const override = nextOverride(route.routeKey, exactKey);
      if (override) {
        const custom = override.kind === "handler"
          ? await override.value({ method, path: cleanPath, query, body: parsedBody, multipart, params: route.params })
          : override.value;
        status = custom.status ?? 200;
        headers = { ...headers, ...(custom.headers ?? {}) };
        body = custom.body;
      } else {
        switch (route.kind) {
          case "bot_info":
            body = {
              code: 0,
              msg: "ok",
              bot: { open_id: botInfo.openId, app_name: botInfo.appName },
            };
            break;
          case "chat_get": {
            const chatId = route.params.chatId;
            const chat = chats.get(chatId);
            body = {
              code: 0,
              msg: "ok",
              data: { chat_id: chatId, name: chat?.name ?? chatId },
            };
            break;
          }
          case "chat_create": {
            const userIdType = queryParams.get("user_id_type");
            const uuid = queryParams.get("uuid");
            const name = parsedBody?.name;
            const userIds = Array.isArray(parsedBody?.user_id_list) ? parsedBody.user_id_list : [];
            if (userIdType !== "open_id" || typeof name !== "string" || !name.trim() || !userIds.length) {
              status = 400;
              body = { code: 232001, msg: "invalid_create_chat_params" };
              break;
            }
            const chatId = `oc_f8_${++chatSeq}`;
            setChat(chatId, {
              name,
              external: false,
              uuid: uuid ?? null,
              members: userIds,
            });
            chats.get(chatId).createdSeq = requestSeq + 1;
            body = { code: 0, msg: "ok", data: { chat_id: chatId, external: false } };
            break;
          }
          case "chat_members": {
            const chatId = route.params.chatId;
            const chat = chats.get(chatId);
            const pageSizeRaw = Number(queryParams.get("page_size") ?? "100");
            const pageSize = Number.isFinite(pageSizeRaw) && pageSizeRaw > 0 ? Math.min(pageSizeRaw, 100) : 100;
            const pageToken = queryParams.get("page_token");
            const offset = pageToken && /^\d+$/.test(pageToken) ? Number(pageToken) : 0;
            const allMembers = chat?.members ?? [];
            const items = allMembers.slice(offset, offset + pageSize);
            const nextOffset = offset + items.length;
            const hasMore = nextOffset < allMembers.length;
            memberLookups.push(scrubExport({ chatId: redactText(chatId), query: redactValue(query) }));
            body = {
              code: 0,
              msg: "ok",
              data: {
                items,
                has_more: hasMore,
                ...(hasMore ? { page_token: String(nextOffset) } : {}),
              },
            };
            break;
          }
          case "message_create": {
            const receiveIdType = queryParams.get("receive_id_type");
            const chatId = parsedBody?.receive_id;
            if (receiveIdType !== "chat_id" || typeof chatId !== "string" || !chatId) {
              status = 400;
              body = { code: 230001, msg: "invalid_receive_id" };
              break;
            }
            const messageId = `om_f8_${++messageSeq}`;
            const parsedContent = typeof parsedBody?.content === "string"
              ? tryJsonParse(parsedBody.content) ?? parsedBody.content
              : parsedBody?.content;
            const cardId = parsedContent?.type === "card" && typeof parsedContent?.data?.card_id === "string"
              ? parsedContent.data.card_id
              : null;
            const scrubbedMsgCard = parsedContent && typeof parsedContent === "object"
              ? scrubExport(redactValue(parsedContent))
              : null;
            const msgRecord = scrubExport({
              messageId,
              chatId: redactText(chatId),
              msgType: redactText(parsedBody?.msg_type ?? ""),
              card: scrubbedMsgCard,
              cardId: cardId ? redactText(cardId) : null,
              uuid: parsedBody?.uuid != null ? redactText(parsedBody.uuid) : null,
              seq: requestSeq + 1,
              patches: [],
            });
            messages.push(msgRecord);
            messageById.set(messageId, msgRecord);
            if (cardId && cards.has(cardId)) {
              const cardRec = cards.get(cardId);
              if (!cardRec.messageIds.includes(messageId)) cardRec.messageIds.push(messageId);
              if (!cardRec.chatIds.includes(msgRecord.chatId)) cardRec.chatIds.push(msgRecord.chatId);
            }
            body = { code: 0, msg: "ok", data: { message_id: messageId } };
            break;
          }
          case "message_patch": {
            const messageId = route.params.messageId;
            const parsedContent = typeof parsedBody?.content === "string"
              ? tryJsonParse(parsedBody.content) ?? parsedBody.content
              : parsedBody?.content;
            const existingMsg = messageById.get(messageId) ?? null;
            const scrubbedPatchCard = parsedContent && typeof parsedContent === "object"
              ? scrubExport(redactValue(parsedContent))
              : null;
            const patchRecord = scrubExport({
              messageId: redactText(messageId),
              chatId: existingMsg?.chatId ?? null,
              card: scrubbedPatchCard,
              seq: requestSeq + 1,
            });
            patches.push(patchRecord);
            existingMsg?.patches.push(patchRecord);
            body = { code: 0, msg: "ok", data: {} };
            break;
          }
          case "image_upload": {
            const imagePart = multipart?.files?.image;
            const imageType = multipart?.fields?.image_type ?? "";
            if (!imagePart || imagePart.bytes.length === 0) {
              status = 400;
              body = { code: 230001, msg: "missing_image" };
              break;
            }
            const imageKey = `img_f8_${++imageSeq}`;
            uploads.push({
              imageKey,
              imageType: redactText(imageType),
              filename: redactText(imagePart.filename),
              bytes: imagePart.bytes,
              byteLength: imagePart.bytes.length,
              sha256: sha256Hex(imagePart.bytes).slice(0, 16),
              seq: requestSeq + 1,
            });
            body = { code: 0, msg: "ok", data: { image_key: imageKey } };
            break;
          }
          case "cardkit_create": {
            const cardId = `card_f8_${++cardSeq}`;
            const cardData = typeof parsedBody?.data === "string" ? tryJsonParse(parsedBody.data) : parsedBody?.data;
            const scrubbedCardData = cardData != null ? scrubExport(redactValue(cardData)) : null;
            const scrubbedBody = scrubExport(redactValue(parsedBody));
            const cardRec = {
              cardId,
              initialCard: scrubbedCardData,
              messageIds: [],
              chatIds: [],
              ops: [],
            };
            const opRec = scrubExport({
              op: "create",
              cardId,
              elementId: null,
              sequence: null,
              card: scrubbedCardData,
              body: scrubbedBody,
              seq: requestSeq + 1,
            });
            cardRec.ops.push(opRec);
            cards.set(cardId, cardRec);
            cardkitOps.push(opRec);
            body = { code: 0, msg: "ok", data: { card_id: cardId } };
            break;
          }
          case "cardkit_update": {
            const cardId = route.params.cardId;
            const updatedCard = typeof parsedBody?.card?.data === "string"
              ? tryJsonParse(parsedBody.card.data)
              : parsedBody?.card?.data;
            const opRec = scrubExport({
              op: "update",
              cardId: redactText(cardId),
              elementId: null,
              sequence: parsedBody?.sequence ?? null,
              card: updatedCard != null ? scrubExport(redactValue(updatedCard)) : null,
              body: scrubExport(redactValue(parsedBody)),
              seq: requestSeq + 1,
            });
            cardkitOps.push(opRec);
            if (cards.has(cardId)) cards.get(cardId).ops.push(opRec);
            body = { code: 0, msg: "ok", data: {} };
            break;
          }
          case "cardkit_settings": {
            const cardId = route.params.cardId;
            const parsedSettings = typeof parsedBody?.settings === "string"
              ? tryJsonParse(parsedBody.settings)
              : parsedBody?.settings;
            const streamingMode = typeof parsedSettings?.config?.streaming_mode === "boolean"
              ? parsedSettings.config.streaming_mode
              : null;
            const opRec = scrubExport({
              op: "settings",
              cardId: redactText(cardId),
              elementId: null,
              sequence: parsedBody?.sequence ?? null,
              settings: parsedSettings != null ? scrubExport(redactValue(parsedSettings)) : null,
              streamingMode,
              body: scrubExport(redactValue(parsedBody)),
              seq: requestSeq + 1,
            });
            cardkitOps.push(opRec);
            if (cards.has(cardId)) cards.get(cardId).ops.push(opRec);
            body = { code: 0, msg: "ok", data: {} };
            break;
          }
          case "cardkit_content": {
            const { cardId, elementId } = route.params;
            const opRec = scrubExport({
              op: "content",
              cardId: redactText(cardId),
              elementId: redactText(elementId),
              sequence: parsedBody?.sequence ?? null,
              content: parsedBody?.content != null ? scrubExport(redactValue(parsedBody.content)) : null,
              body: scrubExport(redactValue(parsedBody)),
              seq: requestSeq + 1,
            });
            cardkitOps.push(opRec);
            if (cards.has(cardId)) cards.get(cardId).ops.push(opRec);
            body = { code: 0, msg: "ok", data: {} };
            break;
          }
        }
      }
    }

    const reqRecord = scrubExport({
      seq: ++requestSeq,
      method,
      path: redactText(cleanPath),
      routeKey: route?.routeKey ?? null,
      query: redactValue(query),
      registered: Boolean(route),
      auth: authRecord,
      body: redactValue(parsedBody),
      responseStatus: status,
      responseSummary: redactValue(summarizeResponseForRecord(status, body, issuedTokens)),
      receivedAt: Date.now(),
    });
    requests.push(reqRecord);
    notifyWaiters(requestWaiters);

    const payloadText = typeof body === "string" ? body : JSON.stringify(body);
    res.writeHead(status, headers);
    res.end(payloadText);
  }

  const httpServer = createServer((req, res) => {
    void handleHttpRequest(req, res).catch(() => {
      if (!res.headersSent) {
        res.writeHead(500, { "content-type": "application/json" });
        res.end(JSON.stringify({ code: 500, msg: "internal_error" }));
      }
    });
  });

  httpServer.on("connection", socket => {
    activeSockets.add(socket);
    socket.on("close", () => {
      activeSockets.delete(socket);
    });
  });

  const wss = new WebSocketServer({ noServer: true });

  httpServer.on("upgrade", (req, socket, head) => {
    const { path: cleanPath, params: queryParams } = splitRequestUrl(req.url ?? "/");
    const ticket = queryParams.get("ticket") ?? "";
    if (isProxyOrExternalRequest(req) || cleanPath !== "/ws" || !issuedTickets.has(ticket)) {
      socket.write("HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n");
      socket.destroy();
      return;
    }
    wss.handleUpgrade(req, socket, head, ws => {
      wss.emit("connection", ws, req);
    });
  });

  wss.on("connection", ws => {
    const connId = ++wsConnSeq;
    const connEntry = { id: connId, ws, openedAt: Date.now() };
    activeWsClients.add(connEntry);
    wsOpens.push({ id: connId, openedAt: connEntry.openedAt });
    notifyWaiters(wsOpenWaiters);

    ws.on("message", data => {
      let frame;
      try {
        frame = decodeFrame(Buffer.isBuffer(data) ? data : Buffer.from(data));
      } catch {
        return;
      }
      const headerMap = headersToMap(frame.headers);
      if (frame.method === FRAME_METHOD.CONTROL && headerMap.type === MESSAGE_TYPE.PING) {
        const pingRec = {
          connectionId: connId,
          seqId: frame.SeqID,
          logId: frame.LogID,
          service: frame.service,
          type: MESSAGE_TYPE.PING,
          receivedAt: Date.now(),
        };
        pings.push(pingRec);
        const pongFrame = buildPongFrame(frame, clientConfig);
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(encodeFrame(pongFrame));
          pongs.push({
            connectionId: connId,
            seqId: pongFrame.SeqID,
            service: pongFrame.service,
            type: MESSAGE_TYPE.PONG,
            clientConfig,
            sentAt: Date.now(),
          });
        }
        notifyWaiters(pingWaiters);
        return;
      }

      if (frame.method === FRAME_METHOD.DATA) {
        let decoded;
        try {
          decoded = decodeAckFrame(frame);
        } catch {
          return;
        }
        const pending = pendingAcks.get(decoded.seqId);
        const matched = Boolean(
          pending &&
          pending.connectionId === connId &&
          typeof decoded.messageId === "string" &&
          decoded.messageId.length > 0 &&
          decoded.messageId === pending.messageId,
        );
        const ackRec = scrubExport({
          connectionId: connId,
          seqId: decoded.seqId,
          messageId: decoded.messageId,
          matched,
          eventId: matched ? pending.eventId : null,
          eventType: matched ? pending.eventType : null,
          chatId: matched ? pending.chatId : null,
          targetMessageId: matched ? pending.targetMessageId : null,
          traceId: decoded.traceId,
          bizRt: decoded.bizRt,
          code: decoded.code,
          ok: decoded.code === 200,
          dataBase64: decoded.dataBase64,
          data: redactValue(decoded.data),
          ack: redactValue(decoded.ack),
          receivedAt: Date.now(),
        });
        acks.push(ackRec);
        if (matched) {
          clearTimeout(pending.timer);
          activeTimers.delete(pending.timer);
          pendingAcks.delete(decoded.seqId);
          pending.resolve(scrubExport(ackRec));
        }
      }
    });

    ws.on("close", (code, reason) => {
      activeWsClients.delete(connEntry);
      const closeRec = scrubExport({
        id: connId,
        code,
        reason: redactText(Buffer.isBuffer(reason) ? reason.toString("utf8") : String(reason ?? "")),
        closedAt: Date.now(),
      });
      wsCloses.push(closeRec);
      for (const [seqId, waiter] of pendingAcks.entries()) {
        if (waiter.connectionId === connId) {
          clearTimeout(waiter.timer);
          activeTimers.delete(waiter.timer);
          pendingAcks.delete(seqId);
          waiter.reject(new Error(scrubSerializedString(`WebSocket connection ${connId} closed before ACK for seqId=${seqId}`)));
        }
      }
      notifyWaiters(wsCloseWaiters);
    });
  });

  async function closeHttpServer() {
    for (const socket of activeSockets) socket.destroy();
    activeSockets.clear();
    httpServer.closeAllConnections?.();
    await new Promise(resolve => httpServer.close(() => resolve()));
  }

  const maxAttempts = requestedPort === 0 ? MAX_EPHEMERAL_PORT_ATTEMPTS : 1;
  let addr;
  for (let attempt = 1; attempt <= maxAttempts; attempt++) {
    await new Promise((resolve, reject) => {
      httpServer.once("error", reject);
      httpServer.listen(requestedPort, "127.0.0.1", () => {
        httpServer.removeListener("error", reject);
        resolve();
      });
    });

    addr = httpServer.address();
    if (!addr || typeof addr !== "object" || addr.address !== "127.0.0.1") {
      await closeHttpServer();
      throw new Error(`FakeLark refused non-loopback bind address: ${typeof addr === "object" && addr ? addr.address : String(addr)}`);
    }
    if (!FETCH_BLOCKED_PORTS.has(addr.port)) break;

    await closeHttpServer();
    if (attempt === maxAttempts) {
      throw new Error(`FakeLark could not bind a port allowed by fetch after ${maxAttempts} attempt(s)`);
    }
  }

  const boundAddress = addr.address;
  port = addr.port;
  const origin = `http://127.0.0.1:${port}`;
  const wsUrlBase = `ws://127.0.0.1:${port}/ws`;

  function extractEventMeta(event) {
    const header = event?.header ?? {};
    const body = event?.event ?? event ?? {};
    const eventId = typeof header.event_id === "string" ? header.event_id : null;
    const eventType = typeof header.event_type === "string" ? header.event_type : null;
    const chatId = body?.message?.chat_id ?? body?.chat_id ?? body?.context?.open_chat_id ?? null;
    const targetMessageId = body?.message?.message_id ?? body?.context?.open_message_id ?? null;
    return { eventId, eventType, chatId, targetMessageId };
  }

  async function emit(event, opts = {}) {
    if (closed) throw new Error("FakeLark server is closed");
    const openClients = [...activeWsClients].filter(c => c.ws.readyState === WebSocket.OPEN);
    if (!openClients.length) {
      throw new Error("No open WebSocket connection to emit event");
    }
    const target = opts.connectionIndex !== undefined
      ? openClients[opts.connectionIndex]
      : openClients[openClients.length - 1];
    if (!target) {
      throw new Error(`WebSocket connection index ${opts.connectionIndex} not found`);
    }

    const seqId = ++wsSeq;
    const messageId = opts.messageId ?? `f8_ws_msg_${seqId}`;
    const traceId = opts.traceId ?? `f8_trace_${seqId}`;
    const meta = extractEventMeta(event);
    const frame = buildEventFrame({
      seqId,
      logId: seqId,
      serviceId,
      messageId,
      traceId,
      payloadObj: event,
      type: opts.type ?? MESSAGE_TYPE.EVENT,
    });

    const eventRec = scrubExport({
      seqId,
      messageId,
      traceId,
      ...meta,
      sentAt: Date.now(),
    });
    emittedEvents.push(eventRec);
    if (meta.eventType === "card.action.trigger") {
      cardActions.push(scrubExport({
        seqId,
        eventId: meta.eventId,
        chatId: meta.chatId,
        targetMessageId: meta.targetMessageId,
        operatorOpenId: event?.event?.operator?.open_id ?? null,
        value: redactValue(event?.event?.action?.value ?? null),
        sentAt: eventRec.sentAt,
      }));
    }

    const timeoutMs = resolveDeadlineMs(opts.timeoutMs ?? 5000);
    const ackPromise = new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        activeTimers.delete(timer);
        pendingAcks.delete(seqId);
        reject(new Error(scrubSerializedString(`Timed out after ${timeoutMs}ms waiting for ACK seqId=${seqId} eventId=${meta.eventId ?? ""}`)));
      }, timeoutMs);
      activeTimers.add(timer);
      pendingAcks.set(seqId, {
        connectionId: target.id,
        messageId,
        eventId: meta.eventId,
        eventType: meta.eventType,
        chatId: meta.chatId,
        targetMessageId: meta.targetMessageId,
        timer,
        resolve,
        reject,
      });
    });

    await new Promise((resolve, reject) => {
      target.ws.send(encodeFrame(frame), err => {
        if (err) reject(err);
        else resolve();
      });
    });

    return ackPromise;
  }

  function waitForRequest(predicate, deadline = 5000) {
    return createDeadlineWaiter(
      requestWaiters,
      () => {
        for (const r of requests) {
          const safe = scrubExport(r);
          if (predicate(safe)) return safe;
        }
        return undefined;
      },
      deadline,
      "matching HTTP request",
    );
  }

  function waitForWsOpen(deadline = 5000, minCount = 1) {
    return createDeadlineWaiter(
      wsOpenWaiters,
      () => (wsOpens.length >= minCount ? scrubExport(wsOpens[minCount - 1]) : undefined),
      deadline,
      `WS open (count=${minCount})`,
    );
  }

  function waitForPing(count = 1, deadline = 5000) {
    return createDeadlineWaiter(
      pingWaiters,
      () => (pings.length >= count ? scrubExport(pings.slice(0, count)) : undefined),
      deadline,
      `WS ping (count=${count})`,
    );
  }

  function waitForWsClose(deadline = 5000, minCount = 1) {
    return createDeadlineWaiter(
      wsCloseWaiters,
      () => (wsCloses.length >= minCount ? scrubExport(wsCloses[minCount - 1]) : undefined),
      deadline,
      `WS close (count=${minCount})`,
    );
  }

  function setHandler(routeKey, handler) {
    if (handler) handlers.set(routeKey, handler);
    else handlers.delete(routeKey);
  }

  function queueResponse(routeKey, response) {
    const q = queuedResponses.get(routeKey) ?? [];
    q.push(response);
    queuedResponses.set(routeKey, q);
  }

  function getByChatId(chatId) {
    const chatMessages = messages.filter(m => m.chatId === chatId);
    const cardIds = new Set(chatMessages.map(m => m.cardId).filter(Boolean));
    return scrubExport({
      chat: chats.get(chatId) ?? null,
      messages: chatMessages,
      patches: patches.filter(p => p.chatId === chatId),
      cardkitOps: cardkitOps.filter(op => cardIds.has(op.cardId)),
      memberLookups: memberLookups.filter(l => l.chatId === chatId),
      events: emittedEvents.filter(e => e.chatId === chatId),
      acks: acks.filter(a => a.chatId === chatId),
    });
  }

  function getByMessageId(messageId) {
    const msg = messageById.get(messageId) ?? null;
    return scrubExport({
      message: msg,
      patches: patches.filter(p => p.messageId === messageId),
      chatId: msg?.chatId ?? null,
      cardId: msg?.cardId ?? null,
      cardActions: cardActions.filter(a => a.targetMessageId === messageId),
      events: emittedEvents.filter(e => e.targetMessageId === messageId),
      acks: acks.filter(a => a.targetMessageId === messageId),
    });
  }

  function getByCardId(cardId) {
    const card = cards.get(cardId) ?? null;
    return scrubExport({
      card,
      messageIds: card ? [...card.messageIds] : [],
      chatIds: card ? [...card.chatIds] : [],
      ops: cardkitOps.filter(op => op.cardId === cardId),
    });
  }

  function activeResourceCounts() {
    return {
      sockets: activeSockets.size,
      wsClients: activeWsClients.size,
      waiters: activeTimers.size,
    };
  }

  function snapshot() {
    return scrubExport({
      origin,
      boundAddress,
      port,
      wsUrlBase,
      requests: [...requests],
      ws: {
        openCount: wsOpens.length,
        closeCount: wsCloses.length,
        activeConnections: activeWsClients.size,
        opens: [...wsOpens],
        closes: [...wsCloses],
      },
      pings: [...pings],
      pongs: [...pongs],
      events: [...emittedEvents],
      acks: [...acks],
      cardActions: [...cardActions],
      chats: Array.from(chats.values()),
      messages: [...messages],
      patches: [...patches],
      cards: Array.from(cards.values()),
      cardkitOps: [...cardkitOps],
      memberLookups: [...memberLookups],
      uploads: uploads.map(({ bytes: _bytes, ...meta }) => meta),
      activeResources: activeResourceCounts(),
    });
  }

  async function close() {
    if (closed) return;
    closed = true;
    rejectAllWaiters(new Error(scrubSerializedString("FakeLark server closed")));
    for (const conn of [...activeWsClients]) {
      try {
        conn.ws.terminate();
      } catch {
        // Best-effort termination during shutdown.
      }
    }
    activeWsClients.clear();
    await new Promise(resolve => wss.close(() => resolve()));
    await closeHttpServer();
  }

  return {
    origin,
    boundAddress,
    port,
    wsUrlBase,
    emit,
    waitForRequest,
    waitForWsOpen,
    waitForPing,
    waitForWsClose,
    setHandler,
    queueResponse,
    setChat,
    getRequests: () => scrubExport(requests),
    getUploads: () => uploads.map(({ bytes, ...meta }) => ({ ...scrubExport(meta), bytes: new Uint8Array(bytes) })),
    getByChatId,
    getByMessageId,
    getByCardId,
    activeResourceCounts,
    snapshot,
    close,
  };
}
