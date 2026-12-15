import assert from "node:assert/strict";
import fs from "node:fs";
import path from "node:path";
import test from "node:test";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

import { makeTempDir, WINDOWS, writeLauncher } from "./helpers.mjs";

import {
  HARNESS_CLI_PACKAGE,
  HARNESS_LIBRARY_PINS,
  HARNESS_NPM_VERSION,
  HARNESS_SDK_JSONRPC_PACKAGE,
  pinnedSdkServerInstallSpecs,
  resolveNpmCliBin,
  resolveNpmInstallDir,
  selectHarnessNode
} from "../plugins/dsh/scripts/lib/dsh.mjs";
import { withEnv } from "./helpers.mjs";
import { LOCK_DIR_ENV, readLockSet } from "../plugins/dsh/scripts/lib/locks.mjs";

const TESTS_DIR = path.dirname(fileURLToPath(import.meta.url));
const BRIDGE = path.join(TESTS_DIR, "..", "plugins/dsh/scripts/dsh-bridge.mjs");
const NPM_PROFILE_IDENTITY = `npm:${HARNESS_NPM_VERSION}`;

function harnessProfileIdentity(checkout) {
  return `harness:${fs.realpathSync(checkout)}`;
}

// The harness (and therefore setup) needs Node >= 22.19; on older CI legs
// these end-to-end tests are skipped, the unit layers still run.
const HARNESS_NODE_OK = Boolean(selectHarnessNode());

/**
 * Fake dsh CLI. Emulates: --version, plugin --profile <p> add <spec...>
 * (records argv, creates the profile dir), --profile <p> --dump-config
 * (prints the profile's cordis.patch.yml).
 */
const FAKE_BIN_SOURCE = `#!/usr/bin/env node
import fs from "node:fs";
import path from "node:path";
const argv = process.argv.slice(2);
const dshHome = process.env.DSH_HOME;
if (argv.includes("--version")) { console.log("${HARNESS_NPM_VERSION}-npmfake"); process.exit(0); }
if (argv[0] === "plugin") {
  fs.appendFileSync(path.join(dshHome, "plugin-add.log"), JSON.stringify(argv) + "\\n");
  if (process.env.DSH_FAIL_PLUGIN_ADD) {
    process.stderr.write("simulated plugin add failure\\n");
    process.exit(1);
  }
  const profile = argv[argv.indexOf("--profile") + 1];
  const dir = path.join(dshHome, "profiles", profile);
  fs.mkdirSync(dir, { recursive: true });
  const patchFile = path.join(dir, "cordis.patch.yml");
  if (!fs.existsSync(patchFile)) {
    fs.writeFileSync(patchFile, "# Your patch layer for this dsh profile.\\n[]\\n");
  }
  process.exit(0);
}
if (argv.includes("--dump-config")) {
  const profile = argv[argv.indexOf("--profile") + 1];
  const dir = path.join(dshHome, "profiles", profile);
  if (!fs.existsSync(dir)) { process.stderr.write("unknown profile " + profile + "\\n"); process.exit(1); }
  try { process.stdout.write(fs.readFileSync(path.join(dir, "cordis.patch.yml"), "utf8")); } catch { process.stdout.write("[]\\n"); }
  process.exit(0);
}
process.exit(0);
`;

function writeFakeCheckout(dir, { installed = true, built = true, sdkServer = true } = {}) {
  const cliDir = path.join(dir, "apps", "cli");
  fs.mkdirSync(cliDir, { recursive: true });
  fs.writeFileSync(
    path.join(cliDir, "package.json"),
    JSON.stringify({ name: HARNESS_CLI_PACKAGE, version: HARNESS_NPM_VERSION, type: "module" })
  );
  if (sdkServer) {
    fs.mkdirSync(path.join(dir, "packages", "sdk", "server"), { recursive: true });
    fs.writeFileSync(
      path.join(dir, "packages", "sdk", "server", "package.json"),
      JSON.stringify({ name: HARNESS_SDK_JSONRPC_PACKAGE })
    );
  }
  if (installed) {
    fs.mkdirSync(path.join(dir, "node_modules"), { recursive: true });
  }
  if (built) {
    fs.mkdirSync(path.join(cliDir, "lib"), { recursive: true });
    fs.writeFileSync(path.join(cliDir, "lib", "bin.js"), FAKE_BIN_SOURCE, { mode: 0o755 });
  }
  return dir;
}

function seedReadyCcProfile(dshHome) {
  const dir = path.join(dshHome, "profiles", "cc");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "cordis.patch.yml"),
    `# seeded ready profile\n- name: '${HARNESS_SDK_JSONRPC_PACKAGE}'\n`
  );
}

function pluginAddCount(dshHome) {
  const file = path.join(dshHome, "plugin-add.log");
  if (!fs.existsSync(file)) {
    return 0;
  }
  return fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).length;
}

function writeFakeNpm(binDir, templatePath) {
  const npm = path.join(binDir, "npm");
  fs.writeFileSync(
    npm,
    `#!/bin/sh
prefix=""
while [ $# -gt 0 ]; do
  case "$1" in
    --version) echo "10.9.7-fake"; exit 0 ;;
    --prefix) prefix="$2"; shift 2; continue ;;
    --no-fund|--no-audit|install) shift; continue ;;
    *) shift; continue ;;
  esac
done
if [ -z "$prefix" ]; then echo "missing --prefix" >&2; exit 1; fi
mkdir -p "$prefix/node_modules/@deepseek-ai/dsh/lib"
cp "$FAKE_DSH_BIN_TEMPLATE" "$prefix/node_modules/@deepseek-ai/dsh/lib/bin.js"
chmod +x "$prefix/node_modules/@deepseek-ai/dsh/lib/bin.js"
printf '%s\\n' '{"name":"@deepseek-ai/dsh","version":"${HARNESS_NPM_VERSION}"}' > "$prefix/node_modules/@deepseek-ai/dsh/package.json"
echo "fake npm install" >&2
exit 0
`.replace("${HARNESS_NPM_VERSION}", HARNESS_NPM_VERSION),
    { mode: 0o755 }
  );
  return { npm, templatePath };
}

/** Windows installs through pnpm, so its fake also answers `add` (in the cwd, as pnpm does). */
function writeFakeWindowsPnpm(binDir) {
  const script = path.join(binDir, "fake-pnpm.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
if (process.argv.includes("--version")) { console.log("11.7.0-fake"); process.exit(0); }
if (process.argv[2] !== "add" || !fs.existsSync("package.json")) { console.error("unexpected pnpm call"); process.exit(1); }
const dir = "node_modules/@deepseek-ai/dsh";
fs.mkdirSync(dir + "/lib", { recursive: true });
fs.copyFileSync(process.env.FAKE_DSH_BIN_TEMPLATE, dir + "/lib/bin.js");
fs.writeFileSync(dir + "/package.json", JSON.stringify({ name: "@deepseek-ai/dsh", version: "${HARNESS_NPM_VERSION}", type: "module" }));
`
  );
  return writeLauncher(binDir, "pnpm", script);
}

function writeFakePnpm(binDir) {
  const pnpm = path.join(binDir, "pnpm");
  fs.writeFileSync(
    pnpm,
    `#!/bin/sh
case "$1" in
  --version) echo "11.7.0-fake" ;;
esac
exit 0
`,
    { mode: 0o755 }
  );
  return pnpm;
}

function makeSetupEnv() {
  const dataDir = makeTempDir("data-");
  const dshHome = makeTempDir("dsh-home-");
  const fakeBinDir = makeTempDir("fakebin-");
  const templatePath = path.join(fakeBinDir, "fake-dsh-bin.mjs");
  fs.writeFileSync(templatePath, FAKE_BIN_SOURCE);
  if (WINDOWS) {
    writeFakeWindowsPnpm(fakeBinDir);
  } else {
    writeFakeNpm(fakeBinDir, templatePath);
    writeFakePnpm(fakeBinDir);
  }
  const env = {
    ...process.env,
    CLAUDE_PLUGIN_DATA: dataDir,
    DSH_HOME: dshHome,
    DEEPSEEK_API_KEY: "test-key",
    DSH_BINARY: "",
    FAKE_DSH_BIN_TEMPLATE: templatePath,
    // No stored lockfiles unless a test brings its own (writeFakeLockSet).
    DSH_CC_LOCK_DIR: makeTempDir("no-lock-"),
    PATH: `${fakeBinDir}${path.delimiter}${process.env.PATH}`
  };
  return { dataDir, dshHome, fakeBinDir, templatePath, env };
}

/** A dsh the plugin did not install, for DSH_BINARY / PATH scenarios. */
function writeExternalDsh(dir = makeTempDir("external-dsh-")) {
  fs.writeFileSync(path.join(dir, "bin.mjs"), FAKE_BIN_SOURCE);
  return writeLauncher(dir, "dsh", path.join(dir, "bin.mjs"));
}

function runBridge(args, env, cwd) {
  return spawnSync(process.execPath, [BRIDGE, ...args], { encoding: "utf8", env, cwd, timeout: 60_000 });
}

test("pinnedSdkServerInstallSpecs pins the server and its published peers", () => {
  const specs = pinnedSdkServerInstallSpecs();
  assert.equal(specs[0], `${HARNESS_SDK_JSONRPC_PACKAGE}@${HARNESS_NPM_VERSION}`);
  assert.ok(specs.some((spec) => spec.startsWith("@deepseek-ai/dsh-sdk-protocol@")));
  assert.ok(specs.some((spec) => spec.startsWith("@deepseek-ai/cordis@")));
});

test("resolveNpmInstallDir lives next to the plugin config", async () => {
  const dataDir = makeTempDir();
  await withEnv({ CLAUDE_PLUGIN_DATA: dataDir }, () => {
    const prefix = resolveNpmInstallDir();
    assert.equal(prefix, path.join(dataDir, "npm"));
    assert.equal(resolveNpmCliBin(prefix), path.join(prefix, "node_modules", "@deepseek-ai", "dsh", "lib", "bin.js"));
  });
});

test("setup with no args installs the pinned npm CLI and registry SDK specs", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, dshHome, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-npm-");

  const result = runBridge(["setup", "--json", "--cwd", workspace], env, workspace);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ready, true);
  assert.equal(report.multiTurnReady, true);
  assert.equal(report.dsh.source, "npm-pin");
  assert.ok(report.npm.ok, JSON.stringify(report.npm));
  assert.ok(report.actionsTaken.some((line) => line.includes(`Installed ${HARNESS_CLI_PACKAGE}@${HARNESS_NPM_VERSION}`)));

  const config = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(config.dshInstall, "npm");
  assert.equal(config.npmVersion, HARNESS_NPM_VERSION);
  assert.equal(config.sdkProfileVersion, NPM_PROFILE_IDENTITY);
  assert.equal(config.npmPrefix, path.join(dataDir, "npm"));
  assert.equal(config.harnessCheckout, undefined);
  assert.ok(fs.existsSync(config.dshBinary));
  assert.match(fs.readFileSync(config.dshBinary, "utf8"), /@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js/);

  const addLog = fs.readFileSync(path.join(dshHome, "plugin-add.log"), "utf8").trim().split("\n");
  assert.equal(addLog.length, 1);
  const addArgv = JSON.parse(addLog[0]);
  assert.deepEqual(addArgv, ["plugin", "--profile", "cc", "add", ...pinnedSdkServerInstallSpecs()]);

  const patch = fs.readFileSync(path.join(dshHome, "profiles", "cc", "cordis.patch.yml"), "utf8");
  assert.match(patch, /managed by dsh-plugin-cc/);
  assert.match(patch, /# Your patch layer/, "dsh's header comments survive the append");
  assert.doesNotMatch(patch, /^\[\][ \t]*$/m, "the seeded empty array must be removed");

  const rerun = runBridge(["setup", "--json", "--cwd", workspace], env, workspace);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.equal(fs.readFileSync(path.join(dshHome, "plugin-add.log"), "utf8").trim().split("\n").length, 1);
  const patchAfter = fs.readFileSync(path.join(dshHome, "profiles", "cc", "cordis.patch.yml"), "utf8");
  assert.equal(patchAfter.match(/managed by dsh-plugin-cc/g).length, 1);
});

test("setup --harness on a built checkout links dsh and installs the SDK server by absolute path", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, dshHome, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-setup-");
  const checkout = writeFakeCheckout(makeTempDir("checkout-"));

  const result = runBridge(["setup", "--harness", checkout, "--json", "--cwd", workspace], env, workspace);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ready, true);
  assert.equal(report.multiTurnReady, true);
  assert.equal(report.dsh.source, "harness");
  assert.ok(report.actionsTaken.some((line) => line.includes("Linked dsh to the source checkout")));
  assert.ok(report.harness.ok, JSON.stringify(report.harness));

  const config = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(config.dshInstall, "harness");
  assert.equal(config.harnessCheckout, checkout);
  assert.equal(config.sdkProfileVersion, harnessProfileIdentity(checkout));
  assert.ok(fs.existsSync(config.dshBinary));
  assert.match(fs.readFileSync(config.dshBinary, "utf8"), /apps[\\/]cli[\\/]lib[\\/]bin\.js/);

  const addLog = fs.readFileSync(path.join(dshHome, "plugin-add.log"), "utf8").trim().split("\n");
  assert.equal(addLog.length, 1);
  const addArgv = JSON.parse(addLog[0]);
  assert.deepEqual(addArgv, ["plugin", "--profile", "cc", "add", path.join(checkout, "packages", "sdk", "server")]);

  const patch = fs.readFileSync(path.join(dshHome, "profiles", "cc", "cordis.patch.yml"), "utf8");
  assert.match(patch, /managed by dsh-plugin-cc/);
  assert.doesNotMatch(patch, /^\[\][ \t]*$/m);

  const rerun = runBridge(["setup", "--harness", checkout, "--json", "--cwd", workspace], env, workspace);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.equal(pluginAddCount(dshHome), 1);

  const migrated = runBridge(["setup", "--json", "--cwd", workspace], env, workspace);
  assert.equal(migrated.status, 0, migrated.stderr);
  const migratedReport = JSON.parse(migrated.stdout);
  assert.equal(migratedReport.dsh.source, "npm-pin");
  const migratedConfig = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(migratedConfig.dshInstall, "npm");
  assert.equal(migratedConfig.harnessCheckout, undefined);
  assert.equal(migratedConfig.sdkProfileVersion, NPM_PROFILE_IDENTITY);
  assert.equal(pluginAddCount(dshHome), 2);
});

test("setup switches the cc profile when moving from npm to --harness", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, dshHome, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-npm-to-harness-");
  const checkout = writeFakeCheckout(makeTempDir("checkout-from-npm-"));

  const npmSetup = runBridge(["setup", "--cwd", workspace], env, workspace);
  assert.equal(npmSetup.status, 0, npmSetup.stderr);
  assert.equal(pluginAddCount(dshHome), 1);
  const afterNpm = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(afterNpm.sdkProfileVersion, NPM_PROFILE_IDENTITY);

  const harnessSetup = runBridge(["setup", "--harness", checkout, "--json", "--cwd", workspace], env, workspace);
  assert.equal(harnessSetup.status, 0, harnessSetup.stderr);
  const report = JSON.parse(harnessSetup.stdout);
  assert.ok(report.actionsTaken.some((line) => line.includes("Linked dsh to the source checkout")));
  assert.ok(report.actionsTaken.some((line) => line.includes(HARNESS_SDK_JSONRPC_PACKAGE) || line.includes("packages/sdk/server")));
  assert.equal(pluginAddCount(dshHome), 2, "npm → --harness must re-add the checkout SDK server, not keep npm registry specs");

  const addLog = fs.readFileSync(path.join(dshHome, "plugin-add.log"), "utf8").trim().split("\n");
  assert.deepEqual(JSON.parse(addLog[0]), ["plugin", "--profile", "cc", "add", ...pinnedSdkServerInstallSpecs()]);
  assert.deepEqual(JSON.parse(addLog[1]), ["plugin", "--profile", "cc", "add", path.join(checkout, "packages", "sdk", "server")]);

  const config = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(config.dshInstall, "harness");
  assert.equal(config.sdkProfileVersion, harnessProfileIdentity(checkout));

  const rerun = runBridge(["setup", "--harness", checkout, "--json", "--cwd", workspace], env, workspace);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.equal(pluginAddCount(dshHome), 2, "same-checkout --harness must stay idempotent after the switch");
});

test("setup switches the cc profile when moving from checkout A to checkout B", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, dshHome, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-checkout-switch-");
  const checkoutA = writeFakeCheckout(makeTempDir("checkout-a-"));
  const checkoutB = writeFakeCheckout(makeTempDir("checkout-b-"));

  const first = runBridge(["setup", "--harness", checkoutA, "--cwd", workspace], env, workspace);
  assert.equal(first.status, 0, first.stderr);
  assert.equal(pluginAddCount(dshHome), 1);
  const afterA = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(afterA.sdkProfileVersion, harnessProfileIdentity(checkoutA));

  const second = runBridge(["setup", "--harness", checkoutB, "--json", "--cwd", workspace], env, workspace);
  assert.equal(second.status, 0, second.stderr);
  assert.equal(pluginAddCount(dshHome), 2, "checkout A → B must re-add B's SDK server");
  const addLog = fs.readFileSync(path.join(dshHome, "plugin-add.log"), "utf8").trim().split("\n");
  assert.deepEqual(JSON.parse(addLog[1]), ["plugin", "--profile", "cc", "add", path.join(checkoutB, "packages", "sdk", "server")]);

  const config = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(config.harnessCheckout, checkoutB);
  assert.equal(config.sdkProfileVersion, harnessProfileIdentity(checkoutB));
});

test("setup retries --harness profile plugin add after a failed checkout link", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, dshHome, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-harness-retry-");
  const checkout = writeFakeCheckout(makeTempDir("checkout-retry-"));

  const failed = runBridge(["setup", "--harness", checkout, "--cwd", workspace], { ...env, DSH_FAIL_PLUGIN_ADD: "1" }, workspace);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /simulated plugin add failure/);
  const afterFail = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(afterFail.dshInstall, "harness");
  assert.equal(afterFail.sdkProfileVersion, undefined, "identity must be written only after a successful plugin add");
  assert.equal(pluginAddCount(dshHome), 1);

  const retry = runBridge(["setup", "--harness", checkout, "--json", "--cwd", workspace], env, workspace);
  assert.equal(retry.status, 0, retry.stderr);
  assert.equal(pluginAddCount(dshHome), 2);
  const afterRetry = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(afterRetry.sdkProfileVersion, harnessProfileIdentity(checkout));
});

test("setup --harness rejects non-checkouts and unbuilt trees without compiling them", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { env } = makeSetupEnv();
  const workspace = makeTempDir("ws-setup-");

  const notCheckout = runBridge(["setup", "--harness", makeTempDir("empty-"), "--cwd", workspace], env, workspace);
  assert.equal(notCheckout.status, 1);
  assert.match(notCheckout.stderr, /not a DeepSeek Harness checkout/);

  const bare = writeFakeCheckout(makeTempDir("checkout-bare-"), { installed: false, built: false });
  const unbuilt = runBridge(["setup", "--harness", bare, "--cwd", workspace], env, workspace);
  assert.equal(unbuilt.status, 1);
  assert.match(unbuilt.stderr, /pnpm install && pnpm run build:lib/);

  const noSdk = writeFakeCheckout(makeTempDir("checkout-no-sdk-"), { sdkServer: false });
  const missingSdk = runBridge(["setup", "--harness", noSdk, "--cwd", workspace], env, workspace);
  assert.equal(missingSdk.status, 1);
  assert.match(missingSdk.stderr, /No SDK server package/);
  assert.equal(pluginAddCount(env.DSH_HOME), 0, "--harness must not silently add registry SDK specs");
});

test("plain setup with an external dsh adds the SDK server from npm specs", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, dshHome, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-external-");

  const extEnv = { ...env, DSH_BINARY: writeExternalDsh() };
  const result = runBridge(["setup", "--json", "--cwd", workspace], extEnv, workspace);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.multiTurnReady, true);
  assert.equal(report.dsh.source, "env");
  assert.ok(!report.actionsTaken.some((line) => line.includes("Installed @deepseek-ai/dsh@")));
  assert.ok(!fs.existsSync(path.join(dataDir, "npm")), "external dsh must not trigger an npm prefix install");
  const config = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(config.sdkProfileVersion, NPM_PROFILE_IDENTITY);
  assert.notEqual(config.dshInstall, "npm");
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dshHome, "plugin-add.log"), "utf8").trim()), [
    "plugin",
    "--profile",
    "cc",
    "add",
    ...pinnedSdkServerInstallSpecs()
  ]);
});

test("check reports the configured npm pin and flags a vanished binary", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-check-");

  const setup = runBridge(["setup", "--cwd", workspace], env, workspace);
  assert.equal(setup.status, 0, setup.stderr);

  const check = runBridge(["check", "--json", "--cwd", workspace], env, workspace);
  assert.equal(check.status, 0, check.stderr);
  const report = JSON.parse(check.stdout);
  assert.equal(report.dsh.source, "npm-pin");
  assert.equal(report.npm.ok, true);

  const config = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  fs.rmSync(config.dshBinary);
  const degraded = runBridge(["check", "--json", "--cwd", workspace], env, workspace);
  const degradedReport = JSON.parse(degraded.stdout);
  assert.ok(degradedReport.nextSteps.some((step) => step.includes("no longer exists")));
});

test("check reports a stale npm pin and profile identity as not ready", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-check-stale-");

  const setup = runBridge(["setup", "--cwd", workspace], env, workspace);
  assert.equal(setup.status, 0, setup.stderr);

  const configPath = path.join(dataDir, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  config.npmVersion = "0.1.0-rc.5";
  config.sdkProfileVersion = "0.1.0-rc.5";
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

  const check = runBridge(["check", "--json", "--cwd", workspace], env, workspace);
  assert.equal(check.status, 0, check.stderr);
  const report = JSON.parse(check.stdout);
  assert.equal(report.npm.ok, false);
  assert.equal(report.npm.version, "0.1.0-rc.5");
  assert.equal(report.profile.ready, false);
  assert.equal(report.multiTurnReady, false);
  // The stale pin is the CLI one-shot runs will use, so the headline cannot
  // stay "ready" while the npm row is not.
  assert.equal(report.dsh.source, "npm-pin");
  assert.equal(report.ready, false);
  assert.ok(report.nextSteps.some((step) => step.includes("0.1.0-rc.5") && step.includes(HARNESS_NPM_VERSION)));
  assert.ok(report.nextSteps.some((step) => step.includes("cc profile plugins")));
});

test("a stale npm row does not unready a dsh the user supplied instead", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-check-stale-env-");

  const setup = runBridge(["setup", "--cwd", workspace], env, workspace);
  assert.equal(setup.status, 0, setup.stderr);

  const configPath = path.join(dataDir, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  config.npmVersion = "0.1.0-rc.5";
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

  // DSH_BINARY is what runs now; the old npm prefix says nothing about it.
  const extEnv = { ...env, DSH_BINARY: writeExternalDsh() };
  const report = JSON.parse(runBridge(["check", "--json", "--cwd", workspace], extEnv, workspace).stdout);
  assert.equal(report.dsh.source, "env");
  assert.equal(report.npm.ok, false);
  assert.equal(report.ready, true);
});

test("setup reinstalls the npm pin when the persisted version is stale", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, dshHome, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-stale-");

  const setup = runBridge(["setup", "--cwd", workspace], env, workspace);
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(fs.readFileSync(path.join(dshHome, "plugin-add.log"), "utf8").trim().split("\n").length, 1);

  const configPath = path.join(dataDir, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  config.npmVersion = "0.0.1-rc.5";
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

  const rerun = runBridge(["setup", "--json", "--cwd", workspace], env, workspace);
  assert.equal(rerun.status, 0, rerun.stderr);
  const report = JSON.parse(rerun.stdout);
  assert.ok(report.actionsTaken.some((line) => line.includes(`Installed ${HARNESS_CLI_PACKAGE}@${HARNESS_NPM_VERSION}`)));
  assert.ok(report.actionsTaken.some((line) => line.startsWith(`Refreshed ${HARNESS_SDK_JSONRPC_PACKAGE}`)));
  const next = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(next.npmVersion, HARNESS_NPM_VERSION);
  assert.equal(next.dshInstall, "npm");
  assert.equal(next.sdkProfileVersion, NPM_PROFILE_IDENTITY);

  const addLog = fs.readFileSync(path.join(dshHome, "plugin-add.log"), "utf8").trim().split("\n");
  assert.equal(addLog.length, 2, "pin refresh must re-add SDK server + peers, not skip because dump-config already names the package");
  assert.deepEqual(JSON.parse(addLog[1]), ["plugin", "--profile", "cc", "add", ...pinnedSdkServerInstallSpecs()]);
});

test("plain setup migrates a pre-npm source config to the npm pin", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, dshHome, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-legacy-");
  const checkout = writeFakeCheckout(makeTempDir("legacy-checkout-"));
  fs.mkdirSync(path.join(dataDir, "bin"), { recursive: true });
  const wrapper = writeLauncher(path.join(dataDir, "bin"), "dsh", path.join(checkout, "apps", "cli", "lib", "bin.js"));
  fs.writeFileSync(
    path.join(dataDir, "config.json"),
    `${JSON.stringify({ dshBinary: wrapper, harnessCheckout: checkout }, null, 2)}\n`
  );
  seedReadyCcProfile(dshHome);

  const result = runBridge(["setup", "--json", "--cwd", workspace], env, workspace);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.dsh.source, "npm-pin");
  assert.ok(report.npm.ok, JSON.stringify(report.npm));
  assert.ok(report.actionsTaken.length > 0);
  assert.ok(report.actionsTaken.some((line) => line.includes(`Installed ${HARNESS_CLI_PACKAGE}@${HARNESS_NPM_VERSION}`)));

  const config = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(config.dshInstall, "npm");
  assert.equal(config.harnessCheckout, undefined);
  assert.equal(config.sdkProfileVersion, NPM_PROFILE_IDENTITY);
  assert.match(fs.readFileSync(config.dshBinary, "utf8"), /@deepseek-ai[\\/]dsh[\\/]lib[\\/]bin\.js/);
  assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dshHome, "plugin-add.log"), "utf8").trim()), [
    "plugin",
    "--profile",
    "cc",
    "add",
    ...pinnedSdkServerInstallSpecs()
  ]);
});

test("setup retries profile plugin add after a failed pin refresh", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, dshHome, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-retry-");

  const setup = runBridge(["setup", "--cwd", workspace], env, workspace);
  assert.equal(setup.status, 0, setup.stderr);
  assert.equal(pluginAddCount(dshHome), 1);

  const configPath = path.join(dataDir, "config.json");
  const config = JSON.parse(fs.readFileSync(configPath, "utf8"));
  config.npmVersion = "0.0.1-rc.5";
  fs.writeFileSync(configPath, `${JSON.stringify(config, null, 2)}\n`);

  const failed = runBridge(["setup", "--cwd", workspace], { ...env, DSH_FAIL_PLUGIN_ADD: "1" }, workspace);
  assert.equal(failed.status, 1);
  assert.match(failed.stderr, /simulated plugin add failure/);
  const afterFail = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(afterFail.npmVersion, HARNESS_NPM_VERSION);
  assert.equal(afterFail.sdkProfileVersion, undefined);
  assert.equal(pluginAddCount(dshHome), 2);

  const retry = runBridge(["setup", "--json", "--cwd", workspace], env, workspace);
  assert.equal(retry.status, 0, retry.stderr);
  const report = JSON.parse(retry.stdout);
  assert.ok(report.actionsTaken.some((line) => line.includes(HARNESS_SDK_JSONRPC_PACKAGE)));
  assert.equal(pluginAddCount(dshHome), 3);
  const afterRetry = JSON.parse(fs.readFileSync(configPath, "utf8"));
  assert.equal(afterRetry.sdkProfileVersion, NPM_PROFILE_IDENTITY);
});

test("external dsh with a ready profile still refreshes pinned SDK specs", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, dshHome, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-ext-stale-profile-");
  seedReadyCcProfile(dshHome);

  const result = runBridge(["setup", "--json", "--cwd", workspace], { ...env, DSH_BINARY: writeExternalDsh() }, workspace);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.ok(report.actionsTaken.some((line) => line.startsWith(`Refreshed ${HARNESS_SDK_JSONRPC_PACKAGE}`)));
  assert.ok(!fs.existsSync(path.join(dataDir, "npm")));
  assert.equal(pluginAddCount(dshHome), 1);
  const config = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(config.sdkProfileVersion, NPM_PROFILE_IDENTITY);
  assert.notEqual(config.dshInstall, "npm");
});

test("DSH_BINARY over a persisted checkout reports the profile it just wrote as ready", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-env-over-harness-");
  const checkout = writeFakeCheckout(makeTempDir("harness-env-"));

  const linked = runBridge(["setup", "--json", "--harness", checkout, "--cwd", workspace], env, workspace);
  assert.equal(linked.status, 0, linked.stderr);
  assert.equal(JSON.parse(linked.stdout).multiTurnReady, true);

  // DSH_BINARY sends setup down the registry-spec path, so the leftover
  // harnessCheckout must not make check demand a `harness:` identity that no
  // rerun can produce.
  const extEnv = { ...env, DSH_BINARY: writeExternalDsh() };
  const result = runBridge(["setup", "--json", "--cwd", workspace], extEnv, workspace);
  assert.equal(result.status, 0, `${result.stdout}\n${result.stderr}`);
  const report = JSON.parse(result.stdout);
  assert.equal(report.profile.ready, true);
  assert.equal(report.multiTurnReady, true);

  const check = JSON.parse(runBridge(["check", "--json", "--cwd", workspace], extEnv, workspace).stdout);
  assert.equal(check.profile.ready, true);
  assert.equal(check.multiTurnReady, true);
  assert.ok(!check.nextSteps.some((step) => step.includes("cc profile plugins")));
  const config = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(config.sdkProfileVersion, NPM_PROFILE_IDENTITY);
});

test("setup reinstalls the npm pin when the prefix lost its CLI, even with dsh on PATH", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, fakeBinDir, templatePath, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-npm-repair-");

  const first = runBridge(["setup", "--cwd", workspace], env, workspace);
  assert.equal(first.status, 0, first.stderr);

  // The prefix and wrapper are cleaned while an unrelated dsh answers on
  // PATH: availability alone must not convince setup the pin is installed.
  fs.rmSync(path.join(dataDir, "npm"), { recursive: true, force: true });
  fs.rmSync(path.join(dataDir, "bin"), { recursive: true, force: true });
  writeLauncher(fakeBinDir, "dsh", templatePath);

  const stale = JSON.parse(runBridge(["check", "--json", "--cwd", workspace], env, workspace).stdout);
  assert.equal(stale.npm.ok, false);

  const repair = runBridge(["setup", "--json", "--cwd", workspace], env, workspace);
  assert.equal(repair.status, 0, repair.stderr);
  const report = JSON.parse(repair.stdout);
  assert.ok(report.actionsTaken.some((line) => line.includes(`Installed ${HARNESS_CLI_PACKAGE}@${HARNESS_NPM_VERSION}`)));
  assert.ok(fs.existsSync(resolveNpmCliBin(path.join(dataDir, "npm"))));
  assert.equal(report.npm.ok, true);
  assert.equal(report.dsh.source, "npm-pin");
  assert.equal(report.multiTurnReady, true);
  assert.deepEqual(report.nextSteps, []);
});

test("check reports an unsupported DSH_CC_MODE as not ready with a corrective step", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { env } = makeSetupEnv();
  const workspace = makeTempDir("ws-check-bad-mode-");

  const setup = runBridge(["setup", "--cwd", workspace], env, workspace);
  assert.equal(setup.status, 0, setup.stderr);

  // Every command resolves the mode before launching, so an unsupported
  // env value makes both paths unusable — the summary must say so.
  const broken = runBridge(["check", "--json", "--cwd", workspace], { ...env, DSH_CC_MODE: "code" }, workspace);
  assert.equal(broken.status, 0, broken.stderr);
  const report = JSON.parse(broken.stdout);
  assert.equal(report.mode.ok, false);
  assert.equal(report.ready, false);
  assert.equal(report.multiTurnReady, false);
  assert.ok(report.nextSteps.some((step) => step.includes("DSH_CC_MODE") && step.includes("anchored-standard")));

  const valid = runBridge(["check", "--json", "--cwd", workspace], { ...env, DSH_CC_MODE: "standard" }, workspace);
  const validReport = JSON.parse(valid.stdout);
  assert.equal(validReport.mode.ok, true);
  assert.equal(validReport.mode.value, "standard");
  assert.equal(validReport.mode.source, "DSH_CC_MODE");
  assert.equal(validReport.ready, true);
  assert.ok(!validReport.nextSteps.some((step) => step.includes("DSH_CC_MODE")));
});

test("setup --mode persists the machine default agent mode", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, env } = makeSetupEnv();
  env.DSH_CC_MODE = "";
  const workspace = makeTempDir("ws-default-mode-");
  const readConfig = () => JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));

  const result = runBridge(["setup", "--json", "--mode", "standard", "--cwd", workspace], env, workspace);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.ok(report.actionsTaken.some((line) => line.includes("default agent mode for this machine to standard")));
  assert.equal(report.mode.value, "standard");
  assert.equal(report.mode.source, "plugin config");
  assert.equal(readConfig().defaultMode, "standard");

  // A plain rerun keeps the persisted default; --mode minimal switches back.
  const rerun = runBridge(["setup", "--json", "--cwd", workspace], env, workspace);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.equal(readConfig().defaultMode, "standard");
  assert.equal(JSON.parse(rerun.stdout).mode.value, "standard");

  const back = runBridge(["setup", "--json", "--mode", "minimal", "--cwd", workspace], env, workspace);
  assert.equal(back.status, 0, back.stderr);
  assert.equal(readConfig().defaultMode, "minimal");

  const anchored = runBridge(["setup", "--json", "--mode", "anchored-standard", "--cwd", workspace], env, workspace);
  assert.equal(anchored.status, 0, anchored.stderr);
  assert.equal(readConfig().defaultMode, "anchored-standard");
  assert.equal(JSON.parse(anchored.stdout).mode.value, "anchored-standard");

  const invalid = runBridge(["setup", "--mode", "code", "--cwd", workspace], env, workspace);
  assert.notEqual(invalid.status, 0);
  assert.match(invalid.stderr, /Unsupported mode "code"/);
});

test("setup rewrites a deleted wrapper without reinstalling the intact pin", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, dshHome, fakeBinDir, templatePath, env } = makeSetupEnv();
  const workspace = makeTempDir("ws-wrapper-repair-");

  const first = runBridge(["setup", "--cwd", workspace], env, workspace);
  assert.equal(first.status, 0, first.stderr);
  const addsAfterFirst = pluginAddCount(dshHome);

  // Only the wrapper is cleaned; the pinned package survives and an
  // unrelated dsh answers on PATH, so nothing else looks broken.
  fs.rmSync(path.join(dataDir, "bin"), { recursive: true, force: true });
  writeLauncher(fakeBinDir, "dsh", templatePath);

  const stale = JSON.parse(runBridge(["check", "--json", "--cwd", workspace], env, workspace).stdout);
  assert.equal(stale.npm.ok, false);
  assert.ok(stale.nextSteps.some((step) => step.includes("no longer exists")));

  const repair = runBridge(["setup", "--json", "--cwd", workspace], env, workspace);
  assert.equal(repair.status, 0, repair.stderr);
  const report = JSON.parse(repair.stdout);
  assert.ok(report.actionsTaken.some((line) => line.startsWith("Rewrote the managed dsh wrapper")));
  assert.ok(!report.actionsTaken.some((line) => line.includes(`Installed ${HARNESS_CLI_PACKAGE}@`)));
  assert.equal(pluginAddCount(dshHome), addsAfterFirst, "an intact profile must not be re-added");
  assert.equal(report.npm.ok, true);
  assert.equal(report.dsh.source, "npm-pin");
  assert.equal(report.ready, true);
  assert.deepEqual(report.nextSteps, []);
});

// ─── stored lockfiles (Windows install) ──────────────────────────────────────

/** A lock set whose content (and so id) depends on `tag`. */
function writeFakeLockSet(dir, tag = "a") {
  for (const kind of ["cli", "cc"]) {
    const kindDir = path.join(dir, kind);
    fs.mkdirSync(kindDir, { recursive: true });
    fs.writeFileSync(path.join(kindDir, "package.json"), `${JSON.stringify({ name: `fake-${kind}`, private: true })}\n`);
    fs.writeFileSync(path.join(kindDir, "pnpm-workspace.yaml"), "packages:\n  - .\n");
    fs.writeFileSync(path.join(kindDir, "pnpm-lock.yaml"), `lockfileVersion: '9.0'\n# ${kind} ${tag}\n`);
  }
  fs.writeFileSync(path.join(dir, "lock.json"), `${JSON.stringify({ dsh: HARNESS_NPM_VERSION, pnpm: "12.29.0" })}\n`);
  return readLockSet({ [LOCK_DIR_ENV]: dir }).id;
}

/**
 * pnpm for the locked path: `install --frozen-lockfile` (fails with
 * FAKE_PNPM_FAIL) and `add` (the unlocked Windows path), each building a
 * runnable dsh in the cwd. Calls are logged to pnpm.log next to it.
 */
function writeFakeLockedPnpm(binDir) {
  const script = path.join(binDir, "fake-locked-pnpm.mjs");
  fs.writeFileSync(
    script,
    `import fs from "node:fs";
import path from "node:path";
const args = process.argv.slice(2);
if (args.includes("--version")) { console.log("12.0.0-fake"); process.exit(0); }
fs.appendFileSync(path.join(${JSON.stringify(binDir)}, "pnpm.log"), JSON.stringify(args) + "\\n");
if (!fs.existsSync("package.json")) { console.error("no package.json in " + process.cwd()); process.exit(1); }
const frozen = args[0] === "install" && args.includes("--frozen-lockfile");
if (frozen && process.env.FAKE_PNPM_FAIL) { console.error("ERR_PNPM_FAKE"); process.exit(1); }
if (!frozen && args[0] !== "add") { console.error("unexpected pnpm call"); process.exit(1); }
const dir = "node_modules/@deepseek-ai/dsh";
fs.mkdirSync(dir + "/lib", { recursive: true });
fs.copyFileSync(process.env.FAKE_DSH_BIN_TEMPLATE, dir + "/lib/bin.js");
fs.writeFileSync(dir + "/package.json", JSON.stringify({ name: "@deepseek-ai/dsh", version: "${HARNESS_NPM_VERSION}", type: "module" }));
`
  );
  writeLauncher(binDir, "pnpm", script);
}

function pnpmCalls(fakeBinDir) {
  const file = path.join(fakeBinDir, "pnpm.log");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

function pluginCalls(dshHome) {
  const file = path.join(dshHome, "plugin-add.log");
  return fs.existsSync(file) ? fs.readFileSync(file, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line)) : [];
}

function makeLockedSetupEnv(tag = "a") {
  const setup = makeSetupEnv();
  const lockDir = makeTempDir("lock-");
  const lockId = writeFakeLockSet(lockDir, tag);
  writeFakeLockedPnpm(setup.fakeBinDir);
  setup.env.DSH_CC_LOCK_DIR = lockDir;
  return { ...setup, lockDir, lockId };
}

const FROZEN_PROFILE_INSTALL = ["plugin", "--profile", "cc", "install", "--frozen-lockfile"];

test("the shipped lock set matches the pins in lib/dsh.mjs", () => {
  const root = path.join(TESTS_DIR, "..", "plugins", "dsh", "scripts", "lock");
  const lockSet = readLockSet({ [LOCK_DIR_ENV]: root });
  assert.ok(lockSet, "plugins/dsh/scripts/lock is incomplete; run scripts/refresh-locks.mjs");
  assert.equal(lockSet.meta.dsh, HARNESS_NPM_VERSION, "lock.json is for another dsh pin; run scripts/refresh-locks.mjs");
  const read = (kind, name) => fs.readFileSync(path.join(root, kind, name), "utf8");
  assert.deepEqual(JSON.parse(read("cli", "package.json")).dependencies, { [HARNESS_CLI_PACKAGE]: HARNESS_NPM_VERSION });
  const ccDeps = JSON.parse(read("cc", "package.json")).dependencies;
  for (const spec of pinnedSdkServerInstallSpecs()) {
    const at = spec.lastIndexOf("@");
    const name = spec.slice(0, at);
    const want = name in HARNESS_LIBRARY_PINS ? HARNESS_LIBRARY_PINS[name] : spec.slice(at + 1);
    assert.equal(ccDeps[name], want, `cc lock: ${name}`);
  }
  for (const kind of ["cli", "cc"]) {
    for (const [name, version] of Object.entries(HARNESS_LIBRARY_PINS)) {
      assert.ok(read(kind, "pnpm-workspace.yaml").includes(`'${name}': ${version}`), `${kind} override ${name}@${version}`);
      assert.ok(read(kind, "pnpm-lock.yaml").includes(`'${name}': ${version}`), `${kind} lockfile override ${name}@${version}`);
    }
  }
});

test("locked setup installs the CLI and the cc profile from the stored lockfiles", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, dshHome, fakeBinDir, lockDir, lockId, env } = makeLockedSetupEnv();
  const workspace = makeTempDir("ws-locked-");

  const result = runBridge(["setup", "--json", "--cwd", workspace], env, workspace);
  assert.equal(result.status, 0, result.stderr);
  const report = JSON.parse(result.stdout);
  assert.equal(report.ready, true, JSON.stringify(report.nextSteps));
  assert.equal(report.multiTurnReady, true, report.profile.detail);
  assert.match(report.npm.detail, new RegExp(`lockfile ${lockId}`));

  const prefix = path.join(dataDir, `npm-${lockId}`);
  assert.deepEqual(pnpmCalls(fakeBinDir), [["install", "--frozen-lockfile"]]);
  assert.equal(fs.readFileSync(path.join(prefix, "pnpm-lock.yaml"), "utf8"), fs.readFileSync(path.join(lockDir, "cli", "pnpm-lock.yaml"), "utf8"));
  const config = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(config.npmPrefix, prefix);
  assert.equal(config.npmLockId, lockId);
  assert.equal(config.sdkProfileVersion, `${NPM_PROFILE_IDENTITY}+lock:${lockId}`);

  const calls = pluginCalls(dshHome);
  assert.deepEqual(calls.at(-1), FROZEN_PROFILE_INSTALL);
  assert.ok(!calls.some((argv) => argv[3] === "add"), "the locked profile is never resolved with add");
  for (const name of ["package.json", "pnpm-workspace.yaml", "pnpm-lock.yaml"]) {
    assert.equal(
      fs.readFileSync(path.join(dshHome, "profiles", "cc", name), "utf8"),
      fs.readFileSync(path.join(lockDir, "cc", name), "utf8"),
      `cc ${name}`
    );
  }
  assert.match(fs.readFileSync(path.join(dshHome, "profiles", "cc", "cordis.patch.yml"), "utf8"), /managed by dsh-plugin-cc/);

  const rerun = runBridge(["setup", "--json", "--cwd", workspace], env, workspace);
  assert.equal(rerun.status, 0, rerun.stderr);
  assert.equal(pnpmCalls(fakeBinDir).length, 1, "a current install is not reinstalled");
  assert.equal(pluginCalls(dshHome).length, calls.length, "a current profile is not reinstalled");
});

test("a new lock set reinstalls once into its own folder and removes the old one", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, dshHome, lockDir, lockId, env } = makeLockedSetupEnv("a");
  const workspace = makeTempDir("ws-lock-bump-");
  assert.equal(runBridge(["setup", "--cwd", workspace], env, workspace).status, 0);

  const nextId = writeFakeLockSet(lockDir, "b");
  assert.notEqual(nextId, lockId);
  const stale = JSON.parse(runBridge(["check", "--json", "--cwd", workspace], env, workspace).stdout);
  assert.equal(stale.ready, false);
  assert.equal(stale.npm.ok, false);
  assert.ok(stale.nextSteps.some((step) => step.includes("stored lockfiles") && step.includes(`lockfile ${nextId}`)), JSON.stringify(stale.nextSteps));

  const bump = runBridge(["setup", "--json", "--cwd", workspace], env, workspace);
  assert.equal(bump.status, 0, bump.stderr);
  const report = JSON.parse(bump.stdout);
  assert.equal(report.ready, true);
  assert.equal(report.multiTurnReady, true, report.profile.detail);
  assert.ok(report.actionsTaken.some((line) => line.startsWith("Removed the previous install")));
  assert.ok(!fs.existsSync(path.join(dataDir, `npm-${lockId}`)));
  assert.ok(fs.existsSync(path.join(dataDir, `npm-${nextId}`)));
  const config = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(config.sdkProfileVersion, `${NPM_PROFILE_IDENTITY}+lock:${nextId}`);
  assert.match(fs.readFileSync(path.join(dshHome, "profiles", "cc", "pnpm-lock.yaml"), "utf8"), /# cc b/);
});

test("a failed frozen install keeps the working install and names --unlocked", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, lockDir, lockId, env } = makeLockedSetupEnv("a");
  const workspace = makeTempDir("ws-lock-fail-");
  assert.equal(runBridge(["setup", "--cwd", workspace], env, workspace).status, 0);
  const before = fs.readFileSync(path.join(dataDir, "config.json"), "utf8");

  const nextId = writeFakeLockSet(lockDir, "b");
  const failed = runBridge(["setup", "--cwd", workspace], { ...env, FAKE_PNPM_FAIL: "1" }, workspace);
  assert.notEqual(failed.status, 0);
  assert.match(failed.stderr, /--frozen-lockfile/);
  assert.match(failed.stderr, /pnpm 12\.0\.0-fake/);
  assert.match(failed.stderr, /made with pnpm 12\.29\.0/);
  assert.match(failed.stderr, /\/dsh:setup --unlocked/);
  assert.equal(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"), before, "the config still points at the working install");
  assert.ok(fs.existsSync(resolveNpmCliBin(path.join(dataDir, `npm-${lockId}`))));
  assert.ok(!fs.existsSync(path.join(dataDir, `npm-${nextId}`)), "the failed folder is removed");
});

test("--unlocked installs without the lockfiles, check accepts it, a plain setup goes back", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dataDir, dshHome, lockId, env } = makeLockedSetupEnv();
  const workspace = makeTempDir("ws-unlocked-");

  const unlocked = runBridge(["setup", "--unlocked", "--json", "--cwd", workspace], env, workspace);
  assert.equal(unlocked.status, 0, unlocked.stderr);
  const config = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(config.npmLockId, "unlocked");
  assert.equal(config.npmPrefix, path.join(dataDir, "npm"));
  assert.equal(config.sdkProfileVersion, `${NPM_PROFILE_IDENTITY}+unlocked`);
  assert.deepEqual(pluginCalls(dshHome).at(-1), ["plugin", "--profile", "cc", "add", ...pinnedSdkServerInstallSpecs()]);

  const check = JSON.parse(runBridge(["check", "--json", "--cwd", workspace], env, workspace).stdout);
  assert.equal(check.ready, true, JSON.stringify(check.nextSteps));
  assert.equal(check.multiTurnReady, true, check.profile.detail);
  assert.match(check.npm.detail, /unlocked/);

  const back = runBridge(["setup", "--json", "--cwd", workspace], env, workspace);
  assert.equal(back.status, 0, back.stderr);
  const after = JSON.parse(fs.readFileSync(path.join(dataDir, "config.json"), "utf8"));
  assert.equal(after.npmLockId, lockId);
  assert.equal(after.npmPrefix, path.join(dataDir, `npm-${lockId}`));
  assert.equal(after.sdkProfileVersion, `${NPM_PROFILE_IDENTITY}+lock:${lockId}`);
  assert.ok(!fs.existsSync(path.join(dataDir, "npm")), "the unlocked folder is removed");
  assert.deepEqual(pluginCalls(dshHome).at(-1), FROZEN_PROFILE_INSTALL);
});

test("check flags a cc profile whose lockfile changed by hand, and setup restores it", (t) => {
  if (!HARNESS_NODE_OK) {
    t.skip("needs Node >= 22.19 to run the harness");
    return;
  }
  const { dshHome, env } = makeLockedSetupEnv();
  const workspace = makeTempDir("ws-drift-");
  assert.equal(runBridge(["setup", "--cwd", workspace], env, workspace).status, 0);
  const calls = pluginCalls(dshHome).length;

  const lockFile = path.join(dshHome, "profiles", "cc", "pnpm-lock.yaml");
  fs.appendFileSync(lockFile, "# a plugin added by hand\n");
  const check = JSON.parse(runBridge(["check", "--json", "--cwd", workspace], env, workspace).stdout);
  assert.equal(check.ready, true, "one-shot runs do not use the cc profile");
  assert.equal(check.multiTurnReady, false);
  assert.match(check.profile.detail, /no longer matches the stored lockfile/);
  assert.ok(check.nextSteps.some((step) => step.startsWith("Rerun /dsh:setup to refresh the cc profile")));

  const repair = runBridge(["setup", "--json", "--cwd", workspace], env, workspace);
  assert.equal(repair.status, 0, repair.stderr);
  assert.equal(JSON.parse(repair.stdout).multiTurnReady, true);
  assert.equal(pluginCalls(dshHome).length, calls + 1);
  assert.doesNotMatch(fs.readFileSync(lockFile, "utf8"), /by hand/);
});
