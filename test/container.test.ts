// Runs against real containers of a GNU, a uutils and a BusyBox image. Needs Docker; removes the containers it starts.
import assert from "node:assert/strict";
import { randomBytes } from "node:crypto";
import * as net from "node:net";
import * as path from "node:path";
import { after, before, describe, test } from "node:test";
import { Connection } from "../src/connection.ts";
import { ContainerFileError } from "../src/containerFiles.ts";
import { Docker } from "../src/docker.ts";
import { findRepositories, Repository } from "../src/git.ts";
import { listeningPorts, PortForwarder } from "../src/ports.ts";
import { findText, listFiles } from "../src/search.ts";

const docker = new Docker("docker");
const RIPGREP = path.join(import.meta.dirname, "..", "dist", "ripgrep");

/** Waits for a state of a real container, which no fake clock moves. */
async function until(condition: () => Promise<boolean>): Promise<void> {
  const deadline = Date.now() + 60_000;
  while (!(await condition())) {
    assert.ok(Date.now() < deadline, "the container did not reach the expected state");
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
}

async function open(image: string, setup: string): Promise<Connection> {
  const id = (await docker.run(["run", "-d", "--rm", "--label", "codium-devcontainer.test=1", image, "sh", "-c", `${setup}\ntouch /ready; exec sleep 600`])).trim();
  await until(async () => (await docker.exec(id, ["test", "-e", "/ready"])).code === 0);
  return Connection.open(docker, id, {
    name: "test", workspaceFolder: "/work", remoteUser: "dev", remoteEnv: { FROM_CONFIG: "it's set" }, forwardPorts: [], extensions: []
  });
}

const failsWith = (code: string) => (error: unknown) => error instanceof ContainerFileError && error.code === code;

const IMAGES: [name: string, image: string, setup: string][] = [
  ["GNU", "debian:13-slim", "useradd -m -s /bin/bash dev; mkdir /work; chown dev /work"],
  ["uutils", "ubuntu:26.04", "useradd -m -s /bin/bash dev; mkdir /work; chown dev /work"],
  ["BusyBox", "alpine:3.23", "adduser -D dev; mkdir /work; chown dev /work"]
];

for (const [name, image, setup] of IMAGES) {
  describe(`files on ${name}`, () => {
    let connection: Connection;
    before(async () => (connection = await open(image, setup)));
    after(async () => {
      connection.dispose();
      await docker.run(["rm", "-f", connection.containerId]);
    });

    test("binary content survives a round trip and the file keeps its mode", async () => {
      const { files } = connection;
      const content = randomBytes(300_000);
      const file = "/work/it's a $file.bin";
      await files.write(file, Buffer.from("old"), { create: true, overwrite: false });
      await connection.script(`chmod 750 "/work/it's a \\$file.bin"`);
      await files.write(file, content, { create: false, overwrite: true });
      assert.deepEqual(await files.read(file), content);
      const info = await files.stat(file);
      assert.deepEqual([info.kind, info.size, info.readonly], ["file", content.length, false]);
      assert.ok(Math.abs(info.mtime - Date.now()) < 60_000);
      assert.equal((await connection.script(`stat -c %a "/work/it's a \\$file.bin"`)).stdout.trim(), "750");
    });

    test("empty files, and output that ends in newlines, are exact", async () => {
      const { files } = connection;
      for (const text of ["", "\n", "a\n\n", "no newline"]) {
        await files.write("/work/exact", Buffer.from(text), { create: true, overwrite: true });
        assert.equal((await files.read("/work/exact")).toString(), text);
      }
    });

    test("a listing has hidden files, links and odd names", async () => {
      await connection.script("mkdir /work/list && cd /work/list && mkdir dir && echo > .hidden && echo > '-n sp ace' && ln -s dir link && ln -s none broken");
      const entries = await connection.files.list("/work/list");
      assert.deepEqual(Object.fromEntries([...entries].sort()), {
        "-n sp ace": { kind: "file", link: false },
        ".hidden": { kind: "file", link: false },
        broken: { kind: "unknown", link: true },
        dir: { kind: "directory", link: false },
        link: { kind: "directory", link: true }
      });
      await connection.files.createDirectory("/work/list/empty");
      assert.equal((await connection.files.list("/work/list/empty")).size, 0);
    });

    test("errors have the code the editor expects", async () => {
      const { files } = connection;
      await files.write("/work/file", Buffer.from("x"), { create: true, overwrite: true });
      await assert.rejects(files.stat("/work/none"), failsWith("NotFound"));
      await assert.rejects(files.read("/work"), failsWith("IsDirectory"));
      await assert.rejects(files.list("/work/file"), failsWith("NotADirectory"));
      await assert.rejects(files.write("/work/file", Buffer.from("y"), { create: true, overwrite: false }), failsWith("Exists"));
      await assert.rejects(files.write("/work/none", Buffer.from("y"), { create: false, overwrite: true }), failsWith("NotFound"));
      await assert.rejects(files.write("/etc/new", Buffer.from("y"), { create: true, overwrite: true }), failsWith("NoPermissions"));
      await assert.rejects(files.rename("/work/file", "/work/file2/none", false), failsWith("NotFound"));
      assert.equal((await files.stat("/etc/passwd")).readonly, true);
    });

    test("rename and copy replace a target only when told to", async () => {
      const { files } = connection;
      const write = (file: string, text: string) => files.write(file, Buffer.from(text), { create: true, overwrite: true });
      await write("/work/a", "a");
      await write("/work/b", "b");
      await assert.rejects(files.rename("/work/a", "/work/b", false), failsWith("Exists"));
      await files.copy("/work/a", "/work/b", true);
      assert.equal((await files.read("/work/b")).toString(), "a");
      await files.rename("/work/a", "/work/c", false);
      await assert.rejects(files.stat("/work/a"), failsWith("NotFound"));
      await files.delete("/work/c", false);
      await assert.rejects(files.delete("/work/c", false), failsWith("NotFound"));
    });

    test("a fingerprint changes with content and with a folder's names", async () => {
      await connection.script("mkdir /work/watch; echo 1 > /work/watch/f");
      const paths = ["/work/watch", "/work/watch/f", "/work/watch/none"];
      const before = await connection.files.fingerprints(paths);
      assert.deepEqual([...before.keys()].sort(), paths.slice(0, 2));
      await connection.script("echo 22 > /work/watch/f; echo > /work/watch/new");
      const changed = await connection.files.fingerprints(paths);
      assert.notEqual(changed.get(paths[0]), before.get(paths[0]));
      assert.notEqual(changed.get(paths[1]), before.get(paths[1]));
    });

    test("scripts run at the same time do not mix their output", async () => {
      const results = await Promise.all(Array.from({ length: 40 }, (_, index) => connection.script(`echo ${index}; echo e${index} >&2; exit ${index}`)));
      results.forEach((result, index) => assert.deepEqual(result, { code: index, stdout: `${index}\n`, stderr: `e${index}\n` }));
    });

    test("bundled ripgrep searches the workspace without ignored files", async () => {
      await connection.script("mkdir -p /work/search/node_modules && cd /work/search && echo 'the Needle' > a.txt && echo needle > node_modules/b.txt && echo needle > skip.log && echo '*.log' > .gitignore");
      const ripgrep = await connection.ripgrep(RIPGREP);
      const files = (await listFiles(connection, ripgrep)).filter((file) => file.startsWith("search/"));
      assert.deepEqual(files.sort(), ["search/.gitignore", "search/a.txt"]);
      const matches = await findText(connection, ripgrep, "needle", { limit: 10 });
      assert.deepEqual(matches, [{ path: "search/a.txt", line: 0, start: 4, end: 10, text: "the Needle" }]);
    });

    test("a cancelled search ends at once and leaves no process in the container", async () => {
      await connection.script("printf '#!/bin/sh\\nexec sleep 300' > /work/slow; chmod +x /work/slow");
      const running = async () => (await connection.script("cat /proc/[0-9]*/cmdline 2>/dev/null | tr '\\0' ' '")).stdout.includes("sleep 300");
      const controller = new AbortController();
      const search = findText(connection, "/work/slow", "text", { limit: 10, signal: controller.signal });
      await until(running);
      controller.abort();
      assert.deepEqual(await search, []);
      await until(async () => !(await running()));
      await assert.rejects(findText(connection, "/work/none", "text", { limit: 10 }), /not found/);
    });

    test("a search stops at its limit", async () => {
      await connection.script("mkdir -p /work/many && cd /work/many && for i in 1 2 3 4 5 6 7 8; do seq 1 40 | sed 's/^/limited /' > $i.txt; done");
      const found: number[] = [];
      const matches = await findText(connection, await connection.ripgrep(RIPGREP), "limited", { limit: 100, onMatches: (part) => found.push(part.length) });
      assert.equal(matches.length, 100);
      assert.equal(found.reduce((sum, count) => sum + count, 0), 100);
    });
  });
}

describe("processes, ports and Git", () => {
  let connection: Connection;
  before(async () => {
    connection = await open(
      "mcr.microsoft.com/devcontainers/dotnet:2-11.0",
      `useradd -m -s /bin/bash dev; mkdir /work; echo 'echo noise; export FROM_BASHRC=yes PATH=$PATH:/opt/tools' >> /home/dev/.bashrc
mkdir /opt/tools; printf '#!/bin/sh\\necho tool' > /opt/tools/mytool; chmod +x /opt/tools/mytool`
    );
  });
  after(async () => {
    connection.dispose();
    await docker.run(["rm", "-f", connection.containerId]);
  });

  test("a server gets the login environment and a clean stdout", async () => {
    assert.equal(await connection.which("mytool"), "/opt/tools/mytool");
    const child = await connection.spawn(["sh", "-c", 'printf %s "$FROM_BASHRC|$FROM_CONFIG|$PWD"']);
    let output = "";
    for await (const data of child.stdout) output += data;
    assert.equal(output, "yes|it's set|/work");
  });

  for (const address of ["127.0.0.1", "::1"]) {
    test(`a server on ${address} answers through a forwarded port`, async () => {
      const port = address === "::1" ? 5081 : 5080;
      // Answers a POST with its body and ends the response by closing the connection.
      const server = `import socket
s=socket.create_server(("${address}",${port}),family=socket.${address === "::1" ? "AF_INET6" : "AF_INET"})
c,_=s.accept(); f=c.makefile("rb"); n=0
while (l:=f.readline().strip()):
  if l.lower().startswith(b"content-length"): n=int(l.split(b":")[1])
c.sendall(b"HTTP/1.0 200 OK\\r\\n\\r\\n"+f.read(n)); f.close(); c.close()`;
      const child = await connection.spawn(["python3", "-c", server]);
      const forwarder = new PortForwarder(connection, () => {});
      try {
        await until(async () => (await listeningPorts(connection)).includes(port));
        const local = await forwarder.forward(port);
        const body = randomBytes(2_000_000);
        const started = Date.now();
        const response = await fetch(`http://127.0.0.1:${local}/`, { method: "POST", body });
        assert.deepEqual(Buffer.from(await response.arrayBuffer()), body);
        assert.ok(Date.now() - started < 5000);
      } finally {
        forwarder.dispose();
        child.kill();
      }
    });
  }

  test("a taken local port is replaced by a free one, and closing the client ends the relay", async () => {
    const taken = net.createServer().listen(0, "127.0.0.1");
    await new Promise((resolve) => taken.once("listening", resolve));
    const { port } = taken.address() as net.AddressInfo;
    const forwarder = new PortForwarder(connection, () => {});
    const child = await connection.spawn(["python3", "-c", `import socket,time
s=socket.create_server(("127.0.0.1",${port})); c,_=s.accept(); c.sendall(b"hello"); print(c.recv(10), flush=True)`]);
    let received = "";
    child.stdout.on("data", (data) => (received += data));
    const local = await forwarder.forward(port);
    assert.notEqual(local, port);
    await until(async () => (await connection.script("cat /proc/net/tcp")).stdout.includes(`:${port.toString(16).toUpperCase().padStart(4, "0")} 00000000:0000 0A`));
    const socket = net.connect(local, "127.0.0.1");
    await new Promise((resolve) => socket.once("data", resolve));
    socket.destroy();
    // The server sees the end of the connection.
    await new Promise((resolve) => child.once("close", resolve));
    assert.equal(received.trim(), "b''");
    forwarder.dispose();
    taken.close();
  });

  test("Git works in a workspace of another owner, with its nested repositories", async () => {
    const setup = await docker.exec(connection.containerId, ["sh", "-c", `cd /work && git init -q -b main && mkdir -p nested deep/sub && git -C nested init -q && git -C deep/sub init -q && git config -f .gitmodules submodule.x.path deep/sub
git config user.name t && git config user.email t@t && echo one > file.txt && git add file.txt && git commit -qm first && chown -R 4000:4000 /work && chmod -R a+rwX /work`], { user: "root" });
    assert.equal(setup.code, 0, setup.stderr);
    assert.deepEqual((await findRepositories(connection)).sort(), ["/work", "/work/deep/sub", "/work/nested"]);
    const repository = new Repository(connection, "/work");
    await connection.files.write("/work/file.txt", Buffer.from("two\n"), { create: false, overwrite: true });
    await connection.files.write("/work/new.txt", Buffer.from("new\n"), { create: true, overwrite: false });
    assert.equal(await repository.show("", "file.txt"), "one\n");
    await repository.stage(["file.txt", "new.txt"]);
    await repository.unstage(["new.txt"]);
    assert.deepEqual((await repository.status()).staged.map((change) => change.path), ["file.txt"]);
    await repository.commit("second\n\nit's \"quoted\"", false);
    assert.equal((await connection.script("git -C /work log -1 --format=%B")).stdout.trim(), "second\n\nit's \"quoted\"");
    const untracked = (await repository.status()).changes.filter((change) => change.path === "new.txt");
    await repository.discard(untracked);
    await assert.rejects(connection.files.stat("/work/new.txt"), failsWith("NotFound"));
  });
});
