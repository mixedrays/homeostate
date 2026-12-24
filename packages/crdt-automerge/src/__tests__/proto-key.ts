import * as A from "@automerge/automerge";

const rejectsProtoKey = ((): boolean => {
  try {
    A.change(A.init<Record<string, unknown>>(), (doc) => {
      doc.value = JSON.parse('{"__proto__":1}');
    });
    return false;
  } catch {
    return true;
  }
})();

/** `scenarios` as known failures if the installed Automerge refuses the key they store. */
export const needProtoKey = (...scenarios: string[]): Record<string, string> =>
  rejectsProtoKey
    ? Object.fromEntries(
        scenarios.map((title) => [
          title,
          "Automerge 3.5 and later refuse to store a __proto__ key",
        ]),
      )
    : {};
