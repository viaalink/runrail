// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

/**
 * Optional Node.js / Bun `node:crypto` adapter for the Runrail crypto seam.
 *
 * Kept strictly outside the browser-safe core (`src/index.ts`) so browser bundles
 * never import `node:crypto`.
 */

import { createHash, createHmac } from "node:crypto";
import { setCryptoAdapter, type CryptoAdapter } from "./crypto.ts";

export const nodeCryptoAdapter: CryptoAdapter = {
  async sha256Hex(bytes: Uint8Array): Promise<string> {
    return createHash("sha256").update(bytes).digest("hex");
  },
  async hmacSha256Hex(key: Uint8Array, bytes: Uint8Array): Promise<string> {
    return createHmac("sha256", key).update(bytes).digest("hex");
  },
};

export function useNodeCrypto(): void {
  setCryptoAdapter(nodeCryptoAdapter);
}
