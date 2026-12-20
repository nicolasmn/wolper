import { MAX_VISIBLE_REQUESTS } from './dashboard-utils.js'

export const preferencesKey = 'wolper.dashboard.v1'
export const legacyPreferencesKey = 'ollama-router.dashboard.v1'
export const defaultPreferences = {
  requestsPerPage: MAX_VISIBLE_REQUESTS,
  showRequestPreviews: true,
  showOfflineNodes: true,
}

export function readPreferences() {
  let saved
  try {
    saved = JSON.parse(localStorage.getItem(preferencesKey) ?? localStorage.getItem(legacyPreferencesKey))
  } catch {
    // Storage may be disabled or contain an older, invalid value.
  }
  return {
    requestsPerPage: Number.isInteger(saved?.requestsPerPage) && saved.requestsPerPage >= 1 && saved.requestsPerPage <= 100
      ? saved.requestsPerPage : defaultPreferences.requestsPerPage,
    showRequestPreviews: typeof saved?.showRequestPreviews === 'boolean' ? saved.showRequestPreviews : true,
    showOfflineNodes: typeof saved?.showOfflineNodes === 'boolean' ? saved.showOfflineNodes : true,
  }
}
