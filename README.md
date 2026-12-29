# Roughly Here · North Atlantic experiments

[**Try V2 on Railway**](https://roughly-here-test.up.railway.app/?v2) · [2D version](https://roughly-here-test.up.railway.app/?v2&2d) · [Original project by Gage Berghoff](https://github.com/GBerghoff/roughly-here)

How much can a browser infer about your location from network delay alone? This fork tests that question on mobile connections and islands where many routes share a mainland gateway. Watch the globe as replies arrive, then compare four estimates from the same measurements. V2 uses neither GPS nor IP geolocation.

| Start a run | Watch the measurements | Compare the estimates |
|:---:|:---:|:---:|
| ![Start screen with mapped and estimated cable sections](docs/images/start.jpg) | ![Live latency readings over the globe](docs/images/measuring.jpg) | ![Four estimates and their distances from a selected town](docs/images/comparison.jpg) |

*The screenshots use simulated responses in the mobile 2D view. The live site measures your own connection.*

## Try it

1. Select **Hefja 4G-prófun** (start). Keep the tab open on one connection for three passes.
2. Select **Bera saman A–D** (compare). The globe shows A. The comparison shows every method with enough usable observations.
3. Optionally choose a town to measure the distance from its center to each pin. The town is selected after estimation and stays in the tab.

The spread measures the largest distance between the three pass estimates. A low spread can still accompany a large location error, especially when the carrier sends traffic through a distant gateway.

| Method | What it uses | Main limitation |
| --- | --- | --- |
| A · Multilateration | Delay bounds, calibrated latency, land, population and modeled paths | Routes and access delay vary |
| B · Fingerprint | Similarity to public timing profiles | Can only select a reference site. Reykjavík is the only Icelandic reference |
| C · Bayes | A geographic grid with a weak land prior and a model of timing noise | Sparse calibration outside the reference panel |
| D · Ensemble | A weighted spherical mean of available pins | Depends on a small calibration sample and can land offshore |

Read the [measurement and calibration notes](docs/EXPERIMENTS.md) for the regional checks, paired 4G probes, exports and evaluation method. The [estimator equations](docs/MATH.md) describe the underlying model.

## For upstream reviewers

[**Review only the cable changes**](https://github.com/GBerghoff/roughly-here/compare/main...ekkertis:fix/cable-topology) · [Sources and modeling decisions](docs/CABLES.md) · [Routing tests](src/network/cables.test.ts)

The cable branch starts from upstream `main` and has no dependency on our probe experiments. It connects the Faroese spur of FARICE-1, preserves short island crossings and marks estimated sections with dashes. Hover over Hibernia A to see mapped and estimated lengths separately.

| Check | Upstream baseline | Cable patch |
| --- | ---: | ---: |
| Offshore nodes with one incident edge | 50 | 33 |
| Modeled routes from Heimaey to seven test cities | 0 of 7 | 7 of 7 |

These checks use [upstream 4a0028a](https://github.com/GBerghoff/roughly-here/commit/4a0028a4ad3d9866e011b64eed0d1b771528a808) and the [isolated cable patch](https://github.com/ekkertis/roughly-here/commit/319b4c03f6e88fd37436ec9fc6972fd4d363925b). The destinations are Tórshavn, Nuuk, Halifax, Dublin, Manchester, Toronto and Bergen. The numbers measure connectivity in the graph. They do not establish the route of any real packet or an improvement in location accuracy.

The earlier fix for estimated round-trip counts was adapted in [upstream PR #4](https://github.com/GBerghoff/roughly-here/pull/4).

## Branches

| Branch | Based on | Purpose |
| --- | --- | --- |
| [main](https://github.com/ekkertis/roughly-here/tree/main) | Upstream main | Clean starting point for contributions |
| [fix/cable-topology](https://github.com/ekkertis/roughly-here/tree/fix/cable-topology) | main | Cable data, routing, rendering and tests |
| [feat/regional-anchors](https://github.com/ekkertis/roughly-here/tree/feat/regional-anchors) | main | Regional coverage and opt-in diagnostic endpoints |
| [feat/mobile-calibration](https://github.com/ekkertis/roughly-here/tree/feat/mobile-calibration) | feat/regional-anchors | Three passes, paired timings and jitter weighting |
| [experimental/v2](https://github.com/ekkertis/roughly-here/tree/experimental/v2) | feat/mobile-calibration | Four estimates on the interactive globe |
| [develop](https://github.com/ekkertis/roughly-here/tree/develop) | experimental/v2 + fix/cable-topology | Combined Railway test build |

For a focused review of a stacked branch, compare it with its parent in this table. The original [Iceland test branch](https://github.com/ekkertis/roughly-here/tree/fix/iceland-latency-coverage) is preserved for reproducibility.

## Run locally

Use Node.js 22 or later.

```bash
git clone --branch develop https://github.com/ekkertis/roughly-here.git
cd roughly-here
npm ci
npm run dev
```

Open [V2 locally](http://localhost:5173/?v2). To explore without making live probes, open the [Tokyo simulation](http://localhost:5173/?sim=Tokyo). Set `VITE_SITE_URL` before building for your own domain.

```bash
npm run typecheck
npm test
npm run build
npm run build-cables
git diff --exit-code -- public/data/cables.json public/data/network.json
```

The standalone cable build passed 111 tests and the combined build passed 145 tests locally, with one conditional skip in each. Both builds include the TypeScript checks. The public reference evaluation is reproducible with `npm test -- src/v2/models.test.ts`.

## Privacy and credits

Live measurements contact third-party servers directly. Those servers can see the source IP address. The comparison runs in your browser. V2 exports estimated coordinates and timing data, which may reveal your approximate area. Review any export before sharing it. Please keep private connection logs, addresses and device coordinates out of commits and issues.

Based on [Roughly Here](https://roughlyhere.com) by Gage Berghoff under the [MIT license](LICENSE). Map and timing data include contributions from [OpenStreetMap](https://www.openstreetmap.org/copyright), [Natural Earth](https://www.naturalearthdata.com/) and [Globalping](https://globalping.io/). See the [contributing guide](CONTRIBUTING.md) for endpoint requirements and checks.
