# Local monitoring collector

The desktop main process owns one `createMonitoringCollector` instance. Its
network listing callback supplies the authorized network IDs, and its
collection callback runs queries through the host's shared engine and cache.
Only networks explicitly enabled in their own monitoring partition are polled.
A process-sharing lease prevents a second app window process using the same
database from collecting in parallel. Explicit quit releases the lease. A
stopped process that could not release it ages out after four poll intervals.
A backend adapter reports a failed poll by rejecting. An adapter with partial
results can instead emit explicit feed-scoped gaps alongside its observations.

The default timer waits one minute after a tick finishes. Each tick handles
networks serially, and an overdue tick runs once. Manual `runOnce` calls share
the in-flight tick. `start` and `resume` request a tick as soon as the current
tick settles. `suspend` and `stop` cancel the timer and invalidate the active
tick immediately. Their promises resolve once the local coverage state has
been updated. They can finish while an interrupted source call settles.

Per-network coverage metadata identifies a collector session, the last attempt
boundary, and the reason for an open gap. A failed poll or membership lookup,
a sleep or shutdown, a restart after interruption, and skipped timer intervals
can produce historical local gap records. Gap intervals are half-open and
represent missing coverage. They carry no connectivity conclusion. A failed
membership lookup delays writing its gap until membership can be confirmed again.

The collector checks the current enablement and the history and enablement
revisions atomically with each append. A clear-history operation increments
`historyRevision` and clears `collectorCoverage`. An enablement change increments
`enablementRevision`. This discards in-flight samples from before a clear or a
disable followed by a re-enable.

An optional host hook runs after a successful attempt is persisted and the
collector rechecks enablement. Hooks that perform effects recheck eligibility
at their own boundaries because a lifecycle or preference change can interrupt
the hook. A hook failure does not invalidate source observations.

Presence and association snapshots share one cached `device.list` read. A
snapshot covers the watched device set at that read. Missing inventory entries
are recorded with an absent state and no connection claim. A reported offline
device has an explicit disconnected state and no current link metrics. The
source keeps the query fetch time when the cache supplied the response. RF and
WAN consumers use the typed `DeviceAssociationObservation` in
`src/core/monitoring/types.ts` and apply feed and lifecycle gaps before inferring
movement.

Demo and local fake modes use a deterministic probe fixture. The provider
adapter records network status reports independently. It does not infer local
gateway, WAN or cloud reachability without a probe bound to that network.
Monitoring displays current reachability from the selected desktop probe for
that site. Both external targets must fail to infer a WAN outage. An
unavailable cloud check, including one blocked by DNS, leaves cloud
reachability unknown. Outages and gaps from prior bindings stay in
Monitoring and its CSV until they age out or are cleared. Both show numbered
probe labels. Turning off monitoring or the probe opens a gap. Rebinding
ends coverage for the old viewpoint and starts an unobserved interval for
the new one. ISP evidence and alerts read the selected viewpoint only.
Usage is collected when `network.capabilities` explicitly allows its read.
Billing and quiet hours follow the network time zone, falling back to UTC.
