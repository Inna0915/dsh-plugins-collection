import { stat } from 'node:fs/promises'

// Racy-clean guard: if a file was modified within the last 50ms, another write
// could land in the same filesystem timestamp tick with identical byte size.
// Marking such stamps unstable prevents stale caches in rapid-write bursts
// while keeping idle background polls 100% cache-hit.
const DEFAULT_RACY_WINDOW_MS = 50

export async function fileStamp(path, options = {}) {
  const racyWindowMs = options.racyWindowMs ?? DEFAULT_RACY_WINDOW_MS
  const nowMs = options.now ? options.now() : Date.now()
  try {
    const info = await stat(path, { bigint: true })
    const mtimeMs = Number(info.mtimeNs / 1_000_000n)
    const ctimeMs = Number(info.ctimeNs / 1_000_000n)
    const newestMs = Math.max(mtimeMs, ctimeMs)
    const stable = racyWindowMs <= 0 || (nowMs - newestMs >= racyWindowMs)
    return {
      exists: true,
      stamp: `${info.size}:${info.mtimeNs}:${info.ctimeNs}:${info.ino}`,
      stable,
      info
    }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') {
      return { exists: false, stamp: 'missing', stable: true, info: null }
    }
    throw error
  }
}

export async function sqliteStamp(databasePath, options = {}) {
  const [main, wal, journal] = await Promise.all([
    fileStamp(databasePath, options),
    fileStamp(`${databasePath}-wal`, options),
    fileStamp(`${databasePath}-journal`, options)
  ])
  return {
    exists: main.exists,
    stamp: `${main.stamp}|${wal.stamp}|${journal.stamp}`,
    stable: main.stable && wal.stable && !journal.exists,
    main
  }
}
