// garden: a flower garden. Wind-combed grass with daisies and drifting petals,
// swaying flower beds in three colours, a stepping-stone path between the
// gates, and a koi pond (solid) with ripples and lily pads.
module.exports = (h) => {
    // The lawn is one function of world position, used by the grass, under the
    // stepping stones and on the pond's bank, so all three meet without seams.
    const LAWN = h.PRELUDE + `
float gust(vec2 p) { return vn(p * 0.5 + vec2(-u_time * 0.42, u_time * 0.13)); }

vec3 lawn(vec2 p) {
    float t = u_time;
    float g = gust(p);
    float big = fbm2(p * 0.8 + 4.0);
    // blades: fine streaks that lean with the gust
    vec2 bp = vec2(p.x * 34.0 + p.y * 9.0 + g * 5.0, p.y * 7.0 - g * 1.5);
    float blades = vn(bp);
    float blades2 = vn(bp * vec2(0.45, 0.6) + 17.0);
    vec3 col = mix(vec3(0.20, 0.56, 0.18), vec3(0.46, 0.80, 0.25), big);
    col = mix(col, vec3(0.62, 0.86, 0.30), smoothstep(0.55, 0.95, blades) * 0.45);
    col *= 0.80 + 0.28 * blades2;
    // wind: silver-green waves rolling through
    float wave = smoothstep(0.45, 0.8, g);
    col = mix(col, vec3(0.74, 0.92, 0.46), wave * 0.3 * (0.5 + blades));
    col *= 1.0 - 0.14 * smoothstep(0.5, 0.2, g);
    // daisies and buttercups
    vec2 c = floor(p * 4.0), f = fract(p * 4.0);
    float r = h2(c + 31.0);
    if (r > 0.88) {
        vec2 o = 0.25 + 0.5 * vec2(h2(c + 1.0), h2(c + 2.0));
        o.x += (g - 0.5) * 0.12;
        float d = length(f - o);
        vec3 pet = r > 0.955 ? vec3(1.0, 0.86, 0.2) : vec3(1.0, 1.0, 0.96);
        col = mix(col, pet, smoothstep(0.11, 0.07, d));
        col = mix(col, vec3(0.98, 0.7, 0.1), smoothstep(0.045, 0.025, d));
    }
    // petals blowing across
    vec2 q = p * 0.9 + vec2(t * 0.5, -t * 0.14);
    vec2 pc = floor(q), pf = fract(q);
    float pr = h2(pc + 77.0);
    if (pr > 0.6) {
        vec2 o = 0.25 + 0.5 * vec2(h2(pc + 5.0), h2(pc + 6.0));
        o += 0.12 * vec2(sin(t * 1.7 + pr * 40.0), cos(t * 1.3 + pr * 30.0));
        float a = t * (1.0 + pr) + pr * 20.0;
        vec2 d = pf - o;
        d = vec2(d.x * cos(a) - d.y * sin(a), d.x * sin(a) + d.y * cos(a));
        float flip = 0.45 + 0.55 * abs(sin(t * 2.3 + pr * 9.0));
        float e = length(d * vec2(1.0, 1.0 / flip) * 17.0);
        float sh = length((pf - o - vec2(0.04, 0.055)) * 16.0);
        col *= 1.0 - 0.2 * smoothstep(1.0, 0.5, sh);
        col = mix(col, mix(vec3(1.0, 0.6, 0.76), vec3(1.0, 0.86, 0.9), pr), smoothstep(1.0, 0.75, e));
    }
    return col;
}
`
    const grass = LAWN + `
vec4 user_main(vec2 uv) { return vec4(lawn(uv + u_tile), 1.0); }`

    // Stepping stones: one big flagstone and a small one per tile, set in the lawn.
    const path = LAWN + `
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    vec3 col = lawn(p);
    for (int i = 0; i < 2; i++) {
        float fi = float(i);
        vec2 c = i == 0 ? 0.5 + 0.12 * (vec2(h2(u_tile + 3.0), h2(u_tile + 8.0)) - 0.5)
                        : vec2(0.14 + 0.72 * step(0.5, h2(u_tile + 5.0)), 0.13 + 0.74 * step(0.5, h2(u_tile + 6.0)));
        float R = i == 0 ? 0.33 : 0.09;
        vec2 d = uv - c;
        float ang = atan(d.y, d.x);
        float wob = 1.0 + 0.1 * sin(ang * 3.0 + h2(u_tile + fi) * 6.3) + 0.06 * sin(ang * 5.0 + h2(u_tile + 9.0 + fi) * 6.3);
        float r = length(d) / (R * wob);
        // shadow and worn grass around the stone
        col *= 1.0 - 0.35 * smoothstep(1.3, 0.95, length(d - vec2(0.02, 0.035)) / (R * wob));
        float n = fbm2(p * 7.0 + fi * 5.0);
        vec3 st = mix(vec3(0.60, 0.57, 0.52), vec3(0.86, 0.82, 0.72), n);
        st += (h2(floor(p * 70.0)) - 0.5) * 0.06;
        st *= 1.0 - 0.22 * smoothstep(0.6, 1.0, r) * smoothstep(-0.5, 0.8, (d.x + d.y) / R);
        st += 0.10 * smoothstep(0.6, 1.0, r) * smoothstep(0.5, -0.8, (d.x + d.y) / R);
        // moss creeping in
        st = mix(st, vec3(0.35, 0.58, 0.25), smoothstep(0.62, 0.8, fbm2(p * 5.0 + 20.0)) * 0.7);
        col = mix(col, st, smoothstep(1.0, 0.93, r));
    }
    return vec4(col, 1.0);
}`

    // Koi pond: bank of lawn and wet stones, green-gold water, rain-ring ripples, koi.
    const pond = LAWN + `
float sidew(bool sm, float d) { return sm ? 0.0 : clamp(1.0 - d * 2.0, 0.0, 1.0); }
float cornw(bool df, vec2 d) { return df ? clamp(1.0 - length(d) * 2.0, 0.0, 1.0) : 0.0; }
float inner(vec2 uv, vec2 p) {
    float L = uv.x, R = 1.0 - uv.x, U = uv.y, D = 1.0 - uv.y;
    bool n = same(0, -1), s = same(0, 1), e = same(1, 0), w = same(-1, 0);
    float ex = max(sidew(w, L), sidew(e, R)), ey = max(sidew(n, U), sidew(s, D));
    float m = min(length(vec2(ex, ey)), 1.0);
    m = max(m, cornw(!same(-1, -1) && w && n, vec2(L, U)));
    m = max(m, cornw(!same(1, -1) && e && n, vec2(R, U)));
    m = max(m, cornw(!same(-1, 1) && w && s, vec2(L, D)));
    m = max(m, cornw(!same(1, 1) && e && s, vec2(R, D)));
    float i = 1.0 - m;
    return i + (fbm2(p * 2.0 + 5.0) - 0.47) * 0.5 * smoothstep(0.0, 0.25, i);
}
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    float t = u_time;
    float k = inner(uv, p);
    float w = smoothstep(0.24, 0.3, k);
    float dp = smoothstep(0.26, 0.95, k);
    vec3 col = lawn(p);
    vec2 pc = floor(p * 9.0), pf = fract(p * 9.0);
    float peb = smoothstep(0.42, 0.3, length(pf - 0.5 - 0.2 * (vec2(h2(pc), h2(pc + 3.0)) - 0.5)));
    vec3 rock = mix(vec3(0.45, 0.43, 0.4), vec3(0.8, 0.77, 0.7), h2(pc + 9.0)) * (0.75 + 0.35 * (1.0 - pf.y));
    vec3 bank = mix(vec3(0.25, 0.2, 0.12), rock, peb);
    col = mix(col, bank, smoothstep(0.1, 0.17, k));
    vec3 wc = mix(vec3(0.34, 0.72, 0.6), vec3(0.04, 0.32, 0.38), dp);
    wc += vec3(0.1, 0.16, 0.08) * (fbm2(p * 2.0 + vec2(t * 0.06, 0.0)) - 0.5);
    for (int j = -1; j <= 1; j++) for (int i = -1; i <= 1; i++) {
        if (!same(i, j)) continue;
        vec2 tl = u_tile + vec2(float(i), float(j));
        float r = h2(tl + 50.0);
        float dirn = r > 0.5 ? 1.0 : -1.0;
        float a = dirn * t * (0.35 + 0.3 * r) + r * 40.0;
        vec2 rad = vec2(0.5 + 0.3 * h2(tl + 2.0), 0.35 + 0.3 * h2(tl + 4.0));
        vec2 c = tl + 0.5 + rad * vec2(cos(a), sin(a));
        vec2 fw = normalize(vec2(-sin(a) * rad.x, cos(a) * rad.y)) * dirn;
        vec2 d = p - c;
        vec2 l = vec2(dot(d, fw), dot(d, vec2(-fw.y, fw.x)));
        l.y += 0.03 * sin(t * 5.0 + r * 9.0 - l.x * 14.0) * smoothstep(0.1, -0.2, l.x);
        float wd = 0.055 * smoothstep(-0.26, -0.02, l.x) * smoothstep(0.17, 0.05, l.x) + 0.03 * smoothstep(-0.14, -0.27, l.x) * step(-0.27, l.x);
        float body = smoothstep(0.012, -0.012, abs(l.y) - wd) * step(abs(l.x + 0.05), 0.225);
        float pat = vn(l * 22.0 + r * 99.0);
        vec3 kc = r < 0.3 ? vec3(1.0, 0.96, 0.9) : vec3(1.0, 0.45, 0.08);
        kc = mix(kc, r > 0.65 ? vec3(1.0, 0.97, 0.92) : vec3(0.9, 0.16, 0.08), smoothstep(0.5, 0.6, pat));
        kc *= 0.8 + 0.3 * smoothstep(0.05, 0.0, abs(l.y));
        wc = mix(wc, mix(kc, wc, 0.25), body * smoothstep(0.3, 0.5, k));
    }
    float rip = 0.0;
    vec2 rc = floor(p * 0.8), rf = fract(p * 0.8);
    for (int i = 0; i < 2; i++) {
        float fi = float(i);
        float tt = t * (0.22 + 0.1 * h2(rc + fi)) + h2(rc + 7.0 + fi);
        float ph = fract(tt), life = floor(tt);
        vec2 o = 0.25 + 0.5 * vec2(h2(rc + life + fi * 3.0), h2(rc + life * 1.7 + 11.0));
        float d = length(rf - o) / 0.8 - ph * 0.42;
        rip += sin(d * 60.0) * smoothstep(0.08, 0.0, abs(d)) * (1.0 - ph);
    }
    wc += vec3(0.5, 0.6, 0.5) * rip * 0.4;
    float sh = vn(p * 3.0 + vec2(t * 0.3, t * 0.2)) * vn(p * 4.3 - vec2(t * 0.25, -t * 0.3));
    wc += vec3(0.5, 0.6, 0.55) * smoothstep(0.3, 0.6, sh) * 0.35;
    wc *= 1.0 - 0.3 * smoothstep(0.42, 0.3, k);
    col = mix(col, wc, w);
    return vec4(col, 1.0);
}`

    // Lily pads: a notched leaf and a smaller one, with a lotus on some. One tile.
    const lily = h.PRELUDE + `
float th(float k) { return fract(sin(dot(u_tile, vec2(12.9898, 78.233)) + k * 3.1) * 43758.5453); }
vec4 user_main(vec2 uv) {
    vec3 col = vec3(0.0); float al = 0.0;
    vec2 bob = 0.012 * vec2(sin(u_time * 0.8 + th(1.0) * 6.0), cos(u_time * 0.6 + th(2.0) * 6.0));
    for (int i = 0; i < 2; i++) {
        float fi = float(i);
        vec2 c = (i == 0 ? vec2(0.4, 0.55) : vec2(0.74, 0.26)) + 0.08 * (vec2(th(fi + 3.0), th(fi + 5.0)) - 0.5) + bob * (1.0 + fi);
        float R = i == 0 ? 0.27 : 0.15;
        vec2 d = uv - c;
        float r = length(d) / R;
        float ang = atan(d.y, d.x) + th(fi + 7.0) * 6.28;
        float notch = smoothstep(0.12, 0.2, abs(sin(ang * 0.5)) + (1.0 - r) * 0.15);
        float a = smoothstep(1.0, 0.93, r) * notch;
        vec3 leaf = mix(vec3(0.16, 0.5, 0.2), vec3(0.45, 0.78, 0.3), r);
        leaf *= 0.88 + 0.12 * cos(ang * 9.0);
        leaf = mix(leaf, vec3(0.75, 0.9, 0.45), smoothstep(0.85, 1.0, r) * 0.5);
        if (a > al) { al = a; col = leaf; }
        // shadow in the water
        float s = smoothstep(1.15, 0.9, length(d - vec2(0.02, 0.03)) / R) * 0.3;
        if (s > al) { al = s; col = vec3(0.0, 0.1, 0.12); }
    }
    if (th(9.0) > 0.35) {
        vec2 d = uv - vec2(0.4, 0.55) - bob;
        float r = length(d) / 0.13, ang = atan(d.y, d.x);
        float pet = 0.6 + 0.4 * abs(cos(ang * 3.5 + 0.4));
        float pet2 = 0.35 + 0.3 * abs(cos(ang * 3.5 + 1.6));
        float a = smoothstep(pet, pet - 0.12, r);
        vec3 fc = mix(vec3(1.0, 0.55, 0.75), vec3(1.0, 0.93, 0.96), smoothstep(0.2, 1.0, r));
        fc = mix(fc, vec3(1.0, 0.8, 0.88), smoothstep(pet2, pet2 - 0.1, r));
        fc = mix(fc, vec3(1.0, 0.8, 0.2), smoothstep(0.24, 0.15, r));
        col = mix(col, fc, a); al = max(al, a);
    }
    return vec4(col, al);
}`

    // A flower bed: leafy mound and nine swaying blooms; box 2x2 so blooms can
    // lean past the tile. It thins out around a walker so they stay visible.
    const flowers = (c1, c2, eye, petals) => h.PRELUDE + `
float gust(vec2 p) { return vn(p * 0.5 + vec2(-u_time * 0.42, u_time * 0.13)); }
vec4 user_main(vec2 uv) {
    vec2 wp = u_tile + uv * u_box_size;
    vec2 an = u_tile + vec2(0.5, 1.0);                  // anchor tile's corner
    vec2 p = wp - an;                                   // 0..1 across the anchor tile
    float g = gust(wp);
    vec2 lean = vec2(0.09, 0.03) * (g - 0.5) * 2.0 + 0.012 * vec2(sin(u_time * 2.1 + wp.x * 5.0), cos(u_time * 1.7 + wp.y * 4.0));
    // foliage
    float fo = fbm2(wp * 6.0);
    vec3 col = mix(vec3(0.08, 0.36, 0.13), vec3(0.3, 0.64, 0.22), vn(wp * 17.0 + g * 2.0));
    col *= 0.75 + 0.5 * fo;
    // blooms on a jittered 3x3 grid
    float best = 9.0; vec2 bd = vec2(0.0); float bid = 0.0, br = 1.0;
    for (int j = 0; j < 3; j++) for (int i = 0; i < 3; i++) {
        vec2 id = vec2(float(i), float(j));
        vec2 hs = vec2(h2(an + id * 1.7), h2(an + id * 2.3 + 4.0));
        vec2 c = (id + 0.5 + (hs - 0.5) * 0.8) * vec2(0.333, 0.29) + lean * (0.6 + 0.8 * hs.x);
        float R = 0.115 + 0.05 * hs.y;
        vec2 d = p - c;
        float r = length(d) / R;
        if (r < best) { best = r; bd = d; bid = hs.x * 7.0 + hs.y; br = R; }
    }
    float ang = atan(bd.y, bd.x) + bid * 3.0;
    float pet = 0.72 + 0.28 * cos(ang * ${petals});
    float a = smoothstep(pet, pet - 0.14, best);
    float tone = fract(bid * 3.7);
    vec3 fc = mix(${c1}, ${c2}, tone);
    fc *= 0.72 + 0.4 * smoothstep(0.1, 0.9, best) + 0.12 * cos(ang * ${petals});
    fc = mix(fc, ${eye}, smoothstep(0.3, 0.2, best));
    // soft shadow of the bloom on the leaves
    col *= 1.0 - 0.35 * smoothstep(1.3, 0.8, length(bd - vec2(0.02, 0.03)) / br);
    col = mix(col, fc, a);
    float al = max(a, smoothstep(1.75, 1.25, best + (fo - 0.5) * 1.1));
    float near = smoothstep(0.28, 0.62, length(wp - u_nearest_user));
    return vec4(col, al * mix(0.22, 1.0, near));
}`

    const MAP = [
        'vv..PP.rrr',
        'v.y.P.WWW.',
        '..yyP.WLWW',
        '.rr.PPWWLy',
        'PPPPPPP.yy',
        '.....P.PPP',
        '.yy.rPP.vv',
        'vv..rrP..v',
        'v..y..P.rr',
        '..yyPPP..r',
    ]
    const BED = { r: 'bed_rose', y: 'bed_gold', v: 'bed_violet' }
    // strip comments and indentation so every shader stays well under the size cap
    const tidy = (lib) => { for (const k in lib) lib[k].src = lib[k].src.replace(/\/\/[^\n]*/g, '').replace(/\n\s+/g, '\n'); return lib }
    return {
        lib: tidy({
            grass: { src: grass, kind: 'base' },
            path: { src: path, kind: 'base' },
            pond: { src: pond, kind: 'base', walkable: false },
            lily: { src: lily, kind: 'overlay' },
            bed_rose: { src: flowers('vec3(1.0, 0.25, 0.4)', 'vec3(1.0, 0.55, 0.65)', 'vec3(1.0, 0.85, 0.3)', '5.0'), kind: 'overlay', box: [2, 2] },
            bed_gold: { src: flowers('vec3(1.0, 0.78, 0.1)', 'vec3(1.0, 0.5, 0.1)', 'vec3(0.45, 0.22, 0.05)', '8.0'), kind: 'overlay', box: [2, 2] },
            bed_violet: { src: flowers('vec3(0.6, 0.38, 1.0)', 'vec3(0.86, 0.6, 1.0)', 'vec3(1.0, 0.95, 0.6)', '6.0'), kind: 'overlay', box: [2, 2] },
        }),
        fill: (x, y) => {
            const ch = MAP[y][x]
            if (ch === 'P') return h.tile_ref('path')
            if (ch === 'W') return h.tile_ref('pond')
            if (ch === 'L') return h.tile_ref('pond', 'lily')
            return BED[ch] ? h.tile_ref('grass', BED[ch]) : h.tile_ref('grass')
        },
        spawn: [5, 5],
    }
}
