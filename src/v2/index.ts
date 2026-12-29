import { CITIES } from '../estimator';
import { haversineKm as distance } from '../geo';
import { WIDE_SPREAD_KM } from '../probe/mobile';
import type { City, PingResult } from '../types';
import { colors, comparisonMap } from './map';
import { exportReport, type Report } from './series';
export { comparisonPlan } from './models';
export { buildReport, exportReport } from './series';
import './v2.css';

const methods = ['Multilateration', 'Fingrafar', 'Bayes', 'Ensemble'];
const explain = [
  'Sama aðferð og í fyrri 4G-prófun. Metur fjarlægðir út frá töf, leiðum og landfræðilegum skorðum.',
  'Finnur líkasta svartímamynstrið á 13 viðmiðunarstöðum eftir að sameiginleg töf hefur verið dregin frá.',
  'Metur líkur á hverjum stað út frá svartíma og óvissu í tengingunni. Skoðar margar mögulegar tafir á aðgangsnetinu.',
  'Sameinar tiltæk möt á kúluyfirborði. Aðferðir með minni meðalskekkju í prófunum á öðrum netkerfum fá meira vægi.',
];
const places: City[] = [...CITIES, { name: 'Ísafjörður', country: 'Iceland', lat: 66.0751, lon: -23.1212 },
  { name: 'Egilsstaðir', country: 'Iceland', lat: 65.2669, lon: -14.3948 },
  { name: 'Akureyri', country: 'Iceland', lat: 65.68, lon: -18.09 }];
const nameOf = (p: City) => p.name === 'Reykjavik' ? 'Reykjavík' : p.name;
const km = (x: number) => Math.round(x).toLocaleString('is-IS') + ' km';
const cities = places.sort((a, b) => Number(b.country === 'Iceland') - Number(a.country === 'Iceland')
  || nameOf(a).localeCompare(nameOf(b), 'is'));

export function createComparison(debugRows: (rows: PingResult[]) => unknown[], onClose: () => void) {
  document.title = 'Roughly Here · V2 | 4G-prófun';
  const root = document.createElement('dialog');
  root.className = 'v2';
  root.lang = 'is';
  root.setAttribute('aria-label', 'Samanburður fjögurra aðferða');
  document.body.append(root);
  root.innerHTML = `
  <main>
    <header><div class="brand">
      <svg viewBox="0 0 32 32" width="29" height="29" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true">
        <circle cx="16" cy="16" r="11"/><circle cx="16" cy="16" r="5"/>
        <path d="M16 0v9m0 14v9M0 16h9m14 0h9"/>
      </svg>Roughly Here <b>V2</b></div><span>Samanburður A–D</span></header>
    <section class="intro"><div><h1>Samanburður</h1>
      <p id="lead">Hnötturinn sýnir mat A. Kortið sýnir alla punktana. Bærinn á spjaldinu er sá næsti í listanum.</p></div>
      <div class="actions"><button id="go" autofocus>Aftur á hnöttinn</button><button id="copy">Afrita mælingar</button></div>
    </section>
    <textarea readonly hidden aria-label="Mælingar til að afrita"></textarea>
    <p id="status" role="status"></p>
    <div class="chart"><canvas aria-label="Kort með niðurstöðum aðferða A til D"></canvas></div>
    <section id="controls"><label for="place">Bera saman við</label>
      <select id="place"><option value="">Veldu bæ eða borg</option></select>
      <small>Viðmiðið er miðja bæjarins. Valið helst í tækinu.</small>
    </section>
    <section class="cards" aria-label="Samanburður á aðferðum"></section>
    <p id="detail" aria-live="polite"></p>
    <details id="info"><summary>Hvernig virka aðferðirnar?</summary>
      <div class="reading"></div>
      <p>Fingraförin byggjast á 23 mælingasyrpum frá 17 netkerfum á 13 stöðum í Evrópu og Norður-Ameríku. Einungis Reykjavík er með íslensk viðmiðunargögn. Fingrafar getur aðeins valið úr þessum stöðum.</p>
      <p>Vægin byggjast á 22 samanburðum þar sem við slepptum öllum gögnum frá netkerfinu sem var prófað. Þessi litla prófun gefur ekki til kynna væntanlega nákvæmni á 4G.</p>
      <p>Opinberar viðmiðunarmælingar frá <a href="https://globalping.io/" target="_blank" rel="noopener noreferrer">Globalping</a></p>
    </details>
    <details id="servers"><summary>Svartímar og mælipör</summary>
      <div class="timings"></div><table><thead><tr><th>Þjónn</th><th>RTT</th><th>Sveifla</th></tr></thead><tbody></tbody></table>
    </details>
    <footer>Engin GPS-beiðni eða IP-uppfletting. Vafrinn tímasetur beiðnir til opinberra þjóna. Þeir sjá IP-tölu tengingarinnar. Mælingarnar eru reiknaðar hér í tækinu.</footer>
  </main>`;
  const get = <T extends HTMLElement = HTMLElement>(selector: string) => root.querySelector<T>(selector)!;
  const status = get('#status'), go = get<HTMLButtonElement>('#go'), copy = get<HTMLButtonElement>('#copy');
  const place = get<HTMLSelectElement>('#place'), chart = get<HTMLCanvasElement>('canvas');
  const draw = comparisonMap(chart);
  const fallback = get<HTMLTextAreaElement>('textarea');
  const choices = cities.map((p, i) => new Option(nameOf(p) + (p.country === 'Iceland' ? '' : ' · ' + p.country), String(i)));
  place.append(...choices);
  let report: Report | undefined, selected = -1;
  const cards = methods.map((name, i) => {
    const item = document.createElement('button');
    item.className = 'method';
    item.style.setProperty('--key', colors[i]);
    item.innerHTML = '<span><b>' + 'ABCD'[i] + '</b>' + name + '</span><strong></strong><small></small><em></em>';
    item.onclick = () => { selected = selected === i ? -1 : i; render(); };
    get('.cards').append(item);
    const p = document.createElement('p');
    p.innerHTML = '<strong>' + name + '</strong> · ' + explain[i];
    get('.reading').append(p);
    return item;
  });

  function render() {
    const check = place.value === '' ? null : cities[+place.value];
    if (!report) return;
    const data = report;
    cards.forEach((card, i) => {
      const pt = data.points[i];
      card.disabled = !pt;
      card.setAttribute('aria-pressed', String(selected === i));
      const primary = card.querySelector('strong')!, secondary = card.querySelector('small')!, metric = card.querySelector('em')!;
      metric.textContent = '';
      if (!pt) {
        primary.textContent = 'Vantar gögn';
        secondary.textContent = i === 1 ? 'Ekkert gilt viðmið' : 'Ófullnægjandi gögn';
        return;
      }
      const city = cities.reduce((a, b) => distance(a, pt) < distance(b, pt) ? a : b);
      primary.textContent = i === 1 && data.match ? data.match.city + ' · ' + data.match.cc : nameOf(city);
      secondary.textContent = i === 1 ? 'Líkasta viðmið' : 'Næsti bær · ' + km(distance(city, pt));
      if (check) metric.textContent = km(distance(pt, check)) + ' frávik';
    });
    const pin = data.points[selected];
    get('#detail').textContent = pin ? methods[selected] + ' · ' + pin.lat.toFixed(2) + '°, ' + pin.lon.toFixed(2)
      + '° · ' + explain[selected] : 'Veldu aðferð til að sjá hnit og skýringu.';
    get('#controls small').textContent = check
      ? 'Hvíti punkturinn sýnir miðju bæjarins. Valið helst í tækinu.'
      : 'Veldu bæ til að sjá frávik í km. Valið er eingöngu til samanburðar.';
    draw(data.points, check, selected);
  }

  function showTimes(data: Report) {
    get('.timings').textContent = (data.applied ? 'Mismunur frá Reykjavík' : 'Of fá gild pör fyrir leiðréttingu')
      + ' · ' + data.deltas.map((p) => p.city + ' ' + (p.deltaMs === null ? '—' : p.deltaMs.toFixed(1) + ' ms') + ' (' + p.count + ')').join(' · ')
      + '\nVægi A / B / C í sameinaða matinu   ' + data.weights.map((n) => (n * 100).toFixed(1) + '%').join(' / ')
      + '\nSameiginlegir þjónar í fingrafari   ' + (data.match?.count ?? 0) + ' af 10';
    get('tbody').replaceChildren(...data.results.slice().sort((a, b) => a.rttMs - b.rttMs).map((r) => {
      const row = document.createElement('tr');
      for (const v of [r.anchor.id, r.rttMs.toFixed(1) + ' ms', (r.jitterMs ?? 0).toFixed(1) + ' ms']) {
        row.insertCell().textContent = v;
      }
      return row;
    }));
  }

  go.onclick = () => root.close();
  root.addEventListener('close', onClose);
  place.onchange = render;
  copy.onclick = async () => {
    if (!report) return;
    const current = report;
    const value = exportReport(current, debugRows(current.results));
    try {
      await navigator.clipboard.writeText(value);
      if (report === current) copy.textContent = 'Afritað';
    } catch {
      if (report !== current) return;
      fallback.value = value;
      fallback.hidden = false;
      fallback.select();
      copy.textContent = 'Veldu og afritaðu';
    }
  };
  return {
    isOpen: () => root.open,
    open(next: Report) {
      if (report !== next) {
        report = next;
        selected = -1;
        place.value = '';
        fallback.hidden = true;
        fallback.value = '';
        copy.textContent = 'Afrita mælingar';
        get('#servers').removeAttribute('open');
        const wide = next.spreadKm > WIDE_SPREAD_KM;
        status.className = wide || !next.applied ? 'warn' : 'ok';
        status.textContent = (wide ? 'Óstöðug mæling · ' : '') + next.results.length + ' sameiginlegir þjónar · '
          + 'mest ' + km(next.spreadKm) + ' milli umferða' + (next.applied ? '' : ' · Of fá mælipör fyrir leiðréttingu');
        showTimes(next);
      }
      root.showModal();
      root.scrollTop = 0;
      render();
    },
  };
}
