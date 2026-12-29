# Mathematical & Algorithmic Specification

This document describes the exact measurement, routing, calibration, and uncertainty model implemented in `roughly-here`. All constants match the source code in [`src/geo.ts`](../src/geo.ts), [`src/probe/`](../src/probe/), [`src/network/`](../src/network/), [`src/estimator/index.ts`](../src/estimator/index.ts), and [`src/share/index.ts`](../src/share/index.ts).

## 1. End-to-End Pipeline

```mermaid
flowchart TD
    A["Browser Probing (18 scouts, 14 regional, ~24+14 nearby, 8 refined)"] --> B["Physical Hard Bounds (SMF-28 205.2 km/ms)"]
    B --> C{"Feasible on 2° Global Grid?"}
    C -- "No (n >= 6, no tiny seed)" --> D["Pruner 1: Consensus Drop (<= 15%)"]
    D --> E["Joint Calibration & 3-Round IRLS"]
    C -- "Yes (or tiny seed)" --> E
    E --> F["Coarse MAP Search & 5-Pass Local Refinement"]
    F --> G{"Fast-Side Outlier? (n >= 8)"}
    G -- "Yes (confirmed)" --> H["Pruner 2: Greedy Worst-First Drop (<= 10%)"]
    H --> E
    G -- "No" --> I["Overdispersion-Calibrated Contour & Spherical Cap"]
    I --> J["Output: center, radiusKm, reachKm, VPN verdict"]
```

---

## 2. Adaptive Probing & Timing Model

To minimize load on public cloud endpoints while maximizing local geometric precision, live runs probe in staged rounds (`src/probe/plan.ts`, `src/probe/index.ts`):

| Parameter | Value | Role |
|---|---|---|
| `SCOUTS` | `18` | Round-1 farthest-first spread across Tier-1 providers (preferring `uncertaintyKm <= 100` on co-located ties) |
| `REGIONAL_SCOUTS` / `REGION_KM` | `14` / `4500 km` | Round-2 spread around the rough fix, so a country reached only through a distant hub is still sampled itself |
| `NEAR_ROUNDS` | `[24, 14]` | Subsequent rounds nearest the interim estimate (up to `70` public anchors + self-hosted `own` anchors) |
| `PER_PLACE` / `SAME_PLACE_KM` | `2` / `60 km` | Caps requests per metro area, preferring distinct providers for a city's second slot |
| `SAMPLES` / `NEAR_EXTRA_SAMPLES` | `4` / `3` | Keeps the minimum valid RTT per host (least queueing delay); adds 3 extra samples if below adaptive `nearMs` |
| `BURST_SAMPLES` (`MIN`..`MAX`) | `4`..`8` | When any wall-clock sample reads `0 ms` (without TAO), runs back-to-back requests until `>= 4` succeed and `dt > 0` |
| `REFINE_SERVERS` / `REFINE_SAMPLES` | `8` / `4` | Re-times the 8 closest calibrated non-outlier hosts serially (`CONCURRENCY = 1`) with adaptive timeout `clamp(6 * rtt, 1500, 6000) ms` |

Round-1 global scouts (`pickSpread`) randomize to distribute load across Tier-1 providers, while nearby rounds (`pickNear`) are deterministic (sorted by 15 km bucket, exact distance, `uncertaintyKm`, and `id`) so repeat runs converge on the same local endpoints.

A shared international route can place an island visitor near a mainland gateway. Before filling a nearby batch, the planner prioritizes the nearest isolated metro within 3,000 km of the interim estimate whose location fits every retained physical distance bound. An isolated metro has no successful probe within 1,000 km and no remaining host between 60 and 1,000 km away. The usual two-host cap and provider preference still apply, so the planner can check independent local routes within the existing request budget.

The adaptive sampling windows track the running minimum RTT $t_{\min}$:

$$
t_{\text{near}} = \max(80,\ t_{\min} + 50)\ \text{ms}, \qquad
t_{\text{far}} = \max(180,\ t_{\min} + 150)\ \text{ms}
$$

Each anchor stores whether its winning sample came from `Timing-Allow-Origin` resource timing (`tao = true`, base noise $s_0 = 1.2\ \text{ms}$), wall-clock timing (`tao = false`, $s_0 = 2.4\ \text{ms}$), or unknown/simulated (`CAL_S0 = 2.0\ \text{ms}$). If quantized wall-clock timing is detected (either a `0 ms` delta or $\ge 6$ non-TAO deltas all lying within `0.05 ms` of a `10`, `20`, or `100 ms` quantum $q$), non-TAO noise floors widen to $s_0 = \max(s_0,\ \max(12,\ 0.25\,q))$ and the UI notes reduced accuracy. Failed or blocked hosts never consume the `PER_PLACE` quota.

---

## 3. Great-Circle Distance & Speed-of-Light Hard Bounds

All distances use the spherical haversine formula with mean Earth radius $R = 6371\ \text{km}$ and antipodal surface limit $d_{\max}^{\oplus} = \pi R \approx 20{,}015\ \text{km}$:

$$
d(\mathbf{p}, \mathbf{a}_i) = 2R \arcsin\!\left(\sqrt{\sin^2\!\frac{\Delta\phi}{2} + \cos\phi_p \cos\phi_i \sin^2\!\frac{\Delta\lambda}{2}}\right)
$$

Two fiber propagation constants separate nominal modeling from hard physical exclusion (`src/geo.ts`):

- **Nominal modeling speed:** $v_{\text{nom}} = 200\ \text{km/ms}$ ($n_g \approx 1.499$), so nominal round-trip slope is $\beta = 2 / v_{\text{nom}} = 0.01\ \text{ms/km}$.
- **Hard physical upper bound:** $v_{\max} = 205.2\ \text{km/ms}$ (ITU-T G.652 SMF-28 silica core $\approx 204.19\ \text{km/ms}$ plus $0.5\%$ WGS-84 ellipsoid margin), so $\beta_{\max} = 2 / v_{\max} \approx 0.009747\ \text{ms/km}$.

For anchor $i$ with measured RTT $t_i$ and host-location uncertainty $u_i$ (`uncertaintyKm`, in km), the visitor must lie within the hard speed-of-light disc:

$$
d(\mathbf{p}, \mathbf{a}_i) \le d_{\max, i} = \min\!\left(\pi R,\ \frac{t_i}{2}\, v_{\max} + u_i\right)
$$

On the `2°` coarse grid, exact rejection skips `Math.acos` whenever the unit-vector dot product satisfies $\mathbf{p}\cdot\mathbf{a}_i < \cos(d_{\max, i} / R)$ (with $\cos_{\max, i} = -\infty$ for whole-globe discs where $d_{\max, i} \ge \pi R - 10^{-6}$).

Before calibration (when fewer than `CAL_MIN_RESULTS = 4` replies exist), initial distance guesses assume $o_0 = 6\ \text{ms}$ and inflation $k_0 = 1.5$ with spread $\sigma_i = (150 + 0.25\,\hat{d}_i)\cdot m_{\text{trips}}$, where $m_{\text{trips}} = 1.6$ if `roundTrips > 1`.

---

## 4. Submarine Cable & Overland Routing Graph

The routing graph (`public/data/network.json`, `scripts/build-network.mjs`, `src/network/index.ts`) combines:

- **293 submarine cables** (`public/data/cables.json`, `663,515 km` total): `240` OpenStreetMap polylines plus `53` missing major trunks routed on a `0.25°` (`1440 × 720`) ocean grid via 16-connected A* (`scripts/build-cable-trunks.mjs`) with strait openings, Palk Strait blockage, tiny-island vertex preservation, and land-safe spherical Douglas–Peucker simplification.
- **Dual land masks:** A widened `grid` for land/sea priors (`isLand`, within ~50 km of shore) and an unwidened `landGrid` (with 23 narrow water barriers forced open) strictly for overland checks (`isOverLand`, `25 km` sampling, max water gap `55 km`, max water share `10%`, max overland hop `7500 km`).
- **420 graph nodes** (`333` ashore across `294` land hubs, `1,305` overland links, `504` deduplicated cable edges), with floating sea-only components pruned and every edge length enforced to be $\ge \lceil d_{\text{gc}}\rceil$.

Dijkstra runs from a candidate land origin $\mathbf{p}$ over land and cable edges using:

- Terrestrial circuity multiplier `LAND_COST_MULT = 1.22` when choosing between overland and submarine routes.
- Maximum plausible ocean detour ratio `MAX_PLAUSIBLE_DETOUR = 1.95`; routes exceeding this are treated as unmapped missing cables (`null`).

For each anchor $i$ at direct distance $d_i \ge 400\ \text{km}$ whose routed path $L_i$ uses at least one submarine cable hop, the estimator folds in an **additive cable excess** (rather than shrinking $k$ globally):

$$
\text{excess}_i = \min\!\left(0.85\,d_i,\ \max(0,\ L_i - d_i)\right) \cdot \gamma_{\text{cable}}
$$

with $\gamma_{\text{cable}} = 1$ (`tuning.cableRouting`). Unmapped ocean crossings receive the neutral mean excess ratio across mapped ocean routes capped at `0.18`: $\text{excess}_i = \bar{\rho}_{\text{ocean}}\cdot\max(400, d_i)$. The minimum allowed stretch $k_{\min}$ scales with the precision-weighted mean detour factor $\bar{\delta}$:

$$
k_{\min} = \max\!\left(1.05,\ \frac{1.2}{\max(1,\ \bar{\delta})}\right)
$$

---

## 5. Joint Calibration & 3-Round IRLS

Like a GPS receiver solving jointly for position and clock bias, the estimator solves for the visitor's fixed local delay $o \ge 0$ (last mile, Wi-Fi, modem, VPN overhead) and regional route stretch $k \in [k_{\min}, 2.2]$ (`src/estimator/index.ts`).

```mermaid
flowchart LR
    R0["Round 0: Unconstrained Raw Basin (raw RTT)"] --> P["Freeze Ocean-Aware priorScale"]
    P --> R1["Round 1: IRLS Trust, clusterScale, Cable Detours"]
    R1 --> LS["Exact 2D Box-Constrained Ridge LS for (o, k)"]
    LS --> R2["Round 2: Refine (o, k, lat, lon) if moved > 200 km"]
    R2 --> OUT["Calibrated (likelyKm, sigmaKm) per anchor"]
```

### Travel-Time Forward Model

For candidate point $\mathbf{p}$ at great-circle distance $d_i$ from anchor $i$ (per round trip $t_i = \text{rtt}_i / \text{roundTrips}_i$):

$$
\tau_i(\mathbf{p}) = \beta \left(d_i + \text{excess}_i + \eta \min(d_i,\ 3000)\right), \qquad \eta = 0.2
$$

$$
\hat{t}_i(\mathbf{p}, o, k) = o + k\,\tau_i(\mathbf{p})
$$

### Exact 2D Box-Constrained Ridge Least Squares

At each feasible candidate $\mathbf{p}$, the physical bound on $o$ uses the full measured time $\text{rtt}_i$. Connection reuse can change the number of trips. Dividing by an assumed count here could force the shared delay to zero even for a probe with negligible statistical weight.

$$
0 \le o \le o_{\max}(\mathbf{p}) = \max\!\left(0,\ \min_i\!\left[\text{rtt}_i - \beta_{\max}\max(0,\ d_i - u_i)\right]\right)
$$

We minimize weighted squared RTT error with a weak Gaussian ridge prior on $k$ (`RIDGE_K = 0.08`, `RIDGE_K0 = 1.45`) to break $(k, o)$ collinearity without penalizing high-overhead links such as LTE, Starlink, or VPNs (`RIDGE_O = 0`):

$$
J(o, k) = \sum_{i=1}^{n} w_i \left(t_i - o - k\,\tau_i\right)^2 + \lambda_k (k - k_0)^2
$$

The closed-form solution projects $(k, o)$ onto $[k_{\min}, 2.2] \times [0, o_{\max}]$, re-solving the active boundary coordinate when $o$ clamps.

### Heteroscedastic Variance, De-Clustering & Asymmetric IRLS

Let $t_{r,i} = \max(0, t_i - o)$ be travel time above overhead (use the full $\text{rtt}_i$ for the initial noise estimate in Round 0), $u_{\text{ms}, i} = 0.55\, u_i \beta$, and $q_{\text{far}} = 0.005 \cdot \text{clamp}\!\left(\frac{30 - \max(0, t_{\min} - o)}{15},\ 0,\ 1\right)$:

$$
s_i = \sqrt{\left(s_{0,i} + 0.2\, t_{r,i} + q_{\text{far}}\, t_{r,i}^2\right)^2 + u_{\text{ms},i}^2}\ \cdot\ c_i \cdot m_{\text{trips}}
$$

The smooth Gaussian de-clustering factor $c_i$ prevents dense clusters (such as Western Europe or US East Coast) from dominating global fits (`CLUSTER_KM = 150`):

$$
c_i = \left(\max\!\left(1,\ \sum_{j=1}^{n} \tau_j^{\text{trust}} \exp\!\left(-\frac{d_{ij}^2}{2\sigma_c^2}\right)\right)\right)^{0.25}, \qquad \sigma_c = 150\ \text{km}
$$

Rounds 1–2 use Cauchy weights for late replies (`slowTolerance = 1`). An overestimated trip count can make a reply appear early and shrink its estimated noise. These early residuals get a stronger Geman–McClure weight.

$$
z_i = \frac{t_i - o - k\,\tau_i}{s_i \cdot \text{slowTolerance}}, \qquad
\tau_i^{\text{trust}} = \begin{cases}
(1 + z_i^2)^{-1} & z_i > 0 \\
(1 + z_i^2)^{-2} & z_i < 0 \text{ and } \text{roundTrips}_i > 1 \\
1 & \text{otherwise}
\end{cases}
$$

The effective regression weight is $w_i = \tau_i^{\text{trust}} / s_i^2$. After calibration converges, each anchor yields calibrated radial range and standard deviation:

$$
p_i = \max\!\left(0,\ \frac{t_{r,i}}{k\beta} - \text{excess}_i\right), \qquad
\hat{d}_i = \min\!\left(d_{\max,i},\ \begin{cases} p_i / (1 + \eta) & \text{if } p_i < (1 + \eta)\,3000 \\ p_i - 3000\eta & \text{otherwise} \end{cases}\right)
$$

$$
\sigma_i = \frac{s_i}{k\beta \cdot m_{\text{near},i} \cdot \sqrt{\tau_i^{\text{trust}}}}
$$

where $m_{\text{near},i} = 1 + \eta = 1.2$ inside the near regime and $1$ beyond.

### Land & Population Prior (Ocean-Aware)

A gentle log-likelihood prior breaks ties without overriding strong timing evidence:

$$
\Pi(\mathbf{p}) = 1.0 \cdot \mathbb{1}_{\text{land}}(\mathbf{p}) + 1.5 \cdot b(\mathbf{p})
$$

where $b(\mathbf{p}) \in [0, 1]$ bilinearly interpolates NASA Earth Observatory night lights (`public/data/people.json`). To avoid pulling genuine mid-ocean measurements (e.g., ships or islands) ashore, `priorScale` is computed once from the unconstrained raw basin: it equals `1` if on land or within `400 km` of a known city, and ramps linearly from `1` to `0` as $t_{\min} - o_{\text{raw}}$ rises from `40 ms` to `55 ms` offshore.

---

## 6. Outlier Pruners

Two guards protect against mislocated or anycasted endpoints without silently discarding valid anchors:

1. **Pruner 1 (infeasible consensus):** Triggered when $n \ge 6$ and no point on Earth satisfies all hard discs. It maximizes the inside count across the `2°` coarse grid plus tight-anchor centers ($d_{\max,i} < 300\ \text{km}$), breaking ties by capped soft residual cost $\sum_{i \in \text{in}} \min(16, u_i^2)$ rather than raw violation distance. If dropping `1` to `max(1, floor(0.15 * n))` anchors leaves $\ge 5$ consistent anchors, it re-solves once (`allowPrune = false`).
2. **Pruner 2 (overlapping early/anycast guard):** Triggered when $n \ge 8$ and feasible. For anchors with $d_i > 400\ \text{km}$, fast-side expected noise uses half of `CAL_S1` ($0.1$ instead of $0.2$, since routing noise is right-skewed). An anchor with $t_i < \hat{t}_i - \max(18, 2.8\,s_{\text{fast}})$ and $\text{rtt}_i < o + \beta_{\max}\max(0, d_i - u_i) + 3\ \text{ms}$ is tested worst-first and dropped (up to `max(1, floor(0.10 * n))`) only if re-fitting without it confirms it violates its hard disc or falls below $\hat{t}_i' - \max(20, 3.0\,s_{\text{fast}}')$.

---

## 7. Multi-Scale Refinement, Uncertainty & VPN Verdict

### Posterior Objective & Peak Separation

Over the feasible region, the Gaussian radial log-likelihood is:

$$
\ell(\mathbf{p}) = -\frac{1}{2} \sum_{i=1}^{n} \left(\frac{d(\mathbf{p}, \mathbf{a}_i) - \hat{d}_i}{\sigma_i}\right)^2
$$

The reported `center` maximizes $\ell(\mathbf{p}) + \text{priorScale}\cdot\Pi(\mathbf{p})$ over feasible coarse cells followed by 5 nested `13 × 13` local refinements (each dividing step size by `5`, wrapping across poles and the antimeridian). Separately, the raw MLE peak $\ell_{\text{peak}} = \max_{\text{feasible}} \ell(\mathbf{p})$ is refined so the WebGL heat shader keeps $\exp(\ell - \ell_{\text{peak}}) \le 1$ everywhere without clipping plateaus away from the MAP center.

### Overdispersion-Calibrated Contour & Reported Radius

To keep uncertainty radii honest when residuals exceed the nominal noise model (without distorting shader normalization), we compute a clipped reduced chi-squared overdispersion factor $\phi$ from anchors with $u_i^2 < 9$:

$$
\phi = \operatorname{clamp}\!\left(\frac{\sum_i \min(9, u_i^2)}{\max(1,\ n_{\text{eff}} - 3)},\ 1,\ 3.5\right), \qquad
\ell_{\text{cut}} = \ell_{\text{peak}} + \phi \ln(1 - 0.6827) \approx \ell_{\text{peak}} - 1.148\,\phi
$$

This corresponds to the overdispersion-adjusted ~68.3% 2D Gaussian confidence contour ($P(\chi^2_2 \le -2\Delta\ell) = 68.3\%$). The likely region area $A$ is measured on the `2°` coarse grid where $\ell(\mathbf{p}) \ge \ell_{\text{cut}}$, zooming into non-shrinking `41 × 41` local grids with half-extents `[24°, 12°, 6°, 1°, 0.17°, 0.03°]` when fewer than `30` cells fall inside. The area converts to the equivalent geodesic spherical-cap radius using the cancellation-safe haversine form:

$$
r_{\text{likely}} = 2R \arcsin\!\left(\sqrt{\operatorname{clamp}\!\left(\frac{A}{4\pi R^2},\ 0,\ 1\right)}\right)
$$

Because the headline names the nearest city $\mathbf{c}$ at distance $d_{\text{city}} = d(\text{center}, \mathbf{c})$, the headline claim ("within `reachKm` of City") adds that offset so the circle centered on the named city encloses the likely cap:

$$
\text{reachKm} = \min\!\left(\pi R,\ r_{\text{likely}} + d_{\text{city}}\right)
$$

When fitted local delay is elevated ($o \ge 30\ \text{ms}$ — typical of VPNs, roaming cellular, satellite, or distant ISP peering), the UI notes that the pin locates the **network exit** and bounds the physical device offset from that exit as:

$$
d_{\text{exit}} = \min\!\left(\pi R,\ \max\!\left(0,\ \frac{o - 12}{2}\right) v_{\max}\right)
$$

### Physical VPN Contradiction Check

Given a claimed IP location $\mathbf{v}$, the excess outside physics (`vpnVerdict`) is:

$$
\text{excess}_{\text{VPN}} = \max\!\left(0,\ \max_i\!\left[d(\mathbf{v}, \mathbf{a}_i) - d_{\max, i}\right]\right)
$$

Any $\text{excess}_{\text{VPN}} > 0$ rules out the claimed location at the SMF-28 speed-of-light limit.
