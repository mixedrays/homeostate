import { execFileSync, spawnSync } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  readdirSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import assert from "node:assert/strict";

const readManifest = (dir) =>
  JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
const consumer = mkdtempSync(join(tmpdir(), "homeostate-consumer-"));
try {
  execFileSync("pnpm", [
    "--filter",
    "./packages/*",
    "-r",
    "pack",
    "--pack-destination",
    consumer,
  ]);
  const imports = [];
  for (const folder of readdirSync("packages", { withFileTypes: true })) {
    if (!folder.isDirectory()) continue;
    const source = resolve("packages", folder.name);
    const { name, version, publishConfig } = readManifest(source);
    const dest = join(consumer, "node_modules", name);
    mkdirSync(dest, { recursive: true });
    const tarball = name.slice(1).replace("/", "-") + "-" + version + ".tgz";
    execFileSync("tar", [
      "-xzf",
      join(consumer, tarball),
      "--strip-components=1",
      "-C",
      dest,
    ]);
    const pkg = readManifest(dest);
    assert.deepEqual(pkg.exports, publishConfig.exports, name);
    // Reuse locked third-party dependencies. Workspace imports must resolve to tarballs.
    for (const dep of Object.keys({
      ...pkg.dependencies,
      ...pkg.peerDependencies,
    })) {
      if (dep.startsWith("@homeostate/")) continue;
      const link = join(dest, "node_modules", dep);
      mkdirSync(dirname(link), { recursive: true });
      symlinkSync(join(source, "node_modules", dep), link, "dir");
      const types = join("node_modules/@types", dep);
      if (!existsSync(join(source, types))) continue;
      mkdirSync(join(dest, "node_modules/@types"), { recursive: true });
      symlinkSync(join(source, types), join(dest, types), "dir");
    }
    for (const [path, entry] of Object.entries(pkg.exports)) {
      const specifier = name + path.slice(1);
      assert.match(entry.types, /^\.\/dist\/.+\.d\.ts$/, specifier);
      assert.match(entry.default, /^\.\/dist\/.+\.js$/, specifier);
      imports.push(`import * as pkg${imports.length} from "${specifier}";`);
    }
  }
  const fixture = join(consumer, "index.mts");
  writeFileSync(
    fixture,
    imports.join("\n") + "\n" + readFileSync("scripts/consumer.mts", "utf8"),
  );
  execFileSync(
    "tsc",
    ["--noEmit", "--strict", "--skipLibCheck", "--module", "nodenext", fixture],
    { cwd: consumer, stdio: "inherit" },
  );
  // --skipLibCheck also hides what our own declarations import but a dependency lacks.
  const { error, signal, status, stdout, stderr } = spawnSync(
    "tsc",
    [
      ...["--noEmit", "--strict", "--target", "esnext"],
      ...["--module", "esnext", "--moduleResolution", "bundler", fixture],
    ],
    { cwd: consumer, encoding: "utf8" },
  );
  if (error) throw error;
  const errors = stdout.split("\n").filter((line) => /: error TS/.test(line));
  // Dependencies' own errors make tsc exit with 1 or 2. Anything else is a crash.
  assert(
    signal === null && status <= 2 && (status === 0 || errors.length > 0),
    `tsc failed (${signal ?? status}):\n${stdout}${stderr}`,
  );
  const ours = errors.filter((line) =>
    line.startsWith("node_modules/@homeostate/"),
  );
  assert.equal(ours.join("\n"), "", "Packed declarations do not typecheck");
  execFileSync(process.execPath, [fixture], {
    cwd: consumer,
    stdio: "inherit",
  });
  console.log("Checked", imports.length, "packed entry points");
} finally {
  rmSync(consumer, { recursive: true, force: true });
}
