// Node stand-in for upstream apps/frontend/src/features/profiles/session.ts.
// Only profileFetch is used by the vendored core.ts.
import { AuthError, ServerError } from "../errors";
import { send } from "../transport";
import { notifyUnauthorized } from "./auth-token";

const PROFILE_HINT = "Run `wf profile list`, then `wf profile use <id>` to unlock a profile.";

export async function profileFetch(
  input: RequestInfo | URL,
  init: RequestInit = {},
): Promise<Response> {
  const response = await send(String(input), init, { scoped: true });
  // A reply cut off here would reach invoke as a TypeError, which reads as bad arguments.
  await response
    .clone()
    .arrayBuffer()
    .catch((error: Error) => {
      if (error.name === "TimeoutError") throw error;
      throw new ServerError(
        `The connection dropped while reading the reply: ${error.message}`,
        response.status,
        (init.method ?? "GET") === "GET"
          ? undefined
          : "If this was a write, it may have happened. Check before you try again.",
      );
    });
  if (response.ok && response.headers.get("content-type")?.includes("text/html")) {
    notifyUnauthorized("signIn");
  }
  await rejectErrors(response);
  return response;
}

/**
 * Throws for every error status but 401, which each caller reports. The
 * vendored invoke reduces an error to a code (see shims/backend-error) and reads
 * only JSON bodies, while request-body rejections (422 "missing field
 * `accountType`") are plain text, so report the server's own message.
 */
export async function rejectErrors(response: Response): Promise<void> {
  if (response.ok || response.status === 401) return;
  const text = (await response.text()).trim();
  // Profile admission failures are 423 with a plain-text body. Upstream revokes
  // the browser's profile session here; the CLI reports it.
  if (response.status === 423 && text.startsWith("PROFILE_")) {
    throw new AuthError(text, PROFILE_HINT);
  }
  throw new ServerError(errorMessage(text) || response.statusText, response.status);
}

function errorMessage(text: string): string {
  try {
    const body = JSON.parse(text) as { message?: unknown; errorCode?: unknown; error?: unknown };
    for (const value of [body.message, body.errorCode, body.error]) {
      if (typeof value === "string") return value;
    }
  } catch {
    // plain-text error body
  }
  return text;
}
