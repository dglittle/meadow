// gen/test_conjure.js — end-to-end test of the AI shader pipeline.
// Injects a conjure job (exactly like the game client does), then watches
// until the daemon finishes and verifies the shader landed in the room lib.
//
// Usage: node gen/test_conjure.js [base-url] ["prompt"]
//   (daemon must be running and pointed at the same server)

const shelf_merge = require('../shelf-merge.js')

const args = process.argv.slice(2)
const BASE = (args[0] && args[0].startsWith('http') ? args.shift()
              : 'http://localhost:8080').replace(/\/$/, '')
const PROMPT = args.shift() || 'swirling amethyst crystals with a soft inner glow'
const ROOM = 'meadow'
const wait = ms => new Promise(r => setTimeout(r, ms))

async function main() {
    console.log(`target: ${BASE}`)
    const res = await fetch(`${BASE}/comm/stream`, { headers: { accept: 'text/event-stream' } })
    const reader = res.body.getReader()
    const dec = new TextDecoder()
    const shelves = new Map()
    const shelf_for = k => { let s = shelves.get(k); if (!s) { s = [null, null]; shelves.set(k, s) } return s }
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
                } catch (e) {}
            }
        }
    } } catch (e) {} })()
    for (let t = 0; t < 50 && !sid; t++) await wait(100)
    const post = msgs => fetch(`${BASE}/comm`, {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sid, msgs }) })
    await post([{ op: 'subscribe', keys: ['ai', ROOM] }])
    await wait(500)

    const id = 'gen_test_' + Date.now().toString(36)
    const change = shelf_merge(shelf_for('ai'), { jobs: { [id]: {
        prompt: PROMPT, room: ROOM, lib_id: id, kind: 'base',
        requester: 'test-conjure', t: Date.now(), status: 'pending' } } })
    await post([{ op: 'merge', key: 'ai', change }])
    console.log(`job ${id} injected: "${PROMPT}"`)

    const t0 = Date.now()
    while (Date.now() - t0 < 300000) {
        await wait(2000)
        const jobs = (shelf_for('ai')[0] || {}).jobs || {}
        const j = jobs[id]
        const status = j && j.status
        process.stdout.write(`\r  status: ${status || '?'} (${Math.round((Date.now() - t0) / 1000)}s)   `)
        if (status === 'done' || status === 'failed' || status === 'denied') {
            console.log()
            if (status !== 'done') { console.log(`FAIL: ${status}: ${j.error || j.reason || ''}`); process.exit(1) }
            const lib = ((shelf_for(ROOM)[0] || {}).lib || {})[id]
            const ok = lib && lib.src && lib.src.includes('user_main')
            console.log(`tokens: ${j.tokens}, secs: ${j.secs}`)
            console.log(`lib entry landed: ${!!lib}, has user_main: ${!!ok}, src bytes: ${lib ? lib.src.length : 0}`)
            console.log(`src head: ${lib ? lib.src.slice(lib.src.indexOf('vec4 user_main') - 0, lib.src.indexOf('vec4 user_main') + 120).replace(/\n/g, ' ') : ''}`)
            const usage = (shelf_for('ai')[0] || {}).usage
            if (usage) console.log(`budget: ${usage.window_tokens}/${usage.cap} tokens in 24h window`)
            console.log(ok ? 'PASS' : 'FAIL')
            process.exit(ok ? 0 : 1)
        }
    }
    console.log('\nFAIL: timed out after 300s')
    process.exit(1)
}
main().catch(e => { console.error('ERROR:', e.message); process.exit(2) })
