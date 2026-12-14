// The App Manifest code relay: /app-created hands GitHub's one-time code to the
// lane that asked for it, so nobody has to carry it by hand.
//
//   1. The phase-1 script mints a random SECRET and keeps it. It puts
//      state = base64url(sha256(SECRET)) on the /app-create link; the page puts
//      that on the form action, and GitHub echoes it on the redirect
//      (docs: "If you provided a state parameter, you will also see that
//      parameter in the redirect_url").
//   2. /app-created?code=…&state=… stores {code} in a CaptureDO named
//      "app-code:"+state: one write, one claim, gone an hour after the write
//      (the code's own life).
//   3. The script POSTs SECRET to /app-created/claim. This Worker hashes it and
//      claims from the object that hash names. Holding the preimage is the
//      authorization: the browser, its history and GitHub only ever see the
//      hash, so seeing the link cannot claim the code.
//
// What changes custody-wise: this Worker now holds a manifest CODE for at most
// an hour. Whoever exchanges that code receives the App's private key, so the
// code is never logged and is handed out once, only to the preimage holder.
// The Worker still never exchanges it and never holds a PEM.
//
// KNOWN LIMIT: state travels in the link, so someone who sees the link before
// the click could write a decoy code first (first write wins). The worst case
// is a failed phase 2 and a re-run; the page also still shows the code.

export const STATE_RE = /^[A-Za-z0-9_-]{22,64}$/;
const SECRET_RE = /^[A-Za-z0-9_-]{32,128}$/;
export const CODE_RE = /^[A-Za-z0-9_-]{1,255}$/;

const objectName = (state: string) => `app-code:${state}`;

export async function stateFor(secret: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(secret)));
  return btoa(String.fromCharCode(...d)).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

/** Store the code under state. "stored", "used" (that state already took a
 *  code), or "failed". Never throws, so the page can always fall back to
 *  showing the code. */
export async function relayCode(
  ns: DurableObjectNamespace | undefined,
  state: string,
  code: string,
): Promise<"stored" | "used" | "failed"> {
  if (!ns) return "failed";
  try {
    const res = await ns
      .get(ns.idFromName(objectName(state)))
      .fetch("https://capture/put", { method: "POST", body: JSON.stringify({ code }) });
    if (res.status === 409) return "used";
    return res.ok ? "stored" : "failed";
  } catch {
    return "failed";
  }
}

/** POST /app-created/claim, body = the SECRET (text). Answers the stored
 *  {"code": …} once; 404 for a wrong secret, a second claim, or nothing yet. */
export async function claimCode(request: Request, ns: DurableObjectNamespace | undefined): Promise<Response> {
  if (request.method !== "POST") return new Response("POST only", { status: 405 });
  if (!ns) return new Response("relay not configured", { status: 503 });
  const secret = (await request.text()).trim();
  if (!SECRET_RE.test(secret)) return new Response("bad secret", { status: 400 });
  const res = await ns
    .get(ns.idFromName(objectName(await stateFor(secret))))
    .fetch("https://capture/claim", { method: "POST" });
  return new Response(res.body, {
    status: res.status,
    headers: { "content-type": res.headers.get("content-type") ?? "text/plain", "cache-control": "no-store" },
  });
}
