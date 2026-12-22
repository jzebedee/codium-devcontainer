import type { ChildProcessWithoutNullStreams } from "child_process";
import * as fs from "fs";
import * as path from "path";
import { ContainerFiles } from "./containerFiles.ts";
import { type Configuration, gitSafeDirectoryEnv } from "./devcontainer.ts";
import { type CommandResult, type Docker, quote } from "./docker.ts";
import { ShellPool } from "./shell.ts";

/** A running container, seen as its remote user. Everything goes through `docker exec`; nothing listens in it. */
export class Connection {
  readonly docker: Docker;
  readonly containerId: string;
  readonly configuration: Configuration;
  /** The remote user's login shell. */
  readonly loginShell: string;
  /** The remote user's home folder. */
  readonly home: string;
  readonly files: ContainerFiles;
  private readonly shells: ShellPool;
  private readonly arch: string;
  private userEnvironment?: Promise<string>;
  private ripgrepPath?: Promise<string>;

  private constructor(docker: Docker, containerId: string, configuration: Configuration, shells: ShellPool, facts: string[]) {
    this.docker = docker;
    this.containerId = containerId;
    this.configuration = configuration;
    this.shells = shells;
    [this.loginShell, this.home, this.arch] = facts;
    this.files = new ContainerFiles(shells);
  }

  static async open(docker: Docker, containerId: string, configuration: Configuration): Promise<Connection> {
    const env = { ...gitSafeDirectoryEnv(configuration.workspaceFolder), ...configuration.remoteEnv };
    const shells = new ShellPool(() => docker.spawnExec(containerId, ["/bin/sh"], { user: configuration.remoteUser, env }));
    const facts = await shells.run(
      `s=$(getent passwd "$(id -un)" 2>/dev/null || grep "^$(id -un):" /etc/passwd)
s=\${s##*:}
[ -x "$s" ] || s=/bin/bash
[ -x "$s" ] || s=/bin/sh
printf '%s\\n%s\\n%s' "$s" ~ "$(uname -m)"`
    );
    return new Connection(docker, containerId, configuration, shells, facts.stdout.toString().split("\n"));
  }

  private get environment(): Record<string, string> {
    return { ...gitSafeDirectoryEnv(this.configuration.workspaceFolder), ...this.configuration.remoteEnv };
  }

  /** Runs a short script in a shared shell, outside the user's login environment. */
  async script(script: string): Promise<CommandResult> {
    const { code, stdout, stderr } = await this.shells.run(script);
    return { code, stdout: stdout.toString(), stderr };
  }

  /** `docker` arguments of an interactive login shell, and the environment they need. */
  terminal(cwd = this.configuration.workspaceFolder): { args: string[]; env: Record<string, string> } {
    return this.docker.execArgs(this.containerId, [this.loginShell, "-l"], {
      user: this.configuration.remoteUser,
      cwd,
      env: { TERM: "xterm-256color", COLORTERM: "truecolor", ...this.environment },
      tty: true
    });
  }

  /**
   * Starts a command with the environment of an interactive login shell, where version managers and tool folders are on
   * PATH. The environment is read once per connection into a file only the user can read, as the shell's startup files
   * may print text that a protocol on stdout must not see.
   */
  async spawn(command: string[]): Promise<ChildProcessWithoutNullStreams> {
    const file = await (this.userEnvironment ??= this.probeUserEnvironment());
    return this.docker.spawnExec(this.containerId, ["/bin/sh", "-c", `. ${quote(file)}; exec "$@"`, "sh", ...command], {
      user: this.configuration.remoteUser,
      cwd: this.configuration.workspaceFolder,
      env: this.environment
    });
  }

  private async probeUserEnvironment(): Promise<string> {
    const { code, stdout, stderr } = await this.script(
      `umask 077
f=$(mktemp /tmp/codium-devcontainer-env.XXXXXX) || exit 1
${quote(this.loginShell)} -lic "sh -c 'export -p' > $f" >/dev/null 2>&1
[ -s "$f" ] || export -p > "$f"
printf %s "$f"`
    );
    if (code !== 0) throw new Error(`The user environment could not be read: ${stderr}`);
    return stdout;
  }

  /** Path of `name` on the user's PATH. */
  async which(name: string): Promise<string | undefined> {
    const file = await (this.userEnvironment ??= this.probeUserEnvironment());
    const { stdout } = await this.script(`. ${quote(file)}; command -v ${quote(name)}`);
    return stdout.trim() || undefined;
  }

  /** ripgrep in the container: its own, else the bundled static binary. `bundled` is the extension's folder of them. */
  ripgrep(bundled: string): Promise<string> {
    return (this.ripgrepPath ??= this.findRipgrep(bundled));
  }

  private async findRipgrep(bundled: string): Promise<string> {
    const target = `/tmp/codium-devcontainer-${this.configuration.remoteUser}/rg`;
    const found = await this.script(`command -v rg || { [ -x ${quote(target)} ] && echo ${quote(target)}; }`);
    if (found.stdout.trim()) return found.stdout.trim();
    const arch = ({ x86_64: "linux-x64", aarch64: "linux-arm64", arm64: "linux-arm64" } as Record<string, string>)[this.arch];
    if (!arch) throw new Error(`Search needs ripgrep in the container; none is bundled for ${this.arch}.`);
    const script = `umask 077; mkdir -p "$(dirname "$1")" && cat > "$1.$$" && chmod 700 "$1.$$" && mv "$1.$$" "$1"`;
    const result = await this.docker.exec(this.containerId, ["/bin/sh", "-c", script, "sh", target], {
      user: this.configuration.remoteUser,
      input: await fs.promises.readFile(path.join(bundled, arch, "rg"))
    });
    if (result.code !== 0) throw new Error(`ripgrep could not be copied to the container: ${result.stderr.trim()}`);
    return target;
  }

  dispose() {
    // The file holds the user's environment, so it does not outlive the connection.
    void this.userEnvironment
      ?.then((file) => this.script(`rm -f ${quote(file)}`))
      .catch(() => {})
      .finally(() => this.shells.dispose());
    if (!this.userEnvironment) this.shells.dispose();
  }
}
