# Contributing to Codium Devcontainer

Thanks for your interest in contributing! This guide covers how to ask for features, report bugs, develop locally, open pull requests, and cut releases.

## Ways to Contribute
- Bug reports: use the Bug Report template and include logs and repro steps.
- Feature requests: describe the use case and expected behavior.
- Documentation: clarify instructions, fix typos, or improve examples.
- Code contributions: fixes, features, or refactors that improve reliability or UX.

## Community Expectations
Be respectful and constructive. Assume good intent. Keep discussions focused on the problem and solution. If you feel a separate Code of Conduct is needed, open an issue to discuss adding one.

## Development Environment
- Node.js and npm
- Docker (daemon running)
- RSCode, VSCodium, Positron or VS Code

### Setup
```bash
npm ci
```

### Build and Type-Check
```bash
npm run check-types      # TypeScript only (no emit)
npm run build            # Dev build (fast, no minify)
npm run package          # Type-check + production build
npm run compile          # Type-check + dev build
# Watch mode during development
npm run watch
```

### Test
```bash
npm run package && npm test
```
The tests in `test/container.test.ts` start containers of small images and remove them. They need Docker.

### Run and Debug Locally
Install a build in a separate profile, which leaves your own editor as it is:

```bash
npm run vsce:package
rscode --user-data-dir /tmp/dc-user --extensions-dir /tmp/dc-ext --install-extension codium-devcontainer-*.vsix
rscode --user-data-dir /tmp/dc-user --extensions-dir /tmp/dc-ext path/to/folder
```

RSCode drops `--extensionDevelopmentPath` when a window changes its folder, so a development host cannot follow into the container window. Test both `container` mode (RSCode) and `ssh` mode (VSCodium with Open Remote - SSH).

## Pull Requests
- Keep PRs focused and small when possible.
- Follow Conventional Commits for titles, e.g.:
	- `fix(ssh): handle missing public key prompt on Windows`
	- `feat: support custom SSH port via setting`
	- `docs: clarify prerequisites for Remote - SSH`
- Include a brief description, screenshots or logs where helpful, and manual test steps.
- Update docs if user-visible behavior changes (README/NEWS).
- Ensure CI (type-check/build) passes.

### PR Checklist
- Type-checks locally: `npm run check-types`
- Builds locally: `npm run package`
- Commands/labels match manifest and README
- Added/updated entries in `NEWS.md` if user-facing
- Tested "Open Folder in Devcontainer" on your OS

## Reporting Issues
Please include:
- Editor and version (VS Code/VSCodium/Positron)
- Extension version (`package.json` or Extensions view)
- OS details
- Reproduction steps (minimal, exact, expected vs actual)
- Logs from the "Codium Devcontainer" output channel
- Relevant parts of `devcontainer.json`

## Packaging
Produce a VSIX (runs production build via prepublish hook):
```bash
npm run vsce:package
```
Install the resulting `.vsix` via editor UI or CLI.

## Release Process
1. Update version in `package.json` and add notes in `NEWS.md`.
2. Commit and tag the release:
```bash
git commit -am "chore(release): vX.Y.Z"
git tag vX.Y.Z
git push && git push --tags
```
3. Create a GitHub Release (attach VSIX if desired).
4. CI publishes to Open VSX if configured (see `.github/workflows`). Ensure secret `OVSX_TOKEN` is set.

## Project Structure
- `src/extension.ts`: commands, windows, and which container a folder has
- `src/devcontainer.ts`: configurations and the Dev Container CLI
- `src/connection.ts`, `src/shell.ts`: a running container through `docker exec`
- `src/containerWindow.ts`: features of a `container` window, with `fileSystem.ts`, `search.ts`, `ports.ts`, `scm.ts` and `languageServers.ts`
- `src/ssh.ts`: the `ssh` mode
- Only `extension.ts`, `containerWindow.ts`, `fileSystem.ts`, `scm.ts` and `languageServers.ts` import `vscode`; the tests cover the others
- Release notes: `NEWS.md`

## Coding Guidelines
- TypeScript throughout; keep changes minimal and focused
- Prefer clear naming; avoid platform-specific assumptions
- Run type checks before committing; keep `package.json` valid JSON
- Follow Conventional Commits to help generate clean changelogs
