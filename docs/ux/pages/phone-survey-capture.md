# Phone survey capture

EERO-45 (RF-03) adopts opt-in, foreground capture with local transfer. At
each survey point, use a vetted tool or hand-enter the readings from a
user-selected test. Review the normalized file before importing it into the
desktop survey. Capture can use whichever supported metrics the phone
provides. Native iOS and Android collection is deferred.

## Platform evidence

| Platform | What the documented APIs provide |
| --- | --- |
| iOS and iPadOS | Apple documents no general-purpose Wi-Fi scan API. `NEHotspotNetwork.fetchCurrent` requires the Access Wi-Fi Information entitlement plus an eligibility condition. When available, it returns the current network's SSID, BSSID, and security type and leaves other fields unpopulated. It cannot supply associated RSSI for this workflow. [Apple TN3111](https://developer.apple.com/documentation/technotes/tn3111-ios-wifi-api-overview), [Apple fetchCurrent reference](https://developer.apple.com/documentation/networkextension/nehotspotnetwork/fetchcurrent%28completionhandler%3A%29) |
| Android | `WifiInfo.getRssi()` exposes the current connection's RSSI in dBm. With Multi Link Operation it returns the highest RSSI across associated links. Scanning for nearby APs is a different measurement with location requirements and scan throttling. Failure or an in-progress scan can return cached results. A scan result's timestamp records when it was last seen, in microseconds since boot. [Android WifiInfo](https://developer.android.com/reference/android/net/wifi/WifiInfo#getRssi()), [Android Wi-Fi scanning](https://developer.android.com/develop/connectivity/wifi/wifi-scan), [Android ScanResult](https://developer.android.com/reference/android/net/wifi/ScanResult#timestamp) |

Log the same handset and method for each before-and-after pass. Record the
test conditions and the same test endpoint when measuring throughput or
latency. Use associated connection RSSI as its own measurement. Wi-Fi bars,
nearby AP scan RSSI, and negotiated link speed cannot substitute for the
associated signal and measured throughput used in the example workflow.

- **Denied**. Respect the operating system's permission choice. Enter metrics
  available from another user-selected test, or leave the point unmeasured.
- **Stale**. Leave cached readings out when freshness at the assigned point
  cannot be established. Recheck while stationary at the point if supported.
- **No data**. Omit unavailable metrics. Skip an empty sample and keep the
  point visibly unmeasured. A missing metric has no numeric substitute.

## Local import contract

The [synthetic v1 example](../../../src/core/rf/fixtures/phone-survey-v1.json)
uses `method: "phone-import"` and `provenance: "synthetic"`. Choose survey
points first and assign their local IDs to the capture using generic
aliases. Each sample has a `pointId`, a UTC capture timestamp `at`, and one
or more optional numeric measurements. The file declares all four fixed
units in `units`: signal in dBm, download and upload in Mbps, and latency in
milliseconds. The `instrument` and `procedure` fields describe the device
generically and how the measurements were taken. For actual readings, use
`operator-entered` for transcribed measurements or `phone-reported` for a
reviewed tool export.

Review the file for location data, SSIDs, BSSIDs, MAC addresses, credentials,
floor-plan paths, and photos, including inside free-text fields. Exclude
all of them from the transfer. In **Signal → Floor-plan surveys**, mark the
measurement points, place a mesh node, and choose **Import phone capture
JSON** for one survey pass. The import applies all samples together after
validation. A rejected sample, including an unknown point ID, rejects the
whole file.

The example exercises the portable data contract using invented readings.
Physical handset capture and measurement accuracy remain unverified.
