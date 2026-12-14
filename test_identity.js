// test_identity.js — verify the signed-merge write rules end-to-end.
//
// Usage: node test_identity.js [base-url]
//
// Checks, against a running server:
//   1. signed write to users[own-pubkey]        → ACCEPTED
//   2. signature by key A claiming pub B        → REJECTED
//   3. tampered change_json (sig mismatch)      → REJECTED
//   4. unsigned write to a pubkey-shaped user   → REJECTED
//   5. unsigned write to a game:* user record   → REJECTED
//   6. unsigned write to a short legacy id      → ACCEPTED (back-compat)
// Cleans up everything it wrote.

const shelf_merge = require('./shelf-merge.js')

const BASE = (process.argv[2] || `http://localhost:${process.env.PORT || 8080}`)
    .replace(/\/$/, '')
const ROOM = 'meadow'
const wait = ms => new Promise(r => setTimeout(r, ms))
const b64u = buf => Buffer.from(buf).toString('base64url')

async function keypair() {
    const kp = await crypto.subtle.generateKey(
        { name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const id = b64u(await crypto.subtle.exportKey('raw', kp.publicKey))
    return { id, priv: kp.privateKey }
}
async function sign(priv, s) {
    return b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' },
        priv, Buffer.from(s, 'utf8')))
}

async function main() {
    console.log(`target: ${BASE}`)
    const res = await fetch(`${BASE}/comm/stream`, { headers: { accept: 'text/event-stream' } })
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    const shelf = [null, null]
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
                    if (m.op === 'snapshot' && m.key === ROOM) shelf_merge(shelf, m.shelf)
                    if (m.op === 'change' && m.key === ROOM) shelf_merge(shelf, m.change)
                } catch (e) {}
            }
        }
    } } catch (e) {} })()
    for (let t = 0; t < 50 && !sid; t++) await wait(100)
    const post = msgs => fetch(`${BASE}/comm`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sid, msgs }) })
    await post([{ op: 'subscribe', keys: [ROOM] }])
    await wait(600)

    const users = () => (shelf[0] && shelf[0].users) || {}
    const results = []
    const check = (name, pass) => {
        results.push(pass)
        console.log(`${pass ? 'PASS' : 'FAIL'}: ${name}`)
    }

    const A = await keypair()
    const B = await keypair()

    // helper: build a signed users[<pk>] merge against the CURRENT shelf
    // state. IMPORTANT: deep-clone — shelf_merge shares subtree references,
    // so merging into a shallow clone would contaminate our local mirror
    // and make the assertions read our own writes instead of the server's.
    const clone_shelf = () => structuredClone(shelf)
    const signed_user_merge = async (identity, record, claim_pub) => {
        const probe = clone_shelf()
        const change = shelf_merge(probe, { users: { [identity.id]: record } })
        const change_json = JSON.stringify({ aud: BASE + '/comm', key: ROOM, t: Date.now(), change })
        const sig = await sign(identity.priv, change_json)
        await post([{ op: 'merge', key: ROOM, signed: change_json, sig, pub: claim_pub || identity.id }])
        await wait(600)
        return change_json
    }

    // 1. properly signed self-write → accepted
    await signed_user_merge(A, { pos: { x: 1.5, y: 1.5, t: Date.now() } })
    check('signed write to own record accepted', !!users()[A.id])

    // 2. sign with A but claim pub B → rejected (bad signature for B)
    await signed_user_merge(A, { pos: { x: 2.5, y: 2.5, t: Date.now() } }, B.id)
    check('key A cannot impersonate pub B', !users()[B.id])

    // 3. tampered change_json → rejected
    {
        const probe = clone_shelf()
        shelf_merge(probe, shelf)
        const change = shelf_merge(probe, { users: { [A.id]: { pos: { x: 3.5, y: 3.5, t: Date.now() } } } })
        const change_json = JSON.stringify({ aud: BASE + '/comm', key: ROOM, t: Date.now(), change })
        const sig = await sign(A.priv, change_json)
        const tampered = change_json.replace('3.5', '9.5')
        await post([{ op: 'merge', key: ROOM, signed: tampered, sig, pub: A.id }])
        await wait(600)
        const p = users()[A.id] && users()[A.id].pos
        check('tampered payload rejected', !(p && (p.x === 9.5 || p.x === 3.5)))
    }

    // 4. unsigned write to a pubkey-shaped id → rejected
    {
        const fake = 'x'.repeat(87)
        const probe = clone_shelf()
        const change = shelf_merge(probe, { users: { [fake]: { pos: { x: 4.5, y: 4.5, t: Date.now() } } } })
        await post([{ op: 'merge', key: ROOM, change }])
        await wait(600)
        check('unsigned write to pubkey-shaped id rejected', !users()[fake])
    }

    // 5. unsigned write to game:* → rejected
    {
        const gk = 'game:meadow:1,8|base'
        const probe = clone_shelf()
        const change = shelf_merge(probe, { users: { [gk]: { game: { decisions: { phase: 'spoofed' } } } } })
        await post([{ op: 'merge', key: ROOM, change }])
        await wait(600)
        const g = users()[gk]
        check('unsigned write to game record rejected',
            !(g && g.game && g.game.decisions && g.game.decisions.phase === 'spoofed'))
    }

    // 6. unsigned legacy short id → accepted
    {
        const probe = clone_shelf()
        const change = shelf_merge(probe, { users: { 'anon-idtest': { pos: { x: 5.5, y: 5.5, t: Date.now() } } } })
        await post([{ op: 'merge', key: ROOM, change }])
        await wait(600)
        check('unsigned legacy anon id still accepted', !!users()['anon-idtest'])
    }

    // cleanup: A's record (signed), anon record (unsigned)
    await signed_user_merge(A, null)
    {
        const probe = clone_shelf()
        const change = shelf_merge(probe, { users: { 'anon-idtest': null } })
        await post([{ op: 'merge', key: ROOM, change }])
        await wait(300)
    }

    reader.cancel().catch(() => {})
    const ok = results.every(Boolean)
    console.log(ok ? 'ALL PASS' : 'SOME FAILED')
    process.exit(ok ? 0 : 1)
}
main().catch(e => { console.error('ERROR:', e.message); process.exit(2) })
