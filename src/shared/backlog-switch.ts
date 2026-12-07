// The one switch for the Backlog. Joe does not use it for now (2026-12-06), so
// every way into the panel reads this: the split strip, the dial, pane windows,
// the phone's todos chip and its palette entry, todo ids in chat, the feature
// menu's todo line and the dashboard's Due day cells. Set `shown` to true to
// bring it back. The panel's code and its data are untouched either way.
//
// An object, not a constant, so the specs that cover the panel can turn it on.
export const backlogSwitch = { shown: false };
