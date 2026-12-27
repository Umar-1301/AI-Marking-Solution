// The two mobile rules. They differ on purpose:
//
// MOBILE_LAYOUT_QUERY is the mobile LOOK: the compact header with its menu,
// the single-column Home, Sessions and marking rows. Any window up to iPad
// width gets it, mouse or touch, so a narrow laptop window looks like the
// mobile app instead of a squeezed desktop page. It is used only in
// index.css.
//
// COMPACT_VIEW_QUERY is the mobile FEATURES: the upload-focused app, with
// the camera, and Create Class, Feedback and Review sent back to Home
// (App.jsx DesktopOnlyRoute). Only phones and touch tablets get it, so a
// teacher working in a narrow laptop window keeps every page. It is used by
// hooks/useCompactView.js and by index.css for what only those devices see.
//
// index.css must use these exact strings (testing/viewQueries.test.mjs).
export const MOBILE_LAYOUT_QUERY = '(max-width: 1024px), (max-width: 1400px) and (any-pointer: coarse)'
export const COMPACT_VIEW_QUERY = '(max-width: 640px), (max-width: 1400px) and (any-pointer: coarse)'

// The mobile menu's page links. Create Class is left out where it can't be
// opened (phones and touch tablets), and offered in a narrow laptop window,
// which uses the same menu.
export function mobileMenuLinks(isCompact) {
  return [
    { to: '/', label: 'Home', end: true },
    { to: '/marking-sessions', label: 'Sessions' },
    ...(isCompact ? [] : [{ to: '/create-class', label: 'Create Class' }]),
  ]
}
