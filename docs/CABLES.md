# Cable map and route graph

Run `npm run build-cables` to regenerate the map and the routing graph together.
This uses the committed OpenStreetMap extract and Natural Earth data bundled
in `world-atlas`. It does not download visitor data. To replace the OSM
extract, run `node scripts/fetch-cables.mjs` first. Recheck all joins after
any source update. The build stops on a missing extension point.

## Reading the globe

* A solid stroke follows an OSM way. "Mapped" measures that geometry.
* A dashed stroke shows a modelled corridor between known endpoints. The
  route generator avoids land at its raster resolution. Short local crossings
  use straight segments. "Approx. corridor" measures only these sections.
* Hovering either part of a joined system highlights the whole group.
  Lengths are totals over each kind of geometry, including branches. Neither
  the as-built length nor the path taken by a packet can be inferred from them.
* "Unmatched offshore end" means a non-land node with one incident edge.
  Some may be offshore installations. The model does not connect arbitrary
  nearby cable tracks to cover these gaps.

An endpoint meeting the interior of another way **in the same OSM record**
creates a branch. The splitter allows 0.5 km for coordinate rounding and
simplification. A simple crossing of two lines never triggers this split.
Each split is a separate map line and graph edge. Run the routing tests with
`npm test -- src/network`. Test fixtures use public geography.

## Iceland and the North Atlantic

The [Icelandic Science Web overview](https://www.visindavefur.is/svar.php?id=11585),
[Farice](https://farice.is/wp-content/uploads/02-IS-frettatilkynning-Iris-lent-i-Galway-FINAL.pdf),
[ESA decision](https://eur-lex.europa.eu/eli/dec/2026/1693/oj/eng) and
[Tusass](https://www.tusass.gl/en/infrastructure/submarine-cable/) describe the international links.
Cross-check the [TeleGeography landing list](https://www.submarinecablemap.com/country/iceland)
when updating. The project uses endpoint facts, without importing their map geometry.

| System | Model treatment |
| --- | --- |
| FARICE-1 | Split the Scotland–Seyðisfjörður trunk where the Faroese spur meets it. The junction is offshore. |
| DANICE | Two mapped legs share an offshore joining point. Both are highlighted together from Landeyjar to Denmark. |
| IRIS | Retain the existing continuous Þorlákshöfn–Galway line. |
| Greenland Connect | Use the same Landeyjar landing as DANICE. Keep Qaqortoq, Nuuk and Newfoundland as separate hops. |
| Heimaey–Landeyjar | Approximate domestic fibre crossing. The port uses a local island outline from Natural Earth 1:10m. Neither terminal may collapse into the other within the usual 40 km merge radius. |
| CANTAT-3 | Keep the historical Iceland branch visible. Exclude it as a shortcut for public Internet routing, preserving the other segments. |

Domestic fibre is documented in the [municipal plan](https://www.vestmannaeyjar.is/media/umhverfissvid/A1105-077-U01-Adalskipulag-Vestmannaeyja-greinargerd-HQ-.pdf)
and [Landsnet assessment](https://assets.ctfassets.net/8k0h54kbe6bj/2m5NAWEOwLnmJFqDWEAsr5/274272e35946a46684d01d1de230e820/202408047_Vestmannaeyjal_nur_4_og_5_-_greinarger__me__tilkynningu.pdf).
A carrier may still route traffic elsewhere. These links affect routing costs only.
The estimator gets no town hint or reference from the local test device.

Other connections use the public landing endpoints for
[EXA North and South A/D](https://docs.fcc.gov/public/attachments/DA-26-203A1.pdf),
[AC-1 A](https://docs.fcc.gov/public/attachments/DA-23-945A1.pdf),
[FLAG Atlantic South](https://docs.fcc.gov/public/attachments/DA-22-891A1.pdf),
[NO-UK](https://www.ispreview.co.uk/index.php/2021/07/new-subsea-fibre-cable-linking-to-norway-lands-in-the-uk.html)
and [Havfrue](https://www.aquacomms.com/network/aec-2).
