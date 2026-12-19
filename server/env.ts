import dotenv from 'dotenv';

// Environment bootstrap.
//
// This module is imported as the FIRST import of server.ts and server/store.ts
// so that `dotenv.config()` runs before any module body reads process.env.
// Static imports evaluate before the importing module's body in ES modules,
// and a module's own imports evaluate before its own side effects, so placing
// the side-effect import at the top of both entry chains guarantees that a
// local .env file is loaded before database initialization (store.ts starts
// PostgreSQL hydration at module evaluation).
//
// In production (Render / Cloud Run) variables are injected into the process
// environment directly and dotenv is a no-op, so this never overrides real
// configuration. dotenv only fills variables that are NOT already set.
dotenv.config();
