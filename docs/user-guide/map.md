# Map

The Map page shows every node that has a position, drawn by role. The **Map Controls** panel filters what you see, and the layer button adds base maps and, on Danish sites, map layers from Danish public data.

## Markers

Each role has its own shape and colour, so you can tell roles apart without relying on colour.

| Role | Shape | Default colour |
|------|-------|----------------|
| Repeater | Circle | Red |
| Companion | Square | Blue |
| Room server | Hexagon | Green |
| Sensor | Triangle | Orange |
| Observer | Diamond | Purple |

- **Size:** repeaters, companions and sensors are drawn slightly smaller than room servers and observers.
- **Stale nodes** are drawn faded and greyed out (see [Status](#status)).
- **A node that is also an observer** gets a small star in the corner of its marker.
- **Observers without a position of their own** are placed at their postcode area, estimated from their neighbours, where the operator has turned this on. They are drawn dashed and see-through, with a label such as "≈ 8000 Aarhus C". Their popup shows what the estimate rests on (see [Estimated observer positions](#estimated-observer-positions)).
- **Colours** can be changed in [Customize](customization.md).

### Estimated observer positions

Open the popup of an observer with an estimated position ("≈") to see the neighbours it was placed from:

- **A dashed line** runs from the marker to each neighbour.
- **A circle** labelled, for example, "Neighbours spread over 5.2 km" appears when there are two or more neighbours. It shows how far apart the neighbours are, not how exact the position is.
- **A small dot with a name** marks a neighbour that is not on the map, for example because your filters hide it.
- **The popup** gets a **Placed from** row, for example "3 neighbours". It docks at the bottom of the map, or at its right edge on a short, wide screen such as a phone turned sideways, and the map moves so the lines are in view beside it.

Closing the popup removes the lines, the circle and the dots.

### Hash prefix labels

With **Hash prefix labels** on (the default), repeaters are drawn as a small tag with their hash prefix instead of a circle, for example `A3` or `3F1C`. The prefix is as long as the repeater's hash size. When the hash size is not known yet, the tag shows the 1-byte prefix followed by "…" and a dashed outline.

### Clusters

With **Cluster markers** on (the default), nodes close together are grouped into a round bubble. The bubble shows the total count, and small coloured badges count each role. The letter is the role: **R** repeater, **C** companion, **M** room server, **S** sensor, **O** observer. For example, "R2 C1" means two repeaters and one companion. Zoom in, or click the bubble, to split it.

## Map controls

The **Map Controls** panel sits on the right.

- **On a desktop** it is open when the page loads.
- **On a phone** (640 px wide or less) it starts closed, so the map gets the whole screen. Its sections fold: opening one closes the others.
- The ⚙️ button in the top-right corner hides and shows the panel.

The sections, from top to bottom:

### Node Types

Tick or untick a role to show or hide it. Each row counts the nodes of that role, split into active and stale. Point at a count to see what it means.

On sites with the [antenna-site layer](antenna-sites.md), an **Antenna sites** row with the mast symbol follows the roles while that layer is on. It has no tick box: the layer is switched in the layer list.

### Byte Size

**1-byte**, **2-byte** or **3-byte** shows only the repeaters with that hash size, and **All** shows every repeater. Other roles are not affected. A repeater whose hash size is not known yet counts as 1-byte.

### Display

- **Cluster markers:** group nearby nodes into bubbles (on by default).
- **Heat map:** shade the map where nodes are, weighted by how many adverts each node has sent.
- **Hash prefix labels:** draw repeaters as hash-prefix tags (on by default).
- **Multi-byte support:** mark each repeater by whether it is known to handle multi-byte hashes: confirmed, suspected or unknown.
- **Geo filter boundary** and **Selected area outline** appear only when the site has a geographic filter, or when you have picked an area.

Below the Display section, sites with areas or Danish areas (DAGI) show an area picker. See the [Area Filter](area-filter.md) guide.

### Status

**All**, **Active** or **Stale**.

- **Active:** the node has been heard recently, from any packet it sent or relayed, not just adverts.
- **Stale:** not heard for longer than that.

By default, repeaters and room servers count as active for 72 hours, and companions and sensors for 24 hours. The site operator can change these limits.

### Default Scope, Relayed Scope and Configured Scope

Three lists that filter nodes by **scope** (MeshCore region scope). Each list offers **All scopes**, every scope seen in the current node set, and a "no scope" entry.

- **Default Scope:** the scope the node uses itself, taken from its own adverts or from what its firmware reports. **No scope** shows the nodes that have none.
- **Relayed Scope:** a scope the repeater has recently carried traffic for. A repeater can relay a scope that is not its own. **No relayed scope** shows the nodes that have relayed none recently. This includes every node that is not a repeater.
- **Configured Scope:** the scopes the node's firmware reports being set up for, as seen by an observer. **No configured scope** covers nodes that have not reported any.

### Filters

**Show direct neighbors**, then click a node marker. The map then shows only that node (the "Ref") and the nodes it hears directly. **Show Neighbors** in a node's popup does the same in one step.

### Important Links

**Show important links** draws lines for the most useful links between nodes.

- **Rank by:** Usefulness (composite), Bridge, Redundancy, Traffic share or Affinity only.
- **Top N links:** a slider from 10 to 200. It starts at 50 for *Importance* and at 200 for *How often*: the top 50 by importance are nearly all heard often, so 200 are needed to show all three colours in a town or a region. With a whole country in view, even the top 200 can all be heard often. Switching *Colour by* moves the slider (and its number) between 200 and 50 until you move it yourself; a number you have chosen stays in both, also after a reload.
- **Colour by:** *Importance* (the default) draws every link in the accent colour, wider and stronger the more important it is. *How often* colours a link by how often and how recently its two ends were heard as neighbours: **Often heard** is blue and solid, **Sometimes** orange and dashed, **Rarely** red and dotted, each on a white edge. A legend under the buttons shows the three lines. When every link drawn is in one band, a line under the legend says so, such as **All 200 links shown are often heard. Zoom in to see links heard less often.** When at least 95 % of them are, it says **Nearly all of the 200 links shown are often heard.**, with the same advice. The advice to zoom in is there only while the slider's number is reached: with fewer links in view, every one of them is drawn already. A link's popup says what its score is built from.

With the links on, the address of the page holds the colouring (`links=importance` or `links=often`), so a copied link opens the Map with the same links shown.

The links are picked among those in the map view: a link counts when at least one of its ends is on screen. After you pan or zoom, the lines are picked again for the new view.

If no lines appear, there may be no link in this view, the nodes at either end may have no position, or no scores exist yet for that ranking.

### Last Heard

Shows only nodes heard within the chosen time, from 1 hour to 30 days. The default is 30 days.

### Quick Jump

One button per region with observers. A click moves the map to that region.

## Node popups

Click (or tap) a marker to open its popup:

- **Name and role.** An extra **OBSERVER** badge appears if the node is also an observer. An owner badge appears if someone has claimed the node (see the [Owner guide](owner-guide.md)).
- **Hash Prefix**, with its size, or "(size unknown)".
- **Multi-byte** (repeaters, when known): Confirmed, Suspected or Unknown, with the evidence.
- **Key**, **Location**, **Last Advert** and **Adverts** (the number of adverts seen).
- The station photo, if the node's owner has added one and it has been approved.

Links and tools at the bottom:

- **View Node →** opens the node's page.
- **Show Neighbors** shows only this node and its direct neighbours (see [Filters](#filters)).
- **Terrain profile** starts a [terrain profile](terrain-profile.md) from this node. It is offered on sites with the Danish height model, for nodes with a real position.
- **Predicted reach** draws the node's predicted coverage, on sites where the operator has turned it on. Its panel first shows only the antenna height, the radius and **Calculate**; every other value starts at a sensible default. The colours are explained in words: Good "should work well" (10 dB margin or more), Marginal "may drop out at times" (3–10 dB) and Weak "may only work now and then" (0–3 dB).

  **Advanced** folds out the link budget (the TX power, the TX and RX antenna gain, the cable loss, the sensitivity and the environment loss, with the maximum path loss they give), then the receiver height and the model. It is closed when the panel opens. When any of these differ from the values the panel starts with, the closed line says how many, for example "Advanced · 2 changed", also when a shared link brought them. **Reset advanced settings** puts them all back. Every field has a small **i** button: tap, click or press Enter or Space on it to read one or two sentences about the value, and again to hide them.

  A new antenna height, receiver height, radius or model is only calculated when you press **Calculate** or Enter in a field, so you can change several first. Until then the map keeps the last result, and the panel says "Settings changed, not calculated yet." If the server asks you to wait, the button counts down until you can press it again. The link budget sliders recolour the map at once. When the node's owner has stated their radio, **Use the owner's values for this node** stays in view outside Advanced.

Predicted reach starts from a receiver sensitivity of **−125 dBm** unless
the operator sets a different value. A shared reach link that includes a
sensitivity (`rsens`) still uses that value, and the closed Advanced line
counts it as changed. This is a prediction, not a measurement of which
nodes can hear the transmitter.

When a popup is taller than the map has room for, for example on a phone turned sideways, it scrolls, and its links and tools stay in view at its bottom edge.

On a phone, a tap on bare map next to a marker closes an open popup.

## Packet routes

The map draws the route a packet took. To open it, go to a packet on the [Packets](packets.md) page and click **View route on map** in its detail pane. The address is `#/map?packet=<hash>`.

- **The line** runs from the first hop to the last. Its colour changes along the way (by default from purple to yellow), so you can follow the order without numbers.
- **The route panel** (on the left on a desktop) is the main view:
  - "← Back to packet", and ✕ to close the route.
  - A summary such as "6 hops · 54 km · 3 unresolved".
  - The packet itself, for example a decrypted channel message.
  - **Hop distance:** a small chart of the distance of each hop.
  - The hop list from **SRC** (sender) to **DST** (destination). Each hop is named where it can be resolved. Badges mark hops that are **unlisted** or **unknown**, have **no GPS**, or come **from payload** (the sender or recipient, decoded from the packet rather than from its path).
- **Point at a hop** in the list to highlight it on the map. Click the hop to open its details: when it was last heard, its role, SNR and activity, and **↗ Node details** to open the node's page.
- **Several observers** may have seen the packet along different paths. Then the panel lists each path: click one to show only that path, and **All** to show them all again.
- The arrow on the panel's edge folds it away.
- **On a phone** the panel is a bar at the bottom, for example "CHAN · 6 hops · 54 km". Tap it to open the details.

## Path Inspector

The tab on the right edge of the map opens the **Path Inspector**. Type the hash prefixes of a path (1 to 3 bytes each, separated by commas or spaces, for example `2C,A1,F4`) and press **Go**. It lists the candidate nodes for each prefix, scored, and draws them on the map. A link with `?prefixes=2C,A1,F4` opens it filled in.

## Map layers and base maps

The layer button sits under the zoom buttons, in the top-left corner. On a desktop, point at it to open the list. On a phone, tap it.

- **Base maps:** **Auto** follows the site's light or dark theme. The other base maps are the ones the operator has enabled, for example **OSM Standard** or **OpenTopoMap**.
- **Denmark:** on Danish sites a **Denmark** group holds the Danish base maps and layers. It opens by itself when the map is over Denmark. Its contents depend on what the operator has set up.
- **Zoom limits:** a layer that only works close in shows its limit on the right, such as "zoom 13+".

### Denmark layers

| Layer | What it shows | Guide |
|-------|---------------|-------|
| **Hillshade: terrain** | Shaded relief of the bare ground | [Height model layers](#height-model-layers) |
| **Hillshade: surface, buildings and trees** | Shaded relief including buildings and trees | [Height model layers](#height-model-layers) |
| **Contour lines** (zoom 14+) | Height contours | [Height model layers](#height-model-layers) |
| **Colour by elevation** (zoom 9+) | The ground coloured by height above sea level | [Height model layers](#height-model-layers) |
| **Protected ancient monuments** (zoom 12+) | Protected monuments and their protection zones | [Ancient monuments](ancient-monuments.md) |
| **Antenna sites (mast, tower or rooftop)** (zoom 13+) | Mobile and broadcast antenna sites from Mastedatabasen | [Antenna sites](antenna-sites.md) |
| **Nearby transmitters (interference)** | Rings around sites that may disturb an 868 MHz receiver | [Antenna sites](antenna-sites.md) |

The Danish base maps (**Skærmkort**, **Skærmkort grå**, **Skærmkort dæmpet**, **Natur- og Friluftskort** and **Aerial photo**) appear under **Base maps** in the same group, when the operator has enabled them.

Two Danish tools do not live in the layer list:

- **[Terrain profile](terrain-profile.md):** the ruler button under ⚙️, or **Terrain profile** in a node popup or on a node page.
- **[Oblique photos](oblique-photos.md):** **Oblique photo** on a node page, or in a terrain profile.

### Height model layers

These layers come from Danmarks Højdemodel (DHM), the Danish national height model. They cover Denmark only.

- **Hillshade: terrain** shades the bare ground as if lit from the side, so hills and valleys stand out.
- **Hillshade: surface, buildings and trees** does the same for the surface, including buildings and trees. Only one hillshade can be on at a time.
- **Contour lines** draws height contours. They appear from zoom 14.
- **Colour by elevation** colours the ground by its height above sea level: teal for the lowest land, then green, yellow, orange and red, up to plum on the highest hills. It appears from zoom 9.
  - While it is on, a colour scale with the heights in metres sits under its row in the layer list.
  - It is drawn under the hillshade, so the two can be combined.

**Customize → Display → DHM Map Overlays** sets what this browser starts with:

- **Hillshade by default:** Off, Terrain, or Surface, buildings and trees.
- **Show contour lines by default**, and **Contour lines from zoom**.
- **Elevation colours opacity (%)**: 60 % by default.

## Time machine

The clock button beside the zoom buttons opens the time machine: the nodes as they were first heard, step by step, by **Day**, **Week** or **Month**, with **Foreign** for nodes outside Denmark. Its download icon saves the same view as an animated GIF for a post or a newsletter: the step you chose, the node types ticked under [Node Types](#node-types) and **Foreign**. Ticking a node type on or off while the time machine is open changes the GIF at once. A GIF has at most 104 frames, so by day it shows the last 104 days; with **Day** chosen and node types first heard longer ago, the panel says so under its header ("GIF: the last 104 days") before you download. Observers are not a node type in the GIF; with no other node type ticked the icon is off and the panel says why. The GIF is offered when the server offers growth cards. See [Growth](analytics.md#growth) for what the GIF shows and how its numbers relate to the charts.

## Links to a map view

The address of the Map page can carry the view and the layers, so a link opens the same map for someone else.

- `#/map?lat=56.15&lon=10.2&zoom=12`: the centre and zoom.
- `#/map?node=<public key>`: zooms to that node and opens its popup.
- `#/map?observer=<id>&showpostnr=<postnummer>`: an observer and the postnummer area it is in. The map draws the area's dashed outline, fits the area and the observer into view, and opens a small box with the observer's name above the area. Tap the observer's marker for its full popup. The area is only shown: your selected Danish area, your **Area** and your filters stay as they were. Without `showpostnr`, the map centres on the observer and opens its popup. The town (or **GPS**) in an observer's **Position**, on its own page and in its panel on the Observers page, links here (see the [Owner guide](owner-guide.md#set-your-observers-position)).
- `#/map?packet=<hash>`: a packet's route.
- `#/map?profile=<A>,<B>`: a terrain profile (see [Terrain profile](terrain-profile.md#links)).
- `#/map?kommune=0751`, and likewise `landsdel=`, `dkregion=` or `postnr=`: filters the map to that Danish area and fits the view to it (see the [Area Filter](area-filter.md#links-and-saved-choice) guide).
- Layers: `masts=0` turns antenna sites off and `mastsInt=1` turns the interference rings on. `terrain=terrain` or `terrain=surface` picks a hillshade. `contours=1`, `elevation=1` and `heritage=1` turn on contour lines, elevation colours and ancient monuments.
- `#/map?links=importance` or `links=often`: turns Important Links on, coloured by Importance or by How often (see [Important Links](#important-links)). Any other value leaves the links off and is dropped from the address.

Without a view in the link, the map opens where you left it last time, or at the site's default view. A link that names a Danish area is the exception: it fits the map to the area, even over the view you left. When the link also carries a view of its own (`lat`, `lon` and `zoom`, a node, a packet's route or a profile), that view wins and the area's outline is drawn without moving the map.

## Lifted conditions

While the last hour looks like a tropospheric opening (many long links at once, see [Propagation](analytics.md#propagation)), a badge **Lifted conditions · N long links** appears at the top of the map (**Lifted · N links** on a phone). Tap it to see the links on the Analytics Propagation tab. It steps aside while a popup or the path profile's hint is open, and is not shown otherwise.

## Tips

- Zoom in on dense areas, or turn off **Cluster markers**, to see single nodes.
- Untick everything but **Repeaters** in Node Types to see the backbone of the mesh.
- **Show Neighbors** in a popup is the quickest way to see which nodes hear each other directly.
- Before you put up a node in Denmark, a [terrain profile](terrain-profile.md) to the nearest repeater tells you whether hills or buildings are in the way. [Antenna sites](antenna-sites.md) show strong transmitters nearby.
