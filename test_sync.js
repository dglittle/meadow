// test_sync.js — end-to-end sync check against a running game server.
//
// Opens TWO SSE clients on <base>/comm/stream (like two browser windows),
// subscribes both to the 'meadow' room, merges a probe user-position from
// client A, and verifies client B receives the change broadcast. Cleans up
// the probe user. fetch-based, so http and https both work.
//
// Usage: node test_sync.js [base-url]
//   node test_sync.js                                  → http://localhost:8080
//   node test_sync.js https://test.bloop.monster:61234 → the hosted server
// Exit:  0 = PASS, 1 = FAIL, 2 = error (server down etc.)

const BASE = (process.argv[2] || `http://localhost:${process.env.PORT || 8080}`)
    .replace(/\/$/, '')
const ROOM = 'meadow'
const PROBE = 'test-sync-probe'

async function sse_client(name) {
    const res = await fetch(`${BASE}/comm/stream`, {
        headers: { accept: 'text/event-stream' },
    })
    if (!res.ok) throw new Error(`${name}: stream HTTP ${res.status}`)
    const client = { name, sid: null, events: [] }
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = ''
    ;(async () => {
        try {
            while (true) {
                const { done, value } = await reader.read()
                if (done) break
                buf += decoder.decode(value, { stream: true })
                let i
                while ((i = buf.indexOf('\n\n')) >= 0) {
                    const frame = buf.slice(0, i); buf = buf.slice(i + 2)
                    for (const line of frame.split('\n')) {
                        if (!line.startsWith('data: ')) continue
                        try { client.events.push(JSON.parse(line.slice(6))) } catch (e) {}
                    }
                }
            }
        } catch (e) { /* stream closed at exit — fine */ }
    })()
    client.close = () => reader.cancel().catch(() => {})
    // wait for the hello event (carries our session id)
    for (let t = 0; t < 60; t++) {
        const hello = client.events.find(e => e.op === 'hello')
        if (hello) { client.sid = hello.sid; return client }
        await wait(100)
    }
    throw new Error(`${name}: no hello within 6s`)
}

async function post(sid, msgs) {
    const res = await fetch(`${BASE}/comm`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sid, msgs }),
    })
    return res.text()
}

const wait = ms => new Promise(r => setTimeout(r, ms))

async function main() {
    console.log(`target: ${BASE}`)
    const a = await sse_client('A')
    const b = await sse_client('B')
    console.log(`connected: A=${a.sid} B=${b.sid}`)

    await post(a.sid, [{ op: 'subscribe', keys: [ROOM] }])
    await post(b.sid, [{ op: 'subscribe', keys: [ROOM] }])
    await wait(700)

    const a_snap = a.events.find(e => e.op === 'snapshot' && e.key === ROOM)
    const b_snap = b.events.find(e => e.op === 'snapshot' && e.key === ROOM)
    const tiles = a_snap && a_snap.shelf[0] && a_snap.shelf[0].tiles
    console.log(`snapshot A: ${!!a_snap} (${tiles ? Object.keys(tiles).length : 0} tiles), snapshot B: ${!!b_snap}`)
    if (!a_snap || !b_snap) { console.log('FAIL: missing snapshot'); process.exit(1) }

    // A publishes a probe user; B should see the change broadcast.
    await post(a.sid, [{ op: 'merge', key: ROOM,
        change: { users: { [PROBE]: { pos: { x: 2.5, y: 2.5, t: Date.now() } } } } }])
    await wait(1000)

    const saw = b.events.find(e => e.op === 'change' && e.key === ROOM
        && JSON.stringify(e.change).includes(PROBE))
    console.log(saw ? 'PASS: B received A\'s change via broadcast'
                    : 'FAIL: B never saw the change')

    // Clean up the probe user (merge null deletes the key).
    await post(a.sid, [{ op: 'merge', key: ROOM, change: { users: { [PROBE]: null } } }])
    await wait(200)

    a.close(); b.close()
    process.exit(saw ? 0 : 1)
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(2) })
