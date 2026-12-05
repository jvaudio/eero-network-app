# Local monitoring storage

The monitoring store is local to the host. The host supplies a dedicated,
private directory under its app data path and authorizes each network ID before
opening that partition. Synthetic sources use memory or a dedicated synthetic
directory. Collectors supply normalized observations and stable IDs. They
exclude credentials and raw provider payloads.

## Version 1

Each network uses one JSON document named after the SHA-256 digest of its
network ID. The envelope contains `version: 1` and a `partition` object.
The partition has an `observations` array and a separate `preferences`
object. A single document commits both fields together. Observations include
the producer's ID, kind, observed and collected epoch milliseconds, provenance,
freshness, and a JSON data object. Observation kinds and payload contents are
defined by the producers.

Each partition retains the first accepted observation for a stable ID while that
ID is retained. Observations read back in ascending observation time. Equal
times preserve input order. The defaults are 30 days and at most 50,000
observations per network. The store accepts a clock and default retention limits.
An individual network's numeric `retentionDays` preference overrides the
default age and is truncated to an integer in the range 1–365. The count limit
removes the oldest observation times first. The store prunes on read or
mutation, using observed time and retaining the exact lower time boundary.
Preferences persist outside the observation limits.

Clearing history removes the selected partition's observations and internal
`collectorCoverage` cursor. It increments that partition's internal
`historyRevision`, which starts implicitly at zero. Collectors compare the
revision before accepting observations from work started before a clear.
User settings, watched devices and notes are retained.

## Persistence and upgrades

The store serializes same-file transactions within one Node process. The host
must ensure a single process owns a monitoring directory and route other
durable writers through that owner. Multiple instances using the same resolved
path in that process share the queue. File writes flush a private temporary
file and replace the partition using a same-directory rename. On POSIX the
store creates the dedicated directory with mode 0700 and each file with 0600.
On Windows file privacy relies on the host user's app data ACL.

A missing partition starts empty. Version 1 is the initial schema and has no
older format to import. An invalid document or unsupported version fails the
operation and leaves the file available for recovery. A future migration must
decode and validate the source version, transform the complete partition,
preserve preferences, and replace the file atomically only after validating the
target schema. A stale temporary file left after a stopped process has no
effect on reads.
