import { useEffect, useState } from 'react'
import { COMPACT_VIEW_QUERY } from '../utils/viewQueries'

// True on phones and touch tablets (including 13-inch iPads in landscape):
// the upload-focused app, without Create Class, Feedback and Review. A narrow
// laptop window looks like the mobile app (MOBILE_LAYOUT_QUERY, index.css)
// but keeps every page, so this stays false there. See utils/viewQueries.js.
export default function useCompactView() {
  const [isCompact, setIsCompact] = useState(() => window.matchMedia(COMPACT_VIEW_QUERY).matches)

  useEffect(() => {
    const media = window.matchMedia(COMPACT_VIEW_QUERY)
    const update = () => setIsCompact(media.matches)
    media.addEventListener('change', update)
    return () => media.removeEventListener('change', update)
  }, [])

  return isCompact
}
