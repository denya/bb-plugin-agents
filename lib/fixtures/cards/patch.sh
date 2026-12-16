W=/srv/bb/workspaces/thr_a/work-a; D="$TMPDIR/copy-a"; cd "$W" && python3 - <<'EOF'
p='probe.ts'; s=open(p).read()
old='''    items = JSON.parse(readFileSync(`${root}/${slug}/items.json`, "utf8")).items ?? [];
  } catch { continue; }'''
new='''  } catch { continue; }
  try { items = JSON.parse(readFileSync(`${root}/${slug}/items.json`, "utf8")).items ?? []; } catch { items = []; }'''
assert old in s; s=s.replace(old,new)
old='''    const day = e.ts.slice(5, 10);'''
new='''    if (key.startsWith("first kind") && e.ts >= "2026-01-14") {
      const rest = base.slice(i + 1);
      const u = rest.findIndex((x: any) => x.kind === "user" && x.sender.kind === "user");
      const span = u < 0 ? rest : rest.slice(0, u);
      const r: any = span.find((x: any) => x.kind === "agent" && (x.target === "user" || !x.target) && !x.answers && !x.choice);
      console.log(`  recent: ${slug} ${e.id} ${e.ts.slice(5, 16)} len=${e.text.length} item=${!!item} reply=${r ? `${r.id} len=${r.text.length} root=${!!r.parent}` : "none"} userAfter=${u >= 0} after=${span.filter((x: any) => x.kind === "agent").map((x: any) => x.target).join(",")}`);
    }
    const day = e.ts.slice(5, 10);'''
assert old in s; s=s.replace(old,new); open(p,'w').write(s)
EOF
bun probe.ts "$D" 2026-01-09 2>&1 | tail -30; rm -rf "$D"; ls "$TMPDIR" | rg -c copy-a || echo "copies removed"