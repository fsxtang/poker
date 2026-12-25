// Discord sign-in. The only thing asked for is who you are: no email, servers or friends.
// After sign-in the browser holds a signed cookie, so there is no session database.
export interface AuthEnv {
  DISCORD_CLIENT_ID?: string;     // public, set in wrangler.jsonc
  DISCORD_CLIENT_SECRET?: string; // secret: .dev.vars locally, `wrangler secret put` in production
  OWNER_DISCORD_ID?: string;      // who runs the site: can turn on ranked play and clear lifetime stats
  DISCORD_URL?: string;           // only changed by tests
}
export interface User { id: string; name: string }

const DAYS = 30;
export const MEMBER = "d-"; // ids of signed-in players start with this; guest ids are plain hex
export const isMember = (id: string) => id.startsWith(MEMBER);
export const loginReady = (env: AuthEnv) => !!env.DISCORD_CLIENT_ID && !!env.DISCORD_CLIENT_SECRET;

const enc = new TextEncoder();
const hex = (b: ArrayBuffer | Uint8Array) => [...new Uint8Array(b as ArrayBuffer)].map((x) => x.toString(16).padStart(2, "0")).join("");
const toB64 = (s: string) => btoa(String.fromCharCode(...enc.encode(s))).replaceAll("+", "-").replaceAll("/", "_").replaceAll("=", "");
const fromB64 = (s: string) => new TextDecoder().decode(Uint8Array.from(atob(s.replaceAll("-", "+").replaceAll("_", "/")), (c) => c.charCodeAt(0)));
const key = (secret: string) => crypto.subtle.importKey("raw", enc.encode("poker session:" + secret), { name: "HMAC", hash: "SHA-256" }, false, ["sign", "verify"]);

/** Other players see this id, so it is a hash of the Discord one. */
export const memberId = async (discordId: string) =>
  MEMBER + hex(await crypto.subtle.digest("SHA-256", enc.encode("discord:" + discordId))).slice(0, 16);

export async function makeSession(user: User, secret: string, now: number): Promise<string> {
  const body = toB64(JSON.stringify({ ...user, until: now + DAYS * 86_400_000 }));
  return `${body}.${hex(await crypto.subtle.sign("HMAC", await key(secret), enc.encode(body)))}`;
}
export async function readSession(value: string | null, secret: string | undefined, now: number): Promise<User | null> {
  const [body, sig] = (value ?? "").split(".");
  if (!secret || !body || !/^[0-9a-f]{64}$/.test(sig ?? "")) return null;
  const bytes = Uint8Array.from(sig.match(/../g)!, (x) => parseInt(x, 16));
  if (!(await crypto.subtle.verify("HMAC", await key(secret), bytes, enc.encode(body)))) return null;
  const s = JSON.parse(fromB64(body));
  return s.until > now ? { id: s.id, name: s.name } : null;
}

const cookie = (req: Request, name: string) =>
  req.headers.get("Cookie")?.split(/;\s*/).find((c) => c.startsWith(name + "="))?.slice(name.length + 1) ?? null;
const setCookie = (url: URL, name: string, value: string, seconds: number) =>
  `${name}=${value}; Path=/; HttpOnly; SameSite=Lax; Max-Age=${seconds}${url.protocol === "https:" ? "; Secure" : ""}`;
/** Only ever send people back to this site: the home page or a table. */
const safePath = (p: string | null) => (p && /^\/t\/[0-9a-f]{24}$/.test(p) ? p : "/");

export const userOf = (req: Request, env: AuthEnv) => readSession(cookie(req, "session"), env.DISCORD_CLIENT_SECRET, Date.now());

export async function handleAuth(req: Request, env: AuthEnv): Promise<Response> {
  const url = new URL(req.url), discord = env.DISCORD_URL || "https://discord.com", back = `${url.origin}/api/auth/callback`;
  const go = (to: string, ...cookies: string[]) => {
    const headers = new Headers({ Location: to, "Cache-Control": "no-store" });
    for (const c of cookies) headers.append("Set-Cookie", c);
    return new Response(null, { status: 302, headers });
  };
  if (url.pathname === "/api/auth/logout" && req.method === "POST")
    return new Response(null, { status: 204, headers: { "Set-Cookie": setCookie(url, "session", "", 0) } });
  if (!loginReady(env)) return new Response("Discord login isn't set up", { status: 503 });

  if (url.pathname === "/api/auth/login") {
    // `state` proves the reply belongs to a sign-in this browser started.
    const state = hex(crypto.getRandomValues(new Uint8Array(16)));
    const q = new URLSearchParams({ response_type: "code", client_id: env.DISCORD_CLIENT_ID!, scope: "identify", redirect_uri: back, state });
    return go(`${discord}/oauth2/authorize?${q}`, setCookie(url, "login", `${state}|${safePath(url.searchParams.get("to"))}`, 600));
  }
  if (url.pathname === "/api/auth/callback") {
    const [state, to] = (cookie(req, "login") ?? "").split("|"), clear = setCookie(url, "login", "", 0);
    const home = safePath(to ?? null), code = url.searchParams.get("code");
    if (!state || state !== url.searchParams.get("state")) return go("/?login=failed", clear);
    if (!code) return go(home, clear); // they pressed Cancel
    const agent = { "User-Agent": `DiscordBot (${url.origin}, 1.0)` };
    const token = await fetch(`${discord}/api/oauth2/token`, {
      method: "POST", headers: agent,
      body: new URLSearchParams({ grant_type: "authorization_code", code, redirect_uri: back, client_id: env.DISCORD_CLIENT_ID!, client_secret: env.DISCORD_CLIENT_SECRET! }),
    });
    if (!token.ok) { console.error("Discord refused the sign-in:", token.status, (await token.text()).slice(0, 300)); return go(`${home}?login=failed`, clear); }
    const { access_token } = await token.json<{ access_token: string }>();
    const me = await fetch(`${discord}/api/v10/users/@me`, { headers: { ...agent, Authorization: `Bearer ${access_token}` } });
    if (!me.ok) { console.error("Discord user lookup failed:", me.status); return go(`${home}?login=failed`, clear); }
    const who = await me.json<{ id: string; username: string; global_name: string | null }>();
    const id = await memberId(who.id);
    const session = await makeSession({ id, name: who.global_name || who.username }, env.DISCORD_CLIENT_SECRET!, Date.now());
    return go(home, clear, setCookie(url, "session", session, DAYS * 86_400));
  }
  return new Response("Not found", { status: 404 });
}
