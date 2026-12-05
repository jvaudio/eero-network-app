# Local monitoring storage

The host supplies a dedicated, private directory under its app data path and
authorizes each network ID before opening that partition. Synthetic sources
use memory or a dedicated synthetic directory. Collectors supply normalized
observations and stable IDs. They exclude credentials and raw provider
payloads.

## Version 1

The durable store uses the Node runtime's built-in SQLite module. One
`monitoring.sqlite` database contains `monitoring_partitions`, keyed by
network ID. Separate JSON columns contain the `observations` array and the
`preferences` object. Each observation includes the producer's ID, kind,
observed and collected epoch milliseconds, provenance, freshness, and a JSON
data object. Producers define observation kinds and payload contents.

Each partition retains the first accepted observation for a stable ID while
that ID is retained. Observations read back in ascending observation time.
Equal times preserve input order. The defaults are 30 days and at most 50,000
observations per network. The store accepts a clock and default retention
limits. A numeric `retentionDays` preference overrides the default age and is
truncated to an integer in the range 1–365. The count limit removes the
oldest observation times first. The store prunes on read or mutation, using
observed time and retaining the exact lower time boundary. Preferences
persist outside the observation limits.

Clearing history removes the selected partition's observations and internal
`collectorCoverage` cursor. It increments the internal `historyRevision`,
which starts implicitly at zero. Collectors compare the revision before
accepting observations from work started before a clear. User settings,
watched devices and notes are retained. Enumeration only returns network IDs
with the boolean preference `enabled` set to `true`. The collector still
checks authorization before observing those networks.

## Persistence and upgrades

SQLite serializes app, CLI, and MCP writes sharing a database on the local
filesystem. The store uses `BEGIN IMMEDIATE`, a three-second busy timeout,
full synchronous commits, and one transaction per partition operation. If a
mutation or validation fails, closing the connection rolls the transaction
back. If a writer remains busy past the timeout, the operation fails and the
caller may retry. The in-memory store follows the same partition and retention
rules for tests and synthetic runs.

A dormant read leaves a missing database untouched. The first update creates
the database. On POSIX the store creates the dedicated directory with mode
0700 and the database file with mode 0600. On Windows privacy relies on the
host user's app data ACL.

SQLite's `user_version` records the schema version. Version 1 is the initial
schema and includes the expiring collector lease. The lease contains a random
process owner ID and its expiry. A missing partition starts empty. An invalid row or unsupported
schema version fails the operation. Future migrations must validate the
source schema, preserve preferences, and advance the version in the same
transaction as the data transformation.
