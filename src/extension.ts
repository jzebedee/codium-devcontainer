import * as fs from "fs";
import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import { Connection } from "./connection.ts";
import { ContainerWindow } from "./containerWindow.ts";
import { configHash, configName, DevcontainerCli, findConfigFiles, makeTarget, selectContainer, type Target, wslFolder } from "./devcontainer.ts";
import { Docker } from "./docker.ts";
import { ContainerFileSystem, SCHEME } from "./fileSystem.ts";
import { hostAlias, setupSsh } from "./ssh.ts";

const SSH_EXTENSIONS = ["jeanp413.open-remote-ssh", "ms-vscode-remote.remote-ssh"];

let extension: Extension | undefined;

export function activate(context: vscode.ExtensionContext) {
  extension = new Extension(context);
}

export function deactivate() {
  extension?.dispose();
}

class Extension {
  private readonly context: vscode.ExtensionContext;
  private readonly output = vscode.window.createOutputChannel("Codium Devcontainer");
  private readonly log = (text: string) => this.output.append(text);
  private readonly docker: Docker;
  private readonly cli: DevcontainerCli;
  /** The container workspace of this window, if it is one. */
  private readonly folder = vscode.workspace.workspaceFolders?.find((folder) => folder.uri.scheme === SCHEME);
  private files?: ContainerFileSystem;
  private attached?: { connection: Connection; window: ContainerWindow };

  constructor(context: vscode.ExtensionContext) {
    this.context = context;
    this.docker = new Docker(vscode.workspace.getConfiguration("codiumDevcontainer").get("dockerPath") || "docker");
    this.cli = new DevcontainerCli(path.join(context.extensionPath, "dist", "devcontainers-cli"), this.docker, this.log);
    const command = (name: string, run: () => Promise<unknown>) =>
      vscode.commands.registerCommand(`codiumDevcontainer.${name}`, () => this.report(run));
    context.subscriptions.push(
      this.output,
      command("showMenu", () => this.showMenu()),
      command("openFolderInDevcontainer", () => this.open(false)),
      command("rebuildAndOpen", () => this.open(true)),
      command("openDevcontainerConfig", () => this.openConfig()),
      command("reopenLocally", () => this.reopenLocally()),
      command("stopContainer", () => this.stop()),
      command("showLog", async () => this.output.show())
    );
    if (this.folder) this.startContainerWindow(this.folder);
    else void this.startLocalWindow();
  }

  private async report(run: () => Promise<unknown>) {
    try {
      await run();
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      this.log(`Error: ${message}\n`);
      if ((await vscode.window.showErrorMessage(message, "Show Log")) === "Show Log") this.output.show();
    }
  }

  // A container window knows only its URI's authority, the id of its target. One file per target is on disk before that
  // window opens and is not lost if the editor is killed, which the editor's own state does not promise.

  private get targetsFolder(): string {
    return path.join(this.context.globalStorageUri.fsPath, "targets");
  }

  private storedTarget(id: string): Target | undefined {
    const file = path.join(this.targetsFolder, `${id}.json`);
    return fs.existsSync(file) ? (JSON.parse(fs.readFileSync(file, "utf8")) as Target) : undefined;
  }

  private remember(target: Target) {
    fs.mkdirSync(this.targetsFolder, { recursive: true });
    const file = path.join(this.targetsFolder, `${target.id}.json`);
    fs.writeFileSync(`${file}.${process.pid}`, JSON.stringify(target, undefined, 2));
    fs.renameSync(`${file}.${process.pid}`, file);
  }

  /** The target of this container window, or the one the user picks among the local folders' configurations. */
  private async target(): Promise<Target | undefined> {
    if (this.folder) {
      const target = this.storedTarget(this.folder.uri.authority);
      if (!target) throw new Error("This dev container is not known on this computer. Open its local folder first.");
      return target;
    }
    const choices = this.localFolders().flatMap((folder) => findConfigFiles(folder).map((config) => ({ folder, config })));
    if (choices.length === 0) throw new Error("No devcontainer.json found in the open folders.");
    let choice: (typeof choices)[number] | undefined = choices[0];
    if (choices.length > 1) {
      choice = (await vscode.window.showQuickPick(
        choices.map((item) => ({ label: configName(item.config) ?? path.basename(item.folder), description: item.config, ...item })),
        { placeHolder: "Dev container configuration" }
      ));
    }
    if (!choice) return undefined;
    const target = makeTarget(choice.folder, choice.config);
    return this.storedTarget(target.id) ?? target;
  }

  private localFolders(): string[] {
    return (vscode.workspace.workspaceFolders ?? []).flatMap(({ uri }) => {
      if (uri.scheme === "file") return [uri.fsPath];
      const folder = uri.scheme === "vscode-remote" ? wslFolder(uri.authority, uri.path) : undefined;
      return folder ? [folder] : [];
    });
  }

  private usesSsh(): boolean {
    const mode = vscode.workspace.getConfiguration("codiumDevcontainer").get<string>("openMode", "auto");
    if (mode !== "auto") return mode === "ssh";
    // RSCode installs Remote - SSH extensions but has no remote windows.
    return vscode.env.uriScheme !== "rscode" && SSH_EXTENSIONS.some((id) => vscode.extensions.getExtension(id));
  }

  /**
   * The id of the target's running container. One that runs already is used as it is, whichever tool started it: `up` could
   * run lifecycle commands in it again, under the work of another editor.
   */
  private async ensureRunning(target: Target, rebuild: boolean): Promise<string> {
    const container = selectContainer(await this.docker.devContainers(), target);
    const hash = configHash(target.configFile);
    if (container && !rebuild && target.containerId === container.Id && target.configHash !== hash) {
      const choice = await vscode.window.showWarningMessage(
        "The dev container configuration changed since this container was opened.",
        { modal: true, detail: "A rebuild replaces the container. Files outside of mounts and volumes are lost." },
        "Rebuild", "Keep Container"
      );
      if (!choice) throw new vscode.CancellationError();
      rebuild = choice === "Rebuild";
    } else if (container && rebuild) {
      const choice = await vscode.window.showWarningMessage(
        `Replace the container '${container.Name.replace(/^\//, "")}'?`,
        {
          modal: true,
          detail: `${container.State.Running ? "It is running: processes in it stop, also those of other editors. " : ""}Files outside of mounts and volumes are lost.`
        },
        "Rebuild"
      );
      if (choice !== "Rebuild") throw new vscode.CancellationError();
    }
    const id = container?.State.Running && !rebuild ? container.Id : await this.up(target, rebuild);
    this.remember({ ...target, containerId: id, configHash: hash });
    return id;
  }

  private async up(target: Target, rebuild: boolean): Promise<string> {
    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: rebuild ? "Rebuilding the dev container" : "Starting the dev container", cancellable: true },
      async (_progress, token) => {
        const controller = new AbortController();
        token.onCancellationRequested(() => controller.abort());
        this.output.show(true);
        try {
          return await this.cli.up(target, { rebuild, signal: controller.signal });
        } catch (error) {
          if (controller.signal.aborted) throw new vscode.CancellationError();
          throw error;
        }
      }
    );
  }

  private async configuration(target: Target, containerId: string) {
    const container = (await this.docker.devContainers()).find(({ Id }) => Id === containerId);
    return this.cli.readConfiguration(target, container);
  }

  private async open(rebuild: boolean) {
    const target = await this.target();
    if (!target) return;
    let containerId: string;
    try {
      containerId = await this.ensureRunning(target, rebuild);
    } catch (error) {
      if (error instanceof vscode.CancellationError) return;
      throw error;
    }
    if (this.folder) return vscode.commands.executeCommand("workbench.action.reloadWindow");
    const configuration = await this.configuration(target, containerId);
    if (!this.usesSsh()) {
      const uri = vscode.Uri.from({ scheme: SCHEME, authority: target.id, path: configuration.workspaceFolder });
      return vscode.commands.executeCommand("vscode.openFolder", uri, { forceReuseWindow: true });
    }
    if (!SSH_EXTENSIONS.some((id) => vscode.extensions.getExtension(id))) {
      const install = await vscode.window.showInformationMessage(`Opening over SSH needs the extension ${SSH_EXTENSIONS[0]}.`, "Install");
      if (install !== "Install") return;
      await vscode.commands.executeCommand("workbench.extensions.installExtension", SSH_EXTENSIONS[0]);
    }
    const configFile = vscode.workspace.getConfiguration("remote.SSH").get<string>("configFile")?.replace(/^~(?=[\\/])/, os.homedir());
    await vscode.window.withProgress({ location: vscode.ProgressLocation.Notification, title: "Preparing SSH in the dev container" }, () =>
      setupSsh(this.docker, target, containerId, configuration, {
        storage: path.join(this.context.globalStorageUri.fsPath, "ssh"),
        sshConfig: configFile || path.join(os.homedir(), ".ssh", "config")
      })
    );
    const uri = vscode.Uri.from({ scheme: "vscode-remote", authority: `ssh-remote+${hostAlias(target)}`, path: configuration.workspaceFolder });
    return vscode.commands.executeCommand("vscode.openFolder", uri, { forceReuseWindow: true });
  }

  // Local windows, and remote ones over SSH

  private async startLocalWindow() {
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
    status.command = "codiumDevcontainer.showMenu";
    status.text = "$(remote) Dev Container";
    status.tooltip = "This folder has a dev container configuration";
    const update = async () => {
      const has = this.localFolders().some((folder) => findConfigFiles(folder).length > 0);
      if (has) status.show();
      else status.hide();
      await vscode.commands.executeCommand("setContext", "codiumDevcontainer.hasConfig", has);
    };
    const watcher = vscode.workspace.createFileSystemWatcher("**/{.devcontainer.json,.devcontainer/**/devcontainer.json}", false, true, false);
    this.context.subscriptions.push(status, watcher, watcher.onDidCreate(update), watcher.onDidDelete(update), vscode.workspace.onDidChangeWorkspaceFolders(update));
    await update();
    if (vscode.env.remoteName === "ssh-remote") await this.report(() => this.installRemoteExtensions());
  }

  /** Installs `customizations.vscode.extensions` in the container of a Remote - SSH window, once per container. */
  private async installRemoteExtensions() {
    const authority = vscode.workspace.workspaceFolders?.[0]?.uri.authority;
    const prefix = `ssh-remote+${hostAlias({ id: "" })}`;
    const target = authority?.startsWith(prefix) ? this.storedTarget(authority.slice(prefix.length)) : undefined;
    if (!target?.containerId || this.context.globalState.get(`extensions:${target.id}`) === target.containerId) return;
    const { extensions } = await this.configuration(target, target.containerId);
    for (const id of extensions) {
      try {
        await vscode.commands.executeCommand("workbench.extensions.installExtension", id);
      } catch (error) {
        // Several of Microsoft's extensions are not on Open VSX.
        this.log(`Extension ${id} was not installed: ${error instanceof Error ? error.message : error}\n`);
      }
    }
    await this.context.globalState.update(`extensions:${target.id}`, target.containerId);
  }

  // Container windows

  private startContainerWindow(folder: vscode.WorkspaceFolder) {
    const status = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 1000);
    status.command = "codiumDevcontainer.showMenu";
    status.backgroundColor = new vscode.ThemeColor("statusBarItem.remoteBackground");
    status.color = new vscode.ThemeColor("statusBarItem.remoteForeground");
    status.show();
    const show = (text: string) => (status.text = text);
    show("$(sync~spin) Dev Container");

    const attach = async (start: boolean) => {
      const target = (await this.target())!;
      const container = selectContainer(await this.docker.devContainers(), target);
      if (!start && !container?.State.Running) throw new Error("The dev container is not running.");
      const id = await this.ensureRunning(target, false);
      return Connection.open(this.docker, id, await this.configuration(target, id));
    };
    const lost = () => {
      this.detach();
      show("$(debug-disconnect) Dev Container stopped");
      void vscode.window.showWarningMessage("The dev container stopped.", "Start").then((choice) => {
        if (choice === "Start") void connect(attach(true));
      });
    };
    const connect = async (connecting: Promise<Connection>) => {
      show("$(sync~spin) Dev Container");
      try {
        const connection = await connecting;
        files.attach(connection);
        this.attached = { connection, window: new ContainerWindow(connection, folder, files, this.context.extensionPath, this.log) };
        show(`$(remote) Dev Container: ${connection.configuration.name}`);
        await vscode.commands.executeCommand("setContext", "codiumDevcontainer.attached", true);
        if (vscode.window.terminals.length === 0) this.attached.window.newTerminal();
      } catch (error) {
        show("$(debug-disconnect) Dev Container");
        if (!(error instanceof vscode.CancellationError)) await this.report(() => Promise.reject(error));
      }
    };

    // The editor's file reads wait for its extension host, so they must not wait for a container that takes minutes to start.
    const running = attach(false);
    const files = new ContainerFileSystem(folder.uri.authority, () => running, lost);
    this.files = files;
    this.context.subscriptions.push(
      status,
      vscode.workspace.registerFileSystemProvider(SCHEME, files, { isCaseSensitive: true }),
      vscode.window.onDidChangeWindowState((state) => state.focused && files.checkNow())
    );
    void vscode.commands.executeCommand("setContext", "codiumDevcontainer.hasConfig", true);
    void running.then(() => connect(running), () => connect(attach(true)));
  }

  private detach() {
    this.attached?.window.dispose();
    this.attached?.connection.dispose();
    this.attached = undefined;
    void vscode.commands.executeCommand("setContext", "codiumDevcontainer.attached", false);
  }

  private async reopenLocally() {
    const target = await this.target();
    if (target) await vscode.commands.executeCommand("vscode.openFolder", vscode.Uri.file(target.localFolder), { forceReuseWindow: true });
  }

  private async stop() {
    const target = await this.target();
    const container = target && selectContainer(await this.docker.devContainers(), target);
    if (!container?.State.Running) return void vscode.window.showInformationMessage("The dev container is not running.");
    const choice = await vscode.window.showWarningMessage(
      `Stop the container '${container.Name.replace(/^\//, "")}'?`, { modal: true, detail: "Processes in it stop, also those of other editors." }, "Stop"
    );
    if (choice === "Stop") await this.docker.run(["stop", container.Id]);
  }

  private async openConfig() {
    const target = await this.target();
    if (target && fs.existsSync(target.configFile)) await vscode.window.showTextDocument(vscode.Uri.file(target.configFile), { preview: false });
  }

  private async showMenu() {
    const items: (vscode.QuickPickItem & { command: string })[] = this.folder
      ? [
          { label: "$(terminal) New Container Terminal", command: "newTerminal" },
          { label: "$(plug) Forward a Port", command: "forwardPort" },
          { label: "$(list-unordered) Show Forwarded Ports", command: "showPorts" },
          { label: "$(folder-opened) Reopen Folder Locally", command: "reopenLocally" },
          { label: "$(sync) Rebuild Container", command: "rebuildAndOpen" },
          { label: "$(debug-stop) Stop Container", command: "stopContainer" }
        ]
      : [
          { label: "$(remote) Open Folder in Devcontainer", command: "openFolderInDevcontainer" },
          { label: "$(sync) Rebuild & Open", command: "rebuildAndOpen" },
          { label: "$(debug-stop) Stop Container", command: "stopContainer" }
        ];
    items.push({ label: "$(gear) Open Devcontainer Configuration", command: "openDevcontainerConfig" }, { label: "$(output) Show Log", command: "showLog" });
    const picked = await vscode.window.showQuickPick(items, { placeHolder: "Dev Container" });
    if (picked) await vscode.commands.executeCommand(`codiumDevcontainer.${picked.command}`);
  }

  dispose() {
    this.files?.dispose();
    this.detach();
  }
}
