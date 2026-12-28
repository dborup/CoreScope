# Share previews for path profiles

When sharing is on, the Path profile's **Copy link** button on the Map hands
out a `/p?profile=…` link instead of `#/map?profile=…`. Pasted into Discord,
Facebook, Slack or a similar chat, that link shows a preview card of the
profile. Opened in a browser, it goes straight to the same profile on the Map.

Sharing is off by default (#727).

Node pages have share previews too, with their own switch on the server:
see [Share previews for node links](node-share-previews.md). So do packet
links: see [Packet links](#packet-links) below.

## What the card shows

The card is a 1200×630 PNG drawn on the server, `GET /api/terrain/profile.png`.
The `/p` page names it as its `og:image`. The card shows:

- both endpoints. A node is shown by name, and a free map point by its
  coordinates. With `card.names` set to `false`, nodes show as "Node A" and
  "Node B". A hidden, blacklisted or unpositioned node is never named: the
  profile treats it as "not found";
- the chart, drawn as in the panel: terrain, surface, line of sight and
  Fresnel zone;
- the verdict, in the panel's words;
- the antenna heights, with the "assumed" caveat where no one set them;
- the DHM CC BY 4.0 credit, which is always present.

The `/p` page itself carries a title such as *Path profile: 11.1 km ·
Clear*, a description with the two endpoints, `og:url` and `robots
noindex`.

Before the profile's elevations are cached, the card is **degraded**. It
shows the endpoints and the distance without a verdict, and crawlers fetch it
again within a minute.

## What it costs

- **Upstream (Dataforsyningen).** Only the card can go upstream, and only
  when the profile's elevations are not cached. Usually they are cached: a
  link is measured in a browser before it is shared, and that measurement
  caches the profile. A card fetch also takes a slot of `maxInFlight`, the
  same slots `GET /api/terrain/profile` uses. Upstream fetches caused by
  sharing are capped server-wide by `share.upstreamPerMin` (default 2 per
  minute; `0` means sharing never goes upstream). The cap applies whoever
  fetches the card, so a crawler fleet spread over many addresses cannot
  spend more. When the cap is spent, upstream fails, or upstream takes
  longer than 10 s, the card is served degraded (`Cache-Control:
  max-age=60`). A fetch that runs past those 10 s carries on to the
  profile's own deadline and is cached, so the next card is complete.
- **Server.** Drawing a card takes about 30–40 ms of CPU on a small VM, and
  a card is 47–95 KB. Rendered cards are cached for 24 h
  (`card.cacheEntries`, default 64, also bounded by bytes). A cached card
  costs nothing. A card that is not cached counts against the per-client
  `rateLimitPerMin`. A complete card is served `immutable` for a day.
- **`/p` itself** never goes upstream. It reads only what is already cached.

## Turning it off

- **Operator.** Set `map.dhm.profile.share.enabled` to `false` in
  `config.json` (the default) and restart. Copy link then hands out the plain
  `#/map?profile=…` link again, `/api/terrain/profile.png` answers 404, and
  `/p` serves the site's own preview. Existing `/p` links keep opening the
  profile either way. To keep previews but never spend upstream on them, set
  `share.upstreamPerMin` to `0`.
- **Viewer.** In the customizer, open **Display → Terrain Profile → Share
  previews** and turn off **Copy link shares a preview**. That browser's
  Copy link then hands out the plain map link. The same switch covers
  [node links](node-share-previews.md#turning-it-off). The setting is stored as
  `terrain.shareLinks` (only `false` is stored), goes into an export, and
  **Reset** removes it. It cannot turn previews on when the server has them
  off.

## The card's look

The card's look is set by the operator. It is drawn once for everyone who
sees the link:

- `map.dhm.profile.card.theme`: `dark` (the default, since previews mostly
  sit on dark chat backgrounds) or `light`;
- `map.dhm.profile.card.names`: `true` (the default) or `false`;
- the colours come from `theme.json` (`theme`/`themeDark`: `terrainFill`,
  `terrainClutter`, `losLine`, `fresnel100`, `fresnel60`, `profileBlocked`
  and the base colours). The server reads them at start, so a change shows
  after a restart.

The customizer shows the card theme and the names setting under Share
previews. The card uses the operator's saved palette, not the colour
overrides a viewer makes in their own browser.

![Share previews in the customizer, light, 1440 px](screenshots/727-m4-share-customizer-light-1440.jpg)
![Share previews in the customizer, dark, 1440 px](screenshots/727-m4-share-customizer-dark-1440.jpg)
![Share previews in the customizer, light, 360 px](screenshots/727-m4-share-customizer-light-360.jpg)
![Share previews in the customizer, dark, 360 px](screenshots/727-m4-share-customizer-dark-360.jpg)
![Share previews on a 375×560 phone, reached through More → Customize](screenshots/727-m4-share-customizer-375x560.jpg)

## Packet links

A shared `#/packets/<hash>` link previews only as the site's own card,
because nothing after `#` reaches the server. When packet sharing is on,
**Copy link** on a packet's detail pane, on the standalone `#/packet/<id>`
page and in the **View Path** modal hands out a `/p?packet=<hash>` link
instead (View Path: `/p?packet=<hash>&viewPath=1`). Pasted into Discord,
Facebook, Slack or a similar chat, that link shows a card of the packet's
path. Opened in a browser, it goes straight to the packet page, or to the
packet page with the View Path modal open, and replaces the address with
`#/packets/<hash>` (or `#/packets/<hash>?viewPath=1`). No history entry is
left for `/p`, and only the hash is carried over.

Packet sharing is off by default (#812). It is the third card type, after
path profiles and node links, and uses the same `/p` route.

Copy link keeps the plain link when:

- an observation is selected (`?obs=<id>`): `/p` does not carry an
  observation, so the plain `#/packets/<hash>?obs=<id>` link keeps it. A
  selected observation is one picked in the detail, or one a pasted
  `?obs=` link names. The observation a list row opens on is not a pick:
  Copy link hands out `/p?packet=` for it, also after Back, Forward or a
  reload (the browser keeps that in the history entry, #1735);
- the packet has no 16-hex hash (`/p?packet=` takes the hash only, never a
  numeric id);
- the Ping scores page's View Path links (`#/ping-scores/…`): they show
  archived evidence, which the packet card does not draw.

### What the card shows

The card is a 1200×630 PNG drawn on the server,
`GET /api/packets/{hash}/card.png`. The `/p` page names it as its
`og:image`. The card shows:

- the firmware payload type, the route type and the hop count, for example
  *GRP_TXT · Flood · 6 hops*. Every payload type gets a card, direct-routed
  ones too;
- "First heard by <observer>" and how many observers heard it. The first
  observer goes through the same visibility rule as the path; when it is
  hidden, the card shows the count only, and no other observer is named in
  its place;
- the path as a schematic with no basemap: hop points and lines, the
  observers, and faint outlines of the configured areas it touched;
- the spread, the farthest observer from the first, and the estimated flood
  airtime (a lower bound, shown with "≥");
- when it was first heard, in UTC, and the site name.

With `map.dhm.profile.card.names` set to `false`, the card names no node or
observer. The `/p` page carries a title such as *GRP_TXT · Flood · 6 hops ·
heard by 12*, a description with the same values as text and the touched
area names, `og:url` built from the hash, and `robots noindex`.

### What is never shown

- **No message content, for any payload type.** No `GRP_TXT` message text
  (also when the server can decrypt it), no channel name (not even a
  hashtag channel's), no sender name taken from the text, and nothing of a
  `TXT_MSG`, `REQ`, `RESPONSE` or `ANON_REQ` payload. The card names the
  payload type only.
- **Only an `ADVERT` names its origin**, the advertising node. An advert
  from a hidden node (`nodeBlacklist`, `hiddenNamePrefixes`) has no card:
  `/p?packet=` answers with the site's own preview and a 404.
- **Nothing hidden.** A branch through a hidden node or observer
  (`nodeBlacklist`, `observerBlacklist`, `hiddenNamePrefixes`) is removed
  whole, approximate (neighbour-estimated) positions are left out while a
  visibility policy is active, and every count is computed from what is
  drawn, so no total gives a removed branch away.
- **No map tiles and no observer list.** The packet page still shows the
  observers to anyone who opens it.

When no station on the path has a visible position, the card shows the
type, route and counts without a schematic.

### What it costs

- **No upstream service.** A packet card reads the in-memory packet store
  and the database only. It needs no DHM token and works without `map.dhm`.
- **Server.** A card that is not cached costs one path query, the same one
  the packet's View Path uses, and one render: about 12–17 ms on a fast
  machine. A cached card costs well under a millisecond. Paths and cards
  are cached (64 entries each, also bounded by bytes): 2 minutes while the
  packet was first heard less than 10 minutes ago, because observations
  still arrive, and 24 hours after that. The card is served with
  `Cache-Control: public, max-age=120` or `public, max-age=86400` to match.
  A card that is not cached counts against the per-client
  `map.dhm.profile.rateLimitPerMin` (429 when spent) and is drawn in the
  same render slots as the other cards, so every card type shares one
  budget.
- **`/p?packet=` itself** uses the same cached path and never draws.
- A packet that has left both the store and the database (retention) has
  no card: `/p?packet=` answers with the site's own preview and a 404, and
  the link still opens the packets page.

### Turning it off

- **Operator.** `share.packets.enabled` in `config.json` is `false` by
  default. Set it to `true` to turn packet previews on, then restart. With
  it off, Copy link hands out the plain `#/packets/<hash>` link (View Path:
  `#/packets/<hash>?viewPath=1`), `/api/packets/{hash}/card.png` answers
  404, and `/p?packet=` serves the site's own preview. Existing `/p?packet=`
  links keep opening the packet page either way.
- **Viewer.** In the customizer, open **Display → Share previews** (inside
  **Terrain Profile** when the server has the Path profile tool) and turn off
  **Copy link shares a preview**. It is the same switch as for path profiles
  and node links; there is no packet-only switch. It is stored as
  `terrain.shareLinks` (only `false` is stored), and it cannot turn previews
  on when the server has them off.

`share.packets.enabled` and the card's look (`map.dhm.profile.card.theme`
and `.names`, the colours from `theme.json`) are server-only. The customizer
reports that packet links get a card and shows the card look, and stores
nothing for them.

The `og:image` URL holds the hash, which is already in the link, and `v=`, a
short content hash of what the card shows. `v` changes when an observation
arrives that changes the card. It holds no name or position.

## Area links

A shared `#/map?kommune=0665` link previews only as the site's own card,
because nothing after `#` reaches the server. When area sharing is on,
`/p?kommune=<code>`, `/p?landsdel=<code>`, `/p?dkregion=<code>` and
`/p?postnr=<code>` answer
link-preview crawlers with the area's own title and description, for
example *Lemvig Kommune on MeshView* and *Kommune in Region Midtjylland,
Denmark · The mesh nodes in this area on the map · Indeholder data fra
Klimadatastyrelsen, DAGI, …*. Opened in a browser, the link goes straight
to the map with that area selected and replaces the address with
`#/map?kommune=0665`. No history entry is left for `/p`, and only the code
is carried over.

Area sharing is off by default (#1030). It is the fourth link type on `/p`,
after path profiles, node links and packet links. The description names the
area, gives its node counts and credits DAGI as the map does; the image is
the area's card (#1030 M2).

- **Keys.** The same as the map's hash link and the API: `kommune`,
  `landsdel`, `dkregion` and `postnr`. `region=` is the observer region filter and is
  never read as a DAGI region. A link has exactly one area key, with a code
  of 1-8 digits; `v=` and the click-tracking keys (`fbclid`, `utm_*`, …) are
  ignored, and any other key is refused with 400.
- **Postnummer** links (`/p?postnr=<code>`) are previewed since #1030 M4,
  now that the postnummer outlines are clipped to land (#740): *7620 Lemvig
  on MeshView*, *Postnummer in Denmark*. The street postcodes of central
  Copenhagen and Frederiksberg are one area per name, as on the map: a link
  to any member, such as `/p?postnr=1051`, previews the whole group as
  *1050–1473 København K* (*Postnummer group in Denmark*), with `og:url`
  and the card under the group's code, `/p?postnr=1050`.
- **Unknown codes** answer with the site's own preview and a 404; nothing
  from the link is shown.
- **Names** stay Danish: *Københavns Kommune*, *Bornholms Regionskommune*,
  *Landsdel Fyn*, *Region Midtjylland*. The title ends in the site name
  (`branding.siteName`).
- **`og:url`** is built from the layer and the area's code, never copied
  from the link.

### What the card shows

`GET /api/dagi/{layer}/{code}/card.png` (`kommune`, `landsdel`, `region` or
`postnummer`), 1200×630; a street-postcode group's card draws every member:

- **The map.** The area filled and outlined, over Danish land (the DAGI
  region outlines) and the neighbouring land: Sweden, Norway, Germany,
  Poland and the Netherlands, from Natural Earth's 1:10m countries, which
  are in the public domain (*"No permission is needed to use Natural
  Earth"*, naturalearthdata.com/about/terms-of-use). The card credits it
  anyway, *Made with Natural Earth*. A very small area is shown with about
  28 km of its surroundings.
- **A locator inset** of Denmark with the area in the accent colour; an
  area too small to see there gets a dot.
- **Counts** as active / total: repeaters, companions, room servers and
  observers, and sensors when the area has one. Active is the node health
  the rest of the site uses; an observer is active when it heard something
  in the last 24 hours, and its total adds the other listed observers in
  the area. They come from the published Areas (DAGI) analytics snapshot,
  which leaves hidden nodes and observers out (`nodeBlacklist`,
  `observerBlacklist`, `hiddenNamePrefixes`). Until that snapshot exists,
  or while it predates a blacklist change, the card and the description
  have no counts.
- **The footer** carries the DAGI credit (CC BY 4.0) and the site name.

The text is English; place names stay Danish.

### What it costs

The page: one lookup in the in-memory DAGI index, one read of the
published analytics snapshot, and the same page fill as every other `/p`
page. No database, no packet-store lock and no upstream service; a share
request never starts an analytics pass.

The card: a cached card costs nothing. A card not in the cache is drawn
in the render slots the other cards share and charged to the same
per-client budget, `map.dhm.profile.rateLimitPerMin`. A region card takes
about 15-20 ms and allocates about 7 MiB while it is drawn (measured on an
Apple M-series laptop; see the PR for the CI numbers). The cache holds 64
cards for 10 minutes, keyed by what they show, so new counts are a new
image URL. There are 720 cards in all (99 kommuner, 11 landsdele, 5
regioner and 605 postnumre, a street-postcode group being one).

### Turning it off

- **Operator.** `share.areas.enabled` in `config.json` is `false` by
  default. It also needs `dagi.enabled` (on by default). Set it to `true`,
  then restart. With either off, `/p?kommune=` serves the site's own
  preview with 200, and existing links keep opening the map with the area.
- **Viewer.** The customizer's **Copy link shares a preview** hint names
  area links when the server previews them. There is no area-only switch.

### The Share button

While an area is selected, the Danish area control on Map, Nodes, Packets
and Analytics has a **Share** button between the area and its clear (×)
button (#1030 M3). It hands out `/p?kommune=`, `/p?landsdel=`,
`/p?dkregion=` or `/p?postnr=` (#1030 M4) when the server previews area
links and the viewer's switch is on, and otherwise the plain
`#/map?<key>=<code>` link. On a touch device that offers the share sheet
(`navigator.share`) the button opens it; everywhere else it copies the
link and shows a check for 1.5 s. It makes no request until it is pressed.

## Growth links

A month of network growth can be shared as a card, for a newsletter or a
Facebook post (#1038 M4). When growth sharing is on,
`/p?growth=<YYYY-MM>` answers link-preview crawlers with that month's
numbers, for example *Network growth in Denmark, November 2026 on MeshView*
and *338 new nodes first heard by MeshView: 266 repeaters, 66 companions,
6 room servers · 1,234 nodes heard on 30 Nov · Foreign nodes not counted ·
More observers also mean more nodes heard*. Opened in a browser, the link
goes to Analytics → Growth (`#/analytics?tab=growth`).

- **Keys.** `growth` once, a UTC month `YYYY-MM`. An optional `scope` is
  the growth endpoint's: `all`, `region:<code>` or `area:<kommunekode>`
  (the Growth tab shares the whole network until it gets its area selector;
  the card already takes a scope). `v=` and the click-tracking keys are
  ignored; any other key is refused with 400.
- **Months.** From the first month anyone was heard up to the current one,
  which is drawn *so far*. A month before that, after the current one or
  more than 120 months back answers with the site's own preview and a 404;
  a month that is not `YYYY-MM`, 400.

### What the card shows

`GET /api/analytics/growth/{month}/card.png` (`?scope=` as on the link),
1200×630:

- **The month's new nodes**, first heard by MeshView, as a total and by
  role: repeaters, companions, room servers, and sensors when there are any.
  "First heard" is when MeshView first heard a node, not when it was
  installed.
- **Nodes heard on the month's newest snapshotted day.** A month without a
  daily snapshot has no such line, never a zero.
- **New nodes per month as bars**, up to a year back, the month itself in
  the accent colour. A shorter history has fewer bars; nothing is padded.
- **A milestone**, when the site has configured one for the month: the day
  and label of the first event of that month that has already happened, under
  the "New nodes per month" heading, for example "8 Nov · DR article". A
  label is never cut for its length alone; only a caption wider than the
  card is cut, with "…". The card draws only characters its fonts have: it
  leaves out emoji ("Storm 🌪" is drawn as "8 Nov · Storm"), and when more
  than a fifth of the caption's characters are missing, such as a label in
  Chinese or Japanese, it draws no milestone at all. Operators set
  milestones in `growth.events`; see
  [Growth milestones](growth-events.md).
- **The footer:** "More observers also mean more nodes heard: a rise can be
  new coverage", and the site name.

Foreign nodes are not counted, as the Growth tab hides them by default, and
hidden nodes (`nodeBlacklist`, `observerBlacklist`, `hiddenNamePrefixes`)
are in no count. The numbers are the Growth tab's
(`GET /api/analytics/growth`); the card's colours are the area card's.

### What it costs

The page and the card read the Growth tab's own answer
(`GET /api/analytics/growth` for its 731 days), which the server caches
until the next daily snapshot: one request per scope, whatever month is
asked. A card not in the cache is drawn in the render slots the other cards
share and charged to the same per-client budget,
`map.dhm.profile.rateLimitPerMin`. A card takes about 8 ms (Apple M-series
laptop) and is at most 96 KiB. The cache holds 64 cards for 10 minutes,
keyed by what they show, so new numbers are a new image URL.

### Turning it off

- **Operator.** `share.growth.enabled` in `config.json` is `false` by
  default. With it off, `/p?growth=` serves the site's own preview with 200
  and the card is 404.
- **Viewer.** The customizer's **Copy link shares a preview** switch covers
  growth links too.

### The Share button

Under the **New nodes per month** chart, **Share <month>** shares the month
in the readout: the newest at first, or the one you pointed at or tapped.
It hands out `/p?growth=<YYYY-MM>` when the server offers growth cards and
the viewer's switch is on, and the plain `#/analytics?tab=growth` link
otherwise. The card shows the whole network with foreign nodes hidden,
whatever roles and foreign toggle the tab shows. On a touch device with the
share sheet the button opens it; elsewhere it copies the link and says
"Link copied" for 1.5 s. It makes no request.

## Network Digest links

The Network Digest of the whole network or of one Danish area can be shared
as a card (#1781). When Digest sharing is on, `/p?digest=dk`,
`/p?digest=kommune:<code>`, `/p?digest=landsdel:<code>` and
`/p?digest=region:<code>` answer link-preview crawlers with that Digest for
the latest rolling seven days and all origins, for example *Aarhus: the
last 7 days* and *Made 28 Dec 2026 (UTC) · 12 new nodes · 3 back on the air
· 2 repeaters went quiet · Most passed on: <name> (1,234 passed on in
24 h)*. Opened in a browser, the link goes to Tools → Network Digest.

- **Keys.** `digest` once: `dk` (the whole network, unscoped, not a
  Denmark-only filter) or a DAGI layer and code. `v=` and the click-tracking
  keys are ignored. Anything else, or an unknown code, gets the site's own
  preview.
- **The visitor's saved area.** The link opens
  `#/tools/network-digest?areaMode=link[&<param>=<code>]`: the page shows
  the link's area (none for `dk`), also after a reload, and never uses or
  replaces the area the visitor has saved; it applies again once they leave
  the Digest. An area they pick on the page themselves is saved as usual.

### What the card shows

`GET /api/analytics/network-digest/card.png?digest=<scope>`, 1200×630: the
area and "the last 7 days", the new nodes, the nodes back on the air, the
repeaters that went quiet (left out when the server cannot tell, never
drawn as zero), and the repeater with the most packets passed on in the
last 24 hours, in the page's words: "Most passed on: <name>", or
"Repeaters by packets passed on" when `map.dhm.profile.card.names` is
false. A count the server had to cap says "at least". The footer has the
UTC date and the site name. The numbers are the Network Digest page's
(`GET /api/analytics/network-digest`); hidden nodes (`nodeBlacklist`,
`hiddenNamePrefixes`) are in no count and never named.

### What it costs

A preview or a card needs the area's Digest. The server builds it at most
once a minute per area and keeps one entry per area: the Digest and its
newest card (10 minutes; 6 MiB of cards in all). Each reuse first takes out
the nodes hidden since the Digest was built. A request that has to build a
Digest or draw a card is charged once to the per-client budget the other
cards share, `map.dhm.profile.rateLimitPerMin`; a spent budget is 429. The
work runs in at most half of the render slots the share cards share, so on
a server with two or more slots a flood of Digest links never leaves node,
packet, area or growth cards without one. Both the preview and the card
are sent `no-store`.

### Turning it off

- **Operator.** `share.digest.enabled` in `config.json` is `false` by
  default. With it off, `/p?digest=` serves the site's own preview with 200
  (and still opens the Digest) and the card is 404.
- **Viewer.** The customizer's **Copy link shares a preview** switch covers
  Digest links too.

### The Copy link button

Under the area on Tools → Network Digest, **Copy link** copies the Digest
link for the whole network, a kommune, a landsdel or a region (not a
postnummer). It hands out `/p?digest=` when the server shares Digest cards
and the viewer's switch is on, and the page's own
`#/tools/network-digest?areaMode=link[&<param>=<code>]` link otherwise;
either way the window and origin chosen on the page stay behind. Its
tooltip and accessible name, "Copy link to this Network Digest", tell it
apart from the area control's Share button, "Share a link to this area on
the map".

## Privacy: what the image URL carries

The `og:image` URL holds the same endpoints and radio parameters as the
shared link. A node appears there by its key and a map point by its
coordinates, exactly as in the link. Its `v=` parameter is a short content
hash of how the card is drawn: the renderer, the palette and card options,
the nodes' names, resolved positions and antenna heights, the radio, and
whether the profile is ready. `v` changes
whenever the card would change, but it holds no node name or position. A
node's resolved position never appears in the URL.

## Chat services cache previews

Facebook, Discord and similar services keep a preview after they first fetch
it, and CoreScope cannot make them fetch it again:

- **Facebook** keeps the preview until someone asks the
  [Sharing Debugger](https://developers.facebook.com/tools/debug/) to scrape
  the link again.
- **Discord** caches link embeds and has no refresh tool. A message posted
  while the card was degraded can keep the degraded card.

A changed card gets a new `og:image` URL through `v`. A service only sees
that URL when it fetches the `/p` page again. Test with a fresh link. The
real Facebook and Discord crawlers need a publicly reachable host.
