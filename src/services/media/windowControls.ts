// The detached Playground is a separate document on the same application origin.
export const mediaStopKey = 'luczor.playground.media-stopped'
export const mediaIdentityKey = 'luczor.playground.media-identity'

export function publishMediaStop(stopped: boolean): void {
  try {
    window.localStorage.setItem(mediaStopKey, String(stopped))
  } catch {
    // A disabled storage area makes live inputs unavailable in the detached window.
  }
}

export function announceMediaIdentityChange(): void {
  try {
    window.localStorage.setItem(mediaIdentityKey, crypto.randomUUID())
  } catch {
    // The main window already clears its files when the account changes.
  }
}

export function detachedMediaStopped(): boolean {
  try {
    return window.localStorage.getItem(mediaStopKey) !== 'false'
  } catch {
    return true
  }
}
