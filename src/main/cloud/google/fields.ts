export const FILE_FIELDS = [
  'id', 'name', 'parents', 'size', 'md5Checksum', 'mimeType',
  'modifiedTime', 'createdTime', 'thumbnailLink', 'trashed',
  'imageMediaMetadata(width,height,cameraMake,cameraModel,time,location,rotation,isoSpeed,exposureTime,focalLength,aperture)',
  'videoMediaMetadata(width,height,durationMillis)'
].join(',')

export const LIST_FIELDS = `nextPageToken,files(${FILE_FIELDS})`
export const FOLDER_FIELDS = 'nextPageToken,files(id,name,parents)'
export const CHANGE_FIELDS = `nextPageToken,newStartPageToken,changes(fileId,removed,file(${FILE_FIELDS}))`
export const ABOUT_FIELDS = 'user(emailAddress,displayName,permissionId)'

export const FOLDER_MIME = 'application/vnd.google-apps.folder'

export const SCOPE_READONLY = 'https://www.googleapis.com/auth/drive.readonly'
export const SCOPE_FILE = 'https://www.googleapis.com/auth/drive.file'
export const SCOPE_FULL = 'https://www.googleapis.com/auth/drive'
