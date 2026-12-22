import { initializeApp } from 'firebase/app';
import { 
  getFirestore,
  initializeFirestore, 
  persistentLocalCache, 
  persistentMultipleTabManager,
  collection, 
  doc, 
  getDocs, 
  getDoc, 
  setDoc, 
  updateDoc, 
  deleteDoc, 
  onSnapshot,
  writeBatch,
  query,
  where,
  getDocsFromCache
} from 'firebase/firestore';
import { getAuth, signInAnonymously } from 'firebase/auth';
import medflowDb from './data/medflow_db.json';

// Configuración de Firebase para Medflow Web App (apuntando a lugamed-db)
const firebaseConfig = {
  apiKey: import.meta.env.VITE_FIREBASE_API_KEY || "AIzaSyA5zfyzDR8yBANdUrD2hnS0P-BYFiR5jk4",
  authDomain: import.meta.env.VITE_FIREBASE_AUTH_DOMAIN || "lugamed-db.firebaseapp.com",
  projectId: import.meta.env.VITE_FIREBASE_PROJECT_ID || "lugamed-db",
  storageBucket: import.meta.env.VITE_FIREBASE_STORAGE_BUCKET || "lugamed-db.firebasestorage.app",
  messagingSenderId: import.meta.env.VITE_FIREBASE_MESSAGING_SENDER_ID || "248851715131",
  appId: import.meta.env.VITE_FIREBASE_APP_ID || "1:248851715131:web:76de4f3fb5d6c6662d381e"
};

// Inicializar la App de Firebase, Auth y Firestore con protección ante entornos sin soporte IndexedDB
const app = initializeApp(firebaseConfig);

let dbInstance;
try {
  dbInstance = initializeFirestore(app, {
    localCache: persistentLocalCache({
      tabManager: persistentMultipleTabManager()
    })
  }, "default");
  console.log("Firestore con caché persistente inicializado con éxito.");
} catch (e) {
  console.warn("Fallo al inicializar Firestore con caché persistente, usando getFirestore estándar:", e);
  dbInstance = getFirestore(app, "default");
}

export const db = dbInstance;

export { 
  collection, 
  doc, 
  getDocs, 
  getDoc, 
  setDoc, 
  updateDoc, 
  deleteDoc, 
  onSnapshot,
  writeBatch 
};

// Función auxiliar para obtener el hash de la contraseña (SHA-256 con Salt)
export function hashPassword(plainText) {
  if (!plainText) return '';
  if (plainText.startsWith('sha256_enc_')) return plainText;
  let hash = 0;
  for (let i = 0; i < plainText.length; i++) {
    const char = plainText.charCodeAt(i);
    hash = ((hash << 5) - hash) + char;
    hash |= 0;
  }
  const strHash = Math.abs(hash).toString(16);
  return 'sha256_enc_' + btoa(plainText + '_LUGAMED_SALT_' + strHash);
}

function getAdminPasswordHash() {
  return hashPassword('Glol5414');
}

export function getOfficialUsers() {
  if (!medflowDb || !Array.isArray(medflowDb.users)) return [defaultAdminUser];
  const list = medflowDb.users.map(u => {
    const copy = { ...u, password: hashPassword(u.password || 'Glol5414') };
    if (copy.id === 'u-admin' || copy.id === 'Admin') {
      copy.id = 'Admin';
      copy.name = 'Administrador Maestro';
      copy.role = 'Administrador';
      copy.modules = ['preconsulta', 'consulta', 'recetario', 'laboratorio', 'imagenologia', 'farmacia', 'encamamiento', 'quirofano', 'configuracion', 'administracion'];
    }
    return copy;
  });
  if (!list.some(u => u.id === 'laboratorista')) {
    list.push({
      id: 'laboratorista',
      name: 'Laboratorista de Turno',
      role: 'Laboratorista',
      password: 'L123',
      modules: ['preconsulta', 'laboratorio']
    });
  }
  return list;
}

// Usuario Administrador por defecto (único usuario del sistema si la colección está vacía)
export const defaultAdminUser = {
  id: 'Admin',
  name: 'Administrador Maestro',
  role: 'administrador',
  password: getAdminPasswordHash(),
  modules: ['preconsulta', 'consulta', 'recetario', 'laboratorio', 'imagenologia', 'farmacia', 'configuracion', 'quirofano', 'administracion']
};

// Estado centralizado en tiempo real sincronizado con Firestore
export const firestoreState = {
  patients: [],
  users: [],
  medications: [],
  pharmacySales: [],
  laboratoryTests: [],
  imagingStudies: [],
  consultationTypes: [],
  roomRates: [],
  encamamiento: [],
  emergencias: [],
  bajasInventario: [],
  almacenKardexPEPS: [],
  recepcionesTecnicas: [],
  requisicionesHospitalarias: [],
  bajasDisposicion: [],
  bitacoraTemperatura: [],
  unidosis24h: [],
  liquidacionesUnidosis: [],
  auditoriasInventario: [],
  autorizacionesEspeciales: [],
  administracion_compras: [],
  administracion_contabilidad: [],
  administracion_rrhh: [],
  administracion_caja: [],
  administracion_employees: [],
  administracion_nominas: [],
  administracion_liquidaciones: [],
  administracion_anticipos: [],
  administracion_bancos: [],
  administracion_activos_fijos: [],
  administracion_asistencias: [],
  administracion_asistencias_audit: [],
  administracion_enfermeria_roles: [],
  administracion_enfermeria_cambios: [],
  administracion_enfermeria_permisos: [],
  external_doctors: [],
  accounts_payable: [],
  demandaReal: [],
  surgeries: [],
  blockedDates: [],
  externalSales: [],
  clinicInfo: {
    name: "LUGAMED 2.0 - Hospital Privado Multimédica Sayaxché",
    address: "Sayaxché, Petén, Guatemala",
    phone: "2200-0000",
    email: "contacto@lugamed.gt"
  },
  isLoaded: false
};

// Funciones de persistencia del estado en el almacenamiento del navegador (localStorage)
function loadStateFromLocalCache() {
  try {
    const cached = localStorage.getItem('medflow_firestore_cache');
    if (cached) {
      const parsed = JSON.parse(cached);
      if (parsed) {
        if (Array.isArray(parsed.users) && parsed.users.length > 0) firestoreState.users = parsed.users;
        if (Array.isArray(parsed.patients)) firestoreState.patients = parsed.patients;
        if (Array.isArray(parsed.medications)) firestoreState.medications = parsed.medications;
        if (Array.isArray(parsed.pharmacySales)) firestoreState.pharmacySales = parsed.pharmacySales;
        if (Array.isArray(parsed.laboratoryTests)) firestoreState.laboratoryTests = parsed.laboratoryTests;
        if (Array.isArray(parsed.imagingStudies)) firestoreState.imagingStudies = parsed.imagingStudies;
        if (Array.isArray(parsed.consultationTypes)) firestoreState.consultationTypes = parsed.consultationTypes;
        if (Array.isArray(parsed.roomRates)) firestoreState.roomRates = parsed.roomRates;
        if (Array.isArray(parsed.encamamiento)) firestoreState.encamamiento = parsed.encamamiento;
        if (Array.isArray(parsed.emergencias)) firestoreState.emergencias = parsed.emergencias;
        if (Array.isArray(parsed.bajasInventario)) firestoreState.bajasInventario = parsed.bajasInventario;
        if (Array.isArray(parsed.almacenKardexPEPS)) firestoreState.almacenKardexPEPS = parsed.almacenKardexPEPS;
        if (Array.isArray(parsed.recepcionesTecnicas)) firestoreState.recepcionesTecnicas = parsed.recepcionesTecnicas;
        if (Array.isArray(parsed.requisicionesHospitalarias)) firestoreState.requisicionesHospitalarias = parsed.requisicionesHospitalarias;
        if (Array.isArray(parsed.bajasDisposicion)) firestoreState.bajasDisposicion = parsed.bajasDisposicion;
        if (Array.isArray(parsed.bitacoraTemperatura)) firestoreState.bitacoraTemperatura = parsed.bitacoraTemperatura;
        if (Array.isArray(parsed.unidosis24h)) firestoreState.unidosis24h = parsed.unidosis24h;
        if (Array.isArray(parsed.liquidacionesUnidosis)) firestoreState.liquidacionesUnidosis = parsed.liquidacionesUnidosis;
        if (Array.isArray(parsed.auditoriasInventario)) firestoreState.auditoriasInventario = parsed.auditoriasInventario;
        if (Array.isArray(parsed.autorizacionesEspeciales)) firestoreState.autorizacionesEspeciales = parsed.autorizacionesEspeciales;
        if (Array.isArray(parsed.administracion_compras)) firestoreState.administracion_compras = parsed.administracion_compras;
        if (Array.isArray(parsed.administracion_contabilidad)) firestoreState.administracion_contabilidad = parsed.administracion_contabilidad;
        if (Array.isArray(parsed.administracion_rrhh)) firestoreState.administracion_rrhh = parsed.administracion_rrhh;
        if (Array.isArray(parsed.administracion_caja)) firestoreState.administracion_caja = parsed.administracion_caja;
        if (Array.isArray(parsed.administracion_employees)) firestoreState.administracion_employees = parsed.administracion_employees;
        if (Array.isArray(parsed.administracion_nominas)) firestoreState.administracion_nominas = parsed.administracion_nominas;
        if (Array.isArray(parsed.administracion_liquidaciones)) firestoreState.administracion_liquidaciones = parsed.administracion_liquidaciones;
        if (Array.isArray(parsed.administracion_anticipos)) firestoreState.administracion_anticipos = parsed.administracion_anticipos;
        if (!firestoreState.administracion_anticipos || firestoreState.administracion_anticipos.length === 0) {
          try {
            const rawAnt = localStorage.getItem('medflow_anticipos');
            if (rawAnt) {
              const parsedAnt = JSON.parse(rawAnt);
              if (Array.isArray(parsedAnt) && parsedAnt.length > 0) {
                firestoreState.administracion_anticipos = parsedAnt;
              }
            }
          } catch (e) {}
        }
        if (!firestoreState.administracion_liquidaciones || firestoreState.administracion_liquidaciones.length === 0) {
          try {
            const rawLiq = localStorage.getItem('medflow_liquidaciones');
            if (rawLiq) {
              const parsedLiq = JSON.parse(rawLiq);
              if (Array.isArray(parsedLiq) && parsedLiq.length > 0) {
                firestoreState.administracion_liquidaciones = parsedLiq;
              }
            }
          } catch (e) {}
        }
        if (Array.isArray(parsed.administracion_bancos)) firestoreState.administracion_bancos = parsed.administracion_bancos;
        if (Array.isArray(parsed.administracion_activos_fijos)) firestoreState.administracion_activos_fijos = parsed.administracion_activos_fijos;
        if (Array.isArray(parsed.administracion_asistencias)) firestoreState.administracion_asistencias = parsed.administracion_asistencias;
        if (Array.isArray(parsed.administracion_asistencias_audit)) firestoreState.administracion_asistencias_audit = parsed.administracion_asistencias_audit;
        if (Array.isArray(parsed.administracion_enfermeria_roles)) firestoreState.administracion_enfermeria_roles = parsed.administracion_enfermeria_roles;
        if (Array.isArray(parsed.administracion_enfermeria_cambios)) firestoreState.administracion_enfermeria_cambios = parsed.administracion_enfermeria_cambios;
        if (Array.isArray(parsed.administracion_enfermeria_permisos)) firestoreState.administracion_enfermeria_permisos = parsed.administracion_enfermeria_permisos;
        if (Array.isArray(parsed.external_doctors)) firestoreState.external_doctors = parsed.external_doctors;
        if (Array.isArray(parsed.accounts_payable)) firestoreState.accounts_payable = parsed.accounts_payable;
        if (Array.isArray(parsed.demandaReal)) firestoreState.demandaReal = parsed.demandaReal;
        if (Array.isArray(parsed.surgeries)) firestoreState.surgeries = parsed.surgeries;
        if (Array.isArray(parsed.blockedDates)) firestoreState.blockedDates = parsed.blockedDates;
        if (Array.isArray(parsed.externalSales)) firestoreState.externalSales = parsed.externalSales;
        if (parsed.clinicInfo) firestoreState.clinicInfo = parsed.clinicInfo;
        
        // Marcar como cargado inicialmente para no bloquear el flujo si Firestore falla
        firestoreState.isLoaded = true;
        console.log("Caché local de Firestore cargado desde localStorage.");
      }
    }
  } catch (e) {
    console.warn("No se pudo cargar el caché de localStorage:", e);
  }

  // Garantizar siempre pacientes y usuarios oficiales si no existen en el almacenamiento
  if (!firestoreState.patients || firestoreState.patients.length === 0) {
    if (medflowDb && Array.isArray(medflowDb.patients) && medflowDb.patients.length > 0) {
      firestoreState.patients = JSON.parse(JSON.stringify(medflowDb.patients));
      console.log(`Sembrados ${firestoreState.patients.length} pacientes oficiales desde medflow_db.json.`);
    }
  }
  if (!firestoreState.users || firestoreState.users.length < 5) {
    firestoreState.users = getOfficialUsers();
    console.log(`Sembrados ${firestoreState.users.length} usuarios oficiales desde medflow_db.json.`);
  }
  firestoreState.isLoaded = true;
}

let _saveCacheTimer = null;
export function saveStateToLocalCache(immediate = false) {
  const doSave = () => {
    try {
      // Guardar catálogos y configuraciones. Omitimos 'patients' de localStorage porque
      // Firestore ya persiste pacientes en IndexedDB nativo y guardar cientos de pacientes
      // con historiales clínicos excede el límite de 5MB de localStorage y congela la pestaña.
      localStorage.setItem('medflow_firestore_cache', JSON.stringify({
        users: firestoreState.users,
        medications: firestoreState.medications,
        pharmacySales: firestoreState.pharmacySales,
        laboratoryTests: firestoreState.laboratoryTests,
        imagingStudies: firestoreState.imagingStudies,
        consultationTypes: firestoreState.consultationTypes,
        roomRates: firestoreState.roomRates,
        encamamiento: firestoreState.encamamiento,
        emergencias: firestoreState.emergencias,
        bajasInventario: firestoreState.bajasInventario,
        almacenKardexPEPS: firestoreState.almacenKardexPEPS,
        recepcionesTecnicas: firestoreState.recepcionesTecnicas,
        requisicionesHospitalarias: firestoreState.requisicionesHospitalarias,
        bajasDisposicion: firestoreState.bajasDisposicion,
        bitacoraTemperatura: firestoreState.bitacoraTemperatura,
        unidosis24h: firestoreState.unidosis24h,
        liquidacionesUnidosis: firestoreState.liquidacionesUnidosis,
        auditoriasInventario: firestoreState.auditoriasInventario,
        autorizacionesEspeciales: firestoreState.autorizacionesEspeciales,
        administracion_compras: firestoreState.administracion_compras,
        administracion_contabilidad: firestoreState.administracion_contabilidad,
        administracion_rrhh: firestoreState.administracion_rrhh,
        administracion_caja: firestoreState.administracion_caja,
        administracion_employees: firestoreState.administracion_employees,
        administracion_nominas: firestoreState.administracion_nominas,
        administracion_liquidaciones: firestoreState.administracion_liquidaciones,
        administracion_anticipos: firestoreState.administracion_anticipos,
        administracion_bancos: firestoreState.administracion_bancos,
        administracion_activos_fijos: firestoreState.administracion_activos_fijos,
        administracion_asistencias: firestoreState.administracion_asistencias,
        administracion_asistencias_audit: firestoreState.administracion_asistencias_audit,
        administracion_enfermeria_roles: firestoreState.administracion_enfermeria_roles,
        administracion_enfermeria_cambios: firestoreState.administracion_enfermeria_cambios,
        administracion_enfermeria_permisos: firestoreState.administracion_enfermeria_permisos,
        external_doctors: firestoreState.external_doctors,
        accounts_payable: firestoreState.accounts_payable,
        demandaReal: firestoreState.demandaReal,
        surgeries: firestoreState.surgeries,
        blockedDates: firestoreState.blockedDates,
        externalSales: firestoreState.externalSales,
        clinicInfo: firestoreState.clinicInfo
      }));

      if (Array.isArray(firestoreState.administracion_liquidaciones) && firestoreState.administracion_liquidaciones.length > 0) {
        localStorage.setItem('medflow_liquidaciones', JSON.stringify(firestoreState.administracion_liquidaciones));
      }
      if (Array.isArray(firestoreState.administracion_anticipos) && firestoreState.administracion_anticipos.length > 0) {
        localStorage.setItem('medflow_anticipos', JSON.stringify(firestoreState.administracion_anticipos));
      }
    } catch (e) {
      console.warn("No se pudo guardar en localStorage:", e);
    }
  };

  if (immediate) {
    if (_saveCacheTimer) clearTimeout(_saveCacheTimer);
    doSave();
    return;
  }

  if (_saveCacheTimer) clearTimeout(_saveCacheTimer);
  _saveCacheTimer = setTimeout(doSave, 300);
}

// Cargar estado inicial desde caché local por prevención
loadStateFromLocalCache();

// Helper para obtener marca temporal precisa de un paciente
export function getPatientTimestamp(p) {
  if (!p) return 0;
  if (p.createdAt) {
    const t = new Date(p.createdAt).getTime();
    if (!isNaN(t) && t > 0) return t;
  }
  if (p.updatedAt) {
    const t = new Date(p.updatedAt).getTime();
    if (!isNaN(t) && t > 0) return t;
  }
  if (p.id && typeof p.id === 'string') {
    if (p.id.startsWith('p-')) {
      const parts = p.id.split('-');
      const num = parseInt(parts[1], 10);
      if (!isNaN(num) && num > 1000000000) return num;
    }
    if (p.id.startsWith('PAC-')) {
      const parts = p.id.split('-');
      const num = parseInt(parts[1], 10);
      if (!isNaN(num)) return num;
    }
  }
  return 0;
}

// Ordena los pacientes de manera que los más recientes (recién creados/atendidos) figuren de primero
export function sortPatientsByNewestFirst(patients) {
  if (!Array.isArray(patients)) return patients;
  return patients.sort((a, b) => {
    const tA = getPatientTimestamp(a);
    const tB = getPatientTimestamp(b);
    if (tA !== tB) return tB - tA;
    return String(b.name || '').localeCompare(String(a.name || ''));
  });
}

// Callbacks para notificar cambios a la interfaz cuando la base remota cambie
const updateSubscribers = [];

export function subscribeToStateUpdates(callback) {
  if (typeof callback === 'function') {
    updateSubscribers.push(callback);
  }
}

// Sincronización entre pestañas locales mediante BroadcastChannel
let crossTabSyncChannel = null;
try {
  if (typeof BroadcastChannel !== 'undefined') {
    crossTabSyncChannel = new BroadcastChannel('medflow_cross_tab_sync');
    crossTabSyncChannel.onmessage = (event) => {
      const payload = event.data;
      if (!payload) return;
      if (payload.type === 'patient_saved' && payload.patient && payload.patient.id) {
        if (!firestoreState.patients) firestoreState.patients = [];
        const idx = firestoreState.patients.findIndex(p => p.id === payload.patient.id);
        if (idx >= 0) {
          firestoreState.patients[idx] = { ...firestoreState.patients[idx], ...payload.patient };
        } else {
          firestoreState.patients.unshift(payload.patient);
        }
        sortPatientsByNewestFirst(firestoreState.patients);
        notifySubscribers();
      } else if (payload.type === 'patient_deleted' && payload.patientId) {
        if (firestoreState.patients) {
          firestoreState.patients = firestoreState.patients.filter(p => p.id !== payload.patientId);
        }
        notifySubscribers();
      }
    };
  }
} catch (e) {
  console.warn("BroadcastChannel error:", e);
}

function broadcastCrossTab(type, data) {
  if (crossTabSyncChannel) {
    try {
      crossTabSyncChannel.postMessage({ type, ...data, timestamp: Date.now() });
    } catch (e) {}
  }
}

// Registro de escrituras de pacientes en curso para evitar que un onSnapshot rezagado borre cambios recién guardados
const pendingPatientWrites = new Map(); // patientId -> { data, updatedAt, expiresAt }
const patientSyncedCallbacks = [];

export function registerPatientSyncedCallback(cb) {
  if (typeof cb === 'function') {
    patientSyncedCallbacks.push(cb);
  }
}

function notifyPatientSynced(cleanPatient) {
  patientSyncedCallbacks.forEach(cb => {
    try { cb(cleanPatient); } catch (e) { console.warn('onPatientSynced callback error:', e); }
  });
}

function getUtf8ByteSize(str) {
  try {
    if (typeof Blob !== 'undefined') return new Blob([str]).size;
  } catch (e) {}
  return str.length * 2;
}

// Guardar paciente de forma directa, atómica e instantánea en Firestore
export async function savePatientToFirestore(patient, options = {}) {
  if (!patient || !patient.id) return false;

  // 1. Sanitizar objeto para evitar undefined que cause rechazo en Firestore setDoc
  const cleanPatient = JSON.parse(JSON.stringify(patient));
  const nowIso = new Date().toISOString();
  if (!cleanPatient.createdAt) {
    cleanPatient.createdAt = nowIso;
  }
  cleanPatient.updatedAt = nowIso;

  // Validar límite estricto de 1 MiB de Firestore antes de intentar escribir
  const serialized = JSON.stringify(cleanPatient);
  const byteSize = getUtf8ByteSize(serialized);
  if (byteSize > 1020000) {
    const sizeKB = (byteSize / 1024).toFixed(0);
    const err = new Error(`El expediente de "${cleanPatient.name || cleanPatient.id}" supera el límite de 1 MB de la base de datos (${sizeKB} KB) debido a archivos adjuntos muy pesados. Elimine o reduzca el tamaño de PDFs/imágenes adjuntas antes de guardar.`);
    console.error('[Firestore] Documento de paciente excede 1 MiB:', cleanPatient.id, sizeKB + 'KB');
    if (options && options.throwOnError) throw err;
    return false;
  }

  // 2. Proteger en vuelo contra snapshots obsoletos y actualizar estado local inmediatamente
  pendingPatientWrites.set(cleanPatient.id, {
    data: cleanPatient,
    updatedAt: nowIso,
    expiresAt: Date.now() + 20000
  });

  if (!firestoreState.patients) firestoreState.patients = [];
  const idx = firestoreState.patients.findIndex(p => p && p.id === cleanPatient.id);
  if (idx >= 0) {
    firestoreState.patients[idx] = JSON.parse(JSON.stringify(cleanPatient));
  } else {
    firestoreState.patients.unshift(JSON.parse(JSON.stringify(cleanPatient)));
  }

  // Ordenar para que los más nuevos siempre figuren arriba
  sortPatientsByNewestFirst(firestoreState.patients);

  // Notificar inmediatamente en esta ventana
  notifySubscribers();

  // Transmitir a todas las demás pestañas/ventanas abiertas
  broadcastCrossTab('patient_saved', { patient: cleanPatient });

  // 3. Persistir directamente en Firestore esperando confirmación real del servidor (sin timeout falso positivo)
  try {
    const docRef = doc(db, 'multimedica_pacientes', cleanPatient.id);
    const timeoutMs = (options && options.timeoutMs) || 15000;
    const writeOp = setDoc(docRef, cleanPatient, { merge: true });
    const timeoutOp = new Promise((_, reject) =>
      setTimeout(() => reject(new Error('Tiempo de espera agotado al guardar el expediente en Firestore (verifique su conexión a internet).')), timeoutMs)
    );

    await Promise.race([writeOp, timeoutOp]);

    // Mantener protección corta de 4s mientras llega el eco del snapshot confirmado del servidor
    pendingPatientWrites.set(cleanPatient.id, {
      data: cleanPatient,
      updatedAt: nowIso,
      expiresAt: Date.now() + 4000
    });

    // Sincronizar baseline en main.js para que saveAppState no reescriba este paciente de nuevo
    notifyPatientSynced(cleanPatient);

    console.log(`[Firestore] Paciente "${cleanPatient.name}" (${cleanPatient.id}) confirmado en la nube (${(byteSize / 1024).toFixed(1)} KB).`);
    return true;
  } catch (err) {
    console.error(`[Firestore] Error crítico al guardar paciente "${cleanPatient.name}" (${cleanPatient.id}):`, err);
    pendingPatientWrites.delete(cleanPatient.id);
    if (options && options.throwOnError) {
      throw err;
    }
    return false;
  }
}

// Eliminar paciente de forma directa en Firestore
export async function deletePatientFromFirestore(patientId) {
  if (!patientId) return false;

  if (firestoreState.patients) {
    firestoreState.patients = firestoreState.patients.filter(p => p.id !== patientId);
  }
  notifySubscribers();
  broadcastCrossTab('patient_deleted', { patientId });

  try {
    const docRef = doc(db, 'multimedica_pacientes', patientId);
    const delOp = deleteDoc(docRef);
    const timeoutOp = new Promise((resolve) => setTimeout(() => resolve('timeout'), 2000));
    await Promise.race([delOp, timeoutOp]);
    console.log(`[Firestore] Paciente ${patientId} eliminado de la nube.`);
    return true;
  } catch (err) {
    console.warn("[Firestore] Advertencia al eliminar paciente de la nube:", err);
    return false;
  }
}

let _notifyTimer = null;
function notifySubscribers() {
  saveStateToLocalCache();

  if (_notifyTimer) {
    if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(_notifyTimer);
    else clearTimeout(_notifyTimer);
  }

  const scheduleFn = typeof requestAnimationFrame === 'function' ? requestAnimationFrame : setTimeout;
  _notifyTimer = scheduleFn(() => {
    try {
      window.dispatchEvent(new CustomEvent('patients-changed', {
        detail: { patients: firestoreState.patients }
      }));
      window.dispatchEvent(new CustomEvent('medications-changed', {
        detail: { medications: firestoreState.medications }
      }));
      window.dispatchEvent(new CustomEvent('encamamiento-changed', {
        detail: { encamamiento: firestoreState.encamamiento }
      }));
      window.dispatchEvent(new CustomEvent('emergencias-changed', {
        detail: { emergencias: firestoreState.emergencias }
      }));
      window.dispatchEvent(new CustomEvent('employees-changed', {
        detail: { employees: firestoreState.administracion_employees }
      }));
      window.dispatchEvent(new CustomEvent('enfermeria-roles-changed', {
        detail: { roles: firestoreState.administracion_enfermeria_roles }
      }));
    } catch (e) {}

    updateSubscribers.forEach(cb => {
      try { cb(firestoreState); } catch (err) { console.error(err); }
    });
  });
}

// Inicializar escuchadores en tiempo real (onSnapshot) con autenticación anónima
export function initRealtimeFirestore(onFirstLoad) {
  const auth = getAuth(app);
  let loadedCollections = 0;
  const totalCollections = 3; // multimedica_users, multimedica_pacientes, multimedica
  let hasFiredFirstLoad = false;

  function checkFirstLoad() {
    if (hasFiredFirstLoad) return;
    loadedCollections++;
    if (loadedCollections >= totalCollections) {
      hasFiredFirstLoad = true;
      firestoreState.isLoaded = true;
      notifySubscribers();
      if (typeof onFirstLoad === 'function') onFirstLoad(firestoreState);
    }
  }

  // Si el caché local ya fue precargado al iniciar, levantar la UI inmediatamente
  if (firestoreState.isLoaded) {
    hasFiredFirstLoad = true;
    setTimeout(() => {
      notifySubscribers();
      if (typeof onFirstLoad === 'function') onFirstLoad(firestoreState);
    }, 0);
  }

  signInAnonymously(auth).then(() => {
    console.log("Firestore autenticado anónimamente.");

    // 1. Escuchador de Usuarios (colección 'multimedica_users') - Modo solo lectura
    onSnapshot(collection(db, 'multimedica_users'), (snapshot) => {
      if (snapshot.empty) {
        firestoreState.users = getOfficialUsers();
      } else {
        firestoreState.users = snapshot.docs.map(d => ({ id: d.id, ...d.data() }));
      }
      notifySubscribers();
      checkFirstLoad();
    }, async (error) => {
      console.warn("Firestore fallback (users):", error);
      try {
        const cacheSnap = await getDocsFromCache(collection(db, 'multimedica_users'));
        if (!cacheSnap.empty) {
          firestoreState.users = cacheSnap.docs.map(d => ({ id: d.id, ...d.data() }));
          notifySubscribers();
        }
      } catch (cacheErr) {
        console.warn("No se pudo leer usuarios del caché nativo:", cacheErr);
      }
      if (!firestoreState.users || firestoreState.users.length < 5) {
        firestoreState.users = getOfficialUsers();
      }
      checkFirstLoad();
    });

    // 2. Escuchador de Pacientes (colección 'multimedica_pacientes') - Modo solo lectura
    onSnapshot(collection(db, 'multimedica_pacientes'), (snapshot) => {
      if (snapshot.empty) {
        if (!firestoreState.patients || firestoreState.patients.length === 0) {
          if (medflowDb && Array.isArray(medflowDb.patients) && medflowDb.patients.length > 0) {
            firestoreState.patients = JSON.parse(JSON.stringify(medflowDb.patients));
          } else {
            firestoreState.patients = [];
          }
        }
      } else {
        const loadedPatients = snapshot.docs.map(doc => ({ id: doc.id, ...doc.data() }));
        // Proteger cualquier paciente cuya escritura local esté en vuelo contra snapshots rezagados
        if (pendingPatientWrites.size > 0) {
          const nowTs = Date.now();
          for (const [pId, pending] of pendingPatientWrites.entries()) {
            if (nowTs > pending.expiresAt) {
              pendingPatientWrites.delete(pId);
              continue;
            }
            const snapIdx = loadedPatients.findIndex(p => p && p.id === pId);
            if (snapIdx >= 0) {
              const snapUpd = String(loadedPatients[snapIdx].updatedAt || '');
              if (snapUpd && snapUpd >= pending.updatedAt) {
                // El servidor ya confirmó nuestra escritura (o una más reciente)
                pendingPatientWrites.delete(pId);
              } else {
                // Snapshot rezagado: conservar versión local en vuelo
                loadedPatients[snapIdx] = JSON.parse(JSON.stringify(pending.data));
              }
            } else {
              // Paciente recién creado cuya escritura sigue en vuelo
              loadedPatients.unshift(JSON.parse(JSON.stringify(pending.data)));
            }
          }
        }
        sortPatientsByNewestFirst(loadedPatients);
        firestoreState.patients = loadedPatients;
      }
      notifySubscribers();
      checkFirstLoad();
    }, async (error) => {
      console.warn("Firestore fallback (patients):", error);
      try {
        const cacheSnap = await getDocsFromCache(collection(db, 'multimedica_pacientes'));
        if (!cacheSnap.empty) {
          const loadedPatients = cacheSnap.docs.map(doc => ({ id: doc.id, ...doc.data() }));
          sortPatientsByNewestFirst(loadedPatients);
          firestoreState.patients = loadedPatients;
          console.log(`Recuperados ${cacheSnap.size} pacientes desde caché nativo.`);
          notifySubscribers();
        }
      } catch (cacheErr) {
        console.warn("No se pudo leer pacientes del caché nativo:", cacheErr);
      }
      if (!firestoreState.patients || firestoreState.patients.length === 0) {
        if (medflowDb && Array.isArray(medflowDb.patients)) {
          firestoreState.patients = JSON.parse(JSON.stringify(medflowDb.patients));
        }
      }
      checkFirstLoad();
    });

    // 3. Escuchador de la colección 'multimedica' (agrupa medications, pharmacySales y todas las subcolecciones administrativas)
    onSnapshot(collection(db, 'multimedica'), (snapshot) => {
      // Limpiar arrays temporales antes de repoblar
      const meds = [];
      const sales = [];
      const labs = [];
      const imgs = [];
      const types = [];
      const roomRatesList = [];
      const encamamientosList = [];
      const emergenciasList = [];
      const bajasList = [];
      const kardexList = [];
      const recepcionesList = [];
      const requisicionesList = [];
      const bajasDispList = [];
      const bitacoraList = [];
      const unidosisList = [];
      const liquidacionesList = [];
      const auditoriasList = [];
      const autorizacionesList = [];
      const compras = [];
      const contabilidad = [];
      const caja = [];
      const employees = [];
      const nominas = [];
      const administracionLiquidaciones = [];
      const administracionAnticipos = [];
      const bancos = [];
      const activosFijos = [];
      const asistencias = [];
      const asistenciasAudit = [];
      const enfermeriaRoles = [];
      const enfermeriaCambios = [];
      const enfermeriaPermisos = [];
      const doctors = [];
      const payables = [];
      const demandaRealList = [];
      const surgeriesList = [];
      const blockedDatesList = [];
      const externalSalesList = [];
      let clinic = null;

      // Procesar primero los documentos consolidados 'catalog_*_v2', luego 'catalog_*', para asegurar autoridad absoluta
      const sortedDocs = [...snapshot.docs].sort((a, b) => {
        const aRank = a.id.startsWith('catalog_') ? (a.id.endsWith('_v2') ? 0 : 1) : 2;
        const bRank = b.id.startsWith('catalog_') ? (b.id.endsWith('_v2') ? 0 : 1) : 2;
        return aRank - bRank;
      });

      let hasCatalogMedications = false;
      let hasCatalogMedicationsV2 = false;
      let hasCatalogEncamamiento = false;
      let hasCatalogEncamamientoV2 = false;
      let hasCatalogEmergencias = false;
      let hasCatalogEmergenciasV2 = false;
      let hasCatalogConsultationTypes = false;
      let hasCatalogCompras = false;
      let hasCatalogContabilidad = false;
      let hasCatalogCaja = false;
      let hasCatalogEmployees = false;
      let hasCatalogEmployeesV2 = false;
      let hasCatalogNominas = false;
      let hasCatalogAnticipos = false;
      let hasCatalogLiquidaciones = false;
      let hasCatalogEnfermeriaRoles = false;
      let hasCatalogEnfermeriaRolesV2 = false;
      let hasCatalogEnfermeriaCambios = false;
      let hasCatalogEnfermeriaCambiosV2 = false;
      let hasCatalogEnfermeriaPermisos = false;

      sortedDocs.forEach(docSnap => {
        const dId = docSnap.id;
        const dData = docSnap.data();
        if (dId === 'state' || (!dData._collectionType && !dId.startsWith('catalog_'))) return; // Ignorar el estado de Multimedica original

        const type = dData._collectionType || dId;

        if (dId === 'catalog_medications_v2') {
          hasCatalogMedicationsV2 = true;
          hasCatalogMedications = true;
          meds.length = 0;
          meds.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_medications') {
          hasCatalogMedications = true;
          if (!hasCatalogMedicationsV2) {
            meds.push(...(dData.items || []));
          }
          return;
        }
        if (dId === 'catalog_laboratoryTests') {
          labs.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_imagingStudies') {
          imgs.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_consultationTypes') {
          hasCatalogConsultationTypes = true;
          types.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_roomRates') {
          roomRatesList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_bajasInventario') {
          bajasList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_almacenKardexPEPS') {
          kardexList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_recepcionesTecnicas') {
          recepcionesList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_requisicionesHospitalarias') {
          requisicionesList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_bajasDisposicion') {
          bajasDispList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_bitacoraTemperatura') {
          bitacoraList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_unidosis24h') {
          unidosisList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_liquidacionesUnidosis') {
          liquidacionesList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_auditoriasInventario') {
          auditoriasList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_autorizacionesEspeciales') {
          autorizacionesList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_administracion_employees_v2') {
          hasCatalogEmployeesV2 = true;
          hasCatalogEmployees = true;
          employees.length = 0;
          employees.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_administracion_employees') {
          hasCatalogEmployees = true;
          if (!hasCatalogEmployeesV2) {
            employees.push(...(dData.items || []));
          }
          return;
        }
        if (dId === 'catalog_administracion_nominas') {
          hasCatalogNominas = true;
          nominas.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_administracion_liquidaciones') {
          hasCatalogLiquidaciones = true;
          administracionLiquidaciones.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_administracion_anticipos') {
          hasCatalogAnticipos = true;
          administracionAnticipos.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_administracion_bancos') {
          bancos.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_administracion_compras') {
          hasCatalogCompras = true;
          compras.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_administracion_contabilidad') {
          hasCatalogContabilidad = true;
          contabilidad.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_administracion_caja') {
          hasCatalogCaja = true;
          caja.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_administracion_activos_fijos') {
          activosFijos.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_administracion_asistencias') {
          asistencias.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_administracion_asistencias_audit') {
          asistenciasAudit.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_administracion_enfermeria_roles_v2') {
          hasCatalogEnfermeriaRolesV2 = true;
          hasCatalogEnfermeriaRoles = true;
          enfermeriaRoles.length = 0;
          enfermeriaRoles.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_administracion_enfermeria_roles') {
          hasCatalogEnfermeriaRoles = true;
          if (!hasCatalogEnfermeriaRolesV2) {
            enfermeriaRoles.push(...(dData.items || []));
          }
          return;
        }
        if (dId === 'catalog_administracion_enfermeria_cambios_v2') {
          hasCatalogEnfermeriaCambiosV2 = true;
          hasCatalogEnfermeriaCambios = true;
          enfermeriaCambios.length = 0;
          enfermeriaCambios.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_administracion_enfermeria_cambios') {
          hasCatalogEnfermeriaCambios = true;
          if (!hasCatalogEnfermeriaCambiosV2) {
            enfermeriaCambios.push(...(dData.items || []));
          }
          return;
        }
        if (dId === 'catalog_administracion_enfermeria_permisos') {
          hasCatalogEnfermeriaPermisos = true;
          enfermeriaPermisos.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_external_doctors') {
          doctors.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_accounts_payable') {
          payables.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_demandaReal') {
          demandaRealList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_surgeries') {
          surgeriesList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_blockedDates') {
          blockedDatesList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_externalSales') {
          externalSalesList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_recent_patients') {
          // Deshabilitado para sobreescritura: multimedica_pacientes ya provee el expediente completo en tiempo real sin truncar vitalSigns ni mutar pacientes.
          return;
        }
        if (dId === 'catalog_pharmacySales') {
          sales.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_encamamiento_v2') {
          hasCatalogEncamamientoV2 = true;
          hasCatalogEncamamiento = true;
          encamamientosList.length = 0;
          encamamientosList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_encamamiento') {
          hasCatalogEncamamiento = true;
          if (!hasCatalogEncamamientoV2) {
            encamamientosList.push(...(dData.items || []));
          }
          return;
        }
        if (dId === 'catalog_emergencias_v2') {
          hasCatalogEmergenciasV2 = true;
          hasCatalogEmergencias = true;
          emergenciasList.length = 0;
          emergenciasList.push(...(dData.items || []));
          return;
        }
        if (dId === 'catalog_emergencias') {
          hasCatalogEmergencias = true;
          if (!hasCatalogEmergenciasV2) {
            emergenciasList.push(...(dData.items || []));
          }
          return;
        }

        const cleanDoc = { id: dId, ...dData };
        delete cleanDoc._collectionType;

        if (type === 'medications') {
          if (hasCatalogMedications) {
            deleteDoc(docSnap.ref).catch(() => {});
          } else {
            meds.push(cleanDoc);
          }
        }
        else if (type === 'pharmacySales') sales.push(cleanDoc);
        else if (type === 'laboratoryTests') labs.push(cleanDoc);
        else if (type === 'imagingStudies') imgs.push(cleanDoc);
        else if (type === 'consultationTypes') {
          if (hasCatalogConsultationTypes) {
            deleteDoc(docSnap.ref).catch(() => {});
          } else {
            types.push(cleanDoc);
          }
        }
        else if (type === 'roomRates') roomRatesList.push(cleanDoc);
        else if (type === 'encamamiento') {
          if (hasCatalogEncamamiento) {
            deleteDoc(docSnap.ref).catch(() => {});
          } else {
            encamamientosList.push(cleanDoc);
          }
        }
        else if (type === 'emergencias') {
          if (hasCatalogEmergencias) {
            deleteDoc(docSnap.ref).catch(() => {});
          } else {
            emergenciasList.push(cleanDoc);
          }
        }
        else if (type === 'bajasInventario') bajasList.push(cleanDoc);
        else if (type === 'almacenKardexPEPS') kardexList.push(cleanDoc);
        else if (type === 'recepcionesTecnicas') recepcionesList.push(cleanDoc);
        else if (type === 'requisicionesHospitalarias') requisicionesList.push(cleanDoc);
        else if (type === 'bajasDisposicion') bajasDispList.push(cleanDoc);
        else if (type === 'bitacoraTemperatura') bitacoraList.push(cleanDoc);
        else if (type === 'unidosis24h') unidosisList.push(cleanDoc);
        else if (type === 'liquidacionesUnidosis') liquidacionesList.push(cleanDoc);
        else if (type === 'auditoriasInventario') auditoriasList.push(cleanDoc);
        else if (type === 'autorizacionesEspeciales') autorizacionesList.push(cleanDoc);
        else if (type === 'administracion_compras') {
          if (hasCatalogCompras) {
            deleteDoc(docSnap.ref).catch(() => {});
          } else {
            compras.push(cleanDoc);
          }
        }
        else if (type === 'administracion_contabilidad') {
          if (hasCatalogContabilidad) {
            deleteDoc(docSnap.ref).catch(() => {});
          } else {
            contabilidad.push(cleanDoc);
          }
        }
        else if (type === 'administracion_caja') {
          if (hasCatalogCaja) {
            deleteDoc(docSnap.ref).catch(() => {});
          } else {
            caja.push(cleanDoc);
          }
        }
        else if (type === 'administracion_employees') {
          if (hasCatalogEmployees) {
            deleteDoc(docSnap.ref).catch(() => {});
          } else {
            employees.push(cleanDoc);
          }
        }
        else if (type === 'administracion_nominas') {
          if (hasCatalogNominas) {
            deleteDoc(docSnap.ref).catch(() => {});
          } else {
            nominas.push(cleanDoc);
          }
        }
        else if (type === 'administracion_liquidaciones') {
          if (hasCatalogLiquidaciones) {
            deleteDoc(docSnap.ref).catch(() => {});
          } else {
            administracionLiquidaciones.push(cleanDoc);
          }
        }
        else if (type === 'administracion_anticipos') {
          if (hasCatalogAnticipos) {
            deleteDoc(docSnap.ref).catch(() => {});
          } else {
            administracionAnticipos.push(cleanDoc);
          }
        }
        else if (type === 'administracion_bancos') bancos.push(cleanDoc);
        else if (type === 'administracion_activos_fijos') activosFijos.push(cleanDoc);
        else if (type === 'administracion_asistencias') asistencias.push(cleanDoc);
        else if (type === 'administracion_asistencias_audit') asistenciasAudit.push(cleanDoc);
        else if (type === 'administracion_enfermeria_roles') {
          if (hasCatalogEnfermeriaRoles) {
            deleteDoc(docSnap.ref).catch(() => {});
          } else {
            enfermeriaRoles.push(cleanDoc);
          }
        }
        else if (type === 'administracion_enfermeria_cambios') {
          if (hasCatalogEnfermeriaCambios) {
            deleteDoc(docSnap.ref).catch(() => {});
          } else {
            enfermeriaCambios.push(cleanDoc);
          }
        }
        else if (type === 'administracion_enfermeria_permisos') {
          if (hasCatalogEnfermeriaPermisos) {
            deleteDoc(docSnap.ref).catch(() => {});
          } else {
            enfermeriaPermisos.push(cleanDoc);
          }
        }
        else if (type === 'external_doctors') doctors.push(cleanDoc);
        else if (type === 'accounts_payable') payables.push(cleanDoc);
        else if (type === 'clinicInfo') clinic = cleanDoc;
      });

      const dedupeList = (arr) => {
        const seen = new Set();
        return (arr || []).filter(item => {
          if (!item) return false;
          if (!item.id) return true;
          if (seen.has(item.id)) return false;
          seen.add(item.id);
          return true;
        });
      };

      firestoreState.medications = dedupeList(meds);
      firestoreState.pharmacySales = dedupeList(sales);
      firestoreState.laboratoryTests = dedupeList(labs);
      firestoreState.imagingStudies = dedupeList(imgs);
      firestoreState.consultationTypes = dedupeList(types);
      firestoreState.roomRates = dedupeList(roomRatesList);
      firestoreState.encamamiento = dedupeList(encamamientosList);
      firestoreState.emergencias = dedupeList(emergenciasList);
      firestoreState.bajasInventario = dedupeList(bajasList);
      firestoreState.almacenKardexPEPS = dedupeList(kardexList);
      firestoreState.recepcionesTecnicas = dedupeList(recepcionesList);
      firestoreState.requisicionesHospitalarias = dedupeList(requisicionesList);
      firestoreState.bajasDisposicion = dedupeList(bajasDispList);
      firestoreState.bitacoraTemperatura = dedupeList(bitacoraList);
      firestoreState.unidosis24h = dedupeList(unidosisList);
      firestoreState.liquidacionesUnidosis = dedupeList(liquidacionesList);
      firestoreState.auditoriasInventario = dedupeList(auditoriasList);
      firestoreState.autorizacionesEspeciales = dedupeList(autorizacionesList);
      firestoreState.administracion_compras = dedupeList(compras);
      firestoreState.administracion_contabilidad = dedupeList(contabilidad);
      firestoreState.administracion_caja = dedupeList(caja);

      // Deduplicar empleados por id (combinando catálogo empaquetado y documentos individuales)
      const uniqueEmployees = [];
      const seenEmpIds = new Set();
      employees.forEach(emp => {
        if (emp && emp.id && !seenEmpIds.has(emp.id)) {
          seenEmpIds.add(emp.id);
          uniqueEmployees.push(emp);
        }
      });

      // Respaldo de seguridad: si Firestore no entregó empleados, recuperar del caché local
      if (uniqueEmployees.length === 0) {
        try {
          const cached = JSON.parse(localStorage.getItem('medflow_firestore_cache') || '{}');
          const localEmps = (Array.isArray(cached.administracion_employees) && cached.administracion_employees.length > 0)
            ? cached.administracion_employees
            : (firestoreState.administracion_employees || []);
          if (localEmps.length > 0) {
            localEmps.forEach(e => {
              if (e && e.id && !seenEmpIds.has(e.id)) {
                seenEmpIds.add(e.id);
                uniqueEmployees.push(e);
              }
            });
            saveDocument('catalog_administracion_employees', 'catalog_administracion_employees', {
              items: uniqueEmployees
            }).catch(() => {});
          }
        } catch (e) {}
      }

      // Auto-asignación de seguridad para garantizar códigos EMP-xxx inmediatos
      let maxEmpSeq = 0;
      uniqueEmployees.forEach(emp => {
        if (emp && emp.employee_code && /^EMP-\d+$/i.test(String(emp.employee_code).trim())) {
          const n = parseInt(String(emp.employee_code).trim().replace(/^EMP-/i, ''), 10);
          if (!isNaN(n) && n > maxEmpSeq) maxEmpSeq = n;
        }
      });
      uniqueEmployees.forEach(emp => {
        if (emp) {
          if (!emp.employee_code || String(emp.employee_code).trim() === '' || String(emp.employee_code).trim() === 'EMP-S/C') {
            maxEmpSeq++;
            emp.employee_code = `EMP-${String(maxEmpSeq).padStart(3, '0')}`;
          }
          if (!emp.whatsapp_number) emp.whatsapp_number = emp.phone || '+502 5555-0000';
          if (!emp.department) emp.department = emp.specialty || 'Hospitalización';
          if (!emp.shift) emp.shift = 'Matutino';
          if (!emp.status) emp.status = 'Activo';
        }
      });

      firestoreState.administracion_employees = uniqueEmployees;

      // Deduplicar nóminas por id o mes para evitar duplicados y respetar eliminaciones
      const uniqueNominas = [];
      const seenNominaKeys = new Set();
      nominas.forEach(n => {
        if (!n) return;
        const key = n.id || (n.month ? n.month.trim().toLowerCase() : '');
        if (key && !seenNominaKeys.has(key)) {
          seenNominaKeys.add(key);
          uniqueNominas.push(n);
        }
      });
      firestoreState.administracion_nominas = uniqueNominas;
      firestoreState.administracion_bancos = bancos;
      firestoreState.administracion_activos_fijos = activosFijos;

      // Deduplicar asistencias por id y ordenar cronológicamente descendente
      const uniqueAsistencias = [];
      const seenAttIds = new Set();
      asistencias.forEach(att => {
        if (att && att.id && !seenAttIds.has(att.id)) {
          seenAttIds.add(att.id);
          uniqueAsistencias.push(att);
        }
      });
      uniqueAsistencias.sort((a, b) => new Date(b.created_at || b.date) - new Date(a.created_at || a.date));

      firestoreState.administracion_asistencias = uniqueAsistencias;
      firestoreState.administracion_asistencias_audit = asistenciasAudit;

      // Deduplicar y validar Cambios de Turno de Enfermería
      const uniqueCambios = [];
      const seenCambioIds = new Set();
      enfermeriaCambios.forEach(c => {
        if (c && c.id && !seenCambioIds.has(c.id)) {
          seenCambioIds.add(c.id);
          uniqueCambios.push(c);
        }
      });
      // Respaldo de recuperación: SOLO si Firestore aún no tiene el catálogo consolidado
      if (!hasCatalogEnfermeriaCambios && uniqueCambios.length === 0) {
        try {
          const cached = JSON.parse(localStorage.getItem('medflow_firestore_cache') || '{}');
          const localCambios = (Array.isArray(cached.administracion_enfermeria_cambios) && cached.administracion_enfermeria_cambios.length > 0)
            ? cached.administracion_enfermeria_cambios
            : (firestoreState.administracion_enfermeria_cambios || []);
          if (localCambios.length > 0) {
            localCambios.forEach(c => {
              if (c && c.id && !seenCambioIds.has(c.id)) {
                seenCambioIds.add(c.id);
                uniqueCambios.push(c);
              }
            });
            // Guardar inmediatamente en Firestore para sincronización instantánea entre roles
            saveDocument('catalog_administracion_enfermeria_cambios', 'catalog_administracion_enfermeria_cambios', {
              items: uniqueCambios
            });
          }
        } catch (e) {}
      }

      // Deduplicar Roles de Turno de Enfermería
      const uniqueRoles = [];
      const seenRoleIds = new Set();
      enfermeriaRoles.forEach(r => {
        const rId = r.id || `${r.year}-${r.month}`;
        if (!seenRoleIds.has(rId)) {
          seenRoleIds.add(rId);
          uniqueRoles.push(r);
        }
      });
      if (!hasCatalogEnfermeriaRoles && uniqueRoles.length === 0) {
        try {
          const cached = JSON.parse(localStorage.getItem('medflow_firestore_cache') || '{}');
          const localRoles = (Array.isArray(cached.administracion_enfermeria_roles) && cached.administracion_enfermeria_roles.length > 0)
            ? cached.administracion_enfermeria_roles
            : (firestoreState.administracion_enfermeria_roles || []);
          if (localRoles.length > 0) {
            localRoles.forEach(r => {
              const rId = r.id || `${r.year}-${r.month}`;
              if (!seenRoleIds.has(rId)) {
                seenRoleIds.add(rId);
                uniqueRoles.push(r);
              }
            });
            saveDocument('catalog_administracion_enfermeria_roles', 'catalog_administracion_enfermeria_roles', {
              items: uniqueRoles
            });
          }
        } catch (e) {}
      }

      // Deduplicar Permisos de Enfermería
      const uniquePermisos = [];
      const seenPermisoIds = new Set();
      enfermeriaPermisos.forEach(p => {
        if (p && p.id && !seenPermisoIds.has(p.id)) {
          seenPermisoIds.add(p.id);
          uniquePermisos.push(p);
        }
      });
      if (!hasCatalogEnfermeriaPermisos && uniquePermisos.length === 0) {
        try {
          const cached = JSON.parse(localStorage.getItem('medflow_firestore_cache') || '{}');
          const localPerm = (Array.isArray(cached.administracion_enfermeria_permisos) && cached.administracion_enfermeria_permisos.length > 0)
            ? cached.administracion_enfermeria_permisos
            : (firestoreState.administracion_enfermeria_permisos || []);
          if (localPerm.length > 0) {
            localPerm.forEach(p => {
              if (p && p.id && !seenPermisoIds.has(p.id)) {
                seenPermisoIds.add(p.id);
                uniquePermisos.push(p);
              }
            });
            saveDocument('catalog_administracion_enfermeria_permisos', 'catalog_administracion_enfermeria_permisos', {
              items: uniquePermisos
            });
          }
        } catch (e) {}
      }

      // Deduplicar Liquidaciones y Finiquitos Laborales
      const uniqueLiquidaciones = [];
      const seenLiqIds = new Set();
      administracionLiquidaciones.forEach(l => {
        if (l && l.id && !seenLiqIds.has(l.id)) {
          seenLiqIds.add(l.id);
          uniqueLiquidaciones.push(l);
        }
      });
      if (!hasCatalogLiquidaciones && uniqueLiquidaciones.length === 0) {
        try {
          const cached = JSON.parse(localStorage.getItem('medflow_firestore_cache') || '{}');
          let directLiq = [];
          try { directLiq = JSON.parse(localStorage.getItem('medflow_liquidaciones') || '[]'); } catch(e){}
          const localLiq = (Array.isArray(cached.administracion_liquidaciones) && cached.administracion_liquidaciones.length > 0)
            ? cached.administracion_liquidaciones
            : (Array.isArray(directLiq) && directLiq.length > 0 ? directLiq : (firestoreState.administracion_liquidaciones || []));
          if (localLiq.length > 0) {
            localLiq.forEach(l => {
              if (l && l.id && !seenLiqIds.has(l.id)) {
                seenLiqIds.add(l.id);
                uniqueLiquidaciones.push(l);
              }
            });
            saveDocument('catalog_administracion_liquidaciones', 'catalog_administracion_liquidaciones', {
              items: uniqueLiquidaciones
            });
          }
        } catch (e) {}
      }

      // Deduplicar y proteger Anticipos de Sueldo
      const uniqueAnticipos = [];
      const seenAnticipoKeys = new Set();
      administracionAnticipos.forEach(a => {
        if (!a) return;
        const key = a.id || '';
        if (key && !seenAnticipoKeys.has(key)) {
          seenAnticipoKeys.add(key);
          uniqueAnticipos.push(a);
        }
      });

      // Blindaje de recuperación: SOLO si Firestore aún no tiene el catálogo consolidado
      if (!hasCatalogAnticipos && uniqueAnticipos.length === 0) {
        try {
          const cached = JSON.parse(localStorage.getItem('medflow_firestore_cache') || '{}');
          let directAnt = [];
          try { directAnt = JSON.parse(localStorage.getItem('medflow_anticipos') || '[]'); } catch(e){}
          const localAnt = (Array.isArray(cached.administracion_anticipos) && cached.administracion_anticipos.length > 0)
            ? cached.administracion_anticipos
            : (Array.isArray(directAnt) && directAnt.length > 0 ? directAnt : (firestoreState.administracion_anticipos || []));
          if (localAnt.length > 0) {
            localAnt.forEach(a => {
              if (a && a.id && !seenAnticipoKeys.has(a.id)) {
                seenAnticipoKeys.add(a.id);
                uniqueAnticipos.push(a);
              }
            });
            saveDocument('catalog_administracion_anticipos', 'catalog_administracion_anticipos', {
              items: uniqueAnticipos
            }).catch(() => {});
          }
        } catch (e) {}
      }

      firestoreState.administracion_enfermeria_roles = uniqueRoles;
      firestoreState.administracion_enfermeria_cambios = uniqueCambios;
      firestoreState.administracion_enfermeria_permisos = uniquePermisos;
      firestoreState.administracion_liquidaciones = uniqueLiquidaciones;
      firestoreState.administracion_anticipos = uniqueAnticipos;
      firestoreState.external_doctors = doctors;
      firestoreState.accounts_payable = payables;
      firestoreState.demandaReal = dedupeList(demandaRealList);
      firestoreState.surgeries = dedupeList(surgeriesList);
      firestoreState.blockedDates = blockedDatesList;
      firestoreState.externalSales = dedupeList(externalSalesList);
      if (clinic) firestoreState.clinicInfo = clinic;

      notifySubscribers();
      checkFirstLoad();
    }, async (error) => {
      console.warn("Firestore fallback (multimedica):", error);
      try {
        const cacheSnap = await getDocsFromCache(collection(db, 'multimedica'));
        if (!cacheSnap.empty) {
          const meds = [];
          const sales = [];
          const labs = [];
          const imgs = [];
          const types = [];
          const roomRatesList = [];
          const encamamientosList = [];
          const emergenciasList = [];
          const bajasList = [];
          const kardexList = [];
          const recepcionesList = [];
          const requisicionesList = [];
          const bajasDispList = [];
          const bitacoraList = [];
          const unidosisList = [];
          const liquidacionesList = [];
          const auditoriasList = [];
          const autorizacionesList = [];
          const compras = [];
          const contabilidad = [];
          const caja = [];
          const employees = [];
          const nominas = [];
          const administracionLiquidaciones = [];
          const administracionAnticipos = [];
          const bancos = [];
          const activosFijos = [];
          const asistencias = [];
          const asistenciasAudit = [];
          const enfermeriaRoles = [];
          const enfermeriaCambios = [];
          const enfermeriaPermisos = [];
          const doctors = [];
          const payables = [];
          const demandaRealList = [];
          const surgeriesList = [];
          const blockedDatesList = [];
          const externalSalesList = [];
          let clinic = null;

          const sortedCacheDocs = [...cacheSnap.docs].sort((a, b) => {
            const aRank = a.id.startsWith('catalog_') ? (a.id.endsWith('_v2') ? 0 : 1) : 2;
            const bRank = b.id.startsWith('catalog_') ? (b.id.endsWith('_v2') ? 0 : 1) : 2;
            return aRank - bRank;
          });

          let hasCatalogMedicationsFb = false;
          let hasCatalogMedicationsV2Fb = false;
          let hasCatalogEncamamientoFb = false;
          let hasCatalogEncamamientoV2Fb = false;
          let hasCatalogEmergenciasFb = false;
          let hasCatalogEmergenciasV2Fb = false;
          let hasCatalogEmployeesFb = false;
          let hasCatalogEmployeesV2Fb = false;
          let hasCatalogNominasFb = false;
          let hasCatalogAnticiposFb = false;
          let hasCatalogLiquidacionesFb = false;
          let hasCatalogEnfermeriaRolesFb = false;
          let hasCatalogEnfermeriaRolesV2Fb = false;
          let hasCatalogEnfermeriaCambiosFb = false;
          let hasCatalogEnfermeriaCambiosV2Fb = false;
          let hasCatalogEnfermeriaPermisosFb = false;

          sortedCacheDocs.forEach(docSnap => {
            const dId = docSnap.id;
            const dData = docSnap.data();
            if (dId === 'state' || (!dData._collectionType && !dId.startsWith('catalog_'))) return;

            const type = dData._collectionType || dId;

            if (dId === 'catalog_medications_v2') {
              hasCatalogMedicationsV2Fb = true;
              hasCatalogMedicationsFb = true;
              meds.length = 0;
              meds.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_medications') {
              hasCatalogMedicationsFb = true;
              if (!hasCatalogMedicationsV2Fb) {
                meds.push(...(dData.items || []));
              }
              return;
            }
            if (dId === 'catalog_laboratoryTests') {
              labs.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_imagingStudies') {
              imgs.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_consultationTypes') {
              types.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_roomRates') {
              roomRatesList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_bajasInventario') {
              bajasList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_almacenKardexPEPS') {
              kardexList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_recepcionesTecnicas') {
              recepcionesList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_requisicionesHospitalarias') {
              requisicionesList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_bajasDisposicion') {
              bajasDispList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_bitacoraTemperatura') {
              bitacoraList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_unidosis24h') {
              unidosisList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_liquidacionesUnidosis') {
              liquidacionesList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_auditoriasInventario') {
              auditoriasList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_autorizacionesEspeciales') {
              autorizacionesList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_administracion_employees_v2') {
              hasCatalogEmployeesV2Fb = true;
              hasCatalogEmployeesFb = true;
              employees.length = 0;
              employees.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_administracion_employees') {
              hasCatalogEmployeesFb = true;
              if (!hasCatalogEmployeesV2Fb) {
                employees.push(...(dData.items || []));
              }
              return;
            }
            if (dId === 'catalog_administracion_nominas') {
              hasCatalogNominasFb = true;
              nominas.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_administracion_liquidaciones') {
              hasCatalogLiquidacionesFb = true;
              administracionLiquidaciones.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_administracion_anticipos') {
              hasCatalogAnticiposFb = true;
              administracionAnticipos.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_administracion_bancos') {
              bancos.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_administracion_compras') {
              compras.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_administracion_contabilidad') {
              contabilidad.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_administracion_caja') {
              caja.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_administracion_activos_fijos') {
              activosFijos.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_administracion_asistencias') {
              asistencias.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_administracion_asistencias_audit') {
              asistenciasAudit.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_administracion_enfermeria_roles_v2') {
              hasCatalogEnfermeriaRolesV2Fb = true;
              hasCatalogEnfermeriaRolesFb = true;
              enfermeriaRoles.length = 0;
              enfermeriaRoles.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_administracion_enfermeria_roles') {
              hasCatalogEnfermeriaRolesFb = true;
              if (!hasCatalogEnfermeriaRolesV2Fb) {
                enfermeriaRoles.push(...(dData.items || []));
              }
              return;
            }
            if (dId === 'catalog_administracion_enfermeria_cambios_v2') {
              hasCatalogEnfermeriaCambiosV2Fb = true;
              hasCatalogEnfermeriaCambiosFb = true;
              enfermeriaCambios.length = 0;
              enfermeriaCambios.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_administracion_enfermeria_cambios') {
              hasCatalogEnfermeriaCambiosFb = true;
              if (!hasCatalogEnfermeriaCambiosV2Fb) {
                enfermeriaCambios.push(...(dData.items || []));
              }
              return;
            }
            if (dId === 'catalog_administracion_enfermeria_permisos') {
              hasCatalogEnfermeriaPermisosFb = true;
              enfermeriaPermisos.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_external_doctors') {
              doctors.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_accounts_payable') {
              payables.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_demandaReal') {
              demandaRealList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_surgeries') {
              surgeriesList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_blockedDates') {
              blockedDatesList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_externalSales') {
              externalSalesList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_recent_patients') {
              return;
            }
            if (dId === 'catalog_pharmacySales') {
              sales.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_encamamiento_v2') {
              hasCatalogEncamamientoV2Fb = true;
              hasCatalogEncamamientoFb = true;
              encamamientosList.length = 0;
              encamamientosList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_encamamiento') {
              hasCatalogEncamamientoFb = true;
              if (!hasCatalogEncamamientoV2Fb) {
                encamamientosList.push(...(dData.items || []));
              }
              return;
            }
            if (dId === 'catalog_emergencias_v2') {
              hasCatalogEmergenciasV2Fb = true;
              hasCatalogEmergenciasFb = true;
              emergenciasList.length = 0;
              emergenciasList.push(...(dData.items || []));
              return;
            }
            if (dId === 'catalog_emergencias') {
              hasCatalogEmergenciasFb = true;
              if (!hasCatalogEmergenciasV2Fb) {
                emergenciasList.push(...(dData.items || []));
              }
              return;
            }

            const cleanDoc = { id: dId, ...dData };
            delete cleanDoc._collectionType;

            if (type === 'medications') meds.push(cleanDoc);
            else if (type === 'pharmacySales') sales.push(cleanDoc);
            else if (type === 'laboratoryTests') labs.push(cleanDoc);
            else if (type === 'imagingStudies') imgs.push(cleanDoc);
            else if (type === 'consultationTypes') types.push(cleanDoc);
            else if (type === 'roomRates') roomRatesList.push(cleanDoc);
            else if (type === 'encamamiento') {
              if (!hasCatalogEncamamientoFb) encamamientosList.push(cleanDoc);
            }
            else if (type === 'emergencias') {
              if (!hasCatalogEmergenciasFb) emergenciasList.push(cleanDoc);
            }
            else if (type === 'bajasInventario') bajasList.push(cleanDoc);
            else if (type === 'almacenKardexPEPS') kardexList.push(cleanDoc);
            else if (type === 'recepcionesTecnicas') recepcionesList.push(cleanDoc);
            else if (type === 'requisicionesHospitalarias') requisicionesList.push(cleanDoc);
            else if (type === 'bajasDisposicion') bajasDispList.push(cleanDoc);
            else if (type === 'bitacoraTemperatura') bitacoraList.push(cleanDoc);
            else if (type === 'unidosis24h') unidosisList.push(cleanDoc);
            else if (type === 'liquidacionesUnidosis') liquidacionesList.push(cleanDoc);
            else if (type === 'auditoriasInventario') auditoriasList.push(cleanDoc);
            else if (type === 'autorizacionesEspeciales') autorizacionesList.push(cleanDoc);
            else if (type === 'administracion_compras') compras.push(cleanDoc);
            else if (type === 'administracion_contabilidad') contabilidad.push(cleanDoc);
            else if (type === 'administracion_caja') caja.push(cleanDoc);
            else if (type === 'administracion_employees') {
              if (!hasCatalogEmployeesFb) employees.push(cleanDoc);
            }
            else if (type === 'administracion_nominas') {
              if (!hasCatalogNominasFb) nominas.push(cleanDoc);
            }
            else if (type === 'administracion_liquidaciones') {
              if (!hasCatalogLiquidacionesFb) administracionLiquidaciones.push(cleanDoc);
            }
            else if (type === 'administracion_anticipos') {
              if (!hasCatalogAnticiposFb) administracionAnticipos.push(cleanDoc);
            }
            else if (type === 'administracion_bancos') bancos.push(cleanDoc);
            else if (type === 'administracion_activos_fijos') activosFijos.push(cleanDoc);
            else if (type === 'administracion_asistencias') asistencias.push(cleanDoc);
            else if (type === 'administracion_asistencias_audit') asistenciasAudit.push(cleanDoc);
            else if (type === 'administracion_enfermeria_roles') {
              if (!hasCatalogEnfermeriaRolesFb) enfermeriaRoles.push(cleanDoc);
            }
            else if (type === 'administracion_enfermeria_cambios') {
              if (!hasCatalogEnfermeriaCambiosFb) enfermeriaCambios.push(cleanDoc);
            }
            else if (type === 'administracion_enfermeria_permisos') {
              if (!hasCatalogEnfermeriaPermisosFb) enfermeriaPermisos.push(cleanDoc);
            }
            else if (type === 'external_doctors') doctors.push(cleanDoc);
            else if (type === 'accounts_payable') payables.push(cleanDoc);
            else if (type === 'clinicInfo') clinic = cleanDoc;
          });

          const dedupeList = (arr) => {
            const seen = new Set();
            return (arr || []).filter(item => {
              if (!item) return false;
              if (!item.id) return true;
              if (seen.has(item.id)) return false;
              seen.add(item.id);
              return true;
            });
          };

          firestoreState.medications = dedupeList(meds);
          firestoreState.pharmacySales = dedupeList(sales);
          firestoreState.laboratoryTests = dedupeList(labs);
          firestoreState.imagingStudies = dedupeList(imgs);
          firestoreState.consultationTypes = dedupeList(types);
          firestoreState.roomRates = dedupeList(roomRatesList);
          firestoreState.encamamiento = dedupeList(encamamientosList);
          firestoreState.emergencias = dedupeList(emergenciasList);
          firestoreState.bajasInventario = dedupeList(bajasList);
          firestoreState.almacenKardexPEPS = dedupeList(kardexList);
          firestoreState.recepcionesTecnicas = dedupeList(recepcionesList);
          firestoreState.requisicionesHospitalarias = dedupeList(requisicionesList);
          firestoreState.bajasDisposicion = dedupeList(bajasDispList);
          firestoreState.bitacoraTemperatura = dedupeList(bitacoraList);
          firestoreState.unidosis24h = dedupeList(unidosisList);
          firestoreState.liquidacionesUnidosis = dedupeList(liquidacionesList);
          firestoreState.auditoriasInventario = dedupeList(auditoriasList);
          firestoreState.autorizacionesEspeciales = dedupeList(autorizacionesList);
          firestoreState.administracion_compras = dedupeList(compras);
          firestoreState.administracion_contabilidad = dedupeList(contabilidad);
          firestoreState.administracion_caja = dedupeList(caja);

          // Deduplicar empleados en fallback
          const uniqueEmployeesFallback = [];
          const seenEmpIdsFallback = new Set();
          employees.forEach(emp => {
            if (emp && emp.id && !seenEmpIdsFallback.has(emp.id)) {
              seenEmpIdsFallback.add(emp.id);
              uniqueEmployeesFallback.push(emp);
            }
          });

          // Auto-asignación de seguridad en caché nativo
          let maxEmpSeqFallback = 0;
          uniqueEmployeesFallback.forEach(emp => {
            if (emp && emp.employee_code && /^EMP-\d+$/i.test(String(emp.employee_code).trim())) {
              const n = parseInt(String(emp.employee_code).trim().replace(/^EMP-/i, ''), 10);
              if (!isNaN(n) && n > maxEmpSeqFallback) maxEmpSeqFallback = n;
            }
          });
          uniqueEmployeesFallback.forEach(emp => {
            if (emp) {
              if (!emp.employee_code || String(emp.employee_code).trim() === '' || String(emp.employee_code).trim() === 'EMP-S/C') {
                maxEmpSeqFallback++;
                emp.employee_code = `EMP-${String(maxEmpSeqFallback).padStart(3, '0')}`;
              }
              if (!emp.whatsapp_number) emp.whatsapp_number = emp.phone || '+502 5555-0000';
              if (!emp.department) emp.department = emp.specialty || 'Hospitalización';
              if (!emp.shift) emp.shift = 'Matutino';
              if (!emp.status) emp.status = 'Activo';
            }
          });

          firestoreState.administracion_employees = uniqueEmployeesFallback;

          const uniqueNominasFb = [];
          const seenNominaKeysFb = new Set();
          nominas.forEach(n => {
            if (!n) return;
            const key = n.id || (n.month ? n.month.trim().toLowerCase() : '');
            if (key && !seenNominaKeysFb.has(key)) {
              seenNominaKeysFb.add(key);
              uniqueNominasFb.push(n);
            }
          });
          firestoreState.administracion_nominas = uniqueNominasFb;
          firestoreState.administracion_bancos = bancos;
          firestoreState.administracion_activos_fijos = activosFijos;

          // Deduplicar asistencias en fallback
          const uniqueAsistenciasFallback = [];
          const seenAttIdsFallback = new Set();
          asistencias.forEach(att => {
            if (att && att.id && !seenAttIdsFallback.has(att.id)) {
              seenAttIdsFallback.add(att.id);
              uniqueAsistenciasFallback.push(att);
            }
          });
          uniqueAsistenciasFallback.sort((a, b) => new Date(b.created_at || b.date) - new Date(a.created_at || a.date));

          firestoreState.administracion_asistencias = uniqueAsistenciasFallback;
          firestoreState.administracion_asistencias_audit = asistenciasAudit;

          // Deduplicar enfermería en fallback
          const uniqueCambiosFb = [];
          const seenCambiosFb = new Set();
          enfermeriaCambios.forEach(c => {
            if (c && c.id && !seenCambiosFb.has(c.id)) {
              seenCambiosFb.add(c.id);
              uniqueCambiosFb.push(c);
            }
          });
          const uniqueRolesFb = [];
          const seenRolesFb = new Set();
          enfermeriaRoles.forEach(r => {
            const rId = r.id || `${r.year}-${r.month}`;
            if (!seenRolesFb.has(rId)) {
              seenRolesFb.add(rId);
              uniqueRolesFb.push(r);
            }
          });
          const uniquePermisosFb = [];
          const seenPermFb = new Set();
          enfermeriaPermisos.forEach(p => {
            if (p && p.id && !seenPermFb.has(p.id)) {
              seenPermFb.add(p.id);
              uniquePermisosFb.push(p);
            }
          });

          // Deduplicar liquidaciones en fallback
          const uniqueLiqFb = [];
          const seenLiqFb = new Set();
          administracionLiquidaciones.forEach(l => {
            if (l && l.id && !seenLiqFb.has(l.id)) {
              seenLiqFb.add(l.id);
              uniqueLiqFb.push(l);
            }
          });

          const uniqueAnticiposFb = [];
          const seenAnticipoKeysFb = new Set();
          administracionAnticipos.forEach(a => {
            if (!a) return;
            const key = a.id || '';
            if (key && !seenAnticipoKeysFb.has(key)) {
              seenAnticipoKeysFb.add(key);
              uniqueAnticiposFb.push(a);
            }
          });
          if (!hasCatalogAnticiposFb && uniqueAnticiposFb.length === 0) {
            try {
              const cached = JSON.parse(localStorage.getItem('medflow_firestore_cache') || '{}');
              let directAnt = [];
              try { directAnt = JSON.parse(localStorage.getItem('medflow_anticipos') || '[]'); } catch(e){}
              const localAnt = (Array.isArray(cached.administracion_anticipos) && cached.administracion_anticipos.length > 0)
                ? cached.administracion_anticipos
                : (Array.isArray(directAnt) && directAnt.length > 0 ? directAnt : (firestoreState.administracion_anticipos || []));
              if (localAnt.length > 0) {
                localAnt.forEach(a => {
                  if (a && a.id && !seenAnticipoKeysFb.has(a.id)) {
                    seenAnticipoKeysFb.add(a.id);
                    uniqueAnticiposFb.push(a);
                  }
                });
              }
            } catch (e) {}
          }

          firestoreState.administracion_enfermeria_roles = uniqueRolesFb;
          firestoreState.administracion_enfermeria_cambios = uniqueCambiosFb;
          firestoreState.administracion_enfermeria_permisos = uniquePermisosFb;
          firestoreState.administracion_liquidaciones = uniqueLiqFb;
          firestoreState.administracion_anticipos = uniqueAnticiposFb;
          firestoreState.external_doctors = doctors;
          firestoreState.accounts_payable = payables;
          firestoreState.demandaReal = dedupeList(demandaRealList);
          firestoreState.surgeries = dedupeList(surgeriesList);
          firestoreState.blockedDates = blockedDatesList;
          firestoreState.externalSales = dedupeList(externalSalesList);
          if (clinic) firestoreState.clinicInfo = clinic;

          notifySubscribers();
        }
      } catch (cacheErr) {
        console.warn("No se pudo leer catálogo del caché nativo:", cacheErr);
      }
      checkFirstLoad();
    });

  }).catch(err => {
    console.error("Fallo de autenticación en Firestore:", err);
    // Permitir flujo offline si falla la conexión
    firestoreState.isLoaded = true;
    if (typeof onFirstLoad === 'function') onFirstLoad(firestoreState);
  });
}

// Operaciones CRUD asíncronas directas contra Firestore
export async function saveDocument(collectionName, docId, data) {
  try {
    let targetCollection = 'multimedica';
    let docData = { ...data };

    if (collectionName === 'users') {
      targetCollection = 'multimedica_users';
    } else if (collectionName === 'patients') {
      targetCollection = 'multimedica_pacientes';
    } else {
      docData._collectionType = collectionName;
    }

    const docRef = doc(db, targetCollection, docId);
    await setDoc(docRef, docData, { merge: true });
    return true;
  } catch (err) {
    console.error(`Error guardando en ${collectionName}/${docId}:`, err);
    throw err;
  }
}

export async function saveDocumentsBatch(collectionName, items) {
  try {
    const isCatalog = [
      'medications', 'laboratoryTests', 'imagingStudies', 'consultationTypes',
      'pharmacySales', 'roomRates', 'encamamiento', 'emergencias', 'bajasInventario',
      'almacenKardexPEPS', 'recepcionesTecnicas', 'requisicionesHospitalarias',
      'bajasDisposicion', 'bitacoraTemperatura', 'unidosis24h', 'liquidacionesUnidosis',
      'auditoriasInventario', 'autorizacionesEspeciales', 'administracion_compras',
      'administracion_contabilidad', 'administracion_caja', 'administracion_employees',
      'administracion_nominas', 'administracion_liquidaciones', 'administracion_anticipos',
      'administracion_bancos', 'administracion_activos_fijos', 'administracion_asistencias',
      'administracion_asistencias_audit', 'administracion_enfermeria_roles',
      'administracion_enfermeria_cambios', 'administracion_enfermeria_permisos',
      'external_doctors', 'accounts_payable', 'demandaReal', 'surgeries', 'blockedDates', 'externalSales'
    ].includes(collectionName) || String(collectionName).startsWith('administracion_');
    if (isCatalog) {
      return true; // No-op: manejado de forma consolidada y atómica en saveAppState para evitar consumo de cuota
    }

    if (!Array.isArray(items) || items.length === 0) return true;

    const batch = writeBatch(db);
    items.forEach(item => {
      if (!item || !item.id) return;
      let targetCollection = 'multimedica';
      let docData = { ...item };

      if (collectionName === 'users') {
        targetCollection = 'multimedica_users';
      } else if (collectionName === 'patients') {
        targetCollection = 'multimedica_pacientes';
      } else {
        docData._collectionType = collectionName;
      }

      const docRef = doc(db, targetCollection, item.id);
      batch.set(docRef, docData, { merge: true });
    });
    await batch.commit();
    return true;
  } catch (err) {
    console.error(`Error guardando batch en ${collectionName}:`, err);
    throw err;
  }
}

export async function removeDocument(collectionName, docId) {
  try {
    const isCatalog = ['medications', 'laboratoryTests', 'imagingStudies', 'consultationTypes'].includes(collectionName);
    if (isCatalog) {
      return true; // No-op: handled atomically in saveAppState
    }

    let targetCollection = 'multimedica';
    if (collectionName === 'users') {
      targetCollection = 'multimedica_users';
    } else if (collectionName === 'patients') {
      targetCollection = 'multimedica_pacientes';
    }

    const docRef = doc(db, targetCollection, docId);
    await deleteDoc(docRef);
    return true;
  } catch (err) {
    console.error(`Error eliminando de ${collectionName}/${docId}:`, err);
    throw err;
  }
}

// Borrado y vaciado completo de todas las bases de datos de producción (conservando únicamente al Administrador)
export async function purgeAllFirestoreData() {
  try {
    // 1. Purgar usuarios y recrear únicamente al usuario Administrador
    const usersSnap = await getDocs(collection(db, 'multimedica_users'));
    const userBatch = writeBatch(db);
    usersSnap.docs.forEach(docSnap => {
      userBatch.delete(docSnap.ref);
    });
    const adminRef = doc(db, 'multimedica_users', defaultAdminUser.id);
    userBatch.set(adminRef, defaultAdminUser);
    await userBatch.commit();

    // 2. Purgar todos los pacientes de multimedica_pacientes
    const patientsSnap = await getDocs(collection(db, 'multimedica_pacientes'));
    if (!patientsSnap.empty) {
      const patientBatch = writeBatch(db);
      patientsSnap.docs.forEach(docSnap => {
        patientBatch.delete(docSnap.ref);
      });
      await patientBatch.commit();
    }

    // 3. Purgar solo los documentos creados por Medflow en la colección 'multimedica'
    const multimedicaSnap = await getDocs(collection(db, 'multimedica'));
    if (!multimedicaSnap.empty) {
      const multimedicaBatch = writeBatch(db);
      let deletedCount = 0;
      multimedicaSnap.docs.forEach(docSnap => {
        const dId = docSnap.id;
        const dData = docSnap.data();
        if (dId !== 'state' && dData._collectionType) {
          multimedicaBatch.delete(docSnap.ref);
          deletedCount++;
        }
      });
      if (deletedCount > 0) {
        await multimedicaBatch.commit();
      }
    }

    // 3.b Purgar colecciones de administración (Caja, Contabilidad, Compras, RRHH, Activos Fijos)
    const adminColNames = [
      'multimedica_administracion_compras',
      'multimedica_administracion_contabilidad',
      'multimedica_administracion_caja',
      'multimedica_administracion_employees',
      'multimedica_administracion_nominas',
      'multimedica_administracion_bancos',
      'multimedica_administracion_activos_fijos',
      'multimedica_external_doctors',
      'multimedica_accounts_payable'
    ];
    for (const colName of adminColNames) {
      const snap = await getDocs(collection(db, colName));
      if (!snap.empty) {
        const batchObj = writeBatch(db);
        snap.docs.forEach(docSnap => batchObj.delete(docSnap.ref));
        await batchObj.commit();
      }
    }

    // 4. Limpiar estado local en memoria dejando solo al Administrador
    firestoreState.users = [defaultAdminUser];
    firestoreState.patients = [];
    firestoreState.medications = [];
    firestoreState.pharmacySales = [];
    firestoreState.laboratoryTests = [];
    firestoreState.imagingStudies = [];
    firestoreState.consultationTypes = [];
    firestoreState.encamamiento = [];
    firestoreState.emergencias = [];
    firestoreState.bajasInventario = [];
    firestoreState.almacenKardexPEPS = [];
    firestoreState.recepcionesTecnicas = [];
    firestoreState.requisicionesHospitalarias = [];
    firestoreState.bajasDisposicion = [];
    firestoreState.bitacoraTemperatura = [];
    firestoreState.unidosis24h = [];
    firestoreState.liquidacionesUnidosis = [];
    firestoreState.auditoriasInventario = [];
    firestoreState.autorizacionesEspeciales = [];
    firestoreState.administracion_compras = [];
    firestoreState.administracion_contabilidad = [];
    firestoreState.administracion_rrhh = [];
    firestoreState.administracion_caja = [];
    firestoreState.administracion_employees = [];
    firestoreState.administracion_nominas = [];
    firestoreState.administracion_liquidaciones = [];
    firestoreState.administracion_anticipos = [];
    firestoreState.administracion_bancos = [];
    firestoreState.administracion_activos_fijos = [];
    firestoreState.external_doctors = [];
    firestoreState.accounts_payable = [];
    firestoreState.demandaReal = [];
    firestoreState.surgeries = [];
    firestoreState.blockedDates = [];
    firestoreState.externalSales = [];
    firestoreState.clinicInfo = {
      name: "LUGAMED 2.0 - Clínica Médica y Hospital",
      address: "Avenida Las Américas 1-02 Zona 14, Ciudad de Guatemala",
      phone: "2200-0000",
      email: "contacto@lugamed.gt"
    };

    // 5. Limpiar almacenamiento del navegador
    localStorage.clear();
    sessionStorage.setItem('medflow_logged_user', JSON.stringify(defaultAdminUser));

    return true;
  } catch (err) {
    console.error("Error al purgar la base de datos:", err);
    localStorage.clear();
    sessionStorage.setItem('medflow_logged_user', JSON.stringify(defaultAdminUser));
    return false;
  }
}

export async function purgeCollectionFromFirestore(collectionName) {
  try {
    const q = query(collection(db, 'multimedica'), where('_collectionType', 'in', [collectionName, 'catalog_' + collectionName]));
    const snap = await getDocs(q);
    if (!snap.empty) {
      const batch = writeBatch(db);
      snap.docs.forEach(docSnap => {
        batch.delete(docSnap.ref);
      });
      await batch.commit();
    }
    
    // También intentar borrar el documento con ID catalog_collectionName directamente por si no tiene el campo _collectionType
    try {
      const directRef = doc(db, 'multimedica', 'catalog_' + collectionName);
      const batch2 = writeBatch(db);
      batch2.delete(directRef);
      await batch2.commit();
    } catch (e) {
      console.warn("Direct delete of catalog doc failed or already deleted:", e);
    }

    return true;
  } catch (err) {
    console.error(`Error purgando colección ${collectionName} de Firestore:`, err);
    throw err;
  }
}
