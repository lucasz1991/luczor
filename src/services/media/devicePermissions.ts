import { invoke } from '@tauri-apps/api/core'
import { listen, type UnlistenFn } from '@tauri-apps/api/event'
import { ref, shallowRef } from 'vue'

export type DevicePermissionKind = 'camera' | 'microphone'
type PermissionDecision = 'prompt' | 'granted' | 'denied'
type Decisions = Record<DevicePermissionKind, PermissionDecision>
type PermissionChange = { kind: DevicePermissionKind; state: PermissionDecision }

export function useDevicePermissions(stopInput: (kind: DevicePermissionKind) => void) {
  const decisions = shallowRef<Decisions | null>(null)
  const forgetting = ref<DevicePermissionKind | null>(null)
  const error = ref('')
  let listening = false
  let unlisten: UnlistenFn | undefined
  let revision = 0

  function apply(next: Decisions) {
    if (decisions.value?.camera === 'granted' && next.camera !== 'granted') stopInput('camera')
    if (decisions.value?.microphone === 'granted' && next.microphone !== 'granted') stopInput('microphone')
    decisions.value = next
  }

  async function refresh() {
    if (!listening) return
    const attempt = ++revision
    try {
      const next = await invoke<Decisions>('media_permission_status')
      if (revision !== attempt) return
      apply(next)
      error.value = ''
    } catch {
      if (revision !== attempt) return
      decisions.value = null
      error.value = 'Die gespeicherten Gerätefreigaben konnten nicht gelesen werden.'
    }
  }

  async function forget(kind: DevicePermissionKind) {
    if (!listening || forgetting.value) return
    forgetting.value = kind
    error.value = ''
    stopInput(kind)
    ++revision
    try {
      await invoke<Decisions>('media_permission_forget', { kind })
      await refresh()
    } catch {
      if (listening) error.value = 'Die Gerätefreigabe konnte nicht zurückgesetzt werden.'
    } finally {
      forgetting.value = null
    }
  }

  async function observe() {
    listening = true
    try {
      const off = await listen<PermissionChange>('luczor://media-permission-changed', ({ payload }) => {
        if (!listening || !payload || (payload.kind !== 'camera' && payload.kind !== 'microphone')) return
        if (payload.state === 'prompt' || payload.state === 'denied') stopInput(payload.kind)
        void refresh()
      })
      if (!listening) {
        off()
        return
      }
      unlisten = off
    } catch {
      // Focus, an explicit refresh and each access attempt also refresh the native state.
    }
    await refresh()
  }

  function dispose() {
    listening = false
    ++revision
    unlisten?.()
    unlisten = undefined
  }

  return { decisions, forgetting, error, refresh, forget, observe, dispose }
}
