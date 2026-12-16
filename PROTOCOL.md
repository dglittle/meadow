# The meadow protocol

Meadow is meant to work like the web. A **room** is a page, a **server** hosts
rooms, and a **viewer** (such as `index.html` here) is a browser that can visit
any room on any server. Anyone can run a server; anyone can write a viewer.

This file is the contract between them. The reference server is `game.js`.

## 1. Room addresses

A room's address is the server's comm URL, a `#`, and the room's key:

    https://test.bloop.monster:61234/comm#meadow

A link from one room to another is either a full address or, for a room on
the same server, just the key (`forest`). An address with no key means "this
server's home room".

## 2. A room is one JSON object

    {
      "N": 10,                       // the room is N x N tiles
      "tiles": { "3,4": TILE, ... }, // keyed "x,y", 0,0 is top-left
      "lib":   { "grass": { "src": "<GLSL>", "kind": "base" }, ... },
      "north": LINK, "east": LINK, "south": LINK, "west": LINK,   // or null
      "spawn": [5, 6],               // optional: where a visitor arriving by address stands
      "sandbox": true, "resets_at": <ms>,   // optional: set by a server on its sandbox room
      "owner": "<pubkey>", "access": "open",                      // see section 5
      "users": { "<pubkey>": { "pos": { "x": 5.5, "y": 6.5, "t": <ms> }, ... } }
    }

- **TILE** is `{ "base": OBJ, "overlay": OBJ }` (overlay optional).
- **OBJ** is one drawable thing. It names a shader by `src_id` (a key of
  `lib`), or carries `src` (GLSL inline), or a flat `color`. Other fields the
  reference viewer knows: `box` `[w, h]`, `walkable`, `obstacle_radius`, and
  `door: { "room": LINK, "x": 3, "y": 4 }`.
- **A shader** defines `vec4 user_main(vec2 uv)`, with `uv` running 0..1 over
  the thing being drawn. Tiles, avatars and the world frame all use this one
  contract. The source is GLSL ES 1.00 (WebGL 1), which every viewer can run.
  A source whose first line is `#version 300 es` is GLSL ES 3.00 instead and
  needs a viewer with WebGL 2; write ES 1.00 unless you need the newer
  language. (The reference viewer wraps code pasted in Shadertoy's `mainImage`
  form into this contract before storing it, so what is stored is always a
  plain `user_main` shader.)
- **LINK** is a room address as in section 1.
- **users** holds who is standing in the room. A viewer writes only its own
  record, and refreshes `pos.t` while present; stale records are dropped.

### The one rule that makes this a web

**Ignore what you don't understand, and leave it alone.** A viewer or server
must skip unknown fields and must not delete them. So anyone may add fields
(`"music"`, `"weather"`, a new kind of OBJ) and the room still works
everywhere: viewers that know the field use it, the rest show the room
without it. The same room can look different through different viewers.

### Edges are one-way links

`east` says what this room shows to its east. The room over there need not
link back, and two rooms may disagree about a shared corner. A viewer shows
the four rooms a room links to as live previews, and for each diagonal it
asks both neighbours (the north room's `east`, the east room's `north`) and
may show either or both. The reference viewer splits the corner along a
diagonal seam.

## 3. Sync: shelf

Room state is a [shelf](https://github.com/dglittle/shelf): the JSON value
plus a version tree of the same shape, written `[value, version]`. Merging two
shelves is deterministic: per key, the higher version wins. A **change** is a
partial shelf holding just the keys that changed. `shelf-merge.js` is the
whole algorithm (about 70 lines); `shelf_merge(shelf, change)` applies a change
and returns what actually changed, or null.

Setting a key to `null` deletes it.

## 4. Talking to a server

A server has one comm URL (say `https://host/comm`) carrying every room it
hosts. It must send `access-control-allow-origin: *` and answer `OPTIONS`,
because viewers are pages served from somewhere else. A viewer served over
https can only reach https servers (browsers block the mix), except
`http://localhost`.

**`GET <comm>/stream`** is a server-sent event stream. Each event is JSON:

    { "op": "hello", "sid": "s_abc", "home": "meadow" }    // first; see below
    { "op": "snapshot", "key": "meadow", "shelf": [value, version] }
    { "op": "change",   "key": "meadow", "change": [value, version] }
    { "op": "reject",   "key": "meadow", "why": "...", "shelf": [value, version] }

A snapshot of `[null, null]` means there is no such room. On `reject`, replace
your local copy of that room with the shelf given. `{ "op": "gone", "key": ... }`
means the server removed the room: drop your copy.

`hello` may carry what the server offers, all optional: `home` (the room for
an address with no room name), `sandbox` (a room anyone may change, which the
server wipes on a timer), `room_days` and `empty_room_hours` (how long rooms
made by visitors are kept: see SECURITY.md), `conjure` (it runs the AI shader
daemon).

A change may bundle several edits: servers merge what happened in a room
since they last sent, and send that as one change.

**`POST <comm>`** with body `{ "sid": "s_abc", "msgs": [MSG, ...] }`:

    { "op": "subscribe",   "keys": ["meadow", "forest"] }
    { "op": "unsubscribe", "keys": ["forest"] }
    { "op": "merge", "key": "meadow", "signed": "<string>", "sig": "<base64url>", "pub": "<base64url>" }
    { "op": "merge", "key": "meadow", "change": [value, version] }   // unsigned; most servers refuse

After `subscribe` the server sends a snapshot of each room, then changes as
they happen. A merge is applied, then broadcast to everyone subscribed.

## 5. Identity and who may write

A visitor is an ECDSA P-256 key pair made by the viewer and kept by it. The
public key (raw, base64url) is the visitor's id on every server: there are no
accounts.

A signed merge carries a string, `signed`, and a signature over exactly those
bytes (ECDSA, SHA-256, base64url). The string is JSON:

    { "aud": "https://host/comm", "key": "meadow", "t": 1797251702238, "change": [value, version] }

`aud` is the comm URL the writer is talking to, `key` the room, `t` the time
in milliseconds. A server must refuse a write whose `aud` is not its own URL,
whose `key` is not the room being written, or whose `t` is more than a few
minutes off. So a signature works on one server, in one room, for a short
while, and a server cannot replay your writes somewhere else.

What a server accepts is its own business. The reference server's rules:
anyone may write their own `users[<their pubkey>]` record; writing to a name
that is free makes a room (the reference viewer makes it with `owner` = you
and `access: "owner"`); a room with no owner can be claimed by setting `owner`
to your key; `access` is `open`
(anyone edits), `owner` (only the owner) or `capture` (tiles and edges can be
taken and are then locked for `capture_secs`).

## 6. Limits and known gaps

A server may refuse any write (too big, too fast, too many rooms) and says
why in the `reject`. A full `reject` carries the room's shelf; a server may
leave it out when rejects come quickly. Room keys are 1 to 100 characters of
`A-Z a-z 0-9 _ -`. SECURITY.md lists the reference server's limits and what is
still open.

- A room's shaders run on the visitor's GPU. A heavy shader can make a viewer
  slow; a viewer may refuse or time out shaders it does not like.
- There is no directory of servers. You find rooms the way you find web pages:
  someone links to them.
