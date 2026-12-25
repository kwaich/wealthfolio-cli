import { PassThrough } from "node:stream";
import { afterEach, describe, expect, it, vi } from "vitest";
import { getSecret } from "../../src/prompt";

/** A terminal that types `keys` once the prompt is listening. */
function terminal(keys: string) {
  const stdin = Object.assign(new PassThrough(), { isTTY: true, setRawMode: vi.fn() });
  vi.spyOn(process, "stdin", "get").mockReturnValue(stdin as unknown as typeof process.stdin);
  vi.spyOn(process.stderr, "write").mockImplementation(() => true);
  setImmediate(() => stdin.write(keys));
}

const ask = (fromStdin?: boolean) => getSecret({ envVar: "WF_PASSWORD", fromStdin, label: "? " });

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe("password prompt", () => {
  it("ignores arrow and other escape keys", async () => {
    terminal("ab\u001b[D\u001b[3~\u001bOCc\r");
    expect(await ask()).toBe("abc");
  });

  it("removes a whole character on backspace", async () => {
    terminal("a😀\u007f\r");
    expect(await ask()).toBe("a");
  });

  it("refuses an empty password", async () => {
    terminal("\r");
    await expect(ask()).rejects.toThrow("No password entered");
  });

  it("--password-stdin wins over the environment variable", async () => {
    vi.stubEnv("WF_PASSWORD", "from-env");
    terminal("typed\r");
    expect(await ask(true)).toBe("typed");
  });
});
