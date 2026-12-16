// aurora: a snowfield at night. A frozen lake in the middle mirrors slow
// green and magenta aurora ribbons; snow-laden pines stand around it.
module.exports = (h) => {
    // Everything on the ground is one picture drawn in room coordinates
    // (l = position inside the 10x10 room), so the lake has a soft organic
    // shore instead of following tile edges.
    const GROUND = h.PRELUDE + `
vec3 aurora(vec2 q, float t, float n) {
    float y = q.y + 0.9 * sin(q.x * 0.7 + t * 0.13) + 2.4 * (n - 0.5);
    float d = fract(y / 3.1 + 0.18) - 0.5;
    float rays  = 0.45 + 0.55 * vn(vec2(q.x * 6.0 + y * 1.3, y * 0.5 - t * 0.22));
    float rays2 = 0.45 + 0.55 * vn(vec2(q.x * 4.0 - y * 1.1 + 9.0, y * 0.4 + t * 0.17));
    float g = exp(-d * d * 42.0) * rays;
    float m = exp(-(d - 0.17) * (d - 0.17) * 34.0) * rays2;
    float c = exp(-(d + 0.13) * (d + 0.13) * 60.0) * rays2;
    return vec3(0.10, 1.00, 0.55) * g + vec3(0.95, 0.18, 0.80) * m * 0.9 + vec3(0.10, 0.55, 1.0) * c * 0.5;
}
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    vec2 l = mod(p, 10.0);
    float t = u_time;
    float n = fbm2(p * 0.3 + vec2(t * 0.02, 0.0));
    float hh = fbm2(p * 1.1 + 17.0);

    // lake: a wobbly ellipse, d < 0 inside (roughly in tiles)
    vec2 e = (l - vec2(5.0, 4.5)) / vec2(3.05, 2.15);
    float d = (length(e) - 1.0 + (vn(l * 0.9 + 4.0) - 0.5) * 0.30 + (hh - 0.5) * 0.12) * 2.1;

    vec3 au = aurora(p + 0.25 * vec2(hh - 0.5, n - 0.5), t, n);

    // ── snow ──
    float drift = sin(p.x * 1.3 + p.y * 0.8 + hh * 4.0);
    float sh = 0.5 + 0.5 * drift;
    vec3 snow = mix(vec3(0.17, 0.19, 0.44), vec3(0.31, 0.35, 0.68), sh * 0.45 + hh * 0.30);
    snow += vec3(0.10, 0.10, 0.16) * pow(sh, 6.0);            // wind crests catch the light
    snow += vec3(0.03, 0.03, 0.05) * (vn(p * vec2(9.0, 34.0) + hh * 6.0) - 0.5);  // fine wind grain
    snow += au * 0.045;                      // sky glow on the snow
    // sparkle
    vec2 g = p * 17.0, gi = floor(g);
    float r = h2(gi);
    vec2 off = vec2(h2(gi + 2.3), h2(gi + 5.1)) - 0.5;
    float tw = pow(max(0.0, sin(t * (0.8 + 2.5 * r) + r * 60.0)), 10.0);
    float pt = smoothstep(0.30, 0.0, length(fract(g) - 0.5 - off * 0.6));
    snow += vec3(0.75, 0.85, 1.0) * step(0.86, r) * tw * pt;
    // bank of brighter snow round the lake, with a shadowed lip
    snow += vec3(0.14, 0.15, 0.22) * smoothstep(0.55, 0.08, d) * smoothstep(0.0, 0.08, d);

    // ── ice ──
    vec3 ice = vec3(0.012, 0.028, 0.085) + vec3(0.0, 0.02, 0.05) * hh;
    ice += au * (0.62 + 0.18 * sin(l.x * 9.0 + hh * 12.0 + t * 0.5));
    float c1 = abs(vn(l * 2.3 + 8.0) - 0.5);
    float c2 = abs(vn(l * 4.1 - 3.0) - 0.5);
    ice += vec3(0.30, 0.50, 0.65) * (smoothstep(0.018, 0.0, c1) * 0.22 + smoothstep(0.012, 0.0, c2) * 0.10);
    // mirrored stars
    vec2 sg = l * 6.0, si = floor(sg);
    float sr = h2(si + 40.0);
    float st = smoothstep(0.16, 0.0, length(fract(sg) - 0.5 - (vec2(h2(si + 1.7), h2(si + 9.2)) - 0.5) * 0.7));
    ice += vec3(0.7, 0.8, 1.0) * step(0.80, sr) * st * (0.35 + 0.35 * sin(t * (1.0 + 3.0 * sr) + sr * 30.0));
    // frosted rim just inside the shore
    ice = mix(ice, vec3(0.36, 0.46, 0.74), smoothstep(-0.30, 0.0, d) * 0.55);

    vec3 col = mix(ice, snow, smoothstep(-0.02, 0.05, d));
    col *= 1.0 - 0.35 * smoothstep(0.10, 0.0, abs(d - 0.02)) * step(d, 0.06);
    return vec4(col, 1.0);
}`

    const PINE = h.PRELUDE + `
float th(float k) { return fract(sin(dot(u_tile, vec2(12.9898, 78.233)) + k) * 43758.5453); }
vec4 user_main(vec2 uv) {
    // box is 3x3 tiles; the anchor tile is the bottom-middle one
    vec2 p = vec2((uv.x - 0.5) * 3.0, (uv.y - 1.0) * 3.0);
    vec2 root = vec2((th(1.0) - 0.5) * 0.3, -0.38);
    float s = 0.78 + 0.30 * th(2.0);
    vec2 q = (p - root) / s;
    float hgt = -q.y;
    // soft shadow on the snow, thrown to the south-east
    float a = smoothstep(1.0, 0.2, length((q - vec2(0.22, 0.05)) * vec2(1.5, 3.6))) * 0.5;
    vec3 col = vec3(0.03, 0.04, 0.14);
    q.x += sin(u_time * 0.7 + th(3.0) * 6.28) * 0.012 * hgt * hgt;
    if (abs(q.x) < 0.055 && hgt > 0.0 && hgt < 0.45) { col = vec3(0.15, 0.09, 0.12); a = 1.0; }
    for (int i = 0; i < 4; i++) {
        float fi = float(i);
        float yb = 0.22 + fi * 0.42;
        float ya = yb + 0.80 - fi * 0.06;
        float w = 0.64 - fi * 0.12;
        float f = (ya - hgt) / (ya - yb);
        float scal = 0.06 * abs(sin(q.x * 17.0 + fi * 2.0));
        if (f > 0.0 && hgt > yb + scal && abs(q.x) < w * f) {
            float side = q.x / w;
            float nz = vn(q * 9.0 + fi * 7.0 + u_tile);
            vec3 gr = mix(vec3(0.02, 0.10, 0.11), vec3(0.06, 0.22, 0.19), nz) * (0.55 + 0.45 * f);
            vec3 sn = mix(vec3(0.86, 0.90, 1.0), vec3(0.40, 0.46, 0.80), smoothstep(-0.25, 0.45, side));
            sn += vec3(0.0, 0.16, 0.08) * (0.5 + 0.5 * sin(u_time * 0.4 + u_tile.x)) * smoothstep(0.2, -0.5, side);
            sn *= 0.80 + 0.20 * nz;
            float cover = smoothstep(0.86, 0.72, f + (nz - 0.5) * 0.30 + 0.10 * sin(q.x * 11.0 + fi));
            col = mix(gr, sn, cover);
            a = 1.0;
        }
    }
    return vec4(col, a);
}`

    const pines = new Set(['1,2', '2,4', '8,2', '1,8', '8,7', '7,9', '2,9', '9,1'])
    return {
        lib: {
            snow: { src: GROUND, kind: 'base' },
            pine: { src: PINE, kind: 'overlay', box: [3, 3], obstacle_radius: 0.18 },
        },
        fill: (x, y) => pines.has(x + ',' + y) ? h.tile_ref('snow', 'pine') : h.tile_ref('snow'),
        spawn: [5, 8],
    }
}
