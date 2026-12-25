/**
 * Popup DOM paint, motion, sheets, coachmarks, meter view.
 */
import { readTheme } from './theme.js';
import { METER_MIN_DB, METER_MAX_DB, clampDB, dbToFrac, fmtDB } from './format.js';

/** The graph shows the last 8 seconds. */
const PLOT_COLUMNS = 160;
const PLOT_COLUMN_MS = 50;

export const WHATS_NEW_VERSION = 'fine-tune-2026-12';
export const WHATS_NEW_STORAGE_KEY = 'seenWhatsNew';
const CWS_URL = 'https://chromewebstore.google.com/detail/decibel-limiter/jhdflfacjalpcajleapijmclnbilnjlh';
const AMO_URL = 'https://addons.mozilla.org/firefox/addon/decibel-limiter/';

/**
 * Where "Rate" sends the user: the store this copy was installed from. Edge Add-ons installs
 * update from edge.microsoft.com and their listing is addressed by the installed extension id;
 * Edge users who installed from the Chrome Web Store (and unpacked builds) go to the CWS page.
 */
function storeUrl() {
  if (typeof browser !== 'undefined' && typeof browser.runtime?.getBrowserInfo === 'function') return AMO_URL;
  const updateUrl = chrome.runtime.getManifest?.().update_url ?? '';
  if (updateUrl.includes('edge.microsoft.com')) return `https://microsoftedge.microsoft.com/addons/detail/${chrome.runtime.id}`;
  return CWS_URL;
}
export const STORE_URL = storeUrl();

export const COACHMARK_STEPS = [
  { targetId: 'mainToggle', textKey: 'coachmarkPower', openSettings: false },
  { targetId: 'fader', textKey: 'coachmarkGraph', openSettings: false },
  { targetId: 'scenarioSelector', textKey: 'coachmarkScenarios', openSettings: false },
  { targetId: 'tuneButton', textKey: 'coachmarkFineTune', openSettings: false },
  { targetId: 'globalToggle', textKey: 'coachmarkGlobalToggle', openSettings: true }
];

export function gsapRef() {
  return typeof gsap !== 'undefined' ? gsap : null;
}

export function motionOk() {
  return !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

export function cacheElements() {
  const qs = id => document.getElementById(id);
  return {
    averageDB: qs('averageDB'),
    gainReadout: qs('gainReadout'),
    fader: qs('fader'),
    plot: qs('plot'),
    limitHandle: qs('limitHandle'),
    limitTab: qs('limitTab'),
    mainToggle: qs('mainToggle'),
    pathStatus: qs('pathStatus'),
    pathLabel: qs('pathLabel'),
    tuneButton: qs('tuneButton'),
    tuneInputs: [...document.querySelectorAll('[data-tune]')],
    toggleText: qs('toggleText'),
    infoButton: qs('infoButton'),
    settingsView: qs('settingsView'),
    closeSettings: qs('closeSettings'),
    coachmark: qs('coachmark'),
    coachmarkStep: qs('coachmarkStep'),
    coachmarkText: qs('coachmarkText'),
    coachmarkNext: qs('coachmarkNext'),
    coachmarkSkip: qs('coachmarkSkip'),
    scenarioSelector: qs('scenarioSelector'),
    scenarioNote: qs('scenarioNote'),
    pathSelector: qs('pathSelector'),
    themeSelector: qs('themeSelector'),
    globalToggle: qs('globalToggle'),
    evenVolumeToggle: qs('evenVolumeToggle'),
    domainChip: qs('domainChip'),
    domainLabel: qs('domainLabel'),
    domainSavedBadge: qs('domainSavedBadge'),
    forgetDomain: qs('forgetDomain'),
    statusLine: qs('statusLine'),
    notice: qs('notice'),
    noticeTitle: qs('noticeTitle'),
    noticeBody: qs('noticeBody'),
    noticeAction: qs('noticeAction'),
    reviewPrompt: qs('reviewPrompt'),
    reviewLink: qs('reviewLink'),
    reviewDismiss: qs('reviewDismiss'),
    exportBtn: qs('exportBtn'),
    importBtn: qs('importBtn'),
    importFile: qs('importFile'),
    pathHelpPanel: qs('pathHelpPanel'),
    pathHelpScrim: qs('pathHelpScrim'),
    pathHelpClose: qs('pathHelpClose'),
    pathHelpGotIt: qs('pathHelpGotIt')
  };
}

export function localize(elements) {
  document.querySelectorAll('[data-i18n]').forEach(el => {
    const key = el.dataset.i18n;
    el.textContent = chrome.i18n.getMessage(key) || el.textContent;
  });
  document.querySelectorAll('[data-i18n-title]').forEach(el => {
    const msg = chrome.i18n.getMessage(el.dataset.i18nTitle);
    if (msg) el.title = msg;
  });
  document.querySelectorAll('[data-i18n-aria]').forEach(el => {
    const msg = chrome.i18n.getMessage(el.dataset.i18nAria);
    if (msg) el.setAttribute('aria-label', msg);
  });
  document.title = chrome.i18n.getMessage('extensionName');
  document.documentElement.lang = chrome.i18n.getUILanguage();
  if (elements.reviewLink) elements.reviewLink.href = STORE_URL;
}

export function setPathHelpOpen(elements, open) {
  const panel = elements.pathHelpPanel;
  const scrim = elements.pathHelpScrim;
  const card = panel?.querySelector('.path-sheet-card');
  if (!panel || !card) return;
  const g = gsapRef();
  if (open) {
    panel.hidden = false;
    panel.classList.add('open');
    panel.setAttribute('aria-hidden', 'false');
    if (g && motionOk()) {
      g.killTweensOf([scrim, card]);
      g.fromTo(scrim, { opacity: 0 }, { opacity: 1, duration: 0.22, ease: 'power2.out' });
      g.fromTo(
        card,
        { opacity: 0, scale: 0.94, y: 10 },
        { opacity: 1, scale: 1, y: 0, duration: 0.35, ease: 'power3.out' }
      );
    } else {
      if (scrim) scrim.style.opacity = '1';
      card.style.opacity = '1';
      card.style.transform = 'none';
    }
  } else {
    const finish = () => {
      panel.hidden = true;
      panel.classList.remove('open');
      panel.setAttribute('aria-hidden', 'true');
      if (g) g.set([scrim, card], { clearProps: 'opacity,transform' });
    };
    if (g && motionOk() && !panel.hidden) {
      g.killTweensOf([scrim, card]);
      g.to(scrim, { opacity: 0, duration: 0.18, ease: 'power2.in' });
      g.to(card, {
        opacity: 0,
        scale: 0.96,
        y: 8,
        duration: 0.2,
        ease: 'power2.in',
        onComplete: finish
      });
    } else {
      finish();
    }
  }
}

/** Reclaim any tooltip left on document.body (avoids ghost squares after hover). */
export function sweepFloatingTooltips() {
  const g = gsapRef();
  document.querySelectorAll('.tooltip.is-floating').forEach(tooltip => {
    if (g) g.killTweensOf(tooltip);
    tooltip.classList.remove('is-floating');
    tooltip.style.cssText = '';
    if (g) g.set(tooltip, { clearProps: 'all' });
    const home = tooltip.dataset.tipHome
      ? document.querySelector(`.tip[data-tip-id="${tooltip.dataset.tipHome}"]`)
      : null;
    if (home) home.appendChild(tooltip);
    else tooltip.remove();
  });
}

export function setSettingsOpen(elements, open) {
  const sheet = elements.settingsView;
  if (!sheet) return;
  const g = gsapRef();
  document.getElementById('homeView')?.setAttribute('aria-hidden', String(open));
  sheet.setAttribute('aria-hidden', String(!open));
  if (open) {
    sheet.classList.add('visible');
    if (g && motionOk()) {
      g.fromTo(sheet, { autoAlpha: 0, x: 28 }, { autoAlpha: 1, x: 0, duration: 0.35, ease: 'power3.out' });
      g.from('.sheet-scroll > *', { y: 12, autoAlpha: 0, duration: 0.3, stagger: 0.03, ease: 'power2.out', delay: 0.05 });
    }
  } else if (g && motionOk() && sheet.classList.contains('visible')) {
    sweepFloatingTooltips();
    g.to(sheet, {
      autoAlpha: 0,
      x: 20,
      duration: 0.22,
      ease: 'power2.in',
      onComplete: () => {
        sheet.classList.remove('visible');
        g.set(sheet, { clearProps: 'transform,opacity,visibility' });
      }
    });
  } else {
    sweepFloatingTooltips();
    sheet.classList.remove('visible');
  }
}

export function paintCeiling(elements, limitDB) {
  const limit = clampDB(limitDB);
  const { fader, limitHandle, limitTab } = elements;
  fader?.style.setProperty('--ceilp', String(dbToFrac(limit)));
  if (limitHandle) {
    limitHandle.setAttribute('aria-valuenow', String(limit));
    limitHandle.setAttribute('aria-valuetext', fmtDB(limit, 'dBFS'));
  }
  if (limitTab) limitTab.textContent = fmtDB(limit);
}

export function applyEnableUI(elements, enabled, animate = false) {
  const on = enabled;
  const btn = elements.mainToggle;
  const label = elements.toggleText;
  const nextLabel = chrome.i18n.getMessage(on ? 'powerOnLabel' : 'powerOffLabel');
  btn?.classList.toggle('enabled', on);
  btn?.setAttribute('aria-checked', String(on));
  if (!label || label.textContent === nextLabel) return;
  const g = gsapRef();
  if (animate && g && motionOk()) g.fromTo(label, { autoAlpha: 0 }, { autoAlpha: 1, duration: 0.18 });
  label.textContent = nextLabel;
}

/** Notice per problem (see Popup.notice): what happens, and one button that does something about it. */
const NOTICES = {
  drm: ['noticeDrmTitle', 'noticeDrmBody', 'noticeDrmAction'],
  drmEdge: ['noticeDrmTitle', 'noticeDrmEdgeBody', 'noticeDrmAction'],
  reload: ['noticeReloadTitle', 'noticeReloadBody', 'noticeReloadAction'],
  failed: ['noticeFailedTitle', 'noticeFailedBody', 'noticeFailedAction']
};

export function applyNotice(elements, kind) {
  const { notice } = elements;
  if (!notice || (notice.dataset.kind ?? '') === (kind ?? '')) return; // role="alert": don't re-announce
  notice.dataset.kind = kind ?? '';
  document.body.classList.toggle('is-unprotected', !!kind && kind !== 'failed');
  if (kind) {
    const [title, body, action] = NOTICES[kind].map(key => key && chrome.i18n.getMessage(key));
    elements.noticeTitle.textContent = title;
    elements.noticeBody.textContent = body;
    elements.noticeAction.textContent = action ?? '';
    elements.noticeAction.hidden = !action;
  }
  notice.hidden = !kind;
}

/** What is protecting the tab right now, not what was asked for: the choice lives in Settings. */
export function applyPathUI(elements, config, hq = 'off') {
  const best = config.enabled ? hq === 'active' : config.audioPath !== 'element';
  elements.pathStatus.classList.toggle('enabled', hq === 'active');
  elements.pathLabel.textContent = chrome.i18n.getMessage(best ? 'pathCapture' : 'pathElement');
}

/** Shown value per slider. */
const TUNE_FORMAT = {
  loudnessMargin: v => (v ? `${v} dB` : chrome.i18n.getMessage('tuneOff')),
  limiterRelease: v => `${v} dB/s`,
  levelingAmount: v => `${v} %`,
  levelingBoost: v => (v ? `+${v} dB` : chrome.i18n.getMessage('tuneOff'))
};

export function applyTuneUI(elements, config) {
  elements.tuneInputs.forEach(input => {
    const key = input.dataset.tune;
    const text = TUNE_FORMAT[key](config[key]);
    input.value = config[key];
    input.setAttribute('aria-valuetext', text);
    input.style.setProperty('--fill', (input.value - input.min) / (input.max - input.min));
    document.getElementById(`${input.id}-value`).textContent = text;
    // These two only do something while Even volume is on.
    if (key.startsWith('leveling')) input.disabled = !config.levelingEnabled;
  });
}

export function applyDomainChip(elements, { host, domainSaved, global }) {
  if (!elements.domainChip) return;
  if (!host) {
    elements.domainChip.hidden = true;
    return;
  }
  elements.domainChip.hidden = false;
  elements.domainLabel.textContent = host;
  elements.domainSavedBadge.hidden = !domainSaved || global;
  elements.forgetDomain.hidden = !domainSaved || global;
}

export function applyStatusLine(elements, { enabled, levelingEnabled, unprotected }, animate = false) {
  const el = elements.statusLine;
  if (!el) return;
  let next;
  if (!enabled) {
    next = chrome.i18n.getMessage('extensionDescription');
  } else if (unprotected) {
    next = chrome.i18n.getMessage('statusUnprotected');
  } else {
    next = chrome.i18n.getMessage(levelingEnabled ? 'statusModeEven' : 'statusModePeaks');
  }
  if (next === el.textContent) return;

  const g = gsapRef();
  if (animate && g && motionOk()) {
    g.killTweensOf(el);
    g.to(el, {
      y: -5,
      autoAlpha: 0,
      duration: 0.14,
      ease: 'power2.in',
      onComplete: () => {
        el.textContent = next;
        g.fromTo(el, { y: 6, autoAlpha: 0 }, { y: 0, autoAlpha: 1, duration: 0.22, ease: 'power2.out' });
      }
    });
  } else {
    el.textContent = next;
  }
}

export function applyGlobalToggleUI(elements, global) {
  elements.globalToggle?.classList.toggle('active', global);
  elements.globalToggle?.setAttribute('aria-checked', String(!!global));
}

export function applyLevelingUI(elements, levelingEnabled) {
  const btn = elements.evenVolumeToggle;
  btn?.classList.toggle('active', !!levelingEnabled);
  btn?.setAttribute('aria-checked', String(!!levelingEnabled));
}

export function updateThemeButtons(elements) {
  const current = readTheme();
  elements.themeSelector?.querySelectorAll('button').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.themeChoice === current);
  });
}

const SCENARIO_NOTES = { night: 'noteNight', balanced: 'noteBalanced', social: 'noteSocial', music: 'noteMusic' };

export function updateScenarioButtons(elements, active) {
  elements.scenarioSelector?.querySelectorAll('button').forEach(btn => {
    const on = btn.dataset.scenario === active;
    btn.classList.toggle('active', on);
    btn.setAttribute('aria-pressed', String(on));
  });
  elements.scenarioNote.textContent = chrome.i18n.getMessage(SCENARIO_NOTES[active] ?? 'noteCustom');
}

export function updatePathSelector(elements, audioPath) {
  const path = audioPath || 'capture';
  elements.pathSelector?.querySelectorAll('button').forEach(btn => {
    btn.classList.toggle('active', btn.dataset.path === path);
  });
}

export function syncAllUI(ctx) {
  const { elements, config, host, domainSaved, hq, status } = ctx;
  paintCeiling(elements, config.limitDB);
  applyEnableUI(elements, config.enabled);
  applyPathUI(elements, config, hq);
  updatePathSelector(elements, config.audioPath);
  updateScenarioButtons(elements, config.scenario);
  applyTuneUI(elements, config);
  applyGlobalToggleUI(elements, config.global);
  applyLevelingUI(elements, config.levelingEnabled);
  applyDomainChip(elements, { host, domainSaved, global: config.global });
  applyStatusLine(elements, status);
}

export function bindTooltips() {
  sweepFloatingTooltips();
  let tipSeq = 0;
  document.querySelectorAll('.tip').forEach(icon => {
    const tooltip = icon.querySelector('.tooltip');
    if (!tooltip) return;

    const tipId = String(++tipSeq);
    icon.dataset.tipId = tipId;
    tooltip.dataset.tipHome = tipId;

    const park = () => {
      const g = gsapRef();
      if (g) {
        g.killTweensOf(tooltip);
        g.set(tooltip, { clearProps: 'all' });
      }
      tooltip.classList.remove('is-floating');
      tooltip.style.cssText = '';
      if (tooltip.parentElement !== icon) icon.appendChild(tooltip);
    };

    const place = () => {
      const g = gsapRef();
      const pad = 8;
      const gap = 8;
      const iconRect = icon.getBoundingClientRect();
      const vw = document.documentElement.clientWidth;
      const vh = document.documentElement.clientHeight;

      if (g) g.set(tooltip, { x: 0, y: 0 });
      else tooltip.style.transform = 'none';

      tooltip.style.left = '0px';
      tooltip.style.top = '0px';
      tooltip.style.visibility = 'hidden';
      tooltip.style.opacity = '1';
      const tw = tooltip.offsetWidth || 180;
      const th = tooltip.offsetHeight || 48;

      let left = iconRect.left + iconRect.width / 2 - tw / 2;
      left = Math.max(pad, Math.min(left, vw - pad - tw));

      const spaceBelow = vh - iconRect.bottom - gap;
      const spaceAbove = iconRect.top - gap;
      const preferAbove = spaceBelow < th && spaceAbove > spaceBelow;
      const top = preferAbove ? iconRect.top - gap - th : iconRect.bottom + gap;

      tooltip.dataset.tipSide = preferAbove ? 'above' : 'below';
      tooltip.style.left = `${Math.round(left)}px`;
      tooltip.style.top = `${Math.round(Math.max(pad, top))}px`;
      tooltip.style.opacity = '0';
    };

    const show = () => {
      const g = gsapRef();
      sweepFloatingTooltips();
      tooltip.classList.add('is-floating');
      document.body.appendChild(tooltip);
      place();
      const fromY = tooltip.dataset.tipSide === 'above' ? -4 : 4;
      if (g && motionOk()) {
        g.killTweensOf(tooltip);
        g.fromTo(
          tooltip,
          { autoAlpha: 0, y: fromY },
          { autoAlpha: 1, y: 0, duration: 0.2, ease: 'power2.out', overwrite: 'auto' }
        );
      } else {
        tooltip.style.opacity = '1';
        tooltip.style.visibility = 'visible';
      }
    };

    const hide = () => {
      const g = gsapRef();
      if (!tooltip.classList.contains('is-floating')) return;
      const toY = tooltip.dataset.tipSide === 'above' ? -3 : 3;
      if (g && motionOk()) {
        g.killTweensOf(tooltip);
        g.to(tooltip, {
          autoAlpha: 0,
          y: toY,
          duration: 0.12,
          ease: 'power2.in',
          overwrite: 'auto',
          onComplete: park
        });
      } else {
        park();
      }
    };

    icon.addEventListener('mouseenter', show);
    icon.addEventListener('mouseleave', hide);
    icon.addEventListener('focusin', show);
    icon.addEventListener('focusout', hide);
  });
}

/** Body children made inert while the tour is open (everything but the tour itself). */
const coachmarkInerted = new Set();

/** The tour is modal: keyboard and screen-reader focus stay inside it while it's open. */
function setCoachmarkModal(elements, open) {
  if (open) {
    for (const el of document.body.children) {
      if (el === elements.coachmark || el.tagName === 'SCRIPT' || el.inert) continue;
      el.inert = true;
      coachmarkInerted.add(el);
    }
    return;
  }
  coachmarkInerted.forEach(el => { el.inert = false; });
  coachmarkInerted.clear();
}

/**
 * Close the tour for good, whether it was finished or skipped: it is marked seen either way, so
 * skipping is never punished by seeing the tour again on the next popup open.
 */
export function endCoachmark(elements, setSettingsOpenFn) {
  elements.coachmark?.setAttribute('hidden', '');
  elements.coachmark?.classList.remove('coachmark-intro');
  elements.coachmark?.querySelector('.coachmark-hole')?.remove();
  document.body.classList.remove('coachmark-open');
  setCoachmarkModal(elements, false);
  chrome.storage.local.set({ [WHATS_NEW_STORAGE_KEY]: WHATS_NEW_VERSION });
  setSettingsOpenFn(false);
  // Focus goes back to the main control instead of being dropped on <body>.
  elements.mainToggle?.focus({ preventScroll: true });
}

export function isCoachmarkOpen(elements) {
  return !!elements.coachmark && !elements.coachmark.hasAttribute('hidden');
}

export function showCoachmarkStep(ctx) {
  const { elements, coachmarkStepIndex, setSettingsOpenFn } = ctx;
  const tooltip = elements.coachmark?.querySelector('.coachmark-tooltip');
  if (tooltip) {
    tooltip.classList.remove('coachmark-tooltip-anim');
    void tooltip.offsetWidth;
    tooltip.classList.add('coachmark-tooltip-anim');
  }
  if (coachmarkStepIndex === -1) {
    elements.coachmark?.classList.add('coachmark-intro');
    document.body.classList.add('coachmark-open');
    if (elements.coachmarkStep) elements.coachmarkStep.textContent = '';
    if (elements.coachmarkText) elements.coachmarkText.textContent = chrome.i18n.getMessage('coachmarkIntro');
    if (elements.coachmarkNext) elements.coachmarkNext.textContent = chrome.i18n.getMessage('coachmarkStart');
    if (elements.coachmarkSkip) elements.coachmarkSkip.hidden = false;
    elements.coachmark?.querySelector('.coachmark-hole')?.remove();
    elements.coachmark?.removeAttribute('hidden');
    setCoachmarkModal(elements, true);
    elements.coachmarkNext?.focus({ preventScroll: true });
    return coachmarkStepIndex;
  }
  elements.coachmark?.classList.remove('coachmark-intro');
  const step = COACHMARK_STEPS[coachmarkStepIndex];
  if (!step) {
    endCoachmark(elements, setSettingsOpenFn);
    return coachmarkStepIndex;
  }
  document.body.classList.add('coachmark-open');
  setSettingsOpenFn(!!step.openSettings);
  const isLast = coachmarkStepIndex === COACHMARK_STEPS.length - 1;
  if (elements.coachmarkStep) {
    elements.coachmarkStep.textContent = `${coachmarkStepIndex + 1}/${COACHMARK_STEPS.length}`;
  }
  if (elements.coachmarkText) {
    elements.coachmarkText.textContent = chrome.i18n.getMessage(step.textKey);
  }
  if (elements.coachmarkNext) {
    elements.coachmarkNext.textContent = chrome.i18n.getMessage(isLast ? 'coachmarkDone' : 'coachmarkNext');
  }
  // On the last step "Got it" already ends the tour; a second way out would only add noise.
  if (elements.coachmarkSkip) elements.coachmarkSkip.hidden = isLast;
  elements.coachmark?.removeAttribute('hidden');
  setCoachmarkModal(elements, true);
  elements.coachmarkNext?.focus({ preventScroll: true });
  return coachmarkStepIndex;
}

export function positionCoachmark(elements, coachmarkStepIndex) {
  if (elements.coachmark?.hasAttribute('hidden')) return;
  const step = COACHMARK_STEPS[coachmarkStepIndex];
  const target = step && document.getElementById(step.targetId);
  const tooltip = elements.coachmark?.querySelector('.coachmark-tooltip');
  if (!target || !tooltip) return;
  const sheetScroll = elements.settingsView?.querySelector('.sheet-scroll');
  if (sheetScroll && elements.settingsView?.classList.contains('visible')) {
    const tTop = target.offsetTop - 24;
    sheetScroll.scrollTop = Math.max(0, tTop);
  }
  const rect = target.getBoundingClientRect();
  const pad = 8;
  let hole = elements.coachmark.querySelector('.coachmark-hole');
  if (!hole) {
    hole = document.createElement('div');
    hole.className = 'coachmark-hole';
    elements.coachmark.prepend(hole);
  }
  hole.style.top = `${rect.top - pad}px`;
  hole.style.left = `${rect.left - pad}px`;
  hole.style.width = `${rect.width + pad * 2}px`;
  hole.style.height = `${rect.height + pad * 2}px`;
  const bodyRect = document.body.getBoundingClientRect();
  const tooltipHeight = tooltip.offsetHeight || 90;
  const spaceBelow = bodyRect.bottom - rect.bottom;
  const top = spaceBelow > tooltipHeight + 16 ? rect.bottom + 10 : rect.top - tooltipHeight - 10;
  const left = Math.min(Math.max(rect.left, 12), bodyRect.width - tooltip.offsetWidth - 12);
  tooltip.style.top = `${Math.max(top, 12)}px`;
  tooltip.style.left = `${left}px`;
}

export function renderMeter(elements, { displayDB, isActive, currentGainDB, setGainVisible }) {
  const { averageDB, gainReadout } = elements;
  if (averageDB) averageDB.textContent = fmtDB(displayDB);
  if (gainReadout) {
    const show = isActive && typeof currentGainDB === 'number' && isFinite(currentGainDB);
    if (show) {
      const key = currentGainDB > 0.05 ? 'boostLabel' : 'reductionLabel';
      gainReadout.textContent = `${chrome.i18n.getMessage(key)} ${Math.abs(currentGainDB).toFixed(1)} dB`;
    }
    setGainVisible(show);
  }
}

/** Scrolling history of what the page plays (behind) and what is heard (in front). */
export class Plot {
  #canvas;
  #columns = [];
  #next = 0;
  /** Loudest values since the last column, so a short hit is never skipped. */
  #inDB = -Infinity;
  #outDB = -Infinity;
  #fresh = false;

  constructor(canvas) { this.#canvas = canvas; }

  add(inDB, outDB) {
    this.#inDB = Math.max(this.#inDB, inDB);
    this.#outDB = Math.max(this.#outDB, outDB);
    this.#fresh = true;
  }

  /**
   * Called every frame: a new column every PLOT_COLUMN_MS, sliding in between unless motion is reduced.
   * @param {boolean} live levels are arriving: one that is only late repeats the last column, or
   *   every bit of jitter would look like a moment of silence
   */
  tick(now, limitDB, live) {
    const due = now >= this.#next;
    if (due) {
      this.#next = now + PLOT_COLUMN_MS;
      const late = live && !this.#fresh && this.#columns.length;
      this.#columns.push(late ? this.#columns.at(-1) : [dbToFrac(this.#inDB), dbToFrac(this.#outDB)]);
      this.#inDB = this.#outDB = -Infinity;
      this.#fresh = false;
      if (this.#columns.length > PLOT_COLUMNS + 2) this.#columns.shift();
    }
    if (!due && !motionOk()) return;

    const canvas = this.#canvas;
    const ratio = window.devicePixelRatio || 1;
    const width = Math.round(canvas.clientWidth * ratio);
    const height = Math.round(canvas.clientHeight * ratio);
    if (!width || !height) return;
    if (canvas.width !== width || canvas.height !== height) Object.assign(canvas, { width, height });
    const g = canvas.getContext('2d');
    const css = getComputedStyle(canvas);
    const step = width / PLOT_COLUMNS;
    // The newest column starts one step past the right edge and slides in until the next one is due.
    const slide = motionOk() ? 1 - Math.max(0, this.#next - now) / PLOT_COLUMN_MS : 1;
    const last = this.#columns.length - 1;
    const area = (index, color) => {
      g.fillStyle = css.getPropertyValue(color);
      g.beginPath();
      g.moveTo(width + (1 - slide - last) * step, height);
      this.#columns.forEach((column, i) => g.lineTo(width + (i + 1 - slide - last) * step, height * (1 - column[index])));
      g.lineTo(width + (1 - slide) * step, height);
      g.fill();
    };
    g.clearRect(0, 0, width, height);
    area(0, '--plot-in');
    // What the page plays above the ceiling: the part that is held back.
    g.save();
    g.beginPath();
    g.rect(0, 0, width, height * (1 - dbToFrac(limitDB)));
    g.clip();
    area(0, '--accent');
    g.restore();
    area(1, '--plot-out');
  }
}

export function setGainVisible(elements, gainVisibleRef, show) {
  const el = elements.gainReadout;
  if (!el || show === gainVisibleRef.value) return;
  gainVisibleRef.value = show;
  el.classList.toggle('is-visible', show);
  el.setAttribute('aria-hidden', String(!show));
  const g = gsapRef();
  if (g && motionOk()) {
    g.killTweensOf(el);
    g.to(el, { opacity: show ? 1 : 0, duration: show ? 0.22 : 0.16, ease: 'power2.out' });
  } else {
    el.style.opacity = show ? '1' : '0';
  }
}

export { clampDB, dbToFrac, fmtDB, METER_MIN_DB, METER_MAX_DB };
export { THEME_KEY, applyTheme } from './theme.js';
