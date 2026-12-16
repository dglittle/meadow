// dunes: a desert at golden hour. Wind-rippled sand with long dune
// shadows and drifting shimmer, an oasis pool with a green fringe, two
// palms and a few sun-bleached rocks. The sun is low in the west.
module.exports = (h) => {
    const tag = (id) => {   // the viewer's type tag for a lib id (type_tag_for in index.html)
        const s = 'id:' + id
        let v = 2166136261
        for (let i = 0; i < s.length; i++) { v ^= s.charCodeAt(i); v = Math.imul(v, 16777619) }
        const f = (v >>> 0) / 4294967295
        return (f < 1e-6 ? 1e-6 : f).toFixed(9)
    }

    // the damp, green ground round the water: drawn by both the sand and
    // the pool from the world position, so it joins up across the tile edge
    const FRINGE = `
vec3 fringe(vec2 p) {
    float n = vn(p * 6.0 + 4.0);
    float b = vn(p * vec2(30.0, 22.0) + vec2(sin(u_time * 1.4 + p.y * 4.0 + p.x) * 0.25, 0.0));
    vec3 damp = vec3(0.50, 0.36, 0.20) * (0.88 + 0.24 * n);
    vec3 grs = mix(vec3(0.13, 0.33, 0.13), vec3(0.46, 0.66, 0.22), b);
    return mix(damp, grs, smoothstep(0.38, 0.58, n * 0.62 + b * 0.42));
}`

    const sand = h.PRELUDE + FRINGE + `
bool isp(int dx, int dy) { return abs(nbr(dx, dy) - ${tag('pool')}) < 1e-6; }
float pooldist(vec2 uv) {
    float d = 1.0;
    if (isp(0, -1)) d = min(d, uv.y);
    if (isp(0, 1)) d = min(d, 1.0 - uv.y);
    if (isp(-1, 0)) d = min(d, uv.x);
    if (isp(1, 0)) d = min(d, 1.0 - uv.x);
    if (isp(-1, -1)) d = min(d, length(uv));
    if (isp(1, -1)) d = min(d, length(uv - vec2(1.0, 0.0)));
    if (isp(-1, 1)) d = min(d, length(uv - vec2(0.0, 1.0)));
    if (isp(1, 1)) d = min(d, length(uv - 1.0));
    return d;
}
float dune(vec2 q) {
    float w = vn(q * 0.42 + 3.0);
    float s = 0.5 + 0.5 * sin(q.x * 1.15 + q.y * 0.5 + w * 5.5);
    return s * sqrt(s);
}
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile; float t = u_time;
    float hc = dune(p);
    float he = dune(p + vec2(0.16, 0.03));
    float hw = dune(p - vec2(0.55, 0.10));
    // rising to the east = facing the low western sun; higher ground to the west = in its shadow
    float lit = (he - hc) * 5.0;
    float sh = smoothstep(0.05, 0.45, hw - hc);
    float light = clamp(0.55 + lit - sh * 0.55, 0.0, 1.0);
    vec3 col = mix(vec3(0.66, 0.39, 0.29), vec3(0.93, 0.64, 0.30), smoothstep(0.0, 0.6, light));
    col = mix(col, vec3(1.0, 0.83, 0.48), smoothstep(0.55, 1.0, light));

    // wind ripples: lines on the world position, bent by the dunes, creeping downwind
    float rw = fbm2(p * 1.3);
    float rip = sin((p.x * 0.94 + p.y * 0.34) * 30.0 + rw * 13.0 + hc * 7.0 - t * 0.7);
    col *= 1.0 + (0.035 + 0.05 * light) * rip;

    // sand blowing across in thin streaks, and a few glints
    float st = fbm2(vec2(p.x * 1.4 - t * 0.6, p.y * 7.0 + rw * 3.0));
    col += vec3(1.0, 0.88, 0.60) * smoothstep(0.58, 0.80, st) * 0.13;
    vec2 sc = floor(p * 44.0);
    float sp = h2(sc);
    col += vec3(1.0, 0.95, 0.75) * step(0.985, sp) * pow(0.5 + 0.5 * sin(t * 2.5 + sp * 400.0), 6.0) * 0.35 * light;

    float pd = pooldist(uv);
    if (pd < 0.6) {
        float m = smoothstep(0.46, 0.10, pd + (vn(p * 5.0) - 0.5) * 0.26);
        col = mix(col, fringe(p), m);
    }
    return vec4(col, 1.0);
}`

    const pool = h.PRELUDE + FRINGE + `
// distance in from the bank, with the outer corners rounded off
float wdist(vec2 uv) {
    bool lx = uv.x < 0.5, ly = uv.y < 0.5;
    float ex = lx ? uv.x : 1.0 - uv.x, ey = ly ? uv.y : 1.0 - uv.y;
    bool ax = lx ? same(-1, 0) : same(1, 0);
    bool ay = ly ? same(0, -1) : same(0, 1);
    bool ad = lx ? (ly ? same(-1, -1) : same(-1, 1)) : (ly ? same(1, -1) : same(1, 1));
    if (ax && ay) return ad ? 0.5 : min(0.5, length(vec2(ex, ey)));
    if (ax) return ey;
    if (ay) return ex;
    return 0.5 - length(max(vec2(0.5) - vec2(ex, ey), 0.0));
}
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile; float t = u_time;
    float s = wdist(uv) + (vn(p * 4.0) - 0.5) * 0.11;
    float lap = 0.012 * sin(t * 1.3 + p.x * 4.0 + p.y * 3.0);
    float line = 0.13 + lap;
    vec3 bank = fringe(p) * (0.80 + 0.20 * smoothstep(0.12, 0.0, s));
    // water: pale turquoise shallows to deep teal
    float k = smoothstep(line, 0.5, s + (fbm2(p * 1.7) - 0.5) * 0.12);
    vec3 col = mix(vec3(0.36, 0.86, 0.74), vec3(0.02, 0.37, 0.46), k);
    vec2 q = p + 0.35 * vec2(vn(p * 1.7 + t * 0.13), vn(p * 1.7 - t * 0.11 + 5.0));
    float c = abs(sin(q.x * 6.3 + t * 0.5)) + abs(sin((q.x * 0.39 + q.y * 0.92) * 6.3 + t * 0.37))
            + abs(sin((q.y * 0.75 - q.x * 0.66) * 6.3 - t * 0.31));
    c = pow(max(1.0 - c / 3.0, 0.0), 4.0);
    col += vec3(0.55, 0.95, 0.80) * c * (0.55 - 0.30 * k);
    // the low sun on the wavelets
    float gl = vn(p * vec2(9.0, 24.0) + vec2(t * 0.7, -t * 0.35));
    col += vec3(1.0, 0.82, 0.45) * smoothstep(0.74, 0.95, gl) * 0.38;
    float foam = smoothstep(0.035, 0.0, abs(s - line - 0.02)) * (0.55 + 0.25 * sin(t * 1.3 + p.x * 7.0));
    col = mix(col, vec3(0.95, 1.0, 0.92), foam);
    col = mix(bank, col, smoothstep(line - 0.012, line + 0.012, s));
    return vec4(col, 1.0);
}`

    // palm: 3 x 3 box, the anchor tile is the bottom middle; x in -1.5..1.5, y in -3..0
    const palm = h.PRELUDE + `
float seg(vec2 p, vec2 a, vec2 b, out float tt) {
    vec2 ab = b - a;
    tt = clamp(dot(p - a, ab) / dot(ab, ab), 0.0, 1.0);
    return length(p - a - tt * ab);
}
vec4 user_main(vec2 uv) {
    vec2 p = vec2((uv.x - 0.5) * 3.0, (uv.y - 1.0) * 3.0);
    float t = u_time, sd = h2(u_tile + 1.3), tt;
    float sway = 0.05 * sin(t * 0.9 + sd * 6.0) + 0.02 * sin(t * 2.3 + sd * 9.0);
    vec2 root = vec2(0.0, -0.32);
    vec2 mid = vec2(-0.16 + sd * 0.14, -1.05);
    vec2 top = vec2(0.10 + sway, -1.72 - sd * 0.12);
    vec3 col = vec3(0.0); float al = 0.0;

    // long soft shadow thrown east
    vec2 sc = vec2(1.02 + sway * 0.6, -0.56);
    float s1 = seg(p, root, sc, tt);
    float shd = smoothstep(0.06, 0.02, s1) * 0.8;
    vec2 e = p - sc;
    float ang = atan(e.y, e.x);
    shd = max(shd, smoothstep(0.10, -0.06, length(e * vec2(1.0, 1.5)) - 0.40 * (0.55 + 0.45 * abs(cos(ang * 3.5 + sd * 4.0 + sway * 3.0)))));
    col = vec3(0.30, 0.13, 0.14); al = shd * 0.42;

    // trunk, in two bent pieces
    float d1 = seg(p, root, mid, tt); float a1 = tt * 0.5;
    float d2 = seg(p, mid, top, tt); float a2 = 0.5 + tt * 0.5;
    float dt = d1, at = a1; if (d2 < d1) { dt = d2; at = a2; }
    float w = mix(0.085, 0.05, at);
    float tm = smoothstep(w, w - 0.02, dt);
    vec3 tcol = mix(vec3(0.36, 0.21, 0.12), vec3(0.74, 0.50, 0.26), 0.5 + 0.5 * sin(at * 60.0));
    tcol *= 0.75 + 0.5 * smoothstep(0.03, -0.05, (p.x - mix(root.x, top.x, at)));
    col = mix(col, tcol, tm); al = max(al, tm);

    // fronds
    for (int i = 0; i < 7; i++) {
        float fi = float(i);
        float a = fi * 0.898 + sd * 3.0 + 0.3;
        vec2 dir = vec2(cos(a), sin(a) * 0.72);
        float len = 0.66 + 0.16 * h2(vec2(fi, sd * 7.0));
        float sw = sway * (1.0 + 0.6 * sin(fi * 2.1));
        vec2 m = top + dir * len * 0.55 + vec2(sw, -0.10);
        vec2 tip = top + dir * len + vec2(sw * 2.0, 0.24);
        float ta, tb;
        float da = seg(p, top, m, ta), db = seg(p, m, tip, tb);
        float dd = da, along = ta * 0.55;
        if (db < da) { dd = db; along = 0.55 + tb * 0.45; }
        float fw = 0.105 * sin(3.1416 * clamp(along * 0.93 + 0.07, 0.0, 1.0)) * (0.55 + 0.45 * abs(sin(along * 30.0)));
        float fm = smoothstep(fw, fw - 0.025, dd) * step(0.001, along);
        vec3 fc = mix(vec3(0.10, 0.34, 0.16), vec3(0.50, 0.70, 0.20), along);
        fc = mix(fc, vec3(0.98, 0.80, 0.35), 0.35 * smoothstep(0.2, -0.6, dir.x) * along);
        fc *= 0.72 + 0.28 * smoothstep(fw * 0.25, 0.0, dd) + 0.10 * sin(fi * 1.7);
        col = mix(col, fc, fm); al = max(al, fm);
    }
    float nut = smoothstep(0.075, 0.05, min(length(p - top - vec2(-0.05, 0.05)), length(p - top - vec2(0.06, 0.07))));
    col = mix(col, vec3(0.30, 0.17, 0.08), nut); al = max(al, nut);
    return vec4(col, al);
}`

    // rock: 3 x 1 box so its shadow can reach east; x in -1.5..1.5, y in -0.5..0.5
    const rock = h.PRELUDE + `
vec4 user_main(vec2 uv) {
    vec2 p = vec2((uv.x - 0.5) * 3.0, uv.y - 0.5);
    float sd = h2(u_tile + 2.7);
    vec3 col = vec3(0.30, 0.13, 0.14); float al = 0.0;
    for (int i = 0; i < 2; i++) {
        float fi = float(i);
        vec2 c = i == 0 ? vec2(-0.06, 0.0) : vec2(0.30 + sd * 0.08, 0.27);
        float R = i == 0 ? 0.24 + 0.06 * sd : 0.10;
        vec2 q = p - c;
        vec2 e = (q - vec2(R * 1.9, R * 0.25)) / vec2(R * 2.6, R * 0.80);
        al = max(al, smoothstep(1.0, 0.35, length(e)) * 0.42);
    }
    for (int i = 0; i < 2; i++) {
        float fi = float(i);
        vec2 c = i == 0 ? vec2(-0.06, 0.0) : vec2(0.30 + sd * 0.08, 0.27);
        float R = i == 0 ? 0.24 + 0.06 * sd : 0.10;
        vec2 q = p - c;
        float r = R * (0.78 + 0.34 * vn(normalize(q + 1e-4) * 1.7 + sd * 20.0 + fi * 5.0));
        float m = smoothstep(r, r - 0.025, length(q * vec2(1.0, 1.25)));
        float facet = floor(vn(q * 9.0 + sd * 30.0) * 3.0) / 3.0;
        float lt = clamp(0.55 - q.x / R * 0.45 - q.y / R * 0.30 + facet * 0.35 - 0.15, 0.0, 1.0);
        vec3 rc = mix(vec3(0.46, 0.31, 0.29), vec3(0.98, 0.90, 0.72), lt);
        rc = mix(rc, vec3(1.0, 0.80, 0.50), 0.25 * smoothstep(0.6, 1.0, lt));
        col = mix(col, rc, m); al = max(al, m);
    }
    return vec4(col, al);
}`

    const MAP = [
        '..........',
        '..r..WW...',
        '....WWWW..',
        '...p.WWWp.',
        '..........',
        '..........',
        '........r.',
        '.r........',
        '......r...',
        '..........',
    ]
    return {
        lib: {
            sand: { src: sand, kind: 'base' },
            pool: { src: pool, kind: 'base', walkable: false },
            palm: { src: palm, kind: 'overlay', box: [3, 3], obstacle_radius: 0.18 },
            rock: { src: rock, kind: 'overlay', box: [3, 1], obstacle_radius: 0.25 },
        },
        fill: (x, y) => {
            const c = MAP[y][x]
            if (c === 'W') return h.tile_ref('pool')
            if (c === 'p') return h.tile_ref('sand', 'palm')
            if (c === 'r') return h.tile_ref('sand', 'rock')
            return h.tile_ref('sand')
        },
        spawn: [4, 5],
    }
}
