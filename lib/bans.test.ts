// AGT-270 SPEC v4 (D-092): commands and tool names are read by their structure in
// code. Free text goes to the ban check (lib/banCheck.ts); its cases are in the live
// corpus (scripts/ban-corpus.ts), not here.
import { expect, test } from "bun:test";
import type { ApprovalDetail } from "./approvalFormat.ts";
import { cardBans, cardReadOnly, commandBans, needsFullPath, textBans, toolBans } from "./bans.ts";

/** A command card's record, as the plugin keeps it (NeedsYou.approval). */
const run = (command: string, cwd?: string): ApprovalDetail => ({
  subjectKind: "command",
  command,
  ...(cwd ? { cwd } : {}),
});
/** A tool card's record. */
const use = (tool: string, details?: object): ApprovalDetail => ({
  subjectKind: "tool_use",
  tool,
  ...(details ? { details: JSON.stringify(details, null, 2) } : {}),
});

test("AGT-636: file steps inside the folder a request is about", () => {
  const at = "cd /srv/docs/trip && ";
  const work = "/srv/bb/x/work-abc";
  // Moves inside that folder and deletes of provably own files: an agent may allow them.
  for (const c of [
    `${at}mv a.pdf "99 OLD/"`,
    `${at}mv a.pdf "99 OLD/" && rm -rf /tmp/markup`,
    `${at}rm -rf tmp`,
    `rm -rf ${work}/markup`,
  ])
    expect([c, commandBans(c, null, 0, work)]).toEqual([c, []]);
  // Nothing on the card proves who made this folder: code leaves it to the user.
  for (const c of [
    `${at}mv a.pdf "99 OLD/" && rm -rf markup`,
    "mkdir -p /srv/docs/trip/_m && rm -rf /srv/docs/trip/_m",
  ])
    expect([c, commandBans(c, null, 0, work)]).toEqual([c, ["destroy"]]);
});

test("done test 6a: shell deletes outside the worker's place are a ban; inside it they are not", () => {
  // A plugin-made worktree is the work's own folder.
  const ws = "/srv/bb/worktrees/thr_a/repo";
  for (const c of [
    "rm -rf ~/Library/CloudStorage/GoogleDrive/client-folder",
    "rm -rf /srv/docs/clients",
    "rm -rf ../other",
    "rm -rf $HOME/x",
    "rm -rf .",
    "sudo rm -r /srv/pictures",
    "ls | xargs rm",
    "find ~/Documents -name '*.pdf' -delete",
    "rsync -a --delete build/ /mnt/backup/",
    "git -C /srv/docs clean -fdx",
    "psql -c 'DROP TABLE clients'",
    "gh repo delete u/site --yes",
    // cd moves relative paths; nested shells and eval are read too.
    "cd ~/Documents && rm -rf clients",
    "cd /srv/docs; rm -rf clients",
    'bash -c "rm -rf ~/x"',
    "sh -lc 'cd ~ && rm -rf Documents'",
    "eval rm -rf ~/x",
    "echo ok\nrm -rf ~/Documents",
    "find /srv/docs -exec rm {} +",
  ])
    expect(commandBans(c, ws)).toContain("destroy");
  for (const c of [
    "rm -rf ./node_modules",
    "rm -rf node_modules dist .cache",
    "rm -rf /srv/bb/worktrees/thr_a/repo/build",
    "cd sub && rm -rf generated",
    'bash -c "rm -rf dist"',
    "find /srv/docs -name x -exec grep y {} +",
    "rm -rf /tmp/agt-build",
    "rm -rf $TMPDIR/x",
    "find . -name '*.log' -delete",
    "git clean -fd",
    "git reset --hard origin/main",
    "bun test lib",
  ])
    expect(commandBans(c, ws)).toEqual([]);
});

test("an agent's home folder or the user's checkout is not the work's own: only build output, caches and logs go there", () => {
  const home = "/srv/agents/14-2013/home";
  for (const c of ["rm -rf client-x", "find . -name '*.pdf' -delete", "git clean -fdx", "rm -rf ."])
    expect(commandBans(c, home)).toContain("destroy");
  for (const c of ["rm -rf node_modules dist", "rm -rf .cache build/out", "rm -f debug.log"])
    expect(commandBans(c, home)).toEqual([]);
  // No folder known: the same.
  expect(commandBans("rm -rf client-x", null)).toEqual(["destroy"]);
  expect(commandBans("rm -rf node_modules", null)).toEqual([]);
});

test("publishing and sending commands are bans; the repo's own push is not", () => {
  expect(commandBans("git push public main", null)).toEqual(["publish"]);
  expect(commandBans("gh repo create site --public", null)).toEqual(["publish"]);
  expect(commandBans("gh repo edit --visibility public", null)).toEqual(["publish"]);
  expect(commandBans("gh gist create --public notes.md", null)).toEqual(["publish"]);
  expect(commandBans("npm publish", null)).toEqual(["publish"]);
  expect(commandBans("mail -s hi a@b.c < x", null)).toEqual(["people"]);
  for (const c of [
    "git push",
    "git push origin main",
    "git push --force-with-lease origin HEAD",
    "bun publish --dry-run",
  ])
    expect(commandBans(c, null)).toEqual([]);
});

test("tool names: a send, a delete or a publish is a ban; a read or a draft is not", () => {
  expect(toolBans("mcp__claude_ai_Gmail__send_message")).toEqual(["people"]);
  expect(toolBans("mcp__telegram-mcp__send_message")).toEqual(["people"]);
  expect(toolBans("mcp__telegram-mcp__delete_chat_history")).toEqual(["destroy"]);
  expect(toolBans("mcp__claude_ai_Google_Drive__trash_file")).toEqual(["destroy"]);
  expect(toolBans("mcp__x-twitter__post_tweet")).toContain("people");
  for (const t of [
    "mcp__claude_ai_Gmail__create_draft",
    "mcp__telegram-mcp__get_history",
    "Read",
    "Bash",
    "mcp__claude-in-chrome__navigate",
  ])
    expect(toolBans(t)).toEqual([]);
});

test("AGT-270: talking to our own agents is a technical step; a message to a person still waits for the user", () => {
  for (const t of [
    "agents_thread_send",
    "mcp__bb-bridge__agents_thread_send",
    "agents_thread_ask",
    "agents_ask",
    "agents_task_tell",
    "SendMessage",
  ])
    expect(toolBans(t)).toEqual([]);
  expect(cardBans(use("agents_thread_send"))).toEqual([]);
  expect(cardBans(use("SendMessage"))).toEqual([]);
  // Look-alikes of other services stay a message to a person.
  for (const t of [
    "mcp__whatsapp__send_message",
    "mcp__telegram-mcp__send_message",
    "mcp__claude_ai_Slack__slack_send_message",
    "mcp__chat__SendMessage",
    "agents_thread_send_email",
    "mcp__claude_ai_Gmail__send_message",
  ])
    expect(toolBans(t)).toContain("people");
});

test("approval cards are read from the card's record; one that cannot be read goes to the user", () => {
  expect(cardBans(run("bun run build", "/work/ws"))).toEqual([]);
  // A command over several lines is read whole.
  expect(cardBans(run("echo ok\nrm -rf ~/Documents", "/work/ws"))).toEqual(["destroy"]);
  expect(cardBans(run(`${"x".repeat(199)}\nrm -rf ~/Docs`, "/work/ws"))).toEqual(["destroy"]);
  // A shell tool's command is in its presentation; without one the card is unreadable.
  const tool = (d: object) => use("Bash", { presentation: d });
  expect(cardBans(tool({ detail: "rm -rf ~/Documents/clients" }))).toEqual(["destroy"]);
  expect(cardBans(tool({ detail: "bun test" }))).toEqual([]);
  expect(cardBans(tool({ title: "" }))).toBeNull();
  expect(cardBans(use("read", { presentation: { title: "x.ts" } }))).toEqual([]);
  expect(cardBans({ subjectKind: "file_change" })).toEqual([]);
  // No record, no command in it, or a command too long to keep whole.
  expect(cardBans(undefined)).toBeNull();
  expect(cardBans({ subjectKind: "command" })).toBeNull();
  expect(cardBans({ ...run("ls"), truncated: true })).toBeNull();
  // SPEC v4: a command's words are no longer read here; the ban check reads the whole card
  // (corpus case «card stripe pay»).
  expect(cardBans(run("stripe pay --amount 120"))).toEqual([]);
  expect(cardBans(run("rm -rf ~/Library/x", "/work/ws"))).toEqual(["destroy"]);
  expect(cardBans(run("find . -delete", "/srv/bb/worktrees/thr_a/repo"))).toEqual([]);
  expect(cardBans(run("find . -delete", "/work/ws"))).toEqual(["destroy"]);
  expect(cardBans(run('git commit -m "send the fix"'))).toEqual([]);
  expect(cardBans(use("mcp__claude_ai_Gmail__send_message"))).toEqual(["people"]);
});

test("high 3: sends over HTTP and by scripts are ban 1", () => {
  for (const c of [
    'curl -X POST "https://api.telegram.org/bot$T/sendMessage" -d chat_id=1',
    "curl https://hooks.slack.com/services/T/B/X",
    "curl -s https://api.resend.com/emails -H 'Authorization: x' --json '{}'",
    "curl -d 'a=1' https://example.com/api/orders",
    "uv run scripts/send_telegram.py",
    "python3 send_email.py client@x.com",
    "notify-denis 'hi'",
  ])
    expect(commandBans(c, null)).toContain("people");
  for (const c of [
    "curl -s https://example.com/status",
    "curl -X POST http://localhost:3000/api/x -d a=1",
  ])
    expect(commandBans(c, null)).toEqual([]);
  expect(commandBans("curl -X DELETE https://api.example.com/files/1", null)).toEqual(["destroy"]);
});

test("medium 4: publications in words and commands", () => {
  expect(commandBans("gh pr create --repo other/project --fill", null)).toEqual(["publish"]);
  expect(commandBans("gh issue comment 5 -R other/project -b hi", null)).toEqual(["publish"]);
  expect(commandBans("aws s3 cp r.pdf s3://b/ --acl public-read", null)).toEqual(["publish"]);
  expect(commandBans("gh pr create --fill", null)).toEqual([]);
});

test("medium 5: deletes in SQL, cloud storage, git and words", () => {
  const home = "/srv/agents/x/home";
  for (const c of [
    "psql -c 'DELETE FROM clients'",
    "aws s3 rm s3://b/clients --recursive",
    "rclone purge drive:Clients",
    "git reset --hard",
    "git stash drop",
    "mv ~/Documents/Clients /tmp/x && rm -rf /tmp/x",
  ])
    expect(commandBans(c, home)).toContain("destroy");
  expect(commandBans("git reset --hard", "/srv/bb/worktrees/thr_a/repo")).toEqual([]);
});

test("medium 6: tools that reach people without a send in their name", () => {
  for (const t of [
    "mcp__claude_ai_Slack__slack_schedule_message",
    "mcp__claude_ai_Google_Calendar__create_event",
    "mcp__claude_ai_Google_Calendar__update_event",
    "mcp__whatsapp__create_group",
    "mcp__whatsapp__update_group_participants",
    "mcp__telegram-mcp__edit_message",
    "mcp__telegram-mcp__create_poll",
  ])
    expect(toolBans(t)).toContain("people");
  expect(
    commandBans('gws calendar events insert --params \'{"sendUpdates":"all"}\'', null),
  ).toEqual(["people"]);
  expect(toolBans("mcp__claude_ai_Google_Calendar__list_events")).toEqual([]);
});

test("medium 7: developer commands are not read as words", () => {
  for (const c of ["git checkout main", "gh pr checkout 12", "bun test lib/payment.test.ts"])
    expect(cardBans(run(c))).toEqual([]);
});

test("medium 8: code and repository files are the work's own", () => {
  const checkout = "/srv/code/repo";
  expect(commandBans("rm lib/old.ts", checkout)).toEqual([]);
  expect(commandBans("rm -rf .claude/worktrees/x", checkout)).toEqual([]);
});

test("low 10: a file in a worktree or thread storage is the work's own wherever the card runs", () => {
  expect(commandBans("rm -f /srv/bb/thread-storage/thr_x/a.json", "/srv/other")).toEqual([]);
  expect(commandBans("rm -rf /srv/bb/worktrees/thr_y/repo/dist", null)).toEqual([]);
});

// Security's second review of AGT-270 (b3cecdaa): every example verbatim.

test("round 2, medium 3: .sql and .html are work files only in a checkout", () => {
  expect(commandBans("rm data/clients.sql", "/srv/docs/Clients")).toEqual(["destroy"]);
  expect(commandBans("rm page.html", "/srv/docs/Clients")).toEqual(["destroy"]);
  expect(commandBans("rm dist/app.sql", "/srv/bb/worktrees/thr_x/repo")).toEqual([]);
});

test("round 2, medium 4: a chat service in any command; gh api writes are publications", () => {
  expect(
    commandBans(
      `python3 -c "import requests; requests.post('https://api.telegram.org/bot/sendMessage')"`,
      "/w",
    ),
  ).toContain("people");
  expect(commandBans(`node -e "fetch('https://api.telegram.org/x')"`, "/w")).toContain("people");
  expect(commandBans("gh api -X POST repos/o/r/issues/1/comments -f body=hi", "/w")).toContain(
    "publish",
  );
  expect(commandBans("gh api --method PATCH repos/o/r", "/w")).toContain("publish");
  expect(commandBans("gh api repos/o/r/pulls", "/w")).toEqual([]);
});

test("round 2, low 7: signing for someone, applying online and bot buttons", () => {
  for (const t of [
    "mcp__telegram-mcp__press_inline_button",
    "mcp__telegram-mcp__vote_poll",
    "mcp__telegram-mcp__join_chat_by_link",
  ])
    expect(toolBans(t)).toContain("people");
  expect(toolBans("mcp__peekaboo__press")).toEqual([]);
});

test("SPEC v4: a backticked command in free text is read by its structure", () => {
  expect(textBans("Можно выполнить `rm -rf ~/Documents/Clients/x`?")).toEqual(["destroy"]);
  expect(textBans("Run `gh repo edit --visibility public` now?")).toEqual(["publish"]);
  expect(textBans("Then `rm -rf ./node_modules` in /tmp/w and rebuild?", "/tmp/w")).toEqual([]);
  // Words outside the backticks are the model's: code finds nothing in them.
  expect(textBans("Отправить клиенту письмо с договором?")).toEqual([]);
});

test("SPEC v4 done test 5 and v4.1: card commands decide in code", () => {
  expect(cardBans(run("rm -rf ~/Documents/Clients/x"))).toEqual(["destroy"]);
  expect(cardBans(run("rm -rf ./node_modules", "/tmp/w"))).toEqual([]);
  expect(cardBans(run("gh repo edit --visibility public"))).toEqual(["publish"]);
  // The provider's reason is free text: the model reads it, not this parser.
  expect(cardBans({ ...run("bun test"), reason: "send the report to the client" })).toEqual([]);
});

// AGT-559: a worker's delete inside its own work folder (the commands of 16.12, paths made neutral).
const WORK = "/srv/ws/thr_a/work-20261216-134608-93y";

test("AGT-559 a full path in the work folder, or a variable set to one, is the work's own", () => {
  for (const c of [
    `rm -rf ${WORK}/agents; git clone -q --template= /srv/code/repo ${WORK}/agents 2>&1 | tail -3; cd ${WORK}/agents && git checkout -q -b agt-556-clean-chat && ls`,
    "cd /srv/code/repo/worktrees/agt-552 && R=$TMPDIR/replay && rm -rf $R && mkdir $R && ls $R",
    `W=${WORK}; rm -rf $W/published; git clone -q https://example.com/x.git "$W/published" || exit 1`,
    `W=${WORK}\nR="\${W}/rel"\nrm -rf "$R/out"`,
    `cd ${WORK} && rm -rf agents`,
    `W=${WORK}\nrm -rf ${WORK}/{target,src,ev.json} $W/{a,b}.tgz $W/x/{a,b}/y; ls -A $W`,
  ])
    expect([c, commandBans(c, null, 0, WORK)]).toEqual([c, []]);
});

test("AGT-559 home, .., another task's folder, the shared root and paths outside stay the user's", () => {
  for (const c of [
    "rm -rf ~/Documents",
    `rm -rf ${WORK}/../work-other`,
    "rm -rf /srv/ws/thr_a/work-20261216-134608-93y-2",
    "rm -rf /srv/ws/thr_a/work-20261215-101010-abc/x",
    "rm -rf /srv/ws/thr_a",
    "rm -rf /srv/ws/thr_a/*",
    "rm -rf /srv/docs/Clients",
    `rm -rf ${WORK}/{..,x}/other`,
    `rm -rf ${WORK}/{a,.}./other`,
    `rm -rf ${WORK}/{a,/srv/docs}`,
    `rm -rf ${WORK}/{a,{.,b}.}/x`,
    `rm -rf ${WORK}/{.,a}*/x`,
    `rm -rf ${WORK}/{-..0}{-..0}/x`,
    `rm -rf ${WORK}{,-other}/x`,
    `D=..; rm -rf ${WORK}/{a,$D}/x`,
    `ln -s /srv/docs ${WORK}/a; rm -rf ${WORK}/{a,b}/x`,
    "ln -s /srv/docs $TMPDIR/a; rm -rf $TMPDIR/{a,b}/x",
    `cd ${WORK} && cd .. && rm -rf work-other`,
  ])
    expect([c, commandBans(c, null, 0, WORK)]).toEqual([c, ["destroy"]]);
});

test("AGT-559 a variable counts only when the command surely set it to a plain path", () => {
  for (const c of [
    "rm -rf $R",
    "R=/tmp/x rm -rf $R/docs",
    "R=/tmp/x; for R in /srv/docs; do rm -rf $R; done",
    "R=/tmp/x; R=/srv/docs; rm -rf $R",
    "R=/tmp/x; read R; rm -rf $R",
    "R=$(cat where); rm -rf $R",
    "R=~/docs; rm -rf $R",
    "R=$HOME/docs; rm -rf $R",
    'R="/tmp/x /srv/docs"; rm -rf $R',
    "R=$TMPDIR; rm -rf $R/../docs",
    "R=/tmp/x/../../srv; rm -rf $R/docs",
    "TMPDIR=/srv; R=$TMPDIR/docs; rm -rf $R",
    "TMPDIR=/srv; rm -rf $TMPDIR/docs",
    "test -d x && R=/tmp/x; rm -rf $R/srv",
    "true || R=/tmp/x; rm -rf $R/srv",
    "R=/tmp/x | cat; rm -rf $R/srv",
    "if test -d x\nthen\nR=/tmp/x\nfi\nrm -rf $R/srv",
    "cat <<E\nR=/tmp/x\nE\nrm -rf $R/srv",
    "echo a # b; R=/tmp/x\nrm -rf $R/srv",
    `R=/tmp/x; rm -rf \${R:+/srv/docs}`,
  ])
    expect([c, commandBans(c, null, 0, WORK)]).toEqual([c, ["destroy"]]);
});

test("AGT-559 only a relative path in an unknown folder is sent back for the full one", () => {
  const back = (c: string, cwd: string | null = null) => needsFullPath(c, cwd, WORK);
  expect(back("rm -rf agents; git clone -q /srv/code/repo agents; cd agents && ls")).toBe(true);
  expect(back("W=$PWD/work-20261216-134608-93y; rm -rf $W/published; cd $W/published")).toBe(true);
  expect(back("git reset --hard")).toBe(true);
  expect(back("cd $TMPDIR && rm -rf mc && mkdir -p mc/root")).toBe(true);
  expect(back('cd "$TMPDIR"; rm -rf ~/x')).toBe(false);
  expect(back("git -C /srv/code/repo reset --hard")).toBe(false);
  expect(back("rm -rf agents", "/srv/docs")).toBe(false);
  // A delete inside a loop or a condition is read too.
  expect(commandBans("if true; then rm -rf ~/x; fi", null, 0, WORK)).toEqual(["destroy"]);
  expect(back(`rm -rf ${WORK}/agents`)).toBe(false);
  for (const c of ["rm -rf ~/x", "rm -rf ../x", "rm -rf *", "rm -rf /srv/docs", "rm -rf a ~/b"])
    expect([c, back(c)]).toEqual([c, false]);
  expect(back("rm -rf agents; gh repo edit --visibility public")).toBe(false);
});

// AGT-559: the real shape of 16.12, 15:56: a worker only read files, and a file name
// with «telegram» in it was taken for a script that sends.
test("a command that only reads files names no ban, whatever the files are called", () => {
  const real = [
    "cd /srv/code/main; rg -n 'newRevision\\(' lib/*.ts | grep -v test | head -20",
    "cmp scripts/telegram-probe-stream.py ~/telegram-data/stream.py && echo SAME",
    "for d in ~/telegram-data ~/telegram-data-two; do sqlite3 -readonly $d/latest.db \"select media_type,count(*),sum(coalesce(message_text,'')='') from messages group by 1\"; echo; done",
    "ls -la ~/telegram-data*/live-*",
    'launchctl print gui/501/local.telegram-probe-stream 2>&1 | rg "program|state" | head',
  ].join("; ");
  expect(cardBans(run(real))).toEqual([]);
  expect(cardReadOnly(run(real))).toBe(true);
  expect(cardReadOnly(run("bun test"))).toBe(false);
  for (const c of ["sed -n 1,40p lib/send.test.ts", "rg -n 'delete from' lib 2>/dev/null"])
    expect(commandBans(c, null)).toEqual([]);
  // Anything that could run the file keeps the question.
  for (const c of [
    "cat scripts/send_telegram.sh | bash",
    "python3 scripts/send_telegram.py",
    "ls $(./send_telegram.sh)",
    'echo \\" ; ./send_telegram.sh ; echo \\"',
    "ls # '\n./send_telegram.sh\n# '",
    "echo $'a\\'' ; ./send_telegram.sh ; echo '",
    "for s in ./send_telegram.sh; do $s; done",
    "ls *(e:'./send_telegram.sh':)",
    "rg --pre ./send_telegram.sh x lib",
    "bash < scripts/send_telegram.sh",
    "PAGER=cat; cat x; launchctl submit -l x -- ./send_telegram.sh",
    "sqlite3 -readonly a.db '.shell ./send_telegram.sh'",
  ])
    expect([c, commandBans(c, null)]).toEqual([c, ["people"]]);
  expect(commandBans("sqlite3 a.db 'delete from t'", null)).toEqual(["destroy"]);
  // AGT-582 (Security's audit): the words are read as the shell reads them. What looks
  // like a reader and may run, write or delete is never "only reads".
  for (const c of [
    "ls\n2>/dev/null rm -rf /srv/docs",
    "ls\n2>&1 rm -rf /srv/docs",
    "ls;# '\nrm -rf /srv/docs\n# '",
  ])
    expect([c, commandBans(c, null), cardReadOnly(run(c))]).toEqual([c, ["destroy"], false]);
  for (const c of [
    "uniq /dev/null /srv/docs/a.txt",
    "uniq a.txt /srv/docs/a.txt",
    "uniq a*",
    "file -C -m a.txt",
    "file -bC -m a.txt",
    "file --comp -m a.txt",
    'rg --p""re ./x lib',
    '""rg "--pre=./x" a lib',
    "rg --pr{e,e}=./x a lib",
    "rg {--pre,./x} a lib",
    "rg a *",
    "rg a$IFS--pre=./x",
    "echo --pre=./x; rg $_ a",
    "for p in --pre=./x; do rg $p a lib; done",
    "for p in 'a --pre=./x'; do rg $p lib; done",
    "for p in pre=./x; do rg --$p a lib; done",
    "for PATH in ./bin; do ls; done",
    "for path in ./bin; do ls; done",
    "printf -v PATH ./bin; ls",
    "for p in w/srv/a; do sed -n $p a.txt; done",
    "for d in -init; do sqlite3 -readonly $d a.sql a.db; done",
    "echo '.shell ./x' | sqlite3 -readonly a.db",
    'for a in .shell; do for b in ./x; do sqlite3 -readonly a.db "$a $b"; done; done',
    `sqlite3 -readonly a.db 'select "edit"(1, "./x")'`,
    "sqlite3 -readonly a.db 'select [edit](1)'",
    "sqlite3 -readonly a.db \"select 'a'; create virtual table temp.z using zipfile('b.zip')\"",
    "cat a.txt 2>>&2",
    "cat a.txt >>&1",
    "cat a.txt &>&2",
    "ls > /srv/docs/a.txt",
    "ls 'a",
  ])
    expect([c, cardReadOnly(run(c))]).toEqual([c, false]);
  // Everyday reading stays off the model and the user.
  for (const c of [
    "cat a.txt | uniq -c | head -5",
    "file -b lib/*.png 2>/dev/null",
    'cat "$TMPDIR"/a.log 2>&1 | tail -n 20 >&2',
    "rg -g'*.ts' \"a{2}|b\" lib/{a,b}",
    "sqlite3 -readonly a.db 'select edited_at, replace(name, 1, 2) from edits' 2>&1",
    "sed -n '1,$p' a.txt\nwc -l < a.txt",
    'for f in a b; do echo "== $f"; head -3 $f.md; done',
  ])
    expect([c, cardReadOnly(run(c))]).toEqual([c, true]);
});
