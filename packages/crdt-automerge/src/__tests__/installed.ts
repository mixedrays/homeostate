import { readFileSync } from "node:fs";

const { version: installed } = JSON.parse(
  readFileSync(
    // Automerge does not export its package.json.
    new URL(
      "../../node_modules/@automerge/automerge/package.json",
      import.meta.url,
    ),
    "utf8",
  ),
) as { version: string };

/** Whether the installed Automerge is older than `version`. */
export const automergeBefore = (version: string): boolean =>
  installed.localeCompare(version, undefined, { numeric: true }) < 0;

/** `scenarios` as known failures if the installed Automerge refuses the key they store. */
export const needProtoKey = (...scenarios: string[]): Record<string, string> =>
  automergeBefore("3.5.0")
    ? {}
    : Object.fromEntries(
        scenarios.map((title) => [
          title,
          "Automerge 3.5 and later refuse to store a __proto__ key",
        ]),
      );
