import {
  assertEquals,
  assertRejects,
  assertThrows,
} from "jsr:@std/assert@1.0.15";
import {
  laneOf,
  privateAddress,
  publicAddresses,
  publicUrl,
  session,
  textOf,
  wire,
} from "../../../_shared/http.ts";
import { choose, guardOn, page } from "../../../_shared/html.ts";

const { signal } = new AbortController();
type Request = Parameters<typeof wire.send>[0];

/** Answer each request from here instead of the web, and keep what was asked. */
async function answering(
  answer: (request: Request) => {
    status?: number;
    headers?: Record<string, string | string[] | undefined>;
    body?: string;
  },
  run: (asked: Request[]) => Promise<void>,
) {
  const real = wire.send;
  const asked: Request[] = [];
  wire.send = (request) => {
    asked.push(request);
    const { status = 200, headers = {}, body = "" } = answer(request);
    return Promise.resolve({
      status,
      headers,
      bytes: new TextEncoder().encode(body),
    });
  };
  try {
    await run(asked);
  } finally {
    wire.send = real;
  }
}

Deno.test("addresses on this computer or a private network are refused", () => {
  for (
    const ip of [
      "127.0.0.1",
      "10.1.2.3",
      "172.16.0.1",
      "172.31.255.255",
      "192.168.1.1",
      "169.254.169.254",
      "100.64.0.1",
      "0.0.0.0",
      "224.0.0.1",
      "255.255.255.255",
      "::1",
      "::",
      "::ffff:127.0.0.1",
      "fc00::1",
      "fe80::1",
      "2002:7f00:1::",
      "2001:db8::1",
    ]
  ) assertEquals([ip, privateAddress(ip)], [ip, true]);
  for (
    const ip of ["8.8.8.8", "172.32.0.1", "100.128.0.1", "2606:4700::1111"]
  ) assertEquals([ip, privateAddress(ip)], [ip, false]);
});

Deno.test("only public http and https addresses are taken, however they are written", () => {
  for (
    const url of [
      "file:///etc/passwd",
      "ftp://example.org/",
      "data:text/plain,hi",
      "http://localhost/",
      "http://localhost./",
      "http://printer/",
      "http://nas.local/",
      "http://db.internal/",
      "http://127.1/",
      "http://2130706433/",
      "http://0x7f.0.0.1/",
      "http://[::1]/",
      "http://[::ffff:7f00:1]/",
      "http://me:secret@example.org/",
      "not an address",
    ]
  ) assertThrows(() => publicUrl(url), Error, "", url);
  assertEquals(publicUrl("https://example.org/a?b=1").host, "example.org");
  assertEquals(publicUrl("http://[2606:4700::1111]/").protocol, "http:");
});

Deno.test("a public name that leads to a private address is refused", async () => {
  const at = (...ips: string[]) => () =>
    Promise.resolve(ips.map((address) => ({ address, family: 4 })));
  await publicAddresses("example.org", at("93.184.216.34"));
  await assertRejects(
    () => publicAddresses("example.org", at("93.184.216.34", "10.0.0.5")),
    Error,
    "private network",
  );
  await assertRejects(() => publicAddresses("example.org", at()));
});

Deno.test("every redirect is checked before it is followed", async () => {
  for (
    const location of [
      "http://169.254.169.254/latest/meta-data/",
      "//localhost/",
      "file:///etc/passwd",
    ]
  ) {
    await answering(
      () => ({ status: 302, headers: { location } }),
      async (asked) => {
        await assertRejects(() => session(signal)("https://example.org/"));
        assertEquals(asked.length, 1);
      },
    );
  }
  await answering(
    () => ({ status: 302, headers: { location: "/again" } }),
    async () => {
      await assertRejects(
        () => session(signal)("https://example.org/"),
        Error,
        "kept sending us on",
      );
    },
  );
});

Deno.test("cookies go back to the site that set them, and a key to nobody else", async () => {
  await answering(
    ({ url }) => {
      if (url.pathname === "/form") {
        return { headers: { "set-cookie": ["a=1; Path=/", "b=2; HttpOnly"] } };
      }
      if (url.pathname === "/post") {
        return {
          status: 302,
          headers: { location: "https://files.example.net/x" },
        };
      }
      return { body: "done" };
    },
    async (asked) => {
      const ask = session(signal);
      await ask("https://example.org/form");
      const reply = await ask("https://example.org/post", {
        form: { name: "A & B", place: "KING CO" },
        headers: { "x-api-key": "secret" },
      });
      assertEquals(textOf(reply), "done");
      assertEquals(reply.url.href, "https://files.example.net/x");
      const [, post, file] = asked;
      assertEquals(post.headers.cookie, "a=1; b=2");
      assertEquals(post.body, "name=A+%26+B&place=KING+CO");
      assertEquals(post.headers["x-api-key"], "secret");
      // After a 302 a form isn't sent again.
      assertEquals(file.body, undefined);
      assertEquals(
        [file.headers.cookie, file.headers["x-api-key"]],
        [undefined, undefined],
      );
    },
  );
});

Deno.test("a refusal is an error that says who refused", async () => {
  await answering(() => ({ status: 429 }), async () => {
    const reply = await session(signal)("https://example.org/");
    assertThrows(() => textOf(reply), Error, "example.org refused with 429");
  });
});

Deno.test("a host's name can be part of a data name", () => {
  assertEquals(laneOf("https://a-b.example.org/x"), "a-b_example_org");
  assertEquals(laneOf("http://example.org:8080/x"), "example_org__8080");
});

Deno.test("a check for robots is seen even when the site says all is well", () => {
  const html = (title: string, body: string) =>
    `<html><head><title>${title}</title></head><body>${body}</body></html>`;
  const long = "<p>An index of wills. Sign in to save your searches.</p>"
    .repeat(20);
  assertEquals(
    guardOn(html("Making sure you're not a bot!", long)),
    "The site said: not a bot",
  );
  assertEquals(
    guardOn(html("Request Rejected", "Support ID 1")),
    "The site said: Request Rejected",
  );
  assertEquals(guardOn(html("Archive", "Please sign in")) !== null, true);
  assertEquals(guardOn(html("Archive", long)), null);
});

Deno.test("a county the site doesn't list is an error, never an empty search", () => {
  const form = page(
    `<select name="place"><option value="All">All Counties</option>
     <option value="7">ADAMS CO</option><option value="8">St. Louis</option>
     <option value="9">St. Louis City</option></select>`,
  );
  assertEquals(choose(form, "place", "Adams County"), "7");
  assertEquals(choose(form, "place", "st louis"), "8");
  assertEquals(choose(form, "place", "St. Louis City"), "9");
  assertThrows(() => choose(form, "place", "Nowhere"), Error, "ADAMS CO");
  assertThrows(() => choose(form, "gone", "Adams"), Error, "no longer has");
});
