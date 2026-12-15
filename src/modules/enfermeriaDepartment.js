// src/modules/enfermeriaDepartment.js
import { getAppState, saveAppState, saveToFirestore, saveCatalogDirectly, removeFromFirestore } from '../main.js';
import { db, doc, setDoc } from '../firebase.js';
import logoUrl from '../assets/logo.jpg';
import { WATERMARK_PRINT_STYLE } from '../assets/watermarkBase64.js';
import {
  detectRosterChanges,
  dispatchNursingRosterNotifications,
  findActiveWhatsAppBridge,
  getNursingWhatsAppQueueAndLog,
  retryPendingNursingNotifications,
  manualConfirmNurseRoster,
  processInboundWhatsAppMessage
} from '../utils/nursingWhatsAppService.js';

// Instantáneas guardadas por mes para detectar exactamente qué enfermeros fueron modificados al pulsar "Guardar Rol"
const lastSavedRosterSnapshots = {};

function showWhatsAppDispatchFeedback(res, contextLabel = 'Rol de Turnos') {
  if (!res || res.totalTargets === 0) return;
  if (res.bridgeMode === 'none' && res.pendingBridgeCount > 0) {
    showNursingToast(
      `⚠️ ${contextLabel} guardado. ${res.pendingBridgeCount} notificación(es) quedaron en cola y se enviarán en segundo plano apenas Recepción tenga activo su puente WhatsApp.`,
      'info',
      6500
    );
  } else if (res.bridgeMode === 'remote' && res.queuedRemoteCount > 0) {
    showNursingToast(
      `📲 ${res.queuedRemoteCount} notificación(es) enviándose en segundo plano desde Recepcionista (${res.bridgeOwner || 'Recepción'}).`,
      'success',
      4800
    );
  } else if (res.sentCount > 0) {
    const missingNote = res.missingPhoneCount > 0 ? ` (${res.missingPhoneCount} sin teléfono válido)` : '';
    showNursingToast(
      `📲 Enviando ${res.sentCount} resumen(es) en segundo plano desde Recepcionista (${res.bridgeOwner || 'Recepción'})${missingNote}.`,
      'success',
      4800
    );
  } else if (res.missingPhoneCount > 0) {
    showNursingToast(
      `⚠️ ${contextLabel} guardado, pero ${res.missingPhoneCount} colaborador(es) no tienen número de WhatsApp válido registrado.`,
      'info',
      5000
    );
  }
}

async function notifyShiftChangeParticipants(changesList, state, eventType = 'CAMBIO_TURNO') {
  if (!Array.isArray(changesList) || changesList.length === 0) return;
  const byMonth = new Map();
  const allEmployees = state.administracion_employees || [];

  changesList.forEach(ch => {
    if (!ch) return;
    const mKey = ch.month || (ch.date ? String(ch.date).substring(0, 7) : '');
    if (!mKey) return;
    if (!byMonth.has(mKey)) byMonth.set(mKey, new Map());
    const monthMap = byMonth.get(mKey);
    const dayNum = ch.date ? parseInt(String(ch.date).split('-')[2], 10) : null;

    const addParty = (empName, roleInSwap, otherPartyName) => {
      if (!empName) return;
      const matchedEmp = allEmployees.find(e => e && isSameNursingPerson(e.name, empName)) || {
        id: null,
        name: empName,
        department: 'Enfermería'
      };
      const canonicalName = matchedEmp.name || empName;
      monthMap.set(canonicalName, {
        employee: matchedEmp,
        eventType,
        changedDays: dayNum ? [{
          day: dayNum,
          oldShift: roleInSwap === 'cedente' ? (ch.shift || 'M') : 'L',
          newShift: eventType === 'PERMUTA_ANULADA'
            ? (roleInSwap === 'cedente' ? (ch.shift || 'M') : 'L')
            : (roleInSwap === 'cedente' ? 'L' : (ch.shift || 'M')),
          kind: eventType === 'PERMUTA_ANULADA' ? 'modificado' : (roleInSwap === 'cedente' ? 'anulado' : 'agregado')
        }] : [],
        swapDetails: {
          voucherNumber: ch.voucherNumber,
          date: ch.date,
          shift: ch.shift,
          roleInSwap: eventType === 'PERMUTA_ANULADA' ? 'reversion' : roleInSwap,
          otherPartyName,
          summaryText: eventType === 'PERMUTA_ANULADA'
            ? `Se revirtió la boleta #${ch.voucherNumber} con ${otherPartyName}; tu programación original fue restaurada.`
            : null
        }
      });
    };

    addParty(ch.originalEmpName, 'cedente', ch.replacementEmpName);
    addParty(ch.replacementEmpName, 'reemplazante', ch.originalEmpName);
  });

  for (const [mKey, entriesMap] of byMonth.entries()) {
    const rosterObj = (state.administracion_enfermeria_roles || []).find(r => r && r.month === mKey);
    if (!rosterObj) continue;
    const affectedEntries = Array.from(entriesMap.values());
    if (affectedEntries.length === 0) continue;
    const res = await dispatchNursingRosterNotifications({
      state,
      rosterObj,
      monthKey: mKey,
      affectedEntries
    });
    showWhatsAppDispatchFeedback(res, 'Cambio de Turno');
  }
}

// ==============================================================================
// 👩‍⚕️ SUBMÓDULO: GESTIÓN INTEGRAL DEL DEPARTAMENTO DE ENFERMERÍA (RRHH)
// ==============================================================================

// Catálogo Oficial de Turnos y Códigos para Personal de Enfermería
export const SHIFT_TYPES = {
  'M': { code: 'M', name: 'Mañana', hours: 6, schedule: '07:00 - 13:00', bg: '#0284c7', color: '#ffffff', lightBg: 'rgba(2, 132, 199, 0.15)', desc: 'Turno Matutino (7am a 13pm)' },
  'T': { code: 'T', name: 'Tarde', hours: 6, schedule: '13:00 - 19:00', bg: '#16a34a', color: '#ffffff', lightBg: 'rgba(22, 163, 74, 0.15)', desc: 'Turno Vespertino (13pm a 19pm)' },
  'N': { code: 'N', name: 'Noche', hours: 12, schedule: '19:00 - 07:00', bg: '#dc2626', color: '#ffffff', lightBg: 'rgba(220, 38, 38, 0.15)', desc: 'Turno Nocturno (19pm a 7am)' },
  'MX': { code: 'MX', name: 'Mixto', hours: 12, schedule: '07:00 - 19:00', bg: '#0891b2', color: '#ffffff', lightBg: 'rgba(8, 145, 178, 0.15)', desc: 'Turno Mixto (7am a 19pm)' },
  'M/T': { code: 'M/T', name: 'Mixto (M/T)', hours: 12, schedule: '07:00 - 19:00', bg: '#0891b2', color: '#ffffff', lightBg: 'rgba(8, 145, 178, 0.15)', desc: 'Turno Mixto (7am a 19pm)' },
  '8H': { code: '8H', name: '8 Horas', hours: 8, schedule: '07:00 - 16:00', bg: '#6366f1', color: '#ffffff', lightBg: 'rgba(99, 102, 241, 0.15)', desc: 'Jornada 8 Horas (7am a 16pm)' },
  '18H': { code: '18H', name: 'Especial 18 Horas', hours: 18, schedule: '19:00 - 13:00', bg: '#ca8a04', color: '#ffffff', lightBg: 'rgba(202, 138, 4, 0.2)', desc: 'Turno Especial 18 Horas (7pm a 13pm)' },
  '24H': { code: '24H', name: 'Especial 24 Horas', hours: 24, schedule: '07:00 - 07:00', bg: '#ea580c', color: '#ffffff', lightBg: 'rgba(234, 88, 12, 0.2)', desc: 'Turno Especial 24 Horas (7am a 7am)' },
  'D': { code: 'D', name: '8 Horas / Diurno', hours: 8, schedule: '07:00 - 16:00', bg: '#6366f1', color: '#ffffff', lightBg: 'rgba(99, 102, 241, 0.15)', desc: 'Jornada 8 Horas Diurna Fija (7am a 16pm)' },
  'L': { code: 'L', name: 'Libre', hours: 0, schedule: 'Descanso Reglamentario', bg: '#64748b', color: '#ffffff', lightBg: 'rgba(100, 116, 139, 0.15)', desc: 'Descanso / Libre' },
  'P': { code: 'P', name: 'Permiso / Licencia', hours: 0, schedule: 'Permiso Oficial Autorizado', bg: '#db2777', color: '#ffffff', lightBg: 'rgba(219, 39, 119, 0.15)', desc: 'Permiso / Licencia' }
};

// Plantilla Maestra Oficial de Enfermería para el ROL DE TURNOS (Personal Asistencial Rotativo de Sayaxché Petén)
// NOTA: Vanessa Morales está EXCLUIDA del rol rotativo por ser la Jefa del Departamento de Enfermería.
export const DEFAULT_NURSING_ROSTER_SAMPLE = [
  { name: 'E. ALBERTO LUCAS', role: 'ENFERMERO', isJefa: false, isFixed8h: false, shifts: ['L','L','18H','24H','L','L','N','L','L','18H','24H','L','L','N','L','L','18H','24H','L','L','N','L','L','18H','24H','L','L','N','L','L','18H'] },
  { name: 'A.E. SONIA AX', role: 'AUXILIAR DE ENFERMERIA', isJefa: false, isFixed8h: false, shifts: ['L','M','N','T','N','L','M','N','T','L','L','M','N','T','N','L','M','T','M/T','L','L','N','L','M','N','T','N','L','L','N','L'] },
  { name: 'A.E. AURA CHOC', role: 'AUXILIAR DE ENFERMERIA', isJefa: false, isFixed8h: false, shifts: ['L','N','L','T','M/T','L','M','N','T','L','L','18H','M','L','L','L','L','M','T','M/T','L','L','N','L','L','M','N','T','N','L','L'] },
  { name: 'E. FRANKLYN JUAREZ', role: 'ENFERMERO', isJefa: false, isFixed8h: false, shifts: ['L','N','T','N','L','T','L','N','L','L','18H','L','L','M','N','L','18H','L','M','N','L','L','M','T','18H','L','L','N','L','L','18H'] },
  { name: 'GAVINO HERNANDEZ', role: 'ENFERMERO', isJefa: false, isFixed8h: false, shifts: ['N','L','M','L','N','T','T','M','N','T','L','T','M','N','L','M','L','L','N','T','M','T','T','M','L','L','M','L','L','M','L'] },
  { name: 'A.E. JARVI SON', role: 'AUXILIAR DE ENFERMERIA', isJefa: false, isFixed8h: false, shifts: ['N','T','T','L','M','N','T','L','T','T','N','M','M','T','N','T','M','L','M','N','T','T','M','N','T','N','L','L','T','T','M'] },
  { name: 'A.E. WILSON XOL', role: 'AUXILIAR DE ENFERMERIA', isJefa: false, isFixed8h: false, shifts: ['N','T','L','M','T','N','T','L','M','N','T','M','M','L','M','N','T','M','L','N','T','T','M','N','L','T','M','T','N','T','M'] },
  { name: 'E. DOLORES TZUNJA', role: 'ENFERMERA', isJefa: false, isFixed8h: false, shifts: ['M','N','L','M','T','N','L','M','M','M','M','L','M','N','T','N','L','M','T','L','M','N','T','T','M','M','T','M','L','L','N'] },
  { name: 'A.E. GILBER TOC', role: 'AUXILIAR DE ENFERMERIA', isJefa: false, isFixed8h: false, shifts: ['T','M','N','L','M','M','T','T','M','M','L','N','T','M','M','T','M','L','M','M','T','T','M','T','M','L','N','T','T','M','N'] },
  { name: 'A.E. ESTER COC', role: 'AUXILIAR DE ENFERMERIA', isJefa: false, isFixed8h: false, shifts: ['T','M','M','N','L','M','N','T','M','T','M','T','N','T','T','M','T','L','M','M','T','N','T','M','L','M','T','N','L','N','T'] },
  { name: 'A.E. MARIELA CHOC', role: 'AUXILIAR DE ENFERMERIA', isJefa: false, isFixed8h: false, shifts: ['M','T','M','L','N','T','M','M','N','L','M','M','N','T','M','M','T','L','N','T','M','N','T','L','M','M','L','M','M','M','N'] }
];

// ==============================================================================
// 🔍 UTILIDADES DE IDENTIDAD, DEDUPLICACIÓN Y GESTIÓN DE BAJAS LABORALES
// ==============================================================================

export function normalizeNursingPersonName(str) {
  return String(str || '')
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    // Eliminar prefijos clínicos oficiales y abreviaturas
    .replace(/^(a\.e\.|ae\.|ae|e\.|lic\.|lic|dr\.|dr|dra\.|dra|enf\.|enf|aux\.|aux)\s+/gi, '')
    .replace(/\s+(a\.e\.|ae\.|ae|e\.|lic\.|lic|dr\.|dr|dra\.|dra|enf\.|enf|aux\.|aux)\s+/gi, ' ')
    .replace(/[^a-z0-9\s]/g, '')
    .replace(/v/g, 'b')
    .replace(/y/g, 'i')
    .replace(/\s+/g, ' ')
    .trim();
}

export function isSameNursingPerson(nameA, nameB) {
  if (!nameA || !nameB) return false;
  const nA = normalizeNursingPersonName(nameA);
  const nB = normalizeNursingPersonName(nameB);
  if (nA === nB) return true;
  if (!nA || !nB) return false;

  const tokensA = nA.split(' ').filter(t => t.length >= 2);
  const tokensB = nB.split(' ').filter(t => t.length >= 2);
  if (tokensA.length >= 2 && tokensB.length >= 2) {
    const aInB = tokensA.every(t => tokensB.includes(t));
    const bInA = tokensB.every(t => tokensA.includes(t));
    if (aInB || bInA) return true;
  }
  return false;
}

export function getEmployeeExitInfo(emp, targetMonth, state) {
  if (!emp) return { isInactive: false, exitDate: null, exitMonth: null, exitDay: null };

  let exitDate = emp.exitDate || null;
  if (!exitDate && state && state.administracion_liquidaciones) {
    const liq = state.administracion_liquidaciones.find(l => 
      (l.employeeId && l.employeeId === emp.id) || 
      isSameNursingPerson(l.employeeName, emp.name)
    );
    if (liq && liq.exitDate) {
      exitDate = liq.exitDate;
      emp.exitDate = exitDate;
      emp.status = 'Inactivo';
      if (liq.reason && !emp.exitReason) emp.exitReason = liq.reason;
    }
  }

  if (!exitDate) {
    const isInactive = emp.status === 'Inactivo';
    return { isInactive, exitDate: null, exitMonth: null, exitDay: null };
  }

  const [ey, em, ed] = exitDate.split('-');
  const exitMonth = `${ey}-${em}`;
  const exitDay = parseInt(ed, 10);

  return {
    isInactive: true,
    exitDate: exitDate,
    exitMonth: exitMonth,
    exitDay: !isNaN(exitDay) ? exitDay : null
  };
}

function normalizeTextNoAccents(str) {
  return String(str || '')
    .toLowerCase()
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .trim();
}

const NON_NURSING_POSITION_REGEX = /\b(administracion|administrador|administrativo|administrativa|lavanderia|limpieza|mantenimiento|intendencia|conserje|aseo|servicios generales|laboratorio|laboratorista|farmacia|farmaceutico|farmaceutica|recepcion|recepcionista|secretaria|secretario|contador|contabilidad|cajero|cajera|medico|medica|doctor|doctora|cirujano|cirujana|anestesiologo|anestesiologa|radiologo|radiologa|imagenologia|bodega|bodeguero|bodeguera|guardia|seguridad|chofer|piloto|cocina|cocinero|cocinera|gerencia|gerente|sistemas|informatica)\b/i;

const NON_NURSING_DEPT_REGEX = /\b(administracion|lavanderia|limpieza|mantenimiento|laboratorio|farmacia|imagenologia|consulta externa)\b/i;

/**
 * Determina estrictamente si un empleado pertenece al Departamento de Enfermería.
 * Excluye personal de Administración, Lavandería, Limpieza y Mantenimiento, Laboratorio, etc.,
 * aunque hayan sido guardados accidentalmente bajo el departamento por defecto "Enfermería".
 */
export function isNursingDepartmentEmployee(emp) {
  if (!emp) return false;
  const dept = normalizeTextNoAccents(emp.department);
  const pos = normalizeTextNoAccents(emp.position || emp.role);
  const name = normalizeTextNoAccents(emp.name);

  if (name.includes('vanessa morales')) return true;

  // 1. Si el puesto/cargo es explícitamente de enfermería, incluir
  const isExplicitNursingPos = /enfermer|\ba\.?\s*e\.?\b|aux\.?\s*(de\s*)?enferm|jefa?\s*(de\s*)?(departamento\s*de\s*)?enferm/i.test(pos);
  if (isExplicitNursingPos) return true;

  // 2. Excluir explícitamente puestos de otras áreas (Administración, Lavandería, Limpieza y Mantenimiento, Laboratorio, etc.)
  if (NON_NURSING_POSITION_REGEX.test(pos)) return false;

  // 3. Excluir departamentos explícitamente no asistenciales de enfermería si no tienen puesto de enfermería
  if (NON_NURSING_DEPT_REGEX.test(dept)) return false;

  // 4. Prefijo clínico oficial de enfermería en el nombre o plantilla base
  const hasNursingNamePrefix = /^(a\.e\.|ae\.|e\.)\s+/i.test(String(emp.name || '').trim());
  const inSample = DEFAULT_NURSING_ROSTER_SAMPLE.some(s => isSameNursingPerson(s.name, emp.name));
  if (hasNursingNamePrefix || inSample) return true;

  // 5. Fallback conservador: solo si el departamento es Enfermería y el puesto no contradice
  if (dept.includes('enfermer') && (!pos || pos.includes('asistencial') || pos.includes('clinico') || pos.includes('turno'))) {
    return true;
  }

  return false;
}

export function deduplicateAndSanitizeNursingStaff(state) {
  if (!state) return { changed: false, removedIds: [] };
  state.administracion_employees = Array.isArray(state.administracion_employees) ? state.administracion_employees : [];
  state.administracion_enfermeria_roles = Array.isArray(state.administracion_enfermeria_roles) ? state.administracion_enfermeria_roles : [];
  state.administracion_liquidaciones = Array.isArray(state.administracion_liquidaciones) ? state.administracion_liquidaciones : [];

  let changed = false;

  // 1. Saneamiento de matrices schedule en todos los roles: eliminar claves duplicadas y personal ajeno a Enfermería (preservando historial pasado)
  const nowDateSan = new Date();
  const curMonthSan = `${nowDateSan.getFullYear()}-${String(nowDateSan.getMonth() + 1).padStart(2, '0')}`;
  const curDaySan = nowDateSan.getDate();

  state.administracion_enfermeria_roles.forEach(roster => {
    if (!roster || !roster.schedule) return;
    const keys = Object.keys(roster.schedule);
    const keyShiftCounts = {};

    keys.forEach(k => {
      // Eliminar del schedule a colaboradores que explícitamente NO pertenecen a Enfermería (Administración, Lavandería, Limpieza, etc.)
      // Respetando turnos pasados ya cumplidos si existieran (para no alterar reportes históricos tras un cambio de cargo).
      const matchedEmp = state.administracion_employees.find(e => e && isSameNursingPerson(e.name, k));
      if (matchedEmp && !isNursingDepartmentEmployee(matchedEmp)) {
        const schedObj = roster.schedule[k] || {};
        const rMonth = String(roster.month || '');
        const hasPastWorked = Object.keys(schedObj).some(dKey => {
          const dNum = parseInt(dKey, 10);
          if (isNaN(dNum)) return false;
          if (rMonth > curMonthSan) return false;
          if (rMonth === curMonthSan && dNum > curDaySan) return false;
          const v = schedObj[dKey];
          return Boolean(v && v !== 'L' && v !== 'BAJA' && v !== '-');
        });

        if (!hasPastWorked || rMonth > curMonthSan) {
          delete roster.schedule[k];
          changed = true;
          return;
        } else if (rMonth === curMonthSan) {
          // Conservar días pasados (<= curDaySan) y limpiar días futuros (> curDaySan)
          Object.keys(schedObj).forEach(dKey => {
            const dNum = parseInt(dKey, 10);
            if (!isNaN(dNum) && dNum > curDaySan && schedObj[dKey] !== 'BAJA') {
              schedObj[dKey] = 'BAJA';
              changed = true;
            }
          });
        }
      }

      let activeCount = 0;
      const sched = roster.schedule[k] || {};
      Object.keys(sched).forEach(d => {
        const val = sched[d];
        if (val && val !== 'L' && val !== 'BAJA' && val !== '-' && val !== 'P') {
          activeCount++;
        }
      });
      keyShiftCounts[k] = activeCount;
    });

    const activeKeys = Object.keys(roster.schedule);
    for (let i = 0; i < activeKeys.length; i++) {
      for (let j = i + 1; j < activeKeys.length; j++) {
        const k1 = activeKeys[i];
        const k2 = activeKeys[j];
        if (roster.schedule[k1] && roster.schedule[k2] && isSameNursingPerson(k1, k2)) {
          const c1 = keyShiftCounts[k1] || 0;
          const c2 = keyShiftCounts[k2] || 0;
          if (c1 === 0 && c2 > 0) {
            delete roster.schedule[k1];
            changed = true;
          } else if (c2 === 0 && c1 > 0) {
            delete roster.schedule[k2];
            changed = true;
          } else if (c1 === 0 && c2 === 0) {
            delete roster.schedule[k2];
            changed = true;
          }
        }
      }
    }

    if (roster.schedule['VANESSA MORALES']) {
      delete roster.schedule['VANESSA MORALES'];
      changed = true;
    }
  });

  // 2. Deduplicar lista de empleados en state.administracion_employees (ESTRICTAMENTE PARA PERSONAL DE ENFERMERÍA)
  const isNursingMember = (emp) => isNursingDepartmentEmployee(emp);

  const consolidated = [];
  const removedIds = [];

  state.administracion_employees.forEach(emp => {
    if (!emp) return;

    // Colaboradores que NO son de Enfermería (Administración, Médicos, Intendencia, Recepción, etc.) no deben ser tocados aquí
    if (!isNursingMember(emp)) {
      consolidated.push(emp);
      return;
    }

    const existingIdx = consolidated.findIndex(e => isNursingMember(e) && isSameNursingPerson(e.name, emp.name));
    if (existingIdx === -1) {
      const exitInfo = getEmployeeExitInfo(emp, null, state);
      if (exitInfo.exitDate) {
        emp.status = 'Inactivo';
        emp.exitDate = exitInfo.exitDate;
      }
      consolidated.push(emp);
    } else {
      const canonical = consolidated[existingIdx];
      if (emp.id && emp.id !== canonical.id) {
        removedIds.push(emp.id);
      }

      // Preservar códigos alias
      canonical.alias_codes = canonical.alias_codes || [];
      if (canonical.employee_code && !canonical.alias_codes.includes(canonical.employee_code)) {
        canonical.alias_codes.push(canonical.employee_code);
      }
      if (emp.employee_code && !canonical.alias_codes.includes(emp.employee_code)) {
        canonical.alias_codes.push(emp.employee_code);
      }
      if (Array.isArray(emp.alias_codes)) {
        emp.alias_codes.forEach(a => {
          if (!canonical.alias_codes.includes(a)) canonical.alias_codes.push(a);
        });
      }

      // Si el duplicado tiene prefijo oficial (A.E. o E.) y el canónico no, adoptar el nombre oficial
      const hasPrefix = /^(a\.e\.|e\.|lic\.)/i.test(emp.name);
      if (hasPrefix && !/^(a\.e\.|e\.|lic\.)/i.test(canonical.name)) {
        canonical.name = emp.name;
      }

      // Propagar baja laboral
      if (emp.status === 'Inactivo' || emp.exitDate) {
        canonical.status = 'Inactivo';
        canonical.exitDate = emp.exitDate || canonical.exitDate;
        canonical.exitReason = emp.exitReason || canonical.exitReason;
      }
      if (emp.resignationDoc && !canonical.resignationDoc) {
        canonical.resignationDoc = emp.resignationDoc;
      }
      changed = true;
    }
  });

  if (consolidated.length !== state.administracion_employees.length) {
    state.administracion_employees = consolidated;
    changed = true;
  }

  // 3. Deduplicar solicitudes pendientes duplicadas exactamente iguales (misma boleta, fecha, turno y enfermeros)
  if (Array.isArray(state.administracion_enfermeria_cambios) && state.administracion_enfermeria_cambios.length > 1) {
    const seenPendingSigs = new Set();
    const cleanedCambios = [];
    state.administracion_enfermeria_cambios.forEach(c => {
      if (!c) return;
      if (c.status === 'Pendiente') {
        const sig = [
          String(c.voucherNumber || '').trim(),
          String(c.date || '').trim(),
          String(c.shift || '').trim(),
          normalizeNursingPersonName(c.originalEmpName),
          normalizeNursingPersonName(c.replacementEmpName)
        ].join('|');
        if (seenPendingSigs.has(sig)) {
          changed = true;
          return;
        }
        seenPendingSigs.add(sig);
      }
      cleanedCambios.push(c);
    });
    if (cleanedCambios.length !== state.administracion_enfermeria_cambios.length) {
      state.administracion_enfermeria_cambios = cleanedCambios;
    }
  }

  return { changed, removedIds };
}

function showNursingToast(message, type = 'success', durationMs = 3000) {
  if (typeof document === 'undefined') return;
  let toast = document.getElementById('nursing-floating-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'nursing-floating-toast';
    toast.style.cssText = 'position: fixed; bottom: 24px; right: 24px; z-index: 999999; padding: 12px 18px; border-radius: 10px; font-size: 0.88rem; font-weight: 700; color: #ffffff; box-shadow: 0 12px 30px rgba(0,0,0,0.35); transition: opacity 0.25s ease, transform 0.25s ease; pointer-events: none; max-width: 440px; line-height: 1.4;';
    document.body.appendChild(toast);
  }
  const bg = type === 'error' ? '#dc2626' : type === 'info' ? '#0284c7' : '#16a34a';
  toast.style.background = bg;
  toast.textContent = message;
  toast.style.opacity = '1';
  toast.style.transform = 'translateY(0)';
  if (toast._hideTimer) clearTimeout(toast._hideTimer);
  toast._hideTimer = setTimeout(() => {
    toast.style.opacity = '0';
    toast.style.transform = 'translateY(10px)';
  }, durationMs);
}

function updateNursingPendingBadges(state) {
  if (typeof document === 'undefined' || !state) return;
  const cambiosBtn = document.getElementById('enf-subtab-cambios');
  if (cambiosBtn) {
    const pendingCount = (state.administracion_enfermeria_cambios || []).filter(c => c && c.status === 'Pendiente').length;
    let badge = cambiosBtn.querySelector('.enf-pending-badge');
    if (!badge) {
      badge = cambiosBtn.querySelector('span[style*="position: absolute"]');
    }
    if (pendingCount > 0) {
      if (!badge) {
        badge = document.createElement('span');
        badge.className = 'enf-pending-badge';
        badge.style.cssText = 'position: absolute; top: -5px; right: -5px; background: #ef4444; color: #fff; font-size: 0.65rem; padding: 2px 6px; border-radius: 10px; font-weight: bold;';
        cambiosBtn.appendChild(badge);
      }
      badge.textContent = String(pendingCount);
    } else if (badge) {
      badge.remove();
    }
  }
  const permisosBtn = document.getElementById('enf-subtab-permisos');
  if (permisosBtn) {
    const pendingPerm = (state.administracion_enfermeria_permisos || []).filter(p => p && p.status === 'Pendiente').length;
    let badge = permisosBtn.querySelector('span[style*="position: absolute"]');
    if (pendingPerm > 0) {
      if (!badge) {
        badge = document.createElement('span');
        badge.style.cssText = 'position: absolute; top: -5px; right: -5px; background: #3b82f6; color: #fff; font-size: 0.65rem; padding: 2px 6px; border-radius: 10px; font-weight: bold;';
        permisosBtn.appendChild(badge);
      }
      badge.textContent = String(pendingPerm);
    } else if (badge) {
      badge.remove();
    }
  }
}

let activeEnfSubTab = 'rol-turnos';
let currentRosterMonth = new Date().toISOString().substring(0, 7);
let showAllShiftChanges = false;

export function isUserJefaEnfermeria(currentUser) {
  if (!currentUser) return false;
  const role = String(currentUser.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const name = String(currentUser.name || '').toLowerCase();
  const id = String(currentUser.id || '').toLowerCase();
  return role.includes('enfermer') || 
         role.includes('jefa') || 
         name.includes('vanessa morales') || 
         role.includes('admin') || 
         role.includes('medico 1') || 
         role.includes('medico_1') || 
         role.includes('medico1') || 
         role.includes('atribuciones administrador') ||
         id === 'u-med-1' ||
         name === 'administrador';
}

export function isUserShiftAuthorizer(currentUser) {
  if (!currentUser) return false;
  const role = String(currentUser.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const name = String(currentUser.name || '').toLowerCase();
  const id = String(currentUser.id || '').toLowerCase();
  return role.includes('admin') || 
         role.includes('medico 1') || 
         role.includes('medico_1') || 
         role.includes('medico1') || 
         role.includes('atribuciones administrador') || 
         id === 'u-med-1' || 
         name === 'administrador' ||
         name.includes('administrador');
}

export function canUserManageShiftChanges(currentUser) {
  let user = currentUser;
  if (!user) {
    try {
      const raw = sessionStorage.getItem('medflow_logged_user') || sessionStorage.getItem('medflow_user');
      if (raw) user = JSON.parse(raw);
    } catch(e) {}
  }
  if (!user) return false;

  const role = String(user.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const name = String(user.name || '').toLowerCase();
  const id = String(user.id || '').toLowerCase();
  
  // Habilitado para usuarios con rol de ENFERMERO (o enfermera / auxiliar / jefa), además de Administrador y Médico 1
  return role.includes('enfermer') || 
         role.startsWith('enf') || 
         name.startsWith('enf.') || 
         role.includes('jefa') || 
         role.includes('admin') || 
         role.includes('medico 1') || 
         role.includes('medico_1') || 
         role.includes('medico1') || 
         role.includes('atribuciones administrador') ||
         id === 'u-med-1' ||
         name === 'administrador' ||
         name.includes('administrador') ||
         name.includes('vanessa morales');
}

export function isUserEnfermero(currentUser) {
  let user = currentUser;
  if (!user) {
    try {
      const raw = sessionStorage.getItem('medflow_logged_user') || sessionStorage.getItem('medflow_user');
      if (raw) user = JSON.parse(raw);
    } catch(e) {}
  }
  if (!user) return false;
  const role = String(user.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  return role.includes('enfermer') || role.startsWith('enf');
}

export function isEmployeeJefa(emp) {
  if (!emp) return false;
  const name = String(emp.name || '').toLowerCase();
  const pos = String(emp.position || emp.role || '').toLowerCase();
  return name.includes('vanessa morales') || pos.includes('jefa') || pos.includes('jefe') || emp.isJefa === true;
}

export function renderRrhhEnfermeria(container, state) {
  state.administracion_enfermeria_roles = state.administracion_enfermeria_roles || [];
  state.administracion_enfermeria_cambios = state.administracion_enfermeria_cambios || [];
  state.administracion_enfermeria_permisos = state.administracion_enfermeria_permisos || [];
  state.administracion_employees = state.administracion_employees || [];

  const sanitizeResult = deduplicateAndSanitizeNursingStaff(state);
  ensureNursingEmployeesSeeded(state);
  if (sanitizeResult.changed) {
    saveAppState(state);
  }

  const pendingChangesCount = state.administracion_enfermeria_cambios.filter(c => c.status === 'Pendiente').length;
  const pendingPermitsCount = state.administracion_enfermeria_permisos.filter(p => p.status === 'Pendiente').length;

  container.innerHTML = `
    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1.25rem; flex-wrap: wrap; gap: 10px;">
      <div>
        <h2 style="font-size: 1.25rem; color: var(--accent-primary); margin: 0; display: flex; align-items: center; gap: 8px;">
          <span>👩‍⚕️</span> Gestión Departamento de Enfermería
        </h2>
        <p style="font-size: 0.8rem; color: var(--text-muted); margin: 2px 0 0 0;">
          Rol mensual de turnos asistenciales, matriz de idoneidad y equidad, flujo de cambio de turnos y permisos de jornada.
        </p>
      </div>

      <div style="display: flex; gap: 8px; background: rgba(0,0,0,0.25); padding: 4px; border-radius: 8px; border: 1px solid var(--border-color); overflow-x: auto;">
        <button class="btn ${activeEnfSubTab === 'rol-turnos' ? 'btn-primary' : 'btn-secondary'} btn-small" id="enf-subtab-rol" style="padding: 6px 12px; font-size: 0.8rem;">
          📅 Rol de Turnos
        </button>
        <button class="btn ${activeEnfSubTab === 'cambios' ? 'btn-primary' : 'btn-secondary'} btn-small" id="enf-subtab-cambios" style="padding: 6px 12px; font-size: 0.8rem; position: relative;">
          🔄 Cambio de Turnos
          ${pendingChangesCount > 0 ? `<span style="position: absolute; top: -5px; right: -5px; background: #ef4444; color: #fff; font-size: 0.65rem; padding: 2px 6px; border-radius: 10px; font-weight: bold;">${pendingChangesCount}</span>` : ''}
        </button>
        <button class="btn ${activeEnfSubTab === 'permisos' ? 'btn-primary' : 'btn-secondary'} btn-small" id="enf-subtab-permisos" style="padding: 6px 12px; font-size: 0.8rem; position: relative;">
          📝 Permisos y Licencias
          ${pendingPermitsCount > 0 ? `<span style="position: absolute; top: -5px; right: -5px; background: #3b82f6; color: #fff; font-size: 0.65rem; padding: 2px 6px; border-radius: 10px; font-weight: bold;">${pendingPermitsCount}</span>` : ''}
        </button>
        <button class="btn ${activeEnfSubTab === 'personal' ? 'btn-primary' : 'btn-secondary'} btn-small" id="enf-subtab-personal" style="padding: 6px 12px; font-size: 0.8rem;">
          👥 Plantilla Enfermería
        </button>
      </div>
    </div>

    <div id="enf-content-area"></div>
  `;

  document.getElementById('enf-subtab-rol').addEventListener('click', () => { activeEnfSubTab = 'rol-turnos'; renderRrhhEnfermeria(container, state); });
  document.getElementById('enf-subtab-cambios').addEventListener('click', () => { activeEnfSubTab = 'cambios'; renderRrhhEnfermeria(container, state); });
  document.getElementById('enf-subtab-permisos').addEventListener('click', () => { activeEnfSubTab = 'permisos'; renderRrhhEnfermeria(container, state); });
  document.getElementById('enf-subtab-personal').addEventListener('click', () => { activeEnfSubTab = 'personal'; renderRrhhEnfermeria(container, state); });

  const contentArea = document.getElementById('enf-content-area');

  if (activeEnfSubTab === 'rol-turnos') {
    renderEnfermeriaRosterView(contentArea, state);
  } else if (activeEnfSubTab === 'cambios') {
    renderEnfermeriaShiftChangesView(contentArea, state);
  } else if (activeEnfSubTab === 'permisos') {
    renderEnfermeriaPermitsView(contentArea, state);
  } else if (activeEnfSubTab === 'personal') {
    renderEnfermeriaStaffDirectoryView(contentArea, state);
  }
}

let lastRosterScrollLeft = 0;

function renderEnfermeriaRosterView(container, state) {
  const existingScrollBox = container.querySelector('#roster-grid-scroll-wrapper');
  if (existingScrollBox) {
    lastRosterScrollLeft = existingScrollBox.scrollLeft;
  }

  const [yearStr, monthStr] = currentRosterMonth.split('-');
  const yearNum = parseInt(yearStr, 10);
  const monthNum = parseInt(monthStr, 10) - 1;
  const totalDays = new Date(yearNum, monthNum + 1, 0).getDate();

  const monthNames = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
  const dayLetters = ["D", "L", "M", "M", "J", "V", "S"];
  
  const currentMonthTitle = `${monthNames[monthNum]} de ${yearNum}`;

  const today = new Date();
  const curMonthDays = new Date(today.getFullYear(), today.getMonth() + 1, 0).getDate();
  const curDayNum = today.getDate();
  const isInPlanningWindow = (curDayNum >= curMonthDays - 4);
  const isNextMonth = (new Date(yearNum, monthNum, 1) > new Date(today.getFullYear(), today.getMonth(), 1));

  let rosterObj = state.administracion_enfermeria_roles.find(r => r.month === currentRosterMonth);
  if (!rosterObj) {
    rosterObj = {
      id: `ROSTER-${currentRosterMonth}`,
      month: currentRosterMonth,
      status: 'Publicado',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      createdBy: state.currentUser?.name || 'Jefa de Enfermería',
      schedule: {}
    };

    // Poblar nuevo rol mensual directamente desde el personal activo real de Enfermería (sin re-inyectar personal eliminado)
    const activeNursingForNewMonth = getNursingRosterStaff(state, currentRosterMonth);
    if (activeNursingForNewMonth.length > 0) {
      activeNursingForNewMonth.forEach(emp => {
        const sampleMatch = currentRosterMonth === '2026-10'
          ? DEFAULT_NURSING_ROSTER_SAMPLE.find(s => isSameNursingPerson(s.name, emp.name))
          : null;
        rosterObj.schedule[emp.name] = {};
        for (let d = 1; d <= totalDays; d++) {
          rosterObj.schedule[emp.name][d] = (sampleMatch && sampleMatch.shifts[d - 1])
            ? sampleMatch.shifts[d - 1]
            : 'L';
        }
      });
    } else if (currentRosterMonth === '2026-10') {
      DEFAULT_NURSING_ROSTER_SAMPLE.forEach(sample => {
        rosterObj.schedule[sample.name] = {};
        for (let d = 1; d <= totalDays; d++) {
          rosterObj.schedule[sample.name][d] = sample.shifts[d - 1] || 'L';
        }
      });
    }

    state.administracion_enfermeria_roles.push(rosterObj);
  }

  // Asegurar que Vanessa Morales (Jefa de Depto) NO esté en el horario del rol
  if (rosterObj.schedule && rosterObj.schedule['VANESSA MORALES']) {
    delete rosterObj.schedule['VANESSA MORALES'];
  }

  // Obtener exclusivamente al personal asistencial rotativo (excluye a la Jefa de Depto y a bajas previas)
  const rosterStaff = getNursingRosterStaff(state, currentRosterMonth);

  // Saneamiento de schedule: eliminar claves duplicadas con 0 turnos y sincronizar claves con el personal del rol
  if (rosterObj.schedule) {
    const keys = Object.keys(rosterObj.schedule);
    const keyShiftCounts = {};

    keys.forEach(k => {
      let activeCount = 0;
      const sObj = rosterObj.schedule[k] || {};
      Object.keys(sObj).forEach(d => {
        const v = sObj[d];
        if (v && v !== 'L' && v !== 'BAJA' && v !== '-' && v !== 'P') {
          activeCount++;
        }
      });
      keyShiftCounts[k] = activeCount;
    });

    for (let i = 0; i < keys.length; i++) {
      for (let j = i + 1; j < keys.length; j++) {
        const k1 = keys[i];
        const k2 = keys[j];
        if (rosterObj.schedule[k1] && rosterObj.schedule[k2] && isSameNursingPerson(k1, k2)) {
          const c1 = keyShiftCounts[k1] || 0;
          const c2 = keyShiftCounts[k2] || 0;
          if (c1 === 0 && c2 > 0) {
            delete rosterObj.schedule[k1];
          } else if (c2 === 0 && c1 > 0) {
            delete rosterObj.schedule[k2];
          } else if (c1 === 0 && c2 === 0) {
            delete rosterObj.schedule[k2];
          }
        }
      }
    }
  }

  rosterStaff.forEach(emp => {
    // Si no existe la clave exacta pero existe bajo otra variante (ej. sin prefijo), sincronizar
    if (!rosterObj.schedule[emp.name]) {
      const matchKey = Object.keys(rosterObj.schedule).find(k => isSameNursingPerson(k, emp.name));
      if (matchKey) {
        rosterObj.schedule[emp.name] = rosterObj.schedule[matchKey];
        if (matchKey !== emp.name) {
          delete rosterObj.schedule[matchKey];
        }
      } else {
        rosterObj.schedule[emp.name] = {};
        for (let d = 1; d <= totalDays; d++) {
          rosterObj.schedule[emp.name][d] = 'L';
        }
      }
    }
  });

  // Sincronizar todos los cambios de turno del mes en el horario del rol
  const monthChanges = (state.administracion_enfermeria_cambios || []).filter(c => {
    if (!c) return false;
    const cMonth = c.month || (c.date ? c.date.substring(0, 7) : '');
    return cMonth === currentRosterMonth || (c.date && c.date.startsWith(currentRosterMonth));
  });

  const authorizedMonthChanges = monthChanges.filter(c => c.status === 'Autorizado');
  const pendingMonthChanges = monthChanges.filter(c => c.status === 'Pendiente');

  authorizedMonthChanges.forEach(change => {
    applyShiftChangeToRoster(change, state, rosterObj);
  });

  // Sincronizar permisos autorizados del mes
  const monthPermits = (state.administracion_enfermeria_permisos || []).filter(p => {
    if (!p) return false;
    const pStartMonth = (p.dateStart || '').substring(0, 7);
    const pEndMonth = (p.dateEnd || p.dateStart || '').substring(0, 7);
    return (p.status === 'Autorizado' || p.status === 'Aprobado') && 
           (pStartMonth === currentRosterMonth || pEndMonth === currentRosterMonth);
  });
  monthPermits.forEach(permit => {
    applyPermitToRoster(permit, state, rosterObj);
  });

  // Inicializar instantánea base de este mes si no existe aún (para detectar ediciones exactas antes de "Guardar Rol")
  if (!lastSavedRosterSnapshots[currentRosterMonth] && rosterObj && rosterObj.schedule) {
    lastSavedRosterSnapshots[currentRosterMonth] = JSON.parse(JSON.stringify(rosterObj.schedule));
  }

  // Contadores de confirmación de WhatsApp para el periodo visible
  const confirmationsMap = rosterObj.confirmations || {};
  let confirmedStaffCount = 0;
  let pendingStaffCount = 0;
  let unnotifiedStaffCount = 0;
  rosterStaff.forEach(emp => {
    if (!emp || emp.status === 'Inactivo' || emp.isArchivedHistorical) return;
    const cKey = Object.keys(confirmationsMap).find(k => isSameNursingPerson(k, emp.name));
    const cObj = cKey ? confirmationsMap[cKey] : null;
    if (cObj && cObj.status === 'confirmado') confirmedStaffCount++;
    else if (cObj && cObj.status === 'pendiente') pendingStaffCount++;
    else unnotifiedStaffCount++;
  });

  const fitnessIssues = evaluateRosterFitness(rosterObj.schedule, totalDays, rosterStaff);

  const dailyCoverage = { M: {}, T: {}, N: {}, MX: {}, '8H': {}, '18H': {}, '24H': {}, 'M/T': {} };
  for (let d = 1; d <= totalDays; d++) {
    dailyCoverage.M[d] = 0;
    dailyCoverage.T[d] = 0;
    dailyCoverage.N[d] = 0;
    dailyCoverage.MX[d] = 0;
    dailyCoverage['8H'][d] = 0;
    dailyCoverage['18H'][d] = 0;
    dailyCoverage['24H'][d] = 0;
    dailyCoverage['M/T'][d] = 0;

    rosterStaff.forEach(emp => {
      const exitInfo = getEmployeeExitInfo(emp, currentRosterMonth, state);
      const isExitMonth = (exitInfo.exitMonth === currentRosterMonth && exitInfo.exitDay !== null);
      if (isExitMonth && d > exitInfo.exitDay) {
        return; // A partir del día siguiente de su salida, no computa en la cobertura diaria
      }

      const shift = rosterObj.schedule[emp.name]?.[d] || 'L';
      if (shift === 'M') dailyCoverage.M[d]++;
      else if (shift === 'T') dailyCoverage.T[d]++;
      else if (shift === 'N') dailyCoverage.N[d]++;
      else if (shift === 'MX' || shift === 'M/T') {
        dailyCoverage.MX[d]++;
        dailyCoverage.M[d]++;
        dailyCoverage.T[d]++;
      }
      else if (shift === '8H' || shift === 'D') dailyCoverage['8H'][d]++;
      else if (shift === '18H') dailyCoverage['18H'][d]++;
      else if (shift === '24H') dailyCoverage['24H'][d]++;
    });
  }

  container.innerHTML = `
    <div class="glass-card" style="padding: 1rem; margin-bottom: 1.25rem; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px; border-left: 4px solid var(--accent-primary);">
      
      <div style="display: flex; align-items: center; gap: 8px;">
        <button class="btn btn-secondary btn-small" id="btn-roster-prev-month" title="Mes Anterior" style="padding: 5px 10px;">◀</button>
        <div style="display: flex; flex-direction: column;">
          <strong style="font-size: 1.1rem; color: var(--accent-primary); text-transform: capitalize;">${currentMonthTitle}</strong>
          <span style="font-size: 0.72rem; color: var(--text-muted);">Estado: <strong style="color: #4ade80;">${rosterObj.status || 'Publicado'}</strong> &bull; Total Días: ${totalDays}</span>
        </div>
        <button class="btn btn-secondary btn-small" id="btn-roster-next-month" title="Mes Siguiente" style="padding: 5px 10px;">▶</button>
        <input type="month" id="input-roster-month" value="${currentRosterMonth}" style="background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; padding: 4px 8px; font-size: 0.8rem; margin-left: 6px;">
      </div>

      <div style="display: flex; gap: 4px; flex-wrap: wrap; align-items: center; font-size: 0.72rem;">
        <span style="color: var(--text-muted); margin-right: 4px; font-weight: bold;">Códigos Oficiales:</span>
        <span style="background: #0284c7; color: #fff; padding: 2px 6px; border-radius: 4px; font-weight: bold;" title="Matutino: 7am a 13pm (6h)">M: 07-13h</span>
        <span style="background: #16a34a; color: #fff; padding: 2px 6px; border-radius: 4px; font-weight: bold;" title="Vespertino: 13pm a 19pm (6h)">T: 13-19h</span>
        <span style="background: #dc2626; color: #fff; padding: 2px 6px; border-radius: 4px; font-weight: bold;" title="Nocturno: 19pm a 7am (12h)">N: 19-07h</span>
        <span style="background: #0891b2; color: #fff; padding: 2px 6px; border-radius: 4px; font-weight: bold;" title="Mixto: 7am a 19pm (12h)">MX: 07-19h</span>
        <span style="background: #6366f1; color: #fff; padding: 2px 6px; border-radius: 4px; font-weight: bold;" title="8 Horas: 7am a 16pm (8h)">8H: 07-16h</span>
        <span style="background: #ca8a04; color: #fff; padding: 2px 6px; border-radius: 4px; font-weight: bold;" title="18 Horas: 7pm a 13pm (18h)">18H: 19-13h</span>
        <span style="background: #ea580c; color: #fff; padding: 2px 6px; border-radius: 4px; font-weight: bold;" title="24 Horas: 7am a 7am (24h)">24H: 07-07h</span>
        <span style="background: #64748b; color: #fff; padding: 2px 6px; border-radius: 4px; font-weight: bold;">L: Libre</span>
        <span style="background: #db2777; color: #fff; padding: 2px 6px; border-radius: 4px; font-weight: bold;">P: Permiso</span>
      </div>

      <div style="display: flex; gap: 8px; flex-wrap: wrap;">
        <button class="btn btn-secondary btn-small" id="btn-roster-autofill" style="font-size: 0.78rem; padding: 6px 12px; border-color: rgba(0,242,254,0.3); color: var(--accent-primary);" title="Cargar sugerencia de distribución equitativa">
          ✨ Sugerir Rol Equitativo
        </button>
        <button class="btn btn-primary btn-small" id="btn-roster-save" style="font-size: 0.78rem; padding: 6px 12px;">
          💾 Guardar Rol
        </button>
        <button class="btn btn-secondary btn-small" id="btn-roster-notify-wa" style="font-size: 0.78rem; padding: 6px 12px; border-color: rgba(34,197,94,0.45); color: #4ade80;" title="Enviar resumen personalizado de turnos por WhatsApp a los enfermeros del periodo">
          📲 Notificar WhatsApp
        </button>
        <button class="btn btn-secondary btn-small" id="btn-roster-wa-log" style="font-size: 0.78rem; padding: 6px 12px; border-color: rgba(56,189,248,0.4); color: #38bdf8;" title="Ver historial de envíos, reintentos y confirmaciones recibidas por WhatsApp">
          📜 Bitácora WhatsApp
        </button>
        <button class="btn btn-secondary btn-small" id="btn-roster-print" style="font-size: 0.78rem; padding: 6px 12px; border-color: rgba(255,255,255,0.2);">
          🖨️ Imprimir Rol Oficial
        </button>
      </div>
    </div>

    <!-- Barra de Estado de Confirmaciones y Puente de WhatsApp -->
    <div id="roster-whatsapp-status-bar" style="background: rgba(15, 23, 42, 0.55); border: 1px solid rgba(56, 189, 248, 0.25); border-radius: 8px; padding: 9px 14px; margin-bottom: 1rem; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; font-size: 0.78rem;">
      <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
        <span id="roster-wa-bridge-indicator" style="display: inline-flex; align-items: center; gap: 6px; padding: 3px 9px; border-radius: 999px; background: rgba(148, 163, 184, 0.15); color: #cbd5e1; font-weight: 700; font-size: 0.73rem;">
          🔄 Verificando puente WhatsApp...
        </span>
        <span style="display: inline-flex; align-items: center; gap: 5px; background: rgba(34, 197, 94, 0.15); color: #4ade80; border: 1px solid rgba(34, 197, 94, 0.35); padding: 2px 9px; border-radius: 999px; font-weight: 700; font-size: 0.73rem;">
          ✅ ${confirmedStaffCount} Confirmado${confirmedStaffCount === 1 ? '' : 's'}
        </span>
        <span style="display: inline-flex; align-items: center; gap: 5px; background: rgba(245, 158, 11, 0.16); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.38); padding: 2px 9px; border-radius: 999px; font-weight: 700; font-size: 0.73rem;">
          ⏳ ${pendingStaffCount} Pendiente${pendingStaffCount === 1 ? '' : 's'}
        </span>
        ${unnotifiedStaffCount > 0 ? `
          <span style="color: var(--text-muted); font-size: 0.72rem;">
            (${unnotifiedStaffCount} sin notificar aún)
          </span>
        ` : ''}
      </div>
      <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
        <button type="button" class="btn btn-secondary btn-small" id="btn-roster-retry-pending-wa" style="display: none; font-size: 0.72rem; padding: 3px 10px; border-color: rgba(245,158,11,0.5); color: #fbbf24;">
          🔄 Reintentar Pendientes (<span id="roster-wa-retry-count">0</span>)
        </button>
      </div>
    </div>

    <!-- Banner Informativo de Jefatura -->
    <div style="background: rgba(99, 102, 241, 0.08); border: 1px solid rgba(99, 102, 241, 0.3); border-radius: 6px; padding: 8px 14px; margin-bottom: 1.25rem; display: flex; justify-content: space-between; align-items: center; font-size: 0.78rem; color: #c7d2fe;">
      <div style="display: flex; align-items: center; gap: 8px;">
        <span>👑</span>
        <span><strong>Jefatura del Departamento:</strong> Vanessa Morales (Horario Administrativo Diurno 8h / Supervisión General - Fuera del Rol Asistencial).</span>
      </div>
      <span style="font-size: 0.72rem; color: #a5b4fc;">Rol Rotativo: ${rosterStaff.length} Enfermeros/as Operativos</span>
    </div>

    ${isInPlanningWindow && isNextMonth ? `
      <div style="background: rgba(34, 197, 94, 0.1); border: 1px solid rgba(34, 197, 94, 0.4); border-radius: 6px; padding: 10px 14px; margin-bottom: 1.25rem; display: flex; align-items: center; gap: 10px;">
        <span style="font-size: 1.3rem;">✅</span>
        <div style="font-size: 0.8rem; color: #4ade80;">
          <strong>Ventana Oficial de Planificación Abierta:</strong> Estamos en los últimos 5 días del mes corriente. La Jefa del Departamento de Enfermería puede validar y publicar oficialmente el rol de turnos para el mes siguiente.
        </div>
      </div>
    ` : ''}

    ${fitnessIssues.length > 0 ? `
      <div style="background: rgba(239, 68, 68, 0.08); border: 1px solid rgba(239, 68, 68, 0.3); border-radius: 6px; padding: 10px 14px; margin-bottom: 1.25rem;">
        <div style="display: flex; justify-content: space-between; align-items: center;">
          <strong style="color: #f87171; font-size: 0.82rem; display: flex; align-items: center; gap: 6px;">
            <span>⚠️</span> Observaciones de Idoneidad y Seguridad Médica (${fitnessIssues.length} alertas detectadas)
          </strong>
          <span style="font-size: 0.72rem; color: var(--text-muted);">Recomendación: Cuidar descanso de 24h post-guardia nocturna</span>
        </div>
        <div style="max-height: 80px; overflow-y: auto; margin-top: 6px; font-size: 0.75rem; color: #fca5a5; display: flex; flex-direction: column; gap: 4px;">
          ${fitnessIssues.slice(0, 5).map(issue => `<div>&bull; ${issue.message}</div>`).join('')}
          ${fitnessIssues.length > 5 ? `<div style="font-style: italic; color: #cbd5e1;">... y ${fitnessIssues.length - 5} alertas adicionales detectadas.</div>` : ''}
        </div>
      </div>
    ` : `
      <div style="background: rgba(34, 197, 94, 0.05); border: 1px solid rgba(34, 197, 94, 0.2); border-radius: 6px; padding: 8px 12px; margin-bottom: 1.25rem; font-size: 0.78rem; color: #4ade80; display: flex; align-items: center; gap: 8px;">
        <span>✨</span> <strong>Idoneidad Verificada:</strong> El rol respeta los descansos post-nocturnos y mantiene cobertura continua sin sobrecargas de fatiga.
      </div>
    `}

    ${(authorizedMonthChanges.length > 0 || pendingMonthChanges.length > 0) ? `
      <div class="glass-card" style="padding: 10px 14px; margin-bottom: 1.25rem; border-left: 4px solid #38bdf8; background: rgba(56, 189, 248, 0.05); display: flex; flex-direction: column; gap: 8px;">
        <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;">
          <div style="display: flex; align-items: center; gap: 8px;">
            <span style="font-size: 1.25rem;">🔄</span>
            <div>
              <strong style="color: #38bdf8; font-size: 0.85rem;">Cambios de Turno Oficiales Reflejados en el Rol (${authorizedMonthChanges.length})</strong>
              <span style="font-size: 0.72rem; color: var(--text-muted); margin-left: 6px;">Las casillas marcadas con <strong>🔄</strong> reflejan reemplazos autorizados con boleta oficial.</span>
            </div>
          </div>
          <div style="display: flex; gap: 8px; align-items: center;">
            ${pendingMonthChanges.length > 0 ? `
              <span style="background: rgba(245, 158, 11, 0.15); color: #fbbf24; border: 1px solid rgba(245, 158, 11, 0.4); padding: 3px 8px; border-radius: 4px; font-size: 0.72rem; font-weight: bold;">
                ⏳ ${pendingMonthChanges.length} solicitud(es) pendiente(s)
              </span>
            ` : ''}
            <button class="btn btn-secondary btn-small" id="btn-roster-goto-cambios" style="font-size: 0.75rem; padding: 4px 10px; border-color: rgba(56, 189, 248, 0.4); color: #38bdf8;">
              Gestionar Boletas de Cambio 📋
            </button>
          </div>
        </div>

        ${authorizedMonthChanges.length > 0 ? `
          <div style="display: flex; gap: 8px; flex-wrap: wrap; margin-top: 4px;">
            ${authorizedMonthChanges.map(c => {
              const d = parseInt((c.date || '').split('-')[2], 10);
              return `
                <div style="background: rgba(15, 23, 42, 0.75); border: 1px solid rgba(56, 189, 248, 0.25); border-radius: 6px; padding: 4px 8px; font-size: 0.72rem; display: flex; align-items: center; gap: 6px;">
                  <strong style="color: #ef4444; font-family: monospace;">#${c.voucherNumber}</strong>
                  <span style="color: #94a3b8;">Día ${d}:</span>
                  <strong style="color: #4ade80;">${c.replacementEmpName}</strong>
                  <span style="color: #94a3b8;">cubre a</span>
                  <strong style="color: #f87171;">${c.originalEmpName}</strong>
                  <span style="background: #0284c7; color: #fff; padding: 1px 5px; border-radius: 3px; font-weight: bold; font-size: 0.65rem;">${c.shift}</span>
                </div>
              `;
            }).join('')}
          </div>
        ` : ''}
      </div>
    ` : ''}

    <div id="roster-grid-scroll-wrapper" class="glass-card" style="padding: 0.5rem; overflow-x: auto; margin-bottom: 1.5rem; border: 1px solid var(--border-color);">
      <table id="roster-grid-table" style="width: 100%; border-collapse: collapse; font-size: 0.75rem; text-align: center; white-space: nowrap; font-family: monospace;">
        <thead>
          <tr style="background: #0f172a; color: #94a3b8; border-bottom: 1px solid #334155;">
            <th style="padding: 6px 10px; text-align: left; position: sticky; left: 0; background: #0f172a; z-index: 5; border-right: 2px solid #334155; min-width: 160px;">
              NOMBRES
            </th>
            <th style="padding: 6px 8px; text-align: left; position: sticky; left: 160px; background: #0f172a; z-index: 5; border-right: 2px solid #334155; min-width: 110px;">
              CARGO
            </th>
            ${Array.from({ length: totalDays }, (_, i) => {
              const d = i + 1;
              const dateObj = new Date(yearNum, monthNum, d);
              const dayOfWeek = dateObj.getDay();
              const isWeekend = (dayOfWeek === 0 || dayOfWeek === 6);
              return `
                <th style="padding: 4px 2px; min-width: 28px; width: 28px; ${isWeekend ? 'background: rgba(245, 158, 11, 0.2); color: #fbbf24; font-weight: 800;' : ''}">
                  ${d}
                </th>
              `;
            }).join('')}
            <th style="padding: 6px 4px; background: #1e293b; color: #38bdf8; border-left: 2px solid #334155; min-width: 32px;" title="Total Mañanas">M</th>
            <th style="padding: 6px 4px; background: #1e293b; color: #4ade80; min-width: 32px;" title="Total Tardes">T</th>
            <th style="padding: 6px 4px; background: #1e293b; color: #f87171; min-width: 32px;" title="Total Noches">N</th>
            <th style="padding: 6px 4px; background: #1e293b; color: #94a3b8; min-width: 32px;" title="Total Libres">L</th>
            <th style="padding: 6px 4px; background: #1e293b; color: #fbbf24; min-width: 38px;" title="Total Especiales (18H / 24H)">ESP</th>
            <th style="padding: 6px 6px; background: #1e293b; color: #a78bfa; border-left: 1px solid #334155; min-width: 50px;" title="Total Horas Estimadas">HRS</th>
          </tr>

          <tr style="background: #1e293b; color: #e2e8f0; font-weight: bold; border-bottom: 2px solid #475569;">
            <th style="padding: 4px 10px; text-align: left; position: sticky; left: 0; background: #1e293b; z-index: 5; border-right: 2px solid #334155; font-size: 0.7rem; color: #38bdf8;">
              ROL MENSUAL
            </th>
            <th style="padding: 4px 8px; text-align: left; position: sticky; left: 160px; background: #1e293b; z-index: 5; border-right: 2px solid #334155; font-size: 0.7rem; color: #cbd5e1;">
              JORNADA
            </th>
            ${Array.from({ length: totalDays }, (_, i) => {
              const d = i + 1;
              const dateObj = new Date(yearNum, monthNum, d);
              const dayOfWeek = dateObj.getDay();
              const isWeekend = (dayOfWeek === 0 || dayOfWeek === 6);
              const letter = dayLetters[dayOfWeek];
              return `
                <th style="padding: 3px 2px; ${isWeekend ? 'background: rgba(245, 158, 11, 0.35); color: #fef08a;' : ''}">
                  ${letter}
                </th>
              `;
            }).join('')}
            <th colspan="6" style="padding: 3px; background: #0f172a; color: #cbd5e1; font-size: 0.68rem; border-left: 2px solid #334155;">
              TOTALES Y EQUIDAD
            </th>
          </tr>
        </thead>
        <tbody>
          ${rosterStaff.map((emp) => {
            const empSchedule = rosterObj.schedule[emp.name] || {};
            const exitInfo = getEmployeeExitInfo(emp, currentRosterMonth, state);
            const isExitMonth = (exitInfo.exitMonth === currentRosterMonth && exitInfo.exitDay !== null);
            const exitDay = isExitMonth ? exitInfo.exitDay : null;

            let countM = 0, countT = 0, countN = 0, countL = 0, countEsp = 0, totalHours = 0;

            for (let d = 1; d <= totalDays; d++) {
              if (exitDay !== null && d > exitDay) {
                // A partir del día siguiente de su salida, no computa turnos ni horas
                continue;
              }
              const shift = empSchedule[d] || 'L';
              if (shift === 'M') { countM++; totalHours += 6; }
              else if (shift === 'T') { countT++; totalHours += 6; }
              else if (shift === 'N') { countN++; totalHours += 12; }
              else if (shift === 'L') { countL++; }
              else if (shift === 'MX' || shift === 'M/T') { countM++; countT++; totalHours += 12; }
              else if (shift === '8H' || shift === 'D') { totalHours += 8; }
              else if (shift === '18H') { countEsp++; totalHours += 18; }
              else if (shift === '24H') { countEsp++; totalHours += 24; }
              else if (shift === 'P') { /* Permiso */ }
            }

            const confKey = Object.keys(confirmationsMap).find(k => isSameNursingPerson(k, emp.name));
            const confInfo = confKey ? confirmationsMap[confKey] : null;
            let confBadgeHtml = '';
            if (confInfo && confInfo.status === 'confirmado') {
              const confDateStr = confInfo.confirmedAt
                ? new Date(confInfo.confirmedAt).toLocaleString('es-GT', { dateStyle: 'short', timeStyle: 'short' })
                : '';
              const replyTooltip = `Confirmado por WhatsApp${confDateStr ? ` el ${confDateStr}` : ''}${confInfo.confirmationText ? ` · Respuesta: "${confInfo.confirmationText}"` : ''}`;
              confBadgeHtml = `<span style="background: rgba(34, 197, 94, 0.2); color: #4ade80; border: 1px solid rgba(34, 197, 94, 0.45); padding: 1px 5px; border-radius: 4px; font-size: 0.58rem; font-weight: 800; white-space: nowrap;" title="${replyTooltip.replace(/"/g, '&quot;')}">✅ Confirmado</span>`;
            } else if (confInfo && confInfo.status === 'pendiente') {
              const deliv = confInfo.deliveryStatus || 'enviado';
              const delivLabels = {
                enviado: 'Notificado por WhatsApp · Esperando respuesta OK / Confirmado',
                en_cola: 'En cola de envío WhatsApp (2–5s)...',
                puente_inactivo: 'Pendiente de envío: no había puente WhatsApp activo',
                sin_numero: 'Sin número de WhatsApp válido en Gestión de Empleados',
                error: 'Error al enviar notificación por WhatsApp'
              };
              const isWarn = deliv === 'puente_inactivo' || deliv === 'sin_numero' || deliv === 'error';
              const badgeColor = isWarn ? '#fca5a5' : '#fbbf24';
              const badgeBg = isWarn ? 'rgba(239, 68, 68, 0.16)' : 'rgba(245, 158, 11, 0.18)';
              const badgeBorder = isWarn ? 'rgba(239, 68, 68, 0.4)' : 'rgba(245, 158, 11, 0.45)';
              const badgeLabel = deliv === 'sin_numero'
                ? '📵 Sin Tel.'
                : (deliv === 'puente_inactivo' ? '⚠️ Sin Puente' : (deliv === 'error' ? '❌ Error WA' : (deliv === 'en_cola' ? '📤 Enviando' : '⏳ Pendiente')));
              confBadgeHtml = `<span style="background: ${badgeBg}; color: ${badgeColor}; border: 1px solid ${badgeBorder}; padding: 1px 5px; border-radius: 4px; font-size: 0.58rem; font-weight: 800; white-space: nowrap;" title="${delivLabels[deliv] || 'Pendiente de confirmación'}">${badgeLabel}</span>`;
            }

            return `
              <tr style="border-bottom: 1px solid rgba(255,255,255,0.06);" data-emp-name="${emp.name}">
                
                <td style="padding: 6px 10px; text-align: left; position: sticky; left: 0; background: #0f172a; z-index: 4; border-right: 2px solid #334155; font-weight: bold; color: #f8fafc; overflow: hidden; text-overflow: ellipsis;">
                  <div style="display: flex; flex-direction: column; gap: 3px;">
                    <div style="display: flex; align-items: center; justify-content: space-between; gap: 6px;">
                      <span>${emp.name}</span>
                      ${exitDay !== null ? `
                        <span style="background: rgba(239, 68, 68, 0.22); color: #fca5a5; border: 1px solid rgba(239, 68, 68, 0.4); padding: 1px 5px; border-radius: 4px; font-size: 0.6rem; font-weight: bold; white-space: nowrap;" title="Baja Laboral el ${exitInfo.exitDate}">
                          BAJA ${exitInfo.exitDate.substring(5)}
                        </span>
                      ` : ''}
                    </div>
                    ${confBadgeHtml ? `<div style="display: flex; align-items: center; gap: 4px;">${confBadgeHtml}</div>` : ''}
                  </div>
                </td>

                <td style="padding: 6px 8px; text-align: left; position: sticky; left: 160px; background: #0f172a; z-index: 4; border-right: 2px solid #334155; font-size: 0.68rem; color: #cbd5e1;">
                  ${emp.position || emp.role || 'Enfermero/a'}
                </td>

                ${Array.from({ length: totalDays }, (_, i) => {
                  const d = i + 1;
                  const dateObj = new Date(yearNum, monthNum, d);
                  const dayOfWeek = dateObj.getDay();
                  const isWeekend = (dayOfWeek === 0 || dayOfWeek === 6);

                  const isAfterExit = (exitDay !== null && d > exitDay);

                  if (isAfterExit) {
                    return `
                      <td class="roster-cell roster-cell-baja" 
                          data-emp="${emp.name}" 
                          data-day="${d}" 
                          data-disabled="true"
                          style="padding: 2px; background: rgba(239, 68, 68, 0.08); cursor: not-allowed; user-select: none;"
                          title="${emp.name} - Baja Laboral (${exitInfo.exitDate}). A partir del día siguiente de su salida no tiene turnos asignados.">
                        <div style="background: rgba(239, 68, 68, 0.16); color: #f87171; border: 1px dashed rgba(239, 68, 68, 0.45); border-radius: 3px; font-weight: 800; font-size: 0.65rem; padding: 3px 0; line-height: 1; min-height: 18px; display: flex; align-items: center; justify-content: center;">
                          BAJA
                        </div>
                      </td>
                    `;
                  }

                  const shiftCode = empSchedule[d] || 'L';
                  const shiftDef = SHIFT_TYPES[shiftCode] || SHIFT_TYPES['L'];

                  const prevShift = empSchedule[d - 1];
                  const hasFatigueAlert = (prevShift === 'N' && (shiftCode === 'M' || shiftCode === '18H' || shiftCode === '24H'));

                  const coveringChange = authorizedMonthChanges.find(c => {
                    const cDay = parseInt((c.date || '').split('-')[2], 10);
                    return cDay === d && isSameNursingPerson(c.replacementEmpName, emp.name);
                  });

                  const coveredChange = authorizedMonthChanges.find(c => {
                    const cDay = parseInt((c.date || '').split('-')[2], 10);
                    return cDay === d && isSameNursingPerson(c.originalEmpName, emp.name);
                  });

                  const pendingChange = pendingMonthChanges.find(c => {
                    const cDay = parseInt((c.date || '').split('-')[2], 10);
                    return cDay === d && (isSameNursingPerson(c.replacementEmpName, emp.name) || isSameNursingPerson(c.originalEmpName, emp.name));
                  });

                  let cellExtraStyle = '';
                  let cellTitle = `${emp.name} - Día ${d}: ${shiftDef.name} (${shiftDef.schedule}) &bull; Haz clic para seleccionar turno en lista desplegable`;
                  let shiftBadgeTag = `<span style="font-size: 0.55rem; opacity: 0.85; margin-left: 1px;">▾</span>`;

                  if (coveringChange) {
                    cellExtraStyle = 'box-shadow: inset 0 0 0 1.5px #38bdf8;';
                    cellTitle = `${emp.name} - Día ${d}: ${shiftDef.name} (${shiftDef.schedule}) &bull; 🔄 CUBRE A ${coveringChange.originalEmpName} &bull; Boleta Oficial No. ${coveringChange.voucherNumber}`;
                    shiftBadgeTag = `<span style="font-size: 0.62rem; color: #38bdf8; margin-left: 2px;" title="Cubre a ${coveringChange.originalEmpName} (Boleta #${coveringChange.voucherNumber})">🔄</span>`;
                  } else if (coveredChange) {
                    cellExtraStyle = 'box-shadow: inset 0 0 0 1.5px #c084fc;';
                    cellTitle = `${emp.name} - Día ${d}: ${shiftDef.name} &bull; 🔄 TURNO CUBIERTO POR ${coveredChange.replacementEmpName} &bull; Boleta Oficial No. ${coveredChange.voucherNumber}`;
                    shiftBadgeTag = `<span style="font-size: 0.62rem; color: #c084fc; margin-left: 2px;" title="Cubierto por ${coveredChange.replacementEmpName} (Boleta #${coveredChange.voucherNumber})">🔄</span>`;
                  } else if (pendingChange) {
                    cellExtraStyle = 'box-shadow: inset 0 0 0 1.5px #fbbf24;';
                    cellTitle = `${emp.name} - Día ${d}: ${shiftDef.name} &bull; ⏳ Solicitud de Cambio de Turno Pendiente (Boleta No. ${pendingChange.voucherNumber})`;
                    shiftBadgeTag = `<span style="font-size: 0.62rem; color: #fbbf24; margin-left: 2px;" title="Cambio en trámite">⏳</span>`;
                  }

                  return `
                    <td class="roster-cell" 
                        data-emp="${emp.name}" 
                        data-day="${d}" 
                        style="padding: 2px; position: relative; user-select: none; ${isWeekend ? 'background: rgba(245, 158, 11, 0.08);' : ''} ${hasFatigueAlert ? 'border: 2px solid #ef4444;' : ''} ${cellExtraStyle}"
                        title="${cellTitle}">
                      <div class="roster-badge" style="background: ${shiftDef.bg}; color: ${shiftDef.color}; border-radius: 4px; font-weight: 800; font-size: 0.72rem; padding: 2px 1px; line-height: 1.2; min-height: 20px; display: flex; align-items: center; justify-content: center; gap: 1px; box-shadow: 0 1px 2px rgba(0,0,0,0.3); pointer-events: none; transition: transform 0.1s ease, filter 0.1s ease;">
                        <span>${shiftCode}</span>
                        ${shiftBadgeTag}
                      </div>
                      <select class="roster-cell-select" 
                              data-emp="${emp.name}" 
                              data-day="${d}" 
                              title="Seleccionar turno para ${emp.name} el día ${d}"
                              style="position: absolute; inset: 0; width: 100%; height: 100%; opacity: 0; cursor: pointer; z-index: 5;">
                        <option value="M" ${shiftCode === 'M' ? 'selected' : ''}>🔵 M - Matutino (7am a 13pm / 6h)</option>
                        <option value="T" ${shiftCode === 'T' ? 'selected' : ''}>🟢 T - Vespertino (13pm a 19pm / 6h)</option>
                        <option value="N" ${shiftCode === 'N' ? 'selected' : ''}>🔴 N - Nocturno (19pm a 7am / 12h)</option>
                        <option value="MX" ${shiftCode === 'MX' ? 'selected' : ''}>🩵 MX - Mixto (7am a 19pm / 12h)</option>
                        <option value="8H" ${shiftCode === '8H' ? 'selected' : ''}>🟣 8H - 8 Horas (7am a 16pm / 8h)</option>
                        <option value="18H" ${shiftCode === '18H' ? 'selected' : ''}>🟡 18H - Especial 18 Horas (7pm a 13pm / 18h)</option>
                        <option value="24H" ${shiftCode === '24H' ? 'selected' : ''}>🟠 24H - Especial 24 Horas (7am a 7am / 24h)</option>
                        <option value="L" ${shiftCode === 'L' ? 'selected' : ''}>⚪ L - Libre (Descanso Reglamentario)</option>
                        <option value="P" ${shiftCode === 'P' ? 'selected' : ''}>🌸 P - Permiso Autorizado</option>
                      </select>
                    </td>
                  `;
                }).join('')}

                <td style="padding: 6px 4px; font-weight: bold; color: #38bdf8; background: #0f172a; border-left: 2px solid #334155;">${countM}</td>
                <td style="padding: 6px 4px; font-weight: bold; color: #4ade80; background: #0f172a;">${countT}</td>
                <td style="padding: 6px 4px; font-weight: bold; color: #f87171; background: #0f172a;">${countN}</td>
                <td style="padding: 6px 4px; font-weight: bold; color: #94a3b8; background: #0f172a;">${countL}</td>
                <td style="padding: 6px 4px; font-weight: bold; color: #fbbf24; background: #0f172a;">${countEsp}</td>
                <td style="padding: 6px 6px; font-weight: bold; color: #a78bfa; background: #0f172a; border-left: 1px solid #334155;">${totalHours}h</td>
              </tr>
            `;
          }).join('')}

          <tr style="background: rgba(2, 132, 199, 0.15); border-top: 2px solid #0284c7; font-weight: bold; color: #38bdf8;">
            <td colspan="2" style="padding: 5px 10px; text-align: left; position: sticky; left: 0; background: #0f172a; z-index: 4; border-right: 2px solid #334155;">
              🔵 Cobertura Mañana (M)
            </td>
            ${Array.from({ length: totalDays }, (_, i) => {
              const d = i + 1;
              const count = (dailyCoverage.M[d] || 0) + (dailyCoverage['M/T'][d] || 0);
              const isLow = count < 2;
              return `<td style="padding: 4px 1px; ${isLow ? 'color: #f87171; font-weight: 900;' : ''}">${count}</td>`;
            }).join('')}
            <td colspan="6" style="background: #0f172a; border-left: 2px solid #334155; font-size: 0.68rem; color: var(--text-muted);">Personal Diurno</td>
          </tr>

          <tr style="background: rgba(220, 38, 38, 0.15); border-top: 1px solid #dc2626; font-weight: bold; color: #f87171;">
            <td colspan="2" style="padding: 5px 10px; text-align: left; position: sticky; left: 0; background: #0f172a; z-index: 4; border-right: 2px solid #334155;">
              🔴 Cobertura Noche (N)
            </td>
            ${Array.from({ length: totalDays }, (_, i) => {
              const d = i + 1;
              const count = (dailyCoverage.N[d] || 0) + (dailyCoverage['18H'][d] || 0) + (dailyCoverage['24H'][d] || 0);
              const isLow = count < 2;
              return `<td style="padding: 4px 1px; ${isLow ? 'color: #ef4444; font-weight: 900;' : ''}">${count}</td>`;
            }).join('')}
            <td colspan="6" style="background: #0f172a; border-left: 2px solid #334155; font-size: 0.68rem; color: var(--text-muted);">Guardia Nocturna</td>
          </tr>
        </tbody>
      </table>
    </div>
  `;

  const inputMonth = container.querySelector('#input-roster-month');
  if (inputMonth) {
    inputMonth.addEventListener('change', (e) => {
      currentRosterMonth = e.target.value;
      renderEnfermeriaRosterView(container, state);
    });
  }

  const btnPrev = container.querySelector('#btn-roster-prev-month');
  if (btnPrev) {
    btnPrev.addEventListener('click', () => {
      const d = new Date(yearNum, monthNum - 1, 1);
      currentRosterMonth = d.toISOString().substring(0, 7);
      renderEnfermeriaRosterView(container, state);
    });
  }

  const btnNext = container.querySelector('#btn-roster-next-month');
  if (btnNext) {
    btnNext.addEventListener('click', () => {
      const d = new Date(yearNum, monthNum + 1, 1);
      currentRosterMonth = d.toISOString().substring(0, 7);
      renderEnfermeriaRosterView(container, state);
    });
  }

  const scrollWrapper = container.querySelector('#roster-grid-scroll-wrapper');
  if (scrollWrapper) {
    if (lastRosterScrollLeft) {
      scrollWrapper.scrollLeft = lastRosterScrollLeft;
    }
    scrollWrapper.addEventListener('scroll', () => {
      lastRosterScrollLeft = scrollWrapper.scrollLeft;
    });
  }

  container.querySelectorAll('.roster-cell-select').forEach(sel => {
    sel.addEventListener('change', (e) => {
      const empName = sel.getAttribute('data-emp');
      const day = parseInt(sel.getAttribute('data-day'), 10);
      const newShift = e.target.value;

      if (!rosterObj.schedule[empName]) {
        rosterObj.schedule[empName] = {};
      }
      rosterObj.schedule[empName][day] = newShift;
      rosterObj.updatedAt = new Date().toISOString();

      renderEnfermeriaRosterView(container, state);
    });

    sel.addEventListener('focus', () => {
      const badge = sel.previousElementSibling;
      if (badge) {
        badge.style.boxShadow = '0 0 0 2px #38bdf8';
        badge.style.transform = 'scale(1.08)';
      }
    });

    sel.addEventListener('blur', () => {
      const badge = sel.previousElementSibling;
      if (badge) {
        badge.style.boxShadow = '0 1px 2px rgba(0,0,0,0.3)';
        badge.style.transform = 'none';
      }
    });
  });

  const btnAutofill = container.querySelector('#btn-roster-autofill');
  if (btnAutofill) {
    btnAutofill.addEventListener('click', async () => {
      if (confirm(`¿Desea autogenerar una distribución equitativa de turnos para ${currentMonthTitle}? Esto respetará los descansos reglamentarios post-guardia nocturna.`)) {
        const prevSchedSnapshot = JSON.parse(JSON.stringify(rosterObj.schedule || {}));
        autogenerateEquitableRoster(rosterObj, totalDays, rosterStaff, state, currentRosterMonth);
        await saveAppState(state, { immediate: true });
        await saveCatalogDirectly('administracion_enfermeria_roles', state.administracion_enfermeria_roles || []);
        lastSavedRosterSnapshots[currentRosterMonth] = JSON.parse(JSON.stringify(rosterObj.schedule || {}));

        showNursingToast(`✨ Rol optimizado y distribuido equitativamente para ${currentMonthTitle}.`);

        // Disparar notificaciones personalizadas de WhatsApp tras el guardado exitoso
        const affected = detectRosterChanges(prevSchedSnapshot, rosterObj.schedule, currentRosterMonth, rosterStaff, { isNewPublication: true });
        if (affected.length > 0) {
          const waRes = await dispatchNursingRosterNotifications({
            state,
            rosterObj,
            monthKey: currentRosterMonth,
            affectedEntries: affected
          });
          showWhatsAppDispatchFeedback(waRes, `Rol ${currentMonthTitle}`);
        }
        renderEnfermeriaRosterView(container, state);
      }
    });
  }

  const btnSave = container.querySelector('#btn-roster-save');
  if (btnSave) {
    btnSave.addEventListener('click', async () => {
      const prevBtnText = btnSave.textContent;
      btnSave.disabled = true;
      btnSave.textContent = '⏳ Guardando...';

      const prevSnap = lastSavedRosterSnapshots[currentRosterMonth] || {};
      const wasNeverNotified = !rosterObj.confirmations || Object.keys(rosterObj.confirmations).length === 0;
      const affected = detectRosterChanges(prevSnap, rosterObj.schedule, currentRosterMonth, rosterStaff, {
        isNewPublication: wasNeverNotified
      });

      rosterObj.updatedAt = new Date().toISOString();
      rosterObj.status = 'Publicado';

      const savedOk = await saveCatalogDirectly('administracion_enfermeria_roles', state.administracion_enfermeria_roles);
      await saveAppState(state, { immediate: true });

      if (!savedOk) {
        btnSave.disabled = false;
        btnSave.textContent = prevBtnText;
        showNursingToast('❌ Error al guardar el Rol de Turnos en la base de datos. Intente nuevamente.', 'error', 5000);
        return;
      }

      lastSavedRosterSnapshots[currentRosterMonth] = JSON.parse(JSON.stringify(rosterObj.schedule || {}));

      // Despachar notificaciones de WhatsApp SOLO después de confirmar guardado en BD y SOLO a enfermeros afectados
      if (affected.length > 0) {
        const waRes = await dispatchNursingRosterNotifications({
          state,
          rosterObj,
          monthKey: currentRosterMonth,
          affectedEntries: affected
        });
        showWhatsAppDispatchFeedback(waRes, `Rol ${currentMonthTitle}`);
      } else {
        showNursingToast(`✅ Rol de Turnos para ${currentMonthTitle} guardado y publicado correctamente.`);
      }

      renderEnfermeriaRosterView(container, state);
    });
  }

  // Botón manual para notificar/reenviar resúmenes personalizados por WhatsApp a los enfermeros del periodo
  const btnNotifyWa = container.querySelector('#btn-roster-notify-wa');
  if (btnNotifyWa) {
    btnNotifyWa.addEventListener('click', async () => {
      const activeRosterNurses = rosterStaff.filter(e => e && e.status !== 'Inactivo' && !e.isArchivedHistorical);
      const pendingOrUnnotified = activeRosterNurses.filter(emp => {
        const ck = Object.keys(confirmationsMap).find(k => isSameNursingPerson(k, emp.name));
        return !ck || confirmationsMap[ck].status !== 'confirmado';
      });
      const targetList = pendingOrUnnotified.length > 0 ? pendingOrUnnotified : activeRosterNurses;
      if (targetList.length === 0) {
        showNursingToast('ℹ️ No hay enfermeros activos en este periodo para notificar.', 'info');
        return;
      }
      const modeDesc = pendingOrUnnotified.length > 0
        ? `${targetList.length} enfermero(s) pendiente(s) de confirmar`
        : `todos los ${targetList.length} enfermeros activos`;
      if (!confirm(`¿Desea enviar el resumen personalizado de turnos de ${currentMonthTitle} por WhatsApp a ${modeDesc}?\n\nCada colaborador recibirá únicamente sus turnos vigentes/futuros con retardo anti-bloqueo (2–5s).`)) {
        return;
      }

      btnNotifyWa.disabled = true;
      btnNotifyWa.textContent = '⏳ Procesando cola...';
      const affectedEntries = targetList.map(emp => ({
        employee: emp,
        eventType: 'NUEVA_ASIGNACION',
        changedDays: []
      }));
      const waRes = await dispatchNursingRosterNotifications({
        state,
        rosterObj,
        monthKey: currentRosterMonth,
        affectedEntries
      });
      showWhatsAppDispatchFeedback(waRes, `Notificación ${currentMonthTitle}`);
      renderEnfermeriaRosterView(container, state);
    });
  }

  // Botón para abrir la Bitácora de Envíos y Confirmaciones de WhatsApp
  const btnWaLog = container.querySelector('#btn-roster-wa-log');
  if (btnWaLog) {
    btnWaLog.addEventListener('click', () => {
      openNursingWhatsAppAuditModal(currentRosterMonth, rosterObj, rosterStaff, state, () => {
        renderEnfermeriaRosterView(container, getAppState() || state);
      });
    });
  }

  // Botón para reintentar envíos pendientes (puente_inactivo / error)
  const btnRetryWa = container.querySelector('#btn-roster-retry-pending-wa');
  if (btnRetryWa) {
    btnRetryWa.addEventListener('click', async () => {
      btnRetryWa.disabled = true;
      const res = await retryPendingNursingNotifications();
      showNursingToast(res.message, res.ok ? 'success' : 'info', 4500);
      renderEnfermeriaRosterView(container, getAppState() || state);
    });
  }

  // Hidratar en vivo el estado del puente activo y conteo de cola pendiente
  (async () => {
    try {
      const [bridgeInfo, queueInfo] = await Promise.all([
        findActiveWhatsAppBridge(),
        getNursingWhatsAppQueueAndLog()
      ]);
      const indEl = container.querySelector('#roster-wa-bridge-indicator');
      if (indEl) {
        if (bridgeInfo.available) {
          indEl.style.background = 'rgba(34, 197, 94, 0.16)';
          indEl.style.color = '#4ade80';
          indEl.style.border = '1px solid rgba(34, 197, 94, 0.4)';
          indEl.textContent = `🟢 Puente Recepcionista Activo (${bridgeInfo.ownerName || 'Recepción'} · envío en segundo plano)`;
        } else {
          indEl.style.background = 'rgba(245, 158, 11, 0.14)';
          indEl.style.color = '#fbbf24';
          indEl.style.border = '1px solid rgba(245, 158, 11, 0.4)';
          indEl.textContent = '🟡 Sin usuario Recepcionista con WhatsApp activo (envío en cola automática)';
        }
      }
      const retryCount = (queueInfo.queue || []).filter(j => j && (j.status === 'puente_inactivo' || j.status === 'error')).length;
      const retryBtn = container.querySelector('#btn-roster-retry-pending-wa');
      const retryCountEl = container.querySelector('#roster-wa-retry-count');
      if (retryBtn && retryCountEl) {
        retryCountEl.textContent = String(retryCount);
        retryBtn.style.display = retryCount > 0 ? 'inline-flex' : 'none';
      }
    } catch (_) {}
  })();

  // Refresco en tiempo real cuando llegan confirmaciones ("OK" / "Confirmado") o avanza la cola de envíos
  if (typeof window !== 'undefined' && !window._nursingWaRealtimeBound) {
    window._nursingWaRealtimeBound = true;
    const refreshActiveRoster = () => {
      const enfArea = document.getElementById('enf-content-area');
      if (!enfArea || activeEnfSubTab !== 'rol-turnos') return;
      const focused = document.activeElement;
      if (focused && focused.classList && focused.classList.contains('roster-cell-select')) return;
      renderEnfermeriaRosterView(enfArea, getAppState());
    };
    window.addEventListener('enfermeria-roles-changed', refreshActiveRoster);
    window.addEventListener('nursing-wa-queue-changed', refreshActiveRoster);
  }

  const btnPrint = container.querySelector('#btn-roster-print');
  if (btnPrint) {
    btnPrint.addEventListener('click', () => {
      printOfficialRosterDocument(rosterObj, totalDays, yearNum, monthNum, monthNames, dayLetters, rosterStaff, state);
    });
  }

  const btnGotoCambios = container.querySelector('#btn-roster-goto-cambios');
  if (btnGotoCambios) {
    btnGotoCambios.addEventListener('click', () => {
      activeEnfSubTab = 'cambios';
      const wrapper = document.getElementById('rrhh-enfermeria-container');
      if (wrapper) {
        renderRrhhEnfermeria(wrapper, state);
      } else {
        renderEnfermeriaShiftChangesView(container, state);
      }
    });
  }
}

function renderShiftChangeCardHtml(change, isAuthorizer, canManage = false) {
  const isPending = change.status === 'Pendiente';
  const isApproved = change.status === 'Autorizado';
  const isRejected = change.status === 'Rechazado';

  return `
    <div style="background: rgba(255,255,255,0.02); border: 1px solid ${isApproved ? 'rgba(34, 197, 94, 0.3)' : isRejected ? 'rgba(239, 68, 68, 0.3)' : 'rgba(245, 158, 11, 0.4)'}; border-radius: 8px; padding: 14px; display: grid; grid-template-columns: 1.2fr 2fr 1.3fr; gap: 15px; align-items: center;">
      
      <div>
        <div style="font-size: 0.72rem; color: var(--text-muted);">BOLETA OFICIAL NO.</div>
        <strong style="font-size: 1.15rem; color: #ef4444; font-family: monospace; letter-spacing: 1px;">
          ${change.voucherNumber || '000000'}
        </strong>
        <div style="margin-top: 6px;">
          <span style="font-size: 0.72rem; padding: 3px 8px; border-radius: 4px; font-weight: bold; background: ${isApproved ? 'rgba(34, 197, 94, 0.15)' : isRejected ? 'rgba(239, 68, 68, 0.15)' : 'rgba(245, 158, 11, 0.15)'}; color: ${isApproved ? '#4ade80' : isRejected ? '#f87171' : '#fbbf24'}; border: 1px solid ${isApproved ? '#22c55e' : isRejected ? '#ef4444' : '#f59e0b'};">
            ${change.status}
          </span>
        </div>
      </div>

      <div style="font-size: 0.8rem; line-height: 1.4;">
        <div>
          <strong style="color: var(--accent-primary);">Fecha del Turno:</strong> ${change.date} &bull; 
          <strong style="color: var(--accent-secondary);">Turno:</strong> <span style="background: #0284c7; color: #fff; padding: 1px 6px; border-radius: 3px; font-weight: bold; font-size: 0.72rem;">${change.shift}</span>
        </div>
        <div style="margin-top: 4px; display: grid; grid-template-columns: 1fr 1fr; gap: 6px;">
          <div>👤 <strong>Responsable:</strong> <span style="color: #f87171;">${change.originalEmpName}</span></div>
          <div>🔄 <strong>Reemplazante:</strong> <span style="color: #4ade80;">${change.replacementEmpName}</span></div>
        </div>
        ${change.reason ? `<div style="margin-top: 4px; color: var(--text-muted); font-size: 0.75rem;">💬 <em>"${change.reason}"</em></div>` : ''}
        <div style="margin-top: 4px; font-size: 0.7rem; color: var(--text-muted);">
          Solicitado por: <strong>${change.requestedBy || 'Personal de Enfermería'}</strong> &bull; ${new Date(change.createdAt || Date.now()).toLocaleDateString('es-GT')}
          ${change.authorizedBy ? `<br>Autorizado por: <strong style="color: #4ade80;">${change.authorizedBy}</strong>` : ''}
          ${change.rejectedReason ? `<br><span style="color: #f87171;">Motivo rechazo: ${change.rejectedReason}</span>` : ''}
          ${change.modifiedBy ? `<br><span style="color: #38bdf8;">Última modificación: ${change.modifiedBy} (${new Date(change.modifiedAt).toLocaleDateString('es-GT')})</span>` : ''}
        </div>
      </div>

      <div style="display: flex; flex-direction: column; gap: 6px; justify-content: center; align-items: flex-end; width: 100%;">
        <button class="btn btn-secondary btn-small btn-print-shift-voucher" data-id="${change.id}" style="padding: 4px 10px; font-size: 0.75rem; width: 100%;">
          🖨️ Boleta Oficial
        </button>

        ${isPending ? `
          <div style="display: flex; gap: 6px; width: 100%;">
            <button class="btn btn-primary btn-small btn-approve-shift-change" data-id="${change.id}" ${!isAuthorizer ? 'disabled title="Requiere ser Administrador o Médico 1"' : ''} style="flex: 1; padding: 4px 6px; font-size: 0.72rem; background: #16a34a; border-color: #16a34a;">
              ✅ Autorizar
            </button>
            <button class="btn btn-danger btn-small btn-reject-shift-change" data-id="${change.id}" ${!isAuthorizer ? 'disabled title="Requiere ser Administrador o Médico 1"' : ''} style="flex: 1; padding: 4px 6px; font-size: 0.72rem;">
              ❌ Rechazar
            </button>
          </div>
        ` : ''}

        ${canManage ? `
          <div style="display: flex; gap: 6px; width: 100%; margin-top: 2px;">
            <button class="btn btn-secondary btn-small btn-edit-shift-change" data-id="${change.id}" style="flex: 1; padding: 4px 6px; font-size: 0.72rem; background: rgba(59, 130, 246, 0.15); border: 1px solid #3b82f6; color: #93c5fd; display: inline-flex; align-items: center; justify-content: center; gap: 3px;" title="Modificar cambio de turno (incluso si ya está aprobado)">
              ✏️ Modificar
            </button>
            <button class="btn btn-danger btn-small btn-delete-shift-change" data-id="${change.id}" style="flex: 1; padding: 4px 6px; font-size: 0.72rem; background: rgba(239, 68, 68, 0.2); border: 1px solid #ef4444; color: #fca5a5; display: inline-flex; align-items: center; justify-content: center; gap: 3px;" title="Eliminar cambio de turno (incluso si ya está aprobado)">
              🗑️ Eliminar
            </button>
          </div>
        ` : ''}
      </div>

    </div>
  `;
}

function renderEnfermeriaShiftChangesView(container, state) {
  const currentUser = state.currentUser;
  const isAuthorizer = isUserShiftAuthorizer(currentUser);
  const canManage = canUserManageShiftChanges(currentUser);

  const [yearStr, monthStr] = currentRosterMonth.split('-');
  const monthNames = ["Enero", "Febrero", "Marzo", "Abril", "Mayo", "Junio", "Julio", "Agosto", "Septiembre", "Octubre", "Noviembre", "Diciembre"];
  const currentMonthTitle = `${monthNames[parseInt(monthStr, 10) - 1]} de ${yearStr}`;

  // Todas las solicitudes pendientes de autorización en el hospital (para Médicos 1 y Administrador)
  const allPendingChanges = (state.administracion_enfermeria_cambios || []).filter(c => c.status === 'Pendiente');

  // Filtrado de cambios para la lista principal
  const monthSpecificChanges = (state.administracion_enfermeria_cambios || []).filter(c => {
    const cMonth = c.month || (c.date ? c.date.substring(0, 7) : '');
    return cMonth === currentRosterMonth || (c.date && c.date.startsWith(currentRosterMonth));
  });

  const displayChanges = showAllShiftChanges 
    ? (state.administracion_enfermeria_cambios || []) 
    : monthSpecificChanges;

  const eligibleTurnPersonnel = getNursingRosterStaff(state, currentRosterMonth);

  // Regla 3: Conteo individual de cambios por enfermero/a en el mes seleccionado (Máx. 5 por colaborador)
  const nurseChangeStats = eligibleTurnPersonnel.map(emp => {
    const activeChanges = monthSpecificChanges.filter(c => 
      (c.status === 'Autorizado' || c.status === 'Pendiente') && 
      isSameNursingPerson(c.originalEmpName, emp.name)
    );
    const count = activeChanges.length;
    return {
      name: emp.name,
      position: emp.position || 'Enfermería',
      count: count,
      available: Math.max(0, 5 - count),
      isLimitReached: count >= 5
    };
  });

  const nursesAtLimit = nurseChangeStats.filter(s => s.isLimitReached);
  const totalMonthChangesCount = monthSpecificChanges.length;

  container.innerHTML = `
    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 15px; margin-bottom: 1.25rem;">
      
      <div class="glass-card" style="padding: 1rem; border-left: 4px solid #0284c7;">
        <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">Límite por Colaborador (Regla 3)</div>
        <div style="display: flex; justify-content: space-between; align-items: baseline; margin-top: 4px;">
          <span style="font-size: 1.6rem; font-weight: 900; color: var(--accent-primary);">
            Máx. 5 / enfermero
          </span>
          <span style="font-size: 0.72rem; color: ${nursesAtLimit.length > 0 ? '#f59e0b' : '#4ade80'}; font-weight: bold;">
            ${nursesAtLimit.length > 0 ? `⚠️ ${nursesAtLimit.length} al límite (5/5)` : '✅ Cuotas individuales activas'}
          </span>
        </div>
        <div style="font-size: 0.7rem; color: var(--text-muted); margin-top: 4px;">
          Periodo ${currentMonthTitle} &bull; Máximo 5 cambios al mes por cada enfermero/a.
        </div>
      </div>

      <div class="glass-card" style="padding: 1rem; border-left: 4px solid #6366f1;">
        <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">Gestión y Edición de Turnos</div>
        <div style="font-size: 1rem; font-weight: bold; color: #a5b4fc; margin-top: 4px;">
          👩‍⚕️ Rol Enfermero / Jefa
        </div>
        <div style="font-size: 0.7rem; color: var(--text-muted); margin-top: 4px;">
          Sesión actual: <strong>${currentUser?.name || 'Enfermería'}</strong> (${currentUser?.role || 'Personal de Turno'})
          ${canManage ? '<br><span style="color: #38bdf8; font-weight: bold;">✅ Atribuciones activas: Modificar y Eliminar (incluso aprobados)</span>' : ''}
        </div>
      </div>

      <div class="glass-card" style="padding: 1rem; border-left: 4px solid #16a34a;">
        <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">Autorización Oficial (Regla 2)</div>
        <div style="font-size: 1rem; font-weight: bold; color: #4ade80; margin-top: 4px;">
          🛡️ Administrador o Médico 1
        </div>
        <div style="font-size: 0.7rem; color: var(--text-muted); margin-top: 4px;">
          ${isAuthorizer ? '✅ Tienes atribuciones de autorización activas' : '🔒 Requiere firma de Dirección/Admin'}
        </div>
      </div>

    </div>

    <!-- SECCIÓN DESTACADA: SOLICITUDES PENDIENTES DE AUTORIZACIÓN -->
    ${allPendingChanges.length > 0 ? `
      <div class="glass-card" style="padding: 1.25rem; margin-bottom: 1.25rem; border: 1px solid rgba(245, 158, 11, 0.4); background: linear-gradient(135deg, rgba(245, 158, 11, 0.08) 0%, rgba(245, 158, 11, 0.02) 100%);">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem; flex-wrap: wrap; gap: 8px;">
          <div style="display: flex; align-items: center; gap: 8px;">
            <span style="font-size: 1.3rem;">🔔</span>
            <h3 style="font-size: 1rem; color: #fbbf24; margin: 0; font-family: var(--font-heading);">
              Solicitudes Pendientes de Autorización (${allPendingChanges.length})
            </h3>
          </div>
          <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
            ${isAuthorizer && allPendingChanges.length >= 2 ? `
              <button class="btn btn-primary btn-small" id="btn-approve-all-shift-changes" style="background: #16a34a; border-color: #16a34a; color: #fff; font-size: 0.78rem; padding: 5px 12px; font-weight: 700;">
                ✅ Autorizar Todas (${allPendingChanges.length})
              </button>
            ` : ''}
            <span style="font-size: 0.72rem; color: #b45309; background: rgba(245, 158, 11, 0.2); padding: 4px 10px; border-radius: 4px; font-weight: bold;">
              ${isAuthorizer ? '🛡️ Acción requerida por ti (Administrador / Médico 1)' : '🔒 En espera de firma de Administrador o Médico 1'}
            </span>
          </div>
        </div>

        <div style="display: flex; flex-direction: column; gap: 10px;">
          ${allPendingChanges.map(change => renderShiftChangeCardHtml(change, isAuthorizer, canManage)).join('')}
        </div>
      </div>
    ` : ''}

    <div class="glass-card" style="padding: 1rem; margin-bottom: 1.25rem; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px;">
      <div style="display: flex; align-items: center; gap: 10px; flex-wrap: wrap;">
        <label style="font-size: 0.85rem; font-weight: bold; color: var(--text-primary);">Periodo:</label>
        <input type="month" id="input-shift-changes-month" value="${currentRosterMonth}" ${showAllShiftChanges ? 'disabled' : ''} style="background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; padding: 4px 8px; font-size: 0.82rem;">
        <button class="btn ${showAllShiftChanges ? 'btn-primary' : 'btn-secondary'} btn-small" id="btn-toggle-all-months" style="font-size: 0.78rem; padding: 5px 12px;">
          ${showAllShiftChanges ? '📅 Filtrar por Mes' : '📑 Ver Todas las Boletas'}
        </button>
      </div>

      <div>
        <button class="btn btn-primary" id="btn-open-new-shift-change" style="font-size: 0.85rem; padding: 8px 16px;">
          ➕ Solicitar Cambio de Turno (Boleta Oficial)
        </button>
      </div>
    </div>

    <!-- CUOTA MENSUAL DE CAMBIOS POR ENFERMERO (REGLA 3) -->
    <div class="glass-card" style="padding: 0.85rem 1.25rem; margin-bottom: 1.25rem; background: rgba(15, 23, 42, 0.6); border: 1px solid rgba(0, 242, 254, 0.15);">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px; flex-wrap: wrap; gap: 6px;">
        <div style="font-size: 0.8rem; font-weight: 700; color: #38bdf8; display: flex; align-items: center; gap: 6px;">
          <span>📊</span> Estado de Cuotas Mensuales por Enfermero/a (${currentMonthTitle}) &bull; Regla 3 (Máx. 5 c/u):
        </div>
        <div style="font-size: 0.72rem; color: var(--text-muted);">
          Total en el servicio: <strong style="color: #fff;">${totalMonthChangesCount}</strong> boleta(s)
        </div>
      </div>

      <div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(210px, 1fr)); gap: 8px;">
        ${nurseChangeStats.map(s => `
          <div style="background: ${s.isLimitReached ? 'rgba(239, 68, 68, 0.15)' : 'rgba(255, 255, 255, 0.03)'}; border: 1px solid ${s.isLimitReached ? 'rgba(239, 68, 68, 0.4)' : 'rgba(255, 255, 255, 0.08)'}; border-radius: 6px; padding: 6px 10px; display: flex; justify-content: space-between; align-items: center; font-size: 0.75rem;">
            <div style="overflow: hidden; text-overflow: ellipsis; white-space: nowrap; margin-right: 6px;" title="${s.name}">
              <strong style="color: ${s.isLimitReached ? '#fca5a5' : '#e2e8f0'};">${s.name}</strong>
            </div>
            <span style="font-family: monospace; font-weight: 800; font-size: 0.78rem; padding: 2px 6px; border-radius: 4px; background: ${s.isLimitReached ? '#ef4444' : (s.count > 0 ? 'rgba(2, 132, 199, 0.3)' : 'rgba(255, 255, 255, 0.05)')}; color: ${s.isLimitReached ? '#fff' : (s.count > 0 ? '#38bdf8' : '#94a3b8')};">
              ${s.count}/5
            </span>
          </div>
        `).join('')}
      </div>
    </div>

    ${nursesAtLimit.length > 0 ? `
      <div style="background: rgba(245, 158, 11, 0.12); border: 1px solid rgba(245, 158, 11, 0.3); border-radius: 6px; padding: 10px 14px; margin-bottom: 1.25rem; color: #fde68a; font-size: 0.8rem; display: flex; align-items: center; gap: 8px;">
        <span>⚠️</span>
        <div>
          <strong>Límite mensual individual alcanzado (5/5 cambios):</strong> ${nursesAtLimit.map(n => n.name).join(', ')} ha(n) alcanzado su cuota máxima de 5 cambios en ${currentMonthTitle}. Los demás colaboradores disponen de su cuota reglamentaria normal.
        </div>
      </div>
    ` : ''}

    <div class="glass-card" style="padding: 1.25rem;">
      <h3 style="font-size: 1rem; color: var(--text-primary); margin-bottom: 1rem; display: flex; justify-content: space-between; align-items: center;">
        <span>📋 Boletas de Cambio de Turno - ${showAllShiftChanges ? 'Historial Completo (Todos los Periodos)' : currentMonthTitle}</span>
        <span style="font-size: 0.78rem; color: var(--text-muted); font-weight: normal;">${displayChanges.length} Registro(s)</span>
      </h3>

      ${displayChanges.length === 0 ? `
        <div style="text-align: center; color: var(--text-muted); font-style: italic; padding: 2rem 0; font-size: 0.85rem;">
          No se han solicitado cambios de turno para el mes seleccionado (${currentMonthTitle}).
          ${(state.administracion_enfermeria_cambios || []).length > 0 ? `
            <div style="margin-top: 10px;">
              <button class="btn btn-secondary btn-small" id="btn-quick-view-all" style="font-size: 0.78rem; padding: 4px 10px;">
                Ver las ${(state.administracion_enfermeria_cambios || []).length} boleta(s) registradas en otros periodos
              </button>
            </div>
          ` : ''}
        </div>
      ` : `
        <div style="display: flex; flex-direction: column; gap: 12px;">
          ${displayChanges.map(change => renderShiftChangeCardHtml(change, isAuthorizer, canManage)).join('')}
        </div>
      `}
    </div>
  `;

  const inputMonth = container.querySelector('#input-shift-changes-month');
  if (inputMonth) {
    inputMonth.addEventListener('change', (e) => {
      currentRosterMonth = e.target.value;
      showAllShiftChanges = false;
      renderEnfermeriaShiftChangesView(container, state);
    });
  }

  const btnToggleAll = container.querySelector('#btn-toggle-all-months');
  if (btnToggleAll) {
    btnToggleAll.addEventListener('click', () => {
      showAllShiftChanges = !showAllShiftChanges;
      renderEnfermeriaShiftChangesView(container, state);
    });
  }

  const btnQuickView = container.querySelector('#btn-quick-view-all');
  if (btnQuickView) {
    btnQuickView.addEventListener('click', () => {
      showAllShiftChanges = true;
      renderEnfermeriaShiftChangesView(container, state);
    });
  }

  const btnNew = container.querySelector('#btn-open-new-shift-change');
  if (btnNew) {
    btnNew.addEventListener('click', () => {
      openNewShiftChangeModal(state, () => {
        renderEnfermeriaShiftChangesView(container, state);
      });
    });
  }

  // Autorizar todas las solicitudes pendientes automáticamente en un solo clic
  const btnApproveAll = container.querySelector('#btn-approve-all-shift-changes');
  if (btnApproveAll) {
    btnApproveAll.addEventListener('click', async () => {
      if (btnApproveAll.disabled) return;
      const pendingList = (state.administracion_enfermeria_cambios || []).filter(c => c && c.status === 'Pendiente');
      if (pendingList.length === 0) return;

      btnApproveAll.disabled = true;
      btnApproveAll.textContent = '⏳ Autorizando...';

      const nowIso = new Date().toISOString();
      const authLabel = `${currentUser?.name || 'Administrador'} (${currentUser?.role || 'Admin'})`;

      // Deduplicar antes de autorizar y aprobar todas automáticamente
      const seenSigs = new Set();
      const duplicateIds = new Set();
      let authorizedCount = 0;

      pendingList.forEach(c => {
        const sig = [
          String(c.voucherNumber || '').trim(),
          String(c.date || '').trim(),
          String(c.shift || '').trim(),
          normalizeNursingPersonName(c.originalEmpName),
          normalizeNursingPersonName(c.replacementEmpName)
        ].join('|');
        if (seenSigs.has(sig)) {
          duplicateIds.add(String(c.id));
          return;
        }
        seenSigs.add(sig);
        c.status = 'Autorizado';
        c.authorizedBy = authLabel;
        c.authorizedAt = nowIso;
        applyShiftChangeToRoster(c, state);
        authorizedCount++;
      });

      if (duplicateIds.size > 0) {
        state.administracion_enfermeria_cambios = (state.administracion_enfermeria_cambios || []).filter(c => !duplicateIds.has(String(c.id)));
      }

      // Actualizar interfaz y contadores de inmediato
      updateNursingPendingBadges(state);
      renderEnfermeriaShiftChangesView(container, state);
      showNursingToast(`✅ ${authorizedCount} cambio(s) de turno autorizado(s) y aplicado(s) al Rol.`);

      try {
        await saveCatalogDirectly('administracion_enfermeria_cambios', state.administracion_enfermeria_cambios);
        await saveCatalogDirectly('administracion_enfermeria_roles', state.administracion_enfermeria_roles || []);
        await saveAppState(state, { immediate: true });
        notifyShiftChangeParticipants(pendingList.filter(c => c && c.status === 'Autorizado'), state, 'CAMBIO_TURNO').catch(() => {});
      } catch (err) {
        console.warn("Direct save error approving all shift changes:", err);
      }
    });
  }

  // Autorizar automáticamente al hacer clic (sin diálogos bloqueantes)
  container.querySelectorAll('.btn-approve-shift-change').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const changeId = btn.getAttribute('data-id');
      const change = (state.administracion_enfermeria_cambios || []).find(c => String(c.id) === String(changeId));
      if (!change) return;

      btn.disabled = true;
      btn.textContent = '⏳ Autorizando...';

      change.status = 'Autorizado';
      change.authorizedBy = `${currentUser?.name || 'Administrador'} (${currentUser?.role || 'Admin'})`;
      change.authorizedAt = new Date().toISOString();

      applyShiftChangeToRoster(change, state);

      // Eliminar cualquier copia pendiente duplicada exacta de esta misma boleta
      const targetSig = [
        String(change.voucherNumber || '').trim(),
        String(change.date || '').trim(),
        String(change.shift || '').trim(),
        normalizeNursingPersonName(change.originalEmpName),
        normalizeNursingPersonName(change.replacementEmpName)
      ].join('|');

      state.administracion_enfermeria_cambios = (state.administracion_enfermeria_cambios || []).filter(c => {
        if (!c || String(c.id) === String(changeId)) return true;
        if (c.status !== 'Pendiente') return true;
        const cSig = [
          String(c.voucherNumber || '').trim(),
          String(c.date || '').trim(),
          String(c.shift || '').trim(),
          normalizeNursingPersonName(c.originalEmpName),
          normalizeNursingPersonName(c.replacementEmpName)
        ].join('|');
        return cSig !== targetSig;
      });

      // Reflejar inmediatamente en pantalla y actualizar insignia superior
      updateNursingPendingBadges(state);
      renderEnfermeriaShiftChangesView(container, state);
      showNursingToast(`✅ Boleta No. ${change.voucherNumber} autorizada y reflejada en el Rol.`);

      try {
        await saveCatalogDirectly('administracion_enfermeria_cambios', state.administracion_enfermeria_cambios);
        await saveCatalogDirectly('administracion_enfermeria_roles', state.administracion_enfermeria_roles || []);
        await saveAppState(state, { immediate: true });
        notifyShiftChangeParticipants([change], state, 'CAMBIO_TURNO').catch(() => {});
      } catch (err) {
        console.warn("Direct save error:", err);
      }
    });
  });

  container.querySelectorAll('.btn-reject-shift-change').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const changeId = btn.getAttribute('data-id');
      const change = (state.administracion_enfermeria_cambios || []).find(c => String(c.id) === String(changeId));
      if (!change) return;

      const reason = prompt("Motivo del rechazo de la solicitud de cambio de turno:");
      if (reason === null) return;

      btn.disabled = true;
      change.status = 'Rechazado';
      change.rejectedReason = reason;
      change.authorizedBy = `${currentUser?.name || 'Administrador'} (${currentUser?.role || 'Admin'})`;
      change.authorizedAt = new Date().toISOString();

      updateNursingPendingBadges(state);
      renderEnfermeriaShiftChangesView(container, state);
      showNursingToast(`❌ Solicitud No. ${change.voucherNumber} rechazada.`, 'info');

      try {
        await saveCatalogDirectly('administracion_enfermeria_cambios', state.administracion_enfermeria_cambios);
        await saveAppState(state, { immediate: true });
      } catch (err) {
        console.warn("Direct save error:", err);
      }
    });
  });

  container.querySelectorAll('.btn-print-shift-voucher').forEach(btn => {
    btn.addEventListener('click', () => {
      const changeId = btn.getAttribute('data-id');
      const change = (state.administracion_enfermeria_cambios || []).find(c => String(c.id) === String(changeId));
      if (change) {
        printShiftChangeVoucher(change, state);
      }
    });
  });

  // Atribución de Enfermero / Admin: Modificar cambio de turno (incluso si ya fue aprobado)
  container.querySelectorAll('.btn-edit-shift-change').forEach(btn => {
    btn.addEventListener('click', () => {
      const changeId = btn.getAttribute('data-id');
      const change = (state.administracion_enfermeria_cambios || []).find(c => String(c.id) === String(changeId));
      if (change) {
        openEditShiftChangeModal(change, state, () => {
          updateNursingPendingBadges(state);
          renderEnfermeriaShiftChangesView(container, state);
        });
      }
    });
  });

  // Atribución de Enfermero / Admin: Eliminar cambio de turno (incluso si ya fue aprobado o rechazado)
  container.querySelectorAll('.btn-delete-shift-change').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const changeId = btn.getAttribute('data-id');
      const change = (state.administracion_enfermeria_cambios || []).find(c => String(c.id) === String(changeId));
      if (!change) return;

      const isApproved = change.status === 'Autorizado' || change.appliedToRoster;
      const confirmMsg = isApproved
        ? `⚠️ ATENCIÓN: La Boleta No. ${change.voucherNumber} se encuentra APROBADA.\n\n¿Desea eliminarla permanentemente? El turno asignado se revertirá de inmediato en el Rol de Turnos mensual tanto para ${change.originalEmpName} como para ${change.replacementEmpName}.`
        : `¿Está seguro de eliminar permanentemente la Boleta de Cambio de Turno No. ${change.voucherNumber} (${change.status || 'Pendiente'})?`;

      if (!confirm(confirmMsg)) return;

      btn.disabled = true;

      // 1. Revertir del Roster si estaba aprobado o aplicado
      if (isApproved) {
        revertShiftChangeFromRoster(change, state);
      }

      // 2. Eliminar de la lista en memoria
      state.administracion_enfermeria_cambios = (state.administracion_enfermeria_cambios || []).filter(c => String(c.id) !== String(changeId));

      // 3. Actualizar interfaz inmediatamente
      updateNursingPendingBadges(state);
      renderEnfermeriaShiftChangesView(container, state);
      showNursingToast(`🗑️ Boleta No. ${change.voucherNumber} eliminada permanentemente.`, 'info');

      // 4. Persistir inmediatamente en Firestore consolidado (_v2 + espejo) y purgar documentos heredados
      try {
        await saveCatalogDirectly('administracion_enfermeria_cambios', state.administracion_enfermeria_cambios);
        await removeFromFirestore('administracion_enfermeria_cambios', changeId).catch(() => {});

        if (isApproved) {
          const monthKey = change.month || (change.date || '').substring(0, 7);
          await saveCatalogDirectly('administracion_enfermeria_roles', state.administracion_enfermeria_roles || []);
          if (monthKey) {
            await removeFromFirestore('administracion_enfermeria_roles', `ROSTER-${monthKey}`).catch(() => {});
            await removeFromFirestore('administracion_enfermeria_roles', `roster_${monthKey}`).catch(() => {});
          }
        }
        await saveAppState(state, { immediate: true });
        if (isApproved) {
          notifyShiftChangeParticipants([change], state, 'PERMUTA_ANULADA').catch(() => {});
        }
      } catch (err) {
        console.warn("Direct save error on deleting shift change:", err);
      }
    });
  });
}

function renderEnfermeriaPermitsView(container, state) {
  let currentUser = state.currentUser;
  if (!currentUser) {
    try {
      const raw = sessionStorage.getItem('medflow_logged_user') || sessionStorage.getItem('medflow_user');
      if (raw) currentUser = JSON.parse(raw);
    } catch (e) {}
  }
  const isAuthorizer = isUserShiftAuthorizer(currentUser);
  const canManage = canUserManageShiftChanges(currentUser);
  state.administracion_enfermeria_permisos = Array.isArray(state.administracion_enfermeria_permisos)
    ? state.administracion_enfermeria_permisos
    : [];

  const eligibleStaff = getNursingEmployeesList(state).filter(e => {
    const exitInfo = getEmployeeExitInfo(e, null, state);
    return !exitInfo.isInactive;
  });

  container.innerHTML = `
    <div style="display: grid; grid-template-columns: 1fr 1.5fr; gap: 20px; align-items: flex-start;">
      
      <div class="glass-card" style="padding: 1.25rem;">
        <h3 style="font-size: 1rem; color: var(--accent-primary); margin-bottom: 1rem; display: flex; align-items: center; gap: 8px;">
          <span>📝</span> Solicitar Permiso / Licencia
        </h3>
        <p style="font-size: 0.75rem; color: var(--text-muted); margin-top: -6px; margin-bottom: 12px;">
          Aplica para personal de jornada fija (8 horas) y Jefa de Departamento de Enfermería.
        </p>
        
        <form id="form-nursing-permit" style="display: flex; flex-direction: column; gap: 12px;">
          <div class="form-group">
            <label style="font-size: 0.82rem;">Colaborador (Jornada 8h / Jefa de Servicio) *</label>
            <select id="permit-emp-name" required style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
              <option value="">-- Seleccione Colaborador --</option>
              ${eligibleStaff.map(e => `
                <option value="${e.name}">
                  ${isEmployeeJefa(e) ? '👑 ' : ''}${e.name} (${e.position || 'Enfermería'})
                </option>
              `).join('')}
            </select>
          </div>

          <div class="form-group">
            <label style="font-size: 0.82rem;">Tipo de Permiso / Motivo *</label>
            <select id="permit-type" required style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
              <option value="Personal / Asuntos Propios">Personal / Asuntos Propios</option>
              <option value="Cita Médica / IGSS">Cita Médica / IGSS</option>
              <option value="Capacitación / Académico">Capacitación / Académico</option>
              <option value="Duelo / Calamidad Doméstica">Duelo / Calamidad Doméstica</option>
              <option value="Vacaciones Reglamentarias">Vacaciones Reglamentarias</option>
              <option value="Día Compensatorio">Día Compensatorio</option>
            </select>
          </div>

          <div class="form-row" style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
            <div class="form-group">
              <label style="font-size: 0.82rem;">Fecha Inicio *</label>
              <input type="date" id="permit-date-start" required value="${new Date().toISOString().substring(0, 10)}" style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
            </div>
            <div class="form-group">
              <label style="font-size: 0.82rem;">Fecha Fin *</label>
              <input type="date" id="permit-date-end" required value="${new Date().toISOString().substring(0, 10)}" style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
            </div>
          </div>

          <div class="form-row" style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
            <div class="form-group">
              <label style="font-size: 0.82rem;">Goce de Sueldo *</label>
              <select id="permit-with-pay" style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
                <option value="Con Goce">Con Goce de Sueldo</option>
                <option value="Sin Goce">Sin Goce de Sueldo</option>
              </select>
            </div>
            <div class="form-group">
              <label style="font-size: 0.82rem;">Horas / Duración</label>
              <input type="text" id="permit-hours" value="Jornada Completa (8h)" placeholder="Ej. 4 horas / 8 horas" style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
            </div>
          </div>

          <div class="form-group">
            <label style="font-size: 0.82rem;">Justificación / Observaciones</label>
            <textarea id="permit-notes" rows="2" placeholder="Detalles de la ausencia justificada..." style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.82rem;"></textarea>
          </div>

          <button type="submit" class="btn btn-primary" style="margin-top: 6px; padding: 9px;">
            📄 Registrar Solicitud de Permiso
          </button>
        </form>
      </div>

      <div class="glass-card" style="padding: 1.25rem;">
        <h3 style="font-size: 1rem; color: var(--text-primary); margin-bottom: 1rem; display: flex; justify-content: space-between; align-items: center;">
          <span>📋 Historial de Permisos y Licencias</span>
          <span style="font-size: 0.78rem; color: var(--text-muted); font-weight: normal;">${state.administracion_enfermeria_permisos.length} Registrados</span>
        </h3>

        ${state.administracion_enfermeria_permisos.length === 0 ? `
          <div style="text-align: center; color: var(--text-muted); font-style: italic; padding: 2rem 0; font-size: 0.85rem;">
            No se registran solicitudes de permisos en el departamento.
          </div>
        ` : `
          <div style="display: flex; flex-direction: column; gap: 10px; max-height: 480px; overflow-y: auto;">
            ${state.administracion_enfermeria_permisos.map(p => {
              const isApproved = p.status === 'Aprobado';
              const isRejected = p.status === 'Rechazado';
              return `
                <div style="background: rgba(255,255,255,0.02); border: 1px solid ${isApproved ? 'rgba(34, 197, 94, 0.3)' : isRejected ? 'rgba(239, 68, 68, 0.3)' : 'rgba(59, 130, 246, 0.3)'}; border-radius: 6px; padding: 12px; font-size: 0.8rem;">
                  <div style="display: flex; justify-content: space-between; align-items: flex-start;">
                    <div>
                      <strong style="color: var(--accent-primary); font-size: 0.88rem;">${p.empName}</strong>
                      <div style="color: var(--text-muted); font-size: 0.72rem;">Tipo: <strong>${p.type}</strong> (${p.withPay})</div>
                    </div>
                    <span style="font-size: 0.7rem; padding: 2px 8px; border-radius: 4px; font-weight: bold; background: ${isApproved ? 'rgba(34, 197, 94, 0.15)' : isRejected ? 'rgba(239, 68, 68, 0.15)' : 'rgba(245, 158, 11, 0.15)'}; color: ${isApproved ? '#4ade80' : isRejected ? '#f87171' : '#fbbf24'};">
                      ${p.status}
                    </span>
                  </div>

                  <div style="margin-top: 6px; font-size: 0.75rem; color: var(--text-secondary);">
                    📅 <strong>Periodo:</strong> ${p.dateStart} al ${p.dateEnd} (${p.hours})
                    ${p.notes ? `<div style="margin-top: 2px; color: var(--text-muted);">💬 ${p.notes}</div>` : ''}
                  </div>

                  <div style="display: flex; justify-content: space-between; align-items: center; margin-top: 8px; border-top: 1px solid rgba(255,255,255,0.05); padding-top: 6px;">
                    <span style="font-size: 0.7rem; color: var(--text-muted);">
                      Registrado: ${new Date(p.createdAt).toLocaleDateString('es-GT')}
                    </span>
                    <div style="display: flex; gap: 6px;">
                      ${p.status === 'Pendiente' ? `
                        <button class="btn btn-primary btn-small btn-approve-permit" data-id="${p.id}" ${!isAuthorizer ? 'disabled title="Requiere ser Administrador o Médico 1"' : ''} style="padding: 2px 8px; font-size: 0.7rem; background: #16a34a;">
                          ✅ Aprobar
                        </button>
                        <button class="btn btn-danger btn-small btn-reject-permit" data-id="${p.id}" ${!isAuthorizer ? 'disabled title="Requiere ser Administrador o Médico 1"' : ''} style="padding: 2px 8px; font-size: 0.7rem;">
                          ❌ Rechazar
                        </button>
                      ` : ''}
                      <button class="btn btn-secondary btn-small btn-print-permit" data-id="${p.id}" style="padding: 2px 8px; font-size: 0.7rem;">
                        🖨️ Boleta
                      </button>
                      ${(canManage || isAuthorizer) ? `
                        <button class="btn btn-danger btn-small btn-delete-permit" data-id="${p.id}" style="padding: 2px 8px; font-size: 0.7rem; background: rgba(239, 68, 68, 0.2); border: 1px solid #ef4444; color: #f87171;">
                          🗑️
                        </button>
                      ` : ''}
                    </div>
                  </div>
                </div>
              `;
            }).join('')}
          </div>
        `}
      </div>

    </div>
  `;

  const form = container.querySelector('#form-nursing-permit');
  if (form) {
    let isSubmittingPermit = false;
    form.addEventListener('submit', async (e) => {
      e.preventDefault();
      if (isSubmittingPermit) return;

      const empName = container.querySelector('#permit-emp-name').value;
      const type = container.querySelector('#permit-type').value;
      const dateStart = container.querySelector('#permit-date-start').value;
      const dateEnd = container.querySelector('#permit-date-end').value;
      const withPay = container.querySelector('#permit-with-pay').value;
      const hours = container.querySelector('#permit-hours').value;
      const notes = container.querySelector('#permit-notes').value;

      if (!empName) {
        alert("Por favor seleccione un colaborador.");
        return;
      }
      if (dateEnd && dateStart && dateEnd < dateStart) {
        alert("⚠️ La Fecha Fin no puede ser anterior a la Fecha Inicio.");
        return;
      }

      isSubmittingPermit = true;
      const submitBtn = form.querySelector('button[type="submit"]');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = '⏳ Guardando permiso...';
      }

      const newPermit = {
        id: `PERMIT-${Date.now()}`,
        empName: empName,
        type: type,
        dateStart: dateStart,
        dateEnd: dateEnd || dateStart,
        withPay: withPay,
        hours: hours,
        notes: notes,
        status: 'Pendiente',
        createdAt: new Date().toISOString(),
        createdBy: currentUser?.name || 'Vanessa Morales (Jefa de Enfermería)'
      };

      state.administracion_enfermeria_permisos.unshift(newPermit);
      updateNursingPendingBadges(state);
      renderEnfermeriaPermitsView(container, state);
      showNursingToast(`✅ Permiso para ${empName} registrado correctamente.`);

      try {
        await saveCatalogDirectly('administracion_enfermeria_permisos', state.administracion_enfermeria_permisos);
        await saveAppState(state, { immediate: true });
      } catch (fsErr) {
        console.warn("Direct save error for permit:", fsErr);
      }
    });
  }

  container.querySelectorAll('.btn-approve-permit').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const pId = btn.getAttribute('data-id');
      const permit = state.administracion_enfermeria_permisos.find(x => String(x.id) === String(pId));
      if (!permit) return;

      btn.disabled = true;
      permit.status = 'Aprobado';
      permit.approvedBy = currentUser?.name || 'Administrador';
      permit.approvedAt = new Date().toISOString();

      applyPermitToRoster(permit, state);

      updateNursingPendingBadges(state);
      renderEnfermeriaPermitsView(container, state);
      showNursingToast(`✅ Permiso para ${permit.empName} aprobado y aplicado al Rol.`);

      try {
        await saveCatalogDirectly('administracion_enfermeria_permisos', state.administracion_enfermeria_permisos);
        await saveCatalogDirectly('administracion_enfermeria_roles', state.administracion_enfermeria_roles || []);
        await saveAppState(state, { immediate: true });
      } catch (fsErr) {
        console.warn("Direct save error on permit approve:", fsErr);
      }
    });
  });

  container.querySelectorAll('.btn-reject-permit').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const pId = btn.getAttribute('data-id');
      const permit = state.administracion_enfermeria_permisos.find(x => String(x.id) === String(pId));
      if (!permit) return;

      btn.disabled = true;
      permit.status = 'Rechazado';
      permit.approvedBy = currentUser?.name || 'Administrador';
      permit.approvedAt = new Date().toISOString();

      updateNursingPendingBadges(state);
      renderEnfermeriaPermitsView(container, state);
      showNursingToast(`❌ Permiso para ${permit.empName} rechazado.`, 'info');

      try {
        await saveCatalogDirectly('administracion_enfermeria_permisos', state.administracion_enfermeria_permisos);
        await saveAppState(state, { immediate: true });
      } catch (fsErr) {
        console.warn("Direct save error on permit reject:", fsErr);
      }
    });
  });

  container.querySelectorAll('.btn-delete-permit').forEach(btn => {
    btn.addEventListener('click', async () => {
      if (btn.disabled) return;
      const pId = btn.getAttribute('data-id');
      const permit = state.administracion_enfermeria_permisos.find(x => String(x.id) === String(pId));
      if (!permit) return;

      if (!confirm(`¿Desea eliminar permanentemente el permiso de ${permit.empName} (${permit.dateStart} al ${permit.dateEnd})?`)) {
        return;
      }

      btn.disabled = true;
      state.administracion_enfermeria_permisos = state.administracion_enfermeria_permisos.filter(x => String(x.id) !== String(pId));
      updateNursingPendingBadges(state);
      renderEnfermeriaPermitsView(container, state);
      showNursingToast(`🗑️ Permiso eliminado permanentemente.`, 'info');

      try {
        await saveCatalogDirectly('administracion_enfermeria_permisos', state.administracion_enfermeria_permisos);
        await removeFromFirestore('administracion_enfermeria_permisos', pId).catch(() => {});
        await saveAppState(state, { immediate: true });
      } catch (fsErr) {
        console.warn("Direct save error on permit delete:", fsErr);
      }
    });
  });

  container.querySelectorAll('.btn-print-permit').forEach(btn => {
    btn.addEventListener('click', () => {
      const pId = btn.getAttribute('data-id');
      const permit = state.administracion_enfermeria_permisos.find(x => String(x.id) === String(pId));
      if (permit) {
        printPermitDocument(permit, state);
      }
    });
  });
}

function renderEnfermeriaStaffDirectoryView(container, state) {
  const staff = getNursingEmployeesList(state);

  container.innerHTML = `
    <div class="glass-card" style="padding: 1.25rem;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem; flex-wrap: wrap; gap: 10px;">
        <div>
          <h3 style="font-size: 1rem; color: var(--accent-primary); margin: 0;">👥 Plantilla Oficial de Personal de Enfermería</h3>
          <span style="font-size: 0.78rem; color: var(--text-muted);">${staff.length} Integrantes Registrados en el Departamento</span>
        </div>
      </div>

      <div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(280px, 1fr)); gap: 12px;">
        ${staff.map(emp => {
          const isJefa = isEmployeeJefa(emp);
          const exitInfo = getEmployeeExitInfo(emp, null, state);
          return `
            <div style="background: rgba(255,255,255,0.02); border: 1px solid ${isJefa ? 'rgba(99, 102, 241, 0.5)' : (exitInfo.isInactive ? 'rgba(239, 68, 68, 0.4)' : 'var(--border-color)')}; border-radius: 8px; padding: 12px; display: flex; gap: 12px; align-items: center; ${isJefa ? 'background: rgba(99, 102, 241, 0.06);' : (exitInfo.isInactive ? 'background: rgba(239, 68, 68, 0.04);' : '')}">
              <div style="width: 44px; height: 44px; border-radius: 50%; background: ${isJefa ? '#4338ca' : (exitInfo.isInactive ? '#991b1b' : '#0369a1')}; color: #fff; display: flex; align-items: center; justify-content: center; font-size: 1.3rem; flex-shrink: 0; font-weight: bold;">
                ${isJefa ? '👑' : (exitInfo.isInactive ? '🛑' : '👩‍⚕️')}
              </div>
              <div style="flex: 1; overflow: hidden;">
                <div style="font-weight: bold; font-size: 0.88rem; color: #fff; text-overflow: ellipsis; white-space: nowrap; overflow: hidden;">
                  ${isJefa ? '👑 ' : ''}${emp.name}
                  ${exitInfo.isInactive ? `<span style="margin-left: 6px; font-size: 0.65rem; background: rgba(239, 68, 68, 0.2); color: #f87171; padding: 1px 6px; border-radius: 3px; font-weight: bold;">Baja (${exitInfo.exitDate || 'Inactivo'})</span>` : ''}
                </div>
                <div style="font-size: 0.75rem; color: ${isJefa ? '#a5b4fc' : (exitInfo.isInactive ? '#fca5a5' : 'var(--accent-primary)')}; font-weight: 600;">
                  ${emp.position || emp.role || 'Enfermería'}
                </div>
                <div style="font-size: 0.7rem; color: var(--text-muted); margin-top: 2px;">
                  ${isJefa ? '<span style="color: #818cf8; font-weight: bold;">Jornada Diurna Fija (8h) &bull; Fuera del Rol Asistencial</span>' : `Código: <strong style="color: #38bdf8; font-family: monospace;">${emp.employee_code || 'EMP-S/C'}</strong> &bull; ${emp.shift || 'Rotativo'}`}
                </div>
              </div>
            </div>
          `;
        }).join('')}
      </div>
    </div>
  `;
}

function openNewShiftChangeModal(state, onSavedCallback) {
  const currentUser = state.currentUser || (sessionStorage.getItem('medflow_user') ? JSON.parse(sessionStorage.getItem('medflow_user')) : null);
  const isAuthorizer = isUserShiftAuthorizer(currentUser);

  const staff = getNursingEmployeesList(state);
  // Regla 4: La Jefa del Departamento no puede realizar cambios de turno
  const eligibleTurnPersonnel = staff.filter(e => !isEmployeeJefa(e));

  const existingVouchers = (state.administracion_enfermeria_cambios || []).map(c => parseInt(c.voucherNumber || '0', 10)).filter(n => !isNaN(n));
  const maxVoucher = existingVouchers.length > 0 ? Math.max(...existingVouchers) : 233;
  const nextVoucherStr = String(maxVoucher + 1).padStart(6, '0');

  let modal = document.getElementById('modal-nursing-shift-change');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'modal-nursing-shift-change';
    modal.className = 'modal-overlay';
    modal.style.display = 'none';
    modal.style.position = 'fixed';
    modal.style.inset = '0';
    modal.style.background = 'rgba(0,0,0,0.85)';
    modal.style.zIndex = '99999';
    modal.style.alignItems = 'center';
    modal.style.justifyContent = 'center';
    modal.style.padding = '15px';
    document.body.appendChild(modal);
  }

  const getNurseMonthChangesCount = (empName, targetMonth) => {
    return (state.administracion_enfermeria_cambios || []).filter(c => {
      if (!c) return false;
      const cMonth = c.month || (c.date ? c.date.substring(0, 7) : '');
      const isSameMonth = cMonth === targetMonth || (c.date && c.date.startsWith(targetMonth));
      const isActive = c.status === 'Autorizado' || c.status === 'Pendiente';
      return isSameMonth && isActive && isSameNursingPerson(c.originalEmpName, empName);
    }).length;
  };

  const populateOriginalEmpSelect = (targetDateStr) => {
    const origSelect = modal.querySelector('#sc-original-emp');
    if (!origSelect) return;
    const currentVal = origSelect.value;
    const targetMonth = (targetDateStr || new Date().toISOString().substring(0, 10)).substring(0, 7);

    let html = '<option value="">-- Seleccionar Persona Responsable --</option>';
    eligibleTurnPersonnel.forEach(e => {
      const exitInfo = getEmployeeExitInfo(e, null, state);
      const isPostExit = exitInfo.exitDate && targetDateStr && targetDateStr > exitInfo.exitDate;
      const changeCount = getNurseMonthChangesCount(e.name, targetMonth);
      const isLimitReached = changeCount >= 5;
      const isDisabled = isLimitReached || isPostExit;

      let labelTag = `[${changeCount}/5 cambios en el mes]`;
      if (isLimitReached) {
        labelTag = `⛔ [Límite alcanzado: 5/5 cambios en ${targetMonth}]`;
      }
      if (isPostExit) {
        labelTag = `🛑 [Baja laboral el ${exitInfo.exitDate}]`;
      } else if (exitInfo.exitDate) {
        labelTag += ` (Baja: ${exitInfo.exitDate})`;
      }

      const selectedAttr = (e.name === currentVal && !isDisabled) ? 'selected' : '';
      const disabledAttr = isDisabled ? 'disabled' : '';

      html += `<option value="${e.name}" ${disabledAttr} ${selectedAttr}>${e.name} (${e.position || 'Enfermería'}) - ${labelTag}</option>`;
    });

    origSelect.innerHTML = html;
  };

  modal.innerHTML = `
    <div style="background: #0f172a; border: 1px solid rgba(0,242,254,0.3); border-radius: 12px; width: 100%; max-width: 580px; max-height: 90vh; overflow-y: auto; padding: 20px; box-shadow: 0 25px 50px rgba(0,0,0,0.8); color: #fff; font-family: system-ui, -apple-system, sans-serif;">
      
      <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid rgba(255,255,255,0.1); padding-bottom: 12px; margin-bottom: 15px;">
        <div style="display: flex; align-items: center; gap: 8px;">
          <span style="font-size: 1.4rem;">🔄</span>
          <div>
            <h3 style="margin: 0; font-size: 1.05rem; color: var(--accent-primary);">Solicitud de Cambio de Turno</h3>
            <span style="font-size: 0.72rem; color: var(--text-muted);">Hospital Privado Multimédica &bull; Sayaxché Petén</span>
          </div>
        </div>
        <div style="text-align: right;">
          <div style="font-size: 0.7rem; color: var(--text-muted);">BOLETA NO.</div>
          <strong style="color: #ef4444; font-size: 1.1rem; font-family: monospace;">${nextVoucherStr}</strong>
        </div>
      </div>

      <form id="form-create-shift-change" style="display: flex; flex-direction: column; gap: 12px;">
        
        <div class="form-row" style="display: grid; grid-template-columns: 1.2fr 0.8fr; gap: 10px;">
          <div class="form-group">
            <label style="font-size: 0.82rem; font-weight: bold;">Fecha del Turno a Cambiar *</label>
            <input type="date" id="sc-date" required value="${new Date().toISOString().substring(0, 10)}" style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
          </div>
          <div class="form-group">
            <label style="font-size: 0.82rem; font-weight: bold;">Turno (M, T, N...) *</label>
            <select id="sc-shift" required style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
              <option value="M">M - Matutino (7am a 13pm / 07:00 - 13:00)</option>
              <option value="T">T - Vespertino (13pm a 19pm / 13:00 - 19:00)</option>
              <option value="N">N - Nocturno (19pm a 7am / 19:00 - 07:00)</option>
              <option value="MX">MX - Mixto (7am a 19pm / 07:00 - 19:00)</option>
              <option value="8H">8H - Jornada 8 Horas (7am a 16pm / 07:00 - 16:00)</option>
              <option value="18H">18H - Especial 18 Horas (7pm a 13pm / 19:00 - 13:00)</option>
              <option value="24H">24H - Especial 24 Horas (7am a 7am / 07:00 - 07:00)</option>
            </select>
          </div>
        </div>

        <div class="form-group">
          <label style="font-size: 0.82rem; font-weight: bold; color: #f87171;">
            👤 Nombre de la Persona Responsable del Turno (Regla 3: Máx. 5 al mes) *
          </label>
          <select id="sc-original-emp" required style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
            <option value="">-- Seleccionar Persona Responsable --</option>
          </select>
        </div>

        <div class="form-group">
          <label style="font-size: 0.82rem; font-weight: bold; color: #4ade80;">
            🔄 Nombre de la Persona Reemplazante *
          </label>
          <select id="sc-replacement-emp" required style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
            <option value="">-- Seleccionar Persona Reemplazante --</option>
            ${eligibleTurnPersonnel.map(e => {
              const exitInfo = getEmployeeExitInfo(e, null, state);
              return `
                <option value="${e.name}">${e.name} (${e.position || 'Enfermería'})${exitInfo.exitDate ? ` [Baja el ${exitInfo.exitDate}]` : ''}</option>
              `;
            }).join('')}
          </select>
        </div>

        <div class="form-group">
          <label style="font-size: 0.82rem;">Motivo / Justificación del Cambio</label>
          <textarea id="sc-reason" rows="2" placeholder="Motivo de fuerza mayor, compensación, etc..." style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.82rem;"></textarea>
        </div>

        ${isAuthorizer ? `
          <div style="display: flex; align-items: center; gap: 8px; background: rgba(34, 197, 94, 0.08); border: 1px solid rgba(34, 197, 94, 0.25); border-radius: 6px; padding: 8px 10px;">
            <input type="checkbox" id="sc-auto-authorize" checked style="width: 16px; height: 16px; cursor: pointer;">
            <label for="sc-auto-authorize" style="font-size: 0.75rem; color: #4ade80; cursor: pointer; margin: 0; font-weight: 600;">
              ✅ Autorizar de inmediato y aplicar cambio en el Rol de Turnos (Autorización AD / Médico 1)
            </label>
          </div>
        ` : ''}

        <div style="background: rgba(255,255,255,0.02); border: 1px dashed rgba(255,255,255,0.15); border-radius: 6px; padding: 10px; font-size: 0.72rem; color: var(--text-muted);">
          ℹ️ <strong>Reglamento Oficial:</strong> La Regla 3 establece un límite máximo de <strong>5 cambios al mes por cada colaborador</strong>. Esta solicitud generará la Boleta Oficial con las 4 firmas requeridas: <strong>Persona Responsable</strong>, <strong>Persona Reemplazante</strong>, <strong>Jefa de Servicio (Vanessa Morales)</strong> y <strong>Autorización AD</strong>.
        </div>

        <div style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px;">
          <button type="button" class="btn btn-secondary btn-small" id="btn-cancel-shift-change">Cancelar</button>
          <button type="submit" class="btn btn-primary btn-small">Emitir Boleta de Cambio</button>
        </div>
      </form>

    </div>
  `;

  modal.style.display = 'flex';

  const dateInput = document.getElementById('sc-date');
  if (dateInput) {
    populateOriginalEmpSelect(dateInput.value);
    dateInput.addEventListener('change', () => {
      populateOriginalEmpSelect(dateInput.value);
    });
  }

  const closeFn = () => { modal.style.display = 'none'; };
  document.getElementById('btn-cancel-shift-change').addEventListener('click', closeFn);

  const form = document.getElementById('form-create-shift-change');
  let isSubmittingNewShift = false;
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    if (isSubmittingNewShift) return;
    const dateVal = document.getElementById('sc-date').value;
    const shiftVal = document.getElementById('sc-shift').value;
    const origEmp = document.getElementById('sc-original-emp').value;
    const replEmp = document.getElementById('sc-replacement-emp').value;
    const reasonVal = document.getElementById('sc-reason').value;

    if (origEmp === replEmp) {
      alert("⚠️ La persona responsable y la reemplazante no pueden ser la misma.");
      return;
    }

    const origEmpObj = eligibleTurnPersonnel.find(x => x.name === origEmp);
    const replEmpObj = eligibleTurnPersonnel.find(x => x.name === replEmp);

    const origExitInfo = getEmployeeExitInfo(origEmpObj, null, state);
    const replExitInfo = getEmployeeExitInfo(replEmpObj, null, state);

    if (origExitInfo.exitDate && dateVal > origExitInfo.exitDate) {
      alert(`⚠️ No se puede registrar cambio de turno para ${origEmp} en fecha (${dateVal}) posterior a su baja laboral (${origExitInfo.exitDate}).`);
      return;
    }

    if (replExitInfo.exitDate && dateVal > replExitInfo.exitDate) {
      alert(`⚠️ No se puede asignar como reemplazante a ${replEmp} en fecha (${dateVal}) posterior a su baja laboral (${replExitInfo.exitDate}).`);
      return;
    }

    const monthTarget = dateVal.substring(0, 7);

    // Regla 3: Límite individual de máximo 5 cambios al mes por cada enfermero/a
    const nurseMonthChanges = (state.administracion_enfermeria_cambios || []).filter(c => {
      if (!c) return false;
      const cMonth = c.month || (c.date ? c.date.substring(0, 7) : '');
      const isSameMonth = cMonth === monthTarget || (c.date && c.date.startsWith(monthTarget));
      const isActive = c.status === 'Autorizado' || c.status === 'Pendiente';
      return isSameMonth && isActive && isSameNursingPerson(c.originalEmpName, origEmp);
    });

    if (nurseMonthChanges.length >= 5) {
      alert(`⛔ Límite individual mensual alcanzado (Regla 3):\n\nEl colaborador ${origEmp} ya cuenta con ${nurseMonthChanges.length} de 5 cambios de turno en trámite o autorizados para el mes ${monthTarget}.\n\nSegún la Regla 3 del reglamento hospitalario, cada enfermero/a tiene un límite máximo de 5 cambios de turno al mes.`);
      return;
    }

    isSubmittingNewShift = true;
    const submitBtn = form.querySelector('button[type="submit"]');
    if (submitBtn) submitBtn.disabled = true;

    const currentUser = state.currentUser || (sessionStorage.getItem('medflow_user') ? JSON.parse(sessionStorage.getItem('medflow_user')) : null);
    const requesterLabel = currentUser?.name ? `${currentUser.name} (${currentUser.role || 'Enfermería'})` : 'Vanessa Morales (Jefa de Departamento)';

    const autoAuthorizeEl = document.getElementById('sc-auto-authorize');
    const shouldAutoAuthorize = isAuthorizer && autoAuthorizeEl && autoAuthorizeEl.checked;

    const newChange = {
      id: `SC-${Date.now()}`,
      voucherNumber: nextVoucherStr,
      month: monthTarget,
      date: dateVal,
      shift: shiftVal,
      originalEmpName: origEmp,
      replacementEmpName: replEmp,
      reason: reasonVal,
      status: shouldAutoAuthorize ? 'Autorizado' : 'Pendiente',
      requestedBy: requesterLabel,
      createdAt: new Date().toISOString()
    };

    if (shouldAutoAuthorize) {
      newChange.authorizedBy = `${currentUser?.name || 'Administrador'} (${currentUser?.role || 'Admin'})`;
      newChange.authorizedAt = new Date().toISOString();
      applyShiftChangeToRoster(newChange, state);
    }

    state.administracion_enfermeria_cambios.unshift(newChange);
    currentRosterMonth = monthTarget;
    await saveAppState(state, { immediate: true });

    try {
      await saveCatalogDirectly('administracion_enfermeria_cambios', state.administracion_enfermeria_cambios);
      if (shouldAutoAuthorize) {
        await saveCatalogDirectly('administracion_enfermeria_roles', state.administracion_enfermeria_roles || []);
        notifyShiftChangeParticipants([newChange], state, 'CAMBIO_TURNO').catch(() => {});
      }
    } catch (fsErr) {
      console.warn("Direct Firestore save error for new shift change:", fsErr);
    }

    if (shouldAutoAuthorize) {
      alert(`✅ Boleta de Cambio de Turno No. ${nextVoucherStr} autorizada y registrada con éxito. Se ha reflejado inmediatamente en el Rol de Turnos.`);
    } else {
      alert(`✅ Boleta de Cambio de Turno No. ${nextVoucherStr} registrada exitosamente. Pendiente de autorización por Administrador o Médico 1.`);
    }
    closeFn();
    if (onSavedCallback) onSavedCallback();
  });
}

export function openEditShiftChangeModal(change, state, onSavedCallback) {
  const currentUser = state.currentUser || (sessionStorage.getItem('medflow_user') ? JSON.parse(sessionStorage.getItem('medflow_user')) : null);

  const staff = getNursingEmployeesList(state);
  // Regla 4: La Jefa del Departamento no puede realizar cambios de turno
  const eligibleTurnPersonnel = staff.filter(e => !isEmployeeJefa(e));

  let modal = document.getElementById('modal-nursing-edit-shift-change');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'modal-nursing-edit-shift-change';
    modal.className = 'modal-overlay';
    modal.style.display = 'none';
    modal.style.position = 'fixed';
    modal.style.inset = '0';
    modal.style.background = 'rgba(0,0,0,0.85)';
    modal.style.zIndex = '99999';
    modal.style.alignItems = 'center';
    modal.style.justifyContent = 'center';
    modal.style.padding = '15px';
    document.body.appendChild(modal);
  }

  const shiftOptions = [
    { code: 'M', label: 'M - Matutino (7am a 13pm / 07:00 - 13:00)' },
    { code: 'T', label: 'T - Vespertino (13pm a 19pm / 13:00 - 19:00)' },
    { code: 'N', label: 'N - Nocturno (19pm a 7am / 19:00 - 07:00)' },
    { code: 'MX', label: 'MX - Mixto (7am a 19pm / 07:00 - 19:00)' },
    { code: '8H', label: '8H - Jornada 8 Horas (7am a 16pm / 07:00 - 16:00)' },
    { code: '18H', label: '18H - Especial 18 Horas (7pm a 13pm / 19:00 - 13:00)' },
    { code: '24H', label: '24H - Especial 24 Horas (7am a 7am / 07:00 - 07:00)' }
  ];

  const isApproved = change.status === 'Autorizado';

  modal.innerHTML = `
    <div style="background: #0f172a; border: 1px solid rgba(59,130,246,0.5); border-radius: 12px; width: 100%; max-width: 580px; max-height: 90vh; overflow-y: auto; padding: 20px; box-shadow: 0 25px 50px rgba(0,0,0,0.8); color: #fff; font-family: system-ui, -apple-system, sans-serif;">
      
      <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid rgba(255,255,255,0.1); padding-bottom: 12px; margin-bottom: 15px;">
        <div style="display: flex; align-items: center; gap: 8px;">
          <span style="font-size: 1.4rem;">✏️</span>
          <div>
            <h3 style="margin: 0; font-size: 1.05rem; color: #60a5fa;">Modificar Cambio de Turno</h3>
            <span style="font-size: 0.72rem; color: var(--text-muted);">Hospital Privado Multimédica &bull; Edición habilitada para Rol Enfermero</span>
          </div>
        </div>
        <div style="text-align: right;">
          <div style="font-size: 0.7rem; color: var(--text-muted);">BOLETA NO.</div>
          <strong style="color: #38bdf8; font-size: 1.1rem; font-family: monospace;">${change.voucherNumber || '000000'}</strong>
        </div>
      </div>

      ${isApproved ? `
        <div style="background: rgba(34, 197, 94, 0.12); border: 1px solid rgba(34, 197, 94, 0.35); border-radius: 6px; padding: 8px 12px; margin-bottom: 12px; font-size: 0.78rem; color: #86efac; display: flex; align-items: center; gap: 6px;">
          <span>⚡</span>
          <div><strong>Boleta Aprobada:</strong> Al guardar cambios, los turnos se revertirán y se actualizarán automáticamente en el Rol de Turnos mensual.</div>
        </div>
      ` : ''}

      <form id="form-edit-shift-change" style="display: flex; flex-direction: column; gap: 12px;">
        
        <div class="form-row" style="display: grid; grid-template-columns: 1.2fr 0.8fr; gap: 10px;">
          <div class="form-group">
            <label style="font-size: 0.82rem; font-weight: bold;">Fecha del Turno *</label>
            <input type="date" id="esc-date" required value="${change.date || ''}" style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
          </div>
          <div class="form-group">
            <label style="font-size: 0.82rem; font-weight: bold;">Turno *</label>
            <select id="esc-shift" required style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
              ${shiftOptions.map(opt => `
                <option value="${opt.code}" ${opt.code === change.shift ? 'selected' : ''}>${opt.label}</option>
              `).join('')}
            </select>
          </div>
        </div>

        <div class="form-group">
          <label style="font-size: 0.82rem; font-weight: bold; color: #f87171;">
            👤 Persona Responsable Original *
          </label>
          <select id="esc-original-emp" required style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
            ${eligibleTurnPersonnel.map(e => `
              <option value="${e.name}" ${isSameNursingPerson(e.name, change.originalEmpName) ? 'selected' : ''}>
                ${e.name} (${e.position || 'Enfermería'})
              </option>
            `).join('')}
          </select>
        </div>

        <div class="form-group">
          <label style="font-size: 0.82rem; font-weight: bold; color: #4ade80;">
            🔄 Persona Reemplazante *
          </label>
          <select id="esc-replacement-emp" required style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
            ${eligibleTurnPersonnel.map(e => `
              <option value="${e.name}" ${isSameNursingPerson(e.name, change.replacementEmpName) ? 'selected' : ''}>
                ${e.name} (${e.position || 'Enfermería'})
              </option>
            `).join('')}
          </select>
        </div>

        <div class="form-row" style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
          <div class="form-group">
            <label style="font-size: 0.82rem; font-weight: bold; color: #fbbf24;">Estado de la Boleta *</label>
            <select id="esc-status" required style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
              <option value="Autorizado" ${change.status === 'Autorizado' ? 'selected' : ''}>✅ Autorizado (Aprobado)</option>
              <option value="Pendiente" ${change.status === 'Pendiente' ? 'selected' : ''}>⏳ Pendiente de Autorización</option>
              <option value="Rechazado" ${change.status === 'Rechazado' ? 'selected' : ''}>❌ Rechazado</option>
            </select>
          </div>
          <div class="form-group">
            <label style="font-size: 0.82rem; font-weight: bold;">Solicitado Por</label>
            <input type="text" id="esc-requested-by" value="${change.requestedBy || 'Personal de Enfermería'}" style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.85rem;">
          </div>
        </div>

        <div class="form-group">
          <label style="font-size: 0.82rem;">Motivo / Justificación del Cambio</label>
          <textarea id="esc-reason" rows="2" style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-size: 0.82rem;">${change.reason || ''}</textarea>
        </div>

        <div style="background: rgba(255,255,255,0.02); border: 1px dashed rgba(255,255,255,0.15); border-radius: 6px; padding: 10px; font-size: 0.72rem; color: var(--text-muted);">
          ℹ️ <strong>Permiso de Enfermero habilitado:</strong> Como usuario con rol de Enfermero/a, cuenta con la atribución de corregir fechas, turnos, colaboradores o estado de las boletas, incluso si ya fueron previamente aprobadas.
        </div>

        <div style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px;">
          <button type="button" class="btn btn-secondary btn-small" id="btn-cancel-edit-shift-change">Cancelar</button>
          <button type="submit" class="btn btn-primary btn-small" style="background: #2563eb; border-color: #3b82f6;">Guardar Cambios</button>
        </div>
      </form>

    </div>
  `;

  modal.style.display = 'flex';

  const closeFn = () => { modal.style.display = 'none'; };
  document.getElementById('btn-cancel-edit-shift-change').addEventListener('click', closeFn);

  const form = document.getElementById('form-edit-shift-change');
  form.addEventListener('submit', async (e) => {
    e.preventDefault();
    const dateVal = document.getElementById('esc-date').value;
    const shiftVal = document.getElementById('esc-shift').value;
    const origEmp = document.getElementById('esc-original-emp').value;
    const replEmp = document.getElementById('esc-replacement-emp').value;
    const statusVal = document.getElementById('esc-status').value;
    const requestedByVal = document.getElementById('esc-requested-by').value;
    const reasonVal = document.getElementById('esc-reason').value;

    if (origEmp === replEmp) {
      alert("⚠️ La persona responsable y la reemplazante no pueden ser la misma.");
      return;
    }

    // 1. Si estaba autorizado previamente y se cambia fecha/personas/status, revertir primero del roster
    const wasApproved = (change.status === 'Autorizado') || change.appliedToRoster;
    if (wasApproved) {
      revertShiftChangeFromRoster(change, state);
    }

    // 2. Modificar propiedades del cambio
    const monthTarget = dateVal.substring(0, 7);
    change.date = dateVal;
    change.month = monthTarget;
    change.shift = shiftVal;
    change.originalEmpName = origEmp;
    change.replacementEmpName = replEmp;
    change.status = statusVal;
    change.requestedBy = requestedByVal;
    change.reason = reasonVal;
    change.modifiedBy = `${currentUser?.name || 'Enfermero'} (${currentUser?.role || 'Enfermería'})`;
    change.modifiedAt = new Date().toISOString();

    // 3. Si el nuevo estatus es Autorizado, aplicar al nuevo roster
    if (statusVal === 'Autorizado') {
      change.authorizedBy = change.authorizedBy || `${currentUser?.name || 'Enfermero'} (${currentUser?.role || 'Admin/Enfermería'})`;
      change.authorizedAt = change.authorizedAt || new Date().toISOString();
      applyShiftChangeToRoster(change, state);
    } else {
      change.appliedToRoster = false;
    }

    await saveAppState(state, { immediate: true });

    try {
      await saveCatalogDirectly('administracion_enfermeria_cambios', state.administracion_enfermeria_cambios);
      await saveCatalogDirectly('administracion_enfermeria_roles', state.administracion_enfermeria_roles || []);
      if (statusVal === 'Autorizado') {
        notifyShiftChangeParticipants([change], state, 'CAMBIO_TURNO').catch(() => {});
      }
    } catch (fsErr) {
      console.warn("Direct Firestore save error for edited shift change:", fsErr);
    }

    alert(`✅ Boleta de Cambio de Turno No. ${change.voucherNumber} modificada exitosamente.${statusVal === 'Autorizado' ? ' Reflejada en el Rol de Turnos.' : ''}`);
    closeFn();
    if (onSavedCallback) onSavedCallback();
  });
}

export function printShiftChangeVoucher(change, state) {
  const printWindow = window.open('', '_blank', 'width=850,height=600');
  if (!printWindow) {
    alert("Por favor habilite las ventanas emergentes en su navegador para imprimir la boleta.");
    return;
  }

  const [y, m, d] = (change.date || '').split('-');
  const formattedDate = (d && m && y) ? `${d}/${m}/${y}` : change.date;

  printWindow.document.write(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8">
      <title>Boleta de Cambio de Turno No. ${change.voucherNumber || '000000'}</title>
      <style>
        @page { size: auto; margin: 15mm; }
        body {
          font-family: Arial, Helvetica, sans-serif;
          margin: 0;
          padding: 20px;
          color: #000;
          background: #fff;
        }
        .voucher-box {
          border: 2px solid #000;
          border-radius: 8px;
          padding: 25px 30px;
          max-width: 680px;
          margin: 0 auto;
          position: relative;
        }
        .header-title {
          text-align: center;
          margin-bottom: 20px;
        }
        .header-title h2 {
          margin: 0;
          font-size: 1.35rem;
          letter-spacing: 1px;
          font-weight: 800;
        }
        .header-title h3 {
          margin: 4px 0 0 0;
          font-size: 1.15rem;
          font-weight: bold;
          letter-spacing: 0.5px;
        }
        .voucher-number {
          position: absolute;
          top: 25px;
          right: 30px;
          color: #d32f2f;
          font-size: 1.3rem;
          font-weight: 900;
          font-family: monospace;
        }
        .row-info {
          display: flex;
          justify-content: space-between;
          margin-bottom: 18px;
          font-size: 1rem;
          font-weight: bold;
        }
        .field-line {
          margin-bottom: 18px;
          font-size: 0.95rem;
          display: flex;
          align-items: baseline;
        }
        .field-label {
          font-weight: bold;
          white-space: nowrap;
          margin-right: 8px;
        }
        .field-value {
          border-bottom: 1px solid #000;
          flex: 1;
          padding-left: 10px;
          font-size: 1rem;
          font-weight: 600;
        }
        .signatures-container {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 40px 30px;
          margin-top: 45px;
          padding-top: 10px;
        }
        .signature-item {
          text-align: center;
        }
        .signature-line {
          border-top: 1px solid #000;
          margin-top: 35px;
          padding-top: 5px;
          font-size: 0.8rem;
          font-weight: bold;
          text-transform: uppercase;
        }
        .footer-note {
          margin-top: 30px;
          font-size: 0.65rem;
          color: #555;
          text-align: right;
        }
      </style>
    </head>
    <body>
      <div class="voucher-box">
        <div class="voucher-number">00${change.voucherNumber || '0234'}</div>

        <div class="header-title">
          <h2>HOSPITAL PRIVADO MULTIMEDICA</h2>
          <h3>CONTROL DE CAMBIO DE TURNO</h3>
        </div>

        <div class="row-info">
          <div>CAMBIO NO. <span style="color: #d32f2f; font-family: monospace;">${change.voucherNumber || '000234'}</span></div>
          <div>TURNO (M. T. N.): <span style="border-bottom: 1px solid #000; padding: 0 15px;">${change.shift || 'M'}</span></div>
          <div>FECHA: <span style="border-bottom: 1px solid #000; padding: 0 10px;">${formattedDate}</span></div>
        </div>

        <div class="field-line">
          <span class="field-label">NOMBRE DE LA PERSONA RESPONSABLE DEL TURNO:</span>
          <span class="field-value">${change.originalEmpName || ''}</span>
        </div>

        <div class="field-line">
          <span class="field-label">NOMBRE DE LA PERSONA REEPLAZANTE:</span>
          <span class="field-value">${change.replacementEmpName || ''}</span>
        </div>

        <div class="signatures-container">
          <div class="signature-item">
            <div style="font-size: 0.85rem; min-height: 20px;">${change.originalEmpName || ''}</div>
            <div class="signature-line">FIRMA DE LA PERSONA RESPONSABLE</div>
          </div>
          <div class="signature-item">
            <div style="font-size: 0.85rem; min-height: 20px;">${change.replacementEmpName || ''}</div>
            <div class="signature-line">FIRMA DE LA PERSONA REEPLAZANTE</div>
          </div>
          <div class="signature-item">
            <div style="font-size: 0.85rem; min-height: 20px;">Vanessa Morales</div>
            <div class="signature-line">FIRMA DE JEFA DE SERVICIO</div>
          </div>
          <div class="signature-item">
            <div style="font-size: 0.85rem; min-height: 20px;">${change.authorizedBy ? `AUTORIZADO: ${change.authorizedBy}` : ''}</div>
            <div class="signature-line">AUTORIZACIÓN AD.</div>
          </div>
        </div>

        <div class="footer-note">
          IMPRIME: "Hospital Privado Multimédica" &bull; Correlativo ${change.voucherNumber || '000234'} &bull; Estado: ${change.status || 'Registrado'}
        </div>
      </div>

      <script>
        window.onload = function() {
          window.print();
        };
      </script>
    </body>
    </html>
  `);

  printWindow.document.close();
}

export function printOfficialRosterDocument(rosterObj, totalDays, yearNum, monthNum, monthNames, dayLetters, rosterStaff, state) {
  const printWindow = window.open('', '_blank', 'width=1200,height=800');
  if (!printWindow) {
    alert("Por favor habilite las ventanas emergentes para imprimir el rol oficial.");
    return;
  }

  const curMonthKey = `${yearNum}-${String(monthNum + 1).padStart(2, '0')}`;
  const monthTitle = `${monthNames[monthNum].toUpperCase()} DE ${yearNum}`;
  const clinic = (state && state.clinicInfo) || {};
  const headerLogoSrc = clinic.logoData || logoUrl;

  // Asegurar estrictamente que solo personal de Enfermería (sin Jefa) figure en el documento impreso
  const cleanStaff = (rosterStaff || []).filter(emp => isNursingDepartmentEmployee(emp) && !isEmployeeJefa(emp));

  // Precalcular cambios de turno del mes (autorizados y pendientes)
  const monthChangesAll = ((state && state.administracion_enfermeria_cambios) || []).filter(c => {
    if (!c) return false;
    const cMonth = c.month || (c.date ? c.date.substring(0, 7) : '');
    return cMonth === curMonthKey || (c.date && c.date.startsWith(curMonthKey));
  });
  const authorizedChanges = monthChangesAll.filter(c => c.status === 'Autorizado');
  const pendingChanges = monthChangesAll.filter(c => c.status === 'Pendiente');

  // Precalcular cobertura diaria (Mañana y Noche)
  const dailyCoverage = { M: {}, T: {}, N: {}, MX: {}, '8H': {}, '18H': {}, '24H': {}, 'M/T': {} };
  for (let d = 1; d <= totalDays; d++) {
    dailyCoverage.M[d] = 0;
    dailyCoverage.T[d] = 0;
    dailyCoverage.N[d] = 0;
    dailyCoverage.MX[d] = 0;
    dailyCoverage['8H'][d] = 0;
    dailyCoverage['18H'][d] = 0;
    dailyCoverage['24H'][d] = 0;
    dailyCoverage['M/T'][d] = 0;

    cleanStaff.forEach(emp => {
      const exitInfo = getEmployeeExitInfo(emp, curMonthKey, state);
      const isExitMonth = (exitInfo.exitMonth === curMonthKey && exitInfo.exitDay !== null);
      if (isExitMonth && d > exitInfo.exitDay) return;

      const shift = rosterObj.schedule?.[emp.name]?.[d] || 'L';
      if (shift === 'M') dailyCoverage.M[d]++;
      else if (shift === 'T') dailyCoverage.T[d]++;
      else if (shift === 'N') dailyCoverage.N[d]++;
      else if (shift === 'MX' || shift === 'M/T') {
        dailyCoverage.MX[d]++;
        dailyCoverage.M[d]++;
        dailyCoverage.T[d]++;
      }
      else if (shift === '8H' || shift === 'D') dailyCoverage['8H'][d]++;
      else if (shift === '18H') dailyCoverage['18H'][d]++;
      else if (shift === '24H') dailyCoverage['24H'][d]++;
    });
  }

  const printedDate = new Date().toLocaleDateString('es-GT', { day: '2-digit', month: '2-digit', year: 'numeric' });

  printWindow.document.write(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8">
      <title>Rol de Turnos de Enfermería - ${monthTitle}</title>
      <style>
        @page {
          size: letter landscape;
          margin: 6mm;
        }
        * {
          box-sizing: border-box;
          -webkit-print-color-adjust: exact !important;
          print-color-adjust: exact !important;
          color-adjust: exact !important;
        }
        ${WATERMARK_PRINT_STYLE}
        body {
          font-family: 'Segoe UI', Arial, Helvetica, sans-serif;
          margin: 0;
          padding: 8px 10px;
          color: #0f172a;
          background: #ffffff;
          font-size: 8.5px;
        }
        .no-print-bar {
          display: flex;
          justify-content: space-between;
          align-items: center;
          background: #eff6ff;
          border: 1px solid #93c5fd;
          border-radius: 6px;
          padding: 8px 14px;
          margin-bottom: 10px;
          font-size: 11px;
          color: #1e3a8a;
        }
        .btn-print-now {
          background: #2563eb;
          color: #ffffff;
          border: none;
          border-radius: 5px;
          padding: 6px 14px;
          font-weight: 700;
          font-size: 11px;
          cursor: pointer;
        }
        @media print {
          .no-print-bar { display: none !important; }
          body { padding: 0 !important; }
        }
        .header {
          display: flex;
          align-items: center;
          justify-content: space-between;
          border-bottom: 2.5px solid #1e3a8a;
          padding-bottom: 6px;
          margin-bottom: 6px;
          gap: 12px;
        }
        .header-left {
          display: flex;
          align-items: center;
          gap: 10px;
        }
        .header-logo {
          height: 46px;
          width: auto;
          object-fit: contain;
        }
        .header-title h1 {
          margin: 0;
          font-size: 14px;
          font-weight: 800;
          color: #1e3a8a;
          letter-spacing: 0.5px;
        }
        .header-title h2 {
          margin: 2px 0 0 0;
          font-size: 11px;
          font-weight: 700;
          color: #0284c7;
        }
        .header-meta {
          text-align: right;
          font-size: 8px;
          color: #475569;
          line-height: 1.4;
        }
        .legend-bar {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          justify-content: space-between;
          gap: 4px;
          background: #f8fafc;
          border: 1px solid #cbd5e1;
          border-radius: 5px;
          padding: 4px 8px;
          margin-bottom: 6px;
        }
        .legend-group {
          display: flex;
          flex-wrap: wrap;
          align-items: center;
          gap: 4px;
        }
        .legend-pill {
          display: inline-block;
          padding: 2px 5px;
          border-radius: 3px;
          font-weight: 800;
          font-size: 7.5px;
          color: #ffffff;
          line-height: 1.1;
        }
        .jefatura-banner {
          display: flex;
          justify-content: space-between;
          align-items: center;
          background: #eef2ff;
          border: 1px solid #a5b4fc;
          border-left: 3.5px solid #4f46e5;
          border-radius: 4px;
          padding: 4px 8px;
          margin-bottom: 6px;
          font-size: 8px;
          color: #312e81;
        }
        table.roster-print-table {
          width: 100%;
          border-collapse: collapse;
          text-align: center;
          font-family: 'Consolas', 'Courier New', monospace;
          font-size: 7.5px;
          table-layout: auto;
        }
        table.roster-print-table th,
        table.roster-print-table td {
          border: 1px solid #334155;
          padding: 2px 1px;
          vertical-align: middle;
        }
        .th-dark {
          background: #0f172a !important;
          color: #f8fafc !important;
          font-weight: 700;
        }
        .th-subdark {
          background: #1e293b !important;
          color: #e2e8f0 !important;
          font-weight: 700;
        }
        .th-weekend-num {
          background: #92400e !important;
          color: #fef08a !important;
          font-weight: 800;
        }
        .th-weekend-day {
          background: #b45309 !important;
          color: #fef9c3 !important;
          font-weight: 800;
        }
        .name-col {
          text-align: left !important;
          padding: 3px 5px !important;
          white-space: nowrap;
          font-family: 'Segoe UI', Arial, sans-serif;
          font-weight: 700;
          font-size: 7.8px;
          background: #0f172a !important;
          color: #f8fafc !important;
        }
        .cargo-col {
          text-align: left !important;
          padding: 3px 5px !important;
          white-space: nowrap;
          font-family: 'Segoe UI', Arial, sans-serif;
          font-size: 6.8px;
          background: #1e293b !important;
          color: #cbd5e1 !important;
        }
        .cell-weekend {
          background: #fef3c7 !important;
        }
        .cell-weekday {
          background: #ffffff !important;
        }
        .shift-pill {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          min-width: 17px;
          width: 100%;
          padding: 2px 1px;
          border-radius: 3px;
          font-weight: 800;
          font-size: 7.2px;
          line-height: 1.15;
          color: #ffffff;
          letter-spacing: -0.2px;
        }
        .cell-covering {
          box-shadow: inset 0 0 0 1.5px #0284c7 !important;
        }
        .cell-covered {
          box-shadow: inset 0 0 0 1.5px #9333ea !important;
        }
        .cell-pending {
          box-shadow: inset 0 0 0 1.5px #f59e0b !important;
        }
        .cell-fatigue {
          border: 1.5px solid #dc2626 !important;
        }
        .baja-cell {
          background: #fee2e2 !important;
          color: #dc2626 !important;
          font-weight: 800;
          font-size: 6.2px;
        }
        .tot-m { background: #0f172a !important; color: #38bdf8 !important; font-weight: 800; }
        .tot-t { background: #0f172a !important; color: #4ade80 !important; font-weight: 800; }
        .tot-n { background: #0f172a !important; color: #f87171 !important; font-weight: 800; }
        .tot-l { background: #0f172a !important; color: #cbd5e1 !important; font-weight: 800; }
        .tot-esp { background: #0f172a !important; color: #fbbf24 !important; font-weight: 800; }
        .tot-hrs { background: #0f172a !important; color: #c4b5fd !important; font-weight: 800; }
        .cov-m-label {
          text-align: left !important;
          padding: 4px 6px !important;
          background: #0f172a !important;
          color: #38bdf8 !important;
          font-family: 'Segoe UI', Arial, sans-serif;
          font-weight: 800;
          font-size: 7.8px;
        }
        .cov-m-cell {
          background: #e0f2fe !important;
          color: #0369a1 !important;
          font-weight: 800;
          font-size: 7.5px;
        }
        .cov-n-label {
          text-align: left !important;
          padding: 4px 6px !important;
          background: #0f172a !important;
          color: #f87171 !important;
          font-family: 'Segoe UI', Arial, sans-serif;
          font-weight: 800;
          font-size: 7.8px;
        }
        .cov-n-cell {
          background: #fee2e2 !important;
          color: #b91c1c !important;
          font-weight: 800;
          font-size: 7.5px;
        }
        .cov-low {
          color: #dc2626 !important;
          font-weight: 900 !important;
        }
        .cov-note {
          background: #0f172a !important;
          color: #cbd5e1 !important;
          font-family: 'Segoe UI', Arial, sans-serif;
          font-size: 7px;
          font-weight: 600;
        }
        .changes-annex {
          margin-top: 7px;
          padding: 5px 8px;
          background: #f0f9ff;
          border: 1px solid #7dd3fc;
          border-left: 3px solid #0284c7;
          border-radius: 4px;
          font-size: 7.5px;
          color: #0f172a;
        }
        .signatures {
          display: flex;
          justify-content: space-around;
          margin-top: 24px;
          page-break-inside: avoid;
        }
        .sign-box {
          text-align: center;
          width: 260px;
          border-top: 1.5px solid #0f172a;
          padding-top: 4px;
          font-size: 8.5px;
          font-weight: 700;
          color: #0f172a;
        }
      </style>
    </head>
    <body>
      <div class="no-print-bar">
        <div>
          <strong>🖨️ Vista Previa Oficial a Color</strong> &mdash; En el diálogo de impresión asegúrese de mantener activada la casilla <em>"Gráficos de fondo"</em> para conservar todos los colores de horarios y encabezados.
        </div>
        <button class="btn-print-now" onclick="window.print()">🖨️ Imprimir / Guardar PDF</button>
      </div>

      <div class="header">
        <div class="header-left">
          <img class="header-logo" src="${headerLogoSrc}" alt="Logo Hospital Multimédica">
          <div class="header-title">
            <h1>${(clinic.name || 'HOSPITAL MULTIMÉDICA SAYAXCHÉ, PETÉN').toUpperCase()}</h1>
            <h2>ROL OFICIAL DE TURNOS DE ENFERMERÍA &mdash; ${monthTitle}</h2>
          </div>
        </div>
        <div class="header-meta">
          <div><strong>Estado:</strong> <span style="color: #16a34a; font-weight: 800;">${rosterObj.status || 'Publicado'}</span></div>
          <div><strong>Personal Operativo:</strong> ${cleanStaff.length} Enfermeros/as</div>
          <div><strong>Fecha de Impresión:</strong> ${printedDate}</div>
        </div>
      </div>

      <div class="legend-bar">
        <div class="legend-group">
          <strong style="color: #334155; font-size: 7.5px; margin-right: 2px;">Códigos Oficiales:</strong>
          <span class="legend-pill" style="background: #0284c7;">M: 07-13h (6h)</span>
          <span class="legend-pill" style="background: #16a34a;">T: 13-19h (6h)</span>
          <span class="legend-pill" style="background: #dc2626;">N: 19-07h (12h)</span>
          <span class="legend-pill" style="background: #0891b2;">MX: 07-19h (12h)</span>
          <span class="legend-pill" style="background: #6366f1;">8H: 07-16h (8h)</span>
          <span class="legend-pill" style="background: #ca8a04;">18H: 19-13h (18h)</span>
          <span class="legend-pill" style="background: #ea580c;">24H: 07-07h (24h)</span>
          <span class="legend-pill" style="background: #64748b;">L: Libre</span>
          <span class="legend-pill" style="background: #db2777;">P: Permiso</span>
        </div>
        <div class="legend-group" style="font-size: 7.2px; color: #334155;">
          <span style="background: #fef3c7; border: 1px solid #d97706; padding: 1px 4px; border-radius: 3px; font-weight: 700; color: #92400e;">S/D Fin de Semana</span>
          <span style="border: 1.5px solid #0284c7; padding: 1px 4px; border-radius: 3px; font-weight: 700; color: #0369a1;">🔄 Cambio Autorizado</span>
          <span style="border: 1.5px solid #f59e0b; padding: 1px 4px; border-radius: 3px; font-weight: 700; color: #b45309;">⏳ Pendiente</span>
        </div>
      </div>

      <div class="jefatura-banner">
        <div>👑 <strong>Jefatura del Departamento:</strong> Vanessa Morales (Horario Administrativo Diurno 8h / Supervisión General &mdash; Fuera del Rol Asistencial).</div>
        <div style="font-weight: 700; color: #4338ca;">Rol Rotativo: ${cleanStaff.length} Colaboradores de Enfermería</div>
      </div>

      <table class="roster-print-table">
        <thead>
          <tr>
            <th class="th-dark" style="text-align: left; padding-left: 5px; min-width: 135px;">NOMBRES</th>
            <th class="th-dark" style="text-align: left; padding-left: 5px; min-width: 95px;">CARGO</th>
            ${Array.from({ length: totalDays }, (_, i) => {
              const d = i + 1;
              const isWeekend = ([0, 6].includes(new Date(yearNum, monthNum, d).getDay()));
              return `<th class="${isWeekend ? 'th-weekend-num' : 'th-dark'}">${d}</th>`;
            }).join('')}
            <th class="th-subdark" style="color: #38bdf8 !important; border-left: 2px solid #475569;">M</th>
            <th class="th-subdark" style="color: #4ade80 !important;">T</th>
            <th class="th-subdark" style="color: #f87171 !important;">N</th>
            <th class="th-subdark" style="color: #cbd5e1 !important;">L</th>
            <th class="th-subdark" style="color: #fbbf24 !important;">ESP</th>
            <th class="th-subdark" style="color: #c4b5fd !important;">HRS</th>
          </tr>
          <tr>
            <th class="th-subdark" style="text-align: left; padding-left: 5px; color: #38bdf8 !important; font-size: 7px;">ROL MENSUAL</th>
            <th class="th-subdark" style="text-align: left; padding-left: 5px; color: #cbd5e1 !important; font-size: 7px;">JORNADA</th>
            ${Array.from({ length: totalDays }, (_, i) => {
              const d = i + 1;
              const dayOfWeek = new Date(yearNum, monthNum, d).getDay();
              const isWeekend = ([0, 6].includes(dayOfWeek));
              return `<th class="${isWeekend ? 'th-weekend-day' : 'th-subdark'}">${dayLetters[dayOfWeek]}</th>`;
            }).join('')}
            <th colspan="6" class="th-dark" style="font-size: 6.8px; color: #cbd5e1 !important; border-left: 2px solid #475569;">TOTALES Y EQUIDAD</th>
          </tr>
        </thead>
        <tbody>
          ${cleanStaff.map(emp => {
            const sched = rosterObj.schedule?.[emp.name] || {};
            const exitInfo = getEmployeeExitInfo(emp, curMonthKey, state);
            const isExitMonth = (exitInfo.exitMonth === curMonthKey && exitInfo.exitDay !== null);
            const exitDay = isExitMonth ? exitInfo.exitDay : null;

            let cM = 0, cT = 0, cN = 0, cL = 0, cEsp = 0, h = 0;
            for (let d = 1; d <= totalDays; d++) {
              if (exitDay !== null && d > exitDay) continue;
              const s = sched[d] || 'L';
              if (s === 'M') { cM++; h += 6; }
              else if (s === 'T') { cT++; h += 6; }
              else if (s === 'N') { cN++; h += 12; }
              else if (s === 'L') { cL++; }
              else if (s === 'MX' || s === 'M/T') { cM++; cT++; h += 12; }
              else if (s === '8H' || s === 'D') { h += 8; }
              else if (s === '18H') { cEsp++; h += 18; }
              else if (s === '24H') { cEsp++; h += 24; }
            }

            return `
              <tr>
                <td class="name-col">
                  ${emp.name}
                  ${exitDay !== null ? `<span style="background: #991b1b; color: #fecaca; padding: 1px 3px; border-radius: 3px; font-size: 6.2px; margin-left: 3px;">BAJA ${exitInfo.exitDate.substring(5)}</span>` : ''}
                </td>
                <td class="cargo-col">${emp.position || emp.role || 'ENFERMERO/A'}</td>
                ${Array.from({ length: totalDays }, (_, i) => {
                  const d = i + 1;
                  const isWeekend = ([0, 6].includes(new Date(yearNum, monthNum, d).getDay()));
                  if (exitDay !== null && d > exitDay) {
                    return `<td class="baja-cell">BAJA</td>`;
                  }
                  const s = sched[d] || 'L';
                  const shiftDef = SHIFT_TYPES[s] || SHIFT_TYPES['L'];
                  const prevShift = sched[d - 1];
                  const hasFatigueAlert = (prevShift === 'N' && (s === 'M' || s === '18H' || s === '24H'));

                  const coveringChange = authorizedChanges.find(c => {
                    const cDay = parseInt((c.date || '').split('-')[2], 10);
                    return cDay === d && isSameNursingPerson(c.replacementEmpName, emp.name);
                  });
                  const coveredChange = authorizedChanges.find(c => {
                    const cDay = parseInt((c.date || '').split('-')[2], 10);
                    return cDay === d && isSameNursingPerson(c.originalEmpName, emp.name);
                  });
                  const pendingChange = pendingChanges.find(c => {
                    const cDay = parseInt((c.date || '').split('-')[2], 10);
                    return cDay === d && (isSameNursingPerson(c.replacementEmpName, emp.name) || isSameNursingPerson(c.originalEmpName, emp.name));
                  });

                  const cellClasses = [isWeekend ? 'cell-weekend' : 'cell-weekday'];
                  let markIcon = '';
                  if (coveringChange) {
                    cellClasses.push('cell-covering');
                    markIcon = '<span style="font-size: 6px; margin-left: 1px;">🔄</span>';
                  } else if (coveredChange) {
                    cellClasses.push('cell-covered');
                    markIcon = '<span style="font-size: 6px; margin-left: 1px;">🔄</span>';
                  } else if (pendingChange) {
                    cellClasses.push('cell-pending');
                    markIcon = '<span style="font-size: 6px; margin-left: 1px;">⏳</span>';
                  }
                  if (hasFatigueAlert) cellClasses.push('cell-fatigue');

                  return `
                    <td class="${cellClasses.join(' ')}">
                      <span class="shift-pill" style="background: ${shiftDef.bg} !important; color: ${shiftDef.color} !important;">
                        ${s}${markIcon}
                      </span>
                    </td>
                  `;
                }).join('')}
                <td class="tot-m" style="border-left: 2px solid #475569;">${cM}</td>
                <td class="tot-t">${cT}</td>
                <td class="tot-n">${cN}</td>
                <td class="tot-l">${cL}</td>
                <td class="tot-esp">${cEsp}</td>
                <td class="tot-hrs">${h}h</td>
              </tr>
            `;
          }).join('')}

          <tr>
            <td colspan="2" class="cov-m-label" style="border-top: 2px solid #0284c7;">🔵 Cobertura Mañana (M)</td>
            ${Array.from({ length: totalDays }, (_, i) => {
              const d = i + 1;
              const count = (dailyCoverage.M[d] || 0) + (dailyCoverage['M/T'][d] || 0);
              return `<td class="cov-m-cell ${count < 2 ? 'cov-low' : ''}" style="border-top: 2px solid #0284c7;">${count}</td>`;
            }).join('')}
            <td colspan="6" class="cov-note" style="border-top: 2px solid #0284c7; border-left: 2px solid #475569;">Personal Diurno</td>
          </tr>

          <tr>
            <td colspan="2" class="cov-n-label" style="border-top: 1.5px solid #dc2626;">🔴 Cobertura Noche (N)</td>
            ${Array.from({ length: totalDays }, (_, i) => {
              const d = i + 1;
              const count = (dailyCoverage.N[d] || 0) + (dailyCoverage['18H'][d] || 0) + (dailyCoverage['24H'][d] || 0);
              return `<td class="cov-n-cell ${count < 2 ? 'cov-low' : ''}" style="border-top: 1.5px solid #dc2626;">${count}</td>`;
            }).join('')}
            <td colspan="6" class="cov-note" style="border-top: 1.5px solid #dc2626; border-left: 2px solid #475569;">Guardia Nocturna</td>
          </tr>
        </tbody>
      </table>

      ${authorizedChanges.length > 0 ? `
        <div class="changes-annex">
          <strong style="color: #0369a1;">🔄 Anexo de Cambios de Turno Autorizados (${curMonthKey}):</strong>
          <div style="display: flex; flex-wrap: wrap; gap: 6px; margin-top: 3px;">
            ${authorizedChanges.map(c => {
              const sDef = SHIFT_TYPES[c.shift] || SHIFT_TYPES['M'];
              return `
                <span style="background: #ffffff; border: 1px solid #bae6fd; padding: 1px 5px; border-radius: 3px;">
                  <strong style="color: #dc2626;">#${c.voucherNumber}</strong> Día ${parseInt((c.date || '').split('-')[2], 10)}:
                  <strong style="color: #15803d;">${c.replacementEmpName}</strong> cubre a
                  <strong style="color: #b91c1c;">${c.originalEmpName}</strong>
                  <span style="background: ${sDef.bg}; color: ${sDef.color}; padding: 0px 4px; border-radius: 2px; font-weight: 800; font-size: 6.8px;">${c.shift}</span>
                </span>
              `;
            }).join('')}
          </div>
        </div>
      ` : ''}

      <div class="signatures">
        <div class="sign-box">
          VANESSA MORALES<br>
          JEFA DEL DEPARTAMENTO DE ENFERMERÍA
        </div>
        <div class="sign-box">
          DIRECCIÓN MÉDICA / ADMINISTRACIÓN<br>
          ${(clinic.name || 'HOSPITAL MULTIMÉDICA SAYAXCHÉ, PETÉN').toUpperCase()}
        </div>
      </div>

      <script>
        window.onload = function() {
          setTimeout(function() { window.print(); }, 250);
        };
      </script>
    </body>
    </html>
  `);

  printWindow.document.close();
}

export function printPermitDocument(permit, state) {
  const printWindow = window.open('', '_blank', 'width=800,height=550');
  if (!printWindow) return;

  printWindow.document.write(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8">
      <title>Constancia de Permiso - ${permit.empName}</title>
      <style>
        body { font-family: Arial, sans-serif; padding: 25px; color: #000; }
        .box { border: 2px solid #000; border-radius: 8px; padding: 25px; max-width: 650px; margin: 0 auto; }
        h2 { text-align: center; margin: 0 0 4px 0; }
        h3 { text-align: center; margin: 0 0 20px 0; color: #444; font-size: 1rem; }
        .item { margin-bottom: 12px; font-size: 0.95rem; }
        .signs { display: flex; justify-content: space-around; margin-top: 50px; }
        .sign { border-top: 1px solid #000; width: 220px; text-align: center; padding-top: 4px; font-size: 0.8rem; font-weight: bold; }
      </style>
    </head>
    <body>
      <div class="box">
        <h2>HOSPITAL PRIVADO MULTIMEDICA</h2>
        <h3>BOLETA DE AUTORIZACIÓN DE PERMISO / LICENCIA</h3>
        <div class="item"><strong>Colaborador:</strong> ${permit.empName}</div>
        <div class="item"><strong>Tipo de Permiso:</strong> ${permit.type} (${permit.withPay})</div>
        <div class="item"><strong>Periodo de Ausencia:</strong> Del ${permit.dateStart} al ${permit.dateEnd} (${permit.hours})</div>
        <div class="item"><strong>Motivo / Justificación:</strong> ${permit.notes || 'Permiso reglamentario'}</div>
        <div class="item"><strong>Estado:</strong> ${permit.status} ${permit.approvedBy ? `&bull; Autorizado por: ${permit.approvedBy}` : ''}</div>
        
        <div class="signs">
          <div class="sign">FIRMA DEL COLABORADOR</div>
          <div class="sign">FIRMA JEFA DE ENFERMERÍA</div>
          <div class="sign">AUTORIZACIÓN DIRECCIÓN</div>
        </div>
      </div>
      <script>window.onload = function() { window.print(); };</script>
    </body>
    </html>
  `);
  printWindow.document.close();
}

function evaluateRosterFitness(schedule, totalDays, staff) {
  const issues = [];

  staff.forEach(emp => {
    const empSched = schedule[emp.name] || {};
    let consecutiveWorkDays = 0;

    for (let d = 1; d <= totalDays; d++) {
      const shift = empSched[d] || 'L';
      if (shift === 'BAJA' || shift === '-') {
        consecutiveWorkDays = 0;
        continue;
      }
      const prevShift = empSched[d - 1];

      if (prevShift === 'N' && (shift === 'M' || shift === '18H' || shift === '24H')) {
        issues.push({
          emp: emp.name,
          day: d,
          message: `${emp.name}: Turno Noche el día ${d-1} seguido inmediatamente de ${shift} el día ${d} (Sin descanso reglamentario de 24h).`
        });
      }

      if (shift !== 'L' && shift !== 'P') {
        consecutiveWorkDays++;
        if (consecutiveWorkDays > 6) {
          issues.push({
            emp: emp.name,
            day: d,
            message: `${emp.name}: Acumula ${consecutiveWorkDays} días consecutivos de trabajo en el día ${d} sin descanso reglamentario.`
          });
        }
      } else {
        consecutiveWorkDays = 0;
      }
    }
  });

  return issues;
}

function autogenerateEquitableRoster(rosterObj, totalDays, staff, state, currentRosterMonth) {
  const rotationCycle = ['M', 'T', 'N', 'L', 'M', 'T', 'L'];

  staff.forEach((emp, empIdx) => {
    const exitInfo = getEmployeeExitInfo(emp, currentRosterMonth, state);
    const isExitMonth = (exitInfo.exitMonth === currentRosterMonth && exitInfo.exitDay !== null);
    const maxDay = isExitMonth ? exitInfo.exitDay : totalDays;

    rosterObj.schedule[emp.name] = rosterObj.schedule[emp.name] || {};
    for (let d = 1; d <= totalDays; d++) {
      if (d > maxDay) {
        rosterObj.schedule[emp.name][d] = 'BAJA';
      } else {
        const cycleIdx = (d + empIdx * 2) % rotationCycle.length;
        rosterObj.schedule[emp.name][d] = rotationCycle[cycleIdx];
      }
    }
  });
}

export function applyShiftChangeToRoster(change, state, targetRoster = null) {
  if (!change || !change.date) return;
  const [y, m, dStr] = (change.date || '').split('-');
  const monthKey = change.month || `${y}-${m}`;
  const dayNum = parseInt(dStr, 10);
  if (isNaN(dayNum) || dayNum < 1 || dayNum > 31) return;

  state.administracion_enfermeria_roles = Array.isArray(state.administracion_enfermeria_roles) ? state.administracion_enfermeria_roles : [];
  let roster = targetRoster || state.administracion_enfermeria_roles.find(r => r.month === monthKey);
  if (!roster) {
    const totalDays = new Date(parseInt(y, 10), parseInt(m, 10), 0).getDate();
    roster = {
      id: `ROSTER-${monthKey}`,
      month: monthKey,
      status: 'Publicado',
      createdAt: new Date().toISOString(),
      updatedAt: new Date().toISOString(),
      createdBy: 'Sistema (Cambio de Turno)',
      schedule: {}
    };
    state.administracion_enfermeria_roles.push(roster);
  }

  roster.schedule = roster.schedule || {};

  // Resolver las claves exactas en roster.schedule usando isSameNursingPerson
  const scheduleKeys = Object.keys(roster.schedule);
  const origKey = scheduleKeys.find(k => isSameNursingPerson(k, change.originalEmpName)) || change.originalEmpName;
  const replKey = scheduleKeys.find(k => isSameNursingPerson(k, change.replacementEmpName)) || change.replacementEmpName;

  roster.schedule[origKey] = roster.schedule[origKey] || {};
  roster.schedule[replKey] = roster.schedule[replKey] || {};

  const targetShift = change.shift || 'M';
  const currentReplShift = roster.schedule[replKey][dayNum];
  const prevReplShift = (currentReplShift && currentReplShift !== targetShift) ? currentReplShift : 'L';

  // Guardar turnos previos para permitir reversión limpia si se modifica o elimina
  if (change.previousOrigShift === undefined) {
    change.previousOrigShift = roster.schedule[origKey][dayNum] || targetShift;
  }
  if (change.previousReplShift === undefined) {
    change.previousReplShift = roster.schedule[replKey][dayNum] || 'L';
  }

  // 1. Quien cubre (reemplazante) asume el turno asignado
  roster.schedule[replKey][dayNum] = targetShift;

  // 2. Quien es cubierto (responsable original) queda relevado
  // Si tenía asignado el turno a cambiar o aún no tenía turno, pasa a 'L' (o al turno permutado)
  if (!roster.schedule[origKey][dayNum] || roster.schedule[origKey][dayNum] === targetShift) {
    roster.schedule[origKey][dayNum] = (prevReplShift !== targetShift) ? prevReplShift : 'L';
  }

  roster.updatedAt = new Date().toISOString();
  change.appliedToRoster = true;
  change.appliedAt = new Date().toISOString();
}

export function revertShiftChangeFromRoster(change, state, targetRoster = null) {
  if (!change || !change.date) return;
  const [y, m, dStr] = (change.date || '').split('-');
  const monthKey = change.month || `${y}-${m}`;
  const dayNum = parseInt(dStr, 10);
  if (isNaN(dayNum) || dayNum < 1 || dayNum > 31) return;

  state.administracion_enfermeria_roles = Array.isArray(state.administracion_enfermeria_roles) ? state.administracion_enfermeria_roles : [];
  let roster = targetRoster || state.administracion_enfermeria_roles.find(r => r.month === monthKey);
  if (!roster || !roster.schedule) return;

  const scheduleKeys = Object.keys(roster.schedule);
  const origKey = scheduleKeys.find(k => isSameNursingPerson(k, change.originalEmpName)) || change.originalEmpName;
  const replKey = scheduleKeys.find(k => isSameNursingPerson(k, change.replacementEmpName)) || change.replacementEmpName;

  if (roster.schedule[origKey]) {
    roster.schedule[origKey][dayNum] = change.previousOrigShift || change.shift || 'M';
  }
  if (roster.schedule[replKey]) {
    roster.schedule[replKey][dayNum] = change.previousReplShift || 'L';
  }

  roster.updatedAt = new Date().toISOString();
  change.appliedToRoster = false;
}

export function applyPermitToRoster(permit, state, targetRoster = null) {
  if (!permit || !permit.dateStart) return;
  const [y, m, dStr] = (permit.dateStart || '').split('-');
  const monthKey = `${y}-${m}`;
  const startDay = parseInt(dStr, 10);
  const endDay = parseInt((permit.dateEnd || '').split('-')[2] || dStr, 10);
  if (isNaN(startDay)) return;

  state.administracion_enfermeria_roles = Array.isArray(state.administracion_enfermeria_roles) ? state.administracion_enfermeria_roles : [];
  let roster = targetRoster || state.administracion_enfermeria_roles.find(r => r.month === monthKey);
  if (!roster) return;

  roster.schedule = roster.schedule || {};
  const scheduleKeys = Object.keys(roster.schedule);
  const empKey = scheduleKeys.find(k => isSameNursingPerson(k, permit.empName)) || permit.empName;

  if (roster.schedule[empKey]) {
    const maxEnd = isNaN(endDay) ? startDay : endDay;
    for (let d = startDay; d <= maxEnd; d++) {
      if (d >= 1 && d <= 31) {
        roster.schedule[empKey][d] = 'P';
      }
    }
    roster.updatedAt = new Date().toISOString();
  }
}


function getDaysInMonthStr(monthStr) {
  if (!monthStr || !/^\d{4}-\d{2}$/.test(monthStr)) return 31;
  const [y, m] = monthStr.split('-').map(n => parseInt(n, 10));
  return new Date(y, m, 0).getDate();
}

function hasWorkedShiftsInRange(empSchedule, startDay, endDay) {
  if (!empSchedule || typeof empSchedule !== 'object') return false;
  for (let d = startDay; d <= endDay; d++) {
    const val = empSchedule[d] || empSchedule[String(d)];
    if (val && val !== 'L' && val !== 'BAJA' && val !== '-') {
      return true;
    }
  }
  return false;
}

function findScheduleKeyForEmployee(schedule, empName) {
  if (!schedule || !empName) return null;
  if (Object.prototype.hasOwnProperty.call(schedule, empName)) return empName;
  return Object.keys(schedule).find(k => isSameNursingPerson(k, empName)) || null;
}

export function isActiveRosterNurse(emp) {
  if (!emp) return false;
  if (emp.status === 'Inactivo') return false;
  return isNursingDepartmentEmployee(emp) && !isEmployeeJefa(emp);
}

/**
 * Sincroniza automáticamente los roles de turnos (administracion_enfermeria_roles)
 * cuando se crea, edita, cambia de cargo/área, inactiva o elimina un empleado.
 *
 * Reglas de negocio:
 * - CREATE o UPDATE hacia Enfermería activa: agrega automáticamente al empleado en el rol
 *   del periodo vigente y todos los periodos futuros registrados.
 * - UPDATE de nombre dentro de Enfermería: renombra su clave preservando todos sus turnos.
 * - DELETE / baja o cambio de cargo fuera de Enfermería: remueve al colaborador de todos los
 *   meses futuros y de los días futuros del mes vigente, preservando intactos todos los turnos
 *   pasados ya cumplidos (guardando metadatos históricos en archivedStaffMeta para reportes).
 */
export function syncEmployeeWithNursingRosters(employeesList, rolesList, changeEvent = {}) {
  const safeEmployees = Array.isArray(employeesList) ? employeesList : [];
  const safeRoles = Array.isArray(rolesList) ? rolesList : [];

  const action = String(changeEvent.action || 'UPDATE').toUpperCase();
  const prevEmp = changeEvent.prevEmployee || null;
  const nextEmp = changeEvent.nextEmployee || null;

  const now = new Date();
  const currentMonth = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  const todayDay = now.getDate();
  const todayYMD = `${currentMonth}-${String(todayDay).padStart(2, '0')}`;

  const effectiveYMD = (changeEvent.effectiveDate && /^\d{4}-\d{2}-\d{2}$/.test(changeEvent.effectiveDate))
    ? changeEvent.effectiveDate
    : ((nextEmp && nextEmp.exitDate && /^\d{4}-\d{2}-\d{2}$/.test(nextEmp.exitDate)) ? nextEmp.exitDate : todayYMD);
  const cutoffMonth = effectiveYMD.substring(0, 7);
  const cutoffDay = parseInt(effectiveYMD.substring(8, 10), 10) || todayDay;

  const wasNurse = isActiveRosterNurse(prevEmp);
  const isNowNurse = action === 'DELETE' ? false : isActiveRosterNurse(nextEmp);

  let changed = false;
  let rolesTouched = 0;
  let summary = '';

  const ensureCurrentMonthRoster = () => {
    let curRoster = safeRoles.find(r => r && r.month === currentMonth);
    if (!curRoster) {
      const totalDays = getDaysInMonthStr(currentMonth);
      curRoster = {
        id: `ROSTER-${currentMonth}`,
        month: currentMonth,
        status: 'Publicado',
        createdAt: now.toISOString(),
        updatedAt: now.toISOString(),
        createdBy: 'Sincronización Automática RRHH',
        schedule: {}
      };
      safeEmployees.filter(isActiveRosterNurse).forEach(emp => {
        curRoster.schedule[emp.name] = {};
        for (let d = 1; d <= totalDays; d++) {
          curRoster.schedule[emp.name][d] = 'L';
        }
      });
      safeRoles.push(curRoster);
      changed = true;
    }
    return curRoster;
  };

  // CASO 1: Alta en Enfermería (nuevo empleado de enfermería o cambio de cargo/reactivación hacia Enfermería)
  if ((action === 'CREATE' && isNowNurse) || (action === 'UPDATE' && !wasNurse && isNowNurse)) {
    ensureCurrentMonthRoster();
    const targetName = nextEmp.name;

    safeRoles.forEach(roster => {
      if (!roster || !roster.month || roster.month < currentMonth) return;
      roster.schedule = roster.schedule || {};
      const totalDays = getDaysInMonthStr(roster.month);
      const existingKey = findScheduleKeyForEmployee(roster.schedule, targetName) ||
        (prevEmp ? findScheduleKeyForEmployee(roster.schedule, prevEmp.name) : null);

      if (existingKey) {
        const existingSched = roster.schedule[existingKey] || {};
        if (existingKey !== targetName) {
          roster.schedule[targetName] = existingSched;
          delete roster.schedule[existingKey];
        }
        // Si fue reactivado/reincorporado en el mes vigente o futuro, restaurar días futuros marcados como BAJA a 'L'
        const startDay = roster.month === currentMonth ? todayDay : 1;
        for (let d = startDay; d <= totalDays; d++) {
          if (!roster.schedule[targetName][d] || roster.schedule[targetName][d] === 'BAJA') {
            roster.schedule[targetName][d] = 'L';
          }
        }
      } else {
        roster.schedule[targetName] = {};
        for (let d = 1; d <= totalDays; d++) {
          roster.schedule[targetName][d] = 'L';
        }
      }

      // Retirar marca de archivo histórico en periodos vigentes/futuros
      if (roster.archivedStaffMeta) {
        Object.keys(roster.archivedStaffMeta).forEach(archKey => {
          if (isSameNursingPerson(archKey, targetName) || (prevEmp && isSameNursingPerson(archKey, prevEmp.name))) {
            delete roster.archivedStaffMeta[archKey];
          }
        });
      }

      roster.updatedAt = now.toISOString();
      changed = true;
      rolesTouched++;
    });

    summary = `Agregado automáticamente al Rol de Turnos de Enfermería (${rolesTouched} periodo(s) vigente/futuro(s)).`;
  }
  // CASO 2: Sigue siendo personal activo de Enfermería (sincronizar cambio de nombre y garantizar presencia en roles vigentes/futuros)
  else if (action === 'UPDATE' && wasNurse && isNowNurse) {
    ensureCurrentMonthRoster();
    const oldName = prevEmp.name;
    const newName = nextEmp.name;

    safeRoles.forEach(roster => {
      if (!roster || !roster.month || roster.month < currentMonth) return;
      roster.schedule = roster.schedule || {};
      const totalDays = getDaysInMonthStr(roster.month);
      const existingKey = findScheduleKeyForEmployee(roster.schedule, oldName) ||
        findScheduleKeyForEmployee(roster.schedule, newName);

      if (existingKey && existingKey !== newName) {
        roster.schedule[newName] = roster.schedule[existingKey];
        delete roster.schedule[existingKey];
        roster.updatedAt = now.toISOString();
        changed = true;
        rolesTouched++;
      } else if (!existingKey) {
        roster.schedule[newName] = {};
        for (let d = 1; d <= totalDays; d++) {
          roster.schedule[newName][d] = 'L';
        }
        roster.updatedAt = now.toISOString();
        changed = true;
        rolesTouched++;
      }
    });

    if (changed) {
      summary = `Datos actualizados en el Rol de Turnos de Enfermería (${rolesTouched} periodo(s)).`;
    }
  }
  // CASO 3: Baja / Eliminación o Cambio de cargo fuera de Enfermería (limpiar asignaciones futuras preservando historial pasado)
  else if ((action === 'DELETE' && wasNurse) || (action === 'UPDATE' && wasNurse && !isNowNurse)) {
    const targetName = (prevEmp && prevEmp.name) || (nextEmp && nextEmp.name);
    const prevPosition = (prevEmp && (prevEmp.position || prevEmp.role)) || 'Enfermería';
    const archiveReason = action === 'DELETE'
      ? 'Baja de personal'
      : (nextEmp && nextEmp.status === 'Inactivo' ? (nextEmp.exitReason || 'Inactivado') : `Traslado a ${(nextEmp && nextEmp.department) || 'otra área'}`);

    let futureRemoved = 0;
    let historicalPreserved = 0;

    safeRoles.forEach(roster => {
      if (!roster || !roster.month || !roster.schedule) return;
      const key = findScheduleKeyForEmployee(roster.schedule, targetName);
      if (!key) return;

      const totalDays = getDaysInMonthStr(roster.month);

      if (roster.month < cutoffMonth) {
        // Mes pasado: preservar 100% intacto y registrar metadatos históricos para reportes
        if (hasWorkedShiftsInRange(roster.schedule[key], 1, totalDays)) {
          roster.archivedStaffMeta = roster.archivedStaffMeta || {};
          roster.archivedStaffMeta[key] = {
            name: key,
            position: prevPosition,
            exitDate: effectiveYMD,
            reason: archiveReason,
            archivedAt: now.toISOString()
          };
          roster.updatedAt = now.toISOString();
          changed = true;
          historicalPreserved++;
        }
      } else if (roster.month === cutoffMonth) {
        // Mes vigente: conservar intactos días 1..cutoffDay y remover asignaciones futuras (cutoffDay+1..totalDays)
        const hadPastShifts = hasWorkedShiftsInRange(roster.schedule[key], 1, cutoffDay);
        if (hadPastShifts) {
          for (let d = cutoffDay + 1; d <= totalDays; d++) {
            roster.schedule[key][d] = 'BAJA';
          }
          roster.archivedStaffMeta = roster.archivedStaffMeta || {};
          roster.archivedStaffMeta[key] = {
            name: key,
            position: prevPosition,
            exitDate: effectiveYMD,
            reason: archiveReason,
            archivedAt: now.toISOString()
          };
          roster.updatedAt = now.toISOString();
          changed = true;
          rolesTouched++;
          futureRemoved++;
          historicalPreserved++;
        } else {
          delete roster.schedule[key];
          if (roster.archivedStaffMeta && roster.archivedStaffMeta[key]) {
            delete roster.archivedStaffMeta[key];
          }
          roster.updatedAt = now.toISOString();
          changed = true;
          rolesTouched++;
          futureRemoved++;
        }
      } else {
        // Meses futuros (> cutoffMonth): remover completamente del rol de turnos
        delete roster.schedule[key];
        if (roster.archivedStaffMeta && roster.archivedStaffMeta[key]) {
          delete roster.archivedStaffMeta[key];
        }
        roster.updatedAt = now.toISOString();
        changed = true;
        rolesTouched++;
        futureRemoved++;
      }
    });

    if (changed) {
      summary = historicalPreserved > 0
        ? `Removido de asignaciones futuras en el Rol de Turnos (historial de ${historicalPreserved} periodo(s) pasado(s) preservado intacto).`
        : `Removido automáticamente del Rol de Turnos de Enfermería (${futureRemoved} periodo(s) actualizado(s)).`;
    }
  }

  return { changed, rolesTouched, summary, roles: safeRoles };
}

export function getNursingEmployeesList(state) {
  const emps = state.administracion_employees || [];
  const nursing = emps.filter(e => isNursingDepartmentEmployee(e));

  // Deduplicar lista asegurando un único registro por colaborador
  const deduplicated = [];
  nursing.forEach(e => {
    if (!e) return;
    const exists = deduplicated.some(d => isSameNursingPerson(d.name, e.name));
    if (!exists) {
      deduplicated.push(e);
    }
  });

  return deduplicated;
}

export function getNursingRosterStaff(state, targetMonth) {
  // Personal asistencial rotativo que integra el Rol de Turnos (Excluye expresamente a la Jefa del Departamento)
  const staff = getNursingEmployeesList(state).filter(emp => !isEmployeeJefa(emp));

  if (!targetMonth) {
    return staff.filter(emp => {
      const exitInfo = getEmployeeExitInfo(emp, null, state);
      return !exitInfo.isInactive;
    });
  }

  // Ocultar a partir del mes siguiente de su salida a colaboradores dados de baja o que hayan renunciado
  const monthStart = `${targetMonth}-01`;
  const activeForMonth = staff.filter(emp => {
    const exitInfo = getEmployeeExitInfo(emp, targetMonth, state);
    if (exitInfo.exitDate && exitInfo.exitDate < monthStart) {
      return false; // La persona ya causó baja antes de este mes, no debe aparecer en el rol
    }
    if (exitInfo.isInactive && !exitInfo.exitDate) {
      return false; // Colaborador inactivo sin fecha de baja no debe figurar en el rol
    }
    return true;
  });

  // Preservar en reportes históricos a personal que ya cumplió turnos en este mes (aunque haya sido dado de baja o cambiado de área)
  const rosterObj = (state.administracion_enfermeria_roles || []).find(r => r && r.month === targetMonth);
  if (rosterObj && rosterObj.archivedStaffMeta && rosterObj.schedule) {
    const totalDays = getDaysInMonthStr(targetMonth);
    Object.entries(rosterObj.archivedStaffMeta).forEach(([archName, meta]) => {
      if (!archName || !rosterObj.schedule[archName]) return;
      if (meta && meta.exitDate && meta.exitDate < monthStart) return;
      if (!hasWorkedShiftsInRange(rosterObj.schedule[archName], 1, totalDays)) return;
      const alreadyInList = activeForMonth.some(e => isSameNursingPerson(e.name, archName));
      if (!alreadyInList) {
        activeForMonth.push({
          id: `archived-${normalizeNursingPersonName(archName).replace(/\s+/g, '-')}`,
          name: archName,
          position: (meta && meta.position) || 'Enfermería (Histórico)',
          department: 'Enfermería',
          status: 'Inactivo',
          exitDate: (meta && meta.exitDate) || null,
          exitReason: (meta && meta.reason) || 'Baja / Cambio de área',
          isArchivedHistorical: true
        });
      }
    });
  }

  return activeForMonth;
}

export function ensureNursingEmployeesSeeded(state) {
  state.administracion_employees = Array.isArray(state.administracion_employees) ? state.administracion_employees : [];

  // Solo inicializar la plantilla base si la tabla de empleados está completamente vacía (arranque inicial).
  // NUNCA re-insertar colaboradores que el administrador eliminó o dio de baja, ni sobrescribir nombres editados.
  if (state.administracion_employees.length > 0) {
    return;
  }

  state.administracion_employees.unshift({
    id: 'emp-enf-jefa-1',
    employee_code: 'EMP-010',
    name: 'VANESSA MORALES',
    position: 'JEFA DE DEPARTAMENTO DE ENFERMERIA',
    department: 'Enfermería',
    shift: 'Administrativo / Diurno (8 Horas)',
    salary: 6500.00,
    phone: '+502 5555-0100',
    whatsapp_number: '+502 5555-0100',
    status: 'Activo',
    isJefa: true,
    isFixed8h: true,
    hireDate: '2023-01-15'
  });

  DEFAULT_NURSING_ROSTER_SAMPLE.forEach((sample, idx) => {
    state.administracion_employees.push({
      id: `emp-enf-${idx + 1}`,
      employee_code: `EMP-0${String(11 + idx)}`,
      name: sample.name,
      position: sample.role,
      department: 'Enfermería',
      shift: 'Rotativo Asistencial',
      salary: 4200.00,
      phone: '+502 5555-010' + (idx + 1),
      whatsapp_number: '+502 5555-010' + (idx + 1),
      status: 'Activo',
      isJefa: false,
      isFixed8h: false,
      hireDate: '2024-01-15'
    });
  });
}

async function openNursingWhatsAppAuditModal(monthKey, rosterObj, rosterStaff, state, onUpdated) {
  const existing = document.getElementById('nursing-wa-audit-modal');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'nursing-wa-audit-modal';
  overlay.style.cssText = 'position: fixed; inset: 0; z-index: 99999; background: rgba(0, 0, 0, 0.78); backdrop-filter: blur(5px); display: flex; align-items: center; justify-content: center; padding: 16px;';

  const renderModal = async () => {
    const [bridgeInfo, queueData] = await Promise.all([
      findActiveWhatsAppBridge(),
      getNursingWhatsAppQueueAndLog()
    ]);

    const liveState = getAppState() || state;
    const freshRoster = (liveState.administracion_enfermeria_roles || []).find(r => r && r.month === monthKey) || rosterObj;
    const confs = (freshRoster && freshRoster.confirmations) || {};
    const queue = queueData.queue || [];
    const auditLog = queueData.auditLog || [];
    const pendingRetryCount = queue.filter(j => j && (j.status === 'puente_inactivo' || j.status === 'error')).length;

    const statusBadge = (st) => {
      const map = {
        enviado:         { bg: 'rgba(34,197,94,0.18)',  color: '#4ade80', label: '✅ Enviado' },
        confirmado:      { bg: 'rgba(16,185,129,0.22)', color: '#34d399', label: '✅ Confirmado' },
        en_cola:         { bg: 'rgba(56,189,248,0.18)', color: '#38bdf8', label: '📤 En Cola' },
        puente_inactivo: { bg: 'rgba(245,158,11,0.18)', color: '#fbbf24', label: '⚠️ Puente Inactivo' },
        sin_numero:      { bg: 'rgba(239,68,68,0.16)',  color: '#fca5a5', label: '📵 Sin Número' },
        error:           { bg: 'rgba(239,68,68,0.22)',  color: '#f87171', label: '❌ Error' }
      };
      const cfg = map[st] || { bg: 'rgba(148,163,184,0.18)', color: '#cbd5e1', label: st || 'N/D' };
      return `<span style="background: ${cfg.bg}; color: ${cfg.color}; padding: 2px 7px; border-radius: 4px; font-size: 0.7rem; font-weight: 700; white-space: nowrap;">${cfg.label}</span>`;
    };

    const activeNurses = (rosterStaff || []).filter(e => e && e.status !== 'Inactivo' && !e.isArchivedHistorical);

    overlay.innerHTML = `
      <div class="glass-card" style="width: 100%; max-width: 920px; max-height: 88vh; overflow-y: auto; padding: 1.5rem; border-top: 3px solid #22c55e;">
        <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; padding-bottom: 12px; border-bottom: 1px solid var(--border-color); margin-bottom: 14px;">
          <div>
            <h3 style="margin: 0; font-size: 1.12rem; color: var(--text-primary); display: flex; align-items: center; gap: 8px;">
              <span>📲</span> Notificaciones y Confirmaciones WhatsApp — ${monthKey}
            </h3>
            <p style="margin: 3px 0 0 0; font-size: 0.76rem; color: var(--text-muted);">
              Estado de recepción por enfermero, cola anti-bloqueo (2–5s) y bitácora de respuestas automáticas ("OK" / "Confirmado").
            </p>
          </div>
          <div style="display: flex; gap: 8px; align-items: center;">
            ${pendingRetryCount > 0 ? `
              <button type="button" class="btn btn-primary btn-small" id="modal-wa-retry-btn" style="font-size: 0.76rem; padding: 5px 10px;">
                🔄 Reintentar Pendientes (${pendingRetryCount})
              </button>
            ` : ''}
            <button type="button" class="btn btn-secondary btn-small" id="modal-wa-close-btn" style="font-size: 0.8rem; padding: 5px 12px;">
              ✖ Cerrar
            </button>
          </div>
        </div>

        <div style="background: rgba(15,23,42,0.45); border: 1px solid var(--border-color); border-radius: 8px; padding: 10px 12px; margin-bottom: 14px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px; font-size: 0.8rem;">
          <div>
            <strong>Puente Emisor (Recepcionista):</strong>
            ${bridgeInfo.available
              ? `<span style="color: #4ade80; font-weight: 700;">🟢 Recepcionista Activo: ${bridgeInfo.ownerName}${bridgeInfo.connectedNumber ? ` · +${bridgeInfo.connectedNumber}` : ''} (envío en segundo plano)</span>`
              : `<span style="color: #fbbf24; font-weight: 700;">🟡 Ningún usuario Recepcionista tiene el puente WhatsApp conectado (envío automático al reconectar)</span>`}
          </div>
          <span style="font-size: 0.74rem; color: var(--text-muted);">Palabras clave automáticas: <strong>OK, Confirmado, Enterado, Recibido, De acuerdo, 👍</strong></span>
        </div>

        <!-- Tabla 1: Estado de Confirmación por Enfermero -->
        <h4 style="margin: 0 0 8px 0; font-size: 0.88rem; color: var(--accent-primary);">👩‍⚕️ Estado de Confirmación del Personal (${activeNurses.length})</h4>
        <div style="overflow-x: auto; margin-bottom: 18px; border: 1px solid var(--border-color); border-radius: 8px;">
          <table style="width: 100%; border-collapse: collapse; font-size: 0.78rem;">
            <thead>
              <tr style="background: rgba(15,23,42,0.85); color: #cbd5e1; text-align: left;">
                <th style="padding: 8px 10px;">Enfermero/a</th>
                <th style="padding: 8px 10px;">WhatsApp</th>
                <th style="padding: 8px 10px;">Envío</th>
                <th style="padding: 8px 10px;">Confirmación</th>
                <th style="padding: 8px 10px;">Respuesta / Fecha</th>
                <th style="padding: 8px 10px; text-align: right;">Acciones</th>
              </tr>
            </thead>
            <tbody>
              ${activeNurses.map(emp => {
                const ck = Object.keys(confs).find(k => isSameNursingPerson(k, emp.name));
                const c = ck ? confs[ck] : null;
                const phoneDisplay = (c && c.phone) || emp.whatsapp_number || emp.phone || 'Sin número';
                const isConfirmed = c && c.status === 'confirmado';
                const confTime = c && c.confirmedAt ? new Date(c.confirmedAt).toLocaleString('es-GT', { dateStyle: 'short', timeStyle: 'short' }) : '';
                return `
                  <tr style="border-top: 1px solid var(--border-color);">
                    <td style="padding: 7px 10px; font-weight: 700; color: var(--text-primary);">${emp.name}</td>
                    <td style="padding: 7px 10px; font-family: monospace; color: var(--text-muted);">${phoneDisplay}</td>
                    <td style="padding: 7px 10px;">${c ? statusBadge(c.deliveryStatus || 'enviado') : `<span style="color: var(--text-muted); font-size: 0.72rem;">Sin notificar</span>`}</td>
                    <td style="padding: 7px 10px;">
                      ${isConfirmed
                        ? `<span style="background: rgba(34,197,94,0.2); color: #4ade80; padding: 2px 7px; border-radius: 4px; font-weight: 800; font-size: 0.7rem;">✅ Confirmado</span>`
                        : (c ? `<span style="background: rgba(245,158,11,0.18); color: #fbbf24; padding: 2px 7px; border-radius: 4px; font-weight: 700; font-size: 0.7rem;">⏳ Pendiente</span>` : `<span style="color: var(--text-muted); font-size: 0.72rem;">—</span>`)}
                    </td>
                    <td style="padding: 7px 10px; font-size: 0.72rem; color: var(--text-muted);">
                      ${isConfirmed ? `"${c.confirmationText || 'OK'}" · ${confTime}` : (c && c.notifiedAt ? `Enviado: ${new Date(c.notifiedAt).toLocaleString('es-GT', { dateStyle: 'short', timeStyle: 'short' })}` : '—')}
                    </td>
                    <td style="padding: 7px 10px; text-align: right; white-space: nowrap;">
                      <button type="button" class="btn btn-secondary btn-small btn-wa-resend-one" data-emp-name="${emp.name}" style="font-size: 0.68rem; padding: 2px 7px;">📲 Enviar</button>
                      ${!isConfirmed ? `<button type="button" class="btn btn-secondary btn-small btn-wa-confirm-one" data-emp-name="${emp.name}" style="font-size: 0.68rem; padding: 2px 7px; color: #4ade80; border-color: rgba(34,197,94,0.4);">✓ Confirmar</button>` : ''}
                    </td>
                  </tr>
                `;
              }).join('')}
            </tbody>
          </table>
        </div>

        <!-- Tabla 2: Bitácora Histórica de Envíos y Confirmaciones -->
        <h4 style="margin: 0 0 8px 0; font-size: 0.88rem; color: var(--accent-primary);">📜 Bitácora de Auditoría WhatsApp (Últimos ${Math.min(auditLog.length, 40)} registros)</h4>
        <div style="max-height: 240px; overflow-y: auto; border: 1px solid var(--border-color); border-radius: 8px;">
          ${auditLog.length === 0
            ? `<div style="padding: 18px; text-align: center; color: var(--text-muted); font-size: 0.8rem;">Aún no hay eventos registrados en la bitácora de notificaciones de Enfermería.</div>`
            : `<table style="width: 100%; border-collapse: collapse; font-size: 0.74rem;">
                <thead>
                  <tr style="background: rgba(15,23,42,0.85); color: #cbd5e1; text-align: left; position: sticky; top: 0;">
                    <th style="padding: 6px 9px;">Fecha / Hora</th>
                    <th style="padding: 6px 9px;">Colaborador</th>
                    <th style="padding: 6px 9px;">Estado</th>
                    <th style="padding: 6px 9px;">Detalle</th>
                  </tr>
                </thead>
                <tbody>
                  ${auditLog.slice(0, 40).map(log => `
                    <tr style="border-top: 1px solid var(--border-color);">
                      <td style="padding: 6px 9px; white-space: nowrap; color: var(--text-muted);">${log.createdAt ? new Date(log.createdAt).toLocaleString('es-GT', { dateStyle: 'short', timeStyle: 'short' }) : '—'}</td>
                      <td style="padding: 6px 9px; font-weight: 700; color: var(--text-primary);">${log.employeeName || '—'}</td>
                      <td style="padding: 6px 9px;">${statusBadge(log.status)}</td>
                      <td style="padding: 6px 9px; color: var(--text-muted);">${log.detail || ''}</td>
                    </tr>
                  `).join('')}
                </tbody>
              </table>`}
        </div>
      </div>
    `;

    overlay.querySelector('#modal-wa-close-btn')?.addEventListener('click', () => overlay.remove());

    overlay.querySelector('#modal-wa-retry-btn')?.addEventListener('click', async (ev) => {
      ev.target.disabled = true;
      const res = await retryPendingNursingNotifications();
      showNursingToast(res.message, res.ok ? 'success' : 'info', 4500);
      await renderModal();
      if (onUpdated) onUpdated();
    });

    overlay.querySelectorAll('.btn-wa-resend-one').forEach(btn => {
      btn.addEventListener('click', async () => {
        const empName = btn.getAttribute('data-emp-name');
        const emp = activeNurses.find(e => e.name === empName);
        if (!emp) return;
        btn.disabled = true;
        const waRes = await dispatchNursingRosterNotifications({
          state: liveState,
          rosterObj: freshRoster,
          monthKey,
          affectedEntries: [{ employee: emp, eventType: 'MODIFICACION', changedDays: [] }]
        });
        showWhatsAppDispatchFeedback(waRes, emp.name);
        await renderModal();
        if (onUpdated) onUpdated();
      });
    });

    overlay.querySelectorAll('.btn-wa-confirm-one').forEach(btn => {
      btn.addEventListener('click', async () => {
        const empName = btn.getAttribute('data-emp-name');
        btn.disabled = true;
        try {
          await manualConfirmNurseRoster(monthKey, empName, 'Confirmado en bitácora por Jefatura');
          showNursingToast(`✅ Confirmación registrada para ${empName}.`);
          await renderModal();
          if (onUpdated) onUpdated();
        } catch (err) {
          showNursingToast(`❌ Error confirmando: ${err.message || err}`, 'error');
          btn.disabled = false;
        }
      });
    });
  };

  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) overlay.remove();
  });

  document.body.appendChild(overlay);
  await renderModal();
}
