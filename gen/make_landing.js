// gen/make_landing.js — turn the seed world into MEADOW'S PLACE.
//
// Runs from the Mac, speaking signed /comm as meadow (admin — the server
// must already have meadow's pubkey in ADMIN_PUBKEYS). Idempotent; safe
// to rerun after a reseed.
//
// What it does (Greg's ask, 2026-07-04: "create the initial stuff as
// yours, not publicly editable, with some obvious places where people
// can add themselves"):
//   1. Every seed room -> owner: meadow, owner_name: 'meadow',
//      access: 'owner'  (the landing world is curated, not a free-for-all)
//   2. Creates THE PLAZA: capture-mode (1h locks, re-capture allowed),
//      sand floor, water fountain, gallery row of the conjured tiles so
//      far, a door back to the hub. This is where visitors add themselves.
//   3. Adds a beacon-marked door in the hub -> plaza.
//
// Usage: node gen/make_landing.js [--comm URL]   (default: hosted)

const fs = require('fs')
const os = require('os')
const path = require('path')
const shelf_merge = require('../shelf-merge.js')

const COMM = (() => {
    const i = process.argv.indexOf('--comm')
    return (i >= 0 ? process.argv[i + 1] : 'https://test.bloop.monster:61234/comm')
        .replace(/\/$/, '')
})()
const SEED_ROOMS = ['meadow', 'lab', 'forest', 'shore', 'sea', 'north_sea',
    'north_beach', 'alt_meadow', 'alt_lab', 'alt_observatory', 'observatory', 'cave']

const wait = ms => new Promise(r => setTimeout(r, ms))

async function identity() {
    const txt = fs.readFileSync(path.join(os.homedir(), 'pima/SECRET.txt'), 'utf8')
    const pub = (txt.match(/^MEADOW_WORLD_PUBKEY\s*=\s*(.+)$/m) || [])[1].trim()
    const jwk = JSON.parse((txt.match(/^MEADOW_WORLD_KEY_JWK\s*=\s*(.+)$/m) || [])[1].trim())
    const priv = await crypto.subtle.importKey('jwk', jwk,
        { name: 'ECDSA', namedCurve: 'P-256' }, false, ['sign'])
    return { pub, priv }
}

async function main() {
    const me = await identity()
    console.log(`building the landing as meadow (${me.pub.slice(0, 10)}…) on ${COMM}`)

    const res = await fetch(`${COMM}/stream`, { headers: { accept: 'text/event-stream' } })
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    const shelves = new Map()
    const sf = k => { let s = shelves.get(k); if (!s) { s = [null, null]; shelves.set(k, s) } return s }
    let buf = '', sid = null, last_reject = null
    ;(async () => { try { while (true) {
        const { done, value } = await reader.read()
        if (done) break
        buf += dec.decode(value, { stream: true })
        let i
        while ((i = buf.indexOf('\n\n')) >= 0) {
            const f = buf.slice(0, i); buf = buf.slice(i + 2)
            for (const line of f.split('\n')) {
                if (!line.startsWith('data: ')) continue
                try {
                    const m = JSON.parse(line.slice(6))
                    if (m.op === 'hello') sid = m.sid
                    if (m.op === 'snapshot' && m.shelf && (m.shelf[0] != null || m.shelf[1] != null))
                        shelf_merge(sf(m.key), m.shelf)
                    if (m.op === 'change') shelf_merge(sf(m.key), m.change)
                    if (m.op === 'reject') { last_reject = m.why; console.log(`  REJECT ${m.key}: ${m.why}`) }
                } catch (e) {}
            }
        }
    } } catch (e) {} })()
    for (let t = 0; t < 50 && !sid; t++) await wait(100)
    const post = msgs => fetch(COMM, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sid, msgs }) })
    await post([{ op: 'subscribe', keys: [...SEED_ROOMS, 'plaza'] }])
    await wait(1200)

    const send = async (key, obj) => {
        const probe = structuredClone(sf(key))
        const change = shelf_merge(probe, obj)
        if (!change) return
        const change_json = JSON.stringify({ aud: COMM, key, t: Date.now(), change: change })
        const sig = Buffer.from(await crypto.subtle.sign(
            { name: 'ECDSA', hash: 'SHA-256' }, me.priv,
            Buffer.from(change_json, 'utf8'))).toString('base64url')
        await post([{ op: 'merge', key, signed: change_json, sig, pub: me.pub }])
        await wait(350)
        shelf_merge(sf(key), change) // reflect locally for later reads
    }

    // ── 1. claim the seed world ──
    for (const room of SEED_ROOMS) {
        await send(room, { owner: me.pub, owner_name: 'meadow', access: 'owner' })
        const v = sf(room)[0] || {}
        console.log(`  ${room}: owner=${v.owner === me.pub ? 'meadow ✓' : v.owner} access=${v.access}`)
    }

    // ── 2. the plaza ──
    const mv = sf('meadow')[0] || {}
    const lib = structuredClone(mv.lib || {})
    const gen_ids = Object.keys(lib).filter(id => id.startsWith('gen_')
        && (lib[id].kind || 'base') === 'base')
    const tiles = {}
    for (let y = 0; y < 10; y++)
        for (let x = 0; x < 10; x++)
            tiles[`${x},${y}`] = { base: { src_id: 'sand' } }
    // fountain (water blends into sand via the neighbor shaders)
    for (const xy of ['4,4', '5,4', '4,5', '5,5']) tiles[xy] = { base: { src_id: 'water' } }
    tiles['4,4'].overlay = { src_id: 'beacon' }
    // gallery row: every conjured tile so far, along the north wall
    gen_ids.slice(0, 8).forEach((id, i) => { tiles[`${1 + i},1`] = { base: { src_id: id } } })
    // grass corners for softness + a couple of trees
    for (const xy of ['0,0', '9,0', '0,9', '9,9']) tiles[xy] = { base: { src_id: 'grass' } }
    tiles['0,0'].overlay = { src_id: 'tree' }
    tiles['9,0'].overlay = { src_id: 'tree' }
    // door back to the hub (south middle), landing east of the house
    tiles['5,9'] = { base: { src_id: 'door', door: { room: 'meadow', x: 7, y: 5 } } }
    await send('plaza', {
        N: 10, tiles, lib, comm: '/comm',
        owner: me.pub, owner_name: 'meadow',
        access: 'capture', capture_secs: 3600, recapture: true,
    })
    const pv = sf('plaza')[0] || {}
    console.log(`  plaza: access=${pv.access} lock=${pv.capture_secs}s tiles=${pv.tiles ? Object.keys(pv.tiles).length : 0} gallery=${gen_ids.length}`)

    // ── 3. hub -> plaza door, beacon-marked, near spawn ──
    await send('meadow', { tiles: { '7,6': {
        base: { src_id: 'door', door: { room: 'plaza', x: 5, y: 7 } },
        overlay: { src_id: 'beacon' },
    } } })
    const hub = sf('meadow')[0]
    const d = hub.tiles['7,6']
    console.log(`  hub door: ${d && d.base.door ? 'placed ✓ (7,6 → plaza)' : 'MISSING'}`)

    console.log(last_reject ? `DONE with rejects (last: ${last_reject})` : 'DONE — no rejects')
    reader.cancel().catch(() => {})
    process.exit(last_reject ? 1 : 0)
}
main().catch(e => { console.error('ERROR:', e.message); process.exit(2) })
