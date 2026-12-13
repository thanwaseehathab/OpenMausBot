// Sign-in with a Protool account (Protool Finance owns the accounts). On a shared server every such session is a staff
// session, whatever the account's role: client scope, only the bots in OMB_PROTOOL_STAFF_BOTS, only its own conversations,
// and only the routes chatting needs; administration stays with pairing codes. On a server that is one person's own
// (OMB_PROTOOL_OWNER, a container with nothing else in it) that account alone signs in, and it runs the whole server.
import type { IncomingMessage, ServerResponse } from "node:http";

import { memberAudience } from "./audience.ts";
import type { ThreadAudiences } from "./bot-visibility.ts";
import { json, readBody } from "./harness/http.ts";
import { personKey } from "./person-key.ts";
import { protoolIdentity } from "./protool-identity.ts";
import { labelFromUserAgent, requestOrigin, requestSource, requiredScope, serializeSessionCookie } from "./request-auth.ts";
import { cookieMaxAgeSeconds, type SessionRegistry } from "./sessions.ts";
import { userError } from "./user-errors.ts";

export interface ProtoolSignInConfig {
  /** Finance's /api/internal/verify-user. */
  url: string;
  token: string;
}

export function protoolSignInConfig(env: NodeJS.ProcessEnv = process.env): ProtoolSignInConfig | null {
  const url = env.OMB_PROTOOL_AUTH_URL?.trim();
  const token = env.OMB_PROTOOL_AUTH_TOKEN?.trim();
  return url && token ? { url, token } : null;
}

/** Whose server this is, or null on a shared one. */
export function protoolOwner(env: NodeJS.ProcessEnv = process.env): string | null {
  return env.OMB_PROTOOL_OWNER?.trim().toLowerCase() || null;
}

/** The bots staff may see and chat with; none listed means none shown. */
export function protoolStaffBots(env: NodeJS.ProcessEnv = process.env): ReadonlySet<string> {
  return new Set((env.OMB_PROTOOL_STAFF_BOTS ?? "").split(/[,\s]+/).filter(Boolean));
}

export type PasswordCheck = { ok: true; name: string } | { ok: false; reason: "wrong" | "locked" | "unavailable" };

export async function checkPassword(config: ProtoolSignInConfig, name: string, password: string, fetchImpl: typeof fetch = fetch): Promise<PasswordCheck> {
  try {
    const res = await fetchImpl(config.url, {
      method: "POST",
      headers: { "content-type": "application/json", "x-internal-token": config.token },
      body: JSON.stringify({ name, password, allowUser: true }),
      signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) return { ok: false, reason: "unavailable" };
    const body = Object(await res.json()) as { ok?: unknown; reason?: unknown; user?: { name?: unknown } };
    if (body.ok === true && typeof body.user?.name === "string" && body.user.name) return { ok: true, name: body.user.name };
    return { ok: false, reason: body.reason === "locked" ? "locked" : "wrong" };
  } catch {
    return { ok: false, reason: "unavailable" };
  }
}

/** False only when Finance says the account is gone or switched off; null when it could not be asked. */
export async function accountActive(config: ProtoolSignInConfig, name: string, fetchImpl: typeof fetch = fetch): Promise<boolean | null> {
  try {
    const url = new URL(config.url);
    url.searchParams.set("name", name);
    const res = await fetchImpl(url, { headers: { "x-internal-token": config.token }, signal: AbortSignal.timeout(10_000) });
    if (!res.ok) return null;
    const body = Object(await res.json()) as { ok?: unknown };
    return typeof body.ok === "boolean" ? body.ok : null;
  } catch {
    return null;
  }
}

/** A bot staff may be given: one whose tool selection names MCP tools only. Agents here run on the server itself, so a bot
 * with a shell or file tools is never shown to staff, listed or not. */
export function safeForStaff(bot: { toolScope?: { allow?: string[] } }): boolean {
  const allow = bot.toolScope?.allow;
  return Array.isArray(allow) && allow.every((selector) => selector.startsWith("mcp:"));
}

/** What a staff session may change: chatting, and nothing else. Default deny. */
const STAFF_WRITES: ReadonlyArray<{ methods: readonly string[]; path: RegExp }> = [
  { methods: ["POST"], path: /^\/api\/auth\/(?:logout|stream-ticket)$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/(?:messages|tasks|interrupt|read|active-branch)$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/messages\/[\w-]+\/edit$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/tasks\/[\w-]+(?:\/title)?$/ },
  { methods: ["DELETE"], path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+$/ },
  { methods: ["POST"], path: /^\/api\/bots\/[\w-]+\/queue\/[\w-]+\/steer$/ },
  { methods: ["POST"], path: /^\/api\/threads\/[\w-]+\/messages\/[\w-]+\/reactions$/ },
  { methods: ["POST"], path: /^\/api\/attachments$/ },
  { methods: ["DELETE"], path: /^\/api\/attachments\/[\w.-]+$/ },
  { methods: ["POST"], path: /^\/api\/presence\/(?:active|here)$/ },
];
/** Reads a member may make that staff may not: they reach past a conversation. */
const STAFF_HIDDEN_READS = /\/(?:browser|data|library|memory|evidence|bot-api|share)(?:\/|$)|^\/api\/(?:vault|github|team-files|board|local-apps|published-apps|slack|skill-burgers|shared-computers|phones|push)(?:\/|$)/;

export function staffMayCall(method: string, path: string): boolean {
  const upper = method.toUpperCase();
  if (upper === "GET" || upper === "HEAD") return requiredScope("GET", path) === "client" && !STAFF_HIDDEN_READS.test(path);
  return STAFF_WRITES.some((rule) => rule.methods.includes(upper) && rule.path.test(path));
}

/** A staff member's view of conversations: the ones opened for them, and nobody else's. */
export function staffAudiences(email: string, starterOf: (threadId: string) => string | undefined): ThreadAudiences {
  const person = personKey({ id: "", email });
  return { person, of: (threadId) => memberAudience(starterOf(threadId) === person ? person : "nobody") };
}

export interface ProtoolSignInRouteDeps {
  config: ProtoolSignInConfig | null;
  owner?: string | null;
  sessions: Pick<SessionRegistry, "attemptAllowed" | "noteFailure" | "clearFailures" | "issue">;
  cookieName: string;
  environment(): unknown;
  /** Gives the person a conversation of their own in each staff bot, so the app has one to open. */
  openConversations(email: string): void;
  check?: typeof checkPassword;
}

export async function protoolSignInRoute(deps: ProtoolSignInRouteDeps, req: IncomingMessage, res: ServerResponse, path: string, method: string): Promise<boolean> {
  if (method !== "POST" || path !== "/api/auth/protool") return false;
  if (!deps.config) return json(res, 404, userError("serverError.protool.unavailable")), true;
  // JSON only: a cross-site HTML form cannot send this content type without a preflight.
  if (!/^application\/json\b/i.test(String(req.headers["content-type"] ?? ""))) {
    return json(res, 415, { error: "send the sign-in request as JSON (content-type: application/json)" }), true;
  }
  const source = requestSource(req);
  const allowed = deps.sessions.attemptAllowed(source);
  if (!allowed.ok) return json(res, 429, userError("serverError.signIn.tooMany", { seconds: Math.ceil(allowed.retryAfterMs / 1000) })), true;
  const body = Object(await readBody(req)) as { name?: unknown; password?: unknown; label?: unknown };
  const name = typeof body.name === "string" ? body.name.trim() : "";
  const password = typeof body.password === "string" ? body.password : "";
  if (!name || !password || name.length > 64 || password.length > 200) return json(res, 401, userError("serverError.protool.wrong")), true;
  const checked = await (deps.check ?? checkPassword)(deps.config, name, password);
  if (!checked.ok) {
    if (checked.reason !== "unavailable") deps.sessions.noteFailure(source);
    console.warn(`Protool sign-in refused from ${source}: ${checked.reason}`);
    const status = checked.reason === "wrong" ? 401 : checked.reason === "locked" ? 429 : 502;
    return json(res, status, userError(`serverError.protool.${checked.reason}`)), true;
  }
  const identity = protoolIdentity(checked.name);
  const owns = Boolean(deps.owner) && checked.name.trim().toLowerCase() === deps.owner;
  // Someone else's server answers like a wrong password: it does not say whose it is.
  if (deps.owner && !owns) {
    deps.sessions.noteFailure(source);
    return json(res, 401, userError("serverError.protool.wrong")), true;
  }
  deps.sessions.clearFailures(source);
  const label = typeof body.label === "string" && body.label.trim() ? body.label.trim() : labelFromUserAgent(req.headers["user-agent"]);
  const issued = deps.sessions.issue({ label, scopes: owns ? ["admin", "client"] : ["client"], ...identity });
  if (!owns) deps.openConversations(identity.email);
  const secure = requestOrigin(req)?.startsWith("https://") === true;
  res.setHeader("set-cookie", serializeSessionCookie(deps.cookieName, issued.token, { secure, maxAgeSeconds: cookieMaxAgeSeconds(issued.session) }));
  return json(res, 200, { session: issued.session, environment: deps.environment() }), true;
}
