mkdir -p "$TMPDIR/rev/mut" && cd "$TMPDIR/rev" && rm -rf mut && cp -R new mut && for t in test_cards test_rules; do cp old/tests/$t.py mut/tests/oldv_$t.py; done && cd mut && python3 -m unittest discover -s tests | tail -5
bb tasks comment ABC-12 --body-file $TMPDIR/c.md; rm -rf $TMPDIR/d8* $TMPDIR/c.md $BB_THREAD_STORAGE/phone.png; git status -sb | head -3
