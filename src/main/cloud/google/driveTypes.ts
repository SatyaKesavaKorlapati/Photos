export interface DriveFile {
  id: string
  name: string
  parents?: string[]
  size?: string
  md5Checksum?: string
  mimeType: string
  modifiedTime?: string
  createdTime?: string
  thumbnailLink?: string
  trashed?: boolean
  imageMediaMetadata?: {
    width?: number
    height?: number
    cameraMake?: string
    cameraModel?: string
    time?: string
    location?: { latitude?: number; longitude?: number; altitude?: number }
    rotation?: number
    isoSpeed?: number
    exposureTime?: number
    focalLength?: number
    aperture?: number
  }
  videoMediaMetadata?: { width?: number; height?: number; durationMillis?: string }
}

export interface DriveList {
  nextPageToken?: string
  files: DriveFile[]
}

export interface DriveChangeList {
  nextPageToken?: string
  newStartPageToken?: string
  changes: { fileId: string; removed?: boolean; file?: DriveFile }[]
}

export interface DriveAbout {
  user: { emailAddress: string; displayName?: string; permissionId: string }
}
