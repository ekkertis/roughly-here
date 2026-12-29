// Shared display helpers for anchor hostnames, provider names, and server hover tooltips.
import { MAX_SURFACE_KM } from '../geo';
import { formatPlace, lang, t } from '../i18n';
import type { Anchor, PingResult } from '../types';
import { inUnits, units } from '../units';

/** A limit this large covers the whole planet and has no edge to draw. */
export const WHOLE_GLOBE_KM = MAX_SURFACE_KM - 115;

export const PROVIDER_NAMES: Record<string, string> = {
  alibaba: 'Alibaba Cloud',
  austurljos: 'Austurljós',
  avur: 'AVUR',
  aws: 'AWS',
  azure: 'Azure',
  binarylane: 'BinaryLane',
  claro: 'Claro',
  datapacket: 'Datapacket',
  digitalocean: 'DigitalOcean',
  eastlink: 'Eastlink',
  edis: 'EDIS Global',
  exoscale: 'Exoscale',
  ft: 'Faroese Telecom',
  garr: 'GARR',
  hetzner: 'Hetzner',
  hostkey: 'HOSTKEY',
  huawei: 'Huawei Cloud',
  linode: 'Akamai',
  mlab: 'M-Lab',
  oracle: 'Oracle Cloud',
  ovh: 'OVH',
  scaleway: 'Scaleway',
  serverscamp: 'ServersCamp',
  siminn: 'Síminn',
  snerpa: 'Snerpa',
  stw: 'ServeTheWorld',
  tencent: 'Tencent Cloud',
  tusass: 'Tusass',
  uztelecom: 'Uztelecom',
  vultr: 'Vultr',
  yandex: 'Yandex Cloud',
};

/** Returns the hostname of an anchor's URL, or '' if absent/invalid. */
export function anchorHost(anchor: Anchor): string {
  if (!anchor.url) return '';
  try {
    return new URL(anchor.url).hostname;
  } catch {
    return '';
  }
}

const LOCALIZED_PROVIDERS: Partial<Record<string, Record<string, string>>> = {
  'zh-Hans': {
    alibaba: '阿里云',
    tencent: '腾讯云',
    huawei: '华为云',
  },
  'zh-Hant': {
    alibaba: '阿里雲',
    tencent: '騰訊雲',
    huawei: '華為雲',
  },
};

/** Human-readable provider label, localized for self-hosted anchors and Chinese cloud names. */
export function providerLabel(provider: string | undefined, selfHostedLabel: string): string {
  if (!provider) return '';
  if (provider === 'own') return selfHostedLabel;
  return LOCALIZED_PROVIDERS[lang()]?.[provider] ?? PROVIDER_NAMES[provider] ?? provider;
}

function tipRow(label: string, value: string, mono = false): HTMLElement {
  const div = document.createElement('div');
  div.className = 'sol-tip-row';
  const k = document.createElement('span');
  k.className = 'sol-tip-key';
  k.textContent = label;
  const v = document.createElement('span');
  if (mono) v.className = 'sol-tip-mono';
  v.textContent = value;
  div.append(k, v);
  return div;
}

/** Builds identical tooltip DOM nodes for both the 3D WebGL and 2D Canvas globes. */
export function buildServerTooltipNodes(r: PingResult, detour: number | null | undefined): HTMLElement[] {
  const s = t();
  const place = formatPlace(r.anchor.city, r.anchor.country);
  const provider = providerLabel(r.anchor.provider, s.providerSelfHosted);

  const title = document.createElement('div');
  title.className = 'sol-tip-title';
  title.textContent = provider ? `${place} · ${provider}` : place;

  const nodes: HTMLElement[] = [title];
  const host = anchorHost(r.anchor);
  if (host) nodes.push(tipRow(s.tipHost, host, true));
  nodes.push(tipRow(s.tipRepliedIn, `${r.rttMs < 10 ? r.rttMs.toFixed(1) : Math.round(r.rttMs)} ms`));
  nodes.push(
    tipRow(
      s.tipMaxRange,
      r.maxKm < WHOLE_GLOBE_KM
        ? `≤ ${Math.round(inUnits(r.maxKm)).toLocaleString('en-US')} ${units()}`
        : s.tipWholeGlobeSlow,
    ),
  );
  if (detour) {
    nodes.push(tipRow(s.tipRouteStretch, detour < 1.15 ? s.tipStraightLine : s.tipDetour(detour.toFixed(1))));
  }
  return nodes;
}
