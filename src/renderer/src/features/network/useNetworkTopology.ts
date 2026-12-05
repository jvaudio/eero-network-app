import { useMemo } from "react";

import { type QuerySnapshot, useQuery, useSelectedNetworkId } from "~/app/useCommand";
import type { DeviceList, Eero, Network, ProfileList, UsageBreakdown } from "../../../../core/model";
import { buildNetworkTopology, type TopologyFreshness } from "../../../../core/networkTopology";

export const NETWORK_TOPOLOGY_FEEDS = {
  network: { id: "network.get" },
  eeros: { id: "eero.list" },
  devices: { id: "device.list" },
  profiles: { id: "profile.list" },
  usage: { id: "usage.breakdown", params: { range: "day", by: "device" } },
} as const;

function freshness(query: QuerySnapshot<unknown>): TopologyFreshness {
  return {
    state: query.error ? (query.data === undefined ? "unavailable" : "stale") : query.data === undefined ? "loading" : "current",
    fetchedAt: query.fetchedAt,
    error: query.error?.message ?? null,
  };
}

/** Five cached command feeds. Explicit scope makes late results safe across network switches. */
export function useNetworkTopology() {
  const feed = NETWORK_TOPOLOGY_FEEDS;
  const selection = useSelectedNetworkId();
  // Sidebar already subscribes to this entry. It bootstraps the selection on a cold start.
  const shellNetwork = useQuery<Network>(feed.network.id, undefined, { poll: true, holdPage: false });
  const networkId = selection ?? shellNetwork.data?.id;
  const scope = networkId ? { networkId } : undefined;
  const options = { enabled: scope !== undefined, poll: true, holdPage: false };
  const shellMatches = shellNetwork.data?.id === networkId;
  const requestedNetwork = useQuery<Network>(feed.network.id, scope, { ...options, enabled: options.enabled && !shellMatches });
  const activeNetwork = shellMatches ? shellNetwork : requestedNetwork;
  const eeros = useQuery<Eero[]>(feed.eeros.id, scope, options);
  const devices = useQuery<DeviceList>(feed.devices.id, scope, options);
  const profiles = useQuery<ProfileList>(feed.profiles.id, scope, options);
  const usage = useQuery<UsageBreakdown>(feed.usage.id, { ...feed.usage.params, ...scope }, options);

  // Background changes to the loading flag alone must not recompute the 500-client hierarchy.
  const snapshot = useMemo(() => networkId ? buildNetworkTopology({
    networkId,
    network: activeNetwork.data?.id === networkId ? activeNetwork.data : undefined,
    eeros: eeros.data,
    devices: devices.data?.devices,
    profiles: profiles.data?.profiles,
    usage: usage.data,
    freshness: {
      network: freshness(activeNetwork), eeros: freshness(eeros), devices: freshness(devices),
      profiles: freshness(profiles), usage: freshness(usage),
    },
  }) : null, [
    networkId, activeNetwork.data, activeNetwork.error, activeNetwork.fetchedAt,
    eeros.data, eeros.error, eeros.fetchedAt, devices.data, devices.error, devices.fetchedAt,
    profiles.data, profiles.error, profiles.fetchedAt, usage.data, usage.error, usage.fetchedAt,
  ]);

  return { snapshot, error: !networkId ? shellNetwork.error?.message ?? null : null };
}
