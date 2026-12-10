/**
 * Demo mode (OPENSMM_DEMO=1) serving shape: the public test sandbox has no
 * real supply, so every service it serves is labelled as a test fixture. The
 * label lives on the catalog — the one source both REST /v0 and MCP /mcp read
 * — so a name or a description cannot reach a client unlabelled.
 */

import type { Catalog, CatalogEntry } from "./catalog.ts";
import type { Service } from "./types.ts";

export const DEMO_LABEL = "[TEST]";

function label(value: string): string {
  return value.startsWith(DEMO_LABEL) ? value : `${DEMO_LABEL} ${value}`;
}

/** The same service with a [TEST] name and description; safe to call twice. */
export function labelTestService(service: Service): Service {
  return {
    ...service,
    name: label(service.name),
    ...(service.description !== undefined ? { description: label(service.description) } : {}),
  };
}

function labelEntry(entry: CatalogEntry): CatalogEntry {
  return { ...entry, service: labelTestService(entry.service) };
}

/**
 * Read-only demo view over the served catalog: every list/get answers the
 * labelled service, while ids, prices and provider mapping stay untouched so
 * the sandbox exercises the normal protocol paths.
 */
export class TestCatalog implements Catalog {
  private readonly inner: Catalog;

  constructor(inner: Catalog) {
    this.inner = inner;
  }

  get version(): string {
    return this.inner.version;
  }

  list(): CatalogEntry[] {
    return this.inner.list().map(labelEntry);
  }

  get(serviceId: string): CatalogEntry | undefined {
    const entry = this.inner.get(serviceId);
    return entry ? labelEntry(entry) : undefined;
  }

  /** Registration is refused in demo mode; the pass-through keeps the type honest. */
  syncProvider(providerId: string, entries: CatalogEntry[]): void {
    this.inner.syncProvider?.(providerId, entries);
  }
}
