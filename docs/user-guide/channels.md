# Channels

The Channels page shows MeshCore group messages, laid out like a chat app. On the left is the list of channels. On the right are the messages of the channel you pick.

## What are channels?

A MeshCore channel is a group chat. Every message on it is encrypted with the channel's key and flooded through the mesh. CoreScope can show the text only when it knows the key:

- **Hashtag channels** (for example `#test` or `#wardriving`) take their key from the name. Anyone who knows the name can read them.
- **Private channels** use a random 16-byte key (a "PSK") that the members share between them.
- The default MeshCore **public** channel uses a well-known key, so most sites decrypt it.

The server decrypts about 320 common hashtag names out of the box, plus the channels its operator configured. An operator adds keys with `channelKeys` and hashtag names with `hashChannels` in `config.json` (see [Configuration](configuration.md#channel-decryption)). You can add more in your own browser with [**+ Add**](#adding-a-channel).

## The channel list

The list header holds the **+ Add** button and, when the site has two or more regions, the region filter. Below them, on a desktop or tablet, the channels are grouped into sections:

| Section | What it holds |
|---|---|
| **My Channels (this browser)** | Channels you added with **+ Add**. They are saved only in this browser on this device. Only shown once you have added one. |
| **Network** | Channels the server decrypts, newest activity first. Shared channels approved for everyone carry a **Shared** label (see [Shared channels](#shared-channels)). |
| **Encrypted (N)** | Channels the server hears but has no key for. Collapsed by default; click the header to open it. See [Encrypted channels](#encrypted-channels). |
| **Known channels (catalogue)** | A community list of hashtag channels, each with a region and, if it has one, a description. Collapsed by default. **+ Add** on a row adds that channel to My Channels. Names are shown, and added, in lower case. When the catalogue is empty it says "No catalogue entries"; when it cannot be loaded, "Catalogue unavailable". |

### Suggested channels

On sites whose operator loaded a channel list from meshguide.dk (see [Configuration](configuration.md#channel-suggestions-from-meshguidedk)), the Channels page can suggest the channels of one Danish area. A plain visit to Channels shows no suggestions. A link that names an area, such as `#/channels?suggest=kommune:0101` (where **All channels for …** in the Home area answer goes), shows a **Suggested for <area> (N)** block above **Network**, and on a phone above the list. It holds only that area's channels: town channels first, then regional ones, then the national ones. An area with no channels shows one line saying so. Each row shows:

- the channel name, its place (or **Whole country**) and its scope;
- how much it is used here, for example "12 messages in 7 days · last heard 2h ago", or **No messages heard here yet** or **Not counted yet**;
- how it was counted: **Counted from decoded messages**, **Counted by check value** (the message's check value matches the key of that name; nothing is decrypted), or both;
- **+ Add**, which adds the channel to My Channels and opens it, or **Added** when you already have it.

A link with `?add=<name>` (with or without `suggest=`) adds one of the suggested channels at once.

Each row shows the channel name, how long ago it was last active, and a preview of the last message ("sender: text").

A number badge appears only on channels you added with **+ Add**: it counts the live messages your browser decrypted with that key while another channel was open. Channels the server decrypts never get a badge. The count is kept only in the open tab, is not saved, and resets when you open the channel.

Other controls on a row:

- **Colour dot**: click it to give the channel your own colour (**Change channel color**). The colour shows as a stripe on the row; the small × beside the dot clears it (**Clear color**).
- **⋮ (Channel actions)**: only on channels you added. It opens a menu with **Share** and **Remove**. **Share** shows the channel's hex key with a **Copy** button and a QR code, so someone else can add it. **Remove** asks for confirmation, then deletes the saved key and the cached messages from this browser. A channel only you added disappears from the list; one the server also decrypts stays.

On a desktop you can drag the right edge of the list to make it wider. The width is remembered.

## Reading messages

Click a channel to open it. The header says how many messages it has and since when, for example "#bot — 14 messages since Dec 11". When the site has a retention limit, hover over the header to see how many days it keeps messages.

Each message shows the sender's name (with a coloured letter avatar), the text, and a line of details under it. The details line can hold:

| Item | Meaning |
|---|---|
| **Sent with: N-byte** | The path hash size in the sender's packet header. A 1-byte size has a warning icon: 1-byte prefixes are shared by many nodes, so the hops of that message can be ambiguous. Hover for the recommended setting. |
| Date and time | When the message was last heard (its most recent reception). In a channel this browser decrypts with a key you added, it is when the message was first heard instead, and later receptions do not change it. |
| **N× heard** | The same message was received N times (by several observers, or over several paths). |
| **N observers** | How many observers heard it, when more than one did. A message loaded from history starts with at most one observer. Each other observer that hears it again live, while the channel is open, is added to the count. |
| **N hops** | How many repeaters relayed it before an observer heard it. |
| **SNR** | The signal-to-noise ratio of the reception, in dB. |
| **scope: …** | The region scope the message was sent with. **scope: unknown** means it carried a scope, but CoreScope has no supported name for it. A name needs at least three stored packets that carry it, or a node that reports it as its own or configured scope. A name that only one or two packets carry is not shown. |
| **no scope** | The message was flooded without a scope. Hover for what that means and how to set a default scope in the companion app. |
| **area: …** | Only on sites whose operator configured `areas`. For a relayed message it is the area of the first repeater that relayed it, which is roughly where the sender was; it is only shown when that repeater is known for certain and has a position. For a message heard directly (0 hops) it is the area of the observer that heard it, when that observer has a position. |
| **View packet →** | Opens the packet on the [Packets](packets.md) page. |
| **View path →** | Opens the **Relay Path** map: how far and how wide this packet spread. It draws the farthest-travelled route, every other station that heard it, and marks the first one to hear it. Click a marker to open that node's page. When the route with the most hops is a different one, it is drawn in a second colour. The link icon in the map's corner copies a link to this view. |

Hover over a sender's name or avatar to see its role and when it was last seen. Click it to open a small panel about that node: its role, when it was last seen, how many adverts it sent, its position, its public key and its recent adverts. **View full node detail →** opens its [node page](nodes.md#the-node-page). A sender that has never sent an advert has no node record, and the panel says so.

New messages arrive live. When you have scrolled up, a **↓ New messages** button appears instead of jumping you to the bottom.

CoreScope answers pings. A message whose whole text is `ping` or `/ping` (any letter case, optionally after an `@name ` mention) gets an extra reply from **CoreScopeBot** under it, on every channel. That reply is only shown in CoreScope, never sent to the mesh, as its label "Not sent to the mesh — CoreScope-only reply" says. It links to the path of the original message and to the **Ping Scores** page.

### Pictures

MeshCore Open can send a small picture to a channel, as a message or as channel data. CoreScope shows both the same way: a message with the sender, the time and a **Show picture** button, with the picture's size in bytes and its format (`im3` or `im4`). Nothing is drawn until you press the button; the first press loads the picture decoder from this site. **Hide** takes the picture away again. Screen readers read who sent it, its size and any words in the picture.

A picture in an older format (`im:`) or a newer one CoreScope cannot draw shows **Unsupported picture format**, and one that cannot be decoded shows **Damaged picture**. Both have **Show original text**, the text the message carried. Press **Hide original text** to fold it again. If the picture decoder itself does not load (a network problem), the message says so and **Show picture** tries again. A channel lists at most its newest 2,000 pictures sent as channel data; older ones are not listed or counted (pictures sent as channel text are not limited). Pictures are shown only on channels the server can read, and the operator can switch them off (see [Configuration](configuration.md#channel-pictures)); then such a message shows its text. On the [Packets](packets.md) page a picture sent as channel data has the type **Picture**.

### What a message cost

Under each message the meta line says what it cost on the air, for example **airtime at least 8.0 s** (one decimal under 10 s, whole seconds above). Under a picture the line says it in full, for example **Airtime: at least 200 s in all, sent on by at least 136 repeaters · What does it cost?**, or **Airtime: at least 0.9 s, no repeater seen sending it on** when no repeater was seen. The size line above it gives the frame's bytes, "· 150 bytes on the air", where it fits (not on a phone). Press either one for a short explanation under the message, with a link to [What does a message cost?](analytics.md#what-does-a-message-cost-tools); **Escape** closes it.

The figure counts the sender's own sending and each repeater the observers saw send the message on, once each, times the time on air of the message's shortest frame (with no repeater's hash in its path) under the radio settings of this site (`analytics.loraPreset`). The repeaters are the different hop hashes in the paths of the copies the observers heard sent by flood: a repeater adds its hash when it passes a message on, so two different hashes of one length are always two different repeaters. Repeaters that share a short hash count once. A hash that only one observer saw and that matches no repeater shown on this site is left out, as it may be a byte changed on the way. So the figure is **at least**: repeaters no observer heard are not counted, and the real figure is the same or higher. The seconds are added up over all the sendings, so the mesh is not busy that long in any one place.

[What does a message cost?](analytics.md#what-does-a-message-cost-tools) counts differently: the repeaters the server recognised in the paths, times the frame as an observer stored it, without the sender. On the project's test data the figure here is a median 1.16 times that page's count for the same message (1.03 to 1.92 times), and a message in which that page recognises no repeater still shows the sender's sending here.

A new message's figure grows while its copies arrive, without the list jumping or an open explanation closing; when the server learns more about a copy's route the figure can also go down. After the list is fetched again, it shows the server's figure. Messages sent along a known route show no figure. A message heard both ways counts only the copies sent by flood: the path of a copy sent along a route lists the repeaters still to go, not the ones that passed it on. When the server cannot tell which copies came by flood (older data keeps no route per copy), it shows no figure rather than one that may be too high. Nor do messages on a channel you added with your own key: your browser reads them, the server cannot, so they show no figure when they arrive and none after you reload.

### Links to a channel

When you open a channel, the address bar changes to `#/channels/<channel>`, for example `#/channels/%23bot` for `#bot`. Copy it to share that channel. A channel you added yourself that the server does not decrypt has `user:` in front, for example `#/channels/user%3A%23mychannel`.

## Encrypted channels

The **Encrypted** section lists channels this site hears but cannot read. They have no name, only the first byte of the channel hash, for example "Encrypted (0x6E)". Opening one says "This channel is encrypted and no decryption key is configured".

The list asks the server for these channels only when **Show encrypted channels** is on. It is off by default, so the section says "Encrypted (0)". Turn it on in the customizer (the palette button in the top bar), on the **Display** tab under **Channels**. The setting is saved in your browser and the list updates at once.

If you know the key of one of these channels, add it with [**+ Add**](#adding-a-channel).

## Adding a channel

**+ Add** opens the **Add Channel** dialog. Everything in it is saved in **this browser only**: other devices and browsers do not see it, and clearing your browser data removes it. CoreScope only listens; it cannot send anything over the radio.

| Section | What it does |
|---|---|
| **Generate PSK Channel** | Makes a new private channel with a random key. Type a name (optional) and click **Generate & Show QR**. The channel is saved and appears under **My Channels** at once. Share the QR code so others can add the channel in their MeshCore app. |
| **Add Private Channel (PSK)** | Paste a 32-character hex key that someone shared with you, or click **Scan QR** to read a `meshcore://` channel QR code with your camera. A display name is optional. Click **Add**. |
| **Monitor Hashtag Channel** | Type a hashtag name without the `#` and click **Monitor**. The key is derived from the name. Names are case-sensitive: `#meshcore` and `#MeshCore` are different channels. |
| **Suggest a Shared Channel** | Only shown when the site accepts suggestions. See [Shared channels](#shared-channels). |

After you add a channel, CoreScope looks for its messages among the packets this site keeps and decrypts them in your browser. A status line under the list header says how many it found, or that the key matched no packets. The channel then appears under **My Channels**. A private channel without a display name is listed as "Private Channel".

## Region filter

The region filter limits the list and the messages to what observers in the chosen regions heard. Channels that nothing in those regions heard drop out of the list; channels you added and shared channels stay. An open channel with no messages there says "Channel not available in selected region".

- With **4 regions or fewer**, the filter is a row of buttons: **All** and one per region. From **All**, a click on a region shows only that region. After that, each click adds or removes one region. **All** goes back to every region.
- With **more than 4 regions**, it is a dropdown that reads **All Regions**, the chosen regions (up to two), or **N Regions**. Its menu has an **All** checkbox and one checkbox per region, all ticked while every region is shown. Each region checkbox adds or removes only that region, so unticking one from **All** keeps all the others. **Only this**, beside each region, shows just that region. Unticking the last region, ticking every region, or ticking **All** goes back to every region. The menu stays open while you tick, so you can change several regions in a row. Click outside it, or on the dropdown button again, to close it.

If the operator defined region groups, quick-pick buttons under the filter select a whole group at once.

Your choice is saved in this browser and shared with the other pages that have a region filter. On the Channels page it is also part of the page address: with some regions chosen, the address ends in `?region=` and their codes, for example `#/channels?region=SJC`. With every region chosen there is no `?region=`. A copied channel link therefore opens with the same regions. Opening a link with `?region=` shows its regions on the page it opens, also after a reload or Back, but does not save them: going on from the menu brings your own saved choice back. Only a choice in the filter is saved. After you make a choice, going Back to a page an earlier link opened keeps your choice.

## Shared channels

When the administrator enables `channelProposals` and has set a strong `apiKey` (see [Configuration](configuration.md#shared-channel-suggestions)), the **Add Channel** dialog gets a **Suggest a Shared Channel** section. Anyone can suggest a public hashtag channel there. Only the name is sent, never a key, and the name is case-sensitive: `#MeshCore` and `#meshcore` are different channels.

Names can be at most 31 bytes including the `#`. That is the firmware's limit (the name is stored in a 32-byte field with a terminating NUL). Any language or emoji is fine, but a name may not start or end with a space. Control characters, line breaks, text-direction overrides and other invisible formatting characters (such as zero-width spaces or soft hyphens) are refused. The firmware itself only limits the length; the character rule is CoreScope's own, so that two different channels can never look the same. Emoji built with the zero-width joiner or variation selectors are allowed.

By default, an administrator reviews suggestions at `#/channels?view=proposals`:

1. Enter the `apiKey`. It is kept only in the tab's memory and is forgotten on reload or with **Lock**.
2. Approve or reject each pending suggestion.

If the operator enables `channelProposals.autoApprove`, a brand-new valid name is approved as soon as the ingestor processes its submission. Suggestions already pending, rejected or revoked are not auto-approved. See [Configuration](configuration.md#shared-channel-suggestions) for the limits and retention caveat.

Approved channels are decrypted by the ingestor from then on, and packets already stored are decoded too (unless `decodeBackfill.disabled` is set). They appear for everyone under **Network** with a **Shared** label, even before they carry any messages. Shared channels have no remove button for a regular visitor, because they are not stored in your browser.

A rejected name stays rejected: suggesting it again shows the earlier rejection instead of starting a new review, until the rejection is deleted by retention (`channelProposals.retentionDays`, 30 days by default, counted from the review). After that it can be suggested again.

### Built-in names

CoreScope already decrypts about 320 common hashtag channels out of the box (the rainbow table `channel-rainbow.json`, for example `#test`, `#chat` and `#general`), plus any names in `hashChannels` or `channelKeys`. Suggesting or approving one of these does not change what is decrypted (approving only adds the **Shared** label), and removing it does not stop it from being decrypted. The review dialog labels such suggestions **Built in: already decrypted**, the Remove confirmation says the channel keeps being decrypted, and a visitor who suggests one is told so.

### Revoking an approved channel

An administrator can undo a previous approval from the same review dialog: switch to the **Approved** tab and click **Remove** on a channel. A confirmation prompt names the channel before anything happens; nothing is sent until you confirm.

Removing a channel:

- Stops the ingestor from decrypting new traffic on it, unless it is a [built-in name](#built-in-names) (in the rainbow table, or configured through `channelKeys`/`hashChannels` in `config.json`). That key keeps working; see [Configuration](configuration.md#channel-decryption).
- Takes it out of everyone's **Network** section and out of the channel list, even if messages were already decoded while it was approved. The channel page reloads its list when it opens, when you change the region or the **Show encrypted channels** setting, and in the tab where the administrator approved or removed a channel; there is no periodic reload. The server refreshes its list of approved channels at most every 10 seconds, so a reload right after an approval or removal can still show the old state. Another tab that has the channel open keeps showing it until its list reloads (for example after a page reload), and a conversation open on it closes then.
- Does **not** delete any message that was already decoded. The history stays stored and comes back with the channel if the name is approved again. A [built-in name](#built-in-names) is never hidden, because its key keeps decrypting.

Letter case matters: `#HelloWorld` and `#helloworld` are different channels with different keys, so they are separate suggestions. When a suggestion differs from another one (or from a built-in name) only by case, the review dialog says "Same name in different case" so the administrator can decide.

A removed channel shows up under the **Revoked** tab. Suggesting the same name again later starts a fresh review from **Pending**; it is never auto-approved just because it was approved before. The channel stays out of the list while that suggestion is pending and if you reject it; only **Approve** lists it again, with its history. The analytics page still counts messages of removed channels (counts and sender names, no message text), and a removed channel's history stays readable by its name.

The hidden set is the same for every region, and another open tab keeps the set it last loaded until its list reloads. That also applies after you approve a channel again, so live messages do not bring its row back in that tab until then.

Because the rule is "not approved" rather than "was approved before", a pending suggestion can also take out a channel you never reviewed: one whose messages were decrypted through a `channelKeys`/`hashChannels` entry you have since removed from `config.json`. Such a channel is listed until someone suggests its name. Nothing is deleted, its history stays readable, a name your configuration still decrypts is never hidden, and you see the suggestion under **Pending**. Approving it lists the channel again.

The local **Add Channel** tools (the PSK sections and **Monitor Hashtag Channel**) are unchanged and still only affect your browser.

## On a phone

On a narrow screen (up to 767 px wide) the page works like a chat app:

- The list is one flat list, newest activity first, with no section headers. The **Known channels** catalogue is not shown. Encrypted channels are mixed into the list when **Show encrypted channels** is on.
- Tapping a channel opens its messages over the whole screen. The **‹** button at the top goes back to the list.
- Channels you added have no ⋮ menu on a phone. Use a wider screen to share or remove them.

## Tips

- If a channel you added says "Key does not match — no messages could be decrypted", the key is wrong. CoreScope checks each message against the key, so a wrong key gives no messages rather than garbled text. That message only appears after at least 10 packets for that channel failed the check. With fewer packets, a wrong key just gives "Added … — no messages found yet".
- Only group text messages (GRP_TXT) appear here. Other packets are on the [Packets](packets.md) page.
- **View path →** shows how far and how wide a message spread.
