# Codium Devcontainer

Alternative to the proprietary Dev Containers extension for RSCode, VSCodium, Positron and other Code - OSS editors. It creates the container with the reference [Dev Container CLI](https://github.com/devcontainers/cli), which is bundled, so the whole `devcontainer.json` specification applies: Features, Dockerfile and Compose, `runArgs`, `mounts`, `containerEnv`, lifecycle commands and the lock file.

## How a container opens

The setting `codiumDevcontainer.openMode` selects one of two ways. `auto` picks `ssh` when a Remote - SSH extension is installed and the editor has remote windows, else `container`.

| | `container` (RSCode) | `ssh` (VSCodium, Positron) |
|---|---|---|
| Window | Local window on a `codium-devcontainer://` folder | Remote window through [Open Remote - SSH](https://open-vsx.org/extension/jeanp413/open-remote-ssh) |
| Extensions run | On your computer | In the container |
| Files, terminals | Yes | Yes |
| Search | `Ctrl+P` and `Ctrl+Shift+F` open the extension's own pickers | The editor's |
| Git | Source Control view: status, diff, stage, discard, commit. Use a terminal for the rest | The editor's |
| Language features | Language servers run in the container, see below | The editor's extensions |
| Ports | Forwarded to `127.0.0.1` when they start to listen | Remote - SSH's |
| `customizations.vscode.extensions` | Not applied | Installed in the container, if they are on Open VSX |
| Debugging, tasks, tests | Use a terminal | The editor's |

Neither way opens a port in the container: everything goes through `docker exec`, including SSH.

A container that already runs for the folder is used as it is, also one that VS Code created. Lifecycle commands do not run in it again.

## Installation

Download the `.vsix` from the releases page, or build it with `npm ci && npm run vsce:package`, then:

```bash
rscode --install-extension codium-devcontainer-X.Y.Z.vsix     # or codium, positron
```

You need Docker or Podman, with Buildx for Features. The `ssh` mode also needs `ssh-keygen` and Open Remote - SSH. The image does not need an SSH server; the extension installs one with the image's package manager if it is missing.

## Commands

All are in the Command Palette under **Devcontainer**, and most in the menu of the status bar item.

- **Open Folder in Devcontainer**: creates or starts the container and opens the folder in it. With several configurations or folders, it asks for one.
- **Rebuild & Open**: replaces the container after a confirmation.
- **Reopen Folder Locally**, **Stop Container**, **Open Devcontainer Configuration**, **Show Log**
- In a `container` window: **New Container Terminal** (``Ctrl+Shift+` ``), **Go to File in Container**, **Find in Container Files**, **Forward a Port**, **Show Forwarded Ports**, **Restart Container Language Servers**

The container keeps running when the window closes. **Stop Container** stops it. A window that reopens starts its container again.

## Language servers

In a `container` window a language server starts in the container when a file of its language opens. If it is missing, the extension offers to install it there.

| Name | Languages | Command |
|---|---|---|
| `csharp` | C# | `roslyn-language-server` (.NET tool). Loads `dotnet.defaultSolution`, else the workspace's projects |
| `go` | Go | `gopls` |
| `rust` | Rust | `rust-analyzer` |

Add others, or replace one of these, in your user settings:

```json
"codiumDevcontainer.languageServers": {
  "python": { "languages": ["python"], "command": ["pyright-langserver", "--stdio"], "install": "npm install -g pyright" },
  "rust": null
}
```

An extension for the same language on your computer cannot see the container's files. The C# extension turns itself off in these windows. For one that does not, use:

```json
"extensions.supportVirtualWorkspaces": { "golang.go": false }
```

## Settings

- `codiumDevcontainer.openMode`: `auto`, `container` or `ssh`.
- `codiumDevcontainer.dockerPath`: the Docker CLI, by name or path. Set it to `podman` for Podman.
- `codiumDevcontainer.autoForwardPorts`: forwards ports that start to listen. On by default.
- `codiumDevcontainer.languageServers`: see above.

## Limitations

- Changes made in the container by other programs show in a `container` window after about two seconds, for open files and expanded folders.
- `customizations.vscode.settings` is not applied. Settings in the folder's `.vscode/settings.json` are.
- Git credentials and the SSH agent of your computer are not shared with the container.
- A configuration in a WSL folder opens through its `\\wsl.localhost` path, with the Docker CLI of Windows.

## Troubleshooting

- **`'docker' was not found`**: the editor's `PATH` has no Docker CLI. Set `codiumDevcontainer.dockerPath`. In code-server, the CLI must be in the container that runs code-server.
- **The container does not start**: **Devcontainer: Show Log** has the output of the build and the lifecycle commands.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Release notes are in [NEWS.md](NEWS.md).

## License

MIT, see [LICENSE](LICENSE). The package includes the [Dev Container CLI](https://github.com/devcontainers/cli) and [ripgrep](https://github.com/BurntSushi/ripgrep) with their licenses.

## Acknowledgements

This extension is inspired by Andrew Heiss’s blog post:

Heiss, Andrew. 2025. “Use Positron to Run R Inside a Docker Image Through SSH.” July 5, 2025. https://doi.org/10.59350/fredm-56671.
