// inspect.js — dump the live users/rooms of a running game server.
//
// Usage: node inspect.js [base-url] [watch-seconds]
//   node inspect.js                                  → http://localhost:8080
//   node inspect.js https://test.bloop.monster:61234 → the hosted server
//
// Subscribes to all seeded rooms, watches for a few seconds, then prints
// every user record: which room, position, how stale, avatar/controller
// presence. Also reports GC deletions witnessed while watching.

const shelf_merge = require('./shelf-merge.js')

const BASE = (process.argv[2] || `http://localhost:${process.env.PORT || 8080}`)
    .replace(/\/$/, '')
const WATCH = +(process.argv[3] || 4)
const ROOMS = ['meadow', 'lab', 'forest', 'shore', 'sea', 'north_sea',
               'north_beach', 'alt_meadow', 'alt_lab', 'alt_observatory',
               'observatory', 'cave']

const wait = ms => new Promise(r => setTimeout(r, ms))

async function main() {
    console.log(`target: ${BASE} (watching ${WATCH}s)`)
    const res = await fetch(`${BASE}/comm/stream`, { headers: { accept: 'text/event-stream' } })
    if (!res.ok) throw new Error(`stream HTTP ${res.status}`)
    const reader = res.body.getReader()
    const decoder = new TextDecoder()
    let buf = '', sid = null
    const shelves = new Map()   // room -> [val, ver] shelf, merged with the real lib
    const deletions = []
    const shelf_for = room => {
        let s = shelves.get(room)
        if (!s) { s = [null, null]; shelves.set(room, s) }
        return s
    }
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
                        if (msg.op === 'hello') sid = msg.sid
                        if (msg.op === 'snapshot') shelf_merge(shelf_for(msg.key), msg.shelf)
                        if (msg.op === 'change') {
                            const ch = msg.change && msg.change[0]
                            if (ch && ch.users)
                                for (const [k, u] of Object.entries(ch.users))
                                    if (u === null) deletions.push(`${msg.key}/${k}`)
                            shelf_merge(shelf_for(msg.key), msg.change)
                        }
                    }
                }
            }
        } catch (e) { /* closed at exit */ }
    })()
    for (let t = 0; t < 50 && !sid; t++) await wait(100)
    if (!sid) throw new Error('no hello')
    await fetch(`${BASE}/comm`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sid, msgs: [{ op: 'subscribe', keys: ROOMS }] }),
    })
    await wait(WATCH * 1000)

    const now = Date.now()
    let humans = 0
    for (const room of ROOMS) {
        const v = shelves.get(room) && shelves.get(room)[0]
        if (!v) { console.log(`${room}: NO SNAPSHOT`); continue }
        const users = Object.entries(v.users || {})
        const games = users.filter(([k]) => k.startsWith('game:')).length
        const real  = users.filter(([k]) => !k.startsWith('game:'))
        if (!real.length) continue
        for (const [k, u] of real) {
            humans++
            const age = u.pos && u.pos.t ? ((now - u.pos.t) / 1000).toFixed(1) + 's' : 'no-t'
            const pos = u.pos ? `(${(+u.pos.x).toFixed(1)},${(+u.pos.y).toFixed(1)})` : '(?)'
            console.log(`${room}: ${k} pos=${pos} age=${age}` +
                ` render=${u.render && u.render.frag ? 'yes' : 'NO'}` +
                ` moving=${u.motion ? u.motion.moving : '?'}` +
                (games ? ` [room has ${games} game records]` : ''))
        }
    }
    if (!humans) console.log('NO human users found in any room')
    if (deletions.length) console.log('GC deletions witnessed:', deletions.join(', '))
    reader.cancel().catch(() => {})
    process.exit(0)
}

main().catch(e => { console.error('ERROR:', e.message); process.exit(2) })
