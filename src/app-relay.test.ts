import { describe, test, expect } from "bun:test";
import worker from "./worker";
import { CaptureDO } from "./secret-capture";
import { stateFor } from "./app-relay";

// The code relay: /app-create carries state onto GitHub's form action,
// /app-created stores the code under it, and only state's preimage claims it,
// once. Without state every page is what it was.

function fakeNamespace() {
  const objects = new Map<string, CaptureDO>();
  const ns = {
    idFromName: (n: string) => n,
    get(id: string) {
      if (!objects.has(id)) {
        const m = new Map<string, unknown>();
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
  return { ns: ns as unknown as DurableObjectNamespace, objects };
}

const MANIFEST = {
  name: "example-door",
  url: "https://example.invalid",
  public: false,
  redirect_url: "https://hooks.bounded.tools/app-created",
  default_permissions: { metadata: "read" },
  default_events: [],
};
const b64url = (o: unknown) =>
  btoa(JSON.stringify(o)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
const formAction = (html: string) => html.match(/<form action="([^"]*)"/)?.[1];

const SECRET = "s3cr3t-preimage-0123456789abcdefghijklmnopqrstuvwxyz";
const CODE = "a180b1a3d263c81bc6441d7b990bae27d4c10679";

const call = (ns: DurableObjectNamespace | undefined, path: string, init?: RequestInit) =>
  worker.fetch(new Request(`https://hooks.bounded.tools${path}`, init), { CAPTURE: ns } as never);
const claim = (ns: DurableObjectNamespace, secret = SECRET) =>
  call(ns, "/app-created/claim", { method: "POST", body: secret });

describe("/app-create carries state onto GitHub's form action", () => {
  test("user endpoint, with state", async () => {
    const state = await stateFor(SECRET);
    const html = await (await call(undefined, `/app-create?owner=user&state=${state}&m=${b64url(MANIFEST)}`)).text();
    expect(formAction(html)).toBe(`https://github.com/settings/apps/new?state=${state}`);
  });

  test("org endpoint, with state", async () => {
    const state = await stateFor(SECRET);
    const html = await (await call(undefined, `/app-create?org=acme&state=${state}&m=${b64url(MANIFEST)}`)).text();
    expect(formAction(html)).toBe(`https://github.com/organizations/acme/settings/apps/new?state=${state}`);
  });

  test("without state the page is byte-identical to before", async () => {
    const html = await (await call(undefined, `/app-create?owner=user&m=${b64url(MANIFEST)}`)).text();
    expect(formAction(html)).toBe("https://github.com/settings/apps/new");
    expect(html).not.toContain("state=");
  });

  test("a malformed state is refused, never echoed into the form", async () => {
    for (const bad of ["short", "x".repeat(65), "abc%22onload%3D".padEnd(30, "a")]) {
      const res = await call(undefined, `/app-create?owner=user&state=${bad}&m=${b64url(MANIFEST)}`);
      expect(res.status).toBe(400);
    }
  });
});

describe("/app-created relays the code to state's preimage, once", () => {
  test("stored, then claimed once with the secret", async () => {
    const { ns } = fakeNamespace();
    const state = await stateFor(SECRET);
    const page = await (await call(ns, `/app-created?code=${CODE}&state=${state}`)).text();
    expect(page).toContain("Relayed: nothing to paste");
    const first = await claim(ns);
    expect(first.status).toBe(200);
    expect(first.headers.get("cache-control")).toBe("no-store");
    expect(await first.json()).toEqual({ code: CODE });
    expect((await claim(ns)).status).toBe(404);
  });

  test("a wrong secret claims nothing, and the right one still can", async () => {
    const { ns } = fakeNamespace();
    await call(ns, `/app-created?code=${CODE}&state=${await stateFor(SECRET)}`);
    expect((await claim(ns, "w".repeat(40))).status).toBe(404);
    expect((await claim(ns)).status).toBe(200);
  });

  test("the state itself is not a claim credential", async () => {
    const { ns } = fakeNamespace();
    const state = await stateFor(SECRET);
    await call(ns, `/app-created?code=${CODE}&state=${state}`);
    expect((await claim(ns, state)).status).toBe(404);
  });

  test("first write wins: a second code under the same state is not stored", async () => {
    const { ns } = fakeNamespace();
    const state = await stateFor(SECRET);
    await call(ns, `/app-created?code=${CODE}&state=${state}`);
    const page = await (await call(ns, `/app-created?code=decoy&state=${state}`)).text();
    expect(page).toContain("Not relayed");
    expect(await (await claim(ns)).json()).toEqual({ code: CODE });
  });

  test("without state nothing is stored and the page is the paste page", async () => {
    const { ns, objects } = fakeNamespace();
    const page = await (await call(ns, `/app-created?code=${CODE}`)).text();
    expect(page).not.toContain("Relayed");
    expect(page).toContain(CODE);
    expect(objects.size).toBe(0);
  });

  test("claim refuses GET and malformed secrets", async () => {
    const { ns } = fakeNamespace();
    expect((await call(ns, "/app-created/claim")).status).toBe(405);
    expect((await claim(ns, "short")).status).toBe(400);
  });
});
