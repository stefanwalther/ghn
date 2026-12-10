import { afterAll, beforeAll, beforeEach, describe, expect, test } from "vitest";
import { spawnSync } from "node:child_process";
import {
  chmodSync,
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  unlinkSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * The local launcher's command-line contract.
 *
 * `scripts/ensure-web.sh` is what `make start`, `make web-open` and the
 * Raycast command run. It now starts the production server by default, with
 * `--dev` as the opt-in for hot reload, and it rebuilds the production
 * bundle whenever the checkout no longer matches what was built.
 *
 * Each check runs the real script inside a throwaway git checkout. `bun`,
 * `curl`, `open` and `lsof` are stand-ins on PATH, so nothing is installed,
 * built, served or opened, and the real browser and ports are never touched.
 * The checkout and the stand-ins are created once and reset between checks:
 * some machines scan every new executable on its first run, which would
 * otherwise cost about a second per check.
 */

const REPO = process.cwd();
const PAGE = "export default function Page() {}\n";
const PORT = "39123";
const USAGE =
  "Usage: scripts/ensure-web.sh [--prod] [--dev] [--port N] [--no-open] [--no-restart] [--help]";

interface Sandbox {
  root: string;
  app: string;
  home: string;
  stubs: string;
  log: string;
}

let box: Sandbox;

function writeExecutable(path: string, body: string) {
  writeFileSync(path, `#!/bin/bash\n${body}\n`);
  chmodSync(path, 0o755);
}

function git(args: string[]) {
  const result = spawnSync("git", args, { cwd: box.app, env: cleanEnv(), encoding: "utf8" });
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`);
}

/**
 * The test process may run inside a git hook, where GIT_* points elsewhere,
 * and the machine's git config may sign commits or run global hooks. The
 * sandbox checkout sees none of it.
 */
function cleanEnv(): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env };
  for (const key of Object.keys(env)) {
    if (key.startsWith("GIT_")) delete env[key];
  }
  env.GIT_CONFIG_GLOBAL = "/dev/null";
  env.GIT_CONFIG_NOSYSTEM = "1";
  return env;
}

function makeSandbox(): Sandbox {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "ghn-launcher-")));
  const app = join(root, "app");
  const home = join(root, "home");
  const stubs = join(root, "stubs");
  const log = join(root, "calls.log");
  for (const dir of [app, join(app, "scripts"), join(app, "app"), home, stubs]) {
    mkdirSync(dir, { recursive: true });
  }
  copyFileSync(join(REPO, "scripts/ensure-web.sh"), join(app, "scripts/ensure-web.sh"));
  copyFileSync(
    join(REPO, "scripts/resolve-dev-runtime.sh"),
    join(app, "scripts/resolve-dev-runtime.sh")
  );
  chmodSync(join(app, "scripts/ensure-web.sh"), 0o755);
  chmodSync(join(app, "scripts/resolve-dev-runtime.sh"), 0o755);

  writeFileSync(join(app, ".gitignore"), "node_modules/\n.next/\n");
  writeFileSync(join(app, "package.json"), "{}\n");
  writeFileSync(join(app, "app/page.tsx"), PAGE);
  // Dependencies are current: node_modules is newer than the manifest.
  const past = Date.now() / 1000 - 120;
  utimesSync(join(app, "package.json"), past, past);
  mkdirSync(join(app, "node_modules"));

  // The server "answers" while the up marker exists. Starting a server
  // creates it, building writes a fresh BUILD_ID, and every call is logged.
  const up = join(root, "up");
  writeExecutable(
    join(stubs, "bun"),
    [
      `echo "bun $*" >> "${log}"`,
      'case "$*" in',
      `  *"next start"*|*"next dev"*) touch "${up}" ;;`,
      '  "run build") mkdir -p .next && date +%s > .next/BUILD_ID ;;',
      "  install) mkdir -p node_modules ;;",
      "esac",
      "exit 0",
    ].join("\n")
  );
  writeExecutable(join(stubs, "curl"), `[ -f "${up}" ]`);
  writeExecutable(join(stubs, "open"), `echo "open $*" >> "${log}"`);
  writeExecutable(join(stubs, "xdg-open"), `echo "open $*" >> "${log}"`);
  writeExecutable(join(stubs, "lsof"), "exit 0");

  const sandbox = { root, app, home, stubs, log };
  box = sandbox;
  git(["init", "-q"]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "add", "."]);
  git(["-c", "user.email=t@example.com", "-c", "user.name=t", "commit", "-q", "-m", "init"]);
  return sandbox;
}

/** Back to a clean checkout with no server, no bundle and no recorded state. */
function resetSandbox() {
  git(["reset", "-q", "--hard"]);
  git(["clean", "-q", "-f", "-d"]);
  for (const path of [
    join(box.app, ".next"),
    join(box.home, "Library"),
    join(box.root, "up"),
    box.log,
  ]) {
    rmSync(path, { recursive: true, force: true });
  }
}

interface Run {
  status: number;
  stdout: string;
  stderr: string;
  calls: string[];
}

function launch(...args: string[]): Run {
  if (existsSync(box.log)) unlinkSync(box.log);
  const env = cleanEnv();
  delete env.PORT;
  delete env.WEB_PORT;
  const result = spawnSync(join(box.app, "scripts/ensure-web.sh"), ["--port", PORT, ...args], {
    cwd: box.app,
    env: { ...env, HOME: box.home, PATH: `${box.stubs}:${process.env.PATH ?? ""}` },
    encoding: "utf8",
    timeout: 20_000,
  });
  const calls = existsSync(box.log)
    ? readFileSync(box.log, "utf8").split("\n").filter(Boolean)
    : [];
  return {
    status: result.status ?? -1,
    stdout: result.stdout,
    stderr: result.stderr,
    calls,
  };
}

/** The server process went away (reboot, crash, manual kill). */
function serverDown() {
  rmSync(join(box.root, "up"), { force: true });
}

const built = (run: Run) => run.calls.includes("bun run build");
const started = (run: Run, mode: "start" | "dev") =>
  run.calls.includes(`bun --bun next ${mode} -p ${PORT}`);
const restarted = (run: Run) => /restarting/.test(run.stderr);

beforeAll(() => {
  box = makeSandbox();
});

beforeEach(() => {
  resetSandbox();
});

afterAll(() => {
  rmSync(box.root, { recursive: true, force: true });
});

describe("the launcher options", () => {
  test("--help prints the usage line with --dev and exits 0", () => {
    const run = launch("--help");
    expect(run.status).toBe(0);
    expect(run.stdout).toContain(USAGE);
    expect(run.stdout).toMatch(/--dev\s+Start the development server/);
    expect(run.calls).toEqual([]);
  });

  test("an unknown option exits 1 with the usage on stderr", () => {
    const run = launch("--bogus");
    expect(run.status).toBe(1);
    expect(run.stderr).toContain("unknown option: --bogus");
    expect(run.stderr).toContain(USAGE);
    expect(run.calls).toEqual([]);
  });
});

describe("the launch mode", () => {
  test("no mode flag builds and starts the production server", { timeout: 30_000 }, () => {
    const run = launch();
    expect(run.status).toBe(0);
    expect(built(run)).toBe(true);
    expect(started(run, "start")).toBe(true);
    expect(started(run, "dev")).toBe(false);
    expect(run.calls).toContain(`open http://localhost:${PORT}/`);
  });

  test("--prod is an alias for the default", { timeout: 30_000 }, () => {
    const run = launch("--prod", "--no-open");
    expect(run.status).toBe(0);
    expect(built(run)).toBe(true);
    expect(started(run, "start")).toBe(true);
    expect(run.calls.some((call) => call.startsWith("open "))).toBe(false);
  });

  test("--dev opts into the development server without a build", { timeout: 30_000 }, () => {
    const run = launch("--dev", "--no-open");
    expect(run.status).toBe(0);
    expect(built(run)).toBe(false);
    expect(started(run, "dev")).toBe(true);
    expect(started(run, "start")).toBe(false);
  });

  test("switching a running production server to --dev restarts it", { timeout: 30_000 }, () => {
    expect(launch("--no-open").status).toBe(0);
    const run = launch("--dev", "--no-open");
    expect(run.status).toBe(0);
    expect(restarted(run)).toBe(true);
    expect(run.stderr).toContain("prod mode but dev was requested");
    expect(started(run, "dev")).toBe(true);
  });
});

describe("production staleness", () => {
  test("a fresh production server is just opened", { timeout: 30_000 }, () => {
    expect(launch("--no-open").status).toBe(0);
    const run = launch();
    expect(run.status).toBe(0);
    expect(restarted(run)).toBe(false);
    expect(run.calls).toEqual([`open http://localhost:${PORT}/`]);
  });

  test("an unchanged checkout restarts without rebuilding", { timeout: 30_000 }, () => {
    expect(launch("--no-open").status).toBe(0);
    serverDown();
    const run = launch("--no-open");
    expect(run.status).toBe(0);
    expect(built(run)).toBe(false);
    expect(started(run, "start")).toBe(true);
  });

  test("editing a tracked file rebuilds the running server", { timeout: 30_000 }, () => {
    expect(launch("--no-open").status).toBe(0);
    writeFileSync(join(box.app, "app/page.tsx"), "export default function Page() { return 1; }\n");

    const run = launch("--no-open");
    expect(run.status).toBe(0);
    expect(restarted(run)).toBe(true);
    expect(run.stderr).toContain("working tree changed");
    expect(built(run)).toBe(true);
    expect(started(run, "start")).toBe(true);

    // The rebuild recorded the edited tree, so the next launch is fresh.
    const again = launch("--no-open");
    expect(restarted(again)).toBe(false);
    expect(again.calls).toEqual([]);
  });

  test("rebuilding in production clears stale .next cache before building", { timeout: 30_000 }, () => {
    expect(launch("--no-open").status).toBe(0);
    const stalePack = join(box.app, ".next/cache/webpack/client-production/2.pack");
    mkdirSync(join(box.app, ".next/cache/webpack/client-production"), { recursive: true });
    writeFileSync(stalePack, "stale-v0.18.1-css-cache");

    writeFileSync(join(box.app, "app/page.tsx"), "export default function Page() { return 99; }\n");
    const run = launch("--no-open");
    expect(run.status).toBe(0);
    expect(restarted(run)).toBe(true);
    expect(built(run)).toBe(true);
    expect(existsSync(stalePack)).toBe(false);
    expect(existsSync(join(box.app, ".next/BUILD_ID"))).toBe(true);
  });

  test("a second edit to an already dirty file still rebuilds", { timeout: 30_000 }, () => {
    writeFileSync(join(box.app, "app/page.tsx"), "export default function Page() { return 1; }\n");
    expect(launch("--no-open").status).toBe(0);
    writeFileSync(join(box.app, "app/page.tsx"), "export default function Page() { return 2; }\n");

    const run = launch("--no-open");
    expect(restarted(run)).toBe(true);
    expect(built(run)).toBe(true);
  });

  test("a new untracked file rebuilds", { timeout: 30_000 }, () => {
    expect(launch("--no-open").status).toBe(0);
    writeFileSync(join(box.app, "app/extra.tsx"), "export const x = 1;\n");
    const run = launch("--no-open");
    expect(restarted(run)).toBe(true);
    expect(built(run)).toBe(true);
  });

  test("a dirty edit while the server is down rebuilds on the way up", { timeout: 30_000 }, () => {
    expect(launch("--no-open").status).toBe(0);
    serverDown();
    writeFileSync(join(box.app, "app/page.tsx"), "export default function Page() { return 3; }\n");
    const run = launch("--no-open");
    expect(built(run)).toBe(true);
    expect(started(run, "start")).toBe(true);
  });

  test("a missing BUILD_ID rebuilds the running server", { timeout: 30_000 }, () => {
    expect(launch("--no-open").status).toBe(0);
    rmSync(join(box.app, ".next/BUILD_ID"));
    const run = launch("--no-open");
    expect(restarted(run)).toBe(true);
    expect(run.stderr).toContain("production bundle is missing");
    expect(built(run)).toBe(true);
  });

  test("a BUILD_ID older than package.json rebuilds", { timeout: 30_000 }, () => {
    expect(launch("--no-open").status).toBe(0);
    const old = Date.now() / 1000 - 3_600;
    utimesSync(join(box.app, ".next/BUILD_ID"), old, old);
    const run = launch("--no-open");
    expect(restarted(run)).toBe(true);
    expect(run.stderr).toContain("older than package.json");
    expect(built(run)).toBe(true);
  });

  test("--no-restart opens a stale server as-is", { timeout: 30_000 }, () => {
    expect(launch("--no-open").status).toBe(0);
    writeFileSync(join(box.app, "app/page.tsx"), "export default function Page() { return 4; }\n");
    const run = launch("--no-restart");
    expect(run.status).toBe(0);
    expect(restarted(run)).toBe(false);
    expect(run.calls).toEqual([`open http://localhost:${PORT}/`]);

    // Opening it as-is does not mark it fresh: the next run still rebuilds.
    const next = launch("--no-open");
    expect(restarted(next)).toBe(true);
    expect(built(next)).toBe(true);
  });

  test("dev mode ignores working-tree edits, hot reload covers them", { timeout: 30_000 }, () => {
    expect(launch("--dev", "--no-open").status).toBe(0);
    writeFileSync(join(box.app, "app/page.tsx"), "export default function Page() { return 5; }\n");
    const run = launch("--dev", "--no-open");
    expect(restarted(run)).toBe(false);
    expect(run.calls).toEqual([]);
  });
});
