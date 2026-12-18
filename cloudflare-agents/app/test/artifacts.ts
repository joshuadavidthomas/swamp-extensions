// SPDX-License-Identifier: MIT
/** A fake Artifacts binding over the test Git server. @module */
import { inject } from "vitest";

/** The Git server's token. */
export const GIT_TOKEN = inject("gitToken");

/** A token the fake Artifacts binding minted. */
export interface MintedToken {
  repo: string;
  scope: "read" | "write";
  ttl: number | undefined;
  token: string;
}

/** The Artifacts binding, over the test Git server. */
export class ArtifactsFake implements Artifacts {
  readonly remotes = new Map<string, string>();
  readonly tokens: MintedToken[] = [];
  readonly tokenFor = new Map<string, string>();

  register(repo: string, remote: string): void {
    this.remotes.set(repo, remote);
  }

  get(name: string): Promise<ArtifactsRepo> {
    const remote = this.remotes.get(name);
    if (remote === undefined) {
      return Promise.reject(
        Object.assign(new Error(`No repo ${name}`), { code: "NOT_FOUND" }),
      );
    }
    const token = this.tokenFor.get(name) ?? GIT_TOKEN;
    const now = new Date().toISOString();
    return Promise.resolve({
      info: () =>
        Promise.resolve({
          id: name,
          name,
          description: null,
          defaultBranch: "main",
          createdAt: now,
          updatedAt: now,
          lastPushAt: null,
          source: null,
          readOnly: false,
          remote,
        }),
      createToken: (scope = "write", ttl) => {
        this.tokens.push({ repo: name, scope, ttl, token });
        return Promise.resolve({
          id: `${name}-${this.tokens.length}`,
          plaintext: token,
          scope,
          expiresAt: new Date(Date.now() + (ttl ?? 0) * 1_000).toISOString(),
        });
      },
      listTokens: () => Promise.resolve({ tokens: [], total: 0 }),
      revokeToken: () => Promise.resolve(false),
      readBlob: () => Promise.resolve(null),
      readTree: () => Promise.resolve(null),
      readCommit: () => Promise.resolve(null),
      readFile: () => Promise.resolve(null),
      log: () => Promise.resolve([]),
      fork: () => Promise.reject(new Error("Not used")),
      [Symbol.dispose]: () => {},
    });
  }

  create(): Promise<ArtifactsCreateRepoResult> {
    return Promise.reject(new Error("Not used"));
  }
  import(): Promise<ArtifactsCreateRepoResult> {
    return Promise.reject(new Error("Not used"));
  }
  list(): Promise<ArtifactsRepoListResult> {
    return Promise.resolve({ repos: [], total: 0 });
  }
  delete(): Promise<boolean> {
    return Promise.resolve(false);
  }
}

/** The fake Artifacts namespace that tests' code runs get. */
export const ARTIFACTS = new ArtifactsFake();
