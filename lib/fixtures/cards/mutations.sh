set -e; S="$TMPDIR/copy-b/mut"; rm -rf "$S"; mkdir -p "$S"; SRC=/srv/bb/thread-storage/thr_b/tool-copy
run() { # name, sed-expr
  rm -rf "$S/w"; mkdir -p "$S/w/tools/demo/src" "$S/w/tests"
  cp "$SRC/tests/test_demo.py" "$S/w/tests/"; [ -f "$SRC/tests/__init__.py" ] && cp "$SRC/tests/__init__.py" "$S/w/tests/" || true
  sed -E "$2" "$SRC/tools/demo/src/demo.py" > "$S/w/tools/demo/src/demo.py"
  if cmp -s "$SRC/tools/demo/src/demo.py" "$S/w/tools/demo/src/demo.py"; then echo "$1: MUTATION NOT APPLIED"; return; fi
  (cd "$S/w" && python3 -m unittest tests.test_demo >/dev/null 2>&1 && echo "$1: tests PASS (gap)" || echo "$1: tests FAIL (caught)")
}
head -20 "$SRC/tests/test_demo.py" | rg -n "import|path" 
run "size cap back to 10" 's/^MAX_SIZE = 10_000/MAX_SIZE = 10/'
run "width 5 -> 500" 's/5 \* 1024 \* 1024/500 * 1024 * 1024/'
run "name sent as typed" 's/names.append\(\{"name": str\(name\)/names.append({"name": raw/'
run "always send the list" 's/\*\*\(\{"names": names\} if names else \{\}\)/"names": names/'
run "drop the --sample flag" 's/^    d.add_argument\("--sample".*$/    pass/'
run "error detail removed" 's/f"\{e\}: \{text\}" if text else str\(e\)/str(e)/'
run "digest ignores names" 's/digest = total\(body, \[f\["sum"\] for f in names\]\)/digest = total(body, [])/'
run "names sorted not ordered" 's/for name in names:/for name in sorted(names, reverse=True):/'
run "MAX_NAMES 20 -> 200" 's/^MAX_NAMES = 20/MAX_NAMES = 200/'
echo ---; cd /srv/bb/worktrees/thr_b/main && rg -n "first again|once more|second part|third part" lib/*.test.ts | head -12