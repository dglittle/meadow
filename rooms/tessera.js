// tessera: a living mosaic. A counter-turning kaleidoscope rosette in the
// middle, four processional paths to the gates, and two kinds of floor in the
// quadrants: woven truchet strapwork whose tiles turn in place, and tumbling
// blocks whose colours cycle outward. Jewel tones, gold lines.
// Everything is drawn in room coordinates (q in 0..10) so patterns run
// straight through the tile edges.
module.exports = (h) => {
    const COMMON = h.PRELUDE + `
vec2 rq(vec2 uv) { return uv * u_box_size + mod(u_tile, 10.0); }
mat2 rot(float a) { float c = cos(a), s = sin(a); return mat2(c, -s, s, c); }
vec3 jw(float i) {
    i = mod(i, 4.0);
    return i < 1.0 ? vec3(0.05, 0.14, 0.46) : i < 2.0 ? vec3(0.02, 0.36, 0.28)
         : i < 3.0 ? vec3(0.30, 0.09, 0.46) : vec3(0.52, 0.04, 0.14);
}
vec3 jewel(float t) {
    t = fract(t) * 4.0; float i = floor(t);
    return mix(jw(i), jw(i + 1.0), smoothstep(0.0, 1.0, fract(t)));
}
// gold leaf, with a band of light that sweeps slowly across the whole floor
vec3 gild(vec3 col, float g, vec2 q) {
    float sh = pow(0.5 + 0.5 * sin((q.x - q.y) * 1.3 + u_time * 0.9), 3.0);
    return mix(col, vec3(0.86, 0.62, 0.20) * (0.72 + 0.7 * sh) + vec3(0.25, 0.25, 0.2) * sh * sh, clamp(g, 0.0, 1.0));
}
// cut the picture into little stones: uneven tone, grout, and the odd glint
vec3 tess(vec3 col, vec2 q) {
    vec2 g = q * 8.0, id = floor(g), f = fract(g);
    float r = h2(id);
    float e = min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y));
    col *= 0.84 + 0.3 * r;
    col *= 0.8 + 0.2 * smoothstep(0.0, 0.14, e);
    col += vec3(1.0, 0.9, 0.6) * 0.09 * smoothstep(0.9, 1.0, sin(r * 6.283 + u_time * 1.3 + (q.x - q.y) * 1.3));
    return col;
}
`
    // Truchet strapwork. Each cell holds two quarter-circle straps; every so
    // often a cell turns a quarter turn in place and the weave re-routes.
    const WEAVE = COMMON + `
vec4 user_main(vec2 uv) {
    vec2 q = rq(uv), g = q * 2.0, id = floor(g), f = fract(g) - 0.5;
    float T = u_time * 0.1 + h2(id) * 9.0, k = floor(T), w = smoothstep(0.72, 1.0, fract(T));
    float a = step(0.5, h2(id + k * 13.1)), b = step(0.5, h2(id + (k + 1.0) * 13.1));
    float par = mod(id.x + id.y, 2.0);
    vec2 p = rot(1.5708 * (a + (b - a) * w)) * f;
    float outside = max(abs(p.x), abs(p.y)) - 0.5;
    p += 0.5;
    float l0 = length(p), l1 = length(p - 1.0);
    float d = min(abs(l0 - 0.5), abs(l1 - 0.5));
    float inside = (l0 < 0.5 || l1 < 0.5) ? 1.0 : 0.0;
    float si = mix(abs(par - a), abs(par - b), w);
    float v = mix(1.0 - si, si, inside);
    vec3 col = mix(vec3(0.04, 0.12, 0.40), vec3(0.02, 0.30, 0.27), v);
    col *= 0.8 + 0.35 * smoothstep(0.0, 0.3, d);
    // the strap: a ruby band between two gold lines
    vec3 strap = vec3(0.50, 0.05, 0.14) * (0.75 + 0.5 * cos(d * 30.0));
    col = mix(col, strap, smoothstep(0.105, 0.09, d));
    col = tess(col, q);
    col = gild(col, smoothstep(0.03, 0.012, abs(d - 0.098)), q);
    col = mix(col, vec3(0.04, 0.07, 0.19) * (0.8 + 0.3 * h2(floor(q * 8.0))), smoothstep(-0.01, 0.01, outside));
    col = gild(col, smoothstep(0.03, 0.01, abs(outside)) * step(0.001, w * (1.0 - w)) * abs(b - a), q);
    return vec4(col, 1.0);
}`
    // Tumbling blocks: hexagons split into three rhombi shaded as cube faces.
    // The light walks round the faces and the hue cycles out from the rosette.
    const BLOCKS = COMMON + `
vec4 user_main(vec2 uv) {
    vec2 q = rq(uv), g = (q - 5.0) * 1.5;
    const vec2 S = vec2(1.0, 1.7320508);
    vec2 ia = floor(g / S) + 0.5, ib = floor((g - S * 0.5) / S) + 1.0;
    vec2 pa = g - ia * S, pb = g - ib * S;
    bool first = dot(pa, pa) < dot(pb, pb);
    vec2 hp = first ? pa : pb, hid = first ? ia : ib;
    float he = max(abs(hp.x), dot(abs(hp), vec2(0.5, 0.8660254)));
    float an = atan(hp.y, hp.x) - 1.5708;
    float kf = floor(mod(an, 6.2831853) / 2.0943951);
    float a3 = mod(an + 1.0471976, 2.0943951) - 1.0471976;
    float spoke = length(hp) * abs(sin(a3));
    float lit = 0.5 + 0.5 * cos(kf * 2.0943951 - u_time * 0.35);
    vec3 base = jewel(length(hid * S) * 0.085 - u_time * 0.04 + h2(hid) * 0.05);
    vec3 col = base * (0.36 + 0.78 * lit) + vec3(0.05, 0.045, 0.03) * lit * lit;
    col *= 0.85 + 0.3 * smoothstep(0.0, 0.25, min(spoke, 0.5 - he));
    col = tess(col, q);
    float gl = max(smoothstep(0.035, 0.015, 0.5 - he), smoothstep(0.028, 0.01, spoke));
    col = gild(col, gl, q);
    return vec4(col, 1.0);
}`
    // The rosette: three stars turning against each other over a true
    // kaleidoscope field (noise folded into sixteen mirrored wedges).
    const ROSETTE = COMMON + `
void star(inout vec3 col, inout float gl, float r, float a, float R, float amp, float n, float ph, vec3 c1, vec3 c2) {
    float x = n * a + ph;
    float d = r - R * (1.0 - amp * abs(sin(x * 0.5)));
    float side = step(0.0, sin(x));
    vec3 fill = mix(c1, c2, side) * (0.55 + 0.75 * r / R);
    col = mix(col, fill, smoothstep(0.01, -0.01, d));
    gl = max(gl * smoothstep(-0.03, 0.0, d), smoothstep(0.035, 0.012, abs(d)));
    gl = max(gl, step(d, 0.0) * smoothstep(0.022, 0.008, abs(sin(x)) * r / n));
}
vec4 user_main(vec2 uv) {
    vec2 q = rq(uv), c = q - 5.0;
    float r = length(c), a = atan(c.y, c.x), t = u_time, gl = 0.0;
    // spandrels outside the disc
    vec3 col = vec3(0.03, 0.05, 0.17) * (0.8 + 0.4 * vn(q * 3.0));
    float sq = max(abs(c.x), abs(c.y));
    gl = smoothstep(0.03, 0.012, abs(sq - 1.93));
    if (r < 1.9) {
        // kaleidoscope field
        float wedge = 0.3926991;
        float af = abs(mod(a + t * 0.03, 2.0 * wedge) - wedge);
        vec2 kp = r * vec2(cos(af), sin(af));
        float v = vn(kp * 3.2 + vec2(-t * 0.16, t * 0.05)) * 5.0 + r * 0.8;
        float band = floor(v), bf = fract(v);
        col = jw(band) * (0.55 + 0.5 * bf);
        gl = smoothstep(0.08, 0.02, min(bf, 1.0 - bf)) * 0.8;
        star(col, gl, r, a, 1.30, 0.30, 16.0, t * 0.10, vec3(0.04, 0.13, 0.44), vec3(0.03, 0.08, 0.30));
        star(col, gl, r, a, 1.0, 0.45, 8.0, -t * 0.14, vec3(0.02, 0.40, 0.30), vec3(0.01, 0.25, 0.22));
        star(col, gl, r, a, 0.60, 0.40, 8.0, t * 0.2 + 3.1416, vec3(0.58, 0.05, 0.15), vec3(0.36, 0.03, 0.14));
        // gold boss with a breathing light
        float boss = smoothstep(0.24, 0.21, r);
        gl = max(gl, boss);
        gl = max(gl, smoothstep(0.06, 0.03, abs(r - 1.85)));
        gl = max(gl, smoothstep(0.02, 0.008, abs(r - 1.72)));
        col = tess(col, q);
        col = gild(col, gl, q);
        col += vec3(1.0, 0.9, 0.65) * boss * (0.25 + 0.2 * sin(t * 1.4)) * smoothstep(0.24, 0.0, r);
        col += vec3(0.9, 0.7, 0.3) * 0.10 * exp(-r * 1.6) * (0.6 + 0.4 * sin(t * 1.4));
    } else {
        col = gild(tess(col, q), gl, q);
    }
    return vec4(col, 1.0);
}`
    // The four paths: dark and calm so a walker reads clearly, a lattice of
    // lozenges that light in a wave running in toward the rosette, and a
    // dentil border.
    const PATH = COMMON + `
vec4 user_main(vec2 uv) {
    vec2 q = rq(uv), c = q - 5.0;
    bool vert = abs(c.x) < 1.0;
    float u = vert ? c.x : c.y, s = vert ? c.y : c.x, au = abs(u);
    vec2 dq = vec2(u + s, u - s) * 1.5, id = floor(dq), df = abs(fract(dq) - 0.5);
    float sc = abs((id.x - id.y) / 3.0);
    float wv = pow(0.5 + 0.5 * sin(sc * 1.5 + u_time * 1.1), 4.0);
    vec3 col = mix(vec3(0.03, 0.045, 0.13), vec3(0.07, 0.20, 0.50), 0.75 * wv);
    col *= 0.75 + 0.5 * (df.x + df.y);
    float gl = smoothstep(0.035, 0.012, 0.5 - max(df.x, df.y)) * 0.55;
    if (au > 0.78) {
        float dn = step(0.5, fract(s * 2.0 + 0.25));
        col = mix(vec3(0.50, 0.04, 0.13), vec3(0.02, 0.34, 0.27), dn);
        gl = max(smoothstep(0.03, 0.012, abs(au - 0.80)), smoothstep(0.03, 0.012, abs(au - 0.97)));
    }
    col = tess(col, q);
    col = gild(col, gl, q);
    return vec4(col, 1.0);
}`
    const kind = (x, y) => {
        if (x >= 3 && x <= 6 && y >= 3 && y <= 6) return 'rosette'
        if (x === 4 || x === 5 || y === 4 || y === 5) return 'path'
        return (x < 4) === (y < 4) ? 'weave' : 'blocks'
    }
    return {
        lib: {
            weave:   { src: WEAVE, kind: 'base' },
            blocks:  { src: BLOCKS, kind: 'base' },
            rosette: { src: ROSETTE, kind: 'base' },
            path:    { src: PATH, kind: 'base' },
        },
        fill: (x, y) => h.tile_ref(kind(x, y)),
        spawn: [4, 7],
    }
}
