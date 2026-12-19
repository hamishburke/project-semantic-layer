# Architecture

## Overview
The service is split into an HTTP layer (`handleLogin`), an authentication core and pluggable storage.

## Session storage
Sessions are persisted through the `SessionStore` interface. See [[ADR-001-session-storage]] for why state is kept on the server.

## Token signing
Cookies carry an identifier plus a message authentication code. Keys can be replaced without logging everyone out, because verification accepts the previous key for a while.
