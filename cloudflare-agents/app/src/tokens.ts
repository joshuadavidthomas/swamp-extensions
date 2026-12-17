// SPDX-License-Identifier: MIT
/**
 * Git tokens of unfinished operations. Storage keeps old pages after a delete
 * and can be rolled back for 30 days, so a token is stored encrypted, with a key
 * made from the app's own secret.
 *
 * @module
 */

const PREFIX = "token:";

interface Sealed {
  iv: Uint8Array<ArrayBuffer>;
  data: ArrayBuffer;
}

const encode = (text: string) => new TextEncoder().encode(text);

export class TokenStore {
  constructor(
    private readonly kv: DurableObjectStorage["kv"],
    private readonly secret: string | undefined,
  ) {}

  /** Encrypt a token. Storing it is a separate step that cannot be cut off. */
  async seal(operationId: string, token: string): Promise<Sealed> {
    const iv = crypto.getRandomValues(new Uint8Array(12));
    const data = await crypto.subtle.encrypt(
      { name: "AES-GCM", iv, additionalData: encode(operationId) },
      await this.#key(),
      encode(token),
    );
    return { iv, data };
  }

  put(operationId: string, sealed: Sealed): void {
    this.kv.put(PREFIX + operationId, sealed);
  }

  /** The token, unless it is gone or the app's secret has changed since. */
  async get(operationId: string): Promise<string | undefined> {
    const sealed = this.kv.get<Sealed>(PREFIX + operationId);
    if (!sealed) return undefined;
    try {
      const { iv, data } = sealed;
      const token = await crypto.subtle.decrypt(
        { name: "AES-GCM", iv, additionalData: encode(operationId) },
        await this.#key(),
        data,
      );
      return new TextDecoder().decode(token);
    } catch {
      return undefined;
    }
  }

  delete(operationId: string): void {
    this.kv.delete(PREFIX + operationId);
  }

  async #key(): Promise<CryptoKey> {
    const secret = await crypto.subtle.importKey(
      "raw",
      encode(this.secret ?? ""),
      "HKDF",
      false,
      ["deriveKey"],
    );
    return await crypto.subtle.deriveKey(
      {
        name: "HKDF",
        hash: "SHA-256",
        salt: new Uint8Array(),
        info: encode("swamp-agents git token"),
      },
      secret,
      { name: "AES-GCM", length: 256 },
      false,
      ["encrypt", "decrypt"],
    );
  }
}
