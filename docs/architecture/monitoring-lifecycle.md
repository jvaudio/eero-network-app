# Local monitoring collector

The main process can own one `createMonitoringCollector` instance. Its
network listing callback supplies the authorized network IDs, and its
collection callback runs queries through the host's shared engine and cache.
Only networks explicitly enabled in their own monitoring partition are polled.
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
