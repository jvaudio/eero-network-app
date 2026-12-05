# Sites

Sites shows all networks authorized for the signed-in session. Cards identify
each network by name and link to its immutable site ID. Each card shows health,
freshness, firmware, the last successful poll, recent incident count and problem
count. Unavailable data is labelled separately from a count of zero.

A site page shows its incidents, problems, alert rules, alert history and
delivery status. Return to the overview with **All sites**. A failed authorization
check replaces the site panel with an error. A failed poll for a single site can
show stale readings while other sites continue reporting current data.

## Alert operations

Site managers can set numeric or binary conditions, minimum breach and recovery
durations, a maximum sample age, daily quiet hours and dated maintenance windows.
Schedules are entered in UTC. Quiet hours may cross midnight. Managers can
acknowledge an open incident and choose whether the rule emits recovery events.

Webhook and syslog delivery are off until enabled individually for a site. The
destination must match the host allowlist. The confirmation explains the scope
before an endpoint is enabled. The page shows the last delivery status and
attempt count without echoing the configured address. A manager can disable a
channel independently. Viewer access does not expose edit controls.
