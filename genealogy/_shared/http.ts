import { lookup } from "node:dns";
import http from "node:http";
import https from "node:https";
import { isIP } from "node:net";
import { brotliDecompressSync, gunzipSync, inflateSync } from "node:zlib";

/** Says what we do and not who we are. */
const AGENT = "Mozilla/5.0 (compatible; family-history-research/1.0)";
const MOST_BYTES = 150_000_000;
const MOST_HOPS = 6;

/** Ours, our network's or nobody's. Only addresses on the open internet pass. */
export function privateAddress(ip: string): boolean {
  if (isIP(ip) === 4) {
    const [a, b, c] = ip.split(".").map(Number);
    return a === 0 || a === 10 || a === 127 || a >= 224 ||
      a === 100 && b >= 64 && b < 128 ||
      a === 169 && b === 254 ||
      a === 172 && b >= 16 && b < 32 ||
      a === 192 && (b === 168 || b === 0 && (c === 0 || c === 2)) ||
      a === 198 && (b === 18 || b === 19 || b === 51 && c === 100) ||
      a === 203 && b === 0 && c === 113;
  }
  // Public IPv6 is 2000::/3. Teredo, 6to4 and the examples in it can hide or
  // stand for something else.
  const [first, second] = ip.toLowerCase().split(":");
  const start = parseInt(first || "0", 16);
  const next = parseInt(second || "0", 16);
  return !(start >= 0x2000 && start < 0x4000) || start === 0x2002 ||
    start === 0x2001 && (next === 0 || next === 0xdb8);
}

/** The address, if it could be a public web page. Its host isn't looked up yet. */
export function publicUrl(address: string, from?: URL): URL {
  const url = new URL(address, from);
  const no = (why: string) => new Error(`${url.origin} is refused: ${why}.`);
  if (url.protocol !== "http:" && url.protocol !== "https:") {
    throw new Error(`Only http and https pages, not ${url.protocol}`);
  }
  if (url.username || url.password) throw no("it has a sign-in in it");
  const host = url.hostname.replace(/^\[|\]$|\.$/g, "");
  const local = isIP(host)
    ? privateAddress(host)
    : !host.includes(".") || /\.(local|localhost|internal|home\.arpa)$/.test(
      host,
    );
  if (local) throw no("it is on this computer or a private network");
  return url;
}

type Address = { address: string; family: number };
const resolve = (host: string) =>
  new Promise<Address[]>((done, stop) =>
    lookup(host, { all: true }, (error, found) => {
      if (error) stop(new Error(`${host} can't be found: ${error.message}`));
      else done(found as Address[]);
    })
  );
/** Where a host really is. One private address is enough to refuse it. */
export async function publicAddresses(
  host: string,
  find = resolve,
): Promise<Address[]> {
  const found = await find(host);
  if (found.length === 0 || found.some((a) => privateAddress(a.address))) {
    throw new Error(
      `${host} is refused: it is on this computer or a private network.`,
    );
  }
  return found;
}

export type Reply = {
  status: number;
  /** Where it was in the end, after any redirects. */
  url: URL;
  type: string;
  bytes: Uint8Array<ArrayBuffer>;
};
type Hop = {
  status: number;
  headers: Record<string, string | string[] | undefined>;
  bytes: Uint8Array<ArrayBuffer>;
};
type HeaderMap = Record<string, string>;
type Request = {
  url: URL;
  headers: HeaderMap;
  body?: string;
  signal: AbortSignal;
};

const unpack = new Map<string, typeof gunzipSync>([
  ["gzip", gunzipSync],
  ["deflate", inflateSync],
  ["br", brotliDecompressSync],
]);

/**
 * One request, with no redirects followed. The address we checked is the one we
 * connect to, so a name can't change its mind in between.
 */
function send({ url, headers, body, signal }: Request): Promise<Hop> {
  return new Promise((done, stop) => {
    const request = (url.protocol === "https:" ? https : http).request(url, {
      method: body === undefined ? "GET" : "POST",
      headers,
      // deno-lint-ignore no-explicit-any
      lookup: (host: string, options: any, answer: any) =>
        publicAddresses(host).then(
          (found) =>
            options.all
              ? answer(null, found)
              : answer(null, found[0].address, found[0].family),
          (error) => answer(error),
        ),
    }, (response) => {
      const parts: Uint8Array[] = [];
      let size = 0;
      response.on("data", (part: Uint8Array) => {
        size += part.length;
        if (size > MOST_BYTES) {
          request.destroy(new Error(`${url.host} sent too large a file`));
        } else parts.push(part);
      });
      response.on("error", stop);
      response.on("end", () => {
        try {
          const whole = new Uint8Array(size);
          let at = 0;
          for (const part of parts) {
            whole.set(part, at);
            at += part.length;
          }
          const encoding = String(response.headers["content-encoding"] ?? "")
            .trim()
            .toLowerCase();
          const packed = unpack.get(encoding);
          done({
            status: response.statusCode ?? 0,
            headers: response.headers,
            bytes: packed !== undefined && size > 0
              ? new Uint8Array(packed(whole, { maxOutputLength: MOST_BYTES }))
              : whole,
          });
        } catch (error) {
          stop(error);
        }
      });
    });
    const abort = () => request.destroy(signal.reason);
    signal.addEventListener("abort", abort, { once: true });
    request.on("close", () => signal.removeEventListener("abort", abort));
    request.on(
      "error",
      (error: Error) =>
        stop(
          /certificate/i.test(error.message)
            ? new Error(
              `${url.host} has a certificate we can't check. A browser may manage`,
            )
            : error,
        ),
    );
    request.end(body);
  });
}
/** Tests put their own answers here. */
export const wire = { send };

export type Form = Record<string, string>;
export type Ask = (
  address: string | URL,
  options?: {
    /** Sent as a form is. Without it the page is only fetched. */
    form?: Form;
    headers?: Record<string, string>;
    seconds?: number;
  },
) => Promise<Reply>;

function headerLines(value: string | string[] | undefined): string[] {
  if (!value) return [];
  return Array.isArray(value) ? value : [value];
}

/**
 * Ask a site for pages, keeping its cookies between them as a browser would.
 * Every redirect is checked like the first address. `arriving` hears of each new
 * host a redirect leads to before we ask it for anything.
 */
export function session(
  signal: AbortSignal,
  arriving: (url: URL) => Promise<void> = () => Promise.resolve(),
): Ask {
  const cookies = new Map<string, Map<string, string>>();
  return async (address, { form, headers = {}, seconds = 60 } = {}) => {
    const all = AbortSignal.any([signal, AbortSignal.timeout(seconds * 1000)]);
    let url = publicUrl(String(address));
    const first = url.host;
    let body = form && new URLSearchParams(form).toString();
    for (let hop = 0; hop < MOST_HOPS; hop++) {
      const jar = cookies.get(url.host) ?? new Map<string, string>();
      cookies.set(url.host, jar);
      const reqHeaders: HeaderMap = {
        "user-agent": AGENT,
        accept: "*/*",
        "accept-encoding": "gzip, br",
      };
      // A key goes only to the site it is for.
      if (url.host === first) Object.assign(reqHeaders, headers);
      if (body !== undefined) {
        reqHeaders["content-type"] = "application/x-www-form-urlencoded";
        reqHeaders["content-length"] = String(
          new TextEncoder().encode(body).length,
        );
      }
      if (jar.size > 0) {
        reqHeaders.cookie = [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
      }
      const sent = await wire.send({
        url,
        signal: all,
        body,
        headers: reqHeaders,
      });
      for (const line of headerLines(sent.headers["set-cookie"])) {
        const [, name, value] = /^([^=;]+)=([^;]*)/.exec(line) ?? [];
        if (name) jar.set(name.trim(), value);
      }
      const to = sent.headers.location;
      if (sent.status < 300 || sent.status >= 400 || !to) {
        return {
          status: sent.status,
          url,
          type: String(sent.headers["content-type"] ?? ""),
          bytes: sent.bytes,
        };
      }
      const next = publicUrl(String(to), url);
      if (next.host !== url.host) await arriving(next);
      url = next;
      if (sent.status < 307) body = undefined;
    }
    throw new Error(`${first} kept sending us on to another page`);
  };
}

/** What a site answered when it won't have us. Null for anything else. */
export const refusal = ({ status, url }: Pick<Reply, "status" | "url">) =>
  [401, 403, 429].includes(status)
    ? `${url.host} refused with ${status}`
    : null;

/** The words of a page we need. A refusal is an error that says so. */
export function textOf(reply: Reply): string {
  const refused = refusal(reply);
  if (refused) throw new Error(refused);
  if (reply.status !== 200) {
    throw new Error(`${reply.url.host} returned ${reply.status}`);
  }
  return decode(reply);
}
/** The words of any page, whatever its status. */
export function decode(reply: Reply): string {
  const named = /charset=["']?([\w-]+)/i.exec(reply.type)?.[1];
  let decoder = new TextDecoder();
  try {
    if (named) decoder = new TextDecoder(named);
  } catch {
    // A made-up name. Nearly every page is UTF-8.
  }
  return decoder.decode(reply.bytes);
}

/** A host as part of a data name. Dots stay apart from dashes. */
export const laneOf = (address: string | URL) =>
  new URL(address).host.replaceAll(".", "_").replaceAll(":", "__");
