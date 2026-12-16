// game.js — game-server for "game world"
//
// One server can host many rooms (each keyed by a pubkey). All rooms on a
// given server share a SINGLE multiplexed channel — clients open one SSE
// stream and send all writes via one POST endpoint, regardless of how many
// rooms they're observing. This avoids per-origin HTTP connection-pool
// exhaustion you'd get with one SSE per room.
//
// Comm endpoint (one per server, served at `/comm`):
//   GET  /comm/stream   -> SSE; assigns a session id; broadcasts events for
//                          rooms this session has subscribed to.
//   POST /comm          -> body is one message or an array of messages:
//                            { sid, op: 'subscribe',   keys: [pubkey, ...] }
//                            { sid, op: 'unsubscribe', keys: [pubkey, ...] }
//                            { sid, op: 'merge', key, change }
//
// Server-emitted events on the SSE stream (default 'message' event):
//   { sid: '<assigned>', op: 'hello', home: '<room key>' }   (first event after connect)
//   { key, op: 'snapshot', shelf: [val, ver] }     (after subscribe)
//   { key, op: 'change',   change: [val, ver] }    (broadcast)
//   { key, op: 'gone' }                             (the room was removed)
//
// Other endpoints:
//   GET  /                -> serves index.html
//   GET  /shelf-merge.js  -> serves the shelf library

const http = require('http')
const fs   = require('fs')
const path = require('path')

const shelf_merge = require('./shelf-merge.js')

const PORT = process.env.PORT ? +process.env.PORT : 8080
// The room a viewer lands in when an address names this server but no room.
const HOME_ROOM = process.env.HOME_ROOM || 'atrium'

// ---------- limits and safety switches (all settable by env) ----------
// A server is open to the internet and anyone may write to it, so every
// resource a stranger can make us spend has a ceiling. SECURITY.md explains
// each one. Defaults suit a small box (1 CPU, 1 GB).
const env_int = (name, def) => {
    const v = process.env[name]
    return (v != null && v !== '' && Number.isFinite(+v)) ? +v : def
}
const env_on = (name) => /^(1|true|yes|on)$/i.test(process.env[name] || '')
const LIMITS = {
    body_bytes:        env_int('MAX_BODY_KB', 256) * 1024,   // one POST
    msgs_per_post:     env_int('MAX_MSGS_PER_POST', 200),
    room_bytes:        env_int('MAX_ROOM_KB', 1024) * 1024,  // one room, as JSON
    world_bytes:       env_int('MAX_WORLD_MB', 64) * 1024 * 1024, // all rooms
    rooms:             env_int('MAX_ROOMS', 200),
    new_rooms_per_ip_per_hour: env_int('MAX_NEW_ROOMS_PER_IP_PER_HOUR', 10),
    users_per_room:    env_int('MAX_USERS_PER_ROOM', 100),
    user_record_bytes: env_int('MAX_USER_RECORD_KB', 32) * 1024,
    room_n:            env_int('MAX_ROOM_N', 32),            // rooms are N x N tiles
    sessions:          env_int('MAX_SESSIONS', 500),         // open event streams
    sessions_per_ip:   env_int('MAX_SESSIONS_PER_IP', 20),
    subs_per_session:  env_int('MAX_SUBS_PER_SESSION', 64),
    msgs_per_sec:      env_int('MAX_MSGS_PER_SEC_PER_IP', 150), // burst is 4x
    sig_age_ms:        env_int('MAX_SIG_AGE_SECS', 600) * 1000,
    version_jump:      10000, // how far ahead of ours an incoming version may be
    depth:             12,    // nesting depth of a change
    nodes:             20000, // values in one change
}
// Writes must be signed unless ALLOW_UNSIGNED=1 (old tools, quick tests).
const ALLOW_UNSIGNED = env_on('ALLOW_UNSIGNED')
// The pre-Dec-2026 signature covered only the change, so it could be replayed
// on another server or room. Off unless ALLOW_LEGACY_SIG=1.
const ALLOW_LEGACY_SIG = env_on('ALLOW_LEGACY_SIG')
// The comm URL(s) this server is known by, e.g. "https://host:61234/comm".
// A signed write names the server it is for; we only accept ours. If unset
// we fall back to the request's Host header, which a replaying attacker can
// fake, so set this on any public server.
const PUBLIC_URLS = (process.env.PUBLIC_URLS || '').split(',')
    .map(x => x.trim().replace(/\/$/, '')).filter(Boolean)
// The sandbox: one room anyone may change, put back to a clean state on a
// timer. Set SANDBOX_ROOM= (empty) to have none.
const SANDBOX_ROOM = process.env.SANDBOX_ROOM != null ? process.env.SANDBOX_ROOM : 'sandbox'
const SANDBOX_RESET_MS = env_int('SANDBOX_RESET_MINS', 60) * 60e3
// Rooms that visitors make do not live forever, or the room limit would fill
// with abandoned ones. A room nobody ever built in goes after
// EMPTY_ROOM_EXPIRE_HOURS; any other goes after ROOM_EXPIRE_DAYS without a
// visitor. 0 turns either off. Seed rooms, and rooms that existed before
// this rule (they have no record of when they were made), never expire.
const ROOM_EXPIRE_MS = env_int('ROOM_EXPIRE_DAYS', 30) * 86400e3
const EMPTY_ROOM_EXPIRE_MS = env_int('EMPTY_ROOM_EXPIRE_HOURS', 24) * 3600e3
// Offer AI-written shaders in the tile picker. Only if gen/daemon.js is
// running against this server (read the warning at the top of that file).
const CONJURE = env_on('CONJURE')
const TRUST_PROXY = env_on('TRUST_PROXY')   // take the client IP from x-forwarded-for
const LOG_REQUESTS = env_on('LOG_REQUESTS') // one line per request (fills disks; debugging only)

// A log that cannot be used to fill the disk: at most 20 lines a second.
let _log_n = 0, _log_dropped = 0
setInterval(() => {
    if (_log_dropped) console.log(`(… ${_log_dropped} log lines dropped)`)
    _log_n = 0; _log_dropped = 0
}, 1000).unref()
function log_limited(...args) {
    if (_log_n++ < 20) console.log(...args); else _log_dropped++
}

// rooms: pubkey -> { shelf, subscribers: Set<sid> }
const rooms = new Map()
// sessions: sid -> { res: SSE response, subs: Set<pubkey> }
const sessions = new Map()

function get_room(key) {
    let r = rooms.get(key)
    if (!r) { r = { shelf: [null, null], subscribers: new Set() }; rooms.set(key, r) }
    return r
}

// ---------- sending: batch per turn, per-listener backpressure ----------
//
// Changes are not forwarded one by one. Everything that changes a room
// during one turn of the event loop is merged into a single delta (a shelf
// merge), turned into JSON once, and sent to each subscriber. Under light
// load a turn holds one change and this is instant; as load rises, turns get
// longer, batches get bigger and there are fewer sends. Nothing is tuned.
//
// Each listener is paced by its own connection. `res.write()` returns false
// when that connection's buffer is full, and 'drain' fires when it has
// emptied: the transport's own "not yet" and "go on". While a listener is
// backed up we keep merging what it missed into one pending delta per room,
// and send that when it drains. A slow listener gets fewer, larger updates
// and is never more than one merged delta behind; a pending delta cannot
// outgrow the room, and past a size we swap it for "send a fresh snapshot".
//
// MAX_SENDS_PER_SEC (off by default) puts a ceiling on how often batches go
// out, for when bandwidth or a shared machine matters more than latency.
const MAX_SENDS_PER_SEC = env_int('MAX_SENDS_PER_SEC', 0)
const SESSION_BUFFER_MAX = 8 * 1024 * 1024 // unsent bytes before we cut a listener loose
const send_stats = { batches: 0, changes: 0, writes: 0, held: 0, resyncs: 0, cut: 0 }

function session_write(sid, sess, text) {
    try {
        if (sess.res.writableLength > SESSION_BUFFER_MAX) {
            // far beyond anything pacing should allow (snapshots piling up):
            // close it; the viewer reconnects and starts clean
            send_stats.cut++
            sess.res.destroy()
            return
        }
        send_stats.writes++
        if (!sess.res.write(text) && !sess.blocked) {
            sess.blocked = true
            sess.res.once('drain', () => session_drained(sid, sess))
        }
    } catch (e) {}
}
function send_to_session(sid, obj) {
    const sess = sessions.get(sid)
    if (!sess) return
    session_write(sid, sess, `data: ${JSON.stringify(obj)}\n\n`)
}
function session_drained(sid, sess) {
    sess.blocked = false
    if (sessions.get(sid) !== sess || !sess.pending) return
    const pending = sess.pending
    sess.pending = null
    for (const [key, p] of pending) {
        if (!sess.subs.has(key)) continue
        const r = rooms.get(key)
        if (!r) continue
        if (p === 'resync') session_write(sid, sess, `data: ${JSON.stringify({ key, op: 'snapshot', shelf: r.shelf })}\n\n`)
        else session_write(sid, sess, `data: ${JSON.stringify({ key, op: 'change', change: p.delta })}\n\n`)
    }
}

// rooms with a batch waiting to go out this turn
const out_rooms = new Set()
let flush_scheduled = false
function queue_change(key, change) {
    const r = rooms.get(key)
    if (!r || !change) return
    // only world edits need saving; positions and game ticks are live state
    if (change[0] && typeof change[0] === 'object' && Object.keys(change[0]).some(k => k !== 'users')) mark_dirty()
    if (!r.subscribers.size) return
    send_stats.changes++
    if (!r.out) {
        // a copy: the change shares objects with the room itself, and later
        // merges into the batch must not reach back into the room
        r.out = structuredClone(change)
        out_rooms.add(key)
    } else shelf_merge(r.out, structuredClone(change))
    if (!flush_scheduled) {
        flush_scheduled = true
        if (MAX_SENDS_PER_SEC > 0) setTimeout(flush_changes, 1000 / MAX_SENDS_PER_SEC)
        else setImmediate(flush_changes)
    }
}
function flush_changes() {
    flush_scheduled = false
    for (const key of out_rooms) {
        const r = rooms.get(key)
        if (!r || !r.out) continue
        const batch = r.out
        r.out = null
        let text = null // made on first use, shared by every caught-up listener
        send_stats.batches++
        for (const sid of r.subscribers) {
            const sess = sessions.get(sid)
            if (!sess) continue
            if (!sess.blocked) {
                if (text === null) text = `data: ${JSON.stringify({ key, op: 'change', change: batch })}\n\n`
                session_write(sid, sess, text)
                continue
            }
            // backed up: fold this batch into what it is owed
            send_stats.held++
            if (!sess.pending) sess.pending = new Map()
            const p = sess.pending.get(key)
            if (p === 'resync') continue
            if (!p) sess.pending.set(key, { delta: structuredClone(batch), n: 1 })
            else {
                shelf_merge(p.delta, structuredClone(batch))
                // now and then, weigh what it is owed: once that is more than
                // the room itself, a fresh snapshot is cheaper
                if (++p.n % 64 === 0 && JSON.stringify(p.delta).length > Math.max(64 * 1024, room_bytes(r))) {
                    sess.pending.set(key, 'resync'); send_stats.resyncs++
                }
            }
        }
    }
    out_rooms.clear()
}

function broadcast_to_room(key, obj) {
    if (obj && obj.op === 'change') return queue_change(key, obj.change)
    const r = rooms.get(key)
    if (!r) return
    for (const sid of r.subscribers) send_to_session(sid, obj)
}

function new_sid() { return 's_' + require('crypto').randomBytes(16).toString('base64url') }

// Room keys: short and plain, so they are safe in URLs, logs and file names.
function valid_key(k) { return typeof k === 'string' && /^[A-Za-z0-9_-]{1,100}$/.test(k) }

// A room that holds nothing and has nobody watching is forgotten, so
// subscribing to made-up names cannot grow the room table.
function room_is_empty(r) { return r.shelf[0] == null }
function drop_room_if_unused(key) {
    const r = rooms.get(key)
    if (r && room_is_empty(r) && r.shelf[1] == null && !r.subscribers.size) rooms.delete(key)
}
function count_real_rooms() {
    let n = 0
    for (const r of rooms.values()) if (!room_is_empty(r)) n++
    return n
}
// Size bookkeeping: each room caches its JSON size (refreshed on world
// edits, not on every position update).
function room_bytes(r) {
    if (r.bytes == null) r.bytes = room_is_empty(r) ? 0 : JSON.stringify(r.shelf).length
    return r.bytes
}
function world_bytes() {
    let n = 0
    for (const r of rooms.values()) n += room_bytes(r)
    return n
}

// ---------- per-IP rate limiting ----------
const ip_state = new Map() // ip -> { tokens, t, sessions, new_rooms: [ms, ...] }
function ip_get(ip) {
    let st = ip_state.get(ip)
    if (!st) { st = { tokens: LIMITS.msgs_per_sec * 4, t: Date.now(), sessions: 0, new_rooms: [] }; ip_state.set(ip, st) }
    return st
}
function ip_take(ip, cost) {
    const st = ip_get(ip)
    const now = Date.now()
    st.tokens = Math.min(LIMITS.msgs_per_sec * 4, st.tokens + (now - st.t) / 1000 * LIMITS.msgs_per_sec)
    st.t = now
    if (st.tokens < cost) return false
    st.tokens -= cost
    return true
}
setInterval(() => {
    const now = Date.now()
    for (const [ip, st] of ip_state) {
        st.new_rooms = st.new_rooms.filter(t => now - t < 3600e3)
        if (!st.sessions && !st.new_rooms.length && now - st.t > 60e3) ip_state.delete(ip)
    }
}, 60e3).unref()
function ip_of(req) {
    if (TRUST_PROXY) {
        const xf = String(req.headers['x-forwarded-for'] || '').split(',')[0].trim()
        if (xf) return xf
    }
    return req.socket.remoteAddress || '?'
}

// ---------- validating a change before it touches a room ----------
// shelf_merge trusts its input: a version tree that does not match its value
// makes it throw, or worse, leaves the room in a state where every later
// merge throws. So every incoming change is checked against the room first.
// Returns null if fine, else a short reason.
const BAD_KEYS = new Set(['__proto__', 'constructor', 'prototype'])
function is_plain_obj(o) { return o && typeof o === 'object' && !Array.isArray(o) }
function check_plain(val, budget, depth) {
    if (--budget.n < 0) return 'change is too big'
    if (val === null || typeof val === 'string' || typeof val === 'boolean') return null
    if (typeof val === 'number') return Number.isFinite(val) ? null : 'bad number'
    if (typeof val !== 'object') return 'bad value'
    if (depth > LIMITS.depth) return 'change is nested too deep'
    if (Array.isArray(val)) {
        for (const x of val) { const e = check_plain(x, budget, depth + 1); if (e) return e }
        return null
    }
    for (const k of Object.keys(val)) {
        if (BAD_KEYS.has(k)) return 'bad key'
        const e = check_plain(val[k], budget, depth + 1); if (e) return e
    }
    return null
}
function check_ver_num(n, cur_ver) {
    if (!Number.isSafeInteger(n) || n < 0) return 'bad version'
    const cur = cur_ver == null ? 0 : (Array.isArray(cur_ver) ? cur_ver[0] : cur_ver)
    // A version far above ours would freeze that key for everyone else.
    if (n > (Number.isSafeInteger(cur) ? cur : 0) + LIMITS.version_jump) return 'version too far ahead'
    return null
}
function check_shelf(val, ver, cur_ver, budget, depth) {
    if (depth > LIMITS.depth) return 'change is nested too deep'
    if (ver == null) return check_plain(val === undefined ? null : val, budget, depth)
    if (typeof ver === 'number') {
        if (is_plain_obj(val)) return 'version does not match value'
        return check_ver_num(ver, cur_ver) || check_plain(val === undefined ? null : val, budget, depth)
    }
    if (!Array.isArray(ver) || ver.length !== 2 || !is_plain_obj(ver[1]) || !is_plain_obj(val))
        return 'version does not match value'
    let e = check_ver_num(ver[0], cur_ver)
    if (e) return e
    if (--budget.n < 0) return 'change is too big'
    const cur_sub = Array.isArray(cur_ver) && is_plain_obj(cur_ver[1]) ? cur_ver[1] : null
    for (const k of Object.keys(ver[1])) {
        if (BAD_KEYS.has(k)) return 'bad key'
        e = check_shelf(val[k], ver[1][k], cur_sub ? cur_sub[k] : null, budget, depth + 1)
        if (e) return e
    }
    for (const k of Object.keys(val)) {
        if (BAD_KEYS.has(k)) return 'bad key'
        if (ver[1][k] == null) { e = check_plain(val[k], budget, depth + 1); if (e) return e }
    }
    return null
}
// What a change would really do, beyond the keys its value names.
//
// shelf_merge acts on VERSIONS: a key that appears only in the version tree
// (no value) is a deletion, and a node whose version is newer than ours
// replaces everything under it. Permission checks that read only the value
// miss both. So before checking permissions we (1) write an explicit null
// into the value for every version-only key, so a deletion looks like one,
// and (2) list every path where an existing object would be replaced
// wholesale; the permission code decides who may do that.
function scan_change(val, ver, cur_val, cur_ver, path, replaced) {
    const cur_is_obj = is_plain_obj(cur_val)
    const cur_sub = Array.isArray(cur_ver) && is_plain_obj(cur_ver[1]) ? cur_ver[1] : null
    if (ver == null) {
        // unversioned: two objects merge key by key; anything else lands on top
        if (is_plain_obj(val) && cur_is_obj) {
            for (const k of Object.keys(val))
                scan_change(val[k], null, cur_val[k], cur_sub ? cur_sub[k] : null, path.concat(k), replaced)
        } else if (cur_is_obj) replaced.push(path)
        return
    }
    const num = x => Array.isArray(x) ? x[0] : x
    const n = num(ver), cn = cur_ver == null ? -1 : num(cur_ver)
    if (n < cn) return                                    // the merge will ignore it
    if (n > cn) { if (cur_is_obj) replaced.push(path); return } // newer: replaces what is there
    if (is_plain_obj(val) && cur_is_obj && Array.isArray(ver)) {
        for (const k of Object.keys(ver[1])) {
            if (val[k] === undefined) val[k] = null       // version-only = delete: say so
            scan_change(val[k], ver[1][k], cur_val[k], cur_sub ? cur_sub[k] : null, path.concat(k), replaced)
        }
        for (const k of Object.keys(val))
            if (ver[1][k] == null) scan_change(val[k], null, cur_val[k], cur_sub ? cur_sub[k] : null, path.concat(k), replaced)
    } else if (cur_is_obj) replaced.push(path)            // same version: the tie-break may replace it
}
// Who may replace an existing object wholesale. `pub` is null for unsigned writes.
function replace_allowed(room, pub, replaced) {
    if (pub && ADMIN_PUBKEYS.has(pub)) return null
    const owner = room.shelf[0] && room.shelf[0].owner
    const is_owner = !!(pub && owner && owner !== 'seed' && pub === owner)
    for (const p of replaced) {
        if (p.length === 0) return 'cannot replace a whole room'
        if (p[0] === 'users') {
            // your own record, and nothing above it
            if (pub && p.length >= 2 && p[1] === pub) continue
            return 'users scope'
        }
        if (is_owner) continue
        if (p.length === 1) return 'only the owner may replace all of "' + p[0] + '"'
        // deeper paths (one tile, one lib entry) fall to the per-key rules
    }
    return null
}

function check_change(room, incoming) {
    if (!Array.isArray(incoming) || incoming.length !== 2) return 'bad change shape'
    const [val, ver] = incoming
    if (!is_plain_obj(val)) return 'a room must be an object'
    const e = check_shelf(val, ver, room.shelf[1], { n: LIMITS.nodes }, 0)
    if (e) return e
    if (val.N != null && !(Number.isInteger(val.N) && val.N >= 1 && val.N <= LIMITS.room_n))
        return 'N must be a whole number from 1 to ' + LIMITS.room_n
    return null
}

// ---------- seed a small starter world ----------
//
// Theme: a small dreamscape. The hub is a meadow; walk in any direction to
// hit a different biome.
//
// Topology:
//
//                          [observatory]   ← starfield ceiling
//                                |
//          [forest] -- [meadow] -- [shore]
//                          |          |
//                        [cave]     [sea]
//
// The "diagonal seam" gimmick is most fun at meadow's NE corner:
//   meadow.north = observatory   (purple/black with twinkling stars)
//   meadow.east  = shore         (sand + water)
//   observatory.east = void      (deep starfield, distinct from shore.north)
//   shore.north  = lighthouse    (stone + a beacon shader)
// Walking up-right at meadow's NE you'll see void (stars) on one side of
// the seam and the lighthouse stones on the other. Cool.

// Each room gets a `lib` map of named shader sources, and tile slots
// reference them by `src_id`. This both deduplicates shader source over the wire
// and gives clients a stable type tag for each tile (the lib id) — useful
// for cross-tile effects like blending sand into water at boundaries.
function seed_room(key, fill, edges, lib, extras = {}) {
    const N = 10
    const tiles = {}
    for (let y = 0; y < N; y++) {
        for (let x = 0; x < N; x++) {
            tiles[`${x},${y}`] = fill(x, y)
        }
    }
    const room = {
        N,
        tiles,
        lib: lib || {},
        north: edges.north || null,
        east:  edges.east  || null,
        south: edges.south || null,
        west:  edges.west  || null,
        owner: 'seed',
        comm: '/comm',
        users: {},
        ...extras,
    }
    const r = get_room(key)
    shelf_merge(r.shelf, room)
}

// Tile factories. A tile holds two slots — `base` and `overlay` — each
// of which is a "game_object". A game_object is the universal renderable
// thing: tile bases, tile overlays, items in user bags, trophies, and
// future mini-games are all the same shape. Common fields:
//   src_id           ref into room.lib (preferred path; gives shared type tag)
//   src              inline GLSL source (no shared type tag)
//   color            flat color escape hatch
//   box              [w, h] in tiles (defaults [1, 1])
//   walkable         (base) false => solid square obstacle
//   obstacle_radius  (overlay) narrow circular hitbox
//   door             { room, x, y } teleport target
//
// The base determines the tile's "type" for neighbor logic — so
// grass-with-tree-overlay still counts as grass when its grass neighbors
// decide whether they're at a different-type boundary.
const tile_ref = (base_id, overlay_id) =>
    overlay_id ? { base: { src_id: base_id }, overlay: { src_id: overlay_id } }
               : { base: { src_id: base_id } }
const tile_door = (base_id, door) =>
    ({ base: { src_id: base_id, door } })

// ---- shader-tile sources (kept terse) ----
//
// `user_main(vec2 uv)` returns an RGBA color. Available uniforms:
//   u_time (seconds), u_tile (vec2 of tile world (x,y) coords),
//   u_neighbors[9] (3x3 type-tag grid for the tile and its neighbors).
// All shaders share a tiny noise prelude to avoid repetition.
//
// Implementation note: value-noise has C1-but-not-C2 creases along its
// integer lattice. When p is in tile coordinates (p = uv + u_tile, uv ∈
// [0,1]), those lattice creases align with the tile boundaries — visible
// as faint grid lines on solid biomes (sand, stone, grass).
//
// Two mitigations baked in here:
//   1. Each fbm octave rotates p by a non-axis-aligned angle so subsequent
//      octaves' lattices don't share a crease line with octave 0.
//   2. Octave 0 is multiplied by a non-integer prefactor PHI so the base
//      lattice itself doesn't snap to tile bounds either.
const SH_PRELUDE = `
float h2(vec2 p) { return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453); }
float vn(vec2 p) {
    vec2 i = floor(p), f = fract(p);
    vec2 u = f*f*(3.0-2.0*f);
    return mix(mix(h2(i), h2(i+vec2(1,0)), u.x),
               mix(h2(i+vec2(0,1)), h2(i+vec2(1,1)), u.x), u.y);
}
const mat2 _NOISE_ROT = mat2( 0.80, 0.60,
                             -0.60, 0.80); // ~36.87° rotation
const float _PHI = 1.6180339; // golden ratio — no resonance with integer tiles
float fbm2(vec2 p) {
    p *= _PHI;
    float v = 0.0, a = 0.5;
    for (int i = 0; i < 4; i++) {
        v += a * vn(p);
        p = _NOISE_ROT * p * 2.0;
        a *= 0.5;
    }
    return v;
}
`

const SH_WATER = SH_PRELUDE + `
// Three layered scales of motion give water its characteristic feel:
//   - SLOW swells: low-frequency height that the surface rides on top of.
//   - MED waves:   the visible wave pattern (the thing the eye latches onto).
//   - FINE chop:   tiny breakup so peaks aren't smooth-uniform.
// On top of that, drifting caustics — bright sub-surface light patterns
// computed from a domain-warped distance field. And occasional specular
// glints where local "slope" is steep enough.

float water_caustic(vec2 p, float t) {
    // Real caustics look meshy but the lines aren't perfectly
    // orthogonal — two perpendicular sine families produce an obvious
    // square grid even after rotation. Use THREE sine families at
    // non-perpendicular angles, plus per-direction phase drift, so the
    // interference pattern is irregular.
    //
    // Domain-warp the position with slow fbm so the mesh morphs over
    // time rather than just translating.
    vec2 warp = 0.6 * vec2(fbm2(p * 1.3 + vec2(t*0.15, 0.0)),
                           fbm2(p * 1.3 - vec2(0.0, t*0.12)));
    vec2 q = p + warp;
    // Three directions at 0°, 67°, 131° — pairwise non-orthogonal,
    // ratios irrational with the tile grid.
    vec2 d1 = vec2(1.00,  0.00);
    vec2 d2 = vec2(0.39,  0.92);
    vec2 d3 = vec2(-0.66, 0.75);
    float k = 1.7;
    float s1 = abs(sin(dot(q, d1) * k + t * 0.40));
    float s2 = abs(sin(dot(q, d2) * k + t * 0.31));
    float s3 = abs(sin(dot(q, d3) * k - t * 0.27));
    float caustic = (s1 + s2 + s3) / 3.0;
    caustic = 1.0 - caustic;
    caustic = pow(max(caustic, 0.0), 5.0);
    return caustic;
}

vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    float t = u_time;

    // ── height: layered scales of motion, none with obvious tile-period ──
    // Very long swells: ~12-18 tile wavelength. Use sin in directions
    // that aren't axis-aligned so the wavefronts cross the tile grid at
    // a slant (no aligned repetition).
    float ang1 = 0.45;            // ~26°
    float ang2 = 1.32;            // ~76°
    vec2  k1   = vec2(cos(ang1), sin(ang1)) * 0.42;   // λ ≈ 15 tiles
    vec2  k2   = vec2(cos(ang2), sin(ang2)) * 0.55;   // λ ≈ 11 tiles
    float swell = sin(dot(p, k1) + t * 0.16) * 0.55
                + sin(dot(p, k2) - t * 0.12) * 0.45;

    // Big-scale fbm "current" — coherent over ~6-12 tiles, gives broad
    // dark/light bands that drift independently of swells. Sample at a
    // rotated, irrational scale so its noise lattice doesn't resonate
    // with the integer tile grid.
    mat2 cur_rot  = mat2(0.91, 0.42, -0.42, 0.91); // ~25°
    vec2 cur_p    = cur_rot * (p * 0.137);
    float current = fbm2(cur_p + vec2(t * 0.04, -t * 0.03));

    // Medium-scale waves: dominant features ~3 tiles wide (was ~1-2).
    // Different rotation than the current layer so lattices don't align.
    mat2 wave_rot = mat2(0.71, -0.71, 0.71, 0.71); // 45°
    vec2 wave_p   = wave_rot * (p * 0.31);
    float waves   = fbm2(wave_p + vec2(t * 0.08, t * 0.11));

    // Fine breakup so peaks aren't smooth-uniform.
    float chop  = fbm2(p * 4.0 - vec2(t * 0.22, t * 0.14));

    float h = 0.42
            + 0.18 * swell
            + 0.18 * (current - 0.5)
            + 0.24 * (waves   - 0.5)
            + 0.06 * (chop    - 0.5);

    // ── color: depth gradient + slow tint shift ──
    float tint = 0.5 + 0.5 * sin(t * 0.04);
    vec3 deep  = mix(vec3(0.04, 0.10, 0.30), vec3(0.05, 0.12, 0.40), tint);
    vec3 shal  = mix(vec3(0.20, 0.55, 0.78), vec3(0.30, 0.70, 0.85), tint);
    vec3 col   = mix(deep, shal, smoothstep(0.30, 0.80, h));

    // ── caustics: drifting sub-surface light mesh ──
    float caustic_strength = smoothstep(0.30, 0.65, h);
    float c = water_caustic(p * 0.7, t);
    col += vec3(0.55, 0.85, 1.0) * c * caustic_strength * 0.55;

    // ── foam ──
    // Two layered single-octave value-noise samples at low scales,
    // rotated by different oblique angles to break alignment with the
    // tile grid. fbm at this scale visibly aliases to per-tile dots
    // (its high-frequency octaves resonate); single-octave avoids it.
    // The product gives patchy, irregularly-shaped foam clusters.
    vec2 fpA = mat2(0.83, 0.55, -0.55, 0.83) * p; // ~33°
    vec2 fpB = mat2(0.34, 0.94, -0.94, 0.34) * p; // ~70°
    float zoneA = vn(fpA * 0.31 + vec2(t * 0.03, 0.0));
    float zoneB = vn(fpB * 0.18 - vec2(0.0, t * 0.02));
    float foam = smoothstep(0.55, 0.85, zoneA * zoneB + 0.10 * (h - 0.5));
    col += vec3(0.85, 0.92, 1.0) * foam * 0.6;

    // ── sun glints: rare specular highlights at steep peaks ──
    float slope = abs(fbm2(p * 5.0 + t * 0.3)
                    - fbm2(p * 5.0 + t * 0.3 + vec2(0.05, 0.0))) * 12.0;
    float glint_mask = smoothstep(0.65, 0.85, h)
                     * smoothstep(0.55, 0.85, slope)
                     * smoothstep(0.20, 0.55, c);
    float sun_dir = 0.5 + 0.5 * sin(p.x * 0.6 - p.y * 0.4 + t * 0.07);
    col += vec3(1.0, 0.95, 0.80) * glint_mask * sun_dir * 1.2;

    // ── subtle shore foam: narrow, soft band where this water tile
    // abuts a different-typed neighbor. Custom narrower band (smaller
    // "padding") than edge_blend's 0.35 radius — we want a hint, not a
    // statement, since the sand side already sells the transition.
    //
    // Distance to nearest different-typed boundary, including diagonal
    // corners (when only the diagonal neighbor differs and both flanking
    // cardinals match self, we want a small wedge of foam in the corner).
    float L = uv.x, R = 1.0 - uv.x, U = uv.y, D = 1.0 - uv.y;
    float dN = same(0,-1) ? 1.0 : U;
    float dS = same(0, 1) ? 1.0 : D;
    float dE = same(1, 0) ? 1.0 : R;
    float dW = same(-1,0) ? 1.0 : L;
    float dNW = (!same(-1,-1) && same(-1,0) && same(0,-1)) ? max(L, U) : 1.0;
    float dNE = (!same( 1,-1) && same( 1,0) && same(0,-1)) ? max(R, U) : 1.0;
    float dSW = (!same(-1, 1) && same(-1,0) && same(0, 1)) ? max(L, D) : 1.0;
    float dSE = (!same( 1, 1) && same( 1,0) && same(0, 1)) ? max(R, D) : 1.0;
    float dist = min(min(min(dN, dS), min(dE, dW)),
                     min(min(dNW, dNE), min(dSW, dSE)));
    if (dist < 0.18) {
        float band = (1.0 - smoothstep(0.04, 0.18, dist))
                   * (0.55 + 0.45 * fbm2(p * 9.0 + t*0.3));
        float surge = 0.6 + 0.4 * sin(t * 0.7 + p.x * 1.7 - p.y * 1.3);
        col = mix(col, vec3(0.95, 0.97, 1.0), band * surge * 0.35);
    }

    return vec4(col, 1.0);
}
`

const SH_STARFIELD = SH_PRELUDE + `
vec4 user_main(vec2 uv) {
    // Continuous-across-tiles nebula: drift fbm in world coords (uv +
    // u_tile) so the dark-purple variation flows seamlessly between tiles.
    // No more vertical-gradient resets at tile boundaries.
    vec2 p = uv + u_tile;
    float t = u_time;
    float n1 = fbm2(p * 0.9 + vec2(t * 0.04, t * 0.02));
    float n2 = fbm2(p * 2.4 - vec2(t * 0.03, t * 0.05));
    float v  = 0.55 * n1 + 0.45 * n2;
    vec3 deep = vec3(0.02, 0.01, 0.06);
    vec3 lit  = vec3(0.10, 0.04, 0.20);
    vec3 col  = mix(deep, lit, smoothstep(0.30, 0.85, v));
    // Occasional brighter "nebular" glow where v peaks
    float glow = smoothstep(0.75, 0.95, v);
    col += vec3(0.18, 0.05, 0.30) * glow * 0.45;

    // Stars: deterministic from u_tile (twinkle with time). Crisp
    // pinpoint centers with a tight inner core plus a faint outer halo.
    for (int k = 0; k < 4; k++) {
        float fk = float(k);
        vec2 cell = u_tile + vec2(fk*0.31, fk*0.71);
        vec2 sp = vec2(h2(cell), h2(cell + 13.0));
        float d = length(uv - sp);
        float tw = 0.5 + 0.5 * sin(u_time * (1.5 + h2(cell)*4.0) + h2(cell)*6.28);
        // Sharp core: smaller radius, sharper falloff, brighter peak.
        float core = smoothstep(0.018, 0.0, d);
        // Faint halo for a hint of glow without blurring the point.
        float halo = smoothstep(0.06, 0.012, d);
        float star = (1.6 * core + 0.18 * halo) * (0.4 + 0.6 * tw);
        vec3 tint = mix(vec3(1.0, 0.95, 0.8), vec3(0.7, 0.85, 1.0), h2(cell + 7.0));
        col += tint * star;
    }

    // ── shooting star ──
    // Time is divided into windows of WIN seconds; each window has one
    // shooting star, with start position, direction, and speed chosen
    // deterministically from the window index. The streak appears
    // briefly in the middle of its window. Every client computes the
    // same window from the shared u_time, so all see the same star.
    float WIN = 2.5; // seconds per shooting-star window
    float win_idx = floor(u_time / WIN);
    float win_t   = u_time - win_idx * WIN;
    // Wrap win_idx into a small range so wseed stays small and hash
    // precision is identical across renderings (and tabs). 997 is a
    // prime so we cycle through "new-feeling" stars over ~41 minutes.
    float win_w = mod(win_idx, 997.0);
    vec2  wseed = vec2(win_w * 0.137, win_w * 0.713);
    // Spawn anywhere in a small region (8 tiles wide) near the world
    // origin, so streaks consistently appear in the observatory's
    // starfield patch. This is the player's view-relevant area.
    vec2  start = vec2(h2(wseed) * 8.0 - 1.0,
                       h2(wseed + 1.7) * 8.0 - 1.0);
    float angle = h2(wseed + 3.1) * 6.2831853;
    vec2  dir   = vec2(cos(angle), sin(angle));
    float speed_s = 8.0 + 5.0 * h2(wseed + 5.5);
    float SHOW = 1.1;
    float vis_start = (WIN - SHOW) * 0.5;
    float local = win_t - vis_start;
    if (local > 0.0 && local < SHOW) {
        // head position at this moment
        vec2 head = start + dir * speed_s * local;
        // tail extends behind by TAIL tiles
        float TAIL = 2.5;
        vec2 tail_end = head - dir * TAIL;
        // distance from this fragment to the line segment (head ↔ tail)
        vec2 ab = head - tail_end;
        vec2 ap = p - tail_end;
        float tt = clamp(dot(ap, ab) / max(dot(ab, ab), 1e-6), 0.0, 1.0);
        vec2 closest = tail_end + tt * ab;
        float dseg = length(p - closest);
        // streak intensity: bright thin core that fades along the trail
        // (head bright, tail faint) and fades in/out at the ends of SHOW
        float core_r = 0.04;
        float thickness = smoothstep(core_r, 0.0, dseg);
        // along-streak brightness — head (tt=1) brightest, tail (tt=0) dim
        float along = pow(tt, 1.6);
        // window envelope so it doesn't pop on/off
        float env = smoothstep(0.0, 0.10 * SHOW, local) *
                    (1.0 - smoothstep(0.85 * SHOW, SHOW, local));
        float streak = thickness * along * env;
        // soft halo
        float halo_s = smoothstep(0.16, 0.04, dseg) * along * env * 0.25;
        col += vec3(1.0, 0.95, 0.85) * (streak * 1.6 + halo_s);
    }

    return vec4(col, 1.0);
}
`

const SH_LAVA = SH_PRELUDE + `
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    float t = u_time * 0.6;
    float f = fbm2(p*3.0 + vec2(0.0, -t));
    float g = fbm2(p*6.0 + vec2(t*0.5, t*0.7));
    float v = 0.55 * f + 0.45 * g;
    // crack pattern: dark seams between bright cells
    float crack = smoothstep(0.42, 0.50, v) - smoothstep(0.50, 0.58, v);
    vec3 hot  = vec3(1.0, 0.55, 0.10);
    vec3 cool = vec3(0.35, 0.05, 0.02);
    vec3 col  = mix(cool, hot, smoothstep(0.30, 0.85, v));
    // pulsing brightness
    col *= 0.85 + 0.25 * sin(u_time * 1.5 + p.x*2.0);
    col += vec3(1.0, 0.9, 0.4) * crack * 0.6;
    return vec4(col, 1.0);
}
`

// Beacon overlay: a rotating sweep of light over a stone base. The base
// stone shows through the alpha; we only emit the light contribution.
const SH_BEACON = SH_PRELUDE + `
vec4 user_main(vec2 uv) {
    vec2 p = uv * 2.0 - 1.0;
    float r = length(p);
    float a = atan(p.y, p.x);
    float beam = pow(max(0.0, cos(a - u_time * 1.2)), 24.0);
    float glow = smoothstep(1.0, 0.0, r);
    // additive light: combine the rotating beam with a soft halo
    float light = beam * glow * 1.5 + glow * 0.15;
    // pre-multiplied feel: emit warm light scaled by intensity, with
    // alpha = intensity so the base stone shows through where dim.
    vec3 hue = vec3(1.0, 0.95, 0.70);
    return vec4(hue * light, clamp(light, 0.0, 1.0));
}
`

const SH_GRASS = SH_PRELUDE + `
// Narrow edge band (~0.18 tile radius) instead of the prelude's 0.35.
float _grass_eb(vec2 uv) {
    float L = uv.x, R = 1.0 - uv.x, U = uv.y, D = 1.0 - uv.y;
    float dN = same(0,-1) ? 1.0 : U;
    float dS = same(0, 1) ? 1.0 : D;
    float dE = same(1, 0) ? 1.0 : R;
    float dW = same(-1,0) ? 1.0 : L;
    float dNW = (!same(-1,-1) && same(-1,0) && same(0,-1)) ? max(L, U) : 1.0;
    float dNE = (!same( 1,-1) && same( 1,0) && same(0,-1)) ? max(R, U) : 1.0;
    float dSW = (!same(-1, 1) && same(-1,0) && same(0, 1)) ? max(L, D) : 1.0;
    float dSE = (!same( 1, 1) && same( 1,0) && same(0, 1)) ? max(R, D) : 1.0;
    float d = min(min(min(dN, dS), min(dE, dW)),
                  min(min(dNW, dNE), min(dSW, dSE)));
    return 1.0 - smoothstep(0.0, 0.18, d);
}

vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    float f = fbm2(p*4.0 + vec2(0.0, u_time*0.05));
    vec3 a = vec3(0.18, 0.42, 0.22);
    vec3 b = vec3(0.30, 0.58, 0.28);
    vec3 col = mix(a, b, f);
    // tiny darker speckles for blade detail
    float sp = step(0.86, fbm2(p*16.0));
    col -= sp * 0.10;
    // High-frequency grain: fine per-pixel modulation.
    float grain = fbm2(p * 60.0) - 0.5;
    col += vec3(0.06, 0.10, 0.05) * grain;

    // Edges that abut a different-type tile: a narrow dry/bare band.
    float eb = _grass_eb(uv);
    if (eb > 0.0) {
        float jitter = fbm2(p * 9.0) * 0.35;
        float dry  = smoothstep(0.30, 0.85, eb + jitter - 0.20);
        float bare = smoothstep(0.65, 0.98, eb + jitter * 0.5);
        vec3 dry_col  = mix(col, vec3(0.40, 0.36, 0.18), 0.65);
        vec3 dirt_col = mix(vec3(0.42, 0.30, 0.18), vec3(0.55, 0.42, 0.25),
                            fbm2(p*10.0));
        col = mix(col, dry_col,  dry);
        col = mix(col, dirt_col, bare);
    }
    return vec4(col, 1.0);
}
`

// Tree shader (OVERLAY on grass).
//
// Each tree has:
//   - A fixed root point at the bottom of the tile (random per tree).
//   - A "skeleton" of 6 leaf-nodes around an offset center; each leaf
//     node sways with its own phase/freq/amplitude (params hashed from
//     u_tile so every tree has its own rhythm, deterministically).
//   - Branches: thin lines from the root up to each leaf node. These
//     bend in the direction of the leaf-node sway (so branches lean
//     with the canopy).
//   - A canopy: soft union of disks around the leaf nodes. The whole
//     tree is scaled by a per-tree SIZE factor — when small, the
//     canopy retreats and reveals the branches between root and leaves.
//
// The root itself does NOT move (it's where the tree meets the earth).
const SH_TREE = SH_PRELUDE + `
// Tree (TALL overlay): drawn into a 3-wide × 3-tall box anchored at the
// tile's bottom edge (so the anchor tile is the bottom-middle cell of a
// 3×3 grid; the canopy can extend up two full tiles above).
//
// Box coordinates (with u_box_size = (3, 3)):
//   uv ∈ [0,1] across the box.
//   p_box.x = (uv.x - 0.5) * 3   ∈ [-1.5, 1.5]   (centered on anchor x)
//   p_box.y = (uv.y - 1.0) * 3   ∈ [-3, 0]       (0 at bottom, -3 at top)
// The anchor tile's footprint is p_box ∈ [-0.5, 0.5] × [-1, 0].
// The trunk's root is on the bottom edge (p_box.y = 0) somewhere in the
// anchor tile's x-range; the canopy extends upward.

float t_hash(float k) { return fract(sin(dot(u_tile, vec2(12.9898, 78.233)) + k) * 43758.5453); }

float disk(vec2 p, vec2 c, float r, float soft) {
    return smoothstep(r + soft, r - soft, length(p - c));
}

float seg_dist(vec2 p, vec2 a, vec2 b) {
    vec2 ab = b - a;
    float t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-6), 0.0, 1.0);
    return length(p - (a + t * ab));
}

vec4 user_main(vec2 uv) {
    // Box-space coords: x ∈ [-1.5, 1.5], y ∈ [-3, 0].
    // y = 0 is the bottom of the box (the anchor tile's bottom edge);
    // y = -3 is the top of the box (two tiles above the anchor).
    vec2 p = vec2((uv.x - 0.5) * 3.0, (uv.y - 1.0) * 3.0);

    // ── per-tree params ──
    // Size scales the canopy & trunk. The 3×3 box is 3 tiles wide and
    // 3 tiles tall; canopy radii stay small enough that even the
    // tallest trees fit horizontally, while being positioned high
    // enough vertically (via center.y) to fill close to the full
    // 3-tile vertical reach.
    float size = 0.55 + 0.65 * t_hash(0.3);    // [0.55, 1.20]
    vec2  root = vec2((t_hash(0.7) - 0.5) * 0.3, 0.0);
    // Canopy center: high above the root, scaled so big trees reach
    // the top of the 3-tile-tall box (top ≈ center.y - radius - sway).
    vec2  center = root + vec2(0.0, -1.2 * size);
    float wind_phase_base = t_hash(7.7) * 6.2831853;

    // ── leaf-node rest positions, swayed positions, AND the rest
    //    positions kept around for noise sampling so the texture
    //    moves with each leaf (a fragment near a swaying leaf sees
    //    its noise translate along with it). ──
    vec2 leafpos[8];      // current swayed positions
    vec2 leafsway[8];     // pure sway delta (current_pos - rest_pos)
    for (int i = 0; i < 8; i++) {
        float fi = float(i);
        float angle = mix(3.14159, 6.28319, fi / 7.0)
                    + (t_hash(fi*1.3) - 0.5) * 0.5;
        float ring  = (0.45 + (t_hash(fi*1.9 + 1.0) - 0.5) * 0.20) * size;
        vec2  rest  = center + vec2(cos(angle), sin(angle)) * ring;
        float amp   = (0.07 + 0.05 * t_hash(fi*2.7 + 2.0)) * size;
        float freq  =  0.55 + 0.50 * t_hash(fi*3.1 + 3.0);
        float phase = wind_phase_base + t_hash(fi*4.4 + 4.0) * 6.2831853;
        float dir   = t_hash(fi*5.3 + 5.0) * 6.2831853;
        vec2  sway  = vec2(cos(dir), sin(dir)) * sin(u_time * freq + phase) * amp;
        float h_factor = clamp(-rest.y / 2.0, 0.0, 1.0);
        sway *= (0.4 + 0.6 * h_factor);
        leafsway[i] = sway;
        leafpos[i]  = rest + sway;
    }

    // ── canopy: union of disks; remember which leaf "owns" this
    //    fragment so we can sample its texture relative to that leaf. ──
    // Disk radii — kept small enough that the union plus any sway
    // stays inside the 3×2 box.
    float canopy = 0.0;
    vec2  owner_sway = vec2(0.0);
    // Per-leaf brightness multiplier — each disk gets its own random
    // shade so the canopy reads as multiple distinct leafy clusters
    // rather than a uniform blob.
    float owner_shade = 1.0;
    for (int i = 0; i < 8; i++) {
        float fi = float(i);
        float radius = (0.38 + 0.08 * t_hash(fi*6.7 + 6.0)) * size;
        float d = disk(p, leafpos[i], radius, 0.05);
        if (d > canopy) {
            canopy = d;
            owner_sway = leafsway[i];
            // shade in [0.65, 1.20]: some leaves notably darker, some
            // brighter; a few sit at neutral.
            owner_shade = 0.65 + 0.55 * t_hash(fi * 13.7 + 0.4);
        }
    }

    // ── trunk axis with sway ──
    float trunk_sway_amt = sin(u_time * 0.6 + wind_phase_base) * 0.05 * size;
    float trunk_top_y = center.y - 0.30 * size;
    float h = clamp((root.y - p.y) / max(root.y - trunk_top_y, 1e-3), 0.0, 1.0);

    // ── branches ──
    float branches = 0.0;
    for (int i = 0; i < 8; i++) {
        float fi = float(i);
        float fh = 0.4 + 0.6 * t_hash(fi * 8.1 + 8.0);
        float fy = mix(root.y, trunk_top_y, fh);
        float fx = root.x + trunk_sway_amt * fh;
        vec2  fork = vec2(fx, fy);
        float d = seg_dist(p, fork, leafpos[i]);
        float thickness = (0.05 + 0.02 * (1.0 - fh)) * size;
        branches = max(branches, smoothstep(thickness, thickness*0.4, d));
    }

    // ── leaf color: noise sampled relative to the OWNING leaf, so the
    //    texture translates with the leaf as it sways. ──
    vec2 leaf_uv = (p - owner_sway);  // un-sway: subtract the leaf's
                                       // current sway so we sample the
                                       // SAME noise position regardless
                                       // of where the leaf has drifted to
    // Add a per-tree seed so different trees get different textures
    // (without it, all trees would share one noise pattern in shader-
    // local space). u_tile already differs per tree.
    vec2 nseed = leaf_uv + u_tile * 5.3;
    float fine   = fbm2(nseed * 22.0);
    float coarse = fbm2(leaf_uv * 6.0 + u_tile * 1.7);
    float shade  = 0.55 * fine + 0.45 * coarse;
    float hue_jitter = (t_hash(11.1) - 0.5) * 0.10;
    vec3  dark  = vec3(0.05, 0.18, 0.08) + vec3(hue_jitter*0.4, hue_jitter, 0.0);
    vec3  light = vec3(0.12, 0.36, 0.14) + vec3(hue_jitter*0.4, hue_jitter, 0.0);
    vec3  leaf  = mix(dark, light, shade);
    leaf *= 1.0 - 0.20 * step(0.78, fbm2(leaf_uv * 32.0 + u_tile * 9.0));
    // Per-leaf-cluster shade (each leaf disk has its own random
    // brightness so the canopy reads as distinct clumps).
    leaf *= owner_shade;
    // soft inner shadow centered on canopy center
    float rc = length(p - center) / (1.4 * size);
    leaf *= mix(0.78, 1.0, 1.0 - clamp(rc, 0.0, 1.0));

    // ── trunk silhouette ──
    float trunk_x = abs((p.x - root.x) - trunk_sway_amt * h);
    float trunk_thickness = (0.14 - 0.05 * h) * size;
    float trunk = smoothstep(trunk_thickness, trunk_thickness * 0.5, trunk_x)
                * smoothstep(trunk_top_y - 0.05, trunk_top_y, p.y)
                * (1.0 - smoothstep(root.y - 0.02, root.y + 0.02, p.y));

    // ── compose ──
    vec3 wood = vec3(0.20, 0.12, 0.06);
    vec4 c = vec4(0.0);
    float wood_a = max(branches, trunk * 0.9);
    c = mix(c, vec4(wood, 1.0), wood_a);
    c = mix(c, vec4(leaf, 1.0), canopy);
    return c;
}
`

const SH_STONE = SH_PRELUDE + `
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    float f = fbm2(p*6.0);
    float g = fbm2(p*14.0);
    vec3 col = mix(vec3(0.30, 0.30, 0.34), vec3(0.55, 0.55, 0.58),
                   smoothstep(0.30, 0.75, f));
    col -= step(0.70, g) * 0.06;  // small dark speckles

    // Brick pattern. Aligned to the tile grid: 2 brick rows per tile
    // (so horizontal mortar lines fall at tile bounds AND mid-tile),
    // and 2 bricks per row, offset 0.5 brick on alternating rows. The
    // result: continuous horizontal mortar lines at every 0.5 tile,
    // and vertical mortar lines at tile edges that alternate which
    // rows they appear in (the "dashed" verticals).
    //
    // p is in tile-coordinates (uv + u_tile). Scaling by 2 gives us
    // brick coordinates: integer y = brick row, integer x = brick column.
    vec2 b = p * 2.0;
    float row = floor(b.y);
    b.x += 0.5 * mod(row, 2.0);
    vec2 fb = abs(fract(b) - 0.5);
    // mortar threshold is the same on both axes (uniform seam width)
    float mortar = smoothstep(0.47, 0.50, max(fb.x, fb.y));
    col -= mortar * 0.13;

    // edge transition (matches the rest of the world): rim shadow where
    // stone abuts a different-typed tile, so the masonry doesn't look
    // pasted on top of grass / sand / etc.
    float eb = edge_blend(uv);
    if (eb > 0.0) {
        float rim = smoothstep(0.55, 0.95, eb);
        col *= mix(1.0, 0.55, rim);
    }
    return vec4(col, 1.0);
}
`

const SH_SAND = SH_PRELUDE + `
// Narrow edge band (~0.18 tile radius) instead of the prelude's 0.35.
float _sand_eb(vec2 uv) {
    float L = uv.x, R = 1.0 - uv.x, U = uv.y, D = 1.0 - uv.y;
    float dN = same(0,-1) ? 1.0 : U;
    float dS = same(0, 1) ? 1.0 : D;
    float dE = same(1, 0) ? 1.0 : R;
    float dW = same(-1,0) ? 1.0 : L;
    float dNW = (!same(-1,-1) && same(-1,0) && same(0,-1)) ? max(L, U) : 1.0;
    float dNE = (!same( 1,-1) && same( 1,0) && same(0,-1)) ? max(R, U) : 1.0;
    float dSW = (!same(-1, 1) && same(-1,0) && same(0, 1)) ? max(L, D) : 1.0;
    float dSE = (!same( 1, 1) && same( 1,0) && same(0, 1)) ? max(R, D) : 1.0;
    float d = min(min(min(dN, dS), min(dE, dW)),
                  min(min(dNW, dNE), min(dSW, dSE)));
    return 1.0 - smoothstep(0.0, 0.18, d);
}

vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    float f = fbm2(p*8.0);
    vec3 dry = mix(vec3(0.85, 0.74, 0.50), vec3(0.95, 0.86, 0.60), f);
    // High-frequency grain: tiny grain-of-sand sized variation.
    float grain = fbm2(p * 70.0) - 0.5;
    dry += vec3(0.10, 0.08, 0.05) * grain;

    float eb = _sand_eb(uv);
    vec3 wet = dry * vec3(0.60, 0.55, 0.45);
    float ripple = fbm2(p*6.0 + vec2(u_time*0.10, 0.0));
    wet *= 0.85 + 0.15 * ripple;
    float wet_amt = smoothstep(0.20, 0.85, eb);
    wet_amt *= 0.85 + 0.15 * sin(u_time * 0.6 + p.x * 0.7 + p.y * 0.5);

    vec3 col = mix(dry, wet, wet_amt);
    return vec4(col, 1.0);
}
`

// === rooms ===

// Shared library used in every seeded room. (Each room redundantly carries
// Door — solid black with a subtle outline (Zelda-style entrance).
const SH_DOOR = SH_PRELUDE + `
vec4 user_main(vec2 uv) {
    return vec4(0.0, 0.0, 0.0, 1.0);
}
`

// Lab floor — modern/sci-fi: dark metallic plates with subtle grid lines
// and slow-pulsing cyan glow. The grid brightens around the nearest user
// (proximity-driven activation, like the floor reacts to your presence).
const SH_LAB_FLOOR = SH_PRELUDE + `
vec4 user_main(vec2 uv) {
    vec2 p = uv + u_tile;
    // base: cool dark metallic
    float n  = fbm2(p * 4.0) * 0.15;
    vec3 base = vec3(0.10, 0.13, 0.16) + n;
    // grid: a 2-cell-per-tile grid with thin lines
    vec2 g = abs(fract(p * 2.0) - 0.5);
    float line = smoothstep(0.46, 0.50, max(g.x, g.y));
    // pulse the lines slowly so the lab feels "alive"
    float pulse = 0.6 + 0.4 * sin(u_time * 0.7 + p.x * 0.3 + p.y * 0.2);
    // Proximity to the nearest user: closer = brighter, more saturated.
    // Distance from THIS fragment (in world coords) to the user.
    float d_user = length(p - u_nearest_user);
    // soft falloff over ~3 tiles. 1 right at the user, 0 past 3 tiles.
    float prox = 1.0 - smoothstep(0.0, 3.0, d_user);
    // Line color: dim cyan when far, bright saturated cyan when close.
    vec3 line_dim    = vec3(0.20, 0.55, 0.70);
    vec3 line_bright = vec3(0.40, 0.95, 1.30);
    vec3 line_col    = mix(line_dim, line_bright, prox);
    // Line intensity also grows with proximity.
    float line_amt = line * pulse * (0.7 + 0.6 * prox);
    vec3 col = mix(base, line_col, line_amt);
    // gentle base-color brightening near the user too (a cyan halo)
    col += vec3(0.05, 0.12, 0.18) * prox;
    // very fine specular grain to read as polished metal
    col += vec3(0.04) * (fbm2(p * 60.0) - 0.5);
    return vec4(col, 1.0);
}
`

// Console — a glowing, animated holographic device. Sits on a tile as
// the lab's centerpiece. Drawn as an OVERLAY over the lab floor (alpha 0
// outside).
const SH_CONSOLE = SH_PRELUDE + `
vec4 user_main(vec2 uv) {
    vec2 p = uv * 2.0 - 1.0;
    float r = length(p);
    // base ring (the console housing) — dark metal donut
    float ring   = smoothstep(0.85, 0.78, r) * smoothstep(0.50, 0.55, r);
    // floating holographic ball above, rotating colors
    float ball   = smoothstep(0.42, 0.32, r);
    // ball color: shifting hue with time
    vec3 hueA = vec3(0.30, 0.85, 1.00); // cyan
    vec3 hueB = vec3(0.95, 0.55, 1.00); // magenta
    vec3 hueC = vec3(0.55, 1.00, 0.65); // green
    float phase = u_time * 0.4;
    vec3 hologram = hueA * (0.5 + 0.5 * sin(phase))
                  + hueB * (0.5 + 0.5 * sin(phase + 2.094))
                  + hueC * (0.5 + 0.5 * sin(phase + 4.188));
    hologram /= 1.5;
    // pulsing glow inside the ball
    float pulse = 0.65 + 0.35 * sin(u_time * 2.0);
    // a few rotating "data lines" through the ball
    float a = atan(p.y, p.x);
    float lines = abs(sin(a * 6.0 + u_time * 1.5));
    lines = smoothstep(0.85, 1.0, lines);
    // composite
    vec4 c = vec4(0.0);
    c = mix(c, vec4(0.10, 0.12, 0.14, 1.0), ring);
    // ball: bright color, with line embellishment
    vec3 ball_col = hologram * pulse + vec3(1.0) * lines * 0.4;
    c = mix(c, vec4(ball_col, 1.0), ball);
    // outer halo glow
    float halo = smoothstep(0.95, 0.45, r) - smoothstep(0.55, 0.35, r);
    c.rgb += hologram * halo * 0.25;
    c.a   = max(c.a, halo * 0.4);
    return c;
}
`

// Welcome sign — a floating marquee spelling "MEADOW" in glowing strokes,
// hovering over the hub's house. First piece of making the hub *a place*
// (VISION.md): the world greets newcomers by name. Stroke-letter overlays
// are also the seed of signage/links tech generally.
// Overlay, box [3, 1]: three tiles wide, anchored at its tile's row.
const SH_SIGN_MEADOW = SH_PRELUDE + `
float _sg(vec2 p, vec2 a, vec2 b) {
    vec2 ab = b - a;
    float t = clamp(dot(p - a, ab) / max(dot(ab, ab), 1e-6), 0.0, 1.0);
    return length(p - (a + t * ab));
}

// Distance from p (letter-local [0,1]^2, y down) to the letter's strokes.
float letter_d(int idx, vec2 p) {
    float d = 1e9;
    if (idx == 0) {          // M
        d = min(d, _sg(p, vec2(0.15,0.85), vec2(0.15,0.15)));
        d = min(d, _sg(p, vec2(0.15,0.15), vec2(0.50,0.55)));
        d = min(d, _sg(p, vec2(0.50,0.55), vec2(0.85,0.15)));
        d = min(d, _sg(p, vec2(0.85,0.15), vec2(0.85,0.85)));
    } else if (idx == 1) {   // E
        d = min(d, _sg(p, vec2(0.20,0.15), vec2(0.20,0.85)));
        d = min(d, _sg(p, vec2(0.20,0.15), vec2(0.80,0.15)));
        d = min(d, _sg(p, vec2(0.20,0.50), vec2(0.70,0.50)));
        d = min(d, _sg(p, vec2(0.20,0.85), vec2(0.80,0.85)));
    } else if (idx == 2) {   // A
        d = min(d, _sg(p, vec2(0.15,0.85), vec2(0.50,0.15)));
        d = min(d, _sg(p, vec2(0.50,0.15), vec2(0.85,0.85)));
        d = min(d, _sg(p, vec2(0.32,0.62), vec2(0.68,0.62)));
    } else if (idx == 3) {   // D
        d = min(d, _sg(p, vec2(0.20,0.15), vec2(0.20,0.85)));
        d = min(d, _sg(p, vec2(0.20,0.15), vec2(0.60,0.15)));
        d = min(d, _sg(p, vec2(0.60,0.15), vec2(0.80,0.35)));
        d = min(d, _sg(p, vec2(0.80,0.35), vec2(0.80,0.65)));
        d = min(d, _sg(p, vec2(0.80,0.65), vec2(0.60,0.85)));
        d = min(d, _sg(p, vec2(0.60,0.85), vec2(0.20,0.85)));
    } else if (idx == 4) {   // O
        d = min(d, _sg(p, vec2(0.25,0.15), vec2(0.75,0.15)));
        d = min(d, _sg(p, vec2(0.75,0.15), vec2(0.75,0.85)));
        d = min(d, _sg(p, vec2(0.75,0.85), vec2(0.25,0.85)));
        d = min(d, _sg(p, vec2(0.25,0.85), vec2(0.25,0.15)));
    } else {                 // W
        d = min(d, _sg(p, vec2(0.15,0.15), vec2(0.30,0.85)));
        d = min(d, _sg(p, vec2(0.30,0.85), vec2(0.50,0.40)));
        d = min(d, _sg(p, vec2(0.50,0.40), vec2(0.70,0.85)));
        d = min(d, _sg(p, vec2(0.70,0.85), vec2(0.85,0.15)));
    }
    return d;
}

vec4 user_main(vec2 uv) {
    vec4 c = vec4(0.0);
    // Six letter cells across; letters live in the y band [0.22, 0.78].
    float x6 = uv.x * 6.0;
    int idx = int(floor(min(x6, 5.99)));
    // gentle per-letter bob, like the sign is drifting in a breeze
    float bob = 0.03 * sin(u_time * 1.3 + float(idx) * 0.9);
    vec2 lp = vec2(fract(x6), (uv.y - 0.22) / 0.56 + bob);
    if (lp.y < -0.15 || lp.y > 1.15) return c;
    float d = letter_d(idx, lp);
    float core = 1.0 - smoothstep(0.045, 0.075, d);
    float glow = 1.0 - smoothstep(0.05, 0.30, d);
    float shimmer = 0.75 + 0.25 * sin(u_time * 2.0 + float(idx) * 1.7 + lp.y * 3.0);
    vec3 gold = vec3(1.00, 0.85, 0.45);
    vec3 warm = vec3(1.00, 0.60, 0.25);
    c.rgb += warm * glow * 0.35 * shimmer;
    c.rgb += gold * core * 1.2 * shimmer;
    c.a = max(core, glow * 0.35 * shimmer);
    return c;
}
`

// Mandelbrot set — a single 8×8-tile display: each tile renders the
// portion of the complex plane corresponding to its position within
// the display. The shader needs to know the display's anchor (the
// world-tile coords of the top-left mandelbrot tile) so it can compute
// "which slice of the complex plane is this tile". We bake the anchor
// into the source string at room-seed time, after BFS assigns offsets.
//
// Placeholders %ANCHOR_X% and %ANCHOR_Y% are filled in by the seed code.
const SH_MANDELBROT_TEMPLATE = SH_PRELUDE + `
// World-tile coords of the display's top-left tile (filled at seed).
const float ANCHOR_X = %ANCHOR_X%;
const float ANCHOR_Y = %ANCHOR_Y%;
const float DISPLAY_TILES = 8.0;

// Map normalized display coord (s, t) ∈ [0,1]² to the complex plane.
// Default view: a classic mandelbrot framing.
vec2 to_complex(vec2 st) {
    float re = mix(-2.5, 1.0, st.x);
    float im = mix(-1.4, 1.4, st.y);
    return vec2(re, im);
}

// Iterate z = z² + c, returning a smooth iteration count for nice
// gradients (rather than integer iters which produce banding).
float mandelbrot(vec2 c, int max_iter) {
    vec2 z = vec2(0.0);
    float n = 0.0;
    for (int i = 0; i < 128; i++) {
        if (i >= max_iter) break;
        // z² = (zr² - zi², 2 zr zi)
        z = vec2(z.x*z.x - z.y*z.y, 2.0*z.x*z.y) + c;
        if (dot(z, z) > 256.0) {
            // smooth escape time: i + 1 - log2(log2(|z|))
            return float(i) + 1.0 - log2(log2(dot(z, z)) * 0.5);
        }
        n = float(i);
    }
    return -1.0; // didn't escape
}

vec4 user_main(vec2 uv) {
    // World-tile coord of this fragment.
    vec2 wpos = u_tile + uv * u_box_size;
    // Position within the display, normalized [0, 1].
    vec2 st = vec2((wpos.x - ANCHOR_X) / DISPLAY_TILES,
                   (wpos.y - ANCHOR_Y) / DISPLAY_TILES);
    // Note: in our world y is "down", but mandelbrot looks more familiar
    // with imaginary axis going up — flip st.y for the complex mapping.
    vec2 c = to_complex(vec2(st.x, 1.0 - st.y));
    float n = mandelbrot(c, 96);
    if (n < 0.0) {
        // Inside the set — pure black.
        return vec4(0.0, 0.0, 0.0, 1.0);
    }
    // Outside the set — color by smoothed iteration count.
    float t = n / 96.0;
    // A cyclic palette: shifts hues with iteration.
    vec3 col = 0.5 + 0.5 * cos(6.2831853 * (t * 1.6 + vec3(0.0, 0.33, 0.67)));
    // Darken near the boundary (low t) so the set's outline pops.
    col *= smoothstep(0.0, 0.10, t);
    return vec4(col, 1.0);
}
`

// ── Snake — first server-brained game ───────────────────────────────────
// The shader runs the simulation deterministically: each tick, every cell
// either stays as it was, increments its trail age, becomes the new head,
// or wraps around. The "decision" for what direction the snake goes this
// tick is published by the server (the brain), authoritatively, so every
// client agrees on the next state regardless of jittery local input.
//
// State texture encoding (RGBA8, 64×64):
//   Cell (0, 0):  R = head_x / 64, G = head_y / 64,
//                 B = apple_x / 64, A = apple_y / 64.
//   Cell (1, 0):  R = length / 255  (so up to 255 cells of body).
//   Other cells:  R = "age" — the iter at which this cell became head
//                 (mod 256 / 255). A body cell stays "alive" while
//                 (current_iter - age) < length.
//
// Inputs:
//   u_input.xy   the official direction this tick (set per-frame by
//                client from the server's tape).
//   u_decision_iter   the iter the server emitted this decision for —
//                clients tick the shader through iters up to this and
//                hold for higher (avoids running ahead of the server).
const SH_SNAKE = SH_PRELUDE + `
const float SIZE = 64.0;

// Sample the texel CENTERED on cell c.
//
// Our vertex shader maps v_uv.y=0 to TOP of viewport (world y-down
// convention) — but GL texture coords have v=0 at BOTTOM of the texture
// data. When we render to an FBO, the fragment at top-of-viewport
// (v_uv.y=0) writes to the TOP of the texture (texel y = SIZE-1 in
// GL's bottom-up coords). To sample "my own cell" by writing-time
// indices, we need to flip y when forming the read uv. Without this
// flip, every ping-pong copy ends up reading the vertically-mirrored
// cell, and the state visibly flips between two frames.
vec2 cell_uv(vec2 c) {
    return vec2((c.x + 0.5) / SIZE, 1.0 - (c.y + 0.5) / SIZE);
}
vec2 cell_at_uv(vec2 uv) { return floor(uv * SIZE); }

float prand(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

// Cell encoding (RGBA8, 64x64):
//   (0, 0):  R, G = head/SIZE;  B, A = apple/SIZE.
//   (1, 0):  R = length / 255.
//   body cell:  G = 1.0 (filled);  R = remaining_life / 255.
//   empty cell: G = 0.0.
// Each tick the new-head cell writes remaining = length. Every other
// body cell decrements remaining by 1 and drops (G=0) when it hits 0.
// On apple-eaten we skip the decrement so the snake grows by 1.

vec4 user_main(vec2 uv) {
    vec2 my_cell = cell_at_uv(uv);
    vec4 hdr      = texture2D(u_state, cell_uv(vec2(0.0, 0.0)));
    vec4 len_cell = texture2D(u_state, cell_uv(vec2(1.0, 0.0)));
    vec2 head     = floor(hdr.rg * SIZE + 0.5);
    vec2 apple    = floor(hdr.ba * SIZE + 0.5);
    float length  = floor(len_cell.r * 255.0 + 0.5);

    if (u_pass < 0.5) {
        // -- state update --
        if (u_iter < 0.5) {
            // Initial seed: a length-4 snake at y=32, head at x=32.
            // Body cells have staggered remaining-life so they age out
            // one per tick as the head advances.
            vec2 seed_head  = vec2(32.0, 32.0);
            vec2 seed_apple = vec2(48.0, 32.0);
            float seed_len  = 4.0;
            if (my_cell.x == 0.0 && my_cell.y == 0.0) {
                return vec4(seed_head / SIZE, seed_apple / SIZE);
            }
            if (my_cell.x == 1.0 && my_cell.y == 0.0) {
                return vec4(seed_len / 255.0, 0.0, 0.0, 1.0);
            }
            // Cells (29..32, 32) with remaining 1, 2, 3, 4 from tail to head.
            if (my_cell.y == 32.0 && my_cell.x >= 29.0 && my_cell.x <= 32.0) {
                float rem = my_cell.x - 28.0;  // 1, 2, 3, 4
                return vec4(rem / 255.0, 1.0, 0.0, 1.0);
            }
            return vec4(0.0, 0.0, 0.0, 1.0); // empty
        }

        // Compute new head + apple.
        vec2 dir = vec2(0.0);
        if (abs(u_input.x) > 0.5) dir.x = sign(u_input.x);
        else if (abs(u_input.y) > 0.5) dir.y = sign(u_input.y);
        vec2 new_head = mod(head + dir, SIZE);
        bool ate = (new_head.x == apple.x && new_head.y == apple.y);
        float new_length = ate ? min(length + 1.0, 255.0) : length;
        vec2 new_apple = apple;
        if (ate) {
            float r1 = prand(vec2(u_iter, 1.0));
            float r2 = prand(vec2(u_iter, 2.0));
            new_apple = floor(vec2(r1, r2) * SIZE);
        }

        if (my_cell.x == 0.0 && my_cell.y == 0.0) {
            return vec4(new_head / SIZE, new_apple / SIZE);
        }
        if (my_cell.x == 1.0 && my_cell.y == 0.0) {
            return vec4(new_length / 255.0, 0.0, 0.0, 1.0);
        }
        // New head cell: fresh body with full remaining-life.
        if (my_cell.x == new_head.x && my_cell.y == new_head.y) {
            return vec4(new_length / 255.0, 1.0, 0.0, 1.0);
        }
        // Other cells: read prior state, decrement remaining if body.
        // (On apple-eat we skip the decrement so the tail keeps its length.)
        vec4 me = texture2D(u_state, cell_uv(my_cell));
        if (me.g < 0.5) return me;
        float rem = floor(me.r * 255.0 + 0.5);
        float new_rem = ate ? rem : rem - 1.0;
        if (new_rem < 0.5) return vec4(0.0, 0.0, 0.0, 1.0);
        return vec4(new_rem / 255.0, 1.0, 0.0, 1.0);
    } else {
        // -- visual --
        vec3 bg     = vec3(0.05, 0.07, 0.10);
        vec3 body_c = vec3(0.30, 0.95, 0.60);
        vec3 head_c = vec3(0.85, 1.00, 0.40);
        vec3 apple_c= vec3(1.00, 0.30, 0.30);
        // Convert my_cell back to a [0..1] uv (for circle math etc.)
        vec2 cell_norm = (my_cell + 0.5) / SIZE;

        // ── idle: a slow procedural snake circling around. No state-
        //    texture reads (those aren't valid in idle phase).
        if (u_phase < 0.5) {
            float ang = u_time * 0.6;
            // Approximate a moving "snake" by drawing a comet trail:
            // 4 lit cells along a circular path.
            vec3 col = bg;
            for (int k = 0; k < 4; k++) {
                float a = ang - float(k) * 0.25;
                vec2 p = vec2(0.5) + 0.30 * vec2(cos(a), sin(a));
                float d = distance(cell_norm, p);
                if (d < 0.022) {
                    float t = float(k) / 4.0;
                    col = mix(head_c, body_c, t);
                }
            }
            return vec4(col, 1.0);
        }

        // ── starting: same idle drift, with a shrinking ring that
        //    shows countdown progress. Fades in/out with countdown.
        if (u_phase < 1.5) {
            // First, the same ambient snake.
            float ang = u_time * 0.6;
            vec3 col = bg;
            for (int k = 0; k < 4; k++) {
                float a = ang - float(k) * 0.25;
                vec2 p = vec2(0.5) + 0.30 * vec2(cos(a), sin(a));
                float d = distance(cell_norm, p);
                if (d < 0.022) {
                    float t = float(k) / 4.0;
                    col = mix(head_c, body_c, t);
                }
            }
            // Countdown ring: a thick ring whose arc shrinks as the
            // countdown depletes. countdown_secs == -1 → no countdown
            // (waiting for more players) → render a pulsing dot instead.
            if (u_countdown_secs < 0.0) {
                float pulse = 0.5 + 0.5 * sin(u_time * 2.5);
                float d = distance(cell_norm, vec2(0.5));
                if (d < 0.06) {
                    col = mix(col, head_c, 0.5 + 0.3 * pulse);
                }
            } else {
                float t_left  = clamp(u_countdown_secs / 3.0, 0.0, 1.0);
                float d = distance(cell_norm, vec2(0.5));
                // Outer ring 0.18..0.22; inside it, fill an arc.
                if (d > 0.18 && d < 0.22) {
                    // Arc goes from -PI/2 sweeping clockwise.
                    float theta = atan(cell_norm.y - 0.5, cell_norm.x - 0.5);
                    // Normalize to [0,1] starting at top, going CW.
                    float t = mod((theta + 1.5707963) / 6.2831853 + 1.0, 1.0);
                    if (t < t_left) col = head_c;
                    else            col = mix(col, body_c * 0.35, 0.6);
                }
            }
            return vec4(col, 1.0);
        }

        // ── playing OR ended: render the real snake from the state tex.
        if (my_cell.x == apple.x && my_cell.y == apple.y) {
            return vec4(apple_c, 1.0);
        }
        if (my_cell.x == head.x && my_cell.y == head.y) {
            return vec4(head_c, 1.0);
        }
        if ((my_cell.x == 0.0 && my_cell.y == 0.0) ||
            (my_cell.x == 1.0 && my_cell.y == 0.0)) {
            return vec4(bg, 1.0);
        }
        vec4 me = texture2D(u_state, cell_uv(my_cell));
        if (me.g < 0.5) return vec4(bg, 1.0);
        float rem = floor(me.r * 255.0 + 0.5);
        float t = 1.0 - rem / max(1.0, length);
        return vec4(mix(head_c, body_c, t), 1.0);
    }
}
`
// Conway's Game of Life — first stateful game-object. The lib entry
// declares state_size: 64, which causes the client to allocate a
// 64×64 ping-pong texture pair per instance and run the shader twice
// per frame: once for the state update (u_pass = 0), once for the
// visual (u_pass = 1).
//
// Cell encoding: red channel holds liveness (1.0 alive, 0.0 dead).
// Neighbors are sampled with NEAREST filtering at offsets of 1/SIZE
// in u/v. On u_iter == 0 we seed pseudo-randomly so the simulation
// has something to evolve from.
const SH_LIFE = SH_PRELUDE + `
const float SIZE = 64.0;

// Sample at the EXACT center of cell c. v_uv.y is top-down (world
// convention) while GL texture v is bottom-up, so we flip y when
// forming the read uv — otherwise each ping-pong copy reads from the
// vertically-mirrored cell and the two textures drift apart.
vec2 cell_uv_at(vec2 c) {
    return vec2((c.x + 0.5) / SIZE, 1.0 - (c.y + 0.5) / SIZE);
}
float cell_at(vec2 c) {
    return texture2D(u_state, cell_uv_at(c)).r;
}

// Pseudo-random in [0, 1] from a 2D coordinate.
float prand(vec2 p) {
    return fract(sin(dot(p, vec2(127.1, 311.7))) * 43758.5453);
}

// Does my cell appear in the u_flips[0..u_flip_count) list?
// (Looped manually so we don't depend on dynamic indexing in WebGL 1.)
bool cell_was_flipped(float my_idx) {
    if (u_flip_count < 0.5) return false;
    if (u_flip_count > 0.5 && abs(u_flips[0] - my_idx) < 0.5) return true;
    if (u_flip_count > 1.5 && abs(u_flips[1] - my_idx) < 0.5) return true;
    if (u_flip_count > 2.5 && abs(u_flips[2] - my_idx) < 0.5) return true;
    if (u_flip_count > 3.5 && abs(u_flips[3] - my_idx) < 0.5) return true;
    if (u_flip_count > 4.5 && abs(u_flips[4] - my_idx) < 0.5) return true;
    if (u_flip_count > 5.5 && abs(u_flips[5] - my_idx) < 0.5) return true;
    if (u_flip_count > 6.5 && abs(u_flips[6] - my_idx) < 0.5) return true;
    if (u_flip_count > 7.5 && abs(u_flips[7] - my_idx) < 0.5) return true;
    return false;
}

vec4 user_main(vec2 uv) {
    vec2 my_cell = floor(uv * SIZE);

    if (u_pass < 0.5) {
        // ── state update ──
        if (u_iter < 0.5) {
            // Seed: ~30% alive, deterministic per-cell.
            float a = prand(my_cell) < 0.30 ? 1.0 : 0.0;
            return vec4(a, 0.0, 0.0, 1.0);
        }
        float my_idx = my_cell.y * SIZE + my_cell.x;
        float self   = cell_at(my_cell);
        // Flip-only mode (immediate click): carry the state forward,
        // toggling only the listed cells. Skips the Conway rules.
        if (u_flip_only > 0.5) {
            float alive = self;
            if (cell_was_flipped(my_idx)) alive = (alive > 0.5) ? 0.0 : 1.0;
            return vec4(alive, 0.0, 0.0, 1.0);
        }
        float n = 0.0;
        for (int dy = -1; dy <= 1; dy++) {
            for (int dx = -1; dx <= 1; dx++) {
                if (dx == 0 && dy == 0) continue;
                // Toroidal wrap on the cell-index grid.
                vec2 q = mod(my_cell + vec2(float(dx), float(dy)), SIZE);
                n += cell_at(q);
            }
        }
        // Standard B3/S23 rules.
        float alive = (self > 0.5)
            ? ((n > 1.5 && n < 3.5) ? 1.0 : 0.0)
            : ((n > 2.5 && n < 3.5) ? 1.0 : 0.0);
        // Apply user click-flips.
        if (cell_was_flipped(my_idx)) alive = (alive > 0.5) ? 0.0 : 1.0;
        return vec4(alive, 0.0, 0.0, 1.0);
    } else {
        // ── visual ──
        // Render MY cell. Sample at the exact cell center (with the
        // same y-flip as cell_at) so neighbouring cells don't bleed.
        float a = cell_at(my_cell);
        vec3 dead  = vec3(0.04, 0.05, 0.08);
        vec3 alive = vec3(0.40, 0.95, 1.00);
        vec3 col = mix(dead, alive, a);
        // Faint cell-grid shadow on dead cells.
        vec2 g = fract(uv * SIZE);
        float gridline = step(0.95, max(g.x, g.y));
        col -= 0.02 * gridline * (1.0 - a);
        return vec4(col, 1.0);
    }
}
`

// Each lib entry is an object with metadata:
//   src              GLSL source defining `vec4 user_main(vec2 uv)`
//   kind             'base' fills a tile, 'overlay' alpha-blends on top.
//   box              [w, h] in tiles; render box, anchored at the tile's
//                    bottom edge. Default [1, 1]. Trees use [3, 3].
//   walkable         (base only) whether players can step onto this tile.
//                    Default true. water/stone/lava/starfield = false.
//   obstacle_radius  (overlay only) if > 0, places a circular collision
//                    obstacle at the tile center with this radius (tiles).
//                    Used by trees to make their trunks solid.
//   state_size       if > 0, the shader gets a state_size×state_size
//                    ping-pong RGBA8 texture pair and runs an extra
//                    update pass each frame (u_pass = 0). The visual
//                    pass (u_pass = 1) reads the latest state via
//                    u_state. Used by `life`.
// Tic-tac-toe. The brain holds the entire game state; the shader just
// renders 3×3 lines, X/O marks per cell from u_board, the two players'
// cursors, and a winner indicator. No ping-pong texture needed.
const SH_TIC_TAC_TOE = SH_PRELUDE + `
// Cell at the given uv (0..1 across the tile box).
ivec2 cell_xy(vec2 uv) {
    return ivec2(floor(uv * 3.0));
}
vec2 cell_uv(vec2 uv) {
    return fract(uv * 3.0);
}
float board_at(int idx) {
    if (idx == 0) return u_board[0]; if (idx == 1) return u_board[1];
    if (idx == 2) return u_board[2]; if (idx == 3) return u_board[3];
    if (idx == 4) return u_board[4]; if (idx == 5) return u_board[5];
    if (idx == 6) return u_board[6]; if (idx == 7) return u_board[7];
    return u_board[8];
}

// Distance from p to a line segment a→b.
float seg_dist(vec2 p, vec2 a, vec2 b) {
    vec2 ab = b - a;
    float t = clamp(dot(p - a, ab) / dot(ab, ab), 0.0, 1.0);
    return length(p - (a + t * ab));
}

vec3 draw_x(vec2 uv, vec3 col_in, vec3 col_mark) {
    // Two diagonals of an 'X' inside a [0,1]² cell.
    float t = 0.06;
    float d = min(seg_dist(uv, vec2(0.22, 0.22), vec2(0.78, 0.78)),
                  seg_dist(uv, vec2(0.78, 0.22), vec2(0.22, 0.78)));
    float a = 1.0 - smoothstep(t, t + 0.02, d);
    return mix(col_in, col_mark, a);
}
vec3 draw_o(vec2 uv, vec3 col_in, vec3 col_mark) {
    float r = length(uv - vec2(0.5));
    float inner = 0.22, outer = 0.32;
    float a = smoothstep(inner - 0.02, inner, r) *
              (1.0 - smoothstep(outer, outer + 0.02, r));
    return mix(col_in, col_mark, a);
}

vec4 user_main(vec2 uv) {
    vec3 bg     = vec3(0.05, 0.07, 0.10);
    vec3 grid   = vec3(0.40, 0.50, 0.65);
    vec3 x_col  = vec3(0.95, 0.40, 0.45);   // player A
    vec3 o_col  = vec3(0.45, 0.85, 1.00);   // player B
    vec3 cur_a  = vec3(0.60, 0.20, 0.25);
    vec3 cur_b  = vec3(0.20, 0.50, 0.70);
    vec3 win_c  = vec3(1.00, 0.95, 0.30);

    // ── idle / starting: render a dim board + an ambient demo ──
    if (u_phase < 1.5) {
        // Dim grid lines.
        vec3 col = bg;
        bool seam_x = (uv.x > 0.33 - 0.01 && uv.x < 0.33 + 0.01) ||
                      (uv.x > 0.66 - 0.01 && uv.x < 0.66 + 0.01);
        bool seam_y = (uv.y > 0.33 - 0.01 && uv.y < 0.33 + 0.01) ||
                      (uv.y > 0.66 - 0.01 && uv.y < 0.66 + 0.01);
        if (seam_x || seam_y) col = mix(col, grid, 0.35);

        // Ambient: cycle through a slow X / O pattern by u_time so it
        // looks "alive" even when nobody is playing.
        float t = u_time * 0.4;
        int idx = int(mod(t, 9.0));
        int demo_kind = int(mod(t * 0.5, 2.0));   // 0 X, 1 O
        ivec2 demo_xy = ivec2(int(mod(float(idx), 3.0)), idx / 3);
        ivec2 cxy = cell_xy(uv);
        if (cxy.x == demo_xy.x && cxy.y == demo_xy.y) {
            float pulse = 0.5 + 0.5 * sin(u_time * 4.0);
            vec3 demo_col = (demo_kind == 0) ? x_col : o_col;
            vec2 cp = cell_uv(uv);
            if (demo_kind == 0) col = draw_x(cp, col, demo_col * (0.4 + 0.3 * pulse));
            else                col = draw_o(cp, col, demo_col * (0.4 + 0.3 * pulse));
        }

        // Starting overlay: countdown ring at center.
        if (u_phase >= 0.5) {
            float d = distance(uv, vec2(0.5));
            if (u_countdown_secs < 0.0) {
                float pulse = 0.5 + 0.5 * sin(u_time * 2.5);
                if (d < 0.06) col = mix(col, win_c, 0.5 + 0.3 * pulse);
            } else if (d > 0.20 && d < 0.24) {
                float t_left = clamp(u_countdown_secs / 3.0, 0.0, 1.0);
                float theta = atan(uv.y - 0.5, uv.x - 0.5);
                float th = mod((theta + 1.5707963) / 6.2831853 + 1.0, 1.0);
                col = (th < t_left) ? win_c : mix(col, grid, 0.6);
            }
        }
        return vec4(col, 1.0);
    }

    // ── playing / ended: draw the board. ──
    // Thin grid lines on a dark background.
    vec2 cell_pos = cell_uv(uv);
    ivec2 cxy = cell_xy(uv);
    int idx = cxy.y * 3 + cxy.x;

    vec3 col = bg;
    // Grid: lines at uv.x or uv.y near 1/3 or 2/3 of the tile box.
    float gx = min(abs(fract(uv.x * 3.0)), abs(fract(uv.x * 3.0) - 1.0));
    float gy = min(abs(fract(uv.y * 3.0)), abs(fract(uv.y * 3.0) - 1.0));
    // Only draw grid lines AT the seams, not at the outer edges.
    bool seam_x = (uv.x > 0.33 - 0.01 && uv.x < 0.33 + 0.01) ||
                  (uv.x > 0.66 - 0.01 && uv.x < 0.66 + 0.01);
    bool seam_y = (uv.y > 0.33 - 0.01 && uv.y < 0.33 + 0.01) ||
                  (uv.y > 0.66 - 0.01 && uv.y < 0.66 + 0.01);
    if (seam_x || seam_y) col = mix(col, grid, 0.7);

    // Cursors: render before X/O so marks paint on top.
    float pulse = 0.5 + 0.5 * sin(u_time * 3.0);
    if (u_winner < 0.5) {
        if (cxy.x == int(u_cursor_a.x) && cxy.y == int(u_cursor_a.y)) {
            float emph = (u_turn < 0.5) ? 1.0 : 0.45;
            col = mix(col, cur_a, 0.35 * emph * pulse);
        }
        if (cxy.x == int(u_cursor_b.x) && cxy.y == int(u_cursor_b.y)) {
            float emph = (u_turn > 0.5) ? 1.0 : 0.45;
            col = mix(col, cur_b, 0.35 * emph * pulse);
        }
    }

    // X / O marks.
    float v = board_at(idx);
    if (v > 0.5 && v < 1.5)  col = draw_x(cell_pos, col, x_col);
    else if (v > 1.5)        col = draw_o(cell_pos, col, o_col);

    // Winner flourish: pulse a colored overlay tinted by who won.
    if (u_winner > 0.5) {
        vec3 tint = (u_winner < 1.5) ? x_col
                  : (u_winner < 2.5) ? o_col
                  :                    win_c;
        col = mix(col, tint, 0.20 + 0.15 * pulse);
    }

    return vec4(col, 1.0);
}
`

// Pong. Like tic-tac-toe: brain owns the whole game; shader just draws.
// Reads u_ball (ball position), u_cursor_a.y / u_cursor_b.y (paddle ys),
// u_score_a / u_score_b (scores), u_winner.
const SH_PONG = SH_PRELUDE + `
const float PADDLE_HALF = 0.10;
const float PADDLE_W    = 0.02;
const float BALL_R      = 0.025;
const float PADDLE_A_X  = 0.05;
const float PADDLE_B_X  = 0.95;
const float PIP_SIZE    = 0.04;
const float PIP_PAD     = 0.01;

float box_alpha(vec2 uv, vec2 lo, vec2 hi, float fuzz) {
    vec2 d = max(lo - uv, uv - hi);
    return 1.0 - smoothstep(0.0, fuzz, max(d.x, d.y));
}
float disk_alpha(vec2 uv, vec2 c, float r, float fuzz) {
    return 1.0 - smoothstep(r - fuzz, r + fuzz, length(uv - c));
}

vec4 user_main(vec2 uv) {
    vec3 bg     = vec3(0.04, 0.05, 0.08);
    vec3 grid   = vec3(0.20, 0.28, 0.40);
    vec3 a_col  = vec3(0.95, 0.55, 0.40);
    vec3 b_col  = vec3(0.40, 0.85, 1.00);
    vec3 ball_c = vec3(1.00, 0.96, 0.80);

    // ── idle / starting: ambient ball bouncing between sin-wave paddles ──
    if (u_phase < 1.5) {
        vec3 col = bg;
        // Dashed center line, dim.
        float center_band = step(abs(uv.x - 0.5), 0.005);
        float dash = step(0.5, fract(uv.y * 16.0));
        col = mix(col, grid * 0.6, center_band * dash);

        // Procedural paddles + ball (no real physics; purely u_time).
        float pa_y = 0.5 + 0.30 * sin(u_time * 0.9);
        float pb_y = 0.5 + 0.30 * sin(u_time * 0.7 + 2.0);
        vec2 la = vec2(PADDLE_A_X - PADDLE_W * 0.5, pa_y - PADDLE_HALF);
        vec2 ha = vec2(PADDLE_A_X + PADDLE_W * 0.5, pa_y + PADDLE_HALF);
        col = mix(col, a_col * 0.6, box_alpha(uv, la, ha, 0.003));
        vec2 lb = vec2(PADDLE_B_X - PADDLE_W * 0.5, pb_y - PADDLE_HALF);
        vec2 hb = vec2(PADDLE_B_X + PADDLE_W * 0.5, pb_y + PADDLE_HALF);
        col = mix(col, b_col * 0.6, box_alpha(uv, lb, hb, 0.003));
        // Ball trace: 0..1 across x, sine-y, bouncing in y.
        float bx = mod(u_time * 0.25, 2.0);
        if (bx > 1.0) bx = 2.0 - bx;   // ping-pong
        float by = 0.5 + 0.35 * sin(u_time * 1.6);
        col = mix(col, ball_c * 0.85, disk_alpha(uv, vec2(bx, by), BALL_R, 0.003));

        // Starting overlay: countdown ring.
        if (u_phase >= 0.5) {
            float d = distance(uv, vec2(0.5));
            if (u_countdown_secs < 0.0) {
                float pulse = 0.5 + 0.5 * sin(u_time * 2.5);
                if (d < 0.06) col = mix(col, ball_c, 0.5 + 0.3 * pulse);
            } else if (d > 0.20 && d < 0.24) {
                float t_left = clamp(u_countdown_secs / 3.0, 0.0, 1.0);
                float theta = atan(uv.y - 0.5, uv.x - 0.5);
                float th = mod((theta + 1.5707963) / 6.2831853 + 1.0, 1.0);
                col = (th < t_left) ? ball_c : mix(col, grid, 0.6);
            }
        }
        return vec4(col, 1.0);
    }

    vec3 col = bg;

    // Dashed center line.
    float center_band = step(abs(uv.x - 0.5), 0.005);
    float dash = step(0.5, fract(uv.y * 16.0));
    col = mix(col, grid, center_band * dash);

    // Score pips, top row. Pip i lit if i < score (rendered for each side).
    if (uv.y < 0.10) {
        for (int i = 0; i < 5; i++) {
            float fi = float(i);
            // Player A score on the left.
            vec2 la = vec2(0.20 + fi * (PIP_SIZE + PIP_PAD), 0.04);
            vec2 ha = la + vec2(PIP_SIZE);
            float al = (u_score_a > fi) ? box_alpha(uv, la, ha, 0.003) : 0.0;
            col = mix(col, a_col, al);
            // Player B on the right (mirrored).
            vec2 lb = vec2(0.80 - fi * (PIP_SIZE + PIP_PAD) - PIP_SIZE, 0.04);
            vec2 hb = lb + vec2(PIP_SIZE);
            float bl = (u_score_b > fi) ? box_alpha(uv, lb, hb, 0.003) : 0.0;
            col = mix(col, b_col, bl);
        }
    }

    // Paddles. For the local player's side we draw ONLY the optimistic
    // (local-input-driven) paddle, no server one — feedback is instant
    // and the server paddle would just lag behind it visually. The
    // OPPONENT's side keeps the server paddle (we don't have their
    // local input). All paddles at 0.5 alpha so order doesn't matter.
    {
        bool i_am_a = (u_local_side > 0.5 && u_local_side < 1.5);
        bool i_am_b = (u_local_side > 1.5);

        if (!i_am_a) {
            vec2 la = vec2(PADDLE_A_X - PADDLE_W * 0.5, u_cursor_a.y - PADDLE_HALF);
            vec2 ha = vec2(PADDLE_A_X + PADDLE_W * 0.5, u_cursor_a.y + PADDLE_HALF);
            col = mix(col, a_col, 0.5 * box_alpha(uv, la, ha, 0.003));
        }
        if (!i_am_b) {
            vec2 lb = vec2(PADDLE_B_X - PADDLE_W * 0.5, u_cursor_b.y - PADDLE_HALF);
            vec2 hb = vec2(PADDLE_B_X + PADDLE_W * 0.5, u_cursor_b.y + PADDLE_HALF);
            col = mix(col, b_col, 0.5 * box_alpha(uv, lb, hb, 0.003));
        }
        if (i_am_a || i_am_b) {
            float paddle_x = i_am_a ? PADDLE_A_X : PADDLE_B_X;
            vec3  ghost_c  = i_am_a ? a_col      : b_col;
            vec2 lg = vec2(paddle_x - PADDLE_W * 0.5, u_local_paddle_y - PADDLE_HALF);
            vec2 hg = vec2(paddle_x + PADDLE_W * 0.5, u_local_paddle_y + PADDLE_HALF);
            col = mix(col, ghost_c, 0.5 * box_alpha(uv, lg, hg, 0.003));
        }
    }

    // Ball.
    col = mix(col, ball_c, disk_alpha(uv, u_ball, BALL_R, 0.003));

    // Winner flourish.
    if (u_winner > 0.5) {
        float pulse = 0.5 + 0.5 * sin(u_time * 3.0);
        vec3 tint = (u_winner < 1.5) ? a_col : b_col;
        col = mix(col, tint, 0.20 + 0.15 * pulse);
    }

    return vec4(col, 1.0);
}
`

const WORLD_LIB = {
    grass:     { src: SH_GRASS,     kind: 'base' },
    tree:      { src: SH_TREE,      kind: 'overlay', box: [3, 3], obstacle_radius: 0.18 },
    sand:      { src: SH_SAND,      kind: 'base' },
    water:     { src: SH_WATER,     kind: 'base', walkable: false },
    stone:     { src: SH_STONE,     kind: 'base', walkable: false },
    lava:      { src: SH_LAVA,      kind: 'base', walkable: false },
    starfield: { src: SH_STARFIELD, kind: 'base', walkable: false },
    beacon:    { src: SH_BEACON,    kind: 'overlay' },
    sign_meadow: { src: SH_SIGN_MEADOW, kind: 'overlay', box: [3, 1] },
    door:      { src: SH_DOOR,      kind: 'base' },
    lab_floor: { src: SH_LAB_FLOOR, kind: 'base' },
    console:   { src: SH_CONSOLE,   kind: 'overlay' },
    // Games render as `base` tiles so the player can walk onto them
    // (rather than be blocked by an overlay/obstacle). The base tile
    // *is* the game surface.
    // Life: client-local simulation (no brain). step_hz is slow enough
    // that you can watch the rules evolve cell by cell. Click any cell
    // to flip it (local to your texture — not synced to other clients).
    life:      { src: SH_LIFE,      kind: 'base', state_size: 64, step_hz: 2 },
    // Snake: ticks at 5 Hz. The server "brain" decides one direction per
    // tick from any standing player's controller; the shader applies that
    // decision deterministically.
    snake:     { src: SH_SNAKE,     kind: 'base', state_size: 64,
                 step_hz: 5, brain_hz: 5, brain: 'snake',
                 min_players: 1, max_players: 2,
                 lock_movement_in_play: true },
    // Tic-tac-toe: brain holds the whole game (board + cursors); shader
    // just renders. No ping-pong texture; min 2 players. 10 Hz brain so
    // cursor input feels responsive.
    tic_tac_toe: { src: SH_TIC_TAC_TOE, kind: 'base',
                   brain: 'tic_tac_toe', brain_hz: 10,
                   min_players: 2, max_players: 2 },
    // Pong: continuous-physics 2-player. 30 Hz brain for smooth ball motion.
    pong: { src: SH_PONG, kind: 'base',
            brain: 'pong', brain_hz: 30,
            min_players: 2, max_players: 2,
            lock_movement_in_play: true },
}

// MEADOW (hub) — mostly grass with a few trees, plus a small stone
// house in the center with a door that leads to the lab.
//
// House layout (3 wide × 2 tall, top row at y=4):
//   (4,4) (5,4) (6,4)   = stone, stone, stone
//   (4,5) (5,5) (6,5)   = stone, DOOR (→ lab), stone
seed_room('meadow', (x, y) => {
    // House: stone except the door at (5, 5)
    if (y === 4 && x >= 4 && x <= 6) return tile_ref('stone')
    if (y === 5 && (x === 4 || x === 6)) return tile_ref('stone')
    if (y === 5 && x === 5) {
        // Door tile: teleports to lab just north of lab's south door.
        return tile_door('door', { room: 'lab', x: 5, y: 8 })
    }
    // Welcome marquee floating above the house — newcomers spawn just
    // south of the door, facing it. (Box [3,1] spans x 4..6 at row 3.)
    if (x === 5 && y === 3) return tile_ref('grass', 'sign_meadow')
    // (tree formerly at (7,3) moved to (7,2) so its canopy doesn't
    // paint over the sign's right edge — same sort row otherwise)
    const tree = (x===2 && y===2) || (x===7 && y===2) || (x===4 && y===7)
              || (x===8 && y===8)
    if (tree) return tile_ref('grass', 'tree')
    // Life demo: a single Conway's-Life tile.
    if (x === 8 && y === 5) return tile_ref('life')
    // Snake demo: a single server-brained snake game.
    if (x === 1 && y === 8) return tile_ref('snake')
    // Tic-tac-toe demo: 2-player turn-based.
    if (x === 3 && y === 8) return tile_ref('tic_tac_toe')
    // Pong demo: 2-player paddle game.
    if (x === 5 && y === 8) return tile_ref('pong')
    return tile_ref('grass')
}, { north: 'observatory', east: 'shore', south: 'cave', west: 'forest' }, WORLD_LIB)

// LAB — sealed room (no cardinal neighbors). Stone walls around the
// perimeter, lab_floor inside, a console at the center, a door at the
// south-middle that returns to meadow just south of the meadow door.
seed_room('lab', (x, y) => {
    // Door at south edge, middle (5, 9). Teleports back to meadow
    // just SOUTH of the meadow's house door (which is at meadow (5, 5)).
    if (x === 5 && y === 9) {
        return tile_door('door', { room: 'meadow', x: 5, y: 6 })
    }
    // Perimeter walls
    if (x === 0 || x === 9 || y === 0 || y === 9) return tile_ref('stone')
    // Console (interesting object) at the room's center
    if (x === 5 && y === 4) return tile_ref('lab_floor', 'console')
    // Floor everywhere else
    return tile_ref('lab_floor')
}, {}, WORLD_LIB)

// FOREST — lots of trees on grass
seed_room('forest', (x, y) => {
    const trees = new Set([
        '0,1','1,3','2,0','3,2','4,4','5,1','6,3','7,5','8,2','9,4',
        '1,6','2,8','3,5','4,7','5,9','6,6','7,8','8,5','9,7','0,9',
    ])
    if (trees.has(`${x},${y}`)) return tile_ref('grass', 'tree')
    return tile_ref('grass')
}, { east: 'meadow' }, WORLD_LIB)

// SHORE — sand on the west blending into water on the east
seed_room('shore', (x, y) => {
    if (x < 4) return tile_ref('sand')
    if (x === 4) return tile_ref(((x + y) & 1) ? 'sand' : 'water')
    return tile_ref('water')
}, { west: 'meadow', north: 'north_sea', south: 'sea' }, WORLD_LIB)

// SEA — all water; also connects west to the cave (so the lava room
// borders the ocean)
seed_room('sea', (_x, _y) => tile_ref('water'),
    { north: 'shore', west: 'cave' }, WORLD_LIB)

// NORTH_SEA — mostly ocean, with a small patch of land (sand + a few
// trees) in the lower-left corner. Sits north of shore, east of
// observatory, with a coast to the WEST that leads to a separate
// north_beach (intentionally different from observatory — non-Euclidean
// asymmetry: observatory.east = north_sea, but north_sea.west =
// north_beach, NOT observatory).
seed_room('north_sea', (x, y) => {
    // Land patch: a small island in the lower-left, ~3×3.
    const on_land = (x >= 0 && x <= 2 && y >= 7 && y <= 9)
    if (!on_land) return tile_ref('water')
    // Land tile types: a sandy fringe + grass interior + one tree.
    const fringe = (x === 2 || y === 7) // outer ring of the patch
    if (fringe) return tile_ref('sand')
    if (x === 1 && y === 8) {
        return tile_ref('grass', 'tree')
    }
    return tile_ref('grass')
}, { south: 'shore', west: 'north_beach' }, WORLD_LIB)

// NORTH_BEACH — sits west of north_sea. Geographically the coast is
// on the EAST side (facing the ocean = north_sea), so the eastern
// strip is sand (walkable; you step here from the ocean). The far
// west side has a small water inlet (a cove). Inland (most of the
// room) is sand so you can walk through to alt_meadow on the south.
seed_room('north_beach', (x, y) => {
    // Small inlet/cove on the far west: x ≤ 1 of upper rows.
    if (x === 0 && y >= 1 && y <= 5) return tile_ref('water')
    if (x === 1 && y >= 2 && y <= 4) return tile_ref('water')
    return tile_ref('sand')
}, { east: 'north_sea', south: 'alt_meadow' }, WORLD_LIB)

// ALT_MEADOW — an alternate meadow with its own little house. The house
// is a 2-tile-wide cottage (smaller than the main meadow's 3-wide one)
// with a door that leads to a separate alt_lab.
seed_room('alt_meadow', (x, y) => {
    // House: 2×2 of stone with a door at (4, 3).
    //   (3, 2) (4, 2) = stone, stone
    //   (3, 3) (4, 3) = stone, DOOR
    if (y === 2 && (x === 3 || x === 4)) return tile_ref('stone')
    if (y === 3 && x === 3) return tile_ref('stone')
    if (y === 3 && x === 4) {
        return tile_door('door', { room: 'alt_lab', x: 4, y: 8 })
    }
    // A cluster of trees forms a backyard grove on the south side.
    const trees = new Set(['1,7','2,8','3,7','5,8','7,7','8,8'])
    if (trees.has(`${x},${y}`)) {
        return tile_ref('grass', 'tree')
    }
    return tile_ref('grass')
}, { north: 'north_beach', south: 'alt_observatory' }, WORLD_LIB)

// ALT_LAB — alternate lab. Smaller "secret office" feel: walls of stone,
// lab_floor inside, but with the console placed in the corner instead
// of dead center, plus a few extra console accents along the walls.
seed_room('alt_lab', (x, y) => {
    if (x === 4 && y === 9) {
        return tile_door('door', { room: 'alt_meadow', x: 4, y: 4 })
    }
    if (x === 0 || x === 9 || y === 0 || y === 9) return tile_ref('stone')
    // Console: tucked in the upper-right corner.
    if (x === 7 && y === 2) return tile_ref('lab_floor', 'console')
    // Smaller secondary consoles to indicate "more equipment".
    if ((x === 2 && y === 2) || (x === 2 && y === 7)) {
        return tile_ref('lab_floor', 'console')
    }
    return tile_ref('lab_floor')
}, {}, WORLD_LIB)

// ALT_OBSERVATORY — south of alt_meadow. A fractal observatory: a
// stone-walled chamber whose 8×8 interior renders a single big
// Mandelbrot set, one tile of the complex plane per tile of the room.
//
// The mandelbrot shader source has the display anchor (top-left tile's
// world coords) baked in at seed time, after BFS has assigned the
// room's world_offset. We start with WORLD_LIB and add the customized
// 'mandelbrot' entry below, after BFS completes.
seed_room('alt_observatory', (x, y) => {
    if (x === 0 || x === 9 || y === 0 || y === 9) return tile_ref('stone')
    return tile_ref('mandelbrot')
}, { north: 'alt_meadow' }, WORLD_LIB)

// OBSERVATORY — stone floor; the central patch is starfield as a true
// alternate base (the room is genuinely two regions, not a decoration).
seed_room('observatory', (x, y) => {
    const sky_patch = (x >= 2 && x <= 7 && y >= 2 && y <= 7)
    return tile_ref(sky_patch ? 'starfield' : 'stone')
}, { south: 'meadow', east: 'north_sea' }, WORLD_LIB)

// CAVE — stone with a lava floor pool in the middle. East side opens
// onto the sea, so the lava-vs-water boundary makes for a fun edge.
seed_room('cave', (x, y) => {
    const dx = x - 4.5, dy = y - 4.5
    const r = Math.sqrt(dx*dx + dy*dy)
    return tile_ref(r < 3.2 ? 'lava' : 'stone')
}, { north: 'meadow', east: 'sea' }, WORLD_LIB)

// ---------- the showcase rooms (rooms/) ----------
require('./rooms')({ PRELUDE: SH_PRELUDE, WORLD_LIB, tile_ref, tile_door, seed_room })

// ---------- assign world offsets via BFS from `meadow` ----------
//
// Each room gets a `world_offset: [x, y]` in its shelf. Adjacent rooms
// connected by a cardinal edge get offsets differing by exactly N along
// the right axis, so noise patterns flow continuously across that edge.
//
// In a non-Euclidean world (e.g. observatory.east = void but
// shore.north = lighthouse, with both rooms visually appearing at the
// NE-corner of meadow), one of the cardinal continuities will be lost.
// BFS visit order picks which: whichever room is visited FIRST keeps the
// "natural" offset; later conflicts are accepted (the discontinuity ends
// up at the room boundary, not at the diagonal seam).
{
    const N = 10
    const visited = new Map() // key -> [ox, oy]
    const dirs = [
        ['north', 0, -N],
        ['east',  N,  0],
        ['south', 0,  N],
        ['west', -N,  0],
    ]
    // BFS from a starting room with a starting offset.
    const bfs_from = (start_key, start_ox, start_oy) => {
        if (visited.has(start_key)) return
        visited.set(start_key, [start_ox, start_oy])
        const queue = [[start_key, start_ox, start_oy]]
        while (queue.length) {
            const [key, ox, oy] = queue.shift()
            const room = rooms.get(key)
            if (!room) continue
            const v = room.shelf[0]
            if (!v) continue
            for (const [d, dx, dy] of dirs) {
                const nb = v[d]
                if (!nb) continue
                if (visited.has(nb)) continue
                visited.set(nb, [ox + dx, oy + dy])
                queue.push([nb, ox + dx, oy + dy])
            }
        }
    }
    // Start from `meadow`. Then any rooms still unreached (e.g. orphan
    // sub-graphs that conflict with already-assigned offsets in the main
    // graph, like `north_beach` which would collide with `observatory`)
    // get their own BFS starting at a far-away offset so noise patterns
    // are still consistent within their sub-graph, just disconnected
    // from the main world's frame.
    bfs_from('meadow', 0, 0)
    let orphan_origin_x = 1000 * N // far away; avoids any plausible collision
    for (const key of rooms.keys()) {
        if (!visited.has(key)) {
            bfs_from(key, orphan_origin_x, 0)
            orphan_origin_x += 100 * N
        }
    }
    for (const [key, [ox, oy]] of visited) {
        const r = get_room(key)
        shelf_merge(r.shelf, { world_offset: [ox, oy] })
    }
    // Inject the dynamically-anchored Mandelbrot shader source into
    // alt_observatory's lib. The display occupies the room's interior
    // [1..8] × [1..8], so the top-left of the display in world tile
    // coords is (world_offset.x + 1, world_offset.y + 1).
    const ao_off = visited.get('alt_observatory')
    if (ao_off) {
        const anchor_x = ao_off[0] + 1
        const anchor_y = ao_off[1] + 1
        const src = SH_MANDELBROT_TEMPLATE
            .replace(/%ANCHOR_X%/g, anchor_x.toFixed(1))
            .replace(/%ANCHOR_Y%/g, anchor_y.toFixed(1))
        shelf_merge(get_room('alt_observatory').shelf, {
            lib: { mandelbrot: { src, kind: 'base' } }
        })
    }
}

// ---------- game brains ----------
//
// A lib entry can declare brain: '<name>' + brain_hz: N. We run that
// brain server-side at N Hz when any player is standing on a tile that
// uses it. Each tick, the brain inspects standing players' controller
// fields and writes a "decision" into a special user record in the room
// (key = "game:<room>:<x>,<y>|<slot>"). Clients read the decision and
// feed it into their shader as a uniform, so every client's deterministic
// simulation advances on the same input — no drift.

// Each brain returns ONE decision blob per tick. Shared fields:
//   phase       'idle' | 'starting' | 'playing' | 'ended'
//   iter        monotonic step counter for the SIMULATION (resets to 0
//               every time we (re)enter 'playing'). Client uses this as
//               the lockstep gate AND as a "reset" signal — a sudden
//               drop in iter tells the client to re-seed its texture.
//   countdown_secs  remaining countdown during 'starting' (or -1 when
//                   waiting for more players).
//   players_count   number of people currently on the tile.
//
// Phase lifecycle (universal):
//   idle     →  starting   when anyone steps on the tile.
//   starting →  playing    once min_players are present for ~3 secs
//                          (countdown). Locks in arrival-order players.
//   starting →  idle       if everyone leaves.
//   playing  →  ended      when game-specific end condition fires.
//   playing  →  idle       if everyone leaves.
//   ended    →  starting   after a brief pause if anyone is still on.
//   ended    →  idle       if everyone leaves.
//
// Brains receive ctx.players (currently standing on the box), each with
// .pubkey, .pos, .controller. ctx.min_players / ctx.max_players come
// from the lib. ctx.now_ms is wall-clock for countdown timing.

const START_COUNTDOWN_MS = 3000
const ENDED_LINGER_MS    = 2500

// Maintain `state.arrival_order`: a pubkey list in the order each player
// first appeared on the tile. Drops pubkeys who walked off.
function _update_arrival(state, players) {
    if (!state.arrival_order) state.arrival_order = []
    const present = new Set(players.map(p => p.pubkey))
    // Drop departed.
    state.arrival_order = state.arrival_order.filter(pk => present.has(pk))
    // Append newcomers.
    for (const p of players) {
        if (!state.arrival_order.includes(p.pubkey)) state.arrival_order.push(p.pubkey)
    }
}

// Return the subset of arrival_order whose current controller is NOT
// marked spectating. Used at game-start to decide who plays.
function _eligible_for_play(state, ctx) {
    const by_pubkey = new Map(ctx.players.map(p => [p.pubkey, p]))
    return (state.arrival_order || []).filter(pk => {
        const p = by_pubkey.get(pk)
        return p && !(p.controller && p.controller.spectating)
    })
}

// Run the boilerplate phase transitions BEFORE the game-specific
// playing/ended logic. Returns `true` if the brain should run its
// playing-phase logic this tick.
//   on_play_start(state, ctx)  — game-specific reset when entering 'playing'.
function _phase_pre(state, ctx, on_play_start) {
    const players_count = ctx.players.length

    if (state.phase === 'idle') {
        if (players_count > 0) {
            state.phase = 'starting'
            state.countdown_until_ms = null
        }
    }
    if (state.phase === 'starting') {
        if (players_count === 0) {
            state.phase = 'idle'
            state.countdown_until_ms = null
            return false
        }
        // Only non-spectating presences count toward starting the game.
        const eligible = _eligible_for_play(state, ctx)
        if (eligible.length >= ctx.min_players) {
            if (state.countdown_until_ms == null) {
                state.countdown_until_ms = ctx.now_ms + START_COUNTDOWN_MS
            } else if (ctx.now_ms >= state.countdown_until_ms) {
                state.phase = 'playing'
                state.countdown_until_ms = null
                state.players = eligible.slice(0, ctx.max_players)
                if (on_play_start) on_play_start(state, ctx)
            }
        } else {
            state.countdown_until_ms = null  // not enough — wait
        }
        return false
    }
    if (state.phase === 'ended') {
        if (players_count === 0) {
            state.phase = 'idle'
            state.players = []
            return false
        }
        if (ctx.now_ms >= (state.ended_until_ms || 0)) {
            state.phase = 'starting'
            state.countdown_until_ms = null
            state.players = []
        }
        return false
    }
    if (state.phase === 'playing') {
        if (players_count === 0) {
            state.phase = 'idle'
            state.players = []
            return false
        }
        return true
    }
    return false
}

// Common decisions fields. Game-specific decisions() callers spread this.
function _phase_decisions(state, ctx) {
    let countdown_secs = -1
    if (state.phase === 'starting' && state.countdown_until_ms != null) {
        countdown_secs = Math.max(0, (state.countdown_until_ms - ctx.now_ms) / 1000)
    }
    return {
        phase:          state.phase,
        countdown_secs,
        players_count:  ctx ? ctx.players.length : 0,
    }
}

// Check a 3-cell line for a winner. Each cell is 0 (empty), 1, or 2.
function _ttt_line(b, a, m, c) {
    if (b[a] && b[a] === b[m] && b[m] === b[c]) return b[a]
    return 0
}
function _ttt_winner(b) {
    // Rows / cols / diagonals.
    for (let i = 0; i < 3; i++) {
        const r = _ttt_line(b, i*3, i*3+1, i*3+2); if (r) return r
        const c = _ttt_line(b, i,   i+3,   i+6);   if (c) return c
    }
    const d1 = _ttt_line(b, 0, 4, 8); if (d1) return d1
    const d2 = _ttt_line(b, 2, 4, 6); if (d2) return d2
    if (b.every(v => v)) return 3   // draw
    return 0
}

const BRAINS = {
    tic_tac_toe: {
        init: () => ({
            phase: 'idle',
            iter: 0,
            players: [],          // [pubkey_a, pubkey_b] once playing
            arrival_order: [],    // pubkeys in order they entered
            board: [0,0,0,0,0,0,0,0,0],
            turn: 0,              // 0 = player A, 1 = player B
            winner: 0,
            cursors: [[1,1], [1,1]],  // each player's cursor cell
            last_input: {},       // pubkey -> { ax, ay } for edge detect
            last_click_seq: {},   // pubkey -> max click seq we've processed
            countdown_until_ms: null,
            ended_until_ms: 0,
        }),
        tick: (state, ctx) => {
            _update_arrival(state, ctx.players)
            // Edge detection on per-player ax/ay for cursor moves.
            const edges = {}
            for (const p of ctx.players) {
                const c = p.controller || {}
                const last = state.last_input[p.pubkey] || { ax: 0, ay: 0 }
                const sx = Math.sign(c.ax || 0), lx = Math.sign(last.ax || 0)
                const sy = Math.sign(c.ay || 0), ly = Math.sign(last.ay || 0)
                edges[p.pubkey] = {
                    edge_x: (sx !== 0 && sx !== lx) ? sx : 0,
                    edge_y: (sy !== 0 && sy !== ly) ? sy : 0,
                }
                state.last_input[p.pubkey] = { ax: c.ax || 0, ay: c.ay || 0 }
            }

            const playing = _phase_pre(state, ctx, (s) => {
                s.iter    = 0
                s.board   = [0,0,0,0,0,0,0,0,0]
                s.turn    = 0
                s.winner  = 0
                s.cursors = [[1,1], [1,1]]
            })
            if (!playing) return state

            // Playing phase: only locked-in players can act.
            for (let i = 0; i < state.players.length; i++) {
                const pk = state.players[i]
                const ed = edges[pk]
                if (ed) {
                    if (ed.edge_x !== 0)
                        state.cursors[i][0] = Math.max(0, Math.min(2,
                            state.cursors[i][0] + ed.edge_x))
                    if (ed.edge_y !== 0)
                        state.cursors[i][1] = Math.max(0, Math.min(2,
                            state.cursors[i][1] + ed.edge_y))
                }
                const try_commit = (cx, cy) => {
                    if (i !== state.turn) return
                    const idx = cy * 3 + cx
                    if (state.board[idx] !== 0) return
                    state.board[idx] = i + 1
                    const w = _ttt_winner(state.board)
                    if (w) {
                        state.winner = w
                        state.phase  = 'ended'
                        state.ended_until_ms = ctx.now_ms + ENDED_LINGER_MS
                    } else {
                        state.turn = 1 - state.turn
                    }
                }
                // Clicks → move cursor to clicked cell and commit.
                const player = ctx.players.find(p => p.pubkey === pk)
                const clicks = (player && player.controller && player.controller.clicks) || []
                const last_seq = state.last_click_seq[pk] || 0
                for (const cl of clicks) {
                    if (typeof cl.seq !== 'number' || cl.seq <= last_seq) continue
                    state.last_click_seq[pk] = cl.seq
                    const cx = Math.max(0, Math.min(2, Math.floor(cl.x * 3)))
                    const cy = Math.max(0, Math.min(2, Math.floor(cl.y * 3)))
                    state.cursors[i][0] = cx
                    state.cursors[i][1] = cy
                    try_commit(cx, cy)
                    if (state.phase === 'ended') break
                }
                if (state.phase === 'ended') break
            }
            state.iter++
            return state
        },
        decisions: (state, ctx) => ({
            ..._phase_decisions(state, ctx),
            iter:   state.iter,
            board:  state.board.slice(),
            turn:   state.turn,
            winner: state.winner,
            cursor_a: state.cursors[0],
            cursor_b: state.cursors[1],
        }),
    },
    snake: {
        init: () => ({
            phase: 'idle',
            iter: 0,
            dir: [1, 0],
            players: [],              // locked-in players at game start
            arrival_order: [],
            last_dir_seq: {},         // pubkey -> max seq we've consumed
            pending_dirs: [],
            countdown_until_ms: null,
            ended_until_ms: 0,
        }),
        tick: (state, ctx) => {
            _update_arrival(state, ctx.players)
            const playing = _phase_pre(state, ctx, (s) => {
                s.iter         = 0
                s.dir          = [1, 0]
                s.pending_dirs = []
                s.last_dir_seq = {}
            })
            if (!playing) return state

            // Collect dir presses into the pending queue, in seq order,
            // ONLY from the locked-in players.
            for (const pk of state.players) {
                const p = ctx.players.find(x => x.pubkey === pk)
                if (!p || !p.controller) continue
                const presses = p.controller.dir_presses || []
                const last = state.last_dir_seq[pk] || 0
                for (const dp of presses) {
                    if (typeof dp.seq !== 'number' || dp.seq <= last) continue
                    state.last_dir_seq[pk] = dp.seq
                    state.pending_dirs.push([
                        Math.sign(dp.dx || 0), Math.sign(dp.dy || 0)])
                }
            }
            // Apply at most one valid press this tick; reversal-into-self
            // is rejected. Anything left in the queue waits its turn.
            const can_apply = (dx, dy) => {
                if (dx === 0 && dy === 0) return false
                if (dx === -state.dir[0] && dy === 0 && state.dir[0] !== 0) return false
                if (dy === -state.dir[1] && dx === 0 && state.dir[1] !== 0) return false
                return true
            }
            let applied = false
            while (state.pending_dirs.length > 0) {
                const [dx, dy] = state.pending_dirs.shift()
                if (can_apply(dx, dy)) {
                    state.dir = [dx, dy]
                    applied = true
                    break
                }
            }
            // Held-axis fallback: only from locked-in players.
            if (!applied) {
                for (const pk of state.players) {
                    const p = ctx.players.find(x => x.pubkey === pk)
                    if (!p || !p.controller) continue
                    const c = p.controller
                    let dx = 0, dy = 0
                    if (Math.abs(c.ax) > 0.5) dx = Math.sign(c.ax)
                    else if (Math.abs(c.ay) > 0.5) dy = Math.sign(c.ay)
                    if (can_apply(dx, dy)) { state.dir = [dx, dy]; break }
                }
            }
            state.iter++
            return state
        },
        decisions: (state, ctx) => ({
            ..._phase_decisions(state, ctx),
            iter:  state.iter,
            dir:   state.dir,
        }),
    },

    // ── pong ─────────────────────────────────────────────────────────
    // 2-player, server-authoritative paddle game. The brain owns the
    // physics; the shader just renders. Inputs per player:
    //   - controller.ay  (held up/down for keyboard control)
    //   - controller.mouse.y  (paddle follows the mouse vertically)
    //   - clicks         (tapping snaps paddle to that y)
    //   - controller.ready (space) — used to start / restart
    // First player to PONG_WIN_SCORE points wins.
    pong: {
        init: () => ({
            phase: 'idle',
            iter: 0,
            players: [],
            arrival_order: [],
            paddle_y: [0.5, 0.5],
            ball:    [0.5, 0.5],
            vel:     [0, 0],
            score:   [0, 0],
            winner:  0,
            speed:   0.45,
            last_click_seq: {},
            countdown_until_ms: null,
            ended_until_ms: 0,
        }),
        tick: (state, ctx) => {
            const PONG_WIN_SCORE = 5
            const PADDLE_HALF    = 0.10
            const BALL_R         = 0.025
            const PADDLE_A_X     = 0.05
            const PADDLE_B_X     = 0.95

            _update_arrival(state, ctx.players)
            const playing = _phase_pre(state, ctx, (s) => {
                s.iter     = 0
                s.paddle_y = [0.5, 0.5]
                s.score    = [0, 0]
                s.winner   = 0
                s.speed    = 0.45
                // Serve the ball in a random direction at game start.
                const ang = (Math.random() - 0.5) * 1.0
                const dir = Math.random() < 0.5 ? -1 : 1
                s.ball    = [0.5, 0.5]
                s.vel     = [Math.cos(ang) * s.speed * dir,
                             Math.sin(ang) * s.speed]
            })
            if (!playing) return state

            // Actual elapsed time since last tick (clamped).
            const dt = Math.min(0.1, (ctx.now_ms - (state._last_t || ctx.now_ms)) / 1000)
            state._last_t = ctx.now_ms

            const serve = (toward) => {
                const ang = (Math.random() - 0.5) * 1.0
                state.ball = [0.5, 0.5]
                state.vel  = [Math.cos(ang) * state.speed * Math.sign(toward),
                              Math.sin(ang) * state.speed]
            }

            // Update paddles for locked-in players only.
            for (let i = 0; i < state.players.length; i++) {
                const pk = state.players[i]
                const player = ctx.players.find(p => p.pubkey === pk)
                if (!player) continue
                const c = player.controller || {}
                const my_half_lo = (i === 0) ? 0.0 : 0.5
                const my_half_hi = (i === 0) ? 0.5 : 1.0
                const clicks = c.clicks || []
                const last_seq = state.last_click_seq[pk] || 0
                for (const cl of clicks) {
                    if (typeof cl.seq !== 'number' || cl.seq <= last_seq) continue
                    state.last_click_seq[pk] = cl.seq
                    if (cl.x >= my_half_lo && cl.x < my_half_hi) {
                        state.paddle_y[i] = Math.max(PADDLE_HALF,
                            Math.min(1 - PADDLE_HALF, cl.y))
                    }
                }
                if (c.mouse && c.mouse.x >= my_half_lo && c.mouse.x < my_half_hi) {
                    state.paddle_y[i] = Math.max(PADDLE_HALF,
                        Math.min(1 - PADDLE_HALF, c.mouse.y))
                } else if (Math.abs(c.ay || 0) > 0.5) {
                    const speed_y = 1.5
                    state.paddle_y[i] = Math.max(PADDLE_HALF,
                        Math.min(1 - PADDLE_HALF,
                            state.paddle_y[i] + Math.sign(c.ay) * speed_y * dt))
                }
            }

            // Ball physics.
            state.ball[0] += state.vel[0] * dt
            state.ball[1] += state.vel[1] * dt

            if (state.ball[1] - BALL_R < 0) {
                state.ball[1] = BALL_R
                state.vel[1]  = Math.abs(state.vel[1])
            }
            if (state.ball[1] + BALL_R > 1) {
                state.ball[1] = 1 - BALL_R
                state.vel[1]  = -Math.abs(state.vel[1])
            }

            const try_paddle = (paddle_x, paddle_y, dir) => {
                const dx = state.ball[0] - paddle_x
                if (Math.sign(dx) !== dir) return false
                if (Math.abs(dx) > BALL_R) return false
                if (state.ball[1] < paddle_y - PADDLE_HALF) return false
                if (state.ball[1] > paddle_y + PADDLE_HALF) return false
                const offset = (state.ball[1] - paddle_y) / PADDLE_HALF
                const new_vx = dir * Math.abs(state.vel[0])
                const new_vy = state.vel[1] + offset * 0.6
                state.speed = Math.min(state.speed * 1.05, 1.5)
                const m = Math.hypot(new_vx, new_vy) || 1
                state.vel = [new_vx / m * state.speed,
                             new_vy / m * state.speed]
                state.ball[0] = paddle_x + dir * BALL_R
                return true
            }
            try_paddle(PADDLE_A_X, state.paddle_y[0], +1)
            try_paddle(PADDLE_B_X, state.paddle_y[1], -1)

            if (state.ball[0] < 0) {
                state.score[1]++
                state.speed = 0.45
                if (state.score[1] >= PONG_WIN_SCORE) {
                    state.winner = 2; state.phase = 'ended'
                    state.ended_until_ms = ctx.now_ms + ENDED_LINGER_MS
                } else serve(+1)
            } else if (state.ball[0] > 1) {
                state.score[0]++
                state.speed = 0.45
                if (state.score[0] >= PONG_WIN_SCORE) {
                    state.winner = 1; state.phase = 'ended'
                    state.ended_until_ms = ctx.now_ms + ENDED_LINGER_MS
                } else serve(-1)
            }

            state.iter++
            return state
        },
        decisions: (state, ctx) => ({
            ..._phase_decisions(state, ctx),
            iter:    state.iter,
            ball:    state.ball.slice(),
            cursor_a: [0, state.paddle_y[0]],
            cursor_b: [0, state.paddle_y[1]],
            score_a: state.score[0],
            score_b: state.score[1],
            winner:  state.winner,
            // Player pubkeys, in [A, B] order — lets each client know
            // which side they're on so it can render its own paddle
            // optimistically (in addition to the server-authoritative
            // position above).
            players: state.players.slice(),
        }),
    },
}

// brain_instances: instance_key -> { state, brain_name, hz, last_tick_ms,
//                                    room_key, tile_x, tile_y, slot, lib_id }
const brain_instances = new Map()

function brain_inst_key(room_key, x, y, slot, src_id) {
    return room_key + ':' + x + ',' + y + '|' + slot + '|' + (src_id || '')
}

// Scan a room's tiles and return a list of game-tile descriptors with
// brains. (Only tiles whose lib entry has a `brain` field.)
function brain_tiles_in_room(room_key) {
    const r = rooms.get(room_key)
    if (!r) return []
    const v = r.shelf[0]
    if (!v || !v.tiles || !v.lib) return []
    const out = []
    // Walk the tiles that exist (never N x N: N is whatever a writer said).
    if (typeof v.tiles !== 'object' || typeof v.lib !== 'object') return out
    for (const xy of Object.keys(v.tiles)) {
        const m = /^(\d{1,3}),(\d{1,3})$/.exec(xy)
        if (!m) continue
        const x = +m[1], y = +m[2]
        const t = v.tiles[xy]
        if (!t || typeof t !== 'object') continue
        for (const slot of ['base', 'overlay']) {
            const obj = t[slot]
            if (!obj || typeof obj.src_id !== 'string') continue
            const lib = v.lib[obj.src_id]
            if (!lib || typeof lib.brain !== 'string'
                || !Object.prototype.hasOwnProperty.call(BRAINS, lib.brain)) continue
            const good_box = b => Array.isArray(b) && b.length === 2
                && b.every(n => typeof n === 'number' && n > 0 && n <= 64)
            out.push({
                room_key, x, y, slot,
                src_id: obj.src_id, lib, obj,
                box: good_box(obj.box) ? obj.box : good_box(lib.box) ? lib.box : [1, 1],
            })
            if (out.length >= 64) return out // more game tiles than that is abuse
        }
    }
    return out
}

// Find all players currently standing on this game's box. We trust each
// player's published pos. The box anchors at (x, y) — for an overlay,
// the bottom-middle of a (bw × bh) box; we just check the (x, y) cell
// for v1 since current games are 1×1.
function players_on_tile(room_key, x, y, box) {
    const r = rooms.get(room_key)
    if (!r) return []
    const v = r.shelf[0]
    if (!v || !v.users) return []
    const players = []
    const [bw, bh] = box || [1, 1]
    const half_w = (bw - 1) / 2
    const lo_x = x - half_w, hi_x = lo_x + bw
    const lo_y = y - (bh - 1), hi_y = lo_y + bh
    const now_ms = Date.now()
    for (const [k, u2] of Object.entries(v.users)) {
        if (!u2 || !u2.pos) continue
        if (!u2.pos.t || now_ms - u2.pos.t > 8000) continue
        if (typeof u2.pos.x !== 'number' || typeof u2.pos.y !== 'number') continue
        // Game-records themselves don't count as players.
        if (k.startsWith('game:')) continue
        if (u2.pos.x >= lo_x && u2.pos.x < hi_x &&
            u2.pos.y >= lo_y && u2.pos.y < hi_y) {
            players.push({ pubkey: k, pos: u2.pos, controller: u2.controller })
        }
    }
    return players
}

// Tick all brains. Each brain advances at its own rate by checking
// wall-clock vs. last_tick_ms.
setInterval(() => {
    const now_ms = Date.now()
    // Walk every room that has subscribers (no point ticking idle rooms).
    for (const [room_key, room] of rooms) {
        if (!room.subscribers || !room.subscribers.size) continue
        let game_tiles = []
        try { game_tiles = brain_tiles_in_room(room_key) }
        catch (e) { log_limited('brain scan failed:', room_key, e.message) }
        for (const gt of game_tiles) try {
            const key = brain_inst_key(room_key, gt.x, gt.y, gt.slot, gt.src_id)
            const brain = BRAINS[gt.lib.brain]
            let inst = brain_instances.get(key)
            if (!inst) {
                inst = {
                    state: brain.init(),
                    brain_name: gt.lib.brain,
                    hz: (typeof gt.lib.brain_hz === 'number' && gt.lib.brain_hz > 0)
                    ? Math.min(gt.lib.brain_hz, 40) : 5,
                    last_tick_ms: 0,
                    room_key, tile_x: gt.x, tile_y: gt.y,
                    slot: gt.slot, lib_id: gt.src_id,
                    game_user_key: 'game:' + room_key + ':' + gt.x + ',' + gt.y + '|' + gt.slot,
                }
                brain_instances.set(key, inst)
            }
            // Tick the brain at its declared rate. Empty-tile ticks are
            // cheap: idle-phase brains tend to emit a stable decisions
            // blob that shelf-merge dedups away, so no broadcast happens.
            const players = players_on_tile(room_key, gt.x, gt.y, gt.box)
            const period_ms = 1000 / inst.hz
            if (now_ms - inst.last_tick_ms < period_ms) continue
            inst.last_tick_ms = now_ms
            const ctx = { players, now_ms,
                          min_players: Number.isInteger(gt.lib.min_players) ? gt.lib.min_players : 1,
                          max_players: Number.isInteger(gt.lib.max_players) ? gt.lib.max_players : 99 }
            inst.state = brain.tick(inst.state, ctx)
            const decisions = brain.decisions(inst.state, ctx)
            // Publish as a game-user record in the room. pos.t keeps the
            // record fresh past GC.
            const game_record = {
                pos: { x: gt.x + 0.5, y: gt.y + 0.5, t: now_ms },
                game: { lib_id: gt.src_id, decisions },
            }
            const patch = { users: { [inst.game_user_key]: game_record } }
            const change = shelf_merge(room.shelf, patch)
            if (change) {
                broadcast_to_room(room_key, { key: room_key, op: 'change', change })
            }
        } catch (e) {
            // A game tile fed strange data must never take the server down.
            log_limited('brain tick failed:', room_key, e.message)
        }
    }
}, 25)  // ~40 Hz scheduler tick; brains downsample via their own hz.

// ---------- HTTP ----------

function send_json(res, code, body) {
    res.writeHead(code, {
        'content-type': 'application/json',
        'access-control-allow-origin': '*',
    })
    res.end(JSON.stringify(body))
}

function send_file(res, file_path, content_type) {
    fs.readFile(file_path, (err, data) => {
        if (err) { res.writeHead(404); res.end('not found'); return }
        res.writeHead(200, { 'content-type': content_type })
        res.end(data)
    })
}

function read_body(req) {
    return new Promise((resolve, reject) => {
        const chunks = []
        let size = 0
        req.on('data', c => {
            size += c.length
            if (size > LIMITS.body_bytes) {
                reject(Object.assign(new Error('body too large'), { too_large: true }))
                req.destroy()
                return
            }
            chunks.push(c)
        })
        req.on('end', () => {
            try { resolve(JSON.parse(Buffer.concat(chunks).toString('utf8') || 'null')) }
            catch (e) { reject(e) }
        })
        req.on('error', reject)
    })
}

// ---------- signed merges (identity v1 — VISION pillar 3) ----------
//
// Clients write their own users[<pubkey>] record ONLY via a signed merge:
//   { op:'merge', key, change_json, sig, pub }
// where `pub` is base64url(raw ECDSA P-256 public key), and `sig` is an
// ECDSA/SHA-256 signature by that key over the EXACT change_json string
// (verify the wire bytes, then parse — no canonical-JSON problem). A
// verified signed merge may touch ONLY users[pub].
//
// Unsigned merges (world edits, ai jobs, legacy tools) stay accepted, but
// may NOT touch: users keys that look like real pubkeys (long base64url),
// or server-owned game:* records. So identity is unforgeable, while the
// world itself stays open until per-space access control lands.
const _pubkey_cache = new Map() // pub string -> CryptoKey | null
function b64u_bytes(s) {
    s = String(s).replace(/-/g, '+').replace(/_/g, '/')
    while (s.length % 4) s += '='
    return Buffer.from(s, 'base64')
}
async function verify_sig(pub, str, sig) {
    if (typeof pub !== 'string' || pub.length > 120 || typeof sig !== 'string' || sig.length > 200) return false
    let key = _pubkey_cache.get(pub)
    if (key === undefined) {
        if (_pubkey_cache.size > 5000) _pubkey_cache.clear() // made-up keys must not pile up
        try {
            key = await crypto.subtle.importKey('raw', b64u_bytes(pub),
                { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify'])
        } catch (e) { key = null }
        _pubkey_cache.set(pub, key)
    }
    if (!key) return false
    try {
        return await crypto.subtle.verify({ name: 'ECDSA', hash: 'SHA-256' },
            key, b64u_bytes(sig), Buffer.from(str, 'utf8'))
    } catch (e) { return false }
}
// ---------- per-space access control (VISION pillar 4) ----------
//
// Room fields (all live in the room shelf, settable by the owner):
//   owner         pubkey that owns the room ('seed' = server-owned commons)
//   access        'open' (default) | 'owner' | 'capture'
//   capture_secs  capture-lock duration in seconds (default 300)
//   recapture     false => a captor must wait out their OWN lock too
//
// Claiming: a signed merge may set owner=<own pubkey> on a room with no
// real owner (undefined/null). Seed rooms (owner:'seed') are unclaimable
// for now (no admin keys yet). Once owned, only the owner's signed merges
// may change owner/access/capture settings.
//
// Policy per world write (signed, attributed to `pub`):
//   open    → anything goes (today's commons behavior)
//   owner   → only the owner writes world content
//   capture → tiles and edges (north/east/south/west — the portal URLs are
//             capturable property too, per Greg) may be written when not
//             locked; a successful write stamps a server-side capture
//             (tiles[xy].cap / edge_cap[dir] = {by, t}). While a lock is
//             live: others are rejected; the captor may re-write only if
//             recapture !== false. The owner bypasses locks. lib entries
//             are add-only for non-owners (someone's placed tiles keep
//             their shaders).
//
// Admin pubkeys: full bypass — may claim seed rooms, edit anything,
// change any room's ownership/access.
// Set by env ADMIN_PUBKEYS (comma-separated). None by default: a server you
// run should not obey a key you did not choose.
const ADMIN_PUBKEYS = new Set((process.env.ADMIN_PUBKEYS || '').split(',')
    .map(x => x.trim()).filter(Boolean))

// Returns {ok, why?, stamps: [server-side merges to apply after]}.
function signed_change_allowed(room, pub, incoming, now_ms) {
    if (ADMIN_PUBKEYS.has(pub)) return { ok: true, stamps: [] }
    const val = incoming && incoming[0]
    if (!val || typeof val !== 'object' || Array.isArray(val)) return { ok: false, why: 'bad change shape' }
    const v = room.shelf[0] || {}
    const owner = v.owner
    const real_owner = !!(owner && owner !== 'seed')
    const is_owner = real_owner && pub === owner
    const stamps = []
    for (const [k, sub] of Object.entries(val)) {
        if (k === 'users') {
            const uk = Object.keys(sub || {})
            if (!uk.length || !uk.every(u => u === pub)) return { ok: false, why: 'users scope' }
            continue
        }
        if (k === 'owner' || k === 'access' || k === 'capture_secs' || k === 'recapture') {
            if (is_owner) continue
            if (real_owner) return { ok: false, why: 'not the owner' }
            if (owner === 'seed') return { ok: false, why: 'seed rooms are unclaimable (for now)' }
            if (val.owner !== pub) return { ok: false, why: 'claim must set owner to yourself' }
            continue
        }
        const access = v.access || 'open'
        if (access === 'open' || is_owner) continue
        if (access === 'owner') return { ok: false, why: 'owner-only room' }
        if (access === 'capture') {
            const lock_ms = (typeof v.capture_secs === 'number' ? v.capture_secs : 300) * 1000
            const recapture_ok = v.recapture !== false
            const check_lock = (cap, what) => {
                if (cap && cap.t && now_ms < cap.t + lock_ms) {
                    if (cap.by !== pub) return what + ' is captured'
                    if (!recapture_ok) return what + ': no sequential re-capture here'
                }
                return null
            }
            if (k === 'tiles') {
                for (const xy of Object.keys(sub || {})) {
                    const why = check_lock(v.tiles && v.tiles[xy] && v.tiles[xy].cap, 'tile ' + xy)
                    if (why) return { ok: false, why }
                    stamps.push({ tiles: { [xy]: { cap: { by: pub, t: now_ms } } } })
                }
            } else if (k === 'north' || k === 'east' || k === 'south' || k === 'west') {
                const why = check_lock(v.edge_cap && v.edge_cap[k], 'edge ' + k)
                if (why) return { ok: false, why }
                stamps.push({ edge_cap: { [k]: { by: pub, t: now_ms } } })
            } else if (k === 'lib') {
                for (const id of Object.keys(sub || {})) {
                    if (v.lib && v.lib[id] !== undefined) return { ok: false, why: 'lib entry exists: ' + id }
                }
            } else {
                return { ok: false, why: 'field "' + k + '" is owner-only in a capture room' }
            }
            continue
        }
        return { ok: false, why: 'unknown access mode: ' + access }
    }
    return { ok: true, stamps }
}

// Unsigned merges: no identity to attribute, so world writes are allowed
// only in open rooms, and never for ownership/access fields.
function unsigned_change_allowed(room, incoming) {
    if (touches_protected_users(incoming)) return { ok: false, why: 'protected users record' }
    const val = incoming && incoming[0]
    if (!val || typeof val !== 'object' || Array.isArray(val)) return { ok: true }
    const v = room.shelf[0] || {}
    const access = v.access || 'open'
    for (const k of Object.keys(val)) {
        if (k === 'users') continue
        if (k === 'owner' || k === 'access' || k === 'capture_secs' || k === 'recapture')
            return { ok: false, why: 'ownership fields need a signature' }
        if (access !== 'open') return { ok: false, why: 'room is ' + access + '; unsigned writes only in open rooms' }
    }
    return { ok: true }
}
// Unsigned changes may not impersonate: no game:* records, no long
// (pubkey-shaped) user ids. Short legacy ids (anon-*, test tools) pass.
function touches_protected_users(change) {
    const users = change && change[0] && change[0].users
    if (!users || typeof users !== 'object') return false
    return Object.keys(users).some(k => k.startsWith('game:') || k.length >= 60)
}

// Signed writes, v2: the signed string is the JSON of
//   { aud: "<comm url the writer is talking to>", key: "<room>", t: <ms>, change }
// so a signature is good for one server, one room and a few minutes. A
// server that collects your signed edits cannot replay them anywhere else.
function aud_is_us(aud, ctx) {
    if (typeof aud !== 'string') return false
    const a = aud.replace(/\/$/, '')
    if (PUBLIC_URLS.length) return PUBLIC_URLS.includes(a)
    try { return new URL(a).host === ctx.host } catch (e) { return false }
}

async function handle_message(sid, msg, ctx) {
    if (!msg || typeof msg !== 'object' || typeof msg.op !== 'string') return
    const sess = sessions.get(sid)
    if (!sess) return
    if (msg.op === 'subscribe' && Array.isArray(msg.keys)) {
        for (const key of msg.keys.slice(0, LIMITS.subs_per_session)) {
            if (!valid_key(key)) continue
            if (sess.subs.has(key)) continue
            if (sess.subs.size >= LIMITS.subs_per_session) break
            const r = get_room(key)
            r.subscribers.add(sid)
            sess.subs.add(key)
            send_to_session(sid, { key, op: 'snapshot', shelf: r.shelf })
        }
    } else if (msg.op === 'unsubscribe' && Array.isArray(msg.keys)) {
        for (const key of msg.keys.slice(0, LIMITS.subs_per_session)) {
            if (!valid_key(key)) continue
            const r = rooms.get(key)
            if (r) r.subscribers.delete(sid)
            sess.subs.delete(key)
            if (sess.pending) sess.pending.delete(key)
            drop_room_if_unused(key)
        }
    } else if (msg.op === 'merge' && valid_key(msg.key) && (msg.change || msg.change_json || msg.signed)) {
        let incoming = msg.change
        const existed = rooms.has(msg.key)
        const r = get_room(msg.key)
        const reject = (why) => {
            log_limited(`[access] REJECT ${msg.key}: ${why}`)
            // Tell the writer so it can resync its optimistic local state.
            // The full room goes back at most once a second per session
            // (a room is big; rejects must not become an amplifier).
            const now = Date.now()
            const full = !sess.last_resync || now - sess.last_resync > 1000
            if (full) sess.last_resync = now
            send_to_session(sid, full ? { key: msg.key, op: 'reject', why, shelf: r.shelf }
                                      : { key: msg.key, op: 'reject', why })
            if (!existed) drop_room_if_unused(msg.key)
        }
        let stamps = []
        let incoming_bytes = 0
        let signer = null
        if (msg.signed || msg.change_json) {
            // signed path: verify the exact string, then parse + policy-check
            const str = msg.signed || msg.change_json
            if (typeof str !== 'string' || !msg.sig || !msg.pub) return
            if (!msg.signed && !ALLOW_LEGACY_SIG) return reject('old signature format: reload the page')
            if (!(await verify_sig(msg.pub, str, msg.sig))) {
                return reject(`bad signature (pub ${String(msg.pub).slice(0, 12)}…)`)
            }
            let parsed
            try { parsed = JSON.parse(str) } catch (e) { return }
            if (msg.signed) {
                if (!parsed || typeof parsed !== 'object') return reject('bad signed write')
                if (parsed.key !== msg.key) return reject('signed for another room')
                if (!aud_is_us(parsed.aud, ctx)) return reject('signed for another server')
                if (typeof parsed.t !== 'number' || Math.abs(Date.now() - parsed.t) > LIMITS.sig_age_ms)
                    return reject('signature too old (is your clock right?)')
                incoming = parsed.change
            } else incoming = parsed
            incoming_bytes = str.length
            signer = msg.pub
            const bad = check_change(r, incoming)
            if (bad) return reject(bad)
            const replaced = []
            scan_change(incoming[0], incoming[1], r.shelf[0], r.shelf[1], [], replaced)
            const bad2 = replace_allowed(r, msg.pub, replaced)
            if (bad2) return reject(bad2)
            const res = signed_change_allowed(r, msg.pub, incoming, Date.now())
            if (!res.ok) return reject(res.why)
            stamps = res.stamps
        } else {
            if (!ALLOW_UNSIGNED) return reject('this server takes signed writes only')
            // An unversioned write is a bare value; give it the shelf shape.
            if (!Array.isArray(incoming)) incoming = [incoming, null]
            const bad = check_change(r, incoming)
            if (bad) return reject(bad)
            const replaced = []
            scan_change(incoming[0], incoming[1], r.shelf[0], r.shelf[1], [], replaced)
            const bad2 = replace_allowed(r, null, replaced)
            if (bad2) return reject(bad2)
            incoming_bytes = JSON.stringify(incoming).length
            const res = unsigned_change_allowed(r, incoming)
            if (!res.ok) return reject(res.why)
        }
        // ── quotas ──
        const in_val = incoming[0]
        const touches_world = Object.keys(in_val).some(k => k !== 'users')
        let made_room = false
        if (room_is_empty(r)) {
            made_room = true
            // this write creates the room
            // (standing somewhere does not make it a room: a viewer with a
            // stale copy of a removed room would otherwise bring back a husk)
            if (!touches_world) return reject('no such room')
            if (count_real_rooms() >= LIMITS.rooms) return reject('this server is full (no new rooms)')
            const st = ip_get(ctx.ip)
            st.new_rooms = st.new_rooms.filter(t => Date.now() - t < 3600e3)
            if (st.new_rooms.length >= LIMITS.new_rooms_per_ip_per_hour)
                return reject('too many new rooms from you this hour')
            st.new_rooms.push(Date.now())
            r.meta = { created: Date.now(), seen: Date.now(), edited: 0 }
        } else if (r.meta) {
            // someone is here, or building: that is what keeps a room alive
            const now = Date.now()
            if (touches_world) r.meta.edited = now
            if (now - r.meta.seen > 3600e3) mark_dirty() // so a visit survives a restart
            r.meta.seen = now
        }
        if (touches_world && msg.key === SANDBOX_ROOM) r.sandbox_touched = true
        if (touches_world) {
            if (room_bytes(r) + incoming_bytes > LIMITS.room_bytes) return reject('this room is full')
            if (world_bytes() + incoming_bytes > LIMITS.world_bytes) return reject('this server is full')
        }
        if (in_val.users != null) {
            if (!is_plain_obj(in_val.users)) return reject('bad users')
            if (incoming_bytes > LIMITS.user_record_bytes && !touches_world) return reject('user record too big')
            const have = (r.shelf[0] && r.shelf[0].users) || {}
            const fresh = Object.keys(in_val.users).filter(k => in_val.users[k] != null && have[k] == null)
            if (fresh.length && Object.keys(have).length + fresh.length > LIMITS.users_per_room)
                return reject('this room is crowded')
        }
        // Root-version guard: a client change may never claim a HIGHER root
        // version than the server's when the room already exists. Legit
        // edits keep the root version equal (per-key versions move; the
        // root only bumps on an object↔null type flip). A higher root
        // arises only from client-side wipe bugs or fabricated versions —
        // and merging one would wholesale-replace the room's contents.
        {
            const num = x => (x instanceof Array) ? x[0] : x
            if (r.shelf[0] !== null && typeof r.shelf[0] === 'object'
                && incoming && incoming[1] != null
                && num(incoming[1]) > num(r.shelf[1])) {
                return reject('change root version is ahead of the server — stale client? reload')
            }
        }
        const change = shelf_merge(r.shelf, incoming)
        if (signer) usage_write(signer, touches_world, made_room, in_val)
        if (touches_world) r.bytes = null // re-measure on next use
        if (change) {
            broadcast_to_room(msg.key, { key: msg.key, op: 'change', change })
        }
        // A user record may not grow without bound through many small writes.
        // (Its version tree counts too: adding and deleting keys leaves versions behind.)
        const user_ver = () => {
            const uv = Array.isArray(r.shelf[1]) && r.shelf[1][1] && r.shelf[1][1].users
            return (Array.isArray(uv) && uv[1] && uv[1][signer]) || null
        }
        if (signer && in_val.users && r.shelf[0] && r.shelf[0].users && r.shelf[0].users[signer]
            && JSON.stringify(r.shelf[0].users[signer]).length + JSON.stringify(user_ver()).length
               > LIMITS.user_record_bytes) {
            // drop the record and its version history, so the owner of the key can start clean
            const uv = r.shelf[1][1].users
            const c3 = shelf_merge(r.shelf, { users: { [signer]: null } })
            if (c3) broadcast_to_room(msg.key, { key: msg.key, op: 'change', change: c3 })
            if (Array.isArray(uv) && uv[1]) delete uv[1][signer]
            return reject('user record too big')
        }
        // Server-side capture stamps (authoritative {by, t} on what was won).
        for (const st of stamps) {
            const c2 = shelf_merge(r.shelf, st)
            if (c2) {
                broadcast_to_room(msg.key, { key: msg.key, op: 'change', change: c2 })
            }
        }
    }
}

// ---------- usage counts ----------
// One row of numbers per day (UTC), so whoever runs this can tell whether
// anyone comes, whether they make things, and whether they come back.
// No addresses are kept, and no keys: a visitor is a short hash of their
// public key plus the day it was first seen here.
const usage_day_name = (t) => new Date(t).toISOString().slice(0, 10)
function usage_day() {
    const day = usage_day_name(Date.now())
    if (usage.today.day !== day) {
        usage.today = { day, seen: {} }
        const names = Object.keys(usage.days).sort()
        for (const d of names.slice(0, Math.max(0, names.length - USAGE_KEEP_DAYS))) delete usage.days[d]
    }
    if (!usage.days[day]) usage.days[day] = { visitors: 0, returning: 0, makers: 0, connections: 0, peak: 0,
                                            rooms_made: 0, shaders: 0, edits: 0 }
    usage_dirty = true
    return usage.days[day]
}
function usage_connection() {
    const d = usage_day()
    d.connections++
    if (sessions.size > d.peak) d.peak = sessions.size
}
// an accepted, signed write
function usage_write(pub, touches_world, made_room, in_val) {
    const d = usage_day()
    const id = require('crypto').createHash('sha256').update(String(pub)).digest('base64url').slice(0, 16)
    const seen = usage.today.seen
    if (!seen[id]) {
        seen[id] = 1
        d.visitors++
        const first = usage.first_seen[id]
        if (first && first < usage.today.day) d.returning++
        else if (!first && Object.keys(usage.first_seen).length < USAGE_MAX_KEYS) usage.first_seen[id] = usage.today.day
    }
    if (touches_world) {
        if (seen[id] !== 2) { seen[id] = 2; d.makers++ }
        d.edits++
        if (made_room) d.rooms_made++
        if (is_plain_obj(in_val.lib))
            for (const e of Object.values(in_val.lib)) if (is_plain_obj(e) && typeof e.src === 'string') d.shaders++
    }
}
function save_usage() {
    if (!USAGE_FILE || !usage_dirty) return
    try {
        const tmp = USAGE_FILE + '.tmp'
        fs.writeFileSync(tmp, JSON.stringify(usage))
        fs.renameSync(tmp, USAGE_FILE)
        usage_dirty = false
    } catch (e) { console.log('usage: save FAILED:', e.message) }
}
setInterval(save_usage, 60e3).unref()
const USAGE_COLS = ['visitors', 'returning', 'makers', 'rooms_made', 'shaders', 'edits', 'connections', 'peak']
function usage_text() {
    usage_day()
    const names = Object.keys(usage.days).sort().reverse().slice(0, 60)
    const pad = (x, n) => String(x).padStart(n)
    const lines = ['day (UTC)   ' + USAGE_COLS.map(c => pad(c, c.length + 2)).join('')]
    for (const d of names) lines.push(d + '  ' + USAGE_COLS.map(c => pad(usage.days[d][c] || 0, c.length + 2)).join(''))
    return lines.join('\n') + `

visitors     people (keys) who did anything that day, walking included
returning    of those, how many were first seen on an earlier day
makers       of those, how many changed a room
rooms_made   new rooms            shaders   shaders written or changed
edits        accepted changes to rooms
connections  pages opened         peak      most connected at once
`
}

const handle_request = async (req, res) => {
    let u
    try { u = new URL(req.url, 'http://x') } catch (e) { res.writeHead(400); return res.end('bad url') }
    const t0 = Date.now()
    const ip = ip_of(req)
    if (LOG_REQUESTS) {
        log_limited(`[req] ${req.method} ${u.pathname}`)
        res.on('finish', () => log_limited(`  [done] ${req.method} ${u.pathname} ${res.statusCode} ${Date.now() - t0}ms`))
    }

    // CORS preflight
    if (req.method === 'OPTIONS') {
        res.writeHead(204, {
            'access-control-allow-origin': '*',
            'access-control-allow-methods': 'GET, POST, OPTIONS',
            'access-control-allow-headers': 'content-type',
        })
        res.end()
        return
    }

    if (req.method === 'GET' && (u.pathname === '/' || u.pathname === '/game.html')) {
        return send_file(res, path.join(__dirname, 'index.html'), 'text/html; charset=utf-8')
    }
    if (req.method === 'GET' && u.pathname === '/shelf-merge.js') {
        return send_file(res, path.join(__dirname, 'shelf-merge.js'), 'application/javascript; charset=utf-8')
    }

    // numbers for whoever runs the server: load, and how sending is going
    if (u.pathname === '/comm/usage' && req.method === 'GET') {
        res.writeHead(200, { 'content-type': 'text/plain; charset=utf-8', 'access-control-allow-origin': '*', 'cache-control': 'no-store' })
        return res.end(usage_text())
    }
    if (u.pathname === '/comm/stats' && req.method === 'GET') {
        let blocked = 0
        for (const x of sessions.values()) if (x.blocked) blocked++
        return send_json(res, 200, { sessions: sessions.size, blocked, rooms: count_real_rooms(),
            rss_mb: Math.round(process.memoryUsage().rss / 1048576), uptime_s: Math.round(process.uptime()),
            cpu_s: +(process.cpuUsage().user / 1e6 + process.cpuUsage().system / 1e6).toFixed(1), send: send_stats })
    }

    // multiplexed comm endpoint
    if (u.pathname === '/comm/stream' && req.method === 'GET') {
        const ipst = ip_get(ip)
        if (sessions.size >= LIMITS.sessions || ipst.sessions >= LIMITS.sessions_per_ip) {
            res.writeHead(503, { 'access-control-allow-origin': '*', 'retry-after': '30' })
            return res.end('too many connections')
        }
        ipst.sessions++
        res.writeHead(200, {
            'content-type': 'text/event-stream',
            'cache-control': 'no-cache',
            'connection': 'close',
            'access-control-allow-origin': '*',
            'x-accel-buffering': 'no',
        })
        const sid = new_sid()
        const sess = { res, subs: new Set() }
        sessions.set(sid, sess)
        usage_connection()
        res.write(`data: ${JSON.stringify({ op: 'hello', sid, home: HOME_ROOM,
            sandbox: (SANDBOX_ROOM && valid_key(SANDBOX_ROOM)) ? SANDBOX_ROOM : undefined,
            conjure: CONJURE || undefined,
            room_days: ROOM_EXPIRE_MS ? ROOM_EXPIRE_MS / 86400e3 : undefined,
            empty_room_hours: EMPTY_ROOM_EXPIRE_MS ? EMPTY_ROOM_EXPIRE_MS / 3600e3 : undefined,
        })}\n\n`)
        // heartbeat to keep proxies / client alive
        const hb = setInterval(() => { try { res.write(`: heartbeat\n\n`) } catch (e) {} }, 20000)
        req.on('close', () => {
            clearInterval(hb)
            ipst.sessions = Math.max(0, ipst.sessions - 1)
            for (const key of sess.subs) {
                const r = rooms.get(key)
                if (r) r.subscribers.delete(sid)
                drop_room_if_unused(key)
            }
            sessions.delete(sid)
        })
        return
    }

    if (u.pathname === '/comm' && req.method === 'POST') {
        let body
        try { body = await read_body(req) }
        catch (e) { return send_json(res, e.too_large ? 413 : 400, { error: e.too_large ? 'too large' : 'bad json' }) }
        const sid = body && body.sid
        if (typeof sid !== 'string' || !sessions.has(sid)) return send_json(res, 400, { error: 'unknown sid' })
        const msgs = Array.isArray(body.msgs) ? body.msgs : [body]
        if (msgs.length > LIMITS.msgs_per_post) return send_json(res, 413, { error: 'too many messages' })
        if (!ip_take(ip, Math.max(1, msgs.length))) {
            res.setHeader('retry-after', '1')
            return send_json(res, 429, { error: 'slow down' })
        }
        const ctx = { ip, host: String(req.headers.host || '') }
        for (const m of msgs) {
            // One bad message must not take the server (or the rest of the batch) down.
            try { await handle_message(sid, m, ctx) }
            catch (e) { log_limited('message failed:', e && e.message) }
        }
        return send_json(res, 200, { ok: true })
    }

    res.writeHead(404); res.end('not found')
}

// TLS when certs are readable: the hosted client page (bloop.monster) is
// https, and browsers block mixed-content EventSource/fetch — so the
// hosted comm endpoint must be https too. House convention on the EC2
// box (same as every other https server there): bitnami-readable cert
// copies at ~/privkey.pem + ~/fullchain.pem, hot-reloaded via watchFile
// when certbot renews. CERT_DIR env overrides; locally no certs exist
// and we fall back to plain http (fine — localhost is a secure context).
const CERT_DIR = process.env.CERT_DIR
    || (fs.existsSync('./privkey.pem') ? '.' : '/etc/letsencrypt/live/test.bloop.monster')
let server
try {
    const get_certs = () => ({
        key:  fs.readFileSync(path.join(CERT_DIR, 'privkey.pem')),
        cert: fs.readFileSync(path.join(CERT_DIR, 'fullchain.pem')),
    })
    server = require('https').createServer(get_certs(), handle_request)
    // Hot-reload certs when certbot renews (fullchain.pem changes).
    fs.watchFile(path.join(CERT_DIR, 'fullchain.pem'), () => {
        try { server.setSecureContext(get_certs()); console.log('TLS: certs reloaded') }
        catch (e) { console.log('TLS: cert reload failed:', e.message) }
    })
    console.log(`TLS: serving https (certs from ${CERT_DIR})`)
} catch (e) {
    server = http.createServer(handle_request)
    console.log(`TLS: no readable certs at ${CERT_DIR} -- serving plain http`)
}

// periodic GC: prune users whose pos.t is older than 30s. Broadcasts a
// shelf_merge with `null` for each stale key.
setInterval(() => {
    const now_ms = Date.now()
    for (const [key, room] of rooms) {
        const v = room.shelf[0]
        if (!v || !v.users) continue
        const drop = {}
        for (const [k, u2] of Object.entries(v.users)) {
            // A timestamp from the future would otherwise never expire.
            const t = u2 && u2.pos && u2.pos.t
            if (typeof t !== 'number' || now_ms - t > 30000 || t - now_ms > 60000) drop[k] = null
        }
        // Forget the version entries of users long gone, or every key that
        // ever visited would stay in the room's version tree forever.
        const uver = Array.isArray(room.shelf[1]) && room.shelf[1][1] && room.shelf[1][1].users
        if (Array.isArray(uver) && uver[1]) {
            for (const k of Object.keys(uver[1])) if (v.users[k] == null && !(k in drop)) delete uver[1][k]
        }
        if (Object.keys(drop).length) {
            const change = shelf_merge(room.shelf, { users: drop })
            if (change) {
                broadcast_to_room(key, { key, op: 'change', change })
            }
        }
    }
}, 10000)

// ---------- world persistence ----------
//
// Rooms live in memory; without this, a restart re-seeds the world and
// loses every live edit. We snapshot all room shelves to WORLD_FILE at
// most every 10s when something changed (mark_dirty), plus on shutdown
// signals (screen quit sends SIGHUP).
//
// On boot, a room present in the snapshot REPLACES its seeded version
// wholesale — predictable persisted-wins. Consequence: seed changes in
// code (new shaders, new tiles) do NOT reach an already-persisted room;
// delete WORLD_FILE to re-seed from code. Rooms new to the seed (absent
// from the snapshot) still appear. Stale user records load too, but the
// 30s GC clears them right after boot.
const WORLD_FILE = process.env.WORLD_FILE || path.join(__dirname, 'world.json')
// usage counts (see usage_day): kept beside the world file
const USAGE_FILE = process.env.USAGE_FILE === '' ? null
    : (process.env.USAGE_FILE || WORLD_FILE.replace(/\.json$/, '') + '.usage.json')
const USAGE_KEEP_DAYS = 400, USAGE_MAX_KEYS = 200000
let usage = { days: {}, first_seen: {}, today: { day: '', seen: {} } }
let usage_dirty = false
try {
    if (USAGE_FILE && fs.existsSync(USAGE_FILE)) {
        const u = JSON.parse(fs.readFileSync(USAGE_FILE, 'utf8'))
        if (u && is_plain_obj(u.days) && is_plain_obj(u.first_seen) && is_plain_obj(u.today)) usage = u
    }
} catch (e) { console.log('usage: could not read', USAGE_FILE, e.message) }
let world_dirty = false
function mark_dirty() { world_dirty = true }

function save_world(reason) {
    try {
        const out = {}
        const meta = {}
        for (const [key, room] of rooms) if (!room_is_empty(room)) {
            out[key] = room.shelf
            if (room.meta) meta[key] = room.meta
        }
        // '$meta' can never be a room key (see valid_key): server-side notes
        // about rooms that are not part of the rooms themselves
        out['$meta'] = meta
        const tmp = WORLD_FILE + '.tmp'
        fs.writeFileSync(tmp, JSON.stringify(out))
        fs.renameSync(tmp, WORLD_FILE)
        world_dirty = false
        if (reason !== 'interval') console.log(`world: saved ${rooms.size} rooms (${reason})`)
    } catch (e) { console.log('world: save FAILED:', e.message) }
}

try {
    if (fs.existsSync(WORLD_FILE)) {
        const data = JSON.parse(fs.readFileSync(WORLD_FILE, 'utf8'))
        // Keep the copy we started from, in case this run ends up with a worse one.
        try { fs.copyFileSync(WORLD_FILE, WORLD_FILE + '.bak') } catch (e) {}
        let n = 0
        for (const [key, shelf] of Object.entries(data)) {
            if (key === '$meta') continue
            get_room(key).shelf = shelf
            n++
        }
        for (const [key, meta] of Object.entries(data['$meta'] || {})) {
            const r = rooms.get(key)
            if (r && meta && typeof meta.created === 'number') r.meta = meta
        }
        console.log(`world: loaded ${n} rooms from ${WORLD_FILE} (delete the file to re-seed)`)
    }
} catch (e) { console.log('world: load FAILED, running on seed:', e.message) }

// ---------- the sandbox ----------
// A clean sandbox: grass, the home room's shader library to build with, and
// the home room to the south so there is a way back.
function sandbox_fresh(now) {
    const home = rooms.get(HOME_ROOM)
    const home_v = home && home.shelf[0]
    const N = 10
    const lib = structuredClone((home_v && home_v.lib) || WORLD_LIB)
    const fill = lib.grass ? { base: { src_id: 'grass' } } : { base: { color: '#2a5a2a' } }
    const tiles = {}
    for (let y = 0; y < N; y++) for (let x = 0; x < N; x++) tiles[`${x},${y}`] = structuredClone(fill)
    return {
        N, tiles, lib,
        north: null, east: null, west: null, south: HOME_ROOM,
        owner: 'seed', access: 'open',     // nobody can claim it; anybody can change it
        sandbox: true, resets_at: now + SANDBOX_RESET_MS,
        spawn: [5, 5],
        users: {},
    }
}
// The reset time the server goes by. The room also shows it (`resets_at`),
// but the room is open, so what it shows can be scribbled on.
let sandbox_reset_at = 0
function sandbox_reset(why) {
    if (!SANDBOX_ROOM || !valid_key(SANDBOX_ROOM)) return
    const r = get_room(SANDBOX_ROOM)
    const now = Date.now()
    const num = x => Array.isArray(x) ? x[0] : (x || 0)
    // A whole new room with a root version one above the old: every viewer's
    // merge takes it wholesale, so nothing of the old contents (or its
    // version history) survives.
    const val = sandbox_fresh(now)
    const mk = v => { const o = {}; for (const [k, x] of Object.entries(v)) o[k] = is_plain_obj(x) ? [1, mk(x)] : 1; return o }
    r.shelf = [val, [num(r.shelf[1]) + 1, mk(val)]]
    r.bytes = null
    r.out = null
    r.sandbox_touched = false
    sandbox_reset_at = val.resets_at
    delete r.meta
    for (const k of [...brain_instances.keys()]) if (k.startsWith(SANDBOX_ROOM + ':')) brain_instances.delete(k)
    queue_change(SANDBOX_ROOM, r.shelf)
    mark_dirty()
    console.log(`sandbox: reset (${why})`)
}
if (SANDBOX_ROOM && valid_key(SANDBOX_ROOM)) {
    const r = rooms.get(SANDBOX_ROOM)
    const v = r && r.shelf[0]
    if (!v || v.sandbox !== true) sandbox_reset(v ? 'a room of that name was not a sandbox' : 'made')
    else {
        // carried over from the last run: keep its clock if it is a sane one
        const t = v.resets_at
        sandbox_reset_at = (typeof t === 'number' && t > Date.now() && t < Date.now() + SANDBOX_RESET_MS) ? t : Date.now() + SANDBOX_RESET_MS
        r.sandbox_touched = true // we cannot know; assume it was used
    }
    setInterval(() => {
        const r = rooms.get(SANDBOX_ROOM), v = r && r.shelf[0]
        if (!v) return sandbox_reset('missing')
        const now = Date.now()
        if (now >= sandbox_reset_at) {
            if (r.sandbox_touched) return sandbox_reset('timer')
            sandbox_reset_at = now + SANDBOX_RESET_MS // nobody touched it: just move the clock on
        }
        // keep what the room says about itself true
        const fix = {}
        if (v.resets_at !== sandbox_reset_at) fix.resets_at = sandbox_reset_at
        if (v.sandbox !== true) fix.sandbox = true
        if (v.access !== 'open') fix.access = 'open'
        if (v.owner !== 'seed') fix.owner = 'seed'
        if (Object.keys(fix).length) { const c = shelf_merge(r.shelf, fix); if (c) queue_change(SANDBOX_ROOM, c) }
    }, 20e3).unref()
}

// ---------- rooms that expire ----------
function room_expiry(r, now) { // when this room goes, or 0 for never
    const m = r.meta
    if (!m) return 0
    if (!m.edited && EMPTY_ROOM_EXPIRE_MS) return m.created + EMPTY_ROOM_EXPIRE_MS
    if (ROOM_EXPIRE_MS) return Math.max(m.created, m.seen, m.edited) + ROOM_EXPIRE_MS
    return 0
}
setInterval(() => {
    const now = Date.now()
    for (const [key, r] of rooms) {
        const at = room_expiry(r, now)
        if (!at || now < at) continue
        // never while someone is standing in it (their record is refreshed
        // every few seconds and cleared 30 s after they go)
        const users = (r.shelf[0] && r.shelf[0].users) || {}
        if (Object.keys(users).some(k => !k.startsWith('game:'))) continue
        // tell anyone still holding a copy (a neighbour's preview, an old tab)
        for (const sid of r.subscribers) {
            send_to_session(sid, { key, op: 'gone' })
            const sess = sessions.get(sid)
            if (sess) { sess.subs.delete(key); if (sess.pending) sess.pending.delete(key) }
        }
        rooms.delete(key)
        for (const k of [...brain_instances.keys()]) if (k.startsWith(key + ':')) brain_instances.delete(k)
        mark_dirty()
        console.log(`expired: room "${key}" (${r.meta.edited ? 'no visitors' : 'never built in'})`)
    }
}, env_int('ROOM_SWEEP_SECS', 600) * 1000).unref()

setInterval(() => { if (world_dirty) save_world('interval') }, 10000)
for (const sig of ['SIGINT', 'SIGTERM', 'SIGHUP']) {
    process.on(sig, () => { save_world(sig); save_usage(); process.exit(0) })
}

// Whatever slips through: log it and keep serving. A crash loses everyone's
// connection and up to 10 seconds of edits.
process.on('uncaughtException', e => log_limited('uncaught:', e && e.stack || e))
process.on('unhandledRejection', e => log_limited('unhandled rejection:', e && e.stack || e))
server.maxConnections = LIMITS.sessions * 4
server.headersTimeout = 15000
server.requestTimeout = 30000

server.listen(PORT, () => {
    if (!PUBLIC_URLS.length) console.log('note: PUBLIC_URLS is not set; signed writes are checked against the Host header only (see SECURITY.md)')
    if (ALLOW_UNSIGNED) console.log('note: ALLOW_UNSIGNED is on; anyone can write to open rooms without a key')
    if (ALLOW_LEGACY_SIG) console.log('note: ALLOW_LEGACY_SIG is on; old replayable signatures are accepted')
    console.log(`game world server: http://localhost:${PORT}`)
    console.log(`  rooms seeded: ${[...rooms.keys()].join(', ')}`)
})
