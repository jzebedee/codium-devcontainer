import * as net from "net";
import type { Connection } from "./connection.ts";

export interface Forward {
  containerPort: number;
  localPort: number;
}

/**
 * Copies stdin and stdout to a TCP port of the container's loopback, with the first tool the container has. It ends when
 * either side closes. A server that listens on `::1` only is reached there.
 * Descriptor 4 is stdin, which bash replaces with /dev/null in background commands.
 */
const RELAY = `p=$1
h=$(printf %04X "$p")
if grep -qE ":? (00000000|0100007F):$h [0-9A-F:]+ 0A " /proc/net/tcp || ! grep -qE " 0{24}01000000:$h [0-9A-F:]+ 0A " /proc/net/tcp6 2>/dev/null
then a=127.0.0.1; else a=::1; fi
if command -v bash >/dev/null 2>&1; then
  exec bash -c 'exec 4<&0 3<>"/dev/tcp/$1/$2" || exit 1
cat <&3 & r=$!
{ cat >&3; kill $r; } <&4 2>/dev/null & w=$!
wait $r; kill $w 2>/dev/null; exit 0' bash "$a" "$p"
elif command -v socat >/dev/null 2>&1; then
  [ "$a" = ::1 ] && a="[::1]"
  exec socat -t 0.5 - "TCP:$a:$p"
elif command -v nc >/dev/null 2>&1; then
  exec nc "$a" "$p"
else
  echo "Port forwarding needs socat, bash or nc in the container." >&2; exit 1
fi`;

/** Serves container ports on 127.0.0.1, one `docker exec` per connection. */
export class PortForwarder {
  private readonly connection: Connection;
  private readonly log: (text: string) => void;
  private readonly servers = new Map<number, { server: net.Server; localPort: number }>();

  constructor(connection: Connection, log: (text: string) => void) {
    this.connection = connection;
    this.log = log;
  }

  get forwards(): Forward[] {
    return [...this.servers].map(([containerPort, { localPort }]) => ({ containerPort, localPort }));
  }

  /** Forwards to the same local port, or to a free one if it is taken. */
  async forward(containerPort: number): Promise<number> {
    const existing = this.servers.get(containerPort);
    if (existing) return existing.localPort;
    const server = net.createServer((socket) => this.relay(socket, containerPort));
    const localPort = await listen(server, containerPort).catch(() => listen(server, 0));
    const raced = this.servers.get(containerPort);
    if (raced) {
      server.close();
      return raced.localPort;
    }
    this.servers.set(containerPort, { server, localPort });
    this.log(`Forwarding 127.0.0.1:${localPort} to port ${containerPort} in the container.\n`);
    return localPort;
  }

  stop(containerPort: number) {
    this.servers.get(containerPort)?.server.close();
    this.servers.delete(containerPort);
  }

  private relay(socket: net.Socket, containerPort: number) {
    const child = this.connection.docker.spawnExec(
      this.connection.containerId,
      ["/bin/sh", "-c", RELAY, "sh", String(containerPort)],
      { user: this.connection.configuration.remoteUser }
    );
    socket.pipe(child.stdin);
    child.stdout.pipe(socket);
    child.stderr.on("data", (data: Buffer) => this.log(`Port ${containerPort}: ${data}`));
    child.stdin.on("error", () => socket.destroy());
    child.on("error", () => socket.destroy());
    socket.on("error", () => child.stdin.end());
    socket.on("close", () => child.stdin.end());
  }

  dispose() {
    for (const { server } of this.servers.values()) server.close();
    this.servers.clear();
  }
}

function listen(server: net.Server, port: number): Promise<number> {
  const { promise, resolve, reject } = Promise.withResolvers<number>();
  server.once("error", reject);
  server.listen(port, "127.0.0.1", () => {
    server.off("error", reject);
    resolve((server.address() as net.AddressInfo).port);
  });
  return promise;
}

/** Listening TCP ports of `/proc/net/tcp` and `/proc/net/tcp6` below the range the kernel hands out. */
export function parseListeningPorts(table: string, ephemeralStart = 32768): number[] {
  const ports = new Set<number>();
  for (const line of table.split("\n")) {
    const [, local, , state] = line.trim().split(/\s+/);
    if (state !== "0A") continue;
    const [address, port] = local.split(":");
    // Loopback or any address: the relay connects to the loopback.
    const reachable = /^0+$/.test(address) || address.endsWith("0100007F") || address === "00000000000000000000000001000000";
    const number = Number.parseInt(port, 16);
    if (reachable && number < ephemeralStart) ports.add(number);
  }
  return [...ports].sort((a, b) => a - b);
}

export async function listeningPorts(connection: Connection): Promise<number[]> {
  const { stdout } = await connection.script(
    "cut -f1 /proc/sys/net/ipv4/ip_local_port_range; cat /proc/net/tcp /proc/net/tcp6 2>/dev/null"
  );
  return parseListeningPorts(stdout, Number.parseInt(stdout, 10) || undefined);
}
