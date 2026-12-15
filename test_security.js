// test_security.js: throw hostile input at a server and check it holds.
//
//   node game.js                      (default settings: signed writes only)
//   node test_security.js [base-url]  → http://localhost:8080
//
// Uses throwaway rooms named sec-*. Do not point it at a server you care
// about: it uses up this IP's hourly new-room allowance.
const BASE = (process.argv[2] || `http://localhost:${process.env.PORT || 8080}`).replace(/\/$/, '')
const COMM = BASE + '/comm'
const b64u = buf => Buffer.from(buf).toString('base64url')
let fails = 0
const ok = (cond, what) => { console.log((cond ? 'PASS: ' : 'FAIL: ') + what); if (!cond) fails++ }
const sleep = ms => new Promise(r => setTimeout(r, ms))

async function connect() {
    const ac = new AbortController()
    const res = await fetch(COMM + '/stream', { signal: ac.signal })
    if (res.status !== 200) { ac.abort(); return { status: res.status } }
    const events = []
    let buf = ''
    const c = { events, sid: null, status: 200, close: () => ac.abort() }
    ;(async () => {
        try {
            for await (const chunk of res.body) {
                buf += Buffer.from(chunk).toString('utf8')
                let i
                while ((i = buf.indexOf('\n\n')) >= 0) {
                    const line = buf.slice(0, i); buf = buf.slice(i + 2)
                    if (!line.startsWith('data: ')) continue
                    const m = JSON.parse(line.slice(6))
                    if (m.op === 'hello') c.sid = m.sid
                    events.push(m)
                }
            }
        } catch (e) {}
    })()
    for (let i = 0; i < 50 && !c.sid; i++) await sleep(20)
    return c
}
const post = (c, msgs) => fetch(COMM, { method: 'POST', headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ sid: c.sid, msgs }) })
async function identity() {
    const kp = await crypto.subtle.generateKey({ name: 'ECDSA', namedCurve: 'P-256' }, true, ['sign', 'verify'])
    return { priv: kp.privateKey, id: b64u(await crypto.subtle.exportKey('raw', kp.publicKey)) }
}
async function signed(who, key, change, over = {}) {
    const str = JSON.stringify({ aud: COMM, key, t: Date.now(), change, ...over })
    const sig = b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, who.priv, Buffer.from(str)))
    return { op: 'merge', key, signed: str, sig, pub: who.id }
}
const last_reject = (c, key) => [...c.events].reverse().find(e => e.op === 'reject' && e.key === key)
async function expect_reject(c, msg, re, what) {
    const n = c.events.length
    await post(c, [msg]); await sleep(120)
    const r = c.events.slice(n).find(e => e.op === 'reject')
    ok(r && re.test(r.why || ''), what + (r ? `  ("${r.why}")` : '  (no reject came back)'))
}
async function alive(what) {
    const c = await connect(); ok(!!c.sid, 'server still answering after: ' + what); c.close && c.close()
}

;(async () => {
    const A = await identity(), B = await identity()
    const c = await connect()
    const ROOM = 'sec-' + Date.now().toString(36)
    await post(c, [{ op: 'subscribe', keys: [ROOM, 'meadow'] }]); await sleep(100)

    // --- unsigned writes are refused by default
    await expect_reject(c, { op: 'merge', key: ROOM, change: { tiles: {} } }, /signed writes only/, 'unsigned write refused')

    // --- create a room, signed
    await post(c, [await signed(A, ROOM, [{ N: 10, tiles: {}, lib: {}, owner: A.id }, null])]); await sleep(120)
    const c2 = await connect(); await post(c2, [{ op: 'subscribe', keys: [ROOM] }]); await sleep(120)
    const snap = c2.events.find(e => e.op === 'snapshot' && e.key === ROOM)
    ok(snap && snap.shelf[0] && snap.shelf[0].owner === A.id, 'signed write creates and claims a room')

    // --- signature binding
    await expect_reject(c, await signed(A, ROOM, [{ x: 1 }, null], { aud: 'https://evil.example/comm' }), /another server/, 'write signed for another server refused')
    { const m = await signed(A, 'meadow', [{ x: 1 }, null]); m.key = ROOM
      await expect_reject(c, m, /another room/, 'write signed for another room refused') }
    await expect_reject(c, await signed(A, ROOM, [{ x: 1 }, null], { t: Date.now() - 3600e3 }), /too old/, 'hour-old signature refused')
    { const str = JSON.stringify([{ x: 1 }, null])
      const sig = b64u(await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, A.priv, Buffer.from(str)))
      await expect_reject(c, { op: 'merge', key: ROOM, change_json: str, sig, pub: A.id }, /old signature format/, 'old replayable signature format refused') }

    // --- malformed shelves (each of these used to crash or corrupt)
    await expect_reject(c, await signed(A, ROOM, [{ tiles: { a: 1 } }, 5]), /version does not match/, 'object with a bare-number version refused')
    await expect_reject(c, await signed(A, ROOM, [{ x: 1 }, [1, { x: 1e300 }]]), /bad version/, 'absurd version refused')
    await expect_reject(c, await signed(A, ROOM, [{ x: 1 }, [1, { x: 9007199254740000 }]]), /too far ahead/, 'key-freezing version refused')
    await expect_reject(c, await signed(A, ROOM, JSON.parse('[{"__proto__":{"polluted":1}},null]')), /bad key/, '__proto__ key refused')
    await expect_reject(c, await signed(A, ROOM, [{ N: 1e9 }, null]), /N must be/, 'N = a billion refused')
    await expect_reject(c, await signed(A, ROOM, 'hello'), /bad change shape/, 'non-shelf change refused')
    { let deep = 1; for (let i = 0; i < 40; i++) deep = { d: deep }
      await expect_reject(c, await signed(A, ROOM, [{ deep }, null]), /too deep/, 'very deep nesting refused') }
    ok(({}).polluted === undefined, 'no prototype pollution here either')

    // --- a game tile fed garbage must not crash the 40 Hz brain loop
    await post(c, [await signed(A, ROOM, [{ lib: { pong: { src: 'x', brain: 'pong', box: 5, brain_hz: -1, min_players: 'x' } },
        tiles: { '1,1': { base: { src_id: 'pong', box: 'zzz' } }, 'junk': 7, '2,2': null } }, null])])
    await post(c, [await signed(A, ROOM, [{ users: { [A.id]: { pos: { x: 1.5, y: 1.5, t: Date.now() },
        controller: { clicks: 'nope', dir_presses: { length: 1e9 }, mouse: 7, ax: 'a' } } } }, null])])
    await sleep(400)
    await alive('garbage game tile + garbage controller')

    // --- other people's records and rooms
    await expect_reject(c, await signed(B, ROOM, [{ users: { [A.id]: { pos: { x: 0, y: 0, t: Date.now() } } } }, null]), /users scope/, "cannot write someone else's user record")
    await expect_reject(c, await signed(B, ROOM, [{ owner: B.id }, null]), /not the owner/, 'cannot take an owned room')

    // --- deleting or replacing by version alone (found by review, Dec 2026)
    { // what the server holds now
      const c3 = await connect(); await post(c3, [{ op: 'subscribe', keys: [ROOM] }]); await sleep(150)
      const shelf = c3.events.find(e => e.op === 'snapshot' && e.key === ROOM).shelf
      const root = shelf[1][0], vers = shelf[1][1], num = v => Array.isArray(v) ? v[0] : v
      const owner_now = async () => { const cx = await connect(); await post(cx, [{ op: 'subscribe', keys: [ROOM] }]); await sleep(150)
          const v = cx.events.find(e => e.op === 'snapshot' && e.key === ROOM).shelf[0]; cx.close(); return v }
      // 1. no value at all, only a newer version for `owner`: the merge reads that as "delete owner"
      await post(c, [await signed(B, ROOM, [{}, [root, { owner: num(vers.owner) + 1 }]])]); await sleep(150)
      ok((await owner_now()).owner === A.id, 'version-only delete of owner by a stranger refused')
      await post(c, [await signed(B, ROOM, [{ owner: B.id }, null])]); await sleep(150)
      ok((await owner_now()).owner === A.id, 'room cannot be taken over that way')
      // 2. replace the whole `users` object with one holding only yourself (wipes everyone else)
      await post(c, [await signed(A, ROOM, [{ users: { [A.id]: { pos: { x: 2.5, y: 2.5, t: Date.now() } } } }, null])]); await sleep(150)
      const uv = (await (async () => { const cx = await connect(); await post(cx, [{ op: 'subscribe', keys: [ROOM] }]); await sleep(150)
          const sh = cx.events.find(e => e.op === 'snapshot' && e.key === ROOM).shelf; cx.close(); return sh })())[1][1].users
      await post(c, [await signed(B, ROOM, [{ users: { [B.id]: { pos: { x: 1, y: 1, t: Date.now() } } } },
          [root, { users: [num(uv) + 1, { [B.id]: 1 }] }]])]); await sleep(150)
      ok(!!((await owner_now()).users || {})[A.id], "replacing the users object (wiping others' records) refused")
      // 3. same trick on tiles in an owner-only room
      await post(c, [await signed(A, ROOM, [{ access: 'owner', tiles: { '0,0': { base: { color: '#00ff00' } } } }, null])]); await sleep(150)
      await post(c, [await signed(B, ROOM, [{}, [root, { tiles: num(vers.tiles) + 5 }]])]); await sleep(150)
      const v3 = await owner_now()
      ok(v3.tiles && v3.tiles['0,0'], 'version-only delete of tiles by a stranger refused')
      c3.close() }

    // --- sizes
    { const r = await post(c, [{ op: 'merge', key: ROOM, change: { blob: 'x'.repeat(400 * 1024) } }])
        .then(r => r.status, e => 'closed')
      ok(r === 413 || r === 'closed', 'oversized POST refused (' + r + ')') }
    await expect_reject(c, await signed(B, ROOM, [{ users: { [B.id]: { pos: { x: 1, y: 1, t: Date.now() }, junk: 'x'.repeat(40 * 1024) } } }, null]), /too big/, 'oversized user record refused')
    { // room fills up at MAX_ROOM_KB (default 1 MB): 6 x 200 KB must hit the ceiling
      let full = false
      for (let i = 0; i < 6 && !full; i++) {
          const n = c.events.length
          await post(c, [await signed(A, ROOM, [{ lib: { ['big' + i]: { src: 'y'.repeat(200 * 1024) } } }, null])]); await sleep(150)
          full = c.events.slice(n).some(e => e.op === 'reject' && /room is full/.test(e.why))
      }
      ok(full, 'room size ceiling holds') }

    // --- bad keys, phantom rooms
    await post(c, [{ op: 'subscribe', keys: ['../etc/passwd', { a: 1 }, 'x'.repeat(500), null] }]); await sleep(80)
    ok(!c.events.some(e => e.op === 'snapshot' && !/^[A-Za-z0-9_-]{1,100}$/.test(e.key)), 'bad room keys ignored')
    { const many = Array.from({ length: 500 }, (_, i) => 'sec-phantom-' + i)
      const n = c.events.length
      await post(c, [{ op: 'subscribe', keys: many }]); await sleep(200)
      const got = c.events.slice(n).filter(e => e.op === 'snapshot').length
      ok(got <= 64, 'subscriptions per session capped (' + got + ' of 500)') }

    // --- new rooms per IP per hour (default 10; one used above)
    { let made = 0, refused = false
      for (let i = 0; i < 14 && !refused; i++) {
          const n = c.events.length, key = ROOM + '-n' + i
          await post(c, [await signed(A, key, [{ N: 10, tiles: {} }, null])]); await sleep(60)
          if (c.events.slice(n).some(e => e.op === 'reject' && /too many new rooms/.test(e.why))) refused = true; else made++
      }
      ok(refused && made <= 10, 'new-room allowance holds (made ' + made + ' more, then refused)') }

    // --- too many connections from one IP (default 20)
    { const conns = []; let refused = 0
      for (let i = 0; i < 30; i++) { const x = await connect(); if (x.sid) conns.push(x); else refused++ }
      ok(refused > 0 && conns.length <= 20, 'connections per IP capped (' + conns.length + ' open, ' + refused + ' refused)')
      conns.forEach(x => x.close()) ; await sleep(200) }

    // --- flood: 3000 messages as fast as possible must start getting 429s
    { let limited = 0
      const batch = Array.from({ length: 150 }, () => ({ op: 'unsubscribe', keys: ['nope'] }))
      const rs = await Promise.all(Array.from({ length: 20 }, () => post(c, batch).then(r => r.status, () => 0)))
      limited = rs.filter(s => s === 429).length
      ok(limited > 0, 'rate limit kicks in (' + limited + ' of 20 batches got 429)') }

    await sleep(1200)
    await alive('everything above')
    c.close(); c2.close()
    console.log(fails ? `\n${fails} FAILED` : '\nALL PASS')
    process.exit(fails ? 1 : 0)
})()
