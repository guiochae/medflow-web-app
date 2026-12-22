// src/modules/consulta.js
import { getAppState, saveAppState, getActivePatientId, setActivePatientId } from '../main.js';
import { savePatientToFirestore, sortPatientsByNewestFirst } from '../firebase.js';
import { searchDiagnosticSuggestions } from '../data/cie10.js';
import { openDocumentViewerModal } from './laboratorio.js';
import logoUrl from '../assets/logo.jpg';

function isCurrentUserAdmin() {
  const loggedUser = sessionStorage.getItem('medflow_logged_user');
  if (!loggedUser) {
    console.warn("[isCurrentUserAdmin] No user logged in sessionStorage.");
    return false;
  }
  try {
    const userObj = JSON.parse(loggedUser);
    const roleLower = String(userObj.role || '').toLowerCase();
    const nameLower = String(userObj.name || '').toLowerCase();
    
    // Es admin si su rol contiene 'admin' o 'administrador' y NO contiene 'medico'/'médico', 
    // o si el nombre del usuario contiene 'admin' o 'administrador'
    const isAdmin = ((roleLower.includes('administrador') || roleLower.includes('admin')) && 
                     !roleLower.includes('medico') && 
                     !roleLower.includes('médico')) ||
                    nameLower.includes('administrador') || 
                    nameLower.includes('admin');
    
    console.log("[isCurrentUserAdmin] Debug details:", { role: userObj.role, name: userObj.name, isAdmin });
    return isAdmin;
  } catch (e) {
    console.error("[isCurrentUserAdmin] Error parsing logged user:", e);
    return false;
  }
}

export function normalizeDoctorName(name) {
  if (!name) return '';
  return String(name)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/^(dr\.|dra\.|lic\.|médico|medico)\s+/g, '')
    .trim();
}

export function isPatientAccessibleByDoctor(patient, currentUser) {
  if (!currentUser || !patient) return true;
  // Todos los médicos tienen acceso expedito a cualquier paciente para consulta y prescripción
  return true;
}

// Reconciliación y recuperación automática de consultas registradas hoy o previamente
export function reconcileAndRecoverConsultations(state) {
  if (!state || !Array.isArray(state.patients)) return false;
  let hasRecoveries = false;

  state.patients.forEach(patient => {
    if (!patient) return;
    const consultations = Array.isArray(patient.consultations) ? patient.consultations : [];
    const billingHistory = Array.isArray(patient.billingHistory) ? patient.billingHistory : [];
    const prescriptions = Array.isArray(patient.prescriptions) ? patient.prescriptions : [];
    if (billingHistory.length === 0 && prescriptions.length === 0) return;

    // 1. Recuperar consultas a partir de patient.billingHistory
    billingHistory.forEach(bill => {
      if (!bill) return;
      const concept = String(bill.concept || '');
      const details = Array.isArray(bill.details) ? bill.details : [];
      const isConsultationBill = 
        concept.toLowerCase().includes('consulta') || 
        details.some(d => {
          const desc = String(d.description || '').toLowerCase();
          return desc.includes('honorarios de consulta') || desc.includes('consulta médica') || desc.includes('consulta medica');
        });

      if (isConsultationBill) {
        let extractedSpecialty = 'Medicina General';
        let extractedDoctor = patient.assignedDoctorName || 'Médico Tratante';

        const matchFull = concept.match(/Consulta\s+M[eé]dica\s*-\s*([^(]+)(?:\(([^)]+)\))?/i);
        if (matchFull) {
          if (matchFull[1]) extractedSpecialty = matchFull[1].trim();
          if (matchFull[2]) extractedDoctor = matchFull[2].trim();
        } else {
          const matchDocOnly = concept.match(/\(([^)]+)\)/);
          if (matchDocOnly) extractedDoctor = matchDocOnly[1].trim();
        }

        const billDateStr = (bill.date || '').substring(0, 10);
        const alreadyExists = consultations.some(c => {
          const cDateStr = (c.date || '').substring(0, 10);
          const cId = String(c.id || '');
          const bId = String(bill.id || '');
          if (c.billId === bill.id) return true;
          if (cId === ('c-' + bId.replace('FAC-', ''))) return true;
          if (billDateStr && cDateStr === billDateStr) {
            if (c.doctor === extractedDoctor || c.clinicalDiagnosis === bill.diagnosis || normalizeDoctorName(c.doctor) === normalizeDoctorName(extractedDoctor)) {
              return true;
            }
          }
          return false;
        });

        if (!alreadyExists) {
          const labs = [];
          const imaging = [];
          const treatments = [];
          const procedures = [];
          let fee = 0;

          details.forEach(d => {
            const desc = String(d.description || '');
            const amt = parseFloat(d.amount) || 0;
            if (desc.toLowerCase().includes('honorarios')) {
              fee += amt;
            } else if (desc.toLowerCase().includes('examen de laboratorio:')) {
              labs.push(desc.replace(/Examen de Laboratorio:\s*/i, '').trim());
            } else if (desc.toLowerCase().includes('estudio de imagenolog[ií]a:')) {
              imaging.push(desc.replace(/Estudio de Imagenolog[ií]a:\s*/i, '').trim());
            } else if (desc.toLowerCase().includes('medicamento prescrito:')) {
              treatments.push({
                name: desc.replace(/Medicamento Prescrito:\s*/i, '').trim(),
                presentation: 'Tabletas',
                quantity: '1',
                dosage: 'Tomar según indicaciones',
                duration: 'N/A'
              });
            } else if (desc.toLowerCase().includes('procedimiento en consulta:')) {
              procedures.push({
                id: 'proc-rec-' + Date.now() + '-' + Math.random().toString(36).substr(2, 4),
                name: desc.replace(/Procedimiento en Consulta:\s*/i, '').trim(),
                cost: amt,
                notes: 'Recuperado de facturación'
              });
            }
          });

          // Cruzar con recetas del mismo día para enriquecer tratamientos
          const matchingRx = prescriptions.find(rx => {
            const rxDateStr = (rx.date || '').substring(0, 10);
            return rxDateStr === billDateStr;
          });

          if (matchingRx && Array.isArray(matchingRx.medicines) && matchingRx.medicines.length > 0) {
            matchingRx.medicines.forEach(med => {
              if (!treatments.some(t => t.name === med.name)) {
                treatments.push(med);
              }
            });
            if (matchingRx.doctorName && (!extractedDoctor || extractedDoctor === 'Médico Tratante')) {
              extractedDoctor = matchingRx.doctorName;
            }
          }

          const diagText = bill.diagnosis && bill.diagnosis !== 'Ninguno' ? bill.diagnosis : 'Consulta Médica';
          const reconstructedConsultation = {
            id: 'c-' + (bill.id ? bill.id.replace('FAC-', '') : Date.now()),
            billId: bill.id,
            date: bill.date || new Date().toISOString(),
            specialty: extractedSpecialty,
            doctor: extractedDoctor,
            reason: `Consulta médica - ${extractedSpecialty}`,
            symptoms: 'Evaluación y diagnóstico médico registrado.',
            clinicalDiagnosis: diagText,
            referral: null,
            diagnoses: [{ code: 'Z00.0', description: diagText }],
            diagnosisCodes: ['Z00.0'],
            diagnosisNames: [diagText],
            acceptedStudies: {
              labs,
              imaging
            },
            acceptedTreatments: treatments,
            procedures,
            fee: fee > 0 ? fee : (parseFloat(bill.total) || 200),
            gyoData: null,
            recovered: true
          };

          if (!Array.isArray(patient.consultations)) patient.consultations = consultations;
          patient.consultations.unshift(reconstructedConsultation);
          hasRecoveries = true;
          console.log(`[Reconciliación] Se recuperó consulta médica para paciente ${patient.name} (${patient.id}) a partir de factura ${bill.id}`);
        }
      }
    });

    // 2. Recuperar consultas a partir de patient.prescriptions si no hay consulta registrada en ese día
    prescriptions.forEach(rx => {
      if (!rx) return;
      const rxDateStr = (rx.date || '').substring(0, 10);
      const alreadyHasConsultation = consultations.some(c => {
        const cDateStr = (c.date || '').substring(0, 10);
        return cDateStr === rxDateStr;
      });

      if (!alreadyHasConsultation && rxDateStr) {
        const reconstructedFromRx = {
          id: 'c-rx-' + (rx.id ? rx.id.replace('r-', '') : Date.now()),
          date: rx.date || new Date().toISOString(),
          specialty: 'Medicina General',
          doctor: rx.doctorName || patient.assignedDoctorName || 'Médico Tratante',
          reason: rx.indications || 'Emisión de receta médica',
          symptoms: 'Evaluación y prescripción farmacológica.',
          clinicalDiagnosis: 'Consulta Médica y Prescripción',
          referral: null,
          diagnoses: [{ code: 'Z00.0', description: 'Examen médico y tratamiento' }],
          diagnosisCodes: ['Z00.0'],
          diagnosisNames: ['Examen médico y tratamiento'],
          acceptedStudies: { labs: [], imaging: [] },
          acceptedTreatments: Array.isArray(rx.medicines) ? [...rx.medicines] : [],
          procedures: [],
          fee: 0,
          gyoData: null,
          recovered: true
        };
        if (!Array.isArray(patient.consultations)) patient.consultations = consultations;
        patient.consultations.unshift(reconstructedFromRx);
        hasRecoveries = true;
        console.log(`[Reconciliación] Se recuperó consulta médica para paciente ${patient.name} (${patient.id}) a partir de receta ${rx.id}`);
      }
    });
  });

  return hasRecoveries;
}

function getBMICategory(bmi) {
  const val = parseFloat(bmi);
  if (isNaN(val)) return '';
  if (val < 18.5) return 'Bajo peso';
  if (val < 25) return 'Peso normal';
  if (val < 30) return 'Sobrepeso';
  return 'Obesidad';
}

function getPatientVitalsHeaderHtml(patient) {
  if (!patient) return '';
  const latestVitals = patient.vitalSigns && patient.vitalSigns.length > 0 ? patient.vitalSigns[0] : null;
  const ageDt = patient.birthDate ? new Date(patient.birthDate) : null;
  let ageText = 'N/D';
  if (ageDt) {
    const ageDiffMs = Date.now() - ageDt.getTime();
    const ageDate = new Date(ageDiffMs);
    ageText = `${Math.abs(ageDate.getUTCFullYear() - 1970)} años`;
  }
  
  let vitalsGridHtml = `
    <div style="grid-column: 1 / -1; color: var(--text-muted); font-size: 0.85rem; text-align: center; padding: 0.5rem;">
      ⚠️ No se han registrado signos vitales ni datos antropométricos para este paciente en Preconsulta.
    </div>
  `;
  
  const curPriority = patient.priority || (latestVitals && latestVitals.priority) || 'Normal';
  let priorityBadge = '';
  if (curPriority.toUpperCase().includes('EMERGENCIA') || curPriority.toUpperCase().includes('CRITICA')) {
    priorityBadge = `<span style="background: #ef4444; color: #fff; font-size: 0.75rem; font-weight: 700; padding: 2px 8px; border-radius: 9999px; margin-left: 8px; box-shadow: 0 0 8px rgba(239, 68, 68, 0.4);">🚨 EMERGENCIA</span>`;
  } else if (curPriority.toUpperCase().includes('URGENCIA') || curPriority.toUpperCase().includes('MODERADA')) {
    priorityBadge = `<span style="background: #f59e0b; color: #1e293b; font-size: 0.75rem; font-weight: 700; padding: 2px 8px; border-radius: 9999px; margin-left: 8px;">⚠️ URGENCIA</span>`;
  } else {
    priorityBadge = `<span style="background: rgba(16, 185, 129, 0.15); color: #10b981; border: 1px solid rgba(16, 185, 129, 0.3); font-size: 0.75rem; font-weight: 600; padding: 2px 8px; border-radius: 9999px; margin-left: 8px;">🟢 Normal</span>`;
  }

  if (latestVitals) {
    vitalsGridHtml = `
      <div style="background: ${curPriority.toUpperCase().includes('EMERGENCIA') ? 'rgba(239, 68, 68, 0.15)' : (curPriority.toUpperCase().includes('URGENCIA') ? 'rgba(245, 158, 11, 0.15)' : 'rgba(16, 185, 129, 0.08)')}; border: 1px solid ${curPriority.toUpperCase().includes('EMERGENCIA') ? '#ef4444' : (curPriority.toUpperCase().includes('URGENCIA') ? '#f59e0b' : 'rgba(16, 185, 129, 0.3)')}; padding: 8px 12px; border-radius: var(--radius-sm); text-align: center;">
        <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">Prioridad Triaje</div>
        <div style="font-size: 1.05rem; font-weight: bold; color: ${curPriority.toUpperCase().includes('EMERGENCIA') ? '#ef4444' : (curPriority.toUpperCase().includes('URGENCIA') ? '#f59e0b' : '#10b981')}; margin-top: 2px;">
          ${curPriority.toUpperCase().includes('EMERGENCIA') ? '🚨 Emergencia' : (curPriority.toUpperCase().includes('URGENCIA') ? '⚠️ Urgencia' : '🟢 Normal')}
        </div>
      </div>
      <div style="background: rgba(0, 242, 254, 0.05); border: 1px solid rgba(0, 242, 254, 0.15); padding: 8px 12px; border-radius: var(--radius-sm); text-align: center;">
        <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">Presión Arterial</div>
        <div style="font-size: 1.1rem; font-weight: bold; color: var(--accent-primary); margin-top: 2px;">💓 ${latestVitals.bp_systolic}/${latestVitals.bp_diastolic} <span style="font-size: 0.7rem; font-weight: normal; color: var(--text-muted);">mmHg</span></div>
      </div>
      <div style="background: rgba(0, 242, 254, 0.05); border: 1px solid rgba(0, 242, 254, 0.15); padding: 8px 12px; border-radius: var(--radius-sm); text-align: center;">
        <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">Temperatura</div>
        <div style="font-size: 1.1rem; font-weight: bold; color: var(--accent-primary); margin-top: 2px;">🌡️ ${latestVitals.temp} <span style="font-size: 0.7rem; font-weight: normal; color: var(--text-muted);">°C</span></div>
      </div>
      <div style="background: rgba(0, 242, 254, 0.05); border: 1px solid rgba(0, 242, 254, 0.15); padding: 8px 12px; border-radius: var(--radius-sm); text-align: center;">
        <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">Frec. Cardíaca</div>
        <div style="font-size: 1.1rem; font-weight: bold; color: var(--accent-primary); margin-top: 2px;">🫀 ${latestVitals.heart_rate} <span style="font-size: 0.7rem; font-weight: normal; color: var(--text-muted);">lpm</span></div>
      </div>
      <div style="background: rgba(0, 242, 254, 0.05); border: 1px solid rgba(0, 242, 254, 0.15); padding: 8px 12px; border-radius: var(--radius-sm); text-align: center;">
        <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">Saturación O₂</div>
        <div style="font-size: 1.1rem; font-weight: bold; color: var(--accent-primary); margin-top: 2px;">💨 ${latestVitals.oxygen} <span style="font-size: 0.7rem; font-weight: normal; color: var(--text-muted);">%</span></div>
      </div>
      <div style="background: rgba(0, 242, 254, 0.05); border: 1px solid rgba(0, 242, 254, 0.15); padding: 8px 12px; border-radius: var(--radius-sm); text-align: center; font-size: 0.85rem;">
        <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">Antropometría</div>
        <div style="margin-top: 2px; line-height: 1.2;">
          ⚖️ Peso: <strong>${latestVitals.weight} kg</strong><br>
          📏 Talla: <strong>${latestVitals.height} m</strong>
        </div>
      </div>
      <div style="background: rgba(0, 242, 254, 0.05); border: 1px solid rgba(0, 242, 254, 0.15); padding: 8px 12px; border-radius: var(--radius-sm); text-align: center; display: flex; flex-direction: column; justify-content: center; align-items: center;">
        <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase;">IMC</div>
        <div style="font-size: 1.1rem; font-weight: bold; color: var(--accent-primary); margin-top: 2px;">📊 ${latestVitals.bmi}</div>
        <div style="font-size: 0.7rem; color: var(--accent-secondary); font-weight: 600;">${getBMICategory(latestVitals.bmi)}</div>
      </div>
      ${latestVitals.glucose !== undefined && latestVitals.glucose !== null && latestVitals.glucose !== '' ? `
        <div style="grid-column: span 2; background: rgba(168, 85, 247, 0.05); border: 1px solid rgba(168, 85, 247, 0.15); padding: 8px 12px; border-radius: var(--radius-sm); text-align: center; display: flex; align-items: center; justify-content: center; gap: 8px;">
          <span style="font-size: 0.8rem; color: var(--text-muted); text-transform: uppercase;">Glucosa Capilar:</span>
          <span style="font-size: 1.1rem; font-weight: bold; color: #a855f7;">🩸 ${latestVitals.glucose} <span style="font-size: 0.75rem; font-weight: normal; color: var(--text-muted);">mg/dL</span></span>
        </div>
      ` : ''}
    `;
  }

  const completedLabsWithDoc = (patient.localLabs || []).filter(l => l.documentUrl || l.stage === 'completado');
  let labBannerHtml = '';
  if (completedLabsWithDoc.length > 0) {
    labBannerHtml = `
      <div style="background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(16, 185, 129, 0.3); border-radius: 6px; padding: 10px 14px; margin-top: 10px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;">
        <div style="display: flex; align-items: center; gap: 8px;">
          <span style="font-size: 1.2rem;">🔬📑</span>
          <div>
            <strong style="color: #10b981; font-size: 0.88rem;">Resultados de Laboratorio Escaneados Disponibles (${completedLabsWithDoc.length}):</strong>
            <div style="font-size: 0.78rem; color: var(--text-muted); margin-top: 2px;">
              Estudios procesados: ${completedLabsWithDoc.map(l => l.name).join(', ')}
            </div>
          </div>
        </div>
        <div style="display: flex; gap: 6px; flex-wrap: wrap;">
          ${completedLabsWithDoc.map(lab => `
            <button type="button" class="btn btn-primary btn-small btn-view-consult-lab" data-labid="${lab.id}" style="font-size: 0.78rem; padding: 5px 12px; background: #10b981; border: none; color: white; border-radius: 4px; cursor: pointer; font-weight: 600;">
              📄 Ver ${lab.name} (PDF)
            </button>
          `).join('')}
        </div>
      </div>
    `;
  }

  return `
    <div class="glass-card" style="margin-bottom: 1.5rem; padding: 12px 16px; border-left: 4px solid var(--accent-primary);">
      <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid rgba(255,255,255,0.06); padding-bottom: 8px; margin-bottom: 8px; flex-wrap: wrap; gap: 8px;">
        <div style="display: flex; align-items: center; gap: 10px;">
          <span style="font-size: 1.3rem; line-height: 1;">👤</span>
          <span style="font-family: var(--font-heading); font-size: 1.1rem; font-weight: 700; color: var(--text-primary);">${patient.name}</span>${priorityBadge}
          <span style="font-size: 0.8rem; color: var(--text-muted);">| Edad: ${ageText} | Sexo: ${String(patient.gender || '').toUpperCase().startsWith('F') ? 'FEMENINO' : 'MASCULINO'}</span>
        </div>
        <div style="font-size: 0.8rem; color: var(--text-muted);">
          ID Exp: <strong style="color: var(--accent-secondary); font-family: monospace;">${patient.id}</strong>
        </div>
      </div>
      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 8px;">
        ${vitalsGridHtml}
      </div>
      ${labBannerHtml}
    </div>
  `;
}

// Catálogo estándar de procedimientos clínicos menores en consulta con costos de referencia
export const COMMON_PROCEDURES_CATALOG = [
  { name: 'Curación Simple (Herida pequeña / quemadura)', defaultCost: 75.00 },
  { name: 'Curación Mayor / Compleja / Dehiscencia', defaultCost: 150.00 },
  { name: 'Paracentesis Diagnóstica / Evacuadora', defaultCost: 350.00 },
  { name: 'Toracocentesis', defaultCost: 450.00 },
  { name: 'Sutura de Herida Menor (1 a 4 puntos)', defaultCost: 150.00 },
  { name: 'Sutura de Herida Mayor / Compleja (+5 puntos)', defaultCost: 250.00 },
  { name: 'Retiro de Puntos / Grapas Quirúrgicas', defaultCost: 50.00 },
  { name: 'Nebulización Simple con Medicamento', defaultCost: 60.00 },
  { name: 'Colocación de Sonda Foley (Vesical)', defaultCost: 125.00 },
  { name: 'Colocación de Sonda Nasogástrica (SNG)', defaultCost: 150.00 },
  { name: 'Lavado de Oído / Extracción de Cerumen', defaultCost: 100.00 },
  { name: 'Drenaje de Absceso / Hematoma', defaultCost: 175.00 },
  { name: 'Infiltración Intraarticular / Terapéutica', defaultCost: 200.00 },
  { name: 'Cauterización / Crioterapia de Verrugas/Lesión', defaultCost: 125.00 },
  { name: 'Extracción de Cuerpo Extraño (Ojo, Nariz, Oído, Piel)', defaultCost: 125.00 },
  { name: 'Canalización de Vía Venosa / Venoclisis', defaultCost: 50.00 },
  { name: 'Toma de Biopsia de Piel / Punción', defaultCost: 300.00 },
  { name: 'Inmovilización / Férula de Yeso', defaultCost: 180.00 }
];

// Estado temporal de la consulta activa (diagnósticos, estudios, tratamientos y procedimientos aceptados)
let activeConsultationState = {
  diagnoses: [],   // { code, description }
  labs: [],        // string names
  imaging: [],     // string names
  treatments: [],  // string names
  procedures: []   // { id, name, cost, notes }
};

// ID de la consulta en modo edición (si está activa)
let activeEditingConsultationId = null;

// Bandera para redirección diferida a recetario tras grabar consulta
let shouldRedirectToPrescriptionOnSave = false;

// Iniciar modo edición para una consulta específica
export function startEditingConsultation(patient, consultation) {
  if (!patient || !consultation) return;
  activeEditingConsultationId = consultation.id;
  setActivePatientId(patient.id);
  const state = getAppState();
  const doctors = (state.users || []).filter(u => {
    const role = String(u.role || '').toLowerCase();
    const name = String(u.name || '').toLowerCase();
    const id = String(u.id || '').toLowerCase();
    return role.includes('medico') || role.includes('médico') || name.includes('dr.') || name.includes('dra.') || name.includes('lic.') || id.startsWith('u-med');
  });
  renderConsultationHistory(patient);
  renderConsultationForm(patient, doctors);

  const formEl = document.getElementById('consultation-form-area');
  if (formEl) {
    formEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
  }
}

export function renderConsulta(container) {
  const state = getAppState();

  // Ejecutar reconciliación y auto-recuperación de consultas si hubiera registros pendientes
  const hadRecoveries = reconcileAndRecoverConsultations(state);
  if (hadRecoveries) {
    saveAppState(state);
  }

  // HTML Layout del módulo Consulta
  container.innerHTML = `
    <div class="module-header">
      <div class="module-title">
        <h1>Consulta Médica</h1>
        <p>Registro de evaluaciones, diagnósticos y asistente de decisiones clínicas en tiempo real.</p>
      </div>
    </div>

    <!-- Contenedor de Notificaciones de Interconsultas / Referencias Recibidas -->
    <div id="consult-referral-notifications-container"></div>

    <div class="grid-sidebar">
      <!-- Barra lateral: Selector de todos los pacientes e historial de consultas registradas -->
      <div class="glass-card search-sidebar">
        <h3>Seleccionar Paciente</h3>
        <div class="form-group" style="margin-top: 5px; margin-bottom: 10px;">
          <input type="text" id="consult-patient-search" placeholder="🔍 Buscar paciente...">
        </div>
        <ul class="patient-list" id="consult-patient-list" style="max-height: 220px; overflow-y: auto;">
          <!-- Todos los pacientes se cargan aquí -->
        </ul>

        <!-- Sección de consultas registradas (historial del paciente seleccionado) -->
        <div id="selected-patient-history-section" style="margin-top: 1.5rem; border-top: 1px solid var(--border-color); padding-top: 1rem; display: none;">
          <h3>Consultas Registradas</h3>
          <ul class="history-sidebar-list" id="consultation-history-list" style="margin-top: 10px; max-height: 250px; overflow-y: auto;">
            <!-- Cargar historial del paciente seleccionado -->
          </ul>
        </div>
      </div>

      <!-- Área principal: Formulario de registro de consulta -->
      <div id="consultation-form-area">
        <!-- Formulario o aviso de selección de paciente -->
      </div>
    </div>
  `;

  // Renderizar Notificaciones de Interconsultas
  renderReferralNotifications();

  // Bind búsqueda de pacientes
  const searchInput = document.getElementById('consult-patient-search');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      renderPatientList(e.target.value);
    });
  }

  // Inicializar lista de pacientes y cargar paciente seleccionado si existe
  renderPatientList();

  // Escuchar cambios de pacientes en tiempo real de otras estaciones
  if (!window._consultaPatientsChangedHandler) {
    let _consultDebounceTimer = null;
    window._consultaPatientsChangedHandler = () => {
      if (_consultDebounceTimer) clearTimeout(_consultDebounceTimer);
      _consultDebounceTimer = setTimeout(() => {
        const sInput = document.getElementById('consult-patient-search');
        renderPatientList(sInput ? sInput.value : '');
      }, 50);
    };
    window.addEventListener('patients-changed', window._consultaPatientsChangedHandler);
  }
  
  const activeId = getActivePatientId();
  if (activeId) {
    selectPatient(activeId);
  } else {
    showPlaceholder();
  }
}

// Renderizar todos los pacientes en la barra lateral
function renderPatientList(query = '') {
  const state = getAppState();
  const listContainer = document.getElementById('consult-patient-list');
  if (!listContainer) return;

  listContainer.innerHTML = '';
  
  const currentUser = state.currentUser;
  let basePatients = state.patients || [];
  sortPatientsByNewestFirst(basePatients);

  // Si el usuario es médico y no hay búsqueda activa, filtrar según asignación, interconsulta o pool común
  const roleNorm = String(currentUser && currentUser.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const isDoctor = roleNorm.includes('medico') || roleNorm.includes('médico') || roleNorm.includes('doctor');
  if (currentUser && isDoctor && !query.trim()) {
    basePatients = basePatients.filter(p => isPatientAccessibleByDoctor(p, currentUser));
  }

  const filtered = basePatients.filter(p => {
    const nameVal = p.name ? String(p.name).toLowerCase() : '';
    const telVal = p.telephone ? String(p.telephone) : '';
    const dpiVal = p.dpi ? String(p.dpi) : '';
    const qLower = query.toLowerCase();
    return nameVal.includes(qLower) || telVal.includes(qLower) || dpiVal.includes(qLower);
  });

  if (filtered.length === 0) {
    listContainer.innerHTML = '<li style="padding: 10px; color: var(--text-muted); font-size: 0.85rem; text-align: center;">No se encontraron pacientes</li>';
    return;
  }

  const activeId = getActivePatientId();

  // Optimización de rendimiento: Renderizar en bloques para fluidez instantánea
  const displayLimit = query.trim() ? 100 : 50;
  const itemsToRender = filtered.slice(0, displayLimit);

  itemsToRender.forEach(p => {
    const li = document.createElement('li');
    li.className = `patient-item ${p.id === activeId ? 'selected' : ''}`;
    
    const lastVitals = p.vitalSigns && p.vitalSigns.length > 0 ? p.vitalSigns[0] : null;
    const bpText = lastVitals ? `${lastVitals.bp_systolic}/${lastVitals.bp_diastolic} mmHg` : 'Sin signos';

    li.innerHTML = `
      <div class="patient-item-name">${p.name}</div>
      <div class="patient-item-meta">Tel: ${p.telephone} | P.A: ${bpText}</div>
    `;

    li.addEventListener('click', () => {
      selectPatient(p.id);
    });

    listContainer.appendChild(li);
  });

  if (filtered.length > itemsToRender.length) {
    const infoLi = document.createElement('li');
    infoLi.style.cssText = 'padding: 8px 12px; color: var(--text-muted); font-size: 0.78rem; text-align: center; border-top: 1px dashed var(--border-color, #e2e8f0); list-style: none;';
    infoLi.textContent = `Mostrando ${itemsToRender.length} de ${filtered.length} pacientes. Use el buscador para filtrar.`;
    listContainer.appendChild(infoLi);
  }
}

// Renderizar notificaciones de interconsultas/referencias recibidas para el médico en sesión
function renderReferralNotifications() {
  const container = document.getElementById('consult-referral-notifications-container');
  if (!container) return;

  const state = getAppState();
  const currentUser = state.currentUser;
  if (!currentUser) {
    container.innerHTML = '';
    return;
  }

  const notifications = [];

  (state.patients || []).forEach(patient => {
    (patient.consultations || []).forEach(c => {
      if (c.referral && (c.referral.doctorName || c.referral.doctorId)) {
        const isTargetDoctor = 
          c.referral.doctorId === currentUser.id ||
          (c.referral.doctorName && c.referral.doctorName.toLowerCase().includes(currentUser.name.toLowerCase())) ||
          (currentUser.name && currentUser.name.toLowerCase().includes((c.referral.doctorName || '').toLowerCase()));

        if (isTargetDoctor) {
          let dateFormatted = c.date || 'Reciente';
          try {
            if (c.date && !isNaN(new Date(c.date).getTime())) {
              dateFormatted = new Date(c.date).toLocaleDateString('es-GT');
            }
          } catch (e) {}

          notifications.push({
            patientId: patient.id,
            patientName: patient.name,
            referringDoctor: c.doctor || 'Médico Tratante',
            specialty: c.referral.specialty || c.specialty || 'General',
            notes: c.referral.notes || c.reason || 'Interconsulta solicitada para evaluación médica',
            dateFormatted
          });
        }
      }
    });
  });

  if (notifications.length === 0) {
    container.innerHTML = '';
    return;
  }

  container.innerHTML = `
    <div class="glass-card" style="background: rgba(157, 78, 221, 0.08); border: 1px solid rgba(157, 78, 221, 0.35); padding: 1.25rem; border-radius: var(--radius-sm); margin-bottom: 1.5rem;">
      <div style="display: flex; align-items: center; gap: 10px; margin-bottom: 0.75rem;">
        <span style="font-size: 1.5rem; color: var(--accent-secondary);">🔔</span>
        <h3 style="color: var(--accent-secondary); margin: 0; font-family: var(--font-heading); font-size: 1.1rem;">
          Interconsultas y Referencias Médicas Recibidas (${notifications.length})
        </h3>
      </div>
      <div style="display: flex; flex-direction: column; gap: 8px;">
        ${notifications.map(n => `
          <div style="background: rgba(255, 255, 255, 0.03); border: 1px solid rgba(255, 255, 255, 0.08); padding: 10px 14px; border-radius: 6px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px;">
            <div>
              <strong style="color: var(--accent-primary); font-size: 0.95rem;">👤 ${n.patientName}</strong>
              <span style="font-size: 0.8rem; color: var(--text-muted); margin-left: 8px;">Referido por: <strong>${n.referringDoctor}</strong> (${n.dateFormatted})</span>
              <div style="font-size: 0.85rem; color: var(--text-primary); margin-top: 4px;">
                💬 <strong>Motivo/Nota:</strong> ${n.notes}
              </div>
            </div>
            <button class="btn btn-secondary btn-small btn-attend-referred-patient" data-id="${n.patientId}" style="padding: 6px 12px; font-size: 0.82rem; border-color: var(--accent-secondary); color: var(--accent-secondary);">
              <span>👁️</span> Atender Paciente
            </button>
          </div>
        `).join('')}
      </div>
    </div>
  `;

  // Bind click on "Atender Paciente"
  container.querySelectorAll('.btn-attend-referred-patient').forEach(btn => {
    btn.addEventListener('click', () => {
      const pId = btn.getAttribute('data-id');
      selectPatient(pId);
    });
  });
}

// Seleccionar paciente, actualizar barra lateral y cargar formulario
function selectPatient(patientId) {
  setActivePatientId(patientId);
  
  // Actualizar clases seleccionadas en la barra lateral
  const items = document.querySelectorAll('#consult-patient-list .patient-item');
  const state = getAppState();
  const currentUser = state.currentUser;
  let patient = (state.patients || []).find(p => p.id === patientId);

  // Si se cambia a un paciente distinto y se estaba editando una consulta de otro, resetear
  if (activeEditingConsultationId && patient) {
    const hasConsult = (patient.consultations || []).some(c => c.id === activeEditingConsultationId);
    if (!hasConsult) {
      activeEditingConsultationId = null;
    }
  }

  // Validar acceso amigable para médicos
  const roleNormSel = String(currentUser && currentUser.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const isDoctorSel = roleNormSel.includes('medico') || roleNormSel.includes('médico') || roleNormSel.includes('doctor');
  if (currentUser && isDoctorSel && patient) {
    if (!isPatientAccessibleByDoctor(patient, currentUser)) {
      console.log(`[Consulta] Médico ${currentUser.name} atendiendo paciente ${patient.name}`);
    }
  }

  // Re-renderizar lista para marcar el seleccionado
  const searchEl = document.getElementById('consult-patient-search');
  renderPatientList(searchEl ? searchEl.value : '');

  if (!patient) {
    activeEditingConsultationId = null;
    showPlaceholder();
    return;
  }

  // Mostrar la sección de historial clínico de consultas en el lateral
  const historySection = document.getElementById('selected-patient-history-section');
  if (historySection) {
    historySection.style.display = 'block';
  }

  // Renderizar historial de consultas registradas del paciente
  renderConsultationHistory(patient);

  // Renderizar el formulario con todos los médicos registrados
  const doctors = (state.users || []).filter(u => {
    const role = String(u.role || '').toLowerCase();
    const name = String(u.name || '').toLowerCase();
    const id = String(u.id || '').toLowerCase();
    return role.includes('medico') || role.includes('médico') || name.includes('dr.') || name.includes('dra.') || name.includes('lic.') || id.startsWith('u-med');
  });

  renderConsultationForm(patient, doctors);
}

// Mostrar aviso cuando no hay paciente seleccionado
function showPlaceholder() {
  const container = document.getElementById('consultation-form-area');
  if (!container) return;

  container.innerHTML = `
    <div class="glass-card" style="text-align: center; padding: 4rem 2rem;">
      <span style="font-size: 3rem;">🩺</span>
      <h2 style="margin-top: 1rem;">Selecciona un paciente</h2>
      <p style="color: var(--text-muted); margin-top: 0.5rem;">Utiliza la barra lateral para buscar y seleccionar al paciente que evaluará en esta consulta.</p>
    </div>
  `;

  const historySection = document.getElementById('selected-patient-history-section');
  if (historySection) {
    historySection.style.display = 'none';
  }
}

// Renderizar historial de consultas registradas en la barra lateral
function renderConsultationHistory(patient) {
  const container = document.getElementById('consultation-history-list');
  if (!container) return;

  container.innerHTML = '';

  if (!patient.consultations || patient.consultations.length === 0) {
    container.innerHTML = '<li style="padding: 10px; color: var(--text-muted); font-size: 0.85rem; text-align: center;">Sin consultas registradas</li>';
    return;
  }

  patient.consultations.forEach(c => {
    const li = document.createElement('li');
    const isCurrentlyEditing = activeEditingConsultationId === c.id;
    li.className = `history-card ${isCurrentlyEditing ? 'selected' : ''}`;
    if (isCurrentlyEditing) {
      li.style.borderColor = '#f59e0b';
      li.style.borderLeft = '4px solid #f59e0b';
      li.style.background = 'rgba(245, 158, 11, 0.08)';
    }

    let dateFormatted = c.date || 'Reciente';
    try {
      if (c.date && !isNaN(new Date(c.date).getTime())) {
        dateFormatted = new Date(c.date).toLocaleDateString('es-GT');
      }
    } catch(e){}

    const dxCodesText = (c.diagnosisCodes && Array.isArray(c.diagnosisCodes) && c.diagnosisCodes.length > 0) ? c.diagnosisCodes.join(', ') : (c.diagnosis || 'Z00.0');

    li.innerHTML = `
      <div class="history-card-header" style="position: relative; display: flex; justify-content: space-between; align-items: center;">
        <span style="font-weight: 600;">${dateFormatted} ${c.updated_at ? '<small style="color: #f59e0b; font-size: 0.7rem;">(Modificada)</small>' : ''}</span>
        <div style="display: flex; align-items: center; gap: 6px;">
          <span style="font-size: 0.75rem; color: var(--text-muted);">${c.specialty || 'General'}</span>
          <button type="button" class="btn-edit-consult-card" data-id="${c.id}" style="background: rgba(0, 242, 254, 0.12); border: 1px solid rgba(0, 242, 254, 0.4); border-radius: 4px; color: #00f2fe; cursor: pointer; padding: 2px 7px; font-size: 0.78rem; font-weight: 600; display: inline-flex; align-items: center; gap: 3px;" title="Modificar o editar datos de esta consulta médica">
            <span>✏️</span> Editar
          </button>
          ${isCurrentUserAdmin() ? `
            <button class="btn-delete-consultation" data-id="${c.id}" style="background: none; border: none; color: #ef4444; cursor: pointer; padding: 2px; font-size: 0.95rem; line-height: 1;" title="Eliminar Consulta">🗑️</button>
          ` : ''}
        </div>
      </div>
      <div class="history-card-title">${c.doctor || 'Médico Tratante'}</div>
      <div class="history-card-body" title="${c.reason || ''}">
        <strong>Motivo:</strong> ${c.reason || 'Consulta Médica'}
      </div>
      ${c.clinicalDiagnosis ? `<div style="font-size: 0.8rem; margin-top: 4px; color: var(--accent-success);"><strong>Dx Clínico:</strong> ${c.clinicalDiagnosis}</div>` : ''}
      ${c.referral ? `<div style="font-size: 0.75rem; margin-top: 4px; color: var(--accent-secondary);">🤝 <strong>Interconsulta:</strong> ${c.referral.doctorName}</div>` : ''}
      <div style="font-size: 0.75rem; margin-top: 6px; color: var(--accent-primary);">
        CIE-10: ${dxCodesText}
      </div>
    `;

    const editBtn = li.querySelector('.btn-edit-consult-card');
    if (editBtn) {
      editBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        startEditingConsultation(patient, c);
      });
    }

    const delBtn = li.querySelector('.btn-delete-consultation');
    if (delBtn) {
      delBtn.addEventListener('click', async (e) => {
        e.stopPropagation(); // Evitar abrir el detalle de la consulta al hacer clic en borrar
        const confirmDel = confirm(`⚠️ ATENCIÓN:\n\n¿Está completamente seguro de que desea eliminar permanentemente este registro de consulta médica de la fecha ${dateFormatted}?\n\nEsta acción es irreversible.`);
        if (confirmDel) {
          const stateObj = getAppState();
          const pObj = stateObj.patients.find(p => p.id === patient.id);
          if (pObj) {
            if (activeEditingConsultationId === c.id) {
              activeEditingConsultationId = null;
            }
            pObj.consultations = (pObj.consultations || []).filter(item => item.id !== c.id);
            pObj.updatedAt = new Date().toISOString();
            try {
              await savePatientToFirestore(pObj, { throwOnError: true });
              await saveAppState(stateObj);
              alert("🗑️ Consulta eliminada permanentemente.");
              patient.consultations = pObj.consultations;
              renderConsultationHistory(pObj);
              renderConsultationForm(pObj, stateObj.users.filter(u => String(u.role || '').toLowerCase().startsWith('medico')));
            } catch (err) {
              alert(`❌ No se pudo eliminar la consulta en la base de datos: ${err.message || err}`);
            }
          }
        }
      });
    }

    li.addEventListener('click', () => {
      showPastConsultationDetail(c, patient);
    });

    container.appendChild(li);
  });
}

// Mostrar detalle de una consulta previa en un modal emergente
export function showPastConsultationDetail(consultation, patient, onSaveCallback) {
  const modal = document.getElementById('clinical-history-modal');
  const title = document.getElementById('history-modal-patient-name');
  const body = document.getElementById('history-modal-body');
  
  if (!modal || !title || !body) return;

  let dateFormatted = consultation.date || 'Reciente';
  try {
    if (consultation.date && !isNaN(new Date(consultation.date).getTime())) {
      dateFormatted = new Date(consultation.date).toLocaleString('es-GT', { dateStyle: 'short', timeStyle: 'short' });
    }
  } catch(e){}

  const feeText = (consultation.fee !== undefined && consultation.fee !== null) ? `Q${parseFloat(consultation.fee).toFixed(2)}` : 'Q200.00';
  const doctorText = consultation.doctor || 'Médico Tratante';
  const specialtyText = consultation.specialty || 'Medicina General';
  const reasonText = consultation.reason || '';
  const symptomsText = consultation.symptoms || '';

  let diagListHtml = '';
  if (consultation.diagnosisCodes && Array.isArray(consultation.diagnosisCodes) && consultation.diagnosisCodes.length > 0) {
    diagListHtml = consultation.diagnosisCodes.map((code, idx) => {
      const name = (consultation.diagnosisNames && consultation.diagnosisNames[idx]) ? consultation.diagnosisNames[idx] : 'Diagnóstico Clínico';
      return `<li style="margin-bottom: 4px;"><span class="suggestion-code" style="background: rgba(0, 242, 254, 0.15); color: var(--accent-primary); padding: 2px 6px; border-radius: 4px; font-weight: bold; font-family: monospace;">${code}</span> - ${name}</li>`;
    }).join('');
  } else if (consultation.diagnosis) {
    diagListHtml = `<li style="margin-bottom: 4px;"><span class="suggestion-code" style="background: rgba(0, 242, 254, 0.15); color: var(--accent-primary); padding: 2px 6px; border-radius: 4px; font-weight: bold; font-family: monospace;">Z00.0</span> - ${consultation.diagnosis}</li>`;
  } else {
    diagListHtml = `<li style="margin-bottom: 4px;"><span class="suggestion-code" style="background: rgba(0, 242, 254, 0.15); color: var(--accent-primary); padding: 2px 6px; border-radius: 4px; font-weight: bold; font-family: monospace;">Z00.0</span> - Examen médico de rutina</li>`;
  }

  const labsList = (consultation.acceptedStudies && consultation.acceptedStudies.labs) ? consultation.acceptedStudies.labs : [];
  const imgList = (consultation.acceptedStudies && consultation.acceptedStudies.imaging) ? consultation.acceptedStudies.imaging : [];
  const medList = consultation.acceptedMedications || [];
  const indList = consultation.acceptedIndications || [];

  const hasAux = labsList.length > 0 || imgList.length > 0 || medList.length > 0 || indList.length > 0;

  let gyoHtml = '';
  if (consultation.gyoData) {
    const gd = consultation.gyoData;
    const tv = gd.tactoVaginal || { dilatacion: 0, borramiento: 0, altitud: '0' };
    gyoHtml = `
    <div class="report-section" style="margin-bottom: 1rem;">
      <div class="report-section-title" style="font-weight: bold; color: var(--accent-primary); margin-bottom: 0.5rem; font-size: 1rem; border-bottom: 1px solid var(--border-color); padding-bottom: 4px;">Información de Ginecología y Obstetricia (Editable)</div>
      <div style="background: rgba(0, 242, 254, 0.02); border: 1px solid rgba(0, 242, 254, 0.15); padding: 12px; border-radius: 6px; font-size: 0.9rem; display: flex; flex-direction: column; gap: 10px;">
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
          <div class="form-group" style="margin-bottom: 0;">
            <label style="font-size: 0.8rem; color: var(--text-muted); display: block; margin-bottom: 4px;">Fecha Última Regla (FUR)</label>
            <input type="date" id="edit-past-gyo-fur" value="${gd.fur || ''}" style="width:100%;">
          </div>
          <div class="form-group" style="margin-bottom: 0;">
            <label style="font-size: 0.8rem; color: var(--text-muted); display: block; margin-bottom: 4px;">Edad Gestacional (EG)</label>
            <input type="text" id="edit-past-gyo-eg" value="${gd.eg || ''}" readonly style="background: rgba(255,255,255,0.05); color: var(--accent-primary); font-weight: bold; cursor: not-allowed; width: 100%;">
          </div>
        </div>
        <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px;">
          <div class="form-group" style="margin-bottom: 0;">
            <label style="font-size: 0.8rem; color: var(--text-muted); display: block; margin-bottom: 4px;">Gestas</label>
            <input type="number" id="edit-past-gyo-gestas" value="${gd.gestas || 0}" style="width:100%;">
          </div>
          <div class="form-group" style="margin-bottom: 0;">
            <label style="font-size: 0.8rem; color: var(--text-muted); display: block; margin-bottom: 4px;">Partos</label>
            <input type="number" id="edit-past-gyo-partos" value="${gd.partos || 0}" style="width:100%;">
          </div>
          <div class="form-group" style="margin-bottom: 0;">
            <label style="font-size: 0.8rem; color: var(--text-muted); display: block; margin-bottom: 4px;">Abortos</label>
            <input type="number" id="edit-past-gyo-abortos" value="${gd.abortos || 0}" style="width:100%;">
          </div>
        </div>
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
          <div class="form-group" style="margin-bottom: 0;">
            <label style="font-size: 0.8rem; color: var(--text-muted); display: block; margin-bottom: 4px;">Altura Uterina (cm)</label>
            <input type="number" id="edit-past-gyo-altura" value="${gd.alturaUterina || 0}" style="width:100%;">
          </div>
          <div class="form-group" style="margin-bottom: 0;">
            <label style="font-size: 0.8rem; color: var(--text-muted); display: block; margin-bottom: 4px;">Frecuencia Cardiaca Fetal (FCF)</label>
            <input type="number" id="edit-past-gyo-fcf" value="${gd.fcf || 0}" style="width:100%;">
          </div>
        </div>
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
          <div class="form-group" style="margin-bottom: 0;">
            <label style="font-size: 0.8rem; color: var(--text-muted); display: block; margin-bottom: 4px;">Actividad Uterina</label>
            <select id="edit-past-gyo-act-ut" style="width:100%; padding:8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: var(--radius-sm);">
              <option value="No" ${gd.actividadUterina === 'No' ? 'selected' : ''}>No</option>
              <option value="Si" ${gd.actividadUterina === 'Si' ? 'selected' : ''}>Si</option>
            </select>
          </div>
          <div class="form-group" style="margin-bottom: 0;">
            <label style="font-size: 0.8rem; color: var(--text-muted); display: block; margin-bottom: 4px;">Movimientos Fetales</label>
            <select id="edit-past-gyo-mov-fet" style="width:100%; padding:8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: var(--radius-sm);">
              <option value="Si" ${gd.movimientosFetales === 'Si' ? 'selected' : ''}>Si</option>
              <option value="No" ${gd.movimientosFetales === 'No' ? 'selected' : ''}>No</option>
            </select>
          </div>
        </div>
        <div style="border-top: 1px dashed rgba(0, 242, 254, 0.15); padding-top: 6px;">
          <span style="font-weight: bold; font-size: 0.8rem; color: var(--accent-secondary); display: block; margin-bottom: 4px;">Tacto Vaginal</span>
          <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px;">
            <div class="form-group" style="margin-bottom: 0;">
              <label style="font-size: 0.75rem; color: var(--text-muted); display: block; margin-bottom: 4px;">Dilatación (cm)</label>
              <input type="number" id="edit-past-gyo-dilatacion" value="${tv.dilatacion || 0}" style="width:100%;">
            </div>
            <div class="form-group" style="margin-bottom: 0;">
              <label style="font-size: 0.75rem; color: var(--text-muted); display: block; margin-bottom: 4px;">Borramiento (%)</label>
              <input type="number" id="edit-past-gyo-borramiento" value="${tv.borramiento || 0}" style="width:100%;">
            </div>
            <div class="form-group" style="margin-bottom: 0;">
              <label style="font-size: 0.75rem; color: var(--text-muted); display: block; margin-bottom: 4px;">Altitud</label>
              <select id="edit-past-gyo-altitud" style="width:100%; padding:8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: var(--radius-sm);">
                <option value="-3" ${tv.altitud === '-3' ? 'selected' : ''}>-3</option>
                <option value="-2" ${tv.altitud === '-2' ? 'selected' : ''}>-2</option>
                <option value="-1" ${tv.altitud === '-1' ? 'selected' : ''}>-1</option>
                <option value="0" ${tv.altitud === '0' ? 'selected' : ''}>0</option>
                <option value="+1" ${tv.altitud === '+1' ? 'selected' : ''}>+1</option>
                <option value="+2" ${tv.altitud === '+2' ? 'selected' : ''}>+2</option>
                <option value="+3" ${tv.altitud === '+3' ? 'selected' : ''}>+3</option>
              </select>
            </div>
          </div>
        </div>
      </div>
    </div>
    `;
  }

  title.textContent = `📋 Detalle y Edición de Consulta - ${dateFormatted}`;
  
  body.innerHTML = `
    <div class="report-section" style="margin-bottom: 1rem;">
      <div class="report-section-title" style="font-weight: bold; color: var(--accent-primary); margin-bottom: 0.5rem; font-size: 1rem; border-bottom: 1px solid var(--border-color); padding-bottom: 4px;">Información General de la Consulta</div>
      <div class="report-grid-patient" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px; background: rgba(255,255,255,0.03); padding: 12px; border-radius: 6px; border: 1px solid var(--border-color);">
        <div class="report-item"><span style="font-size: 0.75rem; color: var(--text-muted); display: block;">Fecha / Hora</span><strong>${dateFormatted}</strong></div>
        <div class="report-item"><span style="font-size: 0.75rem; color: var(--text-muted); display: block;">Especialidad</span><strong>${specialtyText}</strong></div>
        <div class="report-item"><span style="font-size: 0.75rem; color: var(--text-muted); display: block;">Médico Evaluador</span><strong>${doctorText}</strong></div>
        <div class="report-item"><span style="font-size: 0.75rem; color: var(--text-muted); display: block;">Honorario / Cobro</span><strong style="color: var(--accent-success);">${feeText}</strong></div>
      </div>
    </div>

    <div class="report-section" style="margin-bottom: 1rem;">
      <div class="report-section-title" style="font-weight: bold; color: var(--accent-primary); margin-bottom: 0.5rem; font-size: 1rem; border-bottom: 1px solid var(--border-color); padding-bottom: 4px;">Evaluación Clínica (Editable)</div>
      <div style="background: rgba(255,255,255,0.02); border: 1px solid var(--border-color); padding: 12px; border-radius: 6px; font-size: 0.9rem; display: flex; flex-direction: column; gap: 10px;">
        <div class="form-group" style="margin-bottom: 0;">
          <label style="font-size: 0.8rem; color: var(--text-muted); display: block; margin-bottom: 4px;">Motivo de Consulta</label>
          <textarea id="edit-past-reason" rows="2" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); resize: vertical;">${reasonText}</textarea>
        </div>
        <div class="form-group" style="margin-bottom: 0;">
          <label style="font-size: 0.8rem; color: var(--text-muted); display: block; margin-bottom: 4px;">Síntomas / Examen Físico</label>
          <textarea id="edit-past-symptoms" rows="3" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); resize: vertical;">${symptomsText}</textarea>
        </div>
        <div class="form-group" style="margin-bottom: 0;">
          <label style="font-size: 0.8rem; color: var(--text-muted); display: block; margin-bottom: 4px;">Diagnóstico Clínico</label>
          <input type="text" id="edit-past-clinical-diagnosis" value="${consultation.clinicalDiagnosis || ''}" placeholder="Ej. Faringoamigdalitis aguda" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
        </div>
      </div>
    </div>

    ${gyoHtml}
${(() => {
  const pastProcedures = consultation.procedures || [];
  if (pastProcedures.length === 0) return '';
  const totalProcCost = pastProcedures.reduce((sum, p) => sum + (parseFloat(p.cost) || 0), 0);
  return `
    <div class="report-section" style="margin-bottom: 1rem;">
      <div class="report-section-title" style="font-weight: bold; color: var(--accent-primary); margin-bottom: 0.5rem; font-size: 1rem; border-bottom: 1px solid var(--border-color); padding-bottom: 4px;">
        🩹 Procedimientos Realizados en Consulta (${pastProcedures.length})
      </div>
      <div style="background: rgba(0, 242, 254, 0.02); border: 1px solid rgba(0, 242, 254, 0.15); padding: 12px; border-radius: 6px; font-size: 0.88rem;">
        <table style="width: 100%; border-collapse: collapse;">
          <thead>
            <tr style="border-bottom: 1px solid var(--border-color); text-align: left; color: var(--text-muted); font-size: 0.8rem;">
              <th style="padding: 4px 8px;">Procedimiento</th>
              <th style="padding: 4px 8px;">Observaciones / Detalle</th>
              <th style="padding: 4px 8px; text-align: right;">Costo (Q)</th>
            </tr>
          </thead>
          <tbody>
            ${pastProcedures.map(pr => `
              <tr style="border-bottom: 1px solid rgba(255,255,255,0.05);">
                <td style="padding: 6px 8px; font-weight: bold; color: var(--accent-primary);">🩹 ${pr.name}</td>
                <td style="padding: 6px 8px; color: var(--text-muted); font-size: 0.8rem;">${pr.notes || '<span style="font-style:italic;">Sin observaciones</span>'}</td>
                <td style="padding: 6px 8px; text-align: right; font-weight: bold; color: var(--accent-success); font-family: monospace;">Q${parseFloat(pr.cost || 0).toFixed(2)}</td>
              </tr>
            `).join('')}
          </tbody>
          <tfoot>
            <tr style="border-top: 1px solid var(--border-color); font-weight: bold;">
              <td colspan="2" style="padding: 8px; text-align: right;">Subtotal Procedimientos:</td>
              <td style="padding: 8px; text-align: right; color: var(--accent-success); font-family: monospace;">Q${totalProcCost.toFixed(2)}</td>
            </tr>
          </tfoot>
        </table>
      </div>
    </div>
  `;
})()}

    <div class="report-section" style="margin-bottom: 1.5rem;">
      <div class="report-section-title" style="font-weight: bold; color: var(--accent-primary); margin-bottom: 0.5rem; font-size: 1rem; border-bottom: 1px solid var(--border-color); padding-bottom: 4px;">Diagnóstico y Auxiliares (CIE-10)</div>
      <div style="background: rgba(255,255,255,0.02); border: 1px solid var(--border-color); padding: 12px; border-radius: 6px; font-size: 0.9rem;">
        <p style="margin-bottom: 6px;"><strong>Diagnóstico(s) Registrado(s):</strong></p>
        <ul style="margin-left: 10px; margin-bottom: 10px; list-style: none; padding: 0;">
          ${diagListHtml}
        </ul>

        ${hasAux ? `
          <p style="margin-top: 10px; font-weight: bold; border-top: 1px dashed var(--border-color); padding-top: 8px;">Estudios e Indicaciones Registrados:</p>
          <div style="margin-top: 6px; display: flex; flex-direction: column; gap: 4px; font-size: 0.85rem;">
            ${labsList.map(lab => `<div style="color: var(--accent-primary);">🔬 Lab: ${lab}</div>`).join('')}
            ${imgList.map(img => `<div style="color: var(--accent-secondary);">🖼️ Imagen: ${img}</div>`).join('')}
            ${medList.map(med => `<div style="color: var(--accent-success);">💊 Medicina: ${med.name || med} ${med.dosage ? `(${med.dosage})` : ''}</div>`).join('')}
            ${indList.map(ind => `<div>📌 Indicación: ${ind}</div>`).join('')}
          </div>
        ` : '<p style="margin-top: 8px; color: var(--text-muted); font-style: italic; font-size: 0.85rem;">No se emitieron exámenes de apoyo ni tratamientos adicionales.</p>'}

        ${patient.localLabs && patient.localLabs.filter(l => l.stage === 'completado' || l.documentUrl).length > 0 ? `
          <div style="margin-top: 12px; border-top: 1px dashed var(--border-color); padding-top: 8px;">
            <strong style="color: #10b981; font-size: 0.85rem; display: block; margin-bottom: 6px;">📄 Resultados Oficiales de Laboratorio Escaneados (PDF):</strong>
            <div style="display: flex; gap: 6px; flex-wrap: wrap;">
              ${patient.localLabs.filter(l => l.stage === 'completado' || l.documentUrl).map(l => `
                <button type="button" class="btn btn-small btn-view-consult-lab" data-labid="${l.id}" style="background: #10b981; border: none; color: white; padding: 4px 10px; border-radius: 4px; font-weight: 600; font-size: 0.75rem; cursor: pointer;">
                  👁️ Ver ${l.name} (PDF)
                </button>
              `).join('')}
            </div>
          </div>
        ` : ''}
      </div>
    </div>

    <div style="display: flex; gap: 10px; justify-content: space-between; align-items: center; margin-top: 1.5rem; padding-top: 1rem; border-top: 1px solid var(--border-color); flex-wrap: wrap;">
      <button class="btn btn-outline-info" id="btn-edit-full-consultation" style="padding: 8px 16px; border-color: #00f2fe; color: #00f2fe; background: rgba(0,242,254,0.08); font-weight: 600; cursor: pointer;">
        <span>✏️</span> Abrir en Formulario para Edición Completa
      </button>
      <div style="display: flex; gap: 10px;">
        <button class="btn btn-secondary" id="btn-close-past-modal" style="padding: 8px 16px;">Cerrar</button>
        <button class="btn btn-primary" id="btn-save-past-consultation" style="padding: 8px 16px;">💾 Guardar Cambios Rápidos</button>
      </div>
    </div>
  `;

  // Listener para abrir el formulario completo de edición
  const editFullBtn = body.querySelector('#btn-edit-full-consultation');
  if (editFullBtn) {
    editFullBtn.addEventListener('click', () => {
      modal.style.display = 'none';
      const consultNav = document.querySelector('.nav-item[data-target="consulta"]');
      if (consultNav) {
        consultNav.click();
      }
      setTimeout(() => {
        startEditingConsultation(patient, consultation);
        const formEl = document.getElementById('consultation-form-area');
        if (formEl) formEl.scrollIntoView({ behavior: 'smooth', block: 'start' });
      }, 50);
    });
  }

  // Registrar listener de FUR para edición obstétrica
  const pastFur = body.querySelector('#edit-past-gyo-fur');
  const pastEg = body.querySelector('#edit-past-gyo-eg');
  if (pastFur && pastEg) {
    pastFur.addEventListener('change', () => {
      const val = pastFur.value;
      if (!val) {
        pastEg.value = '';
        return;
      }
      const furDate = new Date(val);
      const today = new Date();
      furDate.setHours(0,0,0,0);
      today.setHours(0,0,0,0);

      const diffMs = today.getTime() - furDate.getTime();
      if (diffMs < 0) {
        pastEg.value = 'Fecha inválida';
        return;
      }

      const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
      const weeks = Math.floor(diffDays / 7);
      const days = diffDays % 7;

      pastEg.value = `${weeks} semanas y ${days} días`;
    });
  }

  // Registrar listeners para guardar y cerrar
  const saveBtn = body.querySelector('#btn-save-past-consultation');
  if (saveBtn) {
    saveBtn.addEventListener('click', async () => {
      const reasonVal = body.querySelector('#edit-past-reason').value.trim();
      const symptomsVal = body.querySelector('#edit-past-symptoms').value.trim();
      const clinicalDiagnosisVal = body.querySelector('#edit-past-clinical-diagnosis').value.trim();

      if (!reasonVal) {
        alert("Por favor, ingrese el motivo de consulta.");
        return;
      }

      const stateObj = getAppState();
      const pObj = stateObj.patients.find(p => p.id === patient.id);
      if (pObj) {
        const cObj = pObj.consultations.find(c => c.id === consultation.id);
        if (cObj) {
          cObj.reason = reasonVal;
          cObj.symptoms = symptomsVal;
          cObj.clinicalDiagnosis = clinicalDiagnosisVal;
          
          if (cObj.gyoData) {
            cObj.gyoData.fur = body.querySelector('#edit-past-gyo-fur').value;
            cObj.gyoData.eg = body.querySelector('#edit-past-gyo-eg').value;
            cObj.gyoData.gestas = parseInt(body.querySelector('#edit-past-gyo-gestas').value) || 0;
            cObj.gyoData.partos = parseInt(body.querySelector('#edit-past-gyo-partos').value) || 0;
            cObj.gyoData.abortos = parseInt(body.querySelector('#edit-past-gyo-abortos').value) || 0;
            cObj.gyoData.alturaUterina = parseFloat(body.querySelector('#edit-past-gyo-altura').value) || 0;
            cObj.gyoData.fcf = parseInt(body.querySelector('#edit-past-gyo-fcf').value) || 0;
            cObj.gyoData.actividadUterina = body.querySelector('#edit-past-gyo-act-ut').value;
            cObj.gyoData.movimientosFetales = body.querySelector('#edit-past-gyo-mov-fet').value;
            cObj.gyoData.tactoVaginal = {
              dilatacion: parseInt(body.querySelector('#edit-past-gyo-dilatacion').value) || 0,
              borramiento: parseInt(body.querySelector('#edit-past-gyo-borramiento').value) || 0,
              altitud: body.querySelector('#edit-past-gyo-altitud').value
            };
          }

          pObj.updatedAt = new Date().toISOString();
          try {
            await savePatientToFirestore(pObj, { throwOnError: true });
            await saveAppState(stateObj);
            alert("💾 Cambios grabados permanentemente en la consulta.");
            modal.style.display = 'none';

            patient.consultations = pObj.consultations;
            if (typeof onSaveCallback === 'function') {
              onSaveCallback(pObj);
            } else {
              renderConsultationHistory(pObj);
            }
          } catch (err) {
            alert(`❌ No se pudieron guardar los cambios en la consulta: ${err.message || err}`);
          }
        }
      }
    });
  }

  const closePastBtn = body.querySelector('#btn-close-past-modal');
  if (closePastBtn) {
    closePastBtn.addEventListener('click', () => {
      modal.style.display = 'none';
    });
  }

  modal.style.display = 'flex';
}

// Renderizar resumen interactivo de elementos de la consulta activa (CIE-10, Labs, Imagenología, Tratamientos)
function renderActiveConsultationItemsSummary() {
  const dxBox = document.getElementById('active-dx-chips-container');
  const labBox = document.getElementById('active-labs-chips-container');
  const imgBox = document.getElementById('active-imaging-chips-container');
  const txBox = document.getElementById('active-treatments-chips-container');

  if (dxBox) {
    const list = activeConsultationState.diagnoses || [];
    if (list.length === 0) {
      dxBox.innerHTML = '<span style="font-size: 0.8rem; color: var(--text-muted); font-style: italic;">Ningún diagnóstico CIE-10 agregado aún</span>';
    } else {
      dxBox.innerHTML = list.map((dx, idx) => `
        <span style="display: inline-flex; align-items: center; gap: 6px; background: rgba(0, 242, 254, 0.12); border: 1px solid rgba(0, 242, 254, 0.4); padding: 3px 8px; border-radius: 14px; font-size: 0.8rem; color: var(--accent-primary);">
          <strong>${dx.code}</strong> - ${dx.description}
          <button type="button" class="btn-remove-active-dx" data-idx="${idx}" style="background: none; border: none; color: #ef4444; font-weight: bold; cursor: pointer; padding: 0 2px; font-size: 0.85rem;" title="Quitar diagnóstico">✕</button>
        </span>
      `).join('');
      dxBox.querySelectorAll('.btn-remove-active-dx').forEach(btn => {
        btn.addEventListener('click', () => {
          const idx = parseInt(btn.getAttribute('data-idx'));
          activeConsultationState.diagnoses.splice(idx, 1);
          renderActiveConsultationItemsSummary();
          updateAssistantActionButtons();
        });
      });
    }
  }

  if (labBox) {
    const list = activeConsultationState.labs || [];
    if (list.length === 0) {
      labBox.innerHTML = '<span style="font-size: 0.8rem; color: var(--text-muted); font-style: italic;">Sin órdenes de laboratorio</span>';
    } else {
      labBox.innerHTML = list.map((lab, idx) => {
        const name = typeof lab === 'object' ? lab.name : lab;
        return `
          <span style="display: inline-flex; align-items: center; gap: 6px; background: rgba(0, 242, 254, 0.1); border: 1px solid rgba(0, 242, 254, 0.3); padding: 3px 8px; border-radius: 14px; font-size: 0.8rem; color: var(--accent-primary);">
            🔬 ${name}
            <button type="button" class="btn-remove-active-lab" data-idx="${idx}" style="background: none; border: none; color: #ef4444; font-weight: bold; cursor: pointer; padding: 0 2px; font-size: 0.85rem;" title="Quitar laboratorio">✕</button>
          </span>
        `;
      }).join('');
      labBox.querySelectorAll('.btn-remove-active-lab').forEach(btn => {
        btn.addEventListener('click', () => {
          const idx = parseInt(btn.getAttribute('data-idx'));
          activeConsultationState.labs.splice(idx, 1);
          renderActiveConsultationItemsSummary();
          updateAssistantActionButtons();
        });
      });
    }
  }

  if (imgBox) {
    const list = activeConsultationState.imaging || [];
    if (list.length === 0) {
      imgBox.innerHTML = '<span style="font-size: 0.8rem; color: var(--text-muted); font-style: italic;">Sin órdenes de imagenología</span>';
    } else {
      imgBox.innerHTML = list.map((img, idx) => {
        const name = typeof img === 'object' ? img.name : img;
        return `
          <span style="display: inline-flex; align-items: center; gap: 6px; background: rgba(157, 78, 221, 0.1); border: 1px solid rgba(157, 78, 221, 0.3); padding: 3px 8px; border-radius: 14px; font-size: 0.8rem; color: var(--accent-secondary);">
            🖼️ ${name}
            <button type="button" class="btn-remove-active-img" data-idx="${idx}" style="background: none; border: none; color: #ef4444; font-weight: bold; cursor: pointer; padding: 0 2px; font-size: 0.85rem;" title="Quitar imagenología">✕</button>
          </span>
        `;
      }).join('');
      imgBox.querySelectorAll('.btn-remove-active-img').forEach(btn => {
        btn.addEventListener('click', () => {
          const idx = parseInt(btn.getAttribute('data-idx'));
          activeConsultationState.imaging.splice(idx, 1);
          renderActiveConsultationItemsSummary();
          updateAssistantActionButtons();
        });
      });
    }
  }

  if (txBox) {
    const list = activeConsultationState.treatments || [];
    if (list.length === 0) {
      txBox.innerHTML = '<span style="font-size: 0.8rem; color: var(--text-muted); font-style: italic;">Sin medicamentos prescritos</span>';
    } else {
      txBox.innerHTML = list.map((tx, idx) => {
        const txName = typeof tx === 'object' ? tx.name : tx;
        const txDose = (typeof tx === 'object' && tx.dosage) ? ` (${tx.dosage})` : '';
        return `
          <span style="display: inline-flex; align-items: center; gap: 6px; background: rgba(16, 185, 129, 0.1); border: 1px solid rgba(16, 185, 129, 0.3); padding: 3px 8px; border-radius: 14px; font-size: 0.8rem; color: var(--accent-success);">
            💊 ${txName}${txDose}
            <button type="button" class="btn-remove-active-tx" data-idx="${idx}" style="background: none; border: none; color: #ef4444; font-weight: bold; cursor: pointer; padding: 0 2px; font-size: 0.85rem;" title="Quitar medicamento">✕</button>
          </span>
        `;
      }).join('');
      txBox.querySelectorAll('.btn-remove-active-tx').forEach(btn => {
        btn.addEventListener('click', () => {
          const idx = parseInt(btn.getAttribute('data-idx'));
          activeConsultationState.treatments.splice(idx, 1);
          renderActiveConsultationItemsSummary();
          updateAssistantActionButtons();
        });
      });
    }
  }
}

// Renderizar el formulario principal de consulta para el paciente seleccionado
function renderConsultationForm(patient, doctors) {
  const container = document.getElementById('consultation-form-area');
  if (!container) return;

  const editingConsultation = activeEditingConsultationId 
    ? (patient.consultations || []).find(c => c.id === activeEditingConsultationId) 
    : null;

  // Inicializar o precargar el estado temporal de la consulta
  if (editingConsultation) {
    let rawDx = [];
    if (Array.isArray(editingConsultation.diagnoses) && editingConsultation.diagnoses.length > 0) {
      rawDx = editingConsultation.diagnoses.map(d => ({ code: d.code || 'Z00.0', description: d.description || d.name || '' }));
    } else if (Array.isArray(editingConsultation.diagnosisCodes) && editingConsultation.diagnosisCodes.length > 0) {
      rawDx = editingConsultation.diagnosisCodes.map((code, idx) => ({
        code,
        description: (editingConsultation.diagnosisNames && editingConsultation.diagnosisNames[idx]) ? editingConsultation.diagnosisNames[idx] : code
      }));
    } else if (editingConsultation.diagnosis) {
      rawDx = [{ code: 'Z00.0', description: editingConsultation.diagnosis }];
    }

    let rawLabs = [];
    if (editingConsultation.acceptedStudies && Array.isArray(editingConsultation.acceptedStudies.labs)) {
      rawLabs = [...editingConsultation.acceptedStudies.labs];
    }

    let rawImaging = [];
    if (editingConsultation.acceptedStudies && Array.isArray(editingConsultation.acceptedStudies.imaging)) {
      rawImaging = [...editingConsultation.acceptedStudies.imaging];
    }

    let rawTreatments = [];
    if (Array.isArray(editingConsultation.acceptedTreatments)) {
      rawTreatments = [...editingConsultation.acceptedTreatments];
    } else if (Array.isArray(editingConsultation.acceptedMedications)) {
      rawTreatments = editingConsultation.acceptedMedications.map(m => typeof m === 'string' ? { name: m, dosage: '' } : m);
    } else if (editingConsultation.treatment && typeof editingConsultation.treatment === 'string') {
      rawTreatments = [{ name: editingConsultation.treatment, dosage: '' }];
    }

    let rawProcedures = [];
    if (Array.isArray(editingConsultation.procedures)) {
      rawProcedures = editingConsultation.procedures.map(p => ({
        id: p.id || ('proc-' + Date.now() + '-' + Math.random().toString(36).substr(2, 4)),
        name: p.name || '',
        cost: parseFloat(p.cost) || 0,
        notes: p.notes || ''
      }));
    }

    activeConsultationState = {
      diagnoses: rawDx,
      labs: rawLabs,
      imaging: rawImaging,
      treatments: rawTreatments,
      procedures: rawProcedures
    };
  } else {
    // Reset del estado temporal para nueva consulta
    activeConsultationState = {
      diagnoses: [],
      labs: [],
      imaging: [],
      treatments: [],
      procedures: []
    };
  }

  shouldRedirectToPrescriptionOnSave = false;

  const stateObj = getAppState();
  const doctorList = (Array.isArray(doctors) && doctors.length > 0)
    ? doctors
    : (stateObj.users || []).filter(u => String(u.role || '').toLowerCase().includes('medico'));
  const currentUser = stateObj.currentUser;
  const isUserDoctor = currentUser && String(currentUser.role || '').toLowerCase().includes('medico');

  let initialDoctor = (isUserDoctor && currentUser.name)
    ? currentUser.name
    : (patient.assignedDoctorName || (doctorList[0] ? doctorList[0].name : 'Dr. Carlos Mendoza'));
  let initialSpecialty = 'Medicina General';
  let initialDate = new Date().toISOString().split('T')[0];
  let initialTime = new Date().toTimeString().split(' ')[0].substring(0, 5);
  let initialReason = '';
  let initialSymptoms = '';
  let initialClinicalDiagnosis = '';
  let initialFee = '200.00';
  let initialReferralDoctor = '';
  let initialReferralNotes = '';
  let initialGyo = null;

  if (editingConsultation) {
    if (editingConsultation.doctor) initialDoctor = editingConsultation.doctor;
    if (editingConsultation.specialty) initialSpecialty = editingConsultation.specialty;
    if (editingConsultation.date) {
      try {
        const dObj = new Date(editingConsultation.date);
        if (!isNaN(dObj.getTime())) {
          initialDate = dObj.toISOString().split('T')[0];
          initialTime = dObj.toTimeString().split(' ')[0].substring(0, 5);
        }
      } catch (e) {}
    }
    if (editingConsultation.time) initialTime = editingConsultation.time;
    if (editingConsultation.reason) initialReason = editingConsultation.reason;
    if (editingConsultation.symptoms) initialSymptoms = editingConsultation.symptoms;
    if (editingConsultation.clinicalDiagnosis) initialClinicalDiagnosis = editingConsultation.clinicalDiagnosis;
    if (editingConsultation.fee !== undefined && editingConsultation.fee !== null) initialFee = parseFloat(editingConsultation.fee).toFixed(2);
    if (editingConsultation.referral) {
      initialReferralDoctor = editingConsultation.referral.doctorId || '';
      initialReferralNotes = editingConsultation.referral.notes || '';
    }
    if (editingConsultation.gyoData) {
      initialGyo = editingConsultation.gyoData;
    }
  } else {
    // Si es una nueva consulta, reflejar el motivo registrado en Admisión / Preconsulta
    initialReason = patient.currentReason || patient.reasonForConsultation || '';
    if (!initialReason && Array.isArray(patient.appointments) && patient.appointments.length > 0) {
      const todayStr = new Date().toISOString().split('T')[0];
      const todayAppt = patient.appointments.find(a => a.date === todayStr);
      if (todayAppt && todayAppt.notes) {
        initialReason = todayAppt.notes;
      }
    }
    if (!initialReason && patient.vitalSigns && patient.vitalSigns.length > 0 && patient.vitalSigns[0].reason) {
      initialReason = patient.vitalSigns[0].reason;
    }
  }

  // Obtener signos vitales recientes si existen
  const latestVitals = patient.vitalSigns && patient.vitalSigns.length > 0 ? patient.vitalSigns[0] : null;
  let vitalsAlertHtml = '';
  
  if (latestVitals) {
    vitalsAlertHtml = `
      <div style="background: rgba(0, 242, 254, 0.04); border: 1px solid rgba(0, 242, 254, 0.15); padding: 12px; border-radius: var(--radius-sm); margin-bottom: 1.5rem; font-size: 0.85rem; display: flex; align-items: center; justify-content: space-between;">
        <div>
          📌 <strong>Signos vitales de preconsulta disponibles:</strong> 
          T: ${latestVitals.temp}°C | P.A: ${latestVitals.bp_systolic}/${latestVitals.bp_diastolic} mmHg | F.C: ${latestVitals.heart_rate} lpm | SPO2: ${latestVitals.oxygen}% | Peso: ${latestVitals.weight}kg${latestVitals.glucose !== undefined && latestVitals.glucose !== null ? ` | GLT: ${latestVitals.glucose} mg/dL` : ''}
        </div>
        <div style="font-weight: bold; color: var(--accent-primary);">IMC: ${latestVitals.bmi}</div>
      </div>
    `;
  }

  const vitalsHeaderHtml = getPatientVitalsHeaderHtml(patient);

  let editModeBannerHtml = '';
  if (editingConsultation) {
    let dateFormatted = initialDate;
    try {
      dateFormatted = new Date(editingConsultation.date || initialDate).toLocaleDateString('es-GT');
    } catch(e) {}
    editModeBannerHtml = `
      <div style="background: rgba(245, 158, 11, 0.12); border: 1.5px solid #f59e0b; border-radius: var(--radius-sm); padding: 12px 16px; margin-bottom: 1.5rem; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px;">
        <div>
          <strong style="color: #f59e0b; font-size: 1rem; display: flex; align-items: center; gap: 6px;">
            <span>✏️</span> MODO EDICIÓN DE CONSULTA MÉDICA
          </strong>
          <div style="font-size: 0.85rem; color: var(--text-muted); margin-top: 2px;">
            Modificando consulta del <strong>${dateFormatted}</strong> | Médico: <strong>${initialDoctor}</strong> (ID: ${editingConsultation.id})
          </div>
        </div>
        <button type="button" id="btn-cancel-consultation-edit" class="btn btn-secondary btn-small" style="background: rgba(255,255,255,0.08); border-color: #f59e0b; color: #f59e0b; font-weight: bold; cursor: pointer;">
          ✕ Salir de Edición (Nueva Consulta)
        </button>
      </div>
    `;
  }

  const isGyO = initialSpecialty === 'Ginecología y Obstetricia' || !!initialGyo;
  const gyoDil = initialGyo && initialGyo.tactoVaginal ? (initialGyo.tactoVaginal.dilatacion || 0) : 0;
  const gyoBorr = initialGyo && initialGyo.tactoVaginal ? (initialGyo.tactoVaginal.borramiento || 0) : 0;
  const gyoAlt = initialGyo && initialGyo.tactoVaginal ? (initialGyo.tactoVaginal.altitud || '0') : '0';

  container.innerHTML = `
    ${vitalsHeaderHtml}
    ${editModeBannerHtml}
    <div class="glass-card">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1.5rem;">
        <h2 style="font-family: var(--font-heading); color: var(--accent-primary); margin: 0;">
          ${editingConsultation ? '✏️ Modificar Consulta Médica' : 'Nueva Consulta Clínica'}
        </h2>
        <span style="font-size: 0.85rem; padding: 4px 10px; background: rgba(255,255,255,0.05); border-radius: 12px; color: var(--text-muted);">Exp: ${patient.id}</span>
      </div>

      <form id="consult-record-form">
        <div class="form-row">
          <div class="form-group">
            <label for="c-doctor">Médico Evaluador Tratante</label>
            <select id="c-doctor" required class="form-control" style="font-weight: bold; color: var(--accent-primary);">
              ${doctorList.map(doc => `<option value="${doc.name}" ${doc.name === initialDoctor ? 'selected' : ''}>${doc.name}${doc.specialty ? ` (${doc.specialty})` : ''}</option>`).join('')}
              ${!doctorList.some(d => d.name === initialDoctor) && initialDoctor ? `<option value="${initialDoctor}" selected>${initialDoctor}</option>` : ''}
            </select>
          </div>
          <div class="form-group">
            <label for="c-specialty">Especialidad de Consulta</label>
            <select id="c-specialty" required>
              <option value="Medicina General" ${initialSpecialty === 'Medicina General' ? 'selected' : ''}>Medicina General</option>
              <option value="Cardiología" ${initialSpecialty === 'Cardiología' ? 'selected' : ''}>Cardiología</option>
              <option value="Pediatría" ${initialSpecialty === 'Pediatría' ? 'selected' : ''}>Pediatría</option>
              <option value="Ginecología y Obstetricia" ${initialSpecialty === 'Ginecología y Obstetricia' ? 'selected' : ''}>Ginecología y Obstetricia</option>
              <option value="Traumatología" ${initialSpecialty === 'Traumatología' ? 'selected' : ''}>Traumatología</option>
              <option value="Medicina Interna" ${initialSpecialty === 'Medicina Interna' ? 'selected' : ''}>Medicina Interna</option>
            </select>
          </div>
        </div>

        <div class="form-row">
          <div class="form-group">
            <label for="c-date">Fecha</label>
            <input type="date" id="c-date" value="${initialDate}" required>
          </div>
          <div class="form-group">
            <label for="c-time">Hora</label>
            <input type="time" id="c-time" value="${initialTime}" required>
          </div>
        </div>

        <div class="form-group">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
            <label for="c-reason" style="margin-bottom: 0;">
              Motivo de la Consulta
              ${!editingConsultation && initialReason ? `<small style="color: var(--accent-primary); font-weight: normal; margin-left: 6px;">(Registrado en Admisión / Preconsulta)</small>` : ''}
            </label>
            <button type="button" class="btn-dictate" data-target="c-reason" title="Dictado por voz" style="background: none; border: none; font-size: 0.95rem; cursor: pointer; padding: 2px 8px; border-radius: 4px; display: flex; align-items: center; gap: 4px; color: var(--text-muted); transition: all 0.2s;">
              <span class="mic-icon">🎙️</span> <span class="dictate-status" style="font-size: 0.75rem; font-weight: bold;">Dictar</span>
            </button>
          </div>
          <textarea id="c-reason" required placeholder="Ej. Paciente refiere dolor de garganta y fiebre de 2 días de evolución..." style="min-height: 80px;">${initialReason}</textarea>
        </div>

        <div class="form-group">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
            <label for="c-symptoms" style="margin-bottom: 0;">Síntomas / Examen Físico</label>
            <button type="button" class="btn-dictate" data-target="c-symptoms" title="Dictado por voz" style="background: none; border: none; font-size: 0.95rem; cursor: pointer; padding: 2px 8px; border-radius: 4px; display: flex; align-items: center; gap: 4px; color: var(--text-muted); transition: all 0.2s;">
              <span class="mic-icon">🎙️</span> <span class="dictate-status" style="font-size: 0.75rem; font-weight: bold;">Dictar</span>
            </button>
          </div>
          <textarea id="c-symptoms" required placeholder="Ej. Faringe congestiva con placas purulentas, ganglios submandibulares inflamados..." style="min-height: 100px;">${initialSymptoms}</textarea>
        </div>

        <!-- SECCIÓN ESPECIAL: GINECOLOGÍA Y OBSTETRICIA -->
        <div id="gyo-special-section" style="display: ${isGyO ? 'block' : 'none'}; background: rgba(0, 242, 254, 0.02); border: 1px solid rgba(0, 242, 254, 0.15); padding: 15px; border-radius: var(--radius-md); margin-top: 1rem; margin-bottom: 1.25rem;">
          <h4 style="color: var(--accent-primary); font-family: var(--font-heading); margin-top: 0; margin-bottom: 10px; border-bottom: 1px solid rgba(0, 242, 254, 0.15); padding-bottom: 4px; font-size: 0.95rem;">🔬 Información de Ginecología y Obstetricia</h4>
          
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 10px;">
            <div class="form-group" style="margin-bottom: 0;">
              <label>Fecha Última Regla (FUR)</label>
              <input type="date" id="gyo-fur" value="${initialGyo ? (initialGyo.fur || '') : ''}" style="width:100%;">
            </div>
            <div class="form-group" style="margin-bottom: 0;">
              <label>Edad Gestacional (EG)</label>
              <input type="text" id="gyo-eg" value="${initialGyo ? (initialGyo.eg || '') : ''}" readonly placeholder="Semanas y Días (se calcula desde FUR)" style="background: rgba(255,255,255,0.05); color: var(--accent-primary); font-weight: bold; cursor: not-allowed;">
            </div>
          </div>

          <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-bottom: 10px;">
            <div class="form-group" style="margin-bottom: 0;">
              <label>Número de Gestas</label>
              <input type="number" id="gyo-gestas" min="0" value="${initialGyo ? (initialGyo.gestas !== undefined ? initialGyo.gestas : 0) : 0}" placeholder="Ej. 1" style="width:100%;">
            </div>
            <div class="form-group" style="margin-bottom: 0;">
              <label>Número de Partos</label>
              <input type="number" id="gyo-partos" min="0" value="${initialGyo ? (initialGyo.partos !== undefined ? initialGyo.partos : 0) : 0}" placeholder="Ej. 0" style="width:100%;">
            </div>
            <div class="form-group" style="margin-bottom: 0;">
              <label>Abortos Previos</label>
              <input type="number" id="gyo-abortos" min="0" value="${initialGyo ? (initialGyo.abortos !== undefined ? initialGyo.abortos : 0) : 0}" placeholder="Ej. 0" style="width:100%;">
            </div>
          </div>

          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 10px;">
            <div class="form-group" style="margin-bottom: 0;">
              <label>Altura Uterina (cm)</label>
              <input type="number" id="gyo-altura-uterina" min="0" step="0.1" value="${initialGyo ? (initialGyo.alturaUterina || 0) : 0}" placeholder="Ej. 28" style="width:100%;">
            </div>
            <div class="form-group" style="margin-bottom: 0;">
              <label>Frecuencia Cardiaca Fetal (FCF - lpm)</label>
              <input type="number" id="gyo-fcf" min="0" value="${initialGyo ? (initialGyo.fcf || 0) : 0}" placeholder="Ej. 140" style="width:100%;">
            </div>
          </div>

          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 10px;">
            <div class="form-group" style="margin-bottom: 0;">
              <label>Actividad Uterina</label>
              <select id="gyo-actividad-uterina" style="width:100%; padding:8px; border-radius: var(--radius-sm); border:1px solid var(--border-color); background:var(--bg-card); color:var(--text-primary);">
                <option value="No" ${initialGyo && initialGyo.actividadUterina === 'No' ? 'selected' : ''}>No</option>
                <option value="Si" ${initialGyo && initialGyo.actividadUterina === 'Si' ? 'selected' : ''}>Si</option>
              </select>
            </div>
            <div class="form-group" style="margin-bottom: 0;">
              <label>Movimientos Fetales</label>
              <select id="gyo-movimientos-fetales" style="width:100%; padding:8px; border-radius: var(--radius-sm); border:1px solid var(--border-color); background:var(--bg-card); color:var(--text-primary);">
                <option value="Si" ${!initialGyo || initialGyo.movimientosFetales === 'Si' ? 'selected' : ''}>Si</option>
                <option value="No" ${initialGyo && initialGyo.movimientosFetales === 'No' ? 'selected' : ''}>No</option>
              </select>
            </div>
          </div>

          <div style="border-top: 1px dashed rgba(0, 242, 254, 0.15); padding-top: 8px; margin-top: 10px;">
            <span style="font-weight: bold; font-size: 0.82rem; color: var(--accent-secondary); display: block; margin-bottom: 6px;">Tacto Vaginal</span>
            <div style="display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px;">
              <div class="form-group" style="margin-bottom: 0;">
                <label>Dilatación (cm)</label>
                <input type="number" id="gyo-tacto-dilatacion" min="0" max="10" value="${gyoDil}" placeholder="Ej. 4" style="width:100%;">
              </div>
              <div class="form-group" style="margin-bottom: 0;">
                <label>Borramiento (%)</label>
                <input type="number" id="gyo-tacto-borramiento" min="0" max="100" value="${gyoBorr}" placeholder="Ej. 80" style="width:100%;">
              </div>
              <div class="form-group" style="margin-bottom: 0;">
                <label>Altitud de Presentación</label>
                <select id="gyo-tacto-altitud" style="width:100%; padding:8px; border-radius: var(--radius-sm); border:1px solid var(--border-color); background:var(--bg-card); color:var(--text-primary);">
                  <option value="-3" ${gyoAlt === '-3' ? 'selected' : ''}>-3</option>
                  <option value="-2" ${gyoAlt === '-2' ? 'selected' : ''}>-2</option>
                  <option value="-1" ${gyoAlt === '-1' ? 'selected' : ''}>-1</option>
                  <option value="0" ${gyoAlt === '0' ? 'selected' : ''}>0</option>
                  <option value="+1" ${gyoAlt === '+1' ? 'selected' : ''}>+1</option>
                  <option value="+2" ${gyoAlt === '+2' ? 'selected' : ''}>+2</option>
                  <option value="+3" ${gyoAlt === '+3' ? 'selected' : ''}>+3</option>
                </select>
              </div>
            </div>
          </div>
          
          <div style="border-top: 1px dashed rgba(0, 242, 254, 0.2); padding-top: 12px; margin-top: 15px; text-align: center;">
            <button type="button" class="btn btn-outline-info" id="btn-open-partograma" style="width: 100%; display: flex; align-items: center; justify-content: center; gap: 8px; font-weight: bold; padding: 10px;">
              <span>📈</span> Monitoreo de Partograma (Fase Activa de Parto)
            </button>
          </div>
        </div>

        <div class="form-group" style="margin-top: 1.25rem;">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
            <label for="c-clinical-diagnosis" style="margin-bottom: 0; font-weight: 700; color: var(--accent-primary);">Diagnóstico Clínico del Médico</label>
            <button type="button" class="btn-dictate" data-target="c-clinical-diagnosis" title="Dictado por voz" style="background: none; border: none; font-size: 0.95rem; cursor: pointer; padding: 2px 8px; border-radius: 4px; display: flex; align-items: center; gap: 4px; color: var(--text-muted); transition: all 0.2s;">
              <span class="mic-icon">🎙️</span> <span class="dictate-status" style="font-size: 0.75rem; font-weight: bold; color: var(--accent-primary);">Dictar</span>
            </button>
          </div>
          <textarea id="c-clinical-diagnosis" required placeholder="Escriba el Diagnóstico Clínico del médico (Ej. Amigdalitis Aguda Bacteriana, Síndrome Febril, HTA no controlada...)" style="min-height: 90px; border: 1px solid var(--accent-primary); border-radius: var(--radius-sm);">${initialClinicalDiagnosis}</textarea>
        </div>

        <!-- SECCIÓN: PROCEDIMIENTOS REALIZADOS EN CONSULTA (CURACIONES, PARACENTESIS, SUTURAS, ETC.) -->
        <div class="glass-card" style="background: rgba(0, 242, 254, 0.03); border: 1px solid rgba(0, 242, 254, 0.2); padding: 1.25rem; border-radius: var(--radius-sm); margin-top: 1.5rem; margin-bottom: 1.5rem;">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.75rem; flex-wrap: wrap; gap: 8px;">
            <div>
              <h4 style="margin: 0; color: var(--accent-primary); display: flex; align-items: center; gap: 8px; font-size: 1rem; font-family: var(--font-heading);">
                <span>🩹</span> Procedimientos Clínicos en Consulta (Curaciones, Paracentesis, etc.)
              </h4>
              <p style="font-size: 0.8rem; color: var(--text-muted); margin: 3px 0 0 0;">
                Registre curaciones, punciones o procedimientos menores efectuados. El costo se asigna manualmente y se sumará a la factura del paciente.
              </p>
            </div>
            <div id="procedures-total-badge" style="background: rgba(0, 242, 254, 0.1); border: 1px solid var(--accent-primary); padding: 4px 12px; border-radius: 20px; font-size: 0.85rem; font-weight: bold; color: var(--accent-primary);">
              Subtotal Procedimientos: Q0.00
            </div>
          </div>

          <!-- Entradas para agregar procedimiento -->
          <div style="display: grid; grid-template-columns: 2fr 1fr 1.5fr auto; gap: 10px; align-items: flex-end; background: rgba(255,255,255,0.02); padding: 10px; border-radius: 6px; border: 1px solid var(--border-color);">
            <div class="form-group" style="margin: 0;">
              <label for="proc-name-input" style="font-size: 0.8rem; color: var(--text-muted); margin-bottom: 4px;">Procedimiento Realizado:</label>
              <input type="text" id="proc-name-input" list="list-common-procedures" placeholder="Ej. Curación simple, Paracentesis..." style="width: 100%; padding: 8px; font-size: 0.85rem; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
              <datalist id="list-common-procedures">
                ${COMMON_PROCEDURES_CATALOG.map(cp => `<option value="${cp.name}">${cp.name} (Sugerido: Q${cp.defaultCost.toFixed(2)})</option>`).join('')}
              </datalist>
            </div>

            <div class="form-group" style="margin: 0;">
              <label for="proc-cost-input" style="font-size: 0.8rem; color: var(--text-muted); margin-bottom: 4px;">Costo Manual (Q) *:</label>
              <input type="number" id="proc-cost-input" step="0.01" min="0" placeholder="0.00" style="width: 100%; padding: 8px; font-size: 0.85rem; font-weight: bold; border-radius: var(--radius-sm); border: 1.5px solid var(--accent-primary); background: var(--bg-card); color: var(--accent-primary);">
            </div>

            <div class="form-group" style="margin: 0;">
              <label for="proc-notes-input" style="font-size: 0.8rem; color: var(--text-muted); margin-bottom: 4px;">Detalle / Observación:</label>
              <input type="text" id="proc-notes-input" placeholder="Ej. 3 puntos nylon 4-0 en ceja izquierda" style="width: 100%; padding: 8px; font-size: 0.85rem; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>

            <div>
              <button type="button" class="btn btn-primary" id="btn-add-procedure-row" style="padding: 8px 14px; font-size: 0.85rem; height: 36px; display: flex; align-items: center; gap: 6px; font-weight: bold; white-space: nowrap;">
                <span>➕</span> Agregar
              </button>
            </div>
          </div>

          <!-- Accesos Rápidos de Procedimientos Comunes -->
          <div style="margin-top: 8px; display: flex; gap: 6px; flex-wrap: wrap; align-items: center;">
            <span style="font-size: 0.75rem; color: var(--text-muted); font-weight: bold;">Accesos rápidos:</span>
            <button type="button" class="btn-quick-proc" data-name="Curación Simple" data-cost="75.00" style="font-size: 0.75rem; padding: 3px 8px; border-radius: 12px; background: rgba(255,255,255,0.05); border: 1px solid var(--border-color); color: var(--text-primary); cursor: pointer;">🩹 Curación (Q75)</button>
            <button type="button" class="btn-quick-proc" data-name="Paracentesis" data-cost="350.00" style="font-size: 0.75rem; padding: 3px 8px; border-radius: 12px; background: rgba(255,255,255,0.05); border: 1px solid var(--border-color); color: var(--text-primary); cursor: pointer;">💧 Paracentesis (Q350)</button>
            <button type="button" class="btn-quick-proc" data-name="Sutura de Herida" data-cost="150.00" style="font-size: 0.75rem; padding: 3px 8px; border-radius: 12px; background: rgba(255,255,255,0.05); border: 1px solid var(--border-color); color: var(--text-primary); cursor: pointer;">🧵 Sutura (Q150)</button>
            <button type="button" class="btn-quick-proc" data-name="Nebulización" data-cost="60.00" style="font-size: 0.75rem; padding: 3px 8px; border-radius: 12px; background: rgba(255,255,255,0.05); border: 1px solid var(--border-color); color: var(--text-primary); cursor: pointer;">💨 Nebulización (Q60)</button>
            <button type="button" class="btn-quick-proc" data-name="Colocación de Sonda Foley" data-cost="125.00" style="font-size: 0.75rem; padding: 3px 8px; border-radius: 12px; background: rgba(255,255,255,0.05); border: 1px solid var(--border-color); color: var(--text-primary); cursor: pointer;">💉 Sonda Foley (Q125)</button>
            <button type="button" class="btn-quick-proc" data-name="Lavado de Oído" data-cost="100.00" style="font-size: 0.75rem; padding: 3px 8px; border-radius: 12px; background: rgba(255,255,255,0.05); border: 1px solid var(--border-color); color: var(--text-primary); cursor: pointer;">👂 Lavado Oído (Q100)</button>
            <button type="button" class="btn-quick-proc" data-name="Drenaje de Absceso" data-cost="175.00" style="font-size: 0.75rem; padding: 3px 8px; border-radius: 12px; background: rgba(255,255,255,0.05); border: 1px solid var(--border-color); color: var(--text-primary); cursor: pointer;">🔪 Drenaje Absceso (Q175)</button>
            <button type="button" class="btn-quick-proc" data-name="Retiro de Puntos" data-cost="50.00" style="font-size: 0.75rem; padding: 3px 8px; border-radius: 12px; background: rgba(255,255,255,0.05); border: 1px solid var(--border-color); color: var(--text-primary); cursor: pointer;">✂️ Retiro Puntos (Q50)</button>
            <button type="button" class="btn-quick-proc" data-name="Toracocentesis" data-cost="450.00" style="font-size: 0.75rem; padding: 3px 8px; border-radius: 12px; background: rgba(255,255,255,0.05); border: 1px solid var(--border-color); color: var(--text-primary); cursor: pointer;">🫁 Toracocentesis (Q450)</button>
          </div>

          <!-- Listado tabular de procedimientos agregados -->
          <div id="procedures-table-container" style="margin-top: 12px; display: none; background: rgba(0,0,0,0.15); border: 1px solid var(--border-color); border-radius: 6px; padding: 8px;">
            <table style="width: 100%; border-collapse: collapse; font-size: 0.85rem;">
              <thead>
                <tr style="border-bottom: 1px solid var(--border-color); color: var(--text-muted); text-align: left;">
                  <th style="padding: 6px 8px;">Procedimiento</th>
                  <th style="padding: 6px 8px;">Detalle / Observaciones</th>
                  <th style="padding: 6px 8px; text-align: right; width: 120px;">Costo (Q)</th>
                  <th style="padding: 6px 8px; text-align: center; width: 50px;"></th>
                </tr>
              </thead>
              <tbody id="procedures-table-body">
                <!-- Se inyecta dinámicamente -->
              </tbody>
            </table>
          </div>
        </div>

        <!-- Interconsulta / Referencia Médica -->
        <div style="background: rgba(157, 78, 221, 0.04); border: 1px solid rgba(157, 78, 221, 0.25); padding: 1.25rem; border-radius: var(--radius-sm); margin-top: 1.5rem; margin-bottom: 1.5rem;">
          <h4 style="margin-bottom: 0.5rem; color: var(--accent-secondary); display: flex; align-items: center; gap: 8px;">
            <span>🤝</span> Interconsulta / Referencia Médica (Opcional)
          </h4>
          <p style="font-size: 0.8rem; color: var(--text-muted); margin-bottom: 1rem;">
            Si refiere este paciente a otro médico o especialista de la clínica, el médico seleccionado obtendrá acceso de visualización al expediente completo del paciente.
          </p>
          <div class="form-row">
            <div class="form-group" style="flex: 1;">
              <label for="c-referral-doctor">Médico Receptor (Referido)</label>
              <select id="c-referral-doctor">
                <option value="">Sin Interconsulta (Ninguno)</option>
                ${doctors.filter(d => d.id !== patient.assignedDoctorId).map(d => `<option value="${d.id}" ${initialReferralDoctor === d.id ? 'selected' : ''}>${d.name} (${d.specialty || 'Especialista'}) - Col. ${d.license || 'N/A'}</option>`).join('')}
              </select>
            </div>
          </div>
          <div class="form-group" style="margin-bottom: 0;">
            <label for="c-referral-notes">Motivo o Notas de la Interconsulta</label>
            <textarea id="c-referral-notes" placeholder="Ej. Se solicita evaluación cardiológica por soplo sistólico detectado..." style="min-height: 60px;">${initialReferralNotes}</textarea>
          </div>
        </div>

        <!-- Resumen Interactivo de Elementos, Diagnósticos CIE-10, Labs, Imágenes y Medicamentos -->
        <div class="glass-card" id="active-consultation-items-summary" style="background: rgba(255, 255, 255, 0.02); border: 1px solid var(--border-color); padding: 1.25rem; border-radius: var(--radius-sm); margin-top: 1.5rem; margin-bottom: 1.5rem;">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.75rem; flex-wrap: wrap; gap: 8px;">
            <h4 style="margin: 0; color: var(--accent-primary); display: flex; align-items: center; gap: 8px; font-size: 1rem; font-family: var(--font-heading);">
              <span>📋</span> Elementos, Diagnósticos y Auxiliares de la Consulta
            </h4>
            <span style="font-size: 0.8rem; color: var(--text-muted);">
              Puede quitar elementos con ✕ o agregar nuevos manualmente o usando el Asistente
            </span>
          </div>

          <!-- Diagnósticos CIE-10 Activos -->
          <div style="margin-bottom: 12px;">
            <div style="font-size: 0.85rem; font-weight: bold; color: var(--text-primary); margin-bottom: 6px;">
              🏷️ Diagnósticos CIE-10 Vinculados:
            </div>
            <div id="active-dx-chips-container" style="display: flex; flex-wrap: wrap; gap: 6px; min-height: 28px; margin-bottom: 8px;">
              <!-- chips de diagnósticos -->
            </div>
            <div style="display: flex; gap: 8px; flex-wrap: wrap;">
              <input type="text" id="input-quick-add-dx-code" placeholder="Código (ej. J03.9)" style="width: 130px; font-size: 0.82rem; padding: 4px 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
              <input type="text" id="input-quick-add-dx-desc" placeholder="Descripción del diagnóstico..." style="flex: 1; min-width: 180px; font-size: 0.82rem; padding: 4px 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
              <button type="button" id="btn-quick-add-dx" class="btn btn-secondary btn-small" style="font-size: 0.8rem; padding: 4px 10px;">➕ Agregar Dx</button>
            </div>
          </div>

          <!-- Exámenes de Laboratorio Activos -->
          <div style="margin-bottom: 12px; border-top: 1px dashed rgba(255,255,255,0.08); padding-top: 10px;">
            <div style="font-size: 0.85rem; font-weight: bold; color: var(--accent-primary); margin-bottom: 6px;">
              🔬 Órdenes de Laboratorio:
            </div>
            <div id="active-labs-chips-container" style="display: flex; flex-wrap: wrap; gap: 6px; min-height: 28px; margin-bottom: 8px;">
              <!-- chips de laboratorios -->
            </div>
            <div style="display: flex; gap: 8px; flex-wrap: wrap;">
              <input type="text" id="input-quick-add-lab" placeholder="Nombre de examen de laboratorio (ej. Hematología Completa, Examen de Orina...)" style="flex: 1; min-width: 200px; font-size: 0.82rem; padding: 4px 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
              <button type="button" id="btn-quick-add-lab" class="btn btn-secondary btn-small" style="font-size: 0.8rem; padding: 4px 10px;">➕ Agregar Lab</button>
            </div>
          </div>

          <!-- Estudios de Imagenología Activos -->
          <div style="margin-bottom: 12px; border-top: 1px dashed rgba(255,255,255,0.08); padding-top: 10px;">
            <div style="font-size: 0.85rem; font-weight: bold; color: var(--accent-secondary); margin-bottom: 6px;">
              🖼️ Órdenes de Imagenología:
            </div>
            <div id="active-imaging-chips-container" style="display: flex; flex-wrap: wrap; gap: 6px; min-height: 28px; margin-bottom: 8px;">
              <!-- chips de imagenología -->
            </div>
            <div style="display: flex; gap: 8px; flex-wrap: wrap;">
              <input type="text" id="input-quick-add-img" placeholder="Nombre de estudio de imagenología (ej. Rayos X de Tórax, Ultrasonido Abdominal...)" style="flex: 1; min-width: 200px; font-size: 0.82rem; padding: 4px 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
              <button type="button" id="btn-quick-add-img" class="btn btn-secondary btn-small" style="font-size: 0.8rem; padding: 4px 10px;">➕ Agregar Imagen</button>
            </div>
          </div>

          <!-- Medicamentos y Tratamientos Activos -->
          <div style="border-top: 1px dashed rgba(255,255,255,0.08); padding-top: 10px;">
            <div style="font-size: 0.85rem; font-weight: bold; color: var(--accent-success); margin-bottom: 6px;">
              💊 Medicamentos / Tratamiento Prescrito:
            </div>
            <div id="active-treatments-chips-container" style="display: flex; flex-wrap: wrap; gap: 6px; min-height: 28px; margin-bottom: 8px;">
              <!-- chips de tratamientos -->
            </div>
            <div style="display: flex; gap: 8px; flex-wrap: wrap;">
              <input type="text" id="input-quick-add-tx-name" placeholder="Medicamento / Presentación (ej. Amoxicilina 500mg)..." style="flex: 1; min-width: 160px; font-size: 0.82rem; padding: 4px 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
              <input type="text" id="input-quick-add-tx-dose" placeholder="Dosis / Indicación (ej. 1 tableta c/8h x 7 días)..." style="flex: 1; min-width: 160px; font-size: 0.82rem; padding: 4px 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
              <button type="button" id="btn-quick-add-tx" class="btn btn-secondary btn-small" style="font-size: 0.8rem; padding: 4px 10px;">➕ Agregar Tx</button>
            </div>
          </div>
        </div>

        <!-- Asistente Clínico Inteligente -->
        <div class="smart-assistant">
          <div class="smart-assistant-header">
            <span class="assistant-logo">⚡</span>
            <span class="smart-assistant-title">Asistente Clínico Inteligente (CIE-10)</span>
          </div>
          <div class="smart-assistant-body">
            <p style="font-size: 0.85rem; color: var(--text-muted); margin-bottom: 10px;">
              El asistente busca automáticamente diagnósticos del CIE-10 y recomienda laboratorios o imágenes según el motivo y examen físico.
            </p>
            <div id="assistant-suggestions-container">
              <span style="font-size: 0.85rem; font-style: italic; color: var(--text-muted);">Empiece a escribir en el motivo o síntomas para ver sugerencias...</span>
            </div>
          </div>
        </div>

        <div class="form-row" style="margin-top: 1.5rem; align-items: flex-end; flex-wrap: wrap; gap: 15px;">
          <div class="form-group" style="max-width: 200px; margin-bottom: 0;">
            <label for="c-fee">Cobro Consulta (Q)</label>
            <input type="number" id="c-fee" value="${initialFee}" step="1" min="0" required>
          </div>
          <div id="total-consult-factura-badge" style="background: rgba(16, 185, 129, 0.1); border: 1.5px solid var(--accent-success); padding: 8px 14px; border-radius: 6px; font-size: 0.88rem; color: var(--accent-success); font-weight: bold; display: flex; align-items: center; gap: 8px; margin-bottom: 0;">
            <span>🧾 Total Factura (Consulta + Procedimientos):</span> <strong id="lbl-total-factura-amount">Q${initialFee}</strong>
          </div>
          <div id="assistant-action-buttons-container" style="display: flex; gap: 10px; align-items: center; margin-bottom: 0; padding-bottom: 0; margin-left: auto;">
            <!-- Botones de acciones del asistente se renderizan aquí -->
          </div>
        </div>

        <div style="display: flex; gap: 1rem; justify-content: flex-end; align-items: center; margin-top: 1.5rem; border-top: 1px solid var(--border-color); padding-top: 1.5rem; flex-wrap: wrap;">
          <button type="button" class="btn btn-secondary" id="btn-reset-consult">
            ${editingConsultation ? 'Cancelar Edición' : 'Cancelar'}
          </button>
          <button type="submit" class="btn btn-primary" style="${editingConsultation ? 'background: #f59e0b; border-color: #f59e0b;' : ''}">
            ${editingConsultation ? '💾 Guardar Cambios en Consulta' : 'Grabar Consulta'}
          </button>
        </div>
      </form>
    </div>
  `;

  // Inicializar Resumen Interactivo de Elementos
  renderActiveConsultationItemsSummary();

  // Binds para Agregar Rápido de Diagnósticos, Labs, Imágenes y Tratamientos
  const btnQuickDx = document.getElementById('btn-quick-add-dx');
  const inQuickDxCode = document.getElementById('input-quick-add-dx-code');
  const inQuickDxDesc = document.getElementById('input-quick-add-dx-desc');
  if (btnQuickDx && inQuickDxCode && inQuickDxDesc) {
    btnQuickDx.addEventListener('click', () => {
      const code = inQuickDxCode.value.trim().toUpperCase() || 'Z00.0';
      const desc = inQuickDxDesc.value.trim();
      if (!desc) {
        alert("Por favor ingrese la descripción o nombre del diagnóstico.");
        inQuickDxDesc.focus();
        return;
      }
      activeConsultationState.diagnoses.push({ code, description: desc });
      inQuickDxCode.value = '';
      inQuickDxDesc.value = '';
      renderActiveConsultationItemsSummary();
      updateAssistantActionButtons();
    });
  }

  const btnQuickLab = document.getElementById('btn-quick-add-lab');
  const inQuickLab = document.getElementById('input-quick-add-lab');
  if (btnQuickLab && inQuickLab) {
    btnQuickLab.addEventListener('click', () => {
      const labName = inQuickLab.value.trim();
      if (!labName) {
        alert("Por favor ingrese el nombre del examen de laboratorio.");
        inQuickLab.focus();
        return;
      }
      activeConsultationState.labs.push(labName);
      inQuickLab.value = '';
      renderActiveConsultationItemsSummary();
      updateAssistantActionButtons();
    });
  }

  const btnQuickImg = document.getElementById('btn-quick-add-img');
  const inQuickImg = document.getElementById('input-quick-add-img');
  if (btnQuickImg && inQuickImg) {
    btnQuickImg.addEventListener('click', () => {
      const imgName = inQuickImg.value.trim();
      if (!imgName) {
        alert("Por favor ingrese el nombre del estudio de imagenología.");
        inQuickImg.focus();
        return;
      }
      activeConsultationState.imaging.push(imgName);
      inQuickImg.value = '';
      renderActiveConsultationItemsSummary();
      updateAssistantActionButtons();
    });
  }

  const btnQuickTx = document.getElementById('btn-quick-add-tx');
  const inQuickTxName = document.getElementById('input-quick-add-tx-name');
  const inQuickTxDose = document.getElementById('input-quick-add-tx-dose');
  if (btnQuickTx && inQuickTxName && inQuickTxDose) {
    btnQuickTx.addEventListener('click', () => {
      const txName = inQuickTxName.value.trim();
      const txDose = inQuickTxDose.value.trim();
      if (!txName) {
        alert("Por favor ingrese el nombre del medicamento o tratamiento.");
        inQuickTxName.focus();
        return;
      }
      activeConsultationState.treatments.push({ name: txName, dosage: txDose });
      inQuickTxName.value = '';
      inQuickTxDose.value = '';
      renderActiveConsultationItemsSummary();
      updateAssistantActionButtons();
    });
  }

  // Cancelar modo edición
  const btnCancelEdit = document.getElementById('btn-cancel-consultation-edit');
  if (btnCancelEdit) {
    btnCancelEdit.addEventListener('click', () => {
      activeEditingConsultationId = null;
      renderConsultationHistory(patient);
      renderConsultationForm(patient, doctors);
    });
  }

  // Bind en tiempo real para activar el Asistente Clínico Inteligente
  const reasonInput = document.getElementById('c-reason');
  const symptomsInput = document.getElementById('c-symptoms');

  const handleInputTrigger = () => {
    const combinedText = `${reasonInput.value} ${symptomsInput.value}`;
    const dob = new Date(patient.birthdate);
    const age = Math.abs(new Date(Date.now() - dob.getTime()).getUTCFullYear() - 1970);
    triggerClinicalAssistant(combinedText, patient.gender, age);
  };

  reasonInput.addEventListener('input', handleInputTrigger);
  symptomsInput.addEventListener('input', handleInputTrigger);

  // Si ya hay un motivo registrado proveniente de Admisión o Preconsulta, activar el asistente automáticamente
  if (reasonInput.value && reasonInput.value.trim()) {
    handleInputTrigger();
  }

  // Manejador de Procedimientos Clínicos y Curaciones
  const procNameInput = document.getElementById('proc-name-input');
  const procCostInput = document.getElementById('proc-cost-input');
  const procNotesInput = document.getElementById('proc-notes-input');
  const btnAddProc = document.getElementById('btn-add-procedure-row');
  const procTableContainer = document.getElementById('procedures-table-container');
  const procTableBody = document.getElementById('procedures-table-body');
  const procTotalBadge = document.getElementById('procedures-total-badge');
  const lblTotalFactura = document.getElementById('lbl-total-factura-amount');
  const feeInput = document.getElementById('c-fee');

  // Auto-completar costo sugerido si se selecciona del catálogo común
  if (procNameInput) {
    procNameInput.addEventListener('input', () => {
      const val = procNameInput.value.trim();
      const matched = COMMON_PROCEDURES_CATALOG.find(c => c.name.toLowerCase() === val.toLowerCase());
      if (matched && (!procCostInput.value || procCostInput.value === '0' || procCostInput.value === '0.00' || procCostInput.value === '')) {
        procCostInput.value = matched.defaultCost.toFixed(2);
      }
    });
  }

  // Quick Chips de Procedimientos
  container.querySelectorAll('.btn-quick-proc').forEach(chip => {
    chip.addEventListener('click', (e) => {
      e.preventDefault();
      const name = chip.getAttribute('data-name');
      const cost = chip.getAttribute('data-cost');
      if (procNameInput) procNameInput.value = name;
      if (procCostInput) procCostInput.value = cost;
      if (procNotesInput) procNotesInput.focus();
    });
  });

  const updateProceduresUI = () => {
    const list = activeConsultationState.procedures || [];
    const totalProcCost = list.reduce((sum, p) => sum + (parseFloat(p.cost) || 0), 0);
    const consultFee = parseFloat(feeInput ? feeInput.value : 200) || 0;
    const grandTotal = consultFee + totalProcCost;

    if (procTotalBadge) {
      procTotalBadge.textContent = `Subtotal Procedimientos: Q${totalProcCost.toFixed(2)}`;
    }
    if (lblTotalFactura) {
      lblTotalFactura.textContent = `Q${grandTotal.toFixed(2)}`;
    }

    if (list.length === 0) {
      if (procTableContainer) procTableContainer.style.display = 'none';
      if (procTableBody) procTableBody.innerHTML = '';
      return;
    }

    if (procTableContainer) procTableContainer.style.display = 'block';
    if (procTableBody) {
      procTableBody.innerHTML = list.map((pr, idx) => `
        <tr style="border-bottom: 1px solid rgba(255,255,255,0.04);">
          <td style="padding: 6px 8px; font-weight: bold; color: var(--accent-primary);">
            🩹 ${pr.name}
          </td>
          <td style="padding: 6px 8px; color: var(--text-muted); font-size: 0.8rem;">
            ${pr.notes || '<span style="font-style:italic;">Sin observaciones</span>'}
          </td>
          <td style="padding: 6px 8px; text-align: right; font-weight: bold; color: var(--accent-success); font-family: monospace;">
            Q${parseFloat(pr.cost || 0).toFixed(2)}
          </td>
          <td style="padding: 6px 8px; text-align: center;">
            <button type="button" class="btn-del-proc-item" data-idx="${idx}" style="background: none; border: none; color: #ef4444; cursor: pointer; font-size: 0.9rem; line-height: 1;" title="Eliminar Procedimiento">🗑️</button>
          </td>
        </tr>
      `).join('');

      procTableBody.querySelectorAll('.btn-del-proc-item').forEach(btn => {
        btn.addEventListener('click', () => {
          const idx = parseInt(btn.getAttribute('data-idx'));
          activeConsultationState.procedures.splice(idx, 1);
          updateProceduresUI();
        });
      });
    }
  };

  if (btnAddProc) {
    btnAddProc.addEventListener('click', (e) => {
      e.preventDefault();
      const name = procNameInput ? procNameInput.value.trim() : '';
      if (!name) {
        alert("Por favor ingrese el nombre del procedimiento realizado (ej. Curación simple, Paracentesis, etc.).");
        if (procNameInput) procNameInput.focus();
        return;
      }
      const rawCost = procCostInput ? procCostInput.value : '';
      const cost = parseFloat(rawCost);
      if (isNaN(cost) || cost < 0) {
        alert("Por favor ingrese un costo válido (ej. 75.00, 150.00, o 0 para cortesía).");
        if (procCostInput) procCostInput.focus();
        return;
      }
      const notes = procNotesInput ? procNotesInput.value.trim() : '';

      activeConsultationState.procedures = activeConsultationState.procedures || [];
      activeConsultationState.procedures.push({
        id: 'proc-' + Date.now(),
        name,
        cost,
        notes
      });

      if (procNameInput) procNameInput.value = '';
      if (procCostInput) procCostInput.value = '';
      if (procNotesInput) procNotesInput.value = '';

      updateProceduresUI();
    });
  }

  if (feeInput) {
    feeInput.addEventListener('input', updateProceduresUI);
  }

  // Inicializar UI de procedimientos
  updateProceduresUI();

  // Manejadores especiales para Ginecología y Obstetricia
  const specialtySelect = document.getElementById('c-specialty');
  const gyoSection = document.getElementById('gyo-special-section');
  if (specialtySelect && gyoSection) {
    specialtySelect.addEventListener('change', (e) => {
      if (e.target.value === 'Ginecología y Obstetricia') {
        gyoSection.style.display = 'block';
      } else {
        gyoSection.style.display = 'none';
      }
    });
  }

  const furInput = document.getElementById('gyo-fur');
  const egInput = document.getElementById('gyo-eg');
  if (furInput && egInput) {
    furInput.addEventListener('change', () => {
      const val = furInput.value;
      if (!val) {
        egInput.value = '';
        return;
      }
      const furDate = new Date(val);
      const today = new Date();
      furDate.setHours(0,0,0,0);
      today.setHours(0,0,0,0);

      const diffMs = today.getTime() - furDate.getTime();
      if (diffMs < 0) {
        egInput.value = 'Fecha inválida (es a futuro)';
        return;
      }

      const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
      const weeks = Math.floor(diffDays / 7);
      const days = diffDays % 7;

      egInput.value = `${weeks} semanas y ${days} días`;
    });
  }

  // --- CONTROLADOR DE PARTOGRAMA ---
  const btnOpenPartogram = document.getElementById('btn-open-partograma');
  const partogramModal = document.getElementById('partogram-modal');
  const btnClosePartogram = document.getElementById('btn-close-partograma');
  const btnClosePartogramFooter = document.getElementById('btn-close-partograma-footer');
  
  if (btnOpenPartogram && partogramModal) {
    const closePartogramModal = () => { partogramModal.style.display = 'none'; };
    btnClosePartogram.onclick = closePartogramModal;
    btnClosePartogramFooter.onclick = closePartogramModal;

    btnOpenPartogram.onclick = (e) => {
      e.preventDefault();
      partogramModal.style.display = 'flex';
      initPartogramUI();
    };
  }

  function initPartogramUI() {
    const stateObj = getAppState();
    const pObj = stateObj.patients.find(p => p.id === patient.id);
    if (!pObj.partograms) pObj.partograms = [];

    const activePartogram = pObj.partograms.find(part => part.status === 'active');
    const startSection = document.getElementById('partogram-start-section');
    const activeSection = document.getElementById('partogram-active-section');
    const formsSidebar = document.getElementById('partogram-forms-sidebar');

    if (activePartogram) {
      startSection.style.display = 'none';
      activeSection.style.display = 'flex';
      formsSidebar.style.display = 'flex';

      // Prefill next relative hour
      const lastHour = activePartogram.readings.length > 0 
        ? Math.max(...activePartogram.readings.map(r => r.hour)) 
        : -0.5;
      document.getElementById('p-form-hour').value = lastHour + 0.5;
      
      const now = new Date();
      document.getElementById('p-form-realtime').value = now.toTimeString().substring(0, 5);

      // Render Charts & Table
      renderPartogram(activePartogram);
    } else {
      startSection.style.display = 'block';
      activeSection.style.display = 'none';
      formsSidebar.style.display = 'none';
    }
  }

  // Iniciar nuevo partograma
  const btnStartPartogram = document.getElementById('btn-start-new-partogram');
  if (btnStartPartogram) {
    btnStartPartogram.onclick = () => {
      const stateObj = getAppState();
      const pObj = stateObj.patients.find(p => p.id === patient.id);
      if (!pObj.partograms) pObj.partograms = [];

      const furVal = document.getElementById('gyo-fur') ? document.getElementById('gyo-fur').value : '';
      const egVal = document.getElementById('gyo-eg') ? document.getElementById('gyo-eg').value : '';
      const gestasVal = document.getElementById('gyo-gestas') ? parseInt(document.getElementById('gyo-gestas').value) || 0 : 0;
      const partosVal = document.getElementById('gyo-partos') ? parseInt(document.getElementById('gyo-partos').value) || 0 : 0;
      const abortosVal = document.getElementById('gyo-abortos') ? parseInt(document.getElementById('gyo-abortos').value) || 0 : 0;

      const newPartogram = {
        id: 'PART-' + Date.now(),
        startDate: new Date().toISOString(),
        status: 'active',
        fur: furVal,
        eg: egVal,
        gestas: gestasVal,
        partos: partosVal,
        abortos: abortosVal,
        readings: [],
        matep: { oxitocina10UI: false, traccionCordon: false, masajeUterino: false },
        placenta: { tipo: 'Completa', hora: '' },
        newborn: { sexo: 'F', apgar: '', peso: '', talla: '', cef: '', capurro: '', responsable: '', indicaciones: '' }
      };

      // Add initial reading if they already entered dilatation
      const initialDil = document.getElementById('gyo-tacto-dilatacion') ? parseInt(document.getElementById('gyo-tacto-dilatacion').value) : NaN;
      if (!isNaN(initialDil)) {
        const initialFCF = document.getElementById('gyo-fcf') ? parseInt(document.getElementById('gyo-fcf').value) || 140 : 140;
        const initialAlt = document.getElementById('gyo-tacto-altitud') ? document.getElementById('gyo-tacto-altitud').value : '0';
        
        let descentVal = 3;
        if (initialAlt === '-3') descentVal = 5;
        else if (initialAlt === '-2') descentVal = 4;
        else if (initialAlt === '-1') descentVal = 3;
        else if (initialAlt === '0') descentVal = 2;
        else if (initialAlt === '+1') descentVal = 1;
        else if (initialAlt === '+2' || initialAlt === '+3') descentVal = 0;

        newPartogram.readings.push({
          hour: 0,
          realtime: new Date().toTimeString().substring(0, 5),
          dilatacion: initialDil,
          descenso: descentVal,
          fcf: initialFCF,
          contracciones: document.getElementById('gyo-actividad-uterina') && document.getElementById('gyo-actividad-uterina').value === 'Si' ? 3 : 0,
          liquido: 'C',
          moldeamiento: '-',
          oxitocina: '',
          drogas: '',
          pulso: 80,
          pa: '120/80',
          temperatura: 36.6,
          orina: 'Neg/Neg'
        });
      }

      pObj.partograms.push(newPartogram);
      saveAppState(stateObj);
      
      initPartogramUI();
    };
  }

  // Registrar Lectura
  const btnSaveReading = document.getElementById('btn-save-partogram-reading');
  if (btnSaveReading) {
    btnSaveReading.onclick = () => {
      try {
        const stateObj = getAppState();
        const pObj = stateObj.patients.find(p => p.id === patient.id);
        const activePartogram = pObj.partograms.find(part => part.status === 'active');
        if (!activePartogram) {
          alert("No hay ningún partograma activo iniciado para esta paciente.");
          return;
        }

        const hour = parseFloat(document.getElementById('p-form-hour').value);
        const realtime = document.getElementById('p-form-realtime').value;
        const dilatacion = parseInt(document.getElementById('p-form-dilatacion').value);
        const descenso = parseInt(document.getElementById('p-form-descenso').value);
        const fcf = parseInt(document.getElementById('p-form-fcf').value);
        const contracciones = parseInt(document.getElementById('p-form-contracciones').value);
        const liquido = document.getElementById('p-form-liquido').value;
        const moldeamiento = document.getElementById('p-form-moldeamiento').value;
        const oxitocina = document.getElementById('p-form-oxitocina').value;
        const drogas = document.getElementById('p-form-drogas').value;
        const pulso = parseInt(document.getElementById('p-form-pulso').value);
        const pa = document.getElementById('p-form-pa').value;
        const temperatura = parseFloat(document.getElementById('p-form-temperatura').value);
        const orina = document.getElementById('p-form-orina').value;

        if (isNaN(hour) || isNaN(dilatacion) || isNaN(descenso) || isNaN(fcf)) {
          alert("Por favor complete los campos obligatorios: Hora, Dilatación, Descenso y Frecuencia Cardíaca Fetal.");
          return;
        }

        const existingIdx = activePartogram.readings.findIndex(r => r.hour === hour);
        const newReading = {
          hour, realtime, dilatacion, descenso, fcf, contracciones: isNaN(contracciones) ? 0 : contracciones,
          liquido, moldeamiento, oxitocina, drogas, pulso: isNaN(pulso) ? 80 : pulso, pa, temperatura: isNaN(temperatura) ? 36.6 : temperatura, orina
        };

        if (existingIdx >= 0) {
          activePartogram.readings[existingIdx] = newReading;
        } else {
          activePartogram.readings.push(newReading);
        }

        // Sync checkboxes and subobjects defensively
        activePartogram.matep = activePartogram.matep || { oxitocina10UI: false, traccionCordon: false, masajeUterino: false };
        activePartogram.placenta = activePartogram.placenta || { tipo: 'Completa', hora: '' };
        activePartogram.newborn = activePartogram.newborn || { sexo: 'F', apgar: '', peso: '', talla: '', cef: '', capurro: '', responsable: '', indicaciones: '' };

        activePartogram.matep.oxitocina10UI = document.getElementById('p-form-matep-oxitocina').checked;
        activePartogram.matep.traccionCordon = document.getElementById('p-form-matep-traccion').checked;
        activePartogram.matep.masajeUterino = document.getElementById('p-form-matep-masaje').checked;
        activePartogram.placenta.tipo = document.getElementById('p-form-placenta-tipo').value;
        activePartogram.placenta.hora = document.getElementById('p-form-placenta-hora').value;

        // Keep closure patient memory reference synchronized
        patient.partograms = pObj.partograms;

        saveAppState(stateObj);
        renderPartogram(activePartogram);

        alert("Lectura registrada exitosamente.");

        // Pre-fill next half hour
        document.getElementById('p-form-hour').value = hour + 0.5;
        document.getElementById('p-form-dilatacion').value = '';
        document.getElementById('p-form-descenso').value = '';
        document.getElementById('p-form-fcf').value = '';
        document.getElementById('p-form-contracciones').value = '';
      } catch (err) {
        alert("Error al registrar lectura: " + err.message);
        console.error(err);
      }
    };
  }

  // Eliminar Lectura
  function deleteReading(hour) {
    const stateObj = getAppState();
    const pObj = stateObj.patients.find(p => p.id === patient.id);
    const activePartogram = pObj.partograms.find(part => part.status === 'active');
    if (!activePartogram) return;

    activePartogram.readings = activePartogram.readings.filter(r => r.hour !== hour);
    saveAppState(stateObj);
    renderPartogram(activePartogram);
  }

  // Render Charts & Table
  function renderPartogram(partogram) {
    const tbody = document.getElementById('partogram-readings-tbody');
    tbody.innerHTML = '';
    
    const sorted = [...partogram.readings].sort((a, b) => a.hour - b.hour);
    sorted.forEach(r => {
      const tr = document.createElement('tr');
      tr.style.borderBottom = '1px solid var(--border-color)';
      tr.innerHTML = `
        <td style="padding: 8px; text-align: left; font-weight: bold;">${r.hour} h</td>
        <td style="padding: 8px; text-align: center;">${r.realtime}</td>
        <td style="padding: 8px; text-align: center; color: var(--accent-primary); font-weight: bold;">${r.dilatacion} cm</td>
        <td style="padding: 8px; text-align: center; color: var(--accent-secondary); font-weight: bold;">${r.descenso}</td>
        <td style="padding: 8px; text-align: center;">${r.fcf} lpm</td>
        <td style="padding: 8px; text-align: center;">${r.contracciones}</td>
        <td style="padding: 8px; text-align: center;">${r.liquido}</td>
        <td style="padding: 8px; text-align: center;">${r.moldeamiento}</td>
        <td style="padding: 8px; text-align: center;">${r.oxitocina || '-'}</td>
        <td style="padding: 8px; text-align: center;">${r.pa || '-'} (${r.pulso || '-'})</td>
        <td style="padding: 8px; text-align: center;">${r.temperatura || '-'} °C</td>
        <td style="padding: 8px; text-align: center;">
          <button type="button" class="btn-delete-reading" data-hour="${r.hour}" style="background:none; border:none; color:var(--accent-danger); cursor:pointer; font-weight:bold; font-size:1.1rem;">&times;</button>
        </td>
      `;
      tbody.appendChild(tr);
    });

    tbody.querySelectorAll('.btn-delete-reading').forEach(btn => {
      btn.onclick = () => {
        const hr = parseFloat(btn.getAttribute('data-hour'));
        if (confirm(`¿Eliminar lectura de la hora ${hr}?`)) {
          deleteReading(hr);
        }
      };
    });

    // Populate current active fields for MATEP and placenta
    document.getElementById('p-form-matep-oxitocina').checked = partogram.matep.oxitocina10UI;
    document.getElementById('p-form-matep-traccion').checked = partogram.matep.traccionCordon;
    document.getElementById('p-form-matep-masaje').checked = partogram.matep.masajeUterino;
    document.getElementById('p-form-placenta-tipo').value = partogram.placenta.tipo || 'Completa';
    document.getElementById('p-form-placenta-hora').value = partogram.placenta.hora || '';

    if (partogram.status === 'completed') {
      document.getElementById('p-form-rn-sexo').value = partogram.newborn.sexo || 'F';
      document.getElementById('p-form-rn-apgar').value = partogram.newborn.apgar || '';
      document.getElementById('p-form-rn-peso').value = partogram.newborn.peso || '';
      document.getElementById('p-form-rn-talla').value = partogram.newborn.talla || '';
      document.getElementById('p-form-rn-cef').value = partogram.newborn.cef || '';
      document.getElementById('p-form-rn-capurro').value = partogram.newborn.capurro || '';
      document.getElementById('p-form-rn-responsable').value = partogram.newborn.responsable || '';
      document.getElementById('p-form-rn-indicaciones').value = partogram.newborn.indicaciones || '';
    }

    // Charts
    const ctx = document.getElementById('partogram-chart').getContext('2d');
    if (window.partogramChartInstance) {
      window.partogramChartInstance.destroy();
    }

    const dilData = sorted.map(r => ({ x: r.hour, y: r.dilatacion }));
    const descData = sorted.map(r => ({ x: r.hour, y: r.descenso }));

    window.partogramChartInstance = new Chart(ctx, {
      type: 'line',
      data: {
        datasets: [
          {
            label: 'Línea de Alerta',
            data: [{ x: 0, y: 4 }, { x: 6, y: 10 }],
            borderColor: 'orange',
            borderWidth: 2,
            borderDash: [5, 5],
            fill: false,
            pointRadius: 0,
            tension: 0
          },
          {
            label: 'Línea de Acción',
            data: [{ x: 4, y: 4 }, { x: 10, y: 10 }],
            borderColor: 'red',
            borderWidth: 2,
            borderDash: [5, 5],
            fill: false,
            pointRadius: 0,
            tension: 0
          },
          {
            label: 'Dilatación Cervical (X)',
            data: dilData,
            borderColor: '#e11d48',
            backgroundColor: '#e11d48',
            borderWidth: 2,
            pointStyle: 'cross',
            pointRadius: 10,
            pointHoverRadius: 12,
            showLine: true,
            tension: 0
          },
          {
            label: 'Descenso de Cabeza (O)',
            data: descData,
            borderColor: '#2563eb',
            backgroundColor: 'transparent',
            borderWidth: 2,
            pointStyle: 'circle',
            pointRadius: 8,
            pointHoverRadius: 10,
            showLine: true,
            tension: 0
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          x: {
            type: 'linear',
            title: { display: true, text: 'Horas desde Fase Activa', font: { weight: 'bold' } },
            min: 0,
            max: 12,
            ticks: { stepSize: 1 }
          },
          y: {
            title: { display: true, text: 'Dilatación (cm) / Descenso (0-5)', font: { weight: 'bold' } },
            min: 0,
            max: 10,
            ticks: { stepSize: 1 }
          }
        },
        plugins: {
          legend: {
            position: 'top',
            labels: { boxWidth: 15, font: { size: 10 } }
          }
        }
      }
    });

    const ctx2 = document.getElementById('fcf-contracciones-chart').getContext('2d');
    if (window.fcfChartInstance) {
      window.fcfChartInstance.destroy();
    }

    const fcfData = sorted.map(r => ({ x: r.hour, y: r.fcf }));
    const contData = sorted.map(r => ({ x: r.hour, y: r.contracciones }));

    window.fcfChartInstance = new Chart(ctx2, {
      type: 'bar',
      data: {
        datasets: [
          {
            type: 'line',
            label: 'F.C. Fetal (bpm)',
            data: fcfData,
            borderColor: '#059669',
            backgroundColor: '#059669',
            borderWidth: 2.5,
            yAxisID: 'y-fcf',
            tension: 0.1,
            pointRadius: 5
          },
          {
            type: 'bar',
            label: 'Contracciones / 10 min',
            data: contData,
            backgroundColor: 'rgba(99, 102, 241, 0.4)',
            borderColor: '#6366f1',
            borderWidth: 1,
            yAxisID: 'y-cont',
            barThickness: 15
          }
        ]
      },
      options: {
        responsive: true,
        maintainAspectRatio: false,
        scales: {
          x: {
            type: 'linear',
            title: { display: true, text: 'Horas desde Fase Activa', font: { size: 10 } },
            min: 0,
            max: 12,
            ticks: { stepSize: 1 }
          },
          'y-fcf': {
            type: 'linear',
            position: 'left',
            title: { display: true, text: 'F.C. Fetal (bpm)', font: { size: 10, weight: 'bold' } },
            min: 60,
            max: 200,
            ticks: { stepSize: 20 }
          },
          'y-cont': {
            type: 'linear',
            position: 'right',
            title: { display: true, text: 'Contracciones / 10m', font: { size: 10, weight: 'bold' } },
            min: 0,
            max: 5,
            ticks: { stepSize: 1 },
            grid: { drawOnChartArea: false }
          }
        },
        plugins: {
          legend: {
            position: 'top',
            labels: { boxWidth: 15, font: { size: 10 } }
          }
        }
      }
    });
  }

  // Finalizar Parto
  const btnFinishPartogram = document.getElementById('btn-finish-partogram');
  if (btnFinishPartogram) {
    btnFinishPartogram.onclick = () => {
      const stateObj = getAppState();
      const pObj = stateObj.patients.find(p => p.id === patient.id);
      const activePartogram = pObj.partograms.find(part => part.status === 'active');
      if (!activePartogram) return;

      if (confirm("¿Está seguro de que desea finalizar el monitoreo de parto? Esto cerrará el partograma activo y registrará el nacimiento.")) {
        activePartogram.status = 'completed';

        activePartogram.newborn.sexo = document.getElementById('p-form-rn-sexo').value;
        activePartogram.newborn.apgar = document.getElementById('p-form-rn-apgar').value;
        activePartogram.newborn.peso = parseFloat(document.getElementById('p-form-rn-peso').value) || 0;
        activePartogram.newborn.talla = parseFloat(document.getElementById('p-form-rn-talla').value) || 0;
        activePartogram.newborn.cef = parseFloat(document.getElementById('p-form-rn-cef').value) || 0;
        activePartogram.newborn.capurro = parseInt(document.getElementById('p-form-rn-capurro').value) || 0;
        activePartogram.newborn.responsable = document.getElementById('p-form-rn-responsable').value;
        activePartogram.newborn.indicaciones = document.getElementById('p-form-rn-indicaciones').value;

        // Sync state back
        saveAppState(stateObj);

        // Add a clinical history consultation card about birth
        const stateObjUpdated = getAppState();
        const pObjUpdated = stateObjUpdated.patients.find(p => p.id === patient.id);
        if (!pObjUpdated.consultations) pObjUpdated.consultations = [];

        const birthConsultation = {
          id: 'C-' + Date.now(),
          date: new Date().toISOString().substring(0, 10),
          time: new Date().toTimeString().substring(0, 5),
          doctor: activePartogram.newborn.responsable || patient.assignedDoctorName || 'Dr. Carlos Mendoza',
          specialty: 'Ginecología y Obstetricia',
          reason: 'Atención de Parto y Nacimiento',
          symptoms: 'Se finaliza monitoreo de trabajo de parto de forma exitosa.',
          diagnosis: `Parto eutócico. Recién nacido de sexo ${activePartogram.newborn.sexo === 'F' ? 'Femenino' : 'Masculino'}. APGAR: ${activePartogram.newborn.apgar}. Peso: ${activePartogram.newborn.peso}Kg. Talla: ${activePartogram.newborn.talla}cm. Capurro: ${activePartogram.newborn.capurro} semanas.`,
          recipe: [],
          fee: 0,
          treatment: `Egreso RN: ${activePartogram.newborn.indicaciones || 'n/a'}`
        };
        pObjUpdated.consultations.unshift(birthConsultation);
        pObjUpdated.updatedAt = new Date().toISOString();
        savePatientToFirestore(pObjUpdated).catch(err => console.warn("Error guardando parto en Firestore:", err));
        saveAppState(stateObjUpdated);
        
        alert("El parto ha sido registrado e incorporado al historial de consultas de la paciente.");
        partogramModal.style.display = 'none';

        // Refresh history list if visible
        if (typeof renderPatientConsultationHistory === 'function') {
          renderPatientConsultationHistory();
        }
      }
    };
  }

  // Inicializar dictado por micrófono
  initializeVoiceDictation();

  // Botón Cancelar o Salir de Edición
  const resetBtn = document.getElementById('btn-reset-consult');
  if (resetBtn) {
    resetBtn.addEventListener('click', () => {
      if (activeEditingConsultationId) {
        activeEditingConsultationId = null;
        renderConsultationHistory(patient);
        renderConsultationForm(patient, doctors);
      } else {
        showPlaceholder();
        // Deseleccionar paciente visualmente
        setActivePatientId("");
        renderPatientList();
      }
    });
  }

  // Guardar o Actualizar Consulta
  const consultForm = document.getElementById('consult-record-form');
  if (consultForm) {
    consultForm.addEventListener('submit', async (e) => {
      e.preventDefault();
      
      const submitBtn = consultForm.querySelector('button[type="submit"]');
      if (submitBtn) {
        submitBtn.disabled = true;
        submitBtn.textContent = 'Guardando...';
      }

      try {
        const doctor = document.getElementById('c-doctor') ? document.getElementById('c-doctor').value : '';
        const specialty = document.getElementById('c-specialty') ? document.getElementById('c-specialty').value : 'Medicina General';
        const date = document.getElementById('c-date') ? document.getElementById('c-date').value : new Date().toISOString().substring(0, 10);
        const time = document.getElementById('c-time') ? document.getElementById('c-time').value : new Date().toTimeString().substring(0, 5);
        const reason = document.getElementById('c-reason') ? document.getElementById('c-reason').value : '';
        const symptoms = document.getElementById('c-symptoms') ? document.getElementById('c-symptoms').value : '';
        const clinicalDiagnosis = document.getElementById('c-clinical-diagnosis') ? document.getElementById('c-clinical-diagnosis').value : '';
        const referralDoctorId = document.getElementById('c-referral-doctor') ? document.getElementById('c-referral-doctor').value : '';
        const referralNotes = document.getElementById('c-referral-notes') ? document.getElementById('c-referral-notes').value : '';
        const feeInput = document.getElementById('c-fee');
        const fee = feeInput ? (parseFloat(feeInput.value) || 0) : 0;

        const stateObj = getAppState();
        const patientObj = (stateObj.patients || []).find(p => p.id === patient.id);
        if (!patientObj) {
          alert("Error: No se encontró la ficha del paciente seleccionado en el sistema.");
          return;
        }

        // Asegurar que existan todos los arreglos requeridos
        patientObj.consultations = Array.isArray(patientObj.consultations) ? patientObj.consultations : [];
        patientObj.billingHistory = Array.isArray(patientObj.billingHistory) ? patientObj.billingHistory : [];
        patientObj.prescriptions = Array.isArray(patientObj.prescriptions) ? patientObj.prescriptions : [];

        let referralObj = null;
        if (referralDoctorId) {
          const refDoctor = (stateObj.users || []).find(u => u.id === referralDoctorId);
          const refDoctorName = refDoctor ? refDoctor.name : '';
          
          referralObj = {
            doctorId: referralDoctorId,
            doctorName: refDoctorName,
            notes: referralNotes
          };

          patientObj.referredDoctorIds = Array.isArray(patientObj.referredDoctorIds) ? patientObj.referredDoctorIds : [];
          patientObj.referredDoctorNames = Array.isArray(patientObj.referredDoctorNames) ? patientObj.referredDoctorNames : [];

          if (!patientObj.referredDoctorIds.includes(referralDoctorId)) {
            patientObj.referredDoctorIds.push(referralDoctorId);
          }
          if (refDoctorName && !patientObj.referredDoctorNames.includes(refDoctorName)) {
            patientObj.referredDoctorNames.push(refDoctorName);
          }
        }

        let gyoData = null;
        if (specialty === 'Ginecología y Obstetricia') {
          const gFur = document.getElementById('gyo-fur');
          const gEg = document.getElementById('gyo-eg');
          const gGestas = document.getElementById('gyo-gestas');
          const gPartos = document.getElementById('gyo-partos');
          const gAbortos = document.getElementById('gyo-abortos');
          const gAu = document.getElementById('gyo-altura-uterina');
          const gFcf = document.getElementById('gyo-fcf');
          const gActUt = document.getElementById('gyo-actividad-uterina');
          const gMovFet = document.getElementById('gyo-movimientos-fetales');
          const gDil = document.getElementById('gyo-tacto-dilatacion');
          const gBorr = document.getElementById('gyo-tacto-borramiento');
          const gAlt = document.getElementById('gyo-tacto-altitud');

          gyoData = {
            fur: gFur ? gFur.value : '',
            eg: gEg ? gEg.value : '',
            gestas: gGestas ? (parseInt(gGestas.value) || 0) : 0,
            partos: gPartos ? (parseInt(gPartos.value) || 0) : 0,
            abortos: gAbortos ? (parseInt(gAbortos.value) || 0) : 0,
            alturaUterina: gAu ? (parseFloat(gAu.value) || 0) : 0,
            fcf: gFcf ? (parseInt(gFcf.value) || 0) : 0,
            actividadUterina: gActUt ? gActUt.value : 'No',
            movimientosFetales: gMovFet ? gMovFet.value : 'Si',
            tactoVaginal: {
              dilatacion: gDil ? (parseInt(gDil.value) || 0) : 0,
              borramiento: gBorr ? (parseInt(gBorr.value) || 0) : 0,
              altitud: gAlt ? gAlt.value : '0'
            }
          };
        }

        // CASO 1: MODO EDICIÓN (Actualizar consulta existente)
        if (activeEditingConsultationId) {
          const existingConsultation = patientObj.consultations.find(c => c.id === activeEditingConsultationId);
          if (!existingConsultation) {
            alert("Error: No se encontró la consulta que se intenta editar.");
            return;
          }

          existingConsultation.doctor = doctor || patientObj.assignedDoctorName || 'Médico Tratante';
          existingConsultation.specialty = specialty || 'Medicina General';
          existingConsultation.date = `${date}T${time}:00Z`;
          existingConsultation.time = time;
          existingConsultation.reason = reason || 'Consulta Médica';
          existingConsultation.symptoms = symptoms || '';
          existingConsultation.clinicalDiagnosis = clinicalDiagnosis || '';
          existingConsultation.referral = referralObj;
          existingConsultation.diagnoses = [...(activeConsultationState.diagnoses || [])];
          existingConsultation.diagnosisCodes = (activeConsultationState.diagnoses || []).map(d => d.code);
          existingConsultation.diagnosisNames = (activeConsultationState.diagnoses || []).map(d => d.description);
          existingConsultation.acceptedStudies = {
            labs: [...(activeConsultationState.labs || [])],
            imaging: [...(activeConsultationState.imaging || [])]
          };
          existingConsultation.acceptedTreatments = [...(activeConsultationState.treatments || [])];
          existingConsultation.procedures = (activeConsultationState.procedures || []).map(p => ({
            id: p.id || ('proc-' + Date.now() + '-' + Math.random().toString(36).substr(2, 4)),
            name: p.name || '',
            cost: parseFloat(p.cost) || 0,
            notes: p.notes || ''
          }));
          existingConsultation.fee = fee;
          existingConsultation.gyoData = gyoData;
          existingConsultation.updated_at = new Date().toISOString();

          // Sincronizar detalle de cobro en facturación si existe factura pendiente asociada
          const billDateStr = date;
          let bill = (patientObj.billingHistory || []).find(b =>
            b.status === 'Pendiente' &&
            (b.id === existingConsultation.billId || (b.date && b.date.substring(0, 10) === billDateStr))
          );

          if (bill) {
            const newDetails = [{ description: `Honorarios de consulta médica (${specialty})`, amount: fee }];
            let newTotal = fee;

            if (existingConsultation.procedures && existingConsultation.procedures.length > 0) {
              existingConsultation.procedures.forEach(proc => {
                const pCost = parseFloat(proc.cost) || 0;
                const pDesc = `Procedimiento en Consulta: ${proc.name}${proc.notes ? ` (${proc.notes})` : ''}`;
                newDetails.push({ description: pDesc, amount: pCost });
                newTotal += pCost;
              });
            }

            if (existingConsultation.acceptedStudies && existingConsultation.acceptedStudies.labs) {
              existingConsultation.acceptedStudies.labs.forEach(labName => {
                const rawName = typeof labName === 'object' ? labName.name : labName;
                const price = 0; // Se registra sin precio para colocarlo en facturación
                newDetails.push({ description: `Examen de Laboratorio: ${rawName}`, amount: price });
                newTotal += price;
              });
            }

            if (existingConsultation.acceptedStudies && existingConsultation.acceptedStudies.imaging) {
              existingConsultation.acceptedStudies.imaging.forEach(imgName => {
                const rawName = typeof imgName === 'object' ? imgName.name : imgName;
                const price = 0; // Se registra sin precio para colocarlo en facturación
                newDetails.push({ description: `Estudio de Imagenología: ${rawName}`, amount: price });
                newTotal += price;
              });
            }

            if (existingConsultation.acceptedTreatments) {
              existingConsultation.acceptedTreatments.forEach(med => {
                const medName = typeof med === 'object' ? med.name : med;
                const price = 0; // Se registra sin precio para colocarlo en facturación
                newDetails.push({ description: `Medicamento Prescrito: ${medName}`, amount: price });
                newTotal += price;
              });
            }

            const otherDetails = (bill.details || []).filter(d => {
              const desc = String(d.description || '').toLowerCase();
              return !desc.includes('honorarios de consulta') && 
                     !desc.includes('procedimiento en consulta') && 
                     !desc.includes('examen de laboratorio') && 
                     !desc.includes('estudio de imagenología') && 
                     !desc.includes('medicamento prescrito');
            });
            const otherTotal = otherDetails.reduce((sum, d) => sum + (parseFloat(d.amount) || 0), 0);

            bill.details = [...newDetails, ...otherDetails];
            bill.total = newTotal + otherTotal;
            const finalDiag = clinicalDiagnosis || ((activeConsultationState.diagnoses || []).map(d => `${d.code} - ${d.description}`).join(', ') || 'Consulta General');
            bill.diagnosis = finalDiag;
          }

          // Sincronizar receta médica si existe
          if (activeConsultationState.treatments && activeConsultationState.treatments.length > 0) {
            let existingRecipe = (patientObj.prescriptions || []).find(p => p.consultationId === existingConsultation.id || (p.date && p.date.substring(0, 10) === date && p.doctorName === doctor));
            const doctorObj = (stateObj.users || []).find(u => u.name === doctor || u.id === doctor);
            
            if (existingRecipe) {
              existingRecipe.doctorName = doctorObj ? doctorObj.name : doctor;
              existingRecipe.doctorLicense = doctorObj ? (doctorObj.license || 'N/A') : 'N/A';
              existingRecipe.doctorPhone = doctorObj ? (doctorObj.phone || 'N/A') : 'N/A';
              existingRecipe.medicines = activeConsultationState.treatments.map(t => ({
                name: typeof t === 'object' ? t.name : t,
                presentation: (typeof t === 'object' && t.presentation) ? t.presentation : 'Tabletas',
                quantity: (typeof t === 'object' && t.quantity) ? t.quantity : '1',
                dosage: (typeof t === 'object' && t.dosage) ? t.dosage : 'Tomar según indicaciones',
                duration: (typeof t === 'object' && t.duration) ? t.duration : 'N/A'
              }));
            }
          }

          patientObj.updatedAt = new Date().toISOString();
          await savePatientToFirestore(patientObj, { throwOnError: true });
          await saveAppState(stateObj);
          alert("✅ Consulta médica actualizada y confirmada en la base de datos.");

          activeEditingConsultationId = null;
          patient.consultations = patientObj.consultations;
          renderConsultationHistory(patientObj);
          renderConsultationForm(patientObj, doctors);
          return;
        }

        // CASO 2: NUEVA CONSULTA
        const newConsultation = {
          id: 'c-' + Date.now(),
          date: `${date}T${time}:00Z`,
          specialty: specialty || 'Medicina General',
          doctor: doctor || patientObj.assignedDoctorName || 'Médico Tratante',
          reason: reason || 'Consulta Médica',
          symptoms: symptoms || '',
          clinicalDiagnosis: clinicalDiagnosis || '',
          referral: referralObj,
          diagnoses: [...(activeConsultationState.diagnoses || [])],
          diagnosisCodes: (activeConsultationState.diagnoses || []).map(d => d.code),
          diagnosisNames: (activeConsultationState.diagnoses || []).map(d => d.description),
          acceptedStudies: {
            labs: [...(activeConsultationState.labs || [])],
            imaging: [...(activeConsultationState.imaging || [])]
          },
          acceptedTreatments: [...(activeConsultationState.treatments || [])],
          procedures: (activeConsultationState.procedures || []).map(p => ({
            id: p.id || ('proc-' + Date.now() + '-' + Math.random().toString(36).substr(2, 4)),
            name: p.name || '',
            cost: parseFloat(p.cost) || 0,
            notes: p.notes || ''
          })),
          fee: fee,
          gyoData: gyoData
        };

        // Guardar en el historial clínico del paciente
        patientObj.consultations.unshift(newConsultation);
        patient.consultations = patientObj.consultations;

        // Limpiar motivo pendiente de la consulta actual para que futuras consultas no arrastren el motivo ya atendido
        patientObj.currentReason = '';
        patientObj.reasonForConsultation = '';
        patient.currentReason = '';
        patient.reasonForConsultation = '';

        // Guardar en el historial de facturación del paciente (detalle de cobro consolidado)
        const todayStr = new Date().toISOString().substring(0, 10);
        let bill = patientObj.billingHistory.find(b => 
          b.status === 'Pendiente' && 
          b.date && b.date.substring(0, 10) === todayStr
        );

        const details = [{ description: `Honorarios de consulta médica (${specialty})`, amount: fee }];
        let total = fee;

        // Agregar procedimientos realizados en consulta al cobro / factura
        if (newConsultation.procedures && newConsultation.procedures.length > 0) {
          newConsultation.procedures.forEach(proc => {
            const pCost = parseFloat(proc.cost) || 0;
            const pDesc = `Procedimiento en Consulta: ${proc.name}${proc.notes ? ` (${proc.notes})` : ''}`;
            details.push({ description: pDesc, amount: pCost });
            total += pCost;
          });
        }

        // Agregar laboratorios aceptados al cobro (sin precio para colocarlo en facturación)
        if (newConsultation.acceptedStudies && newConsultation.acceptedStudies.labs) {
          newConsultation.acceptedStudies.labs.forEach(labName => {
            const rawName = typeof labName === 'object' ? labName.name : labName;
            const price = 0; // Se registra sin precio
            details.push({ description: `Examen de Laboratorio: ${rawName}`, amount: price });
            total += price;
          });
        }

        // Agregar imagenología aceptada al cobro (sin precio para colocarlo en facturación)
        if (newConsultation.acceptedStudies && newConsultation.acceptedStudies.imaging) {
          newConsultation.acceptedStudies.imaging.forEach(imgName => {
            const rawName = typeof imgName === 'object' ? imgName.name : imgName;
            const price = 0; // Se registra sin precio
            details.push({ description: `Estudio de Imagenología: ${rawName}`, amount: price });
            total += price;
          });
        }

        // Agregar tratamientos aceptados al cobro (sin precio para colocarlo en facturación)
        if (newConsultation.acceptedTreatments) {
          newConsultation.acceptedTreatments.forEach(med => {
            const medName = typeof med === 'object' ? med.name : med;
            const price = 0; // Se registra sin precio
            details.push({ description: `Medicamento Prescrito: ${medName}`, amount: price });
            total += price;
          });
        }

        const finalDiag = clinicalDiagnosis || ((activeConsultationState.diagnoses || []).map(d => `${d.code} - ${d.description}`).join(', ') || 'Consulta General');
        if (bill) {
          // Consolidar en la factura pendiente del día
          bill.details = [...(bill.details || []), ...details];
          bill.total = (parseFloat(bill.total) || 0) + total;
          bill.diagnosis = bill.diagnosis && bill.diagnosis !== 'Ninguno' ? `${bill.diagnosis}, ${finalDiag}` : finalDiag;
        } else {
          // Crear nueva factura pendiente
          const newBill = {
            id: 'FAC-' + Date.now(),
            date: new Date().toISOString(),
            concept: `Consulta Médica - ${specialty} (${doctor})`,
            details,
            diagnosis: finalDiag,
            total,
            status: 'Pendiente'
          };
          patientObj.billingHistory.unshift(newBill);
        }

        // Crear receta automática si hay tratamientos prescritos en la consulta
        if (activeConsultationState.treatments && activeConsultationState.treatments.length > 0) {
          const doctorObj = (stateObj.users || []).find(u => u.name === doctor || u.id === doctor || (String(u.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").startsWith('medico') && u.name.includes(doctor)));
          const finalBill = bill || (patientObj.billingHistory && patientObj.billingHistory[0]);
          const billId = finalBill ? finalBill.id : ('FAC-' + Date.now());

          const newRecipe = {
            id: 'r-' + Date.now(),
            consultationId: newConsultation.id,
            date: new Date().toISOString(),
            doctorName: doctorObj ? doctorObj.name : doctor,
            doctorLicense: doctorObj ? (doctorObj.license || 'N/A') : 'N/A',
            doctorPhone: doctorObj ? (doctorObj.phone || 'N/A') : 'N/A',
            medicines: activeConsultationState.treatments.map(t => ({
              name: typeof t === 'object' ? t.name : t,
              presentation: (typeof t === 'object' && t.presentation) ? t.presentation : 'Tabletas',
              quantity: (typeof t === 'object' && t.quantity) ? t.quantity : '1',
              dosage: (typeof t === 'object' && t.dosage) ? t.dosage : 'Tomar según indicaciones',
              duration: (typeof t === 'object' && t.duration) ? t.duration : 'N/A'
            })),
            indications: `Tratamiento recetado en la consulta médica.`,
            billId: billId,
            dispenseStatus: 'Pendiente'
          };
          patientObj.prescriptions.unshift(newRecipe);
        }

        patientObj.updatedAt = new Date().toISOString();
        await savePatientToFirestore(patientObj, { throwOnError: true });
        await saveAppState(stateObj);

        alert("✅ Consulta registrada y guardada permanentemente en la base de datos. Se generó el comprobante de cobro en Facturación de Preconsulta.");

        // Redirección diferida a recetario si fue solicitada mediante el botón "Emitir Receta"
        if (shouldRedirectToPrescriptionOnSave) {
          const doctorObj = (stateObj.users || []).find(u => u.name === doctor);
          const parsedMeds = (activeConsultationState.treatments || []).map(tx => parseTreatmentToMedicine(tx));
          
          sessionStorage.setItem('medflow_prescription_draft', JSON.stringify(parsedMeds));
          if (doctorObj) {
            sessionStorage.setItem('medflow_doctor_draft', doctorObj.id);
          }
          
          shouldRedirectToPrescriptionOnSave = false;

          // Navegar programáticamente a Recetario
          const navItem = document.querySelector('.nav-item[data-target="recetario"]');
          if (navItem) {
            navItem.click();
          }
        } else {
          // Recargar panel lateral y formulario de forma normal
          renderConsultationHistory(patientObj);
          renderConsultationForm(patientObj, doctors);
        }
      } catch (err) {
        console.error("Error guardando consulta médica:", err);
        alert("Ocurrió un error al guardar la consulta médica: " + (err.message || err));
      } finally {
        if (submitBtn) {
          submitBtn.disabled = false;
          submitBtn.textContent = 'Grabar Consulta';
        }
      }
    });
  }

  // Inicializar botones de acción del asistente (se renderizan vacíos)
  updateAssistantActionButtons();
}

// Ejecutar búsqueda del Asistente Clínico Inteligente
function triggerClinicalAssistant(text, gender, age) {
  const container = document.getElementById('assistant-suggestions-container');
  if (!container) return;

  const suggestions = searchDiagnosticSuggestions(text, gender, age);

  if (suggestions.length === 0) {
    container.innerHTML = `
      <span style="font-size: 0.85rem; font-style: italic; color: var(--text-muted);">
        Escriba síntomas (ej. "fiebre", "lumbalgia", "orina", "cabeza") para obtener diagnósticos recomendados.
      </span>
    `;
    return;
  }

  container.innerHTML = '<div class="suggestion-box"></div>';
  const box = container.querySelector('.suggestion-box');

  suggestions.slice(0, 4).forEach(s => {
    const isDxAccepted = activeConsultationState.diagnoses.some(d => d.code === s.code);
    const div = document.createElement('div');
    div.className = `suggestion-item ${isDxAccepted ? 'accepted' : ''}`;
    
    let studiesHtml = '';
    const hasLabs = s.labs && s.labs.length > 0;
    const hasImaging = s.imaging && s.imaging.length > 0;
    
    if (hasLabs || hasImaging) {
      studiesHtml = `
        <div style="margin-top: 8px; font-size: 0.8rem; color: var(--text-muted);">
          <strong>Estudios recomendados para este diagnóstico:</strong>
          <div class="study-chips">
            ${s.labs.map(lab => {
              const isAccepted = activeConsultationState.labs.includes(lab);
              return `<span class="study-chip ${isAccepted ? 'accepted' : ''}" data-type="lab" data-name="${lab}">${isAccepted ? '✓' : '+'} Lab: ${lab}</span>`;
            }).join('')}
            ${s.imaging.map(img => {
              const isAccepted = activeConsultationState.imaging.includes(img);
              return `<span class="study-chip ${isAccepted ? 'accepted' : ''}" data-type="img" data-name="${img}">${isAccepted ? '✓' : '+'} Imagen: ${img}</span>`;
            }).join('')}
          </div>
        </div>
      `;
    }

    let treatmentsHtml = '';
    const hasTreatments = s.treatments && s.treatments.length > 0;
    if (hasTreatments) {
      treatmentsHtml = `
        <div style="margin-top: 8px; font-size: 0.8rem; color: var(--text-muted);">
          <strong>Tratamiento/Medicina recomendado:</strong>
          <div class="study-chips">
            ${s.treatments.map(tx => {
              const isAccepted = activeConsultationState.treatments.includes(tx);
              return `<span class="study-chip ${isAccepted ? 'accepted' : ''}" data-type="treatment" data-name="${tx}">${isAccepted ? '✓' : '+'} Tx: ${tx}</span>`;
            }).join('')}
          </div>
        </div>
      `;
    }

    div.innerHTML = `
      <div class="suggestion-info">
        <div>
          <span class="suggestion-code">${s.code}</span>
          <span class="suggestion-desc">${s.description}</span>
        </div>
        ${studiesHtml}
        ${treatmentsHtml}
      </div>
      <div>
        <button type="button" class="btn ${isDxAccepted ? 'btn-danger' : 'btn-success'} btn-small btn-toggle-dx" data-code="${s.code}">
          ${isDxAccepted ? 'Quitar DX' : 'Aceptar DX'}
        </button>
      </div>
    `;

    // Bind Diagnóstico Toggle
    div.querySelector('.btn-toggle-dx').addEventListener('click', () => {
      toggleDiagnosis(s.code, s.description, s);
      triggerClinicalAssistant(text, gender, age);
    });

    // Bind Studies & Treatments Toggles
    div.querySelectorAll('.study-chip').forEach(chip => {
      chip.addEventListener('click', () => {
        const type = chip.getAttribute('data-type');
        const name = chip.getAttribute('data-name');
        toggleStudyOrTreatment(type, name);
        triggerClinicalAssistant(text, gender, age);
      });
    });

    box.appendChild(div);
  });

  // Actualizar los botones en la barra de acciones inferior
  updateAssistantActionButtons();
}

// Aceptar/Quitar diagnósticos sugeridos y auto-seleccionar sus recomendaciones asociadas
function toggleDiagnosis(code, description, suggestionObj) {
  const index = activeConsultationState.diagnoses.findIndex(d => d.code === code);
  if (index >= 0) {
    // Quitar diagnóstico
    activeConsultationState.diagnoses.splice(index, 1);
    
    // Deseleccionar recomendaciones asociadas a este diagnóstico (si el médico las tiene en su estado activo)
    if (suggestionObj) {
      if (suggestionObj.labs) {
        suggestionObj.labs.forEach(lab => {
          const idx = activeConsultationState.labs.indexOf(lab);
          if (idx >= 0) activeConsultationState.labs.splice(idx, 1);
        });
      }
      if (suggestionObj.imaging) {
        suggestionObj.imaging.forEach(img => {
          const idx = activeConsultationState.imaging.indexOf(img);
          if (idx >= 0) activeConsultationState.imaging.splice(idx, 1);
        });
      }
      if (suggestionObj.treatments) {
        suggestionObj.treatments.forEach(tx => {
          const idx = activeConsultationState.treatments.indexOf(tx);
          if (idx >= 0) activeConsultationState.treatments.splice(idx, 1);
        });
      }
    }
  } else {
    // Aceptar diagnóstico
    activeConsultationState.diagnoses.push({ code, description });
    
    // Auto-seleccionar por defecto todos los estudios de laboratorio, de imagenología y tratamientos recomendados
    if (suggestionObj) {
      if (suggestionObj.labs) {
        suggestionObj.labs.forEach(lab => {
          if (!activeConsultationState.labs.includes(lab)) {
            activeConsultationState.labs.push(lab);
          }
        });
      }
      if (suggestionObj.imaging) {
        suggestionObj.imaging.forEach(img => {
          if (!activeConsultationState.imaging.includes(img)) {
            activeConsultationState.imaging.push(img);
          }
        });
      }
      if (suggestionObj.treatments) {
        suggestionObj.treatments.forEach(tx => {
          if (!activeConsultationState.treatments.includes(tx)) {
            activeConsultationState.treatments.push(tx);
          }
        });
      }
    }
  }
  renderActiveConsultationItemsSummary();
}

// Aceptar/Quitar estudios o tratamientos de apoyo
function toggleStudyOrTreatment(type, name) {
  if (type === 'lab') {
    const index = activeConsultationState.labs.indexOf(name);
    if (index >= 0) {
      activeConsultationState.labs.splice(index, 1);
    } else {
      activeConsultationState.labs.push(name);
    }
  } else if (type === 'img') {
    const index = activeConsultationState.imaging.indexOf(name);
    if (index >= 0) {
      activeConsultationState.imaging.splice(index, 1);
    } else {
      activeConsultationState.imaging.push(name);
    }
  } else if (type === 'treatment') {
    const index = activeConsultationState.treatments.indexOf(name);
    if (index >= 0) {
      activeConsultationState.treatments.splice(index, 1);
    } else {
      activeConsultationState.treatments.push(name);
    }
  }
  renderActiveConsultationItemsSummary();
}

// Generar orden médica imprimible (Laboratorio o Imagenología)
function generateMedicalOrder(type) {
  const doctorName = document.getElementById('c-doctor').value;
  if (!doctorName) {
    alert("Por favor, seleccione un Médico Evaluador en el formulario para emitir la firma de la orden.");
    return;
  }

  const state = getAppState();
  const doctorObj = state.users.find(u => u.name === doctorName);
  const activePatientId = getActivePatientId();
  const patient = state.patients.find(p => p.id === activePatientId);
  const clinic = state.clinicInfo;

  if (!patient) return;

  const dob = new Date(patient.birthdate);
  const age = Math.abs(new Date(Date.now() - dob.getTime()).getUTCFullYear() - 1970);
  const dateFormatted = new Date().toLocaleDateString('es-GT', {
    day: 'numeric',
    month: 'long',
    year: 'numeric'
  });

  const modal = document.getElementById('prescription-print-modal');
  const previewContainer = document.getElementById('prescription-preview-content');
  const modalTitle = modal.querySelector('.modal-header h2');
  const printActionBtn = document.getElementById('btn-print-action');

  if (!modal || !previewContainer || !printActionBtn) return;

  let titleText = '';
  let subTitleText = '';
  let itemsHtml = '';
  let footerInstructions = '';

  if (type === 'labs') {
    titleText = 'ORDEN DE LABORATORIO CLÍNICO';
    subTitleText = 'Vista Preliminar de Orden de Laboratorio';
    itemsHtml = activeConsultationState.labs.map(lab => `
      <tr>
        <td style="text-align: left; padding: 12px 8px;">
          <strong style="color: #000; font-size: 1rem;">🔬 ${lab}</strong>
        </td>
      </tr>
    `).join('');
    footerInstructions = '📌 <em>Nota: Presentarse en ayunas (8 a 12 horas) para la toma de muestras de sangre. Examen de orina recolectar primera muestra de la mañana.</em>';
  } else {
    titleText = 'ORDEN DE IMAGENOLOGÍA / RADIOLOGÍA';
    subTitleText = 'Vista Preliminar de Orden de Imagenología';
    itemsHtml = activeConsultationState.imaging.map(img => `
      <tr>
        <td style="text-align: left; padding: 12px 8px;">
          <strong style="color: #000; font-size: 1rem;">🖼️ ${img}</strong>
        </td>
      </tr>
    `).join('');
    footerInstructions = '📌 <em>Nota: Presentar esta orden el día del estudio. Favor llevar placas o estudios radiológicos anteriores si dispone de ellos.</em>';
  }

  modalTitle.textContent = subTitleText;
  printActionBtn.innerHTML = '<span>🖨️</span> Imprimir Orden';

  // Renders the prescription in print-optimized markup with native multi-page table structure
  previewContainer.innerHTML = `
    <div class="prescription-preview-box">
      
      <!-- Tabla principal de impresión y pantalla -->
      <table style="width: 100%; border-collapse: collapse; background: transparent;">
        <thead>
          <tr>
            <td style="border: none; padding: 0 0 15px 0;">
              <!-- Encabezado de la clínica (se repite automáticamente al inicio de cada página física) -->
              <div class="prescription-preview-header" style="display: flex; justify-content: space-between; border-bottom: 2px solid #333; padding-bottom: 1rem; margin-bottom: 1rem;">
                <div style="display: flex; align-items: center; gap: 12px; text-align: left;">
                  ${clinic.logoData 
                    ? `<img src="${clinic.logoData}" style="max-height: 96px; max-width: 240px; object-fit: contain; border-radius: 4px;">` 
                    : `<img src="${logoUrl}" style="max-height: 96px; max-width: 240px; object-fit: contain; border-radius: 4px;">`}
                  <div>
                    <div class="prescription-preview-logo" style="margin: 0; font-size: 1.25rem;">${clinic.name}</div>
                    <div style="font-size: 0.85rem; font-weight: 600; color: #555; margin-top: 4px;">Servicios Médicos de Diagnóstico</div>
                  </div>
                </div>
                <div class="prescription-preview-clinic-details">
                  📍 ${clinic.address}<br>
                  📞 Teléfono: ${clinic.phone}<br>
                  ✉️ Email: ${clinic.email}
                </div>
              </div>
            </td>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td style="border: none; padding: 0;">
              <div class="prescription-print-content">
                <div style="text-align: center; margin: 1rem 0; padding: 6px; background-color: #f4f6f8; border-radius: 6px;">
                  <h3 style="font-family: var(--font-heading); margin: 0; color: #000; font-size: 1.15rem; letter-spacing: 0.5px;">${titleText}</h3>
                </div>

                <!-- Información del paciente -->
                <div class="prescription-preview-patient-info">
                  <div>
                    <strong>Paciente:</strong> ${patient.name}<br>
                    <strong>Edad:</strong> ${age} años | <strong>Género:</strong> ${patient.gender}
                  </div>
                  <div style="text-align: right;">
                    <strong>Fecha:</strong> ${dateFormatted}<br>
                    <strong>ID Paciente:</strong> ${patient.id}
                  </div>
                </div>

                <div style="margin-top: 1.5rem; font-size: 0.95rem; font-weight: 600; color: #111; margin-bottom: 8px;">
                  Estudios e Indicaciones Solicitadas:
                </div>

                <table class="prescription-preview-table">
                  <tbody>
                    ${itemsHtml}
                  </tbody>
                </table>

                <div style="margin-top: 1.5rem; font-size: 0.8rem; color: #555; border-top: 1px dashed #ccc; padding-top: 10px;">
                  ${footerInstructions}
                </div>
              </div>
            </td>
          </tr>
        </tbody>
        <tfoot>
          <tr>
            <td style="border: none; padding: 30px 0 10px 0;">
              <!-- Firma del Médico y Control de Hojas (se repite automáticamente al final de cada página física) -->
              <div class="prescription-preview-footer" style="margin-top: 1.5rem; display: flex; flex-direction: column; align-items: center; text-align: center;">
                <div class="prescription-preview-signature-line"></div>
                <div class="prescription-preview-doctor-sign">${doctorObj.name}</div>
                <div class="prescription-preview-license">Colegiado Activo No. ${doctorObj.license || 'N/A'}</div>
                <div class="prescription-page-counter-print"></div>
              </div>
            </td>
          </tr>
        </tfoot>
      </table>

    </div>
  `;

  printActionBtn.onclick = () => {
    window.print();
  };

  modal.style.display = 'flex';
}

// Programar la transferencia de tratamientos recomendados al módulo de Recetario tras grabar consulta
function transferToRecetario() {
  const doctorName = document.getElementById('c-doctor').value;
  if (!doctorName) {
    alert("Por favor, seleccione un Médico Evaluador en el formulario antes de generar la receta.");
    return;
  }

  shouldRedirectToPrescriptionOnSave = true;

  // Cambiar visualización del botón para dar feedback
  const btn = document.getElementById('btn-transfer-recetario');
  if (btn) {
    btn.innerHTML = '✓ Receta Programada';
    btn.classList.remove('btn-success');
    btn.classList.add('btn-info');
    btn.style.backgroundColor = 'var(--accent-secondary)';
    btn.style.borderColor = 'var(--accent-secondary)';
  }

  alert("Los medicamentos sugeridos han sido programados. Al hacer clic en 'Grabar Consulta', se guardará el expediente y se le redirigirá automáticamente al Recetario.");
}

// Analizador sintáctico sencillo de tratamientos a formato de medicamentos
function parseTreatmentToMedicine(txString) {
  if (typeof txString === 'object' && txString !== null) {
    return {
      name: txString.name || '',
      dosage: txString.dosage || "Ver indicaciones de consulta",
      presentation: txString.presentation || "Tabletas",
      duration: txString.duration || "Según indicación",
      quantity: txString.quantity || "1 caja"
    };
  }

  let name = String(txString || '');
  let dosage = "Ver indicaciones de consulta";
  let presentation = "Tabletas";
  let duration = "Según indicación";

  if (name.includes('(')) {
    const parts = name.split('(');
    name = parts[0].trim();
    dosage = parts[1].replace(')', '').trim();
  }

  // Adivinar presentación
  const lower = name.toLowerCase();
  if (lower.includes('cápsula') || lower.includes('capsula')) presentation = 'Cápsulas';
  else if (lower.includes('jarabe')) presentation = 'Jarabe';
  else if (lower.includes('suspensión') || lower.includes('suspension')) presentation = 'Suspensión';
  else if (lower.includes('ampolla')) presentation = 'Ampollas';
  else if (lower.includes('crema') || lower.includes('pomada')) presentation = 'Crema/Pomada';
  else if (lower.includes('gota')) presentation = 'Gotas';
  else if (lower.includes('inhalador') || lower.includes('salbutamol')) presentation = 'Inhalador';

  // Intentar deducir duración
  const durationMatch = lower.match(/por (\d+(-\d+)? días|semana|mes)/);
  if (durationMatch) {
    duration = durationMatch[0].replace('por ', '');
  }

  // Deducir cantidad sugerida razonable
  let quantity = "1 caja";
  if (lower.includes('tabletas') || lower.includes('cápsulas') || lower.includes('capsulas')) {
    quantity = "30 tabletas";
  } else if (lower.includes('frasco') || lower.includes('jarabe') || lower.includes('suspensión') || lower.includes('suspension')) {
    quantity = "1 frasco";
  } else if (lower.includes('tubo') || lower.includes('crema')) {
    quantity = "1 tubo";
  } else if (lower.includes('inhalador')) {
    quantity = "1 dispositivo";
  } else if (lower.includes('ampollas')) {
    quantity = "3 ampollas";
  }

  return {
    name,
    presentation,
    quantity,
    dosage,
    duration
  };
}

// Actualizar dinámicamente los botones de acción rápida en la barra inferior
function updateAssistantActionButtons() {
  const container = document.getElementById('assistant-action-buttons-container');
  if (!container) return;

  container.innerHTML = '';

  const hasAcceptedLabs = activeConsultationState.labs.length > 0;
  const hasAcceptedImaging = activeConsultationState.imaging.length > 0;
  const hasAcceptedTreatments = activeConsultationState.treatments.length > 0;

  if (hasAcceptedLabs) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary btn-small';
    btn.id = 'btn-print-labs-order';
    btn.innerHTML = '🔬 Enviar Orden Lab';
    btn.addEventListener('click', () => generateMedicalOrder('labs'));
    container.appendChild(btn);
  }

  if (hasAcceptedImaging) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-secondary btn-small';
    btn.id = 'btn-print-imaging-order';
    btn.innerHTML = '🖼️ Enviar Orden Imagen';
    btn.addEventListener('click', () => generateMedicalOrder('imaging'));
    container.appendChild(btn);
  }

  if (hasAcceptedTreatments) {
    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-success btn-small';
    btn.id = 'btn-transfer-recetario';
    btn.innerHTML = '💊 Emitir Receta';
    btn.addEventListener('click', () => transferToRecetario());
    container.appendChild(btn);
  }
}

function initializeVoiceDictation() {
  const SpeechRecognition = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (!SpeechRecognition) {
    console.warn("Speech Recognition API not supported in this browser.");
    document.querySelectorAll('.btn-dictate').forEach(btn => {
      btn.style.opacity = '0.5';
      btn.title = "Dictado no soportado en este navegador (use Chrome/Edge)";
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        alert("El dictado por voz no está soportado en este navegador. Le recomendamos utilizar Google Chrome o Microsoft Edge.");
      });
    });
    return;
  }

  if (!document.getElementById('dictate-styles')) {
    const style = document.createElement('style');
    style.id = 'dictate-styles';
    style.textContent = `
      @keyframes pulse-mic {
        0% { transform: scale(1); opacity: 1; }
        50% { transform: scale(1.2); opacity: 0.6; }
        100% { transform: scale(1); opacity: 1; }
      }
      .btn-dictate:hover {
        background: rgba(255, 255, 255, 0.08) !important;
        color: var(--accent-primary) !important;
      }
    `;
    document.head.appendChild(style);
  }

  document.querySelectorAll('.btn-dictate').forEach(btn => {
    const targetId = btn.getAttribute('data-target');
    const textarea = document.getElementById(targetId);
    if (!textarea) return;

    let recognition = null;
    let isListening = false;

    btn.addEventListener('click', (e) => {
      e.preventDefault();

      if (isListening) {
        if (recognition) recognition.stop();
        return;
      }

      // Inicializar reconocimiento
      recognition = new SpeechRecognition();
      recognition.lang = 'es-GT';
      recognition.continuous = false; // Parar al terminar la frase
      recognition.interimResults = false;

      recognition.onstart = () => {
        isListening = true;
        btn.style.color = '#ef4444';
        const mic = btn.querySelector('.mic-icon');
        if (mic) mic.style.animation = 'pulse-mic 1.2s infinite';
        const status = btn.querySelector('.dictate-status');
        if (status) status.textContent = 'Escuchando...';
        btn.style.background = 'rgba(239, 68, 68, 0.1)';
      };

      recognition.onresult = (event) => {
        const transcript = event.results[event.results.length - 1][0].transcript;
        const currentVal = textarea.value.trim();
        textarea.value = currentVal ? `${currentVal} ${transcript}` : transcript;
        textarea.dispatchEvent(new Event('input', { bubbles: true }));
      };

      recognition.onerror = (event) => {
        console.error("Speech Recognition Error:", event.error);
        stopListening();
        if (event.error === 'not-allowed') {
          alert("Acceso denegado al micrófono. Permita el uso del micrófono en la configuración del navegador para usar el dictado.");
        }
      };

      recognition.onend = () => {
        stopListening();
      };

      function stopListening() {
        isListening = false;
        btn.style.color = 'var(--text-muted)';
        const mic = btn.querySelector('.mic-icon');
        if (mic) mic.style.animation = 'none';
        const status = btn.querySelector('.dictate-status');
        if (status) {
          status.textContent = 'Dictar';
          if (targetId === 'c-clinical-diagnosis') {
            status.style.color = 'var(--accent-primary)';
          }
        }
        btn.style.background = 'none';
      }

      recognition.start();
    });
  });
}

// Delegación de eventos para visualizar documentos escaneados de laboratorio en consulta e historial clínico
if (typeof document !== 'undefined') {
  document.addEventListener('click', (e) => {
    const btn = e.target.closest('.btn-view-consult-lab');
    if (btn) {
      const labId = btn.getAttribute('data-labid');
      const stateObj = getAppState();
      const activePatientId = getActivePatientId();
      let patientObj = (stateObj.patients || []).find(p => p.id === activePatientId);
      if (!patientObj || !(patientObj.localLabs || []).some(l => l.id === labId)) {
        patientObj = (stateObj.patients || []).find(p => (p.localLabs || []).some(l => l.id === labId));
      }
      if (patientObj) {
        const targetLab = (patientObj.localLabs || []).find(l => l.id === labId);
        if (targetLab && targetLab.documentUrl) {
          openDocumentViewerModal(`Resultados de Laboratorio: ${patientObj.name} - ${targetLab.name}`, targetLab.documentUrl, targetLab.fileName, { order: targetLab, patient: patientObj });
        }
      }
    }
  });
}
