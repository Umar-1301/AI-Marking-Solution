import { useEffect, useState } from 'react'

// Phones at any orientation and touch tablets (including 13-inch iPads in
// landscape) use the upload-focused interface. Match index.css exactly.
export const COMPACT_VIEW_QUERY = '(max-width: 640px), (max-width: 1400px) and (any-pointer: coarse)'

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
