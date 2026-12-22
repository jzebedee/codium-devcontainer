import { StringDecoder } from "string_decoder";
import type { Connection } from "./connection.ts";
import { quote } from "./docker.ts";

export interface Match {
  path: string;
  line: number;
  /** Start and end of the match in `text`, in UTF-16 units. */
  start: number;
  end: number;
  text: string;
}

const EXCLUDE = "--hidden --no-require-git --glob '!.git' --glob '!node_modules'";

/** Relative paths of the workspace's files, without ignored ones. */
export async function listFiles(connection: Connection, ripgrep: string): Promise<string[]> {
  const { stdout } = await connection.script(
    `cd -- ${quote(connection.configuration.workspaceFolder)} && ${quote(ripgrep)} --files ${EXCLUDE} --no-messages`
  );
  return stdout.split("\n").filter(Boolean);
}

/** The first `limit` files whose path has the query's characters in order, best match first. */
export function matchFiles(files: string[], query: string, limit: number): string[] {
  const needle = query.toLowerCase().replace(/\s+/g, "").replaceAll("\\", "/");
  if (!needle) return files.slice(0, limit);
  const scored: { file: string; score: number }[] = [];
  for (const file of files) {
    const path = file.toLowerCase();
    const name = path.slice(path.lastIndexOf("/") + 1);
    let score: number;
    if (name === needle) score = 0;
    else if (name.startsWith(needle)) score = 1;
    else if (name.includes(needle)) score = 2;
    else if (path.includes(needle)) score = 3;
    else if (isSubsequence(needle, name)) score = 4;
    else if (isSubsequence(needle, path)) score = 5;
    else continue;
    scored.push({ file, score });
  }
  scored.sort((a, b) => a.score - b.score || a.file.length - b.file.length || (a.file < b.file ? -1 : 1));
  return scored.slice(0, limit).map(({ file }) => file);
}

function isSubsequence(needle: string, text: string): boolean {
  let index = 0;
  for (let at = 0; at < text.length && index < needle.length; at++) {
    if (text[at] === needle[index]) index++;
  }
  return index === needle.length;
}

/** Runs until its command ends or its stdin does: killing the local `docker` leaves the container's process running. */
const CANCELLABLE = `exec 3<&0
"$@" </dev/null & p=$!
{ cat >/dev/null; kill $p; } <&3 2>/dev/null & w=$!
wait $p; r=$?; kill $w 2>/dev/null; [ $r -ne 126 ] && [ $r -ne 127 ]`;

/**
 * Text search with smart case that ends after `limit` matches or when `signal` aborts. It has its own process, as a search
 * of a large workspace takes many seconds and file reads must not wait for it. `onMatches` gets the matches as they come.
 */
export async function findText(
  connection: Connection,
  ripgrep: string,
  query: string,
  options: { limit: number; signal?: AbortSignal; onMatches?: (matches: Match[]) => void }
): Promise<Match[]> {
  const { limit, signal, onMatches } = options;
  const flags = ["--json", "--smart-case", "--fixed-strings", "--hidden", "--no-require-git", "--glob", "!.git", "--glob", "!node_modules", "--no-messages", "--max-count", "50"];
  const child = connection.docker.spawnExec(
    connection.containerId, ["/bin/sh", "-c", CANCELLABLE, "sh", ripgrep, ...flags, "--", query, "."],
    { user: connection.configuration.remoteUser, cwd: connection.configuration.workspaceFolder }
  );
  const { promise, resolve, reject } = Promise.withResolvers<Match[]>();
  const matches: Match[] = [];
  const finish = () => {
    child.stdin.end();
    resolve(matches);
  };
  const decoder = new StringDecoder();
  let rest = "";
  let errors = "";
  child.stdout.on("data", (data: Buffer) => {
    if (signal?.aborted || matches.length >= limit) return;
    const text = rest + decoder.write(data);
    const end = text.lastIndexOf("\n") + 1;
    rest = text.slice(end);
    const found = parseMatches(text.slice(0, end)).slice(0, limit - matches.length);
    if (found.length === 0) return;
    matches.push(...found);
    onMatches?.(found);
    if (matches.length >= limit) finish();
  });
  child.stderr.on("data", (data: Buffer) => (errors += data));
  child.stdin.on("error", () => {});
  child.on("error", reject);
  child.on("close", (code) => (code === 0 ? resolve(matches) : reject(new Error(`The search failed: ${errors.trim()}`))));
  signal?.addEventListener("abort", finish, { once: true });
  return promise;
}

interface RipgrepMessage {
  data: {
    path: { text?: string };
    lines: { text?: string };
    line_number: number;
    submatches: { start: number; end: number }[];
  };
}

/** The matches among the messages of `rg --json`, whose offsets are UTF-8 bytes. Names and lines that are not UTF-8 are left out. */
export function parseMatches(output: string): Match[] {
  const matches: Match[] = [];
  for (const line of output.split("\n")) {
    if (!line.startsWith('{"type":"match"')) continue;
    const { data } = JSON.parse(line) as RipgrepMessage;
    const first = data.submatches[0];
    if (data.path.text === undefined || data.lines.text === undefined || !first) continue;
    const bytes = Buffer.from(data.lines.text);
    const start = bytes.subarray(0, first.start).toString().length;
    matches.push({
      path: data.path.text.replace(/^\.\//, ""),
      line: data.line_number - 1,
      start,
      end: start + bytes.subarray(first.start, first.end).toString().length,
      text: data.lines.text.replace(/\r?\n$/, "")
    });
  }
  return matches;
}
