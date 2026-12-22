import { createHash } from "crypto";
import * as fs from "fs";
import * as path from "path";
import { spawn } from "child_process";
import JSON5 from "json5";
import type { ContainerInfo, Docker, Log } from "./docker.ts";

/** A local folder and one of its dev container configurations. `id` is the authority of the container's URIs. */
export interface Target {
  id: string;
  localFolder: string;
  configFile: string;
  /** The container this target last opened, and the hash of the configuration then. */
  containerId?: string;
  configHash?: string;
}

/** What the extension uses of `devcontainer read-configuration --include-merged-configuration`. */
export interface Configuration {
  name: string;
  workspaceFolder: string;
  remoteUser: string;
  remoteEnv: Record<string, string>;
  forwardPorts: number[];
  extensions: string[];
}

/** Every place the specification allows a configuration in, the default ones first. */
export function findConfigFiles(folder: string): string[] {
  const nested: string[] = [];
  try {
    for (const entry of fs.readdirSync(path.join(folder, ".devcontainer"), { withFileTypes: true })) {
      if (entry.isDirectory()) nested.push(path.join(folder, ".devcontainer", entry.name, "devcontainer.json"));
    }
  } catch {
    // No .devcontainer folder.
  }
  return [
    path.join(folder, ".devcontainer", "devcontainer.json"),
    path.join(folder, ".devcontainer.json"),
    ...nested.sort()
  ].filter((file) => fs.existsSync(file));
}

export function configName(configFile: string): string | undefined {
  try {
    const name = (JSON5.parse(fs.readFileSync(configFile, "utf8")) as { name?: unknown } | null)?.name;
    return typeof name === "string" ? name : undefined;
  } catch {
    // The CLI reports what is wrong with the file when it opens.
    return undefined;
  }
}

export function configHash(configFile: string): string {
  return createHash("sha256").update(fs.readFileSync(configFile)).digest("hex");
}

export function makeTarget(localFolder: string, configFile: string): Target {
  const slug = path.basename(localFolder).toLowerCase().replace(/[^a-z0-9]+/g, "-").replace(/^-+|-+$/g, "") || "workspace";
  const key = normalizeLocalPath(localFolder) + "\0" + normalizeLocalPath(configFile);
  return { id: `${slug}-${createHash("sha256").update(key).digest("hex").slice(0, 8)}`, localFolder, configFile };
}

/** Tools write the label with either case of the drive letter, and Windows ignores the case of the rest. */
export function normalizeLocalPath(file: string, platform: NodeJS.Platform = process.platform): string {
  return platform === "win32" ? path.win32.normalize(file).toLowerCase() : path.posix.normalize(file);
}

/** The target's container: a running one before a stopped one, then the newest. */
export function selectContainer(
  containers: ContainerInfo[],
  target: Pick<Target, "localFolder" | "configFile">,
  platform: NodeJS.Platform = process.platform
): ContainerInfo | undefined {
  const same = (label: string | undefined, file: string) =>
    label !== undefined && normalizeLocalPath(label, platform) === normalizeLocalPath(file, platform);
  return containers
    .filter(({ Config: { Labels } }) => {
      const config = Labels?.["devcontainer.config_file"];
      return same(Labels?.["devcontainer.local_folder"], target.localFolder) && (!config || same(config, target.configFile));
    })
    .sort((a, b) => Number(b.State.Running) - Number(a.State.Running) || Date.parse(b.Created) - Date.parse(a.Created))[0];
}

/**
 * Files on a WSL distribution, which the editor names `vscode-remote://wsl+<distro>/<path>`, seen from Windows. The
 * extension runs on the Windows side, where Docker Desktop mounts these paths.
 */
export function wslFolder(authority: string, posixPath: string): string | undefined {
  const match = /^wsl\+(.+)$/i.exec(authority);
  return match ? `\\\\wsl.localhost\\${decodeURIComponent(match[1])}${posixPath.replaceAll("/", "\\")}` : undefined;
}

/** Lets git work in the bind-mounted workspace, which another user owns, without a change to any git configuration. */
export function gitSafeDirectoryEnv(workspaceFolder: string): Record<string, string> {
  return {
    GIT_CONFIG_COUNT: "2",
    GIT_CONFIG_KEY_0: "safe.directory",
    GIT_CONFIG_VALUE_0: workspaceFolder,
    GIT_CONFIG_KEY_1: "safe.directory",
    GIT_CONFIG_VALUE_1: `${workspaceFolder.replace(/\/$/, "")}/*`
  };
}

interface Customizations {
  vscode?: { extensions?: string[] };
}

/** `read-configuration` prints. Merged customizations hold one entry per feature, image and configuration. */
interface ReadConfigurationResult {
  configuration: {
    name?: string;
    workspaceFolder?: string;
    forwardPorts?: (number | string)[];
    customizations?: Customizations;
  };
  mergedConfiguration?: {
    remoteUser?: string;
    containerUser?: string;
    remoteEnv?: Record<string, string | null>;
    forwardPorts?: (number | string)[];
    customizations?: { vscode?: { extensions?: string[] }[] };
  };
  workspace?: { workspaceFolder: string };
}

interface UpResult {
  outcome: "success" | "error";
  containerId?: string;
  message?: string;
  description?: string;
}

/** The bundled dev container CLI, run by the editor's own Node or Bun. */
export class DevcontainerCli {
  private readonly script: string;
  private readonly docker: Docker;
  private readonly log: Log;

  constructor(folder: string, docker: Docker, log: Log) {
    this.script = path.join(folder, "dist", "spec-node", "devContainersSpecCLI.js");
    this.docker = docker;
    this.log = log;
  }

  private run(command: string, target: Target, args: string[], signal?: AbortSignal): Promise<string> {
    const all = [
      command, "--docker-path", this.docker.path,
      "--workspace-folder", target.localFolder, "--config", target.configFile,
      ...args
    ];
    this.log(`\n$ devcontainer ${all.join(" ")}\n`);
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const child = spawn(process.execPath, [this.script, ...all], {
      // `runArgs` such as `--env-file .devcontainer/.env` are relative to the workspace folder.
      cwd: target.localFolder,
      env: { ...process.env, ELECTRON_RUN_AS_NODE: "1" },
      windowsHide: true,
      signal
    });
    const stdout: Buffer[] = [];
    child.stdout.on("data", (data: Buffer) => stdout.push(data));
    child.stderr.on("data", (data: Buffer) => this.log(data.toString()));
    child.on("error", reject);
    child.on("close", (code) => {
      const output = Buffer.concat(stdout).toString().trim();
      // `up` prints why it failed as its result.
      if (code === 0 || output) resolve(output);
      else reject(new Error(`devcontainer ${command} failed with code ${code}. See the log.`));
    });
    return promise;
  }

  /** Creates or starts the container and runs the lifecycle commands that are due. */
  async up(target: Target, options: { rebuild: boolean; signal?: AbortSignal }): Promise<string> {
    const { workspaceFolder } = await this.readConfiguration(target);
    const args = Object.entries(gitSafeDirectoryEnv(workspaceFolder)).flatMap(([name, value]) => ["--remote-env", `${name}=${value}`]);
    if (options.rebuild) args.push("--remove-existing-container");
    const output = await this.run("up", target, args, options.signal);
    const result = JSON.parse(output.slice(output.lastIndexOf("\n") + 1)) as UpResult;
    if (result.outcome !== "success" || !result.containerId) {
      throw new Error(result.description || result.message || "The dev container did not start. See the log.");
    }
    return result.containerId;
  }

  async readConfiguration(target: Target, container?: ContainerInfo): Promise<Configuration> {
    const args = container ? ["--container-id", container.Id, "--include-merged-configuration"] : [];
    const output = await this.run("read-configuration", target, args);
    if (!output) throw new Error("The dev container configuration could not be read. See the log.");
    const { configuration, mergedConfiguration: merged = {}, workspace } = JSON.parse(output) as ReadConfigurationResult;
    return {
      name: configuration.name ?? path.basename(target.localFolder),
      workspaceFolder: workspace?.workspaceFolder ?? configuration.workspaceFolder ?? "/",
      remoteUser: merged.remoteUser || merged.containerUser || container?.Config.User || "root",
      remoteEnv: Object.fromEntries(Object.entries(merged.remoteEnv ?? {}).filter((entry): entry is [string, string] => typeof entry[1] === "string")),
      forwardPorts: portNumbers(merged.forwardPorts ?? configuration.forwardPorts ?? []),
      extensions: extensionIds(merged.customizations?.vscode ?? [configuration.customizations?.vscode ?? {}])
    };
  }
}

/** Ports of the container itself; `service:port` names another container of a Compose project. */
function portNumbers(ports: (number | string)[]): number[] {
  return ports.map((port) => Number(typeof port === "string" ? port.replace(/^(localhost|127\.0\.0\.1):/, "") : port)).filter(Number.isInteger);
}

/** The extensions of every layer. A `-` entry removes another layer's extension. */
export function extensionIds(layers: { extensions?: string[] }[]): string[] {
  const all = layers.flatMap((layer) => layer.extensions ?? []).map((id) => id.toLowerCase());
  const removed = new Set(all.filter((id) => id.startsWith("-")).map((id) => id.slice(1)));
  return [...new Set(all.filter((id) => !id.startsWith("-") && !removed.has(id)))];
}
