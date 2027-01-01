# Analytics

The Analytics page (**Mesh Analytics**) has charts and tables about the whole mesh: signal, routes, hash sizes, nodes, repeaters, scopes, areas and stations. Each topic has its own tab.

## Opening the page

- **On a computer:** open **More ▾** in the top bar and pick **Analytics**. The top bar shows as many pages as fit and moves the rest into **More ▾**, so on a wide screen (about 1600 px and up) **Analytics** is in the bar itself. While you are on the page, its link stays in the bar.
- **On a phone or a narrow window** (768 px wide or less): tap **More** in the bar at the bottom of the screen, then **Analytics**.
- **By link:** `#/analytics` opens the Overview tab. `#/analytics?tab=<name>` opens another tab; the names are in the [list of tabs](#the-tabs).

## The tabs

A visitor sees **28 tabs**. Two more, **Owners** and **Bots**, appear only when the site has turned them on: Owners with owner accounts, Bots with `automaticSenders.enabled`. The tabs are in this order:

| Tab | What it covers | Link name (`tab=`) |
|---|---|---|
| [Overview](#overview) | Key numbers and the main charts | `overview` |
| [RF / Signal](#rf--signal) | SNR, RSSI and packet sizes | `rf` |
| [Topology](#topology) | Hops, top repeaters, reach from each observer | `topology` |
| [Channels](#channels) | Channel activity and senders | `channels` |
| [Hash Stats](#hash-stats) | Which hash sizes (1, 2 or 3 bytes) are in use | `hashsizes` |
| [Hash Issues](#hash-issues) | Hash prefixes that collide in real traffic | `collisions` |
| [Route Patterns](#route-patterns) | Relay chains that come up again and again | `subpaths` |
| [Nodes](#nodes) | Node status and the most active nodes | `nodes` |
| [My Repeaters](#my-repeaters) | The repeaters you have starred | `my-repeaters` |
| [Repeater Metrics](#repeater-metrics) | Repeaters compared, and the busiest ones | `repeater-metrics` |
| [Requests](#requests) | Who asks the most over the mesh, and which prefixes are asked the most | `requests` |
| [Airtime](#airtime) | What uses the airtime, who asks the most, and the busiest repeaters | `airtime` |
| [Distance](#distance) | How far the hops reach | `distance` |
| [Propagation](#propagation) | Long links in lifted conditions (ducting) | `propagation` |
| [Neighbor Graph](#neighbor-graph) | Which nodes hear each other | `neighbor-graph` |
| [RF Health](#rf-health) | Noise floor and airtime at each observer | `rf-health` |
| [Clock Health](#clock-health) | How far node clocks are off | `clock-health` |
| [Roles](#roles) | Node roles, with clock posture per role | `roles` |
| [Growth](#growth) | How the network grows: nodes heard per day, new nodes per month | `growth` |
| [Advert Intervals](#advert-intervals) | How often nodes send adverts | `advert-intervals` |
| [Scopes](#scopes) | Region scopes, hop depth and the scope audit | `scopes` |
| [Foreign Traffic](#foreign-traffic) | Unscoped relaying and nodes outside the site's area | `foreign-traffic` |
| [Wardriving](#wardriving) | Coverage-mapping traffic on `#wardriving` | `wardriving` |
| [Bots](#bots) | Senders that answer commands, and channel messages that arrive at a steady rhythm (only when turned on) | `automatic-senders` |
| [Areas](#areas) | Node health per configured area | `areas` |
| [Hardware](#hardware) | Which boards the stations run | `hardware` |
| [Power cut](#power-cut) | Which stations keep running without mains | `power` |
| [Owners](#owners) | Node owners and coverage (only with owner accounts) | `owners` |
| [Areas (DAGI)](#areas-dagi) | Danish municipalities, regions and postcodes compared | `dagi-areas` |
| [Prefix Tool](#prefix-tool) | Check or pick a hash prefix | `prefix-tool` |

**Areas (DAGI)** is on by default. It is missing when the site has turned the Danish areas off (`dagi.enabled: false`).

**Bots** is off by default. It appears only when the site has turned it on (`automaticSenders.enabled: true`).

Click a tab to open it. With the keyboard, the arrow keys move between tabs, and **Home** and **End** jump to the first and last tab. On a phone the tab row does not wrap: swipe it sideways to reach the other tabs.

## Filters

The filters sit under the page title. Not every tab uses every filter.

- **Region:** observer regions. With four regions or fewer they are buttons; with more, a dropdown with a checkbox for each. A region filter limits the data to what observers in those regions heard.
- **Area:** shown only when the site has [areas](area-filter.md) configured. An area limits the data to nodes whose own position is inside it.
- **Denmark:** the Danish area filter (municipality, region, landsdel or postcode). See [Danish areas](area-filter.md#danish-areas-dagi). You can turn the control off under Customize › Display.
- **Time window:** **All data**, **Last 1 hour**, **Last 24 hours**, **Last 7 days** or **Last 30 days**.

Which tabs use which filter:

| Filter | Tabs |
|---|---|
| Region | Overview, RF / Signal, Topology, Channels, Hash Stats, Hash Issues, Route Patterns, Nodes, My Repeaters, Repeater Metrics, Distance, Neighbor Graph, RF Health, Advert Intervals, Prefix Tool, and the Transport view of the Scope Audit |
| Area and Denmark | Overview, RF / Signal, Topology, Hash Stats, Hash Issues, Nodes, My Repeaters, Repeater Metrics, Clock Health, Advert Intervals, Prefix Tool |
| Time window | Overview, RF / Signal, Topology, Channels, Hash Stats (packet statistics), Route Patterns |

On the Prefix Tool the Area control is hidden, but an area picked on another tab still applies there.

On the Overview tab, the time window applies to every card and chart. The **Active Channels** card ignores the Area and Denmark filters, like the Channels tab. Hash Issues covers all retained data.

Several tabs have their own window buttons instead, for example Scopes (**1h**, **24h**, **7d**), Propagation, Growth and RF Health.

When you pick a Danish area on a tab that does not use it, a note under the filters says so: "The Danish area filter (…) does not apply to this tab: it shows data from all areas."

The tab, the time window and most of each tab's own settings are kept in the address, so you can bookmark or share the view. Example: `#/analytics?tab=rf&window=7d`.

## Overview

The Overview tab shows the network at a glance.

**Cards:**
- **Total Transmissions**, with a small trend line.
- **Observations with Signal**.
- **Unique Nodes**.
- **Avg SNR** and **Avg RSSI**, each with the lowest and highest value.
- **Avg Hops**, with the maximum.
- **Active Channels**, with how many can be decrypted.
- **Avg Packet Size**, with the smallest and largest.
- **Data Span**: how many hours of data the numbers cover.

**Charts:**
- **Packets / Hour:** one bar per hour.
- **Payload Type Mix:** the share of each packet type, counted in packets (**of packets**). A long packet that many repeaters pass on uses more airtime than its count shows; the **Airtime** tab and Relay Airtime Share below show that.
- **Hop Count Distribution:** how many packets took each number of hops.
- **Relay Airtime Share:** one row per packet type, most airtime first, with two dots:
  - the grey dot is the type's share of the packet count (**of packets**);
  - the coloured dot is its share of the relay airtime (**of airtime**).

  Adverts get a row per route: **ADVERT (flood)**, **ADVERT (zero-hop)**, and **ADVERT (mixed)** for an advert heard on both kinds of route. A plain **ADVERT** row holds adverts whose route is not known.

  A type whose coloured dot sits far right of its grey dot uses more airtime than its packet count suggests. Airtime is the packet's LoRa time on air multiplied by the number of different repeaters we could identify in the paths the observers heard. For a packet sent along a known route, the repeaters still ahead in its path count too, seen or not, unless the same packet was also heard sent to the whole mesh: then only the repeaters in those copies' paths count; a repeater whose short prefix fits several repeaters counts only when its neighbours in the path show which one it is. The sender's own transmission is not counted. It is computed with the LoRa preset named above the rows, so it cannot be compared with another mesh. Hover over a row for the exact numbers.

## RF / Signal

- **SNR Distribution:** a histogram of signal-to-noise ratios. Higher is cleaner. Under it: Min, Mean, Median, Max and σ (spread).
- **RSSI Distribution:** a histogram of received signal strength. Closer to 0 is stronger. Same figures under it.
- **SNR vs RSSI Scatter:** one dot per packet. Dots high and to the right are strong, clean links.
- **SNR by Payload Type:** the average SNR for each packet type.
- **Signal Quality Over Time:** how SNR changes through the period.
- **Packet Size Distribution:** a histogram of raw packet length in bytes, with Min, Avg and Max.

Use this tab to spot weak links or a noisy period.

## Topology

- **Hop Count Distribution:** how many repeater hops packets take, with Avg, Median, Max and **1-hop direct**.
- **Top Repeaters:** the nodes that appear most often in packet paths.
- **Repeater Pair Heatmap:** a table of repeater pairs that often appear together in paths (**Node A**, **Node B**, **Co-appearances**).
- **Hops vs SNR:** average SNR at each hop count, as bubbles. It answers "does more hops mean a worse signal?".
- **Best Path to Each Node:** the shortest hop distance any observer has seen for each node, grouped by hop count. Each group shows up to 10 names, then "+N more".
- **Per-Observer Reachability:** the nodes at each hop distance as seen from one observer, up to 10 names per distance. With more than one observer, pick one with the buttons, or **All Observers**.
- **Cross-Observer Comparison:** nodes heard by several observers, and their hop distance from each. Shown only when such nodes exist.

The hop figures on this tab leave out packets with an impossible route (for example more than 63 hops). A trace packet counts only the hops it has already passed, not the route it was planned to take.

## Channels

- **Channel Activity:** a table of every channel seen, grouped as **My Channels** (channels whose key you have added on the [Channels](channels.md) page), **Network** and **Encrypted**.
  - Columns: **Channel**, **Hash**, **Messages**, **Unique Senders**, **Last Activity** and **Decrypted**.
  - Click a column header to sort. Your sort is kept in this browser.
  - Click a row to open that channel on the Channels page.
- **Messages / Hour by Channel:** a line per channel over time.
- **Top Senders:** the nodes that sent the most channel messages.
- **Message Length Distribution:** the length of decrypted messages. Encrypted messages cannot be counted here.

## Hash Stats

Every node has an ID, and a packet's path names each hop by the first 1, 2 or 3 bytes of that ID (the hash size). This tab shows which sizes are in use.

The time window applies to **Hash Size Distribution**, **Hash Size Over Time** and **Top Path Hops**, and to the **1-byte adverts** count of **Still on 1-byte**. **By Repeaters**, **Multi-Byte Hash Adopters** and the nodes listed in **Still on 1-byte** cover the retained history.

A node's hash size in **By Repeaters**, **Multi-Byte Hash Adopters** and **Still on 1-byte** is the one on its node badge: the size its newest advert declares. A zero-hop advert sent directly to a neighbour declares no size, so it does not count; a zero-hop flood advert does. A node whose size is unknown is in neither list.

- **Hash Size Distribution:** the packets with path hops, by hash size. 1 byte gives 256 possible IDs, 2 bytes 65,536 and 3 bytes 16,777,216.
- **By Repeaters:** the same split, counting repeaters instead of packets.
- **Hash Size Over Time:** how the mix changes.
- **Multi-Byte Hash Adopters:** nodes that use 2- or 3-byte hashes.
  - Filter buttons: **All**, **Confirmed** (seen advertising with a multi-byte hash), **Suspected** (its prefix appeared in a multi-byte path) and **Unknown** (no evidence yet).
  - Columns: **Node**, **Role**, **Status**, **Hash Size**, **Adverts** and **Last Seen**. Click a header to sort.
- **Still on 1-byte:** nodes whose own adverts carry a 1-byte hash. The node page recommends a 2- or 3-byte path hash; this list shows which nodes that concerns, for example when you plan a change across a mesh. The repeaters in it are the 1-byte figure of **By Repeaters**.
  - Filter buttons: the same as for the adopters (**All**, **Confirmed**, **Suspected**, **Unknown**). **Suspected** here means the node's prefix appeared in a multi-byte path. The filter is kept in the link (`obf=`).
  - Columns: **Node**, **Role**, **Multi-byte evidence**, **1-byte adverts** (the node's own adverts with a 1-byte hash in the time window) and **Last advert**. Most 1-byte adverts first. The first 10 rows are shown; **Show all** shows the rest. On a phone the **Role** column is left out and the role stands small under the name, so the other columns fit without a sideways swipe.
  - Hidden and blacklisted nodes are left out, as in the adopters list.
- **Top Path Hops:** the hop prefixes that appear most in paths, with the node they belong to, if known.

## Hash Issues

This tab shows hash prefix collisions **actually seen in traffic**: two or more repeaters that share a prefix. Each view counts the repeaters set to that size or a larger one, by their first bytes, because a repeater still answers to its first bytes when a packet uses a shorter path size: the 1-byte view counts every repeater by its first byte, the 2-byte view the repeaters set to 2 or 3 bytes by their first 2 bytes, and the 3-byte view the repeaters set to 3 bytes. For the "what if" question (would two repeaters collide if they used a given size?), use the [Prefix Tool](#prefix-tool).

At the top:
- **Jump to** links: **Inconsistent Sizes**, **Hash Matrix**, **Collision Risk** and **Check a prefix →**. Each section has an **↑ top** link back.
- **1-Byte**, **2-Byte** and **3-Byte** buttons pick the size for the matrix and the risk list.

**Sections:**
- **Inconsistent Hash Sizes:** repeaters and room servers that sent adverts with different hash sizes in the last 7 days. Companions are left out. This was mostly a firmware bug, fixed in repeater v1.14.1. Columns: **Node**, **Role**, **Current Hash** and **Sizes Seen**. Click a name to see the node's packets.
- **Hash Usage Matrix:** a grid of prefixes.
  - For 1 byte, each cell is one prefix. It counts every repeater's first byte, including repeaters that use 2 or 3 bytes, so it shows real conflicts in the 1-byte space.
  - For 2 bytes, each cell groups the prefixes that share a first byte, and its colour shows the worst collision in the group. It counts the repeaters set to 2 or 3 bytes.
  - For 3 bytes there is no grid: the 16.7 million prefixes are too many to draw. The cards and the Collision Risk list are still shown.
  - Click a cell to see the nodes, each with a tag for its own path size, as in the Collision Risk list. The tooltip by the cell, which on a phone is what you see after a tap, gives the size in brackets, for example "Rooftop (2-byte)". Above the grid, cards show **Nodes tracked**, **Using N-byte ID**, **Prefix space used** and **Prefix collisions**. **Prefix space used** and **Prefix collisions** leave out hidden and blacklisted nodes, as the grid and the list do. **Prefix collisions** is the number of rows in the Collision Risk list, and selecting it takes you there.
- **Collision Risk:** the prefixes that collide, worst first. A line under the title says which repeaters the chosen size counts.
  - **Order:** rows whose pairs share the most first-hop neighbours come first: two repeaters that hear the same nodes both forward a packet meant for that prefix, and a path through one reads the same as a path through the other. Then rows by their closest pair, nearest first; rows without a known distance come last.
  - Under the names, a row shows its best pair (the most neighbours in common, then the nearest): its distance, how many first-hop neighbours the two have in common, and **neighbours of each other** when they are. When that is not the closest pair, a second line names the closest pair. Neighbours are the links the server stores from the packets: a sender and the first repeater of its path, an observer and the last repeater of a flood path, and two repeaters next to each other in a path with 2- or 3-byte hashes. A link counts when it is seen often enough (the [Neighbor Graph](#neighbor-graph)'s default minimums) and unambiguous (a link the graph had to guess between same-prefix candidates does not count). The node page's Neighbors table and the Neighbor Graph tab are built by other rules, so their numbers can differ. A repeater without such a link has no neighbour data, and its pairs say **neighbours unknown** rather than 0. A repeater without a position, or at 0,0, has no distance: **distance unknown**.
  - A long list shows the first 25 rows, with "25 of N" and a **Show all N** button; **Show fewer** folds it again. The list stays open when the theme or the distance unit changes. The **Prefix collisions** card always shows the full number.
  - Columns: **Prefix**, **Appearances** (1- and 2-byte only), **Max Distance**, **Assessment** and **Colliding Nodes**. Each colliding node has a tag with its own path size (**1-byte**, **2-byte** or **3-byte**). When a row holds a repeater set to a larger size than the view, the assessment says **Clashes only on N-byte paths**: those repeaters collide only when a packet uses that path size.
  - On a phone, **Appearances** is left out (it equals the number of names in the row) and **Colliding Nodes** gets a line of its own under each row.
  - The assessment uses the closest pair of colliding nodes that both have a position, so one far member no longer makes a close pair look distant. The **Max Distance** column still shows the two farthest members.
    - **Local**: the closest pair is within 50 km. They share a radio neighbourhood, so this is most likely a real collision on paths of the chosen size.
    - **Regional**: the closest pair is 50–200 km apart. At the edge of LoRa range.
    - **Distant**: every pair with known positions is more than 200 km apart. Probably separate meshes, or traffic bridged over the internet.
    - **Unknown**: fewer than two positions, so no distance. Such a row is still ordered by its neighbours in common, so a pair that hears the same nodes is near the top even without positions.
  - Hidden and blacklisted nodes are left out of the pairs, the distances and the neighbour counts, as they are left out of the names.
  - The distances follow your distance unit (see [Distance](#distance)).

A collision means a path hop could belong to more than one repeater. If you see local collisions, consider a larger hash size on the affected repeaters.

## Route Patterns

The most common relay chains inside packet paths: backbone routes, bottlenecks and preferred chains.

- Four tables: **Pairs (2-hop links)**, **Triples (3-hop chains)**, **Quads (4-hop chains)** and **Long chains (5+ hops)**. **Jump to:** links at the top lead to each.
- Columns: **#**, **Route**, **Occurrences**, **% of paths** and **Frequency** (a bar). The line under each title says how many paths with 2+ hops were counted.
- **Hide likely prefix collisions (self-loops):** hides routes where a hop seems to repeat itself, which usually means two repeaters share a prefix. Your choice is kept in this browser.
- If **Short (1-byte) path-hash hops** is set to **Hide** under Customize › Display › Path Display, routes with a 1-byte hop are left out.

**Click a route** to open its detail beside the tables:
- **Hop Distances:** the distance of each hop, and the total, with a small map of the route. Shown when at least two of the nodes have a position.
- **Observer Receive Signal:** the SNR at the observers. This is the last hop to the observer only, not the links inside the route.
- **Activity by Hour (UTC)**.
- **Timeline:** first and last seen.
- **Observers:** which observers heard the route, and how often.
- **Full Paths Containing This Route**, with a count for each.

## Nodes

- **Network Status:** cards for **Active**, **Degraded / quiet**, **Silent** and **Total Nodes**. The limits depend on the role (see [Health thresholds](configuration.md#health-thresholds)). An observer that reported recently counts as active.
- **Role Breakdown:** a badge with the count of each role.
- **My Claimed Nodes:** shown only when you have claimed nodes on the Home page. It shows each node's packets, direct SNR, direct and relayed observers, and when it was last heard.
- **Most Active Nodes**, **Best Signal Quality**, **Most Observed Nodes** and **Recently Active:** top lists of up to 15 nodes each.
  - They are picked from the 50 most recently seen nodes (with a Region filter, the 50 most recent in the region). Only with an Area or Denmark filter are they picked from every node inside it. My Claimed Nodes uses the same set, so a claimed node outside it is missing there.
  - **Direct SNR** and **Direct observers** count only observers that heard the node without a repeater in between. **Via relay** counts the others.
  - Your claimed nodes are marked **MINE**.
  - A node's name opens its analytics page.

If the site has more nodes than the page loads, a warning says the list was truncated and the counts may be incomplete.

## My Repeaters

A watch-list of the repeaters you have starred. Star a repeater with the ☆ on the Nodes page or on its node page. The stars are kept in this browser only.

- With no starred repeaters, the tab tells you how to add one.
- Cards: **My Repeaters**, **Active**, **Degraded**, **Silent**, **Clock OK** and **Relays (24h)**.
- With a filter on, a note says how many starred repeaters the filter hides.
- **My Repeaters:** one row per starred repeater or room server.
  - Columns: **Repeater**, **Role**, **Status**, **Clock**, **Traffic**, **Bridge**, **Relays 1h**, **Relays 24h**, **Last Relayed**, **Last Heard** and **Battery**.
  - Click the star in a row to remove it from the list.
- **Links Between My Repeaters:** how much traffic flows directly between your starred repeaters. If none is seen yet, they may be too far apart, or too little shared traffic has been heard.

## Repeater Metrics

- **Repeater Metric Scatter:** one point per repeater or room server.
  - Pick what to compare with **X axis** and **Y axis**: **Traffic share**, **Usefulness**, **Bridge**, **Coverage**, **Redundancy**, **Relays (1h)**, **Relays (24h)** or **Adverts**. The default is Traffic share against Usefulness. Your choice is kept in this browser.
  - Colours follow the node role; your starred repeaters are ringed. Click a point to open that repeater's analytics.
  - The units are explained under the chart. Usefulness combines bridge, coverage, redundancy and traffic. Bridge, Coverage and Redundancy run from 0 to 100 % and are scaled to this network.
- **Busiest Repeaters:** repeaters ranked by the packets they relayed.
  - **Sort by:** **Relayed 24h**, **Relayed 1h** or **Busiest hour (seen airtime)**.
  - **Include observer repeaters (N):** a repeater that is also an observer reports its real airtime under [RF Health](#rf-health), so it is hidden here unless you tick this.
  - The table shows 50 rows; **Show all N** shows the rest, and **Show top 50** goes back.
  - Columns: **#**, **Repeater**, **Relayed**, **Seen airtime**, **Relayed 24h**, **Relayed 1h**, **24h** and **Busiest hour**.

**How to read Busiest Repeaters:** both counts are lower bounds. A packet no observer heard is missing, and a hop sent as a 1-byte prefix can be credited to the wrong repeater.

Seen airtime is shown as "≥" for the same reason. It leaves out the repeater's own adverts, direct-routed traffic and packets no observer heard. A low value therefore does not prove a repeater is under the 10 % per-hour duty-cycle limit. A value flagged at the limit does mean it is over.

The relayed count is not the same number as "All traffic · 24 h" on Home › My Mesh, which also counts the repeater's own adverts and traffic addressed to it.

## Requests

How often nodes ask each other over the mesh for status, telemetry or neighbours, for the whole network, over `repeaterRequestStats.windowDays` (7 days by default). The filters above do not apply. A node page shows no request counts, because a request names its receiver only by the prefix; its **Requests from the mesh** section ([Nodes](nodes.md#requests-from-the-mesh)) links here instead.

A request carries only the first byte of the sender's key and of the receiver's key, the *prefix*. Each row is therefore a prefix, never a proven node: several nodes can share one, and their requests are counted together. Asking often can be fine, for example for a status display; the tab does not judge.

Two buttons pick the table:

- **Who asks the most:** one row per sender prefix. Columns: **Sender**, **Requests a day** (with the total under it), **Nodes asked** (how many receiver prefixes it asked), **Asks most** (its five busiest receivers, each with its count and the nodes behind it: "11 · 120 requests to the prefix of Hill" means 120 requests to prefix 11, whichever of its nodes they were for), **By flood**, **Airtime a day** and **Probable name**. The totals come from every sender and receiver pair.
- **Asked the most:** one row per receiver prefix. Columns: **Receiver**, **Requests a day**, **Senders** (how many sender prefixes asked it), **Top sender**, **Airtime a day**, **Nodes with this prefix** and **Probable node** (below). "(shared prefix)" means more than one key is known behind it, hidden and blocked ones included. Every prefix keeps its row, also one that belongs only to hidden or blocked nodes.

"shared prefix" under a sender means the same: more than one key is known on that byte, so the row can be several nodes even when it has a name.

Each table shows the 50 prefixes with the most requests; the line above it says how many there are in all. The column headers sort the rows shown. The link from a node page opens **Asked the most** with the node's prefix marked (`#/analytics?tab=requests&rtable=receivers&rprefix=88`); when the prefix is not among the rows shown, a line above the table says so. A node's name links to the **Requests from the mesh** section of its page, except for a node hidden by its name (below), which is shown as text.

**Names** follow the rule below: the whole period counted, at least 100 requests a day for that sender and receiver (`listRequestersFromPerDay`), and a login before the first request. A name is a best guess, never proof. A sender row gets a probable name only when every receiver where a name is found gives the same one, and when those receivers account for at least half of the row's worst-case total (`nameMinSharePercent`). This allows for requests that could be from that sender but whose pairs did not fit in the counters. Several nodes can share one prefix, so a name found for a small part of a row would read as if that node sent it all. The line under the name says for how many of its receiver prefixes and how many of its requests it holds. When names differ between receivers, or cover too little of the row, each of the five receivers in **Asks most** shows its own. A name found only at a receiver outside those five is then not on this tab. A change to who is hidden shows on the next visit.

What decides a name (settings in `repeaterRequestStats`, see [Configuration](configuration.md#repeater-request-statistics)):

| Condition | Default | Applies to |
|-----------|---------|------------|
| The whole period counted, for the network as a whole | — | every name |
| A login before the first request | — | each sender and receiver |
| `windowDays`: the period | 7 days | each sender and receiver |
| `listRequestersFromPerDay`: requests a day | 100 | each sender and receiver |
| `nameMinSharePercent`: minimum share even if every request without a retained pair at a receiver that heard the sender prefix came from that prefix. Exactly at the limit is included; `0` drops this condition. | 50 % | the sender row; **Asks most** still shows each pair's own name when known |
| All receivers that give a name agree, and none of them finds more than one possible sender | — | the sender row |
| At most 32 receivers, besides the sender's five busiest, are asked often enough to be named | — | the sender row |

**Probable node** (#2064) is a guess from the routes, kept apart from the counted columns. Most requests cannot be tied to a node: they come by flood, or are heard without their route. On a direct route the last repeater is the one next to the receiver. When only one, two or three nodes whose key starts with the row's prefix are known neighbours of that repeater, the requests through it point to them. The column shows the node, or the group of two or three, that the most requests point to, and how many of the row's requests that is: "probably Hilltop Relay · 240 of 1,802 requests (13%)", or "probably North Ridge, River Bend or Old Mill Øst · 1,796 of 2,689 (67%)". The share is how many of the row's requests point there. It is not how sure the guess is, and not the node's own count: every other request of the row says nothing about its receiver. It is shown only for at least 20 requests and at least 10% of the row, and only when the whole period is counted; otherwise "—", which also appears when the requests point at a set that holds a node that cannot be shown. The requests through a repeater whose neighbours with the prefix include a blocked node, a node hidden here or a key with no node row count as nothing, so the guess never names a visible node in place of one that cannot be shown, and nothing on the page says why. "Some routes could not be kept" under it means the hourly cap on last hops was reached, so the share may be too low. On a measurement against known routes, a node named alone this way was right in 78,615 of 78,628 cases and a group held the right node in nearly all, but a new, moved or rarely heard node whose neighbour is not yet known can be missed, and another node with the same prefix named in its place: when that node is the repeater's only known neighbour with the byte, the requests to the real receiver point to it. It is never shown on a node page.

**Hidden nodes.** This tab is the one place on the site where a node hidden by its name (`hiddenNamePrefixes`, `🚫` by default) is still named, by the same rule as any other node, and listed behind its prefix. The tab shows who spends airtime asking other people's nodes, and renaming a node should not hide that. Its name is plain text without a link, because its node page stays hidden. A node the operator has blocked (`nodeBlacklist` or `observerBlacklist`) is never named or listed here; its prefix still keeps its row and its count, and still counts as shared. See [Hidden nodes](configuration.md#hidden-nodes).

If the server has not counted the whole period, a line says so and no names are shown. If the request statistics are switched off on the server, or not ready yet after a restart, the tab says so; it does not retry by itself. If some requests could not be counted pair by pair, a line says that the totals per sender may be too low.

Link: `#/analytics?tab=requests`. `rtable=receivers` opens **Asked the most**, and `rsort=` keeps the order, for example `rsort=senders:asc`.

## Airtime

Where the airtime goes, what uses it, who asks for it, and which repeaters spend the most of it passing packets on for others. The tab puts figures from other places side by side. Each part loads on its own, so one that fails or is switched off leaves the others in place, with a **Retry** button where trying again can help. **Where the airtime goes** and **What uses the airtime** come from one answer, so they load, fail and retry together.

The tab starts with one sentence and the figures; the warnings are under **How it is counted** in the first part. When that part has nothing to show or cannot load, they stay under its message, as **Who** and **Where** still show figures. The airtime under **Who** and **Where** is a lower bound: only what the observers hear is counted. **Where the airtime goes** and **What uses the airtime** show shares and averages from one count, which can be too high or too low: a packet no observer heard is missing, a repeater whose short prefix fits several repeaters counts only when its neighbours in the path show which one it is, and for a packet sent along a known route the repeaters still ahead in its path count, seen or not (when the same packet was also heard sent to the whole mesh, only the repeaters in those copies' paths count). It leaves out the sender's own transmission. **Who** is counted by the same rule, over the same time window. A high number is not a fault: a busy repeater serves others.

- **Where the airtime goes:** the same relay airtime as **What uses the airtime**, over the time window above, with every packet in one group, so the groups add up to 100%. The Region, Area and Danish area filters do not apply; days are UTC days. For most packets the sender cannot be seen, so some figures are estimates and some cannot be told. From the top:
  - three figures: **Fetching data and logging in** (REQ, RESPONSE and ANON_REQ: requests to nodes for status, telemetry and the like, their answers, and logins; what is asked is encrypted), **Adverts that spread** (adverts sent by flood, or seen both by flood and zero-hop) and **Written in readable channels** (GRP_TXT the server decrypted; bot answers are still in it, #wardriving is counted on its own);
  - **Sent to the whole mesh, or along a known route:** how many requests, answers and logins the observers heard sent to the whole mesh and how many along a known route, as numbers, with the airtime of one packet of each. Both the count and the airtime for a known route are too low, because observers hear few of those packets; the section says so in the same place, and estimates what one would cost if it passed four repeaters. It never gives a share by route, of the airtime or of the packets, as the undercount would make that look like a fact;
  - **A few pairs do much of the fetching:** how many pairs of nodes ask at least every half hour on average (48 requests or more per 24 hours with data, on average) and how many of the fetching points they make up. A pair is the first byte of the asking node's key and the first byte of the asked node's key, so one pair can stand for several nodes. Asking often does not mean a program asks. The answers and logins between the two count with the pair. When the request statistics are on, a link opens the [Requests](#requests) tab, with the time window kept;
  - **Adverts beyond two a day:** how many of the advert points come from a node's third and later adverts that spread in one UTC day, and from how many nodes. A repeater sends one every 47 hours unless it is set otherwise;
  - **Wardriving:** the share of airtime that is messages in #wardriving, from people who measure coverage (below 0.1% it says "less than 0.1%"; with none in the window it says so), with a link to the [Wardriving](#wardriving) tab, with the time window kept. Other packets a wardriving app sends in other ways cannot be told apart and are not in this figure;
  - **Cannot be told:** private messages (TXT_MSG), GRP_DATA and the channel messages the server could not decrypt. People and programs both send them;
  - **Share of airtime per day:** one bar per UTC day, 100% wide, in seven parts: pairs that ask often, other fetching, adverts beyond two a day, other adverts, readable channels, cannot be told, and paths, wardriving and the rest (PATH, which follows requests or messages, #wardriving messages, zero-hop adverts, acknowledgements, traces and control packets). The two parts of fetching share a colour, solid and hatched, as do the two parts of adverts; cannot be told is dotted, so every part can be told apart without colour. The day's airtime is at the end of its bar, in hours; the first and the last day can be parts of a day. Only days that hold packets are shown, the newest 31 at most; a line says how many older days are left out. A few packets with old times can make days long before the rest: a stretch of days apart from the newest one (with a day without packets between them) is left out when its days together hold under 1% of the busiest day's airtime, and a line says how many; their airtime is still in the figures above. The newest stretch is always shown. A day that starts more than 15 minutes after the server's clock (from an observer whose clock is ahead; the server keeps such times up to 14 hours ahead) is left out too, with a line of its own, so the first packets after midnight still count. A table for screen readers carries every figure, with wardriving in a column of its own;
  - **Airtime per hour of the day:** 24 columns, one per hour, stacked by the five main groups (fetching data, adverts that spread, readable channels, cannot be told, and paths, wardriving and the rest), each the group's airtime in that hour on a day with data, added up over the repeaters (the days apart that the days chart leaves out are left out here too, so a stray packet does not add a day to its hour). Only whole hours count: the hour that holds now and the first hour of the time window are left out on the day they are cut, so a part of an hour never counts as a day. A line above the chart says what its height is and gives the tallest column; the axis marks 00, 06, 12 and 18. A sentence names the busiest hour, and one or two more say which parts follow the time of day and which run day and night: each part's busiest six hours in a row against its quietest six (around midnight too). A part follows the time of day at twice the airtime or more, and runs day and night at 1.5 times or less; a part with under 5% of the hours' airtime is not named, and nothing is said while any hour has fewer than three days of data. A table for screen readers carries every figure, and screen readers read the sentences. The server counts whole UTC hours; the page shifts them by this device's offset from UTC today, as the [Bots](#bots) tab does, when the site shows local times (the heading names it, such as "UTC+1"). Where this device's time zone changes to or from summer time, the page says that days before a change had another offset, so their hours are one off. A device whose offset is not a whole number of hours (such as UTC+5:30) sees the hours in UTC, and the page says why. Not shown under 24 hours of data;
  - **What you can do:** let a program that fetches data use the known route, and ask less often; keep a repeater's flood advert interval long. A sentence links to [What does a message cost?](#what-does-a-message-cost-tools), which compares scopes. **How it is counted** holds the tab's warnings and the exact members of each group.

  Averages run over the time that holds data: the UTC hours in the window that hold at least one packet, the hours with data, which the section counts in hours. Hidden and blacklisted nodes are in no count of nodes. Their pairs and airtime are counted like any other: a pair is two first bytes of keys and names no one, and the pair counts, the pairs that ask often and the lists of who asks and who is asked all come from the same pairs, so no difference between two figures tells whether a byte belongs to a hidden node. With fewer than 24 hours of data there are no pairs that ask often, no adverts beyond two a day, no days and no hours of the day: when the window is shorter than a day the section says to pick 24 hours or more; when the server holds less than a day of packets in the window it says so ("so far", as waiting adds hours); otherwise it says the packets fall in fewer than 24 different hours. Right after a restart, while the server still reads its oldest packets, a line says the shares of the oldest days can still change. The thresholds and the section itself are set in the server's config under `analytics.airtimeGroups` (`askOftenPerDay`, `advertsPerDay`, `enabled`); with `enabled` false the section is not shown.
- **What uses the airtime:** the relay airtime per kind of packet, from the same figures as **Relay Airtime Share** on [Overview](#overview), over the time window above. The Region, Area and Danish area filters do not apply to this part. Each row shows the share of airtime as a bar, the share of packets as a thinner, muted bar and a number, and the **airtime per packet**: the group's airtime divided by its packets, all repeats counted. **Requests and answers** shows two figures per packet, sent to the whole mesh and along a known route (marked as too low), as their average would describe neither. The kinds are grouped: **Channel messages** (GRP_TXT, GRP_DATA), **Requests and answers** (REQ, ANON_REQ, RESPONSE), **Adverts that spread** (adverts sent by flood, and adverts seen both by flood and zero-hop), **Private messages** (TXT_MSG), **Paths** (PATH) and **Other** (everything else, zero-hop adverts included). **How it is counted** lists the exact members of each group and the assumed radio preset.
- **Who: requests over the mesh:** the ten prefixes that ask with the most airtime and the ten asked with the most airtime, with requests a day and airtime a day. They are counted in the same pass as **Where the airtime goes**, by its rule and over the same time window: a prefix's requests, the answers to them and its logins, over every repeater identified, per 24 hours with data. The [Requests](#requests) tab counts one path per request and the sender's own transmission, so its airtime is lower. Only prefixes with requests are listed, as on the Requests tab: one that only logs in or only answers is not. Names, the nodes with a prefix and the shared-prefix mark come from the Requests tab's answer, under its rule and over its period, so a name appears here only where that tab names it, and its line says it is the Requests tab's; a prefix not among that tab's rows says so and has no name or nodes. With the request statistics not ready, the rows are shown without names. With the request statistics switched off (`repeaterRequestStats.enabled` false) this part lists no prefixes and says why, as there is no Requests tab, and the server's answer holds none. The filters do not apply. Each table links to the full one on the Requests tab. Under 24 hours of data, this part shows no rows and says why, in the words of the first part. A server without these counts (or with `analytics.airtimeGroups.enabled` false) shows the Requests tab's rows over its period, sorted by airtime.
- **Where: the busiest repeaters:** the ten repeaters with the most seen airtime in their busiest hour, with the 24-hour average beside it, from the data behind **Busiest Repeaters** on [Repeater Metrics](#repeater-metrics). The values read "≥" and are marked at the 10% duty-cycle limit, as there. A repeater that is also an observer is left out, as it is there by default, and a line says how many. It covers the last 24 hours; the Region, Area and Danish area filters apply, the time window does not. The link opens the full table sorted by the busiest hour.

Link: `#/analytics?tab=airtime`.

### What does a message cost? (Tools)

**Tools › Network Activity › What does a message cost?** (`#/tools/message-cost`) shows the airtime one message uses, from the same figures as **Where the airtime goes** above (the same cached answer, over all the data the server holds). Choose what you send at the top: **Channel message**, **Advert** or **Fetch data** (`?send=advert`, `?send=fetch`).

- **Channel message:** one card per scope, side by side: the widest scope, **No scope**, a region and a local scope. Each card has the typical airtime of one readable channel message sent by flood with that scope, one dot per repeater it typically passes (at most 200 are drawn), and "typically N repeaters" with the middle half and the number of messages. "Typically" is the median: half of the messages cost more, half less; the middle half lies between the two numbers in brackets. Which scopes are shown follows from the figures and the scope names in the server's own list (`hashRegions`, `hashRegionsPath`): the widest is the one whose messages pass the most repeaters; the region and the local scope come from the scopes named under it (its name, a hyphen and more), else from every other scope: the local one passes the fewest repeaters; the region is the one whose typical number of repeaters lies nearest the geometric middle of the widest's and the local one's (the square root of their product; ties go to the scope with more messages). The region must lie clearly between the two: at least 1.5 times the local scope's repeaters and at most two thirds of the widest's. When no scope does, there is no region card. **Compare with** picks another scope for the last card (`?scope=`); scopes the server does not list are one choice together (**Other scopes**), and the widest is not a choice, as it is already the first card. When no scope the server lists has 50 messages but other scopes do, **Other scopes** is the last card and a line says how many messages went there. A scope is shown from 50 readable messages. Channel messages in #wardriving are left out of the message counts, so a scope used mostly by wardriving can be missing from the list. A sentence works out how many messages to the cheaper scope cost as much as one to the dearer one, whichever of the two that is, with the advice to use the smallest scope that reaches the people you write to; under one and a half times either way it says they cost about as much. A scope whose messages typically pass no repeater our observers saw says so ("our observers saw no repeater pass it on"), and the sentence then compares nothing, as a ratio against zero would mean nothing. The figures stop at 255 repeaters and 358 s; a figure at the top says "or more", and a comparison against it says "at least". No reason is given for one scope reaching more repeaters than another.
- **Advert:** an advert that spreads, beside one sent to neighbours only (zero-hop, no repeater).
- **Fetch data:** a request, answer or login sent to the whole mesh, beside one along a known route. Observers hear few packets along a known route, so that card is an estimate (four repeaters, hollow dots), not a measurement.
- **Other things you send:** an advert that spreads, a private message without a known route, fetching sent to the whole mesh, fetching along a known route (an estimate), and a picture sent as channel data (IM3 or IM4, 144–161 bytes): its time on air under the assumed radio preset times the repeaters a channel message to the chosen scope typically passes. That last figure is calculated, not measured.

Each message on the [Channels](channels.md#what-a-message-cost) page says what it cost by a count of its own, a lower bound: the sender's sending and the different hop hashes in its paths, times its frame without a path. The figures here count the repeaters the server recognised, times the frame as an observer stored it, without the sender; on the project's test data a message's figure on Channels is a median 1.16 times its count here.

The figures are lower bounds: one dot is one repeater an observer saw pass the message on, and there may be more; scopes far from the observers look smaller than they are. The seconds are added up over all the repeaters, so the mesh is not silent for that long in any one place. The period measured is under the figures: the days the server holds packets from, as the days chart on the Airtime tab shows them, so stray days long before the rest are not counted in it. The figures cover every packet the server holds; when it holds more days than the answer lists (31), the period says how many older days with packets there are as well. On a screen 900 px wide or more the cards stand two by two; on a phone, one under another. A server with too few messages, or with no scope in its list that has 50, shows what it can and says why; with `analytics.airtimeGroups.enabled` false the page says the figures are switched off.

## Distance

Hop distances, worked out from the positions of the two nodes at each end of a hop. Hops longer than 300 km are left out as unreliable.

Right after the server starts, the tab first says "Building the distance index…" and tries again by itself.

- Cards: **Total Hops Analyzed**, **Paths Analyzed**, **Avg Hop Distance** and **Max Hop Distance**.
- **Distance by Link Type:** count, average, median, minimum and maximum for each link type:
  - **R↔R**: repeater to repeater;
  - **C↔R**: a repeater and a node that is not a repeater;
  - **C↔C**: two nodes that are not repeaters.
- **Hop Distance Distribution:** a histogram of hop lengths.
- **Average Distance Over Time**.
- **Top 20 Longest Hops:** **From**, **To**, **Distance**, **Type**, **Obs** (observations), **Best SNR**, **Median SNR** and the **Packet**. Hover over a row for the time of the best observation.
- **Top 10 Longest Multi-Hop Paths:** total distance, hops and the route.

The **View path** button in a row shows that packet's route on a map.

Distances are in kilometres by default. Change it with **Distance Unit** under Customize › Display.

## Propagation

Long links heard in lifted conditions (temperature inversions, tropospheric ducting). At 869 MHz radio normally reaches a few tens of kilometres; in lifted conditions a hop of 150 km or more can be real. The tab shows when that happened, which links opened, and how sure we are of each link.

This tab covers the whole network: the filters above do not apply. Pick the period with its own buttons: **24 h**, **72 h**, **7 days** (the default), **14 days** or **30 days**. The tab looks back as far as the site keeps packets in its database (`retention.packetDays`), at least 14 and at most 31 days; **30 days** is only offered when the site keeps that many.

**The status line** says how many openings there were and the longest link within 700 km, for example **2 openings in the last 7 days · longest link within 700 km: 397 km**, or **no long links within 700 km in this window** when there is none. After a restart the site reads its history from the database in the background, newest days first, so the recent days are complete early and the older ones fill in behind them; until it is done the status line says **Loading history… (N of 30 days)** and the tab checks every 15 seconds. While the site has less than 14 days of history, a second line says since when it has history: persistent links need 7 days of data.

**Hours:** one bar per hour.
- Bar height is the number of distinct long links in that hour, leaving out the 2 busiest nodes.
- Coloured bars are lifted hours: at least 10 packets and 5 links (the dashed line).
- Shaded bands are opening periods. Click or tap one to select it.

**Opening periods:** a card per opening, newest first, with its time, length, peak hour and number of links. Select a card to show only the links of that opening; **Show the whole window** goes back.

**Map:** a line for each link. Thicker lines carried more packets. On a screen 640 px wide or less, the map is behind a **Show map** button.
- Solid lines are ordinary long links.
- Dotted lines are suspect links.
- Faded, dashed lines are persistent links.
- Hover over a line for the two nodes, the distance and the packet count. Click a line to select it.

**Long links:** a list with three buttons, **Openings**, **Suspect** and **Persistent**, each with its count.
- Each row shows the two nodes (each links to its node page), the distance, the packets, when it was last heard, on how many days, and the SNR.
- **Show on map** highlights the link on the map.
- **Hide suspect links** hides suspect links from the Openings list and the map.
- Packets and first and last heard are totals since the link was first tracked, not counts inside the window.
- The distance is measured between the two nodes' positions now, as on the map. If a node has moved since the link was heard, the link keeps its packets, hours and openings but shows the distance from the new position.
- A link whose nodes are now more than 700 km apart (a position that is most likely wrong) stays in the list and in the counts, but it is never named the longest link, in the status line, an hour or an opening. So the list can start with a link longer than the one the status line names. If every link in the period is that far apart, the status line says **no long links within 700 km in this window** while the list still shows them, and an opening shows its longest distance as —.

**Sort and pick nodes** (above the list):
- **Sort links**: **Most packets** (the default) or **Longest first**.
- **Find a repeater or room server** (a name or the start of a key) adds a node as a chip; **My nodes** adds the repeaters and room servers you saved in My Mesh. Up to 20 nodes.
- With nodes picked, the list and the map show only the links that touch one of them, from the whole period, not just the 50 rows a list shows. The status line then names the longest link "for selected nodes". The bars and opening periods still count every link.
- A link between two hops joins repeaters or room servers; the last link of a path ends at the observer that heard it.
- The choice is in the link: `&sort=km` for longest first, `&nodes=<full keys, separated by commas>` for the picked nodes.

**How we filter** (fold-out) explains the rules. In short:
- **Persistent:** heard on at least 7 of the last 14 days. Most likely a mobile node or a node with a stale position, not an opening. These are left out of the bars and openings.
- **Suspect:** in at least 80 % of at least 4 hours, one end had no neighbour under 100 km. Often a moved or ship-borne node, sometimes a real far node.

The tab reloads every 5 minutes while it is open (every 15 seconds while the history is loading).

**Lifted conditions now:** the Map and Live pages show a small badge, **Lifted conditions · N long links**, while the last hour looks like an opening: at least 10 packets over long links and at least 5 links, leaving out persistent links and the 2 busiest nodes, as for a lifted hour. It counts a sliding hour in 10-minute steps, so it can start or end a little before or after the coloured hours here. Tap it to open this tab for the last 24 hours. It only counts what the site heard live: for the first hour after a restart, while the older history is still loading, and while no packets arrive, it does not show.

## Neighbor Graph

An interactive picture of which nodes hear each other directly, built from the paths in packets. Each line is a link between two nodes. Its score says how sure the site is that the two nodes really are neighbours.

**Controls:**
- **Roles:** checkboxes for repeater, companion, room, sensor and observer. Observer is off at first.
- **Min Score:** a slider from 0 to 1 (0.70 at first). Links below it are hidden. Your setting is kept in this browser.
- **Confidence:** **Show All**, **High Only** or **Hide Ambiguous**. A link is ambiguous when a hop prefix could belong to more than one node.

**Cards:** **Nodes**, **Edges**, **Avg Score**, **Resolved** and **Ambiguous**.

**Using the graph:**
- Drag an empty spot to move the view, drag a node to move it, and use the mouse wheel to zoom.
- With the keyboard, select the graph (click it, or move to it with Tab). Then use the arrow keys to move, **+** and **−** to zoom, and **0** to reset.
- Hover over a node to see its name, role and number of neighbours. Click a node to open its node page.
- The graph is made for a mouse. On a touch screen, tap a node to open its node page.

**Text-based neighbor list (accessible alternative):** a fold-out list of each node and its neighbours.

## RF Health

The radio health of each observer, from the status messages observers send about every 5 minutes.

- Pick the period: **1h**, **3h**, **6h**, **12h**, **24h**, **3d**, **7d**, **30d** or **Custom**. Custom shows two date-and-time fields and **Apply**. It changes only the detail charts: the cards then show the last 24 hours.
- Each observer gets a card with:
  - its current noise floor in dBm, and its battery voltage if it reports one;
  - a small noise-floor trend line;
  - the average and maximum, and the number of samples;
  - **TX 1h** and **RX 1h**: how much of the last hour it spent transmitting and receiving.
- The noise floor is marked as a warning at −100 dBm or more and as critical at −85 dBm or more. A higher (less negative) noise floor means more interference.
- Click a card to open its detail. The detail shows charts for the noise floor and, when the observer reports them, airtime, error rate and battery. Restarts are marked on the charts.

Only observers with at least two noise-floor values in the period are shown. With none, the tab says "No RF metrics data available yet."

## Clock Health

How far each node's clock is off, measured from the time stamps in its adverts.

- Filter buttons: **All**, **OK**, **Warning**, **Critical**, **Absurd** and **No Clock**.
- Table columns: **Name**, **Skew**, **Severity**, **Drift Rate** and **Last Advert**.

**Severity:**
- **OK**: under 5 minutes.
- **Warning**: 5 minutes to 1 hour.
- **Critical**: 1 hour to 30 days.
- **Absurd**: more than 30 days.
- **No Clock**: more than a year off, or almost never right. The clock was probably never set.

A node whose clock is sometimes right and sometimes far off is shown as **Bimodal**. It has no filter button, so it is listed under **All** only.

A wrong clock does not stop a node from relaying, but its messages carry wrong times.

## Roles

How many nodes of each role there are, and how their clocks look.

- Columns: **Role**, **Count**, **Share**, **Distribution** (a bar), **w/ Skew** (nodes with clock data), **Median |skew|**, **Mean |skew|** and **Severity**.
- **Severity** gives the OK / Warning / Critical / Absurd / No-clock counts, with the same limits as [Clock Health](#clock-health).

The tab updates itself every minute.

## Growth

How the network grows over time. The tab is network-wide: the Region, Area, Denmark and time-window filters do not apply.

- **Range:** **30 days**, **90 days** (the default), **1 year** or **All**. **Roles:** a button per role, all on at first; the last one cannot be turned off. **Include foreign nodes:** off at first.
- **Active nodes per day:** a line per role, the nodes heard that day (any packet). With foreign nodes included, they get a dashed line of the same colour. The numbers come from a daily snapshot the site takes after each UTC day closes, so the history only starts on the day the snapshot began. A younger history says "History starts <date>", and a day without a snapshot is a gap in the line, never a zero. A snapshot is never recomputed, so when an update changes which area a position counts in (since #1504, a node on a pier or in a harbour up to 250 m off the coast counts in the nearest kommune), an area's line can step up on the first day after the update. The new nodes per month of an area (the monthly chart with an area picked, and the table below) place each node by today's rule over the whole history, so they change at once instead.
- **New nodes per month — first heard by MeshView:** a bar per role, the nodes heard for the first time that month. This is when MeshView first heard a node, not when it was installed. Foreign nodes are stacked on top, faded, when included. The current month is marked with `*`. Observers have no first-heard count.
- Point at or tap a chart to read the numbers of that day or month under it.
- **New repeaters per area — first heard by MeshView:** a table with a row per Danish region or municipality (kommune) and a column per month of the range, plus the total. The area with the most new repeaters in the range comes first. Pick **All regions**, **All kommuner** or one area in **Areas**: the picked area's row is highlighted, and the line above the table says, for example, "Region Nordjylland got 14 new repeaters in Nov 2026". Picking needs no new download. **Show the charts for <area>** limits the two charts above to that area. Repeaters with no usable position are in no area, so the areas add up to less than the whole network; the note under the table gives the number. The table follows the range and **Include foreign nodes**.
- More observers also mean more nodes heard, so a rise can be new coverage, not only new nodes. Companions are only heard near an observer, so their curve also follows observer coverage.
- The address keeps the view: `role=` (for example `repeater,companion`), `range=`, `foreign=1`, `scope=region:<code>` or `scope=area:<code>` for the charts of one Danish region or municipality, and `areas=area` (every kommune), `areas=region:<code>` or `areas=area:<code>` for the table.
- **Milestones:** the site can mark dates such as a newspaper or TV story on the charts. A marker above the chart sits on the day or month of the event; point at it, focus it or tap it to read the label. The chart under a marker still picks its day or month. An event with a `url` links to its article; one without a `url` is plain text. On a phone the list of events is also shown below the chart. The same events appear on the Map's time machine (while it plays, a milestone stays in its header for about 2 seconds, also when the playback has reached today), and a monthly share card names the first event of its month that has already happened. Operators set them in `growth.events`; see [Growth milestones](../growth-events.md).
- **Share <month>** under the monthly chart shares the month in the readout as a card for chats, newsletters and Facebook: its new nodes by role, the nodes heard on its newest snapshot day and the months before it as bars, foreign nodes not counted. It hands out `/p?growth=<YYYY-MM>` when the server offers growth cards (`share.growth.enabled`), otherwise the plain Growth link. See [Share previews for growth links](../share-previews.md#growth-links).
- **Download timelapse** beside Share, and the download icon in the map's time machine, save the network's growth as an animated GIF (1080×1080) when the server offers growth cards. It shows what you have chosen on the page, and its header says so, for example "Network growth · Denmark · Repeaters · 90 days"; the tooltip names what you get, for example "A GIF of the repeaters, day by day, the last 90 days". On the Growth tab it follows the scope, the node types, the range and **Include foreign nodes**: **30 days** and **90 days** give a frame per day, **1 year** and **All** a frame per week. In the time machine it follows **Day**, **Week** or **Month**, the node types ticked on the map and **Foreign**. A GIF has at most 104 frames, so a frame per day over a year or the whole history shows the last 104 days, and the header says "Last 104 days". Foreign nodes count for the whole network only. Observers are not a node type in the GIF: with only Observers chosen the button is off, and the note under it says why. Article milestones (below) are shown in the GIF's header for five frames from their date, without the link. The GIF counts a node as active from the first to the last day it was heard, and a node disappears as soon as it goes silent, where the time machine fades it first. Its numbers can differ from the charts above: the charts count the nodes heard on each day from the daily snapshots, nodes without a position too, and end yesterday, while the GIF draws only positioned nodes inside its map and its last frame is today so far. With foreign nodes included its "N active · M new" can be lower than the time machine's: foreign nodes far from Denmark are left out, while those near the border, such as in Malmö or Flensburg, count.

## Advert Intervals

How often nodes send their adverts, estimated from the adverts the site heard. These are estimates, not the settings in the node.

- Cards: **Nodes with adverts**, **Flood interval estimated**, **Zero-hop interval estimated**, **Zero-hop not observed** and **Outliers**.
- **Flood advert interval** and **Zero-hop advert interval:** a bar per interval value. The line under each says how many nodes were estimated, had low confidence, were irregular, had too few adverts, or were not observed. Zero-hop adverts are only heard by an observer in direct range, so "not observed" can also mean no observer nearby.
- **Click a bar** to list the nodes with that interval. **Close** hides the list again. The open bar is kept in the address (`bucket=`).
- Values outside what the firmware allows are marked "(outside the settable range)". The flood interval can be 3–168 h. The zero-hop interval can be 60–240 min in 2-minute steps, or 2 min on a new install.
- **Flood timer and zero-hop:** explains how the two timers affect each other.
- **By role** and **By region:** the same counts per role and per observer region. A node heard in two regions counts in both.
- **Outliers: very frequent adverts:** nodes that advertise faster than the firmware can be set to, or at the 2-minute default of a new install. **Why** gives the reason. If the site hides some nodes, a note says how many outliers are not listed.

Each node is estimated from its newest 20 flood and 20 zero-hop adverts, as on the node page. The distributions count only medium and high confidence estimates. The numbers are recomputed in the background.

## Scopes

A region scope limits how far a flood message travels. Only packets sent as TRANSPORT_FLOOD or TRANSPORT_DIRECT carry a scope. Plain FLOOD and DIRECT packets are always unscoped.

The tab has five views. Pick one with the buttons under **Scope Statistics**:

**Overview** (window **1h**, **24h** or **7d**):
- Cards: **Transport Total**, **Scoped**, **Unscoped** and **Unknown Scope** cover the window. **Regions Used**, **Bridge Repeaters**, **Nodes W/O Default Scope** and **Never Relaying Scope** are all-time.
- **Activity by Hour of Day:** a row per region, by hour of the day (UTC), added up over the window. Each row is shaded against its own busiest hour.
- **Channel Messages:** the same split for channel messages only.
- **Scope Adoption by Channel:** which channels use scopes. Filter with **All**, **Unencrypted** and **Encrypted**.
- **Region Breakdown & Trend** (fold-out): messages per region.

**Hop Depth** (same windows):
- Cards: **Scoped Median Hop**, **Unscoped Median Hop** and **Suggested flood.max.unscoped**.
- **Flood Containment: Scoped vs Unscoped Hop Depth:** how many hops packets travel, with and without a scope. If scoping works, scoped packets stop after fewer hops.
- **Median Hop Depth Over Time:** whether containment is getting better or worse. A gap in a line means no traffic of that kind.
- The suggested `flood.max.unscoped` is the 95th percentile of unscoped hop depth.

**Regions** (all-time, not limited to a window):
- **Scope Adoption by Area:** for each configured area, how many of its nodes support the region linked to it. An area with no linked region is listed with a note that it has none.
- **Region Utilization:** how many of the configured regions have been used, with the used and unused ones listed.
- **Repeaters by Region:** which repeaters relayed each region's traffic. A region carried by only one repeater depends on that one node.
- **Nodes Running This Region:** nodes whose own scope is that region.
- **Bridge Repeaters:** repeaters that relayed traffic for more than one region.

**Hygiene** (link: `#/analytics?tab=scopes&sub=hygiene`):
- **How messages are sent:** how channel and direct messages are sent: with which hash size, and with or without a scope. The line under the title sums up why it matters: a 1-byte prefix is shared by many nodes, so a larger hash means fewer mix-ups between nodes in a path, and a scope lets repeaters that are set up for it keep a message in its region.
  - A 2- or 3-byte hash only helps once most repeaters in your area run firmware 1.14 or newer: older repeaters silently drop messages sent with a 2- or 3-byte hash. Until then, the firmware FAQ advises keeping the default 1-byte hash, and to agree with your local mesh community when to switch. A companion's hash size is set in the MeshCore app under **Settings** › **Experimental Settings** (firmware 1.14 and app 1.41.0 or newer; MeshCore FAQ 3.9.3 and 3.9.6).
  - Two rows of buttons choose the messages: **All**, **Channel** or **Direct**, and the period: **24 h**, **7 days** or **30 days**. It opens on **All** and **7 days**. The address keeps the choice, as `htype=` (`channel`, `direct`) and `hwin=` (`24h`, `30d`), for example `#/analytics?tab=scopes&sub=hygiene&htype=channel&hwin=30d`. An address with another value shows the defaults.
  - Two numbers: **Sent with a 1-byte hash** and **Sent without a scope**, each as a share of all the chosen messages, with the other two periods under it for comparison. When the database holds less than a period, the number says how much it covers, for example "only 3.2 days of data".
  - One bar per hash size (1, 2 and 3 bytes). The full width of a bar is all the chosen messages, so the three bars add up. The text above a bar says the size's share of all messages, for example "2-byte · 80.4% of messages", and how many of its messages had no scope, for example "31.2% of them without a scope". Each bar is solid for the part with a scope and striped for the part without, as the legend says. A size with no messages in the period has no bar and says "no messages". Above the bars: the number of messages.
  - Messages with a hash size that could not be read are in no bar; a line under the bars says how many. Messages whose scope could not be read are in the part with a scope, which a line also says, and the legend then reads **With a scope (or unknown)**.
  - **All numbers** (closed at first) is the full table for the last **24 h**, **7 days** and **30 days**, for all messages and separately for channel messages and direct messages:
    - Rows: **Total**; **Sent with 1-byte hash**, **Sent with 2-byte hash** and **Sent with 3-byte hash**, each followed by **– of these, no scope (% of N-byte)**; then **No scope**. Each shows a count and a share. The marks are the same as the Channels page's "Sent with: N-byte" and "no scope".
    - The share of a hash size and of **No scope** is of all counted messages in the window. The share on an **– of these, no scope** row (its label ends in "% of 1-byte", "% of 2-byte" or "% of 3-byte") is of that hash size's messages, so the three sizes can be compared: for example, whether those who send with a 1-byte hash also leave out the scope more often. A size with no messages in a window shows "—" there.
    - 1-byte + 2-byte + 3-byte + **Hash size unknown** = **Total**.
    - **Hash size unknown** and **Scope unknown** appear only when there are such messages. They are never counted as a hash size or as no scope.
    - When the database holds less than a window, the column says how much it covers, for example "only 3.2 days of data".
  - **How this is counted** (closed at first) says what is counted and what each share is of.
  - A server older than this version does not send the 2-byte and 3-byte counts; the page then shows only the 1-byte bar and rows, with a line under the bar that says so.
  - Counted: channel and direct messages sent as flood, once per message, however many observers heard it. Channel messages this server cannot read count too, so the total can be higher than on the Channels page. A zero-hop flood counts too: the sender still chose a hash size.
  - Left out: direct-routed messages, which carry no scope by design. The note under the bars says how many.
  - A server can keep channel messages longer than other traffic; a note under the bars then says how long each is kept, and with **Channel** chosen the coverage is that of channel messages. A pause in the reception inside a period is not detected.
  - The counts are refreshed at most every 5 minutes, and the page asks again every minute; your choice and the open parts stay. On a large database the first count can take a while; the numbers appear when they are ready. If a count on the server fails, the previous result stays, with a note under the bars. If the page cannot reach the server at all, it says so instead of the numbers until the next minute's try succeeds.
- **Nodes Without a Default Scope:** nodes that never set a region in their own adverts.
  - Filter by role, and by **All**, **Domestic** or **Foreign**.
  - Search by name or key.
  - The list shows the most recently active first, up to 100.
- **Repeaters Never Relaying Any Scope:** repeaters and rooms that never carried a scoped packet. The busiest are listed first, because they matter most, up to 100. Filter with **All**, **Domestic** or **Foreign**.

**Scope Audit:** compares what nodes say they are set up for with the forwarding observers actually saw. It has three views:
- **Declarations:** repeaters with a confirmed declaration from an observer report.
  - Columns: **Repeater**, **Declaration / age**, **Declared scopes**, **Observed forwarding** and **Assessment**.
  - Search by name, public key or scope.
- **Transport:** every repeater seen forwarding flood traffic in the window, including repeaters never asked for a declaration.
  - Type a scope in **Scope** to see who was seen carrying it.
  - This view follows the Region filter.
- **Location:** every repeater and room with a position in Denmark, next to the scopes meshguide.dk recommends where it stands.
  - **Show** filters the list and **Sort by** orders it by **Postnummer** or **Name**.
  - It needs the Danish areas. The site can keep this list private (`scopeCheck.publicList: false`), and then the view says so.

The audit has **1h**, **24h** and **7d** buttons (not in the Location view), a **Refresh** button and **Previous** / **Next** pages. Its window is the same as the Overview and Hop Depth window: changing one changes the others. The global filters do not change it, except Region in the Transport view.

**How to read the audit:** "Not observed" or "Not seen carrying" a scope is never proof of a configuration fault. Quiet regions, observer coverage, hop limits and configuration changes can explain it. Evidence is incomplete when a declaration is older than 7 days or has no time, when a scope is unknown, or when a hop prefix is ambiguous. A node with no forwarding at all is shown as **No forwarding evidence**, never as consistent. Everything the audit shows is what observers heard, not a confirmed configuration.

**How much evidence a finding needs:** a declared scope is marked **not observed** only when at least two different packets carried that scope in the window and at least two were credited to the repeater. Otherwise the scope shows **not enough data**: a dashed, muted chip that is neither a finding nor a confirmation. A repeater credited with only one packet shows **Too little forwarding evidence**. **Unscoped forwarding without declared \*** also needs two different unscoped packets; with one, the row says it is below the minimum. Several observers hearing the same packet count as one packet. The tooltips on the chips say which rule applies. An unanswered node is not the same as one that answered with an empty list.

The tab updates every minute.

## Foreign Traffic

- **Foreign-Flagged Nodes:** nodes whose latest advert gave a position outside the site's [geographic filter](geofilter.md). The list fills only when the site has a geographic filter set. It shows 10 rows; **Show all N nodes** shows the rest.
- **Repeaters Relaying Unscoped Traffic:** repeaters and rooms that relayed plain FLOOD packets in the last 24 hours, busiest first.
  - Columns: **Repeater**, **Role**, **Unscoped Relays (24h)**, **Total Relays (24h)**, **% Unscoped**, and **Min Hops**, **Median Hops** and **Max Hops**.
  - **Show all N repeaters** lists them all.

Some unscoped traffic is normal: the firmware's `flood.max.unscoped` setting limits it rather than blocking it. A repeater with a much larger volume or share than the rest is worth a look.

The tab updates every minute.

## Wardriving

Coverage-mapping traffic on the `#wardriving` channel. The wardriving app's message carries an anonymous token, not the sender's position. What the site can see is who is active, which repeater first relayed each message, and which observers heard it.

Pick the window with **1h**, **24h** or **7d**.

A note at the top says that every list on the tab other than **Passive wardriving (discovery)** shows **active** wardriving only, messages on `#wardriving`: the cards, the chart, **Signal Quality Trends**, **Top Senders**, **Sessions**, **Entry Points**, **Coverage by Observer** and **GPS Sharing**. Passive wardriving sends no name, so it cannot be listed by person. Someone who switches between both modes is listed with their channel messages only.

- Cards: **Messages**, **Active Senders**, **Entry-Point Repeaters**, **Observers Reached**, **Avg SNR**, **Avg RSSI**, **Sessions** and **GPS Shared**.
- A chart of the number of messages over time.
- **Signal Quality Trends:** average SNR and RSSI over time, across all observers.
- **Top Senders:** senders by message count.
- **Sessions:** each sender's messages split into runs. A gap of more than 15 minutes starts a new session.
- **Entry Points:** the local repeater that first relayed each message.
- **Coverage by Observer:** which observers heard wardriving traffic. Observers sit at known places, so this is the reliable part of "how far did it reach".
  - An observer on the operator's `observerBlacklist` is not listed, here or among the observers that heard a sender's messages. The cards and totals still count what it heard.
- **GPS Sharing:** senders who chose to add their own position to the message.
- **Passive wardriving (discovery):** in passive mode the app sends a discovery request that repeaters nearby answer directly. Nobody forwards these packets, so only observers close to the wardriver hear them, and a low number does not prove there was little passive wardriving. A request has no name, so the section cannot show who is wardriving. Each request counts once, and each answer counts once per repeater, however many observers heard it. A tag heard more than 10 minutes after its request counts again: as a new request, or as a new answer when no new request was heard.
  - Cards: **Discovery requests**, **Answers**, **Observers**, **Repeaters** and **Probable fixed stations**, and a chart of requests and answers over time.
  - **Observers that heard requests** and **Repeaters that answered**. A repeater is named only when its key matches exactly one node that is not hidden; the other answers are counted in one **Not named** row.
  - **Probable fixed stations:** requests that the same observer heard with the same type filter at a steady interval for at least 3 hours. The interval is the gap that most other gaps agree with. A request counts when it lies within 3 % of a whole number of intervals after the last one, but always within at least 3 seconds, so for intervals under 100 seconds the allowed spread is wider than 3 %; a request off the beat is skipped, and a silence of more than 12 intervals ends the run. The run needs at least 10 requests and half of the ones expected over its length. Such requests are most likely a fixed station, not a wardriver, and are not counted above, nor are the answers to them. The 1h window is too short to tell, and says so.
  - A repeater can also send the same request itself when its owner asks it for its neighbours, so not every request is a wardriver.

**Click a sender's name** to list their messages.
- Columns: **Time**, **Path (path[0] first)**, **Heard By (SNR / RSSI)** and **Shared Position**.
- When there is enough data, buttons show the trail on the map: **View path on map**, **View approximate path via entry points** and **Compare shared position vs. entry point**.

The tab updates every minute.

## Bots

Shown only when the site has turned it on (`automaticSenders.enabled: true`). It lists, in one list, senders that answer commands and channel messages that arrive at a steady rhythm. The tab is called Bots, but no row says that its sender is one: a row says what was measured ("answers commands from 6 senders", "every 5 min"), not who sends.

**All**, **Answer commands** and **Steady rhythm** pick the list; the number on each counts its rows.

- **Answers commands.** A sender is listed when, in the last 7 days (UTC days, today included), it sent at least 10 readable messages, at least half of them came within 60 s after a command from another sender in the same channel, and those commands came from at least 4 different senders. A command starts with `/` or `!`, or its first word is a command word such as `ping` or `test` (at most 4 words), or its first word is the start of the answering sender's name, in letters and digits (a command addressed by name). How it is found gives the values in force. The row shows how many senders it answered (**16+** when the count is capped), its median answer time, its messages, its channels, and its airtime with repeats. The cell names two channels, each with the sender's share of that channel's readable messages, and **+N more** opens the whole list. The channel it wrote the most in is always shown. If its share is 25 % or more in any of the others, the one with the highest share takes the second place; otherwise the second busiest does. How fast a sender answers is shown, but it never decides.
- **Airtime with repeats.** A message's airtime is its LoRa time on air multiplied by the number of different repeaters we could identify in the paths the observers heard, as for **Relay Airtime Share** on [Overview](#overview). The sender's own transmission is not counted; **More** shows it apart (**for its own transmissions**). When the server counts repeats, the column is called **Airtime with repeats**. A sender with no repeater identified in its messages' paths shows the airtime of its own transmissions there instead, marked **own transmissions: no repeater identified**; **—** means no airtime is known. These numbers can be too high or too low: a packet no observer heard is missing, a repeater whose short prefix fits several repeaters counts only when its neighbours in the path show which one it is, and for a packet sent along a known route the repeaters still ahead in its path count, seen or not (when the same packet was also heard sent to the whole mesh, only the repeaters in those copies' paths count). A server without this count shows each message once, not its repeats, and says so under **How it is found**.
- **One row per exact sender name.** Messages carry no sender key, so a sender that changes its name starts a new row, and two senders with one name count as one row. A command addressed by name is matched on the start of the name, so two senders with one name also share those commands. A steady rhythm keyed by a sender name joins that name's row (**also posts every 5 min · running**, or **also posted every 5 min · stopped** with the time once that run has stopped; **Posts every 5 min** when it does not answer commands).
- **Tiles and charts.** How many senders answer commands; the share of readable messages, and of their airtime, that comes from the senders listed; and how many messages were on channels this site cannot read. Those are only counted: without the channel key there is no sender and no text, so nothing can be found there. **Messages per day** shows the senders listed (filled) against the other readable messages (outlined). **Share of readable messages** and **Share of the airtime with repeats** show, per UTC day, the part that comes from the senders listed, with both numbers in **Numbers** (such as **17 % (200 of 1,200)**); the airtime chart is missing on a server without the airtime with repeats. **Per hour of the day** is shifted by today's UTC offset, named in the title (such as **UTC+1**), when the site shows local times and the offset is whole hours, otherwise in UTC; days before a clock change had another offset. Each chart shows its highest value above the bars, and **Numbers** under it opens its values as a table.
- **More** on a sender shows what its answers follow (such as `/ping`, or **addressed by name**), the time from command to answer, its messages per day and per hour, its channels with their share, its steady rhythm and runs if it has one, and links to its newest packets.
- Hidden and blacklisted senders are never sent to the page, and the totals count only the senders shown.
- If the site has turned off this part (`automaticSenders.replyBots.enabled: false`), or the server is older, the tab says so and lists the steady rhythms only.

The tab fetches the list again every minute while it is shown, and not while the page is hidden. **Updated** says when the list shown was made; when a refresh fails, that line says so and the list stays. When the server has seen less than the 7 days, the coverage line and a sender's messages say since when instead. The rest of this section is about steady rhythms.

- **One row per sender, or per channel, first repeater and route.** On a channel decrypted here, a row is one sender name on that channel, whichever repeater relays each of its messages first. Where many repeaters hear a sender, which of them comes first changes from message to message, so the name is the steadier key. It stands under the channel (**from** and the name), unless the site hides it. Two senders with the same name on one channel count as one, so neither rhythm may be found; a sender that changes its name starts a new row, and one with a counter or a time in its name is never listed. Its first repeater, route and **heard directly** are those of the repeater that relayed most of its messages first since it was listed. On any other channel, a row is one channel hash, first repeater and route. The channel is its name only when a message was decrypted here; otherwise it is its hash, such as **hash 7F**. The first repeater is the prefix as heard, or **heard directly**. A repeater is named only when exactly one known repeater has that prefix and it is not hidden. On a channel not decrypted here, a sender whose messages carry a region code is marked **scoped** under its channel and gets its own row, so a scoped and an unscoped sender behind the same repeater are two rows, even when both run at the same time. A row marked **route unclear** holds messages that observers reported with different route headers, so it may be the same sender as a scoped or unscoped row next to it.
- **Runs.** A sender that falls silent for longer than the site's merge gap (6 hours by default) starts a new run. The row shows the newest run, a running one first; **Messages** counts every run, and **Since** is when the first of them began. **More** lists the earlier runs under it, newest first. Pick a run to see its rhythm, its typical size, the sender names in its decrypted messages (at most 3, or **No sender name**) and links to its newest packets.
- **Running** and **All** pick which rows are shown; the number on **Running** counts the senders that run now. A row is running while its newest run still keeps its rhythm; it stops after three missed messages or an hour of quiet.
- **How it is found** gives the rule in force: how many messages, the shortest and longest gap, and which channel hashes are left out (`#wardriving` by default, which has its own [Wardriving](#wardriving) tab; a line on the page links to it). A hash byte is shared by about 1 in 256 channel names, so other channels with that byte are left out too. A rhythm that drifts by more than a few seconds may not be found. On a channel not decrypted here, two senders behind the same repeater may not be found, nor may a sender that many repeaters hear first, as its first repeater then changes from message to message.
- **Seen since** says how far back the list goes. The list lives in the server's memory: a restart rebuilds it from the packets the server holds, so it never reaches further back than those. While it rebuilds, the tab says so, and a link to a run it has not rebuilt yet keeps that run in the address and says to reload in a minute to open it.

- **Running** and **All** appear under **Steady rhythm** (and on a page with steady rhythms only).

The filters do not apply. Links: `view=answers` or `view=steady` picks the list, `bot=<sender name>` opens that sender's row, `as=<run id>` opens the row holding that run, and `asstate=running` shows running rhythms only; an older link with `asstate=running` and no `view` opens **Steady rhythm**. A link to a row the list would hide shows it under **All** (or under **All** of **Steady rhythm** when it has stopped). The line on `#wardriving` links to the Wardriving tab and keeps the chosen time window (`window=`).

## Areas

Node health per [configured area](area-filter.md). The tab needs at least one area in the site's configuration. Without one, it says "No Areas are configured".

- **Node Density & Health by Area:** **Total**, **Active**, **Degraded / quiet**, **Silent** and the **Role Mix** for each area. It counts nodes with a real position inside the area. A node in a smaller area also counts in a larger area that contains it. The worst health comes first.
- **Cross-Area Bridge Nodes:** nodes whose neighbours reach into another area. Columns: **Node**, **Home Area**, **Cross-Area Edges**, **Other Areas Reached** and **Which Areas**.
- **Position-Fix Coverage Gaps by Area:** for each area, how many nodes have a **Real GPS Fix** and how many were placed by an estimate from their neighbours (**Estimated (via Neighbors)**, **% Estimated**). **View Estimated Nodes on Map** shows the estimated ones. When the site has turned position estimates off, this section says so instead.

Click a column header to sort. Long tables show 10 rows; **Show all** shows the rest. The filters do not apply. The tab updates every minute.

## Hardware

What the network runs on: ESP32 boards (WiFi, often observers), nRF52 boards (low power, often solar repeaters) and others. Hidden nodes are not counted. The filters do not apply.

- **Owner-confirmed stations:** the hardware owners gave in approved station details (see [Station details](antenna-height-claims.md#station-details)). Empty until the site accepts station details and some are approved.
- **Observers:** the model each observer reports, matched to the MeshCore device list. A node can be in both sections.

Each section has:
- a bar per role (**Repeaters**, **Room servers**, **Companions**, **Sensors**), split into **ESP32**, **nRF52**, **Other**, and **Not given** or **Model not in the list**;
- a **By device** table: **Device**, **Chip** and **Count**.

## Power cut

Which owner-confirmed stations keep running when the mains fails, from the power sources the owner gave. The site measures no consumption, so there is no runtime estimate. Hidden nodes are not counted. The filters do not apply.

| Class | Power sources |
|---|---|
| **Independent** | solar and battery |
| **Rides through** | mains and battery, no solar |
| **Battery only** | battery, no mains or solar |
| **Daylight only** | solar without a battery |
| **Goes down** | mains only |
| **Unknown** | no power sources given |

- A bar for **All stations**, and a bar per role.
- **Stations:** a table with **Station**, **Class**, **Battery** (Wh) and **Solar** (W), best class first.

The tab is empty until owners have approved station details with power sources. See the [owner guide](owner-guide.md#analytics-hardware-power-cut-and-owners).

## Owners

Shown only when the site has [owner accounts](configuration.md#owner-accounts) turned on. It shows who owns the repeaters and room servers, and how much of the network has an owner. Hidden nodes are not counted. The filters do not apply.

- **Summary cards:** **Owners**, **Listed owners**, **Nodes with an owner** and **Coverage**.
- **Owner list:** owners who chose to be listed, with the nodes they chose to show.
  - Sort with **Most nodes** or **Name**.
  - Each node is marked **Verified** or **Self-reported**.
  - An owner with many nodes shows a few; **Show all N nodes** shows the rest.
  - A long list is split into pages: **Previous** and **Next**.
  - **Add your own node** opens your account page.
- **Coverage:** the share of active repeaters and room servers with at least one owner.
  - With the Danish areas on, it also shows **Areas with an owner**, by **Kommune**, **Landsdel** or **Region**.
  - The fold-out table lists every area. **Show the N kommuner without an owner** adds the areas with no owner.
- **Station data** (fold-out): how many owned nodes show hardware, antenna, antenna height, power sources, TX power and approved photos.
- **Trends** (fold-out): links, coverage and station edits per day. A chart appears once it has 7 days of data.
- **More numbers** (fold-out): how links were proved, how they were made, owners per node, and the activity of the last 7 and 30 days.

To appear on the list, see [Your owner account](owner-account.md).

## Areas (DAGI)

Compares Danish municipalities (kommuner), landsdele, regions and postcodes, using the official boundaries. The numbers cover the whole network and the last 24 hours: the Region and Area filters and the time window do not apply. Pick an area with the **Denmark** filter above, or click one in the table or on the map.

**The picked area:**
- Cards for its nodes by role, how many are active and quiet, new nodes, observers, repeaters per 100 km², average hops, and packets heard and relayed in 24 hours.
- Click a card to list those nodes.
- Charts of the packets heard and relayed per hour.
- **Repeaters by packets passed on (24 h)** ranks repeaters by how many of their packets other repeaters carried onward (see [Area filter](area-filter.md)). The **Busiest Repeaters** table under Repeater Metrics ranks by non-advert packets relayed.
- **Seen relay airtime, at least** (a kommune only) lists its repeaters with at least 0.5% seen relay airtime in 24 hours, with minutes per day and how many observers saw each relay, and, for a repeater that is itself an observer, the airtime it reports. A lower bound: a repeater far from observers looks quiet (see [Area filter](area-filter.md)).
- **Digest for this area →** opens the network digest for it.
- **Badges in this area →** opens **Tools › Badges** searched for the area's name (see [Nodes](nodes.md#all-badges-tools--badges)).

**Compare:**
- Pick the level with **Region**, **Landsdel**, **Kommune** or **Postnummer**.
- The table shows nodes, repeaters, repeaters per 100 km², active nodes, observers, packets heard and relayed, hops and population. Click a column header to sort.
- **Gaps** shows **All areas**, or only areas with **No repeater** or **No observer**. It then adds the distance to the nearest repeater or observer.
- **Show map** colours each area by the sorted column.

**Links between areas** (the switch above the table, `view=links` in the link):
- Shows which landsdele have a radio link between a relay in one and a relay in the other, and names the pairs of regioner with one.
- Each row is a pair of landsdele: links, how often they were heard, and the busiest relay. Open it for the links themselves.
- Heard counts how often two relays were seen hearing each other. It is not the traffic carried.
- **Packets** next to each row are the real traffic: flood packets seen going from a relay in one landsdel straight to a relay in the other, each counted once however many observers heard it. Open a row to see how many went each way and which relay carried the most. A pair with packets but no counted link is listed too.
- A line above the rows says how many of the hops could be placed. Only hops with a 2- or 3-byte hash that fits one relay with a position count, between relays at most 120 km apart; 1-byte hashes never do.
- Buttons above the rows pick **All** pairs, **Links only** (links, no traffic) or **Traffic only** (traffic, no counted link) (`pairs=links-only` or `pairs=traffic-only` in the link).
- A relay here is a repeater or a room server seen as a uniquely identified hop in a flood path during the window. An advert alone does not qualify a room. The page labels these rooms and counts them separately from repeaters, including in separate networks. Repeater badges and area power totals still cover repeaters only.
- Only links between two relays with their own position count, heard at least 5 times and at most 120 km apart. Longer ones are listed as unlikely, and never counted.
- A picked kommune, landsdel or region gets a **Links to neighbouring kommuner** card (or landsdele, or regioner) under its overview.
- Under **Depends on**, that card lists the critical relays: those that every counted link from 3 or more other repeaters went through. A counted link here is also two relays next to each other in the flood paths of at least 5 packets. With few observers near, a second path may exist that nobody heard.

Notes under the table say how many nodes have no position, or are outside Denmark, and so count in no area. Postcodes have no density, because most are too small for a fair number.

On a phone, each row shows the area and the sorted value; pick the column with the **Sort** list.

[Area Filter › Analytics › Areas (DAGI)](area-filter.md#analytics--areas-dagi) has the full description.

## Prefix Tool

Helps you pick a hash prefix for a new repeater, or check an existing one. It answers "would this collide **if** we used this size?". For collisions actually seen in traffic, see [Hash Issues](#hash-issues).

- **Network Overview** (fold-out, closed at first: click its title): a **Total repeaters** card, and a card each for 1-, 2- and 3-byte prefixes. Each shows how many repeaters are set to that size and whether they have address conflicts, and, under **Theoretical**, how many would collide if every repeater used that size. **Show … →** lists the colliding prefixes. A recommended size follows the cards.
- **Check a Prefix:** type 2, 4 or 6 hex characters (1, 2 or 3 bytes), or paste a full public key, and click **Check** (or press Enter). The result lists the repeaters that share it; for a full key, at each of the three sizes.
- **Free first byte (2- and 3-byte prefixes).** A packet with a 1-byte hash carries only the first byte. So only those packets can mistake a repeater that shares it for yours. **Check** and **Generate** therefore also look at the first byte. With no place picked they look at every repeater in the list. With a place picked under **Near a place** they look at the repeaters in reach of it (by distance, or heard as neighbours) and those with no known position. The line in the result starts "The first byte XX is free too" or "The first byte XX is also used by 2 repeaters", and then says where and by whom. When only repeaters with no known distance share it, the line says that they are not judged. **Generate** picks a prefix with a free first byte when there is one. Otherwise it picks one of the least shared first bytes and says how many repeaters use it.
- **Generate Available Prefix:** pick **1-byte**, **2-byte (recommended)** or **3-byte** and click **Generate** for a prefix no node uses yet. **Try another** gives a new one. A link opens a web key generator with that prefix.
  - 00 and FF are never offered as a first byte. The repeater firmware treats them as reserved: when it makes a new key that starts with one of them, it makes another.
- The tool counts repeaters only. The Region, Area and Denmark filters apply: the counts, the check and the generator see only the repeaters inside them. With a Region filter on, the open Network Overview names the region. To check all repeaters, pick **All** in the Region filter. The Area control is hidden on this tab, so clear an area on another tab.

### Near a place

Only the repeaters that hear the same senders matter: a prefix shared with a repeater 300 km away costs nothing on the air, one shared with the repeater on the next roof does. **Near a place** (optional, the last card of the tab, under the generator) checks and generates against the repeaters within reach of a place, not against every repeater.

- **Node:** type a name or the start of a key and pick the node to stand next to. The list comes from the nodes the tab already has, so picking sends nothing to the server.
- **Reach (km):** the distance that counts as near. The default is 50 km, or this site's hop distance limit when that is smaller; the field says which. 50 km because, measured on 891 Danish repeaters, 95 % of the pairs with the same first byte that hear each other or a common neighbour lie within 50 km (77 % within 30 km, 99 % within 111 km). A reach in the address (`reach=`) is used instead. You can set up to 1,113 km. Press Enter or leave the field to apply it.
- **Clear place** goes back to the tool without a place.

A repeater counts as **in reach** when it is within the reach of the node, or within two hops of the node in the [Neighbor Graph](#neighbor-graph) (heard neighbours). This is distance or heard neighbours, not a radio calculation: a repeater inside the reach may not hear the place, and one outside may. Each repeater in the results says which of the two made it count, or how far away it is.

With a place:

- The card shows how many first bytes (of the 254 usable ones: 00 and FF are left out) are free near the place, next to how many are free across all repeaters the filters leave in. A first byte that only repeaters with no known position use is not counted as free, and the line says how many of those there are, for example "252 first bytes free near here · 1 more is held only by repeaters with no known position". For a picked node without a position it says "no known distance" instead. When there are none, that part is left out. **How it is judged** opens the rules in use and the counts of repeaters in reach, outside reach and with no position known.
- **Check a Prefix** says that it checked near the place, and lists every repeater that uses the prefix, in three groups: **Within reach**, **Outside reach, nearest first**, and **No position known**. The prefix is **Free near here** when no repeater in reach uses it and none with an unknown distance does. When only repeaters with no known distance use it, it says **Not judged** instead. A distance right at the limit is shown with a decimal, so a repeater outside a reach of 11 km reads 11.1 km, not 11 km.
- **Generate Available Prefix** offers a 1-, 2- or 3-byte prefix that no repeater in reach uses, and lists the repeaters further away that use it. 00 and FF are still never offered, and the count says how many of the usable prefixes are free near the place. When none is free, it suggests a smaller reach only when that could help.
- A repeater with no position is never called near or far by distance. It counts as in reach only when it is a heard neighbour. Otherwise it is listed apart, and the generator does not offer its prefix, because its distance is not known.
- The picked node is part of the place: a picked repeater counts as in reach itself, with or without a position.
- The Region, Area and Denmark filters still apply: the place is checked against the repeaters inside them. A node the filters leave out cannot be picked.
- When the picked node has no position, only heard neighbours count: the reach field is off, and the other repeaters are listed as **not judged** (the generator leaves their prefixes out). If the neighbour graph cannot be loaded either, nothing near the node can be judged, and the tool answers as without a place. For a node with a position, a graph that cannot be loaded leaves only distance.
- A generated prefix that is still free stays on screen when you change the reach or the place.

The place is part of the address: `&near=<public key>` for a node and `&reach=50` for a reach of 50 km. A point can be given as `&at=55.676,12.568`. It is rounded to three decimals (about 100 m) as soon as the tab opens, even if loading then fails, and it is never sent to the server. The tool has no map to pick a point on yet.

You can link straight to a check with `#/analytics?tab=prefix-tool&prefix=A3F1`, or to a generated prefix with `&generate=2`.

The hash size is set in each node's firmware settings.

## On a phone

- Open the page with **More** in the bottom bar.
- The filters wrap onto several lines, and the tab row scrolls sideways.
- Wide tables scroll sideways inside their own box. The page itself does not scroll sideways.
- Charts shrink to the screen width.
- **Propagation:** the map is behind a **Show map** button. **Show on map** opens it. One finger scrolls the page past the map; zoom with the + and − buttons.
- **Areas (DAGI):** each row in the compare table is reduced to the area and the sorted value.
- **Requests:** **Nodes asked**, **Senders**, **By flood** and **Airtime a day** are left out; every other column stays. A link to a sort by one of these columns opens in the default order.
- **Airtime:** every column stays, also **Airtime a day**; long names wrap inside their cell.
