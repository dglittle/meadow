// ATRIUM: the home room. A pale stone plaza with a fountain in the middle,
// inlaid gold rings, a path to each of the four rooms beside it, the four
// games, and two portals: one to `meadow` (the older rooms) and one to the
// sandbox.
module.exports = (h) => {
    // ---- a small sign: one word in a 3x5 pixel face, on a dark plaque ----
    const FONT = { A: '010101111101101', B: '110101110101110', D: '110101101101110', E: '111100110100111',
                   M: '101111111101101', N: '110101101101101', O: '111101101101111', S: '011100010001110',
                   W: '101101111111101', X: '101101010101101' }
    const sign = (word, rgb) => {
        const n = word.length
        const rows = [...word].map((ch, i) => `    if (ci == ${i}) g = ${parseInt(FONT[ch], 2)}.0;`).join('\n')
        return h.PRELUDE + `
float glyph(int ci) {
    float g = 0.0;
${rows}
    return g;
}
float lit(vec2 q) {                      // q in pixel units of the word
    if (q.x < 0.0 || q.y < 0.0 || q.y >= 5.0 || q.x >= ${4 * n - 1}.0) return 0.0;
    float cx = floor(q.x / 4.0), lx = floor(mod(q.x, 4.0));
    if (lx > 2.5) return 0.0;
    float bit = 14.0 - (floor(q.y) * 3.0 + lx);
    return mod(floor(glyph(int(cx)) / pow(2.0, bit)), 2.0);
}
vec4 user_main(vec2 uv) {
    vec2 b = uv * vec2(3.0, 1.0);        // the sign is 3 tiles wide, 1 tall
    float px = min(2.6 / ${4 * n - 1}.0, 0.56 / 5.0);
    vec2 q = (b - vec2(1.5, 0.5)) / px + vec2(${(4 * n - 1) / 2}, 2.5);
    float on = lit(q);
    vec2 f = fract(q);
    float dot_ = on * smoothstep(0.5, 0.36, max(abs(f.x - 0.5), abs(f.y - 0.5)));
    vec2 d = abs(b - vec2(1.5, 0.5)) - vec2(${((4 * n - 1) / 2 + 1.2).toFixed(2)} * px, 3.7 * px);
    float plaque = smoothstep(0.03, 0.0, max(d.x, d.y));
    float pulse = 0.85 + 0.15 * sin(u_time * 2.0 + q.x * 0.4);
    vec3 col = mix(vec3(0.07, 0.08, 0.11), vec3(${rgb}) * pulse, dot_);
    return vec4(col, max(plaque * 0.86, dot_));
}`
    }

    // ---- the plaza floor: marble, the inlay, and the fountain basin ----
    const PLAZA = h.PRELUDE + `
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    vec2 c = mod(p, 10.0) - 5.0;                 // from the middle of the room
    float r = length(c), ang = atan(c.y, c.x);

    // marble: soft clouding, a few dark veins, faint slab joints
    float cloud = fbm2(p * 1.7 + fbm2(p * 0.9) * 1.6);
    vec3 col = mix(vec3(0.80, 0.77, 0.71), vec3(0.94, 0.92, 0.88), cloud);
    float vein = abs(fbm2(p * 2.6 + 7.3) - 0.5);
    col *= mix(0.90, 1.0, smoothstep(0.0, 0.05, vein));
    vec2 f = fract(p);
    float joint = min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y));
    col *= 0.93 + 0.07 * smoothstep(0.0, 0.025, joint);

    // the four paths: a band of blue-green mosaic running to each gate
    float band = min(abs(c.x), abs(c.y));
    float on_path = smoothstep(1.0, 0.94, band) * step(1.9, r);
    vec2 m = p * 4.0;
    vec2 mi = floor(m), mf = fract(m);
    float chip = smoothstep(0.0, 0.08, min(min(mf.x, 1.0 - mf.x), min(mf.y, 1.0 - mf.y)));
    vec3 tess = mix(vec3(0.13, 0.33, 0.40), vec3(0.22, 0.52, 0.55), h2(mi));
    tess += 0.10 * sin(u_time * 0.8 + h2(mi + 3.1) * 6.28);
    tess = mix(vec3(0.82, 0.70, 0.42), tess, chip);
    col = mix(col, tess, on_path);
    float kerb = smoothstep(0.05, 0.0, abs(band - 1.0)) * step(1.9, r);

    // gold inlay: two rings and a sunburst between them, with a slow glint
    float ring = smoothstep(0.05, 0.0, abs(r - 1.9)) + smoothstep(0.035, 0.0, abs(r - 3.3));
    float ray = smoothstep(0.09, 0.0, abs(sin(ang * 12.0)) * r * 0.5) * step(1.9, r) * step(r, 3.3)
              * (1.0 - on_path);
    float gold = clamp(ring + ray + kerb, 0.0, 1.0);
    float glint = 0.75 + 0.35 * sin(u_time * 1.3 + ang * 3.0 - r * 2.0);
    col = mix(col, vec3(0.93, 0.72, 0.28) * glint, gold * 0.9);

    // the fountain: a round basin in the middle
    if (r < 1.06) {
        float t = u_time;
        float wave = sin(r * 26.0 - t * 5.0) * exp(-r * 1.6);
        float chop = fbm2(c * 5.0 + vec2(t * 0.5, -t * 0.4));
        vec3 water = mix(vec3(0.05, 0.36, 0.52), vec3(0.28, 0.78, 0.84), 0.5 + 0.35 * wave + 0.3 * (chop - 0.5));
        water += vec3(0.9, 1.0, 1.0) * smoothstep(0.80, 1.0, wave + chop) * 0.55;       // sparkle
        float jet = exp(-r * r * 34.0) * (0.8 + 0.2 * sin(t * 9.0));
        float spray = smoothstep(0.62, 1.0, vn(vec2(ang * 5.0, r * 9.0 - t * 4.0))) * smoothstep(0.55, 0.1, r);
        water = mix(water, vec3(1.0), clamp(jet + spray * 0.6, 0.0, 1.0));
        float rim = smoothstep(0.90, 0.93, r);
        vec3 stone = mix(vec3(0.93, 0.72, 0.28) * glint, vec3(0.97, 0.95, 0.90), smoothstep(0.93, 0.98, r) * smoothstep(1.06, 1.0, r));
        col = mix(water, stone, rim);
        col *= 1.0 - 0.25 * smoothstep(0.80, 0.90, r) * (1.0 - rim);                    // shade under the rim
    }
    return vec4(col, 1.0);
}`

    // ---- a portal you walk into ----
    const portal = (rgb) => h.PRELUDE + `
vec4 user_main(vec2 uv) {
    vec2 c = uv - 0.5;
    float r = length(c), a = atan(c.y, c.x), t = u_time;
    float swirl = sin(a * 3.0 + r * 16.0 - t * 3.0) * 0.5 + 0.5;
    float mist = fbm2(vec2(a * 1.6 + t * 0.3, r * 5.0 - t * 0.8));
    vec3 hue = vec3(${rgb});
    vec3 col = mix(vec3(0.02, 0.02, 0.05), hue, swirl * mist * 1.5 * smoothstep(0.02, 0.3, r));
    col += hue * 0.9 * exp(-r * r * 60.0) + vec3(1.0) * exp(-r * r * 300.0);
    float frame = smoothstep(0.40, 0.43, r);
    vec3 gold = vec3(0.93, 0.72, 0.28) * (0.8 + 0.3 * sin(t * 2.0 + a * 4.0));
    vec3 stone = vec3(0.30, 0.29, 0.31) * (0.85 + 0.3 * fbm2((uv + u_tile) * 5.0));
    col = mix(col, mix(gold, stone, smoothstep(0.46, 0.49, r)), frame);
    return vec4(col, 1.0);
}`

    // ---- the gatehouse walls beside each portal ----
    const WALL = h.PRELUDE + `
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    vec2 b = vec2(p.x * 2.0 + floor(p.y * 4.0) * 0.5, p.y * 4.0);      // courses of brick
    vec2 f = fract(b);
    float mortar = smoothstep(0.0, 0.07, min(min(f.x, 1.0 - f.x) * 2.0, min(f.y, 1.0 - f.y)));
    vec3 col = mix(vec3(0.26, 0.25, 0.29), vec3(0.40, 0.38, 0.42), h2(floor(b)));
    col *= 0.55 + 0.45 * mortar;
    float e = edge_blend(uv);
    col = mix(col, vec3(0.93, 0.72, 0.28), smoothstep(0.80, 0.95, e) * 0.9);   // a gold cap at the edge
    return vec4(col, 1.0);
}`

    // ---- a lamp: a warm light on the plaza ----
    const LAMP = `
vec4 user_main(vec2 uv) {
    vec2 c = uv - 0.5;
    float r = length(c);
    float flick = 0.88 + 0.12 * sin(u_time * 3.1 + u_tile.x * 2.0 + u_tile.y);
    float core = smoothstep(0.13, 0.09, r);
    float halo = exp(-r * r * 22.0) * 0.75 * flick;
    vec3 col = mix(vec3(1.0, 0.66, 0.25), vec3(1.0, 0.97, 0.85), core);
    float ring = smoothstep(0.02, 0.0, abs(r - 0.15));
    col = mix(col, vec3(0.25, 0.20, 0.16), ring);
    return vec4(col, clamp(max(core, ring) + halo, 0.0, 1.0));
}`

    const W = h.WORLD_LIB
    // The whole basic set (grass, trees, water, sand, the games...) comes
    // along too: the sandbox and rooms made from here start from this library.
    const lib = {
        ...W,
        plaza:    { src: PLAZA, kind: 'base' },
        basin:    { src: PLAZA, kind: 'base', walkable: false },
        wall:     { src: WALL, kind: 'base', walkable: false },
        portal_meadow:  { src: portal('0.30, 0.95, 0.45'), kind: 'base' },
        portal_sandbox: { src: portal('1.00, 0.62, 0.18'), kind: 'base' },
        sign_meadow_word:  { src: sign('MEADOW', '0.55, 1.0, 0.60'), kind: 'overlay', box: [3, 1] },
        sign_sandbox_word: { src: sign('SANDBOX', '1.0, 0.78, 0.35'), kind: 'overlay', box: [3, 1] },
        lamp:     { src: LAMP, kind: 'overlay', obstacle_radius: 0.16 },
    }

    const fill = (x, y) => {
        if ((x === 4 || x === 5) && (y === 4 || y === 5)) return h.tile_ref('basin')
        // gatehouses, north-west and north-east
        if (y === 2 && (x === 1 || x === 3 || x === 6 || x === 8)) return h.tile_ref('wall')
        if (y === 1 && (x === 1 || x === 3 || x === 6 || x === 8)) return h.tile_ref('wall')
        if (y === 1 && x === 2) return h.tile_ref('wall', 'sign_meadow_word')
        if (y === 1 && x === 7) return h.tile_ref('wall', 'sign_sandbox_word')
        if (y === 2 && x === 2) return h.tile_door('portal_meadow', { room: 'meadow', x: 5, y: 6 })
        if (y === 2 && x === 7) return h.tile_door('portal_sandbox', { room: 'sandbox', x: 5, y: 5 })
        // the four games, in the southern half
        if (x === 1 && y === 7) return h.tile_ref('life')
        if (x === 2 && y === 8) return h.tile_ref('snake')
        if (x === 7 && y === 8) return h.tile_ref('tic_tac_toe')
        if (x === 8 && y === 7) return h.tile_ref('pong')
        // lamps around the fountain and at the corners
        const lamp = ((x === 3 || x === 6) && (y === 3 || y === 6)) || ((x === 0 || x === 9) && (y === 0 || y === 9))
        if (lamp) return h.tile_ref('plaza', 'lamp')
        return h.tile_ref('plaza')
    }
    return { lib, fill, spawn: [5, 7] }
}
