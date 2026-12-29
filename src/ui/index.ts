// HUD overlay: wordmark, live ping log, result card, VPN verdict, globe controls, and legend.
import './ui.css';
import type { Estimate, PingResult, TruthState, UIHandle, UIHandlers, VpnVerdict } from '../types';
import type { RunRecord } from '../history';
import { createTicker, formatDist, formatInt, formatKm, formatLat, formatLon } from './format';
import { inUnits, onUnits, units } from '../units';
import { unlockSound } from '../sound';
import { reachKm } from '../share';
import { compassDirection, MAX_FIBRE_KM_PER_MS, MAX_SURFACE_KM } from '../geo';
import { createAbout } from './about';
import { el, iconSvg } from './dom';
import { createHistoryPanel } from './historyPanel';
import { createShareDialog } from './shareDialog';
import { anchorHost, WHOLE_GLOBE_KM } from '../anchors/display';
import { SITE } from '../site';
import { formatCountrySuffix, formatPlace, localizeDir, onLang, t } from '../i18n';

const NARROW_QUERY = '(max-width: 720px)';

function formatRtt(ms: number): string {
  return ms < 10 ? ms.toFixed(1) : formatInt(ms);
}

export function createUI(root: HTMLElement, handlers: UIHandlers, medianMode = false, mobileMode = false): UIHandle {
  const narrow = typeof matchMedia === 'function' && matchMedia(NARROW_QUERY).matches;
  const isTouch = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;

  const hud = el('div', 'sol-hud');
  root.appendChild(hud);

  // ---------- header ----------
  const header = el('header', 'sol-header');
  const brand = el('div', 'sol-brand');
  const about = createAbout();
  brand.append(el('h1', 'sol-wordmark', 'Roughly Here'), about.button);
  const sub = el('p', 'sol-sub');
  const badge = el('span', 'sol-badge', '');
  const checksPanel = el('details', 'sol-checks sol-panel', undefined, { hidden: '' });
  header.append(brand, sub, badge, checksPanel);
  const compareBtn = el('button', 'sol-btn sol-btn-primary sol-compare', 'Bera saman A–D', {
    type: 'button', 'aria-haspopup': 'dialog', hidden: '',
  });
  if (handlers.onCompare) {
    compareBtn.addEventListener('click', handlers.onCompare);
    header.append(compareBtn);
  }

  // ---------- ping log ----------
  const log = el('section', 'sol-panel sol-log');
  if (narrow) log.classList.add('is-collapsed');

  const logHead = el('div', 'sol-log-head');
  const logToggle = el('button', 'sol-log-toggle', undefined, {
    type: 'button',
    'aria-expanded': String(!narrow),
  });
  const logTitle = el('span', 'sol-label');
  const logSummary = el('span', 'sol-log-summary', '');
  const chevron = el('span', 'sol-chevron', '', { 'aria-hidden': 'true' });
  logToggle.append(logTitle, logSummary, chevron);

  const statusEl = el('span', 'sol-status', '', { role: 'status', 'aria-live': 'polite' });
  logHead.append(logToggle, statusEl);

  const progress = el('div', 'sol-progress');
  const progressCount = el('span', 'sol-progress-count');
  const progressTrack = el('div', 'sol-progress-track');
  const progressFill = el('div', 'sol-progress-fill');
  progressTrack.append(progressFill);
  progress.append(progressCount, progressTrack);

  const tightest = el('div', 'sol-tightest');
  const closestLabelEl = el('span', 'sol-label');
  const tightestCity = el('span', 'sol-tightest-city', '—');
  const tightestKm = el('span', 'sol-tightest-km', '');
  tightest.append(closestLabelEl, tightestCity, tightestKm);

  const cols = el('div', 'sol-log-cols');
  const colServerEl = el('span');
  const colPingEl = el('span');
  const colRangeEl = el('span');
  cols.append(colServerEl, colPingEl, colRangeEl);
  const rowsById = new Map<string, HTMLElement>();
  let focusRow: HTMLElement | null = null;

  const list = el('ol', 'sol-log-list');
  const empty = el('li', 'sol-log-empty');
  list.append(empty);

  log.append(logHead, progress, tightest, cols, list);

  logToggle.addEventListener('click', () => {
    const collapsed = log.classList.toggle('is-collapsed');
    logToggle.setAttribute('aria-expanded', String(!collapsed));
    scheduleViewportOffset();
  });

  const left = el('div', 'sol-left');
  left.append(header, log);

  // ---------- result card (main landmark) ----------
  const dock = el('main', 'sol-dock');
  const card = el('section', 'sol-panel sol-result is-waiting');

  let resultCollapsed = false;
  const resultBar = el('div', 'sol-result-bar');
  const resultToggle = el('button', 'sol-result-toggle', undefined, {
    type: 'button',
    'aria-expanded': 'true',
  });
  const resultHandle = el('span', 'sol-result-handle', '', { 'aria-hidden': 'true' });
  const resultMini = el('span', 'sol-result-mini', '');
  const resultChevron = el('span', 'sol-result-chevron', '', { 'aria-hidden': 'true' });
  resultToggle.append(resultHandle, resultMini, resultChevron);
  const resultMiniShare = el('button', 'sol-btn sol-btn-primary sol-result-mini-share', undefined, {
    type: 'button',
    hidden: '',
  });
  resultBar.append(resultToggle, resultMiniShare);

  const waiting = el('div', 'sol-result-waiting');
  const waitingTitle = el('h2', 'sol-result-waiting-title');
  const waitingSub = el('p', 'sol-result-waiting-sub');
  const startRow = el('div', 'sol-start-row');
  const startBtn = el('button', 'sol-btn sol-btn-primary sol-start', undefined, { type: 'button' });
  const startMeta = el('span', 'sol-start-meta');
  startBtn.addEventListener('click', () => {
    resultCollapsed = false;
    syncResultCollapsed();
    unlockSound();
    about.dismissFoot();
    handlers.onRun();
  });
  startRow.append(startBtn, startMeta);
  waiting.append(waitingTitle, waitingSub, startRow);

  const hero = el('div', 'sol-result-hero');
  const heroNum = el('div', 'sol-result-num');
  const radiusEl = el('span', 'sol-result-radius', '—');
  const heroUnit = el('span', 'sol-result-unit', units());
  heroNum.append(radiusEl, heroUnit);
  const heroText = el('div', 'sol-result-text');
  const heroLead = el('span', 'sol-result-lead');
  const heroPlace = el('span', 'sol-result-place');
  const heroBeforeEl = document.createTextNode('');
  const cityEl = el('b', 'sol-result-city');
  const countryEl = el('span', 'sol-result-country');
  const heroAfterEl = document.createTextNode('');
  heroPlace.append(heroBeforeEl, cityEl, countryEl, heroAfterEl);
  heroText.append(heroPlace);
  const breakdownEl = el('p', 'sol-result-breakdown', '');
  hero.append(heroLead, heroNum, heroText, breakdownEl);

  const stats = el('dl', 'sol-stats');
  const latEl = el('span', undefined, '—');
  const lonEl = el('span', undefined, '');
  const delayEl = el('span', undefined, '—');
  const mkStat = (value: (Node | string)[]) => {
    const wrap = el('div', 'sol-stat');
    const dt = el('dt', 'sol-label');
    const dd = el('dd');
    dd.append(...value);
    wrap.append(dt, dd);
    return { wrap, dt };
  };
  const truthBtn = el('button', 'sol-link sol-gps-btn', undefined, { type: 'button' });
  truthBtn.addEventListener('click', () => handlers.onCheckLocation());
  const truthValue = el('span', 'sol-truth-value', undefined, { 'aria-live': 'polite' });
  // Value comes before button so "Location not shared. Try again" reads naturally.
  const pinStat = mkStat([latEl, ' ', lonEl]);
  const delayStat = mkStat([delayEl]);
  const truthStat = mkStat([truthValue, truthBtn]);
  truthStat.wrap.classList.add('sol-stat-truth');
  stats.append(pinStat.wrap, delayStat.wrap);
  if (!handlers.onCompare) stats.append(truthStat.wrap);

  // ---------- high local delay / network-exit callout ----------
  const exitNote = el('p', 'sol-exit-note', '', { role: 'note', hidden: '' });

  // ---------- VPN verdict ----------
  const vpn = el('div', 'sol-vpn', undefined, { role: 'status', 'aria-live': 'polite', hidden: '' });
  const vpnTag = el('span', 'sol-vpn-tag');
  const vpnText = el('p', 'sol-vpn-text');
  vpn.append(vpnTag, vpnText);

  // ---------- local multi-run history & GPS accuracy histogram ----------
  const historyPanel = createHistoryPanel(() => handlers.onClearHistory());

  // ---------- footer: legend + buttons ----------
  const footer = el('div', 'sol-result-foot');
  const legend = el('div', 'sol-legend');
  const ramp = el('div', 'sol-legend-ramp');
  const legendLowEl = el('span', 'sol-legend-end');
  const legendHighEl = el('span', 'sol-legend-end');
  const legendWhatEl = el('span', 'sol-legend-what');
  const legendRingWrap = el('span', 'sol-legend-ring-wrap');
  const legendRingEl = el('span', 'sol-legend-ring-label');
  legendRingWrap.append(el('span', 'sol-legend-ring', '', { 'aria-hidden': 'true' }), legendRingEl);
  ramp.append(
    legendLowEl,
    el('span', 'sol-legend-bar', '', { 'aria-hidden': 'true' }),
    legendHighEl,
    legendWhatEl,
  );
  const accumLabel = el('label', 'sol-accum');
  const accumCheck = document.createElement('input');
  accumCheck.type = 'checkbox';
  accumCheck.className = 'sol-accum-check';
  accumCheck.checked = false;
  const accumText = el('span', 'sol-accum-text');
  accumLabel.append(accumCheck, accumText);
  accumCheck.addEventListener('change', () => {
    handlers.onToggleAccumulate(accumCheck.checked);
  });
  legend.append(ramp, legendRingWrap);
  if (!medianMode) legend.append(accumLabel);

  const buttons = el('div', 'sol-buttons');
  const shareBtn = el('button', 'sol-btn sol-btn-primary', undefined, { type: 'button', disabled: '' });
  shareBtn.setAttribute('aria-haspopup', 'dialog');

  // The share box: preview canvas, caption, optional privacy toggle, and share actions.
  const shareDialog = createShareDialog({
    isTouch,
    hasTruth: () => typeof lastTruth === 'object' && lastTruth !== null,
    sharePreview: handlers.sharePreview,
    shareCaption: handlers.shareCaption,
    onShare: handlers.onShare,
  });
  shareBtn.addEventListener('click', () => shareDialog.open());

  resultMiniShare.addEventListener('click', () => {
    shareBtn.click();
  });
  resultToggle.addEventListener('click', () => {
    resultCollapsed = !resultCollapsed;
    syncResultCollapsed();
  });

  const runBtn = el('button', 'sol-btn', undefined, { type: 'button' });
  const resetBtn = el('button', 'sol-btn sol-btn-minimal', undefined, { type: 'button' });
  runBtn.addEventListener('click', () => {
    resultCollapsed = false;
    syncResultCollapsed();
    unlockSound();
    about.dismissFoot();
    handlers.onRun();
  });
  resetBtn.addEventListener('click', () => handlers.onReset());
  buttons.append(shareBtn, runBtn, resetBtn);
  footer.append(legend, buttons);

  const resultByline = el('div', 'sol-result-byline');

  card.append(resultBar, waiting, hero, stats, exitNote, vpn, historyPanel.el, footer, resultByline);
  dock.append(card);

  // ---------- globe controls ----------
  const globeControls = el('div', 'sol-globe-controls', undefined, { role: 'group' });
  const zoomInBtn = el('button', 'sol-globe-btn', undefined, { type: 'button' });
  zoomInBtn.append(iconSvg('M12 5v14M5 12h14', 'sol-ctrl-icon'));
  zoomInBtn.addEventListener('click', () => {
    about.dismissFoot();
    handlers.onZoom('in');
  });

  const zoomOutBtn = el('button', 'sol-globe-btn', undefined, { type: 'button' });
  zoomOutBtn.append(iconSvg('M5 12h14', 'sol-ctrl-icon'));
  zoomOutBtn.addEventListener('click', () => {
    about.dismissFoot();
    handlers.onZoom('out');
  });

  const recenterBtn = el('button', 'sol-globe-btn', undefined, {
    type: 'button',
    hidden: '',
  });
  recenterBtn.append(iconSvg('M12 2v4M12 18v4M2 12h4M18 12h4M12 8a4 4 0 1 0 0 8 4 4 0 0 0 0-8z', 'sol-ctrl-icon'));
  recenterBtn.addEventListener('click', () => handlers.onRecenter());

  const hideHudBtn = el('button', 'sol-globe-btn', undefined, {
    type: 'button',
  });
  hideHudBtn.append(iconSvg('M2 12s4-7 10-7 10 7 10 7-4 7-10 7-10-7-10-7zm10-3a3 3 0 1 0 0 6 3 3 0 0 0 0-6z', 'sol-ctrl-icon'));

  globeControls.append(zoomInBtn, zoomOutBtn, recenterBtn, hideHudBtn);

  // ---------- screen-reader final announcement ----------
  const srAnnounce = el('div', 'sol-sr-only', '', { role: 'status', 'aria-live': 'polite' });

  // Logical keyboard tab order: header/log -> main result card -> globe controls -> footer credits
  hud.append(left, dock, globeControls, about.foot, srAnnounce);

  // ---------- H toggles the whole HUD (plus persistent restore button) ----------
  const hint = el('div', 'sol-hint');
  const restoreBtn = el('button', 'sol-btn sol-restore-hud', undefined, { type: 'button', hidden: '' });
  root.append(hint, restoreBtn);

  let offsetRaf = 0;
  function updateViewportOffset() {
    offsetRaf = 0;
    if (!handlers.onViewportOffset) return;
    if (window.innerWidth > 720 || window.innerHeight <= window.innerWidth || hud.classList.contains('is-hidden')) {
      handlers.onViewportOffset(0);
      return;
    }
    const dockH = card.getBoundingClientRect().height;
    const headerH = header.getBoundingClientRect().height;
    const logH =
      !hud.classList.contains('is-idle') && log.classList.contains('is-collapsed')
        ? log.getBoundingClientRect().height + 10
        : 0;
    const topH = headerH + logH;
    const frac = Math.max(0, Math.min(0.18, ((dockH - topH) / 2) / Math.max(1, window.innerHeight)));
    handlers.onViewportOffset(frac);
  }
  function scheduleViewportOffset() {
    if (!handlers.onViewportOffset || offsetRaf) return;
    offsetRaf = requestAnimationFrame(updateViewportOffset);
  }

  if (handlers.onViewportOffset) {
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(scheduleViewportOffset);
      ro.observe(card);
      ro.observe(header);
      ro.observe(log);
    }
    window.addEventListener('resize', scheduleViewportOffset);
  }

  let hintTimer = 0;
  function toggleHud(force?: boolean) {
    const hidden = hud.classList.toggle('is-hidden', force);
    restoreBtn.hidden = !hidden;
    clearTimeout(hintTimer);
    const coarse = typeof matchMedia === 'function' && matchMedia('(pointer: coarse)').matches;
    hint.classList.toggle('is-shown', hidden && !coarse);
    if (hidden && !coarse) {
      hintTimer = window.setTimeout(() => hint.classList.remove('is-shown'), 1600);
    }
    scheduleViewportOffset();
  }

  hideHudBtn.addEventListener('click', () => {
    toggleHud(true);
    restoreBtn.focus();
  });
  restoreBtn.addEventListener('click', () => {
    toggleHud(false);
    hideHudBtn.focus();
  });

  window.addEventListener('keydown', (e) => {
    if (e.key !== 'h' && e.key !== 'H') return;
    if (e.ctrlKey || e.metaKey || e.altKey || e.repeat) return;
    if (document.querySelector('dialog[open]')) return;
    const t = e.target as HTMLElement | null;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    const wasFocusedInHud = hud.contains(document.activeElement);
    const wasOnRestore = document.activeElement === restoreBtn;
    toggleHud();
    if (hud.classList.contains('is-hidden') && wasFocusedInHud) restoreBtn.focus();
    else if (!hud.classList.contains('is-hidden') && wasOnRestore) hideHudBtn.focus();
  });

  // ---------- state ----------
  const radiusTicker = createTicker(radiusEl, formatKm);
  const latTicker = createTicker(latEl, formatLat);
  const lonTicker = createTicker(lonEl, formatLon);

  let count = 0;
  let total = 0;
  let tightestKmSoFar = Infinity;
  let tightestRow: HTMLElement | null = null;
  let hasEstimate = false;
  let isFinal = false;
  let idle = false;
  let stageLabel = '';
  let failedTitle: string | null = null;
  let failedDetail = '';
  let cooldownSec = 0;
  // kept so everything can be shown again when the visitor switches units
  const shown = new Map<string, PingResult>();
  let tightestResult: PingResult | null = null;
  let lastEstimate: Estimate | null = null;
  let lastVpn: VpnVerdict | null = null;
  let lastTruth: TruthState = null;
  let historyRuns: RunRecord[] = [];
  let accumOn = false;
  let accumCount = 0;
  let listHovered = false;
  list.addEventListener('pointerenter', () => (listHovered = true));
  list.addEventListener('pointerleave', () => (listHovered = false));

  function syncCooldown() {
    const s = t();
    const waitingRun = cooldownSec > 0;
    const suffix = waitingRun ? s.cooldownSuffix(cooldownSec) : '';
    startBtn.disabled = waitingRun;
    runBtn.disabled = waitingRun;
    startBtn.textContent = (mobileMode ? 'Hefja 4G-prófun' : medianMode ? 'Mæla þrisvar' : failedTitle ? s.tryAgainBtn : s.startBtn) + suffix;
    runBtn.textContent = (medianMode ? 'Mæla aftur ×3' : s.runAgainBtn) + suffix;
  }

  function syncLogSummary() {
    if (shown.size === 0) {
      logSummary.textContent = total > 0 ? `0/${total}` : '';
      return;
    }
    const base = total > 0 ? `${count}/${total}` : `${count}`;
    if (tightestResult) {
      const range =
        tightestResult.maxKm >= WHOLE_GLOBE_KM ? t().wholeGlobeShort : `≤ ${formatDist(tightestResult.maxKm)} ${units()}`;
      logSummary.textContent = `${base} · ${tightestResult.anchor.city} ${range}`;
    } else {
      logSummary.textContent = base;
    }
  }

  function syncResultCollapsed() {
    if (!hasEstimate || idle || Boolean(failedTitle)) {
      resultCollapsed = false;
    }
    card.classList.toggle('is-collapsed', resultCollapsed);
    resultToggle.setAttribute('aria-expanded', String(!resultCollapsed));
    resultMini.textContent = lastEstimate
      ? `${formatKm(reachKm(lastEstimate))} ${units()} · ${lastEstimate.nearestCity.name}`
      : '';
    if (resultCollapsed && resultMini.textContent) {
      resultToggle.removeAttribute('aria-label');
    } else {
      resultToggle.setAttribute('aria-label', t().resultAria);
    }
    resultMiniShare.hidden = !resultCollapsed || shareBtn.disabled;
    scheduleViewportOffset();
  }

  function syncResultState() {
    const s = t();
    const showError = Boolean(failedTitle);
    const showIdle = idle && !hasEstimate && !showError;
    const activeRun = !idle && !isFinal && !showError;
    hud.classList.toggle('is-idle', showIdle);
    card.classList.toggle('is-waiting', !hasEstimate || showError);
    card.classList.toggle('is-idle', showIdle);
    card.classList.toggle('is-error', showError);
    card.classList.toggle('is-final', hasEstimate && isFinal && !showError);
    card.classList.toggle('is-interim', hasEstimate && !isFinal && !showError);

    if (showError) {
      waitingTitle.textContent = failedTitle!;
      waitingSub.textContent = failedDetail || s.failedFallbackDetail;
      startMeta.hidden = true;
    } else if (showIdle && handlers.onCompare) {
      waitingTitle.textContent = 'V2 · Fjórar aðferðir á sama korti';
      waitingSub.textContent = 'Fylgstu með þremur umferðum á hnettinum. Að lokum geturðu borið saman öll fjögur mötin og séð frávik frá bæ að eigin vali.';
      startMeta.hidden = false;
    } else if (showIdle && mobileMode) {
      waitingTitle.textContent = '4G-prófun í þremur umferðum';
      waitingSub.textContent = 'Við mælum til Reykjavíkur fyrir og eftir hverja mælingu til Dublin, Manchester og Amsterdam. Þú sérð báðar niðurstöður á sömu gögnum.';
      startMeta.hidden = false;
    } else if (showIdle) {
      waitingTitle.textContent = medianMode ? 'Þrjár mælingar á sömu tengingu' : s.idleTitle;
      waitingSub.textContent = medianMode
        ? 'Reiknum staðsetningu út frá miðgildi svartíma hjá þeim þjónum sem svara í öll þrjú skiptin.'
        : s.idleSub;
      startMeta.hidden = false;
    } else {
      waitingTitle.textContent = stageLabel || s.measuringTitle;
      waitingSub.textContent = s.measuringSub;
      startMeta.hidden = true;
    }

    runBtn.hidden = activeRun;
    resetBtn.textContent = activeRun ? s.cancelBtn : s.resetBtn;
    renderExitNote(lastEstimate);
    renderHistory();
    syncCooldown();
    syncResultCollapsed();
  }

  function renderExitNote(e: Estimate | null) {
    const show = isFinal && !failedTitle && e?.overheadMs !== undefined && e.overheadMs >= 30;
    exitNote.hidden = !show;
    if (!show || e?.overheadMs === undefined) return;
    const reachFromExitKm = Math.min(MAX_SURFACE_KM, Math.max(0, ((e.overheadMs - 12) / 2) * MAX_FIBRE_KM_PER_MS));
    exitNote.textContent = t().exitDelayNote(Math.round(e.overheadMs), formatKm(reachFromExitKm), units());
  }

  function renderHistory() {
    historyPanel.render(isFinal && !failedTitle, historyRuns);
  }

  function syncProgress() {
    const s = t();
    if (total <= 0 && count === 0) {
      progressCount.textContent = s.waitingReplies;
      progressFill.style.transform = 'scaleX(0)';
      log.classList.remove('is-complete');
    } else {
      const denom = Math.max(total, count);
      progressCount.replaceChildren(s.repliedOf(count, denom));
      progressFill.style.transform = `scaleX(${denom > 0 ? Math.min(1, count / denom) : 0})`;
      log.classList.toggle('is-complete', isFinal || (total > 0 && count >= total));
    }
    syncLogSummary();
  }

  function renderRowContent(row: HTMLElement, result: PingResult) {
    const rttEl = row.querySelector('.sol-ping-rtt');
    rttEl?.replaceChildren(formatRtt(result.rttMs), el('small', undefined, ' ms'));
    const kmEl = row.querySelector('.sol-ping-km');
    if (result.maxKm >= WHOLE_GLOBE_KM) {
      kmEl?.replaceChildren(el('span', 'sol-ping-whole', t().wholeGlobe));
    } else {
      kmEl?.replaceChildren('≤ ', formatDist(result.maxKm), el('small', undefined, ` ${units()}`));
    }
    const tight = Math.max(0.03, Math.min(1, 1 - result.maxKm / MAX_SURFACE_KM));
    const fill = row.querySelector<HTMLElement>('.sol-ping-fill');
    if (fill) fill.style.clipPath = `inset(0 ${((1 - tight) * 100).toFixed(2)}% 0 0)`;
  }

  function sortByFastest() {
    if (shown.size === 0) return;
    const ids = [...shown.values()].sort((a, b) => a.rttMs - b.rttMs).map((r) => r.anchor.id);
    const frag = document.createDocumentFragment();
    for (const id of ids) {
      const row = rowsById.get(id);
      if (row) frag.append(row);
    }
    list.append(frag);
  }

  function renderHeroPlace(e: Estimate | null) {
    if (!e) {
      heroBeforeEl.textContent = '';
      cityEl.textContent = '';
      countryEl.textContent = '';
      heroAfterEl.textContent = '';
      return;
    }
    const suffix = formatCountrySuffix(e.nearestCity.name, e.nearestCity.country);
    const parts = t().heroPlaceParts(Boolean(suffix));
    heroBeforeEl.textContent = parts.before;
    cityEl.textContent = e.nearestCity.name;
    countryEl.textContent = suffix;
    heroAfterEl.textContent = parts.after;
  }

  function renderBreakdown(e: Estimate | null) {
    if (!e) {
      breakdownEl.replaceChildren();
      return;
    }
    const s = t();
    const pinItem = el('span', 'sol-breakdown-item');
    if (e.nearestCityKm > 15) {
      const dir = localizeDir(compassDirection(e.nearestCity, e.center));
      const parts = s.pinFarParts(formatDist(e.nearestCityKm), units(), dir, e.nearestCity.name);
      pinItem.append(parts.before, el('b', 'sol-breakdown-val', parts.val), parts.after);
    } else {
      const parts = s.pinNearParts(e.nearestCity.name);
      pinItem.append(parts.before, el('b', 'sol-breakdown-val', parts.val), parts.after);
    }
    const radItem = el('span', 'sol-breakdown-item');
    radItem.append(el('b', 'sol-breakdown-val', `±${formatKm(e.radiusKm)} ${units()}`), s.likelyRadiusLabel);
    breakdownEl.replaceChildren(pinItem, el('span', 'sol-breakdown-sep', '·', { 'aria-hidden': 'true' }), radItem);
  }

  /** Keeps the "Closest" line on the server with the smallest distance limit. */
  function noteTightest(result: PingResult, row: HTMLElement) {
    if (!(result.maxKm < tightestKmSoFar)) return;
    tightestKmSoFar = result.maxKm;
    tightestRow?.classList.remove('is-tightest');
    tightestRow = row;
    row.classList.add('is-tightest');
    tightestCity.textContent = result.anchor.city;
    tightestResult = result;
    tightestKm.textContent =
      result.maxKm >= WHOLE_GLOBE_KM ? t().wholeGlobe : `≤ ${formatDist(result.maxKm)} ${units()}`;
    syncLogSummary();
  }

  function createPingRow(result: PingResult, isNew: boolean): HTMLLIElement {
    const row = el('li', isNew ? 'sol-ping is-new' : 'sol-ping');
    const place = formatPlace(result.anchor.city, result.anchor.country);
    const host = anchorHost(result.anchor);
    const btn = el('button', 'sol-ping-btn', undefined, {
      type: 'button',
      title: host ? `${t().flyToTitle(place)} · ${host}` : t().flyToTitle(place),
    });
    const nameWrap = el('span', 'sol-ping-name');
    const name = el('span', 'sol-ping-city', result.anchor.city);
    nameWrap.append(name);
    if (host) nameWrap.append(el('span', 'sol-ping-host', host));
    const rtt = el('span', 'sol-ping-rtt');
    const lim = el('span', 'sol-ping-km');
    const bar = el('span', 'sol-ping-bar', '', { 'aria-hidden': 'true' });
    const fill = el('span', 'sol-ping-fill');
    bar.append(fill);
    btn.append(nameWrap, rtt, lim, bar);
    row.append(btn);

    shown.set(result.anchor.id, result);
    rowsById.set(result.anchor.id, row);
    renderRowContent(row, result);

    if (isNew) {
      // Start bar collapsed so the next frame smoothly reveals it.
      const targetClip = fill.style.clipPath;
      fill.style.clipPath = 'inset(0 100% 0 0)';
      requestAnimationFrame(() => {
        fill.style.clipPath = targetClip;
      });
    }

    btn.addEventListener('pointerenter', () => handlers.onHoverServer(result.anchor.id));
    btn.addEventListener('pointerleave', () => handlers.onHoverServer(null));
    btn.addEventListener('focus', () => handlers.onHoverServer(result.anchor.id));
    btn.addEventListener('blur', () => handlers.onHoverServer(null));
    btn.addEventListener('click', () => {
      handlers.onSelectServer(result.anchor.id);
      if (typeof matchMedia === 'function' && matchMedia(NARROW_QUERY).matches && !log.classList.contains('is-collapsed')) {
        log.classList.add('is-collapsed');
        logToggle.setAttribute('aria-expanded', 'false');
        scheduleViewportOffset();
      }
    });
    return row;
  }

  const api: UIHandle = {
    setStatus(text) {
      statusEl.textContent = text;
    },

    setTotal(nextTotal) {
      total = Math.max(0, Math.round(nextTotal));
      syncProgress();
    },

    setStage(label) {
      stageLabel = label;
      syncResultState();
    },

    setFinal(on) {
      isFinal = on;
      if (on) {
        sortByFastest();
        if (!listHovered) list.scrollTop = 0;
        if (lastEstimate) {
          const place = formatPlace(lastEstimate.nearestCity.name, lastEstimate.nearestCity.country);
          srAnnounce.textContent = t().srComplete(formatKm(reachKm(lastEstimate)), units(), place);
        }
      }
      syncProgress();
      syncResultState();
    },

    setFailed(title, detail) {
      failedTitle = title;
      failedDetail = detail ?? '';
      if (title) srAnnounce.textContent = title;
      syncResultState();
    },

    setCooldown(seconds) {
      cooldownSec = Math.max(0, Math.ceil(seconds));
      syncCooldown();
    },

    setRecenterVisible(visible) {
      recenterBtn.hidden = !visible;
    },

    addPing(result: PingResult, index: number, totalAnchors: number) {
      count = Math.max(count, index + 1);
      total = totalAnchors;
      empty.remove();

      const row = createPingRow(result, true);
      list.prepend(row);
      window.setTimeout(() => row.classList.remove('is-new'), 900);
      if (!listHovered) list.scrollTop = 0;

      noteTightest(result, row);
      syncProgress();
      syncResultState();
    },

    seedPings(results: PingResult[]) {
      if (results.length === 0) return;
      empty.remove();
      const sorted = [...results].sort((a, b) => a.rttMs - b.rttMs);
      const frag = document.createDocumentFragment();
      for (const result of sorted) {
        const row = createPingRow(result, false);
        frag.append(row);
        noteTightest(result, row);
      }
      list.append(frag);
      syncLogSummary();
    },

    updatePing(result: PingResult, index?: number, totalAnchors?: number) {
      if (typeof index === 'number') count = Math.max(count, index + 1);
      if (typeof totalAnchors === 'number') total = totalAnchors;
      const row = rowsById.get(result.anchor.id);
      if (row) {
        shown.set(result.anchor.id, result);
        renderRowContent(row, result);
        noteTightest(result, row);
      }
      if (typeof index === 'number' || typeof totalAnchors === 'number') syncProgress();
      else syncLogSummary();
    },

    setProgress(nextCount: number, totalAnchors: number) {
      count = Math.max(count, nextCount);
      total = Math.max(0, Math.round(totalAnchors));
      syncProgress();
    },

    setEstimate(estimate: Estimate | null) {
      lastEstimate = estimate;
      hasEstimate = estimate !== null;
      if (!estimate) {
        radiusTicker.clear('—');
        latTicker.clear('—');
        lonTicker.clear('');
        delayEl.textContent = '—';
        renderHeroPlace(null);
        renderBreakdown(null);
        syncResultState();
        return;
      }
      delayEl.textContent = estimate.overheadMs === undefined ? '—' : `${Math.round(estimate.overheadMs)} ms`;
      radiusTicker.set(reachKm(estimate));
      latTicker.set(estimate.center.lat);
      lonTicker.set(estimate.center.lon);
      renderHeroPlace(estimate);
      renderBreakdown(estimate);
      syncResultState();
    },

    setVpn(verdict: VpnVerdict | null) {
      lastVpn = verdict;
      if (!verdict) {
        vpn.hidden = true;
        vpn.classList.remove('is-ruled-out', 'is-plausible');
        return;
      }
      const s = t();
      vpn.hidden = false;
      vpn.classList.toggle('is-ruled-out', verdict.ruledOut);
      vpn.classList.toggle('is-plausible', !verdict.ruledOut);
      vpnText.replaceChildren();
      const claim = el('b', undefined, verdict.claim.name);
      if (verdict.ruledOut) {
        const parts = s.vpnRuledOutParts(formatKm(verdict.excessKm), units());
        vpnTag.textContent = s.vpnRuledOutTag;
        vpnText.append(parts.before, claim, parts.mid, el('b', 'sol-vpn-excess', parts.val), parts.after);
      } else {
        const parts = s.vpnPlausibleParts();
        vpnTag.textContent = s.vpnPlausibleTag;
        vpnText.append(parts.before, claim, parts.after);
      }
    },

    highlightServer(id) {
      focusRow?.classList.remove('is-focus');
      focusRow = id ? (rowsById.get(id) ?? null) : null;
      focusRow?.classList.add('is-focus');
      focusRow?.scrollIntoView({ block: 'nearest' });
    },

    setTruth(state) {
      renderTruth(state);
      shareDialog.refreshPreview();
    },

    setShareable(on: boolean) {
      compareBtn.hidden = !on;
      shareBtn.disabled = !on;
      if (!on) shareDialog.close();
      syncResultCollapsed();
    },

    setIdle(on: boolean) {
      idle = on;
      syncResultState();
    },

    setNote(text: string, warning = false) {
      badge.textContent = text;
      badge.classList.toggle('is-unstable', warning);
    },

    setCheckResults(checks, results, deltas) {
      const replies = new Map(results.map((r) => [r.anchor.id, r.rttMs]));
      const rows = el('div', 'sol-check-rows');
      const counts: string[] = [];
      if (deltas) {
        rows.append(el('div', 'sol-pair-title', 'Mismunur frá Reykjavík · Fjöldi para'));
        for (const d of deltas) {
          const diff = d.deltaMs === null ? '—' : (d.deltaMs > 0 ? '+' : '') + d.deltaMs.toFixed(1) + ' ms';
          const row = el('div', 'sol-check-row');
          row.append(el('span', '', d.city), el('span', 'sol-check-port', String(d.count)),
            el('span', d.deltaMs === null ? 'sol-check-missing' : '', diff));
          rows.append(row);
        }
        rows.append(el('div', 'sol-pair-title', 'Miðgildi svartíma · Port'));
      }
      for (const port of ['443', '8080']) {
        const group = checks.filter((a) => (new URL(a.url!).port || '443') === port);
        counts.push(`${port} (${group.filter((a) => replies.has(a.id)).length}/${group.length})`);
        for (const a of group) {
          const ms = replies.get(a.id);
          const row = el('div', 'sol-check-row');
          const city = a.provider === 'siminn' ? 'Reykjavík · Síminn' : a.city;
          row.append(el('span', '', city), el('span', 'sol-check-port', port),
            el('span', ms === undefined ? 'sol-check-missing' : '', ms === undefined ? '—' : ms.toFixed(1) + ' ms'));
          rows.appendChild(row);
        }
      }
      const title = deltas ? '4G · Skoða tímamun og mælistaði' : ['Mælistaðir', ...counts].join(' · ');
      checksPanel.replaceChildren(el('summary', '', title), rows);
      checksPanel.hidden = false;
    },

    dismissFooter() {
      about.dismissFoot();
    },

    setHistory(runs) {
      historyRuns = runs;
      renderHistory();
    },

    setAccumulate(on, runCount) {
      accumOn = on;
      accumCount = runCount;
      accumCheck.checked = on;
      accumText.textContent = on && runCount >= 2 ? t().accumulateRunsCount(runCount) : t().accumulateRuns;
    },

    reset() {
      checksPanel.open = false;
      checksPanel.hidden = true;
      count = 0;
      total = 0;
      isFinal = false;
      stageLabel = '';
      failedTitle = null;
      failedDetail = '';
      tightestKmSoFar = Infinity;
      tightestRow = null;
      tightestResult = null;
      shown.clear();
      list.replaceChildren(empty);
      rowsById.clear();
      focusRow = null;
      tightestCity.textContent = '—';
      tightestKm.textContent = '';
      shareDialog.clearPreview();
      resultCollapsed = false;
      srAnnounce.textContent = '';
      recenterBtn.hidden = true;
      syncProgress();
      api.setEstimate(null);
      api.setVpn(null);
      api.setShareable(false);
    },
  };

  function renderTruth(state: TruthState) {
    lastTruth = state;
    const s = t();
    const failed = state === 'denied' || state === 'timeout' || state === 'unavailable';
    const hideBtn = state !== null && !failed;
    if (hideBtn && document.activeElement === truthBtn) {
      if (!shareBtn.disabled) shareBtn.focus();
      else runBtn.focus();
    }
    truthBtn.hidden = hideBtn;
    truthBtn.textContent = failed ? s.tryAgainBtn : s.compareGps;
    const isKnown = typeof state === 'object' && state !== null;
    truthValue.classList.toggle('is-known', isKnown);
    if (state === null) truthValue.textContent = '';
    else if (state === 'asking') truthValue.textContent = s.gpsAsking;
    else if (state === 'denied') truthValue.textContent = s.gpsDenied;
    else if (state === 'timeout') truthValue.textContent = s.gpsTimeout;
    else if (state === 'unavailable') truthValue.textContent = s.gpsUnavailable;
    else {
      const off = inUnits(state.km);
      const shownOff = off < 10 ? off.toFixed(1) : formatInt(off);
      // a desktop often only knows its position roughly; say so when that matters
      const loose = state.accuracyKm >= 5 ? s.gpsDeviceAcc(formatDist(state.accuracyKm), units()) : '';
      const inside = lastEstimate && state.km <= lastEstimate.radiusKm ? s.gpsInsideLikely : '';
      const dot = el('span', 'sol-truth-dot', '', { 'aria-hidden': 'true' });
      truthValue.replaceChildren(dot, s.gpsPinOff(shownOff, units(), inside, loose));
    }
  }

  function renderStaticCopy() {
    const s = t();
    sub.textContent = s.subtitle;
    log.setAttribute('aria-label', s.serversAria);
    logToggle.setAttribute('aria-label', s.serversToggleAria);
    logTitle.textContent = s.serversLabel;
    closestLabelEl.textContent = s.closestLabel;
    colServerEl.textContent = s.colServer;
    colPingEl.textContent = s.colPing;
    colRangeEl.textContent = s.colMaxRange;
    list.setAttribute('aria-label', s.serversListAria);
    empty.textContent = s.noRepliesYet;
    card.setAttribute('aria-label', s.resultAria);
    resultMiniShare.textContent = s.shareBtn;
    startMeta.textContent = mobileMode ? 'Hafðu síðuna opna og vertu á sömu tengingu.'
      : medianMode ? 'Hafðu síðuna opna · Engin GPS-heimild nauðsynleg' : s.startMeta;
    heroLead.textContent = s.heroLead;
    heroLead.title = s.heroLeadTitle;
    pinStat.dt.textContent = s.statPin;
    delayStat.dt.textContent = s.statDelay;
    delayStat.wrap.title = s.statDelayTitle;
    truthStat.dt.textContent = s.statAccuracy;
    truthBtn.title = s.compareGpsTitle;
    historyPanel.renderStaticCopy();
    renderExitNote(lastEstimate);
    renderHistory();
    legend.setAttribute('aria-label', s.legendLikelihood);
    legendLowEl.textContent = s.legendLow;
    legendHighEl.textContent = s.legendHigh;
    legendWhatEl.textContent = s.legendLikelihood;
    legendRingEl.textContent = s.legendHardLimit;
    accumLabel.title = s.accumulateTitle;
    accumText.textContent = accumOn && accumCount >= 2 ? s.accumulateRunsCount(accumCount) : s.accumulateRuns;
    shareBtn.textContent = s.shareBtn;
    globeControls.setAttribute('aria-label', s.globeControlsAria);
    zoomInBtn.setAttribute('aria-label', s.zoomIn);
    zoomInBtn.title = s.zoomIn;
    zoomOutBtn.setAttribute('aria-label', s.zoomOut);
    zoomOutBtn.title = s.zoomOut;
    recenterBtn.setAttribute('aria-label', s.recenter);
    recenterBtn.title = s.recenter;
    hideHudBtn.setAttribute('aria-label', s.hideInterface);
    hideHudBtn.title = s.hideInterface;
    hint.textContent = s.hideHudHint;
    restoreBtn.textContent = isTouch ? s.showHudBtn.replace(/\s*[(（]H[)）]$/, '') : s.showHudBtn;

    resultByline.replaceChildren(s.builtByPrefix + SITE.author);
    if (SITE.x && SITE.xUrl) {
      resultByline.append(' · ', el('a', undefined, `@${SITE.x}`, { href: SITE.xUrl, target: '_blank', rel: 'noopener noreferrer' }));
    }
    resultByline.append(' · ', el('a', undefined, 'GitHub', { href: SITE.repoUrl || SITE.githubUrl, target: '_blank', rel: 'noopener noreferrer' }));

    for (const result of shown.values()) {
      const row = rowsById.get(result.anchor.id);
      if (row) {
        renderRowContent(row, result);
        const place = formatPlace(result.anchor.city, result.anchor.country);
        const host = anchorHost(result.anchor);
        row.querySelector('.sol-ping-btn')?.setAttribute('title', host ? `${s.flyToTitle(place)} · ${host}` : s.flyToTitle(place));
      }
    }
    if (tightestResult) {
      tightestKm.textContent =
        tightestResult.maxKm >= WHOLE_GLOBE_KM ? s.wholeGlobe : `≤ ${formatDist(tightestResult.maxKm)} ${units()}`;
    }
    renderHeroPlace(lastEstimate);
    renderBreakdown(lastEstimate);
    api.setVpn(lastVpn);
    renderTruth(lastTruth);
    syncProgress();
    syncResultState();
    shareDialog.renderStaticCopy();
  }

  onUnits(() => {
    heroUnit.textContent = units();
    for (const result of shown.values()) {
      const row = rowsById.get(result.anchor.id);
      if (row) renderRowContent(row, result);
    }
    if (tightestResult) {
      tightestKm.textContent =
        tightestResult.maxKm >= WHOLE_GLOBE_KM ? t().wholeGlobe : `≤ ${formatDist(tightestResult.maxKm)} ${units()}`;
    }
    syncLogSummary();
    if (lastEstimate) {
      radiusTicker.clear('—');
      radiusTicker.set(reachKm(lastEstimate));
      renderBreakdown(lastEstimate);
    }
    api.setVpn(lastVpn);
    renderTruth(lastTruth);
    renderExitNote(lastEstimate);
    renderHistory();
    syncResultCollapsed();
    shareDialog.refreshPreview();
  });

  onLang(renderStaticCopy);
  renderStaticCopy();
  return api;
}
