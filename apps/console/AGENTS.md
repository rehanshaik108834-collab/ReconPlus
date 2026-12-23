# ReconPlus console design review

Scope these practices to visual design and interaction work in this console. Keep the existing application behavior, permissions and financial evidence intact.

## Before changing a screen

Use $unslop for an audit of the existing screen. Identify the user, the decision they need to make, and the evidence needed for it. Review the rendered desktop and phone layouts with realistic synthetic data. Give specific findings and a proposed direction before editing. Respect the user's phase approvals. Skip marketing imagery, video and site capture by default.

## Design choices

- Give the primary task priority. A payout investigation should show expected net, bank credit, exact difference and evidence together. Preserve the selected row and filters when returning from detail.
- Use aligned rows, whitespace and fine dividers for comparisons. Reserve cards for independent groups and pills for states that benefit from them. Avoid repeated tile grids, gradients, glow, ornamental motion and invented metrics.
- Reuse the shared styles in src/style.css and src/dashboard.css. Define type roles, spacing, colors and control states centrally. Use tabular digits and right-align comparable amounts. Retain Indian grouping, exact paise and IST context.
- Reserve strong color for action and exceptions. Add text or an icon so meaning survives without color. Distinguish missing, pending, stale, failed and zero. Avoid movement of rows or focus during live refresh.
- Make interactions useful. Examples include opening the source of a difference and explaining why a refund is blocked. Preserve drafts after a failed request. Respect reduced motion and keyboard navigation.
- For a visual reference, identify the hierarchy, spacing rhythm and interaction worth borrowing. Preserve original branding and adapt to actual data. Never send account data, screenshots or secrets to external generation services.

## Verify

Use $web-design-guidelines on changed UI files and record actionable file and line findings. Check with the existing Playwright installation at 390, 768 and 1440 CSS pixels, keyboard only, reduced motion and text zoom. Include empty, populated, delayed and error states where applicable. Confirm focus return, exact amounts and no horizontal page overflow. Check a delayed response and rapid repeat submission for financial actions in isolated test data only.

Run npm run check and npm run console:build from the repository root for implementation changes. Schedule npm run console:test in the isolated test environment with the demo stopped. Never interrupt an active demo for a review.
