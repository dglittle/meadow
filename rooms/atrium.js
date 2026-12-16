// ATRIUM: the home room, and the meadow the project is named for. A round
// stone plaza with a fountain sits in a lawn of wind-blown grass and flowers;
// mosaic paths run to the four rooms beside it. From the first home room
// (`meadow`, still in game.js) it keeps the glowing MEADOW sign, the trees,
// the pond water and the four games. One portal leads to the sandbox.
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

    // where the lawn begins: a slightly wavy circle, broken by the paths
    float band = min(abs(c.x), abs(c.y));
    float on_path = smoothstep(1.0, 0.94, band) * step(1.9, r);
    float rim = 3.74 + 0.07 * sin(ang * 10.0) + 0.16 * (vn(p * 2.3) - 0.5);
    float lawn = smoothstep(rim - 0.03, rim + 0.03, r) * (1.0 - smoothstep(1.07, 1.03, band));
    // a lily pond in the north-west corner of the lawn
    vec2 pc = c - vec2(-4.0, -4.0);
    float pw = 0.80 + 0.06 * sin(atan(pc.y, pc.x) * 5.0) + 0.10 * (vn(p * 3.0) - 0.5);
    float pr = length(pc);
    if (pr < pw + 0.10) {
        float t = u_time;
        float chop = fbm2(pc * 4.0 + vec2(t * 0.25, -t * 0.2));
        float rings = sin(length(pc - vec2(0.25, -0.15)) * 30.0 - t * 2.5) * exp(-length(pc - vec2(0.25, -0.15)) * 3.0);
        vec3 w = mix(vec3(0.04, 0.25, 0.33), vec3(0.16, 0.56, 0.60), chop + 0.25 * rings);
        w += vec3(0.9, 1.0, 1.0) * smoothstep(0.72, 0.80, chop + 0.3 * rings) * 0.35;
        w *= 0.75 + 0.25 * smoothstep(pw, pw - 0.35, pr);                // darker at the bank
        // lily pads, drifting a little
        for (int i = 0; i < 4; i++) {
            float fi = float(i);
            vec2 lp = 0.42 * vec2(cos(fi * 1.9 + 0.4), sin(fi * 1.9 + 0.4)) + 0.03 * vec2(sin(t * 0.6 + fi), cos(t * 0.5 + fi * 2.0));
            vec2 q = pc - lp;
            float pad = smoothstep(0.15, 0.13, length(q)) * step(0.02, abs(atan(q.y, q.x) - fi) * length(q) + 0.012);
            w = mix(w, mix(vec3(0.16, 0.50, 0.20), vec3(0.32, 0.68, 0.28), length(q) * 6.0), pad);
            if (i == 1) w = mix(w, vec3(1.0, 0.80, 0.90), smoothstep(0.055, 0.04, length(q)));   // one in flower
        }
        vec3 bank = mix(vec3(0.42, 0.36, 0.24), vec3(0.58, 0.52, 0.38), vn(p * 14.0));
        return vec4(mix(w, bank, smoothstep(pw - 0.02, pw + 0.02, pr)), 1.0);
    }
    if (lawn > 0.999) {
        // the grass of the first meadow, with wind running through it and flowers
        float gf = fbm2(p * 4.0 + vec2(0.0, u_time * 0.05));
        vec3 g = mix(vec3(0.18, 0.42, 0.22), vec3(0.30, 0.58, 0.28), gf);
        g -= step(0.86, fbm2(p * 16.0)) * 0.10;
        g += 0.045 * sin(p.x * 2.6 + p.y * 1.4 + u_time * 1.1 + gf * 7.0);
        vec2 fc = floor(p * 4.0), ff = fract(p * 4.0);
        float hf = h2(fc);
        if (hf > 0.80) {
            vec2 o = 0.3 + 0.4 * vec2(h2(fc + 1.3), h2(fc + 2.7));
            o.x += 0.05 * sin(u_time * 1.8 + hf * 40.0);
            float d = length(ff - o);
            vec3 petal = hf > 0.94 ? vec3(1.0, 0.82, 0.25) : (hf > 0.87 ? vec3(1.0, 0.55, 0.72) : vec3(0.96, 0.96, 1.0));
            g = mix(g, petal, smoothstep(0.17, 0.12, d));
            g = mix(g, vec3(0.95, 0.65, 0.15), smoothstep(0.06, 0.04, d));
        }
        return vec4(g, 1.0);
    }

    // marble: soft clouding, a few dark veins, faint slab joints
    float cloud = fbm2(p * 1.7 + fbm2(p * 0.9) * 1.6);
    vec3 col = mix(vec3(0.80, 0.77, 0.71), vec3(0.94, 0.92, 0.88), cloud);
    float vein = abs(fbm2(p * 2.6 + 7.3) - 0.5);
    col *= mix(0.90, 1.0, smoothstep(0.0, 0.05, vein));
    vec2 f = fract(p);
    float joint = min(min(f.x, 1.0 - f.x), min(f.y, 1.0 - f.y));
    col *= 0.93 + 0.07 * smoothstep(0.0, 0.025, joint);

    // the four paths: a band of blue-green mosaic running to each gate
    vec2 m = p * 4.0;
    vec2 mi = floor(m), mf = fract(m);
    float chip = smoothstep(0.0, 0.08, min(min(mf.x, 1.0 - mf.x), min(mf.y, 1.0 - mf.y)));
    vec3 tess = mix(vec3(0.13, 0.33, 0.40), vec3(0.22, 0.52, 0.55), h2(mi));
    tess += 0.10 * sin(u_time * 0.8 + h2(mi + 3.1) * 6.28);
    tess = mix(vec3(0.82, 0.70, 0.42), tess, chip);
    col = mix(col, tess, on_path);
    float kerb = max(smoothstep(0.05, 0.0, abs(band - 1.0)) * step(1.9, r),
                     smoothstep(0.07, 0.0, abs(r - rim + 0.06)) * (1.0 - on_path));

    // gold inlay: two rings and a sunburst between them, with a slow glint
    float ring = smoothstep(0.05, 0.0, abs(r - 1.9)) + smoothstep(0.035, 0.0, abs(r - 3.3));
    float ray = smoothstep(0.09, 0.0, abs(sin(ang * 12.0)) * r * 0.5) * step(1.9, r) * step(r, 3.3)
              * (1.0 - on_path);
    float gold = clamp(ring + ray + kerb, 0.0, 1.0);
    float glint = 0.75 + 0.35 * sin(u_time * 1.3 + ang * 3.0 - r * 2.0);
    col = mix(col, vec3(0.93, 0.72, 0.28) * glint, gold * 0.9);

    col *= 1.0 - 0.35 * lawn;                    // the lawn's edge lies just over the stone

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
        float lip = smoothstep(0.90, 0.93, r);
        vec3 stone = mix(vec3(0.93, 0.72, 0.28) * glint, vec3(0.97, 0.95, 0.90), smoothstep(0.93, 0.98, r) * smoothstep(1.06, 1.0, r));
        col = mix(water, stone, lip);
        col *= 1.0 - 0.25 * smoothstep(0.80, 0.90, r) * (1.0 - lip);                    // shade under the rim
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
    col = mix(col, gold, frame);
    float halo = exp(-(r - 0.47) * (r - 0.47) * 900.0) * 0.5;
    return vec4(col, clamp(1.0 - smoothstep(0.465, 0.485, r) + halo, 0.0, 1.0));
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
    // The MEADOW sign from the first home room, glowing strokes and all. Its
    // box is centred on a tile, and the room's middle is a tile edge, so it
    // gets a box wider than the word and draws at the left end of it.
    const TITLE = W.sign_meadow.src.replace('vec4 user_main(vec2 uv)', 'vec4 sign_main(vec2 uv)') + `
vec4 user_main(vec2 uv) {
    float x = uv.x * 5.5 / 4.5;
    if (x > 1.0) return vec4(0.0);
    return sign_main(vec2(x, uv.y));
}`
    // The whole basic set (grass, trees, water, sand, the games...) comes
    // along too: the sandbox and rooms made from here start from this library.
    const lib = {
        ...W,
        plaza:    { src: PLAZA, kind: 'base' },
        basin:    { src: PLAZA, kind: 'base', walkable: false },
        portal_sandbox: { src: portal('1.00, 0.62, 0.18'), kind: 'overlay' },
        sign_sandbox_word: { src: sign('SANDBOX', '1.0, 0.78, 0.35'), kind: 'overlay', box: [3, 1] },
        title:    { src: TITLE, kind: 'overlay', box: [5.5, 1.5] },
        lamp:     { src: LAMP, kind: 'overlay', obstacle_radius: 0.16 },
    }

    const at = (x, y, list) => list.some(([a, b]) => a === x && b === y)
    const fill = (x, y) => {
        if ((x === 4 || x === 5) && (y === 4 || y === 5)) return h.tile_ref('basin')
        if (x === 5 && y === 1) return h.tile_ref('plaza', 'title')
        // a pond in the north-west corner
        if (at(x, y, [[0, 0], [1, 0], [0, 1], [1, 1]])) return h.tile_ref('basin')
        // the portal to the sandbox, north-east
        if (x === 8 && y === 0) return h.tile_ref('plaza', 'sign_sandbox_word')
        if (x === 8 && y === 1) return { base: { src_id: 'plaza', door: { room: 'sandbox', x: 5, y: 5 } },
                                         overlay: { src_id: 'portal_sandbox' } }
        // the four games, set into the plaza's rim
        if (x === 2 && y === 2) return h.tile_ref('life')
        if (x === 7 && y === 2) return h.tile_ref('snake')
        if (x === 2 && y === 7) return h.tile_ref('tic_tac_toe')
        if (x === 7 && y === 7) return h.tile_ref('pong')
        if ((x === 3 || x === 6) && (y === 3 || y === 6)) return h.tile_ref('plaza', 'lamp')
        if (at(x, y, [[0, 3], [9, 3], [2, 1], [0, 6], [1, 8], [3, 9], [9, 6], [8, 8], [6, 9]])) return h.tile_ref('plaza', 'tree')
        return h.tile_ref('plaza')
    }
    return { lib, fill, spawn: [5, 7] }
}
