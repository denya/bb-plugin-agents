cd /srv/code/repo/main && python3 - <<'E'
f=".dev/done.md"; s=open(f).read()
a="### ABC-72"; assert s.count(a)==1
s=s.replace(a,'''### ABC-59: a delete after `cd`
- pushed through the full gate. Beta installed.

'''+a); open(f,"w").write(s)
E
C="$TMPDIR/abc59c.md"; cat > "$C" <<'E'
Обе формы работают. Бета установлена.

**Теперь решает агент:**
- удаление после перехода в свою временную папку: `cd "$TMPDIR/x" && rm -rf y`, также с `|| exit 1`;
- удаление в хранилище своего треда: `$BB_THREAD_STORAGE/файл`.

**По-прежнему идёт пользователю:** чужие файлы, которые сначала перенесли в свою папку через `mv`.
E
bb tasks comment ABC-59 --body-file "$C" 2>&1 | tail -1; bb tasks update ABC-59 --status in_review 2>&1 | tail -1; rm "$C"; rm -rf "$TMPDIR/abc59w"; ls "$TMPDIR" | grep -c abc59; git status -sb | head -3; git log --oneline -1 origin/main
