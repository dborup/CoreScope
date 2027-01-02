# Live

The Live page shows packets flowing through your mesh in real time, with animated map visualizations.

[Screenshot: live page with map animations and packet feed]

## Real-time feed

Packets appear as they arrive via WebSocket. Each entry shows:

- Packet type icon and color
- Sender name
- Observer that captured it
- SNR and hop count
- Timestamp

The feed scrolls automatically. New packets appear at the top.

## Map animations

When a packet arrives, the Live map animates the signal path:

- A pulse appears at the sender's location
- Lines animate from sender to each observer that heard the packet
- Observer markers flash briefly on reception

### Realistic propagation

Turn on **Realistic** in the controls to buffer observations of the same packet and animate them simultaneously — showing how a single transmission ripples through the mesh.

### Inferred hops

With **Inferred Hops** on (the default), intermediate relay hops are shown as faded markers even if they don't have known locations. Disable to show only nodes with GPS coordinates.

## VCR mode

The Live page has a built-in VCR (video cassette recorder) for packet replay.

| Button | Action |
|--------|--------|
| ⏪ Rewind | Replay the whole timeline scope from its start at 1×. Its tooltip names the span, for example "Replay the last 1 h from its start". |
| ⏸ Pause / ▶ Play | Pause freezes the feed: new packets are buffered but not shown. Play goes on with a paused replay from where it stopped; with no replay to go on with, it returns to the live feed. |
| LIVE | Leave the replay and jump back to the live feed. |
| Speed (1x) | Each tap steps through ¼x, ½x, 1x, 2x, 4x and 8x. A running replay goes on from where it is at the new speed. The site remembers your choice in this browser. Rewind and LIVE go back to 1x; the saved speed applies the next time you open Live. |

A replay loads its packets from the server in pages as it plays. A line in the VCR bar says what is happening:

- **Loading packets…** when the first page takes longer than a moment, and **Loading more packets…** when the replay has played everything it has and waits for the next page.
- "Some packets of this replay are gone from server memory and were skipped." when the server no longer holds part of the time you replay. It is said once per replay.
- "Could not load packets (…). Trying again in N s (1 of 4)…" when a page fails. It tries 4 times, after 1, 2, 4 and 8 seconds. If it still fails and the replay has packets left, it plays them ("Could not load more packets (…). Playing what is loaded."). Otherwise the replay stops ("Replay stopped: packets could not be loaded (…).") and that line stays for 15 seconds.

While paused, a badge shows how many packets arrived that you haven't seen yet.

## Timeline

The timeline bar at the bottom shows packet activity over the selected time scope (default: 1 hour). Click anywhere on the timeline to jump to that point in time.

The scope buttons (1h, 6h, 12h, 24h) sit next to the timeline. On a narrow screen 12h and 24h are in the scope menu, and on a touch phone all four are, so that each bar button is big enough for a finger; the menu's button then names the current scope, for example "1h ▾". Live keeps the chosen scope while you visit other pages; a reload starts at 1 hour again.

## Packet type legend

Each packet type has a color and icon:

| Type | Icon | Color |
|------|------|-------|
| Advert | 📡 | Green |
| Channel Msg | 💬 | Blue |
| Direct Msg | ✉️ | Amber |
| ACK | ✓ | Gray |
| Request | ❓ | Purple |
| Response | 📨 | Cyan |
| Trace | 🔍 | Pink |
| Path | 🛤️ | Teal |

## Follow a packet

**Follow ▶** in a packet's line popup or feed card, **Follow next packet**, or a `#/live?follow=<hash>` link replays how that one packet spread through the mesh: rings per hop, the relays that retransmitted it and the observers that heard it, then a summary. Times are as reported by observers (whole seconds, not clock-corrected).

Customize → Display → **Live Map** sets, for this browser: **Replay speed** (0.5×, 1×, 2×), **Replay length target** (3 to 15 s at 1×) and **Settle delay** (how long a follow of a just-heard packet waits for late observations; empty is the server's value). The colours are in Customize → Theme → *Live follow a packet*.

## Controls

- **⭐ Favorites** — the feed shows only packets that involve a node you starred or a node in **My Mesh** (as sender, observer or hop). The map markers stay.
- **Multibyte only** — show only multibyte (≥2-byte path-hash) packets and hide single-byte traffic. Single-byte path hashes collide heavily at scale, so their paths are unreliable; enable this for a cleaner, more trustworthy live picture. Off by default; the choice is remembered.
- **Matrix** and **Rain** — visual effects (just for fun)
- **Wire** — in the controls panel, next to **TV mode**. It opens [MeshView Wire](getting-started.md#meshview-wire), the news page. It is there only when the operator has turned Wire on.
- **Danish area chip** — while a Danish area filters the page (from a link or your saved choice), a chip under the **MESH LIVE** bar names it, for example "Postnr: 2765 Smørum". Its ✕ (**Clear the Danish area filter**) clears it, and that choice is saved. An area that came only from a link is not saved: it is gone when you leave the page. See [Area Filter](area-filter.md#links-and-saved-choice).

- **Moments** — short cards for a new node, a repeater back online, a record link or the busiest repeater, when the operator has turned them on. See [Live Moments](moments.md).

## Lifted conditions

While the last hour looks like a tropospheric opening (many long links at once, see [Propagation](analytics.md#propagation)), a badge **Lifted conditions · N long links** appears under the header, also in fullscreen. Tap it to see the links on the Analytics Propagation tab. It hides while the controls panel is open on a phone, and is not shown otherwise.

## Tips

- Use VCR pause when you spot something interesting — then step through packet by packet
- **Realistic** is best for understanding multi-path reception
- The timeline sparkline shows traffic patterns — useful for spotting quiet periods or bursts
