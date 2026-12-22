import type { ChildProcessWithoutNullStreams } from "child_process";
import { randomUUID } from "crypto";

export interface ShellResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

export class ShellClosedError extends Error {}

/** Longest end-of-command mark on stdout: newline, UUID, exit code, newline. */
const MARK_LENGTH = 1 + 36 + 3 + 1;

/**
 * One POSIX shell in the container that runs scripts in turn. Starting `docker exec` takes over 100 ms on Windows; a
 * script in a running shell takes a few. Each script ends with a random mark on both streams, so output stays binary.
 */
class Shell {
  private readonly child: ChildProcessWithoutNullStreams;
  private readonly mark = randomUUID();
  private stdout: Buffer[] = [];
  private stderr = "";
  private pending?: { resolve: (result: ShellResult) => void; reject: (error: Error) => void };
  closed = false;

  constructor(child: ChildProcessWithoutNullStreams) {
    this.child = child;
    child.stdout.on("data", (data: Buffer) => {
      this.stdout.push(data);
      this.settle();
    });
    child.stderr.on("data", (data: Buffer) => {
      this.stderr += data.toString();
      this.settle();
    });
    child.stdin.on("error", () => {});
    child.on("error", (error) => this.close(error.message));
    child.on("close", () => this.close(this.stderr.trim()));
  }

  run(script: string): Promise<ShellResult> {
    if (this.closed) return Promise.reject(new ShellClosedError("The container's shell is closed."));
    const { promise, resolve, reject } = Promise.withResolvers<ShellResult>();
    this.pending = { resolve, reject };
    this.child.stdin.write(
      `(\n${script}\n) </dev/null\nprintf '\\n${this.mark}%d\\n' "$?"; printf '${this.mark}\\n' >&2\n`
    );
    return promise;
  }

  private settle() {
    if (!this.pending || !this.stderr.endsWith(`${this.mark}\n`)) return;
    let tail = this.stdout.at(-1) ?? Buffer.alloc(0);
    for (let index = this.stdout.length - 2; tail.length < MARK_LENGTH && index >= 0; index--) {
      tail = Buffer.concat([this.stdout[index], tail]);
    }
    const start = tail.lastIndexOf(`\n${this.mark}`);
    if (start < 0 || tail.at(-1) !== 10) return;
    const code = Number(tail.subarray(start + 1 + this.mark.length).toString());
    const stdout = Buffer.concat(this.stdout);
    const result = {
      code,
      stdout: stdout.subarray(0, stdout.length - (tail.length - start)),
      stderr: this.stderr.slice(0, -this.mark.length - 1)
    };
    const { resolve } = this.pending;
    this.pending = undefined;
    this.stdout = [];
    this.stderr = "";
    resolve(result);
  }

  private close(reason: string) {
    this.closed = true;
    this.pending?.reject(new ShellClosedError(reason || "The connection to the container was lost."));
    this.pending = undefined;
  }

  dispose() {
    this.child.stdin.end();
    this.child.kill();
  }
}

/** Runs scripts in up to `size` shells, started when all others are busy. */
export class ShellPool {
  private readonly start: () => ChildProcessWithoutNullStreams;
  private readonly size: number;
  private shells: Shell[] = [];
  private readonly idle: Shell[] = [];
  private readonly waiting: ((shell: Shell | Error) => void)[] = [];
  private disposed = false;

  constructor(start: () => ChildProcessWithoutNullStreams, size = 4) {
    this.start = start;
    this.size = size;
  }

  async run(script: string): Promise<ShellResult> {
    const shell = await this.acquire();
    try {
      return await shell.run(script);
    } finally {
      this.release(shell);
    }
  }

  private acquire(): Promise<Shell> {
    if (this.disposed) return Promise.reject(new ShellClosedError("The container is disconnected."));
    for (let shell = this.idle.pop(); shell; shell = this.idle.pop()) {
      if (!shell.closed) return Promise.resolve(shell);
    }
    this.shells = this.shells.filter((shell) => !shell.closed);
    if (this.shells.length < this.size) {
      const shell = new Shell(this.start());
      this.shells.push(shell);
      return Promise.resolve(shell);
    }
    const { promise, resolve, reject } = Promise.withResolvers<Shell>();
    this.waiting.push((next) => (next instanceof Error ? reject(next) : resolve(next)));
    return promise;
  }

  private release(shell: Shell) {
    const next = this.waiting.shift();
    if (next) {
      // A closed shell fails the waiting script too: the container is gone.
      next(shell);
    } else if (!shell.closed) {
      this.idle.push(shell);
    }
  }

  dispose() {
    this.disposed = true;
    for (const shell of this.shells) shell.dispose();
    for (const next of this.waiting.splice(0)) next(new ShellClosedError("The container is disconnected."));
  }
}
