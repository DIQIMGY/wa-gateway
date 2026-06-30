import express from 'express'
import cors from 'cors'
import QRCode from 'qrcode'
import pino from 'pino'
import { existsSync, mkdirSync, rmSync } from 'fs'
import {
  makeWASocket,
  useMultiFileAuthState,
  DisconnectReason,
  fetchLatestBaileysVersion
} from '@whiskeysockets/baileys'

const app = express()
app.use(express.json())
app.use(cors())

const PORT = process.env.PORT || 3001
const SESSION_DIR = './wa-session'

// Logger minimal (tidak spam di terminal)
const logger = pino({ level: 'silent' })

let sock = null
let isReady = false
let qrCodeString = null
let isConnecting = false

if (!existsSync(SESSION_DIR)) mkdirSync(SESSION_DIR)

// ===== INISIALISASI BAILEYS =====
async function connectWA() {
  if (isConnecting) return
  isConnecting = true

  try {
    const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR)

    let version
    try {
      const result = await fetchLatestBaileysVersion()
      version = result.version
      console.log('📡 Versi Baileys terbaru:', version.join('.'))
    } catch (e) {
      version = [2, 3000, 1023454106]
      console.warn('⚠️ Gagal ambil versi terbaru, pakai versi fallback:', version.join('.'))
    }

    sock = makeWASocket({
      version,
      auth: state,
      logger,
      browser: ['Absensi Sekolah', 'Chrome', '1.0.0'],
      connectTimeoutMs: 30000,
      keepAliveIntervalMs: 30000,
      retryRequestDelayMs: 2000,
    })

    // Event: QR Code & Connection
    sock.ev.on('connection.update', async (update) => {
      const { connection, lastDisconnect, qr } = update

      if (qr) {
        qrCodeString = qr
        isReady = false
        isConnecting = false
        console.log('\n📱 QR Code siap! Buka http://localhost:' + PORT + '/qr untuk scan\n')
      }

      if (connection === 'open') {
        isReady = true
        isConnecting = false
        qrCodeString = null
        console.log('✅ WhatsApp terhubung! Siap kirim pesan.')
      }

      if (connection === 'close') {
        isReady = false
        isConnecting = false
        const statusCode = lastDisconnect?.error?.output?.statusCode
        const shouldReconnect = statusCode !== DisconnectReason.loggedOut

        console.log('❌ Koneksi terputus. Status:', statusCode, '| Reconnect:', shouldReconnect)

        if (shouldReconnect) {
          console.log('🔄 Mencoba reconnect dalam 3 detik...')
          setTimeout(connectWA, 3000)
        } else {
          console.log('⚠️  Session logout! Hapus session via http://localhost:' + PORT + '/logout lalu restart.')
        }
      }
    })

    // Simpan credentials setiap update
    sock.ev.on('creds.update', saveCreds)

  } catch (err) {
    isConnecting = false
    console.error('❌ Error saat connectWA:', err.message)
    console.log('🔄 Retry dalam 5 detik...')
    setTimeout(connectWA, 5000)
  }
}

// ===== FORMAT NOMOR =====
function formatNomor(nomor) {
  let n = nomor.toString().replace(/\D/g, '')
  if (n.startsWith('0')) n = '62' + n.substring(1)
  else if (!n.startsWith('62')) n = '62' + n
  return n + '@s.whatsapp.net'
}

// ===== ROUTES =====

// Status
app.get('/status', (req, res) => {
  res.json({
    ready: isReady,
    connecting: isConnecting,
    hasQR: !!qrCodeString,
    message: isReady ? 'WhatsApp terhubung' : (qrCodeString ? 'Menunggu scan QR' : (isConnecting ? 'Sedang konek...' : 'Belum terhubung'))
  })
})

// QR Code di browser
app.get('/qr', async (req, res) => {
  if (isReady) {
    return res.send(`
      <html><body style="text-align:center;font-family:sans-serif;padding:40px;background:#f0f4f8">
        <h2 style="color:#25D366">✅ WhatsApp sudah terhubung!</h2>
        <p>Gateway siap mengirim pesan.</p>
        <p><a href="/status">Cek Status JSON</a></p>
      </body></html>
    `)
  }

  if (!qrCodeString) {
    return res.send(`
      <html><body style="text-align:center;font-family:sans-serif;padding:40px;background:#f0f4f8">
        <h2>⏳ Menunggu QR Code...</h2>
        <p>Server sedang inisialisasi. Halaman refresh otomatis.</p>
        <p style="color:#999;font-size:12px">Jika lama, coba <a href="/logout">logout</a> lalu <a href="/qr">refresh</a></p>
        <script>setTimeout(()=>location.reload(), 3000)</script>
      </body></html>
    `)
  }

  try {
    const qrImage = await QRCode.toDataURL(qrCodeString)
    res.send(`
      <html><body style="text-align:center;font-family:sans-serif;padding:40px;background:#f0f4f8">
        <h2>📱 Scan QR Code dengan WhatsApp</h2>
        <img src="${qrImage}" style="width:300px;height:300px;border-radius:12px;box-shadow:0 4px 20px rgba(0,0,0,0.15)" />
        <p style="color:#555">WhatsApp → <b>Perangkat Tertaut</b> → <b>Tautkan Perangkat</b></p>
        <p style="color:#999;font-size:12px">Halaman refresh otomatis setiap 5 detik | <a href="/logout">Logout/Reset Session</a></p>
        <script>setTimeout(()=>location.reload(), 5000)</script>
      </body></html>
    `)
  } catch (e) {
    res.send('<h2>Error generate QR: ' + e.message + '</h2>')
  }
})

// QR Code as JSON (untuk frontend React)
app.get('/qr-json', async (req, res) => {
  if (isReady) return res.json({ status: 'connected', qr: null })
  if (!qrCodeString) return res.json({ status: 'waiting', qr: null })

  try {
    const qrImage = await QRCode.toDataURL(qrCodeString)
    res.json({ status: 'qr', qr: qrImage })
  } catch (e) {
    res.status(500).json({ status: 'error', message: e.message })
  }
})

// Logout & hapus session (untuk scan ulang)
app.post('/logout', async (req, res) => {
  try {
    if (sock) {
      try { await sock.logout() } catch (_) {}
      try { sock.end() } catch (_) {}
      sock = null
    }
    isReady = false
    qrCodeString = null
    isConnecting = false

    // Hapus folder session
    if (existsSync(SESSION_DIR)) {
      rmSync(SESSION_DIR, { recursive: true, force: true })
      mkdirSync(SESSION_DIR)
    }

    console.log('🗑️ Session dihapus. Restart koneksi...')
    setTimeout(connectWA, 1000)
    res.json({ success: true, message: 'Session dihapus. QR Code baru akan muncul.' })
  } catch (e) {
    res.status(500).json({ success: false, message: e.message })
  }
})

// GET logout (bisa dari browser langsung)
app.get('/logout', async (req, res) => {
  try {
    if (sock) {
      try { await sock.logout() } catch (_) {}
      try { sock.end() } catch (_) {}
      sock = null
    }
    isReady = false
    qrCodeString = null
    isConnecting = false

    if (existsSync(SESSION_DIR)) {
      rmSync(SESSION_DIR, { recursive: true, force: true })
      mkdirSync(SESSION_DIR)
    }

    console.log('🗑️ Session dihapus via browser. Restart koneksi...')
    setTimeout(connectWA, 1000)
    res.redirect('/qr')
  } catch (e) {
    res.send('<h2>Error logout: ' + e.message + '</h2>')
  }
})

// Kirim 1 pesan
app.post('/send', async (req, res) => {
  const { nomor, pesan } = req.body
  if (!nomor || !pesan) return res.status(400).json({ success: false, message: 'nomor dan pesan wajib diisi' })
  if (!isReady) return res.status(503).json({ success: false, message: 'WhatsApp belum terhubung. Cek /status atau scan QR di /qr' })

  try {
    const jid = formatNomor(nomor)
    await sock.sendMessage(jid, { text: pesan })
    console.log(`✅ Terkirim ke ${nomor}`)
    res.json({ success: true, message: 'Pesan berhasil dikirim' })
  } catch (error) {
    console.error(`❌ Gagal ke ${nomor}:`, error.message)
    res.status(500).json({ success: false, message: error.message })
  }
})

// Kirim bulk pesan (notif pulang sekolah)
app.post('/send-bulk', async (req, res) => {
  const { messages } = req.body
  if (!messages || !Array.isArray(messages)) return res.status(400).json({ success: false, message: 'messages harus array' })
  if (!isReady) return res.status(503).json({ success: false, message: 'WhatsApp belum terhubung' })

  const results = []
  for (const item of messages) {
    try {
      const jid = formatNomor(item.nomor)
      await sock.sendMessage(jid, { text: item.pesan })
      results.push({ nomor: item.nomor, success: true })
      console.log(`✅ Terkirim ke ${item.nomor}`)
      await new Promise(r => setTimeout(r, 1500))
    } catch (error) {
      results.push({ nomor: item.nomor, success: false, error: error.message })
      console.error(`❌ Gagal ke ${item.nomor}:`, error.message)
    }
  }

  const berhasil = results.filter(r => r.success).length
  console.log(`📊 Bulk selesai: ${berhasil}/${messages.length} terkirim`)
  res.json({ success: true, message: `${berhasil}/${messages.length} pesan terkirim`, results })
})

// Kirim bulk pesan + gambar (notif libur dengan foto banner)
app.post('/send-bulk-image', async (req, res) => {
  const { messages, imageUrl, caption } = req.body
  if (!messages || !Array.isArray(messages)) return res.status(400).json({ success: false, message: 'messages harus array' })
  if (!isReady) return res.status(503).json({ success: false, message: 'WhatsApp belum terhubung' })

  // Download gambar sekali saja
  let imageBuffer = null
  if (imageUrl) {
    try {
      const axios = (await import('axios')).default
      const response = await axios.get(imageUrl, { responseType: 'arraybuffer', timeout: 15000 })
      imageBuffer = Buffer.from(response.data)
      console.log(`🖼️ Gambar berhasil diunduh dari ${imageUrl}`)
    } catch (e) {
      console.warn(`⚠️ Gagal unduh gambar: ${e.message}. Kirim teks saja.`)
    }
  }

  const results = []
  for (const item of messages) {
    try {
      const jid = formatNomor(item.nomor)
      const pesanFinal = item.pesan || caption || ''

      if (imageBuffer) {
        await sock.sendMessage(jid, {
          image: imageBuffer,
          caption: pesanFinal,
          mimetype: 'image/jpeg',
        })
      } else {
        await sock.sendMessage(jid, { text: pesanFinal })
      }

      results.push({ nomor: item.nomor, success: true })
      console.log(`✅ Terkirim ke ${item.nomor}`)
      await new Promise(r => setTimeout(r, 1500))
    } catch (error) {
      results.push({ nomor: item.nomor, success: false, error: error.message })
      console.error(`❌ Gagal ke ${item.nomor}:`, error.message)
    }
  }

  const berhasil = results.filter(r => r.success).length
  console.log(`📊 Bulk image selesai: ${berhasil}/${messages.length} terkirim`)
  res.json({ success: true, message: `${berhasil}/${messages.length} pesan terkirim`, results })
})

// Start
app.listen(PORT, () => {
  console.log(`\n🚀 WA Gateway (Baileys) berjalan di http://localhost:${PORT}`)
  console.log(`📱 Scan QR   : http://localhost:${PORT}/qr`)
  console.log(`📊 Status    : http://localhost:${PORT}/status`)
  console.log(`🗑️  Logout    : http://localhost:${PORT}/logout\n`)
  connectWA()
})
