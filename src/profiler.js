// GPU time per section of the frame, from WebGL2 timer queries
// (EXT_disjoint_timer_query_webgl2). Sections are a timeline: mark(label)
// ends the running section and starts the next (timer queries can't nest);
// mark(null) ends the frame's last one. Results arrive a few frames late and
// are averaged per label (exponential, ~30 frames). Without the extension,
// `available` is false and the fallback is CPU timing around gl.finish
// (see benchFrame in main.js).

export function createProfiler(gl) {
  const ext = gl.getExtension('EXT_disjoint_timer_query_webgl2');
  const pending = [];          // { label, query } in submission order
  const pool = [];
  const avg = new Map();       // label -> ms (EMA)
  const frameSums = new Map(); // label -> ms, for the frame being collected
  let running = null;          // { label, query }
  const cpuAvg = new Map();    // label -> ms of CPU time between marks (EMA)
  let cpuLabel = null;
  let cpuStart = 0;
  let enabled = !!ext;
  let framesDone = 0;

  function begin(label) {
    if (!enabled || !label) return;
    const query = pool.pop() || gl.createQuery();
    gl.beginQuery(ext.TIME_ELAPSED_EXT, query);
    running = { label, query };
  }

  function mark(label) {
    if (!enabled) return;
    const t = performance.now();
    if (cpuLabel) {
      const a = cpuAvg.get(cpuLabel);
      cpuAvg.set(cpuLabel, a === undefined ? t - cpuStart : a + (t - cpuStart - a) / 30);
    }
    cpuLabel = label;
    cpuStart = t;
    if (running) {
      gl.endQuery(ext.TIME_ELAPSED_EXT);
      pending.push(running);
      running = null;
    }
    begin(label);
  }

  // Call once per frame, after mark(null): harvests finished queries. A
  // frame is complete when its 'frame-end' sentinel resolves.
  function endFrame() {
    if (!enabled) return;
    pending.push({ label: '__frame', query: null });
    const disjoint = gl.getParameter(ext.GPU_DISJOINT_EXT);
    while (pending.length) {
      const p = pending[0];
      if (p.query) {
        if (!gl.getQueryParameter(p.query, gl.QUERY_RESULT_AVAILABLE)) break;
        const ns = gl.getQueryParameter(p.query, gl.QUERY_RESULT);
        if (!disjoint) frameSums.set(p.label, (frameSums.get(p.label) || 0) + ns / 1e6);
        pool.push(p.query);
      } else {
        // End of a frame's sections: fold its sums into the averages.
        let total = 0;
        for (const [label, ms] of frameSums) {
          const a = avg.get(label);
          avg.set(label, a === undefined ? ms : a + (ms - a) / 30);
          total += ms;
        }
        if (frameSums.size) {
          const a = avg.get('total');
          avg.set('total', a === undefined ? total : a + (total - a) / 30);
          framesDone++;
        }
        frameSums.clear();
      }
      pending.shift();
    }
  }

  function table() {
    const rows = [...avg.entries()].filter(([l]) => l !== 'total').sort((a, b) => b[1] - a[1]);
    rows.push(['total', avg.get('total') || 0]);
    return rows.map(([l, ms]) => `${l} ${ms.toFixed(3)}`).join(', ');
  }

  function cpuTable() {
    return [...cpuAvg.entries()].sort((a, b) => b[1] - a[1]).map(([l, ms]) => `${l} ${ms.toFixed(3)}`).join(', ');
  }

  return {
    available: !!ext,
    get enabled() { return enabled; },
    set enabled(v) { enabled = v && !!ext; if (!enabled) running = null; },
    get frames() { return framesDone; },
    mark,
    endFrame,
    table,
    cpuTable,
    averages: avg,
  };
}
