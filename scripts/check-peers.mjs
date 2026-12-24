// Checks a published package against the oldest or newest versions its peer ranges accept.
// See contributing/peer-ranges.md.
import { execFileSync, spawn } from "node:child_process";
import {
  cpSync,
  existsSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout } from "node:timers/promises";
import assert from "node:assert/strict";
import semver from "semver";

/**
 * Dev dependencies the tests need at a version that fits the peer: the newest of the same major,
 * at either end, as the first `@types/react` of a major lacks types the packages use.
 */
const companions = {
  react: ["react-dom", "@types/react", "@types/react-dom"],
  "@angular/core": ["@angular/compiler"],
};

const usage = `Usage: pnpm check:peers <package|all> <minimum|newest>
       pnpm check:peers <package> <peer>@<version>...`;

const readJson = (path) => JSON.parse(readFileSync(path, "utf8"));
const manifestOf = (folder, root = ".") =>
  readJson(join(root, "packages", folder, "package.json"));

const pins = (versions) =>
  Object.entries(versions)
    .map(([name, version]) => `${name}@${version}`)
    .join(" ");

const fetchVersions = async (name, attempts = 3) => {
  try {
    const response = await fetch(`https://registry.npmjs.org/${name}`, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
    });
    assert(response.ok, `npm answered ${response.status} for ${name}`);
    return (await response.json()).versions;
  } catch (error) {
    if (attempts === 1) throw error;
    await setTimeout(2000);
    return fetchVersions(name, attempts - 1);
  }
};

const registry = new Map();
/** The stable versions of `name` on npm, oldest first, each with its manifest. */
const releases = async (name) => {
  if (!registry.has(name))
    registry.set(
      name,
      Object.values(await fetchVersions(name))
        .filter(({ version }) => semver.prerelease(version) === null)
        .sort((a, b) => semver.compare(a.version, b.version)),
    );
  return registry.get(name);
};

const toVersions = (set) =>
  Object.fromEntries(set.map(({ name, version }) => [name, version]));

/** Whether neither release rules the other out in its own dependencies. */
const compatible = (a, b) =>
  [
    [a, b],
    [b, a],
  ].every(([from, to]) => {
    const range =
      from.peerDependencies?.[to.name] ?? from.dependencies?.[to.name];
    return range === undefined || semver.satisfies(to.version, range);
  });

/** The major version of a release, or its minor version before 1.0, which may break as much. */
const majorOf = ({ version }) =>
  semver.major(version) || `0.${semver.minor(version)}`;

/**
 * One set of versions for every combination of the majors `peers` accepts, at `end` of each. A
 * peer that itself constrains another, as mobx-state-tree does mobx, is chosen first, and a
 * combination it rules out is left out. Throws if that leaves out a major altogether.
 */
const resolutions = async (peers, end) => {
  const latest = {};
  for (const name of Object.keys(peers))
    latest[name] = (await releases(name)).at(-1);
  const names = Object.keys(peers).sort((a, b) =>
    latest[a].peerDependencies?.[b]
      ? -1
      : latest[b].peerDependencies?.[a]
        ? 1
        : 0,
  );
  let sets = [[]];
  const majors = [];
  for (const name of names) {
    const all = await releases(name);
    for (const part of peers[name].split("||"))
      assert(
        all.some(({ version }) => semver.satisfies(version, part)),
        `No release of ${name} matches ${part.trim()}`,
      );
    const byMajor = Map.groupBy(
      all.filter(({ version }) => semver.satisfies(version, peers[name])),
      majorOf,
    );
    majors.push(...[...byMajor.keys()].map((major) => ({ name, major })));
    sets = [...byMajor.values()].flatMap((candidates) =>
      sets.flatMap((set) => {
        const release = candidates
          .filter((candidate) =>
            set.every((other) => compatible(candidate, other)),
          )
          .at(end === "minimum" ? 0 : -1);
        return release ? [[...set, release]] : [];
      }),
    );
  }
  for (const { name, major } of majors)
    assert(
      sets.some((set) =>
        set.some(
          (release) => release.name === name && majorOf(release) === major,
        ),
      ),
      `No version of the other peers fits ${name} ${major}`,
    );
  for (const set of sets)
    for (const peer of set.filter(({ name }) => companions[name]))
      for (const name of companions[peer.name]) {
        if (set.some((release) => release.name === name)) continue;
        const release = (await releases(name)).findLast(
          (candidate) =>
            majorOf(candidate) === majorOf(peer) &&
            set.every((other) => compatible(candidate, other)),
        );
        assert(release, `No version of ${name} fits ${pins(toVersions(set))}`);
        set.push(release);
      }
  return sets.map(toVersions);
};

/** `folder` and the workspace packages it needs, for its tests too. */
const withWorkspaceDependencies = (folder, found = new Set()) => {
  if (found.has(folder)) return found;
  found.add(folder);
  const { dependencies, devDependencies } = manifestOf(folder);
  for (const [name, range] of Object.entries({
    ...dependencies,
    ...devDependencies,
  }))
    if (range.startsWith("workspace:"))
      withWorkspaceDependencies(name.replace("@homeostate/", ""), found);
  return found;
};

const copyWorkspace = (folder) => {
  const copy = mkdtempSync(join(tmpdir(), `homeostate-peers-${folder}-`));
  const folders = withWorkspaceDependencies(folder);
  const files = execFileSync(
    "git",
    ["ls-files", "--cached", "--others", "--exclude-standard"],
    { encoding: "utf8" },
  );
  for (const file of files.trimEnd().split("\n")) {
    const [top, name] = file.split("/");
    // The root tsconfig.json references every package, which Vite requires to exist.
    const needed =
      (name === undefined && file !== "tsconfig.json") ||
      top === "scripts" ||
      (top === "packages" && folders.has(name));
    if (needed && existsSync(file)) cpSync(file, join(copy, file));
  }
  return copy;
};

/** Removes the tests that use a dev dependency which rules `versions` out. */
const dropUnusableTests = (folder, versions, copy) => {
  const root = join(copy, "packages", folder);
  const tests = join(root, "src/__tests__");
  for (const name of Object.keys(manifestOf(folder).devDependencies)) {
    if (versions[name]) continue;
    const release = readJson(join(root, "node_modules", name, "package.json"));
    const fits = Object.entries(versions).every(([peer, version]) =>
      compatible(release, { name: peer, version }),
    );
    if (fits) continue;
    for (const file of readdirSync(tests)) {
      if (!readFileSync(join(tests, file), "utf8").includes(`"${name}"`))
        continue;
      rmSync(join(tests, file));
      console.log(`Skipping ${file}: ${name} ${release.version} does not fit`);
    }
  }
};

/** Checks that `folder` imports `versions`, with no second copy of a peer installed. */
const verifyImports = (folder, versions, copy) => {
  const cwd = join(copy, "packages", folder);
  const installed = readdirSync(join(copy, "node_modules/.pnpm"));
  for (const peer of Object.keys(manifestOf(folder).peerDependencies)) {
    const url = execFileSync(
      process.execPath,
      [
        "--input-type=module",
        "--eval",
        `console.log(import.meta.resolve("${peer}"))`,
      ],
      { cwd, encoding: "utf8" },
    );
    const [, prefix] = url.match(
      new RegExp(`^file://(.+/node_modules/${peer})/`),
    );
    const { version } = readJson(join(prefix, "package.json"));
    console.log(`${folder} imports ${peer} ${version}`);
    assert.equal(version, versions[peer], peer);
    const copies = installed
      .filter((entry) => entry.startsWith(`${peer.replace("/", "+")}@`))
      .map((entry) => entry.slice(peer.length + 1).split("_")[0]);
    assert.deepEqual([...new Set(copies)], [version], `Copies of ${peer}`);
  }
};

let child;
let interrupted;
for (const signal of ["SIGINT", "SIGTERM"])
  process.on(signal, () => {
    interrupted = signal;
    if (child?.exitCode === null) process.kill(-child.pid, signal);
  });

/** Runs pnpm in a process group of its own, so that an interrupt stops all of it. */
const pnpm = (args, cwd, output = "inherit") =>
  new Promise((resolve, reject) => {
    child = spawn("pnpm", args, {
      cwd,
      detached: true,
      stdio: ["ignore", output, output],
    });
    let text = "";
    child.stdout?.on("data", (chunk) => (text += chunk));
    child.stderr?.on("data", (chunk) => (text += chunk));
    child.on("error", reject);
    child.on("close", (code) => {
      if (code === 0 && !interrupted) resolve();
      else reject(new Error(`${text}Command failed: pnpm ${args.join(" ")}`));
    });
  });

/** Runs every check and returns whether all passed. */
const check = async (folder, versions, keepOnFailure) => {
  console.log(`\n=== ${folder} ${pins(versions)}`);
  const copy = copyWorkspace(folder);
  let passed = true;
  const step = async (run) => {
    if (interrupted) return;
    try {
      await run();
    } catch (error) {
      passed = false;
      console.error(error.message);
    }
  };

  await step(async () => {
    // Published packages are built against the locked versions, not the consumer's.
    await pnpm(["install", "--frozen-lockfile"], copy, "pipe");
    await pnpm(["--filter", "./packages/*", "run", "build"], copy, "pipe");
    dropUnusableTests(folder, versions, copy);
    const manifest = readJson(join(copy, "package.json"));
    manifest.pnpm = { overrides: versions };
    writeFileSync(join(copy, "package.json"), JSON.stringify(manifest));
    // By default pnpm leaves the versions it replaces in node_modules/.pnpm.
    await pnpm(
      ["install", "--no-frozen-lockfile", "--config.modules-cache-max-age=0"],
      copy,
      "pipe",
    );
    verifyImports(folder, versions, copy);
  });
  if (passed)
    for (const command of [
      ["vitest", "run", `packages/${folder}/`],
      ["tsc", "-p", "tsconfig.test.json"],
      ["node", "scripts/check-packages.mjs"],
    ])
      await step(() => pnpm(["exec", ...command], copy));

  if (!passed && keepOnFailure && !interrupted)
    console.log(`Left in place: ${copy}`);
  else rmSync(copy, { recursive: true, force: true, maxRetries: 5 });
  if (interrupted) process.exit(1);
  return passed;
};

const [target, ...selection] = process.argv.slice(2);
const checkable = readdirSync("packages").filter(
  (folder) => manifestOf(folder).peerDependencies,
);
const folders = target === "all" ? checkable : [target];
const [end] = selection;
const pinned = selection.every((pin) => pin.lastIndexOf("@") > 0);
if (
  !folders.every((folder) => checkable.includes(folder)) ||
  selection.length === 0 ||
  (pinned ? target === "all" : !["minimum", "newest"].includes(end))
) {
  console.error(`${usage}\nPackages: ${checkable.join(", ")}`);
  process.exit(1);
}

const pinnedVersions = () =>
  Object.fromEntries(
    selection.map((pin) => {
      const at = pin.lastIndexOf("@");
      return [pin.slice(0, at), pin.slice(at + 1)];
    }),
  );

const unresolved = [];
const results = [];
for (const folder of folders) {
  let sets;
  try {
    sets = pinned
      ? [pinnedVersions()]
      : await resolutions(manifestOf(folder).peerDependencies, end);
  } catch (error) {
    unresolved.push(`FAIL  ${folder}: ${error.message}`);
    continue;
  }
  for (const versions of sets) {
    const start = Date.now();
    const passed = await check(folder, versions, pinned);
    const seconds = Math.round((Date.now() - start) / 1000);
    results.push({ folder, versions, passed, seconds });
  }
}

console.log("\nTo repeat one of these runs:");
for (const { folder, versions, passed, seconds } of results)
  console.log(
    `${passed ? "ok  " : "FAIL"} ${`${seconds}s`.padStart(4)}  pnpm check:peers ${folder} ${pins(versions)}`,
  );
if (unresolved.length > 0)
  console.log(`\nNo versions to test:\n${unresolved.join("\n")}`);
if (unresolved.length > 0 || results.some(({ passed }) => !passed))
  process.exit(1);
