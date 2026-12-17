S=/private/tmp/agents-501/srv-code-repo-main/session-1/scratchpad
python3 - <<'E'
p='/srv/code/repo/main/.dev/done.md';s=open(p).read()
n='''### ABC-78: mail probes judged mail by sender and subject alone
- pushed to the private origin through the full gate (2171/2171 tests). Beta installed. Not in the public repository.
- Cause: the mail service answers without the preview, and the missing key was read as an empty text.
- Live: an inserted test mail (not sent, trashed after) woke the routine in under a minute.
- Left: a queued mail deleted in the mailbox is retried every minute.

'''
a='### ABC-74'
assert s.count(a)==1
open(p,'w').write(s.replace(a,n+a))
E
cat > $TMPDIR/c.md <<'E'
VERDICT: ok
**Исправлено, работает в бете.** Ответы клиентов снова будят рутину.

- **Причина:** почта перестала отдавать фрагмент текста в том формате, который запрашивала проба.
- **Проверка вживую:** тестовое письмо без отправки разбудило рутину меньше чем за минуту, потом убрано в корзину.
- **Осталось:** удалённое из почты письмо в очереди проверяется каждую минуту; другим письмам не мешает.

В публичный репозиторий не выкладывал.
E
bb tasks comment ABC-78 --body-file $TMPDIR/c.md | head -3; bb tasks update ABC-78 --status in_review | head -3
rm -rf $S/*; rm -f $TMPDIR/c.md $TMPDIR/data.txt $TMPDIR/fix.patch; git status -sb | head -3; git -C /srv/code/repo/main status -sb | head -3
