import { spawn, type ChildProcessWithoutNullStreams, type SpawnOptionsWithoutStdio } from "child_process";

export type Log = (text: string) => void;

export interface CommandResult {
  code: number;
  stdout: string;
  stderr: string;
}

/** Quotes a word for a POSIX shell. */
export function quote(word: string): string {
  return `'${word.replaceAll("'", `'\\''`)}'`;
}

export function runProcess(
  command: string,
  args: string[],
  options: SpawnOptionsWithoutStdio & { input?: Buffer | string } = {}
): Promise<CommandResult> {
  const { input, ...spawnOptions } = options;
  const { promise, resolve, reject } = Promise.withResolvers<CommandResult>();
  const child = spawn(command, args, { windowsHide: true, ...spawnOptions });
  const stdout: Buffer[] = [];
  const stderr: Buffer[] = [];
  child.stdout.on("data", (data: Buffer) => stdout.push(data));
  child.stderr.on("data", (data: Buffer) => stderr.push(data));
  child.on("error", (error: NodeJS.ErrnoException) => reject(describeSpawnError(command, error)));
  child.on("close", (code) =>
    resolve({ code: code ?? 1, stdout: Buffer.concat(stdout).toString(), stderr: Buffer.concat(stderr).toString() })
  );
  // A command that exits without reading its input closes the pipe; its exit code tells what happened.
  child.stdin.on("error", () => {});
  child.stdin.end(input);
  return promise;
}

export function describeSpawnError(command: string, error: NodeJS.ErrnoException): Error {
  if (error.code !== "ENOENT") return error;
  return new Error(
    `'${command}' was not found. Install Docker or Podman where the editor runs, or set codiumDevcontainer.dockerPath to its full path.`
  );
}

/** What `docker inspect` reports of a container, as far as the extension reads it. */
export interface ContainerInfo {
  Id: string;
  Name: string;
  Created: string;
  State: { Running: boolean };
  Config: { User: string; Labels: Record<string, string> | null };
}

export interface ExecOptions {
  user?: string;
  cwd?: string;
  env?: Record<string, string>;
  tty?: boolean;
}

export class Docker {
  readonly path: string;

  constructor(path: string) {
    this.path = path;
  }

  async run(args: string[], options: { input?: Buffer | string } = {}): Promise<string> {
    const result = await runProcess(this.path, args, options);
    if (result.code !== 0) throw new Error(result.stderr.trim() || `${this.path} ${args[0]} exited with code ${result.code}`);
    return result.stdout;
  }

  /** Containers made for any dev container configuration, by the CLI, this extension or VS Code. */
  async devContainers(): Promise<ContainerInfo[]> {
    const ids = (await this.run(["ps", "-aq", "--filter", "label=devcontainer.local_folder"])).split(/\s+/).filter(Boolean);
    if (ids.length === 0) return [];
    // A container removed since `ps` fails the command, while the others are still printed.
    const { stdout } = await runProcess(this.path, ["inspect", "--type", "container", ...ids]);
    return JSON.parse(stdout) as ContainerInfo[];
  }

  async isRunning(id: string): Promise<boolean> {
    const result = await runProcess(this.path, ["inspect", "--type", "container", "-f", "{{.State.Running}}", id]);
    return result.code === 0 && result.stdout.trim() === "true";
  }

  /** Arguments of `docker exec`, and the environment its values are passed in: they stay out of the process list. */
  execArgs(id: string, command: string[], options: ExecOptions = {}): { args: string[]; env: Record<string, string> } {
    const args = ["exec", options.tty ? "-it" : "-i"];
    if (options.user) args.push("-u", options.user);
    if (options.cwd) args.push("-w", options.cwd);
    const env: Record<string, string> = {};
    for (const [name, value] of Object.entries(options.env ?? {})) {
      // The client needs its own PATH, and Windows ignores the case of variable names.
      if (name.toUpperCase() in windowsReserved) {
        args.push("-e", `${name}=${value}`);
      } else {
        args.push("-e", name);
        env[name] = value;
      }
    }
    return { args: [...args, id, ...command], env };
  }

  spawnExec(id: string, command: string[], options: ExecOptions = {}): ChildProcessWithoutNullStreams {
    const { args, env } = this.execArgs(id, command, options);
    return spawn(this.path, args, { windowsHide: true, env: { ...process.env, ...env } });
  }

  exec(id: string, command: string[], options: ExecOptions & { input?: Buffer | string } = {}): Promise<CommandResult> {
    const { args, env } = this.execArgs(id, command, options);
    return runProcess(this.path, args, { input: options.input, env: { ...process.env, ...env } });
  }
}

const windowsReserved: Record<string, true> = { PATH: true, HOME: true, USERPROFILE: true, TEMP: true, TMP: true, SYSTEMROOT: true, DOCKER_HOST: true, DOCKER_CONTEXT: true, DOCKER_CONFIG: true };
