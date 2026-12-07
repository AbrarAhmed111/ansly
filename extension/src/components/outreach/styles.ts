/**
 * Job Outreach styles, scoped under `.ox` so the same component looks the same in the toolbar popup and in the
 * in-page card (Ansly's shadow root). Colours are the shared --a-* tokens both surfaces already define.
 */
export const OUTREACH_CSS = `
.ox { display: flex; flex-direction: column; gap: 12px; min-width: 0; font-size: 13px; line-height: 1.5; color: rgb(var(--a-fg)); }
.ox[aria-busy='true'] { min-height: 160px; }
.ox * { box-sizing: border-box; }
.ox p { margin: 0; }
.ox .muted { color: rgb(var(--a-muted)); font-size: inherit; }
.ox .num { font-variant-numeric: tabular-nums; }
.ox .truncate { white-space: nowrap; overflow: hidden; text-overflow: ellipsis; min-width: 0; }
.ox .icon { flex-shrink: 0; }
.ox strong { font-weight: 600; }

/* Header (popup) and job context (page card) */
.ox .ox-head { display: flex; align-items: flex-start; gap: 12px; min-width: 0; }
.ox .ox-head-text { display: flex; flex-direction: column; gap: 2px; min-width: 0; flex: 1; }
.ox .ox-title { margin: 0; font-size: 15px; line-height: 1.4; font-weight: 600; letter-spacing: -0.01em; }
.ox .ox-sub { font-size: 12.5px; line-height: 1.45; color: rgb(var(--a-muted)); }
.ox .icon-tile {
  display: inline-flex; align-items: center; justify-content: center; flex-shrink: 0;
  width: 36px; height: 36px; border-radius: 10px; border: 1px solid;
}
.ox .ox-context {
  display: flex; align-items: center; gap: 8px; min-width: 0; padding: 7px 10px; border-radius: 8px;
  font-size: 12.5px; font-weight: 500; color: rgb(var(--a-muted)); background: rgb(var(--a-surface-muted)); border: 1px solid rgb(var(--a-border));
}
.ox .ox-context .icon { color: rgb(var(--a-subtle)); }

.ox .t-accent { color: rgb(var(--a-accent)); background: rgb(var(--a-accent-soft)); border-color: rgb(var(--a-accent) / 0.2); }
.ox .t-success { color: rgb(var(--a-success)); background: rgb(var(--a-success-soft)); border-color: rgb(var(--a-success) / 0.2); }
.ox .t-warning { color: rgb(var(--a-warning)); background: rgb(var(--a-warning-soft)); border-color: rgb(var(--a-warning) / 0.25); }
.ox .t-danger { color: rgb(var(--a-danger)); background: rgb(var(--a-danger-soft)); border-color: rgb(var(--a-danger) / 0.2); }
.ox .t-info { color: rgb(var(--a-fg)); background: rgb(var(--a-accent) / 0.06); border-color: rgb(var(--a-accent) / 0.22); }
.ox .t-info > .icon { color: rgb(var(--a-accent)); }
.ox .t-warn-text { color: rgb(var(--a-warning)); }

/* Fields */
.ox .field { display: flex; flex-direction: column; gap: 6px; min-width: 0; }
.ox .field > label, .ox .field-head label { font-size: 12.5px; font-weight: 600; }
.ox .field-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; min-height: 20px; }
.ox .field-tools { display: inline-flex; align-items: center; gap: 12px; }
.ox .field-foot { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 18px; font-size: 12px; }
.ox .ox-note { color: rgb(var(--a-muted)); line-height: 1.4; }
.ox .ox-recipient { display: inline-flex; align-items: center; gap: 6px; min-width: 0; color: rgb(var(--a-success)); }
.ox .ox-recipient strong { font-weight: 600; }
.ox input[type='text'], .ox textarea, .ox select {
  width: 100%; margin: 0; font: inherit; font-size: 13px; line-height: 1.5; color: rgb(var(--a-fg));
  border: 1px solid rgb(var(--a-border)); border-radius: 8px; background: rgb(var(--a-surface));
  box-shadow: 0 1px 2px 0 rgb(0 0 0 / 0.04); transition: border-color 0.15s, box-shadow 0.15s, background 0.15s;
}
.ox input[type='text'] { height: 34px; padding: 0 10px; }
.ox select {
  height: 34px; padding: 0 28px 0 10px; cursor: pointer; appearance: none; -webkit-appearance: none; text-overflow: ellipsis;
  background: rgb(var(--a-surface)) url("data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='12' height='12' viewBox='0 0 24 24' fill='none' stroke='%23888' stroke-width='2' stroke-linecap='round' stroke-linejoin='round'%3E%3Cpath d='m6 9 6 6 6-6'/%3E%3C/svg%3E") no-repeat right 9px center;
}
.ox textarea { display: block; padding: 9px 11px; resize: none; min-height: 64px; max-height: 260px; overflow-y: auto; }
.ox #outreach-ad { min-height: 120px; }
.ox input::placeholder, .ox textarea::placeholder { color: rgb(var(--a-subtle)); }
.ox input:hover:not(:disabled), .ox textarea:hover:not(:disabled), .ox select:hover:not(:disabled) { border-color: rgb(var(--a-border-strong)); }
.ox input:focus-visible, .ox textarea:focus-visible, .ox select:focus-visible {
  outline: none; border-color: rgb(var(--a-accent)); box-shadow: 0 0 0 3px rgb(var(--a-accent) / 0.2);
}
.ox input:disabled, .ox textarea:disabled, .ox select:disabled { opacity: 0.6; cursor: default; }
.ox input[aria-invalid='true'] { border-color: rgb(var(--a-danger)); }
.ox kbd {
  display: inline-block; min-width: 18px; text-align: center;
  font-family: 'Geist Mono', ui-monospace, SFMono-Regular, Menlo, monospace; font-size: 10px; line-height: 16px;
  padding: 0 4px; border-radius: 4px; border: 1px solid rgb(var(--a-border-strong)); border-bottom-width: 2px;
  background: rgb(var(--a-surface-muted)); color: rgb(var(--a-muted));
}
.ox .ox-fine { display: flex; align-items: flex-start; justify-content: space-between; gap: 10px; font-size: 11.5px; line-height: 1.45; color: rgb(var(--a-subtle)); }
.ox .ox-keys { display: inline-flex; gap: 3px; flex-shrink: 0; }

/* Links and buttons */
.ox .link {
  display: inline-flex; align-items: center; gap: 4px; background: none; border: 0; padding: 0; margin: 0;
  font: inherit; font-size: 13px; font-weight: 500; color: rgb(var(--a-accent)); cursor: pointer; text-decoration: none; white-space: nowrap;
}
.ox .link:hover:not(:disabled) { text-decoration: underline; text-underline-offset: 2px; }
.ox .link.small { font-size: 12px; }
.ox .link.quiet { color: rgb(var(--a-muted)); }
.ox .link.quiet:hover:not(:disabled) { color: rgb(var(--a-fg)); text-decoration: none; }
.ox .link:disabled { opacity: 0.5; cursor: default; }
.ox .link:focus-visible { outline: none; box-shadow: 0 0 0 3px rgb(var(--a-accent) / 0.25); border-radius: 4px; }
.ox .add-notes { align-self: flex-start; margin-top: -4px; }
.ox .block-link { display: inline-flex; margin-top: 4px; align-self: flex-start; }

.ox .actions { display: flex; gap: 8px; }
.ox .actions .btn { flex: 1; min-width: 0; padding: 0 12px; }
.ox .actions .btn.primary { flex: 1.4; }
.ox .btn {
  display: inline-flex; align-items: center; justify-content: center; gap: 6px;
  border: 1px solid rgb(var(--a-border)); border-radius: 8px; height: 36px; padding: 0 14px; margin: 0;
  font: inherit; font-size: 13px; font-weight: 500; white-space: nowrap; cursor: pointer; text-decoration: none;
  background: rgb(var(--a-surface)); color: rgb(var(--a-fg)); box-shadow: 0 1px 2px 0 rgb(0 0 0 / 0.04);
  transition: background 0.15s, border-color 0.15s, filter 0.15s, color 0.15s;
}
.ox .btn:hover:not(:disabled) { border-color: rgb(var(--a-border-strong)); background: rgb(var(--a-surface-muted)); }
.ox .btn.primary {
  background: rgb(var(--a-accent)); background-image: linear-gradient(to bottom, rgb(255 255 255 / 0.12), transparent);
  border-color: transparent; color: rgb(var(--a-accent-fg));
}
.ox .btn.primary:hover:not(:disabled) { background-color: rgb(var(--a-accent)); filter: brightness(1.08); }
.ox .btn.danger { color: rgb(var(--a-danger)); border-color: rgb(var(--a-danger) / 0.4); background: rgb(var(--a-danger-soft)); }
.ox .btn.danger:hover:not(:disabled) { border-color: rgb(var(--a-danger) / 0.6); background: rgb(var(--a-danger-soft)); }
.ox .btn:disabled { opacity: 0.5; cursor: not-allowed; }
.ox .btn:focus-visible { outline: none; box-shadow: 0 0 0 3px rgb(var(--a-accent) / 0.25); }

/* Banners */
.ox .ox-banner { display: flex; align-items: flex-start; gap: 9px; padding: 10px 12px; border-radius: 10px; border: 1px solid; font-size: 12.5px; line-height: 1.45; }
.ox .ox-banner > .icon { margin-top: 1px; }
.ox .ox-banner > div { display: flex; flex-direction: column; gap: 2px; min-width: 0; }
.ox .ox-banner strong { font-size: 13px; }
.ox .ox-banner.t-warning span, .ox .ox-banner.t-warning li { color: rgb(var(--a-fg)); }
.ox .ox-banner.t-info li { color: rgb(var(--a-muted)); }
.ox .reasons { margin: 2px 0 0; padding-left: 16px; display: flex; flex-direction: column; gap: 2px; }
.ox .check { display: inline-flex; align-items: center; gap: 6px; margin-top: 6px; font-weight: 600; cursor: pointer; color: rgb(var(--a-fg)); }
.ox .check input { accent-color: rgb(var(--a-accent)); margin: 0; width: 14px; height: 14px; }

.ox .chips { display: flex; flex-wrap: wrap; align-items: center; gap: 6px; }
.ox .chip {
  font: inherit; font-size: 12px; font-weight: 500; padding: 2px 9px; border-radius: 999px; cursor: pointer;
  border: 1px solid rgb(var(--a-border)); background: rgb(var(--a-surface)); color: rgb(var(--a-muted));
  transition: border-color 0.15s, color 0.15s, background 0.15s;
}
.ox .chip:hover { border-color: rgb(var(--a-accent) / 0.5); color: rgb(var(--a-accent)); background: rgb(var(--a-accent-soft)); }
.ox .chip:focus-visible { outline: none; box-shadow: 0 0 0 3px rgb(var(--a-accent) / 0.25); }

/* Progress */
.ox .ox-progress { display: flex; flex-direction: column; gap: 12px; padding: 14px; border-radius: 12px; background: rgb(var(--a-surface-muted)); border: 1px solid rgb(var(--a-border)); }
.ox .ox-progress-job { font-size: 12.5px; font-weight: 600; }
.ox .ox-bar { position: relative; height: 4px; border-radius: 999px; background: rgb(var(--a-border)); overflow: hidden; }
.ox .ox-bar > span {
  position: relative; display: block; height: 100%; border-radius: inherit; overflow: hidden;
  background: var(--brand-gradient, rgb(var(--a-accent))); transition: width 0.6s ease;
}
.ox .ox-bar > span::after {
  content: ''; position: absolute; inset: 0;
  background: linear-gradient(90deg, transparent, rgb(255 255 255 / 0.55), transparent);
  transform: translateX(-100%); animation: ox-sheen 1.6s ease-in-out infinite;
}
@keyframes ox-sheen { to { transform: translateX(100%); } }
.ox .steps { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 9px; font-size: 13px; }
.ox .steps li { display: flex; align-items: center; gap: 9px; color: rgb(var(--a-subtle)); }
.ox .steps li.current { color: rgb(var(--a-fg)); font-weight: 500; }
.ox .steps li.done { color: rgb(var(--a-muted)); }
.ox .step-label { flex: 1; min-width: 0; }
.ox .step-time { font-size: 11.5px; font-weight: 400; }
.ox .step-icon { display: inline-grid; place-items: center; width: 16px; height: 16px; border-radius: 999px; flex-shrink: 0; }
.ox .step-icon.done { color: #fff; background: rgb(var(--a-success)); }
.ox .step-dot { width: 16px; height: 16px; border-radius: 999px; border: 2px solid rgb(var(--a-border-strong)); flex-shrink: 0; }
.ox .spinner {
  display: inline-block; width: 16px; height: 16px; border-radius: 999px; flex-shrink: 0;
  border: 2px solid rgb(var(--a-accent) / 0.2); border-top-color: rgb(var(--a-accent)); animation: ox-spin 0.8s linear infinite;
}
.ox .btn .spinner { width: 14px; height: 14px; }
.ox .spinner.on-accent { border-color: rgb(255 255 255 / 0.35); border-top-color: #fff; }
@keyframes ox-spin { to { transform: rotate(360deg); } }

/* Review: the email as one composed message */
.ox .ox-review { display: flex; flex-direction: column; gap: 12px; }
.ox .ox-mail {
  display: flex; flex-direction: column; border: 1px solid rgb(var(--a-border)); border-radius: 10px;
  background: rgb(var(--a-surface)); box-shadow: 0 1px 2px 0 rgb(0 0 0 / 0.04); overflow: hidden;
  transition: border-color 0.15s, box-shadow 0.15s;
}
.ox .ox-mail:focus-within { border-color: rgb(var(--a-accent) / 0.6); box-shadow: 0 0 0 3px rgb(var(--a-accent) / 0.12); }
.ox .ox-mail-row { display: flex; align-items: center; gap: 8px; padding: 0 10px; border-bottom: 1px solid rgb(var(--a-border)); }
.ox .ox-mail-row label { width: 50px; flex-shrink: 0; font-size: 12px; font-weight: 500; color: rgb(var(--a-muted)); }
.ox .ox-mail-row input[type='text'] {
  flex: 1; min-width: 0; height: 36px; padding: 0; border: 0; border-radius: 0; background: transparent; box-shadow: none;
}
.ox .ox-mail-row input[type='text']:focus-visible { box-shadow: none; }
.ox .ox-mail-row input[aria-invalid='true'] { color: rgb(var(--a-danger)); }
.ox .ox-mail-row:has(input[aria-invalid='true']) { background: rgb(var(--a-danger-soft)); }
.ox #outreach-subject { font-weight: 600; }
.ox .ox-suggest { padding: 7px 10px; border-bottom: 1px solid rgb(var(--a-border)); background: rgb(var(--a-surface-muted)); font-size: 12px; }
.ox .ox-mail-body {
  border: 0; border-radius: 0; box-shadow: none; padding: 12px 12px 10px; min-height: 150px; max-height: 300px;
  line-height: 1.6; background: transparent;
}
.ox .ox-mail-body:focus-visible { box-shadow: none; }
.ox .ox-mail-foot {
  display: flex; align-items: center; justify-content: space-between; gap: 10px;
  padding: 6px 10px; border-top: 1px solid rgb(var(--a-border)); background: rgb(var(--a-surface-muted)); font-size: 11.5px;
}
.ox .ox-attach { display: inline-flex; align-items: center; gap: 6px; min-width: 0; flex: 1; color: rgb(var(--a-muted)); }
.ox .ox-attach select {
  height: 28px; font-size: 12px; font-weight: 500; padding: 0 24px 0 8px; border-radius: 6px; max-width: 100%;
  background-position: right 7px center;
}
.ox .ox-secondary { display: flex; align-items: center; justify-content: space-between; gap: 10px; min-height: 18px; margin-bottom: -4px; }
.ox .ox-why { font-size: 12px; color: rgb(var(--a-warning)); text-align: right; min-width: 0; }

/* Queue */
.ox .ox-queue { display: flex; flex-direction: column; gap: 6px; padding: 10px 12px; border-radius: 10px; border: 1px dashed rgb(var(--a-border-strong)); background: rgb(var(--a-surface-muted)); }
.ox .ox-queue-head { display: flex; align-items: center; gap: 6px; font-size: 12.5px; }
.ox .ox-queue-head .spacer { flex: 1; }
.ox .ox-queue-count {
  display: inline-grid; place-items: center; min-width: 18px; height: 18px; padding: 0 5px; border-radius: 999px;
  font-size: 11px; font-weight: 600; color: rgb(var(--a-accent-fg)); background: rgb(var(--a-accent));
}
.ox .ox-queue-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 2px; }
.ox .ox-queue-list li { display: flex; align-items: center; gap: 8px; min-height: 26px; font-size: 12.5px; }
.ox .ox-queue-n { flex-shrink: 0; width: 16px; font-size: 11px; color: rgb(var(--a-subtle)); text-align: center; }
.ox .ox-queue-list .truncate { flex: 1; }
.ox .ox-queue-tag { flex-shrink: 0; font-size: 10.5px; font-weight: 600; padding: 0 6px; border-radius: 999px; color: rgb(var(--a-accent)); background: rgb(var(--a-accent-soft)); }
.ox .ox-queue-remove {
  display: inline-grid; place-items: center; flex-shrink: 0; width: 22px; height: 22px; padding: 0; border: 0; border-radius: 6px;
  background: transparent; color: rgb(var(--a-subtle)); cursor: pointer;
}
.ox .ox-queue-remove:hover { background: rgb(var(--a-danger-soft)); color: rgb(var(--a-danger)); }
.ox .ox-queue-remove:focus-visible { outline: none; box-shadow: 0 0 0 3px rgb(var(--a-accent) / 0.25); }

.ox .ox-queue-list li { animation: ox-in 0.35s ease; }
.ox .ox-flash { animation: ox-in 0.3s ease; }
@keyframes ox-in { from { opacity: 0; transform: translateY(-4px); background: rgb(var(--a-accent) / 0.12); } to { opacity: 1; transform: none; } }
@media (prefers-reduced-motion: reduce) { .ox .ox-queue-list li, .ox .ox-flash { animation: none; } }

/* Sent */
.ox .ox-sent { display: flex; flex-direction: column; align-items: center; gap: 4px; padding: 6px 0 2px; text-align: center; }
.ox .ox-autonext { display: flex; flex-direction: column; gap: 6px; margin-top: 2px; font-size: 11.5px; color: rgb(var(--a-muted)); }
.ox .ox-queue-text { flex: 1; min-width: 0; display: flex; flex-direction: column; line-height: 1.3; padding: 3px 0; }
.ox .ox-queue-to { font-size: 11px; color: rgb(var(--a-subtle)); }
.ox .ox-queue-to.t-warn { color: rgb(var(--a-warning)); }
.ox .ox-autonext-bar { height: 3px; border-radius: 999px; background: rgb(var(--a-border)); overflow: hidden; }
.ox .ox-autonext-bar > span { display: block; height: 100%; background: rgb(var(--a-accent)); transition: width 1s linear; }
.ox .ox-sent strong { font-size: 15px; letter-spacing: -0.01em; }
.ox .ox-sent-mark {
  display: inline-grid; place-items: center; width: 44px; height: 44px; margin-bottom: 4px; border-radius: 999px;
  color: #fff; background: rgb(var(--a-success)); box-shadow: 0 0 0 6px rgb(var(--a-success) / 0.14);
  animation: ox-pop 0.42s cubic-bezier(0.34, 1.56, 0.64, 1);
}
@keyframes ox-pop { from { transform: scale(0.4); opacity: 0; } to { transform: scale(1); opacity: 1; } }
.ox .stats { display: grid; grid-template-columns: auto minmax(0, 1fr); gap: 6px 14px; margin: 0; font-size: 12.5px; }
.ox .stats dt { color: rgb(var(--a-muted)); }
.ox .stats dd { margin: 0; text-align: right; min-width: 0; font-weight: 500; }
.ox .sent-summary { padding: 10px 12px; border-radius: 10px; background: rgb(var(--a-surface-muted)); border: 1px solid rgb(var(--a-border)); }

@media (prefers-reduced-motion: reduce) {
  .ox .spinner { animation-duration: 3s; }
  .ox .ox-bar > span::after, .ox .ox-sent-mark { animation: none; }
  .ox .ox-bar > span { transition: none; }
}
`
