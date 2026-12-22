import assert from "node:assert/strict";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { test } from "node:test";
import { extensionIds, findConfigFiles, selectContainer, wslFolder } from "../src/devcontainer.ts";
import { Docker, runProcess } from "../src/docker.ts";
import { parseStatus } from "../src/git.ts";
import { parseListeningPorts } from "../src/ports.ts";
import { matchFiles, parseMatches } from "../src/search.ts";
import { updateSshConfig } from "../src/ssh.ts";

function container(id: string, folder: string, config: string | undefined, running: boolean, created: string) {
  const labels: Record<string, string> = { "devcontainer.local_folder": folder };
  if (config) labels["devcontainer.config_file"] = config;
  return { Id: id, Name: `/${id}`, Created: created, State: { Running: running }, Config: { User: "root", Labels: labels } };
}

test("a container VS Code created is found whatever the case of the drive letter", () => {
  const target = { localFolder: "S:\\Work\\_app", configFile: "S:\\Work\\_app\\.devcontainer\\devcontainer.json" };
  const containers = [
    container("other-config", "s:\\Work\\_app", "s:\\Work\\_app\\.devcontainer\\b\\devcontainer.json", true, "2026-12-03T00:00:00Z"),
    container("stopped", "s:\\Work\\_app", "s:\\Work\\_app\\.devcontainer\\devcontainer.json", false, "2026-12-02T00:00:00Z"),
    container("running", "s:\\Work\\_app", "s:\\Work\\_app\\.devcontainer\\devcontainer.json", true, "2026-12-01T00:00:00Z")
  ];
  assert.equal(selectContainer(containers, target, "win32")?.Id, "running");
  assert.equal(selectContainer(containers.slice(0, 2), target, "win32")?.Id, "stopped");
  assert.equal(selectContainer(containers.slice(0, 1), target, "win32"), undefined);
});

test("folders that differ in case are different on Linux", () => {
  const target = { localFolder: "/src/App", configFile: "/src/App/.devcontainer.json" };
  assert.equal(selectContainer([container("a", "/src/app", undefined, true, "2026-12-01T00:00:00Z")], target, "linux"), undefined);
});

test("every configuration location of the specification is found, the default first", () => {
  const folder = fs.mkdtempSync(path.join(os.tmpdir(), "devcontainer-"));
  for (const file of [".devcontainer/b/devcontainer.json", ".devcontainer/a/devcontainer.json", ".devcontainer.json", ".devcontainer/devcontainer.json"]) {
    fs.mkdirSync(path.dirname(path.join(folder, file)), { recursive: true });
    fs.writeFileSync(path.join(folder, file), "{}");
  }
  assert.deepEqual(
    findConfigFiles(folder).map((file) => path.relative(folder, file).replaceAll("\\", "/")),
    [".devcontainer/devcontainer.json", ".devcontainer.json", ".devcontainer/a/devcontainer.json", ".devcontainer/b/devcontainer.json"]
  );
  fs.rmSync(folder, { recursive: true });
});

test("a WSL folder is reached through its Windows path", () => {
  assert.equal(wslFolder("wsl+Ubuntu-24.04", "/home/me/app"), "\\\\wsl.localhost\\Ubuntu-24.04\\home\\me\\app");
  assert.equal(wslFolder("ssh-remote+host", "/home/me/app"), undefined);
});

test("a configuration removes a feature's extension with a minus", () => {
  assert.deepEqual(extensionIds([{ extensions: ["dbaeumer.vscode-eslint", "A.b"] }, {}, { extensions: ["-dbaeumer.vscode-eslint", "a.B"] }]), ["a.b"]);
});

test("a missing Docker CLI is reported with the setting that fixes it", async () => {
  await assert.rejects(runProcess("no-such-docker", ["ps"]), /codiumDevcontainer\.dockerPath/);
});

test("environment values stay out of the exec arguments", () => {
  const { args, env } = new Docker("docker").execArgs("id", ["sh"], { env: { TOKEN: "secret", PATH: "/bin" }, user: "me" });
  assert.deepEqual(args, ["exec", "-i", "-u", "me", "-e", "TOKEN", "-e", "PATH=/bin", "id", "sh"]);
  assert.deepEqual(env, { TOKEN: "secret" });
});

test("the last host block of an SSH config is replaced, not added again", () => {
  const settings = { HostName: "127.0.0.1", User: "vscode" };
  const first = updateSshConfig("Host other\n  User me\n", "codium-devcontainer-app", { HostName: "127.0.0.1", User: "root" });
  const second = updateSshConfig(first, "codium-devcontainer-app", settings);
  assert.equal(second, "Host other\n  User me\n\nHost codium-devcontainer-app\n  HostName 127.0.0.1\n  User vscode\n");
  assert.equal(updateSshConfig(second, "codium-devcontainer-app", settings), second);
});

test("a host block in the middle leaves its neighbours as they are", () => {
  const config = "Host a\r\n  User one\r\n\r\nHost codium-devcontainer-app\r\n  User old\r\n  Port 2\r\n\r\n# mine\r\nHost codium-devcontainer-app-2\r\n  User two\r\n";
  assert.equal(
    updateSshConfig(config, "codium-devcontainer-app", { User: "new" }),
    "Host a\r\n  User one\r\n\r\nHost codium-devcontainer-app\r\n  User new\r\n\r\n# mine\r\nHost codium-devcontainer-app-2\r\n  User two\r\n"
  );
});

test("git status separates staged, changed, renamed, untracked and conflicted files", () => {
  const records = [
    "# branch.oid 0123456789abcdef", "# branch.head main", "# branch.upstream origin/main", "# branch.ab +2 -1",
    "1 M. N... 100644 100644 100644 aaa bbb staged file.txt",
    "1 MM N... 100644 100644 100644 aaa bbb both.txt",
    "2 R. N... 100644 100644 100644 aaa bbb R100 new name.txt", "old name.txt",
    "u UU N... 100644 100644 100644 100644 a b c conflict.txt",
    "? new dir/untracked.txt", ""
  ];
  assert.deepEqual(parseStatus(records.join("\0")), {
    branch: "main", ahead: 2, behind: 1,
    staged: [
      { path: "staged file.txt", status: "M", from: undefined },
      { path: "both.txt", status: "M", from: undefined },
      { path: "new name.txt", status: "R", from: "old name.txt" }
    ],
    changes: [
      { path: "both.txt", status: "M" },
      { path: "conflict.txt", status: "U" },
      { path: "new dir/untracked.txt", status: "?" }
    ]
  });
});

test("only reachable listening ports below the ephemeral range are offered", () => {
  const table = `  sl  local_address rem_address   st
   0: 0100007F:1F90 00000000:0000 0A 0
   1: 00000000:0050 00000000:0000 0A 0
   2: 0100007F:1F91 0100007F:9999 01 0
   3: 0100007F:9C40 00000000:0000 0A 0
   4: 020011AC:0016 00000000:0000 0A 0
   5: 00000000000000000000000001000000:1388 00000000000000000000000000000000:0000 0A 0`;
  assert.deepEqual(parseListeningPorts(table), [80, 5000, 8080]);
});

test("a file name match ranks before a folder match", () => {
  const files = ["program/readme.md", "src/Program.cs", "src/Program.Tests.cs", "docs/pro-gram.md"];
  assert.deepEqual(matchFiles(files, "program", 10), ["src/Program.cs", "src/Program.Tests.cs", "program/readme.md", "docs/pro-gram.md"]);
  assert.deepEqual(matchFiles(files, "src/prcs", 10), ["src/Program.cs", "src/Program.Tests.cs"]);
});

test("match offsets are converted from bytes to characters", () => {
  const line = JSON.stringify({ type: "match", data: { path: { text: "./é.txt" }, lines: { text: "é = needle\n" }, line_number: 3, submatches: [{ start: 5, end: 11 }] } });
  assert.deepEqual(parseMatches(`${line}\n`), [{ path: "é.txt", line: 2, start: 4, end: 10, text: "é = needle" }]);
});
