import { spawn, type ChildProcess } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { createServer, request as httpRequest, type Server } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, beforeAll, describe, expect, it } from "vitest";

import { staffMayCall } from "./protool-sign-in.ts";
import { removeTempDir, waitForExit } from "./testing/cleanup.ts";
import { openSse } from "./testing/sse.ts";
import { workerPort } from "./testing/worker-port.ts";

const SERVER_DIR = dirname(fileURLToPath(import.meta.url));
const PORT = workerPort(29000, 5000);
const HOST = "agentada.test";
const TOKEN = "bot-token";

/** A stand-in for Protool Finance: one password for everyone, and accounts that can be switched off. */
const accounts = new Map([["somchai", "user"], ["malee", "user"], ["boss", "super"]]);
const asked: Array<{ token: unknown; allowUser: unknown }> = [];
let finance: Server;
let financeUrl = "";

let home: string;
let child: ChildProcess;
let stderr = "";
let staffBot = "";
let otherBot = "";
let unrestricted = "";

interface Reply { status: number; headers: Record<string, string | string[] | undefined>; body: any }

/** From outside (a browser through the tunnel) unless `owner`, which is this machine itself: an admin. */
function call(path: string, init: { method?: string; body?: unknown; cookie?: string; owner?: boolean } = {}): Promise<Reply> {
  return new Promise((resolve, reject) => {
    const payload = init.body === undefined ? undefined : JSON.stringify(init.body);
    const req = httpRequest({
      hostname: "127.0.0.1", port: PORT, path, method: init.method ?? (payload ? "POST" : "GET"),
      headers: {
        ...(init.owner ? {} : { host: HOST, "x-forwarded-for": "203.0.113.7", "x-forwarded-proto": "https", origin: `https://${HOST}` }),
        ...(payload ? { "content-type": "application/json" } : {}),
        ...(init.cookie ? { cookie: init.cookie } : {}),
      },
    }, (res) => {
      let raw = "";
      res.on("data", (chunk) => (raw += chunk));
      res.on("end", () => {
        let body: unknown = raw;
        try { body = JSON.parse(raw); } catch { /* not JSON */ }
        resolve({ status: res.statusCode ?? 0, headers: res.headers, body });
      });
    });
    req.on("error", reject);
    if (payload) req.write(payload);
    req.end();
  });
}

async function signIn(name: string): Promise<{ cookie: string; scopes: string[] }> {
  const reply = await call("/api/auth/protool", { body: { name, password: "River-stone-42" } });
  expect(reply.status).toBe(200);
  const raw = reply.headers["set-cookie"];
  return { cookie: (Array.isArray(raw) ? raw[0]! : String(raw)).split(";")[0]!, scopes: reply.body.session.scopes };
}

const threadsOf = async (cookie: string): Promise<string[]> => {
  const reply = await call("/api/bots", { cookie });
  expect(reply.status).toBe(200);
  return reply.body.bots.flatMap((bot: { tasks?: Array<{ threadId: string }> }) => (bot.tasks ?? []).map((task) => task.threadId));
};

async function start(env: Record<string, string>): Promise<void> {
  child = spawn(process.execPath, [join(SERVER_DIR, "index.ts")], {
    cwd: join(SERVER_DIR, ".."),
    env: {
      ...(process.env.PATH ? { PATH: process.env.PATH } : {}),
      ...(process.env.SystemRoot ? { SystemRoot: process.env.SystemRoot } : {}),
      HOME: home, USERPROFILE: home, OMB_PORT: String(PORT), OMB_WEBHOOK_PORT: String(PORT + 1),
      OMB_STATIC_DIR: join(home, "static"), OMB_PUBLIC_URL: `https://${HOST}`,
      OMB_BROWSER_CONNECTION: join(home, "browser-test-connection.json"), OMB_SSE_HEARTBEAT_MS: "50",
      ...env,
    },
    stdio: ["ignore", "pipe", "pipe"],
  });
  child.stderr?.on("data", (chunk) => (stderr += String(chunk)));
  const deadline = Date.now() + 40_000;
  while (Date.now() < deadline) {
    try {
      if ((await call("/api/health", { owner: true })).status === 200) return;
    } catch { /* not listening yet */ }
    await new Promise((resolve) => setTimeout(resolve, 200));
  }
  throw new Error(`server did not start\n${stderr}`);
}

async function stop(): Promise<void> {
  child.kill();
  await waitForExit(child);
}

const protoolEnv = () => ({ OMB_PROTOOL_AUTH_URL: financeUrl, OMB_PROTOOL_AUTH_TOKEN: TOKEN, OMB_PROTOOL_STAFF_BOTS: `${staffBot},${unrestricted}`, OMB_PROTOOL_CHECK_MS: "200" });

beforeAll(async () => {
  finance = createServer((req, res) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => {
      const answer = (body: unknown) => res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(body));
      if (req.headers["x-internal-token"] !== TOKEN) return res.writeHead(403).end();
      if (req.method === "GET") return answer({ ok: accounts.has(new URL(req.url!, "http://x").searchParams.get("name") ?? "") });
      const body = JSON.parse(raw);
      asked.push({ token: req.headers["x-internal-token"], allowUser: body.allowUser });
      const role = accounts.get(body.name);
      return answer(role && body.password === "River-stone-42" ? { ok: true, user: { name: body.name, role } } : { ok: false });
    });
  });
  await new Promise<void>((resolve) => finance.listen(0, "127.0.0.1", resolve));
  const address = finance.address() as { port: number };
  financeUrl = `http://127.0.0.1:${address.port}/finance/api/internal/verify-user`;

  home = mkdtempSync(join(tmpdir(), "omb-protool-signin-"));
  mkdirSync(join(home, ".openmausbot"), { recursive: true });
  mkdirSync(join(home, "static", "assets"), { recursive: true });
  writeFileSync(join(home, "static", "index.html"), "<!doctype html><title>Served UI</title>");
  writeFileSync(join(home, ".openmausbot", "config.json"), JSON.stringify({ instances: { fixture: { driver: "email-signin-test-shadow" } } }));
  await start({});
  const make = async (name: string) => {
    const reply = await call("/api/bots", { owner: true, body: { name } });
    expect(reply.status).toBe(201);
    return reply.body.bot.id as string;
  };
  staffBot = await make("Staff helper");
  expect((await call(`/api/bots/${staffBot}`, { method: "PATCH", owner: true, body: { toolScope: { allow: ["mcp:protool-line:*"] } } })).status).toBe(200);
  unrestricted = await make("Unrestricted");
  otherBot = await make("DevOps");
  await stop();
  await start(protoolEnv());
}, 120_000);

afterAll(async () => {
  await stop();
  finance.close();
  await removeTempDir(home);
});

describe("what a staff session may call", () => {
  it("is chatting and reading, and nothing that changes the server or a bot", () => {
    for (const [method, path] of [["GET", "/api/bots"], ["GET", "/api/events"], ["GET", "/api/threads/t1/messages"], ["POST", "/api/bots/b1/messages"], ["POST", "/api/bots/b1/tasks"], ["POST", "/api/attachments"]]) {
      expect([method, path, staffMayCall(method!, path!)]).toEqual([method, path, true]);
    }
    for (const [method, path] of [["POST", "/api/bots"], ["PATCH", "/api/bots/b1"], ["DELETE", "/api/bots/b1"], ["POST", "/api/routines"], ["POST", "/api/groups"],
      ["POST", "/api/bots/b1/respond"], ["POST", "/api/threads/t1/respond"], ["PUT", "/api/config"], ["GET", "/api/auth/pairing"], ["POST", "/api/auth/pairing"],
      ["GET", "/api/bots/b1/browser/live"], ["GET", "/api/bots/b1/data"], ["GET", "/api/vault"], ["POST", "/api/bots/b1/bot-api"], ["PATCH", "/api/bots/b1/tasks/t1"]]) {
      expect([method, path, staffMayCall(method!, path!)]).toEqual([method, path, false]);
    }
  });
});

describe("signing in with a Protool account", () => {
  it("is offered, refuses a wrong password, and gives no admin scope whatever the account's role", async () => {
    expect((await call("/.well-known/openmausbot/environment")).body.capabilities.protoolSignIn).toBe(true);
    expect((await call("/api/auth/protool", { body: { name: "somchai", password: "nope-nope" } })).status).toBe(401);
    expect((await signIn("boss")).scopes).toEqual(["client"]);
    expect(asked.at(-1)).toEqual({ token: TOKEN, allowUser: true });
  });

  it("shows the staff bot alone, and each person only their own conversations", async () => {
    const somchai = await signIn("somchai"), malee = await signIn("malee");
    const bots = (await call("/api/bots", { cookie: somchai.cookie })).body.bots;
    expect(bots.map((bot: { id: string }) => bot.id)).toEqual([staffBot]);
    expect(bots[0].threadId).toBeTruthy();
    const mine = await threadsOf(somchai.cookie), hers = await threadsOf(malee.cookie);
    expect(mine).toHaveLength(1);
    expect(hers).toHaveLength(1);
    expect(mine).not.toContain(hers[0]);
    expect(bots[0].threadId).toBe(mine[0]);

    const adminBots = (await call("/api/bots", { owner: true })).body.bots;
    const ownerThread = adminBots.find((bot: { id: string }) => bot.id === staffBot).tasks.map((t: { threadId: string }) => t.threadId).find((id: string) => id !== mine[0] && id !== hers[0]);
    for (const threadId of [hers[0], ownerThread]) {
      expect((await call(`/api/threads/${threadId}/messages`, { cookie: somchai.cookie })).status).toBe(404);
      expect((await call(`/api/bots/${staffBot}/messages`, { cookie: somchai.cookie, body: { text: "hi", threadId } })).status).toBe(404);
    }
    expect((await call(`/api/threads/${mine[0]}/messages`, { cookie: somchai.cookie })).status).toBe(200);
    expect((await call(`/api/bots/${otherBot}`, { cookie: somchai.cookie })).status).toBe(404);
    // listed for staff but free to use any tool: still not theirs
    expect((await call(`/api/bots/${unrestricted}`, { cookie: somchai.cookie })).status).toBe(404);
    expect((await call(`/api/bots/${otherBot}/messages`, { cookie: somchai.cookie, body: { text: "hi" } })).status).toBe(404);

    const made = await call(`/api/bots/${staffBot}/tasks`, { cookie: somchai.cookie, body: {} });
    expect(made.status).toBe(201);
    expect(await threadsOf(somchai.cookie)).toContain(made.body.task.threadId);
    expect(await threadsOf(malee.cookie)).toEqual(hers);

    for (const [method, path, body] of [["POST", "/api/bots", { name: "mine" }], ["PATCH", `/api/bots/${staffBot}`, { unread: true }], ["POST", "/api/routines", {}], ["POST", "/api/auth/pairing", {}]] as const) {
      expect([path, (await call(path, { method, cookie: somchai.cookie, body })).status]).toEqual([path, 403]);
    }
  });

  it("sends no one else's conversation down the event stream", async () => {
    const somchai = await signIn("somchai"), malee = await signIn("malee");
    const stream = await openSse(`http://127.0.0.1:${PORT}/api/events`, { "x-forwarded-for": "203.0.113.7", "x-forwarded-proto": "https", cookie: somchai.cookie });
    await stream.until((frame) => frame.kind === "hello");
    const hers = (await call(`/api/bots/${staffBot}/tasks`, { cookie: malee.cookie, body: { title: "malee private" } })).body.task.threadId;
    await call(`/api/bots/${otherBot}/tasks`, { owner: true, body: { title: "devops private" } });
    const mine = (await call(`/api/bots/${staffBot}/tasks`, { cookie: somchai.cookie, body: { title: "somchai own" } })).body.task.threadId;
    await stream.until((frame) => JSON.stringify(frame).includes(mine));
    const sent = JSON.stringify(stream.frames);
    for (const secret of [hers, "malee private", "devops private", otherBot]) expect(sent).not.toContain(secret);
    stream.close();
  });

  it("ends the sign-in of an account that was switched off, and every one when the feature is off", async () => {
    const malee = await signIn("malee"), somchai = await signIn("somchai");
    accounts.delete("malee");
    await expect.poll(async () => (await call("/api/bots", { cookie: malee.cookie })).status, { timeout: 5_000 }).toBe(401);
    expect((await call("/api/bots", { cookie: somchai.cookie })).status).toBe(200);
    await stop();
    await start({});
    expect((await call("/api/bots", { cookie: somchai.cookie })).status).toBe(401);
    expect((await call("/api/auth/protool", { body: { name: "somchai", password: "River-stone-42" } })).status).toBe(404);
  }, 90_000);
});

describe("a server that is one person's own", () => {
  beforeAll(async () => {
    child.kill();
    await waitForExit(child);
    await start({ OMB_PROTOOL_AUTH_URL: financeUrl, OMB_PROTOOL_AUTH_TOKEN: TOKEN, OMB_PROTOOL_OWNER: "Somchai" });
  }, 120_000);

  it("gives the owner the whole server and lets nobody else in", async () => {
    const owner = await signIn("somchai");
    expect(owner.scopes).toEqual(["admin", "client"]);
    expect((await call(`/api/bots/${otherBot}`, { cookie: owner.cookie })).status).toBe(200);
    expect((await call("/api/bots", { cookie: owner.cookie, body: { name: "Mine" } })).status).toBeLessThan(300);
    const other = await call("/api/auth/protool", { body: { name: "boss", password: "River-stone-42" } });
    expect(other.status).toBe(401);
  });

  it("ends the full-access session when the server stops being theirs", async () => {
    const owner = await signIn("somchai");
    child.kill();
    await waitForExit(child);
    await start({ OMB_PROTOOL_AUTH_URL: financeUrl, OMB_PROTOOL_AUTH_TOKEN: TOKEN });
    expect((await call("/api/bots", { cookie: owner.cookie })).status).toBeGreaterThanOrEqual(401);
  }, 120_000);
});
