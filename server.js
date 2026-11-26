require('dotenv').config();
const fs = require('fs');
const path = require('path');
const express = require('express');
const nodemailer = require('nodemailer');
const cors = require('cors');
const { makeWASocket, useMultiFileAuthState, DisconnectReason } = require('@whiskeysockets/baileys');
const qrcode = require('qrcode-terminal');
const pino = require('pino');
const cron = require('node-cron');

const { initializeApp, cert } = require('firebase-admin/app');
const { getFirestore } = require('firebase-admin/firestore');

// 1. Inicializar Firebase Admin SDK
const serviceAccount = require('./serviceAccountKey.json');

initializeApp({
  credential: cert(serviceAccount)
});

const db = getFirestore();

const app = express();
app.use(cors());
app.use(express.json());

// ==========================================
// CONFIGURACIÓN DE NODEMAILER (CORREOS)
// ==========================================
const transporter = nodemailer.createTransport({
  host: 'smtp.gmail.com',
  port: 465,
  secure: true,
  auth: {
    user: process.env.EMAIL_USER || 'brayanyglenda@gmail.com',
    pass: process.env.EMAIL_PASS || 'kuri bwpj ndom dbpv'
  },
  tls: {
    rejectUnauthorized: false
  }
});

transporter.verify((error) => {
  if (error) {
    console.error('❌ Error en la conexión con el servidor SMTP:', error.message);
  } else {
    console.log('✅ Servidor de correo listo para enviar mensajes.');
  }
});

// ==========================================
// CONEXIÓN Y EVENTOS DE BAILEYS (WHATSAPP)
// ==========================================
let sock = null;
let whatsappConectado = false;
let reconexionProgramada = null;
const AUTH_DIR = path.join(__dirname, 'auth_info_baileys');

function programarReconexion(delayMs = 3000) {
  if (reconexionProgramada) {
    clearTimeout(reconexionProgramada);
  }
  reconexionProgramada = setTimeout(() => {
    reconexionProgramada = null;
    conectarWhatsApp().catch((err) => {
      console.error('❌ Error al intentar reconectar WhatsApp:', err);
      programarReconexion(5000);
    });
  }, delayMs);
}

async function conectarWhatsApp() {
  whatsappConectado = false;
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);

  sock = makeWASocket({
    auth: state,
    logger: pino({ level: 'info' }),
    printQRInTerminal: false
  });

  sock.ev.on('creds.update', saveCreds);

  sock.ev.on('connection.update', (update) => {
    const { connection, lastDisconnect, qr } = update;

    if (qr) {
      console.log('\n================================================--');
      console.log('📱 ESCANEA ESTE CÓDIGO QR CON TU WHATSAPP PARA VINCULAR:');
      qrcode.generate(qr, { small: true });
      console.log('================================================--\n');
    }

    if (connection === 'close') {
      whatsappConectado = false;

      const statusCode = lastDisconnect?.error?.output?.statusCode;
      const esLoggedOut = statusCode === DisconnectReason.loggedOut;

      console.log('❌ Conexión cerrada.', {
        statusCode,
        motivo: lastDisconnect?.error?.message || 'Sin detalle',
        reconectando: true
      });

      if (esLoggedOut) {
        console.log('⚠️ Sesión cerrada (loggedOut). Limpiando auth_info_baileys para generar un nuevo QR...');
        fs.rmSync(AUTH_DIR, { recursive: true, force: true });
        programarReconexion(2000);
      } else {
        programarReconexion(3000);
      }
    } else if (connection === 'open') {
      whatsappConectado = true;
      if (reconexionProgramada) {
        clearTimeout(reconexionProgramada);
        reconexionProgramada = null;
      }
      console.log('✅ ¡WhatsApp vinculado y listo para enviar mensajes!');
    }
  });

  sock.ev.on('messages.upsert', async ({ messages, type }) => {
    if (type !== 'notify') return;

    try {
      for (const msg of messages) {
        if (!msg.message || msg.key.fromMe) continue;

        const remoteJid = msg.key.remoteJid || '';
        const remoteJidAlt = msg.key.remoteJidAlt || '';
        let remitente = remoteJid;

        if (remoteJid.includes('@lid') && remoteJidAlt.includes('@s.whatsapp.net')) {
          remitente = remoteJidAlt;
        }

        if (remitente === 'status@broadcast') continue;

        const numeroTelefono = remitente.split('@')[0].replace(/\D/g, '');
        const textoRecibido = (
          msg.message.conversation ||
          msg.message.extendedTextMessage?.text ||
          ''
        ).trim().toLowerCase();

        console.log(`📩 Mensaje recibido de +${numeroTelefono}: "${textoRecibido}"`);

        let nuevoEstado = null;
        let respuestaBot = '';

        if (['1', 'confirmar', 'confirmo', 'si', 'sí'].includes(textoRecibido)) {
          nuevoEstado = 'confirmada';
          respuestaBot = '✅ Gracias. Su cita ha sido *CONFIRMADA*. Le esperamos en la clínica.';
        } else if (['2', 'cancelar', 'cancelo', 'no'].includes(textoRecibido)) {
          nuevoEstado = 'cancelada';
          respuestaBot = '❌ Entendido. Su cita ha sido *CANCELADA*. Si desea reprogramar, por favor comuníquese con nosotros.';
        }

        if (nuevoEstado) {
          const citasSnap = await db.collection('citas')
            .where('estado', 'in', ['pendiente', 'confirmada', 'Pendiente', 'Confirmada'])
            .get();

          let citaEncontrada = null;

          for (const docSnap of citasSnap.docs) {
            const data = docSnap.data();

            let telCita = (data.pacienteTelefono || data.telefono || data.telefonoContacto || '').toString().replace(/\D/g, '');

            // Si la cita no tiene teléfono directo, buscarlo en la colección users
            if (!telCita && data.pacienteId) {
              const userDoc = await db.collection('users').doc(data.pacienteId).get();
              if (userDoc.exists) {
                const userData = userDoc.data();
                telCita = (userData.telefono || userData.celular || userData.phone || '').toString().replace(/\D/g, '');
              }
            }

            if (telCita && !telCita.startsWith('504')) telCita = `504${telCita}`;

            if (telCita && (telCita === numeroTelefono || telCita.endsWith(numeroTelefono.slice(-8)))) {
              citaEncontrada = docSnap;
              break;
            }
          }

          if (citaEncontrada) {
            const datosActualizar = {
              estado: nuevoEstado,
              estadoWhatsApp: nuevoEstado,
              respuestaCliente: textoRecibido,
              fechaRespuesta: new Date().toISOString()
            };

            if (nuevoEstado === 'cancelada') {
              datosActualizar.motivoCancelacion = 'Cancelada por el paciente vía WhatsApp';
              datosActualizar.canceladaEn = new Date();
              datosActualizar.canceladoPor = 'Paciente (WhatsApp)';
            } else if (nuevoEstado === 'confirmada') {
              datosActualizar.confirmadaEn = new Date();
            }

            await citaEncontrada.ref.update(datosActualizar);

            if (sock && whatsappConectado) {
              await sock.sendMessage(remitente, { text: respuestaBot });
            }
            console.log(`🔄 Cita ${citaEncontrada.id} (+${numeroTelefono}) actualizada a: ${nuevoEstado}`);
          } else {
            console.log(`⚠️ No se encontró cita activa para el número +${numeroTelefono}`);
          }
        }
      }
    } catch (err) {
      console.error('❌ Error procesando respuesta entrante:', err);
    }
  });
}

conectarWhatsApp().catch((err) => {
  console.error('❌ Error inicial al conectar WhatsApp:', err);
  programarReconexion(5000);
});

// ==========================================
// FUNCIÓN AUXILIAR DE ENVÍO WHATSAPP
// ==========================================
async function enviarMensajeWhatsApp(telefono, pacienteNombre, horaCita, doctorNombre) {
  if (!sock || !whatsappConectado) {
    throw new Error('WhatsApp no está conectado o aún no ha escaneado el QR');
  }

  let numeroLimpio = telefono.toString().replace(/\D/g, '');
  if (numeroLimpio.length === 8) {
    numeroLimpio = `504${numeroLimpio}`;
  }

  const jid = `${numeroLimpio}@s.whatsapp.net`;

  const mensaje = `🏥 *MEDISYNC - RECORDATORIO DE CITA*\n\n` +
    `Hola *${pacienteNombre || 'Paciente'}*,\n` +
    `Le recordamos su cita médica programada:\n\n` +
    `👨‍⚕️ *Doctor(a):* ${doctorNombre || 'Doctor(a)'}\n` +
    `⏰ *Hora:* ${horaCita || 'Pendiente'}\n\n` +
    `Por favor responda a este mensaje para actualizar su estado:\n` +
    `  *1* ➔ Confirmar cita\n` +
    `  *2* ➔ Cancelar cita\n\n` +
    `_Por favor presentarse 10 minutos antes._`;

  await sock.sendMessage(jid, { text: mensaje });
  console.log(`✅ Recordatorio enviado a ${pacienteNombre} (${numeroLimpio})`);
}

// ==========================================
// CRON AUTOMÁTICO WHATSAPP
// ==========================================
cron.schedule('*/15 * * * *', async () => {
  console.log('⏰ [CRON] Buscando citas próximas en la base de datos...');

  if (!sock || !whatsappConectado) {
    console.log('⚠️ WhatsApp aún no está conectado. Se omite esta revisión.');
    return;
  }

  try {
    const ahora = new Date();
    const año = ahora.getFullYear();
    const mes = String(ahora.getMonth() + 1).padStart(2, '0');
    const dia = String(ahora.getDate()).padStart(2, '0');
    const fechaHoy = `${año}-${mes}-${dia}`;

    const citasSnap = await db.collection('citas')
      .where('fecha', '==', fechaHoy)
      .get();

    if (citasSnap.empty) {
      console.log(`ℹ️ [CRON] No hay citas registradas para hoy (${fechaHoy}).`);
      return;
    }

    let citasEvaluadas = 0;

    for (const docSnapshot of citasSnap.docs) {
      const cita = docSnapshot.data();
      const estadoLimpio = (cita.estado || '').toLowerCase().trim();

      if (estadoLimpio === 'pendiente' && cita.hora && !cita.recordatorioEnviado) {
        citasEvaluadas++;

        const partesHora = cita.hora.split(':');
        if (partesHora.length < 2) continue;

        const horas = parseInt(partesHora[0], 10);
        const minutos = parseInt(partesHora[1], 10);

        const fechaHoraCita = new Date(ahora.getFullYear(), ahora.getMonth(), ahora.getDate(), horas, minutos, 0);
        const difMinutos = (fechaHoraCita.getTime() - ahora.getTime()) / (1000 * 60);

        if (difMinutos >= -5 && difMinutos <= 60) {
          let telefono = cita.pacienteTelefono || cita.telefono || cita.telefonoContacto;

          if (!telefono && cita.pacienteId) {
            const userDoc = await db.collection('users').doc(cita.pacienteId).get();
            if (userDoc.exists) {
              const userData = userDoc.data();
              telefono = userData.telefono || userData.celular || userData.phone;
            }
          }

          if (telefono) {
            try {
              await enviarMensajeWhatsApp(
                telefono,
                cita.pacienteNombre || cita.paciente,
                cita.hora,
                cita.medicoNombre || cita.doctorNombre
              );

              await docSnapshot.ref.update({ recordatorioEnviado: true });
            } catch (err) {
              console.error(`❌ [CRON] Error enviando a ${cita.pacienteNombre}:`, err.message);
            }
          }
        }
      }
    }

    if (citasEvaluadas === 0) {
      console.log('ℹ️ [CRON] No hay citas pendientes por notificar hoy.');
    }
  } catch (error) {
    console.error('❌ [CRON] Error en la revisión:', error);
  }
});

// ==========================================
// RUTAS / ENDPOINTS DE LA API
// ==========================================
app.get('/', (req, res) => {
  res.send('Servidor de MediSync (WhatsApp + Nodemailer) corriendo 🚀');
});

app.post('/api/enviar-whatsapp', async (req, res) => {
  const { telefono, pacienteNombre, horaCita, doctorNombre } = req.body;
  if (!telefono) return res.status(400).json({ success: false, error: 'Falta teléfono' });

  try {
    await enviarMensajeWhatsApp(telefono, pacienteNombre, horaCita, doctorNombre);
    return res.status(200).json({ success: true, message: 'Mensaje enviado' });
  } catch (error) {
    return res.status(500).json({ success: false, error: error.message });
  }
});

app.post('/api/enviar-correo', async (req, res) => {
  console.log('📥 Petición recibida en /api/enviar-correo:', req.body);

  const { email, cita } = req.body;

  if (!email) {
    return res.status(400).json({ success: false, error: 'El correo del paciente es requerido.' });
  }

  const pacienteNombre = cita?.paciente || 'Paciente';
  const apellidoPaciente = cita?.apellidoPaciente || '';
  const pacienteCompleto = `${pacienteNombre} ${apellidoPaciente}`.trim();
  const doctorNombre = cita?.doctor || 'Doctor';
  const fechaCita = cita?.fecha || 'Fecha no especificada';
  const horaCita = cita?.hora || 'Hora no especificada';

  const mailOptions = {
    from: '"MediSync te Saluda" <brayanyglenda@gmail.com>',
    to: email,
    subject: 'Confirmación de Cita Médica',
    html: `
      <div style="font-family: Arial, sans-serif; padding: 20px;">
        <h2 style="color: #2b579a;">¡Hola, ${pacienteCompleto}!</h2>
        <p>Tu cita médica ha sido <strong>CONFIRMADA</strong> con éxito.</p>
        <hr />
        <h3>Detalles de la cita:</h3>
        <ul>
          <li><strong>Doctor:</strong> ${doctorNombre}</li>
          <li><strong>Fecha:</strong> ${fechaCita}</li>
          <li><strong>Hora:</strong> ${horaCita}</li>
        </ul>
        <br />
        <p>Por favor, preséntate 10 minutos antes de la hora acordada.</p>
      </div>
    `
  };

  try {
    const info = await transporter.sendMail(mailOptions);
    console.log('✅ Correo enviado con éxito. ID:', info.messageId);
    return res.status(200).json({ success: true, message: 'Correo enviado correctamente' });
  } catch (error) {
    console.error('❌ Error al enviar el correo con Nodemailer:', error);
    return res.status(500).json({
      success: false,
      error: error.message || 'Error interno al enviar el correo'
    });
  }
});

const PORT = process.env.PORT || 3000;
app.listen(PORT, () => {
  console.log(`🚀 Servidor MediSync listo en el puerto ${PORT}`);
});
