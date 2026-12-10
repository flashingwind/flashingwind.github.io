// Googleドライブの写真フォルダ最新12枚を public/works-photos/ へ取り込み、
// Firestore の source=google-photos の works を差し替える。
// 認証: Drive は既存の Google OAuth シークレット、Firestore は
// サービスアカウント鍵（FIREBASE_SERVICE_ACCOUNT にJSON文字列）。
import { createSign } from 'node:crypto'
import { mkdir, readdir, rm, writeFile } from 'node:fs/promises'
import path from 'node:path'

const GOOGLE_CLIENT_ID = process.env.GOOGLE_CLIENT_ID
const GOOGLE_CLIENT_SECRET = process.env.GOOGLE_CLIENT_SECRET
const GOOGLE_REFRESH_TOKEN = process.env.GOOGLE_REFRESH_TOKEN
const FIREBASE_SERVICE_ACCOUNT = process.env.FIREBASE_SERVICE_ACCOUNT
const DRIVE_FOLDER_ID = '1o7uFoVAIPvGgU9Bq7bLLmn_rBbiy249-'
const SYNC_COUNT = 12
const PHOTOS_DIR = path.join(process.cwd(), 'public', 'works-photos')
const SITE_BASE = 'https://flashingwind.github.io/works-photos'

for (const [name, value] of Object.entries({
  GOOGLE_CLIENT_ID, GOOGLE_CLIENT_SECRET, GOOGLE_REFRESH_TOKEN, FIREBASE_SERVICE_ACCOUNT,
})) {
  if (!value) { console.error(`Missing ${name}`); process.exit(1) }
}
const serviceAccount = JSON.parse(FIREBASE_SERVICE_ACCOUNT)
const projectId = serviceAccount.project_id

async function getDriveToken() {
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: GOOGLE_CLIENT_ID,
      client_secret: GOOGLE_CLIENT_SECRET,
      refresh_token: GOOGLE_REFRESH_TOKEN,
      grant_type: 'refresh_token',
    }),
  })
  const data = await res.json()
  if (!data.access_token) throw new Error(`Drive token error: ${JSON.stringify(data)}`)
  return data.access_token
}

async function getFirestoreToken() {
  const now = Math.floor(Date.now() / 1000)
  const header = Buffer.from(JSON.stringify({ alg: 'RS256', typ: 'JWT' })).toString('base64url')
  const claims = Buffer.from(JSON.stringify({
    iss: serviceAccount.client_email,
    scope: 'https://www.googleapis.com/auth/datastore',
    aud: 'https://oauth2.googleapis.com/token',
    iat: now,
    exp: now + 3600,
  })).toString('base64url')
  const signer = createSign('RSA-SHA256')
  signer.update(`${header}.${claims}`)
  const jwt = `${header}.${claims}.${signer.sign(serviceAccount.private_key, 'base64url')}`
  const res = await fetch('https://oauth2.googleapis.com/token', {
    method: 'POST',
    headers: { 'Content-Type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      grant_type: 'urn:ietf:params:oauth:grant-type:jwt-bearer',
      assertion: jwt,
    }),
  })
  const data = await res.json()
  if (!data.access_token) throw new Error(`Firestore token error: ${JSON.stringify(data)}`)
  return data.access_token
}

async function fetchDrivePhotos(accessToken) {
  const query = encodeURIComponent(
    `'${DRIVE_FOLDER_ID}' in parents and mimeType contains 'image/' and trashed = false`
  )
  const res = await fetch(
    `https://www.googleapis.com/drive/v3/files?q=${query}&pageSize=${SYNC_COUNT}&orderBy=createdTime desc&fields=files(id,name,mimeType,createdTime,imageMediaMetadata)`,
    { headers: { Authorization: `Bearer ${accessToken}` } }
  )
  const data = await res.json()
  if (data.error) throw new Error(`Drive error: ${JSON.stringify(data.error)}`)
  return data.files || []
}

function parseExif(meta) {
  if (!meta) return ''
  const lines = []
  if (meta.time) lines.push(meta.time)
  if (meta.cameraMake) lines.push(`${meta.cameraMake} ${meta.cameraModel || ''}`.trim())
  const specs = []
  if (meta.focalLength) specs.push(`${meta.focalLength}mm`)
  if (meta.aperture) specs.push(`f/${meta.aperture}`)
  if (meta.exposureTime) {
    const ss = meta.exposureTime < 1 ? `1/${Math.round(1 / meta.exposureTime)}` : `${meta.exposureTime}`
    specs.push(`${ss}s`)
  }
  if (meta.isoSpeed) specs.push(`ISO${meta.isoSpeed}`)
  if (specs.length) lines.push(specs.join(' '))
  return lines.join('\n')
}

const firestoreBase = `https://firestore.googleapis.com/v1/projects/${projectId}/databases/(default)/documents`

async function firestore(token, method, urlPath, body) {
  const res = await fetch(`${firestoreBase}${urlPath}`, {
    method,
    headers: { Authorization: `Bearer ${token}`, 'Content-Type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
  })
  if (!res.ok) throw new Error(`Firestore ${method} ${urlPath}: ${res.status} ${await res.text()}`)
  return res.status === 204 ? null : res.json()
}

function fieldValue(v) {
  if (v === null || v === undefined) return { nullValue: null }
  if (typeof v === 'boolean') return { booleanValue: v }
  if (Array.isArray(v)) return { arrayValue: { values: v.map(fieldValue) } }
  return { stringValue: String(v) }
}

async function main() {
  console.log('Google Drive から写真を取得中...')
  const driveToken = await getDriveToken()
  const files = await fetchDrivePhotos(driveToken)
  console.log(`${files.length} 枚取得`)
  if (files.length === 0) { console.log('新しい写真なし'); return }

  await mkdir(PHOTOS_DIR, { recursive: true })
  const keep = new Set()
  const photos = []
  for (const file of files) {
    const ext = file.mimeType === 'image/png' ? 'png' : 'jpg'
    const name = `${file.id}.${ext}`
    keep.add(name)
    const res = await fetch(`https://www.googleapis.com/drive/v3/files/${file.id}?alt=media`, {
      headers: { Authorization: `Bearer ${driveToken}` },
    })
    if (!res.ok) throw new Error(`Drive download failed: ${res.status}`)
    await writeFile(path.join(PHOTOS_DIR, name), Buffer.from(await res.arrayBuffer()))
    photos.push({
      file,
      url: `${SITE_BASE}/${name}`,
      description: parseExif(file.imageMediaMetadata),
      publishedAt: file.createdTime
        ? new Date(file.createdTime).toISOString().slice(0, 10)
        : new Date().toISOString().slice(0, 10),
    })
    console.log(`取得: ${file.name}`)
  }
  for (const existing of await readdir(PHOTOS_DIR)) {
    if (!keep.has(existing)) await rm(path.join(PHOTOS_DIR, existing))
  }

  const fsToken = await getFirestoreToken()
  const list = await firestore(fsToken, 'GET', '/works?pageSize=200')
  const existingPhotos = (list.documents || []).filter(
    d => d.fields?.source?.stringValue === 'google-photos'
  )
  const publishedByName = {}
  for (const d of existingPhotos) {
    const url = d.fields?.thumbnail_url?.stringValue || ''
    publishedByName[path.basename(url)] = d.fields?.published?.booleanValue ?? true
  }
  for (const d of existingPhotos) {
    await firestore(fsToken, 'DELETE', `/${d.name.split('/documents/')[1]}`)
  }
  for (const photo of photos) {
    const name = path.basename(photo.url)
    const fields = {
      title: '',
      description: photo.description,
      thumbnail_url: photo.url,
      original_url: photo.url,
      tweet_url: null,
      tags: ['Photography'],
      urls: [],
      published_at: photo.publishedAt,
      source: 'google-photos',
      published: publishedByName[name] ?? true,
    }
    await firestore(fsToken, 'POST', '/works', {
      fields: Object.fromEntries(Object.entries(fields).map(([k, v]) => [k, fieldValue(v)])),
    })
    console.log(`登録完了: ${photo.file.name}`)
  }
  console.log('同期完了')
}

main().catch(e => { console.error(e); process.exit(1) })
