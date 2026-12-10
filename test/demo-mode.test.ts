/**
 * Demo mode (OPENSMM_DEMO=1, ZHC-1570): a public sandbox must look like a
 * sandbox — every service name and description starts with [TEST], provider
 * self-registration is refused on both transports, and a node configured with
 * real supply or real payments does not start at all.
 */

import assert from "node:assert/strict";
import { spawn, type ChildProcess } from "node:child_process";
import path from "node:path";
import { after, before, describe, it } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";

const REPO_ROOT = path.resolve(import.meta.dirname, "..");
const BIN = path.join(REPO_ROOT, "bin", "opensmm.mjs");

/** A node must not inherit provider/payment config from the developer shell. */
const CLEAN_ENV = Object.fromEntries(
  Object.entries(process.env).filter(
    ([key]) => !/^(OPENSMM_|X402_|PORT$|MCP_HTTP_PORT$)/.test(key),
  ),
);

interface ServiceShape {
  serviceId: string;
  name: string;
  description?: string;
}

interface RunningNode {
  child: ChildProcess;
  baseUrl: string;
}

async function startNode(extraEnv: Record<string, string>): Promise<RunningNode> {
  const child = spawn(process.execPath, [BIN, "gateway", "--port", "0"], {
    cwd: REPO_ROOT,
    env: { ...CLEAN_ENV, ...extraEnv },
    stdio: ["ignore", "ignore", "pipe"],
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
  return { child, baseUrl: `http://127.0.0.1:${port}` };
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

/** Start a node that must refuse to boot; answers with its stderr. */
function startupFailure(extraEnv: Record<string, string>): Promise<string> {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [BIN, "gateway", "--port", "0"], {
      cwd: REPO_ROOT,
      env: { ...CLEAN_ENV, ...extraEnv },
      stdio: ["ignore", "ignore", "pipe"],
    });
    let stderr = "";
    child.stderr?.on("data", (chunk: Buffer) => {
      stderr += chunk.toString();
    });
    const timer = setTimeout(() => {
      child.kill("SIGKILL");
      reject(new Error(`gateway did not exit within 20s; stderr:\n${stderr}`));
    }, 20_000);
    child.once("exit", (code) => {
      clearTimeout(timer);
      if (code === 0) reject(new Error(`gateway started with ${JSON.stringify(extraEnv)}`));
      else resolve(stderr);
    });
  });
}

async function fetchServices(baseUrl: string): Promise<ServiceShape[]> {
  const res = await fetch(`${baseUrl}/v0/services`);
  assert.equal(res.status, 200);
  const body = (await res.json()) as { services: ServiceShape[] };
  return body.services;
}

describe("OPENSMM_DEMO=1: the node is a labelled test sandbox", () => {
  let node: RunningNode;
  let client: Client;

  before(async () => {
    node = await startNode({ OPENSMM_DEMO: "1" });
    client = new Client({ name: "demo-test", version: "0.0.1" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${node.baseUrl}/mcp`)));
  });

  after(async () => {
    await client.close();
    await stopNode(node);
  });

  it("prefixes every service name and description served over REST", async () => {
    const services = await fetchServices(node.baseUrl);
    assert.ok(services.length > 0, "the demo node serves the mock catalog");
    for (const service of services) {
      assert.ok(service.name.startsWith("[TEST] "), `unlabelled name: ${service.name}`);
      assert.ok(
        service.description?.startsWith("[TEST] "),
        `unlabelled description: ${service.description}`,
      );
    }
  });

  it("prefixes every service name and description served over MCP", async () => {
    const search = await client.callTool({ name: "search_services", arguments: {} });
    const services = (search.structuredContent as { services: ServiceShape[] }).services;
    assert.ok(services.length > 0);
    for (const service of services) {
      assert.ok(service.name.startsWith("[TEST] "), `unlabelled name: ${service.name}`);
      assert.ok(
        service.description?.startsWith("[TEST] "),
        `unlabelled description: ${service.description}`,
      );
    }
    const detail = await client.callTool({
      name: "get_service",
      arguments: { serviceId: services[0]!.serviceId },
    });
    const service = detail.structuredContent as ServiceShape;
    assert.ok(service.name.startsWith("[TEST] "));
    assert.ok(service.description?.startsWith("[TEST] "));
  });

  it("refuses register_provider and POST /v0/providers with POLICY_DENIED and adds no node", async () => {
    const before = (await (await fetch(`${node.baseUrl}/v0/providers`)).json()) as {
      providers: unknown[];
    };

    const tool = await client.callTool({
      name: "register_provider",
      arguments: {
        adapter: "rest-v1",
        endpoint: "https://provider.example/api/v1",
        apiKey: "SECRET-PANEL-KEY",
      },
    });
    assert.equal(tool.isError, true);
    const toolError = (tool.structuredContent as { error: { code: string } }).error;
    assert.equal(toolError.code, "POLICY_DENIED");

    const rest = await fetch(`${node.baseUrl}/v0/providers`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({
        adapter: "rest-v1",
        endpoint: "https://provider.example/api/v1",
        apiKey: "SECRET-PANEL-KEY",
      }),
    });
    assert.equal(rest.status, 403);
    const restError = (await rest.json()) as { error: { code: string } };
    assert.equal(restError.error.code, "POLICY_DENIED");

    const after = (await (await fetch(`${node.baseUrl}/v0/providers`)).json()) as {
      providers: unknown[];
    };
    assert.equal(after.providers.length, before.providers.length, "no provider node was added");
  });

  it("refuses to start with a live provider configured", async () => {
    const stderr = await startupFailure({
      OPENSMM_DEMO: "1",
      OPENSMM_REST_V1_BASE_URL: "https://provider.example/api/v1",
      OPENSMM_REST_V1_API_KEY: "SECRET-PANEL-KEY",
    });
    assert.match(stderr, /OPENSMM_DEMO=1 refuses a live provider/);
  });

  it("refuses to start with an x402 facilitator configured", async () => {
    const stderr = await startupFailure({
      OPENSMM_DEMO: "1",
      X402_FACILITATOR_URL: "https://x402.org/facilitator",
      X402_PAYTO_ADDRESS: "0x0000000000000000000000000000000000000001",
    });
    assert.match(stderr, /OPENSMM_DEMO=1 refuses X402_FACILITATOR_URL/);
  });
});

describe("without OPENSMM_DEMO the served catalog is unchanged", () => {
  let node: RunningNode;

  before(async () => {
    node = await startNode({});
  });

  after(async () => {
    await stopNode(node);
  });

  it("serves the unlabelled mock catalog", async () => {
    const services = await fetchServices(node.baseUrl);
    assert.ok(services.length > 0);
    for (const service of services) {
      assert.ok(!service.name.startsWith("[TEST] "), `unexpected demo label: ${service.name}`);
    }
  });
});
