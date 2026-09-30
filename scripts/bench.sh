#!/bin/bash
# usage: SIZE=2560x1440 scripts/bench.sh <label> "<extra url params>" [runs]
# Runs the GPU profiler bench N times; prints the per-section minimum.
label=$1; extra=$2; runs=${3:-3}
for r in $(seq 1 $runs); do
  npm run capture -- --presets=grazing --label=$label-r$r --size=${SIZE:-1280x800} --extra="bench=1&$extra" >/dev/null 2>&1
  grep '\[profile\] ms' $(ls -d captures/*$label-r$r | tail -1)/log.txt | sed 's/.*): //'
done | python -c "
import sys, collections
m = collections.defaultdict(lambda: 1e9)
for line in sys.stdin:
    for kv in line.strip().split(', '):
        k, v = kv.rsplit(' ', 1); m[k] = min(m[k], float(v))
tot = m.pop('total')
print(', '.join(f'{k} {v:.3f}' for k, v in sorted(m.items(), key=lambda x: -x[1])), f'| sum of mins {sum(m.values()):.3f} (min total {tot:.3f})')
"
