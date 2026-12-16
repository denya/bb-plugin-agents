P=$TMPDIR/probe; python3 - <<'E'
import os
p=os.environ['TMPDIR']+'/probe/p.ts'; s=open(p).read()
s=s.replace('import(R+"one.ts")','import(R+"one.ts"); const { second }=await import(R+"two.ts")',1)
s=s.replace('const a=(e:any)','const b={map:new Map(t.map((x:any)=>[x.id,x])) as any}; const a=(e:any)',1)
open(p,'w').write(s)
E
bun $P/p.ts | grep -v '^first\|SECOND'; rm -rf $P