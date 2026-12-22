import * as vscode from "vscode";
import type { Connection } from "./connection.ts";
import { ContainerFileError, type FileEntry, type FileKind } from "./containerFiles.ts";

export const SCHEME = "codium-devcontainer";

const FOCUSED_INTERVAL = 2000;
const UNFOCUSED_INTERVAL = 5000;
/** Paths checked for outside changes. The least recently used ones are dropped. */
const MAX_TRACKED = 2000;

const FILE_TYPES: Record<FileKind, vscode.FileType> = {
  file: vscode.FileType.File,
  directory: vscode.FileType.Directory,
  unknown: vscode.FileType.Unknown
};

function fileType({ kind, link }: FileEntry): vscode.FileType {
  return FILE_TYPES[kind] | (link ? vscode.FileType.SymbolicLink : 0);
}

/** A folder's URI may end with a slash, which would double in the paths of its files. */
function pathOf(uri: vscode.Uri): string {
  return uri.path.length > 1 ? uri.path.replace(/\/+$/, "") : uri.path;
}

interface Tracked {
  /** Empty for a path that does not exist. */
  fingerprint: string;
  /** Names of a listed folder. */
  names?: Set<string>;
}

/**
 * The attached container's files, from its root. Containers have no portable way to report file changes, so the files the
 * editor has read and the folders it has listed are checked at an interval with one `stat`.
 */
export class ContainerFileSystem implements vscode.FileSystemProvider, vscode.Disposable {
  private readonly changed = new vscode.EventEmitter<vscode.FileChangeEvent[]>();
  readonly onDidChangeFile = this.changed.event;
  private readonly authority: string;
  private connect: () => Promise<Connection>;
  private connection?: Connection;
  private readonly tracked = new Map<string, Tracked>();
  private timer?: NodeJS.Timeout;
  private readonly onLost: () => void;

  /** `connect` answers the open connection, or fails at once if the container has to start first. */
  constructor(authority: string, connect: () => Promise<Connection>, onLost: () => void) {
    this.authority = authority;
    this.connect = connect;
    this.onLost = onLost;
  }

  /** Uses a new connection and has the editor read again what it could not read before. */
  attach(connection: Connection) {
    this.connection = connection;
    this.connect = async () => connection;
    const root = connection.configuration.workspaceFolder;
    this.changed.fire([...new Set([root, ...this.tracked.keys()])].map((path) => this.event(vscode.FileChangeType.Changed, path)));
    this.schedule();
  }

  /** Checks soon, as when the window gets the focus. */
  checkNow() {
    if (this.connection) this.schedule(0);
  }

  private schedule(delay = vscode.window.state.focused ? FOCUSED_INTERVAL : UNFOCUSED_INTERVAL) {
    clearTimeout(this.timer);
    this.timer = setTimeout(() => void this.check(), delay);
  }

  private async check() {
    const connection = this.connection;
    if (!connection) return;
    const paths = [...this.tracked.keys()];
    try {
      if (paths.length > 0) {
        const fingerprints = await connection.files.fingerprints(paths);
        const events = (await Promise.all(paths.map((path) => this.compare(connection, path, fingerprints.get(path))))).flat();
        if (events.length > 0) this.changed.fire(events);
      }
    } catch {
      if (this.connection !== connection) return;
      this.connection = undefined;
      this.connect = () => Promise.reject(new Error("The dev container is not running."));
      this.onLost();
      return;
    }
    this.schedule();
  }

  private async compare(connection: Connection, path: string, fingerprint = ""): Promise<vscode.FileChangeEvent[]> {
    const tracked = this.tracked.get(path);
    if (!tracked) return [];
    const before = tracked.fingerprint;
    tracked.fingerprint = fingerprint;
    if (before === fingerprint) return [];
    if (!fingerprint) return [this.event(vscode.FileChangeType.Deleted, path)];
    if (!before) return [this.event(vscode.FileChangeType.Created, path)];
    if (!tracked.names) return [this.event(vscode.FileChangeType.Changed, path)];
    const old = tracked.names;
    const names = new Set((await connection.files.list(path).catch(() => new Map())).keys());
    tracked.names = names;
    const prefix = path === "/" ? "/" : `${path}/`;
    return [
      ...[...names].filter((name) => !old.has(name)).map((name) => this.event(vscode.FileChangeType.Created, prefix + name)),
      ...[...old].filter((name) => !names.has(name)).map((name) => this.event(vscode.FileChangeType.Deleted, prefix + name))
    ];
  }

  private event(type: vscode.FileChangeType, path: string): vscode.FileChangeEvent {
    return { type, uri: vscode.Uri.from({ scheme: SCHEME, authority: this.authority, path }) };
  }

  /**
   * Runs a read of `path` and watches the path from then on. The fingerprint is from before the read, so a change during
   * it is found by the next check.
   */
  private async tracking<T>(connection: Connection, path: string, read: () => Promise<T>): Promise<T> {
    // The output of `stat` has one path per line.
    if (path.includes("\n")) return read();
    const fingerprint = (await connection.files.fingerprints([path])).get(path) ?? "";
    this.tracked.delete(path);
    this.tracked.set(path, { fingerprint });
    if (this.tracked.size > MAX_TRACKED) this.tracked.delete(this.tracked.keys().next().value!);
    return read();
  }

  private async use<T>(uri: vscode.Uri, operation: (connection: Connection) => Promise<T>): Promise<T> {
    if (uri.authority !== this.authority) {
      throw vscode.FileSystemError.Unavailable("This file is in another dev container. Open that folder in its container.");
    }
    let connection: Connection;
    try {
      connection = await this.connect();
    } catch (error) {
      throw vscode.FileSystemError.Unavailable(error instanceof Error ? error.message : String(error));
    }
    try {
      return await operation(connection);
    } catch (error) {
      if (error instanceof ContainerFileError) throw toFileSystemError(error, uri);
      throw error;
    }
  }

  /** Runs an edit and reports it, so that views and language clients hear of it before the next check. */
  private async edit(uri: vscode.Uri, operation: (connection: Connection) => Promise<vscode.FileChangeEvent[]>): Promise<void> {
    this.changed.fire(await this.use(uri, operation));
  }

  watch(): vscode.Disposable {
    return new vscode.Disposable(() => {});
  }

  async stat(uri: vscode.Uri): Promise<vscode.FileStat> {
    const info = await this.use(uri, ({ files }) => files.stat(pathOf(uri)));
    return {
      type: fileType(info),
      size: info.size,
      mtime: info.mtime,
      ctime: info.ctime,
      permissions: info.readonly ? vscode.FilePermission.Readonly : undefined
    };
  }

  async readDirectory(uri: vscode.Uri): Promise<[string, vscode.FileType][]> {
    const path = pathOf(uri);
    const entries = await this.use(uri, (connection) => this.tracking(connection, path, () => connection.files.list(path)));
    const tracked = this.tracked.get(path);
    if (tracked) tracked.names = new Set(entries.keys());
    return [...entries].map(([name, entry]) => [name, fileType(entry)]);
  }

  readFile(uri: vscode.Uri): Promise<Uint8Array> {
    return this.use(uri, (connection) => this.tracking(connection, pathOf(uri), () => connection.files.read(pathOf(uri))));
  }

  writeFile(uri: vscode.Uri, content: Uint8Array, options: { create: boolean; overwrite: boolean }): Promise<void> {
    return this.edit(uri, async ({ files }) => {
      await files.write(pathOf(uri), content, options);
      // The next check would report the editor's own change once more.
      const tracked = this.tracked.get(pathOf(uri));
      const fingerprint = tracked && (await files.fingerprints([pathOf(uri)])).get(pathOf(uri));
      if (fingerprint) tracked.fingerprint = fingerprint;
      return [this.event(vscode.FileChangeType.Changed, pathOf(uri))];
    });
  }

  createDirectory(uri: vscode.Uri): Promise<void> {
    return this.edit(uri, async ({ files }) => {
      await files.createDirectory(pathOf(uri));
      return [this.event(vscode.FileChangeType.Created, pathOf(uri))];
    });
  }

  delete(uri: vscode.Uri, options: { recursive: boolean }): Promise<void> {
    return this.edit(uri, async ({ files }) => {
      await files.delete(pathOf(uri), options.recursive);
      return [this.event(vscode.FileChangeType.Deleted, pathOf(uri))];
    });
  }

  rename(from: vscode.Uri, to: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    return this.edit(from, async ({ files }) => {
      await files.rename(pathOf(from), pathOf(to), options.overwrite);
      return [this.event(vscode.FileChangeType.Deleted, pathOf(from)), this.event(vscode.FileChangeType.Created, pathOf(to))];
    });
  }

  copy(from: vscode.Uri, to: vscode.Uri, options: { overwrite: boolean }): Promise<void> {
    return this.edit(from, async ({ files }) => {
      await files.copy(pathOf(from), pathOf(to), options.overwrite);
      return [this.event(vscode.FileChangeType.Created, pathOf(to))];
    });
  }

  dispose() {
    clearTimeout(this.timer);
    this.connection = undefined;
    this.changed.dispose();
  }
}

function toFileSystemError(error: ContainerFileError, uri: vscode.Uri): vscode.FileSystemError {
  switch (error.code) {
    case "NotFound":
      return vscode.FileSystemError.FileNotFound(uri);
    case "Exists":
      return vscode.FileSystemError.FileExists(uri);
    case "IsDirectory":
      return vscode.FileSystemError.FileIsADirectory(uri);
    case "NotADirectory":
      return vscode.FileSystemError.FileNotADirectory(uri);
    case "NoPermissions":
      return vscode.FileSystemError.NoPermissions(uri);
  }
}
