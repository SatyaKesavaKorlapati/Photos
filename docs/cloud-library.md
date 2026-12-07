# Cloud Library

Photos can browse, play and edit a library that lives in Google Drive without downloading it, and can free up local
disk space by removing originals that are verified to be safely in Drive. Libraries with no cloud connection behave
exactly as before: no badges, no extra menu items, no network calls.

All cloud I/O runs in the main process. The renderer talks to it only through the `cloud:*` IPC channels in
`src/shared/cloudContract.ts` and never sees a token.

## Setup

1. In Google Cloud Console, enable the Google Drive API and create an OAuth client of type **Desktop app**. Add your
   account as a test user on the consent screen.
2. Save the downloaded client file as `google-oauth-client.json` in the app's user-data folder
   (`%APPDATA%\Photos` on Windows), or point the `PHOTOS_GOOGLE_CLIENT` environment variable at it. The file is never
   read from, or written to, the repository.
3. Optional: set `cloud.quotaDailyCeiling` in `settings.json` to your project's "Queries per day" value. The default
   is 3,000 and the app never goes above it on its own.
4. Open **Settings → Cloud**, choose **Connect Google Drive**, sign in, and pick the folder that holds your photos.

Scopes: `drive.readonly`, plus `drive.file` only when the portable catalog is enabled. The broad `drive` scope is
never requested.

## How it fits together

| Module | Role |
|---|---|
| `cloud/provider.ts` | The `CloudProvider` interface every backend implements |
| `cloud/google/*` | Google Drive provider, OAuth (PKCE, loopback redirect), field lists |
| `cloud/mockProvider.ts` | In-memory provider with injectable faults, used by the tests |
| `cloud/quota.ts` | `QuotaGovernor`: token bucket (100 burst, 10/s) and the daily ceiling |
| `cloud/tokenStore.ts` | Tokens encrypted with Electron `safeStorage` under `userData/cloud-tokens/` |
| `cloud/sources.ts` | Which accounts hold each asset, in account-priority order |
| `cloud/service.ts` | Wires everything up; owns connections, polling and the provider cache |
| `services/indexer.ts` | Full and incremental indexing, Live Photo pairing, MD5 identity |
| `services/thumbnails.ts` | Zero-download thumbnails from pre-signed `thumbnailLink`s |
| `services/rangeProxy.ts` | HTTP Range streaming of cloud video through the `media://` protocol |
| `services/downloader.ts` | Verified, de-duplicated downloads into the cache |
| `services/cacheManager.ts` | Bounded LRU cache with pinning (Keep Offline) |
| `services/operationQueue.ts` | Persistent, offline-aware queue for downloads, verification and catalog sync |
| `services/offloadService.ts` | Free Up Space with four verification gates |
| `services/catalogSync.ts` | The portable `.photosapp/` catalog in Drive |
| `cloud/assetActions.ts` | Keep Offline, Remove Download, Verify, conflict resolution |

### Paths

An asset whose original is only in the cloud stores `cloud://{connectionId}/{fileId}` in its path columns.
`render.localFile(path, id)` resolves such a path by materializing the file into the cache, so the editor, exporter,
share sheet and depth pipeline work unchanged.

### States

| `cloud_state` | Meaning |
|---|---|
| `local_only` | Only on this computer (or a conflict settled with Keep Local) |
| `synced` | On this computer and in Drive with matching bytes |
| `cloud_only` | Only in Drive; opened through the cache |
| `missing` | Was in Drive, is gone now; the thumbnail and metadata are kept |
| `conflict` | Same file on both sides with different bytes |

## Adding another provider (OneDrive, S3, …)

The UI, schema and protocol layers only depend on `CloudProvider`, so a new backend needs no changes there.

1. Implement `CloudProvider` (`src/main/cloud/provider.ts`). The contract:
   - `listTree` yields pages of `RemoteFile` with `relativePath`, `size`, `md5` (or `null` when the backend has no
     content hash) and `thumbnailLink` when available.
   - `getStartPageToken` / `listChanges` give an incremental delta. A backend without a change feed can return
     everything as `changed` and rely on the indexer's idempotency.
   - `streamRange` must honour `start`/`end`; returning `200` for a ranged request is tolerated (the proxy slices it).
   - `downloadFile` streams to `destPath` and reports the MD5 it computed. Never buffer whole videos in memory.
   - `refreshThumbnailLinks` and `fetchThumbnail` may throw `E_FORBIDDEN` when unsupported; the app then falls back to
     a labelled placeholder until the original is cached.
   - Map failures to `CloudError` codes (`src/main/cloud/errors.ts`). `E_OFFLINE`, `E_QUOTA_EXCEEDED` and
     `E_REAUTH_REQUIRED` pause the queue instead of using up retries; `E_NOT_FOUND` makes reads fall back to the next
     account's copy.
2. Call `QuotaGovernor.acquire()` before every API request (`pace()` for pre-signed URLs that do not count toward the
   API quota).
3. Add the id to `CloudProviderId` in `cloudContract.ts` and construct the provider in `providerFor()` in
   `cloud/service.ts` based on `cloud_connections.provider`.
4. Store credentials only through `TokenStore`.
5. Run the provider-independent suites against it by swapping it in for `MockCloudProvider`.

Offload safety depends on content hashes. A backend that reports `md5: null` still works for browsing and streaming,
but its items are never offered by Free Up Space.

## Free Up Space

`offloadCandidates()` builds a plan and issues a confirmation token that is valid for five minutes and covers exactly
the reviewed items. `freeUpLocalSpace(ids, token)` then checks every file of each asset (original, edited copy, Live
Photo movie, `.AAE` and other sidecars) against a fresh `getMetadata` call:

1. The Drive copy exists and is not trashed.
2. Sizes match.
3. MD5 matches the local file; items whose Drive copy has no checksum are skipped.
4. A decodable JPEG thumbnail of at least 1 KB exists locally, so the grid keeps showing the item.

If any gate fails, that asset is kept and logged as a failed `FREE_LOCAL` operation. Files are first renamed to
`.photos-offload` and only unlinked once every file of the asset has been moved, so a failure rolls back cleanly. Rows
in `assets`, `albums`, `album_assets`, `edits` and favourites are never deleted; only the path columns and
`local_present` change. This is the only code path that deletes an original.

## Multiple accounts

The same photo in two Drive accounts is one asset with several rows in `cloud_asset_sources`. Reads use the
highest-priority account first (lower `cloud_connections.priority` wins) and fall through to the next account on
`E_NOT_FOUND` or `E_QUOTA_EXCEEDED`. Each fallback is logged. The Info panel's Storage card lists every account that
holds the item.

Conflicts (same file, different bytes) are shown in the Storage card and in the context menu:

- **Keep Local** marks the item `local_only` and remembers the Drive checksum it rejected, so re-indexing does not
  raise the same conflict again. A newer Drive version raises it again.
- **Keep Cloud** points the item at the Drive copy. The local file is left on disk untouched.

## Portable catalog

With the catalog enabled, each connection keeps a `.photosapp/` folder in the Drive root:

- `manifest.json`: written last and replaced atomically.
- `library.db`: assets keyed by Drive file id, albums, favourites, hidden state and edit recipes.
- `thumbs-xx.pack` (256 shards) and `sidecars-x.pack` (16 shards).

A second computer that connects the same Drive restores the full library from these files without downloading
originals. Merging rules: favourite, hidden and Keep Offline are OR-ed; empty text fields are filled from the other
side; the later edit wins; albums are unioned; deletions are never replicated. Rendered edits are machine-local; only
the recipe travels.

## Deviations from the build specification

- **Cache layout.** Cloud downloads share a single `Cache/cloud/{xx}/{fileId}/{name}` tree instead of separate
  per-variant directories. The original Drive file name is kept so external apps open it correctly.
- **Cache cap.** Cloud previews generated from cached originals live with the regular preview cache and are not
  counted against the cloud cache cap.
- **Thumbnails and sidecars in the catalog** are stored in shard packs rather than one file per asset, which keeps a
  full restore within a handful of API calls instead of thousands.
- **Re-import of an offloaded file.** Importing a folder that contains a file which was offloaded earlier ignores it
  rather than re-linking it. Use Keep Offline or Download Original to bring an item back.
- **Thumbnail requests** use pre-signed links, so they pass through `QuotaGovernor.pace()` (the burst limit) but do
  not count against the daily API budget.

## Tests

`npx vitest run` covers the following:

| Area | Covered |
|---|---|
| Live Photo pairing | `IMG_1234.HEIC/.MOV/.AAE`, `IMG_E1234` edits, unpaired movies, case-insensitive extensions |
| Checksums and backoff | Streaming MD5 of large files, jitter bounds, 32 s cap |
| Quota governor | Bucket refill, conserve mode, ceiling, local-midnight reset, pacing |
| Mock-provider integration | Thumbnail 403 refresh, 200-for-Range slicing, 401 mid-range retry at the same offset, multi-account fallback |
| Cache and queue | LRU and pinning, queue crash recovery with `.part` cleanup |
| Offload and catalog | Every offload gate (including a null `remote_md5`), catalog merge of two writers |
| Conflicts | Keep Local persists across re-index; Keep Cloud re-points the item |

## Manual acceptance (spec §21.3)

These need a real Drive account and are run by hand on the full library:

| # | Check | Status |
|---|---|---|
| A1 | Connect Drive on the existing library: index under 60 s, ≤10 API calls, no originals downloaded | Indexer test asserts ≤3 calls for a full run and zero downloads; to be timed on the real library |
| A2 | Scroll a cloud-only grid: thumbnails within 300 ms | Manual |
| A3 | Offload 10 GB of video: free space grows by the reported amount, grid and albums intact | Manual |
| A4 | Play an offloaded 4 GB `.MOV`: starts under 2 s, scrubbing to 90 % works, RSS under +200 MB | Range proxy streams without buffering; manual |
| A5 | Keep Offline on 50 items, then go offline: all open full-res | Manual |
| A6 | Fresh laptop: library browsable under 60 s, under 250 MB downloaded | Catalog restore test; manual timing |
| A7 | App open 3 hours, then play a video: no 401 | Token pre-refresh and 401 retry tested; manual |
| A8 | Delete a file from Drive: item shows `missing`, metadata kept | Indexer test; manual |
| A9 | Second Drive with overlapping photos: no duplicates, both sources in Info | Indexer and conflict tests; manual |
| A10 | No cloud connection: no change, no badges, no network calls | Verified by code audit: polling, queue and catalog work iterate connections only |
