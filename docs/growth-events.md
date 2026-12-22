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

Use a valid YYYY-MM-DD date, a single-line text label of 1–40 characters (letters, digits, punctuation and plain emoji are fine; invisible characters such as a zero-width space or joiner, a right-to-left override or a line separator make the entry invalid, and so does an emoji joined with a zero-width joiner), and an absolute HTTPS link without credentials (up to 2048 bytes). The first 128 entries are considered. Invalid entries are skipped with a startup warning. A `growth` section that is not an object, such as `[]` or `"x"`, is ignored with a startup warning. Events appear in date order. Entries on the same day keep their configured order. Omit the list or use an empty array to disable markers. The server publishes the validated list at `/api/config/client` under `growth.events` when it contains events.

The Growth tab places a marker on each visible event date. Hover, focus or tap the marker for its articles. On phones the article list is also visible below the chart. The map time machine shows events in the selected day, week or month. A monthly share card has space for the first event in that month up to today.

Configuration is site-wide. Editing milestones in the customizer is planned for a later release.
