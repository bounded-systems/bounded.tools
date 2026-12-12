// The secret capture page: the App Manifest ceremony's shape, for a value a
// third party issued (an API key, an alert address) rather than one GitHub
// mints.
//
//   1. An apply script that already holds a GitHub login reads the target
//      environment's Actions-secret public key (GET .../secrets/public-key) and
//      prints a link here carrying it, the secret NAMES, and a fresh ticket.
//   2. A person opens the link, fills each field (1Password can fill it), and
//      presses one button.
//   3. This Worker seals each value to THAT public key (libsodium sealed box,
//      the encryption GitHub's secrets API requires) and keeps only the sealed
//      bytes, under the ticket, for one hour, for one claim. The plaintext is
//      never stored and never logged; it lives for the length of one request.
//   4. The script claims the ticket and PUTs each sealed value into the
//      environment. It cannot open them; only GitHub can. The value reaches a
//      Worker only through that environment's deploy lane, which is Face ID
//      gated.
//
// Why seal here and not in the browser: the page and its script are served by
// this same Worker, so a compromised Worker could serve a page that leaks the
// value anyway. Browser-side sealing would add a client crypto bundle and
// protect against nothing that server-side sealing does not. The property that
// matters is the one tested: what is stored and handed out is sealed to the
// repository's key, and nothing else.
//
// KNOWN LIMIT: the public key arrives in the link. Without a GitHub token this
// page cannot check it is the repository's own, so a forged link carrying
// someone else's key would seal to them. Use only links an apply script
// printed. Closing this needs a broker door with `secrets: read`, so the page
// can fetch the key itself.

import nacl from "tweetnacl";
import { blake2b } from "blakejs";

export const TICKET_TTL_MS = 60 * 60 * 1000;
const MAX_NAMES = 8;
const MAX_VALUE_BYTES = 48 * 1024; // GitHub's own limit per secret is 48 KB

/** Owners whose repositories this page will seal for. The page only seals; it
 *  never writes. The list exists so a link for an unrelated owner is refused
 *  instead of rendered with this domain's authority. */
const OWNERS = new Set(["bounded-systems", "bdelanghe"]);

export type CaptureTarget = {
  ticket: string;
  repo: string; // owner/name
  env: string; // environment name; "" = repository secret
  keyId: string;
  key: Uint8Array; // 32-byte X25519 public key
  names: string[];
};

const fromB64 = (s: string) => Uint8Array.from(atob(s), (c) => c.charCodeAt(0));
const toB64 = (b: Uint8Array) => btoa(String.fromCharCode(...b));

/** Parse and validate the link's parameters. Every field is checked against a
 *  narrow shape: the page renders them, and the claim hands them back to a
 *  script that builds an API path from repo and env. */
export function parseTarget(p: URLSearchParams): CaptureTarget | string {
  const ticket = p.get("t") ?? "";
  if (!/^[A-Za-z0-9_-]{22,64}$/.test(ticket)) return "t must be a random ticket (22-64 url-safe characters)";
  const repo = p.get("repo") ?? "";
  const m = /^([A-Za-z0-9-]{1,39})\/([A-Za-z0-9._-]{1,100})$/.exec(repo);
  if (!m) return "repo must be owner/name";
  if (!OWNERS.has(m[1])) return `owner ${m[1]} is not one this page seals for`;
  const env = p.get("env") ?? "";
  if (env !== "" && !/^[A-Za-z0-9._-]{1,100}$/.test(env)) return "env is not a plausible environment name";
  const keyId = p.get("key_id") ?? "";
  if (!/^[0-9]{1,40}$/.test(keyId)) return "key_id must be GitHub's numeric key id";
  let key: Uint8Array;
  try {
    key = fromB64(p.get("key") ?? "");
  } catch {
    return "key must be base64";
  }
  if (key.length !== nacl.box.publicKeyLength) return "key must be a 32-byte public key";
  const names = (p.get("names") ?? "").split(",").filter((n) => n.length > 0);
  if (names.length === 0 || names.length > MAX_NAMES) return `names must list 1-${MAX_NAMES} secret names`;
  for (const n of names) {
    // GitHub's rule, minus lowercase: these are env-var names in every lane here.
    if (!/^[A-Z_][A-Z0-9_]{0,99}$/.test(n) || n.startsWith("GITHUB_")) return `bad secret name ${n}`;
  }
  if (new Set(names).size !== names.length) return "names repeat";
  return { ticket, repo, env, keyId, key, names };
}

/** libsodium crypto_box_seal: an ephemeral X25519 key, nonce =
 *  BLAKE2b-192(ephemeral_pk || recipient_pk), output = ephemeral_pk || box.
 *  This is the exact construction GitHub's secrets API opens. */
export function seal(message: Uint8Array, recipient: Uint8Array): Uint8Array {
  const eph = nacl.box.keyPair();
  const nonceIn = new Uint8Array(64);
  nonceIn.set(eph.publicKey, 0);
  nonceIn.set(recipient, 32);
  const nonce = blake2b(nonceIn, undefined, nacl.box.nonceLength);
  const boxed = nacl.box(message, nonce, recipient, eph.secretKey);
  eph.secretKey.fill(0);
  const out = new Uint8Array(32 + boxed.length);
  out.set(eph.publicKey, 0);
  out.set(boxed, 32);
  return out;
}

export type SealedRecord = {
  repo: string;
  env: string;
  key_id: string;
  sealed: Record<string, string>; // name -> base64 sealed box (GitHub's encrypted_value)
  created_at: string;
};

/** Seal every named field of a submitted form. Refuses an empty or oversized
 *  value rather than storing a sealed empty string a lane would then deploy. */
/** The one FormData call used, so the workers and DOM FormData types both fit. */
type Form = { get(name: string): unknown };

export function sealForm(t: CaptureTarget, form: Form, now: Date): SealedRecord | string {
  const enc = new TextEncoder();
  const sealed: Record<string, string> = {};
  for (const n of t.names) {
    const v = form.get(`v_${n}`);
    if (typeof v !== "string" || v.trim() === "") return `${n} is empty`;
    const bytes = enc.encode(v.trim());
    if (bytes.length > MAX_VALUE_BYTES) return `${n} is larger than GitHub accepts`;
    sealed[n] = toB64(seal(bytes, t.key));
    bytes.fill(0);
  }
  return { repo: t.repo, env: t.env, key_id: t.keyId, sealed, created_at: now.toISOString() };
}

const esc = (s: string) =>
  s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

const page = (title: string, body: string) =>
  new Response(
    `<!doctype html><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${esc(title)}</title>
<body style="font-family:system-ui;max-width:40rem;margin:2rem auto;padding:0 1rem;line-height:1.5">${body}</body>`,
    {
      headers: {
        "content-type": "text/html; charset=utf-8",
        "cache-control": "no-store",
        "referrer-policy": "no-referrer",
        "x-frame-options": "DENY",
      },
    },
  );

export function renderForm(t: CaptureTarget, query: string): Response {
  const where = t.env ? `environment <strong>${esc(t.env)}</strong> of ${esc(t.repo)}` : `${esc(t.repo)}`;
  const fields = t.names
    .map(
      (n) => `<p><label for="v_${n}"><code>${n}</code></label><br>
<input id="v_${n}" name="v_${n}" type="password" autocomplete="off" required style="width:100%;font-family:monospace;padding:.4rem"></p>`,
    )
    .join("\n");
  return page(
    "Seal secrets",
    `<h1>Seal secrets for ${where}</h1>
<p>Each value is sealed to that ${t.env ? "environment" : "repository"}'s GitHub key the moment you press the button. Only GitHub can open it. This page keeps the sealed copy for one hour, for one claim by the script that printed this link.</p>
<form method="post" action="/secret-capture?${esc(query)}">
${fields}
<p><button type="submit" style="font-size:1.1rem;padding:.5rem 1.5rem">Seal and send</button></p>
</form>`,
  );
}

export const sealedPage = (t: CaptureTarget) =>
  page(
    "Sealed",
    `<h1>Sealed</h1><p>${t.names.map((n) => `<code>${n}</code>`).join(", ")} sealed for ${esc(t.repo)}${t.env ? ` / ${esc(t.env)}` : ""}. You can close this page.</p>`,
  );

export const errorPage = (status: number, why: string) => {
  const r = page("Not sealed", `<h1>Not sealed</h1><p>${esc(why)}</p>`);
  return new Response(r.body, { status, headers: r.headers });
};

/** One object per ticket. Holds one sealed record, refuses a second write,
 *  hands it out once, and deletes itself an hour after the write. */
export class CaptureDO {
  constructor(private state: DurableObjectState) {}

  async fetch(request: Request): Promise<Response> {
    const url = new URL(request.url);
    if (url.pathname === "/put" && request.method === "POST") {
      // !== undefined, not truthiness: a claimed ticket holds "" and stays spent.
      if ((await this.state.storage.get("record")) !== undefined) {
        return new Response("ticket already used", { status: 409 });
      }
      await this.state.storage.put("record", await request.text());
      await this.state.storage.setAlarm(Date.now() + TICKET_TTL_MS);
      return new Response("ok");
    }
    if (url.pathname === "/claim" && request.method === "POST") {
      const rec = await this.state.storage.get<string>("record");
      if (!rec) return new Response("nothing sealed under this ticket (yet, or any more)", { status: 404 });
      // One claim: the record goes, and a tombstone keeps the ticket spent so
      // it cannot be filled a second time.
      await this.state.storage.put("record", "");
      return new Response(rec, { headers: { "content-type": "application/json" } });
    }
    return new Response("not found", { status: 404 });
  }

  async alarm(): Promise<void> {
    await this.state.storage.deleteAll();
  }
}

/** The routes. GET renders the form; POST seals and stores; POST /claim hands
 *  the sealed record back once. */
export async function handleSecretCapture(
  request: Request,
  url: URL,
  ns: DurableObjectNamespace,
): Promise<Response> {
  if (url.pathname === "/secret-capture/claim") {
    if (request.method !== "POST") return new Response("POST only", { status: 405 });
    const t = url.searchParams.get("t") ?? "";
    if (!/^[A-Za-z0-9_-]{22,64}$/.test(t)) return new Response("bad ticket", { status: 400 });
    return ns.get(ns.idFromName(t)).fetch("https://capture/claim", { method: "POST" });
  }
  const target = parseTarget(url.searchParams);
  if (typeof target === "string") return errorPage(400, target);
  if (request.method === "GET") return renderForm(target, url.searchParams.toString());
  if (request.method !== "POST") return new Response("GET or POST", { status: 405 });
  let form: Form;
  try {
    form = await request.formData();
  } catch {
    return errorPage(400, "the form did not arrive");
  }
  const rec = sealForm(target, form, new Date());
  if (typeof rec === "string") return errorPage(400, rec);
  const put = await ns
    .get(ns.idFromName(target.ticket))
    .fetch("https://capture/put", { method: "POST", body: JSON.stringify(rec) });
  if (put.status === 409) return errorPage(409, "This link was already used. Ask for a fresh one.");
  if (!put.ok) return errorPage(502, "The sealed copy could not be stored. Nothing was kept.");
  return sealedPage(target);
}
