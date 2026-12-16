# Running a meadow server safely

A meadow server is a public write endpoint: strangers send it JSON and it
keeps what they send. This file says what protects you, what each limit is,
and what is still open. Audit and limits date from December 2026.

## Before you put one on the internet

1. **Set `PUBLIC_URLS`** to the comm URL people will use, e.g.
   `PUBLIC_URLS=https://example.com:61234/comm`. Signed writes name the server
   they are for, and this is how your server knows its own name. Without it
   the server compares against the request's Host header, which someone
   replaying a signature can fake.
2. **Serve https** (`CERT_DIR`). Viewers on https pages cannot reach http.
3. **Run it as an ordinary user**, not root, in its own folder. It needs to
   write one file, `world.json` (and `world.json.bak`).
4. **Leave `ALLOW_UNSIGNED` and `ALLOW_LEGACY_SIG` off.**
5. Leave `ADMIN_PUBKEYS` empty unless you mean it: those keys bypass every
   rule on your server.

The server has no dependencies beyond Node itself, runs no code it is sent
(shaders run in visitors' browsers, never on the server), reads two fixed
files to serve the page, and holds no passwords or personal data. What it
stores is the world and, per visitor, a public key and a position.

## Limits

Every one is an environment variable. Defaults suit a small machine.

| variable | default | what it bounds |
| --- | --- | --- |
| `MAX_BODY_KB` | 256 | size of one POST |
| `MAX_MSGS_PER_POST` | 200 | messages in one POST |
| `MAX_MSGS_PER_SEC_PER_IP` | 150 | sustained message rate per address (bursts to 4x); over it, 429 |
| `MAX_SESSIONS` | 500 | open event streams in total |
| `MAX_SESSIONS_PER_IP` | 20 | open event streams per address |
| `MAX_SUBS_PER_SESSION` | 64 | rooms one stream may watch |
| `MAX_ROOMS` | 200 | rooms on the server |
| `MAX_NEW_ROOMS_PER_IP_PER_HOUR` | 10 | new rooms per address per hour |
| `MAX_ROOM_KB` | 1024 | one room, as JSON (a seed room is about 90 KB) |
| `MAX_WORLD_MB` | 64 | all rooms together, so also `world.json` and memory |
| `MAX_USERS_PER_ROOM` | 100 | visitor records in a room |
| `MAX_USER_RECORD_KB` | 32 | one visitor's record (position, avatar shader) |
| `MAX_ROOM_N` | 32 | a room's side, in tiles |
| `MAX_SIG_AGE_SECS` | 600 | how old a signed write may be |
| `ROOM_EXPIRE_DAYS` | 30 | a visitor-made room with no visitor for this long is removed (0 = never) |
| `EMPTY_ROOM_EXPIRE_HOURS` | 24 | a visitor-made room nobody ever built in is removed after this (0 = never) |
| `SANDBOX_ROOM` | `sandbox` | name of the open room that is wiped on a timer (empty = none) |
| `SANDBOX_RESET_MINS` | 60 | how often the sandbox is wiped, if anyone touched it |
| `MAX_SENDS_PER_SEC` | off | how often a room's changes go out to its listeners (see below) |

Switches: `ALLOW_UNSIGNED=1`, `ALLOW_LEGACY_SIG=1`, `TRUST_PROXY=1` (take the
visitor's address from `x-forwarded-for`; only behind a proxy you run),
`LOG_REQUESTS=1` (a line per request; for debugging).

**How sending is paced.** Changes to a room are merged and sent once per turn
of the server's event loop, so a busy server sends fewer, larger updates by
itself. Each listener is also paced by its own connection: while it is backed
up, what it is owed is kept as one merged delta and sent when it drains, so a
slow or stalled listener costs neither memory nor other people's speed. By
default there is no ceiling: updates go out as fast as the machine and the
network allow. That is the lowest delay, and it also means a crowd will use a
whole CPU core and a lot of bandwidth (measured on a 2-core VM, 30 people
walking among 150: a full core and about 230 Mbit/s). `MAX_SENDS_PER_SEC=10`
brought that to two thirds of a core and about 115 Mbit/s, at the cost of up
to a tenth of a second of delay. `GET /comm/stats` shows the live numbers.

**Usage counts.** The server keeps one row of numbers per day: how many
people came, how many of them had been before, how many made something, and
how many rooms, shaders and edits that added up to. `GET /comm/usage` shows
the table to anyone who asks. To tell a returning visitor from a new one it
keeps a short hash of each public key with the day it was first seen; it
keeps no addresses. `USAGE_FILE=` (empty) turns all of it off.

Worst case with defaults: about 64 MB of world in memory and on disk, 500
connections, and a log that grows by at most 20 lines a second.

## What the December 2026 audit found and fixed

Found by reading `game.js` and attacking a local copy. `test_security.js`
replays the attacks; run it against a throwaway server.

Could take the server down with one request, no key needed:
- A game tile with a malformed `box` threw inside the 40 Hz game loop and
  killed the process. (Reproduced.)
- A room with `N` set to a billion made that loop spin forever. (Reproduced.)
- Any exception while handling a message was an unhandled promise rejection,
  which ends a Node process.

Could exhaust memory or disk:
- No limit on request size, room size, room count, connections or rate.
- Subscribing to made-up room names created a room entry each, and they were
  written to `world.json`.
- Every visitor key ever seen stayed in each room's version tree.
- A user record stamped far in the future was never cleaned up.
- Two log lines per request, forever.

Could damage a room for everyone:
- A version number near the top of the range froze a key: nobody could
  write over it again. Versions may now run at most 10,000 ahead of the
  server's.
- A value whose version tree did not match its shape could leave a room that
  no longer merged. Every change is now checked against the room first.
- `__proto__` and similar keys are refused.

Permissions (found by an outside review a day later, fixed the same day):
- **Any room could be taken over.** The merge acts on versions, and a key
  present only in a change's version tree means "delete". The permission
  check read only the value, so a stranger could delete a room's `owner` and
  then claim it, or replace `tiles` or `users` wholesale. Now every deletion
  and every wholesale replacement a change would cause is worked out first
  and checked against the same rules as an ordinary write.
- A user record's version history did not count toward its size limit.

Identity:
- **Signatures were replayable.** A signature covered only the change, so a
  server you edited on could replay your edit against a room you own
  elsewhere. Signed writes now carry the server, the room and the time (see
  PROTOCOL.md section 5).
- Unsigned writes were accepted in open rooms. Now refused by default.
- One admin key was built into the code. Now `ADMIN_PUBKEYS`, empty by
  default.
- Session ids came from `Math.random`. Now from the system's random source.
- A rejected write sent the whole room back every time, so a small request
  could be made to cost a large reply. Now at most once a second per stream.

## Still open

- **Open rooms can be vandalised.** `access: open` means anyone with a key
  may change anything. That is the point of them, but there is no undo, no
  history and no ban list. The reference setup contains this: rooms made in
  the viewer start as `owner` (only their maker edits), and the one room meant
  for everybody, the sandbox, is wiped on a timer. Whatever is drawn or
  written there is public for up to an hour, and nothing filters it. Rate limits are per address, and keys cost nothing to make,
  so limits slow a vandal and do not stop one.
- **Room names can be squatted.** Ten new rooms per address per hour, 200 in
  all. Rooms nobody builds in go after a day and unvisited ones after 30
  days, which frees names again, but for a while a busy day can use them up.
  Rooms that existed before expiry was added (December 2026) have no creation
  record and are never removed.
- **A room can be filled.** Deleted keys leave a version entry behind, and
  those count toward `MAX_ROOM_KB`. Someone allowed to write to a room can
  fill it until it accepts nothing more. Only the server's owner can fix that
  (stop the server and edit `world.json`).
- **Per-address limits are blunt.** Many people behind one address share a
  budget; one person with many addresses gets many budgets.
- **Your key is a file you must look after.** It lives in the browser's local
  storage, one per site. The 🔑 panel exports it as a line of text and imports
  it elsewhere, so you can be one person across browsers and copies of the
  page, and keep a backup. Anyone who gets that text is you; there is no
  password on it, no rotation and no recovery if you lose it without a backup.
- **No server-to-server trust.** Nothing verifies that a linked room is what
  it was yesterday. A link is a link.
- **`gen/daemon.js` is not safe to run against a public server as is.** It
  feeds text typed by any visitor to a `claude -p` process on the machine it
  runs on. It has a token budget, but nothing stops a visitor from trying to
  talk that process into reading local files. Run it only for people you
  trust, or in a container with nothing in it.

## For people visiting

Visiting a room means running its shaders on your GPU and connecting to its
server, which then knows your address and your public key (the same key on
every server, per viewer site). A shader cannot read your files or your
keys; it can be slow enough to stall the tab. The viewer treats every field
of a room as untrusted: it escapes text, clamps sizes, and never runs a
room's content as JavaScript.

## Reporting a problem

Open an issue at https://github.com/dglittle/meadow/issues, or for something
that should not be public yet, use GitHub's private vulnerability reporting
on the repo.
