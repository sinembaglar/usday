import { Capacitor } from '@capacitor/core'
import { PushNotifications } from '@capacitor/push-notifications'
import { supabase } from './supabase'
import { isNative } from './native'
import { t } from './i18n'
import { rememberLink } from './updates'

const PUBLIC_KEY = import.meta.env.VITE_VAPID_PUBLIC_KEY

// The store app always can (Apple / Google deliver); a browser needs web push.
export const pushSupported = () =>
  isNative || ('serviceWorker' in navigator && 'PushManager' in window && 'Notification' in window)

// --- Phone app (App Store / Google Play): Apple or Google delivers the notifications ---------------

const platform = Capacitor.getPlatform()
let deviceToken = null // this phone's token, once Apple / Google gave it
let tokenWaiter = null // { resolve, reject } while register() is under way

if (isNative) {
  PushNotifications.addListener('registration', ({ value }) => {
    deviceToken = value
    tokenWaiter?.resolve(value)
  })
  PushNotifications.addListener('registrationError', ({ error }) => tokenWaiter?.reject(new Error(error)))
  // A tapped notification opens what it is about, like the web one: Home listens for this; on a cold
  // start the link is kept until Home reads it.
  PushNotifications.addListener('pushNotificationActionPerformed', ({ notification }) => {
    const url = notification.data?.url
    if (!url) return
    rememberLink(url)
    window.dispatchEvent(new CustomEvent('usday:open', { detail: url }))
  })
}

// 'default' | 'granted' | 'denied', like the browser's Notification.permission.
export async function nativePermission() {
  const { receive } = await PushNotifications.checkPermissions()
  return receive === 'granted' ? 'granted' : receive === 'denied' ? 'denied' : 'default'
}

// Gets this phone's token from Apple / Google and stores it for the signed-in person.
async function registerDevice() {
  if (platform === 'android') {
    // Android shows notifications in a channel the person can tune in the phone's settings.
    await PushNotifications.createChannel({
      id: 'usday',
      name: t('Planlar ve mesajlar', 'Plans and messages'),
      importance: 4,
    }).catch(() => {})
  }
  const token = new Promise((resolve, reject) => {
    tokenWaiter = { resolve, reject }
    setTimeout(() => reject(new Error('push registration timed out')), 20000)
  })
  await PushNotifications.register()
  const value = await token.finally(() => (tokenWaiter = null))
  const { error } = await supabase.rpc('save_device_token', { token: value, platform })
  if (error) throw error
}

// After sign-in: if notifications are allowed, make sure this phone is on the signed-in account
// (tokens change now and then, and a phone can move between accounts).
export async function startNativePush() {
  if (isNative && (await nativePermission()) === 'granted') await registerDevice()
}

async function enableNativePush() {
  let { receive } = await PushNotifications.checkPermissions()
  if (receive !== 'granted' && receive !== 'denied') ({ receive } = await PushNotifications.requestPermissions())
  if (receive !== 'granted') return receive === 'denied' ? 'denied' : 'default'
  await registerDevice()
  return 'granted'
}

// On sign-out: this device stops getting the account's notifications.
export async function forgetThisDevice() {
  try {
    let endpoint = null
    if (isNative) endpoint = deviceToken && `${platform}:${deviceToken}`
    else if ('serviceWorker' in navigator) {
      const registration = await navigator.serviceWorker.getRegistration()
      endpoint = (await registration?.pushManager?.getSubscription())?.endpoint ?? null
    }
    if (endpoint) await supabase.from('push_subscriptions').delete().eq('endpoint', endpoint)
  } catch {
    // signing out matters more
  }
}

// --- Browser and home-screen version: web push -----------------------------------------------------

export const isIos = () => /iPhone|iPad|iPod/.test(navigator.userAgent)

export const isStandalone = () =>
  window.matchMedia('(display-mode: standalone)').matches || window.navigator.standalone === true

function keyBytes(base64) {
  const padded = (base64 + '='.repeat((4 - (base64.length % 4)) % 4)).replace(/-/g, '+').replace(/_/g, '/')
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0))
}

export function registerServiceWorker() {
  if ('serviceWorker' in navigator) navigator.serviceWorker.register('/sw.js').catch(() => {})
}

// Asks for permission when needed (must run from a tap on iOS) and stores this device.
export async function enablePush() {
  if (isNative) return enableNativePush()
  const permission = Notification.permission === 'granted' ? 'granted' : await Notification.requestPermission()
  if (permission !== 'granted') return permission

  const registration = await navigator.serviceWorker.ready
  const subscription =
    (await registration.pushManager.getSubscription()) ??
    (await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: keyBytes(PUBLIC_KEY) }))

  const { endpoint, keys } = subscription.toJSON()
  const { error } = await supabase.rpc('save_push_subscription', { endpoint, p256dh: keys.p256dh, auth: keys.auth })
  if (error) throw error
  return permission
}

export function notifyPartner(eventId) {
  return supabase.functions.invoke('notify', { body: { event_id: eventId } }).catch(() => {})
}

export function notifyWish(wishId) {
  return supabase.functions.invoke('notify', { body: { wish_id: wishId } }).catch(() => {})
}

export function notifyAnswer(eventId) {
  return supabase.functions.invoke('notify', { body: { response_event_id: eventId } }).catch(() => {})
}

// Sends a test notification to all of my devices; returns how many it reached.
export async function sendTestPush() {
  const { data, error } = await supabase.functions.invoke('notify', { body: { test: true } })
  if (error) throw error
  return data.sent
}

export function notifyReaction(eventId, emoji) {
  return supabase.functions.invoke('notify', { body: { reaction_event_id: eventId, emoji } }).catch(() => {})
}
