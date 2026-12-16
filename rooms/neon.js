// neon: a synthwave night city seen from above. Dark wet street with a
// pulsing grid, rain rings and reflections; solid neon-edged roof blocks
// in pink, cyan and violet with flickering abstract signs.
module.exports = (h) => {
    // the viewer's type tag for a lib id (see type_tag_for in index.html),
    // so the street can tell WHICH colour of tower is next to it
    const tag = (id) => {
        const s = 'id:' + id
        let v = 2166136261
        for (let i = 0; i < s.length; i++) { v ^= s.charCodeAt(i); v = Math.imul(v, 16777619) }
        const f = (v >>> 0) / 4294967295
        return (f < 1e-6 ? 1e-6 : f).toFixed(9)
    }
    const PINK = 'vec3(1.0, 0.10, 0.52)', CYAN = 'vec3(0.05, 0.85, 1.0)', VIO = 'vec3(0.58, 0.22, 1.0)'

    const street = h.PRELUDE + `
const vec3 PINK = ${PINK};
const vec3 CYAN = ${CYAN};
const vec3 VIO  = ${VIO};
vec3 tc(int dx, int dy) {
    float n = nbr(dx, dy);
    if (abs(n - ${tag('tower_p')}) < 1e-6) return PINK;
    if (abs(n - ${tag('tower_c')}) < 1e-6) return CYAN;
    if (abs(n - ${tag('tower_v')}) < 1e-6) return VIO;
    return vec3(0.0);
}
// one expanding rain ring per cell, at a new spot each cycle
float ring(vec2 p, float sc, float t) {
    vec2 q = p * sc, c = floor(q), f = fract(q);
    float ph = t * (0.45 + 0.35 * h2(c + 3.1)) + h2(c) * 7.0;
    float cyc = floor(ph); ph = fract(ph);
    vec2 o = 0.3 + 0.4 * vec2(h2(c + cyc * 1.7), h2(c - cyc * 2.3 + 9.0));
    float d = length(f - o);
    return smoothstep(0.03, 0.0, abs(d - ph * 0.3)) * (1.0 - ph) * (1.0 - ph) * step(0.5, h2(c + cyc * 3.3 + 5.0)) * smoothstep(0.0, 0.2, ph);
}
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile; float t = u_time;
    float f = fbm2(p * 2.3);
    float wet = smoothstep(0.38, 0.62, f);
    vec3 col = mix(vec3(0.034, 0.030, 0.060), vec3(0.012, 0.014, 0.036), wet);
    col += 0.012 * (vn(p * 40.0) - 0.5);
    float rp = ring(p, 1.6, t) + ring(p + 7.3, 2.3, t * 1.2);

    // glowing grid, two cells to a tile, with a travelling pulse
    vec2 g = abs(fract(p + 0.5) - 0.5);
    float d = min(g.x, g.y);
    vec2 g2 = abs(fract(p) - 0.5);
    float line = smoothstep(0.022, 0.006, d) + 0.22 * smoothstep(0.012, 0.003, min(g2.x, g2.y));
    float halo = exp(-d * 22.0);
    float pulse = 0.5 + 0.5 * sin((p.x + p.y) * 0.9 - t * 1.7);
    pulse *= pulse;
    float sweep = pow(max(0.0, sin(p.x * 0.55 - p.y * 0.31 + t * 0.8)), 10.0);
    vec3 gc = mix(vec3(0.08, 0.70, 1.0), vec3(1.0, 0.12, 0.70),
                  0.5 + 0.5 * sin(p.x * 0.35 + p.y * 0.5 + t * 0.3));
    col += gc * (line * (0.24 + 0.50 * pulse + 0.5 * sweep) + halo * (0.05 + 0.13 * pulse + 0.14 * sweep));

    // towers reflected in the wet street
    float k = 1.9;
    vec3 refl = tc(0, -1) * exp(-uv.y * k) + tc(0, 1) * exp(-(1.0 - uv.y) * k)
              + tc(-1, 0) * exp(-uv.x * k) + tc(1, 0) * exp(-(1.0 - uv.x) * k);
    refl += 0.6 * (tc(-1, -1) * exp(-length(uv) * k) + tc(1, -1) * exp(-length(uv - vec2(1.0, 0.0)) * k)
                 + tc(-1, 1) * exp(-length(uv - vec2(0.0, 1.0)) * k) + tc(1, 1) * exp(-length(uv - 1.0) * k));
    float streak = 0.45 + 0.55 * vn(p * vec2(15.0, 5.0) + vec2(0.0, t * 0.7));
    float hum = 0.88 + 0.12 * sin(t * 5.0 + p.x * 0.7);
    col += refl * (0.34 + 0.40 * wet) * streak * hum;
    col += (vec3(0.22, 0.30, 0.50) + refl * 1.2 + gc * 0.25) * rp * 0.7;
    return vec4(col, 1.0);
}`

    const tower = (nc, ac) => h.PRELUDE + `
const vec3 NC = ${nc};
const vec3 AC = ${ac};
float edist(vec2 uv) {
    float L = uv.x, R = 1.0 - uv.x, U = uv.y, D = 1.0 - uv.y;
    float d = 1.0;
    if (!same(0, -1)) d = min(d, U);
    if (!same(0, 1)) d = min(d, D);
    if (!same(1, 0)) d = min(d, R);
    if (!same(-1, 0)) d = min(d, L);
    if (!same(-1, -1) && same(-1, 0) && same(0, -1)) d = min(d, max(L, U));
    if (!same(1, -1) && same(1, 0) && same(0, -1)) d = min(d, max(R, U));
    if (!same(-1, 1) && same(-1, 0) && same(0, 1)) d = min(d, max(L, D));
    if (!same(1, 1) && same(1, 0) && same(0, 1)) d = min(d, max(R, D));
    return d;
}
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile; float t = u_time;
    float d = edist(uv);
    float th = h2(u_tile + 0.37);
    float inner = smoothstep(0.15, 0.21, d);

    // the roof: dark panels, a few lit skylights
    vec3 col = mix(vec3(0.050, 0.038, 0.095), vec3(0.085, 0.055, 0.150), vn(p * 5.0)) + NC * 0.03;
    vec2 pg = abs(fract(p * 3.0) - 0.5);
    col *= 1.0 - 0.45 * smoothstep(0.455, 0.5, max(pg.x, pg.y));
    vec2 wc = floor(p * 6.0), wf = fract(p * 6.0);
    float wh = h2(wc + 11.0);
    float win = step(0.80, wh) * step(0.22, wf.x) * step(wf.x, 0.78) * step(0.30, wf.y) * step(wf.y, 0.70);
    float wfl = 0.55 + 0.45 * sin(t * (0.8 + wh * 3.0) + wh * 40.0);
    col += mix(NC, vec3(1.0, 0.80, 0.50), step(0.94, wh)) * win * wfl * 0.75 * inner * (th > 0.30 ? step(0.26, max(abs((wc.x + 0.5) / 6.0 - u_tile.x - 0.5), abs((wc.y + 0.5) / 6.0 - u_tile.y - 0.5))) : 1.0);
    col *= 0.55 + 0.45 * smoothstep(0.0, 0.05, d);

    // neon tube round the block, humming and now and then cutting out
    float fl = (0.88 + 0.12 * sin(t * 13.0 + p.x + p.y)) * (0.5 + 0.5 * step(0.10, vn(vec2(t * 7.0, NC.r * 31.0))));
    float a = abs(d - 0.10);
    col += NC * (smoothstep(0.036, 0.012, a) * 1.0 + exp(-a * 13.0) * 0.5 + exp(-d * 4.5) * 0.22) * fl;
    col += vec3(0.9) * smoothstep(0.013, 0.0, a) * fl;

    // an abstract sign on some roofs
    if (th > 0.30) {
        vec2 q = uv - 0.5;
        float kk = fract(th * 7.31);
        float sf = 0.35 + 0.65 * step(0.22, vn(vec2(t * 5.0 + th * 30.0, th * 90.0)));
        float glow = 0.0;
        if (kk < 0.25) {
            float s = abs(length(q) - 0.17 - 0.02 * sin(t * 2.0 + th * 9.0));
            glow = smoothstep(0.034, 0.012, s) + exp(-s * 18.0) * 0.4;
            glow += smoothstep(0.05, 0.03, length(q)) * (0.5 + 0.5 * sin(t * 4.0));
        } else if (kk < 0.5) {
            float y = -q.y - 0.03;
            float s = abs(max(abs(q.x) * 0.866 + y * 0.5, -y) - 0.11);
            glow = smoothstep(0.034, 0.012, s) + exp(-s * 18.0) * 0.4;
        } else if (kk < 0.75) {
            float bx = (q.x + 0.24) / 0.12;
            float bi = floor(bx);
            float hg = 0.08 + 0.26 * (0.5 + 0.5 * sin(t * 3.0 + bi * 1.9 + th * 20.0));
            float inb = step(0.0, bx) * step(bx, 4.0) * step(abs(fract(bx) - 0.5), 0.30);
            glow = inb * step(q.y, 0.19) * step(0.19 - hg, q.y);
        } else {
            float s = abs(abs(q.x) + abs(q.y) - 0.19);
            float s2 = abs(abs(q.x) + abs(q.y) - 0.08);
            glow = smoothstep(0.034, 0.012, s) + exp(-s * 18.0) * 0.4 + smoothstep(0.03, 0.01, s2) * (0.5 + 0.5 * sin(t * 3.0 + th * 5.0));
        }
        col += AC * glow * sf * inner;
    }
    return vec4(col, 1.0);
}`

    const MAP = [
        'PP.V...CCC',
        'PP.V...CCC',
        '..........',
        'VV....PP..',
        '..........',
        '..........',
        'CCC....VV.',
        'CCC....VV.',
        '......P...',
        'PP....P.CC',
    ]
    const ids = { P: 'tower_p', C: 'tower_c', V: 'tower_v' }
    return {
        lib: {
            street:  { src: street, kind: 'base' },
            tower_p: { src: tower(PINK, 'vec3(0.10, 0.95, 1.0)'), kind: 'base', walkable: false },
            tower_c: { src: tower(CYAN, 'vec3(1.0, 0.20, 0.65)'), kind: 'base', walkable: false },
            tower_v: { src: tower(VIO, 'vec3(1.0, 0.75, 0.20)'), kind: 'base', walkable: false },
        },
        fill: (x, y) => h.tile_ref(ids[MAP[y][x]] || 'street'),
        spawn: [5, 5],
    }
}
