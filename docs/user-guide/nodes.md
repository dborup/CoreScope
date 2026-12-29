# Nodes

The Nodes page lists every node this site has heard: repeaters, rooms, companions and sensors. Click a node to see its details in a side pane, or open its full node page.

## The list

The top of the page holds:

- **Search** ("Search by name or pubkey prefix…"): filters as you type. It matches part of a name or the start of a public key.
- **Role counts**: one coloured pill each for **Repeaters**, **Rooms**, **Companions** and **Sensors**.
- **Export JSON (N)**: downloads the nodes you see, in the order you see them, as a contacts file for the MeshCore companion app. Only nodes with a name, a valid public key, a known role and a position (not 0,0) can be exported, so N can be smaller than the number of rows. With nothing to export the button is disabled.
- **Region filter**: shows only nodes heard by observers in the chosen regions. It works as on the [Channels](channels.md#region-filter) page, and the choice is shared between pages. Unlike on Channels, the Nodes address only carries `?region=` when you opened the page from a link that has it; your changes then update it.
- **Area and Danish area filters**, when the site has them: see [Area Filter](area-filter.md) and [Danish areas](area-filter.md#danish-areas-dagi).

Below that:

- **Role tabs**: **All**, **Repeaters**, **Rooms**, **Companions**, **Sensors**.
- **Status**: **All**, **Active**, **Stale** (see [Status](#status)).
- **All / Domestic / Foreign**: **Domestic** keeps nodes inside the site's geographic filter, plus nodes without a position. **Foreign** keeps the nodes outside it. On a site without a geographic filter every node counts as domestic.
- **Last Heard**: only nodes heard within the chosen time, from **1 hour** to **30 days**. **Last Heard: Any** shows all.

The table columns are **Name**, **Public Key**, **Role**, **Scope** (the region scope the node itself uses), **Last Seen**, **First Seen** and **Adverts** (how many adverts it sent). In a browser window 1280 px wide or less, **Role** and **Adverts** are hidden. At 1024 px or less, **Public Key**, **Scope** and **First Seen** are hidden too. A **+N hidden** button on the header shows them again, and **hide** collapses them.

Click a column header to sort, and click it again to reverse the order. The sort is remembered in your browser. The default is **Last Seen**, newest first.

Your own nodes (the ones you claimed under My Mesh on the Home page) and your favourites always come first, in that order. Click the ☆ at the start of a row to add a node to your favourites; claimed nodes are added automatically. The ★ button in the top bar lists your favourites.

A row can also carry badges after the name, for example **No Clock** (the node's clock is not set; see [Clock skew](#clock-skew)).

### Status

The status is **Active** or **Stale**:

| Status | Meaning |
|---|---|
| **Active** | The node showed activity recently, such as an advert, or a relayed hop that points to it with certainty. |
| **Stale** | No activity for longer than the limit for its role. |

The limit is 72 hours for repeaters and rooms and 24 hours for companions and sensors, unless the operator changed `healthThresholds.infraSilentHours` or `healthThresholds.nodeSilentHours` (see [Health thresholds](configuration.md#health-thresholds)). Hover over the status to see the exact limit and why a node may be stale. Companions only advertise when their user does something, so a stale companion is often normal.

### Links to the list

The page address keeps the role tab, the search and the sort, for example `#/nodes?tab=repeater&search=repeater&sort=name:asc`. Copy it to share the same view.

## The side pane

Click a row to open the side pane. From 1024 px wide it opens on the right of the list; between 641 and 1023 px it slides in over the list. The address gets `node=<public key>` added, for example `#/nodes?tab=repeater&node=<public key>`, so a reload or a shared link opens the same pane. The **×** closes it.

The pane shows a short version of the [node page](#the-node-page): the name and badges, the status with its last activity, a map (when the node has a position) and a QR code, the public key with **Copy URL**, an **Overview** of the main facts, **Recent Adverts**, **Heard By** (when an observer heard it), **Neighbors**, **Paths Through This Node** and, when known, its clock skew.

Three buttons at the top go further: **Details** opens the full node page, **Analytics** the node's charts and **Reach** the node's links map.

At 640 px wide or less (a phone) there is no side pane: tapping a row opens the full node page.

## The node page

The node page (`#/nodes/<public key>`) has everything CoreScope knows about one node. A link with only the first 8 characters of the key works too, as long as no other node starts with them.

### Header

From the top: the node's name (with the **Verified owner** or **Owner** badge when someone owns it, see the [Owner guide](owner-guide.md)), the repeater badges described below, the role and status badges, the public key and the buttons.

The role and status badges:

- The **role** (REPEATER, ROOM, COMPANION, SENSOR).
- Its **hash prefix**: the first bytes of its public key, as they appear in packet paths.
- **Multibyte: N-byte** when it uses a path hash of 2 or 3 bytes.
- **Recommended: 2- or 3-byte path hash** when it uses 1 byte. Hover for how to change it.
- **variable hash size** when its adverts were seen with different sizes. The link jumps to its adverts.
- Its status, **Active** or **Stale**.

A repeater can also have **badges** that say what it means for the mesh around it. Each one says in a plain sentence what it is based on, and a tap on it opens the area on the **Areas (DAGI)** tab:

- **Links Nordjylland and Midtjylland**: of the packets that crossed between two regions (or two landsdele), this repeater carried the most. The sentence gives its share and the period counted. When it also carries the most traffic between other pairs, the sentence names them with its share of each. Only pairs with at least 100 packets count.
- **Main hub in Aalborg**: more of the mesh's shortest routes go through it than through any other repeater in its kommune, clearly ahead of the next one.
- **Key relay in Aalborg** goes to the repeater in the kommune with the most packets passed on by other repeaters in the last 24 hours. It needs at least 50 such packets and at least 3 active repeaters in the kommune. While the holder stays in the top five, the leader must be at least 10% ahead on two consecutive checks to take the badge.
- **41 repeaters depend on it**: those repeaters have their only known link to the rest of the mesh through this one. That is not a prize: a second path would help there.
- **Keeps far floods out**: over the last 7 days, the repeater was seen passing on unscoped floods (packets without a region scope) only from nearby, while its neighbours passed on ones from further out near it. "Only up to hop 3": none from further out, though it still passed on scoped floods from that far. "No unscoped flood seen; neighbours passed on 4,906": scoped floods only. From the share of each such neighbour's scoped floods from as far out or further that it was seen taking straight from it, at least 10 of the unscoped ones would be expected, so a neighbour it hears only weakly adds little, and a hop limit that stops all floods alike does not earn it. A repeater that has the badge keeps it down to 8, so it does not come and go from hour to hour. A changed hop (for example a new unscoped flood from further out), hiding it or a server restart ends that at once: it then needs 10 again. A repeater that passed on only a few unscoped floods from nearby can still get "Only up to hop 3" when it passed on at least 30 scoped floods, from any hop. It is an estimate, not proof, and says what was seen, not its settings. Whatever the reason (a setting, the terrain, reception), it is not a prize and not a fault. Only 2- and 3-byte path hashes count, a short hash two nodes hold counts for nobody, and hidden repeaters are left out. The badge says how many hours the server holds; with fewer than 23 nobody gets it, and a server that could not load its history shows none until it has listened for 23 hours. Counted once an hour, so a neighbour hidden since the last count can still count for up to an hour. A repeater counts as active when it was heard within about an hour either side.

The line below the badges also appears on repeaters without a badge. **Relayed** counts resolved packets including adverts, as on Areas. **Last Relayed** in the overview counts non-advert relays. For **Key relay**, another hop must follow the repeater on a flood path with two- or three-byte hops. The two numbers below the badges cover the same 24 hours and only routes that reached an observer. The overview updates separately. The line waits for the first traffic calculation.

Badges follow the measured traffic and need no owner link. After a server restart, Key relay and Main hub appear once the server has loaded all its packets and counted them. They sit right under the name, on the node page, in the side pane and in the panel that slides in; on a phone and in the side pane, tap them to read what they mean. My Mesh shows the same badges on a repeater's card, on one line; tap it to read them.

When node previews are enabled, the preview image for a shared repeater link shows the same badge labels as the node page, such as **Key relay in Aalborg**. A badge still waiting for its data is left out. A messaging app may keep an older preview.

#### All badges: Tools › Badges

**Tools › Fun › Badges** (`#/tools/badges`) lists every repeater that holds a badge, one short card each: its name (a tap opens the node page) and one row per badge with its label and the number behind it, such as **Main hub in Vejle** and "Bridge score 20.7%". **Why?** at the bottom of a card opens the full sentences and the links to the Areas (DAGI) tab. A repeater that links several pairs of areas says "+1 more pair" in its row, and **Why?** names them.

- The buttons **All**, **Links**, **Main hub**, **Key relay**, **Depend on it** and **Firewall** show one kind. **Firewall** is the **Keeps far floods out** badge; it is missing when the server does not count it. Their numbers count all cards, whatever you search for.
- The search field finds a repeater by its name or by the name of an area in its badges, such as `Vejle`. Upper and lower case do not matter, æ, ø and å included.
- The repeaters with the most badges come first, then by name. **Depend on it** does not count here and is drawn in the warning colour: it is not a prize, it says that a second path is missing. **Firewall** does not count either: it says what was seen, not a prize and not a fault.
- The button you chose and the search text are in the address (`#/tools/badges?kind=busiest&q=Vejle`), so you can share or bookmark the view.
- **How a repeater gets a badge**, at the bottom, gives the rules and the period each badge is measured over.
- On the **Areas (DAGI)** tab, **Badges in this area →** opens the page searched for the area's name.

When the server has badges switched off, or no repeater holds one, the page says so in one sentence. When the badges cannot be loaded, **Try again** asks once more.

Under the full public key are the buttons **Copy URL**, **Copy short URL** (an 8-character link that is easier to send over the mesh; when **Copy URL** gives a link with a preview card, so does this one, as `/p?node=` and the first 8 characters of the key), **Analytics**, **Reach** and **Observer →** (the same device's page as an observer). If two nodes share the name, "Also known as" links to the others.

On a repeater or room server with no owner, the last line of the header, under a thin line, is **Is this your node? Claim it** (only when the site has accounts turned on). It opens the claim steps on your account page.

Next comes a map with the node's position (when it has one), and a QR code that adds the node as a contact in the MeshCore app. When CoreScope estimated a position from its neighbours, the map shows that too, with a dashed marker.

### Overview

The table under the map can hold:

| Row | Meaning |
|---|---|
| **Status** | Active or Stale, with when the node was last active. |
| **Last Heard (advert)** | When its last advert was heard. |
| **Last Relayed** | Repeaters and rooms: when it last relayed a packet, and how many in the last hour and 24 hours. Only hops that point to this node with certainty count. |
| **Traffic share** | Repeaters and rooms: the share of all non-advert traffic in memory that passed through this node, with a label from **Critical** to **Redundant**. |
| **Bridge score** | Repeaters and rooms: how often this node lies on the shortest path between two other nodes, from 0 to 100 %, labelled **Critical bridge**, **Important**, **Some role**, **Marginal** or **No bridge role**. A high bridge score with a low traffic share means a quiet node the mesh still depends on. |
| **Own scope** | The node's own region scope, when reported or supported by packet evidence. A green check means the node confirmed it itself. |
| **Transported scopes** | Repeaters and rooms: supported region names on traffic it has relayed for others. A name appears after three retained transmissions across the site, or if a node has reported it in its configured scope list. One received copy per observer is still one transmission. |
| **Configured scope** | The scopes the node reported as configured, when an observer asked it. |
| **First Seen** | When this site first heard it. |
| **Total Packets** | How many packets involve this node; hover the ⓘ for what counts. |
| **Packets Today**, **Avg Hops** | Today's packets, and the average number of hops its packets took. |
| **Location** / **Neighbor Estimate** | The position it advertises, and the position estimated from its neighbours, with the distance between them. |
| **Place** | On sites with the Danish areas on: the postnummer and kommune of the position it advertises, for example "8600 Silkeborg · Silkeborg Kommune". Tap the postnummer to list the nodes in it (the [Danish area filter](area-filter.md#danish-areas-dagi)). A node on a pier or in a harbour up to 250 m off the coast gets the nearest kommune and, if one of that kommune is as near, its postnummer, as the area filter counts it. It is not shown for a node abroad or further out at sea, for a position given with only one decimal (about 5 km), or for a position estimated from neighbours. Also in the side panel. |
| **Hash Prefix** | Its prefix and size, with a warning when the size varies. |
| **Prefix shared** | Repeaters only, and only when it applies: another repeater has the same first key byte and hears the same nodes, for example "Shares the 1-byte prefix 49 with Bravo: 1.0 km away · 8 neighbours in common · neighbours of each other. On 2-byte paths the two are told apart." On a 1-byte path a hop through one reads the same as a hop through the other, and both forward a packet meant for that prefix. A second line does the same for the first two bytes. Both repeaters are in the [Collision Risk](analytics.md#hash-issues) list for that size: their hash size is known, and on the 2-byte line both use 2 or 3 bytes. A room server is left out, as there: it does not forward packets unless its owner turns that on. "Hears the same nodes" means the two have a first-hop neighbour in common, or are each other's neighbour, in the links the server stores from the packets, as [Collision Risk](analytics.md#hash-issues) counts them (unambiguous links only, none it had to guess). This can differ from the node's Neighbors table, which is built by other rules. With several such nodes, the line names the one with the most neighbours in common, then the nearest, and links the others ("and 2 more") to [Analytics › Hash Issues](analytics.md#hash-issues). Hidden and blacklisted nodes are neither named nor counted, and neither are neighbours that are hidden. Also in the side pane. The line is worked out with the Hash Issues analytics, in the background, so it can lag a few minutes behind. |

### Owners and antenna

For repeaters and rooms, two optional cards can follow:

- **Owners**: how many verified owners the node has. Only shown when the site has accounts turned on and at least one owner proved control of the node. See the [Owner guide](owner-guide.md).
- **Antenna**: the node's antenna details. Shown on every repeater and room page whenever the site has antenna height claims turned on, whether or not an owner took part. See [Antenna height claims](antenna-height-claims.md).

### Requests from the mesh

On repeater, room server and sensor pages (and in the narrow-screen slide-over), this public section shows how often the node is asked for something over the mesh, such as its status, telemetry or neighbours. The first line gives the requests per day and the total for the period. Below it are the logins and similar requests and the answers per day, the share of requests sent by flood (across the whole mesh instead of along a known route) and the estimated airtime per day. A node with at least 10 requests a day is also compared with the visible repeaters: the line gives the percentage with fewer requests.

These are counts by the first two characters of a key, the *prefix*, not authenticated counts for individual nodes. If other nodes share the node's prefix, the section says so, and **How is this counted?** lists the visible ones. Airtime covers the observed requests and their relays with the configured LoRa preset, not every transmission on the mesh. Requests that no observer heard are not counted.

When other nodes share the prefix and the routes say something about which of them was asked, the first line gives the prefix's count instead, for example "2,500 requests to prefix 86 in the last 2 days (1,250 a day), shared by 16 known nodes." The line under it splits those requests into three groups, the biggest first:

- **Probably went to another node**: the request's route ends at a repeater that is a known neighbour of another node with the prefix and not of this one. This node is only ruled out once it was first heard at least a week ago and has at least 3 known neighbours, heard at least 20 times in all.
- **Could have been for this node**: the route ends at a repeater that is a known neighbour of this node.
- **The route does not tell**: everything else. That includes every request sent by flood or heard only on its last leg, which is often about half of them.

A request sent along a known route carries the repeaters still ahead of it, so the last of them is next to the receiver. Each request is judged by its own route only, and a last repeater that could be more than one node does not count. The known neighbours are the links heard lately, so this is a best guess, never proof: a node that has moved can be judged wrong. The comparison then reads "Prefix 86 is asked more often than the prefixes of 97% of the repeaters here", and the other numbers in the section are for the whole prefix too.

**Logins and similar** counts every anonymous request, because its kind is encrypted: a login that fails and a question for a repeater's regions, owner or clock look the same as a login that works. Such a request carries the sender's full key but only the receiver's prefix, so when several nodes share the prefix, which one it was meant for is not certain.

If the server has not counted the whole period, a line says how many of its hours are fully counted, or that the server could not confirm it. An hour counts when the server loaded it at startup with a verified start, or starts after the server did (the hour it started in does not count). The daily numbers always divide by the full period, so they are probably too low until it is covered.

**Who asks** lists up to ten sender prefixes, with the number of requests from each. Where a sender asks at least 100 times a day (the site can change this limit with `listRequestersFromPerDay`), the whole period is counted, and the prefix matches a login that came before its requests, the server adds a probable name and daily numbers; a known exit links to its observer page. The name is a best guess, never proof. When several logged-in nodes share a prefix, the visible ones are named and the count belongs to them together. A client that stays logged in can send requests without a login in the period, so many rows show only a prefix and a count. Names are left out while the period is only partly counted or the list may be incomplete.

Use the **Link to section** link (or `#/nodes/<public key>?section=node-requests`) to share this section. The section is absent when the site's request statistics are disabled.

To compare the whole mesh, use [Analytics › Requests](analytics.md#requests).

### Recent Adverts

The adverts this node sent, newest first. The counts show how many were heard in the last 24 hours and 7 days, per kind of route:

- **Flood**: relayed across the mesh.
- **Zero-hop**: sent only to nodes in direct range.
- **Mixed**: the same advert was seen both ways.

The tabs **All**, **Flood**, **Zero-hop** and **Mixed** (and **Unknown**, when some adverts have no known route) filter the list. Under the counts, CoreScope estimates how often the node sends flood and zero-hop adverts; with too few adverts it says so. Each advert says which observer heard it ("via <observer>"), and **Analyze →** opens it on the Packets page.

### Heard By

The observers that heard this node, in two groups (the section is hidden when no observer heard it):

- **Heard directly**: observers that received this node's own transmission over the air. Only adverts can prove that, so the list may be short. SNR and RSSI here are this node's signal.
- **Heard via relay**: observers that saw traffic from, to or through this node, but not its own transmission. They show only a packet count.

An empty **Heard directly** list means there is no proof yet, not that the node is out of range. Hover the ⓘ next to each heading for the exact rules.

### Neighbors

The nodes this node exchanges packets with directly, worked out from the paths of packets over time. The columns:

| Column | Meaning |
|---|---|
| **Neighbor**, **Role** | The neighbouring node. A link that could not be tied to one node shows its hash prefix instead: **ambiguous: N possible** when the prefix matches several known nodes (click it to list them, each linked to its node page; when only one of them may be shown, it reads **ambiguous** with no number), or **unknown node** when it matches no node that is shown. |
| **Score** | How strong the link is; hover for the observations behind it and the average SNR. |
| **Obs** | How many times the link was seen. |
| **Last Seen** | When it was last seen. |
| **Distance** | Between the two nodes, when both have a position. |
| **Conf** | The confidence of the link, as a coloured dot: red (low) means the link was seen only once, and not through a 3-byte hash prefix; green (high) needs either at least three sightings plus a score of 0.5 or more, or enough sightings weighted by hash prefix size (for example three through 3-byte prefixes, four through 2-byte prefixes, or six whose prefix size is unknown); yellow (medium) is everything in between. A warning sign instead of a dot means the link is ambiguous: its hash prefix matches more than one node, so the neighbour may be a different node. Hover the mark for its label. |

**Map** opens the neighbour on the map. In the side pane a long list shows its first 5 rows, with **Show N more** for the rest.

**Weak links are hidden at first.** An ambiguous or unknown link that was seen at most twice is often a damaged packet rather than a real neighbour, so it is left out of the list. A link to a known node is always shown, however rarely it was seen. When links are hidden, the heading counts both, for example **Neighbors (8 of 55)**, and a line under the list says how many weak links are hidden and of which kind (ambiguous or unknown). **Include 47 weak** brings them back, and **Hide 47 weak** hides them again. When every link is weak, the list says so instead of looking empty.

Showing all links adds `neighbors=all` to the page address, so a link to the page or the side pane keeps that view, for example `#/nodes/<public key>?section=node-neighbors&neighbors=all`.

### Paths Through This Node

The routes that packets took through this node, with how often each was seen and when last, and **View example packet →**. The **Path symbols** legend explains the marks on a hop, such as a warning when a hop's name is a best guess.

### Where this node's traffic goes

A closed card under **Paths Through This Node**. Open it to see which repeaters the packets this node sent or relayed went on through, in the last **24 h** or **7 d**. It works like [Repeaters your traffic depends on](owner-guide.md#repeaters-your-traffic-depends-on) on an observer's page, in the other direction: **Only way out (all copies went on through it)**, **Only way out, below the rule**, **Carried (had alternatives)** and the unnamed hops.

- *Sent* counts only the node's own adverts: its other packets cannot be told apart from anyone else's.
- A relayed copy counts only when its hash names this node without doubt. A line says how many copies were left out because the node could not be named on them (another route, or a hash it shares).
- Packets heard only on direct routes are left out too, and a line says how many.

The card asks the server only when you open it. Opening it adds `section=relays` to the address, and the 7-day window adds `relays=7d`.

### Telemetry

Only on sites with background telemetry on, and only for a repeater whose owner turned it on (see [Remote access to your repeater](owner-guide.md#background-telemetry)). It says when the last reading came, how often the repeater is asked and through which observer, and shows tiles with the newest readings, such as battery, **Transmit airtime** and **Uptime**. Under them: the firmware version (with a warning when it is too old to answer), its clock (with a warning when it is more than 10 minutes off, or when forwarding is turned off) and **Hears directly (measured by the repeater itself)**. **No readings yet.** means nothing has come back so far.

**All graphs →** opens the Telemetry view (`#/nodes/<public key>/telemetry`): graphs for **Power**, **Load**, **Radio environment**, **Traffic** and **Errors**. Pick the period with **24 h**, **7 d** (the default), **30 d**, **90 d**, **180 d**, **365 d** or **All**, and move it with **Earlier**, **Later** and **Now**. **The readings as a table** holds the same values as numbers. The colours are in Customize › Theme.

### Clock skew

How far the node's clock is off, over time, when the node has sent timestamps. **No Clock** means its clock was never set.

### Recommended scopes

On sites with the Danish areas on: for repeaters and rooms with a position, the region scopes that meshguide.dk recommends for that place, next to the scopes the node uses. This is information only.

### Affinity Debug

A technical card about how neighbour links were worked out. It only appears when the operator turned it on (`debugAffinity`), or in a browser where the local storage key `meshcore-affinity-debug` is set to `true`.

### Links to a section

Add `?section=` to a node page link to open the page scrolled to one section:

| Section | Link ending |
|---|---|
| Overview | `?section=node-stats` |
| Recent Adverts | `?section=node-packets` |
| Heard By | `?section=node-observers` |
| Neighbors | `?section=node-neighbors` |
| Paths Through This Node | `?section=fullPathsSection` |
| Clock skew | `?section=node-clock-skew` |
| Owners | `?section=node-owners` |
| Antenna | `?section=node-antenna` |
| Recommended scopes | `?section=node-scope-check` |
| Where this node's traffic goes | `?section=relays` |
| Telemetry | `?section=node-telemetry` |
| Remote access | `?section=node-remote` |

For example `#/nodes/<public key>?section=node-neighbors`. A section the node does not have is ignored. `?adverts=flood`, `?adverts=zero_hop`, `?adverts=mixed` or `?adverts=unknown` opens the Recent Adverts tab of that name, when that tab is there.

### A node that is not listed

A link to a node that no longer advertises shows **Inactive node**: when its last advert was heard, and that nodes without an advert inside the retention window leave the list until they advertise again. A device that only uploads as an observer shows **No node record**, with a link to its observer page.

### Probably replaced hardware

When a station gets new hardware, it usually gets a new key, so it shows up as a new node and the old one goes quiet. The node page, the side pane and the **Inactive node** page then show a note. On the old key it reads **Probably replaced by** and a link to the new key; on the new key, **Probably replaced** and a link to the old one. Both give the date the new key was first heard. The note gives the rule: the same name and role, positions within 100 m of each other, the old key not heard for at least 3 days, and the new key first heard within 24 hours of when the old key was last heard. It also says the owner has not confirmed it.

It is a guess from the data, not a link the owner made. To keep wrong guesses out, the site names a pair only when nothing else fits:

- both keys have a position, and the old key is a repeater or room server, or uploads as an observer. A companion advertises only when its user asks, so a quiet companion may still be in use;
- the two keys did not send at the same time;
- each key has exactly one possible partner. A common name with several keys at one site gives no note;
- neither key is hidden.

Three keys in a row (a → b → c) give two notes, a → b and b → c. The limits are fixed on the server for now.

## Analytics and Reach

- **Analytics** (`#/nodes/<public key>/analytics`) has charts for one node, such as its signal over time, its activity by hour and its hop counts.
- **Reach** (`#/nodes/<public key>/reach`) has a map of the node's radio links in both directions and a table of them.
  - Reach scans at most 200,000 observations for the chosen period. When it reaches that limit it says **Partial results.**: the counts cover only the observations scanned, other links or the reverse direction of a one-way link may be missing, and for a period longer than a day it suggests a shorter one. The all-time neighbour count and rank come from a separate snapshot and are not cut.

## Tips

- Sort by **Last Seen** to find the most recently active nodes, or by **First Seen** to find new ones.
- Compare **Traffic share** and **Bridge score** to find repeaters that matter more than their traffic suggests.
- Send a node to someone with **Copy short URL**; it is short enough for a mesh message. The same button on a **My Mesh** card gives the same link. Pasted into a chat, it shows the node's card when node sharing is on and the node is a repeater, room or sensor. If another node's key starts with the same 8 characters, the link opens a page that says so, and the chat shows the site's own card.
