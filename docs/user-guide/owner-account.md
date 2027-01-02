# Your owner account

Sign in with your companion radio, and your **My Mesh** list follows you to every phone and computer. You can also link the repeaters, room servers and Scouts (on a repeater, room server or companion) you run to your account. There is no password and no e-mail: your companion is your account.

New here? [The owner guide](owner-guide.md) walks the whole path in five steps: sign in, link your node, enter its station data, add a photo, and see where it shows up.

The site's operator must switch this on (`accounts.enabled`, see [Configuration → Owner accounts](configuration.md#owner-accounts)). If **Account** on the Home page is missing, it is off.

## The account page

Signed in, the account page (`#/account`) shows, from the top:

1. **Your account**: who is signed in, with which companion, and **Sign out**.
2. **You own**: one row per node linked to your account, with **Link a node** next to the heading (see [Linking your nodes](#linking-your-nodes)).
3. **You follow**: the nodes in My Mesh that you do not own, each with **Remove**, and a link to My Mesh. A node you own is never listed here as well: its own row says whether it is in My Mesh and adds or removes it there.
4. **Settings**, each a short row that opens with a tap and says its state while closed: **Sign-in** (your companions and passkeys), **Display name**, **Favorites on all devices**, **Notices** and **Security** (**Sign out everywhere** and **Delete account**). Something that waits for you, a new notice or a pending code for another companion, shows on the closed row as a number or a word.

Each open row is in the page's address, so you can bookmark or share it: `#/account?tab=signin`, `?tab=name`, `?tab=favorites`, `?tab=notices`, `?tab=security`, and `?tab=links&node=<public key>` for one of your nodes. Rows you open stay open while you use the page.

## Signing in

There are two ways. Both end in the same session.

- **The first time**, a companion proves itself with **a code in its name**, heard on the mesh. That creates your account (or adds the companion to it, see [Your companions](#your-companions)).
- **After that**, the same companion can sign in **with Bluetooth or USB** in a few seconds, where the site's operator has switched it on.

### With Bluetooth or USB (Chrome, Edge, Brave)

This works for a companion that is **already on your account**: it proved itself once with the code in its name. A companion that is on no account yet gets "Prove it once with the code in the name": use the code steps below once, then Bluetooth or USB works from then on. A signature never creates an account.

If the operator switched it on (`accounts.companionSignIn.enabled`, which also needs the site's public address in `branding.publicBaseUrl`) and your browser can talk to your companion directly, the sign-in card shows **Sign in with Bluetooth** and **Sign in with USB** above the code steps. Nothing is renamed and nothing is sent on air. Open the site at the address the operator configured (`branding.publicBaseUrl`): opened by IP address or under another name, the sign-in is refused with a host-mismatch message, and passkeys refuse too.

Pick the button that matches how your companion was flashed. Most companion builds have either Bluetooth or USB: Bluetooth firmware (use **Sign in with Bluetooth**; its USB cable only carries a debug log) or USB firmware (use **Sign in with USB**). The Bluetooth list shows only companions that are free to connect, so an empty list means the MeshCore app still holds your companion, or it runs USB firmware. Android Chrome has no USB sign-in: there, a USB companion uses the code steps below.

1. Close the MeshCore app on your phone first: a companion talks to one app at a time.
2. Tap **Sign in with Bluetooth** (the companion must have Bluetooth on and be close) or **Sign in with USB** (plug the companion into this computer), then pick your companion in the browser's list. A Bluetooth companion may ask for its PIN the first time.
3. The page asks the site for a one-time challenge, reads your companion's public key and has your companion sign the challenge. Your companion's private key never leaves the radio: the browser only carries the challenge, the public key and the signature.
4. At once the page says **Signed in as** your companion's name and the first 8 characters of its key. Tap **This is me**, or **Not me – cancel**.

A challenge works once, for 2 minutes. Signing needs companion firmware **v1.4.0 or newer** (March 2025); with older firmware the page says the firmware is too old: update it, or use the code instead.

Web Bluetooth and Web Serial only exist in Chrome, Edge and Brave (in Brave, Bluetooth must be switched on at `brave://flags/#brave-web-bluetooth-api`). In Safari, in Firefox and on any iPhone the buttons are not shown; use the code below. A WiFi companion cannot be reached from a browser.

### With a code in your companion's name

You need your companion and the MeshCore app that controls it.

1. Open **Home** and tap **Sign in to keep My Mesh on every device** (or go to `#/account`).
2. **Which companion?** Type its name and pick it from the list, or paste its public key. Only companions can sign in. If yours is not found, send a flood advert from it first so an observer hears it, then search again.
3. **Your code.** The page shows a 6-character code and a suggested name: your current name with the code appended. Tap **Copy name**, set it as your companion's name in the app, then send a **Flood** advert.
   - The byte counter says whether the code fits. A companion that does not share its position has 31 bytes for its name on air; one that shares its position has 23. A code past that point is cut off by the radio and proves nothing.
   - Use **Flood**, not zero-hop: a zero-hop advert only reaches radios right next to you.
4. **Waiting.** The page checks for you. Within seconds of an observer hearing the advert, it signs you in. After two minutes without an answer it suggests sending the advert again, or trying closer to a repeater. The code works for 15 minutes.
5. **Done.** The page says **Signed in as** your companion's name and the first 8 characters of its key. Tap **This is me**, or **Not me – cancel** if it is the wrong companion.

Then give your companion its old name back. The name with the code is public for as long as it is set.

### Why this is safe

- The advert is signed by your companion's private key, and the signature covers the name. Only your companion (or someone holding it) can send the code.
- The code is new for every sign-in, works once and is tied to the companion you chose. Someone who sees it on the air cannot use it: the session goes only to the browser that asked for the code.
- A repeater, room server or sensor can never sign in, whatever its name says.
- A companion that runs as a Scout, or did in the last 7 days, cannot sign in and cannot be added as one of your account's companions (you can still link it as a node, see [Linking your nodes](#linking-your-nodes)): a Scout's key sits on a device that is on a network, so it is not taken as a sign-in key. A session that is already open goes on. The closed **Sign-in** row then says **Add a way in** when that key is your only way to sign in, or **Scout key** while you have another, and the open row marks that companion. Sign in with another companion instead, or with a passkey if the operator has switched passkeys on.
- With Bluetooth or USB, your companion signs the site's challenge with the same key. The challenge starts with a fixed prefix, names this site, works once and only for 2 minutes, so a signature can never be reused here or on another site, nor taken for an advert. Only a companion that already proved itself on air can sign in this way.

## Your companions

An account can have several companions, for example the one at home and the one in your pocket. Any of them signs in to the same account, with the same My nodes and node links. **Sign-in** on the account page (`#/account?tab=signin`) lists them under **Your companions** by the label you gave them (or their name) and the first 8 characters of their key, marks the one this browser signed in with, and shows when each last signed in.

- **Add another companion**: with Bluetooth or USB the new companion signs a challenge, as when signing in; or paste its key and put the code you get in its name, then send a **Flood** advert from it. Nothing is added until the companion has proved it is yours. With Bluetooth or USB, the new companion must have been heard on the mesh here before (one flood advert is enough), and the site needs its public address configured: without it, only the code is offered.
- **A companion that already has its own account cannot be added.** Accounts are never merged: sign in with that companion and remove it from that account (or delete that account if it is its only companion), then add it here.
- **Rename** gives a companion a label only you see (up to 32 characters).
- **Remove** takes a companion off the account and ends every session of the account, this one too: sign in again with one of your other companions. The only companion cannot be removed; delete the account instead.
- An account has up to 5 companions (the operator may set another limit).
- If a companion is blacklisted on this site, it can no longer sign in or be added (a waiting add code then runs out); your other companions still can.

## Passkeys

When the operator has switched passkeys on, **Login methods**, in the **Sign-in** row of the account page, lets you sign in with a passkey: Face ID, a fingerprint or your device PIN, with no rename and no advert. It also lists the code in the name for each of your companions, which always works.

- Add a passkey only while you are signed in: type a **Name for a new passkey** (for example "Phone"), tap **Add passkey** and confirm in your browser's prompt. An account has up to 10 passkeys.
- **Sign in with passkey** is at the top of the sign-in page. It signs you in to the account the passkey belongs to.
- **A passkey cannot make an account or add a companion.** That still needs the code in your companion's name (or its Bluetooth/USB signature). If you lose a passkey, sign in with your companion and add a new one.
- **Remove** takes a passkey off the account and ends every session of the account, this one too. Sign out everywhere does not remove passkeys: remove any passkey you do not recognise.
- If all your companions are blacklisted on this site, a passkey cannot sign you in either.
- **Privacy:** the company that keeps your passkey (for example the password manager built into your phone or computer) learns that you have an account on this site. It cannot read the passkey or sign in with it. To avoid that, keep the passkey in an independent password manager or on a hardware security key. The provider shows the passkey as "<site name> account, added <date>", never your display name or your companion's name. The site stores only the passkey's public key, its id, a counter and when it was added and last used ("last used" is updated at most once a day).

## My nodes

Signed in, **My Mesh** on Home shows your account's list. Add a node with the search on Home, remove it with ✕ on its card or on the account page (**Remove** under **You follow**, or **Remove from My Mesh** in the row of a node you own). The change reaches your other devices the next time they load a page.

- **The nodes you saved before signing in** stay in this browser. The first time you sign in, the account page offers to add them: **Add all** copies them to your account, **Not now** asks no more in this browser. Nothing is deleted from the browser either way, and you see that list again after signing out.
- An account holds up to 200 nodes (the operator may set another limit). Home shows 24 cards at a time; **Show more** adds the next 24.
- Once you have linked a node (see below), My Mesh shows two sections: **Your nodes** (the nodes linked to your account, each with an **Owner** badge that says verified or self-reported) and **Nodes you watch** (the rest). Without a link there is one list, as before.
- Each of your nodes shows **Station details N of 6**: the antenna height, hardware, antenna type, battery size, solar panel and a photo. Battery and solar count only when the station's power includes them. Each missing item is a link that opens **Edit** on the node page at that field (in a sheet from the bottom of the screen on a phone). The meter is gone once all six are given, and an incomplete station never gets an attention mark in the List.
- My nodes is a watch list: adding a node proves nothing about who owns it, and it does not let you change its data. Setting a node's antenna height or station details still works per node: see [Setting your node's antenna height](antenna-height-claims.md).

## Favorites on your account

Stars (favorites) live in the browser unless you choose otherwise. Open **Favorites on all devices** on the account page and tick **Keep my favorites on my account** to have the same stars on every device signed in to your account. The switch is off for every account until its owner turns it on, and it belongs to the account: a device that signs in follows it.

- **What is sent.** Before it turns on, the page says it: for each star you set or clear while signed in, only the node's public key; the server notes when it received it. Nothing else, and never your API key, channel keys or other settings.
- **The stars this browser already had** are not sent on their own. While the switch is on they are hidden, and they come back if you turn it off. The account page lists their keys once and offers **Add all** (it adds them to the account's list and removes nothing from it) or **Not now**. After **Not now**, a short line keeps saying how many stars are in this browser only, with **Add all**, for as long as there are any. If they do not all fit, it says how many stay in this browser only.
- An account keeps up to 200 favorites (the operator may set another limit). A star past that is refused on the spot, with a line that says so.
- **Two devices.** A change names one node, so changes to different nodes never clash. When two devices change the same node, the change the server received last wins. The other device shows it the next time it loads a page.
- **When a star does not reach the account** (no network, the account could not be reached when the page loaded, too many account changes in an hour, a full list, or the switch was turned off on another device), the page says **Not saved to your account** and the star goes back to how it was. If the server took the change but has not confirmed it yet, the page says **Not confirmed by your account yet**. A star never looks saved when it is not.
- The nodes on your My Mesh list still count as favorites while you are signed in, as before.

What happens to the two lists:

| | This browser's own stars | The account's favorites on the server |
|---|---|---|
| Turning the switch on | Kept in this browser; sent only with **Add all** | Start empty |
| Turning the switch off | Kept, and the account's favorites are added to them, also those another device added meanwhile (one added in the last few seconds can be missed if the connection drops before the server confirms). They are kept from the moment you confirm, unless the server refuses the change | Deleted. Your other devices show their own stars again |
| Signing out, or the session ends | Kept, and shown again | Kept. The copy in this browser is removed |
| Another account signs in on this browser | Kept | The first account's copy is replaced by the second account's |
| Deleting the account | Kept | Deleted with the account |

## Linking your nodes

Signed in, you can prove that you control a repeater, room server or Scout (on a repeater, room server or companion) and link it to your account (**You own** on the account page, `#/account?tab=links`). A link proves control, not ownership: whoever can rename a node and make it advert can link it, so keep your node's admin password private (see below).

1. Add the node to **My nodes** first (search on Home → My Mesh). Repeaters, room servers and Scouts that run on a repeater, room server or companion can be linked. A companion is an identity, not a node to own, unless it runs as a Scout: then the list names it **Scout (companion)**.
2. **Link a node.** Tap **Link a node** next to the heading, tick one or more nodes and tap **Get one code**. One code covers up to 20 nodes (the operator may set another limit).
3. **For each node**, run the two commands the page shows on the node itself, over USB or with remote admin in the MeshCore app:
   - `set name <the suggested name>`: your node's name with the code appended. The page counts the bytes: a node that shares its position has 23 bytes for its name on air, one that does not has 31. The node refuses names with `[ ] \ : , ? *`.
   - `advert`: a flood advert.

   A Scout that runs on a companion has no such commands: set the suggested name in the app you connect to it with (the page shows it with a **Copy** button), then send a **Flood** advert from the app. The same byte count applies; the app takes any characters.
4. **Waiting.** Each node gets its own chip: *Waiting for its advert*, then *Linked* once an observer heard the advert with the code. The code works for 24 hours. Only a new advert counts, and only one that is newer than the last advert heard from the node, so a late copy of an old advert never links anything.
5. **Give each node its old name back** with `set name` (a companion Scout: in the app), and a few seconds later send one more advert. Until then other sites keep showing the name with the code.

Still using the factory admin password `password`? Anyone in radio range can then log in to your node and link it too. Change it with the node's `password <new>` command.

### Linking in one go, with Bluetooth or USB

In Chrome, Edge or Brave, open **Link with Bluetooth or USB** above the manual steps. Use a USB companion on desktop or a Bluetooth companion in a supported browser such as Chrome on Android. Safari, Firefox, iPhone and WiFi companions need the manual steps. Check which button you see.

#### Link and verify over Bluetooth or USB

This option is available when the operator enables `accounts.oneClickVerified.enabled`. It is off by default. It works for a new link or an upgrade from **Admin login**.

1. Open the MeshCore app to collect any waiting messages, then close it. The browser has to remove messages from the companion queue to read the replies. It shows the last 32 collected messages locally on the result screen, including messages collected before a **Restore now** retry in the same tab. They do not go to the server or back to the app. If you navigate elsewhere on the site, return to **Link a node** in the same tab to read them before tapping **Done**. Reloading or signing out clears them.
2. Select your repeater or room server. Enter its admin password and tap **Link and verify over Bluetooth** or **Link and verify over USB**. Pick the companion and keep it connected. Keep this page open and the screen awake.
3. The browser reads the exact name and saves it on this device before requesting a code. The password goes only to your radio for the encrypted login. If the last word already looks like a code, check the original name before proceeding by hand.
4. The node briefly uses a name containing the code and sends a signed flood advert. The name may be shortened to fit. This advert is public and remains in history. After confirmation or a timeout (normally 3 minutes, configurable from 1 to 15), the browser tries to restore the full name, reads it back and sends a second advert. Other contacts may still show the code until they hear the new name.
5. Look for **Verified owner**. If the proof timed out, you can choose **Link as admin login (self-reported) instead** for an unlinked node. This uses the login you just made and requires a separate tap.

A late radio reply can sound like a successful restore. The page needs an acknowledgement and a newer reply with the exact original name. If either is missing or their order is unclear, the page keeps the recovery steps even if the name may already be back.

**If the Bluetooth or USB connection drops**, the page says so at once. If the name already carries the code, the red box shows the saved name and the commands. The page sends nothing more to the node, but keeps checking with MeshView until the wait ends. The result then says whether you are a verified owner and that the name still has to be restored. If the connection drops before the name was changed, the page says that nothing changed. Reconnect and try again.

**If interrupted**, return to **Link a node** in the same browser. Check the saved name in the red box. Reconnect, enter the admin password again and choose **Restore now**. Alternatively, use the node’s admin console to send the exact `set name` line and then `advert`. If only the advert is missing, send just `advert`. Check the name on the node before dismissing the reminder. If the operator has turned off verification, the copyable commands and dismissal are still available. Another device may show a code warning but does not have the saved name.

#### Link over Bluetooth or USB

The default button logs in and out through your companion and leaves the name and message queue untouched. It sends no adverts.

A link made this way is an **owner by admin login (self-reported)**, not a verified owner. MeshView cannot check the login itself (it only hears what your browser tells it), so:

- your node's row has the badge **Admin login** (other owners see **Admin login (self-reported)**), and the public "N verified owners" count leaves it out;
- a verified owner who was there before you may object to it, like to any new co-owner;
- when the node has the maximum number of owners, a new verified owner takes the place of the newest self-reported one;
- to become a verified owner, use the steps by hand above, or **Link and verify over Bluetooth or USB** where the operator has turned it on: your self-reported link then becomes a verified one;
- it never stands in a verified owner's way: self-reported links do not count towards the node's new verified owners per day;
- if you leave a node (or your link to it ends), you can link it again this way the next day, not at once. The steps by hand still work.

1. Close the MeshCore app on your phone: a companion talks to one app at a time.
2. Choose the node, type its **admin password** and tap **Link over Bluetooth** or **Link over USB** (the page shows the ones your browser has). Your browser asks which radio to use; if you close that window, nothing happens and you can tap again.
3. The page shows three steps: **Log in to the node as admin**, **Log out of the node**, **Link it to your account**. Only an admin login links: a guest login logs out and stops.

- **Change the factory password first.** A blank password and the factory admin password `password` are refused before anything is sent: anyone can try those, so they prove nothing. Change it with the node's `password <new>` command (in the MeshCore app's remote admin), then link.
- **The password never leaves your browser.** Your radio sends it to the node, encrypted. MeshView never sees it, and the page does not store it. MeshView gets the node and what the node's answer to the login said (its admin permission and firmware level), nothing else. Only the first 15 bytes of a password are sent (a MeshCore limit): the page warns you about a longer one.
- **Your companion's clock.** If your companion's clock is behind your computer's, the page sets it to your computer's time first, as the MeshCore app does when it connects. A node ignores a login stamped earlier than the last one it had from your companion, without a word, so a companion that lost its time (one without a clock chip forgets it when it restarts, and some restart when you plug them in over USB) would otherwise get no answer. The page never sets the clock back.
- **"No answer"** means a wrong password, or that the node is out of reach of your companion: a node does not answer a wrong password at all.
- The node must be in your companion's contacts (it is once your companion has heard one of its adverts).
- Only the verified option above needs to collect messages from your companion.

### Several owners

A node can have up to 5 owners (the operator may set another limit), for a club or a few people running it together.

- A new owner never removes one. When someone links a node you own, you get a **notice** in the **Notices** row of the account page, which says how many are new while closed (and a "new" mark on Home's account line). Other owners are shown only as *Co-owner A*, *Co-owner B*, in the order they joined: never their name, key or account.
- **No owner can remove another.** You can leave a node yourself at any time (open its row, tap **Leave this node** and tap again to confirm); only the site's administrator can remove someone else.
- **Object.** If you were an owner before someone joined and do not know them, tap **Object** next to them within 30 days, choose a reason and, if you like, add a note. The note is only shown to the administrator, who decides: the co-owner is removed or kept, and you get a notice either way.
- A node that already has the maximum number of owners takes no new one; a code for it is refused. A node can also gain at most 3 new owners in 24 hours.

### A new node replaces an old one

You got new hardware, so the new node has a new key. You can record that the new node takes over from the old one.

1. Open the account page at `#/account?tab=links`. Open the row of the **new** node.
2. Tap **Replaces an earlier key…**.
3. Choose the old node in the list ("Which key did … replace?"). Only your other **verified** nodes are listed. Tap **Next**.
4. Read the sentence on the page. Tap **Confirm**, or **Back** to change your choice.

The new node's row then says "Replaces <old name> (until <date>). Only you see this." The old node's row says "Replaced by <new name>." Tap **Remove** to take the record away. A record whose new node has no row on the page is listed under **Other replacements you recorded**.

- Both nodes must be linked to your account as verified. Otherwise the page says "This could not be saved. Both nodes must be linked to your account as verified."
- A node can replace one node and be replaced by one. A record cannot close a loop.
- Nobody else sees the record, and no numbers are merged.
- An account keeps up to 50 records. The operator can change this with `accounts.maxSuccessions` (1 to 200, see [Configuration](configuration.md)).

### Station data for your nodes

Once a node is linked to your account, you fill in its station data on the node page, with no code and no advert:

1. On the account page, open the node's row and tap **Edit station data** (or open the node page while signed in and tap **Edit** in the **Station** card's header).
2. The fields say **You own this node** and start from the values in use. Fill in what you know: the antenna height, the hardware, the antenna (type, gain, direction and beamwidth for a yagi or panel), the installation, the power sources (battery and solar panel size), the TX power at the antenna port and the cable loss, and a public contact if you want one.
3. Tap **Save**. The page waits a moment until it is stored and then shows the new values in the **Station** card straight away. To take the height or the details away, use **⋯** in the card's header: **Remove height** or **Remove details**. See [Enter your station data](owner-guide.md#3-enter-your-station-data).

This works for both verified owners and owners linked by admin login.

- **What waits for the administrator:** only station photos. Everything you save is used at once, the public contact and a hardware model typed in by hand included. The contact for the administrator is never shown publicly or to other owners.
- **A new co-owner:** probation is off unless the operator turns it on (`probationHours`, e.g. 72). When it is on, and you joined a node that already had an owner, your changes are checked by an administrator for that many hours after you joined. Proving a self-reported link later does not start it again. If another owner objects to you, your changes wait for the administrator's decision, also after you prove the node, and also if you leave the node and link it again.
- **Several owners:** the newest change wins. The node page's **Change log**, which only the owners see, lists every change, who made it (*You*, *Co-owner A*, …, never a name) and whether it is in use, replaced or waiting.
- The node needs a position (it sends one in its adverts) before station data can be set.

### What is public

Nothing about you, unless you choose it: open the node's row on the account page and tick **Show me publicly as owner**: it puts you on the public owner list and in the owner count on the node page. Both verified and self-reported owners can tick it, per node.

- **The owner list** (Analytics → Owners) then lists you with the nodes you ticked. Your name there is your **display name** if you ticked **Show my name on the public owner list** under it on the account page (off by default; it needs a display name). Otherwise it is the newest public contact you saved through your account on one of those nodes (a save without a contact does not remove it); without one you are listed as "Anonymous owner". Untick the box and the list shows the contact again within a few seconds. Your companion key is never shown.
- **The node page** shows how many verified owners the node has, never who they are. Self-reported owners are not counted there.
- An older tick, given under the earlier label **Show "N verified owners" on the node page**, still shows only that count and never puts you on the owner list. The node's row says so, and **Stop showing the count** in the open row withdraws it.

The totals on the Owners tab (how many owners and owned nodes, coverage, station data) count every owner, ticked or not, without naming anyone.

## Privacy

- Nobody else can see that your companion has an account, which companions belong to the same account, which nodes are on your list, or which nodes are your favorites (they are only in your own account's answer). A companion's key is never shown as part of the account; the account page shows only its first 8 characters, to you.
- The optional **display name** on the account page is not shown publicly unless you tick **Show my name on the public owner list**. Clearing the name also unticks it.
- The site stores your account id (random, not derived from the key), the public key, label and last sign-in of each of your companions, the display name, and when you first and last signed in. With **Keep my favorites on my account** on, it also stores the public key of each node you starred and when the server received it; turning the switch off deletes them. The server's answer to that request lists the deleted keys, so the browser that turned it off keeps them as its own stars; only a session of your account can read it, and it is removed with the server's other request answers within 24 hours. It stores no IP address and no browser details.

## Signing out and deleting

**Sign out** is at the top of the account page; **Sign out everywhere** and **Delete account** are in its **Security** row.

- **Sign out** ends the session in this browser. While you are signed in, the nodes on your account count as favorites here; after signing out, only the stars set in this browser are left. If you click off the star of one of the account's nodes, it stays off in this tab, also after a reload, until you sign out. If that node also had a star you set by hand, turn it back on in the same tab: one clicked off in one tab and on in another, or in a browser that does not let the site keep data for the tab, can be gone after you sign out. Up to v0.2.13 the account's nodes were stored as favorites too, and those stars stay until you click them off.
- **Sign out everywhere** ends every session of the account, on every device, within a few seconds. Use it if you lost a phone or signed in on a shared computer. It always works, however many changes the account made before, and the page says it is done only once the server confirms it; if it could not be applied, the page says so. A sign-in code you proved but did not finish using cannot be used after it either.
- With **Keep my favorites on my account** on, signing out removes the account's favorites from this browser; this browser's own stars stay (see [Favorites on your account](#favorites-on-your-account)).
- **Delete account** deletes the account, its list, its favorites and its node links; the other owners of your nodes get a notice that a co-owner left. Station data you set for your nodes is not touched (it is not part of the account).
- An account nobody signs in to for 24 months is deleted automatically. A sign-in with a passkey counts: the site records the account's last sign-in at most once a day.
- A session lasts 30 days and is renewed while you use it, but you must sign in again with your companion at least every 90 days.

Deletion is logical: as with every other deletion on this site, an earlier database backup can still hold the deleted rows until it is replaced.
