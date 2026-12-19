---
status: accepted
date: 2026-03-02
constrains: [[architecture#Session storage]]
informed-by: research/key-rotation.md
---
# ADR-001: Keep sessions server-side

## Context
We need revocable sessions. Self-contained bearer tokens cannot be revoked before they expire.

## Decision
Session state lives in a server-side store keyed by an opaque identifier. The cookie only carries a signed identifier.

## Consequences
Every request needs a store lookup. The in-memory store is for development only.
