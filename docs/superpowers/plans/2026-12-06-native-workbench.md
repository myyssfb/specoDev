# Native workbench Implementation Plan

> **For agentic workers:** Use the existing AgentTeams UI implementer and independent reviewer, applying subagent-driven-development or executing-plans as appropriate. Preserve file ownership. User already approved design A; do not request another style or execution-mode choice.

**Goal:** Repair the real mixed-theme page and implement the approved calm, readable native workbench without changing business permissions or control semantics.

**Architecture:** Keep the existing React ModuleLoader artifact and shared controller/actions. Replace invalid color aliases with installed DSH theme aliases, scope styles locally, and restructure onboarding/Header/ProjectPicker with progressive disclosure. No framework migration or standalone preview app.

**Tech Stack:** Existing React host module, hand-maintained src/client/bundle.js, Node 24 native tests, installed DSH 0.2.2-rc.5 theme, official plugin_manager.

---

## Inputs and ownership

Approved spec: docs/superpowers/specs/2026-12-06-native-workbench-design.md.

- UI implementer: src/client/bundle.js and test/client.test.js only. Do not modify Host/control/schema/package or independent reports.
- Independent reviewer: docs/ui-redesign-validation.md only; can run existing tests and read current installation documentation. Do not approve your own implementation.
- Captain: official installation/reload and final evidence, no concurrent edits to the implementer's files.

## Task 1: Theme and scoped styling

**Files:** Modify src/client/bundle.js CSS/installStyles; test/client.test.js.

- [ ] Preserve the existing 27 behavior tests. Add a test asserting every plugin foreground/surface/border reference uses real aliases rather than the known invalid names, and focus/summary/input selectors are rooted under .autodev-root.
- [ ] Run `node --test test/client.test.js` with a verified Node 24 binary. Confirm the new assertion fails against the current mixed-theme CSS.
- [ ] Replace component variable mappings with the following CSS, and adapt all related views to these roles. Do not append a second independent palette:

```css
.autodev-root {
  --autodev-bg: var(--dsw-alias-bg-base);
  --autodev-panel: var(--dsw-alias-card-fill);
  --autodev-border: var(--dsw-alias-border-l2);
  --autodev-text: var(--dsw-alias-label-primary);
  --autodev-muted: var(--dsw-alias-label-secondary);
  --autodev-accent: var(--dsw-alias-state-business-primary);
  --autodev-success: var(--dsw-alias-state-success-primary);
  --autodev-warning: var(--dsw-alias-state-warn-primary);
  --autodev-danger: var(--dsw-alias-state-error-primary);
  color: var(--autodev-text);
  background: var(--autodev-bg);
  font-family: var(--dsw-font-family);
}
.autodev-root .autodev-button[data-variant="primary"] {
  color: var(--dsw-alias-label-primary-inverted);
  background: var(--dsw-alias-button-primary-fill);
  border-color: var(--dsw-alias-button-primary-fill);
}
.autodev-root .autodev-button[data-variant="primary"]:hover:not(:disabled) {
  background: var(--dsw-alias-button-primary-hover);
  border-color: var(--dsw-alias-button-primary-hover);
}
.autodev-root .autodev-content { width: 100%; max-width: 960px; margin-inline: auto; }
.autodev-root .autodev-create-fields { display: grid; grid-template-columns: minmax(0, 1fr); gap: 20px; }
.autodev-root .autodev-create-fields textarea { min-height: 150px; resize: vertical; }
```

> t32 measurement correction (2026-12-06): the earlier `button-info-fill` + `label-on-color` pair measured light 4.23 / dark 2.33, below the 4.5 ordinary-text target. The installed palette provides `button-primary-fill/hover` + `label-primary-inverted`; measured light normal 18.90 / hover 9.59 and dark normal 11.57 / hover 10.39. Focus ring `state-business-primary` on the card is light 4.06 / dark 6.91 (non-text ≥3). This is a necessary correction after independent measurement, not a claim that the user has seen an after screenshot.

- [ ] Danger actions keep high-contrast `label-primary` text and use `state-error-primary` only for borders, icons, or explicit confirmation; keep the existing armed stop confirmation. Error messages use label text plus a danger border/underline, not low-contrast red body text.
- [ ] Remove remaining component hardcoded colors and invalid aliases; keep status text readable and pair state marks with text. Use inherited font sizing and focused controls; do not change the global host theme.
- [ ] Run the targeted client suite again and report actual count/exit. Do not infer screenshot success from CSS parsing.

## Task 2: Onboarding, form and diagnostics

**Files:** Modify Header, ProjectPicker, Panel and existing settings/control view markup in src/client/bundle.js; test/client.test.js.

- [ ] Add meaningful behavior assertions for the default hidden advanced ID field, generated ID remaining in the submitted payload, validation feedback discoverability, stable requestId/revision behavior, and an unchanged create/settings/authorize/start control flow.
- [ ] Simplify Header to product/project identity, connection status and refresh. Unknown runtime capability must remain unknown. Move protocol/version/revision/time and refresh/motion preferences into a native details element, not a hidden server operation.
- [ ] Place onboarding and the form in .autodev-content. Render fields in name, workspace, goal order with explicit labels and helpful examples. Keep the current submit validation and promise handling. Use this markup pattern around the existing ID field:

```js
h('details', { className: 'autodev-advanced' },
  h('summary', null, '高级选项'),
  h('label', null, '项目标识',
    h('input', {
      value: form.id,
      onChange: function (event) { updateField('id', event.target.value) },
      required: true,
      autoComplete: 'off'
    })
  )
)
```

If an ID validation error exists, open the containing details and expose/focus the invalid field. Preserve user-entered values on failed create; never fabricate success.

- [ ] Replace the owner/realpath/contract explanations in primary UI with plain Chinese. Keep exact error codes in expandable diagnostics. Add real-state-derived next-step guidance to configure model/permissions and start; do not pre-grant permissions or fake progress.
- [ ] Unify existing task/member/evidence/settings cards, buttons, labels and spacing. Keep dangerous controls distinct and all existing actions accessible. At narrow widths, avoid four-column forms and horizontal page scrolling.
- [ ] Run `node --check src/client/bundle.js` and `node --test test/client.test.js`. Keep all prior business assertions unless wording-only expectations need to match the approved copy; explain such edits.

## Task 3: Independent review and installed update

**Files:** Create docs/ui-redesign-validation.md; runtime package reload through official plugin_manager only.

- [ ] Reviewer reads the approved spec, user's before screenshot, current artifact and installed DSH theme aliases. Check contrast/semantic colors, local selector scope, information hierarchy, keyboard/focus, advanced-field errors, narrow layout and all current control semantics.
- [ ] Run current client tests independently. For broader regression, run the existing Node suite; current baseline is 182 tests, 158 pass, 24 actual-host skips. Use explicit AUTODEV_DSH_ROOT/AUTODEV_TEST_NODE with actual Electron when running actual-host integration, so optional-host skips are not misreported as verification.
- [ ] Record code/behavior evidence separately from actual browser evidence. There is currently no browser-control tool; do not start another server, render a mock page, scrape browser credentials, or claim light/dark visual proof without a running-page observation.
- [ ] Captain verifies package freshness and installed generation using official manager results. Apply only necessary reload steps; preserve the external ledger and avoid interrupting running projects. The user's current page is the preview; ask for a refresh and an actual screenshot only after the updated artifact can be served.
- [ ] Report changed files, test evidence and remaining real-browser/owner/model validation gaps. No Android App implementation, automatic PR merge or release.
