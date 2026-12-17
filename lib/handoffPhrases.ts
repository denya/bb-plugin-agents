// AGT-577: sentences several prompts share, each in one place. No imports, so the
// seed texts can use them while they load.

/** The rule between the two texts of a request; one wording for every place a model reads it. */
export const WORDS_DECIDE =
  "Where the assignment and the user's words disagree, the user's words decide: do not do what they exclude, and say so to the agent that asked.";

/** D-140: what the asked agent does with facts it already holds. */
export const ANSWER_FROM_FACTS =
  "If the request, its source or its card already holds the facts, answer from them in this turn: a decision, a short SPEC, a yes or no. You may read the card. Start work only for a named missing fact, for changes to files, or where your own instructions require independent opinions.";
