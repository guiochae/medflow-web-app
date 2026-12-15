// src/utils/nursingWhatsAppService.js
// Servicio bidireccional de notificaciones y confirmación automática por WhatsApp
// para el Rol de Turnos de Enfermería y Cambios de Turno.

import { db, doc, getDoc, setDoc, onSnapshot } from '../firebase.js';
import { getAppState, saveCatalogsAtomic } from '../main.js';
import { checkWhatsAppBridgeStatus, sendWhatsAppMessageToPatient } from './whatsapp.js';

const BRIDGE_SESSIONS_DOC_ID = 'whatsapp_bridge_sessions';
const NURSING_QUEUE_DOC_ID = 'whatsapp_nursing_queue';
const BRIDGE_HEARTBEAT_TTL_MS = 120000; // 2 minutos de vigencia para considerar un puente online
const HEARTBEAT_MIN_WRITE_INTERVAL_MS = 35000; // Escribir heartbeat cada ~35s para mantener presencia fresca del Recepcionista
const MAX_AUDIT_LOGS = 250;

export function isReceptionistRole(role) {
  const r = String(role || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
  return r.includes('recepcionista') || r.includes('recepcion') || r.startsWith('recep');
}

function getEffectiveCurrentUser(explicitUser = null) {
  if (explicitUser && explicitUser.id) return explicitUser;
  const st = getAppState();
  if (st && st.currentUser && st.currentUser.id) return st.currentUser;
  try {
    const raw = sessionStorage.getItem('medflow_logged_user') || sessionStorage.getItem('medflow_user');
    if (raw) return JSON.parse(raw);
  } catch (_) {}
  return null;
}

// Catálogo espejo de horarios (evita dependencias circulares con enfermeriaDepartment.js)
const ROSTER_SHIFT_CATALOG = {
  'M':   { name: 'Mañana',              schedule: '07:00 - 13:00 (6h)' },
  'T':   { name: 'Tarde',               schedule: '13:00 - 19:00 (6h)' },
  'N':   { name: 'Noche',               schedule: '19:00 - 07:00 (12h)' },
  'MX':  { name: 'Mixto',               schedule: '07:00 - 19:00 (12h)' },
  'M/T': { name: 'Mixto (M/T)',         schedule: '07:00 - 19:00 (12h)' },
  '8H':  { name: '8 Horas',             schedule: '07:00 - 16:00 (8h)' },
  'D':   { name: 'Diurno 8 Horas',      schedule: '07:00 - 16:00 (8h)' },
  '18H': { name: 'Especial 18 Horas',   schedule: '19:00 - 13:00 (18h)' },
  '24H': { name: 'Especial 24 Horas',   schedule: '07:00 - 07:00 (24h)' },
  'L':   { name: 'Libre / Descanso',    schedule: 'Descanso reglamentario' },
  'P':   { name: 'Permiso / Licencia',  schedule: 'Permiso autorizado' },
  'BAJA':{ name: 'Sin asignación (Baja)', schedule: 'Fuera de rol' }
};

const WEEKDAY_NAMES_ES = ['Dom', 'Lun', 'Mar', 'Mié', 'Jue', 'Vie', 'Sáb'];
const MONTH_NAMES_ES = [
  'Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio',
  'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'
];

let lastHeartbeatWriteAt = 0;
let lastHeartbeatReadyState = null;
let inboundPollingTimer = null;
let isPollingInbound = false;
let remoteQueueUnsubscribe = null;
let isProcessingDispatchQueue = false;
const locallyProcessedInboundIds = new Set();

// ============================================================================
// UTILIDADES DE NORMALIZACIÓN (NOMBRES, TELÉFONOS Y PALABRAS CLAVE)
// ============================================================================

function normalizePersonKey(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/^(a\.e\.|ae\.|ae|e\.|lic\.|lic|dr\.|dr|dra\.|dra|enf\.|enf|aux\.|aux)\s+/gi, '')
    .replace(/\s+(a\.e\.|ae\.|ae|e\.|lic\.|lic|dr\.|dr|dra\.|dra|enf\.|enf|aux\.|aux)\s+/gi, ' ')
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/v/g, 'b')
    .replace(/y/g, 'i')
    .replace(/\s+/g, ' ')
    .trim();
}

function isSameNurse(nameA, nameB) {
  if (!nameA || !nameB) return false;
  const a = normalizePersonKey(nameA);
  const b = normalizePersonKey(nameB);
  if (!a || !b) return false;
  if (a === b) return true;
  const tA = a.split(' ').filter(t => t.length >= 2);
  const tB = b.split(' ').filter(t => t.length >= 2);
  if (tA.length >= 2 && tB.length >= 2) {
    return tA.every(t => tB.includes(t)) || tB.every(t => tA.includes(t));
  }
  return false;
}

/**
 * Normaliza y valida un número telefónico de WhatsApp (agrega +502 si tiene 8 dígitos de Guatemala).
 * @returns {{ valid: boolean, e164: string|null, digits: string, reason?: string }}
 */
export function resolveEmployeeWhatsAppPhone(emp) {
  const raw = emp ? (emp.whatsapp_number || emp.phone || '') : '';
  const digitsOnly = String(raw).replace(/[^0-9]/g, '');

  if (!digitsOnly || digitsOnly.length < 8) {
    return { valid: false, e164: null, digits: '', reason: 'sin_numero' };
  }

  let normalizedDigits = digitsOnly;
  if (normalizedDigits.length === 8) {
    normalizedDigits = '502' + normalizedDigits;
  } else if (normalizedDigits.startsWith('00')) {
    normalizedDigits = normalizedDigits.slice(2);
  }

  if (normalizedDigits.length < 10 || normalizedDigits.length > 15) {
    return { valid: false, e164: null, digits: '', reason: 'sin_numero' };
  }

  return {
    valid: true,
    e164: `+${normalizedDigits}`,
    digits: normalizedDigits
  };
}

function phonesMatch(phoneA, phoneB) {
  const dA = String(phoneA || '').replace(/[^0-9]/g, '');
  const dB = String(phoneB || '').replace(/[^0-9]/g, '');
  if (dA.length < 8 || dB.length < 8) return false;
  if (dA === dB) return true;
  // Comparar últimos 8 dígitos (maneja +502 vs 8 dígitos locales)
  return dA.slice(-8) === dB.slice(-8);
}

/**
 * Evalúa si un mensaje entrante contiene una palabra o emoji de confirmación.
 * Insensible a mayúsculas, acentos y espacios extra.
 */
export function isConfirmationKeyword(text) {
  const raw = String(text || '').trim();
  if (!raw) return false;

  // Emojis de confirmación aceptados
  if (/👍|👌|✅/.test(raw)) return true;

  const clean = raw
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[¡!¿?.,;:()"\-_*]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();

  if (!clean) return false;

  // Coincidencia exacta o frase corta de confirmación (evita falsos positivos en textos largos ajenos)
  const exactPhrases = [
    'ok', 'okay', 'okey', 'ok gracias', 'ok muchas gracias', 'ok recibido', 'ok enterado', 'ok confirmado',
    'confirmado', 'confirmada', 'confirmo', 'confirmado gracias', 'confirmo recibido',
    'enterado', 'enterada', 'enterado gracias', 'enterada gracias',
    'recibido', 'recibida', 'recibido gracias', 'recibida gracias',
    'de acuerdo', 'de acuerdo gracias', 'estoy de acuerdo',
    'si', 'si confirmado', 'si enterado', 'si recibido', 'listo', 'gracias confirmado', 'gracias enterado', 'gracias recibido'
  ];
  if (exactPhrases.includes(clean)) return true;

  // También aceptar si el mensaje corto (<= 60 caracteres) contiene alguna palabra clave clara de confirmación
  if (clean.length <= 60) {
    return /\b(ok|okay|okey|confirmado|confirmada|confirmo|enterado|enterada|recibido|recibida|de acuerdo)\b/i.test(clean);
  }
  return false;
}

function getTodayParts() {
  const now = new Date();
  const y = now.getFullYear();
  const m = now.getMonth() + 1;
  const d = now.getDate();
  return {
    now,
    year: y,
    month: m,
    day: d,
    monthKey: `${y}-${String(m).padStart(2, '0')}`,
    ymd: `${y}-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`
  };
}

function getDaysInMonthKey(monthKey) {
  if (!monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) return 31;
  const [y, m] = monthKey.split('-').map(n => parseInt(n, 10));
  return new Date(y, m, 0).getDate();
}

function formatMonthTitle(monthKey) {
  if (!monthKey || !/^\d{4}-\d{2}$/.test(monthKey)) return monthKey || '';
  const [y, m] = monthKey.split('-').map(n => parseInt(n, 10));
  return `${MONTH_NAMES_ES[(m - 1)] || monthKey} ${y}`;
}

function isWorkingShiftCode(code) {
  return Boolean(code && code !== 'L' && code !== 'BAJA' && code !== '-');
}

function randomAntiSpamDelayMs() {
  return 2000 + Math.floor(Math.random() * 3001); // 2,000 ms a 5,000 ms
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function dispatchQueueUpdatedEvent(payload) {
  if (typeof window === 'undefined') return;
  try {
    window.dispatchEvent(new CustomEvent('nursing-wa-queue-changed', { detail: payload || {} }));
  } catch (_) {}
}

// ============================================================================
// 1. REGISTRO Y BÚSQUEDA DEL PUENTE DE WHATSAPP ACTIVO (EMISOR)
// ============================================================================

/**
 * Registra periódicamente en Firestore el estado del puente de WhatsApp del usuario activo.
 * Cuando el usuario activo tiene rol RECEPCIONISTA y su puente está conectado/listo:
 *  - Publica su presencia como emisor oficial de Recepción en Firestore.
 *  - Activa el listener de respuestas entrantes ("OK" / "Confirmado") en segundo plano.
 *  - Activa el consumidor en segundo plano de la cola de envíos de Enfermería (despachando
 *    automáticamente tanto envíos nuevos 'en_cola' como pendientes 'puente_inactivo').
 */
export async function syncLocalWhatsAppBridgePresence(bridgeStatus, explicitUser = null) {
  try {
    const user = getEffectiveCurrentUser(explicitUser);
    const isOnlineReady = Boolean(bridgeStatus && bridgeStatus.online && bridgeStatus.isReady);
    const isRecep = Boolean(user && isReceptionistRole(user.role));

    if (isOnlineReady && isRecep) {
      startInboundConfirmationPolling();
      startRemoteOutboxListener(user);
      // Al conectar el puente del Recepcionista, drenar automáticamente cualquier mensaje en cola en segundo plano
      if (!isProcessingDispatchQueue) {
        runLocalDispatchQueue(null, user).catch(() => {});
      }
    } else if (!isOnlineReady) {
      stopInboundConfirmationPolling();
    }

    if (!user || !user.id) return;

    const nowTs = Date.now();
    const stateChanged = lastHeartbeatReadyState !== isOnlineReady;
    if (!stateChanged && (nowTs - lastHeartbeatWriteAt) < HEARTBEAT_MIN_WRITE_INTERVAL_MS) {
      return;
    }

    lastHeartbeatReadyState = isOnlineReady;
    lastHeartbeatWriteAt = nowTs;

    const docRef = doc(db, 'multimedica', BRIDGE_SESSIONS_DOC_ID);
    const sessionEntry = {
      userId: String(user.id),
      userName: user.name || 'Recepcionista',
      role: user.role || 'Recepcionista',
      isReceptionist: isRecep,
      bridgeUrl: (bridgeStatus && bridgeStatus.url) || 'http://127.0.0.1:3001',
      connectedNumber: (bridgeStatus && bridgeStatus.connectedNumber) || null,
      status: isOnlineReady ? 'online' : 'offline',
      isReady: isOnlineReady,
      lastHeartbeat: nowTs,
      updatedAt: new Date(nowTs).toISOString()
    };

    await setDoc(docRef, {
      _collectionType: BRIDGE_SESSIONS_DOC_ID,
      sessions: {
        [String(user.id)]: sessionEntry
      },
      updatedAt: nowTs
    }, { merge: true });
  } catch (err) {
    console.warn('[WhatsApp Presence] Aviso actualizando estado del puente:', err.message);
  }
}

/**
 * Busca EXCLUSIVAMENTE el puente de WhatsApp activo en un usuario con rol RECEPCIONISTA:
 * 1) Si el usuario actual en esta sesión es Recepcionista y su puente local está listo -> modo 'local'.
 * 2) En caso contrario, consulta Firestore (whatsapp_bridge_sessions) buscando al usuario
 *    Recepcionista activo y conectado -> modo 'remote' (el envío se ejecutará en segundo plano
 *    desde la sesión activa de ese Recepcionista).
 * 3) Si ningún Recepcionista tiene el puente conectado -> available: false (los mensajes quedan
 *    en cola automática y se enviarán en segundo plano apenas Recepción conecte WhatsApp).
 */
export async function findActiveWhatsAppBridge() {
  const currentUser = getEffectiveCurrentUser();
  const currentIsReceptionist = Boolean(currentUser && isReceptionistRole(currentUser.role));

  // 1. Si el usuario actual es Recepcionista, verificar su puente local primero
  if (currentIsReceptionist) {
    try {
      const localStatus = await checkWhatsAppBridgeStatus();
      if (localStatus && localStatus.online && localStatus.isReady) {
        syncLocalWhatsAppBridgePresence(localStatus, currentUser).catch(() => {});
        return {
          available: true,
          mode: 'local',
          isReceptionist: true,
          ownerUserId: String(currentUser.id),
          ownerName: currentUser.name || 'Recepcionista',
          ownerRole: currentUser.role || 'Recepcionista',
          bridgeUrl: localStatus.url || 'http://127.0.0.1:3001',
          connectedNumber: localStatus.connectedNumber || null
        };
      }
    } catch (_) {}
  }

  // 2. Consultar en Firestore al usuario activo de Recepcionista con puente WhatsApp conectado
  try {
    const snap = await getDoc(doc(db, 'multimedica', BRIDGE_SESSIONS_DOC_ID));
    if (snap.exists()) {
      const data = snap.data() || {};
      const sessionsObj = data.sessions || {};
      const nowTs = Date.now();
      const activeReceptionists = Object.values(sessionsObj)
        .filter(s =>
          s &&
          (s.isReceptionist === true || isReceptionistRole(s.role)) &&
          s.isReady === true &&
          s.status === 'online' &&
          (nowTs - (s.lastHeartbeat || 0)) <= BRIDGE_HEARTBEAT_TTL_MS
        )
        .sort((a, b) => (b.lastHeartbeat || 0) - (a.lastHeartbeat || 0));

      if (activeReceptionists.length > 0) {
        const best = activeReceptionists[0];
        return {
          available: true,
          mode: 'remote',
          isReceptionist: true,
          ownerUserId: String(best.userId),
          ownerName: best.userName || 'Recepcionista',
          ownerRole: best.role || 'Recepcionista',
          bridgeUrl: best.bridgeUrl || 'http://127.0.0.1:3001',
          connectedNumber: best.connectedNumber || null
        };
      }
    }
  } catch (err) {
    console.warn('[WhatsApp Bridge] Error consultando sesiones de Recepcionista en Firestore:', err.message);
  }

  return { available: false, mode: 'none', isReceptionist: false };
}

// ============================================================================
// 2. DETECCIÓN DE CAMBIOS EN EL ROL DE TURNOS Y GENERACIÓN DE MENSAJE PERSONAL
// ============================================================================

/**
 * Compara el horario anterior vs el horario actualizado y detecta exactamente qué
 * enfermeros sufrieron cambios en días vigentes/futuros del periodo.
 */
export function detectRosterChanges(prevSchedule, nextSchedule, monthKey, staffList, options = {}) {
  const { isNewPublication = false } = options;
  const today = getTodayParts();
  const totalDays = getDaysInMonthKey(monthKey);
  const startDay = monthKey < today.monthKey ? (totalDays + 1) : (monthKey === today.monthKey ? today.day : 1);

  if (startDay > totalDays) {
    return []; // Mes completamente pasado: no enviar notificaciones
  }

  const affected = [];

  (staffList || []).forEach(emp => {
    if (!emp || emp.status === 'Inactivo' || emp.isArchivedHistorical) return;

    const prevEmpSched = (prevSchedule && prevSchedule[emp.name]) || {};
    const nextEmpSched = (nextSchedule && nextSchedule[emp.name]) || {};

    const addedDays = [];
    const modifiedDays = [];
    const cancelledDays = [];
    let hasAnyUpcomingWork = false;

    for (let d = startDay; d <= totalDays; d++) {
      const oldVal = prevEmpSched[d] || 'L';
      const newVal = nextEmpSched[d] || 'L';

      if (isWorkingShiftCode(newVal)) {
        hasAnyUpcomingWork = true;
      }

      if (oldVal !== newVal) {
        const wasWork = isWorkingShiftCode(oldVal);
        const isWork = isWorkingShiftCode(newVal);
        if (!wasWork && isWork) {
          addedDays.push({ day: d, oldShift: oldVal, newShift: newVal, kind: 'agregado' });
        } else if (wasWork && !isWork) {
          cancelledDays.push({ day: d, oldShift: oldVal, newShift: newVal, kind: 'anulado' });
        } else if (wasWork && isWork) {
          modifiedDays.push({ day: d, oldShift: oldVal, newShift: newVal, kind: 'modificado' });
        }
      }
    }

    const allChangedDays = [...addedDays, ...modifiedDays, ...cancelledDays].sort((a, b) => a.day - b.day);

    if (isNewPublication && hasAnyUpcomingWork) {
      affected.push({
        employee: emp,
        eventType: 'NUEVA_ASIGNACION',
        changedDays: allChangedDays
      });
    } else if (allChangedDays.length > 0) {
      let eventType = 'MODIFICACION';
      if (cancelledDays.length > 0 && addedDays.length === 0 && modifiedDays.length === 0) {
        eventType = 'ANULACION';
      } else if (addedDays.length > 0 && modifiedDays.length === 0 && cancelledDays.length === 0) {
        // Si antes no tenía ningún turno futuro asignado, es nueva asignación
        const hadAnyPrevWork = Array.from({ length: totalDays - startDay + 1 }, (_, idx) => prevEmpSched[startDay + idx] || 'L').some(isWorkingShiftCode);
        eventType = hadAnyPrevWork ? 'MODIFICACION' : 'NUEVA_ASIGNACION';
      }
      affected.push({
        employee: emp,
        eventType,
        changedDays: allChangedDays
      });
    }
  });

  return affected;
}

/**
 * Construye el resumen personalizado de WhatsApp EXCLUSIVAMENTE con los turnos
 * vigentes/futuros de un enfermero específico.
 */
export function buildPersonalizedNurseScheduleMessage({
  employee,
  roster,
  monthKey,
  eventType = 'MODIFICACION',
  changedDays = [],
  swapDetails = null
}) {
  const today = getTodayParts();
  const totalDays = getDaysInMonthKey(monthKey);
  const [yearNum, monthNum] = monthKey.split('-').map(n => parseInt(n, 10));
  const startDay = monthKey === today.monthKey ? today.day : 1;
  const periodTitle = formatMonthTitle(monthKey);

  const empName = employee ? employee.name : 'Colaborador';
  const empArea = (employee && (employee.department || employee.specialty)) || 'Enfermería';
  const empSchedule = (roster && roster.schedule && roster.schedule[empName]) || {};

  const eventHeaders = {
    'NUEVA_ASIGNACION': '📅 *Nueva asignación de turnos*',
    'MODIFICACION':     '✏️ *Actualización en tu rol de turnos*',
    'ANULACION':        '🚫 *Anulación de turno asignado*',
    'CAMBIO_TURNO':     '🔄 *Cambio / Permuta de turno autorizada*',
    'PERMUTA_ANULADA':  '↩️ *Reversión de cambio de turno*'
  };

  const reasonHeader = eventHeaders[eventType] || eventHeaders['MODIFICACION'];
  const changedByDay = new Map();
  (changedDays || []).forEach(c => {
    if (c && c.day) changedByDay.set(Number(c.day), c);
  });

  const lines = [
    `🏥 *Hospital Privado Multimédica Sayaxché*`,
    `👩‍⚕️ *Departamento de Enfermería*`,
    ``,
    `Hola *${empName}*,`,
    `${reasonHeader} — *${periodTitle}*`
  ];

  // Si corresponde a un cambio/permuta de turno entre personal, incluir detalle exacto
  if (swapDetails) {
    lines.push(``);
    lines.push(`📋 *Detalle del Cambio (Boleta #${swapDetails.voucherNumber || 'S/N'}):*`);
    if (swapDetails.date) lines.push(`• Fecha: *${swapDetails.date}*`);
    if (swapDetails.shift) {
      const sMeta = ROSTER_SHIFT_CATALOG[swapDetails.shift];
      lines.push(`• Turno: *${swapDetails.shift}*${sMeta ? ` (${sMeta.name} · ${sMeta.schedule})` : ''}`);
    }
    if (swapDetails.roleInSwap === 'cedente') {
      lines.push(`• Acción: Tu turno será cubierto por *${swapDetails.otherPartyName}*`);
    } else if (swapDetails.roleInSwap === 'reemplazante') {
      lines.push(`• Acción: Cubrirás el turno de *${swapDetails.otherPartyName}*`);
    } else if (swapDetails.summaryText) {
      lines.push(`• Acción: ${swapDetails.summaryText}`);
    }
  }

  // Mostrar bloque de cambios puntuales anulados/modificados si existen
  if (changedDays && changedDays.length > 0 && eventType !== 'NUEVA_ASIGNACION') {
    lines.push(``);
    lines.push(`🔔 *Cambios aplicados:*`);
    changedDays.forEach(ch => {
      const dt = new Date(yearNum, monthNum - 1, ch.day, 12, 0, 0);
      const dow = WEEKDAY_NAMES_ES[dt.getDay()] || '';
      const dateStr = `${String(ch.day).padStart(2, '0')}/${String(monthNum).padStart(2, '0')}/${yearNum}`;
      const oldMeta = ROSTER_SHIFT_CATALOG[ch.oldShift] || { name: ch.oldShift };
      const newMeta = ROSTER_SHIFT_CATALOG[ch.newShift] || { name: ch.newShift };
      if (ch.kind === 'anulado') {
        lines.push(`• *${dow} ${dateStr}:* ~${ch.oldShift} (${oldMeta.name})~ ➜ *Anulado / ${newMeta.name}*`);
      } else {
        lines.push(`• *${dow} ${dateStr}:* ${ch.oldShift} ➜ *${ch.newShift}* (${newMeta.name} · ${newMeta.schedule || ''})`);
      }
    });
  }

  // Lista cronológica de turnos vigentes/futuros del enfermero en el periodo
  const upcomingLines = [];
  for (let d = startDay; d <= totalDays; d++) {
    const code = empSchedule[d] || 'L';
    if (!isWorkingShiftCode(code)) continue;
    const dt = new Date(yearNum, monthNum - 1, d, 12, 0, 0);
    const dow = WEEKDAY_NAMES_ES[dt.getDay()] || '';
    const dateStr = `${String(d).padStart(2, '0')}/${String(monthNum).padStart(2, '0')}/${yearNum}`;
    const meta = ROSTER_SHIFT_CATALOG[code] || { name: code, schedule: 'Según rol' };
    const chTag = changedByDay.has(d)
      ? (eventType === 'CAMBIO_TURNO' ? ' _[Permuta 🔄]_' : ' _[Actualizado]_')
      : '';
    upcomingLines.push(`• *${dow} ${dateStr}:* ${meta.name} (${meta.schedule}) · Área: ${empArea} · Estado: Pendiente${chTag}`);
  }

  lines.push(``);
  if (upcomingLines.length > 0) {
    lines.push(`📆 *Tu programación vigente/futura (${upcomingLines.length} turno${upcomingLines.length === 1 ? '' : 's'}):*`);
    lines.push(...upcomingLines);
  } else {
    lines.push(`📆 *Programación vigente/futura:* Sin turnos laborales pendientes para lo que resta de ${periodTitle}.`);
  }

  lines.push(``);
  lines.push(`📌 Por favor, responde a este mensaje con *OK* o *Confirmado* para registrar tu recepción.`);

  return lines.join('\n');
}

// ============================================================================
// 3. LECTURA/ESCRITURA DE COLA Y BITÁCORA DE ENVÍOS EN FIRESTORE
// ============================================================================

async function readQueueDoc() {
  try {
    const snap = await getDoc(doc(db, 'multimedica', NURSING_QUEUE_DOC_ID));
    if (snap.exists()) {
      const data = snap.data() || {};
      return {
        queue: Array.isArray(data.queue) ? data.queue : [],
        auditLog: Array.isArray(data.auditLog) ? data.auditLog : []
      };
    }
  } catch (err) {
    console.warn('[WhatsApp Queue] Error leyendo cola en Firestore:', err.message);
  }
  return { queue: [], auditLog: [] };
}

async function writeQueueDoc(queue, auditLog) {
  const trimmedAudit = (auditLog || []).slice(0, MAX_AUDIT_LOGS);
  const trimmedQueue = (queue || []).slice(0, 150);
  await setDoc(doc(db, 'multimedica', NURSING_QUEUE_DOC_ID), {
    _collectionType: NURSING_QUEUE_DOC_ID,
    queue: trimmedQueue,
    auditLog: trimmedAudit,
    updatedAt: Date.now()
  });
  dispatchQueueUpdatedEvent({ queue: trimmedQueue, auditLog: trimmedAudit });
}

export async function getNursingWhatsAppQueueAndLog() {
  return readQueueDoc();
}

// ============================================================================
// 4. DISPARADOR PRINCIPAL Y COLA DE ENVÍO ANTI-BLOQUEO (2–5 SEGUNDOS)
// ============================================================================

/**
 * Marca los turnos afectados como 'pendiente', detecta el puente WhatsApp activo,
 * encola o despacha los resúmenes personalizados con retardo aleatorio de 2 a 5s
 * y registra el historial completo de auditoría.
 *
 * Nunca lanza excepción fatal para no interrumpir el guardado de los turnos.
 */
export async function dispatchNursingRosterNotifications({
  state,
  rosterObj,
  monthKey,
  affectedEntries = [],
  triggeredBy = ''
}) {
  const result = {
    totalTargets: 0,
    sentCount: 0,
    queuedRemoteCount: 0,
    pendingBridgeCount: 0,
    missingPhoneCount: 0,
    errorCount: 0,
    bridgeMode: 'none',
    bridgeOwner: null
  };

  try {
    if (!rosterObj || !monthKey || !Array.isArray(affectedEntries) || affectedEntries.length === 0) {
      return result;
    }

    const liveState = state || getAppState();
    const nowIso = new Date().toISOString();
    const senderLabel = triggeredBy || (liveState.currentUser && liveState.currentUser.name) || 'Jefatura de Enfermería';

    // 1. Buscar puente de WhatsApp activo (local o remoto conectado en la base de datos)
    const activeBridge = await findActiveWhatsAppBridge();
    result.bridgeMode = activeBridge.mode;
    result.bridgeOwner = activeBridge.ownerName || null;

    rosterObj.confirmations = rosterObj.confirmations || {};

    const { queue, auditLog } = await readQueueDoc();
    const jobsToDispatchLocally = [];

    // 2. Preparar mensaje personalizado y marcar confirmación en estado 'pendiente'
    for (const entry of affectedEntries) {
      const emp = entry && entry.employee;
      if (!emp || !emp.name) continue;
      result.totalTargets++;

      const phoneInfo = resolveEmployeeWhatsAppPhone(emp);
      const messageText = buildPersonalizedNurseScheduleMessage({
        employee: emp,
        roster: rosterObj,
        monthKey,
        eventType: entry.eventType || 'MODIFICACION',
        changedDays: entry.changedDays || [],
        swapDetails: entry.swapDetails || null
      });

      const jobId = `wnotif-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;

      if (!phoneInfo.valid) {
        result.missingPhoneCount++;
        rosterObj.confirmations[emp.name] = {
          employeeId: emp.id || null,
          employeeName: emp.name,
          phone: null,
          status: 'pendiente',
          deliveryStatus: 'sin_numero',
          eventType: entry.eventType || 'MODIFICACION',
          notifiedAt: nowIso,
          confirmedAt: null,
          confirmationText: null,
          lastMessageId: jobId
        };
        auditLog.unshift({
          id: jobId,
          type: 'ENVIO_ROL',
          monthKey,
          employeeId: emp.id || null,
          employeeName: emp.name,
          phone: null,
          eventType: entry.eventType || 'MODIFICACION',
          status: 'sin_numero',
          detail: 'Sin número de WhatsApp válido en Gestión de Empleados.',
          triggeredBy: senderLabel,
          createdAt: nowIso
        });
        continue;
      }

      const initialDeliveryStatus = activeBridge.mode === 'local'
        ? 'en_cola'
        : (activeBridge.mode === 'remote' ? 'en_cola' : 'puente_inactivo');

      rosterObj.confirmations[emp.name] = {
        employeeId: emp.id || null,
        employeeName: emp.name,
        phone: phoneInfo.e164,
        status: 'pendiente',
        deliveryStatus: initialDeliveryStatus,
        eventType: entry.eventType || 'MODIFICACION',
        notifiedAt: nowIso,
        confirmedAt: null,
        confirmationText: null,
        lastMessageId: jobId
      };

      const jobItem = {
        id: jobId,
        monthKey,
        employeeId: emp.id || null,
        employeeName: emp.name,
        phone: phoneInfo.e164,
        eventType: entry.eventType || 'MODIFICACION',
        message: messageText,
        status: initialDeliveryStatus,
        targetRole: 'Recepcionista',
        targetBridgeUserId: activeBridge.available ? activeBridge.ownerUserId : null,
        bridgeOwner: activeBridge.ownerName || 'Recepcionista',
        triggeredBy: senderLabel,
        createdAt: nowIso,
        attempts: 0,
        lastError: null
      };

      if (activeBridge.mode === 'local') {
        jobsToDispatchLocally.push(jobItem);
        queue.unshift(jobItem);
      } else if (activeBridge.mode === 'remote') {
        result.queuedRemoteCount++;
        queue.unshift(jobItem);
        auditLog.unshift({
          id: jobId,
          type: 'ENVIO_ROL',
          monthKey,
          employeeId: emp.id || null,
          employeeName: emp.name,
          phone: phoneInfo.e164,
          eventType: jobItem.eventType,
          status: 'en_cola',
          detail: `Enviando en segundo plano desde el usuario Recepcionista activo: ${activeBridge.ownerName}.`,
          triggeredBy: senderLabel,
          createdAt: nowIso
        });
      } else {
        result.pendingBridgeCount++;
        queue.unshift(jobItem);
        auditLog.unshift({
          id: jobId,
          type: 'ENVIO_ROL',
          monthKey,
          employeeId: emp.id || null,
          employeeName: emp.name,
          phone: phoneInfo.e164,
          eventType: jobItem.eventType,
          status: 'puente_inactivo',
          detail: 'Turnos guardados. En espera del puente WhatsApp activo de un usuario Recepcionista.',
          triggeredBy: senderLabel,
          createdAt: nowIso
        });
      }
    }

    // 3. Persistir confirmaciones 'pendiente' en el rol y la cola en Firestore
    await saveCatalogsAtomic({
      administracion_enfermeria_roles: liveState.administracion_enfermeria_roles || []
    }).catch(err => console.warn('[WhatsApp] Aviso guardando estado pendiente en rol:', err.message));

    await writeQueueDoc(queue, auditLog).catch(err => console.warn('[WhatsApp] Aviso guardando cola:', err.message));

    // 4. Si el puente activo está en esta misma PC, despachar en segundo plano con retardo anti-bloqueo (2–5s)
    if (jobsToDispatchLocally.length > 0) {
      runLocalDispatchQueue(jobsToDispatchLocally.map(j => j.id)).catch(err => {
        console.warn('[WhatsApp Dispatch] Aviso en cola local:', err.message);
      });
      result.sentCount = jobsToDispatchLocally.length; // En despacho activo
    }

    return result;
  } catch (err) {
    console.error('[WhatsApp Nursing] Error en flujo de notificaciones (guardado principal intacto):', err);
    result.errorCount++;
    return result;
  }
}

/**
 * Ejecuta silenciosamente en segundo plano el envío de los trabajos pendientes
 * EXCLUSIVAMENTE desde la sesión activa de un usuario con rol RECEPCIONISTA cuyo puente
 * de WhatsApp está conectado, aplicando retardo aleatorio anti-bloqueo de 2 a 5 segundos.
 */
async function runLocalDispatchQueue(specificJobIds = null, explicitUser = null) {
  if (isProcessingDispatchQueue) return;

  const currentUser = getEffectiveCurrentUser(explicitUser);
  if (!currentUser || !isReceptionistRole(currentUser.role)) {
    return; // Solo un usuario Recepcionista activo puede despachar la cola en segundo plano
  }

  isProcessingDispatchQueue = true;

  try {
    const localStatus = await checkWhatsAppBridgeStatus();
    if (!localStatus || !localStatus.online || !localStatus.isReady) {
      return;
    }

    const myUserId = String(currentUser.id);
    const myName = currentUser.name || 'Recepcionista';

    const { queue, auditLog } = await readQueueDoc();
    const targetJobs = queue.filter(job => {
      if (!job) return false;
      if (specificJobIds && !specificJobIds.includes(job.id)) return false;
      // Procesar trabajos en cola asignados a este Recepcionista (o sin asignar) y trabajos retenidos por puente_inactivo
      const isEligibleStatus = job.status === 'en_cola' || job.status === 'puente_inactivo';
      if (!isEligibleStatus) return false;
      if (job.status === 'en_cola' && job.targetBridgeUserId && String(job.targetBridgeUserId) !== myUserId) {
        return false;
      }
      return true;
    });

    if (targetJobs.length === 0) return;

    // Reservar atómicamente los trabajos antes de iniciar el envío para evitar duplicados si hay 2 recepcionistas
    const claimTs = Date.now();
    targetJobs.forEach(job => {
      job.status = 'enviando';
      job.claimedBy = myUserId;
      job.bridgeOwner = myName;
      job.processingAt = claimTs;
    });
    await writeQueueDoc(queue, auditLog).catch(() => {});

    const liveState = getAppState();
    const roles = liveState.administracion_enfermeria_roles || [];
    let rolesMutated = false;

    for (let i = 0; i < targetJobs.length; i++) {
      const job = targetJobs[i];

      // Retardo anti-bloqueo aleatorio entre 2 y 5 segundos antes de cada envío consecutivo
      if (i > 0) {
        const delayMs = randomAntiSpamDelayMs();
        await sleep(delayMs);
      }

      job.attempts = (job.attempts || 0) + 1;
      const attemptTime = new Date().toISOString();

      let ok = false;
      let errMessage = null;
      try {
        ok = await sendWhatsAppMessageToPatient(job.phone, job.message);
        if (!ok) errMessage = 'El puente de WhatsApp de Recepción no confirmó la entrega.';
      } catch (sendErr) {
        ok = false;
        errMessage = sendErr.message || String(sendErr);
      }

      job.status = ok ? 'enviado' : 'error';
      job.sentAt = ok ? attemptTime : null;
      job.sentByBridgeUser = ok ? myName : null;
      job.lastError = ok ? null : errMessage;

      // Actualizar estado de entrega en roster.confirmations
      const roster = roles.find(r => r && r.month === job.monthKey);
      if (roster) {
        roster.confirmations = roster.confirmations || {};
        const prevConf = roster.confirmations[job.employeeName] || {};
        roster.confirmations[job.employeeName] = {
          ...prevConf,
          employeeId: job.employeeId || prevConf.employeeId || null,
          employeeName: job.employeeName,
          phone: job.phone,
          status: prevConf.status === 'confirmado' ? 'confirmado' : 'pendiente',
          deliveryStatus: job.status,
          notifiedAt: ok ? attemptTime : (prevConf.notifiedAt || attemptTime),
          sentVia: myName,
          lastMessageId: job.id
        };
        rolesMutated = true;
      }

      auditLog.unshift({
        id: `${job.id}-res-${Date.now()}`,
        type: 'ENVIO_ROL',
        monthKey: job.monthKey,
        employeeId: job.employeeId || null,
        employeeName: job.employeeName,
        phone: job.phone,
        eventType: job.eventType,
        status: job.status,
        detail: ok
          ? `Enviado en segundo plano desde Recepción (${myName}) hacia ${job.phone}.`
          : `Error al enviar desde Recepción (${myName}): ${errMessage || 'Fallo de conexión'}`,
        triggeredBy: job.triggeredBy || 'Sistema',
        createdAt: attemptTime
      });

      // Persistir progreso tras cada mensaje para visibilidad inmediata en la interfaz
      const remainingQueue = queue.filter(q => q.status === 'en_cola' || q.status === 'enviando' || q.status === 'puente_inactivo' || q.status === 'error');
      await writeQueueDoc(remainingQueue, auditLog).catch(() => {});
      if (rolesMutated) {
        await saveCatalogsAtomic({ administracion_enfermeria_roles: roles }).catch(() => {});
        rolesMutated = false;
      }
    }
  } finally {
    isProcessingDispatchQueue = false;
  }
}

/**
 * Reintenta despachar todos los mensajes que quedaron con estado 'puente_inactivo' o 'error'
 * utilizando el puente activo del usuario Recepcionista.
 */
export async function retryPendingNursingNotifications() {
  const activeBridge = await findActiveWhatsAppBridge();
  if (!activeBridge.available) {
    return {
      ok: false,
      reason: 'puente_inactivo',
      message: 'No hay ningún usuario de Recepcionista con el puente de WhatsApp activo en este momento. En cuanto Recepción conecte WhatsApp, se enviarán automáticamente.'
    };
  }

  const { queue, auditLog } = await readQueueDoc();
  const retryable = queue.filter(j => j && (j.status === 'puente_inactivo' || j.status === 'error'));

  if (retryable.length === 0) {
    return { ok: true, count: 0, message: 'No hay notificaciones pendientes de reintento.' };
  }

  retryable.forEach(j => {
    j.status = 'en_cola';
    j.targetRole = 'Recepcionista';
    j.targetBridgeUserId = activeBridge.ownerUserId;
    j.bridgeOwner = activeBridge.ownerName || 'Recepcionista';
  });

  await writeQueueDoc(queue, auditLog);

  if (activeBridge.mode === 'local') {
    runLocalDispatchQueue(retryable.map(j => j.id)).catch(() => {});
  }

  return {
    ok: true,
    count: retryable.length,
    mode: activeBridge.mode,
    bridgeOwner: activeBridge.ownerName,
    message: `Reenviando ${retryable.length} notificación(es) en segundo plano desde el usuario Recepcionista (${activeBridge.ownerName}) con retardo anti-bloqueo (2–5s)...`
  };
}

/**
 * Suscripción en tiempo real a la cola de envíos: solo se activa en la sesión de un usuario
 * RECEPCIONISTA cuyo puente local de WhatsApp está conectado, para despachar mensajes en segundo plano.
 */
function startRemoteOutboxListener(explicitUser = null) {
  if (remoteQueueUnsubscribe) return;
  const user = getEffectiveCurrentUser(explicitUser);
  if (!user || !isReceptionistRole(user.role)) return;

  try {
    remoteQueueUnsubscribe = onSnapshot(doc(db, 'multimedica', NURSING_QUEUE_DOC_ID), (snap) => {
      if (!snap.exists()) return;
      const data = snap.data() || {};
      const queue = Array.isArray(data.queue) ? data.queue : [];
      const hasWork = queue.some(j => j && (j.status === 'en_cola' || j.status === 'puente_inactivo'));
      if (hasWork && !isProcessingDispatchQueue) {
        runLocalDispatchQueue(null, user).catch(() => {});
      }
      dispatchQueueUpdatedEvent({ queue, auditLog: data.auditLog || [] });
    }, (err) => {
      console.warn('[WhatsApp Outbox Listener] Aviso:', err.message);
    });
  } catch (err) {
    console.warn('[WhatsApp Outbox Listener] Error iniciando:', err.message);
  }
}

// ============================================================================
// 5. FLUJO ENTRANTE: RECEPCIÓN DE RESPUESTAS Y CONFIRMACIÓN AUTOMÁTICA
// ============================================================================

/**
 * Procesa un mensaje entrante de WhatsApp (proveniente del puente o webhook),
 * identifica al enfermero por número de teléfono, detecta palabras clave de confirmación,
 * actualiza sus turnos pendientes a 'confirmado' en Firestore y envía acuse de recibo.
 */
export async function processInboundWhatsAppMessage(incomingMsg, options = {}) {
  const { skipAutoReply = false } = options;
  if (!incomingMsg || !incomingMsg.phoneNumber || !incomingMsg.body) {
    return { matched: false, confirmed: false, reason: 'invalid_payload' };
  }

  const rawBody = String(incomingMsg.body).trim();
  const senderPhone = String(incomingMsg.phoneNumber).replace(/[^0-9]/g, '');

  // 1. Verificar si contiene palabra clave / emoji de confirmación
  if (!isConfirmationKeyword(rawBody)) {
    return { matched: false, confirmed: false, reason: 'not_confirmation_keyword' };
  }

  // 2. Identificar al empleado activo por su número de teléfono normalizado
  const liveState = getAppState();
  const activeEmployees = (liveState.administracion_employees || []).filter(e => e && e.status !== 'Inactivo');
  const matchedEmp = activeEmployees.find(emp => {
    const pInfo = resolveEmployeeWhatsAppPhone(emp);
    return pInfo.valid && phonesMatch(pInfo.digits, senderPhone);
  });

  if (!matchedEmp) {
    return { matched: false, confirmed: false, reason: 'unknown_or_inactive_sender' };
  }

  // 3. Buscar roles vigentes/futuros donde el enfermero tenga confirmación en estado 'pendiente'
  const today = getTodayParts();
  const roles = JSON.parse(JSON.stringify(liveState.administracion_enfermeria_roles || []));
  const confirmedMonths = [];
  const confirmedAtIso = new Date().toISOString();
  const normalizedPhoneE164 = senderPhone.length === 8 ? `+502${senderPhone}` : `+${senderPhone}`;

  roles.forEach(roster => {
    if (!roster || !roster.month || roster.month < today.monthKey) return;
    if (!roster.confirmations) return;

    const confKey = Object.keys(roster.confirmations).find(k => isSameNurse(k, matchedEmp.name));
    if (!confKey) return;

    const confEntry = roster.confirmations[confKey];
    if (!confEntry || confEntry.status !== 'pendiente') return;

    roster.confirmations[confKey] = {
      ...confEntry,
      status: 'confirmado',
      confirmedAt: confirmedAtIso,
      fecha_confirmacion: confirmedAtIso,
      confirmationText: rawBody,
      confirmedPhone: normalizedPhoneE164
    };
    roster.updatedAt = confirmedAtIso;
    confirmedMonths.push(roster.month);
  });

  if (confirmedMonths.length === 0) {
    return { matched: true, confirmed: false, employeeName: matchedEmp.name, reason: 'no_pending_shifts' };
  }

  // 4. Persistir confirmación atómicamente en Firestore
  await saveCatalogsAtomic({
    administracion_enfermeria_roles: roles
  });
  liveState.administracion_enfermeria_roles = roles;

  // 5. Registrar en bitácora de auditoría con marca de tiempo y texto exacto recibido
  try {
    const { queue, auditLog } = await readQueueDoc();
    auditLog.unshift({
      id: `wconf-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      type: 'CONFIRMACION_RECIBIDA',
      monthKey: confirmedMonths.join(', '),
      employeeId: matchedEmp.id || null,
      employeeName: matchedEmp.name,
      phone: normalizedPhoneE164,
      eventType: 'CONFIRMACION',
      status: 'confirmado',
      rawReply: rawBody,
      detail: `Confirmado automáticamente por WhatsApp ("${rawBody}") para ${confirmedMonths.map(formatMonthTitle).join(', ')}.`,
      confirmedAt: confirmedAtIso,
      createdAt: confirmedAtIso
    });
    await writeQueueDoc(queue, auditLog);
  } catch (logErr) {
    console.warn('[WhatsApp Confirmación] Aviso guardando auditoría:', logErr.message);
  }

  // 6. Enviar acuse de recibo automático por WhatsApp
  if (!skipAutoReply) {
    const monthsReadable = confirmedMonths.map(formatMonthTitle).join(', ');
    const ackMessage = `✅ Gracias *${matchedEmp.name}*, tus turnos del rol de enfermería (${monthsReadable}) han quedado confirmados en el sistema.\n\n🏥 _Hospital Privado Multimédica Sayaxché_`;
    sendWhatsAppMessageToPatient(normalizedPhoneE164, ackMessage).catch(err => {
      console.warn('[WhatsApp Acuse] No se pudo enviar acuse automático:', err.message);
    });
  }

  console.log(`✅ [WhatsApp Confirmación Automática] ${matchedEmp.name} confirmó (${confirmedMonths.join(', ')}) con: "${rawBody}"`);
  return {
    matched: true,
    confirmed: true,
    employeeName: matchedEmp.name,
    confirmedMonths,
    confirmedAt: confirmedAtIso,
    rawReply: rawBody
  };
}

/**
 * Sondea cada 5 segundos los mensajes entrantes del puente local de WhatsApp
 * cuando el puente está conectado y autenticado en esta estación.
 */
async function pollBridgeIncomingMessages() {
  if (isPollingInbound) return;
  isPollingInbound = true;

  try {
    const status = await checkWhatsAppBridgeStatus();
    if (!status || !status.online || !status.isReady) return;

    const bridgeUrl = status.url || 'http://127.0.0.1:3001';
    const res = await fetch(`${bridgeUrl}/api/incoming-messages?unprocessedOnly=true`, {
      method: 'GET',
      headers: { 'Accept': 'application/json' },
      mode: 'cors'
    });
    if (!res.ok) return;

    const data = await res.json();
    const msgs = Array.isArray(data.messages) ? data.messages : [];
    if (msgs.length === 0) return;

    const ackIds = [];
    for (const msg of msgs) {
      if (!msg || !msg.id) continue;
      if (locallyProcessedInboundIds.has(msg.id)) {
        ackIds.push(msg.id);
        continue;
      }
      locallyProcessedInboundIds.add(msg.id);
      ackIds.push(msg.id);

      try {
        await processInboundWhatsAppMessage(msg);
      } catch (procErr) {
        console.warn('[WhatsApp Inbound] Aviso procesando mensaje entrante:', procErr.message);
      }
    }

    if (ackIds.length > 0) {
      fetch(`${bridgeUrl}/api/incoming-messages/ack`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        mode: 'cors',
        body: JSON.stringify({ ids: ackIds })
      }).catch(() => {});
    }
  } catch (_) {
    // Si el puente local tiene una versión anterior sin /api/incoming-messages, fallar silenciosamente
  } finally {
    isPollingInbound = false;
  }
}

export function startInboundConfirmationPolling() {
  if (inboundPollingTimer) return;
  inboundPollingTimer = setInterval(() => {
    pollBridgeIncomingMessages().catch(() => {});
  }, 5000);
  // Primera consulta rápida tras conectar
  setTimeout(() => pollBridgeIncomingMessages().catch(() => {}), 1500);
}

export function stopInboundConfirmationPolling() {
  if (inboundPollingTimer) {
    clearInterval(inboundPollingTimer);
    inboundPollingTimer = null;
  }
}

/**
 * Permite registrar manualmente la confirmación de un enfermero desde la jefatura
 * o simular una respuesta entrante para validación.
 */
export async function manualConfirmNurseRoster(monthKey, employeeName, replyNote = 'Confirmado manualmente en sistema') {
  const liveState = getAppState();
  const roles = JSON.parse(JSON.stringify(liveState.administracion_enfermeria_roles || []));
  const roster = roles.find(r => r && r.month === monthKey);
  if (!roster) throw new Error(`No se encontró el rol para el periodo ${monthKey}.`);

  const nowIso = new Date().toISOString();
  roster.confirmations = roster.confirmations || {};
  const existingKey = Object.keys(roster.confirmations).find(k => isSameNurse(k, employeeName)) || employeeName;
  const prev = roster.confirmations[existingKey] || {};

  roster.confirmations[existingKey] = {
    ...prev,
    employeeName: existingKey,
    status: 'confirmado',
    confirmedAt: nowIso,
    fecha_confirmacion: nowIso,
    confirmationText: replyNote
  };
  roster.updatedAt = nowIso;

  await saveCatalogsAtomic({ administracion_enfermeria_roles: roles });
  liveState.administracion_enfermeria_roles = roles;

  try {
    const { queue, auditLog } = await readQueueDoc();
    auditLog.unshift({
      id: `wconf-man-${Date.now()}`,
      type: 'CONFIRMACION_RECIBIDA',
      monthKey,
      employeeName: existingKey,
      phone: prev.phone || null,
      eventType: 'CONFIRMACION_MANUAL',
      status: 'confirmado',
      rawReply: replyNote,
      detail: `Confirmación registrada para ${existingKey} (${formatMonthTitle(monthKey)}): "${replyNote}"`,
      confirmedAt: nowIso,
      createdAt: nowIso
    });
    await writeQueueDoc(queue, auditLog);
  } catch (_) {}

  return true;
}
