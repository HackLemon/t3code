import * as NodeSqlite from "node:sqlite";

import * as HostProcess from "@t3tools/shared/HostProcess";
import { compareSemverVersions } from "@t3tools/shared/semver";
import * as Cause from "effect/Cause";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

import * as DesktopEnvironment from "../app/DesktopEnvironment.ts";
import { makeComponentLogger } from "../app/DesktopObservability.ts";
import * as DesktopShellEnvironment from "../shell/DesktopShellEnvironment.ts";

const { logInfo, logWarning } = makeComponentLogger("fork-startup-service-sync");

const SERVICE_PLIST_NAME = "com.t3tools.t3code.service.plist";
const SERVER_ENTRY = "apps/server/dist/bin.mjs";
const RELEASE_BASE_URL = "https://github.com/pingdotgg/t3code/releases/download";
const ACTIVE_RUN_POLL_INTERVAL = Duration.seconds(5);
const ACTIVE_RUN_MAX_WAIT_ATTEMPTS = 12;

const ServiceState = Schema.Struct({
  activeVersion: Schema.optional(Schema.String),
});
const decodeServiceState = Schema.decodeUnknownOption(Schema.fromJsonString(ServiceState));

const runCommand = Effect.fn("fork.startupServiceSync.runCommand")(function* (input: {
  readonly command: string;
  readonly args: ReadonlyArray<string>;
  readonly env?: Record<string, string | undefined>;
  readonly timeout?: Duration.Duration;
}) {
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const spec = ChildProcess.make(input.command, [...input.args], {
    ...(input.env === undefined ? {} : { env: input.env, extendEnv: false }),
    stdout: "pipe",
    stderr: "pipe",
  });
  return yield* Effect.scoped(
    Effect.gen(function* () {
      const handle = yield* spawner.spawn(spec);
      const [stdout, stderr, exitCode] = yield* Effect.all(
        [
          Stream.mkString(Stream.decodeText(handle.stdout)),
          Stream.mkString(Stream.decodeText(handle.stderr)),
          handle.exitCode,
        ],
        { concurrency: "unbounded" },
      );
      return { exitCode: Number(exitCode), stdout, stderr };
    }),
  ).pipe(Effect.timeoutOption(input.timeout ?? Duration.seconds(60)));
});

const hasActiveAgentRuns = (dbPath: string): boolean => {
  try {
    const db = new NodeSqlite.DatabaseSync(dbPath, { readOnly: true });
    try {
      db.exec("PRAGMA busy_timeout = 500");
      const row = db
        .prepare(
          "SELECT COUNT(*) AS count FROM orchestration_v2_projection_runs WHERE status IN ('running', 'queued', 'pending', 'starting')",
        )
        .get() as { readonly count?: number } | undefined;
      return (row?.count ?? 0) > 0;
    } finally {
      db.close();
    }
  } catch {
    return false;
  }
};

const extractRuntimeVersionFromPlist = (plistXml: string): string | undefined => {
  const match = /\/runtime\/versions\/([^/<]+)\/t3<\/string>/.exec(plistXml);
  return match?.[1];
};

const mergePathLists = (...lists: ReadonlyArray<string | undefined>): string => {
  const seen = new Set<string>();
  const out: Array<string> = [];
  for (const list of lists) {
    if (!list) continue;
    for (const entry of list.split(":")) {
      if (entry.length > 0 && !seen.has(entry)) {
        seen.add(entry);
        out.push(entry);
      }
    }
  }
  return out.join(":");
};

const prefetchPinnedRuntime = Effect.fn("fork.startupServiceSync.prefetchPinnedRuntime")(function* (
  baseDir: string,
  version: string,
  arch: string,
) {
  const fs = yield* FileSystem.FileSystem;
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  const path = environment.path;
  const runtimeArch = arch === "arm64" ? "arm64" : arch === "x64" ? "x64" : undefined;
  if (runtimeArch === undefined) return;

  const versionsDir = path.join(baseDir, "runtime", "versions");
  const targetDir = path.join(versionsDir, version);
  const sentinelPath = path.join(targetDir, ".install-complete");
  const binaryPath = path.join(targetDir, "t3");
  const existingSentinel = yield* fs.readFileString(sentinelPath).pipe(Effect.option);
  if (
    Option.isSome(existingSentinel) &&
    existingSentinel.value.trim() === version &&
    (yield* fs.exists(binaryPath).pipe(Effect.orElseSucceed(() => false)))
  ) {
    return;
  }

  const archiveName = `t3-${version}-darwin-${runtimeArch}.tar.gz`;
  const baseUrl = `${RELEASE_BASE_URL}/v${version}`;
  const script = `
set -eu
versions_dir="$1"
target_dir="$2"
version="$3"
archive_name="$4"
base_url="$5"
mkdir -p "$versions_dir"
work_dir=$(mktemp -d "$versions_dir/.staging-XXXXXX")
trap 'rm -rf "$work_dir"' EXIT
/usr/bin/curl -fsSL --retry 3 --connect-timeout 20 --max-time 60 "$base_url/SHA256SUMS" -o "$work_dir/SHA256SUMS"
expected=$(/usr/bin/awk -v f="$archive_name" '$2 == f { print $1; exit }' "$work_dir/SHA256SUMS")
[ -n "$expected" ]
/usr/bin/curl -fSL --retry 3 --connect-timeout 20 --max-time 300 "$base_url/$archive_name" -o "$work_dir/$archive_name"
actual=$(/usr/bin/shasum -a 256 "$work_dir/$archive_name" | /usr/bin/awk '{ print $1 }')
[ "$actual" = "$expected" ]
mkdir -p "$work_dir/out"
/usr/bin/tar -xf "$work_dir/$archive_name" -C "$work_dir/out" --strip-components=1
reported=$("$work_dir/out/t3" --version)
case "$reported" in
  *"v$version") ;;
  *) exit 1 ;;
esac
printf '%s\n' "$version" > "$work_dir/out/.install-complete"
chmod 700 "$work_dir/out"
rm -rf "$target_dir"
mv "$work_dir/out" "$target_dir"
`;
  const result = yield* runCommand({
    command: "/bin/sh",
    args: ["-c", script, "prefetch", versionsDir, targetDir, version, archiveName, baseUrl],
    timeout: Duration.minutes(6),
  });
  if (Option.isNone(result) || result.value.exitCode !== 0) {
    yield* logWarning("curl runtime prefetch did not complete; service install will fall back", {
      version,
      exitCode: Option.map(result, (r) => r.exitCode),
    });
  }
});

/**
 * Checks on macOS app startup whether the installed launchd background service lags behind
 * this app's bundled CLI version, and upgrades it in place without needing a manual terminal
 * command.
 */
export const sync = Effect.gen(function* () {
  const environment = yield* DesktopEnvironment.DesktopEnvironment;
  if (!environment.isPackaged || environment.platform !== "darwin") return;

  const fs = yield* FileSystem.FileSystem;
  const path = environment.path;
  const shellEnvironment = yield* DesktopShellEnvironment.DesktopShellEnvironment;
  const hostEnv = yield* HostProcess.Environment;

  yield* shellEnvironment.awaitUserShellDiscovery.pipe(Effect.ignore);

  const servicePlistPath = path.join(
    environment.homeDirectory,
    "Library",
    "LaunchAgents",
    SERVICE_PLIST_NAME,
  );
  if (!(yield* fs.exists(servicePlistPath).pipe(Effect.orElseSucceed(() => false)))) {
    return;
  }

  const plistText = yield* fs.readFileString(servicePlistPath).pipe(Effect.option);
  if (Option.isNone(plistText)) return;

  const statePath = path.join(environment.baseDir, "runtime", "service-state.json");
  const stateText = yield* fs.readFileString(statePath).pipe(Effect.option);
  const stateVersion = Option.flatMap(stateText, decodeServiceState).pipe(
    Option.flatMap((state) => Option.fromNullishOr(state.activeVersion)),
    Option.getOrUndefined,
  );
  const plistVersion = extractRuntimeVersionFromPlist(plistText.value);
  const currentVersion = stateVersion ?? plistVersion;
  const appVersion = environment.appVersion;

  if (
    currentVersion !== undefined &&
    currentVersion === appVersion &&
    plistVersion === appVersion
  ) {
    return;
  }
  if (currentVersion !== undefined && compareSemverVersions(currentVersion, appVersion) > 0) {
    yield* logInfo("background service is newer than app; leaving untouched", {
      appVersion,
      serviceVersion: currentVersion,
    });
    return;
  }

  // Wait briefly if a scheduled or interactive agent turn is running so we never interrupt it.
  const dbPath = path.join(environment.stateDir, "statev2.sqlite");
  for (let attempt = 0; attempt < ACTIVE_RUN_MAX_WAIT_ATTEMPTS; attempt += 1) {
    if (!hasActiveAgentRuns(dbPath)) break;
    yield* Effect.sleep(ACTIVE_RUN_POLL_INTERVAL);
  }
  if (hasActiveAgentRuns(dbPath)) {
    yield* logInfo("deferring startup background service upgrade while an agent run is active", {
      appVersion,
      serviceVersion: currentVersion,
    });
    return;
  }

  yield* logInfo("upgrading T3 Code background service to match app version", {
    appVersion,
    previousVersion: currentVersion ?? "unknown",
  });

  yield* prefetchPinnedRuntime(environment.baseDir, appVersion, environment.processArch);

  const existingServicePath = yield* runCommand({
    command: "/usr/libexec/PlistBuddy",
    args: ["-c", "Print :EnvironmentVariables:PATH", servicePlistPath],
    timeout: Duration.seconds(5),
  }).pipe(
    Effect.map((result) =>
      Option.isSome(result) && result.value.exitCode === 0 ? result.value.stdout.trim() : undefined,
    ),
  );

  const mergedPath = mergePathLists(existingServicePath, hostEnv.PATH);
  const installEnv: Record<string, string | undefined> = {
    ...hostEnv,
    PATH: mergedPath,
    T3CODE_HOME: environment.baseDir,
    ELECTRON_RUN_AS_NODE: "1",
    T3_BOOT_SERVICE_UNIT: undefined,
  };
  const cliEntry = path.join(environment.serverRoot, SERVER_ENTRY);
  const installResult = yield* runCommand({
    command: process.execPath,
    args: [cliEntry, "service", "install"],
    env: installEnv,
    timeout: Duration.minutes(3),
  });

  if (Option.isSome(installResult) && installResult.value.exitCode === 0) {
    yield* logInfo("background service updated to match app version", { appVersion });
    yield* runCommand({
      command: "/usr/bin/osascript",
      args: [
        "-e",
        `display notification "后台服务与命令已自动同步到 ${appVersion}" with title "T3 Code (Fork)"`,
      ],
      timeout: Duration.seconds(5),
    }).pipe(Effect.ignore);
  } else {
    yield* logWarning("failed to update background service on startup", {
      appVersion,
      exitCode: Option.map(installResult, (r) => r.exitCode),
      stderr: Option.map(installResult, (r) => r.stderr.slice(-500)),
    });
  }
}).pipe(
  Effect.catchCause((cause) =>
    logWarning("startup background service sync failed", { cause: Cause.pretty(cause) }),
  ),
  Effect.withSpan("fork.startupServiceSync"),
);
