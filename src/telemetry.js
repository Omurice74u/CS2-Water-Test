// Telemetry: how the sim's shaders are reacting, read straight off the GPU
// (the state targets are float textures, so these are the shaders' own
// numbers, not colours on screen). Sampled every `period` seconds into a
// ring buffer (the last 2 minutes, alongside the input history), shown in an
// on-screen console (` toggles it), and copied with the input history (H).
//
// Per sample:
//   film   mean, max, area covered (> 0.05), area piled past full cover (> 1)
//   foam   mean, max;  silt  mean, max (g/m^3);  air (entrained) mean, max
//   flow   rms and max surface speed (m/s);  q  max turbulence (m^2/s^2)
//   leg    at the wading leg (if one is in the water): film, foam, silt,
//          speed, q there, and the leg's own speed
export function createTelemetry(sim, { period = 0.25, keep = 120 } = {}) {
  const w = sim.width;
  const h = sim.height;
  const tr = new Float32Array(w * h * 4);
  const cl = new Float32Array(w * h * 4);
  const ae = new Float32Array(w * h * 4);
  const st = new Float32Array(w * h * 4);
  const mk = new Float32Array(w * h * 4);
  const log = [];
  let last = -1;

  function read(rt, buf) {
    sim.renderer.readRenderTargetPixels(rt, 0, 0, w, h, buf);
  }

  function sample(t) {
    read(sim.transportRead, tr);
    read(sim.clutterRead, cl);
    read(sim.aerationRead, ae);
    read(sim.read, st);
    read(sim.forcing, mk);
    let n = 0;
    let film = 0, filmMax = 0, filmArea = 0, filmPiled = 0;
    let foam = 0, foamMax = 0, silt = 0, siltMax = 0, air = 0, airMax = 0;
    let u2 = 0, uMax = 0, qMax = 0;
    for (let i = 0; i < w * h; i++) {
      if (mk[i * 4 + 1] < 0.5) continue;
      n++;
      const g = tr[i * 4 + 2];
      film += g; filmMax = Math.max(filmMax, g);
      if (g > 0.05) filmArea++;
      if (g > 1) filmPiled++;
      const f = tr[i * 4 + 3];
      foam += f; foamMax = Math.max(foamMax, f);
      const s = cl[i * 4];
      silt += s; siltMax = Math.max(siltMax, s);
      const a = ae[i * 4] + ae[i * 4 + 3];
      air += a; airMax = Math.max(airMax, a);
      const v2 = tr[i * 4] ** 2 + tr[i * 4 + 1] ** 2;
      u2 += v2; uMax = Math.max(uMax, v2);
      qMax = Math.max(qMax, st[i * 4 + 2]);
    }
    const r = (x, d = 4) => +x.toFixed(d);
    const s = {
      t: r(t, 2),
      film: r(film / n), filmMax: r(filmMax, 3), filmArea: r(filmArea / n, 3), filmPiled: r(filmPiled / n, 3),
      foam: r(foam / n), foamMax: r(foamMax, 3), silt: r(silt / n, 2), siltMax: r(siltMax, 1),
      air: r(air / n, 5), airMax: r(airMax, 3), flowRms: r(Math.sqrt(u2 / n), 4), flowMax: r(Math.sqrt(uMax), 3), qMax: r(qMax, 5),
    };
    // At the leg.
    const leg = [...sim.pressure.values()].find((p) => !p.lifting);
    if (leg) {
      const i = Math.min(w - 1, Math.max(0, Math.floor(leg.pos[0] / sim.poolSize.x * w)));
      const j = Math.min(h - 1, Math.max(0, Math.floor(leg.pos[1] / sim.poolSize.y * h)));
      const k = (j * w + i) * 4;
      s.leg = {
        x: r(leg.pos[0] - sim.poolSize.x / 2, 2), z: r(leg.pos[1] - sim.poolSize.y / 2, 2),
        speed: r(Math.hypot(leg.vel[0], leg.vel[1]), 2),
        film: r(tr[k + 2], 3), foam: r(tr[k + 3], 3), silt: r(cl[k], 1),
        flow: r(Math.hypot(tr[k], tr[k + 1]), 3), q: r(st[k + 2], 4),
      };
    }
    return s;
  }

  // Call once per frame with the time in seconds.
  function tick(t) {
    if (t - last < period) return null;
    last = t;
    const s = sample(t);
    log.push(s);
    while (log.length && t - log[0].t > keep) log.shift();
    if (panel.style.display !== 'none') render(s);
    return s;
  }

  // Console panel.
  const panel = document.createElement('pre');
  panel.id = 'telemetry';
  Object.assign(panel.style, {
    position: 'fixed', left: '12px', bottom: '12px', margin: '0', padding: '8px 10px', display: 'none',
    background: 'rgba(0,0,0,0.72)', color: '#cfe', font: '11px/1.35 monospace', zIndex: 20, pointerEvents: 'none',
    whiteSpace: 'pre', maxHeight: '45vh', overflow: 'hidden',
  });
  document.body.appendChild(panel);
  const fmt = (s) => {
    const lines = [
      `t ${s.t.toFixed(2)} s   (\` hides, H copies inputs + this log)`,
      `film  mean ${s.film.toFixed(4)}  max ${s.filmMax.toFixed(2)}  area ${(s.filmArea * 100).toFixed(1)}%  piled>1 ${(s.filmPiled * 100).toFixed(1)}%`,
      `foam  mean ${s.foam.toFixed(4)}  max ${s.foamMax.toFixed(3)}    air mean ${s.air.toFixed(5)} max ${s.airMax.toFixed(3)}`,
      `silt  mean ${s.silt.toFixed(2)}  max ${s.siltMax.toFixed(1)} g/m3`,
      `flow  rms ${(s.flowRms * 100).toFixed(2)} cm/s  max ${(s.flowMax * 100).toFixed(1)} cm/s   q max ${s.qMax.toFixed(4)}`,
      s.leg ? `leg   (${s.leg.x}, ${s.leg.z}) ${s.leg.speed} m/s | film ${s.leg.film} foam ${s.leg.foam} silt ${s.leg.silt} flow ${s.leg.flow} q ${s.leg.q}` : 'leg   (not in the water)',
    ];
    return lines.join('\n');
  };
  function render(s) { panel.textContent = fmt(s); }
  function toggle() {
    panel.style.display = panel.style.display === 'none' ? 'block' : 'none';
    if (log.length) render(log[log.length - 1]);
  }

  return { tick, sample, log, toggle, panel };
}
