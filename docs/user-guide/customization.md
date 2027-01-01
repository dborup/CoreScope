# Customization

The customizer changes how CoreScope looks and behaves in your browser: colours, colour-blind palettes, timestamps, distance units and more.

## Opening the customizer

- **On a computer:** click the palette button (**Customize**) at the top right, next to search and favorites.
- **On a phone:** tap **More** in the bottom bar, then **Customize**.

The first time, the panel opens on the **Theme** tab. After that it opens on the tab you used last, until you reload the page. Close it with the **×** in its header.

Your changes show at once and are kept in this browser only. Other visitors do not see them, and another browser or device starts from the site's own settings.

## Tabs

A visitor sees four tabs: **Theme**, **Colors**, **Display** and **Export**. A number on a tab shows that you have changed settings there. A small dot next to a changed setting is **Reset to server default**: click it to undo that one setting.

The operator can hide tabs for everyone (see [For operators](#for-operators)). Three more tabs, **Branding**, **Home** and **GeoFilter**, are operator settings and appear only after [Site admin](#site-admin) is unlocked.

## Theme

### Theme presets

Eight ready-made themes: **Default** (MeshCore blue), **Ocean**, **Forest**, **Sunset**, **Monochrome**, **High Contrast**, **Midnight** and **Ember**. The one in use is highlighted.

A preset sets the page colours for light and dark mode together. **High Contrast** also sets the [node role colours](#node-role-colours) and the packet type colours. Picking one **replaces most of your other customizer changes**, including Display settings such as timestamps and the distance unit. **Default** removes them. Your [colour-blind pick](#colour-blind-palettes), base map, **Show encrypted channels** and **Path Display** choices stay. To keep your changes, [download them](#export) first.

### Colours

The tab edits the mode you are in. Its heading says **Light Mode** or **Dark Mode**; switch the dark mode toggle at the top of the page to edit the other one.

The main colours are **Brand Color**, **Navigation**, **Nav Text**, **Background**, **Text**, and the three status colours **Healthy**, **Warning** and **Error**. Below them, folded groups hold the rest:

- **Advanced**: more page colours (hover, borders, cards, panels, inputs, table rows, the 1-byte path hash warning and the observer score colours).
- **Terrain profile chart**: the colours of the Map's Path profile chart.
- **Owner badge**: the badge on an antenna height that a node's owner set (in the Path profile and the node page's antenna section).
- **Antenna sites map layer**, **Heat map**, **Areas (DAGI) map** and **Map shown area**.
- **Live moments cards**, **Live kiosk tiles**, **Live follow a packet**, **Live seasonal: Santa and snow** (the sleigh's parts and the snowflakes, when the operator has switched the seasonal overlay on) and **Live scope colours**.
- **Analytics hardware and power cut** and **Analytics propagation**.
- **Fonts**.

## Colors

### Node role colours

One colour per role: **Repeater**, **Companion**, **Room Server**, **Sensor** and **Observer**. They are used on the [Map](map.md), the [Live](live.md) page and in node badges.

### Colour-blind palettes

Under **Optional: Colorblind-Safe Preset** you can swap the map and chart colours for a palette made for colour vision deficiency: the five node role colours, the confirmed / suspected / unknown colours of multi-byte paths, the route and heat map ramps, and the Live moments, follow and scope colours. The page's **Healthy**, **Warning** and **Error** colours stay as they are.

- **No preset (use operator / custom colors)**: the default.
- **Default (Wong 2011)**
- **Deuteranopia-tuned**
- **Protanopia-tuned**
- **Tritanopia-tuned**
- **Achromatopsia (monochrome)**: shades of grey only. Nodes are then told apart by marker shape and letter.

Your pick is kept in this browser after a reload. If a palette has a role colour with less than 3:1 contrast against the map in the current mode, a warning under it names that role.

**Reset to default Wong** applies the Wong 2011 palette and clears your saved pick.

**Simulation overlay** shows the whole page as a person with **Deuteranopia**, **Protanopia**, **Tritanopia** or **Achromatopsia** would see it. It is a preview only: it is not saved, and a reload turns it off.

### Packet type colours, heat map and markers

- **Packet Type Colors**: one colour per packet type.
- **Heatmap Opacity**: the heat map's strength on the Map page (**Nodes Map**) and on the Live page (**Live Map**).
- **Marker Stroke**: the outline around each map marker. **Color**, **Width** (0 removes the outline) and **Opacity**.

## Display

The Display tab holds settings for how data is shown. Some sections appear only where the server offers the feature behind them.

Always shown:

- **Timestamps**: **Relative** ("3m ago") or **Absolute**, in **Local time** or **UTC**. With Absolute, pick the **Format**: ISO, ISO + ms, or your browser's locale. A **Custom Format** field appears only if the operator allows it.
- **Distances**: **Default (km)**, **Kilometers (km)** or **Miles (mi)**.
- **Gesture Hints**: **Reset gesture hints** shows the first-visit swipe hints on a touch screen again. The row-swipe tip appears only on the Packets list, on a screen 768 px wide or narrower. The edge-swipe tip appears only on a touch screen wider than 768 px, where a swipe from the left edge opens the menu. On a narrower screen the bottom bar's **More** opens the menu, and there is no tip.
- **Channels**: **Show encrypted channels** also lists channels with no known key, as "Encrypted (0xAB)" with no name. Off by default.
- **Path Display**: what to do with short (1-byte) path-hash hops, which often match several nodes. **Show**, **Mark uncertain hops** or **Hide**.
- **Live Map**: how the Live page replays one packet when you follow it (speed, length, and how long it waits for late reports).
- **Live kiosk**: text size and screen-edge margin for a TV or wall screen showing the Live page in kiosk mode.
- **Live scope legend**: how long a scope stays listed on the Live page, and how many are listed at most.
- **My Mesh (Home)**: the view Home opens with (**Overview** or **List**), whether the map panel starts open, which trend windows the List shows (24 hours, 7 days or both), and when a skewed clock or a low observer score is marked on a node's status in the List (the List's default sort puts marked nodes first; point at a mark, or tap it, to see the reasons). A link that names a view or the map still wins. A change shows on Home at once.
- **Observer score**: read-only, see [below](#observer-score-display-tab).

Shown only where the server offers the feature:

- **Map Tiles**: the base map for light and dark mode, when the site has base maps set up.
- **Terrain Profile** and **Share previews**: see [below](#terrain-profile-display-tab).
- **Antenna Sites**, **DHM Map Overlays**, **Ancient Monuments**, **Oblique Photos** and **Predicted reach**: your defaults for these map features.
- **Danish Areas**: see [below](#danish-areas-display-tab).
- **Live Moments**: whether the Live page shows [Moments](moments.md) by default, and which kinds.

### Terrain Profile (Display tab)

Shown only where the server offers the Map's Path profile tool:

- **Antenna heights** per node role and for a map point, and the default
  **elevation model**. These are defaults: a height in a link, a height you
  type and one the operator set in server config all take precedence.
- **Prefer owner heights** (on by default). On, an antenna height that a
  node's owner proved and this site approved stands against your role
  heights. Off, your role heights replace owner heights too, in your own
  profiles only. See [Setting your node's antenna height](antenna-height-claims.md).
- **Share previews**, when the server offers them. **Copy link shares a
  preview** picks whether Copy link hands out a link that shows a preview
  card in chats, or the plain map link. The card's theme and whether it
  shows node names are set by the operator. The card is drawn on the server
  with the operator's saved palette, not the colours you set here. See
  [Share previews](../share-previews.md).

### Share previews for node links

When the server shares node cards (`share.nodes.enabled`), the same **Copy
link shares a preview** switch also decides what **Copy URL** on a node's
page and in the Nodes side pane hands out: a link that shows a card of the
node in chats (repeaters, rooms and sensors), or the plain node link. On a
server without the Path profile tool, the switch has a **Share previews**
section of its own on the Display tab. See
[Share previews for node links](../node-share-previews.md).

### Share previews for packet links

When the server shares packet cards (`share.packets.enabled`), the same
switch also decides what **Copy link** on a packet's detail pane, on the
`#/packet/<id>` page and in the **View Path** modal hands out: a link that
shows a card of the packet's path in chats, or the plain packet link. See
[Share previews for packet links](../share-previews.md#packet-links).

When the server previews area links (`share.areas.enabled`), the switch's
hint names them too. Nothing on the site copies an area link yet; a
hand-made `/p?kommune=<code>` link previews the area's name. See
[Share previews for area links](../share-previews.md#area-links).

When the server shares growth cards (`share.growth.enabled`), the same
switch decides what **Share** on Analytics → Growth hands out: a
`/p?growth=<YYYY-MM>` link that shows a card of the month, or the plain
Growth link. See
[Share previews for growth links](../share-previews.md#growth-links).

When the server shares Network Digest cards (`share.digest.enabled`), the
same switch decides what **Copy link** on Tools → Network Digest hands out:
a `/p?digest=` link that shows a card of the last seven days, or the plain
Digest link. See
[Share previews for Network Digest links](../share-previews.md#network-digest-links).

### Danish Areas (Display tab)

Shown only where the server has DAGI on: **Show the Danish area filter**
(`showControl`) and **Show the note about nodes with no position**
(`showHiddenNotice`), both on by default. With the filter off, a link's
`kommune=`, `postnr=`, … is removed and not applied. See
[Area Filter › Your settings](area-filter.md#your-settings-customizer).

### Observer score (Display tab)

Read-only. It shows the values this instance scores observers with: the
points of each item, when packets lag, when neighbour reports count as
stopped, and the cap for an Offline observer (`observerScore` in the
operator's `config.json`), plus the Online/Stale thresholds and the clock
limits the score shares with the Status column and the clock badge. A line
above the values says whether the operator set them or they are the built-in
defaults (no usable `observerScore` section). A viewer cannot change them,
and they are not part of an export. See
[Observer score](owner-guide.md#observer-score).

## Export

The **Export** tab saves and restores your changes.

- **Download JSON** saves your changes as `corescope-theme.json`.
- **Import File** loads such a file. It replaces your current changes and applies the file at once. A line under the buttons then says that the file was imported, or what is wrong with a file that is not valid. Saved packet filters in the file replace the ones saved in this browser, as favorites do. If that would delete or change a filter you saved here, you are asked first, with up to five of their names; **Cancel** leaves everything as it was, and so does an **OK** after your saved filters changed in another tab while the question was open; then you import the file again. A file without saved filters, or with none that are valid, leaves yours as they are.
- **Copy** copies the same JSON to the clipboard.
- **Raw JSON** (folded) shows it.
- **Reset All Customizations** appears when the file holds something (favorites, My Mesh nodes and saved filters count too), or you have picked a base map. After a confirmation it removes all your changes, including your colour-blind pick, **Show encrypted channels**, **Path Display**, your base map choice and the map layer choices you made on the Map page. Your favorites and My Mesh nodes stay.

The file holds the settings you changed, not the full theme, plus your favorites, the My Mesh nodes kept in this browser and the packet filters you saved on the Packets page (`savedFilters`). Importing a file brings those back too. Your colour-blind pick, **Show encrypted channels** and **Path Display** are not in it.

Saved filters are written into the file exactly as you typed them. A filter such as `channel == "#our-group"` or `payload.text contains "…"` names a channel or message text, so check your filters before you share the file. Only your own filters are exported, never the built-in starters. On import, a filter needs a name of 1–64 characters and a filter of 1–500 bytes; other entries are skipped, and at most 200 filters are kept. A saved filter that is longer than that is not written into the file; the Export tab names it. The file holds your first 200 saved filters; if you have more, the Export tab says how many do not fit. **Reset All Customizations** keeps your saved filters. On a phone, saved filters can be imported, but the Packets page does not show the filter field there, so you use them on a wider screen.

### Site admin

At the bottom of the Export tab, the operator can unlock **Branding**, **Home** and **GeoFilter** with the admin API key. The server checks the key and it is not kept: **Lock**, or a reload, hides the tabs again. An admin also sees a **Tools** link to the GeoFilter Builder here.

## For operators

### Site-wide defaults in config.json

The customizer only changes one browser. To change the defaults every visitor gets, set them in `config.json`:

- `theme` and `themeDark`: page colours for light and dark mode.
- `nodeColors` and `typeColors`: role and packet type colours.
- `branding`: site name, tagline, logo, home link and favicon (the **Branding** tab).
- `home`: the Home page's hero text, steps, FAQ and footer links (the **Home** tab).
- `timestamps`: the default timestamp display.
- `customizer.disabledTabs`: tabs to hide from everyone, for example `["display"]`.

A downloaded file uses the same section names for these keys, so you can style the site in the customizer, download the file and copy its sections into `config.json`. See [Configuration](configuration.md) for each key.

### Branding and Home tabs

After unlocking Site admin:

- **Branding**: **Site Name**, **Tagline**, **Logo URL**, **Home URL** and **Favicon URL**.
- **Home**: **Hero Title**, **Hero Subtitle**, **Steps**, **FAQ / Checklist** and **Footer Links** for the [Home page](getting-started.md#home).

Changes made here are still kept in your own browser only, like any other customizer change. Download them and copy them into `config.json` to give them to every visitor.

### GeoFilter tab

**Geographic Filter** shows the active polygon on a small map. Its edit controls (buffer, **Server API Key**, **Save to server**, **Remove filter** and pruning) stay hidden until the server confirms write access.

See [Geographic Filtering](geofilter.md) for the full guide, including the API, the prune script, and the standalone GeoFilter Builder.
