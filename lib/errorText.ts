// What a failed action tells the user: the red line above the composer and
// the error lines of the panels.

/**
 * The browsers' own words for "the request got no answer" (the connection
 * dropped, the server is down). They name no action and no remedy: on an
 * iPhone a failed star read «Load failed».
 */
const NO_ANSWER = [
  /^Failed to fetch\.?$/i, // Chromium
  /^Load failed\.?$/i, // WebKit: Safari and the iPhone
  /^NetworkError when attempting to fetch resource\.?$/i, // Firefox
  /^The network connection was lost\.?$/i, // WebKit, mid-request
  /^The Internet connection appears to be offline\.?$/i, // WebKit, offline
];

/**
 * Says only what is known: no answer came. The action may still have reached
 * the server, so the line does not say "try again": a second «Run now» or a
 * second «Create» is not always harmless. The next refresh shows the true state.
 */
export const NO_ANSWER_TEXT = "No answer from the server. Check the connection.";

export function errorText(err: unknown): string {
  const text = err instanceof Error ? err.message : String(err);
  const plain = text.trim();
  return NO_ANSWER.some((re) => re.test(plain)) ? NO_ANSWER_TEXT : text;
}
