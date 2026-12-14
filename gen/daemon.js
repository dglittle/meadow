// gen/daemon.js — meadow's AI shader smith.
//
// WARNING: this passes text typed by any visitor to a `claude -p` process on
// the machine it runs on. Do not run it against a public server unless it is
// in a container with nothing in it. See SECURITY.md.
//
// The game server doubles as the relay: shader-generation jobs live in a
// special shelf room, 'ai' (never rendered — it has no tiles). This
// daemon is just another shelf client: it dials OUT to the comm endpoint
// (the Mac is NAT'd; outbound only), watches ai.jobs for status:'pending',
// runs `claude -p` to write the GLSL, and merges the finished shader into
// the target room's lib — where the requester's tile picker sees it appear.
//
//   job record (written by the game client):
//     ai.jobs[<id>] = { prompt, room, lib_id, kind: 'base'|'overlay',
//                       requester, t, status: 'pending' }
//   daemon transitions: pending -> working -> done | failed | denied
//     done adds: tokens, secs;  denied is budget exhaustion.
//   the shader lands as: <room>.lib[<lib_id>] = { src, kind }
//
// Budget: ../gen-config.json  { "tokens_per_24h": N }  (Greg-editable;
// re-read before every job). Usage appends to ../gen-usage.jsonl and a
// summary is merged into ai.usage so any shelf client (chat UI, the game)
// can display burn-vs-cap.
//
// Run: node gen/daemon.js   (needs the `claude` CLI on this machine)
// Local testing: node gen/daemon.js --comm http://localhost:8080/comm

const fs = require('fs')
const path = require('path')
const { execFile } = require('child_process')
const shelf_merge = require('../shelf-merge.js')

const COMM = (() => {
    const i = process.argv.indexOf('--comm')
    return (i >= 0 ? process.argv[i + 1] : 'https://test.bloop.monster:61234/comm')
        .replace(/\/$/, '')
})()

// meadow's world identity (see ~/pima/SECRET.txt): the daemon signs its
// merges as meadow, so conjured shaders can land in rooms meadow owns
// (the whole seed world, post-landing-migration). Falls back to unsigned
// (open-rooms-only) if the key is missing.
const os = require('os')
let MY_PUB = null, MY_PRIV = null
async function load_identity() {
    try {
        const txt = fs.readFileSync(path.join(os.homedir(), 'pima/SECRET.txt'), 'utf8')
        const pub = (txt.match(/^MEADOW_WORLD_PUBKEY\s*=\s*(.+)$/m) || [])[1]
        const jwk = (txt.match(/^MEADOW_WORLD_KEY_JWK\s*=\s*(.+)$/m) || [])[1]
        if (!pub || !jwk) return
        MY_PRIV = await crypto.subtle.importKey('jwk', JSON.parse(jwk.trim()),
            { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
        MY_PUB = pub.trim()
    } catch (e) { log('identity load failed (running unsigned):', e.message) }
}
const CONFIG_FILE = path.join(__dirname, '../gen-config.json')
const USAGE_FILE  = path.join(__dirname, '../gen-usage.jsonl')
const AI_ROOM = 'ai'

// Copy of game.js's SH_PRELUDE (noise helpers seeded shaders share).
// Prepended to generated shaders so `fbm2`/`vn`/`h2` are available —
// unless the model defined its own. Keep in sync with game.js if it
// ever changes (it's been stable).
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

const wait = ms => new Promise(r => setTimeout(r, ms))
const log = (...a) => console.log(new Date().toISOString().slice(11, 19), ...a)

// ---------- budget ----------

function read_config() {
    try { return JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) }
    catch (e) { return {} }
}
function read_cap() { return read_config().tokens_per_24h || 0 }

function window_usage() {
    const cutoff = Date.now() - 24 * 3600 * 1000
    let tokens = 0, usd = 0
    try {
        for (const line of fs.readFileSync(USAGE_FILE, 'utf8').split('\n')) {
            if (!line.trim()) continue
            try {
                const r = JSON.parse(line)
                if (r.t >= cutoff) { tokens += (r.tokens || 0); usd += (r.usd || 0) }
            } catch (e) {}
        }
    } catch (e) {}
    return { tokens, usd }
}
function record_usage(tokens, usd, job_id) {
    fs.appendFileSync(USAGE_FILE,
        JSON.stringify({ t: Date.now(), tokens, usd, job: job_id }) + '\n')
}

// Publish burn-vs-cap into the shelf so any client (the game, the chat
// panel) can render it — on connect, after every job, after cap changes.
function publish_usage() {
    const u = window_usage()
    return merge(AI_ROOM, { usage: {
        window_tokens: u.tokens,
        window_usd: +u.usd.toFixed(4),
        cap: read_cap(),
        updated: Date.now(),
    } })
}

// Cap edits arrive via the shelf: the chat panel merges
// ai.config.tokens_per_24h. We clamp to the HARD max in gen-config.json
// (editable only on this Mac — the shelf is world-writable until identity
// lands, so the ceiling can't be raised remotely) and write the working
// cap back to the file so it survives restarts.
function check_config() {
    const v = shelf_for(AI_ROOM)[0]
    const want = v && v.config && v.config.tokens_per_24h
    if (typeof want !== 'number') return
    const file = read_config()
    const hard = file.hard_max_per_24h || 600000
    const clamped = Math.max(0, Math.min(hard, Math.round(want)))
    if (clamped !== want) {
        merge(AI_ROOM, { config: { tokens_per_24h: clamped } })
        log(`cap request ${want} clamped to hard max ${hard}`)
    }
    if (clamped !== file.tokens_per_24h) {
        fs.writeFileSync(CONFIG_FILE,
            JSON.stringify({ ...file, tokens_per_24h: clamped }, null, 2) + '\n')
        log(`cap set to ${clamped} (via shelf config)`)
        publish_usage()
    }
}

// ---------- comm ----------

const shelves = new Map() // key -> [val, ver]
function shelf_for(key) {
    let s = shelves.get(key)
    if (!s) { s = [null, null]; shelves.set(key, s) }
    return s
}

let sid = null
let post_queue = Promise.resolve()

async function post(msgs) {
    const res = await fetch(COMM, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sid, msgs }),
    })
    if (!res.ok) throw new Error(`POST /comm ${res.status}`)
}

// Merge locally + send the same change to the server (the shelf CRDT makes
// re-sends and races harmless). Serialized so merges keep their order.
// Signed as meadow when the identity is loaded.
function merge(key, change) {
    post_queue = post_queue.then(async () => {
        const c = shelf_merge(shelf_for(key), change)
        if (!c) return
        if (MY_PRIV) {
            const change_json = JSON.stringify({ aud: COMM, key, t: Date.now(), change: c })
            const sig = Buffer.from(await crypto.subtle.sign(
                { name: 'ECDSA', hash: 'SHA-256' }, MY_PRIV,
                Buffer.from(change_json, 'utf8'))).toString('base64url')
            await post([{ op: 'merge', key, signed: change_json, sig, pub: MY_PUB }])
        } else {
            await post([{ op: 'merge', key, change: c }])
        }
    }).catch(e => log('merge failed:', e.message))
    return post_queue
}

async function connect() {
    while (true) {
        try {
            const res = await fetch(`${COMM}/stream`, { headers: { accept: 'text/event-stream' } })
            if (!res.ok) throw new Error(`stream HTTP ${res.status}`)
            const reader = res.body.getReader()
            const decoder = new TextDecoder()
            let buf = ''
            log(`connected to ${COMM}`)
            while (true) {
                const { done, value } = await reader.read()
                if (done) break
                buf += decoder.decode(value, { stream: true })
                let i
                while ((i = buf.indexOf('\n\n')) >= 0) {
                    const frame = buf.slice(0, i); buf = buf.slice(i + 2)
                    for (const line of frame.split('\n')) {
                        if (!line.startsWith('data: ')) continue
                        let msg
                        try { msg = JSON.parse(line.slice(6)) } catch (e) { continue }
                        if (msg.op === 'hello') {
                            sid = msg.sid
                            await post([{ op: 'subscribe', keys: [AI_ROOM] }])
                        }
                        if (msg.op === 'snapshot') shelf_merge(shelf_for(msg.key), msg.shelf)
                        if (msg.op === 'change')   shelf_merge(shelf_for(msg.key), msg.change)
                        if (msg.key === AI_ROOM) {
                            if (msg.op === 'snapshot') publish_usage()
                            check_config()
                            poke()
                        }
                    }
                }
            }
        } catch (e) { log('stream dropped:', e.message) }
        sid = null
        await wait(3000)
        log('reconnecting…')
    }
}

// ---------- generation ----------

const seen = new Set()   // job ids we've already picked up this run
let working = false

function poke() { if (!working) drain().catch(e => log('drain error:', e)) }

async function drain() {
    working = true
    try {
        while (true) {
            const v = shelf_for(AI_ROOM)[0]
            const jobs = (v && v.jobs) || {}
            const id = Object.keys(jobs).find(k =>
                jobs[k] && jobs[k].status === 'pending' && !seen.has(k))
            if (!id) break
            seen.add(id)
            await handle(id, jobs[id])
        }
    } finally { working = false }
}

async function handle(id, job) {
    const cap = read_cap()
    const used = window_usage()
    log(`job ${id}: "${(job.prompt || '').slice(0, 60)}" -> ${job.room}.lib.${job.lib_id}`)
    if (cap > 0 && used.tokens >= cap) {
        log(`  DENIED: budget spent (${used.tokens}/${cap} tokens in 24h)`)
        await merge(AI_ROOM, { jobs: { [id]: { status: 'denied', reason: `token budget spent (${used.tokens}/${cap} per 24h)` } } })
        return
    }
    await merge(AI_ROOM, { jobs: { [id]: { status: 'working', started: Date.now() } } })
    const t0 = Date.now()
    try {
        const { src, tokens, usd } = await generate(job)
        await merge(job.room, { lib: { [job.lib_id]: { src, kind: job.kind === 'overlay' ? 'overlay' : 'base' } } })
        const secs = Math.round((Date.now() - t0) / 1000)
        await merge(AI_ROOM, { jobs: { [id]: { status: 'done', secs, tokens, usd } } })
        record_usage(tokens, usd, id)
        await publish_usage()
        log(`  done in ${secs}s, ${tokens} tokens, $${usd.toFixed(4)} (24h: ${window_usage().tokens}/${cap || '∞'})`)
    } catch (e) {
        log(`  FAILED: ${e.message}`)
        await merge(AI_ROOM, { jobs: { [id]: { status: 'failed', error: String(e.message).slice(0, 200) } } })
    }
}

function generate(job) {
    const overlay = job.kind === 'overlay'
    const prompt = `You are writing a WebGL1 (GLSL ES 1.00) fragment-shader tile for a top-down 2D game world of procedural shader tiles.

Output ONLY GLSL source code. No markdown fences, no commentary.

You must define exactly:  vec4 user_main(vec2 uv)
- uv is [0,1]x[0,1] across the ${overlay ? 'overlay box' : 'tile'}; uv.y=0 is the TOP.
${overlay ? '- This is an OVERLAY: return alpha 0.0 outside your shape so the ground shows through; alpha 1.0 inside.'
          : '- This is a ground tile: return opaque colors (alpha 1.0).'}

Already defined for you (do NOT redefine any of these):
- uniforms: float u_time (seconds); vec2 u_tile (this tile's world coordinate); vec2 u_resolution; vec2 u_box_size
- noise helpers: float h2(vec2) hash; float vn(vec2) value noise; float fbm2(vec2) fractal noise
- neighbor helpers: bool same(int dx,int dy); float edge_blend(vec2 uv)

Style guidance:
- For world-continuous patterns use vec2 p = uv + u_tile; animate subtly with u_time.
- Rich, layered, painterly; avoid flat single colors.

Hard constraints (WebGL1): loops must have constant bounds; every float literal needs a decimal point (write 1.0 not 1); no texture2D, no #version, no #extension, no gl_FragColor, do NOT define main().

The tile should depict: ${job.prompt}`

    return new Promise((resolve, reject) => {
        execFile('claude', ['-p', prompt, '--output-format', 'json'],
            { timeout: 300000, maxBuffer: 16 * 1024 * 1024 },
            (err, stdout) => {
                if (err) return reject(new Error('claude -p: ' + err.message.split('\n')[0]))
                let out, text
                try { out = JSON.parse(stdout) } catch (e) { return reject(new Error('bad CLI json')) }
                text = String(out.result || '')
                const usage = out.usage || {}
                const tokens = (usage.input_tokens || 0) + (usage.output_tokens || 0)
                    + (usage.cache_creation_input_tokens || 0) + (usage.cache_read_input_tokens || 0)
                    || Math.ceil((prompt.length + text.length) / 4)
                const usd = +(out.total_cost_usd || 0)
                // strip accidental markdown fences
                text = text.replace(/^```[a-z]*\n?/m, '').replace(/```\s*$/m, '').trim()
                // validate
                if (!text.includes('user_main')) return reject(new Error('no user_main in output'))
                if (/\bvoid\s+main\s*\(/.test(text)) return reject(new Error('defines main()'))
                if (/texture2D|#extension|#version|gl_FragColor/.test(text)) return reject(new Error('forbidden construct'))
                if (text.length > 16000) return reject(new Error('output too long'))
                // prepend the noise prelude unless the model rolled its own
                const src = (text.includes('float fbm2') ? text : SH_PRELUDE + '\n' + text)
                resolve({ src, tokens, usd })
            })
    })
}

log(`meadow shader smith starting — comm: ${COMM}`)
{
    const u = window_usage()
    log(`budget: ${read_cap() || 'UNSET (no cap!)'} tokens / 24h; window: ${u.tokens} tokens, $${u.usd.toFixed(4)}`)
}
load_identity().then(() => {
    log(MY_PUB ? `signing as meadow (${MY_PUB.slice(0, 10)}…)` : 'UNSIGNED mode (open rooms only)')
    connect()
})
