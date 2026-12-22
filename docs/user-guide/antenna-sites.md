# Antenna sites (Mastedatabasen)

On Danish sites the [Map](map.md) can show where mobile phone and broadcast antennas stand. The data comes from Mastedatabasen, the Danish register of antenna sites. Permit holders report their sites to it, and the Danish Agency for Digital Government (Digitaliseringsstyrelsen) publishes it.

The sites are useful in two ways:

- **A strong transmitter close to your node** can overload an 868 MHz receiver that has no filter.
- **A mast or a tall building with antennas** can be a good place to look for height.

The layer is offered on sites where the operator has switched it on. It covers Denmark only.

## Show the sites

The layer is **on by default**. It has two rows in the **Denmark** group of the layer list (the layer button under the zoom buttons):

- **Antenna sites (mast, tower or rooftop)** shows each site as a small mast symbol: a lattice mast with an antenna and two radio waves on top. It is dark cyan by default (bright cyan in dark mode) and keeps the same size at every zoom. The sites appear from zoom 13 (the operator may set a closer limit); further out there are too many of them.
- **Nearby transmitters (interference)** is off by default. It draws a larger ring around each site that has a 700, 800 or 900 MHz entry. These mobile bands lie closest to the 868 MHz band that MeshCore uses here.

Untick **Antenna sites** to hide the symbols.

While the layer is on, the **Node Types** section of the [Map Controls](map.md#node-types) has an extra row under the roles: the same mast symbol, **Antenna sites** and the zoom they appear from, for example "(zoom 13+)". The row goes away when you untick the layer.

Node markers have the shapes listed in the [Map guide](map.md#markers). An antenna site is open line work, not one of those shapes, and has no label. Its colour can be changed in [Customize → Theme](customization.md#colours), in the folded group **Antenna sites map layer**.

## Site popup

Click (or tap) a mast symbol to open its popup:

- **Antenna site**, with the address and the station name or names.
- **A table** with one row per entry: **Technology** (for example LTE or 5G-NR), **Band (MHz)**, **Service** and **Commissioned** (the date it went into use).
- **For a site with a 700, 800 or 900 MHz entry,** a warning. Within about 500 m, and especially within 100 m, a mobile transmitter like this may desensitise an 868 MHz receiver that has no filter. A band-pass filter, or another site for the node, may help. The warning is based on distance only, because the register gives no height or power.
- **For broadcast technology,** a note that the site is likely a tall dedicated mast. This is a guess, not something the register says.
- **A closing note:** the register does not say whether the site is a mast, a tower or a rooftop. The data comes as reported by the permit holders, and its accuracy is not guaranteed. A link goes to mastedatabasen.dk.

The names of services and technologies come from the register itself and are shown as they are there, so some are in Danish (for example "Mobiltelefoni").

## Status line

A line under the two rows in the layer list explains when nothing is drawn:

- **"Zoom in to 13+ to see antenna positions"**: you are further out than the layer's zoom limit.
- **"This view is too wide for antenna positions; zoom in one more step"**: on a very large screen, the view covers too much ground.
- **"Loading antenna sites…"**
- **"Antenna data source (Mastedatabasen) is not responding — try again later"**: the register is down. This is usually temporary.
- **"Antenna data may be out of date"**: the site is showing its saved copy because the register did not answer.
- **"Antenna data unavailable for some areas"**: part of the view could not be loaded.
- **"Some areas hit the source's 500-row limit; sites may be missing"**: the register sends at most 500 sites per area, so a few may be missing in dense cities.

## In a terrain profile

When a site with a 700, 800 or 900 MHz entry stands close to either end of a [terrain profile](terrain-profile.md), the profile shows a chip such as "Cell transmitter ~120 m". A short text names the band and distance. If the site is very close, the text says it may be on the same building or mast.

## Your settings

**Customize → Display → Antenna Sites** changes the layer for your browser:

- **Show antenna sites on the map by default:** turn the layer off if you do not want it. A link that says otherwise still wins.
- **Antenna sites from zoom:** draw the sites only from a closer zoom. You cannot go below the server's own limit.
- **Interference hint within (m):** how close a 700/800/900 MHz site must be to an end of a terrain profile to get a hint (500 m by default).
- **Strong hint within (m):** how close it must be for the "possibly the same building or mast" text (100 m by default). 0 turns that text off.

## Links

The Map's address keeps the layer state: `masts=0` turns the sites off, and `mastsInt=1` turns the interference rings on. A shared link opens the same layers.
