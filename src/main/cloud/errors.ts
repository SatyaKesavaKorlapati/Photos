import type { CloudErrorCode } from '../../shared/cloudContract'

export class CloudError extends Error {
  constructor(
    readonly code: CloudErrorCode,
    message?: string,
    readonly status?: number
  ) {
    super(message ?? code)
    this.name = 'CloudError'
  }

  /** Errors that pause the queue rather than spending a retry. */
  get pausesQueue(): boolean {
    return this.code === 'E_OFFLINE' || this.code === 'E_QUOTA_EXCEEDED' || this.code === 'E_REAUTH_REQUIRED'
  }

  get retryable(): boolean {
    return this.code === 'E_OFFLINE' || this.code === 'E_QUOTA_EXCEEDED' || this.code === 'E_INTERRUPTED' || this.code === 'E_UNKNOWN'
  }
}

const NETWORK_CODES = new Set(['ENOTFOUND', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'EAI_AGAIN', 'ENETUNREACH', 'UND_ERR_CONNECT_TIMEOUT'])

export function toCloudError(e: unknown): CloudError {
  if (e instanceof CloudError) return e
  const err = e as { name?: string; code?: string; cause?: { code?: string }; message?: string }
  if (err?.name === 'AbortError') return new CloudError('E_INTERRUPTED', 'Transfer cancelled')
  const code = err?.code ?? err?.cause?.code
  if (code && NETWORK_CODES.has(code)) return new CloudError('E_OFFLINE', err.message)
  if (err?.message === 'fetch failed') return new CloudError('E_OFFLINE', 'Network request failed')
  return new CloudError('E_UNKNOWN', err?.message ?? String(e))
}

/** Maps a Drive HTTP failure (status + JSON error body) to the taxonomy. */
export function fromHttp(status: number, body: string): CloudError {
  let reason = ''
  let message = body.slice(0, 300)
  try {
    const j = JSON.parse(body) as { error?: { message?: string; errors?: { reason?: string }[] } | string; error_description?: string }
    if (typeof j.error === 'string') {
      reason = j.error
      message = j.error_description ?? j.error
    } else if (j.error) {
      reason = j.error.errors?.[0]?.reason ?? ''
      message = j.error.message ?? message
    }
  } catch { /* not JSON */ }
  if (reason === 'invalid_grant') return new CloudError('E_REAUTH_REQUIRED', message, status)
  if (status === 429 || reason === 'rateLimitExceeded' || reason === 'userRateLimitExceeded' || reason === 'dailyLimitExceeded') {
    return new CloudError('E_QUOTA_EXCEEDED', message, status)
  }
  if (status === 404) return new CloudError('E_NOT_FOUND', message, status)
  if (status === 401) return new CloudError('E_REAUTH_REQUIRED', message, status)
  if (status === 403) return new CloudError('E_FORBIDDEN', message, status)
  if (status >= 500) return new CloudError('E_UNKNOWN', message, status)
  return new CloudError('E_UNKNOWN', message, status)
}

export const ERROR_MESSAGES: Record<CloudErrorCode, string> = {
  E_OFFLINE: "You're offline. Queued.",
  E_REAUTH_REQUIRED: 'Reconnect account',
  E_SECURE_STORAGE_UNAVAILABLE: 'Secure storage is unavailable on this computer, so the account cannot be saved.',
  E_QUOTA_EXCEEDED: 'Slowing down to stay in limits',
  E_NOT_FOUND: 'This file is no longer in your Drive',
  E_FORBIDDEN: 'Grant access to this folder',
  E_CHECKSUM_MISMATCH: 'The cloud copy does not match this file',
  E_NO_CHECKSUM: 'The cloud copy has no checksum',
  E_RANGE_UNSUPPORTED: 'Streaming fallback in use',
  E_CACHE_FULL: 'Raise cache cap or unpin items',
  E_INTERRUPTED: 'Transfer interrupted',
  E_NO_CLIENT: 'Google sign-in is not configured on this computer',
  E_UNKNOWN: 'Something went wrong'
}
