# Setting your node's antenna height

Path profiles need the height of each antenna above the ground. A mesh advert carries no height, so a profile normally uses an estimate: the roof or treetop around a repeater or room server from the surface model plus 2 m, or a default for the node type. A mast does not show in the surface model.

If you own a node, you can give the site its real antenna height. You prove that you control the node by putting a short code into the node's name and sending an advert. The advert is signed with the node's key, so only someone with the node, or with its admin login, can send it.

This page is for node owners. Operators: see [Configuration → Owner antenna heights](configuration.md#owner-antenna-heights).

Besides the height, a site can let you describe the station: antenna type, gain, power source and installation, plus optional contacts. See [Station details](#station-details).

## Before you start

- The site must have owner claims switched on. If the node page has no **Antenna height (owner)** or **Antenna and station (owner)** section, they are off on this site. The second title means station details are on too.
- The page offers claims for **repeaters** and **room servers**.
- The node must send its position in its adverts. Without a position, a height cannot be claimed.
- You need access to the node's command line: over USB, or remotely as admin from the MeshCore app.

## Steps

1. Open the node's page and go to **Antenna height (owner)**. Use the link `#/nodes/<public key>?section=node-antenna` to jump there.
2. The section shows **this site's height** for the node and where it comes from (see [Sources](#where-the-current-height-comes-from)). A height the owner gave is shown in the station card instead.
3. Press **Claim this node**. A node that already has a verified owner shows no claim here: its owner signs in and manages it from their account. The claim has three steps:
   1. **Antenna height**: enter the antenna height above the ground in metres (0–100 m, in steps of 0.1 m, for example `18.5`) and press **Next**.
   2. **Get code**: check what the claim does and press **Get code**. **Back** returns to the height; **Cancel** folds the claim away.
   3. **Name and advert**: the steps below.
   - Signed in to an account on this site, the code also links the node to your account. Once the advert arrives, the page saves your height through that link and shows **Edit**: add the station details and a photo there (see [Owner accounts](owner-account.md)). Signed out, the page says **Sign in first** to do it that way.
4. The page shows a 6-character code, such as `7KX9QM`, and a suggested name: your current name with the code added at the end.
5. Set the node's name to the suggested name and send an advert. Use the CLI or the app, as described below.
6. Keep the page open. It checks the status by itself and tells you when the advert has arrived.
7. When the page says **Proven**, give the node its usual name back and send another advert. The code has done its job. A claim made without an account then says to sign in and link the node to add the station details and a photo from **Edit**.

The code works once, only for this node, and expires after 24 hours. It is not a secret: the advert's signature does the security work. The code is never put in the page's link.

### Repeater or room server: CLI over USB

Connect to the node's serial console and run:

```
set name Roof Repeater 7KX9QM
advert
```

The page builds the exact `set name` line for you, with a Copy button.

### Repeater or room server: remotely from the MeshCore app

1. In the MeshCore app, log in to the repeater or room server as admin.
2. Open its command line.
3. Run the same two commands: `set name …` with the suggested name, then `advert`.

The commands work the same remotely as over USB.

## The 23-byte name rule

An advert with a position has room for **23 bytes** of name. The node sends only the first 23 bytes and cuts the rest, so a code past byte 23 never goes on air and proves nothing.

- Letters A–Z, digits and spaces take 1 byte each. Letters like `æ`, `ø` and `å` take 2 bytes. An emoji usually takes 4.
- The code must be a separate word: a space before it, and nothing glued to it.
- Put the code at the end, after a shortened name if needed. The page's name field counts the bytes as you type and says whether the code fits.
- The node's CLI refuses names with `[ ] \ : , ? *`.

The suggested name already follows these rules.

## What the statuses mean

| Status | Meaning |
|---|---|
| Registering your request | The site has the request and is setting it up. |
| Waiting for an advert | Send an advert with the code in the name. |
| Proven | The advert arrived with the code. An administrator reviews the height next, unless the site approves proven heights by itself. You can rename the node now. |
| Approved | Path profiles use your height now. It can take up to a minute to show everywhere. |
| Rejected | An administrator refused the claim. Ask the site's operator why. |
| Revoked | An administrator withdrew an approved height. |
| Expired | No advert with the code arrived within 24 hours. Ask for a new code. |
| Superseded | A newer claim for the node replaced this one. |
| Error (the page shows the reason) | The site could not carry out the request, for example because the node already has too many claims waiting, too many claims are waiting on the whole site, or the claim could not be saved. Nothing changed. Ask for a new code later, or ask the site's operator. |
| Stopped checking automatically | The page stopped checking after a while. The claim keeps waiting; press **Check again** after sending the advert. |

An administrator may look closer at a height that is very far above the surface estimate, or below the surface.

## Where the current height comes from

The section shows the height this site uses for the node in path profiles, with a badge. The first of these that exists is used:

| Badge | Source |
|---|---|
| **operator** | The site's operator set a height for this node. It wins over yours. |
| **owner** | Your approved height. It wins over everything below. |
| **estimate** | The surface model: roof or treetop plus 2 m, used only where it is above the role height below. |
| **operator** | The site's operator set a height for this node type (role). |
| **default** | The built-in default for the node type. |

A height that a viewer types into a path profile, or that comes from a shared link, wins for that viewer only.

If the node moves more than 50 m (the site may set another distance) from where you proved the height, the site stops using your height until you claim it again.

Viewers can turn **Prefer owner heights** off in Customize → Display → Terrain Profile. Their own role heights there (the built-in defaults unless they changed them) then replace owner heights in their profiles. Their role heights can also replace a **default** height. This changes nothing for anyone else, and the section keeps showing the site's height.

## How to clear your height

Link the node to your account (see [Owner accounts](owner-account.md)) and choose **⋯ → Remove height** on the station card. The claim on the node page only sets a height. On a site without accounts, ask the site's administrator to withdraw your claim.

Once the height is removed, profiles fall back to the estimate or the default.

## Station details

When the site has station details switched on, the section is called **Antenna and station (owner)**.

- On a site with owner accounts, the claim asks for the height only. Add the details and a photo from **Edit** once you manage the node through your account.
- On a site without accounts, step 1 of the claim has the height and the station details. Each is optional, but give at least one. The details start from what the node page shows; they are sent only when you change one of them, and then they replace all of the node's details.

You can change the height, the details or both in one claim. One claim has one code, one advert proves it, and an administrator approves or rejects the whole claim. If one part is wrong, the claim is rejected and you submit a new one.

A claim replaces only the parts it carries. A claim that sets the height leaves your approved details in force, and the other way round.

The details are:

| Field | Values |
|---|---|
| Antenna type | omni, yagi, panel or other |
| Antenna gain | −5 to 20 dBi, in steps of 0.1. A gain outside 0–15 dBi gets a closer look from an administrator. |
| Power | any of mains, solar and battery |
| Installation | one of `roof`, `chimney`, `wall`, `balcony`, `attic`, `window`, `indoor`, `mast`, `tower`, `tree`, `vehicle`, `portable` or `other`, in the groups below; Other takes an optional note |
| Public contact | optional; see below |
| Administrator contact | optional; see below |

The form groups the installations like this:

| Group | Value | Shown as |
|---|---|---|
| Outdoor on a building | `roof` | Roof |
| | `chimney` | Chimney |
| | `wall` | Wall / facade |
| | `balcony` | Balcony |
| Indoor | `attic` | Attic / under the roof |
| | `window` | Window |
| | `indoor` | Indoor |
| High places | `mast` | Mast |
| | `tower` | Tower / tall structure |
| | `tree` | Tree |
| Mobile | `vehicle` | Vehicle (car, boat) |
| | `portable` | Portable |
| Other | `other` | Other |

The form's hint says that Tower covers a church tower, water tower, silo or lattice mast.

Under **Other** you can add a short note (`installationNote` in the API), such as "Grain silo". It works like the model name under Hardware → Other: 1–32 letters, digits, single spaces or `. _ - + / ( )`, with no space at either end. The node page shows it as "Other: Grain silo". A note is refused with any other installation. It is at most 64 bytes long. Like the rest of the details, it is not flagged for a closer look, but it still waits for an administrator unless the site approves details by itself (`autoApproveDetails`, see below).

The API (`POST /api/nodes/{pubkey}/antenna-claims`) also takes radio, direction and power values. The form does not ask for them yet; when you save the form, it keeps the ones already approved, unless you changed the antenna type or the power so that they no longer apply.

| Field | Values |
|---|---|
| `txPowerDbm` | TX power **at the antenna port**, after any amplifier: −9 to 37 dBm, in steps of 0.1. On a board with an amplifier this is not the `set tx` value. |
| `cableLossDb` | 0 to 20 dB, in steps of 0.1 |
| `azimuthDeg` | the direction, 0 to 359 whole degrees from true north, clockwise; only for a yagi or panel antenna |
| `beamwidthDeg` | the horizontal beamwidth, 10 to 180 whole degrees; only with a direction |
| `batteryWh` | battery capacity, 0.1 to 5000 Wh, in steps of 0.1; only with power battery. For mAh, multiply by the voltage and divide by 1000. |
| `solarW` | solar panel size, 0.1 to 500 W, in steps of 0.1; only with power solar |

A value off its steps or range is refused, never rounded. None of these values sends the claim for a closer look.

At least one field must be filled in when you set the details. **Setting the details replaces all of them.** Nothing is merged, so if you change the gain, type your contacts again. The public values are pre-filled for you; the administrator contact never is, because no page can read it.

Station details are for repeaters and room servers, like heights. By default a claim that sets details is never approved automatically: an administrator reads it, because the public contact is free text that would otherwise go public unchecked. A site can choose to approve such claims by itself once the advert proves them (the operator setting `autoApproveDetails`); then your details, including the public contact, are shown as soon as the claim is proven, unless the claim is flagged for a closer look. An administrator can still revoke them later. A claim that only removes things takes effect at once after its advert.

### The two contacts

| | Public contact | Administrator contact |
|---|---|---|
| Who sees it | Everyone, on the node's page and in the site's station API, once the claim is approved | Only the site's administrators, in the admin queue, once the claim is **proven** (not while it is still waiting for the advert) |
| Meant for | A callsign, handle or name you want known | The site's operator reaching you about this site |
| Required | No. It is empty unless you fill it in, and the form says plainly that it is public. | No |

Both follow the same rules: 1–32 characters (at most 64 bytes) made of letters, digits, single spaces and `. _ - @ # + /`, with no space at the start or end. There is no `:`, so a link cannot be entered, and no control, invisible or direction-changing characters. A contact that breaks the rules is refused, never changed for you.

Neither contact is put in a node card, a link preview, a share image or an export. The public contact shows only on the node page and in the station API. The administrator contact is in no public response at all.

### When the details are deleted

Both contacts live exactly as long as the details they belong to. They are deleted, and the public contact stops being shown, when:

- **you remove the details** (a proven clear takes effect at once, without review);
- **an administrator rejects** the claim;
- **an administrator revokes** the approved claim;
- **the claim expires**, because no advert with the code arrived within 24 hours;
- **a newer approved claim replaces the details**, including a claim that only removes them;
- **retention** deletes the finished claim, after the operator's retention period.

Details that nothing replaced stay in force with no time limit. If the node moves more than 50 m (the operator may set another distance) from where you proved them, the site stops showing them until you claim them again. A move deletes nothing, and the administrator can still see them.

If the site switches station details off, the page no longer shows your details or offers to change them. The site keeps what it stored. To have it removed, ask the operator (an administrator can revoke the claim). Or send `POST /api/nodes/{pubkey}/antenna-claims` with `{"clearDetails": true}` and prove it with an advert like any claim.

### What stays behind

Deletion is **logical**, not a wipe of the disk:

- **Backups.** Administrators can download a copy of the database, and operators back it up. `GET /api/backup` writes a fresh copy (`VACUUM INTO`) that holds only the contacts that exist at that moment. `scripts/backup-sqlite.sh` copies the database file and its WAL as they are, so it can also carry a contact deleted earlier, until SQLite reuses that space or a `VACUUM` rebuilds the file. The operator's backup retention decides how long a copy lives. Ask the operator if a contact must be gone from their backups too.
- **Free pages.** SQLite does not overwrite deleted data at once. Deleted text can stay in unused parts of the database file and its write-ahead log until the space is reused or the file is rebuilt. The site does not use SQLite's secure delete.
- **The request queue.** Your request waits in a file next to the database until the site applies it, normally within seconds. If the site's ingestor is not running, the file stays until it starts again. A request older than 24 hours is then refused without being applied, and its file is removed. That file holds both contacts and can be read by the site's service user only. It is also removed when the request is applied.

This is the operator's own storage. Other visitors never see it.

## Station photos

If the site has station details on, you can add a photo of the installation (the mast, the antenna, the view) to a claim that sets station details. Up to eight approved photos are shown per node; the operator may set another number. The first is the node's primary photo, shown in the map popup and on the share card.

- **When.** After the claim is proven (the advert with the code arrived), within 7 days of the proof. The request id of your claim is what lets you upload: nobody else can attach a photo to your node.
- **How.** On the node page, the claim's status shows **Photos of the installation** once the claim is proven. Tap **Choose photo**, check the preview, and tap **Upload photo**; the status line then follows the photo (waiting for review, shown). Your browser makes the photo at most 2048 px wide or tall and removes its location and camera data before anything is sent. You can come back to the claim's link (`#/nodes/{pubkey}?section=node-antenna&claim={requestId}`) within the 7 days to add another photo. An owner signed in with a node link gets the same upload under **Saved.** after saving station details.
- **Signed-in owners: any time.** If you are signed in and your link to the node is verified (proven by an advert), the owner section on the node page has an **Upload photo** button under **Antenna and station (owner)**. It needs no Save first and has no 7-day window: the photo is added to the station details in force. Without station details it is greyed out with **Save station details first**. An owner linked with an admin login (self-reported) uses the upload under **Saved.** instead. The review, the caps and the upload limit are the same. While new station details for the node wait for the administrator (an owner's edit under probation or an objection, yours or a co-owner's, or an advert claim), the button gives way to a note: approving them would replace the details in force together with their photos. If the waiting details are your own, the photo upload under the note adds the photo to them; otherwise a photo can be added once they are decided.
- **Without the page.** Send the photo as the body of `POST /api/antenna-claims/requests/{requestId}/photo`, with `Content-Type: image/jpeg` or `image/png`, at most 8 MB and 16 megapixels. A very large progressive JPEG may be refused below that: save it as a normal (baseline) JPEG or smaller. The answer is a photo id; `GET /api/antenna-claims/photos/{photoId}` tells you whether it is queued, waiting for review or approved.
- **Review.** An administrator looks at every photo before it is shown. That never happens automatically, unless the operator turned on `photos.autoApproveVerified` (off by default): then a photo a signed-in owner with a verified link uploads is shown at once, within the safeguards in [Configuration → Station photos](configuration.md#station-photos), and an administrator can remove it afterwards. Photos that show people or faces, house numbers, number plates, screens, or text other than the equipment are rejected. Administrators do this under **Tools → Antenna Height Claims → Photos** (`#/tools/antenna-claims?filter=photos`): the checklist is above the photos, **Approve** works once the checklist is ticked and the claim's details are approved, and **Remove** takes an approved photo down.
- **What is kept.** The site makes a new JPEG from your photo: at most 1600 px wide or tall, turned the right way up, without any of the camera's data (no location, no camera model, no date). The file you sent is not stored.
- **Several waiting at a time.** A node can have up to five photos waiting for review (the operator may set another number), each reviewed on its own. A new upload never replaces one; one more is refused until the administrator decides on one.
- **When it is deleted.** When it is rejected, when it waited for review for 7 days without a decision (upload it again), when a newer approved photo replaces it (the oldest goes first, never the primary photo unless the operator allows only one), and when the claim's details are deleted for any of the reasons above. A new claim that sets details deletes the photos of the details it replaces, unless it says `"photo": "keep"`: then they move to the new claim. The form does that for you: when the node has photos, **Keep the photos shown on this node's page** is ticked under the station details; untick it to drop them. If the form has not yet learned whether the node has photos when you save, it keeps them.
- **Caches.** An approved photo is served with a long cache lifetime. After it is deleted it is gone from this site, but a browser or proxy that already loaded it may keep its copy.

## Privacy

The site stores the node's public key, the height, the station details you set, the code, and the time and position of the proving advert. The public contact is shown to everyone and the administrator contact only to administrators. Finished claims are deleted after a retention period set by the operator; the approved one is kept while it is in force. Nothing about you as a person is asked for, and both contacts are optional.
