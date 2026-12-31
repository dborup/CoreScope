# Area Filter

The area filter is a **GPS-based display filter** that scopes the dashboard to nodes within a defined geographic area. It is distinct from the [region filter](configuration.md#regions), which groups data by the observer's IATA location code.

## How it differs from the region filter

| | Region filter | Area filter |
|--|--|--|
| Based on | Observer's IATA code (from MQTT topic) | Transmitting node's own GPS coordinates |
| Set by | MQTT topic structure | Node's advertised GPS position |
| Use case | Separate traffic by observer location | Separate traffic by where nodes physically are |

Because the region filter is observer-based, a node broadcasting in San Jose can appear under "San Francisco" if a San Francisco observer hears it first. The area filter avoids this cross-region pollution by attributing packets to areas based on where the **sending node** is located.

## Configuration

Add an `areas` block to `config.json`:

```json
"areas": {
  "BAY": {
    "label": "Bay Area",
    "polygon": [
      [37.90, -122.55],
      [37.90, -121.75],
      [37.25, -121.75],
      [37.25, -122.55]
    ]
  },
  "SJC": {
    "label": "San Jose",
    "latMin": 37.20,
    "latMax": 37.45,
    "lonMin": -122.05,
    "lonMax": -121.75
  }
}
```

Each entry defines one area. Two shape formats are supported:

| Format | Fields | Notes |
|--------|--------|-------|
| Polygon | `polygon: [[lat, lon], ...]` | At least 3 points. Supports irregular shapes. |
| Bounding box | `latMin`, `latMax`, `lonMin`, `lonMax` | Simpler rectangles. |

The `label` field controls what appears in the filter pill bar in the UI.

Remove the `areas` block to disable the area filter entirely — the pill bar disappears automatically.

## Using the area filter

When `areas` is configured, a pill bar appears below the main navigation on:

- **Packets** — shows only packets where the transmitting node is within the selected area
- **Nodes** — shows only nodes whose GPS position falls within the area
- **Analytics** — all charts and tables are scoped to nodes in the area
- **Channels** — channel message list is scoped to the area

Click a pill to select that area. Click again (or click the active pill) to deselect. Only one area can be active at a time. The selection is saved in `localStorage` and persists across page reloads.

## Danish areas (DAGI)

A second, separate filter scopes the **Nodes**, **Packets** and **Map** pages to one Danish administrative area: a kommune, a landsdel, a region or a postnummer. The boundaries come from DAGI (Danmarks Administrative Geografiske Inddeling) and ship with the server, so there is nothing to configure. An operator can switch them off with `"dagi": { "enabled": false }` in `config.json`. Without DAGI the control does not appear.

Like the area filter, it works on the **node's own GPS position**, not on where an observer is. The region filter (observer IATA) and the area filter still apply, and all of them are combined: a node must pass every active filter.

### Picking an area

The control sits under the region filter and reads **Denmark: All** until you pick something. It then reads, for example, **Kommune: Aarhus** or **Postnr: 8000 Aarhus C**, and a ✕ beside it clears the filter.

- **On a desktop** it opens a popover under the control.
- **On a phone** (600 px wide or less) it opens a sheet from the bottom of the screen. The search box does not take focus by itself, so the keyboard only opens when you tap the box.
- **Search** matches the start of any word in a name, and the start of a code, in every layer at once:
  - "aar" finds Aarhus, Aars and Årslev;
  - "800" finds 8000 Aarhus C;
  - æ, ø and å match ae, oe and aa, and case does not matter. When that finds nothing, o and a are tried for ø and å ("Kobenhavn", "Arhus").
  - A trailing "kommune" is ignored, and so is a trailing "s" ("Københavns") when the name with it finds nothing. "kbh" and "copenhagen" mean København.
  - Each layer shows up to 30 hits; type more to narrow the list.
- **The tabs** (Region, Landsdel, Kommune, Postnr) browse a whole layer while the search box is empty.
  - Kommuner are sorted the Danish way, so Aabenraa, Aalborg and Aarhus come last, as if they started with Å.
  - Postcodes are sorted by number, under a header for each thousand.
- **Keyboard:** the arrow keys move through the list, Enter in the search box picks the first hit, and Escape closes the picker.

One area is selected at a time. A new pick replaces the previous one, even in another layer.

**Copenhagen street postcodes.** Central Copenhagen has hundreds of single-street postcodes. The picker shows them as three rows: "1050–1473 København K", "1550–1799 København V" and "1800–1974 Frederiksberg C". Searching for one of them, such as 1051, finds its row, marked "includes 1051".

**Christiansø** is listed under Kommune as "Christiansø (outside the kommune division)": it belongs to no kommune.

### Links and saved choice

A pick puts the selection in the page's URL, so a link can be shared. A choice restored from `localStorage` (see below) stays out of the URL until you pick again, or until the Nodes page rewrites its URL for a search, a tab or a sort change:

| Layer | Link |
|--|--|
| Kommune | `#/nodes?kommune=0751` (kommunekode) |
| Landsdel | `#/nodes?landsdel=218546` |
| Region | `#/nodes?dkregion=1082` (regionskode; `region` is already the observer filter) |
| Postnummer | `#/nodes?postnr=8000` (a street postcode such as `1051` selects its group) |

- **A link filters only the page it opens, and is never saved.** That goes for every link with an area: a tap on a node's postnummer, a link someone sent you, the onward links of Home's **Find your area**, a kiosk link. The page shows the link's area, also after a reload and when you come Back to it, because the area is in its URL. On Nodes, a node opened from the linked list keeps it too: closing the side pane leaves it in the URL, and the node page carries it in its own URL, so its **←** returns to the linked list (see [the node page](nodes.md#the-node-page)). Going on from the menu (plain `#/live`, `#/packets`, `#/map`) drops it, and your own saved choice, if you have one, applies again. A link to the area you have saved changes nothing.
- **Only a choice in the control is saved.** A pick or a clear (✕) in the control is kept in `localStorage` (`meshcore-dagi-filter`) and applies on every page whose link has no DAGI parameter, also after a reload and on a later visit. That includes a pick or a clear on a page a link opened, and picking the area the link already shows. A pick on the Areas (DAGI) tab (a row or a map tap) and the ✕ on Live's area chip count as choices too. Home's **Find your area** lookup is not a choice: it never sets or saves the filter, and nor do its onward links.
- **A choice saved before this rule** (when a link was still saved like a pick) cannot be told apart from a real choice, so it stays. The control on every page, and the chip on Live, show it and clear it with ✕.
- **Two tabs** share the saved choice: a pick in one tab is what another tab goes back to when it leaves a linked page, or after a reload.
- **A link with several DAGI parameters** keeps the most specific one (postnr, then kommune, then landsdel, then region) and drops the others from the URL.
- **An unknown code** is dropped without a message, and the page shows all of Denmark; your saved choice is not touched and applies again on the next page. This can happen with an old link, or with a landsdel id after a yearly boundary update. The code is checked against `/api/config/dagi` before any request uses it, so it is never sent to the server.

### Nodes without a position

A node with no GPS position (none, or 0,0) is in no area, so an active Danish-area filter always hides it. The Nodes page then says how many, for example "18 nodes have no position, so no Danish-area filter can include them". **The count covers all nodes, before the other filters** (role tab, search, region, area), so it can be higher than the number the current view would otherwise show.

A node at sea, off the coast, matches no Danish area either: DAGI draws the postal code areas out into the sea, but CoreScope clips them to the coast, like the kommuner. The exception is a node on a pier, in a harbour or on reclaimed land that the simplified coast left just outside: up to 250 m off the coast it counts in the nearest kommune, its landsdel and region, and the nearest postnummer within those 250 m that has land in that kommune. Where no such postnummer is that close, it counts in no postnummer, rather than in the neighbouring kommune's. A node in Germany or Sweden never does, also not one just across the land border.

### Packets

The control sits beside the area filter (under **Filters** on a phone). On packets, the filter works like `area`: it keeps only **ADVERT** packets whose sender is in the area, because only an ADVERT names its sender's public key. Other packets (channel messages, direct messages, traces and so on) are not shown while a Danish-area filter is active, and the page says so under the filter bar, with the count of nodes that have no position.

Live packets follow the same rule. When you pick an area, the page fetches that area's nodes once and checks each live ADVERT's sender against them, so no request is made per packet. A node that gets a position in the area while the page is open is only included after the next pick or visit.

On Live the control sits in the controls panel, which is closed most of the time. While an area filters the page (from a link or your saved choice), a chip under the **MESH LIVE** bar names it as the control does ("Postnr: 2765 Smørum"), and its ✕ (**Clear the Danish area filter**) clears it as the control's ✕ does, which is saved. The chip hides while the controls panel is open, and in kiosk (TV) mode, which shows the area in its own label.

### Map

The control sits in the map controls panel. It filters the node markers, and draws the selected area's outline (in the geo-filter colour) with the DAGI credit in the map's attribution.

- **A pick** in the control zooms the map to the area.
- **A link that names an area** (for example `#/map?kommune=0751`) zooms the map to the area once its outline has loaded, also over the view you left. When the link carries a view of its own (`lat`, `lon` and `zoom`, a node, a packet's route or a terrain profile), that view wins and the outline is drawn without moving the map.
- **A saved choice** that is not in the link (a return to the Map) draws the outline where the map already is, and does not move it.
- The outline is fetched once per area and cached by the browser for a day; panning and zooming fetch nothing. ✕ removes it.

### Analytics › Areas (DAGI)

The **Areas (DAGI)** tab on the Analytics page shows the numbers for one area. Pick a kommune, landsdel, region or postnummer with the control beside the Region and Area filters, and the tab shows its overview. A link keeps the choice: `#/analytics?tab=dagi-areas&kommune=0751`. The tab appears only when DAGI is on.

What the numbers mean:

- **Nodes, Repeaters, Rooms, Companions, Sensors**: the nodes whose own position lies in the area. This is the same set the control gives on the Nodes page, so the Nodes number equals the Nodes page's count for the same area.
- **Active** and **Quiet**: the same health rule as the rest of CoreScope, by role, with observer credit. Quiet is degraded plus silent.
- **New (7 days)**: nodes first seen in the last 7 days. A key that was seen before, went quiet and came back is not new, as in Tools › New Nodes.
- **Observers**: observers whose node lies in the area and that heard at least one packet in the last 24 hours.
- **Packets heard**: packets heard in the last 24 hours by at least one observer in the area. A packet heard by three observers in the area counts once.
- **Packets relayed**: packets in the last 24 hours with at least one relay hop, resolved to a full key, on a node in the area.
- **Avg hops, heard** and **Avg hops, relayed**: the mean path length of those two sets of packets. The relayed number uses the relay-based rule the Topology tab uses, so the two can differ.
- **Repeaters / 100 km²**: the active repeaters with a position in the area (not degraded or silent) divided by the area's DAGI land area in units of 100 km², shown with two decimals (83 active repeaters on 8,649 km² is 0.96). The card and the table's cells say how it is computed when you hover them. The **Repeaters** number stays the total and names the inactive ones: "12 (3 inactive)". Kommuner, landsdele and regioner have a density; postnumre have none (most are under 20 km², so a single repeater would read as an extreme value), so a postnummer shows only its counts. Christiansø (0.35 km²) has no density.
- **Repeaters by packets passed on (24 h)** lists up to five repeaters in the area. A packet counts for a repeater only when another repeater follows it on a path that reached an observer. The number is a lower bound, because only routes that reached an observer are seen, and paths with 1-byte hops never count. For each repeater, the relayed total also includes packets whose last visible hop was that repeater. Both figures use the same 24 hours. The server updates them every 15 minutes, so its 24 hours can end up to about 15 minutes before the time the tab shows. After a server start, the list says it is still counting until the server has loaded its data. Home's **Find your area** and the Network Digest show the same list. The area kiosk shows its first entry under **Most passed on (24 h)**.
- **Seen relay airtime, at least** (a kommune only) lists every repeater in the kommune that was seen spending at least 0.5% of the last 24 hours relaying, most airtime first; the first 10 show, and **Show all N repeaters** shows the rest (it stays open when the same kommune is drawn again). It is a list, not a ranking: no place numbers and no badge. Each row has the repeater (a link to its node page), its seen airtime in percent and in minutes per day, and how many observers saw it relay. The airtime is the time on air of every packet an observer heard the repeater relay in a flood path, the same calculation as the Airtime tab and the node list's seen airtime; its own adverts do not count, and a hop that could be more than one node counts for none of them. It is "at least" because only what reaches an observer is counted: a repeater next to an observer gets almost everything counted, and a busy one far from all observers looks quiet. A repeater seen by only one or two observers is marked "mostly seen by one observer" or "seen by two observers". When the repeater is itself an observer, its row also shows the airtime the node reports: everything it transmits, its own packets too, not only relaying, over the last 24 hours (or since it last restarted). Hidden and blacklisted repeaters are never listed or counted, observers with a hidden identity are not counted, and a repeater that only such observers saw relay is not listed. The server's repeater pass that measures the airtime runs every 5 minutes, so its 24 hours can end a few minutes before or after the time the tab shows. The list has the id `dagiRelayAirtime`.

The numbers cover the whole network and the last 24 hours: the Region and time-window filters do not apply to this tab, and it says so. If the server holds less than 24 hours of traffic, the tab says how many hours the packet numbers cover. Nodes without a position, and nodes outside Denmark, are in no area; the tab counts them below the card.

**Compare** (below the overview) lists every area of one layer: Region, Landsdel, Kommune or Postnummer (605 rows; the Copenhagen street postcodes are one row per group). With no area picked it shows the kommuner; with one picked, the layer one finer (a kommune's postnumre). On a desktop, click a column header to sort: names A–Å, numbers highest first, the density on its unrounded value, and an area with no value (Christiansø's density) last. The Postnummer layer has no density column and no density sort; a link that asks for one sorts by Repeaters instead. On a phone the list shows the name and the sorted number with its label, with a **Sort** menu. Tap a row to pick that area: the overview and the link follow, the page scrolls up to the overview, and the list keeps its order. Rows read as the area filter names them, so a street-postcode group is "1050–1473 København K". When the overview comes from a newer analytics pass than the list, the list's numbers are updated in place, so the two agree. The **Gaps** column flags *No nodes*, *No repeater* (no repeater with a position in the area; a repeater that has gone quiet still counts), *No observer* (no registered observer with a position in the area; one that heard nothing in the last 24 hours still counts) and *Nothing heard* (nodes, but no packet heard or relayed in the area in 24 hours). An empty area shows only *No nodes*, which implies the other two. Observers without a position count in no area, so an area can show *No observer* while one runs there; the comparison's `totals.observersUnpositioned` says how many there are. The layer and the sort are in the link: `#/analytics?tab=dagi-areas&layer=postnummer&sort=heard`.

**Gaps** (next to the sort, on every screen) turns the list into a gap list: *No repeater* or *No observer* keeps only the areas with that gap, on the same definition as the badges, so a kommune whose repeaters have gone quiet is not a repeater gap. It works on every layer, postnumre included; a layer without such a gap says so ("No gaps: every landsdel has a repeater."). With a gap chosen the list adds a column: the distance in km from the area's border to the nearest repeater of any status, an inactive one too (*No repeater*), or observer (*No observer*) in another area. *No repeater* sorts the nearest first, the gaps that one node at the border could close; *No observer* sorts the most repeaters first, where an observer would hear the most traffic; any column can sort it. A line above the list counts the gaps. On *No observer* a note says how many observers have no position: they count in no area, so an area can show *No observer* while one runs there; the note links to how a node's position is set. A row whose repeaters are all inactive says when one was last seen ("1 repeater, last seen 6 d ago", from the node's last advert), in every view. When the server sets `dagi.gapLinks` (see `config.example.json`), the gap list links to its observer guide and hardware page; by default there are no links. The filter only hides rows: it loads nothing. It is in the link: `#/analytics?tab=dagi-areas&layer=kommune&gap=observer` (`gap=repeater` for the other list).

**Home page card**: when DAGI is on and the server sets at least one `dagi.gapLinks` link, the Home page shows "We are missing observers in N kommuner": the kommuner on the *No observer* list, the three with the most active repeaters (where an observer would hear the most traffic; ties in name order), how many kommuner have no repeater, a **See all gaps** link to the gap list above and the configured links. With no observer gap it says "We are missing repeaters in N kommuner" instead, and with no gap at all it does not show. It loads the kommune comparison once and keeps it for five minutes by default (the client cache time `analyticsDagiAreas`), so coming back to Home loads nothing; without gap links (the default) or with DAGI off it loads nothing and stays hidden.

**Population** is a column on every layer, with or without a gap, and you can sort by it: Danmarks Statistik's population on 1 January (Statistikbanken FOLK1A per kommune, POSTNR1 per postnummer; a landsdel or region is the sum of its kommuner). On the map, hovering an area (or tapping it on a phone) shows its population under its value, "—" when unknown. The source is credited under the table and under the map, linked to the Statistikbanken table.

**Show map** (next to the layers, off by default on every screen) colours every area of the compared layer by the sorted number; sorted by name, it colours by repeater density (by the repeater count for postnumre, which have no density). The colours are five quantile classes on the unrounded values, from light to dark in the light theme (dark to bright in the dark theme), and the legend under the map gives each class's range in the table's format. An area with no value is grey (*No data*), and so is Christiansø, which is left out of the scale (one node on 0.35 km² would put every other kommune in the lowest class). The other small areas stay in the scale. One extreme value would push almost every other area into the lowest colour on a linear scale; a quantile class instead holds about a fifth of the areas, whatever their values, so such an area only lands in the top class, and the top class's range in the legend shows how far it reaches. Tap an area on the map to pick it: the overview and the link follow as for a row tap, but the page stays where it is, so the map stays under your finger for the next tap. A theme change (the dark-mode switch, a customizer colour or a colour-blind preset) recolours the map at once, without loading anything. The boundaries load only when you tap **Show map**, once per layer (about 180–460 KB, or about 80–177 KB when the server gzips its answers, see `compression.gzip`); a new sort only recolours them. The map's attribution carries the DAGI credit. Whether the map is shown is in the link: `…&layer=kommune&map=1`. With a **Gaps** filter the map shows the gap list instead: its areas in the gap colour, every other area in the no-data colour, and the legend counts them; switching the filter recolours the same shapes and loads nothing. The colours are in the customizer's Theme tab under *Areas (DAGI) map* (*Gap Areas* is the gap colour).

**Links between areas**: a switch above the comparison reads **Compare areas** and **Links between areas**. The second view, `#/analytics?tab=dagi-areas&view=links`, takes the comparison's place (switching back shows the same rows without loading them again) and shows which landsdele have a radio link between a relay in one and a relay in the other.
- *Rows:* one per pair of landsdele, most links first: its links, how often they were heard and, when the pair has more than one link, the **busiest** relay with its share of the pair's heard count. Open a row for up to 5 links of the pair, heard most often first, each with its distance and links to both relays' node pages. A line above the rows names the pairs of regioner that have a link.
- **Heard** counts how often we saw the two relays hear each other directly, mostly from adverts (one relay's advert relayed first by the other, or a flood packet that an observer running on one of them got straight from the other). The page says what it is: how often we saw these two relays hear each other. Not the amount of traffic carried.
- *Window:* the links come from the server's neighbour graph over the packets it holds in memory (`packetStore.retentionHours`). The page says "the last 7 days" for a 168-hour window, or "the packets this server holds" when the window is unlimited. The overview above still covers 24 hours, and the note at the top of the tab says so.
- *Rules:* Repeaters count, and so do room servers seen relaying in a flood path in this window. We count links heard at least 5 times and at most 120 km apart. Both ends must have their own position in a DAGI kommune. Estimated positions do not qualify. A room must appear as an unambiguous hop. Its own adverts or observer reports alone do not count.
- *No link out:* a landsdel whose relays have counted links, but none out of it, says it has no counted radio link to other areas (and how many of its relays have counted links). That does not mean there is no link: one may exist that no observer saw, or that the rules leave out, and packets from there can still reach the site through internet-connected observers.
- *Not placed:* a line under the rows counts the links that could not be placed: an end that shares a hop prefix with other nodes, so it is not known (it may not even be a relay); an end without a position; an end outside Denmark or at sea.
- *Hidden:* a link with a hidden node at one end (`nodeBlacklist`, `hiddenNamePrefixes`) is left out without a word: it is in no row, names no one and is not in that count. Links heard fewer than 5 times, and links to a node that is not a relay, are not in that count either. Only the line under **Depends on** (below) says how many links have a hidden relay, for the whole site and without a name.
- *Unlikely links:* links longer than 120 km are folded under **Unlikely links (over 120 km), not counted**, with their number. They count nowhere, but the 50 heard most often are listed, so you can see why a pair is missing; such a link usually means a wrong position at one end.
- *Packets:* next to its links, each row says how many packets really crossed between the two landsdele in the same window: flood packets seen going from a relay in one straight to a relay in the other (two hops in a row on a packet's path). A packet counts once however many observers heard it cross. Open a row for how many went each way and which relay carried the most, with its share of the packets and how often it was the only way across. A pair with packets but no counted link is listed after the linked pairs, and says "no counted link"; a pair with links and no packets says no packet was seen on a hop we could place, which does not mean none crossed. The traffic is counted in the background every 15 minutes; until the first count the page says so.
- *Placed hops:* only a hop named by a 2- or 3-byte hash that fits exactly one relay with its own position in a DAGI kommune is placed. A 1-byte hash is never placed, and nothing is guessed across a hop that is not: it breaks the path there. A hop between two relays more than 120 km apart is not placed either, as a link that long is never counted: it is usually a hash that fits the wrong relay, or a wrong position. The packet's other hops still count. A line above the rows says how many of the hops on flood paths could be placed, and why the rest could not (a 1-byte hash, a hash that fits no relay or several, a relay without a position or outside Denmark, a hidden relay, more than 120 km apart).
- *Which pairs:* above the rows, **All**, **Links only** (counted links, no packets) and **Traffic only** (packets, no counted link), each with its count. The choice is in the link: `…&view=links&pairs=traffic-only` (or `links-only`; all pairs writes nothing, and a value that is neither leaves the link). Both kinds are worth a look: links with no traffic may be heard only from adverts, and traffic with no link may run over a link the rules leave out.
- *Hidden relays in the traffic:* a relay on `nodeBlacklist` breaks the path like an unplaced hop and is counted only in that line. A relay hidden by `hiddenNamePrefixes` still counts in a pair's packets but is never named: when it carried the most, the row says "a hidden relay".
- *Card:* a picked kommune, landsdel or region gets a **Links to neighbouring kommuner** card (or landsdele, or regioner) under its overview, in either view: its pairs, each named by the other area, by the same rules, with its own unlikely links. A picked postnummer gets no card. The rules are fixed on the server for now.
- *Depends on:* the same card ends with the critical relays of the area. A relay is listed when every counted link from 3 or more other repeaters to the rest of the network went through it; the text says how many of them are in the picked area, and where the others are. Two relays next to each other in the flood paths of at least 5 packets count as a link too, and a way around over relays in Sweden or Germany counts. For a few minutes after the site restarts, the card says the list is not ready yet. Up to 20 are listed. Repeaters with no counted link to the main network are named as a separate radio network, as Bornholm can be. A relay can look critical only because few observers are near: a second path may exist that no observer heard. The line under the list says what was left out, on the whole site: links that could not be placed and links with a hidden relay, any of which may be a second path. It is not a forecast of what stops working when a relay does.
- *Room servers:* the label appears beside the name. We count rooms separately in the main and separate networks. They can provide another way around or be critical themselves. Only repeaters decide the size of the largest network, which piece stays connected and the threshold of 3. Only repeaters get badges or count towards area power coverage. A listed room can still show its own power source.

Hidden nodes (`nodeBlacklist`, `hiddenNamePrefixes`) are in no number and no list, and observers and relays that are hidden (also by `observerBlacklist`) add nothing. Every area of every layer is computed in one background pass per analytics cycle (`analytics.recomputeIntervalSeconds.dagiAreas`, default 300 s). A change to the blacklist or the hidden prefixes takes effect on the next request.

### Other pages

The control sits on every Analytics tab. The tabs whose numbers come from the analytics endpoints that take `area` apply the selection; on the others a line under the filters says that it does not apply.

Under **Tools → Network Digest**, **Copy link** shares the Digest of the
whole network, a kommune, a landsdel or a region. The link opens the latest
seven days with all origins, regardless of the window and origin selected
when copying. Where the server shares Digest cards (`share.digest.enabled`)
and your **Copy link shares a preview** switch is on, the link shows a card
in chats, dated in UTC because the numbers change over time and a chat app
may keep an older image; otherwise it is the page's own link. A
whole-network link is not a Denmark-only filter; it opens the ordinary
unscoped Digest.

Opening a Digest link never changes your saved area, whichever area the
link is for: the page shows the link's area (also after a reload), and your
saved area applies again as soon as you leave the Digest. If you pick an
area on that page yourself, it is saved as usual. This is the rule every
link with an area follows (see [Links and saved choice](#links-and-saved-choice));
a Digest link for the whole network also shows no area, even when you have
saved one. The area control's
**Share** button is a different link: it shares the area on the map.

### Your settings (customizer)

The customizer's **Display** tab has a **Danish Areas** section (only where the server has DAGI on). Both settings are on by default, and both are your own: they are kept in your browser, in the export, and go with Reset All. There is no server setting for them.

| Setting | Key (export) | Default | Off |
|--|--|--|--|
| Show the Danish area filter | `showControl` | on | The control is hidden on every page. A link's DAGI parameter (`kommune=`, `landsdel=`, `dkregion=`, `postnr=`) is stripped from the URL and ignored, so nothing is filtered. Your saved choice is kept and applies again when you turn the control back on. Home's own `?postnr=` and `?findKommune=` (Find your area) are not filters and stay, also when you turn the control off while Home is open. Analytics › Areas (DAGI) still lists the areas, but says the filter is turned off in Customize › Display, and its area names are plain text: a row or map tap picks none. |
| Show the note about nodes with no position | `showHiddenNotice` | on | The "N nodes have no position" line is left out on every page, and its count is not fetched. |

In an export they are the `dagi` section, for example `"dagi": { "showControl": false }`. An import with any other value than `true` or `false` is refused, and an unknown key is ignored.

### Credit

The boundaries and names are DAGI data: "Indeholder data fra Klimadatastyrelsen, DAGI, november 2026, CC BY 4.0 — data bearbejdet". The picker's footer shows this credit with links to the [licence](https://creativecommons.org/licenses/by/4.0/) and the [terms](https://dataforsyningen.dk/terms), and the Map's attribution shows it while an outline is drawn.

## Area Map tool

The Area Map is a visual debug and builder tool served at `/area-map.html` on your CoreScope instance.

### Viewing existing areas

1. Open `/area-map.html` in your browser.
2. Leave the server field empty (uses the current origin) and click **Load**.
3. Each configured area is drawn as a colored polygon on the map.
4. Colored dots show nodes that the server returns when that area is selected — this is what the filter actually returns, so you can verify the boundaries are correct.
5. Use the checkboxes in the sidebar to toggle individual areas on or off.
6. Enable **All nodes (grey)** to overlay every node with GPS — nodes outside all areas appear grey, making it easy to spot incorrectly excluded or included nodes.

### Drawing a new area

1. Fill in **Key** (e.g. `ANT`) and **Label** (e.g. `Antwerp`) in the sidebar.
2. Click **Draw** — the cursor turns to a crosshair.
3. Click on the map to add polygon vertices. The polygon updates after each click.
4. Use **↩ Undo** to remove the last point, **✕ Clear** to start over.
5. When satisfied, the JSON snippet in the output box is ready to copy:

```json
"ANT": {
  "label": "Antwerp",
  "polygon": [[51.28, 4.20], [51.28, 4.55], [51.10, 4.55], [51.10, 4.20]]
}
```

6. Paste this entry into the `areas` object in `config.json` and restart the server.

## API

```
GET /api/config/areas
```

Returns the list of configured area keys and labels (no polygon data). Used by the frontend to build the pill bar.

```
GET /api/config/areas/polygons
```

Returns full area definitions including polygon coordinates. Used by the Area Map tool.

Both endpoints require no authentication.

```
GET /api/config/dagi
```

Returns the Danish areas per layer (`layer`, its filter `param` and the `areas` with `code` and `name`), the credit and the source and licence links. Used by the Danish-area picker. With DAGI off it returns `{"enabled": false, "layers": []}`.

```
GET /api/config/dagi/polygons?layer=<kommune|landsdel|region|postnummer>&code=<code>
```

Returns one area's boundary rings (delta-encoded in `quantum` degrees) and the credit, cacheable for a day with an ETag. Used by the Map to draw the selected area's outline. A street postcode returns its whole group.

```
GET /api/analytics/dagi-area?kommune=<code>   (or landsdel=, dkregion=, postnr=)
```

Returns the Areas (DAGI) numbers for one area: `row` (the counts above), `heardPerHour` and `relayedPerHour` (24 hourly buckets, oldest first), `busiestRepeaters` (at most five, each with `publicKey`, `name`, `relayed` and `passedOn`, ranked by `passedOn`; `busiestPending` is true until the first traffic count), the national `totals` (nodes, unpositioned, outside Denmark), the window (`windowFrom`, `windowTo`, `partialWindow`, `coveredHours`), a kommune's `region` and the credit. Exactly one DAGI parameter is required (400 otherwise, and for an unknown code); 404 with DAGI off. `region`, `area` and `window` are ignored.

```
GET /api/analytics/dagi-areas?layer=<kommune|landsdel|region|postnummer>
```

Returns the comparison: one `row` per area of the layer (the same row as above, plus `observersPer100Km2` and `gaps`), the empty areas too, ordered by code, with the same window, `totals` and credit. For the gap list each row also has `observersListed`, a kommune's `region`, `staleRepeaterLastSeen` (when the area's repeaters are all inactive), `nearestRepeaterKm` / `nearestObserverKm` (only with that gap: km from the area's border to the nearest repeater or registered observer that counts in another area) and `population`. Population is Danmarks Statistik's on 1 January 2026 (Statistikbanken FOLK1A per kommune, POSTNR1 per postnummer), embedded in the server; landsdel and region rows are the sum of their kommuner. Every layer's response carries the credit in `population.credit`, which must be shown with it, and in `population.tableLinks` the Statistikbanken table its numbers come from (`{id, period, url}`). Both densities are unrounded and `null` for Christiansø. 400 for a missing or unknown layer; 404 with DAGI off. A DAGI selection, `region`, `area` and `window` are ignored.
