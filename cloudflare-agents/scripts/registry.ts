// SPDX-License-Identifier: MIT
/**
 * A registry on this machine with one extension in it, so a test can install
 * the real package with `swamp extension pull` before it is published.
 *
 * @module
 */

/** One packed extension. */
export interface Package {
  name: string;
  version: string;
  archive: Uint8Array<ArrayBuffer>;
}

/** Answers what `swamp extension pull` asks, under `SWAMP_CLUB_URL`. */
export class FakeRegistry {
  readonly #server: Deno.HttpServer<Deno.NetAddr>;
  readonly seen: string[] = [];

  constructor(private readonly extension: Package) {
    this.#server = Deno.serve(
      { hostname: "127.0.0.1", port: 0, onListen: () => {} },
      ({ url }) => this.#answer(decodeURIComponent(new URL(url).pathname)),
    );
  }

  get url(): string {
    return `http://127.0.0.1:${this.#server.addr.port}`;
  }

  async #answer(path: string): Promise<Response> {
    this.seen.push(path);
    const { name, version, archive } = this.extension;
    const base = `/api/v1/extensions/${name}`;
    const detail = { version, publishedAt: new Date().toISOString() };
    switch (path) {
      case base:
      case `${base}/latest`:
        return Response.json({
          ...{ name, latestVersion: version },
          latestVersionDetail: { ...detail, channel: "stable" },
        });
      case `${base}@${version}/checksum`: {
        const digest = await crypto.subtle.digest("SHA-256", archive);
        return Response.json({
          checksum: new Uint8Array(digest).toHex(),
        });
      }
      case `${base}@${version}/download`:
        return Response.redirect(`${this.url}/archive`);
      case "/archive":
        return new Response(archive);
      default:
        return Response.json({ error: "not here" }, { status: 404 });
    }
  }

  [Symbol.asyncDispose](): Promise<void> {
    // A held request never finishes, so do not wait for it.
    void this.#server.shutdown();
    return Promise.resolve();
  }
}
