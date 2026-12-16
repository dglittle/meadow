// The showcase: nine rooms in a 3x3 block around `atrium`, each linked to
// the ones beside it, so that zooming out from the middle shows all nine.
//
// Each room is a file here exporting (h) => ({ lib, fill, spawn }):
//   lib    the room's shaders, { id: { src, kind: 'base'|'overlay', ... } }
//   fill   (x, y) => tile, for x, y in 0..9 (y = 0 is north)
//   spawn  [x, y], where someone arriving by address stands
// `h` is the toolbox from game.js: see the call there.
const GRID = [
    ['aurora', 'nebula',  'neon'],
    ['reef',   'atrium',  'dunes'],
    ['garden', 'tessera', 'forge'],
]

module.exports = function seed_showcase(h) {
    const at = (r, c) => (GRID[r] && GRID[r][c]) || null
    const made = []
    for (let r = 0; r < 3; r++) for (let c = 0; c < 3; c++) {
        const key = GRID[r][c]
        let def
        try { def = require('./' + key + '.js')(h) }
        catch (e) { console.log(`showcase: room "${key}" skipped: ${e.message}`); continue }
        const edges = { north: at(r - 1, c), south: at(r + 1, c), west: at(r, c - 1), east: at(r, c + 1) }
        // owner 'seed' + access 'owner': nobody can change these (the sandbox is for that)
        h.seed_room(key, def.fill, edges, def.lib, { access: 'owner', spawn: def.spawn || [5, 5] })
        made.push(key)
    }
    return made
}
module.exports.GRID = GRID
