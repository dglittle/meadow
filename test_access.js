// test_access.js — verify per-space access control end-to-end.
//
// Usage: node test_access.js [base-url]
//
// Uses a fresh throwaway room (auto-created on first merge). Checks:
//   claiming, owner-only mode, capture mode (locks, decay, no-recapture,
//   owner bypass, edge/portal capture, server cap stamps), unsigned
//   rejection in non-open rooms, seed-room protections, open-room
//   back-compat. Rejected writers must receive the op:'reject' resync.

const shelf_merge = require('./shelf-merge.js')

const BASE = (process.argv[2] || `http://localhost:${process.env.PORT || 8080}`)
    .replace(/\/$/, '')
const ROOM = 'test-access-' + Date.now().toString(36)
const wait = ms => new Promise(r => setTimeout(r, ms))
const b64u = buf => Buffer.from(buf).toString('base64url')

async function keypair() {
    const kp = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    return { id: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)), priv: kp.privateKey }
}
async function sign(priv, s) {
    return b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' },
        priv, Buffer.from(s, 'utf8')))
}

async function main() {
    console.log(`target: ${BASE}  room: ${ROOM}`)
    const res = await fetch(`${BASE}/comm/stream`, { headers: { accept: 'text/event-stream' } })
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    const shelves = new Map()
    const shelf_for = k => { let s = shelves.get(k); if (!s) { s = [null, null]; shelves.set(k, s) } return s }
    const rejects = []
    let buf = '', sid = null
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
                    if (m.op === 'snapshot') shelf_merge(shelf_for(m.key), m.shelf)
                    if (m.op === 'change') shelf_merge(shelf_for(m.key), m.change)
                    if (m.op === 'reject') {
                        rejects.push(m.why || '?')
                        // resync like the real client: replace wholesale
                        shelves.set(m.key, [m.shelf[0], m.shelf[1]])
                    }
                } catch (e) {}
            }
        }
    } } catch (e) {} })()
    for (let t = 0; t < 50 && !sid; t++) await wait(100)
    const post = msgs => fetch(`${BASE}/comm`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sid, msgs }) })
    await post([{ op: 'subscribe', keys: [ROOM, 'meadow'] }])
    await wait(500)

    const results = []
    const check = (name, pass) => { results.push(pass); console.log(`${pass ? 'PASS' : 'FAIL'}: ${name}`) }
    const v = () => shelf_for(ROOM)[0] || {}

    const send_signed = async (who, obj) => {
        const probe = structuredClone(shelf_for(ROOM))
        const change = shelf_merge(probe, obj)
        if (!change) return
        const change_json = JSON.stringify({ aud: BASE + '/comm', key: ROOM, t: Date.now(), change })
        const sig = await sign(who.priv, change_json)
        await post([{ op: 'merge', key: ROOM, signed: change_json, sig, pub: who.id }])
        await wait(450)
    }
    const send_unsigned = async (key, obj) => {
        const probe = structuredClone(shelf_for(key))
        const change = shelf_merge(probe, obj)
        if (!change) return
        await post([{ op: 'merge', key, change }])
        await wait(450)
    }

    const A = await keypair()  // will own the room
    const B = await keypair()
    const C = await keypair()

    // 1. B cannot claim-with-wrong-owner; A claims properly.
    await send_signed(B, { owner: A.id })   // B claiming A as owner — nonsense, rejected
    check('claim must set owner to yourself', v().owner !== A.id)
    await send_signed(A, { owner: A.id, access: 'owner' })
    check('A claimed the room (owner mode)', v().owner === A.id && v().access === 'owner')

    // 2. owner mode: B rejected (and got a reject event), A accepted.
    const rejects_before = rejects.length
    await send_signed(B, { tiles: { '0,0': { base: { color: '#ff0000' } } } })
    check('owner-only: B tile write rejected', !(v().tiles && v().tiles['0,0']))
    check('B received the reject/resync event', rejects.length > rejects_before)
    await send_signed(A, { tiles: { '0,0': { base: { color: '#00ff00' } } } })
    check('owner-only: A tile write accepted',
        !!(v().tiles && v().tiles['0,0'] && v().tiles['0,0'].base.color === '#00ff00'))

    // 3. switch to capture mode, 2s locks, NO sequential re-capture.
    await send_signed(A, { access: 'capture', capture_secs: 2, recapture: false })
    check('A set capture mode', v().access === 'capture')

    // 4. B captures a tile; server stamps it.
    await send_signed(B, { tiles: { '1,1': { base: { color: '#0000ff' } } } })
    const cap1 = v().tiles && v().tiles['1,1'] && v().tiles['1,1'].cap
    check('B captured tile 1,1 (server stamped)', !!(cap1 && cap1.by === B.id && cap1.t))

    // 5. locked: C rejected; B (no recapture) also rejected.
    await send_signed(C, { tiles: { '1,1': { base: { color: '#111111' } } } })
    check('C blocked by B\'s capture', v().tiles['1,1'].base.color === '#0000ff')
    await send_signed(B, { tiles: { '1,1': { base: { color: '#222222' } } } })
    check('B blocked from sequential re-capture', v().tiles['1,1'].base.color === '#0000ff')

    // 6. owner bypasses locks.
    await send_signed(A, { tiles: { '1,1': { overlay: { color: '#333333' } } } })
    check('owner bypasses capture locks', !!(v().tiles['1,1'].overlay))

    // 7. decay: after the lock expires, C can take the tile.
    await wait(2200)
    await send_signed(C, { tiles: { '1,1': { base: { color: '#444444' } } } })
    const cap2 = v().tiles && v().tiles['1,1'] && v().tiles['1,1'].cap
    check('capture decays — C took the tile', v().tiles['1,1'].base.color === '#444444')
    check('stamp now C\'s', !!(cap2 && cap2.by === C.id))

    // 8. edges (portal urls) are capturable property too.
    await send_signed(B, { north: 'somewhere' })
    check('B captured the north edge', v().north === 'somewhere'
        && !!(v().edge_cap && v().edge_cap.north && v().edge_cap.north.by === B.id))
    await send_signed(C, { north: 'elsewhere' })
    check('C blocked from the captured edge', v().north === 'somewhere')

    // 9. unsigned world write in a capture room → rejected.
    await send_unsigned(ROOM, { tiles: { '2,2': { base: { color: '#555555' } } } })
    check('unsigned write rejected in capture room', !(v().tiles['2,2']))

    // 10. the hub — behavior depends on whether the landing migration ran:
    // pre-migration it's an open 'seed' commons; post-migration it's
    // meadow's owner-only place. Both states must hold their invariants.
    {
        const mv = () => shelf_for('meadow')[0] || {}
        const hub_owner = mv().owner
        if (!hub_owner || hub_owner === 'seed') {
            await send_unsigned('meadow', { access_probe: 'ok' })
            check('seed hub open (unsigned accepted)', mv().access_probe === 'ok')
            await send_unsigned('meadow', { access_probe: null })  // clean up
            const probe = structuredClone(shelf_for('meadow'))
            const change = shelf_merge(probe, { owner: A.id })
            const change_json = JSON.stringify({ aud: BASE + '/comm', key: 'meadow', t: Date.now(), change })
            const sig = await sign(A.priv, change_json)
            await post([{ op: 'merge', key: 'meadow', signed: change_json, sig, pub: A.id }])
            await wait(450)
            check('seed hub unclaimable', mv().owner === 'seed')
        } else {
            const before = rejects.length
            await send_unsigned('meadow', { access_probe: 'ok' })
            check('owned hub rejects unsigned world writes',
                mv().access_probe !== 'ok' && rejects.length > before)
            const probe = structuredClone(shelf_for('meadow'))
            const change = shelf_merge(probe, { owner: A.id })
            const change_json = JSON.stringify({ aud: BASE + '/comm', key: 'meadow', t: Date.now(), change })
            const sig = await sign(A.priv, change_json)
            await post([{ op: 'merge', key: 'meadow', signed: change_json, sig, pub: A.id }])
            await wait(450)
            check('owned hub not stealable', mv().owner === hub_owner)
        }
    }

    reader.cancel().catch(() => {})
    const ok = results.every(Boolean)
    console.log(`(throwaway room '${ROOM}' remains in the world — harmless, owner ${A.id.slice(0, 8)}…)`)
    console.log(ok ? 'ALL PASS' : 'SOME FAILED')
    process.exit(ok ? 0 : 1)
}
main().catch(e => { console.error('ERROR:', e.message); process.exit(2) })
