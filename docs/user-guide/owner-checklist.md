# Owner features: acceptance checklist

Walk through this on a test site before you announce the owner features. It follows [the owner guide](owner-guide.md), step by step. Tick each box when you have seen the result yourself.

You need: a companion radio, a repeater or room server you run (with a real admin password and a position in its adverts), the MeshCore app, a phone and a computer with Chrome, Edge or Brave.

## Before you start

- [ ] The site has owner accounts, antenna claims and station details switched on (see [Configuration → Owner accounts](configuration.md#owner-accounts) and [Configuration → Owner antenna heights](configuration.md#owner-antenna-heights)). Station photos are on by default with station details.
- [ ] Home shows **Account**, and the node page of your repeater shows **Antenna and station (owner)**.
- [ ] The MeshCore app on your phone is closed, so your companion is free.

## 1. Sign in

- [ ] On a phone at 375×560 or a real phone: **Sign in with Bluetooth** finds your companion, and the page says **Signed in as** its name. Tap **This is me**.
- [ ] On a computer: **Sign in with USB** works with a USB companion.
- [ ] In Safari or on an iPhone: the Bluetooth and USB buttons are not shown, and the code steps work instead.
- [ ] **Sign out**, then sign in again: **My nodes** is still there.

## 2. Link the node

- [ ] Add the repeater to **My nodes** from the search on Home.
- [ ] **Link via Bluetooth** (one click): choose the node, type its admin password, tap **Link over Bluetooth**. The page shows the three steps and **Linked**. *(Tested OK with real hardware.)*
- [ ] **Link via USB** (one click): the same with **Link over USB** and a USB companion. *(Not yet tested with real hardware: check this one carefully.)*
- [ ] A blank password, and the factory password `password`, are refused before anything is sent.
- [ ] A wrong password ends with "No answer", and nothing is linked.
- [ ] The node's card says **Admin login (self-reported)** and has **Edit station data**.
- [ ] Upgrade: **Get one code**, run `set name` and `advert` on the node. The card then shows you as a verified owner. Give the node its old name back.

## 3. Station data

- [ ] **Edit station data** opens the node page. It says **You own this node**, and the button is **Save**.
- [ ] Fill in every field: height, hardware, antenna type yagi with gain, direction and beamwidth, TX power, cable loss, power solar and battery with sizes, installation, a public contact and an administrator contact. Tap **Save**.
- [ ] The page says **Saved.** and the **Station** block shows every value at once, except the public contact.
- [ ] The **Change log** lists the change as *You*, **In use**, and the public contact as waiting for the administrator.
- [ ] The administrator approves the public contact in **Tools → Antenna Height Claims**. It then shows in the Station block.
- [ ] The administrator contact is not on the node page, not in the change log, and not in the page source.
- [ ] With a second account linked to the same node: your change log shows them as *Co-owner A*, never by name. The newest change wins.
- [ ] **Object** from the first account: the second account's next change waits for the administrator.

## 4. Station photo

- [ ] Make a code claim that sets station details, and send the advert. The claim view then shows **Photos of the installation**.
- [ ] **Choose photo** with a large phone photo: the preview is upright and at most 2048 px.
- [ ] **Upload photo**: the line says it is waiting for review.
- [ ] The administrator opens **Tools → Antenna Height Claims → Photos**. **Approve** stays off until the checklist box is ticked. Tick it and **Approve**.
- [ ] Within a minute, the node page shows the photo with "Confirmed by the owner" and the date.
- [ ] Download the shown photo: it has no location or camera data.
- [ ] **Reject** a second photo: it never shows on the node page.
- [ ] Known gap: after **Save** through the link (step 3), the page does not offer the photo part yet. Decide whether the announcement can wait for it.

## 5. What a visitor sees

- [ ] In a private window, signed out, on a phone at 375×560: the node page shows the Station block with every approved value and the photo, and no owner form or change log.
- [ ] The same on a computer, in light and dark theme.
- [ ] **Predicted reach** for the node starts from your values, marked **(owner)**. A yagi with a direction is drawn as a beam. **Use the owner's values for this node** turns it off.
- [ ] The terrain profile from your node shows the path loss and margins with your antenna height.
- [ ] **Analytics → Hardware** counts your board under owner-confirmed stations.
- [ ] **Analytics → Power cut** puts your station in the right class (solar and battery: **Independent**).

## Clean up

- [ ] **Leave** the node from the test account, or **Delete account**. The other owners get a notice.
- [ ] Remove test photos and test station data you do not want to keep.
