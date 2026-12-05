# Sites

Sites shows all networks authorized for the signed-in session. Cards identify
each network by name and link to its immutable site ID. Each card shows health,
freshness, firmware, the last successful poll, recent incident count and problem
count. Unavailable data is labelled separately from a count of zero.

A site page shows its incidents, problems, alert rules, alert history and
delivery status. Return to the overview with **All sites**. A failed authorization
check replaces the site panel with an error. A failed poll for a single site can
show stale readings while other sites continue reporting current data.

The account supplies current membership. Site reads share the app's eero request
budget. One failed site read leaves the other sites visible. The incident list
uses the site's retained WAN history and displays the first observed time.

## Read-only mixed-provider inventory

On a host with provider pairing enabled, open a site and select **Read inventory**.
The panel shows eero and UniFi feeds separately, including empty lists, unavailable
data, and the last read time. UniFi device health comes from the configured
gateway's adopted-device entry. It describes the device as reported by the
controller. [Host setup and the demo](../../architecture/mixed-provider-pilot.md)

## Alert operations

Site owners can set numeric or binary conditions, minimum breach and recovery
durations, maximum sample age, daily quiet hours, and dated maintenance windows.
Schedules use UTC. Quiet hours may cross midnight. Owners can acknowledge an
incident and choose whether a rule emits a recovery event.

Enable background monitoring on the site's Internet page to evaluate rules on
new collected WAN samples. Rules, acknowledgements, recent events, and alert
checkpoints are stored locally by account and site. A collector gap interrupts
an unconfirmed threshold duration. The app evaluates live WAN metrics only when
the collector has measurements for a verified probe viewpoint. The shipped
synthetic demo and fake collections require no external probe.

## Webhook and syslog delivery

An administrator can create `operations/destinations.json` in the app's active
configuration directory. See Application settings for that directory. Use file
permissions 0600 on macOS or Linux. Restart the app after changing the file.
Use version 1 with a `destinations` array of objects containing `kind` and
`endpoint`. The kind is `webhook` for HTTPS or `syslog` for TLS with an
explicit port. The app rejects embedded credentials, query strings, fragments,
and redirects. Demo and fake profiles use separate `operations-demo` and
`operations-fake` directories and can allow literal loopback HTTP or TCP sinks.

After a host destination is listed, a site owner can select that exact
destination and confirm delivery on the site page. Delivery remains off by
default for every site and channel. Status shows the outcome and attempt count.
The redacted wire format includes the event type, metric, time, and a per-delivery
identifier shared by retries. Monitor shutdown cancels pending delivery.
