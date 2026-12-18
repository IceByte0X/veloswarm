## Summary
<!-- Briefly describe what this PR changes and why. -->

## Type of Change
- [ ] Bug fix
- [ ] New feature / enhancement
- [ ] Documentation / i18n
- [ ] Packaging / CI / security hardening

## Verification Checklist
- [ ] `npm run typecheck` passes across all 5 packages
- [ ] `npm run build:all` succeeds cleanly
- [ ] `npm run test:all` passes with zero regressions
- [ ] `npm run audit:security` reports `AUDIT CLEAN` (0 unsafe DOM/eval calls, 0 UI emojis, 0 secret leaks, 0 `ee/` boundary violations)
- [ ] Frontend user-facing strings updated in both `zh-CN` and `en-US` in `packages/agent-app/src/web/i18n.ts`
- [ ] No `obsidian` imports introduced outside `packages/bridge-obsidian`
