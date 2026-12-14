// test_persist.js — verify world edits survive a server restart.
//
// Usage:
//   node test_persist.js [base-url] set
//       Merges persist_probe=<timestamp> into the meadow room, then waits
//       12s in-process so the server's 10s periodic save fires. Prints the
//       timestamp — pass it to `get` after restarting the server.
//   node test_persist.js [base-url] get <timestamp>
//       PASS if meadow.persist_probe === timestamp (i.e. the edit came
//       back from disk). Cleans the probe field up afterwards.

const args = process.argv.slice(2)
const BASE = (args[0] && args[0].startsWith('http') ? args.shift()
              : `http://localhost:${process.env.PORT || 8080}`).replace(/\/$/, '')
const MODE = args.shift()
const EXPECT = args.shift()

const wait = ms => new Promise(r => setTimeout(r, ms))

async function connect() {
    const res = await fetch(`${BASE}/comm/stream`, { headers: { accept: 'text/event-stream' } })
    if (!res.ok) throw new Error(`stream HTTP ${res.status}`)
    const client = { sid: null, snapshots: new Map() }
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
                        let msg
                        try { msg = JSON.parse(line.slice(6)) } catch (e) { continue }
                        if (msg.op === 'hello') client.sid = msg.sid
                        if (msg.op === 'snapshot') client.snapshots.set(msg.key, msg.shelf[0])
                    }
                }
            }
        } catch (e) { /* closed at exit */ }
    })()
    for (let t = 0; t < 60 && !client.sid; t++) await wait(100)
    if (!client.sid) throw new Error('no hello')
    client.post = msgs => fetch(`${BASE}/comm`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sid: client.sid, msgs }),
    })
    client.close = () => reader.cancel().catch(() => {})
    return client
}

async function main() {
    console.log(`target: ${BASE}`)
    const c = await connect()
    await c.post([{ op: 'subscribe', keys: ['meadow'] }])
    await wait(700)

    if (MODE === 'set') {
        const ts = 'probe-' + Date.now()
        await c.post([{ op: 'merge', key: 'meadow', change: { persist_probe: ts } }])
        console.log(`probe set: ${ts}`)
        console.log('waiting 12s for the periodic save to fire...')
        await wait(12000)
        console.log(`now restart the server, then run:  node test_persist.js ${BASE} get ${ts}`)
        c.close(); process.exit(0)
    }

    if (MODE === 'get') {
        if (!EXPECT) { console.error('usage: get <timestamp>'); process.exit(2) }
        const v = c.snapshots.get('meadow')
        const got = v && v.persist_probe
        const pass = got === EXPECT
        console.log(pass ? `PASS: persist_probe survived the restart (${got})`
                         : `FAIL: expected ${EXPECT}, got ${got}`)
        // Clean up the probe field either way.
        await c.post([{ op: 'merge', key: 'meadow', change: { persist_probe: null } }])
        await wait(300)
        c.close(); process.exit(pass ? 0 : 1)
    }

    console.error('usage: node test_persist.js [base-url] set | get <timestamp>')
    process.exit(2)
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(2) })
