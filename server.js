import express from 'express'
import cors from 'cors'
import QRCode from 'qrcode'
import pino from 'pino'
import { existsSync, mkdirSync } from 'fs'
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

if (!existsSync(SESSION_DIR)) mkdirSync(SESSION_DIR)

// ===== INISIALISASI BAILEYS =====
async function connectWA() {
  const { state, saveCreds } = await useMultiFileAuthState(SESSION_DIR)
  const { version } = await fetchLatestBaileysVersion()

  sock = makeWASocket({
    version,
    auth: state,
    logger,
    browser: ['Absensi Sekolah', 'Chrome', '1.0.0'],
  })

  // Event: QR Code
  sock.ev.on('connection.update', async (update) => {
    const { connection, lastDisconnect, qr } = update

    if (qr) {
      qrCodeString = qr
      isReady = false
      console.log('\n📱 Scan QR Code di terminal atau buka http://localhost:' + PORT + '/qr\n')
    }

    if (connection === 'open') {
      isReady = true
      qrCodeString = null
      console.log('✅ WhatsApp terhubung! Siap kirim pesan.')
    }

    if (connection === 'close') {
      isReady = false
      const shouldReconnect = lastDisconnect?.error?.output?.statusCode !== DisconnectReason.loggedOut
      console.log('❌ Koneksi terputus. Reconnect:', shouldReconnect)
      if (shouldReconnect) {
        setTimeout(connectWA, 3000)
      } else {
        console.log('⚠️  Logged out! Hapus folder wa-session/ lalu restart server.')
      }
    }
  })

  // Simpan credentials setiap update
  sock.ev.on('creds.update', saveCreds)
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
  res.json({ ready: isReady, message: isReady ? 'WhatsApp terhubung' : 'Belum terhubung' })
})

// QR Code di browser
app.get('/qr', async (req, res) => {
  if (isReady) return res.send('<h2 style="font-family:sans-serif;text-align:center;padding:40px">✅ WhatsApp sudah terhubung!</h2>')
  if (!qrCodeString) return res.send('<h2 style="font-family:sans-serif;text-align:center;padding:40px">⏳ Menunggu QR... Refresh halaman ini.</h2><script>setTimeout(()=>location.reload(),3000)</script>')

  try {
    const qrImage = await QRCode.toDataURL(qrCodeString)
    res.send(`
      <html><body style="text-align:center;font-family:sans-serif;padding:40px;background:#f0f4f8">
        <h2>📱 Scan QR Code dengan WhatsApp</h2>
        <img src="${qrImage}" style="width:280px;height:280px;border-radius:12px;box-shadow:0 4px 20px rgba(0,0,0,0.15)" />
        <p style="color:#666">WhatsApp → Perangkat Tertaut → Tautkan Perangkat</p>
        <p style="color:#999;font-size:12px">Halaman refresh otomatis setiap 5 detik</p>
        <script>setTimeout(()=>location.reload(),5000)</script>
      </body></html>
    `)
  } catch (e) {
    res.send('<h2>Error generate QR</h2>')
  }
})

// Kirim 1 pesan
app.post('/send', async (req, res) => {
  const { nomor, pesan } = req.body
  if (!nomor || !pesan) return res.status(400).json({ success: false, message: 'nomor dan pesan wajib diisi' })
  if (!isReady) return res.status(503).json({ success: false, message: 'WhatsApp belum terhubung' })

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
      // Delay 1.5 detik antar pesan agar tidak kena spam filter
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
        // Kirim gambar + caption
        await sock.sendMessage(jid, {
          image: imageBuffer,
          caption: pesanFinal,
          mimetype: 'image/jpeg',
        })
      } else {
        // Fallback: kirim teks saja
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
  console.log(`🚀 WA Gateway (Baileys) berjalan di http://localhost:${PORT}`)
  console.log(`📱 Buka http://localhost:${PORT}/qr untuk scan QR Code`)
  connectWA()
})
