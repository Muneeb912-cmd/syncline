# 0018. Detect offline from transport failures, plus an optional app signal

- **Status:** Accepted
- **Date:** 2026-12-11
- **Source:** [ENGINEERING.md §6, D18](../ENGINEERING.md#6-decision-log-choices-we-had-and-choices-we-made)

## Context

Reachability APIs are unreliable (Wi-Fi with no internet looks online), and NetInfo is a third-party dependency.

## Options

1. Depend on NetInfo.
2. Treat failed requests as offline, and let the app feed `setOnline()` if it has a better signal.

## Decision

Option 2.

## Consequences

- No dependency.
- A failed request is the real proof of being offline.
- Backoff with jitter prevents retry storms.

## Revisit when

—
