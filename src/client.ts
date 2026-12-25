import { COMMANDS, invoke as upstreamInvoke } from "./contract";
import { AuthError, ServerError, UsageError, WfError } from "./errors";
import { notifyUnauthorized } from "./shims/auth-token";
import { rejectErrors } from "./shims/session";
import {
  clearSession,
  loadConfig,
  loadSession,
  normalizeUrl,
  saveSession,
  type Config,
  type Session,
} from "./store";
import {
  send,
  setTransport,
  SESSION_COOKIE,
  parseSetCookies,
  type TransportState,
} from "./transport";

const API = "/api/v1";

interface ProfileSummary {
  id: string;
  name: string;
  lockEnabled: boolean;
}

interface ProfileState {
  profiles: ProfileSummary[];
  session: { profileId: string; scopeId: string } | null;
}

interface AuthStatus {
  requiresPassword: boolean;
  oidcEnabled: boolean;
}

interface OpenOptions {
  /** --url flag; wins over WF_URL and the config file. */
  url?: string;
  /** Config to use instead of the config file, for example one not saved yet. */
  config?: Config;
  /** False when WF_TOKEN is not meant for this server. */
  envToken?: boolean;
}

function resolveUrl(flag: string | undefined, config: Config) {
  const raw = flag || process.env.WF_URL || config.url;
  if (!raw) {
    throw new UsageError(
      "No server URL configured.",
      "Run `wf login --url <server>`, or set WF_URL.",
    );
  }
  return normalizeUrl(raw);
}

/** One server connection: resolved URL, cached session, and the shared transport. */
export class Client {
  readonly state: TransportState;
  private persist: boolean;
  /** False while the session file holds a login to another server. */
  private owns: boolean;

  constructor(
    readonly url: string,
    readonly config: Config,
    session: Session | undefined,
    envToken?: string,
  ) {
    const cached = session?.url === url ? session : undefined;
    this.state = {
      baseUrl: url,
      token: envToken ?? cached?.token,
      scopeId: cached?.scopeId,
      browserId: cached?.browserId,
    };
    this.profileId = cached?.profileId;
    // A token from WF_TOKEN stays in the environment, never on disk.
    this.persist = envToken === undefined;
    // A one-off --url or WF_URL must not replace that login.
    this.owns = !session || session.url === url || config.url === url;
    setTransport({ state: this.state, onChange: () => this.saveRefreshed() });
  }

  profileId?: string;

  static open({ url, config = loadConfig(), envToken = true }: OpenOptions = {}): Client {
    return new Client(
      resolveUrl(url, config),
      config,
      loadSession(),
      (envToken && process.env.WF_TOKEN) || undefined,
    );
  }

  save(): void {
    if (!this.persist || !this.owns) return;
    saveSession({
      url: this.url,
      token: this.state.token,
      scopeId: this.state.scopeId,
      profileId: this.profileId,
      browserId: this.state.browserId,
    });
  }

  /** A refreshed token arrives with a reply: failing here would hide that the request worked. */
  private saveRefreshed(): void {
    try {
      this.save();
    } catch (error) {
      process.stderr.write(`warning: Cannot save the session: ${(error as Error).message}\n`);
    }
  }

  clear(): void {
    this.reset();
    if (this.owns) clearSession();
  }

  /** A new login is saved, even when the client was opened with WF_TOKEN. */
  private claim(): void {
    this.owns = true;
    this.persist = true;
  }

  /** Login to a server without a password: replaces any saved session. */
  loginWithoutPassword(): void {
    this.claim();
    this.clear();
  }

  /** Forgets the session in memory only, so a failed login keeps the saved one. */
  private reset(): void {
    this.state.token = undefined;
    this.state.scopeId = undefined;
    this.profileId = undefined;
  }

  /** Runs one command from the vendored COMMANDS map through upstream invoke. */
  async invoke<T = unknown>(command: string, payload?: Record<string, unknown>): Promise<T> {
    if (!Object.hasOwn(COMMANDS, command)) {
      throw new UsageError(`Unknown command: ${command}`, "Run `wf commands` to list commands.");
    }
    try {
      return await upstreamInvoke<T>(command, payload);
    } catch (error) {
      throw toWfError(error, command);
    }
  }

  async authStatus(): Promise<AuthStatus> {
    const res = await send(`${API}/auth/status`);
    // This route needs no login, so a 401 comes from something in front of the server.
    if (res.status === 401) {
      throw new ServerError(
        "The server refused a request that needs no login (401). A proxy may be in front of it.",
        res.status,
      );
    }
    return this.json<AuthStatus>(res);
  }

  /** True when the server accepts the cached token (or needs none). */
  async isAuthenticated(): Promise<boolean> {
    const res = await send(`${API}/auth/me`);
    if (res.status === 401) return false;
    await this.json(res);
    return true;
  }

  async login(password: string): Promise<void> {
    this.reset();
    const res = await send(`${API}/auth/login`, {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: JSON.stringify({ password }),
    });
    if (res.status === 401) throw new AuthError("Wrong password.");
    if (res.status === 429) {
      throw new ServerError("Too many login attempts. The server allows 5 per minute.", 429);
    }
    await this.json(res);
    // send() already stored the token from Set-Cookie; check that it came.
    if (!this.state.token) {
      const names = [...parseSetCookies(res.headers).keys()].join(", ") || "none";
      throw new AuthError(
        `Login succeeded but the response had no ${SESSION_COOKIE} cookie (cookies: ${names}).`,
        "A proxy may strip Set-Cookie. Use `wf login --token <jwt>` instead.",
      );
    }
    this.claim();
    this.save();
  }

  async loginWithToken(token: string): Promise<void> {
    this.reset();
    this.state.token = token;
    if (!(await this.isAuthenticated())) {
      this.state.token = undefined;
      throw new AuthError("The server rejected the token.");
    }
    this.claim();
    this.save();
  }

  async logout(): Promise<void> {
    try {
      if (this.state.token) await send(`${API}/auth/logout`, { method: "POST" });
    } finally {
      this.clear();
    }
  }

  /** POST /api/v1/profiles/{command}. These commands are not in COMMANDS. */
  async profileCommand<T>(command: string, payload: Record<string, unknown> = {}): Promise<T> {
    const res = await send(
      `${API}/profiles/${command}`,
      {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
      },
      { scoped: true },
    );
    return this.json<T>(res);
  }

  async profileState(): Promise<ProfileState> {
    return this.profileCommand<ProfileState>("get_profile_state");
  }

  /**
   * Gets a profile session after login. The server opens one on its own when
   * it has exactly one profile without a password. Otherwise, the configured
   * profile is unlocked when it needs no password.
   */
  async ensureProfile(): Promise<ProfileState> {
    const state = await this.profileState();
    if (state.session) {
      this.adopt(state.session);
      return state;
    }
    const wanted = this.config.profile;
    const target = wanted
      ? state.profiles.find((p) => p.id === wanted || p.name === wanted)
      : undefined;
    if (target && !target.lockEnabled) {
      await this.unlockProfile(target.id);
      return { ...state, session: { profileId: target.id, scopeId: this.state.scopeId! } };
    }
    return state;
  }

  async unlockProfile(profileId: string, password?: string): Promise<void> {
    const session = await this.profileCommand<{ profileId: string; scopeId: string }>(
      "unlock_profile",
      { profileId, ...(password === undefined ? {} : { proof: password }) },
    );
    this.adopt(session);
  }

  async lockProfile(): Promise<void> {
    await this.profileCommand<null>("lock_profile");
    this.state.scopeId = undefined;
    this.profileId = undefined;
    this.save();
  }

  private adopt(session: { profileId: string; scopeId: string }): void {
    this.state.scopeId = session.scopeId;
    this.profileId = session.profileId;
    this.save();
  }

  private async json<T = unknown>(res: Response): Promise<T> {
    await rejectErrors(res);
    if (res.status === 401) notifyUnauthorized();
    if (res.headers.get("content-type")?.includes("text/html")) notifyUnauthorized("signIn");
    const text = await res.text();
    return (text ? JSON.parse(text) : undefined) as T;
  }
}

function toWfError(error: unknown, command: string): WfError {
  if (
    error instanceof ServerError &&
    !error.hint &&
    (error.status === 400 || error.status === 422)
  ) {
    return new ServerError(
      error.message,
      error.status,
      `Check the payload with \`wf schema ${command}\`.`,
    );
  }
  if (error instanceof WfError) return error;
  // The vendored switch reads payload keys directly, so a missing key is a TypeError.
  if (error instanceof TypeError) {
    return new UsageError(
      `Bad arguments for ${command}: ${error.message}`,
      `Check the payload with \`wf schema ${command}\`.`,
    );
  }
  if (!(error instanceof Error)) return new ServerError(String(error));
  if (error.name === "TimeoutError") return new ServerError(`${command} timed out.`);
  return new ServerError(error.message);
}
