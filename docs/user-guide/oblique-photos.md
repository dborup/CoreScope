# Oblique photos (Skråfoto)

Oblique photos are aerial photos taken at an angle, from the north, east, south and west, plus one straight down. They come from Skråfotos, the Danish agency Klimadatastyrelsen's photo collection, so they cover Denmark only. Use them to see what stands around a node: a roof, a mast, trees, or a hill.

They are offered on sites where the operator has switched them on, and only for positions inside Denmark.

## Open the photos

- **For a node:** on the node's page, or in the side pane on the Nodes page, click **Oblique photo**. The photos show the node's position.
- **From a terrain profile:** in a finished [terrain profile](terrain-profile.md), the **Oblique photo** row has three buttons:
  - **A** and **B** show either end;
  - **Chart point** shows a point along the path. Click or tap the chart first to choose the point; the button then shows its distance, for example "Chart point · 1.23 km".

## The viewer

The viewer opens over the page. At the top are the title **Oblique photo** and the name of the node or point.

- **N**, **E**, **S**, **W** and **Nadir** pick the direction: looking north, east, south or west, or straight down.
- **Year** picks the year the photos were taken. Years from 2019 on are offered, as far as the point has photos.
- **Zoom out** shows the whole photo. **Zoom in** goes back to a closer view around the point.
- The line under the photo says which way it looks and when it was taken, for example "Looking north · photographed 2025-05-07".
- **Full resolution** opens the same photo in the agency's own viewer, in a new tab.
- Below are a note about the photos and the credit with the licence.

The point is marked on the photo. When the point is outside the photo, or out of view while you are zoomed in, there is no mark. A screen reader reads out where the mark is, for example "Point marked at the centre", or "The point is outside this photo." When you open the photos from a terrain profile, the photo also shows the line of sight towards the other end, drawn at antenna height. A note under the photo explains that the line therefore passes above the point on the ground.

Close the viewer with the ✕ button (**Close oblique photo**), with **Escape**, or by clicking outside it.

## Which photo opens first

From a terrain profile, the first photo is the one that looks across the path, so you see the link from the side. Otherwise it is the photo looking north.

**Customize → Display → Oblique Photos** changes this for your browser:

- **First photo:** Auto, or a fixed direction. A shared link to a photo still opens its own direction.
- **First view:** **The whole photo**, or **Zoomed in around the point** (the default). The **Zoom** button still switches.
- **Draw the line of sight from a Path profile:** on by default. Off shows only the point.

## Links

While the viewer is open, the page's address carries `skraafoto=<lat>,<lon>,<direction>,<year>`: the year of the photos shown is added once they have loaded, also when you have not picked one. Copy the address to share the same photo. Closing the viewer removes it.

## When something goes wrong

- **"Looking up photos…"** and **"Loading photo…"** are shown while the photos load.
- **"No oblique photos at this point."** The collection has no photos of this spot.
- **"Too many photo requests from you just now."** The message says how long to wait before you try again.
- **"Oblique photos are busy, or this server's daily allowance is used up."** Try again later.
- **"Oblique photos are unavailable right now."** The photo service is down. This is usually temporary, so try again in a few minutes.
