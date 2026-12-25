import { chmodSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { BASE, json, mockFetch, run, text, useTempConfig } from "../helpers";

const cfg = useTempConfig();
const sessionFile = () => join(cfg.dir(), "session.json");
const readSession = () =>
  JSON.parse(readFileSync(sessionFile(), "utf8")) as Record<string, unknown>;
const writeSession = (s: Record<string, unknown>) =>
  writeFileSync(sessionFile(), JSON.stringify({ url: BASE, ...s }));

const PROFILE = { id: "p1", name: "Personal", lockEnabled: false };

function server(overrides: Partial<Record<string, () => Response>> = {}) {
  return mockFetch((req) => {
    const key = `${req.method} ${req.path}`;
    if (overrides[key]) return overrides[key]!();
    switch (key) {
      case "GET /api/v1/auth/status":
        return json({ requiresPassword: true, oidcEnabled: false });
      case "POST /api/v1/auth/login":
        return (req.body as { password: string }).password === "secret"
          ? json(
              { authenticated: true, expiresIn: 3600 },
              { cookies: ["wf_session=jwt-1; HttpOnly; SameSite=Lax; Path=/api; Max-Age=3600"] },
            )
          : json({ error: "Invalid password" }, { status: 401 });
      case "POST /api/v1/profiles/get_profile_state":
        return json({
          profiles: [PROFILE],
          session: { profileId: "p1", scopeId: "scope-1" },
        });
      case "GET /api/v1/auth/me":
        return req.headers.authorization
          ? json({ authenticated: true })
          : json({}, { status: 401 });
      default:
        return json([]);
    }
  });
}

describe("wf login", () => {
  beforeEach(() => {
    vi.stubEnv("WF_PASSWORD", "secret");
  });

  it("takes the JWT from Set-Cookie, not the body, and caches it with mode 0600", async () => {
    const seen = server();
    const res = await run("login");
    expect(res.code).toBe(0);
    expect(res.json()).toMatchObject({ authenticated: true, profile: { id: "p1" } });
    const login = seen.find((r) => r.path === "/api/v1/auth/login")!;
    expect(login.body).toEqual({ password: "secret" });
    const state = seen.find((r) => r.path === "/api/v1/profiles/get_profile_state")!;
    expect(state.headers.authorization).toBe("Bearer jwt-1");
    const session = readSession();
    expect(session).toMatchObject({
      url: BASE,
      token: "jwt-1",
      scopeId: "scope-1",
      profileId: "p1",
    });
    expect(statSync(sessionFile()).mode & 0o777).toBe(0o600);
    expect(JSON.stringify(session)).not.toContain("secret");
  });

  it("exits 3 on a wrong password", async () => {
    vi.stubEnv("WF_PASSWORD", "nope");
    server();
    const res = await run("login");
    expect(res.code).toBe(3);
    expect(res.stderr).toContain("Wrong password");
  });

  it("exits 3 when the login response has no wf_session cookie", async () => {
    server({ "POST /api/v1/auth/login": () => json({ authenticated: true, expiresIn: 60 }) });
    const res = await run("login");
    expect(res.code).toBe(3);
    expect(res.stderr).toContain("no wf_session cookie");
  });

  it("accepts --token and checks it with /auth/me", async () => {
    const seen = server();
    const res = await run("login", "--token", "pasted-jwt");
    expect(res.code).toBe(0);
    expect(seen.find((r) => r.path === "/api/v1/auth/me")!.headers.authorization).toBe(
      "Bearer pasted-jwt",
    );
    expect(readSession().token).toBe("pasted-jwt");
  });

  it("saves --url to the config file", async () => {
    server();
    await run("--url", `${BASE}/api/v1/`, "login");
    expect(JSON.parse(readFileSync(join(cfg.dir(), "config.json"), "utf8"))).toEqual({ url: BASE });
  });

  it("unlocks the configured profile when the server opens none", async () => {
    writeFileSync(join(cfg.dir(), "config.json"), JSON.stringify({ profile: "Work" }));
    const seen = server({
      "POST /api/v1/profiles/get_profile_state": () =>
        json({
          profiles: [PROFILE, { id: "p2", name: "Work", lockEnabled: false }],
          session: null,
        }),
      "POST /api/v1/profiles/unlock_profile": () => json({ profileId: "p2", scopeId: "scope-2" }),
    });
    const res = await run("login");
    expect(res.json()).toMatchObject({ profile: { id: "p2", name: "Work" } });
    expect(seen.find((r) => r.path.endsWith("/unlock_profile"))!.body).toEqual({ profileId: "p2" });
    expect(readSession().scopeId).toBe("scope-2");
  });

  it("lists profiles when several exist and none is chosen", async () => {
    server({
      "POST /api/v1/profiles/get_profile_state": () =>
        json({ profiles: [PROFILE, { id: "p2", name: "Work", lockEnabled: true }], session: null }),
    });
    const res = await run("login");
    expect(res.json()).toMatchObject({ profile: null, profiles: [{ id: "p1" }, { id: "p2" }] });
  });
});

describe("session refresh and profile header", () => {
  it("replaces the cached token when a response carries a refreshed Set-Cookie", async () => {
    writeSession({ token: "old", scopeId: "scope-1" });
    mockFetch(() => json([], { cookies: ["wf_session=new; HttpOnly; Path=/api; Max-Age=3600"] }));
    expect((await run("call", "get_accounts")).code).toBe(0);
    expect(readSession().token).toBe("new");
  });

  it("ignores a cleared cookie (empty value)", async () => {
    writeSession({ token: "keep" });
    mockFetch(() => json([], { cookies: ["wf_session=; Path=/api; Max-Age=0"] }));
    await run("call", "get_accounts");
    expect(readSession().token).toBe("keep");
  });

  it("sends x-wf-profile-scope with the cached scope", async () => {
    writeSession({ token: "t", scopeId: "scope-9" });
    const seen = mockFetch(() => json([]));
    await run("call", "get_accounts");
    expect(seen[0]!.headers["x-wf-profile-scope"]).toBe("scope-9");
    expect(seen[0]!.headers.authorization).toBe("Bearer t");
  });

  it("omits the profile header when no scope is cached", async () => {
    writeSession({ token: "t" });
    const seen = mockFetch(() => json([]));
    await run("call", "get_accounts");
    expect(seen[0]!.headers["x-wf-profile-scope"]).toBeUndefined();
  });

  it("captures and resends the wf_browser owner cookie of a no-auth server", async () => {
    const seen = mockFetch(() =>
      json([], { cookies: ["wf_browser=b-1; Path=/; HttpOnly; SameSite=Strict"] }),
    );
    await run("call", "get_accounts");
    await run("call", "get_accounts");
    expect(seen[1]!.headers.cookie).toBe("wf_browser=b-1");
  });

  it("ignores a session cached for another server URL", async () => {
    writeFileSync(sessionFile(), JSON.stringify({ url: "http://other", token: "x" }));
    const seen = mockFetch(() => json([]));
    await run("call", "get_accounts");
    expect(seen[0]!.headers.authorization).toBeUndefined();
  });

  it("uses WF_TOKEN without writing it to disk", async () => {
    vi.stubEnv("WF_TOKEN", "env-token");
    const seen = mockFetch(() => json([], { cookies: ["wf_session=refreshed; Path=/api"] }));
    await run("call", "get_accounts");
    expect(seen[0]!.headers.authorization).toBe("Bearer env-token");
    expect(() => readSession()).toThrow();
  });
});

describe("auth failures", () => {
  it("exits 3 on 401", async () => {
    writeSession({ token: "expired" });
    mockFetch(() => json({ error: "Token expired" }, { status: 401 }));
    const res = await run("call", "get_accounts");
    expect(res.code).toBe(3);
    expect(res.stderr).toContain("wf login");
  });

  it("exits 3 with the server text on PROFILE_LOCKED (423)", async () => {
    writeSession({ token: "t" });
    mockFetch(() => text("PROFILE_LOCKED", 423));
    const res = await run("call", "get_accounts");
    expect(res.code).toBe(3);
    expect(res.stderr).toContain("PROFILE_LOCKED");
    expect(res.stderr).toContain("wf profile use");
  });

  it("exits 3 when a proxy answers with an HTML sign-in page", async () => {
    mockFetch(() => new Response("<html>", { headers: { "content-type": "text/html" } }));
    const res = await run("call", "get_accounts");
    expect(res.code).toBe(3);
    expect(res.stderr).toContain("HTML");
  });

  it("exits 1 when the server cannot be reached", async () => {
    vi.stubGlobal("fetch", () => Promise.reject(new TypeError("fetch failed")));
    const res = await run("call", "get_accounts");
    expect(res.code).toBe(1);
    expect(res.stderr).toContain("Cannot reach");
  });
});

describe("wf profile", () => {
  it("use: unlocks a locked profile with WF_PROFILE_PASSWORD as proof", async () => {
    writeSession({ token: "t" });
    vi.stubEnv("WF_PROFILE_PASSWORD", "pp");
    const seen = server({
      "POST /api/v1/profiles/get_profile_state": () =>
        json({ profiles: [{ id: "p2", name: "Work", lockEnabled: true }], session: null }),
      "POST /api/v1/profiles/unlock_profile": () => json({ profileId: "p2", scopeId: "s2" }),
    });
    const res = await run("profile", "use", "Work");
    expect(res.code).toBe(0);
    expect(seen.find((r) => r.path.endsWith("/unlock_profile"))!.body).toEqual({
      profileId: "p2",
      proof: "pp",
    });
    expect(readSession()).toMatchObject({ scopeId: "s2", profileId: "p2" });
  });

  it("use: exits 2 for an unknown profile", async () => {
    writeSession({ token: "t" });
    server();
    expect((await run("profile", "use", "nope")).code).toBe(2);
  });

  it("lock: clears the cached scope", async () => {
    writeSession({ token: "t", scopeId: "s1", profileId: "p1" });
    server({ "POST /api/v1/profiles/lock_profile": () => json(null) });
    expect((await run("profile", "lock")).code).toBe(0);
    expect(readSession().scopeId).toBeUndefined();
  });
});

describe("wf logout", () => {
  it("posts /auth/logout and deletes the session file", async () => {
    writeSession({ token: "t" });
    const seen = mockFetch(() => new Response(null, { status: 204 }));
    expect((await run("logout")).code).toBe(0);
    expect(seen[0]).toMatchObject({ method: "POST", path: "/api/v1/auth/logout" });
    expect(() => readSession()).toThrow();
  });
});

describe("session file writes", () => {
  it("replaces the file in one step, 0600, with no temporary file left", async () => {
    const { saveSession } = await import("../../src/store");
    writeFileSync(sessionFile(), "{}", { mode: 0o644 });
    const before = statSync(sessionFile()).ino;
    saveSession({ url: BASE, token: "t1" });
    // A rename gives a new inode; an in-place write, which a crash can truncate, keeps it.
    expect(statSync(sessionFile()).ino).not.toBe(before);
    expect(statSync(sessionFile()).mode & 0o777).toBe(0o600);
    expect(JSON.parse(readFileSync(sessionFile(), "utf8"))).toEqual({ url: BASE, token: "t1" });
    expect(readdirSync(cfg.dir()).filter((f) => f.endsWith(".tmp"))).toEqual([]);
  });
});

describe("a saved session survives", () => {
  const saved = { url: BASE, token: "works", scopeId: "s1", profileId: "p1" };

  it("a wrong password", async () => {
    writeSession(saved);
    vi.stubEnv("WF_PASSWORD", "nope");
    server();
    expect((await run("login")).code).toBe(3);
    expect(readSession()).toEqual(saved);
  });

  it("a rejected --token", async () => {
    writeSession(saved);
    server({ "GET /api/v1/auth/me": () => json({}, { status: 401 }) });
    expect((await run("login", "--token", "bad")).code).toBe(3);
    expect(readSession()).toEqual(saved);
  });

  it("a one-off --url call to a server that sets an owner cookie", async () => {
    writeSession(saved);
    mockFetch(() => json([], { cookies: ["wf_browser=b-2; Path=/"] }));
    expect((await run("--url", "http://other.test", "call", "get_accounts")).code).toBe(0);
    expect(readSession()).toEqual(saved);
  });

  it("a one-off --url call when the saved server needs no password", async () => {
    const noAuth = { url: BASE, scopeId: "s1", browserId: "b-1" };
    writeSession(noAuth);
    mockFetch(() => json([], { cookies: ["wf_browser=b-2; Path=/"] }));
    await run("--url", "http://other.test", "call", "get_accounts");
    expect(readSession()).toEqual(noAuth);
  });

  it("a one-off --url logout from another server", async () => {
    writeSession(saved);
    mockFetch(() => new Response(null, { status: 204 }));
    expect((await run("--url", "http://other.test", "logout")).code).toBe(0);
    expect(readSession()).toEqual(saved);
  });
});

describe("logging in to another server without a password", () => {
  it("replaces the saved session", async () => {
    writeSession({ url: "http://other.test", token: "old" });
    server({
      "GET /api/v1/auth/status": () => json({ requiresPassword: false, oidcEnabled: false }),
    });
    expect((await run("login")).code).toBe(0);
    expect(readSession()).toMatchObject({ url: BASE, scopeId: "scope-1" });
    expect(readSession().token).toBeUndefined();
  });
});

describe("a reply cut off after the request was sent", () => {
  it("exits 1 and warns that a write may have happened, not 'Bad arguments'", async () => {
    mockFetch(
      () =>
        new Response(new ReadableStream({ start: (c) => c.error(new TypeError("terminated")) }), {
          headers: { "content-type": "application/json" },
        }),
    );
    const res = await run("call", "create_account", "--args", '{"account":{"name":"a"}}');
    expect(res.stderr).not.toContain("Bad arguments");
    expect(res.stderr).toContain("may have happened");
    expect(res.code).toBe(1);
  });
});

describe("login edge cases", () => {
  beforeEach(() => {
    vi.stubEnv("WF_PASSWORD", "secret");
  });

  it("saves the session even with WF_TOKEN set, and says WF_TOKEN still wins", async () => {
    vi.stubEnv("WF_TOKEN", "env-token");
    server();
    const res = await run("login");
    expect(res.code).toBe(0);
    expect(readSession().token).toBe("jwt-1");
    expect(res.stderr).toContain("WF_TOKEN is set");
  });

  it.each([["logout"], ["profile", "use", "p1"]])(
    "%s warns that WF_TOKEN still applies",
    async (...args) => {
      vi.stubEnv("WF_TOKEN", "env-token");
      server();
      expect((await run(...args)).stderr).toContain("WF_TOKEN is set");
    },
  );

  it("refuses an unknown --profile and does not save it", async () => {
    server();
    const res = await run("login", "--profile", "Wrok");
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("Personal (p1)");
    expect((await run("config")).json()).not.toHaveProperty("profile");
  });

  it("refuses a URL with credentials without printing them", async () => {
    server();
    const res = await run("login", "--url", "https://me:hunter2@wf.test");
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("user name or password");
    expect(res.stderr).not.toContain("hunter2");
  });

  it("does not echo a password in a URL that has no scheme", async () => {
    server();
    const res = await run("login", "--url", "me:hunter2@wf.test");
    expect(res.code).toBe(2);
    expect(res.stderr).not.toContain("hunter2");
  });
});

describe("logout with WF_TOKEN", () => {
  it("still deletes the saved session", async () => {
    writeSession({ token: "saved" });
    vi.stubEnv("WF_TOKEN", "env-token");
    server();
    expect((await run("logout")).code).toBe(0);
    expect(() => readSession()).toThrow("ENOENT");
  });
});

describe("config and session files", () => {
  it("says a file cannot be read, not that it cannot be parsed", async () => {
    mkdirSync(sessionFile());
    server();
    const res = await run("status");
    expect(res.code).toBe(2);
    expect(res.stderr).toContain("Cannot read");
  });

  it("warns, and keeps the result, when a refreshed token cannot be saved", async () => {
    writeSession({ token: "old" });
    mockFetch(() => json({ id: "new" }, { cookies: ["wf_session=fresh; Path=/api"] }));
    chmodSync(cfg.dir(), 0o500);
    try {
      const res = await run("call", "create_activity", "--args", '{"activity":{}}');
      expect(res.code).toBe(0);
      expect(res.json()).toEqual({ id: "new" });
      expect(res.stderr).toContain("Cannot save the session");
    } finally {
      chmodSync(cfg.dir(), 0o700);
    }
  });
});
