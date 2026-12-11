#!/usr/bin/env node
// Backward-compatible CLI forwarding shim; canonical binary is bin/agy-relay.mjs.
// Shares the exact same single physical data root (no split-brain).
import './agy-relay.mjs';
