import { createInterface } from "node:readline";
import { Writable } from "node:stream";

/**
 * Ask one question on the terminal. With `secret` the typed text is not echoed.
 * Returns "" when stdin is not a terminal and has no data.
 * @param {string} question
 * @param {{ secret?: boolean, input?: NodeJS.ReadableStream, output?: NodeJS.WritableStream }} [opts]
 */
export function ask(question, opts = {}) {
  const input = opts.input ?? process.stdin;
  const output = opts.output ?? process.stderr;
  return new Promise((resolve, reject) => {
    output.write(question);
    let muted = false;
    const sink = new Writable({
      write(chunk, _enc, cb) {
        if (!muted) {
          output.write(chunk);
        }
        cb();
      },
    });
    const rl = createInterface({
      input,
      output: sink,
      terminal: Boolean(opts.secret && /** @type {any} */ (input).isTTY),
    });
    muted = Boolean(opts.secret);
    let answered = false;
    // Ctrl-C at a hidden prompt (raw mode: the terminal sends no signal): end the command with exit code 130.
    rl.on("SIGINT", () => {
      answered = true;
      output.write("\n");
      rl.close();
      const e = new Error("Interrupted.");
      /** @type {any} */ (e).exitCode = 130;
      reject(e);
    });
    rl.question("", (answer) => {
      answered = true;
      if (opts.secret) {
        output.write("\n");
      }
      rl.close();
      resolve(answer.trim());
    });
    rl.on("close", () => {
      if (!answered) {
        resolve("");
      }
    });
  });
}

/** @param {NodeJS.ReadableStream} stream */
export async function readAll(stream) {
  let text = "";
  for await (const chunk of stream) {
    text += chunk;
  }
  return text;
}
