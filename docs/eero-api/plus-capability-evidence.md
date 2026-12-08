# eero Plus capability evidence

EERO-70 (PLS-01a) and EERO-35 (PLS-04), with evidence for EERO-33 and EERO-34. Reviewed against Meshly baseline `f53746d21592b0e77fd4bde9f1df936d3783fb34` and public eero support on December 4, 2026. The decisions below use three evidence levels.

| Evidence | What it establishes |
| --- | --- |
| Official product documentation | Customer-facing behavior, compatibility, and limitations in the eero App. |
| Pinned capture summary | A field or operation was observed at the stated scope. Read-only capture descriptions establish keys and types. |
| Pinned API reference or synthetic fixture | A candidate method, payload or response, or deterministic local behavior. This grade needs independent provider evidence before a live operation ships. |

## Per-network entitlement and permissions

- The reference for [network entitlements](data-model.md#entitlements-get-22entitlementsnetworksidfeatures) describes `GET /2.2/entitlements/networks/{id}/features`, an entitlement array with an example `display_name: "Eero Plus", state: "Active"`, and per-feature `capability` and `actions`. These are reference-grade. The permitted action values, negative and trial states, expired rights, and qualifying ISP or retail grants need redacted provider examples. Avoid projecting raw billing data or renewal metadata. The account's `premium_status`, `premium_details`, and `is_premium_capable` provide context. A network-scoped grant or denial is more specific. Retail, ISP security bundles, and Business can expose a different mix of features. [Entitlement availability](https://eero.zendesk.com/hc/en-us/articles/115003453566-Is-eero-Plus-available-to-me), [eero Plus overview](https://www.eero.com/support/articles/what-is-eero-plus).
- Network flags are evidence of prerequisites only. Candidate mappings are `device_usage` for baseline usage, `historical_usage` for paid history, `unified_content_filters` for categories, `dnsfilter_allowlist` and `dnsfilter_blocklist` plus `allow_block_edit` for lists, `ad_block_viewable` and `ad_block` for ads, `ddns_enabled` for DDNS and `backup_access_point` for Hotspot Backup. `dnsfilter_threat_categories` concerns threat categories and needs further evidence before it can represent permission to change Advanced Security. The network entitlement keys include `historical_data_usage`, `content_filter`, `block_and_allow_sites`, `ad_blocking`, `dynamic_dns`, `channel_utilization`, and `internet_backup`. Capability names and flags returned can vary with the client User-Agent. Missing flags or an unknown value leave the operation unknown. Treat configured state such as `backup_internet_enabled: false` as distinct from eligibility. [Network data model](data-model.md).
- Read the role and CRUD rights from the selected network's `/permissions`. The M5.1 read capture found `network-owner` there, `none` in the account response and `owner` on the members record. The account and member identifiers could not be correlated. Deny a write with absent, contradictory, denied, or stale rights. An admin may read content-filter analytics and adjust categories in the official app. The owner manages Plus subscription and billing. This establishes product behavior and leaves API rights for individual categories, lists, ads, threats, DDNS and backup to be matched to the exact operation. [Pinned permissions captures](endpoints.md#19-real-captures-for-m5-2026-11-14), [Multi-Admin](https://prod.eero.com/support/articles/what-is-eero-multi-admin).
- Read the selected network's `connection.mode` along with gateway model and firmware. A provider value of `nat` alone does not establish that an upstream network is free of NAT. Bridging the eero excludes provider data usage, DNS-based controls and Hotspot Backup. Partner services are allowed by both bridge articles. DDNS and historical radio analytics have conflicting documentation, described below. [Bridge FAQ](https://www.eero.com/support/articles/what-is-bridge-mode), [Bridge feature losses](https://www.eero.com/support/articles/what-features-do-i-lose-if-i-put-my-eeros-in-bridge-mode).

## Product and API decisions

| Capability | Read evidence and decision | Write evidence and decision | Required provider evidence |
| --- | --- | --- | --- |
| Current WAN usage | **Supported through existing commands.** eero advertises live device rates and one week for all customers and excludes usage in bridge mode. Pinned `AGENTS.md` records an App and API check of the current calendar month on a free network on November 19, 2026. The pinned capture documents the current breakdown shape. Preserve existing day/week/month behavior and an explicit unavailable state where provider usage is missing. [Data usage](https://eero.com/support/articles/how-do-i-monitor-my-network-data-usage), [Existing usage reference](endpoints.md#9-activity-usage-and-insights-history-charts). | Usage is read-only. `/data_usage/report_settings` is a candidate email schedule and is unverified. | Keep current-month free parity tests and distinguish an incomplete day, a missing bucket, and a measured zero. |
| Extended WAN usage | **Verified read-only for one routed owner's network and a profile.** `historical_usage` plus an active entitlement and `historical_data_usage.capability.capable: true` gate daily network and profile reads. Bounded, overlapping GET windows are merged by local date. Missing and conflicting values stay unknown per direction and explicit zeros are retained. [Data usage](https://eero.com/support/articles/how-do-i-monitor-my-network-data-usage). | Read-only. | Keep broader retention, non-owner profile access and individual device history separate from this evidence. |
| Profile content categories | **Verified provider read.** The dedicated profile policy returned all ten supported Boolean fields. [Content Filters](https://eero.com/support/articles/what-are-eero-plus-content-filters). | **Enabled for eligible owners.** Send a single changed field as JSON and read back the complete category selection. | Live acceptance covered a routed owner’s temporary profiles. Verify additional roles separately and keep writes gated until then. |
| Domain allow/block lists | **Verified provider read.** Profile lists return domain strings. The combined list identifies profile and network scope. [Block & Allow Sites](https://www.eero.com/support/articles/what-is-block-and-allow-sites). | **Enabled for eligible owners.** Use a single profile resource path. Verify the dedicated and combined lists after each write. Rules that apply network-wide or to multiple profiles require separate handling. | The live pass covered exclusive profile additions and removals. Quotas, CNAMEs, network-wide mutations and policy enforcement on clients are outside this pass. |
| Advanced Security | **Verified read-only configured state.** A readable routed network, an active entitlement, the threat capability and explicit `dns_policies.block_malware` in `GET {net}/dns_policies/network` support the configured state. An explicit denial takes precedence. [Unusual Network Activity](https://www.eero.com/support/articles/troubleshooting-unusual-network-activity). | Demo only. Candidate network DNS-policy POST with `block_malware` has conflicting JSON/form evidence. | Verify provider changes and enforcement in an authorized lab. |
| Ad Blocking | **Verified read-only configured state.** Requires the ad entitlement and the network ad flags. The dedicated policy read supplies `ad_block_settings.enabled`. A conflicting `dns_policies.ad_block` makes the status unknown. Enabled does not establish coverage for a given client. [Ad Blocking](https://eero.com/support/articles/what-is-ad-blocking). | Demo only. Candidate POST may replace selected profiles. | Verify provider changes, profile assignment and enforcement in an authorized lab. |
| DDNS | **Verified read-only configuration.** Requires a routed readable network, `ddns_enabled` and the active `dynamic_dns` grant. The panel reads the explicit `ddns.enabled` value. Hostname and remote reachability are excluded. [DDNS](https://eero.com/support/articles/what-is-ddns). | Deferred. | The live check covered a routed owner and an off configuration. Bridge mode and other account types need separate evidence. |
| Historical Wi-Fi Radio Analytics | **Verified read-only history.** A routed owner network with the active `channel_utilization` grant returned `GET {net}/channel_utilization` for the previous 6 and 24 hours, using ISO `start` and `end`. Five hardware eeros returned named 2.4, 5 and 6 GHz radio series with millisecond timestamps and a `busy` percentage. The app displays only channel busyness, preserves missing intervals, and keeps concurrent 5 GHz radios separate. Current `radio_channel_stats` remain a separate feature. [Wi-Fi Radio Analytics](https://eero.com/support/articles/what-is-wifi-radio-analytics). | No changes. | The tested app views cover the latest 6 and 24 hours. Other modes, devices and older historical navigation need independent evidence. |
| Hotspot Backup | **Verified read-only configuration.** For an eligible routed network, `GET {net}/backupinternet` returned the binary setting `backup_internet_enabled`, matching the network response. The app checks `backup_access_point`, network rights and the independent `internet_backup` grant. Conflicting readings stay unknown. The credential-bearing access-point inventory is excluded. [Hotspot Backup](https://eero.com/support/articles/what-is-eero-hotspot-backup). | Deferred. | The read confirms the enabled configuration. Failover, backup availability and connectivity tests require separate evidence. |

The pinned API candidates for filters and security are in [section 8](endpoints.md#8-eero-plus--secure-dns-filtering-ad-block-app-blocking-out-of-scope), usage and radio in [section 9](endpoints.md#9-activity-usage-and-insights-history-charts), and backup in [section 14](endpoints.md#14-backup-internet-and-multi-wan). Candidate routes document the evidence gap. Public product steps and fake backend success cannot verify endpoint stability or live eligibility.

### Verified profile operations

Live checks on a routed network with an owner session confirmed all ten filter
fields. The dedicated profile response carries the complete Boolean set under
`unified_content_filters.dns_policies`. The profile policy accepts one JSON
Boolean field at a time, with the change and its reversal visible in read-back.
The profile-specific list returns domain strings. The combined list returns
`domain_name`, `applied_to_network`, and `profile_list[].profile_url` for populated
entries. Profile list writes accept a one-element array containing the profile
resource path and an explicit `is_delete: true` for removal. A string containing
only the profile ID returned HTTP 400. The write path checks combined-list scope
before and after each mutation and verifies the resulting profile list.

An active entitlement and a positive capability for the specific feature were
present even though the subscription used a tier label outside the original
Plus mapping. Live writes require these feature grants, routed mode, and a
current owner permission. An explicit profile permission denial takes precedence
over a parent grant. The network-wide security command remains demo-only.

### Manual provider acceptance

Use an authorized, routed eero Plus test network and a disposable profile. First
compare the network and profile permissions and current policy with the eero app.
Record redacted response shapes for content filters, domain lists, and security,
including a restricted role and denied feature. These reads leave the policy intact.

With specific approval for changes, exercise one operation at a time and verify
read-back before restoring the original state. Check a category change, a domain
addition and removal on the disposable profile, and each security control
separately. Compare unrelated categories, lists, profiles, and security settings
before and after. The checks can affect web access for the selected profile, and
network-wide security changes can affect other devices on the test network.
Use the same read-only comparison for long-range usage across free and paid
fixtures and record range clipping and missing periods separately from zero usage.

## Fixture expectations

- Pair a free owner on a routed network with a paid owner on the same model and firmware, using different synthetic network IDs. Baseline current-month usage stays available in both fixtures. Older provider history stays gated, and an explicitly eligible demo can return synthetic history with dates, units, origin and gaps.
- Give a paid admin read access and only selected explicit write rights in the demo. A restricted role, missing network role, revoked right, expired evidence, offline provider, ambiguous mode or unknown action must deny writes without substituting the account role. Positive entitlement for one feature must not enable other features. A configured false boolean continues to mean disabled.
- Use a paid bridged site with DNS filtering, usage and backup excluded. DDNS and historical radio outcomes should convey the bridge evidence conflict. Include a separately routed site behind unknown upstream NAT and avoid asserting DDNS reachability.
- Pair a wired-only PoE Gateway with a supported Wi-Fi node so absence of gateway radios does not imply absence elsewhere. Exercise Gen 1, Built-in Echo, unknown model, unsupported bands and an empty time series. Point-in-time radio stats should remain separate from historical availability.
- Pair compatible and unsupported backup configurations, an unknown firmware version, a firmware below 6.13.0, a retail entitlement without a Plus plan, and a bridge denial. Assertions should fail if backup AP inventory is requested or any password, credential, real SSID, hostname or IP reaches capability output.
- Keep the synthetic tests network-scoped through stale or failed refresh and when switching networks. A redirect, absent grant, 402/403 or failed permission read must never promote a write to available. Capture-based verification requires separate authorization for a non-production provider network, read-only checks first, and specific approval for any change.
