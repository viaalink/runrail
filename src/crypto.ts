// SPDX-FileCopyrightText: Copyright 2026 Kelvin R. Wuite / Viaalink
//
// SPDX-License-Identifier: MIT

/**
 * Browser-safe crypto seam for Runrail core.
 *
 * Uses WebCrypto (`globalThis.crypto.subtle` + `globalThis.crypto.randomUUID`),
 * `Uint8Array`, `TextEncoder`, and pure-TypeScript constant-time comparison so the
 * core bundles for static browser pages (including `CSP connect-src 'none'`) with
 * zero `node:*` imports and zero Node-only globals.
 */

const UTF8_ENCODER = new TextEncoder();

export interface CryptoAdapter {
  sha256Hex(bytes: Uint8Array): Promise<string>;
  hmacSha256Hex(key: Uint8Array, bytes: Uint8Array): Promise<string>;
}

export function utf8Bytes(input: string): Uint8Array {
  return UTF8_ENCODER.encode(input);
}

export function utf8ByteLength(input: string): number {
  return UTF8_ENCODER.encode(input).length;
}

export function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    out += bytes[i]!.toString(16).padStart(2, "0");
  }
  return out;
}

/**
 * Pure-TypeScript constant-time byte comparison (XOR over all bytes without early return).
 */
export function timingSafeEqualBytes(a: Uint8Array, b: Uint8Array): boolean {
  const maxLen = Math.max(a.length, b.length);
  let diff = a.length ^ b.length;
  for (let i = 0; i < maxLen; i++) {
    diff |= (a[i] ?? 0) ^ (b[i] ?? 0);
  }
  return diff === 0;
}

export function randomUuid(): string {
  const cryptoObj = globalThis.crypto;
  if (!cryptoObj || typeof cryptoObj.randomUUID !== "function") {
    throw new Error("WebCrypto globalThis.crypto.randomUUID() is unavailable in this environment.");
  }
  return cryptoObj.randomUUID();
}

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new ArrayBuffer(bytes.byteLength);
  new Uint8Array(copy).set(bytes);
  return copy;
}

export const webCryptoAdapter: CryptoAdapter = {
  async sha256Hex(bytes: Uint8Array): Promise<string> {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) {
      throw new Error("WebCrypto globalThis.crypto.subtle is unavailable in this environment.");
    }
    const digest = await subtle.digest("SHA-256", toArrayBuffer(bytes));
    return bytesToHex(new Uint8Array(digest));
  },

  async hmacSha256Hex(key: Uint8Array, bytes: Uint8Array): Promise<string> {
    const subtle = globalThis.crypto?.subtle;
    if (!subtle) {
      throw new Error("WebCrypto globalThis.crypto.subtle is unavailable in this environment.");
    }
    // W3C WebCrypto rejects 0-byte raw HMAC keys; RFC 2104 defines an empty key as
    // zero-padded to the SHA-256 block size (64 bytes), producing byte-identical MACs.
    const effectiveKey = key.byteLength === 0 ? new Uint8Array(64) : key;
    const cryptoKey = await subtle.importKey(
      "raw",
      toArrayBuffer(effectiveKey),
      { name: "HMAC", hash: "SHA-256" },
      false,
      ["sign"],
    );
    const sig = await subtle.sign("HMAC", cryptoKey, toArrayBuffer(bytes));
    return bytesToHex(new Uint8Array(sig));
  },
};

let activeCryptoAdapter: CryptoAdapter = webCryptoAdapter;

export function getCryptoAdapter(): CryptoAdapter {
  return activeCryptoAdapter;
}

export function setCryptoAdapter(adapter: CryptoAdapter): void {
  activeCryptoAdapter = adapter;
}

export function resetCryptoAdapter(): void {
  activeCryptoAdapter = webCryptoAdapter;
}
