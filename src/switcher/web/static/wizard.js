// Commissioning wizard & diagnostics UI panel (mobile-friendly, authenticated, zero secrets).
// Never auto-triggers Eufy authentication on page reload.

import { esc } from './escape.js';

const $ = (id) => document.getElementById(id);

export function wizardHtml(wizard, status) {
  if (!wizard || wizard.available === false) return '';
  const steps = wizard.definitions ?? [];
  const stateMap = wizard.steps ?? {};
  const obs = wizard.observed ?? {};
  const protect = wizard.protect ?? {};
  const keystone = wizard.keystone ?? {};

  const rows = steps.map((def, idx) => {
    const st = stateMap[def.id] ?? { status: 'pending' };
    const badge = st.status === 'completed' ? 'ok' : (st.status === 'blocked' ? 'err' : (wizard.currentStep === def.id ? 'wait' : ''));
    const nextAction = st.status === 'completed'
      ? `<button type="button" class="action small" data-wiz-step="${esc(def.id)}" data-wiz-status="pending">Reopen</button>`
      : `<button type="button" class="action small primary" data-wiz-step="${esc(def.id)}" data-wiz-status="completed">Mark done</button>`;
    return `<li class="wiz-step ${esc(st.status)}">
      <div class="wiz-row">
        <span class="pill ${badge}"><span class="dot"></span>${idx + 1}. ${esc(def.title)}</span>
        <span class="wiz-actions">${nextAction}</span>
      </div>
      ${def.manualAction ? `<p class="muted wiz-note">${esc(def.manualAction)}</p>` : ''}
    </li>`;
  }).join('');

  const observedSummary = [
    `Account configured: <strong>${obs.accountConfigured ? 'Yes' : 'No (waiting)'}</strong>`,
    `Eufy signed in: <strong>${obs.authenticated ? 'Yes' : 'No'}</strong>`,
    `ONVIF NVR contact: <strong>${obs.anyOnvifContact ? 'Observed' : 'Not yet observed'}</strong>`,
    `Protect manual confirm: <strong>${protect.manualConfirmed ? 'Confirmed' : 'Pending'}</strong>`,
    `Keystone AI Port confirm: <strong>${keystone.manualConfirmed ? 'Confirmed' : 'Pending'}</strong>`,
  ].join(' · ');

  return `<p class="muted wiz-summary">${observedSummary}</p>
    <div class="wiz-controls">
      <button type="button" class="action" data-wiz-confirm="protect" data-val="${protect.manualConfirmed ? 'false' : 'true'}">
        ${protect.manualConfirmed ? 'Unconfirm Protect adoption' : 'Confirm Protect adoption'}
      </button>
      <button type="button" class="action" data-wiz-confirm="keystone" data-val="${keystone.manualConfirmed ? 'false' : 'true'}">
        ${keystone.manualConfirmed ? 'Unconfirm Keystone pairing' : 'Confirm Keystone AI Port pairing'}
      </button>
      <a class="action" href="api/diagnostics" download="eufy2protect-diagnostics.json">Download redacted diagnostics</a>
      <button type="button" class="action" id="keystoneCheckBtn">Check Keystone compatibility</button>
    </div>
    <pre id="keystoneCheckOut" class="wiz-pre" hidden></pre>
    <ol class="wiz-list">${rows}</ol>`;
}

export function bindWizard(onRefresh) {
  const host = $('wizardContent');
  if (!host) return;
  host.addEventListener('click', async (e) => {
    const btn = e.target.closest('button');
    if (!btn) return;
    if (btn.id === 'keystoneCheckBtn') {
      const out = $('keystoneCheckOut');
      btn.disabled = true;
      try {
        const res = await fetch('api/keystone/check');
        const data = await res.json();
        out.textContent = JSON.stringify(data, null, 2);
        out.hidden = false;
      } catch (err) {
        out.textContent = `Check failed: ${err.message}`;
        out.hidden = false;
      } finally {
        btn.disabled = false;
      }
      return;
    }
    if (btn.dataset.wizStep) {
      btn.disabled = true;
      await fetch('api/wizard', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ step: btn.dataset.wizStep, status: btn.dataset.wizStatus }),
      });
      onRefresh();
      return;
    }
    if (btn.dataset.wizConfirm) {
      btn.disabled = true;
      const val = btn.dataset.val === 'true';
      const body = btn.dataset.wizConfirm === 'protect' ? { confirmProtect: val } : { confirmKeystone: val };
      await fetch('api/wizard', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      });
      onRefresh();
    }
  });
}
