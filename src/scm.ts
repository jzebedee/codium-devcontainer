import * as path from "path";
import * as vscode from "vscode";
import type { Connection } from "./connection.ts";
import { type Change, findRepositories, Repository, repositoryOf } from "./git.ts";

const GIT_SCHEME = "codium-devcontainer-git";
const PROVIDER_ID = "codium-devcontainer-git";

const STATUS_NAMES: Record<string, string> = {
  M: "Modified", A: "Added", D: "Deleted", R: "Renamed", C: "Copied", T: "Type Changed", U: "Conflict", "?": "Untracked"
};
const STATUS_ICONS: Record<string, [string, string]> = {
  M: ["diff-modified", "gitDecoration.modifiedResourceForeground"],
  A: ["diff-added", "gitDecoration.addedResourceForeground"],
  D: ["diff-removed", "gitDecoration.deletedResourceForeground"],
  R: ["diff-renamed", "gitDecoration.renamedResourceForeground"],
  U: ["warning", "gitDecoration.conflictingResourceForeground"],
  "?": ["diff-added", "gitDecoration.untrackedResourceForeground"]
};

interface ChangeState extends vscode.SourceControlResourceState {
  change: Change;
  staged: boolean;
  view: RepositoryView;
}

type Clicked = vscode.SourceControlResourceState | vscode.SourceControlResourceGroup | undefined;

/** One repository in the Source Control view. */
class RepositoryView implements vscode.Disposable {
  readonly repository: Repository;
  private readonly folder: vscode.Uri;
  private readonly control: vscode.SourceControl;
  private readonly staged: vscode.SourceControlResourceGroup;
  private readonly changes: vscode.SourceControlResourceGroup;
  private readonly refreshed: () => void;
  private running?: Promise<void>;
  private again = false;

  constructor(repository: Repository, folder: vscode.Uri, refreshed: () => void) {
    this.repository = repository;
    this.folder = folder;
    this.refreshed = refreshed;
    this.control = vscode.scm.createSourceControl(PROVIDER_ID, path.posix.basename(repository.root), folder);
    this.control.acceptInputCommand = { command: "codiumDevcontainer.git.commit", title: "Commit", arguments: [this.control] };
    this.control.inputBox.placeholder = "Message (Ctrl+Enter to commit in the container)";
    this.control.quickDiffProvider = {
      provideOriginalResource: (uri) => {
        const file = this.relative(uri);
        const untracked = this.changes.resourceStates.some((state) => (state as ChangeState).change.status === "?" && state.resourceUri.path === uri.path);
        return file === undefined || untracked ? undefined : this.revision("", file);
      }
    };
    this.staged = this.control.createResourceGroup("staged", "Staged Changes");
    this.staged.hideWhenEmpty = true;
    this.changes = this.control.createResourceGroup("changes", "Changes");
  }

  owns(control: vscode.SourceControl): boolean {
    return control === this.control;
  }

  relative(uri: vscode.Uri): string | undefined {
    const root = this.repository.root.replace(/\/$/, "") + "/";
    return uri.scheme === this.folder.scheme && uri.path.startsWith(root) ? uri.path.slice(root.length) : undefined;
  }

  revision(revision: string, file: string): vscode.Uri {
    return this.folder.with({ scheme: GIT_SCHEME, path: path.posix.join(this.folder.path, file), query: new URLSearchParams({ root: this.repository.root, revision, file }).toString() });
  }

  /** One status runs at a time; a request during it runs one more afterwards. */
  refresh(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      do {
        this.again = false;
        await this.update();
      } while (this.again);
    })().finally(() => (this.running = undefined));
    return this.running;
  }

  private async update() {
    const status = await this.repository.status();
    this.staged.resourceStates = status.staged.map((change) => this.state(change, true));
    this.changes.resourceStates = status.changes.map((change) => this.state(change, false));
    this.control.count = status.staged.length + status.changes.length;
    const sync = [status.behind && `${status.behind}↓`, status.ahead && `${status.ahead}↑`].filter(Boolean).join(" ");
    this.control.statusBarCommands = [
      { command: "codiumDevcontainer.git.refresh", title: `$(git-branch) ${status.branch}${sync && ` ${sync}`}`, tooltip: `${this.repository.root} (in the container)` }
    ];
    this.refreshed();
  }

  private state(change: Change, staged: boolean): ChangeState {
    const [icon, color] = STATUS_ICONS[change.status] ?? STATUS_ICONS.M;
    const state: ChangeState = {
      resourceUri: vscode.Uri.joinPath(this.folder, change.path),
      change,
      staged,
      view: this,
      contextValue: change.status === "?" ? "untracked" : "tracked",
      decorations: {
        tooltip: STATUS_NAMES[change.status],
        strikeThrough: change.status === "D",
        iconPath: new vscode.ThemeIcon(icon, new vscode.ThemeColor(color))
      }
    };
    // An argument would hold the state itself, which the extension host cannot send.
    return Object.assign(state, { command: { command: "codiumDevcontainer.git.openChange", title: "Open Changes", arguments: [state.resourceUri, staged] } });
  }

  find(uri: vscode.Uri, staged: boolean): ChangeState | undefined {
    return (staged ? this.staged : this.changes).resourceStates.find((state) => state.resourceUri.toString() === uri.toString()) as ChangeState | undefined;
  }

  async open({ change, staged, resourceUri }: ChangeState) {
    if (change.status === "?") return vscode.commands.executeCommand("vscode.open", resourceUri);
    const before = this.revision(staged ? "HEAD" : "", change.from ?? change.path);
    const after = staged ? this.revision("", change.path) : resourceUri;
    const title = `${path.posix.basename(change.path)} (${staged ? "Index" : "Working Tree"})`;
    return vscode.commands.executeCommand("vscode.diff", before, after, title);
  }

  async commit() {
    const message = this.control.inputBox.value.trim();
    if (!message) return void vscode.window.showWarningMessage("Enter a commit message first.");
    let all = false;
    if (this.staged.resourceStates.length === 0) {
      if (this.changes.resourceStates.length === 0) return void vscode.window.showInformationMessage("There are no changes to commit.");
      const choice = await vscode.window.showWarningMessage("There are no staged changes. Commit all changes to tracked files?", { modal: true }, "Commit All");
      if (choice !== "Commit All") return;
      all = true;
    }
    await vscode.window.withProgress({ location: vscode.ProgressLocation.SourceControl }, () => this.repository.commit(message, all));
    this.control.inputBox.value = "";
    await this.refresh();
  }

  dispose() {
    this.control.dispose();
  }
}

/** Git of the container in the Source Control view. The editor's own Git only opens local folders. */
export class ContainerScm implements vscode.Disposable {
  private readonly connection: Connection;
  private readonly folder: vscode.Uri;
  private readonly views = new Map<string, RepositoryView>();
  private readonly contentChanged = new vscode.EventEmitter<vscode.Uri>();
  private readonly timers = new Map<RepositoryView, NodeJS.Timeout>();
  private readonly disposables: vscode.Disposable[] = [this.contentChanged];
  private readonly log: (text: string) => void;

  constructor(connection: Connection, folder: vscode.Uri, log: (text: string) => void) {
    this.connection = connection;
    this.folder = folder;
    this.log = log;
    const viewsOf = (states: vscode.SourceControlResourceState[]) => Map.groupBy(states as ChangeState[], (state) => state.view);
    // A command gets the clicked and the selected states, or a whole group.
    const statesOf = (args: Clicked[]) =>
      args.flatMap((arg) => (arg && "resourceStates" in arg ? arg.resourceStates : arg && "resourceUri" in arg ? [arg] : []));
    const register = <Args extends unknown[]>(name: string, run: (...args: Args) => Promise<unknown>) =>
      this.disposables.push(
        vscode.commands.registerCommand(`codiumDevcontainer.git.${name}`, async (...args: Args) => {
          try {
            await run(...args);
          } catch (error) {
            vscode.window.showErrorMessage(`Git: ${error instanceof Error ? error.message : error}`);
          }
        })
      );
    register("refresh", async () => this.refreshAll());
    register("commit", async (control?: vscode.SourceControl) => (await this.pick(control))?.commit());
    register("openChange", async (target: vscode.Uri | ChangeState, staged?: boolean) => {
      const state = target instanceof vscode.Uri ? this.stateOf(target, staged === true) : target;
      await state?.view.open(state);
    });
    register("openFile", async (state: ChangeState) => vscode.commands.executeCommand("vscode.open", state.resourceUri));
    register("stage", async (...args: Clicked[]) => {
      for (const [view, states] of viewsOf(statesOf(args))) {
        await view.repository.stage(states.map((state) => state.change.path));
        await view.refresh();
      }
    });
    register("unstage", async (...args: Clicked[]) => {
      for (const [view, states] of viewsOf(statesOf(args))) {
        await view.repository.unstage(states.flatMap(({ change }) => (change.from ? [change.path, change.from] : [change.path])));
        await view.refresh();
      }
    });
    register("discard", async (...args: Clicked[]) => {
      const states = statesOf(args) as ChangeState[];
      if (states.length === 0) return;
      const what = states.length === 1 ? `'${path.posix.basename(states[0].change.path)}'` : `${states.length} files`;
      const untracked = states.some((state) => state.change.status === "?");
      const choice = await vscode.window.showWarningMessage(
        `Discard changes in ${what}? This cannot be undone.${untracked ? " Untracked files are deleted." : ""}`, { modal: true }, "Discard"
      );
      if (choice !== "Discard") return;
      for (const [view, selected] of viewsOf(states)) {
        await view.repository.discard(selected.map((state) => state.change));
        await view.refresh();
      }
    });
    this.disposables.push(
      vscode.workspace.registerTextDocumentContentProvider(GIT_SCHEME, {
        onDidChange: this.contentChanged.event,
        provideTextDocumentContent: async (uri) => {
          this.shown.add(uri.toString());
          const query = new URLSearchParams(uri.query);
          // A file that is new has no content on the left side.
          return new Repository(this.connection, query.get("root")!).show(query.get("revision")!, query.get("file")!).catch(() => "");
        }
      }),
      vscode.workspace.onDidSaveTextDocument((document) => this.fileChanged(document.uri)),
      vscode.window.onDidChangeWindowState((state) => state.focused && this.refreshAll()),
      vscode.window.onDidChangeActiveTextEditor((editor) => editor && void this.discover(editor.document.uri))
    );
  }

  private readonly shown = new Set<string>();

  async start() {
    for (const root of await findRepositories(this.connection)) this.add(root);
    const active = vscode.window.activeTextEditor;
    if (active) await this.discover(active.document.uri);
  }

  private add(root: string): RepositoryView {
    const view = new RepositoryView(new Repository(this.connection, root), this.folder.with({ path: root }), () => {
      for (const uri of this.shown) {
        const parsed = vscode.Uri.parse(uri);
        if (new URLSearchParams(parsed.query).get("root") === root) this.contentChanged.fire(parsed);
      }
    });
    this.views.set(root, view);
    this.refresh(view);
    return view;
  }

  private async discover(uri: vscode.Uri) {
    if (uri.scheme !== this.folder.scheme) return;
    const root = await repositoryOf(this.connection, uri.path);
    if (root && !this.views.has(root)) this.add(root);
  }

  private viewOf(uri: vscode.Uri): RepositoryView | undefined {
    // A submodule's root is below its parent's.
    return [...this.views.values()]
      .filter((view) => view.relative(uri) !== undefined)
      .sort((a, b) => b.repository.root.length - a.repository.root.length)[0];
  }

  private stateOf(uri: vscode.Uri, staged: boolean): ChangeState | undefined {
    return [...this.views.values()].map((view) => view.find(uri, staged)).find((state) => state !== undefined);
  }

  private async pick(control?: vscode.SourceControl): Promise<RepositoryView | undefined> {
    const views = [...this.views.values()];
    const given = control && views.find((view) => view.owns(control) || view.repository.root === control.rootUri?.path);
    if (given || views.length < 2) return given ?? views[0];
    const picked = await vscode.window.showQuickPick(views.map((view) => ({ label: view.repository.root, view })), { placeHolder: "Repository" });
    return picked?.view;
  }

  fileChanged(uri: vscode.Uri) {
    const view = this.viewOf(uri);
    if (view) this.refresh(view, 500);
  }

  private refreshAll() {
    for (const view of this.views.values()) this.refresh(view);
  }

  private refresh(view: RepositoryView, delay = 0) {
    clearTimeout(this.timers.get(view));
    this.timers.set(view, setTimeout(() => view.refresh().catch((error) => this.log(`Git status of ${view.repository.root}: ${error.message}\n`)), delay));
  }

  dispose() {
    for (const timer of this.timers.values()) clearTimeout(timer);
    for (const view of this.views.values()) view.dispose();
    vscode.Disposable.from(...this.disposables).dispose();
  }
}
