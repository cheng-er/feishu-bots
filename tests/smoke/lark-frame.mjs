import protobuf from "protobufjs/minimal.js";

const { Reader, Writer } = protobuf;

export const FRAME_METHOD = Object.freeze({
  CONTROL: 0,
  DATA: 1,
});

export const HEADER_KEY = Object.freeze({
  TYPE: "type",
  MESSAGE_ID: "message_id",
  SUM: "sum",
  SEQ: "seq",
  TRACE_ID: "trace_id",
  BIZ_RT: "biz_rt",
});

export const MESSAGE_TYPE = Object.freeze({
  EVENT: "event",
  CARD: "card",
  PING: "ping",
  PONG: "pong",
});

export const DEFAULT_CLIENT_CONFIG = Object.freeze({
  PingInterval: 5,
  ReconnectCount: 2,
  ReconnectInterval: 1,
  ReconnectNonce: 0,
});

function toUint64Number(value) {
  if (typeof value === "number") return value;
  if (value && typeof value === "object" && "low" in value && "high" in value) {
    return (value.high >>> 0) * 4294967296 + (value.low >>> 0);
  }
  return Number(value);
}

function encodeHeader(header, writer) {
  writer.uint32(10).string(String(header.key ?? ""));
  writer.uint32(18).string(String(header.value ?? ""));
  return writer;
}

function decodeHeader(reader, length) {
  const end = length === undefined ? reader.len : reader.pos + length;
  let key;
  let value;
  while (reader.pos < end) {
    const tag = reader.uint32();
    switch (tag >>> 3) {
      case 1:
        key = reader.string();
        break;
      case 2:
        value = reader.string();
        break;
      default:
        reader.skipType(tag & 7);
        break;
    }
  }
  if (key === undefined) throw new Error("pbbp2.Header missing required 'key'");
  if (value === undefined) throw new Error("pbbp2.Header missing required 'value'");
  return { key, value };
}

export function encodeFrame(frame) {
  const writer = Writer.create();
  writer.uint32(8).uint64(frame.SeqID ?? 0);
  writer.uint32(16).uint64(frame.LogID ?? 0);
  writer.uint32(24).int32(frame.service ?? 0);
  writer.uint32(32).int32(frame.method ?? 0);
  if (Array.isArray(frame.headers)) {
    for (const header of frame.headers) {
      encodeHeader(header, writer.uint32(42).fork()).ldelim();
    }
  }
  if (frame.payloadEncoding != null) {
    writer.uint32(50).string(String(frame.payloadEncoding));
  }
  if (frame.payloadType != null) {
    writer.uint32(58).string(String(frame.payloadType));
  }
  if (frame.payload != null) {
    const bytes = frame.payload instanceof Uint8Array
      ? frame.payload
      : Buffer.from(String(frame.payload), "utf8");
    writer.uint32(66).bytes(bytes);
  }
  if (frame.LogIDNew != null) {
    writer.uint32(74).string(String(frame.LogIDNew));
  }
  return writer.finish();
}

export function decodeFrame(bytes) {
  const reader = Reader.create(bytes instanceof Uint8Array ? bytes : Buffer.from(bytes));
  let hasSeqID = false;
  let hasLogID = false;
  let hasService = false;
  let hasMethod = false;
  const frame = {
    SeqID: 0,
    LogID: 0,
    service: 0,
    method: 0,
    headers: [],
    payloadEncoding: "",
    payloadType: "",
    payload: new Uint8Array(0),
    LogIDNew: "",
  };
  while (reader.pos < reader.len) {
    const tag = reader.uint32();
    switch (tag >>> 3) {
      case 1:
        frame.SeqID = toUint64Number(reader.uint64());
        hasSeqID = true;
        break;
      case 2:
        frame.LogID = toUint64Number(reader.uint64());
        hasLogID = true;
        break;
      case 3:
        frame.service = reader.int32();
        hasService = true;
        break;
      case 4:
        frame.method = reader.int32();
        hasMethod = true;
        break;
      case 5:
        frame.headers.push(decodeHeader(reader, reader.uint32()));
        break;
      case 6:
        frame.payloadEncoding = reader.string();
        break;
      case 7:
        frame.payloadType = reader.string();
        break;
      case 8:
        frame.payload = reader.bytes();
        break;
      case 9:
        frame.LogIDNew = reader.string();
        break;
      default:
        reader.skipType(tag & 7);
        break;
    }
  }
  if (!hasSeqID) throw new Error("pbbp2.Frame missing required 'SeqID'");
  if (!hasLogID) throw new Error("pbbp2.Frame missing required 'LogID'");
  if (!hasService) throw new Error("pbbp2.Frame missing required 'service'");
  if (!hasMethod) throw new Error("pbbp2.Frame missing required 'method'");
  return frame;
}

export function headersToMap(headers = []) {
  const map = {};
  for (const item of headers) {
    if (item && typeof item.key === "string") {
      map[item.key] = String(item.value ?? "");
    }
  }
  return map;
}

export function buildPongFrame(pingFrame, clientConfig = DEFAULT_CLIENT_CONFIG) {
  return {
    SeqID: toUint64Number(pingFrame?.SeqID ?? 0),
    LogID: toUint64Number(pingFrame?.LogID ?? 0),
    service: Number(pingFrame?.service ?? 0),
    method: FRAME_METHOD.CONTROL,
    headers: [{ key: HEADER_KEY.TYPE, value: MESSAGE_TYPE.PONG }],
    payloadEncoding: "utf-8",
    payloadType: "json",
    payload: Buffer.from(JSON.stringify(clientConfig), "utf8"),
  };
}

export function buildEventFrame({
  seqId,
  logId = seqId,
  serviceId = 1,
  messageId,
  traceId,
  payloadObj,
  sum = 1,
  seq = 0,
  type = MESSAGE_TYPE.EVENT,
}) {
  const msgId = String(messageId ?? `f8_ws_msg_${seqId}`);
  const trace = String(traceId ?? `f8_trace_${seqId}`);
  return {
    SeqID: Number(seqId),
    LogID: Number(logId),
    service: Number(serviceId),
    method: FRAME_METHOD.DATA,
    headers: [
      { key: HEADER_KEY.TYPE, value: String(type) },
      { key: HEADER_KEY.MESSAGE_ID, value: msgId },
      { key: HEADER_KEY.SUM, value: String(sum) },
      { key: HEADER_KEY.SEQ, value: String(seq) },
      { key: HEADER_KEY.TRACE_ID, value: trace },
    ],
    payloadEncoding: "utf-8",
    payloadType: "json",
    payload: Buffer.from(JSON.stringify(payloadObj), "utf8"),
  };
}

export function decodeAckFrame(frameOrBytes) {
  const frame =
    frameOrBytes instanceof Uint8Array
      ? decodeFrame(frameOrBytes)
      : frameOrBytes;
  const headers = headersToMap(frame.headers);
  const rawPayloadText =
    frame.payload && frame.payload.length
      ? Buffer.from(frame.payload).toString("utf8")
      : "";
  let ack = null;
  if (rawPayloadText) {
    ack = JSON.parse(rawPayloadText);
  }
  const dataBase64 = typeof ack?.data === "string" ? ack.data : null;
  let data = null;
  if (dataBase64 !== null) {
    const decodedJson = Buffer.from(dataBase64, "base64").toString("utf8");
    data = JSON.parse(decodedJson);
  }
  return {
    seqId: toUint64Number(frame.SeqID),
    logId: toUint64Number(frame.LogID),
    service: frame.service,
    method: frame.method,
    headers,
    messageId: headers[HEADER_KEY.MESSAGE_ID] ?? null,
    traceId: headers[HEADER_KEY.TRACE_ID] ?? null,
    bizRt: headers[HEADER_KEY.BIZ_RT] ?? null,
    rawPayloadText,
    ack,
    code: typeof ack?.code === "number" ? ack.code : null,
    dataBase64,
    data,
  };
}
