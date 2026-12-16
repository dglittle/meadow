// reef: a shallow tropical lagoon. Turquoise water over pale rippled sand with
// moving caustic light, darker deep channels (solid), a dry sandbar in the
// middle, coral heads, sea grass and anemones, and fish shadows gliding by.
module.exports = (h) => {
    // One function draws the whole lagoon floor from a world position and a
    // depth (-1 dry sand, 0 waterline, ~0.3 wading, 1 deep channel), so the
    // three ground shaders meet without seams.
    const LAGOON = h.PRELUDE + `
float wade_depth(vec2 p) { return 0.22 + 0.2 * vn(p * 0.9 + 3.7); }

float caustic(vec2 p, float t) {
    vec2 q = p * 2.3 + 0.5 * vec2(vn(p * 1.7 + t * 0.21), vn(p * 1.7 + 9.3 - t * 0.17));
    float a = vn(q + vec2(t * 0.33, t * 0.12));
    float b = vn(q * 1.31 + vec2(5.2 - t * 0.27, 1.3 + t * 0.19));
    float c = 1.0 - abs(a - b) * 5.5;
    c = max(c, 0.0);
    return c * c * c;
}

// soft shadow of small fish drifting east in loose lanes
float fish(vec2 p, float t) {
    float lane = floor(p.y / 2.6);
    float dirn = mod(lane, 2.0) < 0.5 ? 1.0 : -1.0;
    float sp = 0.45 + 0.35 * h2(vec2(lane, 4.0));
    vec2 q = vec2(p.x - dirn * t * sp + h2(vec2(lane, 9.0)) * 7.0, p.y);
    float cx = floor(q.x / 4.3);
    float r = h2(vec2(cx, lane));
    if (r < 0.35) return 0.0;
    vec2 c = vec2((cx + 0.5) * 4.3, (lane + 0.3 + 0.4 * r) * 2.6);
    vec2 d = q - c;
    d.y += 0.1 * sin(q.x * 1.3 + r * 6.0);
    d.x *= dirn;
    float wig = 0.035 * sin(t * 7.0 + r * 20.0) * smoothstep(0.05, -0.3, d.x);
    d.y += wig;
    float body = length(d * vec2(1.0, 2.6));
    float s = smoothstep(0.19, 0.11, body);
    // tail
    vec2 tl = d + vec2(0.16, 0.0);
    float tail = smoothstep(0.02, -0.02, abs(tl.y) - (0.01 - tl.x * 0.6)) * smoothstep(-0.13, -0.09, tl.x) * step(tl.x, 0.0);
    return max(s, tail);
}

vec3 lagoon(vec2 p, float depth) {
    float t = u_time;
    // sand with wind/wave ripples
    float warp = fbm2(p * 1.4);
    float rip = sin((p.x * 0.55 + p.y) * 15.0 + warp * 9.0);
    float grain = h2(floor(p * 90.0));
    vec3 sand = mix(vec3(0.86, 0.78, 0.60), vec3(0.98, 0.94, 0.80), 0.5 + 0.3 * rip * (0.4 + warp));
    sand += (grain - 0.5) * 0.05;
    sand *= 0.93 + 0.14 * warp;

    float wet = smoothstep(-0.28, 0.0, depth);
    vec3 col = sand * mix(1.0, 0.86, wet * (1.0 - smoothstep(0.0, 0.1, depth)));
    float d = max(depth, 0.0);

    // water colour by depth
    vec3 shallow = vec3(0.36, 0.92, 0.84);
    vec3 mid = vec3(0.05, 0.70, 0.80);
    vec3 deepc = vec3(0.03, 0.36, 0.68);
    vec3 wc = mix(shallow, mid, smoothstep(0.1, 0.5, d));
    wc = mix(wc, deepc, smoothstep(0.45, 1.0, d));
    float absorb = 1.0 - exp(-d * 4.2);
    vec3 under = mix(col, wc, absorb);

    // fish shadows on the floor
    float fs = fish(p, t) * smoothstep(0.12, 0.25, d);
    under *= 1.0 - 0.38 * fs * (1.0 - 0.6 * smoothstep(0.5, 1.0, d));

    // caustic light, strongest in the shallows
    float c = caustic(p, t);
    float cs = smoothstep(0.02, 0.2, d) * (1.0 - 0.75 * smoothstep(0.4, 1.0, d));
    under += vec3(0.75, 0.85, 0.6) * c * 0.34 * cs;

    // surface: slow swell sheen and sparkles
    float swell = vn(p * 1.2 + vec2(t * 0.25, -t * 0.18));
    under += vec3(0.05, 0.1, 0.1) * (swell - 0.5) * smoothstep(0.0, 0.2, d) * (1.0 + 2.0 * smoothstep(0.5, 1.0, d));
    float gl = vn(p * 9.0 + vec2(t * 0.9, t * 0.6)) * vn(p * 13.0 - vec2(t * 0.7, -t * 0.8));
    under += vec3(1.0) * smoothstep(0.62, 0.8, gl) * 0.5 * smoothstep(0.1, 0.4, d);

    col = mix(col, under, smoothstep(-0.01, 0.03, depth));

    // foam lapping at the waterline
    float lap = 0.035 + 0.03 * sin(t * 1.3 + warp * 12.0);
    float foam = smoothstep(0.05, 0.0, abs(depth - lap)) * (0.55 + 0.45 * vn(p * 14.0 + t * 0.5));
    col = mix(col, vec3(1.0, 1.0, 0.97), foam * 0.8);
    return col;
}

float sidew(bool sm, float d) { return sm ? 0.0 : clamp(1.0 - d * 2.0, 0.0, 1.0); }
float cornw(bool df, vec2 d) { return df ? clamp(1.0 - length(d) * 2.0, 0.0, 1.0) : 0.0; }
// 0 at a border with another kind of ground, 1 well inside; round corners, wobbly line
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
    i += (fbm2(p * 2.2 + 11.0) - 0.47) * 0.9 * smoothstep(0.0, 0.25, i);
    return smoothstep(0.1, 0.75, i);
}
`
    const shallows = LAGOON + `
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    return vec4(lagoon(p, wade_depth(p)), 1.0);
}`
    const deep = LAGOON + `
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    float k = inner(uv, p);
    return vec4(lagoon(p, mix(wade_depth(p), 1.0, k)), 1.0);
}`
    const sandbar = LAGOON + `
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    float k = inner(uv, p);
    vec3 col = lagoon(p, mix(wade_depth(p), -0.4, k));
    // a few shells and pebbles on the dry part
    vec2 g = floor(p * 5.0), f = fract(p * 5.0);
    float r = h2(g + 2.0);
    float dot_ = smoothstep(0.13, 0.08, length(f - 0.3 - 0.4 * vec2(h2(g), h2(g + 7.0))));
    col = mix(col, mix(vec3(0.98, 0.72, 0.62), vec3(0.62, 0.55, 0.5), step(0.93, r)), dot_ * step(0.86, r) * smoothstep(0.75, 1.0, k));
    return vec4(col, 1.0);
}`

    // Coral head: a mound of rounded lobes, box 2x2, anchored bottom-middle.
    const coral = h.PRELUDE + `
float th(float k) { return fract(sin(dot(u_tile, vec2(12.9898, 78.233)) + k * 3.1) * 43758.5453); }
vec4 user_main(vec2 uv) {
    vec2 p = vec2((uv.x - 0.5) * 2.0, (uv.y - 1.0) * 2.0 + 0.5); // (0,0) = centre of anchor tile
    float hue = th(1.0);
    vec3 ca = hue < 0.34 ? vec3(1.0, 0.42, 0.52) : hue < 0.67 ? vec3(1.0, 0.62, 0.22) : vec3(0.78, 0.45, 0.95);
    vec3 cb = hue < 0.34 ? vec3(0.75, 0.16, 0.42) : hue < 0.67 ? vec3(0.86, 0.3, 0.16) : vec3(0.4, 0.22, 0.7);
    float best = 9.0, shade = 0.0, shadow = 0.0;
    for (int i = 0; i < 7; i++) {
        float fi = float(i);
        float a = fi * 0.9 + th(fi) * 2.0;
        float rr = i == 0 ? 0.0 : 0.2 + 0.14 * th(fi + 20.0);
        vec2 c = vec2(cos(a), sin(a) * 0.8) * rr;
        float rad = (i == 0 ? 0.26 : 0.15 + 0.08 * th(fi + 40.0)) * (1.0 + 0.03 * sin(u_time * 1.5 + fi * 2.0));
        float d = length(p - c) / rad;
        shadow = max(shadow, smoothstep(1.35, 0.7, length(p - c - vec2(0.07, 0.1)) / rad));
        if (d < best) { best = d; shade = fi; }
    }
    float a = smoothstep(1.0, 0.9, best);
    // dome shading, lit from the upper left; ridged like brain coral
    float dome = sqrt(max(1.0 - best * best, 0.0));
    float ang = atan(p.y, p.x);
    float ridge = 0.5 + 0.5 * sin(best * 14.0 + sin(ang * 5.0 + shade) * 1.5 + shade * 2.0);
    vec3 col = mix(cb, ca, dome * 0.75 + 0.25 * ridge);
    col *= 0.82 + 0.25 * h2(vec2(shade, 3.0));
    col += vec3(0.25, 0.22, 0.15) * pow(dome, 3.0) * (0.6 + 0.4 * ridge);
    // water light playing over it
    float cau = vn(p * 5.0 + u_tile + vec2(u_time * 0.5, u_time * 0.3));
    col += vec3(0.12, 0.2, 0.18) * smoothstep(0.55, 0.9, cau);
    col = mix(col, vec3(0.1, 0.55, 0.65), 0.14);
    float sa = shadow * 0.33 * (1.0 - a);
    return vec4(mix(vec3(0.0, 0.2, 0.3), col, a), max(a, sa));
}`

    // Sea grass: swaying blades, box 2x2. Fades near a wader so they stay visible.
    const kelp = h.PRELUDE + `
float th(float k) { return fract(sin(dot(u_tile, vec2(12.9898, 78.233)) + k * 3.1) * 43758.5453); }
vec4 user_main(vec2 uv) {
    vec2 p = vec2((uv.x - 0.5) * 2.0, (1.0 - uv.y) * 2.0); // y up from box bottom, 0..2
    vec3 col = vec3(0.0); float al = 0.0, sh = 0.0;
    for (int i = 0; i < 6; i++) {
        float fi = float(i);
        float x0 = (th(fi) - 0.5) * 0.7;
        float y0 = 0.15 + 0.5 * th(fi + 9.0);
        float len = 0.75 + 0.55 * th(fi + 5.0);
        float y = (p.y - y0) / len;
        if (y < 0.0 || y > 1.0) continue;
        float sway = sin(u_time * (0.9 + 0.4 * th(fi + 3.0)) + fi * 1.7 + y * 2.5 + u_tile.x) * 0.16 * y
                   + (th(fi + 13.0) - 0.5) * 0.3 * y;
        float w = 0.05 * (1.0 - y * y) + 0.012;
        float dx = p.x - x0 - sway;
        float b = smoothstep(w, w * 0.55, abs(dx));
        float s2 = smoothstep(w * 1.8, 0.0, abs(dx - 0.07)) * 0.3;
        vec3 c = mix(vec3(0.03, 0.4, 0.3), vec3(0.5, 0.85, 0.3), y);
        c *= 0.8 + 0.3 * smoothstep(-w, w, dx);
        c *= 0.85 + 0.3 * th(fi + 30.0);
        if (b > al) { col = c; al = b; }
        sh = max(sh, s2);
    }
    vec2 wp = u_tile + uv * u_box_size;
    float near = smoothstep(0.3, 0.75, length((wp - u_nearest_user) * vec2(1.0, 0.7)));
    float a = max(al, sh * (1.0 - al));
    return vec4(mix(vec3(0.0, 0.25, 0.3), col, al), a * mix(0.25, 1.0, near));
}`

    // Anemone: a ring of waving tentacles with glowing tips, one tile.
    const anemone = h.PRELUDE + `
float th(float k) { return fract(sin(dot(u_tile, vec2(12.9898, 78.233)) + k * 3.1) * 43758.5453); }
vec4 user_main(vec2 uv) {
    vec3 col = vec3(0.0); float al = 0.0;
    for (int j = 0; j < 2; j++) {
        float fj = float(j);
        vec2 c = j == 0 ? vec2(0.36 + 0.1 * th(1.0), 0.6) : vec2(0.72, 0.3 + 0.1 * th(2.0));
        float R = j == 0 ? 0.25 : 0.17;
        vec2 d = (uv - c) / R;
        float r = length(d), ang = atan(d.y, d.x);
        ang += 0.25 * sin(u_time * 1.4 + r * 3.0 + fj * 2.0);
        float n = 11.0;
        float lobe = 0.5 + 0.5 * cos(ang * n);
        float pulse = 0.88 + 0.12 * sin(u_time * 1.1 + fj * 3.0 + u_tile.x);
        float reach = (0.55 + 0.45 * lobe) * pulse;
        float a = smoothstep(reach, reach - 0.15, r);
        vec3 base = th(4.0 + fj) < 0.5 ? vec3(1.0, 0.3, 0.6) : vec3(1.0, 0.55, 0.15);
        vec3 c2 = mix(base * 0.55, base, lobe);
        c2 = mix(c2, vec3(1.0, 0.95, 0.7), smoothstep(0.55, 0.95, r / reach) * lobe);
        c2 = mix(c2, vec3(0.35, 0.1, 0.3), smoothstep(0.3, 0.1, r));
        if (a > al) { al = a; col = c2; }
    }
    return vec4(col, al);
}`

    const MAP = [
        'DDD.A..C..',
        '.DDD....K.',
        '.CDDD.A...',
        '..KDD....C',
        '....sss...',
        '..A.sss.K.',
        '.K...ss.DD',
        '.C.....DDD',
        '...K..C.DD',
        'DDA....K.D',
    ]
    const OVER = { C: 'coral', K: 'kelp', A: 'anemone' }
    return {
        lib: {
            shallows: { src: shallows, kind: 'base' },
            deep: { src: deep, kind: 'base', walkable: false },
            sandbar: { src: sandbar, kind: 'base' },
            coral: { src: coral, kind: 'overlay', box: [2, 2], obstacle_radius: 0.3 },
            kelp: { src: kelp, kind: 'overlay', box: [2, 2] },
            anemone: { src: anemone, kind: 'overlay' },
        },
        fill: (x, y) => {
            const ch = MAP[y][x]
            if (ch === 'D') return h.tile_ref('deep')
            if (ch === 's') return h.tile_ref('sandbar')
            return OVER[ch] ? h.tile_ref('shallows', OVER[ch]) : h.tile_ref('shallows')
        },
        spawn: [5, 5],
    }
}
