# Terrain profile

The terrain profile (shown as **Path profile** on the page) draws the ground between two points and tells you whether hills, buildings or trees are in the way of a radio link. It uses Danmarks Højdemodel, the Danish national height model, so it works in Denmark. Some sites also fill the part of a path that crosses into Germany or Sweden from a coarser height model (see [Paths that leave Denmark](#paths-that-leave-denmark)).

It is on sites that have the Danish height model switched on. Without it, there is no ruler button on the [Map](map.md) and no **Terrain profile** button anywhere.

## Start a profile

There are two ways to start: from a node, or between any two points.

### From a node

1. Open the node, either:
   - in a node popup on the Map, or
   - on its node page or in the side pane on the Nodes page.
2. Click **Terrain profile**. The button only appears for nodes with a real position.
3. The Map centres on the node, which becomes end **A**, and zooms in to street level (zoom 11) so you can pick the other end nearby. If you were already zoomed in closer, the zoom stays. The hint says "Now pick the other end: a node marker or any point."
4. Click (or tap) a node marker or any point on the map. That becomes end **B**, and the profile is measured.

### Between two points

1. On the Map, click the ruler button. It sits in the top-right corner, under the ⚙️ button.
2. The hint says "Pick the first end: a node marker or any point." Click a node marker, or any point on the map.
3. The hint changes to "Now pick the other end". Pick the second end the same way.

A node marker counts as that node, with its position and its antenna height. Any other spot counts as a point on the ground.

While you pick, the panel is a small bar at the bottom that names the next step, with **Cancel**. **Escape** or the ruler button stops picking.

## Read the result

The **Path profile** panel opens at the bottom of the map.

### Verdict

The first chip gives the verdict for the terrain (the bare ground). With the **Terrain only** model it shows the word alone, without "Terrain:".

| Chip | Meaning |
|------|---------|
| **Terrain: Clear** | The whole first Fresnel zone is clear of terrain. |
| **Terrain: Usable** | The first Fresnel zone is partly obstructed, but at least 60 % of it stays clear. |
| **Terrain: Marginal** | Line of sight is clear, but less than 60 % of the first Fresnel zone is. |
| **Terrain: Blocked** | Terrain rises through the line of sight. |
| **No verdict** | Part or all of the path has no height data, for example because it leaves Denmark. The text says how much of the path is covered. |

The **first Fresnel zone** is the football-shaped space around the straight line between the antennas. A radio link works best when that space is free.

- **The verdict is always about the terrain.** Forest in the surface model would otherwise mark most rural links as blocked.
- **A second chip, Buildings/trees: …,** appears when buildings or trees make the link worse than the terrain does, for example "Blocked by building" or "Through trees". Buildings block the signal. Trees mostly weaken it, so a link through forest can still work.
- **The assumed heights chip** appears when at least one antenna height is still a guess: a default (built in, the operator's default for that kind of node, or your own default from Customize), or an **estimate** from the surface model. A height you typed, one from a link, one the operator set for this node, and an owner's height do not count as guesses.
- **A Cell transmitter chip**, for example "Cell transmitter ~120 m", comes last in the same row when a mobile transmitter is close to either end, on sites with the antenna-site layer (see [Antenna sites](antenna-sites.md)). Its note sits under the sentence that explains the verdict.

### Chart

The chart runs from **A** on the left to **B** on the right. The distance is on the bottom axis and the height in metres on the side. It shows:

- the ground (terrain);
- the surface above it, with buildings and trees;
- the straight line of sight between the two antennas;
- the first Fresnel zone around it, in full and at 60 %;
- red marks where the terrain rises into the zone. They appear only with a **Marginal** or **Blocked** verdict.

Gaps without height data are labelled "no data". The calculation allows for the curve of the earth.

- **On a desktop,** move the pointer over the chart. You get the distance from A, the terrain and surface height, and the clearance at that point, and a dot marks the same spot on the map.
- **On a phone,** tap the chart to get the same reading.
- **With a keyboard,** focus the chart and use the arrow keys.

### Below the chart

- **Oblique photo: A, B, Chart point:** opens [oblique aerial photos](oblique-photos.md) of either end, or of the point you clicked or tapped on the chart. These appear on sites that offer oblique photos.
- **The credit line** for the height data.
- **A sentence** that explains the verdict, followed by the note of a **Cell transmitter** chip, if there is one (see [Verdict](#verdict)).
- **A protected ancient monument:** on sites with that layer, a chip and a note when either end lies in or near the protection zone of a protected ancient monument.

## Change the ends and heights

Each end has its own box:

- **The name** of the node, or the coordinates of a point.
- **Move A** / **Move B:** pick a new position on the map. You can also drag the A or B marker on the map. Drop it on a node marker to use that node.
- **Antenna height (m):** type a height, or use **−** and **+**. Heights go from 0 to 100 m. The profile is measured again when you change it.
- **A badge** says where the height comes from:

| Badge | Source |
|-------|--------|
| **default** | A built-in or site default for this kind of node or point, not a measured height |
| **operator** | Set by the site operator, for this node or as the default for its kind of node |
| **owner** | Set by the node's owner and approved by the site (see [Antenna height claims](antenna-height-claims.md)) |
| **estimate** | Estimated from the roof or treetop around the node, plus 2 m |
| **yours** | A height you typed earlier, remembered in this browser |
| **link** | Taken from the link you opened |

Point at a badge (or read the line under it) for details.

Under the two ends:

- **Swap A/B:** swaps the ends.
- **Model:** **Terrain + surface** (the default) also measures buildings and trees. **Terrain only** measures the bare ground, which needs one request less.

The next line shows the radio frequency used, the earth-curvature factor k, and the widest radius of the Fresnel zone. The frequency says where it comes from, for example "MeshCore firmware default" or "operator configuration".

When the site can work out a link budget, a last line gives the path loss and the margin each way, for example "Path loss 118 dB · margin A→B +12 dB, B→A +9 dB (sensitivity −125 dBm, 25 dB environment loss)". The default receiver sensitivity is the same as for Predicted reach. It gives 5 dB less predicted margin in each direction than the former −130 dBm default, without changing the path loss or terrain verdict. If the operator sets `radio.sensitivityDbm`, the profile uses that value instead.

## Copy, fold and close

- **The link button** (top right of the panel) copies a link to this profile. Anyone who opens it sees the same two ends, heights and model.
- **The ▾ next to Path profile** folds the panel down to its title bar, so you get the map back. ▴ opens it again.
- **The ✕ button**, or **Escape**, closes the profile.

## On a phone

- While you pick the ends, the panel is a thin bar, so the map stays free to tap.
- The A and B markers have large touch areas for dragging.
- The finished panel covers most of the map. Fold it with ▾ to look at the map, or turn the phone sideways: in landscape the panel sits on the right.

## When something goes wrong

- **"Measuring the terrain along the path…"** is shown while the profile loads.
- **"This path is too long to measure."** The site sets a maximum path length, and the message names it. Pick two ends closer together.
- **No profile**, with a **Try again** button, when the height data could not be fetched. The text says why: the terrain data took too long or is unavailable, the service is busy, or your connection failed. These outages are usually temporary.
- **"This profile link is invalid, so no profile was opened."** The link you opened was damaged. Use the ruler to measure the path again.

## Paths that leave Denmark

The Danish height model stops at the border.

- **On most sites,** a path into Germany or across Øresund gets **No verdict**, and the text says how much of the path is covered.
- **On sites where the operator has turned on the cross-border fill,** the part outside Denmark is filled from Copernicus, a European height model. The profile then gets a verdict, and a note says "Mixed: outside Denmark …": the height data there is coarser, it includes some buildings and trees, and there is no separate surface model. The Copernicus credit is shown under the chart.

## Links

A profile has its own address: `#/map?profile=<A>,<B>`. Each end is either a node's public key or a `lat,lon` pair. The link button adds what you changed:

- `ha` and `hb`: the antenna heights in metres;
- `model=dtm`: terrain only;
- `k`: the earth-curvature factor;
- `freq`: the frequency in MHz.

## Your defaults

**Customize → Display → Terrain Profile** sets what this browser starts with:

- the default antenna height for each kind of node and for a point on the map;
- **Elevation model:** **Terrain and surface (trees, buildings)** or **Terrain only**;
- **Prefer owner heights:** whether a height set by the node's owner wins over the role defaults.

A height you type, one in a link you open, or one the operator has set still wins over these defaults.
