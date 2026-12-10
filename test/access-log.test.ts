/**
 * Access log (ZHC-767): every request leaves exactly one JSON line on stdout —
 * time, method, path without query, status, duration in ms, x-request-id — and
 * never a body, a header or a query string. OPENSMM_ACCESS_LOG=0 silences the
 * log; the x-request-id response header stays.
 *
 * The node runs as a child process: stdout is the contract an operator reads.
 */

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { after, before, describe, it } from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(REPO_ROOT, "bin", "opensmm.mjs");
const LOG_FIELDS = ["durationMs", "ip", "method", "path", "requestId", "status", "time", "userAgent"];

/** A node must not inherit provider/payment config from the developer shell. */
const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(OPENSMM_|X402_|PORT$|MCP_HTTP_PORT$)/.test(key),
  ),
);

interface RunningNode {
  child: ChildProcess;
  baseUrl: string;
  /** Complete stdout lines, in arrival order. */
  lines: string[];
}

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function startNode(extraEnv: Record<string, string> = {}): Promise<RunningNode> {
  const child = spawn(process.execPath, [BIN, "gateway", "--port", "0"], {
    cwd: REPO_ROOT,
    env: { ...CLEAN_ENV, ...extraEnv },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const lines: string[] = [];
  let pending = "";
  child.stdout?.on("data", (chunk: Buffer) => {
    pending += chunk.toString();
    let index = pending.indexOf("\n");
    while (index >= 0) {
      lines.push(pending.slice(0, index));
      pending = pending.slice(index + 1);
      index = pending.indexOf("\n");
    }
  });

  let stderr = "";
  const port = await new Promise<number>((resolve, reject) => {
    const timer = setTimeout(
      () => reject(new Error(`gateway did not report a port in 20s; stderr:\n${stderr}`)),
      20_000,
    );
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
      const match = /listening on http:\/\/localhost:(\d+)/.exec(stderr);
      if (match) {
        clearTimeout(timer);
        resolve(Number(match[1]));
      }
    });
    child.once("exit", (code) => {
      clearTimeout(timer);
      reject(new Error(`gateway exited early (code ${code}); stderr:\n${stderr}`));
    });
  });

  return { child, baseUrl: `http://127.0.0.1:${port}`, lines };
}

async function stopNode(node: RunningNode): Promise<void> {
  if (node.child.exitCode !== null) return;
  await new Promise<void>((resolve) => {
    const timer = setTimeout(() => {
      node.child.kill("SIGKILL");
      resolve();
    }, 10_000);
    node.child.once("exit", () => {
      clearTimeout(timer);
      resolve();
    });
    node.child.kill("SIGTERM");
  });
}

/** Wait for the next line after `from`, then prove nothing else followed. */
async function onlyLineSince(node: RunningNode, from: number): Promise<Record<string, unknown>> {
  const startedAt = Date.now();
  while (node.lines.length <= from) {
    if (Date.now() - startedAt > 5_000) {
      throw new Error(`no access-log line within 5s; got: ${JSON.stringify(node.lines.slice(from))}`);
    }
    await delay(10);
  }
  const line = node.lines[from]!;
  await delay(100);
  assert.equal(
    node.lines.length,
    from + 1,
    `exactly one line per request; got: ${JSON.stringify(node.lines.slice(from))}`,
  );
  return JSON.parse(line) as Record<string, unknown>;
}

describe("access log: one JSON line per request", () => {
  let node: RunningNode;

  before(async () => {
    node = await startNode();
  });

  after(async () => {
    await stopNode(node);
  });

  it("logs one line with the documented fields and no query string", async () => {
    const from = node.lines.length;
    const res = await fetch(`${node.baseUrl}/v0/capabilities?apiKey=SECRET-QUERY-123`);
    assert.equal(res.status, 200);
    const entry = await onlyLineSince(node, from);

    assert.deepEqual(Object.keys(entry).sort(), LOG_FIELDS);
    assert.equal(entry.method, "GET");
    assert.equal(entry.path, "/v0/capabilities");
    assert.equal(entry.status, 200);
    assert.equal(typeof entry.durationMs, "number");
    assert.ok((entry.durationMs as number) >= 0);
    assert.match(String(entry.requestId), /^[\w.:-]{1,128}$/);
    assert.ok(!Number.isNaN(Date.parse(String(entry.time))), "time must be a timestamp");
    assert.equal(res.headers.get("x-request-id"), entry.requestId);
    assert.ok(
      !node.lines[from]!.includes("SECRET-QUERY-123"),
      "query string leaked into the log line",
    );
  });

  it("echoes a caller x-request-id and returns it in the response", async () => {
    const from = node.lines.length;
    const res = await fetch(`${node.baseUrl}/v0/services`, {
      headers: { "x-request-id": "node-op-42" },
    });
    assert.equal(res.status, 200);
    const entry = await onlyLineSince(node, from);

    assert.equal(res.headers.get("x-request-id"), "node-op-42");
    assert.equal(entry.requestId, "node-op-42");
    assert.equal(entry.path, "/v0/services");
  });

  it("keeps bodies and headers out of the line", async () => {
    const from = node.lines.length;
    const res = await fetch(`${node.baseUrl}/v0/quotes`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        authorization: "Bearer SECRET-PANEL-KEY",
      },
      body: JSON.stringify({
        serviceId: "osmm_svc_missing",
        quantity: 1,
        link: "https://t.me/SECRET-WALLET-0xdeadbeef",
      }),
    });
    assert.ok(res.status >= 400, "the quote for a missing service must fail");
    const entry = await onlyLineSince(node, from);

    assert.deepEqual(Object.keys(entry).sort(), LOG_FIELDS);
    assert.equal(entry.method, "POST");
    assert.equal(entry.path, "/v0/quotes");
    assert.equal(entry.status, res.status);
    for (const secret of ["SECRET-PANEL-KEY", "SECRET-WALLET", "authorization", "Bearer"]) {
      assert.ok(!node.lines[from]!.includes(secret), `${secret} leaked into the log line`);
    }
  });

  it("logs the MCP transport on the same single line", async () => {
    const from = node.lines.length;
    const res = await fetch(`${node.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "access-log-test", version: "0.0.1" },
        },
      }),
    });
    assert.equal(res.status, 200);
    const entry = await onlyLineSince(node, from);

    assert.equal(entry.method, "POST");
    assert.equal(entry.path, "/mcp");
    assert.equal(entry.status, 200);
    assert.equal(entry.rpcMethod, "initialize");
    assert.equal(entry.clientName, "access-log-test");
    assert.equal(entry.ip, "127.0.0.1");
    assert.ok(String(entry.userAgent).length > 0, "the user agent is logged");
    const header = res.headers.get("x-request-id");
    assert.ok(header, "MCP responses must carry x-request-id");
    assert.equal(header, entry.requestId);
  });

  it("names the tool of a tools/call line and keeps its arguments out", async () => {
    const from = node.lines.length;
    await fetch(`${node.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "user-agent": "external-metric-probe/1.0",
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 2,
        method: "tools/call",
        params: {
          name: "search_services",
          arguments: {
            query: "SECRET-QUERY-123",
            link: "https://t.me/SECRET-WALLET-0xdeadbeef",
          },
        },
      }),
    });
    const entry = await onlyLineSince(node, from);

    assert.equal(entry.rpcMethod, "tools/call");
    assert.equal(entry.tool, "search_services");
    assert.equal(entry.userAgent, "external-metric-probe/1.0");
    for (const secret of ["SECRET-QUERY-123", "SECRET-WALLET", "arguments", "apiKey"]) {
      assert.ok(!node.lines[from]!.includes(secret), `${secret} leaked into the log line`);
    }
  });

  it("caps client strings at 200 characters", async () => {
    const from = node.lines.length;
    await fetch(`${node.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
        "user-agent": "u".repeat(300),
      },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 5,
        method: "initialize",
        params: {
          protocolVersion: "2024-11-05",
          capabilities: {},
          clientInfo: { name: "c".repeat(300), version: "0.0.1" },
        },
      }),
    });
    const entry = await onlyLineSince(node, from);

    assert.equal(String(entry.userAgent).length, 200);
    assert.equal(String(entry.clientName).length, 200);
  });

  it("lists every method and tool of a JSON-RPC batch", async () => {
    const from = node.lines.length;
    await fetch(`${node.baseUrl}/mcp`, {
      method: "POST",
      headers: {
        "content-type": "application/json",
        accept: "application/json, text/event-stream",
      },
      body: JSON.stringify([
        { jsonrpc: "2.0", id: 3, method: "tools/list" },
        {
          jsonrpc: "2.0",
          id: 4,
          method: "tools/call",
          params: { name: "get_capabilities", arguments: {} },
        },
      ]),
    });
    const entry = await onlyLineSince(node, from);

    assert.deepEqual(entry.rpcMethod, ["tools/list", "tools/call"]);
    assert.deepEqual(entry.tool, ["get_capabilities"]);
  });

  it("logs the socket peer as ip, never a client-supplied x-forwarded-for", async () => {
    const from = node.lines.length;
    await fetch(`${node.baseUrl}/v0/capabilities`, {
      headers: { "x-forwarded-for": "203.0.113.9" },
    });
    const entry = await onlyLineSince(node, from);
    assert.equal(entry.ip, "127.0.0.1");
  });

  it("OPENSMM_ACCESS_LOG=0 silences the log but keeps x-request-id", async () => {
    const quiet = await startNode({ OPENSMM_ACCESS_LOG: "0" });
    try {
      const res = await fetch(`${quiet.baseUrl}/v0/capabilities`);
      assert.equal(res.status, 200);
      assert.ok(res.headers.get("x-request-id"), "x-request-id stays available for diagnostics");
      await delay(200);
      assert.deepEqual(quiet.lines, [], `no log line expected, got: ${JSON.stringify(quiet.lines)}`);
    } finally {
      await stopNode(quiet);
    }
  });

  it("takes the first x-forwarded-for hop as ip behind OPENSMM_TRUST_PROXY=1", async () => {
    const proxied = await startNode({ OPENSMM_TRUST_PROXY: "1" });
    try {
      await fetch(`${proxied.baseUrl}/v0/capabilities`, {
        headers: { "x-forwarded-for": "203.0.113.7, 10.0.0.1" },
      });
      const entry = await onlyLineSince(proxied, 0);
      assert.equal(entry.ip, "203.0.113.7");
    } finally {
      await stopNode(proxied);
    }
  });
});

describe("access log file: survives a restart and rotates at the cap", () => {
  let dir: string;

  before(() => {
    dir = mkdtempSync(path.join(os.tmpdir(), "opensmm-access-log-"));
  });

  after(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it("appends the same lines to OPENSMM_ACCESS_LOG_FILE and keeps them across a restart", async () => {
    const file = path.join(dir, "access.log");
    const first = await startNode({ OPENSMM_ACCESS_LOG_FILE: file });
    try {
      assert.equal((await fetch(`${first.baseUrl}/v0/capabilities`)).status, 200);
      const entry = await onlyLineSince(first, 0);
      await delay(50);
      const written = readFileSync(file, "utf8").trim().split("\n");
      assert.deepEqual(written, [first.lines[0]]);
      assert.equal(JSON.parse(written[0]!).requestId, entry.requestId);
    } finally {
      await stopNode(first);
    }

    const second = await startNode({ OPENSMM_ACCESS_LOG_FILE: file });
    try {
      assert.equal((await fetch(`${second.baseUrl}/v0/services`)).status, 200);
      await onlyLineSince(second, 0);
      await delay(50);
      const written = readFileSync(file, "utf8").trim().split("\n");
      assert.equal(written.length, 2, "the line from the previous run is still there");
      assert.equal(JSON.parse(written[1]!).path, "/v0/services");
    } finally {
      await stopNode(second);
    }
  });

  it("rotates once to <file>.1 at OPENSMM_ACCESS_LOG_MAX_BYTES", async () => {
    const file = path.join(dir, "capped.log");
    const max = 400;
    const capped = await startNode({
      OPENSMM_ACCESS_LOG_FILE: file,
      OPENSMM_ACCESS_LOG_MAX_BYTES: String(max),
    });
    try {
      for (let i = 0; i < 5; i++) {
        assert.equal((await fetch(`${capped.baseUrl}/v0/capabilities`)).status, 200);
        await onlyLineSince(capped, i);
      }
      await delay(50);
      assert.ok(existsSync(`${file}.1`), "a full file must leave one rotated copy");
      assert.ok(statSync(`${file}.1`).size > 0);
      const current = statSync(file).size;
      assert.ok(current <= max + 400, `current file holds about one line, got ${current} bytes`);
      const last = readFileSync(file, "utf8").trim().split("\n").at(-1)!;
      assert.equal(JSON.parse(last).path, "/v0/capabilities");
    } finally {
      await stopNode(capped);
    }
  });
});
