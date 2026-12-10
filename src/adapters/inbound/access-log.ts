/**
 * Access log shared by both inbound transports (ZHC-767, ZHC-1570): exactly
 * one JSON line per request on stdout — time, method, path without query,
 * status, duration in ms, x-request-id, client ip, user agent and, for
 * JSON-RPC, the method, the tool called and the client name from `initialize`.
 * Bodies, headers other than user agent and query strings never reach the
 * line: they carry API keys and wallet addresses.
 *
 * OPENSMM_ACCESS_LOG=0 turns the log off; x-request-id is still returned, so an
 * operator can quote it from a failed response even with logging disabled.
 *
 * OPENSMM_ACCESS_LOG_FILE appends the same lines to a file on a persistent
 * volume (stdout stays). The file is capped at OPENSMM_ACCESS_LOG_MAX_BYTES
 * (default 50 MiB): when the next line would cross the cap it rotates once to
 * `<path>.1` and a new file starts. A write error never fails a request.
 */

import { appendFileSync, renameSync, statSync, unlinkSync } from "node:fs";
import { randomUUID } from "node:crypto";
import type { IncomingMessage, ServerResponse } from "node:http";
import { clientIp, trustProxyFromEnv } from "./rate-limit.ts";

const REQUEST_ID_HEADER = "x-request-id";
/** An echo of a client id is accepted only in this shape (header-safe, bounded). */
const CLIENT_REQUEST_ID = /^[\w.:-]{1,128}$/;

export const ACCESS_LOG_FILE_ENV = "OPENSMM_ACCESS_LOG_FILE";
export const ACCESS_LOG_MAX_BYTES_ENV = "OPENSMM_ACCESS_LOG_MAX_BYTES";
export const DEFAULT_ACCESS_LOG_MAX_BYTES = 52_428_800;
/** Every client-supplied string (user agent, client name, tool) is cut here. */
export const ACCESS_LOG_STRING_MAX = 200;

export interface AccessLogEntry {
  requestId: string;
  enabled: boolean;
  startedAt: bigint;
  method: string;
  path: string;
  /** Socket peer, or the first x-forwarded-for hop behind our proxy. */
  ip: string;
  userAgent: string;
  /** JSON-RPC method of the body; an array for a batch. Absent for REST. */
  rpcMethod?: string | string[];
  /** MCP tool the body calls; an array for a batch. Absent unless tools/call. */
  tool?: string | string[];
  /** clientInfo.name sent with `initialize`; absent otherwise. */
  clientName?: string;
}

/** Path as received, minus the query string; never falls back to the raw URL. */
function requestPath(req: IncomingMessage): string {
  try {
    return new URL(req.url ?? "/", "http://localhost").pathname;
  } catch {
    return (req.url ?? "/").split("?")[0] ?? "/";
  }
}

function capped(value: string): string {
  return value.slice(0, ACCESS_LOG_STRING_MAX);
}

/** First value of a request header, as a string (arrays take the first element). */
function header(req: IncomingMessage, name: string): string {
  const raw = req.headers[name];
  const first = Array.isArray(raw) ? raw[0] : raw;
  return first ?? "";
}

/**
 * Start the access log for one request: echo the caller's x-request-id or
 * assign one, put it on the response, and arm the single line for `finish`.
 */
export function beginAccessLog(req: IncomingMessage, res: ServerResponse): AccessLogEntry {
  const incoming = header(req, REQUEST_ID_HEADER);
  const requestId = incoming && CLIENT_REQUEST_ID.test(incoming) ? incoming : randomUUID();
  res.setHeader(REQUEST_ID_HEADER, requestId);

  const entry: AccessLogEntry = {
    requestId,
    enabled: process.env.OPENSMM_ACCESS_LOG !== "0",
    startedAt: process.hrtime.bigint(),
    method: req.method ?? "GET",
    path: requestPath(req),
    ip: clientIp(req, trustProxyFromEnv()),
    userAgent: capped(header(req, "user-agent")),
  };
  res.once("finish", () => writeAccessLog(entry, res));
  return entry;
}

/**
 * Attach the JSON-RPC identity found in an already parsed body. Only the
 * method names, the tool names and the client name leave the body — never its
 * arguments or headers. A batch (array body) reports its methods and tools as
 * arrays, so every call in it stays countable.
 */
export function recordRpc(entry: AccessLogEntry, body: unknown): void {
  const batch = Array.isArray(body);
  const messages = batch ? body : [body];
  const methods: string[] = [];
  const tools: string[] = [];
  for (const message of messages) {
    if (!message || typeof message !== "object") continue;
    const request = message as Record<string, unknown>;
    const method = typeof request.method === "string" ? request.method : undefined;
    if (!method) continue;
    methods.push(capped(method));
    const params =
      request.params && typeof request.params === "object"
        ? (request.params as Record<string, unknown>)
        : {};
    if (method === "tools/call" && typeof params.name === "string" && params.name) {
      tools.push(capped(params.name));
    }
    if (method === "initialize") {
      const info =
        params.clientInfo && typeof params.clientInfo === "object"
          ? (params.clientInfo as Record<string, unknown>)
          : {};
      if (typeof info.name === "string" && info.name) entry.clientName = capped(info.name);
    }
  }
  if (batch) {
    if (methods.length > 0) entry.rpcMethod = methods;
    if (tools.length > 0) entry.tool = tools;
    return;
  }
  if (methods[0] !== undefined) entry.rpcMethod = methods[0];
  if (tools[0] !== undefined) entry.tool = tools[0];
}

function writeAccessLog(entry: AccessLogEntry, res: ServerResponse): void {
  if (!entry.enabled) return;
  const line = JSON.stringify({
    time: new Date().toISOString(),
    method: entry.method,
    path: entry.path,
    status: res.statusCode,
    durationMs: Math.round(Number(process.hrtime.bigint() - entry.startedAt) / 1e6),
    requestId: entry.requestId,
    ip: entry.ip,
    userAgent: entry.userAgent,
    ...(entry.rpcMethod !== undefined ? { rpcMethod: entry.rpcMethod } : {}),
    ...(entry.tool !== undefined ? { tool: entry.tool } : {}),
    ...(entry.clientName !== undefined ? { clientName: entry.clientName } : {}),
  });
  process.stdout.write(`${line}\n`);
  appendToFile(line);
}

/** Bytes already appended per file path, so every line does not stat the disk. */
const fileBytes = new Map<string, number>();

/** Cap from the environment; an unusable value falls back to the default. */
function maxBytesFromEnv(): number {
  const raw = process.env[ACCESS_LOG_MAX_BYTES_ENV]?.trim();
  if (!raw) return DEFAULT_ACCESS_LOG_MAX_BYTES;
  const value = Number(raw);
  return Number.isInteger(value) && value > 0 ? value : DEFAULT_ACCESS_LOG_MAX_BYTES;
}

/** Rotate to `<file>.1`; false when the filesystem refused, so the cap check stays honest. */
function rotate(file: string): boolean {
  try {
    renameSync(file, `${file}.1`);
    return true;
  } catch {
    // Windows cannot replace an existing .1: drop it and retry once.
    try {
      unlinkSync(`${file}.1`);
      renameSync(file, `${file}.1`);
      return true;
    } catch {
      return false;
    }
  }
}

/** Keep a copy on disk for the operator; a failure is logged nowhere and never fails the request. */
function appendToFile(line: string): void {
  const file = process.env[ACCESS_LOG_FILE_ENV]?.trim();
  if (!file) return;
  try {
    const chunk = `${line}\n`;
    const size = Buffer.byteLength(chunk);
    let bytes = fileBytes.get(file);
    if (bytes === undefined) {
      try {
        bytes = statSync(file).size;
      } catch {
        bytes = 0;
      }
    }
    if (bytes > 0 && bytes + size > maxBytesFromEnv() && rotate(file)) bytes = 0;
    appendFileSync(file, chunk, { mode: 0o600 });
    fileBytes.set(file, bytes + size);
  } catch {
    // stdout already carries the line; a broken volume must not break the node.
  }
}
