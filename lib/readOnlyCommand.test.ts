import { expect, test } from "bun:test";
import { readOnlyCommand } from "./readOnlyCommand.ts";
import { readOnlyCard } from "./runtime.ts";

test("Neon audit cards are read-only", () => {
  expect(
    readOnlyCommand(
      'find /Users/x/.claude /Users/x/.agents -maxdepth 4 \\( -iname "*supply-chain*" -o -iname "*sharp-edges*" \\) 2>/dev/null',
    ),
  ).toBe(false); // hidden folders stay with the card (Security's audit H1)
  expect(
    readOnlyCommand(
      'find /Users/x/code/repo -maxdepth 4 \\( -iname "*supply*" -o -iname "*edges*" \\) 2>/dev/null',
    ),
  ).toBe(true);
  expect(
    readOnlyCommand(
      "find /Users/x/code/bb-plugin-agents -maxdepth 3 -not -path '*/node_modules/*' -not -path '*/.git/*' | sort",
    ),
  ).toBe(true);
  expect(readOnlyCommand("git -C /repo log --oneline -5")).toBe(true);
  expect(readOnlyCommand("rg -n 'a|b' lib | head -20")).toBe(true);
  expect(readOnlyCommand("cat lib/x.ts | head -n 20")).toBe(true);
  expect(
    readOnlyCommand(
      "git -C /Users/x/r log --oneline 853412c..75729b4 && git -C /Users/x/r diff --stat 853412c..75729b4",
    ),
  ).toBe(true);
  expect(readOnlyCommand("cd /Users/x/code/repo && find lib ui scripts -name '*.ts' | sort")).toBe(
    true,
  );
  expect(readOnlyCommand("cd /Users/x/code/repo && rg -n 'Bun\\.spawn|spawn' lib")).toBe(true);
  // A backslash inside double quotes goes to the card (Security's audit C1).
  expect(readOnlyCommand('cd /Users/x/code/repo && rg -n "Bun\\.spawn|spawn" lib')).toBe(false);
});

test("anything that writes, runs or chains is not", () => {
  for (const c of [
    "find . -name x -delete",
    "find . -exec rm {} \\;",
    "fd x -x rm",
    "rm -rf /",
    "cat a > b",
    "cat a >> b",
    "ls; rm x",
    "ls && rm x",
    "ls || rm x",
    "echo $(rm x)",
    "echo `rm x`",
    'echo "$(rm x)"',
    "sed -i s/a/b/ f",
    "sed -n 'w out' f",
    "sed -n '1w out' f",
    "awk '{print $0 > \"out\"}' f",
    "fd x --exec=rm",
    "git grep --open-files-in-pager=sh x",
    "sort -uo out f",
    "cd /tmp && rm x",
    "cd /tmp; ls",
    'echo "\\"" ; rm -rf x ; echo "',
    "sed -n 1p -i f",
    "sed -n 1,20p lib/x.ts",
    "cat ~/.ss?/id_*",
    "cat /Users/x/.config/gh/hosts.yml",
    "ls ~",
    "git -C /Users/x/.password-store log",
    "uniq /a /Users/x/.zshrc",
    "printf 'x' | uniq - out",
    "ls && rm x",
    "cd /tmp && ls && git push",
    "ls && cd /tmp",
    "ls &&",
    "sort -o out f",
    "git push",
    "git -C /r commit -m x",
    "git diff --output=x",
    "awk 'BEGIN{system(\"rm x\")}'",
    "curl https://x",
    "cat f | sh",
    "X=1 ls",
    "rg --pre sh x",
    "ls &",
    "cat <(ls)",
    "cat ~/.ssh/id_rsa",
    "cat .env",
    "ls ~/Library/Keychains/keychain-db",
    "cat ~/.aws/credentials",
    "",
  ])
    expect(readOnlyCommand(c), c).toBe(false);
});

test("only a provider's approval card for a command qualifies", () => {
  const card = (over: Record<string, unknown> = {}) => ({
    origin: { kind: "provider" },
    payload: {
      kind: "approval",
      subject: { kind: "command", command: "ls -la" },
      availableDecisions: null,
      ...over,
    },
  });
  expect(readOnlyCard(card())).toBe("ls -la");
  expect(readOnlyCard({ ...card(), origin: { kind: "plugin" } })).toBeNull();
  expect(readOnlyCard(card({ subject: { kind: "command", command: "rm x" } }))).toBeNull();
  expect(readOnlyCard(card({ subject: { kind: "file_change" } }))).toBeNull();
  expect(
    readOnlyCard(
      card({ subject: { kind: "tool_use", tool: "read", presentation: { title: "store.ts" } } }),
    ),
  ).toBe("tool read");
  expect(
    readOnlyCard(
      card({
        subject: { kind: "tool_use", tool: "read", input: { path: "/Users/x/.ssh/id_rsa" } },
      }),
    ),
  ).toBeNull();
  expect(
    readOnlyCard(card({ subject: { kind: "tool_use", tool: "write", input: {} } })),
  ).toBeNull();
  expect(readOnlyCard(card({ availableDecisions: ["deny"] }))).toBeNull();
});
