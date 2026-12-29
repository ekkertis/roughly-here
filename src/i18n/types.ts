export type Locale = 'en' | 'de' | 'ja' | 'zh-Hans' | 'zh-Hant' | 'ko';
export type CompassDir = 'N' | 'NE' | 'E' | 'SE' | 'S' | 'SW' | 'W' | 'NW';

export interface ShareItemCopy {
  title: string;
  sub: string;
}

export interface Strings {
  // Chrome & top bar
  pageTitle: string;
  subtitle: string;
  about: string;
  soundMute: string;
  soundUnmute: string;
  soundTitleOn: string;
  soundTitleOff: string;
  langAria: string;
  kmTitle: string;
  miTitle: string;
  unitsAria: string;
  globeControlsAria: string;
  canvasAria3d: string;
  canvasAria2d: string;
  note2d: string;
  note2dFallback: string;
  noteSim: string;
  noteSim2d: string;
  noteCoarseTimer: (ms: number) => string;

  // Ping log
  serversLabel: string;
  serversAria: string;
  serversToggleAria: string;
  serversListAria: string;
  statusReady: string;
  statusMeasuring: string;
  statusRefining: string;
  statusDone: string;
  statusNoReplies: string;
  waitingReplies: string;
  repliedOf: (count: number, denom: number) => string;
  closestLabel: string;
  colServer: string;
  colPing: string;
  colMaxRange: string;
  noRepliesYet: string;
  wholeGlobe: string;
  wholeGlobeShort: string;
  flyToTitle: (place: string) => string;
  stageScanning: string;
  stageNarrowing: string;
  stageRefining: string;
  stageMeasuring: string;

  // Result card
  resultAria: string;
  idleTitle: string;
  idleSub: string;
  startBtn: string;
  tryAgainBtn: string;
  cooldownSuffix: (sec: number) => string;
  startMeta: string;
  measuringTitle: string;
  measuringSub: string;
  failedTitle: string;
  failedDetail: string;
  failedFallbackDetail: string;
  heroLead: string;
  heroLeadTitle: string;
  heroPlaceParts: (hasCountry: boolean) => { before: string; after: string };
  pinFarParts: (dist: string, unit: string, dir: string, city: string) => { before: string; val: string; after: string };
  pinNearParts: (city: string) => { before: string; val: string; after: string };
  likelyRadiusLabel: string;
  statPin: string;
  statDelay: string;
  statDelayTitle: string;
  statAccuracy: string;
  exitDelayNote: (ms: number, reach: string, unit: string) => string;
  compareGps: string;
  compareGpsTitle: string;
  gpsAsking: string;
  gpsDenied: string;
  gpsTimeout: string;
  gpsUnavailable: string;
  gpsInsideLikely: string;
  gpsDeviceAcc: (dist: string, unit: string) => string;
  gpsPinOff: (dist: string, unit: string, inside: string, loose: string) => string;
  vpnRuledOutTag: string;
  vpnRuledOutParts: (excess: string, unit: string) => { before: string; mid: string; val: string; after: string };
  vpnPlausibleTag: string;
  vpnPlausibleParts: () => { before: string; after: string };
  historyTitle: (totalRuns: number) => string;
  historyClear: string;
  historyMedianBest: (med: string, best: string, unit: string) => string;
  historyAria: (gpsRuns: number) => string;
  historyBinTitle: (count: number, label: string, unit: string) => string;
  historyHint: string;
  legendLow: string;
  legendHigh: string;
  legendLikelihood: string;
  legendHardLimit: string;
  accumulateRuns: string;
  accumulateRunsCount: (n: number) => string;
  accumulateTitle: string;
  shareBtn: string;
  runAgainBtn: string;
  resetBtn: string;
  cancelBtn: string;
  builtByPrefix: string;
  followOnX: (handle: string) => { before: string; after: string; sep: string };
  findMoreOn: { before: string; after: string };
  hideHudHint: string;
  showHudBtn: string;
  zoomIn: string;
  zoomOut: string;
  recenter: string;
  hideInterface: string;
  srComplete: (dist: string, unit: string, place: string) => string;

  // Share dialog & cards
  shareTitle: string;
  closeBtn: string;
  shareIncludeTruth: string;
  shareItems: {
    native: ShareItemCopy;
    x: ShareItemCopy;
    linkedin: ShareItemCopy;
    copy: ShareItemCopy;
    'copy-text': ShareItemCopy;
    save: ShareItemCopy;
    data: ShareItemCopy;
  };
  shareCardPill: string;
  shareCardLead: string;
  shareCardOf: (city: string) => string;
  shareCardGps: (off: string, unit: string) => string;
  shareCardVpn: (claim: string, excess: string, unit: string) => string;
  shareCardServers: (n: number) => string;
  shareCardOverhead: (ms: number) => string;
  shareCardBuiltBy: (author: string, xHandle?: string) => string;
  shareCardAria: string;
  shareCaptionGps: (off: string, unit: string) => string;
  shareCaptionPlace: (dist: string, unit: string, place: string) => string;
  shareMsgCopiedCaption: string;
  shareMsgCopyCaptionErr: string;
  shareMsgSaved: string;
  shareMsgImgErr: string;
  shareMsgShared: string;
  shareMsgCancelled: string;
  shareMsgShareErr: string;
  shareMsgImgCopied: string;
  shareMsgImgCopyErr: string;
  shareMsgDraftTouch: string;
  shareMsgDraftMac: string;
  shareMsgDraftWin: string;
  shareMsgDraftSaved: string;
  shareMsgPopupCopied: string;
  shareMsgPopupSaved: string;
  shareMsgMeasCopied: string;
  shareMsgMeasErr: string;
  shareMsgGenericErr: string;

  // Hover tooltips & map pins
  pinYouGps: string;
  pinEstimate: string;
  tipHost: string;
  tipRepliedIn: string;
  tipMaxRange: string;
  tipWholeGlobeSlow: string;
  tipRouteStretch: string;
  tipStraightLine: string;
  tipDetour: (x: string) => string;
  tipMapped: string;
  tipOpenEnd: string;
  tipApproxLength: string;
  tipOperator: string;
  tipUnnamedCable: string;
  providerSelfHosted: string;
  footCablesPrefix: string;

  // Compass directions
  dirs: Record<CompassDir, string>;

  // About modal
  aboutTitle: string;
  aboutWhatTitle: string;
  aboutWhatP1: string;
  aboutWhatP2: string;
  aboutReadingTitle: string;
  aboutReadingP1: string;
  aboutReadingP2: string;
  aboutReadingP3: string;
  aboutPrivacyTitle: string;
  aboutPrivacyP1: string;
  aboutPrivacyP2: string;
  aboutPrivacyP3: string;
  aboutPrivacyP4: string;
  aboutCreditsTitle: string;
  aboutCablesPrefix: string;
  aboutCablesSuffix: string;
  aboutCreditsData: string;
  aboutLicenses: string;
  aboutInspiredBy: { before: string; after: string };
  aboutBuiltAt: { before: string; mid: string; after: string };
  aboutSourceCode: string;
  aboutMitLicense: string;
}
