// Notifications for the App Store / Google Play app: Apple's push service (APNs) for the iPhone app and
// Firebase Cloud Messaging (FCM) for the Android app. Each send says whether the notification went out,
// whether the device is gone for good (so its token can be dropped), or whether it failed this time.
//
// Secrets: APNS_KEY_ID, APNS_TEAM_ID, APNS_PRIVATE_KEY (the .p8 file's text), APNS_TOPIC (bundle id);
// FCM_SERVICE_ACCOUNT (the Firebase service account JSON).

export type NativePayload = { title: string; body: string; url: string; tag: string }
export type Result = 'sent' | 'gone' | 'failed'

const encoder = new TextEncoder()

function b64url(data: string | ArrayBuffer) {
  const bytes = typeof data === 'string' ? encoder.encode(data) : new Uint8Array(data)
  let text = ''
  for (const b of bytes) text += String.fromCharCode(b)
  return btoa(text).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '')
}

function pemBytes(pem: string) {
  const base64 = pem.replace(/-----[^-]+-----/g, '').replace(/\\n|\s/g, '')
  return Uint8Array.from(atob(base64), (c) => c.charCodeAt(0))
}

// Apple ------------------------------------------------------------------------------------------

const APNS_HOSTS = { production: 'api.push.apple.com', sandbox: 'api.sandbox.push.apple.com' }
let apnsJwt: { token: string; madeAt: number } | null = null

// Apple wants a fresh signed token at most once every 20 minutes and accepts it for an hour.
async function apnsToken() {
  if (apnsJwt && Date.now() - apnsJwt.madeAt < 40 * 60_000) return apnsJwt.token
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemBytes(Deno.env.get('APNS_PRIVATE_KEY')!),
    { name: 'ECDSA', namedCurve: 'P-256' },
    false,
    ['sign'],
  )
  const head = b64url(JSON.stringify({ alg: 'ES256', kid: Deno.env.get('APNS_KEY_ID') }))
  const claims = b64url(JSON.stringify({ iss: Deno.env.get('APNS_TEAM_ID'), iat: Math.floor(Date.now() / 1000) }))
  const signature = await crypto.subtle.sign({ name: 'ECDSA', hash: 'SHA-256' }, key, encoder.encode(`${head}.${claims}`))
  apnsJwt = { token: `${head}.${claims}.${b64url(signature)}`, madeAt: Date.now() }
  return apnsJwt.token
}

async function apnsPost(host: string, token: string, body: string, tag: string) {
  const res = await fetch(`https://${host}/3/device/${token}`, {
    method: 'POST',
    headers: {
      authorization: `bearer ${await apnsToken()}`,
      'apns-topic': Deno.env.get('APNS_TOPIC') ?? 'app.usday',
      'apns-push-type': 'alert',
      'apns-priority': '10',
      'apns-expiration': String(Math.floor(Date.now() / 1000) + 12 * 3600),
      // Like the web notification's tag: a newer one about the same thing replaces the older one.
      'apns-collapse-id': tag.slice(0, 64),
    },
    body,
  })
  const reason = res.ok ? '' : ((await res.json().catch(() => ({}))) as { reason?: string }).reason ?? ''
  return { status: res.status, reason }
}

export async function sendApns(token: string, payload: NativePayload, badge: number): Promise<Result> {
  if (!Deno.env.get('APNS_PRIVATE_KEY')) return 'failed'
  const body = JSON.stringify({
    aps: { alert: { title: payload.title, body: payload.body }, sound: 'default', badge },
    url: payload.url,
  })
  // App Store and TestFlight apps use Apple's production service; an app run from Xcode uses the
  // sandbox, whose tokens production calls "BadDeviceToken".
  let res = await apnsPost(APNS_HOSTS.production, token, body, payload.tag)
  if (res.status === 400 && res.reason === 'BadDeviceToken') {
    res = await apnsPost(APNS_HOSTS.sandbox, token, body, payload.tag)
  }
  if (res.status === 200) return 'sent'
  if (res.status === 410 || res.reason === 'BadDeviceToken' || res.reason === 'Unregistered') return 'gone'
  console.error('apns failed', res.status, res.reason)
  return 'failed'
}

// Google -----------------------------------------------------------------------------------------

type ServiceAccount = { project_id: string; client_email: string; private_key: string }
let fcmAccess: { token: string; until: number } | null = null

function serviceAccount(): ServiceAccount | null {
  const raw = Deno.env.get('FCM_SERVICE_ACCOUNT')
  return raw ? JSON.parse(raw) : null
}

async function fcmToken(sa: ServiceAccount) {
  if (fcmAccess && Date.now() < fcmAccess.until) return fcmAccess.token
  const now = Math.floor(Date.now() / 1000)
  const key = await crypto.subtle.importKey(
    'pkcs8',
    pemBytes(sa.private_key),
    { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' },
    false,
    ['sign'],
  )
  const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))
  const claims = b64url(
    JSON.stringify({
      iss: sa.client_email,
      scope: 'https://www.googleapis.com/auth/firebase.messaging',
      aud: 'https://oauth2.googleapis.com/token',
      iat: now,
      exp: now + 3600,
    }),
  )
  const signature = await crypto.subtle.sign('RSASSA-PKCS1-v1_5', key, encoder.encode(`${head}.${claims}`))
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: `${head}.${claims}.${b64url(signature)}`,
    }),
  })
  const data = await res.json()
  if (!data.access_token) throw new Error(`fcm auth: ${JSON.stringify(data)}`)
  fcmAccess = { token: data.access_token, until: Date.now() + 50 * 60_000 }
  return fcmAccess.token
}

export async function sendFcm(token: string, payload: NativePayload, badge: number): Promise<Result> {
  const sa = serviceAccount()
  if (!sa) return 'failed'
  const res = await fetch(`https://fcm.googleapis.com/v1/projects/${sa.project_id}/messages:send`, {
    method: 'POST',
    headers: { authorization: `Bearer ${await fcmToken(sa)}`, 'content-type': 'application/json' },
    body: JSON.stringify({
      message: {
        token,
        notification: { title: payload.title, body: payload.body },
        data: { url: payload.url, tag: payload.tag },
        android: {
          priority: 'high',
          ttl: '43200s',
          notification: {
            channel_id: 'usday',
            tag: payload.tag,
            icon: 'ic_stat_usday',
            color: '#8E1F33',
            default_sound: true,
            notification_count: badge,
          },
        },
      },
    }),
  })
  if (res.ok) return 'sent'
  const err = (await res.json().catch(() => ({}))) as {
    error?: { message?: string; details?: { errorCode?: string }[] }
  }
  const code = err.error?.details?.find((d) => d.errorCode)?.errorCode
  // Only a device Google says is gone is dropped; a setup mistake (a wrong project, say) must not
  // wipe everyone's tokens.
  if (code === 'UNREGISTERED' || (res.status === 400 && /registration token/i.test(err.error?.message ?? ''))) {
    return 'gone'
  }
  console.error('fcm failed', res.status, JSON.stringify(err))
  return 'failed'
}
