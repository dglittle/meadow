// test_backpressure.js: a listener that stops reading must not cost the
// server memory, and must end up with the same room as everyone else.
//
//   MAX_MSGS_PER_SEC_PER_IP=100000 node game.js
//   node test_backpressure.js [base-url]      → http://localhost:8080
//
// 12 walkers post positions 30 times a second for 12 seconds. One listener
// reads normally. One stops reading after a second (its connection backs up),
// then starts again at the end. Plain http only (it uses a raw socket).
const http = require('http')
const shelf_merge = require('./shelf-merge.js')
const BASE = (process.argv[2] || `http://localhost:${process.env.PORT || 8080}`).replace(/\/$/, '')
const COMM = BASE + '/comm', ROOM = 'meadow', WALKERS = 12, SECS = 12
const b64u = b => Buffer.from(b).toString('base64url'), sleep = ms => new Promise(r => setTimeout(r, ms))
let fails = 0
const ok = (c, what) => { console.log((c ? 'PASS: ' : 'FAIL: ') + what); if (!c) fails++ }
const post = (sid, msgs) => fetch(COMM, { method: 'POST', body: JSON.stringify({ sid, msgs }) }).then(r => r.arrayBuffer(), () => {})
const stats = () => fetch(COMM + '/stats').then(r => r.json())

function listener() {
    const c = { sid: null, shelf: [null, null], events: 0, bytes: 0, biggest: 0, res: null }
    c.ready = new Promise(resolve => {
        http.get(COMM + '/stream', res => {
            c.res = res
            let buf = ''
            res.on('data', ch => {
                c.bytes += ch.length; buf += ch.toString()
                let i
                while ((i = buf.indexOf('\n\n')) >= 0) {
                    const l = buf.slice(0, i); buf = buf.slice(i + 2)
                    if (!l.startsWith('data: ')) continue
                    const m = JSON.parse(l.slice(6)); c.events++
                    if (m.op === 'hello') { c.sid = m.sid; resolve() }
                    if (m.key !== ROOM) continue
                    if (m.op === 'snapshot') shelf_merge(c.shelf, m.shelf)
                    if (m.op === 'change') { shelf_merge(c.shelf, m.change); c.biggest = Math.max(c.biggest, l.length) }
                }
            })
        })
    })
    return c
}
async function walker(i, until, finals) {
    const c = listener(); await c.ready
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    const pub = b64u(await crypto.subtle.exportKey('raw', kp.publicKey))
    const mine = [null, null]
    let x = 1 + (i % 8)
    while (Date.now() < until) {
        x = +(x + 0.1).toFixed(2); if (x > 9) x = 1
        const change = shelf_merge(mine, { users: { [pub]: { pos: { x, y: 1 + (i % 8), t: Date.now() } } } })
        const str = JSON.stringify({ aud: COMM, key: ROOM, t: Date.now(), change })
        const sig = b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, kp.privateKey, Buffer.from(str)))
        post(c.sid, [{ op: 'merge', key: ROOM, signed: str, sig, pub }])
        await sleep(33)
    }
    await sleep(300)
    finals[pub] = x
    c.res.destroy()
}
;(async () => {
    const fast = listener(), slow = listener()
    await fast.ready; await slow.ready
    await post(fast.sid, [{ op: 'subscribe', keys: [ROOM] }]); await post(slow.sid, [{ op: 'subscribe', keys: [ROOM] }])
    const s0 = await stats()
    const finals = {}, until = Date.now() + SECS * 1000
    const ws = Array.from({ length: WALKERS }, (_, i) => walker(i, until, finals))
    await sleep(1000)
    slow.res.pause()                       // stop reading: the connection backs up
    const slow_events_at_pause = slow.events
    await sleep((SECS - 2) * 1000)
    const mid = await stats()
    await Promise.all(ws)
    const before_resume = await stats()
    ok(mid.blocked >= 1, `server noticed the stalled listener (blocked: ${mid.blocked})`)
    ok(before_resume.send.held > 0, `batches were held for it, not written (held: ${before_resume.send.held})`)
    ok(before_resume.rss_mb - s0.rss_mb < 60, `server memory stayed flat (${s0.rss_mb} MB -> ${before_resume.rss_mb} MB)`)
    slow.res.resume()                      // start reading again
    await sleep(1500)
    const pos = (c, pub) => { const u = c.shelf[0] && c.shelf[0].users && c.shelf[0].users[pub]; return u && u.pos && u.pos.x }
    const pubs = Object.keys(finals)
    ok(pubs.every(p => pos(fast, p) === finals[p]), 'the normal listener has every walker\'s final position')
    ok(pubs.every(p => pos(slow, p) === finals[p]), 'the stalled listener caught up to the same final positions')
    console.log(`   normal listener: ${fast.events} events, ${(fast.bytes / 1e6).toFixed(1)} MB;  stalled one: ${slow.events} events (${slow_events_at_pause} before the stall), ${(slow.bytes / 1e6).toFixed(1)} MB, biggest catch-up ${slow.biggest} bytes`)
    ok(slow.events < fast.events, 'the stalled listener was sent fewer, merged updates')
    const s1 = await stats()
    console.log('   server:', JSON.stringify(s1.send), `changes/batch: ${(s1.send.changes / Math.max(1, s1.send.batches)).toFixed(2)}`)
    console.log(fails ? `\n${fails} FAILED` : '\nALL PASS')
    process.exit(fails ? 1 : 0)
})()
