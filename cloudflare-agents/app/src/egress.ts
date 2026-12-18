// SPDX-License-Identifier: MIT
/**
 * The only way out of the agents' containers, unless they are given the
 * Internet: the model's own API. The SDK's egress adds the key outside the
 * container. This lets through only what the agents need, so a program in the
 * container cannot use the key for anything else, such as the account's files.
 *
 * @module
 */
import {
  ContainerEgress,
  type ContainerEgressProps,
} from "agents/harness/container";

/** Requests that each placeholder host of the SDK's presets may get. */
interface AllowedHosts {
  readonly [host: string]: readonly string[] | undefined;
}

/** Placeholder hosts of the SDK's presets, with the requests each may get. */
const ALLOWED: AllowedHosts = {
  "anthropic.harness.internal": [
    "POST /v1/messages",
    "POST /v1/messages/count_tokens",
  ],
  "openai.harness.internal": [
    "POST /responses",
    "POST /responses/compact",
    "GET /models",
  ],
};

export class ModelEgress extends ContainerEgress {
  override async fetch(request: Request): Promise<Response> {
    const { hostname, pathname } = new URL(request.url);
    const wanted = `${request.method} ${pathname}`;
    if (!ALLOWED[hostname]?.includes(wanted)) {
      await request.body?.cancel();
      return Response.json(
        { error: { message: `The app does not pass on ${wanted}.` } },
        { status: 403 },
      );
    }
    return await super.fetch(request);
  }
}

const LOCAL = /^https:\/\/(127\.0\.0\.1|localhost)[:/]/;

/**
 * The egress for a harness. The SDK takes only https addresses, so one on this
 * machine, which only development allows, is turned back here.
 */
export const egressOf = (
  bind: (init: { props: ContainerEgressProps }) => Fetcher,
  allowLocal: boolean,
) =>
({ props: { routes } }: { props: ContainerEgressProps }): Fetcher =>
  bind({
    props: {
      routes: routes.map((route) => ({
        ...route,
        upstream: allowLocal && LOCAL.test(route.upstream)
          ? route.upstream.replace("https:", "http:")
          : route.upstream,
      })),
    },
  });
