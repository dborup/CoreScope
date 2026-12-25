# channels-meshguide fixture (#1326 M3)

`chats.json` is a cut of meshguide.dk's public chat list (`/api/chats.json`,
the version last modified 2026-12-13, WTFPL), in its own shape:

- all 27 hand-made rows, unchanged and in file order, with every odd case of
  that day: `oresund` without `#`, `#hornslet` and `#fredericia` with a blank
  scope, `#dk` and `#danmark` with placeholder positions at sea,
  `#virum-sorgenfri` sharing `dk-nordsjaelland`, and `#gilleleje` and
  `#skanderborg` on the same channel hash byte (0x7B);
- 7 of the 385 generated postnummer rooms (`#dk3`, `#dk30`, `#dk300`,
  `#dk424`, `#dk550`, `#dk5883`, `#dk5965`); `#dk424` and `#dk5883` also
  hash to 0x7B.

The server's tests (`cmd/server/meshguide_*_test.go`) read it. Refresh it
only by the same cut of a newer file, and update the counts in the tests.
