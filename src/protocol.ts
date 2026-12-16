/**
 * The Node.js half of the wire contract in docs/architecture.md. Keep in step
 * with internal/bridge/server.go.
 */
export const PROTOCOL_VERSION = 2;
/** Set on the request a Go handler sees, from `GoRoutesOptions.identity`. */
export const IDENTITY_HEADER = 'x-nest-identity';

export interface StartConfig {
  protocol: number;
  maxRequestBytes: number;
  maxResponseBytes: number;
  shutdownGraceMs: number;
}

export interface ReadyMessage {
  protocol: number;
  handlers: string[];
}

export interface RequestMeta {
  id: string;
  method: string;
  url: string;
  params: Record<string, string>;
  headers: Record<string, string[]>;
  identity: unknown;
}

export interface ResponseMeta {
  status: number;
  /** Whether the handler called WriteHeader, rather than defaulting to 200. */
  explicit: boolean;
  headers: Record<string, string[]>;
}

/** A code from server.go, sent instead of a response. */
export interface ResponseFailure {
  error: string;
}

// A frame is a header of three little-endian uint32 (call number, length of the
// metadata, length of the body), then the metadata as JSON, then the body.
const HEADER_BYTES = 12;
const MAX_META_BYTES = 1024 * 1024;
/** Go splits a longer body over several frames. */
const MAX_CHUNK_BYTES = 64 * 1024;

/** Returns JSON for `encodeCall`. Throws if `meta` cannot be sent. */
export function encodeMeta(meta: RequestMeta): string {
  const json = JSON.stringify(meta);
  if (Buffer.byteLength(json) > MAX_META_BYTES - 100) {
    throw new Error('The URL, headers and identity of a Go call are too large.');
  }
  return json;
}

/** Encodes a call up to its body. The time left is only known when it is sent. */
export const encodeCall = (call: number, meta: string, timeoutMs: number, bodyLength: number) =>
  encodeFrame(call, `${meta.slice(0, -1)},"timeoutMs":${timeoutMs}}`, bodyLength);

export const encodeCancel = (call: number) => encodeFrame(call, '', 0);

/** A call that no handler can have, which Go answers with an error. */
export const encodeProbe = (call: number) => encodeFrame(call, '{"method":"PROBE","url":"/"}', 0);

function encodeFrame(call: number, meta: string, bodyLength: number): Buffer {
  const metaLength = Buffer.byteLength(meta);
  const frame = Buffer.allocUnsafe(HEADER_BYTES + metaLength);
  frame.writeUInt32LE(call, 0);
  frame.writeUInt32LE(metaLength, 4);
  frame.writeUInt32LE(bodyLength, 8);
  frame.write(meta, HEADER_BYTES);
  return frame;
}

/** Cuts the byte stream from Go into frames. */
export class FrameReader {
  private chunks: Buffer[] = [];
  private size = 0;
  private needed = HEADER_BYTES;

  /** @param onFrame gets an empty `meta` if more of the body follows */
  constructor(private readonly onFrame: (call: number, meta: Buffer, body: Buffer) => void) {}

  /** Throws if the bytes cannot be frames. Nothing after that can be trusted. */
  push(chunk: Buffer): void {
    this.chunks.push(chunk);
    this.size += chunk.length;
    // Join the chunks once per frame, not once per chunk.
    if (this.size < this.needed) return;
    const data = this.chunks.length === 1 ? chunk : Buffer.concat(this.chunks, this.size);
    let at = 0;
    this.needed = HEADER_BYTES;
    while (data.length - at >= HEADER_BYTES) {
      const metaLength = data.readUInt32LE(at + 4);
      const bodyLength = data.readUInt32LE(at + 8);
      if (metaLength > MAX_META_BYTES || bodyLength > MAX_CHUNK_BYTES) {
        throw new Error('Go process sent an invalid frame.');
      }
      const meta = at + HEADER_BYTES;
      const body = meta + metaLength;
      const end = body + bodyLength;
      if (data.length < end) {
        this.needed = end - at;
        break;
      }
      this.onFrame(data.readUInt32LE(at), data.subarray(meta, body), data.subarray(body, end));
      at = end;
    }
    const rest = data.subarray(at);
    this.chunks = rest.length > 0 ? [rest] : [];
    this.size = rest.length;
  }
}

/** Returns undefined for anything that is not well-formed. */
export function decodeResponseMeta(json: Buffer): ResponseMeta | ResponseFailure | undefined {
  try {
    const meta = JSON.parse(json.toString('utf8')) as ResponseMeta | ResponseFailure;
    if ('error' in meta) return typeof meta.error === 'string' ? meta : undefined;
    const valid =
      Number.isInteger(meta.status) &&
      meta.status >= 200 &&
      meta.status <= 999 &&
      typeof meta.explicit === 'boolean' &&
      typeof meta.headers === 'object' &&
      meta.headers !== null &&
      Object.values(meta.headers).every(
        (v) => Array.isArray(v) && v.every((s) => typeof s === 'string'),
      );
    return valid ? meta : undefined;
  } catch {
    return undefined;
  }
}

/** Returns undefined for anything that is not a well-formed ReadyMessage. */
export function parseReady(line: string): ReadyMessage | undefined {
  try {
    const msg = JSON.parse(line) as ReadyMessage;
    const valid =
      Number.isInteger(msg.protocol) &&
      Array.isArray(msg.handlers) &&
      msg.handlers.every((h) => typeof h === 'string');
    return valid ? msg : undefined;
  } catch {
    return undefined;
  }
}
