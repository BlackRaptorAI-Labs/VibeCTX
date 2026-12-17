import { writeFileSync } from "node:fs";
import { consentPath } from "../../src/consent.js";

/** Writes the record 0.3.1 saved after a cancel, a timeout, a client that could not ask
 *  (`fallback`) or a first online CLI command (`cli`). The current version saves only an
 *  explicit answer and reads this record as no answer. */
export function writeLegacyDisclosed(via: "fallback" | "cli"): void {
  writeFileSync(consentPath(), JSON.stringify({ schemaVersion: 1, network: "disclosed", decidedAt: new Date().toISOString(), via }), { mode: 0o600 });
}
