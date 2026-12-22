import * as fs from "fs";
import * as path from "path";
import type { Configuration, Target } from "./devcontainer.ts";
import { type Docker, quote, runProcess } from "./docker.ts";

export function hostAlias(target: Pick<Target, "id">): string {
  return `codium-devcontainer-${target.id}`;
}

/** Replaces the block of `alias` in an ssh_config, or adds it. Every other line stays as it is. */
export function updateSshConfig(config: string, alias: string, settings: Record<string, string>): string {
  const eol = config.includes("\r\n") ? "\r\n" : "\n";
  const block = [`Host ${alias}`, ...Object.entries(settings).map(([name, value]) => `  ${name} ${value}`)];
  const lines = config.split(/\r?\n/);
  const start = lines.findIndex((line) => /^\s*Host\s/i.test(line) && line.trim().split(/\s+/)[1] === alias);
  if (start >= 0) {
    let end = start + 1;
    // The block is the indented lines below its `Host` line.
    while (end < lines.length && /^\s+\S/.test(lines[end])) end++;
    lines.splice(start, end - start, ...block);
    return lines.join(eol);
  }
  // Before the first section an option would apply to every host, so the block goes last.
  while (lines.at(-1) === "") lines.pop();
  return [...lines, ...(lines.length > 0 ? [""] : []), ...block, ""].join(eol);
}

/**
 * Prepares `ssh <alias>` into the container: sshd runs once per connection on the pipes of `docker exec`, so the
 * container listens on no port. It accepts only this extension's own key. The proxy script starts a stopped container
 * first, which lets an editor reopen its last window.
 */
export async function setupSsh(
  docker: Docker,
  target: Target,
  containerId: string,
  configuration: Configuration,
  options: { storage: string; sshConfig: string }
): Promise<void> {
  await fs.promises.mkdir(options.storage, { recursive: true });
  const key = path.join(options.storage, "id_ed25519");
  if (!fs.existsSync(key)) {
    const result = await runProcess("ssh-keygen", ["-q", "-t", "ed25519", "-N", "", "-C", "codium-devcontainer", "-f", key]);
    if (result.code !== 0) throw new Error(`ssh-keygen failed: ${result.stderr.trim()}`);
  }
  const publicKey = await fs.promises.readFile(`${key}.pub`, "utf8");

  const prepared = await docker.exec(containerId, ["/bin/sh", "-c", PREPARE_SSHD, "sh", configuration.remoteUser], {
    user: "root",
    env: configuration.remoteEnv,
    input: publicKey
  });
  if (prepared.code !== 0) throw new Error(`The SSH server could not be set up in the container: ${prepared.stderr.trim()}`);

  const windows = process.platform === "win32";
  const script = path.join(options.storage, `${target.id}.${windows ? "cmd" : "sh"}`);
  await fs.promises.writeFile(
    script,
    windows
      ? `@"${docker.path}" start ${containerId} >nul\r\n@"${docker.path}" exec -i -u root ${containerId} /bin/sh ${SSHD_SCRIPT}\r\n`
      : `#!/bin/sh\n${quote(docker.path)} start ${containerId} >/dev/null\nexec ${quote(docker.path)} exec -i -u root ${containerId} /bin/sh ${SSHD_SCRIPT}\n`
  );

  const config = fs.existsSync(options.sshConfig) ? await fs.promises.readFile(options.sshConfig, "utf8") : "";
  await fs.promises.mkdir(path.dirname(options.sshConfig), { recursive: true });
  const updated = updateSshConfig(config, hostAlias(target), {
    HostName: "127.0.0.1",
    User: configuration.remoteUser,
    IdentityFile: `"${key}"`,
    IdentitiesOnly: "yes",
    // The transport is the local Docker daemon, and a rebuilt container has a new host key.
    StrictHostKeyChecking: "no",
    UserKnownHostsFile: windows ? "NUL" : "/dev/null",
    LogLevel: "ERROR",
    ProxyCommand: windows ? `cmd.exe /d /c "${script}"` : `sh "${script}"`
  });
  if (updated !== config) await fs.promises.writeFile(options.sshConfig, updated, { mode: 0o600 });
}

const SSHD_SCRIPT = "/etc/codium-devcontainer/sshd.sh";

/**
 * sshd gives a session a new environment, so the container's own variables are passed on with SetEnv, in a file only root
 * can read.
 */
const PREPARE_SSHD = `set -e
if ! command -v sshd >/dev/null 2>&1 && [ ! -x /usr/sbin/sshd ]; then
  if command -v apt-get >/dev/null 2>&1; then
    export DEBIAN_FRONTEND=noninteractive
    apt-get update >&2 && apt-get install -y --no-install-recommends openssh-server >&2
  elif command -v apk >/dev/null 2>&1; then apk add --no-cache openssh-server >&2
  elif command -v dnf >/dev/null 2>&1; then dnf install -y openssh-server >&2
  elif command -v microdnf >/dev/null 2>&1; then microdnf install -y openssh-server >&2
  elif command -v zypper >/dev/null 2>&1; then zypper --non-interactive install openssh-server >&2
  elif command -v pacman >/dev/null 2>&1; then pacman -Sy --noconfirm openssh >&2
  else echo "No supported package manager to install openssh-server with." >&2; exit 1
  fi
fi
mkdir -p /etc/codium-devcontainer
chmod 755 /etc/codium-devcontainer
cat > /etc/codium-devcontainer/authorized_keys
chmod 644 /etc/codium-devcontainer/authorized_keys
# /run is empty after a restart of some containers. sshd wants to be started by its full path.
cat > ${SSHD_SCRIPT} <<'EOF'
mkdir -p /run/sshd
exec "$(command -v sshd || echo /usr/sbin/sshd)" -i -f /etc/codium-devcontainer/sshd_config
EOF
[ -f /etc/codium-devcontainer/host_key ] || ssh-keygen -q -t ed25519 -N '' -f /etc/codium-devcontainer/host_key
umask 077
# sshd refuses a user without a password as locked. '*' has no password either, but is not locked.
if grep -qE "^$1:!!?:" /etc/shadow; then
  sed -E "s/^$1:!!?:/$1:*:/" /etc/shadow > /etc/codium-devcontainer/shadow
  cat /etc/codium-devcontainer/shadow > /etc/shadow
  rm /etc/codium-devcontainer/shadow
fi
sftp=$(ls /usr/lib/openssh/sftp-server /usr/lib/ssh/sftp-server /usr/libexec/openssh/sftp-server 2>/dev/null | head -n 1)
{
  echo "HostKey /etc/codium-devcontainer/host_key"
  echo "AuthorizedKeysFile /etc/codium-devcontainer/authorized_keys"
  echo "AllowUsers $1"
  echo "PermitRootLogin prohibit-password"
  echo "PasswordAuthentication no"
  echo "KbdInteractiveAuthentication no"
  echo "AllowTcpForwarding yes"
  echo "AllowStreamLocalForwarding yes"
  [ -z "$sftp" ] || echo "Subsystem sftp $sftp"
  printf SetEnv
  env | grep -E '^[A-Za-z_][A-Za-z0-9_]*=[^"\\\\]*$' | grep -vE '^(HOME|USER|LOGNAME|SHELL|PWD|OLDPWD|SHLVL|TERM|HOSTNAME|DEBIAN_FRONTEND|_)=' | while IFS= read -r line; do printf ' "%s"' "$line"; done
  echo
} > /etc/codium-devcontainer/sshd_config`;
