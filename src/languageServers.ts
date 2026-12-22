import * as vscode from "vscode";
import { type InitializeParams, LanguageClient, type LanguageClientOptions, type ServerOptions } from "vscode-languageclient/node";
import type { Connection } from "./connection.ts";
import { SCHEME } from "./fileSystem.ts";

interface ServerDefinition {
  languages: string[];
  command: string[];
  install?: string;
  initializationOptions?: unknown;
}

const BUILT_IN: Record<string, ServerDefinition> = {
  csharp: {
    languages: ["csharp"],
    command: ["roslyn-language-server", "--stdio", "--logLevel", "Information"],
    install: "dotnet tool install --global roslyn-language-server --prerelease"
  },
  go: { languages: ["go", "go.mod", "go.work"], command: ["gopls"], install: "go install golang.org/x/tools/gopls@latest" },
  rust: { languages: ["rust"], command: ["rust-analyzer"], install: "rustup component add rust-analyzer" }
};

class ContainerLanguageClient extends LanguageClient {
  /** The server watches files itself when the client offers no watcher. */
  watchesFiles = false;

  protected override fillInitializeParams(params: InitializeParams): void {
    super.fillInitializeParams(params);
    // Servers exit when their parent process is gone, and the editor's process id means nothing in the container.
    params.processId = null;
    // A server's own watcher sees every change in the container; the editor only sees those of open files.
    if (params.capabilities.workspace?.didChangeWatchedFiles) {
      params.capabilities.workspace.didChangeWatchedFiles.dynamicRegistration = !this.watchesFiles;
    }
  }
}

/** Runs language servers in the container for the container's files, started when a file of their language opens. */
export class LanguageServers implements vscode.Disposable {
  private readonly connection: Connection;
  private readonly folder: vscode.WorkspaceFolder;
  private readonly clients = new Map<string, Promise<LanguageClient | undefined>>();
  private readonly subscription: vscode.Disposable;

  constructor(connection: Connection, folder: vscode.WorkspaceFolder) {
    this.connection = connection;
    this.folder = folder;
    this.subscription = vscode.workspace.onDidOpenTextDocument((document) => this.opened(document));
    this.openAll();
  }

  private openAll() {
    for (const document of vscode.workspace.textDocuments) this.opened(document);
  }

  private opened(document: vscode.TextDocument) {
    if (document.uri.scheme !== SCHEME) return;
    const configured = vscode.workspace.getConfiguration("codiumDevcontainer").get<Record<string, ServerDefinition | null>>("languageServers", {});
    for (const [name, definition] of Object.entries({ ...BUILT_IN, ...configured })) {
      if (!definition?.languages.includes(document.languageId) || this.clients.has(name)) continue;
      const client = this.start(name, definition);
      this.clients.set(name, client);
      client.catch((error) => vscode.window.showErrorMessage(`The ${name} language server did not start in the container: ${error.message}`));
    }
  }

  private async start(name: string, definition: ServerDefinition): Promise<LanguageClient | undefined> {
    if (!(await this.connection.which(definition.command[0])) && !(await this.install(name, definition))) return undefined;
    const { authority } = this.folder.uri;
    const server: ServerOptions = () => this.connection.spawn(definition.command);
    const options: LanguageClientOptions = {
      documentSelector: definition.languages.map((language) => ({ scheme: SCHEME, language })),
      workspaceFolder: this.folder,
      initializationOptions: definition.initializationOptions,
      uriConverters: {
        code2Protocol: (uri) => (uri.scheme === SCHEME ? uri.with({ scheme: "file", authority: "" }) : uri).toString(),
        protocol2Code: (value) => {
          const uri = vscode.Uri.parse(value);
          return uri.scheme === "file" ? uri.with({ scheme: SCHEME, authority }) : uri;
        }
      }
    };
    const client = new ContainerLanguageClient(name, `${name} (Dev Container)`, server, options);
    if (name === "csharp") {
      client.watchesFiles = true;
      // Roslyn asks for a restore of projects without assets; the build in the container does that.
      client.onRequest("workspace/_roslyn_projectNeedsRestore", () => null);
    }
    await client.start();
    if (name === "csharp") await this.openSolution(client);
    return client;
  }

  /** The C# extension's `dotnet.defaultSolution` names the solution, else every project of the workspace is loaded. */
  private async openSolution(client: LanguageClient) {
    const solution = vscode.workspace.getConfiguration("dotnet", this.folder.uri).get<string>("defaultSolution");
    const fileUri = (path: string) => client.code2ProtocolConverter.asUri(vscode.Uri.joinPath(this.folder.uri, path));
    if (solution === "disable") return;
    if (solution) return client.sendNotification("solution/open", { solution: fileUri(solution) });
    const { stdout } = await this.connection.script(
      `cd -- '${this.folder.uri.path.replaceAll("'", "'\\''")}' && find . -name node_modules -prune -o -name .git -prune -o -name bin -prune -o -name obj -prune -o -name '*.csproj' -print | head -n 200`
    );
    const projects = stdout.split("\n").filter(Boolean).map(fileUri);
    if (projects.length > 0) await client.sendNotification("project/open", { projects });
  }

  private async install(name: string, definition: ServerDefinition): Promise<boolean> {
    if (!definition.install) {
      vscode.window.showWarningMessage(`'${definition.command[0]}' is not on the PATH in the container, so ${name} files have no language server.`);
      return false;
    }
    const choice = await vscode.window.showInformationMessage(
      `Install the ${name} language server in the container?`, { detail: definition.install }, "Install"
    );
    if (choice !== "Install") return false;
    await vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: `Installing the ${name} language server in the container` },
      async () => {
        const child = await this.connection.spawn(["sh", "-c", definition.install!]);
        const { promise, resolve, reject } = Promise.withResolvers<void>();
        let output = "";
        child.stdout.on("data", (data: Buffer) => (output += data));
        child.stderr.on("data", (data: Buffer) => (output += data));
        child.on("error", reject);
        child.on("close", (code) => (code === 0 ? resolve() : reject(new Error(output.trim()))));
        await promise;
      }
    );
    if (await this.connection.which(definition.command[0])) return true;
    throw new Error(`'${definition.command[0]}' is not on the PATH after its installation.`);
  }

  async restart() {
    await this.stop();
    this.openAll();
  }

  private async stop() {
    const clients = [...this.clients.values()];
    this.clients.clear();
    await Promise.all(clients.map(async (client) => (await client.catch(() => undefined))?.dispose().catch(() => {})));
  }

  dispose() {
    this.subscription.dispose();
    void this.stop();
  }
}
