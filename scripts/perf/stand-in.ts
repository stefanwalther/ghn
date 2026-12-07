/**
 * The GitHub stand-in, serving a synthetic dataset.
 *
 * Usage: bun run scripts/perf/stand-in.ts --scale large --port 21240 [--token T] [--delay-ms 300]
 *
 * The browser profile runs the production server against a synthetic
 * database. This stand-in serves the same threads and subject payloads, so
 * a sync or a preview during the profile keeps the dataset unchanged and
 * nothing reaches GitHub. `--delay-ms` slows every thread write (mark done,
 * mark read, unsubscribe) to mimic a real network round trip.
 */
import { startGitHubStandIn, type StandIn } from "../../tests/support/github-stand-in";
import {
  buildSyntheticDataset,
  isPerfScale,
  PERF_NOW,
  syntheticSubjects,
  syntheticThreads,
  type PerfScale,
} from "./seed-synthetic";

export interface SyntheticStandInOptions {
  scale: PerfScale;
  port?: number;
  token?: string;
  /** Latency added to every thread write, in milliseconds. */
  delayMs?: number;
}

export async function startSyntheticStandIn(options: SyntheticStandInOptions): Promise<StandIn> {
  const dataset = buildSyntheticDataset(options.scale, PERF_NOW);
  const standIn = await startGitHubStandIn({
    port: options.port,
    token: options.token,
    viewerLogin: "acme",
    perPage: 50,
  });
  standIn.setThreads(syntheticThreads(dataset, standIn.url));
  for (const [path, payload] of syntheticSubjects(dataset)) standIn.setSubject(path, payload);
  if (options.delayMs) standIn.setDelay("/notifications/threads/*", options.delayMs);
  return standIn;
}

export function parseStandInArgs(argv: string[]): SyntheticStandInOptions {
  const options: SyntheticStandInOptions = { scale: "large" };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]!;
    const [name, inline] = arg.includes("=") ? [arg.slice(0, arg.indexOf("=")), arg.slice(arg.indexOf("=") + 1)] : [arg, undefined];
    const value = inline ?? argv[(i += 1)];
    if (value === undefined) throw new Error(`${name} needs a value`);
    if (name === "--scale") {
      if (!isPerfScale(value)) throw new Error(`unknown scale: ${value}`);
      options.scale = value;
    } else if (name === "--port") {
      options.port = Number(value);
    } else if (name === "--token") {
      options.token = value;
    } else if (name === "--delay-ms") {
      options.delayMs = Number(value);
    } else {
      throw new Error(`unknown option: ${name}`);
    }
  }
  return options;
}

if (import.meta.main) {
  const options = parseStandInArgs(process.argv.slice(2));
  const standIn = await startSyntheticStandIn(options);
  console.log(`stand-in listening on ${standIn.url} with the ${options.scale} synthetic dataset`);
  const shutdown = async () => {
    await standIn.close();
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
