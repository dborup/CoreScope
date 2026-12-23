# Growth milestones

Set `growth.events` in the site's `config.json` and restart the server. Each entry supplies a public calendar date, a short label, and an optional article link. For example, Danish MeshView operators can use these entries for the Ingeniøren and DR articles.

```json
{
  "growth": {
    "events": [
      {
        "date": "2026-07-27",
        "label": "Ingeniøren omtaler MeshCore",
        "url": "https://ing.dk/artikel/naar-krisen-rammer-oeboere-har-bygget-eget-mobilnetvaerk"
      },
      {
        "date": "2026-11-08",
        "label": "DR omtaler MeshCore",
        "url": "https://www.dr.dk/nyheder/indland/danskere-tager-sagen-i-egen-haand-laver-et-netvaerk-til-beskeder-der-fungerer-uden-om-mobilnettet"
      }
    ]
  }
}
```

Use a valid YYYY-MM-DD date, a single-line text label of 1–40 characters (letters, digits, punctuation and plain emoji are accepted; invisible characters such as a zero-width space or joiner, a soft hyphen, a right-to-left override or a line separator make the entry invalid, and so does an emoji joined with a zero-width joiner), and optionally an absolute HTTPS link without credentials (up to 2048 bytes). A soft hyphen often comes along when a headline is copied from a news site. The first 128 entries are considered. Invalid entries are skipped with a startup warning that gives the entry's position, never its label. A `growth` section that is not an object, such as `[]` or `"x"`, is ignored with a startup warning. Events appear in date order. Entries on the same day keep their configured order. Omit the list or use an empty array to disable markers. The server publishes the validated list at `/api/config/client` under `growth.events` when it contains events.

The Growth tab places a marker above the chart on each visible event date, so a tap on the chart under it still picks that day or month. Hover, focus or tap the marker for its events. An event with a `url` links to its article; an event without one is plain text. On phones the event list is also visible below the chart. The map time machine shows events in the selected day, week or month. While it plays, a milestone stays in the header for about 2 seconds of steps (14 days, 7 weeks or 3 months), so it can be read; playback keeps its pace. A monthly share card shows the first event of its month that has already happened. The card cannot draw everything the Growth tab shows: it leaves out emoji, and it draws no milestone when more than a fifth of the caption's characters have no glyph in its fonts, such as a label in Chinese or Japanese. See [Share previews](share-previews.md#growth-links).

Configuration is site-wide. Editing milestones in the customizer is planned for a later release.
