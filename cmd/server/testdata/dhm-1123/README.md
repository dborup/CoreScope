# #1123 coast tile fixtures

Real map tiles of the Danish coast, as a CoreScope deployment's public tile
proxy served them on 2026-12-03 (before the #1123 clip), for the land clip
tests and benchmarks in `cmd/server/dhm_sea_1123_test.go`. Names are
`<layer>-<place>-<z>-<x>-<y>`, Web Mercator (XYZ) tiles.

| file | layer | what it shows |
|---|---|---|
| `ortho-mols-8-135-79.jpg` | orthophoto | z8, Djursland and Aarhus Bugt: the white no-photo sea of the whole-country view |
| `ortho-kattegat-12-2167-1247.jpg` | orthophoto | z12, Sæby, Kattegat coast: sea photo in 1 km blocks, white beyond |
| `ortho-anholt-14-8722-5041.jpg` | orthophoto | z14, Anholt's Totten: bright sand outside the DAGI coast plus the buffer |
| `ortho-limfjord-12-2153-1255.jpg` | orthophoto | z12, Limfjorden at Løgstør: a coast tile with no no-photo area |
| `ortho-arresoe-12-2185-1275.jpg` | orthophoto | z12, Arresø: an inland tile |
| `terrain-mols-12-2167-1273.png` | terrain hillshade | z12, Mols: flat grey sea relief in 1 km blocks |
| `terrain-kattegat-14-8671-4991.png` | terrain hillshade | z14, Sæby: relief reaching past the DAGI coast |
| `terrain-arresoe-12-2185-1275.png` | terrain hillshade | z12, Arresø: an inland tile whose lake is flat grey like the sea |

## Credit

- Orthophoto: Indeholder data fra GeoDanmark (@geodanmark), Ortofoto forår,
  CC BY 4.0. <https://www.geodanmark.dk/home/vejledninger/vilkaar-for-data-anvendelse/>
- Hillshade: Indeholder data fra Klimadatastyrelsen, Danmarks Højdemodel,
  CC BY 4.0. <https://datafordeler.dk/dataoversigt/danmarks-hoejdemodel-dhm/>

Licence: <https://creativecommons.org/licenses/by/4.0/>. The tiles are
unmodified.
