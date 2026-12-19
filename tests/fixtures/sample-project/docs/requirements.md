---
type: requirements
---
# Requirements

## REQ-001: Idle sessions expire
A signed-in person who does nothing for thirty minutes must be logged out automatically, and any activity resets that countdown.

## REQ-002: Credential exchange
Users authenticate with a password and receive a cookie that scripts in the browser cannot read.

## REQ-003: Audit trail
Every sign-in and sign-out is written to an append-only audit log with a timestamp.
