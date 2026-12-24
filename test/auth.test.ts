import assert from "node:assert/strict";
import { afterEach, test } from "node:test";
import { handleAuth, makeSession, readSession, userOf } from "../src/auth.ts";

const env = { DISCORD_CLIENT_ID: "123", DISCORD_CLIENT_SECRET: "shh" }, user = { id: "d-abc", name: "Zoë 🃏" }, table = "/t/" + "a".repeat(24);
const realFetch = globalThis.fetch;
afterEach(() => { globalThis.fetch = realFetch; });
const call = (path: string, cookie = "", method = "GET") => handleAuth(new Request("https://poker.test" + path, { method, headers: { Cookie: cookie } }), env);

test("a session survives a round trip but not tampering, a different secret, or 31 days", async () => {
  const s = await makeSession(user, "shh", 0), [body, sig] = s.split(".");
  assert.deepEqual(await readSession(s, "shh", 1000), user);
  const forged = btoa(JSON.stringify({ id: "d-other", name: "x", until: 1e15 })).replaceAll("=", "");
  for (const bad of [forged + "." + sig, body + "." + "0".repeat(64), body, "", "a.b", null]) assert.equal(await readSession(bad, "shh", 1000), null);
  assert.equal(await readSession(s, "other", 1000), null);
  assert.equal(await readSession(s, undefined, 1000), null);
  assert.equal(await readSession(s, "shh", 31 * 86_400_000), null);
});
test("login only ever returns to this site", async () => {
  for (const to of ["https://evil.test", "//evil.test", table + "/../x", "/t/zz"]) {
    const r = await call("/api/auth/login?to=" + encodeURIComponent(to));
    assert.match(r.headers.get("Set-Cookie")!, /^login=[0-9a-f]{32}\|\/;/);
  }
});
test("full sign-in: right state works, wrong or missing state never contacts Discord", async () => {
  const start = await call("/api/auth/login?to=" + table), ask = new URL(start.headers.get("Location")!);
  assert.equal(ask.searchParams.get("scope"), "identify");
  assert.equal(ask.searchParams.get("redirect_uri"), "https://poker.test/api/auth/callback");
  assert.ok(!ask.href.includes("shh"));
  const cookie = start.headers.get("Set-Cookie")!.split(";")[0], state = ask.searchParams.get("state");
  let calls = 0;
  globalThis.fetch = (async (url: string, init: RequestInit) => {
    calls++;
    if (url.endsWith("/token")) { assert.equal((init.body as URLSearchParams).get("code"), "c0de"); return Response.json({ access_token: "tok" }); }
    return Response.json({ id: "42", username: "zoe", global_name: "Zoë" });
  }) as typeof fetch;
  for (const [q, c] of [["code=c0de&state=" + "0".repeat(32), cookie], ["code=c0de&state=" + state, ""], ["code=c0de", cookie]])
    assert.equal((await call("/api/auth/callback?" + q, c)).headers.get("Location"), "/?login=failed");
  assert.equal(calls, 0);
  const done = await call(`/api/auth/callback?code=c0de&state=${state}`, cookie);
  assert.equal(done.headers.get("Location"), table);
  const session = done.headers.getSetCookie().find((x) => x.startsWith("session="))!;
  assert.match(session, /HttpOnly; SameSite=Lax; .*Secure/);
  const who = await userOf(new Request("https://poker.test", { headers: { Cookie: "a=b; " + session.split(";")[0] } }), env);
  assert.equal(who!.name, "Zoë"); assert.match(who!.id, /^d-[0-9a-f]{16}$/);
});
test("without a client ID and secret, login is simply off", async () => {
  assert.equal((await handleAuth(new Request("https://poker.test/api/auth/login"), { DISCORD_CLIENT_ID: "" })).status, 503);
});
