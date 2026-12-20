const ALLOWED_EXTENSIONS = new Set(['jpg', 'jpeg', 'png', 'webp', 'heic', 'heif', 'pdf'])

// The filename rules for files that reach Blob storage directly from the
// browser (services/fileChecks.js and the upload routes). Files are never
// uploaded through the backend itself any more, so there is no upload
// middleware here.
export function validateFilename(original) {
    if (original.length > 255)
        return 'Filename must not exceed 255 characters'
    if (original.includes('\0') || original.includes('%00'))
        return 'Filename contains invalid characters'
    if (/[\x00-\x1F]/.test(original))
        return 'Filename contains invalid characters'
    if (original.includes('/') || original.includes('\\'))
        return 'Filename contains invalid characters'
    const cleaned = original.replace(/[ ./\\]+$/, '').trim()
    if (!cleaned)
        return 'Filename is invalid'
    const parts = cleaned.split('.')
    if (parts.length < 2)
        return 'Filename must have an extension'
    if (parts.length > 2)
        return 'Filename must not have multiple extensions'
    const ext = parts[parts.length - 1].toLowerCase()
    if (!ext)
        return 'Filename must have an extension'
    if (!ALLOWED_EXTENSIONS.has(ext))
        return 'Only PDF and image files are accepted'
    return null
}
