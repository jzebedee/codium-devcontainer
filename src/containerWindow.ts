import * as os from "os";
import * as path from "path";
import * as vscode from "vscode";
import type { Connection } from "./connection.ts";
import type { ContainerFileSystem } from "./fileSystem.ts";
import { LanguageServers } from "./languageServers.ts";
import { listeningPorts, PortForwarder } from "./ports.ts";
import { ContainerScm } from "./scm.ts";
import { findText, listFiles, matchFiles } from "./search.ts";

const PORT_INTERVAL = 3000;
const MAX_MATCHES = 500;
const LOCALHOST_URL = /\bhttps?:\/\/(?:localhost|127\.0\.0\.1|0\.0\.0\.0|\[::1?\]):(\d{1,5})(?:\/[^\s"'<>]*)?/g;

interface PortLink extends vscode.TerminalLink {
  url: string;
  port: number;
}

/** What a window attached to a container has besides its files: terminals, search, ports, Git and language servers. */
export class ContainerWindow implements vscode.Disposable {
  private readonly connection: Connection;
  private readonly folder: vscode.WorkspaceFolder;
  private readonly ripgrepFolder: string;
  private readonly forwarder: PortForwarder;
  private readonly terminals = new Set<vscode.Terminal>();
  private readonly disposables: vscode.Disposable[] = [];
  private fileList: string[] = [];
  private portTimer?: NodeJS.Timeout;
  private stopped = false;

  constructor(connection: Connection, folder: vscode.WorkspaceFolder, files: ContainerFileSystem, extensionPath: string, log: (text: string) => void) {
    this.connection = connection;
    this.folder = folder;
    this.ripgrepFolder = path.join(extensionPath, "dist", "ripgrep");
    this.forwarder = new PortForwarder(connection, log);
    const scm = new ContainerScm(connection, folder.uri, log);
    const servers = new LanguageServers(connection, folder);
    const register = (name: string, run: () => Promise<unknown>) =>
      vscode.commands.registerCommand(`codiumDevcontainer.${name}`, async () => {
        try {
          await run();
        } catch (error) {
          vscode.window.showErrorMessage(error instanceof Error ? error.message : String(error));
        }
      });
    this.disposables.push(
      scm,
      servers,
      register("newTerminal", async () => this.newTerminal()),
      register("goToFile", () => this.goToFile()),
      register("findInFiles", () => this.findInFiles()),
      register("forwardPort", () => this.forwardPort()),
      register("showPorts", () => this.showPorts()),
      register("restartLanguageServers", () => servers.restart()),
      files.onDidChangeFile((events) => events.forEach((event) => scm.fileChanged(event.uri))),
      vscode.window.onDidCloseTerminal((terminal) => this.terminals.delete(terminal)),
      vscode.window.registerTerminalLinkProvider({
        provideTerminalLinks: ({ line, terminal }): PortLink[] =>
          this.terminals.has(terminal)
            ? [...line.matchAll(LOCALHOST_URL)].map((match) => ({
                startIndex: match.index,
                length: match[0].length,
                tooltip: "Open the container's port in the browser",
                url: match[0],
                port: Number(match[1])
              }))
            : [],
        handleTerminalLink: async ({ url, port }: PortLink) => this.openPort(port, url)
      })
    );
    scm.start().catch((error) => log(`Git: ${error.message}\n`));
    void this.startPorts();
  }

  newTerminal(): vscode.Terminal {
    const { args, env } = this.connection.terminal();
    const terminal = vscode.window.createTerminal({
      name: this.connection.configuration.name,
      shellPath: this.connection.docker.path,
      shellArgs: args,
      env,
      // `docker` runs on this computer; the container's folder is among its arguments.
      cwd: os.homedir(),
      iconPath: new vscode.ThemeIcon("remote")
    });
    this.terminals.add(terminal);
    terminal.show();
    return terminal;
  }

  private async goToFile() {
    const pick = vscode.window.createQuickPick();
    pick.placeholder = "File in the container";
    const update = () => {
      pick.items = matchFiles(this.fileList, pick.value, 100).map((file) => ({
        label: path.posix.basename(file),
        description: path.posix.dirname(file) === "." ? "" : path.posix.dirname(file),
        // The filter above matches folders and skipped characters, which the picker's own would drop.
        alwaysShow: true
      }));
    };
    let hidden = false;
    pick.onDidChangeValue(update);
    pick.onDidAccept(async () => {
      const item = pick.selectedItems[0];
      pick.hide();
      if (item) await vscode.window.showTextDocument(vscode.Uri.joinPath(this.folder.uri, item.description ?? "", item.label));
    });
    pick.onDidHide(() => {
      hidden = true;
      pick.dispose();
    });
    // The last list is there at once; a large workspace takes seconds to list again.
    update();
    pick.busy = true;
    pick.show();
    this.fileList = await listFiles(this.connection, await this.connection.ripgrep(this.ripgrepFolder));
    if (hidden) return;
    update();
    pick.busy = false;
  }

  private async findInFiles() {
    const ripgrep = await this.connection.ripgrep(this.ripgrepFolder);
    const pick = vscode.window.createQuickPick<vscode.QuickPickItem & { location: vscode.Location }>();
    const editor = vscode.window.activeTextEditor;
    pick.placeholder = "Text to find in the container's files";
    let timer: NodeJS.Timeout | undefined;
    let running: AbortController | undefined;
    const search = async (query: string) => {
      running?.abort();
      pick.items = [];
      pick.title = undefined;
      pick.busy = false;
      if (query.length < 2) return;
      const controller = (running = new AbortController());
      pick.busy = true;
      try {
        const matches = await findText(this.connection, ripgrep, query, {
          limit: MAX_MATCHES,
          signal: controller.signal,
          onMatches: (found) => {
            pick.items = [...pick.items, ...found.map((match) => ({
              label: match.text.trim().slice(0, 200) || match.text,
              description: `${match.path}:${match.line + 1}`,
              alwaysShow: true,
              location: new vscode.Location(vscode.Uri.joinPath(this.folder.uri, match.path), new vscode.Range(match.line, match.start, match.line, match.end))
            }))];
          }
        });
        if (controller.signal.aborted) return;
        pick.title = matches.length === MAX_MATCHES ? `First ${MAX_MATCHES} matches` : `${matches.length} matches`;
      } catch (error) {
        if (controller.signal.aborted) return;
        pick.title = error instanceof Error ? error.message : String(error);
      }
      pick.busy = false;
    };
    pick.onDidChangeValue((query) => {
      clearTimeout(timer);
      timer = setTimeout(() => void search(query), 250);
    });
    pick.onDidAccept(async () => {
      const item = pick.selectedItems[0];
      pick.hide();
      if (item) await vscode.window.showTextDocument(item.location.uri, { selection: item.location.range });
    });
    pick.onDidHide(() => {
      running?.abort();
      clearTimeout(timer);
      pick.dispose();
    });
    pick.show();
    pick.value = editor ? editor.document.getText(editor.selection).split("\n")[0] : "";
    if (pick.value) await search(pick.value);
  }

  /** Forwards the configured ports, then every port that starts to listen while the window is open. */
  private async startPorts() {
    for (const port of this.connection.configuration.forwardPorts) await this.forwarder.forward(port);
    let known: Set<number> | undefined;
    const check = async () => {
      if (this.stopped) return;
      if (vscode.workspace.getConfiguration("codiumDevcontainer").get<boolean>("autoForwardPorts", true)) {
        const ports = await listeningPorts(this.connection).catch(() => undefined);
        if (ports && known) {
          for (const port of ports) {
            if (known.has(port) || this.stopped) continue;
            const local = await this.forwarder.forward(port);
            vscode.window.setStatusBarMessage(`$(plug) Container port ${port} is on 127.0.0.1:${local}`, 10000);
          }
        }
        if (ports) known = new Set(ports);
      } else {
        known = undefined;
      }
      if (!this.stopped) this.portTimer = setTimeout(() => void check(), PORT_INTERVAL);
    };
    await check();
  }

  /** Opens a URL of the container in the local browser. */
  private async openPort(port: number, url = `http://localhost:${port}/`) {
    const local = await this.forwarder.forward(port);
    const parsed = new URL(url);
    // A server certificate names `localhost`, not the loopback address.
    parsed.hostname = "localhost";
    parsed.port = String(local);
    await vscode.env.openExternal(vscode.Uri.parse(parsed.toString()));
  }

  private async forwardPort() {
    const custom = "Another port...";
    const picked = await vscode.window.showQuickPick(
      listeningPorts(this.connection).then((ports) => [...ports.map(String), custom]), { placeHolder: "Port that listens in the container" }
    );
    const value = picked === custom
      ? await vscode.window.showInputBox({ prompt: "Container port", validateInput: (text) => (/^\d+$/.test(text) && Number(text) > 0 && Number(text) < 65536 ? undefined : "Enter a port from 1 to 65535.") })
      : picked;
    if (!value) return;
    const local = await this.forwarder.forward(Number(value));
    const choice = await vscode.window.showInformationMessage(`Container port ${value} is on 127.0.0.1:${local}.`, "Open in Browser");
    if (choice) await this.openPort(Number(value));
  }

  private async showPorts() {
    const picked = await vscode.window.showQuickPick(
      this.forwarder.forwards.map((forward) => ({ label: `$(plug) ${forward.containerPort}`, description: `127.0.0.1:${forward.localPort}`, forward })),
      { placeHolder: this.forwarder.forwards.length > 0 ? "Forwarded ports" : "No ports are forwarded" }
    );
    if (!picked) return;
    const action = await vscode.window.showQuickPick(["Open in Browser", "Copy Address", "Stop Forwarding"], { placeHolder: picked.description });
    if (action === "Open in Browser") await this.openPort(picked.forward.containerPort);
    else if (action === "Copy Address") await vscode.env.clipboard.writeText(picked.description);
    else if (action === "Stop Forwarding") this.forwarder.stop(picked.forward.containerPort);
  }

  dispose() {
    this.stopped = true;
    clearTimeout(this.portTimer);
    this.forwarder.dispose();
    vscode.Disposable.from(...this.disposables).dispose();
  }
}
