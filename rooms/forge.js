// forge: a volcanic forge. A ring of flowing lava circles a white-hot crucible;
// cracked basalt pulses with heat; a cooled obsidian causeway crosses it all.
// Everything is laid out in room coordinates (q in 0..10), so the river is a
// smooth curve rather than a staircase of tiles.
module.exports = (h) => {
    const COMMON = h.PRELUDE + `
vec2 rq(vec2 uv) { return uv * u_box_size + mod(u_tile, 10.0); }
mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
// black -> deep red -> orange -> white-hot
vec3 heat(float t) {
    return vec3(smoothstep(0.0, 0.45, t), smoothstep(0.3, 0.9, t) * 0.82, smoothstep(0.72, 1.15, t) * 0.9);
}
float embers(vec2 q) {
    float e = 0.0;
    for (int i = 0; i < 2; i++) {
        float fi = float(i);
        vec2 g = q * (2.0 + fi * 1.3) + vec2(sin(u_time * 0.6 + q.y * 1.7 + fi * 2.0) * 0.22, u_time * (0.45 + 0.25 * fi));
        vec2 id = floor(g), f = fract(g) - 0.5;
        float hh = h2(id + fi * 7.3);
        vec2 o = (vec2(hh, fract(hh * 31.7)) - 0.5) * 0.6;
        float tw = 0.5 + 0.5 * sin(u_time * 3.0 + hh * 40.0);
        e += smoothstep(0.075, 0.0, length(f - o)) * step(0.5, hh) * tw;
    }
    return e;
}
vec3 ground(vec2 q) {
    vec2 c = q - 5.0;
    float r = length(c), a = atan(c.y, c.x), t = u_time;
    float n = fbm2(q * 2.2);
    // basalt
    vec3 col = vec3(0.095, 0.08, 0.095) * (0.4 + 1.2 * n);
    col += vec3(0.04, 0.05, 0.08) * pow(vn(q * 7.0 + n * 3.0), 4.0);
    // lava ring and the crucible pool, as distances (negative = molten)
    float R = 3.3 + 0.10 * sin(3.0 * a + 1.0) + 0.06 * sin(7.0 * a);
    float w = 0.36 + 0.05 * sin(5.0 * a + 2.0);
    float dr = abs(r - R) - w;
    float dp = r - 0.78;
    float d = min(dr, dp) + (n - 0.5) * 0.2;
    // cracks: where two noise fields cross their mid level
    vec2 vq = q * 1.5 + (n - 0.5) * 0.7, vi = floor(vq), vf = fract(vq);
    float f1 = 9.0, f2 = 9.0;
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
        vec2 o = vec2(float(i), float(j));
        float hh = h2(vi + o);
        float dv = length(o + vec2(hh, fract(hh * 57.3)) - vf);
        if (dv < f1) { f2 = f1; f1 = dv; } else if (dv < f2) f2 = dv;
    }
    float m = (f2 - f1) * 0.5;
    float pulse = 0.5 + 0.5 * sin(t * 1.6 - r * 1.7 + n * 5.0);
    float near = exp(-max(d, 0.0) * 1.1);
    float gm = clamp(smoothstep(0.45, 0.7, vn(q * 0.8 + 9.0)) * 0.6 + near * near * 1.1, 0.0, 1.1);
    col *= 0.75 + 0.3 * f1;
    col *= 1.0 - 0.75 * smoothstep(0.05, 0.0, m);
    col += (heat(0.35 + 0.6 * pulse) * smoothstep(0.022, 0.0, m)
          + vec3(0.9, 0.12, 0.02) * smoothstep(0.12, 0.0, m) * (0.1 + 0.3 * pulse)) * gm * (0.35 + 0.65 * pulse);
    // banks lit by the lava
    col += vec3(1.0, 0.22, 0.03) * exp(-max(d, 0.0) * 6.0) * 0.55;
    if (d < 0.05) {
        bool pool = dp < dr;
        float sp = pool ? 0.45 : 0.13;
        float f = fbm2(rot(t * sp) * c * 1.9);
        float g = vn(rot(t * sp * 1.7) * c * 5.0);
        float depth = clamp(-d / 0.3, 0.0, 1.0);
        float T = 0.48 + 0.3 * depth + 0.5 * (f - 0.5) + 0.2 * (g - 0.5) + 0.05 * sin(t * 2.0 + r * 4.0);
        float floe = smoothstep(0.55, 0.6, f);
        float seam = smoothstep(0.07, 0.0, abs(f - 0.545));
        vec3 lv = heat(T);
        lv = mix(lv, vec3(0.10, 0.02, 0.015) + vec3(0.25, 0.03, 0.0) * g, floe);
        lv += vec3(1.0, 0.85, 0.55) * seam * 0.8;
        if (pool) lv = mix(lv, vec3(1.0, 0.94, 0.78), smoothstep(0.8, 0.0, r) * 0.75);
        col = mix(col, lv, smoothstep(0.05, -0.03, d));
    }
    return col;
}
// the obsidian causeway: a cross of two-tile arms and a plaza round the crucible
vec3 paved(vec3 col, vec2 q) {
    vec2 c = q - 5.0, ac = abs(c);
    float arm = min(ac.x, ac.y) - 0.8;
    vec2 pz = ac - 1.55;
    float plaza = length(max(pz, 0.0)) + min(max(pz.x, pz.y), 0.0) - 0.35;
    float dd = max(min(arm, plaza), 1.0 - length(c));
    vec2 s = q * 2.0; s.x += 0.5 * mod(floor(s.y), 2.0);
    vec2 sf = fract(s);
    float joint = min(min(sf.x, 1.0 - sf.x), min(sf.y, 1.0 - sf.y));
    float hh = h2(floor(s));
    vec3 ob = vec3(0.03, 0.03, 0.045) + vec3(0.05, 0.065, 0.11) * pow(vn(q * vec2(2.0, 7.0) + hh * 9.0), 3.0);
    ob += vec3(0.035, 0.012, 0.0) * hh;
    float jp = 0.3 + 0.25 * sin(u_time * 1.6 - length(c) * 1.7);
    ob = mix(vec3(0.85, 0.2, 0.03) * jp, ob, smoothstep(0.0, 0.06, joint));
    ob += vec3(1.0, 0.42, 0.08) * smoothstep(0.07, 0.0, abs(dd + 0.05)) * 0.55;
    return mix(col, ob, smoothstep(0.02, -0.02, dd));
}
`
    const BASALT = COMMON + `
vec4 user_main(vec2 uv) {
    vec2 q = rq(uv);
    vec3 col = ground(q);
    col += vec3(1.0, 0.6, 0.2) * embers(q);
    return vec4(col, 1.0);
}`
    const PAVED = COMMON + `
vec4 user_main(vec2 uv) {
    vec2 q = rq(uv);
    vec3 col = paved(ground(q), q);
    col += vec3(1.0, 0.6, 0.2) * embers(q);
    return vec4(col, 1.0);
}`
    // The heart of the forge: a cluster of glowing crystal shards standing in
    // the crucible. Box is 3x3 anchored at tile (5,5): it covers room x 4..7,
    // y 3..6, so the room centre (5,5) is at box point (1,2).
    const CRYSTAL = h.PRELUDE + `
float shard(vec2 p, vec2 a, vec2 b, float w, out float x, out float s) {
    vec2 ab = b - a; float L = length(ab); vec2 u = ab / L;
    s = dot(p - a, u) / L; x = dot(p - a, vec2(-u.y, u.x));
    float prof = w * min(1.0, min(s * 5.0 + 0.55, (1.0 - s) * 2.6));
    return max(abs(x) - prof, max(-s, s - 1.0) * L);
}
vec3 facet(float d, float x, float s, float w, float ph) {
    float t = u_time;
    float side = x < 0.0 ? 1.0 : 0.55;
    float core = clamp(-d / (w * 0.9), 0.0, 1.0);
    float band = 0.5 + 0.5 * sin(s * 13.0 - t * 2.4 + ph);
    float beat = 0.82 + 0.18 * sin(t * 1.6 + ph);
    float T = 0.5 + 0.75 * sqrt(core) * side * beat + 0.18 * band - 0.15 * s;
    vec3 c = vec3(1.0, smoothstep(0.3, 0.9, T) * 0.95, smoothstep(0.7, 1.15, T) * 0.85);
    return mix(vec3(0.45, 0.04, 0.0), c, smoothstep(0.0, -0.025, d));
}
vec4 user_main(vec2 uv) {
    vec2 p = uv * 3.0;
    float x, s;
    vec3 col = vec3(0.0); float al = 0.0;
    // soft light on the ground round the base, and a column of glow
    float gl = exp(-length((p - vec2(1.0, 1.75)) * vec2(1.5, 0.95)) * 2.3);
    col = vec3(1.0, 0.5, 0.12); al = gl * (0.55 + 0.12 * sin(u_time * 1.6));
    float d = shard(p, vec2(0.86, 2.18), vec2(0.50, 1.25), 0.15, x, s);
    if (d < 0.0) { col = facet(d, x, s, 0.15, 1.0); al = 1.0; }
    d = shard(p, vec2(1.16, 2.2), vec2(1.52, 1.08), 0.16, x, s);
    if (d < 0.0) { col = facet(d, x, s, 0.16, 2.5); al = 1.0; }
    d = shard(p, vec2(1.0, 2.26), vec2(1.03, 0.42), 0.25, x, s);
    if (d < 0.0) { col = facet(d, x, s, 0.25, 0.0); al = 1.0; }
    return vec4(col, clamp(al, 0.0, 1.0));
}`
    const kind = (x, y) => {
        if (x >= 4 && x <= 5 && y >= 4 && y <= 5) return 'lava'          // the crucible
        if (x === 4 || x === 5 || y === 4 || y === 5) return 'obsidian'  // causeway
        const cx = x + 0.5 - 5, cy = y + 0.5 - 5
        if (Math.max(Math.abs(cx), Math.abs(cy)) < 2) return 'obsidian'  // plaza
        if (Math.abs(Math.hypot(cx, cy) - 3.3) < 0.7) return 'lava'      // the ring
        return 'basalt'
    }
    return {
        lib: {
            basalt:   { src: BASALT, kind: 'base' },
            lava:     { src: PAVED, kind: 'base', walkable: false },
            obsidian: { src: PAVED, kind: 'base' },
            crystal:  { src: CRYSTAL, kind: 'overlay', box: [3, 3] },
        },
        fill: (x, y) => (x === 5 && y === 5) ? h.tile_ref('lava', 'crystal') : h.tile_ref(kind(x, y)),
        spawn: [4, 7],
    }
}
