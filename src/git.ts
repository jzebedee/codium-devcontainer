import type { Connection } from "./connection.ts";
import { quote } from "./docker.ts";

export interface Change {
  path: string;
  /** Status letter: M, A, D, R, C, T, U (conflict) or ? (untracked). */
  status: string;
  /** Path in HEAD of a staged rename. */
  from?: string;
}

export interface Status {
  branch: string;
  ahead: number;
  behind: number;
  staged: Change[];
  changes: Change[];
}

/** Parses `git status --porcelain=v2 --branch -z`. */
export function parseStatus(output: string): Status {
  const status: Status = { branch: "", ahead: 0, behind: 0, staged: [], changes: [] };
  let oid = "";
  const records = output.split("\0");
  for (let index = 0; index < records.length; index++) {
    const record = records[index];
    const fields = record.split(" ");
    switch (record[0]) {
      case "#":
        if (fields[1] === "branch.oid") oid = fields[2];
        else if (fields[1] === "branch.head") status.branch = fields[2] === "(detached)" ? oid.slice(0, 8) : fields.slice(2).join(" ");
        else if (fields[1] === "branch.ab") [status.ahead, status.behind] = [Number(fields[2]), -Number(fields[3])];
        break;
      case "1":
      case "2": {
        const [staged, changed] = fields[1];
        const path = fields.slice(record[0] === "1" ? 8 : 9).join(" ");
        const from = record[0] === "2" ? records[++index] : undefined;
        if (staged !== ".") status.staged.push({ path, status: staged, from });
        if (changed !== ".") status.changes.push({ path, status: changed });
        break;
      }
      case "u":
        status.changes.push({ path: fields.slice(10).join(" "), status: "U" });
        break;
      case "?":
        status.changes.push({ path: record.slice(2), status: "?" });
        break;
    }
  }
  return status;
}

/** A Git repository in the container, driven by the container's git. */
export class Repository {
  private readonly connection: Connection;
  readonly root: string;

  constructor(connection: Connection, root: string) {
    this.connection = connection;
    this.root = root;
  }

  private async git(...args: string[]): Promise<string> {
    const result = await this.connection.script(`git -C ${quote(this.root)} ${args.map(quote).join(" ")}`);
    if (result.code !== 0) throw new Error(result.stderr.trim() || `git ${args[0]} failed with code ${result.code}`);
    return result.stdout;
  }

  async status(): Promise<Status> {
    // Optional locks would make a background refresh fail a commit the user runs in a terminal.
    return parseStatus(await this.git("--no-optional-locks", "status", "--porcelain=v2", "--branch", "-z", "--untracked-files=all"));
  }

  /** Content of a path at a revision; the empty revision is the index. */
  show(revision: string, path: string): Promise<string> {
    return this.git("show", `${revision}:${path}`);
  }

  async stage(paths: string[]): Promise<void> {
    await this.git("add", "-A", "--", ...paths);
  }

  async unstage(paths: string[]): Promise<void> {
    const born = await this.connection.script(`git -C ${quote(this.root)} rev-parse -q --verify HEAD`);
    if (born.code === 0) await this.git("reset", "-q", "--", ...paths);
    else await this.git("rm", "--cached", "-q", "-r", "--", ...paths);
  }

  async discard(changes: Change[]): Promise<void> {
    const untracked = changes.filter((change) => change.status === "?").map((change) => change.path);
    const tracked = changes.filter((change) => change.status !== "?").map((change) => change.path);
    if (untracked.length > 0) await this.git("clean", "-f", "-q", "--", ...untracked);
    if (tracked.length > 0) await this.git("restore", "--", ...tracked);
  }

  async commit(message: string, all: boolean): Promise<void> {
    // The login environment has the agent, signing and hook tools a commit may need.
    const child = await this.connection.spawn(["git", "-C", this.root, "commit", "-q", ...(all ? ["-a"] : []), "-F", "-"]);
    const { promise, resolve, reject } = Promise.withResolvers<void>();
    let output = "";
    child.stdout.on("data", (data: Buffer) => (output += data));
    child.stderr.on("data", (data: Buffer) => (output += data));
    child.on("error", reject);
    child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(output.trim() || `git commit failed with code ${code}`))));
    child.stdin.end(message);
    return promise;
  }
}

/**
 * The repositories VS Code's Git finds by default: the workspace folder, the folders in it, and its submodules. The
 * repository of any other file is found when the file opens.
 */
export async function findRepositories(connection: Connection): Promise<string[]> {
  const root = connection.configuration.workspaceFolder;
  const { stdout } = await connection.script(
    `cd -- ${quote(root)} || exit 1
for d in . */; do [ -e "$d/.git" ] && printf '%s\\n' "\${d%/}"; done
[ -f .gitmodules ] && git config -f .gitmodules --get-regexp '^submodule\\..*\\.path$' | while read -r _ d; do [ -e "$d/.git" ] && printf '%s\\n' "$d"; done
exit 0`
  );
  const base = root.replace(/\/$/, "");
  return [...new Set(stdout.split("\n").filter(Boolean))].map((folder) => (folder === "." ? root : `${base}/${folder}`));
}

export async function repositoryOf(connection: Connection, file: string): Promise<string | undefined> {
  const { stdout } = await connection.script(
    `git -C "$(dirname -- ${quote(file)})" rev-parse --show-toplevel 2>/dev/null`
  );
  return stdout.trim() || undefined;
}
