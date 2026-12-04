// Loaded by vitest for every test file: `PI_DURABLE_DOCUMENT_RETENTION_MS` sets the document retention of every Session
// that keeps the default. Set it to 0 to exercise immediate eviction.
import { setDefaultDocumentRetention } from "../src/session/session.ts";

const forced = process.env.PI_DURABLE_DOCUMENT_RETENTION_MS;
if (forced !== undefined) setDefaultDocumentRetention(Number(forced));
