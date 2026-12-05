import { z } from "zod";

import type { Backend } from "../core/backend";
import type { ConnectionMode } from "../core/model";
import { createAuthorizedMixedProviderReader, type UniFiBinding } from "../core/providers/mixedSite";
import { createUniFiReader } from "../core/providers/unifi";

const configId = z.string().trim().min(1).max(256);
const resourceId = z.string().regex(/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/i);

const configSchema = z.strictObject({
  connections: z.array(z.strictObject({ id: configId, origin: z.string().min(1).max(512), credentialRef: configId })),
  pairs: z.array(z.strictObject({
    accountId: configId,
    networkId: configId,
    connectionId: configId,
    siteId: resourceId,
    upstreamDeviceId: resourceId.optional(),
  })),
});

type ProviderBackend = Pick<Backend, "device" | "eero"> & {
  network: Backend["network"] & {
    capabilities(networkId: string): Promise<{ networkId: string; mode: ConnectionMode | null }>;
  };
};

type HostPairingOptions = {
  backend: ProviderBackend;
  /** Host configuration. Each connection names a host-managed secret reference. */
  config: unknown;
  loadCredential(reference: string): Promise<string | null>;
  fetch: typeof fetch;
  now?: () => number;
};

/** Kept in the host. The consumer supplies the scope and revocation signal from existing membership. */
export function createHostProviderPairing({ backend, config, loadCredential, fetch, now }: HostPairingOptions) {
  const parsed = configSchema.safeParse(config);
  if (!parsed.success) throw new Error("Invalid UniFi pairing configuration.");

  const connections = new Map<string, ReturnType<typeof createUniFiReader>>();
  for (const { id, origin, credentialRef } of parsed.data.connections) {
    if (connections.has(id)) throw new Error("Duplicate UniFi connection.");
    connections.set(id, createUniFiReader({ origin, readKey: () => loadCredential(credentialRef), fetch }));
  }

  const bindings = new Map<string, Map<string, UniFiBinding>>();
  for (const { accountId, networkId, connectionId, siteId, upstreamDeviceId } of parsed.data.pairs) {
    const reader = connections.get(connectionId);
    if (!reader) throw new Error("UniFi pairing references an unknown connection.");
    const account = bindings.get(accountId) ?? new Map<string, UniFiBinding>();
    if (account.has(networkId)) throw new Error("Duplicate UniFi pairing for this eero account and network.");
    account.set(networkId, { connectionId, siteId: siteId.toLowerCase(), upstreamDeviceId, readSite: reader.readSite });
    bindings.set(accountId, account);
  }

  return createAuthorizedMixedProviderReader({
    backend,
    findBinding: async (accountId, networkId) => bindings.get(accountId)?.get(networkId) ?? null,
    readCapabilities: (networkId) => backend.network.capabilities(networkId),
    now,
  });
}
