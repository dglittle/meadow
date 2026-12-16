# meadow

A multiplayer top-down tile world where every drawable thing is a fragment
shader. Each tile, each avatar and the world frame share one contract:

```glsl
vec4 user_main(vec2 uv)
```

Tiles can be stateful mini-games you walk into (there is a Pong one). The page
has an editor for tile shaders, your avatar shader and the world itself.

It works like a small web. Every room is a URL, the page is a browser for
rooms, and anyone can host a server. The address bar at the top shows the room
you are in; type another room's address to go there. Each room links to the
rooms on its four sides, on any server, and you see those as live previews and
walk across. [PROTOCOL.md](PROTOCOL.md) is the contract for writing your own
server or viewer.

**Play:** https://dglittle.github.io/meadow/

## How it is put together

| file | what it is |
| --- | --- |
| `index.html` | the whole client, one file (WebGL, no build step) |
| `game.js` | the game server, plain Node, no dependencies |
| `rooms/` | the nine showcase rooms a fresh server starts with, one file each |
| `PROTOCOL.md` | the room JSON, the sync and the wire format |
| `SECURITY.md` | running a server safely: limits, the audit, what is open |
| `shelf-merge.js` | [shelf](https://github.com/dglittle/shelf), the small CRDT that syncs rooms (vendored) |
| `test_*.js`, `inspect.js` | scripts that test or inspect a running server |
| `gen/` | optional: a daemon that writes shaders with an AI when a player asks for one |

The client is static, so GitHub Pages serves it straight from this repo. The
server cannot run on GitHub: it holds the live world in memory, pushes changes
to players over server-sent events, and saves to `world.json`. The Pages copy
starts at the server `https://test.bloop.monster:61234/comm`. To start
somewhere else, type the address in the bar, or link straight to a room:

    https://dglittle.github.io/meadow/?at=https://your-host:61234/comm%23meadow

Three things to try: **🙂 avatar** (how you look is a shader you can edit),
**＋ room** (make a room that is yours, then **✎ edit** to build in it: pick
tiles, or write a tile shader with the `</>` buttons), and the **sandbox**, a
room where anyone can change anything and which is wiped every hour. Rooms you
make are kept as long as someone visits them now and then (30 days); one
nobody ever built in is removed after a day.

Shader editors also take code pasted from [Shadertoy](https://www.shadertoy.com)
as it is, provided it is a single `mainImage` that reads no textures or
buffers (no `iChannel`).

Who you are is a key your browser makes on first visit; it is what owns your
rooms. It is kept per site, so use 🔑 in the address bar to copy it to another
browser or another copy of the page, or to save a backup.

To join your world to someone else's, open ✎ edit, click a room edge, choose
"room address…" and paste the address of the room that should be on that side.

## Run it yourself

    git clone https://github.com/dglittle/meadow
    cd meadow
    node game.js            # http://localhost:8080

Environment variables:

- `PORT`: port to listen on (default 8080).
- `CERT_DIR`: a folder holding `privkey.pem` and `fullchain.pem`. If they are
  readable the server speaks https, which a page served over https needs.
  Otherwise it falls back to plain http.
- `PUBLIC_URLS`: the comm URL(s) people reach you at, e.g.
  `https://example.com:61234/comm`. Set this on any public server.
- `HOME_ROOM`: the room a visitor lands in when an address names your server
  but no room (default `atrium`, the middle of the showcase rooms).
- `USAGE_FILE`: where the daily usage counts are kept (default: beside the
  world file; empty = keep none). `GET /comm/usage` shows them as a table.
- `SANDBOX_ROOM`, `SANDBOX_RESET_MINS`, `ROOM_EXPIRE_DAYS`,
  `EMPTY_ROOM_EXPIRE_HOURS`: the sandbox and how long visitors' rooms are kept
  (see SECURITY.md).
- `WORLD_FILE`: where the world is saved (default `world.json` next to
  `game.js`). Delete it to start again from the seed world in the code.

Before running one in public, read [SECURITY.md](SECURITY.md): what protects
you, every limit and its default, and what is still open.

Tests run against a live server. `node test_security.js [base-url]` attacks a
default server. The older `test_sync.js`, `test_identity.js` and
`test_access.js` also send unsigned writes, so start the server with
`ALLOW_UNSIGNED=1` for those.

## License

MIT
