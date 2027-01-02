# The owner guide: what you can enter when you own a repeater

You run a repeater or a room server. This page shows the whole path, from signing in to where your data shows up:

1. [Sign in with your companion](#1-sign-in-with-your-companion).
2. [Link your repeater or room server](#2-link-your-repeater-or-room-server) to your account.
3. [Enter your station data](#3-enter-your-station-data): height, hardware, antenna, power and more.
4. [Add a station photo](#4-add-a-station-photo).
5. [See where your data shows up](#5-where-your-data-shows-up): the node page, predicted reach, the terrain profile and Analytics.

Each step is short. You need your companion radio, the MeshCore app, and your node's admin password.

The site's operator decides which of these parts are on. If a button on this page is missing, that part is off on this site. Operators: see [Configuration → Owner accounts](configuration.md#owner-accounts) and [Configuration → Owner antenna heights](configuration.md#owner-antenna-heights).

## 1. Sign in with your companion

Your companion radio is your account. There is no password and no e-mail.

![The sign-in card on a phone: Sign in with Bluetooth, Sign in with USB, and the code steps below](img/owner-guide/owner-signin-phone.png)

1. Open **Home** and tap **Sign in to keep My Mesh on every device**, or go to `#/account`.
2. Close the MeshCore app on your phone first. A companion talks to one app at a time.
3. Choose how:
   - **Sign in with Bluetooth**: your companion has Bluetooth firmware and is close by.
   - **Sign in with USB**: your companion has USB firmware and is plugged into this computer.
   - **The code**: works in every browser. You put a short code in your companion's name and send a flood advert.
4. Pick your companion in the browser's list. It signs a one-time challenge. Its private key never leaves the radio.
5. The page says **Signed in as** your companion's name. Tap **This is me**.

Bluetooth and USB work in Chrome, Edge and Brave. Safari, Firefox and every iPhone do not have them: use the code there. Your companion must have been heard by the site once (one flood advert is enough).

![The same sign-in card on a desktop browser](img/owner-guide/owner-signin-desktop.png)

All the details, including the code steps: [Your owner account → Signing in](owner-account.md#signing-in).

## 2. Link your repeater or room server

A link tells the site that you run the node. Repeaters, room servers and Scouts that run on a repeater, room server or companion can be linked. A Scout that runs on a companion is linked with the code only: set its name in the app and send a flood advert from there (see [Your owner account → Linking your nodes](owner-account.md#linking-your-nodes)).

First add the node to **My nodes**: search for it on Home under **My Mesh**. Then open the account page at `#/account?tab=links`.

### In one click: Link with Bluetooth or USB

![Link with Bluetooth or USB on a phone: the node is chosen and its admin password typed in](img/owner-guide/owner-link-phone.png)

1. Close the MeshCore app on your phone.
2. Under **Link with Bluetooth or USB**, choose the node and type its **admin password**.
3. Tap **Link over Bluetooth** or **Link over USB**, and pick your companion in the browser's list.
4. The page shows three steps: log in to the node as admin, log out, link it to your account.

![The three steps done: Linked. You are an owner of this node by admin login (self-reported).](img/owner-guide/owner-link-done-desktop.png)

Nothing on the node changes. Your browser logs in through your companion, and logs out again.

- **A blank password and the factory password `password` are refused** before anything is sent. Anyone can try those, so they prove nothing. Change the password first with the node's `password <new>` command.
- **The password never leaves your browser.** Your radio sends it to the node, encrypted. The site never sees it.
- **"No answer"** means a wrong password, or the node is out of reach of your companion.
- The node must be in your companion's contacts. It is once your companion has heard one of its adverts.

### Self-reported or verified

The plain **Link over Bluetooth / USB** makes you an owner by **admin login (self-reported)**. (Where the operator has turned on one-click verification, **Link and verify over Bluetooth / USB** makes you a verified owner instead. See [Your owner account](owner-account.md#link-and-verify-over-bluetooth-or-usb).) The site cannot check the login itself, so:

- the node's row on your account page has the badge **Admin login**, and other owners see you as **Admin login (self-reported)**;
- the public "N verified owners" count leaves you out;
- a verified owner who was there before you can object to you.

![The node's open row: the Admin login badge, Open node page, Edit station data, Show me publicly as owner and Leave this node](img/owner-guide/owner-card-desktop.png)

You become a **verified owner** with the code in the node's name. On the account page, tap **Link a node**, tick the node and tap **Get one code**. Then run two commands on the node, over USB or with remote admin in the MeshCore app:

- `set name` with the suggested name: your node's name with the code at the end;
- `advert`: a flood advert.

When an observer hears it, your self-reported link becomes a verified one. Give the node its old name back with `set name`, and send one more `advert`.

Both kinds of owner can enter station data in the same way. More about links, co-owners and leaving: [Your owner account → Linking your nodes](owner-account.md#linking-your-nodes).

## 3. Enter your station data

Once the node is linked, you fill in its station data on the node page. No code and no advert are needed.

1. On the account page, open the node's row and tap **Edit station data**. Or open the node page while signed in and tap **Edit** in the **Station** card's header.
2. The fields open in place of the card (on a phone, in a sheet from the bottom of the screen). They say **You own this node**, and start from the values in use.
3. Fill in or change what you know. Every field is optional.
4. Tap **Save**. After a moment the page says **Saved.** and the **Station** card shows the new values. **Cancel** throws away what you typed.
5. To take something away, use **⋯** in the card's header: **Remove height** or **Remove details**. Each asks first.

A link to the node page that ends in `&edit=1` opens **Edit** at once for an owner. Anyone else sees the card. The missing items under **Station details N of 6** on My Mesh are such links: each opens **Edit** at its own field.

While something is missing, you also see **Station details N of 6** in the **Station** card itself, right under its header, with a bar and one chip for each missing item: the antenna height, hardware, antenna type, battery size, solar panel or a photo. Battery and solar count only when the station's power includes them. Tap a chip to open **Edit** at that field. The count is the same as on My Mesh. Once all six are given, the bar and the chips are gone and **Edit** turns into a quiet button. Only the node's owners see the meter; visitors see the card alone. On a site that has no terrain heights, the node page shows no meter (it cannot read your height there), but My Mesh still does.

![The owner form on a phone: You own this node, Set the height with 18.5 m](img/owner-guide/owner-station-form-phone.png)

### The fields

| Field | What to enter | Unit and range |
|---|---|---|
| Antenna height | Height of the antenna above the ground | 0–100 m, steps of 0.1 m |
| Hardware | Your board, from the list (or **Other** and a model name) | — |
| Antenna type | omni, yagi, panel or other | — |
| Gain | The antenna's gain | −5 to 20 dBi, steps of 0.1 |
| Direction the antenna points | Where a yagi or panel points, clockwise from true north | 0–359°, whole degrees |
| Beamwidth | The horizontal beam of a yagi or panel (needs a direction) | 10–180°, whole degrees |
| TX power at the antenna port | Power at the antenna port, after any amplifier | −9 to 37 dBm, steps of 0.1 |
| Cable and connector loss | Loss in the cable and connectors between radio and antenna | 0–20 dB, steps of 0.1 |
| Power | mains, solar, battery (one or more) | — |
| Battery capacity | Battery size (needs power battery) | 0.1–5000 Wh |
| Solar panel | Panel size (needs power solar) | 0.1–500 W |
| Installation | Where the antenna sits, in five groups: on a building (roof, chimney, wall, balcony), indoor (attic, window, indoor), high places (mast, tower, tree), mobile (vehicle, portable) and **Other** with a short note | note: up to 32 characters |
| Public contact | For example a call sign. Shown on the node page | up to 32 characters |
| Contact for this site’s administrator | How the administrator can reach you | up to 32 characters |

A field only shows when it applies. For example, **Direction** shows for a yagi or a panel, and **Battery** when you tick battery. A decimal comma works too (`1,5`).

TX power is what leaves the radio at the antenna port. The firmware's `set tx` value is the chip's drive level, which is not the same on a board with an amplifier.

![After Save on a desktop: the Station block with every value, Saved., and the change log](img/owner-guide/owner-saved-desktop.png)

### What is used at once, and what waits

- **Used at once:** everything you save, the public contact and a hardware model typed in by hand included.
- **Waits for an administrator:** only station photos (step 4), and all your changes while probation is on for you or another owner has objected to you.
- The **Contact for this site’s administrator** is never shown publicly, and never to other owners.

### Several owners, the change log and objections

A node can have more than one owner, for example a club. The newest change wins.

![The change log on a phone: You (admin login), the date, In use, and what changed](img/owner-guide/owner-changelog-phone.png)

- **Change log.** Under the card, the **Change log** lists every change: when, who (*You*, *Co-owner A*, *Co-owner B*, never a name) and whether it is in use, replaced or waiting. Only the owners of the node see it.
- **Co-owners** are never shown by name, key or account. When someone links your node, you get a notice on the account page.
- **Object.** If you are a verified owner, were there first and do not know a new co-owner, tap **Object** next to them within 30 days. An administrator decides. While an objection is open, that co-owner's changes wait for the administrator.
- **Probation is off unless the operator turns it on.** When it is on, a new co-owner's changes wait for an administrator for the first hours after joining. Proving the node later does not start it again.
- A node takes at most 100 changes a day through links, from all owners together.
- The node must send its position in its adverts before you can set station data. If it stops sending one, you can still remove your data with **Remove my station data**.

## 4. Add a station photo

Show the mast, the antenna or the view. Up to eight approved photos are shown per node (the operator may set another number). The first is the node's **primary photo**: the one in the map popup and on the node's share card.

![The photo part on a phone: the text about the review, and the preview of the chosen photo](img/owner-guide/owner-photo-preview-phone.png)

1. On the node page, tap **Edit**: a verified owner finds **Upload photo** under the fields. An owner linked with an admin login: after **Save** with station details (step 3), **Photos of the installation** appears under **Saved.**. With the code steps, it appears once the advert with the code is heard.
2. Tap **Choose photos**. You can choose several at once, as many as can still wait for review for the node (five unless the operator set another number); the rest are left out, and the page says so. Check the previews: each is exactly what is sent. A verified owner can tick **Make primary when approved** under one of them.
3. Tap **Upload photo** (with several: **Upload 3 photos**). The photos are sent one at a time, each with its own progress bar, and the line under each then follows it: waiting for review, then shown. When the site is busy, the upload waits as long as the site asks and then goes on by itself.

For the code steps, see [Setting your node's antenna height](antenna-height-claims.md). You can come back to the claim's link within 7 days to add another photo.

![The photo waiting for review on a desktop, with Add another photo](img/owner-guide/owner-photo-waiting-desktop.png)

**What the photo must be:**

- A JPEG or PNG file, at most 8 MB and 16 megapixels.
- No people or faces, house numbers, street names, number plates, screens or documents, and no text other than on the equipment. An administrator rejects a photo that shows any of these.

**What happens to it:**

- **In your browser:** the photo is made at most 2048 px wide or tall and turned the right way up. Its location (GPS) and camera data are removed before anything is sent.
- **On the site:** it makes a new JPEG, at most 1600 px wide or tall, without any camera data (no location, no camera model, no date). The file you sent is not kept.
- **Review:** an administrator looks at every photo before it is shown, under a checklist. That never happens automatically, unless the operator turns on `photos.autoApproveVerified` (off by default): then a photo a verified owner uploads while signed in is shown at once, and an administrator can still remove it afterwards. Photos sent with a claim's request id, and from self-reported owners, are always reviewed first.

![The administrator's Photos view: the checklist above the photo, the tick box, Approve and Reject](img/owner-guide/admin-photo-review-desktop.png)

**When it goes away:**

- A new upload never replaces a photo still waiting for review. A node can have up to five waiting at once, also counting those a co-owner sent; one more is refused with "this node already has 5 photos waiting for review" until the administrator decides on one.
- A photo that waited 7 days without a decision is removed. Upload it again.
- A ninth approved photo replaces the oldest one, but never the primary photo. A newly approved photo goes last, so the primary photo stays the same.
- New station details replace the photos too, unless **Keep the photos shown on this node’s page** stays ticked under the details. It shows only when the node has photos, and is ticked by default.
- A browser that already loaded an approved photo may keep its copy after the photo is removed.

**Your photos (verified owners):** above **Upload photo**, **Your station photos** shows every photo of the node, also those waiting for review. Only the node's owners see this list.

- The star makes a photo the **primary photo**; the arrows move it left or right. This needs no new review, because the photo is already approved.
- **Make primary when approved** on a waiting photo puts it first once an administrator approves it.
- The bin removes a photo, approved or waiting. Tap it twice: the first tap asks **Confirm remove**.
- When the node has all its approved photos, the list says that the next approval replaces the oldest one, never the primary.

**The gallery:** on the node page, a tap on the photo in the **Station** card opens all approved photos. A tap on one opens it large: swipe, or use the arrow keys, to see the next one, and **Close** or Esc to go back. The link of the page then names that photo (`?photo=`), so it can be shared.

## 5. Where your data shows up

### The station card on the node page

Everyone sees the approved values in the **Station** card of the node page, in the **Antenna and station (owner)** section. Signed-out visitors too. A row with no value is left out.

![What a visitor sees on a phone: the Station block with hardware, antenna, gain, direction, radio, power and the photo](img/owner-guide/public-station-phone.png)

- **Antenna** shows the type, the gain, the direction with the beam (`135° (SE) · 40° beam`) and the height you gave, such as `18.5 m above ground`.
- **Radio** shows the TX power, the cable loss and the EIRP: TX power − cable loss + gain.
- **Power** shows the sources, with the battery and panel sizes.
- The newest approved photo is a thumbnail on the card: on the right on a desktop, beside the title on a phone. A tap opens all the approved photos, each with "Confirmed by the owner" and the date.
- Under the card: "Given by the node owner · confirmed" and the date, with the **Verified owner** badge. On a self-reported node it says "Self-reported by the owner", with the outlined badge and its caveat.
- Visitors on a node with an owner see "Is this your node? **Sign in to manage it**" instead of the code form. On a node with no owner, or a self-reported one, the claim is behind **Claim this node**: the height, **Get code**, then the code in the name. Signed in, that code also links the node to your account, so **Edit** is there for the details and a photo once the advert arrives.

![The node page on a desktop: the Station block, the approved photo and its caption](img/owner-guide/public-station-desktop.png)

### Predicted reach and the terrain profile

On sites with terrain data, your values make the models better:

- **Predicted reach** for your node starts from your TX power, gain and cable loss. Each value you gave is marked **(owner)**. A yagi or panel with a direction is drawn as a beam, not a circle. Without a beamwidth, a yagi is drawn with 60° and a panel with 90°, marked as assumed.
- A visitor can turn this off with **Use the owner's values for this node**. Their browser remembers that.
- The **terrain profile** between two nodes uses your antenna height instead of an estimate. Its link line shows the **Path loss** and the margin in each direction, with your radio and aim.

### Analytics: Hardware, Power cut and Owners

Three Analytics tabs count owner data. **Hardware** and **Power cut** count only approved station data. Hidden nodes are left out.

- **Hardware** (`#/analytics?tab=hardware`): which boards the stations run, ESP32, nRF52 or other, by role and by device. Owner-confirmed stations and observers are counted apart.

![The Hardware tab on a phone: owner-confirmed stations by board family](img/owner-guide/analytics-hardware-phone.png)

- **Power cut** (`#/analytics?tab=power`): which stations keep running when the mains fails, from the power sources you gave:

| Class | Power sources |
|---|---|
| Independent | solar and battery |
| Rides through | mains and battery, no solar |
| Battery only | battery, no mains or solar |
| Daylight only | solar without a battery |
| Goes down | mains only |
| Unknown | no power sources given |

There is no runtime in hours: the site does not measure consumption. The station list shows your battery and panel sizes.

![The Power cut tab on a desktop: the classes, by role, and the station list with battery and solar](img/owner-guide/analytics-power-desktop.png)

- **Owners** (`#/analytics?tab=owners`): how many nodes have an owner, how much of the network is covered and how complete the station data is. The totals count every link, whether the owner opted in or not, and name no one.
- **The public owner list** on the Owners tab names only owners who opt in. To opt in, open the node's row on your account page and tick **Show me publicly as owner** (it puts you on the public owner list and in the owner count on the node page). If you opt in, your newest public contact saved through a link becomes your name there. Without a public contact you are listed as "Anonymous owner".

## Set your observer's position

An observer is a device that uploads what it hears (an MQTT uplink). The **Observers** page has a **Position** column, and the observer's own page and its My Mesh card show the same thing:

- **8200 Aarhus N** (an example): the observer's node sends its own position in its adverts, and the site names the postnummer that position is in. A position outside Denmark, or one with no postnummer, reads **GPS**.
- **≈ 8000 Aarhus C** (an example): no position of its own, so the site estimates the postnummer from the observer's neighbours. Shown only where the operator turned the estimate on.
- **None**: no position. The observer is not on the map, and distance and coverage features leave it out.

Tap **None** or the **≈** chip for these steps. `#/observers?position=none` lists the observers without a position (in the region you have selected, if any).

The **≈** estimate comes from the observer's neighbours. The site takes its 20 strongest neighbours (the most packets heard), keeps those with a position of their own that are not hidden, and drops any more than 30 km from the strongest of them. The estimate is their average position, weighted by the packets heard. The marker goes on a fixed point inside the postnummer the estimate falls in, or the nearest postnummer within 10 km when the estimate is at sea or abroad; farther out, the observer gets no position. In central København, where many postnumre are a single street, those named København K, København V or Frederiksberg C count as one area per name: the marker goes on a fixed point inside the largest of them, shown with their lowest code (≈ 1050 København K). The marker is never on the estimate itself: the estimate is only as good as the neighbours, and the postnummer shows roughly where the observer is without pinning a house. The **Position** card on the observer's own page lists the neighbours under **Estimated from N neighbours**, with packets heard, weight and km from the marker (`#/observers/<id>?section=obs-placement` opens it); the observer's Map popup draws them (see [Estimated observer positions](map.md#estimated-observer-positions)).

On the observer's own page, and in the panel that opens from its row on the **Observers** page, the town (or **GPS**) is a link to the **Map**. The Map draws the postnummer's outline, fits the view to the area and the observer, and opens a small box with the observer's name above the area. Tap the observer's marker for its full details. The link only shows the area: it does not change the Danish area or **Area** you have selected, and the map and the node lists stay as you had them. Back returns to the observer.

The link is `#/map?observer=<id>&showpostnr=<postnummer>`. Without `showpostnr`, `#/map?observer=<id>` centres the Map on the observer with no area. `<id>` is the observer's id as on its own page (`#/observers/<id>`).

CoreScope takes an observer's position **only from its own node adverts**. A position of `0, 0` counts as none: that is the firmware default before anyone sets one.

### Repeater or room server

1. Set the position in decimal degrees, for example `set lat 55.6761` and `set lon 12.5683`. Without the command line, connect over USB at [config.meshcore.io](https://config.meshcore.io) and set the location there.
2. Send an advert with `advert`, or wait for the automatic one. A repeater sends one every 12 hours by default. No reboot is needed.
3. Still missing? `get advert.loc` must not say `none`. Set it with `set advert.loc prefs` (send the position from `set lat` / `set lon`). A node with GPS can use `share` instead, to send its live GPS fix.

### Companion

1. Set the position in the MeshCore app, **and** turn on sharing your location in adverts. It is off by default on a companion.
2. Send an advert from the app. A companion advertises only when you tell it to.

The exact menu names in the app are not given here yet: they have not been checked on a current app.

### What does not set a position

The uploader's IATA code (for example `CPH`) is a region, not a position. It never puts the observer on the map as GPS.

Sources: MeshCore `docs/cli_commands.md` ("View or change this node's latitude/longitude", "Send a flood advert", "View or change the GPS advert policy"), `docs/faq.md` (config.meshcore.io, the 12-hour advert), `src/helpers/CommonCLI.cpp` (`set advert.loc`, available on every repeater and room server build) and `src/helpers/CompanionNodePrefs.h` (`advert_loc_policy = 0`, no location in a companion's adverts), checked at MeshCore commit `a292187`.

## Score data

Each packet an observer reports can carry the radio's packet **score** (0–1000). The radio computes it from the SNR and the threshold of the spreading factor (SF) it scores for. The **Score data** section on the observer's page (`#/observers/<id>?section=score-data` opens it) checks that score over the last 7 closed days (UTC), and says which applies:

- **Score fits SF8** (the network's SF): the score works out as expected.
- **Score fits SF10, not SF8**: probably an LR1110, LR1121 or LR2021 radio. Their firmware scores as if at SF10; a firmware fix is pending (meshcore-dev/MeshCore#4125).
- **Score looks constant**: the score does not come from the radio. The Home Assistant integration (meshcore-ha) sends 1000 on every packet. Other software that does the same can be spotted on an SF7, SF8 or SF9 network: nearly every packet below 0 dB SNR has a score of 1000, and almost none has a score between 0 and 1000. An LR11x0 radio, which scores as if at SF10, can look the same when it hears only short packets. At SF10 and above a radio's own score can reach 1000 below 0 dB, so there only meshcore-ha is named.
- **Score threshold changed**: the threshold measured from the score moved during the window by more than 2 dB, over two or more days on each side. A new radio or new firmware moves it by one SF step (2.5 dB) or more; a smaller move is treated as day-to-day noise. Probably a new radio or new firmware. The section shows both values and the day it changed. The check gives a verdict again once fewer than two days from before the change are left in the window.
- **No score sent**: the observer's software does not send one.
- **Not enough data to tell**: fewer than 3 days or 200 observations in the window, or too few scores between 0 and 1000.
- **Score fits no SF clearly**: the section shows the threshold it measured.

It is a hint about the score data, not about how well the observer hears, and it does not change the observer score below. SNR and the link margin in the packet view do not depend on it.

## Observer score

The **Observers** page has a **Score** column: 100 % means the observer is set up well. Click or tap a score for its breakdown. Each item that cost points opens its own help. `#/observers?sort=score&dir=asc` lists the lowest scores first.

This observer score (0–100 %) is not the packet **score** (0–1000) each observation has: see [Score and link margin](packets.md#score-and-link-margin).

The same score and breakdown are at the top of the observer's own page (`#/observers/<id>?section=score` jumps straight to it) and in the **Score** row of its **Observer reporting** block in My Mesh.

At the default weights:

| Item | Points | What costs points |
|---|---|---|
| Reporting | 30 | Stale costs half; Offline or no status costs all of it |
| Position | 20 | An estimated position costs half; none costs all of it ([how to set it](#set-your-observers-position)) |
| Packets | 20 | Packets stopped more than 60 minutes before the last status costs half; never a packet costs all of it. Not scored while offline |
| Clock | 20 | Timestamps without a time zone cost half; a clock 5 minutes off costs half, 1 hour off all of it (at most 20) |
| Neighbour reports | 10 | Reports that used to arrive but stopped for 48 hours. An observer that never sent one loses nothing |

An Offline observer's score is capped at 30 %. The operator can change the points and limits (`observerScore` in `config.json`); **Customize › Display › Observer score** shows the values this instance uses.

### Score: reporting

An observer is Online, Stale or Offline by when CoreScope last heard from it: a status message or a packet. Check that the uploader is running (for example `systemctl status mctomqtt` on a Linux host, or `get mqtt.status` on the observer firmware). Check the broker address and login, and the network. Status goes to `meshcore/<IATA>/<public key>/status`. If the operator limits observers to some regions, the IATA code must be one of them.

### Score: position

The observer's node sends no position of its own. An estimated postnummer costs half; none costs all of it. [Set your observer's position](#set-your-observers-position) has the steps for a repeater, a room server and a companion.

### Score: packets

Status arrives, but packets do not. On the observer firmware, `get mqtt.rx` must be on and the broker's filter must not be `none`. With meshcoretomqtt, the radio needs a firmware build with packet logging (`MESH_PACKET_LOGGING=1`); without it only status is sent. With meshcore-packet-capture, check the link to the companion radio. Check the IATA code too: a per-source region filter drops packets but keeps status (the operator's global observer-region limit drops both).

### Score: naive timestamps

The observer sends timestamps with no time zone, and they were more than 15 minutes off. Update the uploader (current meshcoretomqtt and meshcore-packet-capture send UTC with a time zone, and so does the observer firmware), or set the host's clock to UTC. The warning clears 24 hours after the last off timestamp.

### Score: clock offset

The observer's receive times differ from other observers' for the same packets by 5 minutes or more. The time comes from the uploader's host, or the observer firmware's own clock, not the radio. On a Linux host, turn on time sync (NTP) and check it with `timedatectl`. On the observer firmware, check `get mqtt.ntp.diag` and set a time server with `set mqtt.ntp <host>` if needed.

### Score: neighbour reports

The observer used to send neighbour reports but stopped. On the observer firmware, `get mqtt.neighbors` must be on for a CoreScope broker (`set mqtt.neighbors on`), and `get mqtt.status` shows when the next report is due. Check the clock too: a report more than 15 minutes ahead, or with no time zone in its timestamp, is not counted, and a clock running behind makes reports look old.

Sources: CoreScope's ingestor (`cmd/ingestor/main.go`, `db.go`), the observer firmware's `MQTT_IMPLEMENTATION.md` (agessaman/MeshCore, `release/observer-1.19.0`), meshcoretomqtt's README and `bridge/message_parser.py`, and meshcore-packet-capture's `config.toml.example`.

## Exit node

An exit node is an observer that bridges the mesh to the internet: a companion radio with an agent program that connects it. CoreScope labels these observers **Exit node**. The label only describes the observer. It grants no access and changes nothing about how its packets or its position are used.

### Where you see it

- **Observers** page: an **Exit node** badge after the observer's name, and an **Exit node** column that reads **Defined** or **Measured** (`#/observers?sort=role` sorts by it). The summary above the list has an **N exit nodes** link to `#/observers?role=exitnode`, which lists only the exit nodes; it is there while the site has any. On a phone, the panel that opens from a row has a **Role** row (or an **Exit-node hint** row for a measured one).
- The observer's own page: a **Type** card that says **Exit node** and where that comes from, and, while the operator has the hint turned on, an **Exit-node hint** table (`#/observers/<id>?section=exit-hint`).

### Three sources, the device first

1. **The device says so.** The observer's status message contains `"role": "exitnode"`. The **Type** card reads "reported by the device".
2. **A firmware rule.** The device has never sent `role`, and its firmware or client version starts with a name the operator lists: `meshmaster-agent` by default. The card reads "by firmware rule".
3. **It behaves like an exit node.** Neither of the above, but its own traffic over the last 7 days (the default window) looks like an exit node's. This is a hint, not the role: a dashed **≈ Exit node** badge, counted as **Measured** in the column and the filter. At the default settings it needs all of this:
   - the observer's own node is a companion (as its adverts say);
   - at least 1 login: another observer heard this observer log in to a node (an anonymous request carrying its key);
   - at least 160 requests a day to the nodes it logged in to, counted per day it was uploading;
   - those requests in at least 20 of the 24 hours of the day (UTC).

The device comes first, then the rule, then the hint. **Defined** and the filled **Exit node** badge come from the device or a rule; then no hint badge is shown, and the observer's page titles the table **Measured exit traffic**. The table shows each measurement next to the limit used for the hint.

You can try different limits under **Customize → Display → Exit-node hint**. The Observers list and detail table say **Exit-node limits set in this browser** when your choices apply. They affect the measured badges, count, filter and table only in this browser. Use **Reset** for each changed limit to follow the site again. If the site settings cannot load, the list uses the server’s hints and keeps your choices for the next successful load.

### If the badge is wrong

The fix goes in the status message the observer sends to `meshcore/<IATA>/<public key>/status`, if your uploader or agent can add a key to it:

- **Shown, but it is not an exit node:** send `"role": ""`. That means "not an exit node", and it also stops the firmware rule and the hint from labelling it.
- **Missing:** send `"role": "exitnode"`.

A status message without `role` keeps the last value, and `"role": null` is also ignored. Any text other than `exitnode` (in any letter case) counts as "not an exit node". Once the device has sent `role`, the firmware rule no longer applies to it, even when later messages leave the key out. If you cannot change the status message, ask the site operator, who sets the rules and the default limits for the hint ([Exit nodes](configuration.md#exit-nodes)).

Sources: CoreScope's ingestor (`cmd/ingestor/main.go`, `extractObserverMeta`; `db.go`), server (`cmd/server/observer_role.go`, `exit_node_hint.go`) and `public/observer-role.js`, `public/exit-node-hint.js`.

## Repeaters your traffic depends on

This section on the observer's own page, below **Direct Neighbors**, shows which repeaters the packets this observer heard came through. `#/observers/<id>?section=relays` jumps straight to it.

### What it counts

The section reads the flood packets the observer heard in the window: **24 h** by default, or **7 d** with the button (the link then gets `relays=7d`). The 7-day button is off when the server keeps a day of packets or less. A packet heard several times counts once; each time it was heard is a *copy*. Packets the observer heard only as direct packets are left out: a direct path is the route still ahead, so it does not show where the packet came from. The section says how many it left out.

For each repeater on the paths it gives two shares of the packets:

- *Carried*: at least one copy came through the repeater.
- *Alone*: every copy came through it. It was the only way in for that packet.

### Only way in

A repeater is listed under **Only way in (all copies came through it)** when all of these hold:

- it was the only way in for at least 20 % of the packets;
- that is at least 50 such packets;
- those packets came from at least 2 sender areas. The sender area of a packet is the first repeater it passed after its sender. Two or more means the packets reached this repeater from different directions, not only from one distant sender's chain.

The carried share alone never puts a repeater here. Under the list, the section names the top one, for example: "In the last 24 h, 32% of packets came in only through *name*. If it goes down, other routes may or may not take over." It is a record of the window, not a forecast: when a repeater goes down, other repeaters can take its place.

With no such repeater, the section gives the rule: the only way in for 20% or more of the packets, at least 50 of them, from 2 or more sender areas.

A repeater that was the only way in for at least 20 % of the packets, but with too few packets or from one sender area, is listed under **Only way in, below the rule**, with the reason (for example "not a dependency: only 12 packets, 1 sender area").

The other named repeaters are under **Carried (had alternatives)**, with both shares ("6% · alone 6%"), and the kommune of a repeater with a position. The first 10 rows show; **Show all** lists the rest. A name links to the repeater's node page.

### Unknown and hidden repeaters

A path holds only the first bytes of each repeater's key (its hash). A hop is named only when its 2- or 3-byte hash fits exactly one known node, and that node is a repeater or room server. A 1-byte hash is never named: in a busy mesh many repeaters share it. Unnamed hops are listed under **Unnamed hops (one hash can be several repeaters)** as their hash, for example `?33`, marked **unknown (shared prefix)**, with "on every copy" in place of "alone". One hash can stand for several repeaters, even across the copies of one packet, so an unnamed hop is never put under **Only way in**. The line "We could name 6% of hops" at the top says how much of the section is named; on a mesh that uses 1-byte hashes most hops stay unknown, and the line says what share of packets used them.

A hidden repeater (`nodeBlacklist`, `hiddenNamePrefixes`) is not shown, and neither is an unnamed hop that could be one. They are counted in a note, for example "2 hops withheld". If one of them met the rule, the note adds that it met the dependency rule. When only a withheld repeater met the rule, the section says "No visible repeater met the dependency rule; at least one withheld repeater did." The other rows keep their numbers: nothing is recomputed around the gap.

### What it does not say

- It covers only packets this observer heard. As the section says: Traffic that never arrived is not counted.
- With fewer than 50 flood packets in the window it says "Not enough flood traffic", and suggests **7 d** when the server keeps more than a day.
- To stay fast, it reads at most the newest 250,000 observations and lists at most 200 repeaters; it says so when it cuts.
- If the server is busy or does not answer, the section says so, with **Retry** and the window buttons.

The limits are fixed on the server for now.

Sources: CoreScope's server (`cmd/server/relay_graph.go`, `relay_graph_route.go`) and `public/observer-relays.js`; MeshCore `src/Mesh.cpp` (`routeRecvPacket`: a flood forwarder appends its hash to the path).

## Remote access to your repeater

On sites whose operator has turned on the gateway (`gateway.enabled`, off by default), a repeater's node page has a **Remote access** section for you when your account is a verified owner of it. The site sends packets to the repeater through an observer that offers remote access and hears it, directly or through repeaters in between (one by default). It sends only through observers on nodes your account owns; without one, the section says so and links to your account page to link one.

- **Through observer** picks the route. The best one is picked for you; **Own route…** lets you choose the observer and the repeater in between yourself. **No route offered** means no observer that offers remote access has heard the repeater lately.
- **Ping** reads the repeater's clock. **Guest status** logs in as a guest, with a blank password, and shows its **Status** and **Sensors**. No password is sent, and a guest login writes nothing to the repeater, unless its admin password is blank: then the page warns you and stops. Set an admin password on the repeater and tap **I have set an admin password**.
- **Admin console** (only when the operator set it up): **Open the admin console** opens it in this tab, on its own address, signed in with your account. There you work out your admin key from your admin passkey, check who is admin on the repeater, send it commands (when the operator allows them) and remove keys. On the account page, a node's **Admin keys and access list** shows what your admin console reported: **Your admin keys** and the **Last access list**.
- Remote access needs a secure (https) connection and a current browser.
- A site admin may ping any repeater and read its guest status; the section then says so, and each send is logged as a site admin's.

### Where to keep the admin passkey

The admin console works out your admin keys from a secret that your admin passkey gives it, its PRF result. Not every passkey store gives one. When a store gives none, the console says "This passkey cannot make admin keys: it gives no PRF result" and keeps nothing. For a passkey it has just made, it also asks the browser to forget it, but not every store listens. If the refused passkey was saved anyway, it is offered again at the next unlock and refused again. You can delete it there: it is named "MeshView admin console · made" and the day. Delete it only when no other passkey has that name; if two were made the same day, leave both.

Delete only a passkey that was refused when you made it. If an admin passkey that already works elsewhere is refused when you unlock, the browser or device you use now gives no PRF result: keep the passkey, and unlock from a browser or device where it works.

**Bitwarden** does not support the admin passkey yet: its passkeys give no PRF result (see [the open request on Bitwarden's forum](https://community.bitwarden.com/t/support-for-storing-prf-capable-passkeys-in-bitwarden-vault/82239)).

Other stores may work. If one gives no PRF result, the console says so at once and keeps nothing.

The console checks only the result it gets, so a store that adds PRF later works without a change on the site.

Signing in to MeshView, linking your nodes and the rest of the site do not use the admin passkey and need no PRF result.

### Background telemetry

When the operator has also turned on telemetry, **Background telemetry** at the end of **Remote access** lets the site ask your repeater for its readings on its own: its status (battery, noise floor, airtime, packets) about every hour, its sensors every few hours, and once a day its firmware version, its clock and the repeaters it hears directly.

1. Give the site's key read access on the repeater: run the command the section shows on the repeater (`setperm <key> 1`).
2. Pick the **Route**. Routes through your own observers come first; if you stop owning that observer, collecting pauses until you link it again. Routes through other owners' Scouts can be offered too (see below). Tick the box under it if the site may switch to the best other route when this one stops answering; it does not switch back by itself, and **Go back** returns to your route.
3. Tap **Turn on**. The first request goes out within a minute. **Turn off** stops it.

The readings then show in the [Telemetry](nodes.md#telemetry) section of the node page for everyone, unless the administrator hid the graphs or the site hides the repeater: then only you see them, and the section says so. An observer's page lists the repeaters it is asked through, with its load in the last hour. When the operator allows it, the site's administrator can hide a repeater's graphs from the public under **Tools › Node Owners › Telemetry** (**Hide the graphs**); its verified owners still see them.

### Telemetry through another owner's Scout

When the operator allows it (`gateway.telemetry.sharedScouts`, on by default), the route list can also offer Scouts that other accounts own. Only telemetry goes through them: **Ping**, **Guest status** and the admin console still use only your own observers.

- A Scout whose owners already approved your repeater shows as *approved by its owner*; pick it and tap **Turn on**, or **Use this route** while telemetry runs.
- Any other Scout shows as *ask its owner*. Tap **Ask the Scout's owner**. Your repeater then stands still until one of the Scout's owners answers; if telemetry was running, it stops until then. If they decline, or later stop it, pick another route yourself. You can ask the same Scout again 30 days after a decline or a stop, and you can have at most 20 repeaters waiting at once.
- The Scout's owners see your repeater's name and key, never your account, unless you show yourself publicly as its owner (**Show me publicly as owner**, see [What is public](owner-account.md#what-is-public)). You see the Scout's name, key and state, never its owners' accounts.
- When a request cannot be taken, the section says why. If the Scout has no owner, nothing is stored.

While your repeater waits or stands still, the section says why on its own line, and it shows no next time.

### When others ask to use your Scout

If you own a Scout, your account page (`#/account`) lists, at each Scout you own:

- **Waiting for your answer:** the repeaters whose owners asked to use the Scout, with **Approve** and **Decline**.
- **Decided:** the repeaters you or another owner approved, declined or stopped, with **Stop** or **Approve**. Each shows how often the site asked it through your Scout in the last 24 hours, the airtime that took and when the last one was.
- **Others may use:** how many of the Scout's requests an hour (20 unless the operator changed it) others' repeaters may use together. The site's default is shown beside it (10 unless the operator changed it). You can set anything from 0 up to the whole hour, or **Use the default**. Your own repeaters always go first. At 0 others' repeaters stand still, and the approvals stay for when you raise it again.

While the operator has sharing off, the section lists only the Scouts that have repeaters on them, and there is no section if none has any. Where it shows, it says that sharing is off: others' repeaters stand still, and your answers and the share are kept, and count if the operator turns it on.

Approvals belong to the Scout, not to your account. An approval also belongs to the repeater, not to the person who asked, so it still counts if the repeater later gets another owner, until you stop it. If you link a Scout that was approved for repeaters before, the link says how many, and they show as *approved by a former owner of this Scout*: stop any you do not want. The Scout's own page shows everyone how much airtime the site used through it in the last 24 hours.

## Who sees what

| What | Public (everyone) | Owners of the node | Administrator |
|---|---|---|---|
| Station values, once approved | yes | yes | yes |
| Public contact | yes | yes | yes |
| Contact for this site’s administrator | no | no, not even shown back to you | yes |
| Approved photos | yes | yes | yes |
| Photos waiting for review | no | the uploader sees its status | yes |
| Change log | no | yes | — |
| Who the owners are | no names. Anonymous totals (how many nodes have owners) count every link. The node page shows "N verified owners" only if a verified owner opted in. | as *Co-owner A*, *Co-owner B* | yes |
| Your companion's key | no | no | — |

## If something does not work

- **No sign-in buttons:** your browser has no Bluetooth or USB access (Safari, Firefox, iPhone). Use the code.
- **The Bluetooth list is empty:** the MeshCore app still holds your companion, or it runs USB firmware.
- **"No answer" when linking:** a wrong password, or the node is out of your companion's reach.
- **No Edit on the node page:** you are signed out, the node is not linked to your account, or the node sends no position (then you only see **Remove my station data**).
- **A value is not shown:** you are on probation, or another owner objected to you. The change log says *Waiting for the administrator*.
