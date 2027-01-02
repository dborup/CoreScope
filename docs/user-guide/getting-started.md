# Getting Started

## What is CoreScope?

CoreScope is a web-based analyzer for **MeshCore LoRa mesh networks**. It shows you every node, packet, and signal path in your mesh — in real time.

Use it to see whether your own nodes are heard, find out what the mesh looks like where you live, read channel messages, and understand how your mesh is performing.

This guide is for visitors. To run your own CoreScope server, see [Running your own instance](#running-your-own-instance).

## Your first visit

The first time you open the site, Home asks **How familiar are you with MeshCore?**

- **I’m new** shows setup guides and tips on Home, under **Getting on the mesh**. The site's operator can set these steps and the FAQ.
- **I know what I’m doing** shows just the analyzer, without the guides.

Your answer is kept in this browser. To change it later, use the link at the bottom of Home: **Hide guides** or **Show new user tips**.

## Home

### Claim your nodes

Type a node's name or public key in the search box. Each match has a **+ Claim** button: click it to add the node to **My Mesh**. A node you have claimed shows **Mine**.

Once you have claimed a node, the heading changes to **My Mesh** and each node gets a card. Your list is kept in this browser. If the site offers [owner accounts](owner-account.md) and you sign in, the list follows your account instead.

### The My Mesh cards

On **Overview**, use **Find a node** to match any part of a name or public key in your list. **Sort by** defaults to **My order**, the saved order within each group. You can also sort by attention, name, last heard, or score (lowest first). The filter and any non-default sort stay in the page address; **Show all nodes** clears a search with no matches. On a phone, tap the compact row to open the full card.

Each card shows:

- **Status**: **Active**, **Degraded** or **Silent**, with how long ago the node was heard. Companions and sensors are not expected to transmit all the time, so they show **Quiet** instead of Degraded.
- **All traffic · 24 h**, **Direct observers** and **Direct SNR**.
- **Heard directly by**: the observers that heard the node without a relay in between, and how many heard it via a relay.
- **Status evidence**, a folded list: when the node last sent an advert and last relayed, the 24-hour window, the change against the day before, and its hops.
- For a repeater: its observed advert intervals, **Zero-hop** and **Flood**. These are estimates from received adverts, not the node's settings. **Route classes provisional** means the split between the two may still change.
- For a repeater or room server, on a site with recommended advert settings: an **Advert settings** line that says whether the intervals differ from what the site recommends.
- A bar chart of the node's transmissions over the last 24 hours.
- Buttons: **Node page →**, **Full health →** and **View packets →**. A node that is also an observer has an **Observer page →** button too.

The **×** on a card removes the node from My Mesh.

Customize → Display → **My Mesh (Home)** sets the view Home opens with, whether the map panel starts open, the List's trend windows and when a skewed clock or a low observer score is marked in the List. See [Customization](customization.md).

### Full health

Click a desktop card, or choose **Full health →** on an open card, to open the node's health below the cards. It adds **Last seen**, **Avg observed path length** (in hops), the observers that heard it via a relay, a small map when the node has a position, and **Recent Activity**: the node's latest packets. Click a packet there to see its **Packet Journey**, from the sender to the observer that heard it.

### Network stats

Home also shows totals for the whole network: **Packets stored**, **Nodes**, **Observers** and **Receptions 24h**.

## Find your area

Some words on this page are Danish. A **postnummer** is a Danish postcode. A **kommune** is a Danish municipality.

On a site that has the Danish areas turned on, Home has a **Find your area** box. It is on the first screen too, above the question about how familiar you are with MeshCore, so you can look up your area before you answer. Type a four-digit postnummer (for example 8000) or the name of a kommune or a town (for example Roskilde) in **Postnummer or kommune**, and click **Find**.

- A name is matched in your browser; nothing is sent until one area is found. Case does not matter, æ, ø and å can be typed as ae, oe and aa, and when that finds nothing, as o and a ("Kobenhavn", "Arhus"). A trailing "kommune" is ignored, and "kbh" and "copenhagen" mean København.
- A kommune whose whole name you typed is shown at once, titled for example "Roskilde (kommune)". Under the title, **Postnumre named Roskilde:** links to the postnumre with that name.
- One match is shown at once. With several, you get a list to pick from ("4 matches for “Ry”: pick one"): whole names first, then kommuner, at most 8 rows; type more letters for the rest.
- No match says "No kommune or postnummer named …".

The answer shows the area's name and population, then:

- **Repeaters active**: how many of the repeaters placed in the area are active, out of all of them.
- **Companions** and **Rooms**: every node of that role placed in the area, heard recently or not.
- **Observers heard**: the area's observers that heard something in the last 24 hours, out of all of them.
- **Heard, 24 h** and **Relayed, 24 h**: the transmissions heard in the area, and relayed by its nodes, in the last 24 hours.

The answer ranks repeaters by how many of their packets other repeaters passed on in the last 24 hours. It also notes what the area is missing, such as "No observer here yet".

On a site that suggests channels from meshguide.dk, the answer also shows **Channels here**, above the links: the channels for that area, town channels first, then regional ones, at most 8, each with its place, scope and how much it was used. **+ Add** opens the channel on the **Channels** page and adds it to your channels. **Whole country:** lists the national channels; tap a name to see its use and **+ Add**. A channel you already have reads **Added**. **All channels for …** opens the **Channels** page with all of that area's channels.

The page address changes to `#/home?postnr=8000`, or `#/home?findKommune=0265` for a kommune, so you can bookmark the answer. `findKommune` belongs to this box only: it does not filter other pages. Links under it open the **Map**, **Live**, **Nodes** and **Area analytics** pages filtered to that area. **Share** copies a link to the area; on a phone or tablet it opens the share sheet instead.

To filter other pages by area, see [Area Filter](area-filter.md).

## The main pages

The menu at the top has **Home**, **Packets**, **Map**, **Regions**, **Live**, **Channels**, **Nodes**, **Tools**, **Observers**, **Analytics**, **Perf** and **Lab**. Links that do not fit move into **More ▾** on the right; on a laptop screen Analytics is usually there.

On a phone, the bottom bar has **Home**, **Packets**, **Live**, **Map** and **Channels**. Tap **More** for the other pages, search, favorites, the customizer and dark mode.

| Page | What it does |
|------|-------------|
| [Home](#home) | Your nodes at a glance, your area, and network totals |
| [Nodes](nodes.md) | Browse all nodes with status, role, and filters |
| [Packets](packets.md) | Inspect every packet — grouped or raw, with hex breakdown |
| [Map](map.md) | See node locations, packet routes and map layers |
| [Terrain profile](terrain-profile.md) | Map tool (Denmark): hills, buildings and trees between two points |
| [Oblique photos](oblique-photos.md) | Aerial photos of a node's position from four sides and straight down (Denmark) |
| [Antenna sites](antenna-sites.md) | Map layer (Denmark): mobile and broadcast antennas from Mastedatabasen |
| [Live](live.md) | Watch packets flow in real time with map animations |
| [Analytics](analytics.md) | Charts and tables about the radio, the network, routes and areas |
| [Channels](channels.md) | Read channel messages |
| Tools | Small pages for one job each: new nodes, node changes, [MeshView Wire](#meshview-wire), what a message costs, Network Digest, path and trace tools, Ping Scores, [Badges](nodes.md#all-badges-tools--badges) and more. Some show only when the operator has turned them on. |

To change colours, timestamps, distance units and more in your browser, see [Customization](customization.md).

More guides:

- [Live Moments](moments.md): the short cards on the Live map for a new node, a repeater back online, a record link or the busiest repeater.
- [Protected ancient monuments](ancient-monuments.md): the Denmark-only map layer and its Path profile warning.

## MeshView Wire

Open **Tools → MeshView Wire** (`#/wire`) to see new nodes, returns and
role changes for repeaters, room servers and sensors. The operator can
[turn Wire on](configuration.md#meshview-wire) with `wire.enabled`.
Choose 24 hours or 7 days, the kinds of news and, where available, a
municipality. The filters are **Window**, **Kommune**, the kinds **New**, **Back**,
**Role** and **Lifted**, and **Big news only**. They are in the address as
`window=24h|7d`, `kommune=<four-digit code>`, `kinds=new,back,role,lifted` and
`big=1`. **Big news only** shows returns after at least 30 days away.
Copy the page address to share your filters. On a phone the filters sit
behind **Filters**; the button shows how many differ from the defaults
(**Filters · 2**), so a shortened list is never a surprise. Esc closes it.

Read down the list from oldest to newest. Each line shows your local date
and time. Tap a node to open it. Six or more events of one kind in one area
within a quarter-hour share a line. Wire shows up to 500 lines.

The page checks for updates every minute while visible. Scroll up or tap
**Pause** to hold new lines. Tap the new-line count or **Resume** to catch up.
A failed update clears the news until a fresh answer arrives. Lines that are
no longer public stay gone. **Announce new lines** lets a screen reader read
live arrivals aloud. It stays silent on first load and automatic reconnect.
When you tap **Resume** or the new-line count, it announces the lines you
chose to reveal, including any that arrived while you were offline.

**Tone for new lines** plays a short tone when new lines arrive, a lower
tone when one of them is big news, and at most one tone every 30 seconds.
It is off at every visit, and nothing is saved. It counts the same lines as
the new-line count, so lines that arrive while you scroll up still play. It
stays silent on first load, after a reconnect or a failed update, while
paused and while the page is hidden, and a line it missed then does not
play later. On a phone it sits between **Filters** and **Pause**.

The status line beside the title shows the receptions in the last hour, the
number of observers and how long ago the last packet arrived. A reception is
one observer hearing one packet, so a packet heard by 25 observers counts 25
times. On a phone the line is shorter: receptions per hour (**rx/h**) and the
last packet. **Lifted
conditions** lines appear when two full hours in a row on the Propagation
tab are lifted: one line per opening and at most one a day, always big, and
only without a municipality filter. Tap it to open the opening on
Propagation. A Lifted line follows the Propagation tab, so it can later
leave the list when its long links turn out to be heard every day, and
another opening can take its place.

**Wall display** fills the screen with larger text for a screen on a wall,
and keeps the screen awake where the browser allows it. **Exit wall
display** (or Esc) leaves it. On a phone the button is hidden; add
`wall=1` to the address to open it there. The **Wire** button on Live and
**News from** a municipality on its Areas (DAGI) page open the Wire when the
operator has turned it on.

## Running your own instance

Installing and running a CoreScope server is covered in the deployment guides:

- [Deploy CoreScope](../../DEPLOY.md): quick start with Docker.
- [Deployment Guide](../deployment.md): the full guide, including MQTT, TLS, backups and troubleshooting.
- [Configuration](configuration.md): the settings in `config.json`.
