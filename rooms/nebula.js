// nebula: a glass floor over deep space. A galaxy turns slowly under the
// middle of the room, star layers drift at different speeds beneath the
// panes, a lit walkway rings the galaxy and runs out to the four gates.
module.exports = (h) => {
    // the view through the floor, shared by every ground shader
    const SPACE = h.PRELUDE + `
vec3 space(vec2 p, float t) {
    vec2 l = mod(p, 10.0) - vec2(5.0);
    float r = length(l);
    float a = atan(l.y, l.x) + t * 0.06;
    float n = fbm2(p * 0.45 + vec2(t * 0.015, -t * 0.01));
    vec3 col = vec3(0.012, 0.008, 0.045)
             + vec3(0.42, 0.07, 0.50) * pow(n, 2.2) * 1.5
             + vec3(0.00, 0.26, 0.36) * pow(1.0 - n, 2.6);
    // galaxy: two spiral arms, turning
    vec2 rc = r * vec2(cos(a), sin(a));
    float d = fbm2(rc * 1.3 + 3.7);
    float sw = a * 2.0 - 4.2 * log(r + 0.35);
    float arm = pow(0.5 + 0.5 * cos(sw + (d - 0.5) * 2.5), 2.0);
    float fall = exp(-r * 0.43) * smoothstep(5.0, 3.0, r);
    float g = fall * (0.22 + 1.35 * arm) * (0.45 + d);
    vec3 gc = mix(vec3(0.22, 0.45, 1.0), vec3(1.0, 0.32, 0.72), smoothstep(0.35, 0.65, d));
    gc = mix(gc, vec3(1.0, 0.80, 0.52), exp(-r * 0.9));
    col += gc * g * 0.85 + vec3(1.0, 0.85, 0.62) * exp(-r * r * 4.0) * 0.25;
    // two star layers drifting at different speeds
    for (int i = 0; i < 2; i++) {
        float fi = float(i);
        vec2 sp = p * (4.0 + fi * 3.5) + vec2(t * (0.05 + 0.16 * fi), t * 0.05 * fi) + fi * 31.0;
        vec2 id = floor(sp);
        float hs = h2(id);
        vec2 o = (vec2(h2(id + 3.1), h2(id + 7.7)) - 0.5) * 0.6;
        float tw = 0.55 + 0.45 * sin(t * (1.5 + 4.0 * hs) + hs * 40.0);
        float s = smoothstep(0.17, 0.0, length(fract(sp) - 0.5 - o));
        col += mix(vec3(0.65, 0.78, 1.0), vec3(1.0, 0.85, 0.65), fract(hs * 9.0)) * step(0.72, hs) * s * s * tw * (1.1 - 0.35 * fi);
    }
    return col;
}
`
    const GLASS = SPACE + `
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    vec3 col = space(p, u_time) * 0.95 + vec3(0.006, 0.012, 0.03);
    float e = min(min(uv.x, 1.0 - uv.x), min(uv.y, 1.0 - uv.y));
    col += vec3(0.16, 0.34, 0.50) * smoothstep(0.035, 0.0, e) * 0.45;
    // a sheen that sweeps over the panes now and then
    float sweep = pow(0.5 + 0.5 * sin((p.x + p.y) * 0.9 - u_time * 0.5), 24.0);
    col += vec3(0.10, 0.16, 0.24) * sweep * (0.4 + 0.6 * smoothstep(0.5, 0.0, e));
    // the bright star at the heart of the galaxy, with slowly turning rays
    vec2 q = mod(p, 10.0) - 5.0;
    float d = length(q);
    if (d < 1.6) {
        float ca = cos(u_time * 0.2), sa = sin(u_time * 0.2);
        vec2 r = vec2(ca * q.x - sa * q.y, sa * q.x + ca * q.y);
        float rays = exp(-abs(r.x) * 38.0) + exp(-abs(r.y) * 38.0);
        vec2 r2 = vec2(r.x + r.y, r.x - r.y) * 0.7071;
        rays += 0.5 * (exp(-abs(r2.x) * 55.0) + exp(-abs(r2.y) * 55.0)) * smoothstep(0.7, 0.1, d);
        float s = (exp(-d * d * 140.0) * 1.4 + 0.02 / (d + 0.03) * 0.4 + rays * 0.8)
                * smoothstep(1.5, 0.2, d) * (0.85 + 0.15 * sin(u_time * 2.3));
        col += vec3(1.0, 0.93, 0.80) * s;
    }
    return vec4(col, 1.0);
}`
    const WALK = SPACE + `
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    vec2 l = mod(u_tile + 0.5, 10.0);
    float t = u_time;
    vec3 col = space(p, t) * 0.50 + vec3(0.03, 0.06, 0.13);
    // distance to the nearest side that is not walkway (room borders do not count)
    float e = 1.0;
    float L = uv.x, R = 1.0 - uv.x, U = uv.y, D = 1.0 - uv.y;
    bool n_ = same(0, -1) || l.y < 1.0, s_ = same(0, 1) || l.y > 9.0;
    bool w_ = same(-1, 0) || l.x < 1.0, e_ = same(1, 0) || l.x > 9.0;
    if (!n_) e = min(e, U);
    if (!s_) e = min(e, D);
    if (!w_) e = min(e, L);
    if (!e_) e = min(e, R);
    if (n_ && w_ && !same(-1, -1) && l.y > 1.0 && l.x > 1.0) e = min(e, length(vec2(L, U)));
    if (n_ && e_ && !same( 1, -1) && l.y > 1.0 && l.x < 9.0) e = min(e, length(vec2(R, U)));
    if (s_ && w_ && !same(-1,  1) && l.y < 9.0 && l.x > 1.0) e = min(e, length(vec2(L, D)));
    if (s_ && e_ && !same( 1,  1) && l.y < 9.0 && l.x < 9.0) e = min(e, length(vec2(R, D)));
    float pulse = 0.72 + 0.28 * sin((p.x + p.y) * 3.0 - t * 2.2);
    col += vec3(0.15, 0.80, 1.0) * exp(-e * 11.0) * pulse * 0.9;
    col += vec3(0.75, 0.95, 1.0) * smoothstep(0.045, 0.02, e);
    // runway lights down the middle
    float dot_ = smoothstep(0.085, 0.03, length(uv - 0.5));
    col += vec3(1.0, 0.72, 0.35) * dot_ * (0.35 + 0.65 * pow(0.5 + 0.5 * sin((p.x + p.y) * 1.2 - t * 2.0), 3.0));
    return vec4(col, 1.0);
}`
    const VOID = SPACE + `
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    float t = u_time;
    float eb = edge_blend(uv);
    // a missing pane: a dark well with a slow swirl and a warning rim
    float n = fbm2(p * 2.0 + vec2(t * 0.1, -t * 0.07));
    vec3 col = vec3(0.004, 0.002, 0.012) + vec3(0.10, 0.02, 0.14) * pow(n, 3.0);
    float stripe = smoothstep(0.35, 0.5, abs(fract((p.x - p.y) * 2.0 + t * 0.15) - 0.5) * 2.0 - 0.1);
    col += vec3(1.0, 0.22, 0.38) * pow(eb, 2.5) * (0.55 + 0.45 * stripe) * (0.8 + 0.2 * sin(t * 1.7));
    col += vec3(1.0, 0.75, 0.7) * smoothstep(0.93, 1.0, eb) * 0.6;
    return vec4(col, 1.0);
}`
    const walk = (x, y) => {
        const mid = (v) => v === 4 || v === 5
        if (mid(x) && (y <= 2 || y >= 7)) return true          // north and south spurs
        if (mid(y) && (x <= 2 || x >= 7)) return true          // west and east spurs
        const ring = (v) => v >= 2 && v <= 7
        return ring(x) && ring(y) && (x === 2 || x === 7 || y === 2 || y === 7)
    }
    const hole = (x, y) => {
        const cx = Math.min(x, 9 - x), cy = Math.min(y, 9 - y)
        return cx + cy <= 1
    }
    return {
        lib: {
            glass: { src: GLASS, kind: 'base' },
            walk:  { src: WALK,  kind: 'base' },
            hole:  { src: VOID,  kind: 'base', walkable: false },
        },
        fill: (x, y) => {
            if (hole(x, y)) return h.tile_ref('hole')
            return h.tile_ref(walk(x, y) ? 'walk' : 'glass')
        },
        spawn: [4, 7],
    }
}
