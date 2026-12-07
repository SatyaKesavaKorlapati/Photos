/** Placeholder stored in path columns of assets whose file lives only in the cloud. Never a real filesystem path. */
export const cloudPath = (connectionId: number, fileId: string): string => `cloud://${connectionId}/${fileId}`

export const isCloudPath = (p: string | null | undefined): boolean => !!p && p.startsWith('cloud://')

export function parseCloudPath(p: string): { connectionId: number; fileId: string } | null {
  const m = /^cloud:\/\/(\d+)\/(.+)$/.exec(p)
  return m ? { connectionId: Number(m[1]), fileId: m[2] } : null
}
