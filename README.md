# meadow

A multiplayer top-down tile world where every drawable thing is a fragment
shader. Each tile, each avatar and the world frame share one contract:

```glsl
vec4 user_main(vec2 uv)
```

Tiles can be stateful mini-games you walk into (there is a Pong one). The page
has an editor for tile shaders, your avatar shader and the world itself.

**Play:** https://dglittle.github.io/meadow/

## How it is put together

| file | what it is |
| --- | --- |
| `index.html` | the whole client, one file (WebGL, no build step) |
| `game.js` | the game server, plain Node, no dependencies |
| `shelf-merge.js` | [shelf](https://github.com/dglittle/shelf), the small CRDT that syncs rooms (vendored) |
| `test_*.js`, `inspect.js` | scripts that test or inspect a running server |
| `gen/` | optional: a daemon that writes shaders with an AI when a player asks for one |

The client is static, so GitHub Pages serves it straight from this repo. The
server cannot run on GitHub: it holds the live world in memory, pushes changes
to players over server-sent events, and saves to `world.json`. The Pages copy
talks to a server at `https://test.bloop.monster:61234/comm`. To point the page
at another server, add `?comm=<url>`:

    https://dglittle.github.io/meadow/?comm=https://your-host:61234/comm

## Run it yourself

    git clone https://github.com/dglittle/meadow
    cd meadow
    node game.js            # http://localhost:8080

Environment variables:

- `PORT`: port to listen on (default 8080).
- `CERT_DIR`: a folder holding `privkey.pem` and `fullchain.pem`. If they are
  readable the server speaks https, which a page served over https needs.
  Otherwise it falls back to plain http.
- `WORLD_FILE`: where the world is saved (default `world.json` next to
  `game.js`). Delete it to start again from the seed world in the code.

Tests run against a live server: `node test_sync.js [base-url]`.

## License

MIT
