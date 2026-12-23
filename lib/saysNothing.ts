import { z } from "zod";

/** Words a model writes where it means «no value» (AGT-636). */
const NOTHING = new Set(["", "null", "none", "nil", "undefined", "n/a", "-"]);

/** The text only says there is nothing: such a word alone, also in quotes or backticks. */
export function saysNothing(text: string | null | undefined): boolean {
  const bare = (text ?? "").replace(/^[\s"'`«»“”‘’]+|[\s"'`«»“”‘’]+$/g, "");
  return NOTHING.has(bare.toLowerCase());
}

/** The dispatch tools' field for facts shown to the user apart from the work. */
export const confirmedResult = z
  .string()
  .trim()
  .max(4000)
  .nullable()
  // AGT-636: a model also writes the word "null". overwrite keeps the JSON schema as it is.
  .overwrite((v) => (saysNothing(v) ? null : v))
  .default(null)
  .describe(
    "Pass null if no result is established. Otherwise give already established facts for the user, shown separately from the work being dispatched. No status, promises, routing, technical details or instructions for the worker. Do not repeat in the reply.",
  );
