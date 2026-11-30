// Run before `bb plugin build` by `bun run build`: fails on a dirty working tree.
import { dirtyFiles, releaseRefusal } from "../lib/cleanTree.ts";

const refusal = releaseRefusal(dirtyFiles(process.cwd()));
if (refusal) {
  console.error(refusal);
  process.exit(1);
}
