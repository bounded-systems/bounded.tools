import { describe, test, expect, beforeAll } from "bun:test";
import sodium from "libsodium-wrappers";
import { CaptureDO, handleSecretCapture, parseTarget, seal, sealForm } from "./secret-capture";

// What must hold, and fails silently if it does not:
// - the sealed bytes open with libsodium's crypto_box_seal_open (what GitHub runs);
// - nothing stored or handed out contains the plaintext;
// - a ticket takes one write and gives one claim.

let pk: Uint8Array;
let sk: Uint8Array;
beforeAll(async () => {
  await sodium.ready;
  const kp = sodium.crypto_box_keypair();
  pk = kp.publicKey;
  sk = kp.privateKey;
});

const b64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));
const unb64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const TICKET = "AbCdEfGhIjKlMnOpQrStUv01";

const query = (over: Record<string, string> = {}) =>
  new URLSearchParams({
    t: TICKET,
    repo: "bounded-systems/infra",
    env: "deadman-deploy",
    key_id: "3380204578043523366",
    key: b64(pk),
    names: "RESEND_API_KEY,ALERT_TO",
    ...over,
  });

/** An in-memory stand-in for the Durable Object namespace: one CaptureDO per
 *  name, over a Map-backed storage with the calls CaptureDO uses. */
function fakeNamespace() {
  const objects = new Map<string, CaptureDO>();
  const stores = new Map<string, Map<string, unknown>>();
  const ns = {
    idFromName: (n: string) => n,
    get(id: string) {
      if (!objects.has(id)) {
        const m = new Map<string, unknown>();
        stores.set(id, m);
        const storage = {
          get: async (k: string) => m.get(k),
          put: async (k: string, v: unknown) => void m.set(k, v),
          setAlarm: async () => {},
          deleteAll: async () => m.clear(),
        };
        objects.set(id, new CaptureDO({ storage } as never));
      }
      const o = objects.get(id)!;
      return { fetch: (u: string, init?: RequestInit) => o.fetch(new Request(u, init)) };
    },
  };
  return { ns: ns as unknown as DurableObjectNamespace, stores };
}

const submit = (ns: DurableObjectNamespace, q: URLSearchParams, values: Record<string, string>) => {
  const body = new URLSearchParams(Object.entries(values).map(([k, v]): [string, string] => [`v_${k}`, v]));
  const url = new URL(`https://hooks.bounded.tools/secret-capture?${q}`);
  return handleSecretCapture(
    new Request(url.href, { method: "POST", body, headers: { "content-type": "application/x-www-form-urlencoded" } }),
    url,
    ns,
  );
};

const claim = (ns: DurableObjectNamespace, t = TICKET) => {
  const url = new URL(`https://hooks.bounded.tools/secret-capture/claim?t=${t}`);
  return handleSecretCapture(new Request(url.href, { method: "POST" }), url, ns);
};

describe("seal", () => {
  test("opens with libsodium crypto_box_seal_open, the construction GitHub uses", () => {
    const msg = new TextEncoder().encode("re_live_example_value");
    const opened = sodium.crypto_box_seal_open(seal(msg, pk), pk, sk);
    expect(new TextDecoder().decode(opened)).toBe("re_live_example_value");
  });

  test("a fresh ephemeral key each time", () => {
    const msg = new TextEncoder().encode("same");
    expect(b64(seal(msg, pk))).not.toBe(b64(seal(msg, pk)));
  });
});

describe("parseTarget", () => {
  test("accepts the shape an apply script prints", () => {
    const t = parseTarget(query());
    expect(typeof t).toBe("object");
    if (typeof t === "object") expect(t.names).toEqual(["RESEND_API_KEY", "ALERT_TO"]);
  });

  test.each([
    [{ t: "short" }, "ticket"],
    [{ repo: "someone-else/infra" }, "not one this page seals for"],
    [{ repo: "bounded-systems/../x" }, "owner/name"],
    [{ env: "deadman deploy" }, "environment"],
    [{ key_id: "abc" }, "key_id"],
    [{ key: b64(new Uint8Array(16)) }, "32-byte"],
    [{ names: "" }, "names"],
    [{ names: "lower_case" }, "bad secret name"],
    [{ names: "GITHUB_TOKEN" }, "bad secret name"],
    [{ names: "A,A" }, "repeat"],
  ])("refuses %p", (over, why) => {
    const t = parseTarget(query(over as Record<string, string>));
    expect(typeof t).toBe("string");
    expect(t as string).toContain(why);
  });
});

describe("sealForm", () => {
  test("refuses an empty value instead of sealing it", () => {
    const t = parseTarget(query());
    if (typeof t === "string") throw new Error(t);
    const f = new FormData();
    f.set("v_RESEND_API_KEY", "x");
    f.set("v_ALERT_TO", "   ");
    expect(sealForm(t, f, new Date())).toBe("ALERT_TO is empty");
  });
});

describe("the capture round trip", () => {
  test("GET renders one password field per name and posts back to itself", async () => {
    const { ns } = fakeNamespace();
    const url = new URL(`https://hooks.bounded.tools/secret-capture?${query()}`);
    const html = await (await handleSecretCapture(new Request(url.href), url, ns)).text();
    expect(html).toContain('name="v_RESEND_API_KEY" type="password"');
    expect(html).toContain('name="v_ALERT_TO" type="password"');
    expect(html).toContain('<form method="post" action="/secret-capture?');
    expect(html).toContain("deadman-deploy");
  });

  test("stores only sealed values, claims once, and the claim opens with the repo key", async () => {
    const { ns, stores } = fakeNamespace();
    const secret = "re_live_DO_NOT_STORE_ME";
    const res = await submit(ns, query(), { RESEND_API_KEY: secret, ALERT_TO: "alerts@example.invalid" });
    expect(res.status).toBe(200);

    // Nothing at rest carries the plaintext.
    const atRest = JSON.stringify([...stores.get(TICKET)!.values()]);
    expect(atRest).not.toContain(secret);
    expect(atRest).not.toContain("alerts@example.invalid");

    const first = await claim(ns);
    expect(first.status).toBe(200);
    const rec = (await first.json()) as { repo: string; env: string; key_id: string; sealed: Record<string, string> };
    expect(rec.repo).toBe("bounded-systems/infra");
    expect(rec.env).toBe("deadman-deploy");
    expect(rec.key_id).toBe("3380204578043523366");
    expect(new TextDecoder().decode(sodium.crypto_box_seal_open(unb64(rec.sealed.RESEND_API_KEY), pk, sk))).toBe(secret);

    // One claim.
    expect((await claim(ns)).status).toBe(404);
    // And the spent ticket cannot be filled again.
    expect((await submit(ns, query(), { RESEND_API_KEY: "other", ALERT_TO: "other" })).status).toBe(409);
  });

  test("a second submit on a live ticket is refused, so the first value stands", async () => {
    const { ns } = fakeNamespace();
    expect((await submit(ns, query(), { RESEND_API_KEY: "one", ALERT_TO: "a" })).status).toBe(200);
    expect((await submit(ns, query(), { RESEND_API_KEY: "two", ALERT_TO: "b" })).status).toBe(409);
  });

  test("claim is POST only, so a prefetch or a link preview cannot spend it", async () => {
    const { ns } = fakeNamespace();
    const url = new URL(`https://hooks.bounded.tools/secret-capture/claim?t=${TICKET}`);
    expect((await handleSecretCapture(new Request(url.href), url, ns)).status).toBe(405);
  });
});
