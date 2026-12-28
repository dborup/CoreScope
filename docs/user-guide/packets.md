# Packets

The Packets page shows every transmission captured by your mesh observers.

[Screenshot: packets table with grouped view]

## Grouped vs ungrouped view

By default, packets are **grouped by hash**. Each row represents one unique transmission, with a count of how many observers heard it.

An **observation** is one observer's reception of a packet. Turn off **Group by Hash** to see every observation as its own row.

Click the **▶** arrow on a grouped row to expand it and see all observations of that packet.

## What each row shows

- **Time** — when the packet was received
- **Type** — packet type (Advert, Channel Msg, Direct Msg, ACK, Request, Response, Trace, Path)
- **Observer** — which observer captured the packet
- **Path** — the relays the packet passed on its way to that observer
- **Rpt** — how many observations the packet has
- **Details** — the sender, or what the packet says when it can be read

There are also columns for the observer's region, the packet's hash, size, hash size (**HB**) and scope. On a narrow screen some columns are hidden: tap **+N hidden** to show them. The signal numbers (SNR, RSSI) are not in the list. They are in the [packet detail](#packet-detail).

## Filters

### Observer filter

Select a specific observer to see only packets it captured. Saved across sessions.

### Type filter

Filter by packet type (e.g., show only Adverts or Channel Messages).

### Area filter

If [areas are configured](area-filter.md), an area pill bar appears above the packet list. Selecting an area shows only **ADVERT packets** whose transmitting node's GPS position falls within that area. Other packet types (Channel Msg, Direct Msg, ACK, etc.) have encrypted senders without an attributable GPS position, so they are not shown when an area filter is active.

### Time window

Choose how far back to look: 15 minutes, 1 hour, 6 hours, 24 hours, etc. On mobile, the window is capped at 3 hours for performance.

A packet belongs to the window in which it was **first heard**. If it was first heard before the window and another observer heard it again later, it is not in the list. Choose a longer window to see it. The first heard time is when CoreScope stored the first copy; later copies do not change it.

### Wireshark-style filter bar

Type filter expressions for advanced filtering:

```
type == ADVERT && snr > 5 && hops < 3
payload.name contains "MyNode" && iata == "SJC"
margin < 3
```

The first line shows adverts heard with an SNR (signal-to-noise ratio) over 5 dB after fewer than 3 hops. The second shows adverts from a node whose name contains "MyNode", heard by an observer in the SJC region (`payload.name` exists only in adverts; SJC is the observer's region code). The third shows packets with a link margin under 3 dB: see [Score and link margin](#score-and-link-margin).

**Turn off Group by Hash when you filter on the observer, the signal or the path** (`observer`, `iata`, `snr`, `rssi`, `margin`, `hops`, `path`). A grouped row stands for one observation only, and these filters test just the one the row shows: at first the one with the longest path. A packet your observer heard is hidden if another observer's reception stands for the row.

On a phone the filter bar is hidden. Add the filter to the site's address instead, for example `https://<your site>/#/packets?filter=margin%20%3C%203`. **Group by Hash** is under **Filters ▾**.

See the filter bar's help tooltip for all supported fields and operators.

## When the list does not load

A line above the table says what went wrong, and the rows loaded before stay on screen:

- "The server is busy. Trying again in N s…" when the server asks the page to wait. The page tries once by itself.
- "Packets could not be loaded." (or "The list could not be updated." when earlier rows are shown) with a **Try again** button.
- "Some older packets could not be read, so the list may leave some out." when the server sent only part of the answer.

## Packet detail

Click any row to open the **detail pane** on the right showing:

- Full packet metadata (hash, type, size, timestamp)
- Decoded payload fields
- Hop path with resolved node names
- All observers that heard this packet, sorted by SNR
- The **Score / margin** of the observation shown, and a **Score** and a **Margin** column in the observations table (see below)

### Hex breakdown

The detail pane includes a hex dump of the raw packet bytes with field boundaries highlighted.

## Score and link margin

Each observation (one observer's reception of a packet) has two numbers that say how well the observer heard the packet: the **link margin** and the **score**.

### What they are

The **link margin** is the SNR (signal-to-noise ratio, in dB: how far the signal stands out from the noise) minus the lowest SNR the MeshCore firmware counts as readable. That lowest SNR depends on the spreading factor (SF): it is -10 dB at SF8, -7.5 dB at SF7 and 2.5 dB lower for each SF step up to -20 dB at SF12. So at SF8, a packet heard at an SNR of -4 dB has a margin of +6 dB. A margin of 0 dB means the packet only just got through.

The **score** is the firmware's own rating, from 0 to 1000. It starts from the same margin and then takes the packet's length into account: longer packets get a lower score, because they are on the air longer and more likely to be hit by another packet. It stops at 1000.

An example of the length penalty, at SF8 and an SNR of -2 dB (a margin of +8 dB): a 20-byte packet gets a score of 737, a 200-byte packet only 175. The firmware works it out as margin ÷ 10 × (1 − length ÷ 256), times 1000.

### Where the numbers come from

- The observer's radio measures the SNR of each packet it hears.
- The observer's radio works out the score, and the observer's software sends it with the packet.
- The site stores both and works out the margin itself, from the SNR.

So the margin is there for every reception that has an SNR. The score shows "—" when the observer sent none. Some observer software sends no score. meshcore-ha sends 1000 for every packet, so the site hides its score and shows "—" too; its SNR is real, so its margin still shows.

The margin uses the SF the site's operator has set (SF8 if none is set). The packet detail shows the SF next to the margin ("vs SF8"). With a mouse, hover over the **Margin** heading of the observations table to see the threshold too. For an SF the firmware has no threshold for (below SF7), the margin shows "—".

Both numbers describe only the **last hop**: from the node the observer heard (the sender, or the last repeater) to that observer. They say nothing about the hops before it.

The margin here is measured. The margin on the [terrain profile](terrain-profile.md) is a prediction from a link budget; it is something else.

### Where to see them

Open a packet. The **detail pane** shows **Score / margin** for the observation shown. When a packet has more than one observation, the **Observations** table further down has a **Score** and a **Margin** column, one row per observation. The packet list itself has no SNR, score or margin column.

### From weak to strong

Worked out with the firmware's formula for a 64-byte packet at SF8:

| SNR | Margin | Score | In plain words |
|---|---|---|---|
| -12 dB | -2.0 dB | 0 | Below the threshold, but received all the same |
| -10 dB | 0.0 dB | 0 | Right at the threshold |
| -8 dB | +2.0 dB | 150 | Fragile |
| -5 dB | +5.0 dB | 375 | Works, with some reserve |
| -2 dB | +8.0 dB | 600 | Good |
| 0 dB | +10.0 dB | 750 | Comfortable |
| 4 dB | +14.0 dB | 1000 | Strong; the score stops at 1000 |

A shorter packet gets a higher score at the same SNR, a longer one a lower score. The margin does not change with the length.

The words in the last column, and the limits below (under 3 dB fragile, over 10 dB comfortable), are this guide's own rules of thumb. They are not MeshCore's.

### What to use them for

Turn off **Group by Hash** first, so the filters test every observation.

- **Find fragile links.** `margin < 3` shows the packets heard with less than 3 dB to spare. Add your observer: `margin < 3 && observer == "MyObserver"`.
- **Find strong links.** `margin >= 10` shows the comfortable ones.
- **Before and after a new antenna or a new place.** Filter on your observer, for example `observer == "MyObserver" && type == ADVERT`, and look at the margins of the same nodes over a few days before and after the change. Use the same time window both times.
- **Noise at an observer.** If the margins at one observer drop for all the nodes it hears, while other observers still hear the same nodes as before, look for noise near that observer: a new device, a cable, a power supply. More noise means a lower SNR, and so a lower margin.

### What to look out for

- **Look at many packets, not one.** The SNR changes from packet to packet. Compare many packets over hours or days.
- **The packet list cannot be filtered by score yet.** The list rows carry no score, so a filter such as `score > 500` hides every row and the list is empty. Use the score in the packet detail. Packets that arrive live carry no score either, also as new observations of an expanded group. The packet detail fetches the score when you open the packet.
- **A grouped row uses one observation.** With **Group by Hash** on, the filter tests only the observation the row shows. The packet detail you open from the row shows that observation too; its other observations can have other margins.
- **A negative margin can happen.** The threshold is the firmware's approximation, so you may see packets with a margin below 0. They were received all the same; their score is 0.
- **Some radios score high.** Radios with an LR1110, LR1121 or LR2021 chip work the score out as if the network ran at SF10, whatever SF it really uses. On an SF8 network their scores come out higher than in the table. The margin is not affected, because the site works it out from the SNR.

## Observation sorting

The **Sort** menu in the filter bar orders the observations of an expanded group:

- **First heard** (the default) — in the order the observers heard the packet. The row keeps showing the observation with the longest path, folded or expanded, and so does the packet detail you open from it. Among equally long paths it is the one that reached the site first (not the one with the earliest observer clock, which can be wrong), so the row shows the same observation on every visit.
- **Observer** — grouped by observer, the observer that heard it earliest first.
- **Path ↑ / Path ↓** — shortest or longest path first.
- **Time ↑ / Time ↓** — by the observer's own clock, earliest or latest first.

Under Observer, Path and Time the row shows the first observation in that order. The site remembers the sort you choose in this browser. If you chose one before, it stays.

## Display options

- **Hex Paths** — show the raw hex hash prefixes in the Path column instead of the node names
- **Full Names** — show node names in full in the Observer and Path columns instead of shortening them
- **Columns ▾** — show or hide table columns
- **Panel resize** — drag the detail pane border to resize it
- Press `Esc` to close the detail pane

## Tips

- Grouped view is best for understanding what's happening on the mesh
- Ungrouped view is best for debugging signal paths and comparing observers
- The time window filter is your best friend for managing large datasets
- Packet hashes in the URL are deep-linkable — share a link to a specific packet
