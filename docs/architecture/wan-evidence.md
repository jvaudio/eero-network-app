# WAN quality and evidence

Each observation belongs to one network and one probe viewpoint. The WAN
sampler works with an injected transport, uses only approved targets from the
caller, and never discovers hosts. A desktop collector may schedule a probe
only while its local viewpoint is verified for the selected network. Provider
telemetry and synthetic observations keep their own source labels.

## Measurements and scheduling

A full slot includes a gateway, two independent external endpoints, a DNS
check and an eero cloud reachability check. The external endpoints need to be
independent of the DNS check. Eero cloud observations must reuse the approved
provider path and its request limits. A gateway label refers to the gateway
actually verified from the local viewpoint. On a bridged network that need
not be the mesh gateway.

The sampler starts at most one slot per 30 seconds. It accepts at most five
configured targets and makes up to three attempts per target. It runs targets
concurrently, with attempts for the same target in sequence. Each transport
call receives an abort signal, with a 1.5 second watchdog and a five second
deadline for the slot. The coordinating collector owns the clock, retention,
network binding and lifecycle gaps. Skipped or cancelled work contributes no
sample. A transport-confirmed no-reply contributes to loss. An unimplemented
check, local error or watchdog expiration leaves target coverage unknown.

The demo and loopback fake use a fixed synthetic viewpoint with an in-process
transport. When monitoring is enabled they publish `wan-quality` to the same
network partition as the collector's other records, with the same retention
and lifecycle. History reads the authorized partition once. Probe evidence
uses the selected site's exact viewpoint. Watched-device movement uses the
prior and current known inventory times and ends continuity across gaps,
absence and unavailable snapshots. Recorded ISP speed retains its gateway
viewpoint. Saving a plan dates the comparison baseline used for subsequently
observed tests. Older settings with no baseline still display their measured
speeds.

Each target records attempted and received counts, mean round-trip latency
in milliseconds from replies, and mean absolute difference in latency
between successive replies where two or more exist. The latter is a
round-trip jitter estimate. Probe loss is `(attempted - received) / attempted`
for observed attempts. Reachability probes measure losses specific to those
checks and their transport. DNS and cloud are classified separately from the
external endpoints.

An external target is degraded when some attempts fail, mean latency is at
least 180 ms, or mean jitter is at least 60 ms. Corroborating impairment across
the two external targets with a healthy gateway can open a degraded incident.
Failure across the external, DNS and cloud checks with a healthy gateway opens
a WAN-unreachable incident from that viewpoint. One impaired endpoint with
healthy alternatives opens an isolated observation. Partial or conflicting
evidence remains visible as insufficient data or a mixed state. These are
initial diagnostic thresholds, independent of user alert settings.

## Timeline and sharing

Time windows are half-open. A gap or conflicting slot breaks the observed
sequence. An incident records the first and last observations of its state and
an earlier healthy observation where available. Recovery has an observation
time only when the sequence reaches a healthy sample without an intervening
gap. A single observation has zero elapsed time between observations, and an
unknown onset or recovery remains unknown. Node, client association, firmware
and configuration events have their own sources. A nearby observation is a
temporal association and carries no causal attribution.

Configuration comparison takes two chronological snapshots of the same site
and source. A change has an observation window and may have a narrower time
or an actor reported by the source. Missing values remain unavailable.
Selective restore uses the recovery flow and its confirmed read-back.

The redacted JSON report uses UTC, explicit units and one network and WAN
probe viewpoint. It omits site, endpoint and device identifiers and free text.
Speed results from the provider retain the eero gateway measurement viewpoint.
The report compares results only with a plan effective at the measurement time.
