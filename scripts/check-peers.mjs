// Checks a published package against the oldest or newest versions its peer ranges accept.
// See contributing/peer-ranges.md.
import { execFileSync } from "node:child_process";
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
import assert from "node:assert/strict";
import semver from "semver";

/** Dev dependencies the tests need at a version that fits the peer's. */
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

const registry = new Map();
/** The stable versions of `name` on npm, oldest first, each with its manifest. */
const releases = async (name) => {
  if (!registry.has(name)) {
    const response = await fetch(`https://registry.npmjs.org/${name}`, {
      headers: { accept: "application/vnd.npm.install-v1+json" },
    });
    assert(response.ok, `npm answered ${response.status} for ${name}`);
    const { versions } = await response.json();
    registry.set(
      name,
      Object.values(versions)
        .filter(({ version }) => semver.prerelease(version) === null)
        .sort((a, b) => semver.compare(a.version, b.version)),
    );
  }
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
  }) &&
  // DefinitelyTyped packages share the major version of the package they describe.
  (a.name !== `@types/${b.name}` ||
    semver.major(a.version) === semver.major(b.version));

/**
 * One set of versions for every combination of the majors `peers` accepts, at `end` of each. A
 * peer that itself constrains another, as mobx-state-tree does mobx, is chosen first, and a
 * combination it rules out is left out.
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
  for (const name of names) {
    const next = [];
    for (const branch of peers[name].split("||")) {
      const matching = (await releases(name)).filter(({ version }) =>
        semver.satisfies(version, branch),
      );
      const found = sets.flatMap((set) => {
        const usable = matching.filter((release) =>
          set.every((other) => compatible(release, other)),
        );
        const release = usable.at(end === "minimum" ? 0 : -1);
        return release ? [[...set, release]] : [];
      });
      assert(found.length, `No usable version for ${name}@${branch.trim()}`);
      next.push(...found);
    }
    sets = next;
  }
  for (const set of sets)
    for (const name of names.flatMap((peer) => companions[peer] ?? [])) {
      if (set.some((release) => release.name === name)) continue;
      const release = (await releases(name)).findLast((candidate) =>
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

/** Runs every check and returns whether all passed. */
const check = (folder, versions, keepOnFailure) => {
  console.log(`\n=== ${folder} ${pins(versions)}`);
  const copy = copyWorkspace(folder);
  const pnpm = (args, stdio = "inherit") =>
    execFileSync("pnpm", args, { cwd: copy, stdio });
  let passed = true;
  const step = (run) => {
    try {
      run();
    } catch (error) {
      passed = false;
      console.error(error.stdout?.toString() || error.message);
    }
    return passed;
  };

  const ready = step(() => {
    // Published packages are built against the locked versions, not the consumer's.
    pnpm(["install", "--frozen-lockfile"], "pipe");
    pnpm(["--filter", "./packages/*", "run", "build"], "pipe");
    dropUnusableTests(folder, versions, copy);
    const manifest = readJson(join(copy, "package.json"));
    manifest.pnpm = { overrides: versions };
    writeFileSync(join(copy, "package.json"), JSON.stringify(manifest));
    // By default pnpm leaves the versions it replaces in node_modules/.pnpm.
    pnpm(
      ["install", "--no-frozen-lockfile", "--config.modules-cache-max-age=0"],
      "pipe",
    );
    verifyImports(folder, versions, copy);
  });
  if (ready) {
    step(() => pnpm(["exec", "vitest", "run", `packages/${folder}/`]));
    step(() => pnpm(["exec", "tsc", "-p", "tsconfig.test.json"]));
    step(() => pnpm(["exec", "node", "scripts/check-packages.mjs"]));
  }
  if (!passed && keepOnFailure) console.log(`Left in place: ${copy}`);
  else rmSync(copy, { recursive: true, force: true });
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

const results = [];
for (const folder of folders) {
  const sets = pinned
    ? [
        Object.fromEntries(
          selection.map((pin) => {
            const at = pin.lastIndexOf("@");
            return [pin.slice(0, at), pin.slice(at + 1)];
          }),
        ),
      ]
    : await resolutions(manifestOf(folder).peerDependencies, end);
  for (const versions of sets) {
    const start = Date.now();
    const passed = check(folder, versions, pinned);
    const seconds = Math.round((Date.now() - start) / 1000);
    results.push({ folder, versions, passed, seconds });
  }
}

console.log("\nTo repeat one of these runs:");
for (const { folder, versions, passed, seconds } of results)
  console.log(
    `${passed ? "ok  " : "FAIL"} ${`${seconds}s`.padStart(4)}  pnpm check:peers ${folder} ${pins(versions)}`,
  );
if (results.some(({ passed }) => !passed)) process.exit(1);
