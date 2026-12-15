// Rebuild with Node and an unpacked az@0.2.3 npm tarball (no installation):
// node scripts/ru-first-person.mjs /path/to/package
import { strict as assert } from "node:assert";
import { readFileSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import { resolve } from "node:path";
import { brotliCompressSync } from "node:zlib";

const root = resolve(process.argv[2]);
const { DAWG } = createRequire(import.meta.url)(resolve(root, "src/az.dawg.js"));
const read = (file) => readFileSync(resolve(root, "dicts", file));
const tags = JSON.parse(read("gramtab-opencorpora-int.json"));
const forms = new Uint16Array(read("paradigms.array").buffer);
const paradigms = [];
for (let pos = 1; pos < forms.length; ) {
  const count = forms[pos++];
  paradigms.push(forms.subarray(pos, pos + count));
  pos += count;
}
assert.equal(paradigms.length, forms[0]);
const graph = DAWG.fromArrayBuffer(read("words.dawg").buffer, "words");
const decoder = new TextDecoder("windows-1251");
const letters = Array.from({ length: 256 }, (_, i) =>
  decoder.decode(Uint8Array.of(i)).replace("ё", "е"),
);
const verbs = new Set();
const nouns = new Set();
function visit(node, word) {
  let label = graph.guide[2 * node];
  while (label) {
    const child = graph.followByte(label, node);
    if (label === 1) {
      for (const [id, index] of graph.iterateAll(child)) {
        const paradigm = paradigms[id];
        const tag = tags[paradigm[paradigm.length / 3 + index]];
        if (tag.startsWith("VERB,") && tag.includes(",1per,")) verbs.add(word);
        if (tag.startsWith("NOUN,")) nouns.add(word);
      }
    } else visit(child, word + letters[label]);
    label = graph.guide[2 * child + 1];
  }
}
visit(0, "");
const words = [...verbs].filter((word) => !nouns.has(word)).sort();
assert.equal(words.length, 61396);
const data = brotliCompressSync(words.join(" ")).toString("base64");
writeFileSync(
  new URL("../lib/ruFirstPerson.json", import.meta.url),
  `${JSON.stringify(
    {
      attribution:
        "OpenCorpora contributors, opencorpora.org, revision 394551 via az@0.2.3. First-person verb forms, noun homographs excluded, ё folded to е. CC BY-SA 3.0 https://creativecommons.org/licenses/by-sa/3.0/",
      data,
    },
    null,
    2,
  )}\n`,
);
