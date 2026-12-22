import { quote } from "./docker.ts";
import type { ShellPool, ShellResult } from "./shell.ts";

export type FileKind = "file" | "directory" | "unknown";

export interface FileEntry {
  kind: FileKind;
  link: boolean;
}

export interface FileInfo extends FileEntry {
  size: number;
  mtime: number;
  ctime: number;
  readonly: boolean;
}

export type FileErrorCode = "NotFound" | "Exists" | "IsDirectory" | "NotADirectory" | "NoPermissions";

export class ContainerFileError extends Error {
  readonly code: FileErrorCode;
  readonly path: string;

  constructor(code: FileErrorCode, path: string) {
    super(`${code}: ${path}`);
    this.code = code;
    this.path = path;
  }
}

const EXIT_CODES: Record<number, FileErrorCode> = {
  44: "NotFound",
  45: "IsDirectory",
  46: "NotADirectory",
  47: "Exists"
};

/** `%y` is the only time format GNU, BusyBox and uutils `stat` share that has fractions of a second. */
const STAT_FORMAT = "%f|%s|%y|%Z";

function kindOf(hexMode: string): { kind: FileKind; link: boolean } {
  const type = Number.parseInt(hexMode, 16) & 0o170000;
  return { kind: type === 0o100000 ? "file" : type === 0o040000 ? "directory" : "unknown", link: type === 0o120000 };
}

/** `2026-12-22 17:12:00.123456789 +0000`, printed with TZ=UTC. */
function parseTime(text: string): number {
  const [date, time] = text.split(" ");
  return Date.parse(`${date}T${time.slice(0, 12)}Z`);
}

/** File operations in the container, as the user the shells run as. */
export class ContainerFiles {
  private readonly shells: ShellPool;

  constructor(shells: ShellPool) {
    this.shells = shells;
  }

  private async run(path: string, script: string): Promise<ShellResult> {
    const result = await this.shells.run(`p=${quote(path)}\n${script}`);
    if (result.code === 0) return result;
    const code = EXIT_CODES[result.code];
    if (code) throw new ContainerFileError(code, path);
    if (/permission denied|read-only file system|operation not permitted/i.test(result.stderr)) {
      throw new ContainerFileError("NoPermissions", path);
    }
    throw new Error(result.stderr.trim() || `The file operation failed with code ${result.code}: ${path}`);
  }

  async stat(path: string): Promise<FileInfo> {
    const { stdout } = await this.run(
      path,
      `[ -e "$p" ] || [ -L "$p" ] || exit 44
export TZ=UTC
stat -c '${STAT_FORMAT}' -- "$p" || exit 1
if [ -L "$p" ] && [ -e "$p" ]; then stat -L -c '${STAT_FORMAT}' -- "$p"; else echo; fi
[ -w "$p" ] || echo readonly`
    );
    const [own, target, readonly] = stdout.toString().split("\n");
    const [mode, size, mtime, ctime] = (target || own).split("|");
    return {
      kind: kindOf(mode).kind,
      link: kindOf(own.split("|")[0]).link,
      size: Number(size),
      mtime: parseTime(mtime),
      ctime: Number(ctime) * 1000,
      readonly: readonly === "readonly"
    };
  }

  async list(path: string): Promise<Map<string, FileEntry>> {
    // `xargs` keeps folders with more names than one command line holds. A pattern that matches nothing stays as it is
    // and fails its `stat`, as does the target of a broken link.
    const { stdout } = await this.run(
      path,
      `[ -e "$p" ] || exit 44
[ -d "$p" ] || exit 46
cd -- "$p" || exit 1
names() { printf '%s\\0' * .[!.]* ..?*; }
names | xargs -0 stat -c 'o%f %n' -- 2>/dev/null
names | xargs -0 stat -L -c 't%f %n' -- 2>/dev/null
exit 0`
    );
    const entries = new Map<string, FileEntry>();
    for (const line of stdout.toString().split("\n")) {
      const space = line.indexOf(" ");
      if (space < 0) continue;
      const name = line.slice(space + 1);
      const { kind, link } = kindOf(line.slice(1, space));
      const entry = entries.get(name);
      if (line[0] === "o") entries.set(name, { kind, link });
      else if (entry) entry.kind = kind;
    }
    return entries;
  }

  async read(path: string): Promise<Buffer> {
    return (await this.run(path, `[ -e "$p" ] || exit 44\n[ -d "$p" ] && exit 45\ncat -- "$p"`)).stdout;
  }

  /** Writes in place, which keeps mode, owner and links. The content is complete in a temporary file first. */
  async write(path: string, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<void> {
    await this.run(
      path,
      `[ -d "$p" ] && exit 45
if [ -e "$p" ]; then ${options.overwrite ? ":" : "exit 47"}; else ${options.create ? ":" : "exit 44"}; fi
[ -d "$(dirname -- "$p")" ] || exit 44
t=$(mktemp) || exit 1
trap 'rm -f "$t"' EXIT
base64 -d > "$t" <<'EOF' || exit 1
${Buffer.from(content).toString("base64").replace(/.{1024}/g, "$&\n")}
EOF
cat "$t" > "$p"`
    );
  }

  async createDirectory(path: string): Promise<void> {
    await this.run(path, `[ -e "$p" ] && exit 47\n[ -d "$(dirname -- "$p")" ] || exit 44\nmkdir -- "$p"`);
  }

  async delete(path: string, recursive: boolean): Promise<void> {
    await this.run(
      path,
      `[ -e "$p" ] || [ -L "$p" ] || exit 44
if [ -d "$p" ] && [ ! -L "$p" ]; then ${recursive ? "rm -rf" : "rmdir"} -- "$p"; else rm -f -- "$p"; fi`
    );
  }

  async rename(from: string, to: string, overwrite: boolean): Promise<void> {
    await this.moveOrCopy("mv", from, to, overwrite);
  }

  async copy(from: string, to: string, overwrite: boolean): Promise<void> {
    await this.moveOrCopy("cp -a", from, to, overwrite);
  }

  private async moveOrCopy(command: string, from: string, to: string, overwrite: boolean): Promise<void> {
    // The same file under another case or link must survive its own overwrite.
    await this.run(
      from,
      `q=${quote(to)}
[ -e "$p" ] || [ -L "$p" ] || exit 44
[ -d "$(dirname -- "$q")" ] || exit 44
if { [ -e "$q" ] || [ -L "$q" ]; } && [ ! "$p" -ef "$q" ]; then ${overwrite ? 'rm -rf -- "$q" || exit 1' : "exit 47"}; fi
${command} -- "$p" "$q"`
    );
  }

  /** A fingerprint per existing path that changes with its content, or for a folder with its list of names. */
  async fingerprints(paths: string[]): Promise<Map<string, string>> {
    const list = Buffer.from(paths.join("\0") + "\0").toString("base64").replace(/.{1024}/g, "$&\n");
    const { stdout } = await this.shells.run(
      `export TZ=UTC\nbase64 -d <<'EOF' | xargs -0 stat -L -c '%f|%s|%y|%Z|%n' -- 2>/dev/null\n${list}\nEOF`
    );
    const result = new Map<string, string>();
    for (const line of stdout.toString().split("\n")) {
      const match = /^((?:[^|]*\|){4})(.*)$/.exec(line);
      if (match) result.set(match[2], match[1]);
    }
    return result;
  }
}
