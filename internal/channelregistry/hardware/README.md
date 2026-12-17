# Hardware catalogue (#1017)

The station hardware catalogue: one entry per device of the official
MeshCore web flasher, plus `other`. Claims store its keys
(`details.hardware`), `GET /api/hardware` serves it, and
`GET /api/observers` maps each observer's reported model to a key.

**Source:** the device list of the MeshCore web flasher,
<https://flasher.meshcore.io/config.json>. Only factual names, makers, chip
families and firmware roles are vendored, and every served copy credits the
flasher (`source`). The MCU and the radio chip come from the flasher name
where it states them, else from the firmware `variants/` (reviewed in
`overrides.json`). Where neither states the chip, `mcu` is left out and `group`
gives only the family, so `esp32` always means the classic ESP32 chip.

## Files

| File | Written by | Content |
|---|---|---|
| `flasher-devices.json` | the generator | The trimmed flasher list: makers, and per device maker, name, type and roles |
| `overrides.json` | hand, reviewed | Per flasher name: the key, the firmware variant, the MCU and radio where the name does not state them, observer aliases, a typo fix of the name, and kits (#1302) |
| `catalogue.json` | the generator | The embedded catalogue, the only file the code reads |
| `keys.golden` | hand | Every key ever published; append-only |

## Rules

- A key is a slug of at most 40 bytes and is **append-only**. A device that
  leaves the flasher list stays as `retired`; its key stays valid.
- `group` follows the flasher `type`: `esp32` → `esp`, `nrf52` → `nrf`,
  `noflash` → `other`.
- An alias belongs to one key. An ambiguous observer string maps to its most
  common board; a match is only a pre-fill.
- A device outside the list is `other`, optionally with a short free-text
  model name. That name always goes to an administrator.

## Kits

A kit (#1302) is what ships in the box with one variant of a device: the
battery and the solar panel, so the claim form can offer the owner the
battery Wh and the panel W. A kit never adds a key: a variant that runs the
same firmware (the SenseCAP Solar Node P1-Pro is the P1 with four cells) is
a kit of that key. Rules:

- Only parts the vendor states are **in the box**. Parts the owner buys
  separately are not a kit's battery.
- Every kit has an https `source`: the vendor page that states its parts.
- The battery is given as `cells`, `cellMah` and `cellV` (with
  `cellVSource`), and the generator derives `batteryWh` = cells × mAh × V ÷
  1000 on the 0.1 grid, so the derivation stays visible and correctable.
  Where the vendor states the cells but not their voltage for this kit,
  `cellVAssumed` is true and `cellVSource` is where the voltage comes from.
- `batteryWh` and `solarW` must be values an owner can save (the bounds of
  `antennaclaim.ValidBatteryWh` and `ValidSolarW`); the generator refuses
  anything else, a missing source, and a duplicate or non-slug kit `id`, and
  then writes nothing.
- Add kits one device per PR, with the vendor page in the PR.

## Updating

A scheduled workflow (`.github/workflows/hardware-catalogue-check.yml`)
compares the live flasher list with `flasher-devices.json` once a week and
fails on a difference. The schedule runs only in `dborup/CoreScope` (forks
can run it by hand). The update itself is a manual run whose diff is
reviewed in the PR. From `internal/channelregistry`:

```sh
go run ./hardware/gen -flasher https://flasher.meshcore.io/config.json
```

It rewrites `flasher-devices.json` and `catalogue.json` and prints the
diff: `added`, `retired`, `renamed` and `changed`. It writes nothing and
fails when a flasher device has no entry in `overrides.json`: add the key
(and the MCU, radio and aliases from the firmware variant), append the key to
`keys.golden`, and run it again. After editing `overrides.json` alone, run
`go run ./hardware/gen` without `-flasher`.

`go test ./...` checks that the catalogue regenerates byte for byte. With
the firmware checked out (`firmware/` at the repository root, or
`CORESCOPE_FIRMWARE_DIR`), it also cross-checks every radio and MCU against
the variant's `RADIO_CLASS` and board.
