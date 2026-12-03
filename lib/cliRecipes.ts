/** Default locations only; the user grants custom config directories separately. */
const recipes = {
  gh: {
    hosts: ["api.github.com", "github.com"],
    dirs: ["~/.config/gh"],
  },
  wrangler: {
    hosts: ["dash.cloudflare.com", "api.cloudflare.com"],
    dirs: ["~/.config/.wrangler", "~/.wrangler", "~/Library/Preferences/.wrangler"],
  },
  gws: {
    hosts: [
      "oauth2.googleapis.com",
      "www.googleapis.com",
      "sheets.googleapis.com",
      "gmail.googleapis.com",
    ],
    dirs: ["~/.config/gws"],
  },
};

export function cliRecipe(raw: string): { tool: string; hosts: string[]; dirs: string[] } {
  const tool = raw.trim().toLowerCase();
  if (!Object.hasOwn(recipes, tool))
    throw new Error(
      `Unknown CLI ${raw}. Available recipes are ${Object.keys(recipes).join(", ")}.`,
    );
  return { tool, ...recipes[tool as keyof typeof recipes] };
}
