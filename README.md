# Roughly Here

**Live:** [roughlyhere.com](https://roughlyhere.com)

Finds roughly where you are using only how long servers around the world take to answer — no GPS, no IP lookup. Everything runs in your browser on a 3D WebGL globe of undersea cables (with an automatic 2D canvas fallback).

![Roughly Here locating a simulated visitor in Tokyo](screenshots/desktop.png)

## How it works

1. Your browser sends lightweight `HEAD` requests to ~70 staged servers picked from 239 public endpoints across 44 countries, plus 16 gap-filling commercial/M-Lab endpoints in 16 more countries (60 countries total).
2. Light in fiber travels at ~200 km/ms, so each round-trip time puts a hard upper bound on your distance from that server. You must lie inside every circle.
3. Within the overlap, the estimator solves jointly for your location and your connection's fixed local delay (like a GPS clock offset).

Typical accuracy on broadband in well-covered regions is **~50–250 km**. VPNs locate the exit node, Starlink locates the ground station, mobile networks locate the carrier exit, and browser timer coarsening (e.g. Firefox RFP) widens the rings.

See [docs/MATH.md](docs/MATH.md) for the full equations, cable-routing model, and calibration pipeline.

## Run locally

```bash
npm install
npm run dev        # http://localhost:5173
npm run typecheck  # src/ and functions/
npm test
npm run build      # static site in dist/
```

Set `VITE_SITE_URL` in `.env.local` before building for your own domain, or add your own HTTPS anchors in `src/anchors/own.json`.

**URL switches:** `?sim=Tokyo` · `?sim=Tokyo&vpn=Amsterdam` · `?2d` · `?lang=ja` (`en`, `de`, `ja`, `zh-Hans`, `zh-Hant`, `ko`) · `?debug` · `?debug&all`

When the nearby plan selects the EDIS endpoint in Iceland, the browser first tries `speedtest.siminn.is` without other probes running. EDIS remains the fallback if Síminn is unreachable. Both share one slot in the plan.

For an Iceland routing comparison, open `?debug&is-test` and press **Find me**. The browser runs the original plan with EDIS, then times Síminn separately. The badge shows its fastest reply and the nearest city with the estimated range before and after including it. A dash means it did not reply. **Share → Copy measurements** includes timing metadata and omits device coordinates in this mode.

For the regional comparison, open `?debug&is-regions`. After the same baseline including Síminn, the browser times Ísafjörður (Snerpa) and Egilsstaðir (Austurljós) one at a time. The arrow compares the estimate before and after adding the regional replies. A dash marks an unavailable endpoint. If both fail, the original result stands. Timings and exports show raw milliseconds. Both regional servers close the connection, so the estimator approximates each request as three round trips for TCP, TLS and HTTP. The export omits device coordinates.

For the international comparison, open `?debug&world`. The arrow compares the same timings without and with nine extra international targets. The baseline keeps all successful Icelandic replies. **Mælistaðir** lists raw times by HTTPS port. A dash indicates a missing timing and does not identify the cause. Copies contain `mode`, `run` and `unavailable` (IDs of missing diagnostic targets) and omit device coordinates.

This test reserves Toronto and Santiago from the existing pool and adds Nuuk, Tórshavn, Halifax, Bergen, Buenos Aires, Rome and a second provider in Oslo. Síminn runs alone after refinement. The other checks run three at a time with a five-second budget per target. As in the regional test, the Ookla endpoints on port 8080 use a three-round-trip estimate because their HTTPS connections close after each request. Normal runs do not contact these new endpoints.

For a three-pass comparison, open `?debug&world&median` and press **Mæla þrisvar**. Stay on one connection and keep the tab open. This runs the world test three times with at least 15 seconds between starts. Cancel stops the series, including during the pause. The ordinary single-run and accumulation modes remain separate.

The browser keeps the middle RTT for each server that replied on all three passes. It needs at least four common servers. The map and history show one combined estimate. The badge shows the largest separation between the three individual estimates, then the comparison without and with the international targets. Separation measures repeatability and does not indicate distance from the actual device. A `world-median` export contains the combined timings, the separation in km and the IDs of diagnostic targets missing from at least one pass. The three raw runs stay out of the export.

For the experimental 4G comparison, open `?debug&world&4g`, press **Hefja 4G-prófun** once and stay on one connection for all three passes. The badge compares the ordinary median estimate with a jitter-weighted estimate from the same common servers. The map uses the latter. Both three-pass modes warn when two individual fixes are more than 200 km apart. This threshold flags poor repeatability. Even tightly clustered fixes can be wrong.

The test reserves Reykjavík, Dublin, Manchester and Amsterdam in each pass. After the regular probes, it warms up these connections, rotates the three overseas hosts and times Reykjavík before and after each overseas request. The adjacent requests share a reference when possible. Each pass adds at most 23 sequential HEAD requests within a 6.5 second budget. A signed difference subtracts the mean of the adjacent Reykjavík timings from the overseas timing. Incomplete brackets, mixed timing methods and brackets longer than 1.5 seconds are discarded.

The paired fit needs Reykjavík and at least two peers, each with two or more valid brackets in at least two passes. It takes the median of each pass and then the median across passes. Noisy differences get less weight relative to the ordinary RTT difference. Across all servers, scaled median absolute deviation raises the timing noise floor when observed variation is high. If pairing fails, only that weighting is used. Physical bounds always use the original timings.

**Share → Copy measurements** exports `world-4g` with `paired`, per-peer `deltas`, `spreadKm`, `run` and `unavailable`. The run keeps raw median RTTs, per-trip jitter and any adjusted times used in the fit. Device coordinates and individual timing sequences stay out of the export.

## Privacy

No cookies, no server-side location logging. All measurements and share cards stay in your browser. Pressing **Compare with GPS** uses the device position locally only (and can be excluded from share cards).
