import { readFileSync } from "node:fs";
import { text } from "node:stream/consumers";
import { UsageError } from "./errors";

/** Reads all of stdin as text. */
export const readStdin = (): Promise<string> => text(process.stdin);

/** Reads a file, or stdin for "-". */
export async function readFileArg(file: string): Promise<string> {
  try {
    return file === "-" ? await readStdin() : readFileSync(file, "utf8");
  } catch (error) {
    throw new UsageError(`Cannot read ${file}: ${(error as Error).message}`);
  }
}

// Arrow, Home, Delete and function keys arrive as escape sequences.
const ESC = String.fromCharCode(27);
const ESCAPE_KEYS = new RegExp(`${ESC}(\\[[0-9;]*[A-Za-z~]|O.)?`, "g");

/** Reads a secret from the terminal without echo. Refuses when stdin is not a TTY. */
async function promptSecret(label: string): Promise<string> {
  const { stdin, stderr } = process;
  if (!stdin.isTTY) {
    throw new UsageError(
      "No password given and stdin is not a terminal.",
      "Set WF_PASSWORD, or pipe it with --password-stdin.",
    );
  }
  stderr.write(label);
  stdin.setRawMode(true);
  stdin.resume();
  stdin.setEncoding("utf8");
  return new Promise((resolve, reject) => {
    let value = "";
    const done = (error?: Error) => {
      stdin.setRawMode(false);
      stdin.pause();
      stdin.off("data", onData);
      stderr.write("\n");
      if (error) reject(error);
      else if (!value) reject(new UsageError("No password entered."));
      else resolve(value);
    };
    const onData = (data: string) => {
      for (const ch of data.replace(ESCAPE_KEYS, "")) {
        if (ch === "\r" || ch === "\n" || ch === "\u0004") return done();
        if (ch === "\u0003") return done(new UsageError("Cancelled."));
        if (ch === "\u007f" || ch === "\b") value = [...value].slice(0, -1).join("");
        else value += ch;
      }
    };
    stdin.on("data", onData);
  });
}

/** Secret from stdin (--password-stdin), else from an env var, else from a prompt. */
export async function getSecret(opts: {
  envVar: string;
  fromStdin?: boolean;
  label: string;
}): Promise<string> {
  if (opts.fromStdin) {
    // Typed at a terminal, the password goes to the prompt, which does not echo.
    if (process.stdin.isTTY) return promptSecret(opts.label);
    const text = (await readStdin()).replace(/\r?\n$/, "");
    if (!text) throw new UsageError("--password-stdin got an empty value.");
    return text;
  }
  return process.env[opts.envVar] || promptSecret(opts.label);
}
