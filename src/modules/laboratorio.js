// src/modules/laboratorio.js
import { getAppState, saveAppState, getActivePatientId, setActivePatientId, isAdminUser } from '../main.js';
import { savePatientToFirestore } from '../firebase.js';
import { showPastConsultationDetail } from './consulta.js';
import { sendLabResultsToDoctor } from '../utils/whatsapp.js';
import { syncPatientBilling } from './preconsulta.js';
import { WATERMARK_PRINT_STYLE } from '../assets/watermarkBase64.js';

function normalizeString(str) {
  if (!str) return '';
  return String(str)
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim()
    .replace(/\s+/g, ' ');
}

function classifyLabResult(valueStr, normalStr) {
  if (!valueStr) return { color: '#333333', label: 'Sin Valor' };
  
  const cleanVal = String(valueStr).replace(',', '.');
  const val = parseFloat(cleanVal.replace(/[^\d\.]/g, ''));

  // Regla de Negocio: Helicobacter pylori positivo si > 1
  const normNormal = String(normalStr || '').toLowerCase();
  if (normNormal.includes('helicobacter') || normNormal.includes('h. pylori') || normNormal.includes('> 1') || normNormal.includes('< 1')) {
    if (!isNaN(val)) {
      if (val > 1) {
        return { color: '#d32f2f', label: 'Positivo' }; // Rojo
      } else {
        return { color: '#2e7d32', label: 'Negativo' }; // Verde
      }
    }
  }
  
  if (isNaN(val)) {
    const vStr = String(valueStr).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "").trim();
    if (vStr.includes('negativo') || vStr === 'no reactivo' || vStr === 'normal') {
      return { color: '#2e7d32', label: 'Óptimo' }; // Verde
    }
    if (vStr.includes('positivo') || vStr.includes('reactivo') || vStr.includes('alto') || vStr.includes('alterado')) {
      return { color: '#d32f2f', label: 'Peligroso' }; // Rojo
    }
    return { color: '#333333', label: 'Cualitativo' };
  }

  const normClean = String(normalStr || '').replace(/\s+/g, ' ');
  const rangeRegex = /(\d+(?:\.\d+)?)\s*-\s*(\d+(?:\.\d+)?)/g;
  const matches = [...normClean.matchAll(rangeRegex)];

  if (matches.length > 0) {
    let isWithinAnyRange = false;
    let isMarginal = false;
    
    for (const match of matches) {
      const min = parseFloat(match[1]);
      const max = parseFloat(match[2]);
      
      if (val >= min && val <= max) {
        isWithinAnyRange = true;
        break;
      }
      
      const toleranceMin = min - (min * 0.15);
      const toleranceMax = max + (max * 0.15);
      if (val >= toleranceMin && val <= toleranceMax) {
        isMarginal = true;
      }
    }
    
    if (isWithinAnyRange) {
      return { color: '#2e7d32', label: 'Óptimo' }; // Verde
    }
    if (isMarginal) {
      return { color: '#ed6c02', label: 'Regular' }; // Naranja
    }
    return { color: '#d32f2f', label: 'Peligroso' }; // Rojo
  }

  const limitRegex = /(?:hasta|menos de|menos|under|<|<=)\s*(\d+(?:\.\d+)?)/i;
  const limitMatch = normClean.match(limitRegex);
  if (limitMatch) {
    const maxVal = parseFloat(limitMatch[1]);
    if (val <= maxVal) {
      return { color: '#2e7d32', label: 'Óptimo' }; // Verde
    }
    if (val <= maxVal * 1.15) {
      return { color: '#ed6c02', label: 'Regular' }; // Naranja
    }
    return { color: '#d32f2f', label: 'Peligroso' }; // Rojo
  }

  const minLimitRegex = /(?:mayor a|mas de|mayor|>|>=)\s*(\d+(?:\.\d+)?)/i;
  const minLimitMatch = normClean.match(minLimitRegex);
  if (minLimitMatch) {
    const minVal = parseFloat(minLimitMatch[1]);
    if (val >= minVal) {
      return { color: '#2e7d32', label: 'Óptimo' }; // Verde
    }
    if (val >= minVal * 0.85) {
      return { color: '#ed6c02', label: 'Regular' }; // Naranja
    }
    return { color: '#d32f2f', label: 'Peligroso' }; // Rojo
  }

  return { color: '#2e7d32', label: 'Óptimo' };
}

// Listas temporales de estudios de laboratorio agregados en la orden externa activa
let currentOrderLabs = [];

// Catálogo de Estudios y Parámetros para Laboratorio
const LAB_STUDIES_CATALOG = [
  {
    name: "Hemograma Completo",
    category: "Hematología y Coagulación",
    parameters: [
      { name: "Eritrocitos", unit: "millones/µL", normal: "4.5 - 5.9" },
      { name: "Hemoglobina", unit: "g/dL", normal: "13.5 - 17.5" },
      { name: "Hematocrito", unit: "%", normal: "41% - 50%" },
      { name: "Leucocitos", unit: "/µL", normal: "4,500 - 11,000" },
      { name: "Plaquetas", unit: "/µL", normal: "150,000 - 400,000" }
    ]
  },
  {
    name: "Tiempos de Coagulación (TP, TPT)",
    category: "Hematología y Coagulación",
    parameters: [
      { name: "Tiempo de Protrombina (TP)", unit: "segundos", normal: "11.0 - 13.5" },
      { name: "Tiempo Parcial de Tromboplastina (TPT)", unit: "segundos", normal: "25.0 - 35.0" }
    ]
  },
  {
    name: "Grupo Sanguíneo y Factor Rh",
    category: "Hematología y Coagulación",
    parameters: [
      { name: "Grupo Sanguíneo", unit: "", normal: "A / B / AB / O" },
      { name: "Factor Rh", unit: "", normal: "Positivo / Negativo" }
    ]
  },
  {
    name: "Glucosa en Ayunas",
    category: "Química Clínica y Metabólica",
    parameters: [
      { name: "Glucosa", unit: "mg/dL", normal: "70 - 100" }
    ]
  },
  {
    name: "Creatinina en Suero",
    category: "Química Clínica y Metabólica",
    parameters: [
      { name: "Creatinina", unit: "mg/dL", normal: "0.7 - 1.3" }
    ]
  },
  {
    name: "Nitrógeno de Urea (BUN)",
    category: "Química Clínica y Metabólica",
    parameters: [
      { name: "BUN", unit: "mg/dL", normal: "7 - 20" }
    ]
  },
  {
    name: "Perfil Lipídico",
    category: "Química Clínica y Metabólica",
    parameters: [
      { name: "Colesterol Total", unit: "mg/dL", normal: "< 200" },
      { name: "Triglicéridos", unit: "mg/dL", normal: "< 150" },
      { name: "Colesterol HDL", unit: "mg/dL", normal: "> 40" },
      { name: "Colesterol LDL", unit: "mg/dL", normal: "< 100" }
    ]
  },
  {
    name: "Perfil Hepático",
    category: "Química Clínica y Metabólica",
    parameters: [
      { name: "Transaminasa Glutámico Oxalacética (AST/GOT)", unit: "U/L", normal: "5 - 40" },
      { name: "Transaminasa Glutámico Pirúvica (ALT/GPT)", unit: "U/L", normal: "7 - 56" },
      { name: "Fosfatasa Alcalina", unit: "U/L", normal: "44 - 147" },
      { name: "Bilirrubina Total", unit: "mg/dL", normal: "0.1 - 1.2" }
    ]
  },
  {
    name: "Perfil Tiroideo",
    category: "Química Clínica y Metabólica",
    parameters: [
      { name: "Hormona Estimulante de la Tiroides (TSH)", unit: "µIU/mL", normal: "0.4 - 4.0" },
      { name: "T4 Libre", unit: "ng/dL", normal: "0.8 - 1.8" },
      { name: "T3 Total", unit: "ng/dL", normal: "80 - 200" }
    ]
  },
  {
    name: "Hemoglobina Glicosilada (HbA1c)",
    category: "Química Clínica y Metabólica",
    parameters: [
      { name: "HbA1c", unit: "%", normal: "< 5.7%" }
    ]
  },
  {
    name: "Ácido Úrico",
    category: "Química Clínica y Metabólica",
    parameters: [
      { name: "Ácido Úrico", unit: "mg/dL", normal: "3.5 - 7.2" }
    ]
  },
  {
    name: "Proteína C Reactiva (PCR)",
    category: "Inmunología y Pruebas Especiales",
    parameters: [
      { name: "PCR", unit: "mg/L", normal: "< 5.0" }
    ]
  },
  {
    name: "Factor Reumatoideo (FR)",
    category: "Inmunología y Pruebas Especiales",
    parameters: [
      { name: "Factor Reumatoideo", unit: "IU/mL", normal: "< 14" }
    ]
  },
  {
    name: "VDRL / RPR",
    category: "Inmunología y Pruebas Especiales",
    parameters: [
      { name: "VDRL/RPR", unit: "", normal: "No Reactivo" }
    ]
  },
  {
    name: "Prueba de Embarazo en Sangre (Beta-hCG)",
    category: "Inmunología y Pruebas Especiales",
    parameters: [
      { name: "Beta-hCG Cuantitativa", unit: "mIU/mL", normal: "Negativo (< 5)" }
    ]
  },
  {
    name: "Examen General de Orina (EGO)",
    category: "Coproanálisis y Uroanálisis",
    parameters: [
      { name: "Aspecto", unit: "", normal: "Transparente" },
      { name: "Color", unit: "", normal: "Amarillo Claro" },
      { name: "Densidad", unit: "", normal: "1.005 - 1.030" },
      { name: "pH", unit: "", normal: "4.6 - 8.0" },
      { name: "Leucocitos", unit: "/campo", normal: "0 - 5" },
      { name: "Proteínas", unit: "", normal: "Negativo" },
      { name: "Glucosa", unit: "", normal: "Negativo" }
    ]
  },
  {
    name: "HECES",
    category: "Coproanálisis y Uroanálisis",
    parameters: [
      { name: "Color", unit: "", normal: "Café / Pardo" },
      { name: "Aspecto", unit: "", normal: "Formado / Pastoso" },
      { name: "Restos alimenticios", unit: "", normal: "Escasos a No se observan" },
      { name: "Moco", unit: "", normal: "Negativo (No se observa)" },
      { name: "Sangre", unit: "", normal: "Negativo (No se observa)" },
      { name: "Leucocitos", unit: "x campo", normal: "0 – 2 por campo / No se observan" },
      { name: "Eritrocitos", unit: "x campo", normal: "0 – 2 por campo / No se observan" },
      { name: "Grasas", unit: "", normal: "Escasas o No se observan" },
      { name: "Almidón", unit: "", normal: "Escaso o No se observa" },
      { name: "Levaduras", unit: "", normal: "No se observan" },
      { name: "Fibras musculares", unit: "", normal: "Escasas o No se observan" },
      { name: "Células Vegetales", unit: "", normal: "Escasas a moderadas" },
      { name: "Jabones", unit: "", normal: "Escasos" },
      { name: "Bacterias", unit: "", normal: "Flora normal (Regular / ++)" },
      { name: "Quistes", unit: "", normal: "No se observan (Negativo)" },
      { name: "Trofozoítos", unit: "", normal: "No se observan (Negativo)" },
      { name: "Huevos", unit: "", normal: "No se observan (Negativo)" },
      { name: "Helicobacter pylori", unit: "Índice / Ratio", normal: "< 1 Negativo; > 1 Positivo" }
    ]
  },
  {
    name: "Heces Completas",
    category: "Coproanálisis y Uroanálisis",
    parameters: [
      { name: "Color", unit: "", normal: "Café / Pardo" },
      { name: "Aspecto", unit: "", normal: "Formado / Pastoso" },
      { name: "Restos alimenticios", unit: "", normal: "Escasos a No se observan" },
      { name: "Moco", unit: "", normal: "Negativo (No se observa)" },
      { name: "Sangre", unit: "", normal: "Negativo (No se observa)" },
      { name: "Leucocitos", unit: "x campo", normal: "0 – 2 por campo / No se observan" },
      { name: "Eritrocitos", unit: "x campo", normal: "0 – 2 por campo / No se observan" },
      { name: "Grasas", unit: "", normal: "Escasas o No se observan" },
      { name: "Almidón", unit: "", normal: "Escaso o No se observa" },
      { name: "Levaduras", unit: "", normal: "No se observan" },
      { name: "Fibras musculares", unit: "", normal: "Escasas o No se observan" },
      { name: "Células Vegetales", unit: "", normal: "Escasas a moderadas" },
      { name: "Jabones", unit: "", normal: "Escasos" },
      { name: "Bacterias", unit: "", normal: "Flora normal (Regular / ++)" },
      { name: "Quistes", unit: "", normal: "No se observan (Negativo)" },
      { name: "Trofozoítos", unit: "", normal: "No se observan (Negativo)" },
      { name: "Huevos", unit: "", normal: "No se observan (Negativo)" },
      { name: "Helicobacter pylori", unit: "Índice / Ratio", normal: "< 1 Negativo; > 1 Positivo" }
    ]
  },
  {
    name: "Sangre Oculta en Heces",
    category: "Coproanálisis y Uroanálisis",
    parameters: [
      { name: "Sangre Oculta en Heces", unit: "", normal: "Negativo" }
    ]
  },
  {
    name: "Helicobacter pylori en heces",
    category: "Coproanálisis y Uroanálisis",
    parameters: [
      { name: "H. Pylori en Heces", unit: "", normal: "Negativo" }
    ]
  },
  {
    name: "Urocultivo",
    category: "Microbiología",
    parameters: [
      { name: "Cultivo", unit: "", normal: "Sin crecimiento bacteriano" },
      { name: "Recuento de Colonias", unit: "UFC/mL", normal: "N/A" },
      { name: "Antibiograma", unit: "", normal: "N/A" }
    ]
  },
  {
    name: "Coprocultivo",
    category: "Microbiología",
    parameters: [
      { name: "Cultivo en Heces", unit: "", normal: "Negativo para enteropatógenos" }
    ]
  },
  {
    name: "Frotis Faríngeo con Cultivo",
    category: "Microbiología",
    parameters: [
      { name: "Frotis Directo", unit: "", normal: "Negativo" },
      { name: "Cultivo Faríngeo", unit: "", normal: "Normal Flora" }
    ]
  }
];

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
  
  if (latestVitals) {
    vitalsGridHtml = `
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
        <div style="background: rgba(168, 85, 247, 0.05); border: 1px solid rgba(168, 85, 247, 0.15); padding: 8px 12px; border-radius: var(--radius-sm); text-align: center; display: flex; align-items: center; justify-content: center; gap: 8px; grid-column: span 2;">
          <span style="font-size: 0.8rem; color: var(--text-muted); text-transform: uppercase;">Glucosa Capilar:</span>
          <span style="font-size: 1.1rem; font-weight: bold; color: #a855f7;">🩸 ${latestVitals.glucose} <span style="font-size: 0.75rem; font-weight: normal; color: var(--text-muted);">mg/dL</span></span>
        </div>
      ` : ''}
    `;
  }

  return `
    <div class="glass-card" style="margin-bottom: 1.5rem; padding: 12px 16px; border-left: 4px solid var(--accent-primary);">
      <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid rgba(255,255,255,0.06); padding-bottom: 8px; margin-bottom: 8px; flex-wrap: wrap; gap: 8px;">
        <div style="display: flex; align-items: center; gap: 10px;">
          <span style="font-size: 1.3rem; line-height: 1;">👤</span>
          <span style="font-family: var(--font-heading); font-size: 1.1rem; font-weight: 700; color: var(--text-primary);">${patient.name}</span>
          <span style="font-size: 0.8rem; color: var(--text-muted);">| Edad: ${ageText} | Sexo: ${String(patient.gender || '').toUpperCase().startsWith('F') ? 'FEMENINO' : 'MASCULINO'}</span>
        </div>
        <div style="font-size: 0.8rem; color: var(--text-muted);">
          ID Exp: <strong style="color: var(--accent-secondary); font-family: monospace;">${patient.id}</strong>
        </div>
      </div>
      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 8px;">
        ${vitalsGridHtml}
      </div>
    </div>
  `;
}

export function renderLaboratorio(container) {
  const state = getAppState();
  const currentUser = state.currentUser;
  const roleLower = String(currentUser && currentUser.role || '').toLowerCase();
  const isLaboratorista = roleLower.includes('laboratorista') || roleLower.includes('laboratorio');

  if (isLaboratorista) {
    renderLaboratoristaDashboard(container);
    return;
  }

  const activePatientId = getActivePatientId();
  const patient = state.patients.find(p => p.id === activePatientId);
  const doctors = state.users.filter(u => {
    const r = String(u.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    return r === 'medico' || r === 'medico 1' || r === 'medico 2' || r === 'medico 3';
  });

  container.innerHTML = `
    <!-- Banner de Paciente en la Parte Superior -->
    <div id="lab-patient-banner-area"></div>

    <!-- Layout de doble columna -->
    <div class="grid-prescription">
      <!-- Columna Principal (Creador de Orden) -->
      <div id="lab-builder-area">
        <!-- Se llena con renderLabBuilder -->
      </div>
      
      <!-- Barra lateral de Pacientes e Historial -->
      <div class="glass-card search-sidebar">
        <h3>Seleccionar Paciente</h3>
        <div class="form-group" style="margin-top: 5px; margin-bottom: 10px;">
          <input type="text" id="lab-patient-search" placeholder="🔍 Buscar paciente...">
        </div>
        <ul class="patient-list" id="lab-patient-list" style="max-height: 180px; overflow-y: auto; margin-bottom: 1.5rem;">
          <!-- Todos los pacientes se cargan aquí -->
        </ul>

        <div id="lab-patient-history-section" style="margin-top: 1.5rem; border-top: 1px solid var(--border-color); padding-top: 1rem; display: none;">
          <h3>Consultas Registradas</h3>
          <ul class="history-sidebar-list" id="lab-consultation-history-list" style="margin-top: 10px; max-height: 180px; overflow-y: auto; margin-bottom: 1.5rem;">
            <!-- Cargar historial del paciente seleccionado -->
          </ul>
        </div>

        <div id="lab-order-history-area" style="margin-top: 1.5rem; border-top: 1px solid var(--border-color); padding-top: 1rem; display: none;">
          <!-- Órdenes e Informes Solicitados -->
        </div>
      </div>
    </div>
  `;

  // Bind búsqueda de pacientes
  const searchInput = document.getElementById('lab-patient-search');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      renderPatientList(e.target.value);
    });
  }

  renderPatientList();

  if (activePatientId) {
    selectPatient(activePatientId);
  } else {
    showPlaceholder();
  }
}

function renderPatientList(query = '') {
  const state = getAppState();
  const listContainer = document.getElementById('lab-patient-list');
  if (!listContainer) return;

  listContainer.innerHTML = '';
  
  const currentUser = state.currentUser;
  let basePatients = state.patients || [];

  const roleNorm = String(currentUser && currentUser.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const isDoctor = roleNorm.startsWith('medico');
  if (currentUser && isDoctor) {
    basePatients = basePatients.filter(p => 
      p.assignedDoctorId === currentUser.id || 
      p.assignedDoctorName === currentUser.name
    );
  }

  const filtered = basePatients.filter(p => {
    const nameVal = p.name ? String(p.name).toLowerCase() : '';
    const telVal = p.telephone ? String(p.telephone) : '';
    return nameVal.includes(query.toLowerCase()) || telVal.includes(query);
  });

  if (filtered.length === 0) {
    listContainer.innerHTML = '<li style="padding: 10px; color: var(--text-muted); font-size: 0.85rem; text-align: center;">No se encontraron pacientes</li>';
    return;
  }

  const activeId = getActivePatientId();

  filtered.forEach(p => {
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
}

function selectPatient(patientId) {
  const state = getAppState();
  const currentUser = state.currentUser;
  let patient = state.patients.find(p => p.id === patientId);

  // Validar acceso si el usuario es médico (incluyendo Medico 1, Medico 2, Medico 3, etc.)
  const roleNormSel = String(currentUser && currentUser.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const isDoctorSel = roleNormSel.startsWith('medico');
  if (currentUser && isDoctorSel) {
    if (patient && patient.assignedDoctorId !== currentUser.id && patient.assignedDoctorName !== currentUser.name) {
      patient = null;
    }
  }

  const doctors = state.users.filter(u => {
    const r = String(u.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    return r === 'medico' || r === 'medico 1' || r === 'medico 2' || r === 'medico 3';
  });

  setActivePatientId(patientId);
  
  const searchInput = document.getElementById('lab-patient-search');
  renderPatientList(searchInput ? searchInput.value : '');

  if (!patient) {
    showPlaceholder();
    return;
  }

  const dob = new Date(patient.birthdate);
  const age = Math.abs(new Date(Date.now() - dob.getTime()).getUTCFullYear() - 1970);
  const banner = document.getElementById('lab-patient-banner-area');
  if (banner) {
    banner.innerHTML = `
      <div class="patient-top-banner glass-card" style="
        margin-bottom: 1.5rem; 
        display: flex; 
        align-items: center; 
        gap: 1.5rem; 
        padding: 1.25rem; 
        border-left: 4px solid var(--accent-primary);
      ">
        <div style="
          background: rgba(0, 242, 254, 0.1); 
          width: 50px; 
          height: 50px; 
          border-radius: 50%; 
          display: flex; 
          align-items: center; 
          justify-content: center; 
          font-size: 1.5rem; 
          color: var(--accent-primary);
        ">
          👤
        </div>
        <div style="flex: 1;">
          <div style="font-size: 0.75rem; color: var(--text-muted); text-transform: uppercase; font-weight: 700; letter-spacing: 0.5px;">Paciente Seleccionado</div>
          <h2 style="font-family: var(--font-heading); font-size: 1.35rem; color: var(--text-primary); margin: 2px 0 0 0;">${patient.name}</h2>
        </div>
        <div style="display: flex; gap: 2rem; flex-wrap: wrap;">
          <div>
            <span style="font-size: 0.8rem; color: var(--text-muted); display: block;">Edad</span>
            <strong style="color: var(--text-primary); font-size: 1rem;">${age} años</strong>
          </div>
          <div>
            <span style="font-size: 0.8rem; color: var(--text-muted); display: block;">Género</span>
            <strong style="color: var(--text-primary); font-size: 1rem;">${patient.gender}</strong>
          </div>
          <div>
            <span style="font-size: 0.8rem; color: var(--text-muted); display: block;">Teléfono</span>
            <strong style="color: var(--text-primary); font-size: 1rem;">${patient.telephone}</strong>
          </div>
        </div>
      </div>
    `;
  }

  const historySection = document.getElementById('lab-patient-history-section');
  const orderSection = document.getElementById('lab-order-history-area');
  if (historySection) historySection.style.display = 'block';
  if (orderSection) orderSection.style.display = 'block';

  renderConsultationHistory(patient);
  renderOrderHistory(patient);
  renderLabBuilder(patient, doctors);
}

function showPlaceholder() {
  const container = document.getElementById('lab-builder-area');
  if (!container) return;

  container.innerHTML = `
    <!-- Pestañas de Navegación del Laboratorio -->
    <div class="tabs-container" style="display: flex; gap: 10px; margin-bottom: 1.5rem; border-bottom: 1px solid var(--border-color); padding-bottom: 10px;">
      <button class="tab-btn active" id="btn-lab-tab-local" style="
        padding: 10px 18px; 
        background: rgba(0,242,254,0.08); 
        border: 1px solid var(--accent-primary); 
        border-radius: var(--radius-sm); 
        color: var(--text-primary); 
        cursor: pointer; 
        font-weight: 600;
      ">
        🔬 Análisis Propios (Locales)
      </button>
      <button class="tab-btn" id="btn-lab-tab-externos" style="
        padding: 10px 18px; 
        background: transparent; 
        border: 1px solid var(--border-color); 
        border-radius: var(--radius-sm); 
        color: var(--text-muted); 
        cursor: pointer; 
        font-weight: 600;
      ">
        🖼️ Órdenes Externas
      </button>
    </div>

    <div class="glass-card" style="text-align: center; padding: 4rem 2rem;">
      <span style="font-size: 3rem;">🔬</span>
      <h2 style="margin-top: 1rem;">Selecciona un paciente</h2>
      <p style="color: var(--text-muted); margin-top: 0.5rem;">Utiliza la barra lateral para buscar y seleccionar al paciente para el cual emitirá la orden o reporte de laboratorio.</p>
    </div>
  `;

  // Vincular eventos a las pestañas del placeholder para indicar que debe seleccionar un paciente
  const btnLocal = document.getElementById('btn-lab-tab-local');
  const btnExterno = document.getElementById('btn-lab-tab-externos');
  
  if (btnLocal && btnExterno) {
    btnLocal.onclick = () => {
      btnLocal.className = 'tab-btn active';
      btnLocal.style.background = 'rgba(0,242,254,0.08)';
      btnLocal.style.borderColor = 'var(--accent-primary)';
      btnLocal.style.color = 'var(--text-primary)';
      
      btnExterno.className = 'tab-btn';
      btnExterno.style.background = 'transparent';
      btnExterno.style.borderColor = 'var(--border-color)';
      btnExterno.style.color = 'var(--text-muted)';
      alert("Por favor, seleccione un paciente de la barra lateral derecha para emitir un análisis clínico local.");
    };
    btnExterno.onclick = () => {
      btnExterno.className = 'tab-btn active';
      btnExterno.style.background = 'rgba(0,242,254,0.08)';
      btnExterno.style.borderColor = 'var(--accent-primary)';
      btnExterno.style.color = 'var(--text-primary)';
      
      btnLocal.className = 'tab-btn';
      btnLocal.style.background = 'transparent';
      btnLocal.style.borderColor = 'var(--border-color)';
      btnLocal.style.color = 'var(--text-muted)';
      alert("Por favor, seleccione un paciente de la barra lateral derecha para emitir una orden de laboratorio externo.");
    };
  }

  const banner = document.getElementById('lab-patient-banner-area');
  if (banner) banner.innerHTML = '';

  const historySection = document.getElementById('lab-patient-history-section');
  const orderSection = document.getElementById('lab-order-history-area');
  if (historySection) historySection.style.display = 'none';
  if (orderSection) orderSection.style.display = 'none';
}

function renderConsultationHistory(patient) {
  const container = document.getElementById('lab-consultation-history-list');
  if (!container) return;

  container.innerHTML = '';

  if (!patient.consultations || patient.consultations.length === 0) {
    container.innerHTML = '<li style="padding: 10px; color: var(--text-muted); font-size: 0.85rem; text-align: center;">Sin consultas registradas</li>';
    return;
  }

  patient.consultations.forEach(c => {
    const li = document.createElement('li');
    li.className = 'history-card';
    let dateFormatted = c.date || 'Reciente';
    try {
      if (c.date && !isNaN(new Date(c.date).getTime())) {
        dateFormatted = new Date(c.date).toLocaleDateString('es-GT');
      }
    } catch(e){}

    const dxText = (c.diagnosisCodes && Array.isArray(c.diagnosisCodes)) ? c.diagnosisCodes.join(', ') : (c.diagnosis || 'Z00.0');

    li.innerHTML = `
      <div class="history-card-header">
        <span>${dateFormatted}</span>
        <span>${c.specialty || 'General'}</span>
      </div>
      <div class="history-card-title">${c.doctor || 'Médico Tratante'}</div>
      <div class="history-card-body" title="${c.reason || ''}">
        <strong>Motivo:</strong> ${c.reason || 'Consulta Médica'}
      </div>
      <div style="font-size: 0.75rem; margin-top: 6px; color: var(--accent-primary);">
        DX: ${dxText}
      </div>
    `;

    li.addEventListener('click', () => {
      showPastConsultationDetail(c, patient, (updatedPatient) => {
        renderConsultationHistory(updatedPatient);
      });
    });

    container.appendChild(li);
  });
}

function renderOrderHistory(patient) {
  const container = document.getElementById('lab-order-history-area');
  if (!container) return;

  const orders = patient.studyOrders || [];
  const labsOrders = orders.filter(o => o.studies.some(s => s.type === 'lab'));

  let ordersListHtml = '';
  if (labsOrders.length === 0) {
    ordersListHtml = `<div style="text-align: center; color: var(--text-muted); font-size: 0.85rem; padding: 15px 0;">No hay órdenes externas previas</div>`;
  } else {
    ordersListHtml = `
      <ul style="display: flex; flex-direction: column; gap: 8px; list-style: none;">
        ${labsOrders.map(o => `
          <li class="history-card order-history-card" data-id="${o.id}" style="cursor: pointer;">
            <div class="history-card-header">
              <span>${new Date(o.date).toLocaleDateString()}</span>
              <span style="font-size: 0.75rem; color: var(--accent-primary); font-weight: 600;">🔬 Lab</span>
            </div>
            <div class="history-card-title">${o.doctorName}</div>
            <div class="history-card-body" style="font-size: 0.75rem; color: var(--text-muted);">
              ${o.studies.filter(s => s.type === 'lab').map(s => s.name).join(', ')}
            </div>
          </li>
        `).join('')}
      </ul>
    `;
  }

  container.innerHTML = `
    <div style="margin-bottom: 1rem;">
      <h3 style="font-family: var(--font-heading); margin-bottom: 0.5rem; color: var(--accent-primary); font-size: 1.05rem; border-bottom: 1px solid var(--border-color); padding-bottom: 6px;">
        Órdenes Externas
      </h3>
      ${ordersListHtml}
    </div>
  `;

  // Bind Clic para reimprimir orden externa
  container.querySelectorAll('.order-history-card').forEach(card => {
    card.addEventListener('click', () => {
      const orderId = card.getAttribute('data-id');
      const orderSelected = orders.find(o => o.id === orderId);
      if (orderSelected) {
        showOrderPreviewModal(patient, orderSelected);
      }
    });
  });
}

function renderLabBuilder(patient, doctors) {
  const container = document.getElementById('lab-builder-area');
  if (!container) return;

  currentOrderLabs = [];

  const vitalsHeaderHtml = getPatientVitalsHeaderHtml(patient);

  container.innerHTML = `
    ${vitalsHeaderHtml}
    <div class="tabs-container" style="display: flex; gap: 10px; margin-bottom: 1.5rem; border-bottom: 1px solid var(--border-color); padding-bottom: 10px;">
      <button class="tab-btn active" id="btn-lab-tab-local" style="
        padding: 10px 18px; 
        background: rgba(0,242,254,0.08); 
        border: 1px solid var(--accent-primary); 
        border-radius: var(--radius-sm); 
        color: var(--text-primary); 
        cursor: pointer; 
        font-weight: 600;
      ">
        🔬 Análisis Propios (Locales)
      </button>
      <button class="tab-btn" id="btn-lab-tab-externos" style="
        padding: 10px 18px; 
        background: transparent; 
        border: 1px solid var(--border-color); 
        border-radius: var(--radius-sm); 
        color: var(--text-muted); 
        cursor: pointer; 
        font-weight: 600;
      ">
        🖼️ Órdenes Externas
      </button>
    </div>

    <!-- PANE LABORATORIO LOCAL -->
    <div id="pane-lab-local" class="tab-pane active" style="display: block;">
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1.5rem;">
        <h3 style="color: var(--accent-primary); font-family: var(--font-heading); margin: 0; font-size: 1.25rem;">🔬 Análisis Clínicos Locales (MedFlow Labs)</h3>
        <button class="btn btn-primary btn-small" id="btn-new-local-lab-order"><span>+</span> Nuevo Estudio Local</button>
      </div>

      <div class="glass-card" style="padding: 1.5rem;">
        <h4 style="margin-bottom: 1rem; color: var(--text-primary); font-family: var(--font-heading);">Estudios Locales en Proceso</h4>
        <div id="local-studies-process-list">
          <!-- Cargar dinámicamente -->
        </div>
      </div>
    </div>

    <!-- PANE ÓRDENES EXTERNAS -->
    <div id="pane-lab-externas" class="tab-pane" style="display: none;">
      <!-- Card del Médico Solicitante -->
      <div class="glass-card" style="margin-bottom: 1.5rem;">
        <div class="form-group" style="max-width: 420px; margin-bottom: 0;">
          <label style="font-weight: 700; color: var(--accent-primary);">Médico Solicitante (Tratante)</label>
          <input type="text" value="${patient.assignedDoctorName || 'Dr. Carlos Mendoza'}" readonly style="background: rgba(255,255,255,0.05); cursor: not-allowed; font-weight: bold; color: var(--accent-primary);">
          <input type="hidden" id="o-doctor" value="${patient.assignedDoctorId || 'u-1'}">
        </div>
      </div>

      <div class="glass-card" style="margin-bottom: 1.5rem; border-top: 3px solid var(--accent-secondary);">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1.5rem;">
          <h3 style="color: var(--accent-secondary); font-family: var(--font-heading); margin: 0; font-size: 1.2rem;">🔬 Solicitud de Laboratorios Externos</h3>
          <button class="btn btn-secondary btn-small" id="btn-new-external-lab-order"><span>+</span> Seleccionar Laboratorios</button>
        </div>

        <h4 style="margin-bottom: 0.5rem; color: var(--text-primary); font-size: 0.95rem;">Estudios Solicitados en la Orden</h4>
        <div style="overflow-x: auto; margin-bottom: 1.5rem;">
          <table class="studies-table" style="width: 100%; border-collapse: collapse;">
            <thead>
              <tr style="border-bottom: 1px solid var(--border-color); text-align: left;">
                <th style="padding: 8px; color: var(--text-muted); font-size: 0.85rem;">Estudio Clínico</th>
                <th style="padding: 8px; color: var(--text-muted); font-size: 0.85rem;">Indicaciones / Preparación</th>
                <th style="padding: 8px; text-align: center; color: var(--text-muted); font-size: 0.85rem;">Acciones</th>
              </tr>
            </thead>
            <tbody id="external-studies-table-body">
              <!-- Cargar dinámicamente -->
            </tbody>
          </table>
        </div>

        <div class="form-group">
          <label for="o-general-notes">Observaciones Generales de la Orden</label>
          <textarea id="o-general-notes" placeholder="Ej. Favor enviar resultados por correo electrónico..."></textarea>
        </div>

        <div style="display: flex; gap: 10px; margin-top: 1.5rem;">
          <button type="button" class="btn btn-secondary" id="btn-preview-external-order" style="flex: 1;">
            <span>🖨️</span> Vista Previa e Imprimir Orden
          </button>
          <button type="button" class="btn btn-success" id="btn-save-external-order" style="flex: 1;">
            <span>💾</span> Grabar Orden Externa
          </button>
        </div>
      </div>
    </div>
  `;

  // --- INTERCAMBIO DE PESTAÑAS ---
  const btnTabLocal = document.getElementById('btn-lab-tab-local');
  const btnTabExternas = document.getElementById('btn-lab-tab-externos');
  const paneLocal = document.getElementById('pane-lab-local');
  const paneExternas = document.getElementById('pane-lab-externas');

  btnTabLocal.addEventListener('click', () => {
    btnTabLocal.style.background = 'rgba(0,242,254,0.08)';
    btnTabLocal.style.borderColor = 'var(--accent-primary)';
    btnTabLocal.style.color = 'var(--text-primary)';

    btnTabExternas.style.background = 'transparent';
    btnTabExternas.style.borderColor = 'var(--border-color)';
    btnTabExternas.style.color = 'var(--text-muted)';

    paneLocal.style.display = 'block';
    paneExternas.style.display = 'none';
  });

  btnTabExternas.addEventListener('click', () => {
    btnTabExternas.style.background = 'rgba(0,242,254,0.08)';
    btnTabExternas.style.borderColor = 'var(--accent-primary)';
    btnTabExternas.style.color = 'var(--text-primary)';

    btnTabLocal.style.background = 'transparent';
    btnTabLocal.style.borderColor = 'var(--border-color)';
    btnTabLocal.style.color = 'var(--text-muted)';

    paneExternas.style.display = 'block';
    paneLocal.style.display = 'none';
  });

  // --- LABORATORIO LOCAL ---
  const processListContainer = document.getElementById('local-studies-process-list');
  
  // Función auxiliar para consolidar análisis solicitados en una misma fecha/lote en una sola orden
  function consolidateLocalLabs(patientObj) {
    if (!patientObj || !patientObj.localLabs || patientObj.localLabs.length <= 1) return;
    
    const grouped = [];
    const processedIds = new Set();

    patientObj.localLabs.forEach((lab, idx) => {
      if (processedIds.has(lab.id)) return;

      if (lab.stage !== 'completado') {
        const timeKey = lab.date ? lab.date.substring(0, 16) : 'now';
        const sameBatch = patientObj.localLabs.filter(l => 
          !processedIds.has(l.id) && 
          l.stage === lab.stage && 
          (l.date ? l.date.substring(0, 16) : 'now') === timeKey
        );

        if (sameBatch.length > 1) {
          const studyNames = sameBatch.map(b => b.name);
          const combinedParams = [];
          sameBatch.forEach(b => {
            (b.parameters || []).forEach(p => {
              combinedParams.push({
                studyName: b.name,
                name: p.name || b.name,
                unit: p.unit || '',
                normal: p.normal || 'Estable',
                value: p.value || ''
              });
            });
          });

          const consolidatedOrder = {
            id: 'ORD-LAB-' + Date.now() + '-' + idx,
            date: lab.date,
            name: studyNames.join(' • '),
            studyNames,
            stage: lab.stage,
            parameters: combinedParams,
            notes: lab.notes || ''
          };

          sameBatch.forEach(b => processedIds.add(b.id));
          grouped.push(consolidatedOrder);
        } else {
          processedIds.add(lab.id);
          grouped.push(lab);
        }
      } else {
        processedIds.add(lab.id);
        grouped.push(lab);
      }
    });

    if (grouped.length < patientObj.localLabs.length) {
      patientObj.localLabs = grouped;
      const stateObj = getAppState();
      const pState = stateObj.patients.find(p => p.id === patientObj.id);
      if (pState) {
        pState.localLabs = grouped;
        saveAppState(stateObj);
      }
    }
  }

  function renderLocalProcessList() {
    if (!processListContainer) return;
    
    // Auto-consolidar estudios individuales creados en el mismo lote
    consolidateLocalLabs(patient);

    processListContainer.innerHTML = '';
    const localLabs = patient.localLabs || [];

    if (localLabs.length === 0) {
      processListContainer.innerHTML = '<div style="text-align: center; color: var(--text-muted); font-size: 0.85rem; padding: 2rem 0;">No se registran análisis clínicos locales para este paciente.</div>';
      return;
    }

    localLabs.forEach(study => {
      const card = document.createElement('div');
      card.className = 'glass-card';
      card.style.display = 'flex';
      card.style.justifyContent = 'space-between';
      card.style.alignItems = 'center';
      card.style.padding = '14px 18px';
      card.style.marginBottom = '12px';
      card.style.border = '1px solid var(--border-color)';
      card.style.borderRadius = 'var(--radius-sm)';

      let stageBadge = '';
      let actionBtn = '';

      if (study.stage === 'procesar') {
        stageBadge = '<span class="status-badge status-pending" style="background: rgba(255,160,0,0.15); color: #ff9800; border: 1px solid #ff9800; padding: 4px 10px; border-radius: 4px; font-size: 0.75rem; font-weight: 600;">Pendiente de Procesar</span>';
        actionBtn = `<button class="btn btn-primary btn-small" id="btn-proc-${study.id}">🔬 Procesar Orden</button>`;
      } else if (study.stage === 'ingresar_resultados') {
        stageBadge = '<span class="status-badge status-progress" style="background: rgba(0,242,254,0.15); color: var(--accent-primary); border: 1px solid var(--accent-primary); padding: 4px 10px; border-radius: 4px; font-size: 0.75rem; font-weight: 600;">Ingresar Resultados</span>';
        actionBtn = `<button class="btn btn-secondary btn-small" id="btn-res-${study.id}">✏️ Ingresar Resultados</button>`;
      } else if (study.stage === 'completado') {
        stageBadge = '<span class="status-badge status-completed" style="background: rgba(0,230,118,0.15); color: var(--accent-success); border: 1px solid var(--accent-success); padding: 4px 10px; border-radius: 4px; font-size: 0.75rem; font-weight: 600;">Completado</span>';
        actionBtn = `<button class="btn btn-success btn-small" id="btn-print-local-${study.id}">🖨️ Imprimir Reporte</button>`;
      }

      const studiesBadges = (study.studyNames && study.studyNames.length > 0)
        ? study.studyNames.map(s => `<span style="background: rgba(37, 99, 235, 0.1); color: var(--accent-primary); border: 1px solid rgba(37, 99, 235, 0.3); padding: 2px 8px; border-radius: 12px; font-size: 0.75rem; margin-right: 4px; display: inline-block; margin-top: 4px;">🧪 ${s}</span>`).join('')
        : `<span style="font-size: 0.85rem; color: var(--text-muted);">${study.name}</span>`;

      card.innerHTML = `
        <div style="flex: 1; padding-right: 15px;">
          <div style="display: flex; align-items: center; gap: 8px;">
            <strong style="color: var(--accent-secondary); font-size: 0.8rem;">[ORDEN #${study.id.substring(0, 14)}]</strong>
            <span style="font-size: 0.75rem; color: var(--text-muted);">${new Date(study.date).toLocaleString('es-GT', { dateStyle: 'short', timeStyle: 'short' })}</span>
          </div>
          <h4 style="margin: 4px 0 6px 0; color: var(--text-primary); font-size: 1rem; font-family: var(--font-heading);">${study.name}</h4>
          <div>${studiesBadges}</div>
        </div>
        <div style="display: flex; align-items: center; gap: 15px;">
          ${stageBadge}
          ${actionBtn}
          ${isAdminUser() ? `
            <button class="btn btn-danger btn-small" id="btn-del-lab-${study.id}" style="background: var(--accent-danger); border: none; color: #fff; padding: 6px 10px; border-radius: var(--radius-sm); cursor: pointer; font-size: 0.8rem; line-height: 1;" title="Eliminar Orden">🗑️</button>
          ` : ''}
        </div>
      `;

      processListContainer.appendChild(card);

      if (study.stage === 'procesar') {
        card.querySelector(`#btn-proc-${study.id}`).addEventListener('click', () => {
          openResultsModal(study, patient, () => {
            renderLocalProcessList();
          });
        });
      } else if (study.stage === 'ingresar_resultados') {
        card.querySelector(`#btn-res-${study.id}`).addEventListener('click', () => {
          openResultsModal(study, patient, () => {
            renderLocalProcessList();
          });
        });
      } else if (study.stage === 'completado') {
        card.querySelector(`#btn-print-local-${study.id}`).addEventListener('click', () => {
          showLocalLabReportPrintWindow(study, patient);
        });
      }

      if (isAdminUser()) {
        const delBtn = card.querySelector(`#btn-del-lab-${study.id}`);
        if (delBtn) {
          delBtn.addEventListener('click', async () => {
            const confirmDel = confirm(`⚠️ ATENCIÓN:\n\n¿Está completamente seguro de que desea eliminar permanentemente esta orden de laboratorio (#${study.id})?\n\nEsta acción es irreversible.`);
            if (confirmDel) {
              const stateObj = getAppState();
              const pObj = stateObj.patients.find(p => p.id === patient.id);
              if (pObj) {
                pObj.localLabs = (pObj.localLabs || []).filter(item => item.id !== study.id);
                pObj.updatedAt = new Date().toISOString();
                try {
                  await savePatientToFirestore(pObj, { throwOnError: true });
                  await saveAppState(stateObj);
                  alert("🗑️ Orden de laboratorio eliminada permanentemente.");
                  patient.localLabs = pObj.localLabs;
                  renderLocalProcessList();
                } catch (err) {
                  alert(`❌ No se pudo eliminar la orden de laboratorio: ${err.message || err}`);
                }
              }
            }
          });
        }
      }
    });
  }

  // --- MODAL DE CHECKLIST ---
  const checklistModal = document.getElementById('checklist-modal');
  const checklistTitle = document.getElementById('checklist-modal-title');
  const checklistBody = document.getElementById('checklist-modal-body');
  const btnCloseChecklist = document.getElementById('btn-close-checklist');
  const btnCancelChecklist = document.getElementById('btn-cancel-checklist');
  const btnSubmitChecklist = document.getElementById('btn-submit-checklist');

  function openChecklist(type) {
    if (!checklistModal || !checklistBody) return;
    
    checklistModal.style.display = 'flex';
    
    // Categorías de Laboratorio dinámicas desde el estado configurable
    const catalog = getAppState().laboratoryTests || [];
    const categories = [...new Set(catalog.map(s => s.category))];
    
    checklistTitle.textContent = type === 'local' 
      ? "Nueva Solicitud de Laboratorio Local"
      : "Nueva Orden de Laboratorio Externo";

    // Generar checklist con estructura de tarjetas agrupadas por categoría
    let listHtml = `<div class="checklist-container">`;
    categories.forEach(cat => {
      const groupStudies = catalog.filter(s => s.category === cat);
      if (groupStudies.length === 0) return;
      
      listHtml += `
        <div class="checklist-group" data-category="${cat}">
          <div class="checklist-group-title">${cat}</div>
          <div class="checklist-grid">
            ${groupStudies.map(study => `
              <div class="checklist-item-card" data-name="${study.name}">
                <input type="checkbox" id="chk-${study.name}" value="${study.name}">
                <span class="checklist-item-label">${study.name}</span>
              </div>
            `).join('')}
          </div>
        </div>
      `;
    });
    listHtml += `</div>`;
    
    checklistBody.innerHTML = listHtml;

    // Configurar la barra de búsqueda del checklist
    const searchInput = document.getElementById('checklist-search-input');
    if (searchInput) {
      searchInput.value = '';
      searchInput.oninput = function() {
        const query = String(this.value).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
        const groups = checklistBody.querySelectorAll('.checklist-group');
        groups.forEach(group => {
          let visibleInGroup = 0;
          const cards = group.querySelectorAll('.checklist-item-card');
          cards.forEach(card => {
            const studyName = String(card.getAttribute('data-name')).toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
            if (studyName.includes(query)) {
              card.style.display = 'flex';
              visibleInGroup++;
            } else {
              card.style.display = 'none';
            }
          });
          
          if (visibleInGroup > 0) {
            group.style.display = 'block';
          } else {
            group.style.display = 'none';
          }
        });
      };
    }

    // Helper to sync selected items to the sidebar
    function updateSelectedList() {
      const selectedList = document.getElementById('checklist-selected-items-list');
      const countBadge = document.getElementById('checklist-selected-count');
      const emptyMsg = document.getElementById('checklist-empty-selected-msg');
      if (!selectedList || !countBadge) return;

      const checkedBoxes = checklistBody.querySelectorAll('input[type="checkbox"]:checked');
      countBadge.textContent = checkedBoxes.length;

      if (emptyMsg) {
        emptyMsg.style.display = checkedBoxes.length === 0 ? 'block' : 'none';
      }

      // Render items
      const itemsHtml = Array.from(checkedBoxes).map(cb => {
        const name = cb.value;
        return `
          <div class="selected-study-pill" style="
            display: flex; 
            align-items: center; 
            justify-content: space-between; 
            background: rgba(2, 132, 199, 0.08); 
            border: 1px solid var(--accent-primary); 
            border-radius: 4px; 
            padding: 6px 10px; 
            font-size: 0.85rem; 
            color: var(--text-primary);
          ">
            <span style="font-weight: 600; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; max-width: 180px;">${name}</span>
            <button type="button" class="btn-remove-selected-study" data-name="${name}" style="
              background: none; 
              border: none; 
              color: var(--accent-danger); 
              font-size: 1rem; 
              font-weight: bold; 
              cursor: pointer; 
              padding: 0 4px;
            ">&times;</button>
          </div>
        `;
      }).join('');

      const existingPills = selectedList.querySelectorAll('.selected-study-pill');
      existingPills.forEach(p => p.remove());
      selectedList.insertAdjacentHTML('beforeend', itemsHtml);

      // Bind remove button events
      selectedList.querySelectorAll('.btn-remove-selected-study').forEach(btn => {
        btn.addEventListener('click', (e) => {
          e.preventDefault();
          e.stopPropagation();
          const name = btn.getAttribute('data-name');
          const chk = checklistBody.querySelector(`input[type="checkbox"][value="${name}"]`);
          if (chk) {
            chk.checked = false;
            const card = chk.closest('.checklist-item-card') || chk.closest('label');
            if (card) card.classList.remove('selected');
          }
          updateSelectedList();
        });
      });
    }

    // Vincular clic en la tarjeta entera para seleccionar
    const cards = checklistBody.querySelectorAll('.checklist-item-card');
    cards.forEach(card => {
      card.addEventListener('click', (e) => {
        const checkbox = card.querySelector('input[type="checkbox"]');
        if (e.target !== checkbox) {
          checkbox.checked = !checkbox.checked;
        }
        if (checkbox.checked) {
          card.classList.add('selected');
        } else {
          card.classList.remove('selected');
        }
        updateSelectedList();
      });
    });

    // Handle manual checkbox changes (e.g. keyboard)
    checklistBody.querySelectorAll('input[type="checkbox"]').forEach(chk => {
      chk.addEventListener('change', () => {
        const card = chk.closest('.checklist-item-card');
        if (card) {
          if (chk.checked) card.classList.add('selected');
          else card.classList.remove('selected');
        }
        updateSelectedList();
      });
    });

    // Initial update
    updateSelectedList();

    btnSubmitChecklist.onclick = () => {
      const checkedBoxes = checklistBody.querySelectorAll('input[type="checkbox"]:checked');
      if (checkedBoxes.length === 0) {
        alert("Debe seleccionar al menos un examen.");
        return;
      }

      if (type === 'local') {
        const stateObj = getAppState();
        const pObj = stateObj.patients.find(p => p.id === patient.id);
        if (!pObj.localLabs) pObj.localLabs = [];

        const selectedStudyNames = Array.from(checkedBoxes).map(cb => cb.value);
        const combinedParameters = [];

        selectedStudyNames.forEach(studyName => {
          const normStudyName = normalizeString(studyName);
          const catalogItem = catalog.find(c => normalizeString(c.name) === normStudyName);
          if (catalogItem && catalogItem.parameters && catalogItem.parameters.length > 0) {
            catalogItem.parameters.forEach(p => {
              combinedParameters.push({
                studyName,
                name: p.name || studyName,
                unit: p.unit && p.unit !== 'N/A' ? p.unit : '',
                normal: p.normal && p.normal !== 'N/A' ? p.normal : '',
                value: ''
              });
            });
          } else {
            combinedParameters.push({
              studyName,
              name: studyName,
              unit: catalogItem && catalogItem.unit && catalogItem.unit !== 'N/A' ? catalogItem.unit : '',
              normal: catalogItem && catalogItem.reference && catalogItem.reference !== 'N/A' ? catalogItem.reference : '',
              value: ''
            });
          }
        });

        const newLocalLabOrder = {
          id: 'ORD-LAB-' + Date.now(),
          date: new Date().toISOString(),
          name: selectedStudyNames.join(' • '),
          studyNames: selectedStudyNames,
          stage: 'procesar',
          parameters: combinedParameters,
          notes: '',
          doctorName: stateObj.currentUser ? stateObj.currentUser.name : (pObj.assignedDoctorName || 'Dr. Carlos Mendoza')
        };

        pObj.localLabs.unshift(newLocalLabOrder);
        try { syncPatientBilling(pObj, stateObj); } catch(e){}
        pObj.updatedAt = new Date().toISOString();
        savePatientToFirestore(pObj).catch(err => console.warn('[Laboratorio] Error guardando orden local:', err));
        saveAppState(stateObj);
        patient.localLabs = pObj.localLabs;
        
        checklistModal.style.display = 'none';
        renderLocalProcessList();
      } else {
        checkedBoxes.forEach(cb => {
          if (!currentOrderLabs.some(l => l.name === cb.value)) {
            currentOrderLabs.push({ name: cb.value, type: 'lab', notes: '' });
          }
        });

        renderExternalStudiesTable();
        checklistModal.style.display = 'none';
      }
    };
  }

  const hideChecklist = () => { checklistModal.style.display = 'none'; };
  if (btnCloseChecklist) btnCloseChecklist.onclick = hideChecklist;
  if (btnCancelChecklist) btnCancelChecklist.onclick = hideChecklist;

  document.getElementById('btn-new-local-lab-order').addEventListener('click', () => {
    openChecklist('local');
  });

  document.getElementById('btn-new-external-lab-order').addEventListener('click', () => {
    openChecklist('externo');
  });



  // --- TABLA DE ESTUDIOS EXTERNOS ---
  const externalTableBody = document.getElementById('external-studies-table-body');
  
  function renderExternalStudiesTable() {
    if (!externalTableBody) return;
    externalTableBody.innerHTML = '';

    if (currentOrderLabs.length === 0) {
      externalTableBody.innerHTML = `
        <tr>
          <td colspan="3" style="text-align: center; color: var(--text-muted); font-size: 0.85rem; padding: 1.5rem;">
            Ningún estudio seleccionado. Presione "Seleccionar Laboratorios".
          </td>
        </tr>
      `;
      return;
    }

    currentOrderLabs.forEach((study, idx) => {
      const tr = document.createElement('tr');
      tr.innerHTML = `
        <td style="font-weight: 600; padding: 10px 8px;">${study.name}</td>
        <td style="padding: 10px 8px;">
          <input type="text" class="inline-notes-input" data-name="${study.name}" placeholder="Ej. Ayuno 12 horas, traer primera orina..." value="${study.notes || ''}" style="
            width: 100%; 
            padding: 6px 10px; 
            background: rgba(255,255,255,0.02); 
            border: 1px solid var(--border-color); 
            color: white; 
            border-radius: var(--radius-sm);
          ">
        </td>
        <td style="text-align: center; padding: 10px 8px;">
          <button class="btn-remove-study" data-name="${study.name}" style="
            background: transparent; 
            border: none; 
            color: #ff5252; 
            cursor: pointer; 
            font-size: 1.1rem;
          ">&times;</button>
        </td>
      `;

      externalTableBody.appendChild(tr);
    });

    externalTableBody.querySelectorAll('.inline-notes-input').forEach(input => {
      input.addEventListener('input', (e) => {
        const name = e.target.getAttribute('data-name');
        const item = currentOrderLabs.find(x => x.name === name);
        if (item) item.notes = e.target.value;
      });
    });

    externalTableBody.querySelectorAll('.btn-remove-study').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const name = e.target.getAttribute('data-name');
        currentOrderLabs = currentOrderLabs.filter(x => x.name !== name);
        renderExternalStudiesTable();
      });
    });
  }

  // --- ACCIONES EN ORDEN EXTERNA ---
  const docSelect = document.getElementById('o-doctor');
  const btnPreviewExternal = document.getElementById('btn-preview-external-order');
  const btnSaveExternal = document.getElementById('btn-save-external-order');

  btnPreviewExternal.addEventListener('click', () => {
    const doctorId = docSelect.value;
    if (!doctorId) {
      alert("Debe seleccionar el médico solicitante de la orden.");
      return;
    }

    if (currentOrderLabs.length === 0) {
      alert("Debe agregar al menos un examen de laboratorio.");
      return;
    }

    const stateObj = getAppState();
    const doctorObj = stateObj.users.find(u => u.id === doctorId);

    const tempOrder = {
      id: 'o-temp',
      date: new Date().toISOString(),
      doctorName: doctorObj.name,
      doctorLicense: doctorObj.license || 'N/A',
      studies: [...currentOrderLabs],
      generalNotes: document.getElementById('o-general-notes').value
    };

    showOrderPreviewModal(patient, tempOrder);
  });

  btnSaveExternal.addEventListener('click', async () => {
    const doctorId = docSelect.value;
    if (!doctorId) {
      alert("Debe seleccionar el médico solicitante.");
      return;
    }

    if (currentOrderLabs.length === 0) {
      alert("Debe agregar al menos un estudio.");
      return;
    }

    const stateObj = getAppState();
    const doctorObj = stateObj.users.find(u => u.id === doctorId);
    const generalNotes = document.getElementById('o-general-notes').value;

    const newOrder = {
      id: 'o-' + Date.now(),
      date: new Date().toISOString(),
      doctorName: doctorObj.name,
      doctorLicense: doctorObj.license || 'N/A',
      studies: [...currentOrderLabs],
      generalNotes: generalNotes
    };

    const patientObj = stateObj.patients.find(p => p.id === patient.id);
    if (!patientObj.studyOrders) patientObj.studyOrders = [];
    patientObj.studyOrders.unshift(newOrder);
    try { syncPatientBilling(patientObj, stateObj); } catch(e){}
    patientObj.updatedAt = new Date().toISOString();
    try {
      await savePatientToFirestore(patientObj, { throwOnError: true });
      await saveAppState(stateObj);
    } catch (err) {
      alert(`❌ No se pudo guardar la orden externa de laboratorio: ${err.message || err}`);
      return;
    }

    showOrderPreviewModal(patientObj, newOrder);

    currentOrderLabs = [];
    docSelect.value = '';
    document.getElementById('o-general-notes').value = '';
    renderExternalStudiesTable();
    renderOrderHistory(patientObj);
  });

  renderLocalProcessList();
  renderExternalStudiesTable();
}

function showOrderPreviewModal(patient, order) {
  const modal = document.getElementById('prescription-print-modal');
  const previewContainer = document.getElementById('prescription-preview-content');
  const printActionBtn = document.getElementById('btn-print-action');
  
  if (!modal || !previewContainer || !printActionBtn) return;

  const db = getAppState();
  const clinicInfo = db.clinicInfo || {};
  let logoImgHtml = '🏥';
  if (clinicInfo.logoData) {
    logoImgHtml = `<img src="${clinicInfo.logoData}" class="prescription-preview-logo-img" style="max-height: 50px; object-fit: contain;">`;
  }

  const dob = new Date(patient.birthdate);
  const diffMs = Date.now() - dob.getTime();
  const ageDt = new Date(diffMs);
  const age = Math.abs(ageDt.getUTCFullYear() - 1970);

  previewContainer.innerHTML = `
    <div class="prescription-preview-box" style="background: white; color: black; padding: 2rem; border-radius: 6px; box-shadow: 0 4px 15px rgba(0,0,0,0.1); font-family: sans-serif;">
      <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #111; padding-bottom: 12px; margin-bottom: 1.5rem;">
        <div>
          ${logoImgHtml}
        </div>
        <div class="prescription-preview-clinic-details" style="text-align: right; font-size: 0.8rem; color: #555;">
          <h3 style="margin: 0; color: #111; font-size: 1.15rem; font-weight: bold;">${clinicInfo.name || 'Centro Médico Altamira'}</h3>
          <p style="margin: 2px 0 0 0;">${clinicInfo.address || ''}</p>
          <p style="margin: 2px 0 0 0;">Tel: ${clinicInfo.phone || ''}</p>
        </div>
      </div>

      <div style="text-align: center; margin-bottom: 1.5rem;">
        <h2 style="margin: 0; font-size: 1.3rem; letter-spacing: 0.5px; font-weight: bold; text-transform: uppercase;">Orden de Exámenes de Laboratorio Clínico</h2>
        <span style="font-size: 0.8rem; color: #666;">Fecha Solicitud: ${new Date(order.date).toLocaleString()}</span>
      </div>

      <div class="prescription-preview-patient-info" style="background: #f4f6f8; padding: 12px; border-radius: 6px; margin-bottom: 1.5rem; display: grid; grid-template-columns: 2fr 1fr; gap: 10px; font-size: 0.85rem; text-align: left;">
        <div>
          <p style="margin: 2px 0;"><strong>Paciente:</strong> ${patient.name}</p>
          <p style="margin: 2px 0;"><strong>Género:</strong> ${patient.gender} | <strong>Edad:</strong> ${age} años</p>
        </div>
        <div style="text-align: right;">
          <p style="margin: 2px 0;"><strong>ID Orden:</strong> ${order.id}</p>
          <p style="margin: 2px 0;"><strong>Teléfono:</strong> ${patient.telephone}</p>
        </div>
      </div>

      <table class="prescription-preview-table" style="width: 100%; border-collapse: collapse; margin-bottom: 1.5rem;">
        <thead>
          <tr style="border-bottom: 2px solid #333;">
            <th style="text-align: left; padding: 8px 12px; font-size: 0.85rem; font-weight: 700; color: #111;">Examen de Laboratorio</th>
            <th style="text-align: left; padding: 8px 12px; font-size: 0.85rem; font-weight: 700; color: #111;">Indicación / Preparación Especial</th>
          </tr>
        </thead>
        <tbody>
          ${order.studies.map(s => `
            <tr style="border-bottom: 1px solid #eee;">
              <td style="padding: 10px 12px; font-size: 0.85rem; color: #111; text-align: left; font-weight: 600;">${s.name}</td>
              <td style="padding: 10px 12px; font-size: 0.85rem; color: #555; text-align: left; font-style: italic;">${s.notes || 'Ninguna'}</td>
            </tr>
          `).join('')}
        </tbody>
      </table>

      ${order.generalNotes ? `
        <div style="margin-top: 1.5rem; border-top: 1px dashed #ccc; padding-top: 10px; text-align: left;">
          <strong style="color: #000; font-size: 0.9rem;">Observaciones Médicas Generales:</strong>
          <p style="margin: 5px 0 0 0; font-size: 0.85rem; color: #333; white-space: pre-wrap; line-height: 1.4;">${order.generalNotes}</p>
        </div>
      ` : ''}

      <div class="prescription-preview-footer" style="margin-top: 3.5rem;">
        <div class="prescription-preview-signature-line"></div>
        <div class="prescription-preview-doctor-sign">${order.doctorName}</div>
        <div class="prescription-preview-license">Colegiado Activo No. ${order.doctorLicense}</div>
      </div>
    </div>
  `;

  printActionBtn.onclick = () => {
    window.print();
  };

  modal.style.display = 'flex';
}

/**
 * Modal Visor Universal de Documentos Escaneados (PDF o Imagen).
 * Permite previsualizar, descargar, imprimir y reenviar por WhatsApp el documento oficial.
 */
export function openDocumentViewerModal(title, documentUrl, fileName, options = {}) {
  let modal = document.getElementById('global-document-viewer-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'global-document-viewer-modal';
    modal.className = 'modal-overlay';
    modal.style.zIndex = '999999';
    document.body.appendChild(modal);
  }

  const isPdf = String(documentUrl).includes('application/pdf') || String(fileName || '').toLowerCase().endsWith('.pdf');
  const safeTitle = title || 'Documento Escaneado de Laboratorio';
  const safeFileName = fileName || (isPdf ? 'Resultados_Laboratorio.pdf' : 'Resultados_Laboratorio.jpg');

  modal.style.display = 'flex';
  modal.innerHTML = `
    <div class="modal-content" style="max-width: 95%; width: 1100px; max-height: 94vh; display: flex; flex-direction: column; background: var(--bg-card, #121222); border-radius: var(--radius-sm, 8px); box-shadow: 0 10px 40px rgba(0,0,0,0.8); border: 1px solid var(--border-color);">
      <div class="modal-header" style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px solid var(--border-color); padding: 12px 20px;">
        <div style="display: flex; align-items: center; gap: 10px;">
          <span style="font-size: 1.4rem;">${isPdf ? '📄' : '🖼️'}</span>
          <div>
            <h2 style="margin: 0; font-size: 1.15rem; color: var(--text-primary); font-family: var(--font-heading);">${safeTitle}</h2>
            <div style="font-size: 0.78rem; color: var(--text-muted); margin-top: 2px;">
              Archivo: <strong style="color: var(--accent-primary);">${safeFileName}</strong>
            </div>
          </div>
        </div>
        <button class="modal-close" id="btn-close-viewer-modal" style="font-size: 1.5rem; background: none; border: none; color: var(--text-muted); cursor: pointer;">&times;</button>
      </div>

      <div class="modal-body" style="flex: 1; overflow: auto; padding: 15px; display: flex; justify-content: center; align-items: center; min-height: 450px; background: rgba(0,0,0,0.3);">
        ${isPdf ? `
          <iframe src="${documentUrl}#toolbar=1" style="width: 100%; height: 72vh; border: none; border-radius: 4px; background: white;" title="${safeTitle}"></iframe>
        ` : `
          <img src="${documentUrl}" alt="${safeTitle}" style="max-width: 100%; max-height: 72vh; object-fit: contain; border-radius: 4px; box-shadow: 0 4px 20px rgba(0,0,0,0.4);">
        `}
      </div>

      <div class="modal-footer" style="display: flex; justify-content: space-between; align-items: center; border-top: 1px solid var(--border-color); padding: 12px 20px; flex-wrap: wrap; gap: 10px;">
        <div style="display: flex; gap: 8px; align-items: center;">
          <span style="font-size: 0.8rem; color: #10b981; font-weight: 600; display: inline-flex; align-items: center; gap: 5px;">
            ✅ Envío automático al médico por WhatsApp activo
          </span>
        </div>
        <div style="display: flex; gap: 10px;">
          <a href="${documentUrl}" download="${safeFileName}" class="btn btn-secondary" style="font-size: 0.85rem; padding: 6px 14px; text-decoration: none; display: inline-flex; align-items: center; gap: 5px;">
            📥 Descargar
          </a>
          <button class="btn btn-secondary" id="btn-open-tab-lab" style="font-size: 0.85rem; padding: 6px 14px;">
            🔗 Abrir en Pestaña Nueva
          </button>
          <button class="btn btn-primary" id="btn-done-viewer-modal" style="font-size: 0.85rem; padding: 6px 16px;">
            Cerrar
          </button>
        </div>
      </div>
    </div>
  `;

  const closeViewer = () => { modal.style.display = 'none'; };
  modal.querySelector('#btn-close-viewer-modal').onclick = closeViewer;
  modal.querySelector('#btn-done-viewer-modal').onclick = closeViewer;
  modal.querySelector('#btn-open-tab-lab').onclick = () => {
    const win = window.open();
    if (win) {
      if (isPdf) {
        win.document.write(`<iframe src="${documentUrl}" frameborder="0" style="border:0; top:0px; left:0px; bottom:0px; right:0px; width:100%; height:100%;" allowfullscreen></iframe>`);
      } else {
        win.document.write(`<body style="margin:0; background:#0e0e1a; display:flex; align-items:center; justify-content:center; height:100vh;"><img src="${documentUrl}" style="max-width:100%; max-height:100vh;"></body>`);
      }
    } else {
      alert("Por favor habilita las ventanas emergentes (popups) para abrir en una pestaña nueva.");
    }
  };
}

export function showLocalLabReportPrintWindow(study, patient) {
  if (study && study.documentUrl) {
    openDocumentViewerModal(`Resultados de Laboratorio: ${patient ? patient.name : 'Paciente'} - ${study.name}`, study.documentUrl, study.fileName, { order: study, patient });
    return;
  }

  const printWindow = window.open('', '_blank');
  if (!printWindow) {
    alert("Por favor, permite las ventanas emergentes (popups) para poder imprimir los resultados.");
    return;
  }

  const db = getAppState();
  const clinicInfo = db.clinicInfo || {};
  let logoImgHtml = '🏥';
  if (clinicInfo.logoData) {
    logoImgHtml = `<img src="${clinicInfo.logoData}" style="max-height: 60px; object-fit: contain;">`;
  } else {
    logoImgHtml = `<span style="font-size: 2.5rem;">🏥</span>`;
  }

  const dob = new Date(patient.birthdate);
  const diffMs = Date.now() - dob.getTime();
  const ageDt = new Date(diffMs);
  const age = Math.abs(ageDt.getUTCFullYear() - 1970);

  const parametersRows = study.parameters.map(p => {
    const classification = classifyLabResult(p.value, p.normal);
    let badgeHtml = '';
    if (p.value) {
      badgeHtml = `
        <span style="
          display: inline-block;
          padding: 2px 6px;
          font-size: 0.72rem;
          font-weight: bold;
          color: #ffffff;
          background-color: ${classification.color};
          border-radius: 4px;
          margin-left: 8px;
          vertical-align: middle;
          text-transform: uppercase;
          font-family: sans-serif;
        ">${classification.label}</span>
      `;
    }

    return `
      <tr style="border-bottom: 1px solid #ddd;">
        <td style="padding: 10px; font-weight: 600; text-align: left; font-size: 0.9rem; font-family: sans-serif;">${p.name}</td>
        <td style="padding: 10px; text-align: center; font-weight: bold; color: ${classification.color}; font-size: 0.95rem; font-family: sans-serif; white-space: nowrap;">
          ${p.value || 'N/A'} ${badgeHtml}
        </td>
        <td style="padding: 10px; text-align: center; color: #555; font-size: 0.9rem; font-family: sans-serif;">${p.unit || '-'}</td>
        <td style="padding: 10px; text-align: center; color: #555; font-size: 0.9rem; font-style: italic; font-family: sans-serif;">${p.normal || '-'}</td>
      </tr>
    `;
  }).join('');

  printWindow.document.write(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8">
      <title>Reporte de Resultados - ${study.name}</title>
      <style>
        ${WATERMARK_PRINT_STYLE}
        body {
          font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif;
          color: #333;
          margin: 0;
          padding: 30px;
          line-height: 1.5;
        }
        .header-container {
          display: flex;
          justify-content: space-between;
          align-items: center;
          border-bottom: 2px solid #1e3a8a;
          padding-bottom: 15px;
          margin-bottom: 20px;
        }
        .logo-box {
          flex: 0 0 80px;
          text-align: left;
        }
        .clinic-details {
          text-align: right;
        }
        .clinic-name {
          font-size: 1.5rem;
          font-weight: bold;
          color: #1e3a8a;
          margin: 0;
        }
        .clinic-sub {
          font-size: 0.85rem;
          color: #555;
          margin: 3px 0 0 0;
        }
        .title-box {
          text-align: center;
          margin-bottom: 25px;
        }
        .title {
          font-size: 1.4rem;
          font-weight: bold;
          text-transform: uppercase;
          color: #1e3a8a;
          letter-spacing: 1px;
          margin: 0;
        }
        .patient-card {
          background-color: #f3f4f6;
          border: 1px solid #e5e7eb;
          border-radius: 6px;
          padding: 15px;
          margin-bottom: 25px;
          display: grid;
          grid-template-columns: 2fr 1fr;
          gap: 15px;
          font-size: 0.9rem;
        }
        .patient-col p {
          margin: 4px 0;
        }
        .patient-col strong {
          color: #111;
        }
        .results-table {
          width: 100%;
          border-collapse: collapse;
          margin-top: 15px;
          margin-bottom: 40px;
        }
        .results-table th {
          background-color: #1e3a8a;
          color: white;
          padding: 10px;
          font-size: 0.85rem;
          font-weight: bold;
          text-transform: uppercase;
        }
        .results-table td {
          border-bottom: 1px solid #ddd;
        }
        .footer-sig {
          margin-top: 70px;
          display: flex;
          flex-direction: column;
          align-items: center;
          text-align: center;
        }
        .line {
          width: 250px;
          border-top: 1px solid #666;
          margin-bottom: 6px;
        }
        @media print {
          body { padding: 0; }
          .no-print { display: none; }
        }
      </style>
    </head>
    <body>
      <div class="no-print" style="margin-bottom: 20px; text-align: right;">
        <button onclick="window.print();" style="padding: 10px 20px; background-color: #1e3a8a; color: white; border: none; border-radius: 4px; cursor: pointer; font-weight: bold;">
          🖨️ Imprimir Reporte
        </button>
      </div>

      <!-- Encabezado Oficial Institucional (LUGAMED 2.0) -->
      <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #2563eb; padding-bottom: 12px; margin-bottom: 16px; font-family: Arial, Helvetica, sans-serif;">
        <div style="display: flex; align-items: center; gap: 14px;">
          ${logoImgHtml}
          <div>
            <h2 style="margin: 0; font-size: 1.35rem; font-weight: 800; color: #1e3a8a; font-family: Arial, sans-serif;">${clinicInfo.name || 'Centro Médico Altamira'}</h2>
            <div style="font-size: 0.85rem; font-weight: 700; color: #0284c7; margin-top: 3px;">Atención Médica Profesional — LUGAMED 2.0</div>
          </div>
        </div>
        <div style="text-align: right; font-size: 0.82rem; color: #475569; line-height: 1.4; font-family: Arial, sans-serif;">
          📍 ${clinicInfo.address || 'Guatemala'}<br>
          📞 Teléfono: ${clinicInfo.phone || 'N/A'}<br>
          ✉️ Email: ${clinicInfo.email || 'N/A'}
        </div>
      </div>

      <div class="title-box">
        <h2 class="title" style="color: #1e3a8a; font-size: 1.25rem; font-weight: 800;">Informe de Resultados de Laboratorio Clínico</h2>
        <p style="font-size: 0.85rem; color: #0284c7; margin: 4px 0 0 0; font-weight: 600;">LUGAMED 2.0 Lab Diagnostics</p>
      </div>

      <div class="patient-card">
        <div class="patient-col">
          <p><strong>Paciente:</strong> ${patient.name}</p>
          <p><strong>Género:</strong> ${patient.gender} | <strong>Edad:</strong> ${age} años</p>
          <p><strong>Dirección:</strong> ${patient.address || 'Guatemala'}</p>
        </div>
        <div class="patient-col" style="text-align: right;">
          <p><strong>ID Estudio:</strong> ${study.id}</p>
          <p><strong>Fecha Procesado:</strong> ${new Date(study.date).toLocaleString()}</p>
          <p><strong>Estudio:</strong> ${study.name}</p>
        </div>
      </div>

      <table class="results-table">
        <thead>
          <tr>
            <th style="text-align: left; padding-left: 10px;">Análisis / Parámetro</th>
            <th>Resultado Obtenido</th>
            <th>Unidades</th>
            <th>Valores de Referencia</th>
          </tr>
        </thead>
        <tbody>
          ${parametersRows}
        </tbody>
      </table>

      <div class="footer-sig">
        <div class="line"></div>
        <p style="margin: 0; font-size: 0.95rem; font-weight: bold; color: #111;">Licda. Elena Gómez</p>
        <p style="margin: 2px 0 0 0; font-size: 0.85rem; color: #333; font-weight: 600;">Regente de Laboratorio (Col. L-4412)</p>
        <p style="margin: 2px 0 0 0; font-size: 0.8rem; color: #555;">Laboratorio Clínico LUGAMED 2.0</p>
      </div>

      <script>
        window.onload = function() {
          setTimeout(function() {
            window.print();
          }, 300);
        };
      </script>
    </body>
    </html>
  `);
  printWindow.document.close();
}

function renderLaboratoristaDashboard(container) {
  const stateObj = getAppState();
  
  // Agrupar todas las órdenes de todos los pacientes
  const allOrders = [];
  let pendingCount = 0;
  let processingCount = 0;
  let completedCount = 0;

  stateObj.patients.forEach(p => {
    if (p.localLabs && Array.isArray(p.localLabs)) {
      p.localLabs.forEach(lab => {
        let age = 'N/A';
        if (p.birthdate) {
          const dob = new Date(p.birthdate);
          if (!isNaN(dob.getTime())) {
            const diffMs = Date.now() - dob.getTime();
            const ageDt = new Date(diffMs);
            age = Math.abs(ageDt.getUTCFullYear() - 1970);
          }
        } else if (p.age) {
          age = p.age;
        }

        const orderObj = {
          ...lab,
          patientId: p.id,
          patientName: p.name,
          patientAge: age,
          patientGender: p.gender || 'N/A',
          patientObj: p
        };

        allOrders.push(orderObj);

        if (lab.stage === 'procesar') pendingCount++;
        else if (lab.stage === 'ingresar_resultados') processingCount++;
        else if (lab.stage === 'completado') completedCount++;
      });
    }
  });

  // Ordenar órdenes por fecha descendente
  allOrders.sort((a, b) => new Date(b.date) - new Date(a.date));

  container.innerHTML = `
    <div style="padding: 1.5rem; max-width: 1200px; margin: 0 auto;">
      <!-- Encabezado -->
      <div style="margin-bottom: 2rem; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 15px;">
        <div>
          <h1 style="color: var(--accent-primary); font-family: var(--font-heading); margin: 0 0 5px 0; font-size: 1.75rem;">🔬 Dashboard del Laboratorista</h1>
          <p style="color: var(--text-muted); font-size: 0.9rem; margin: 0;">Gestión centralizada de análisis clínicos y resultados de laboratorio.</p>
        </div>
        <div style="display: flex; gap: 10px; align-items: center;">
          <span style="font-size: 0.85rem; color: var(--text-muted);">Sesión activa: <strong>${stateObj.currentUser.name}</strong></span>
          <button id="btn-lab-refresh" class="btn btn-secondary btn-small" style="padding: 8px 12px;">🔄 Actualizar</button>
        </div>
      </div>

      <!-- Resumen de Contadores -->
      <div class="grid-3" style="display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 1.5rem; margin-bottom: 2rem;">
        <div class="glass-card" style="padding: 1.25rem; border-left: 4px solid #ff9800; display: flex; align-items: center; justify-content: space-between;">
          <div>
            <span style="font-size: 0.8rem; color: var(--text-muted); text-transform: uppercase; font-weight: bold;">Pendientes de Procesar</span>
            <h2 style="margin: 5px 0 0 0; color: var(--text-primary); font-size: 2rem;">${pendingCount}</h2>
          </div>
          <span style="font-size: 2.25rem; filter: drop-shadow(0 2px 8px rgba(255,152,0,0.3));">🔔</span>
        </div>
        
        <div class="glass-card" style="padding: 1.25rem; border-left: 4px solid var(--accent-primary); display: flex; align-items: center; justify-content: space-between;">
          <div>
            <span style="font-size: 0.8rem; color: var(--text-muted); text-transform: uppercase; font-weight: bold;">Ingreso de Resultados</span>
            <h2 style="margin: 5px 0 0 0; color: var(--text-primary); font-size: 2rem;">${processingCount}</h2>
          </div>
          <span style="font-size: 2.25rem; filter: drop-shadow(0 2px 8px rgba(0,242,254,0.3));">✏️</span>
        </div>

        <div class="glass-card" style="padding: 1.25rem; border-left: 4px solid var(--accent-success); display: flex; align-items: center; justify-content: space-between;">
          <div>
            <span style="font-size: 0.8rem; color: var(--text-muted); text-transform: uppercase; font-weight: bold;">Completados</span>
            <h2 style="margin: 5px 0 0 0; color: var(--text-primary); font-size: 2rem;">${completedCount}</h2>
          </div>
          <span style="font-size: 2.25rem; filter: drop-shadow(0 2px 8px rgba(0,230,118,0.3));">✅</span>
        </div>
      </div>

      <!-- Alerta de Notificación de Nuevas Órdenes -->
      ${pendingCount > 0 ? `
        <div class="glass-card" style="background: rgba(255, 152, 0, 0.08); border: 1px solid rgba(255, 152, 0, 0.25); padding: 12px 20px; border-radius: var(--radius-sm); margin-bottom: 1.5rem; display: flex; align-items: center; gap: 10px;">
          <span style="font-size: 1.2rem;">⚠️</span>
          <span style="font-size: 0.9rem; color: var(--text-primary); font-weight: 500;">
            Atención: Hay <strong>${pendingCount}</strong> órdenes nuevas de laboratorio pendientes de procesar.
          </span>
        </div>
      ` : ''}

      <!-- Listado Principal de Órdenes -->
      <div class="glass-card" style="padding: 1.5rem;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1.25rem; flex-wrap: wrap; gap: 10px;">
          <h3 style="color: var(--text-primary); font-family: var(--font-heading); margin: 0; font-size: 1.2rem;">📋 Solicitudes y Órdenes Clínicas</h3>
          <div style="display: flex; gap: 10px; align-items: center; flex-wrap: wrap;">
            <div style="position: relative; display: flex; align-items: center;">
              <input type="text" id="laboratorista-search-patient" placeholder="Buscar por paciente..." style="padding: 8px 12px 8px 32px; border: 1px solid var(--border-color); border-radius: var(--radius-sm); background: var(--bg-card); color: var(--text-primary); outline: none; width: 220px; font-size: 0.85rem;">
              <span style="position: absolute; left: 10px; color: var(--text-muted); pointer-events: none; font-size: 0.85rem;">🔍</span>
            </div>
            <select id="laboratorista-filter-stage" style="padding: 8px 12px; border: 1px solid var(--border-color); border-radius: var(--radius-sm); background: var(--bg-card); color: var(--text-primary); outline: none; font-size: 0.85rem;">
              <option value="todos">Todos los Estados</option>
              <option value="procesar">Pendientes de Procesar</option>
              <option value="ingresar_resultados">Ingresar Resultados</option>
              <option value="completado">Completados</option>
            </select>
          </div>
        </div>

        <div style="overflow-x: auto;">
          <table class="studies-table" style="width: 100%; border-collapse: collapse; text-align: left;">
            <thead>
              <tr style="border-bottom: 2px solid var(--border-color); color: var(--text-muted); font-size: 0.85rem; font-weight: 700;">
                <th style="padding: 12px 10px;">Paciente</th>
                <th style="padding: 12px 10px;">Código de Orden</th>
                <th style="padding: 12px 10px;">Fecha Solicitada</th>
                <th style="padding: 12px 10px;">Estudios Solicitados</th>
                <th style="padding: 12px 10px; text-align: center;">Estado</th>
                <th style="padding: 12px 10px; text-align: center;">Acción</th>
              </tr>
            </thead>
            <tbody id="laboratorista-orders-table-body">
              <!-- Cargado dinámicamente -->
            </tbody>
          </table>
        </div>
      </div>
    </div>
  `;

  // Bind botón de actualizar
  document.getElementById('btn-lab-refresh').onclick = () => {
    renderLaboratoristaDashboard(container);
  };

  const tableBody = document.getElementById('laboratorista-orders-table-body');
  const filterSelect = document.getElementById('laboratorista-filter-stage');
  const searchInput = document.getElementById('laboratorista-search-patient');

  function populateTable() {
    if (!tableBody) return;
    tableBody.innerHTML = '';

    const filterVal = filterSelect ? filterSelect.value : 'todos';
    const query = searchInput ? normalizeString(searchInput.value) : '';

    const filteredOrders = allOrders.filter(o => {
      // Filtrar por estado
      if (filterVal !== 'todos' && o.stage !== filterVal) return false;
      // Filtrar por nombre de paciente o médico
      if (query) {
        const normPatientName = normalizeString(o.patientName);
        const normDoctorName = normalizeString(o.doctorName || (o.patientObj && o.patientObj.assignedDoctorName) || 'Dr. Carlos Mendoza');
        if (!normPatientName.includes(query) && !normDoctorName.includes(query)) return false;
      }
      return true;
    });

    if (filteredOrders.length === 0) {
      tableBody.innerHTML = `
        <tr>
          <td colspan="6" style="text-align: center; padding: 30px; color: var(--text-muted); font-size: 0.9rem;">
            No se encontraron órdenes de laboratorio en este estado.
          </td>
        </tr>
      `;
      return;
    }

    filteredOrders.forEach(order => {
      const row = document.createElement('tr');
      row.style.borderBottom = '1px solid var(--border-color)';
      row.style.cursor = 'pointer';
      row.style.transition = 'background 0.2s';
      row.addEventListener('mouseover', () => { row.style.background = 'rgba(255,255,255,0.02)'; });
      row.addEventListener('mouseout', () => { row.style.background = 'transparent'; });

      let stageBadge = '';
      let actionBtn = '';
      if (order.stage === 'procesar') {
        stageBadge = '<span class="status-badge status-pending" style="background: rgba(255,160,0,0.15); color: #ff9800; border: 1px solid #ff9800; padding: 4px 10px; border-radius: 4px; font-size: 0.75rem; font-weight: 600;">Pendiente de Procesar</span>';
        actionBtn = `<button class="btn btn-primary btn-small btn-act-order" style="font-size: 0.78rem; padding: 4px 8px;">⚙️ Procesar</button>`;
      } else if (order.stage === 'ingresar_resultados') {
        stageBadge = '<span class="status-badge status-progress" style="background: rgba(0,242,254,0.15); color: var(--accent-primary); border: 1px solid var(--accent-primary); padding: 4px 10px; border-radius: 4px; font-size: 0.75rem; font-weight: 600;">Ingresar Resultados</span>';
        actionBtn = `<button class="btn btn-secondary btn-small btn-act-order" style="font-size: 0.78rem; padding: 4px 8px;">✏️ Resultados</button>`;
      } else if (order.stage === 'completado') {
        stageBadge = '<span class="status-badge status-completed" style="background: rgba(0,230,118,0.15); color: var(--accent-success); border: 1px solid var(--accent-success); padding: 4px 10px; border-radius: 4px; font-size: 0.75rem; font-weight: 600;">Completado</span>';
        actionBtn = `<button class="btn btn-success btn-small btn-act-order" style="font-size: 0.78rem; padding: 4px 8px; background: #10b981; border: none; color: white;">${order.documentUrl ? '📄 Ver PDF' : '🖨️ Reporte'}</button>`;
      }

      const studiesBadges = (order.studyNames && order.studyNames.length > 0)
        ? order.studyNames.map(s => `<span style="background: rgba(37, 99, 235, 0.08); color: var(--accent-primary); border: 1px solid rgba(37, 99, 235, 0.25); padding: 2px 6px; border-radius: 12px; font-size: 0.72rem; margin-right: 4px; display: inline-block;">🧪 ${s}</span>`).join('')
        : `<span style="font-size: 0.85rem; color: var(--text-muted);">${order.name}</span>`;

      row.innerHTML = `
        <td style="padding: 12px 10px; font-weight: 600; color: var(--text-primary);">${order.patientName}</td>
        <td style="padding: 12px 10px; font-family: monospace; font-size: 0.82rem; color: var(--text-muted);">${order.id}</td>
        <td style="padding: 12px 10px; font-size: 0.8rem; color: var(--text-muted);">${new Date(order.date).toLocaleString('es-GT', { dateStyle: 'short', timeStyle: 'short' })}</td>
        <td style="padding: 12px 10px;">${studiesBadges}</td>
        <td style="padding: 12px 10px; text-align: center;">${stageBadge}</td>
        <td style="padding: 12px 10px; text-align: center; white-space: nowrap;">
          ${actionBtn}
          ${isAdminUser() ? `
            <button class="btn-delete-order" style="background: none; border: none; color: #ef4444; cursor: pointer; padding: 4px 6px; font-size: 0.95rem; line-height: 1; vertical-align: middle;" title="Eliminar Orden">🗑️</button>
          ` : ''}
        </td>
      `;

      // Al hacer clic en la fila se abre el modal de detalles
      row.addEventListener('click', (e) => {
        if (e.target.closest('.btn-act-order') || e.target.closest('.btn-delete-order')) return;
        openOrderDetailsModal(order, order.patientObj);
      });

      // Al hacer clic en el botón de acción
      row.querySelector('.btn-act-order').onclick = (e) => {
        e.stopPropagation();
        openOrderDetailsModal(order, order.patientObj);
      };

      if (isAdminUser()) {
        const delBtn = row.querySelector('.btn-delete-order');
        if (delBtn) {
          delBtn.onclick = (e) => {
            e.stopPropagation();
            const confirmDel = confirm(`⚠️ ATENCIÓN:\n\n¿Está completamente seguro de que desea eliminar permanentemente esta orden de laboratorio (#${order.id}) del paciente "${order.patientName}"?\n\nEsta acción es irreversible.`);
            if (confirmDel) {
              const stateObj = getAppState();
              const pObj = stateObj.patients.find(p => p.id === order.patientObj.id);
              if (pObj) {
                pObj.localLabs = (pObj.localLabs || []).filter(item => item.id !== order.id);
                saveAppState(stateObj).then(() => {
                  alert("🗑️ Orden de laboratorio eliminada correctamente.");
                  renderLaboratoristaDashboard(container);
                });
              }
            }
          };
        }
      }

      tableBody.appendChild(row);
    });
  }

  // Filtrado de estados y búsqueda
  if (filterSelect) {
    filterSelect.onchange = () => {
      populateTable();
    };
  }

  if (searchInput) {
    searchInput.oninput = () => {
      populateTable();
    };
  }

  populateTable();
}

function openOrderDetailsModal(order, patientObj) {
  let modal = document.getElementById('laboratorista-order-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'laboratorista-order-modal';
    modal.className = 'modal-overlay';
    document.body.appendChild(modal);
  }
  
  modal.style.display = 'flex';
  
  let actionButtonHtml = '';
  if (order.stage === 'procesar') {
    actionButtonHtml = `<button class="btn btn-primary" id="btn-modal-action" style="padding: 10px 20px; font-weight: bold;">⚙️ PROCESAR</button>`;
  } else if (order.stage === 'ingresar_resultados') {
    actionButtonHtml = `<button class="btn btn-secondary" id="btn-modal-action" style="padding: 10px 20px; font-weight: bold;">✏️ INGRESAR RESULTADOS</button>`;
  } else if (order.stage === 'completado') {
    actionButtonHtml = `<button class="btn btn-success" id="btn-modal-action" style="padding: 10px 20px; font-weight: bold; background: #10b981; border: none; color: white;">${order.documentUrl ? '📄 VER RESULTADOS (PDF)' : '🖨️ IMPRIMIR REPORTE'}</button>`;
  }

  let statusText = '';
  let statusBadgeStyle = '';
  if (order.stage === 'procesar') {
    statusText = 'Pendiente de Procesar';
    statusBadgeStyle = 'background: rgba(255, 152, 0, 0.15); color: #ff9800; border: 1px solid #ff9800;';
  } else if (order.stage === 'ingresar_resultados') {
    statusText = 'En Proceso (Ingresar Resultados)';
    statusBadgeStyle = 'background: rgba(0, 242, 254, 0.15); color: var(--accent-primary); border: 1px solid var(--accent-primary);';
  } else {
    statusText = 'Completado';
    statusBadgeStyle = 'background: rgba(76, 175, 80, 0.15); color: var(--accent-success); border: 1px solid var(--accent-success);';
  }

  modal.innerHTML = `
    <div class="modal-content" style="max-width: 550px; width: 90%; border-radius: var(--radius-sm); box-shadow: 0 8px 32px rgba(0,0,0,0.4);">
      <div class="modal-header" style="border-bottom: 1px solid var(--border-color); padding-bottom: 15px;">
        <h2 style="color: var(--text-primary); font-family: var(--font-heading); margin: 0; font-size: 1.25rem;">🔬 Detalle de Solicitud de Laboratorio</h2>
        <button class="modal-close" id="btn-close-order-modal">&times;</button>
      </div>
      <div class="modal-body" style="padding: 20px 0;">
        <div style="background: rgba(255,255,255,0.02); border: 1px solid var(--border-color); padding: 15px; border-radius: var(--radius-sm); margin-bottom: 1.5rem;">
          <h4 style="margin: 0 0 10px 0; color: var(--accent-secondary); font-size: 0.95rem; text-transform: uppercase;">Información del Paciente</h4>
          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px; font-size: 0.88rem; color: var(--text-primary);">
            <div><strong>Nombre:</strong> ${patientObj.name}</div>
            <div><strong>Edad:</strong> ${order.patientAge} años</div>
            <div><strong>Género:</strong> ${order.patientGender}</div>
            <div><strong>Teléfono:</strong> ${patientObj.telephone || 'N/A'}</div>
          </div>
        </div>

        <div style="margin-bottom: 1.5rem;">
          <h4 style="margin: 0 0 8px 0; color: var(--accent-secondary); font-size: 0.95rem; text-transform: uppercase;">Estudios Solicitados</h4>
          <div style="display: flex; flex-wrap: wrap; gap: 6px;">
            ${order.studyNames ? order.studyNames.map(s => `<span style="background: rgba(37,99,235,0.1); color: var(--accent-primary); border: 1px solid rgba(37,99,235,0.3); padding: 4px 10px; border-radius: 12px; font-size: 0.8rem; font-weight: 600;">🧪 ${s}</span>`).join('') : `<span style="color: var(--text-primary);">${order.name}</span>`}
          </div>
        </div>

        <div style="margin-bottom: 1.5rem;">
          <h4 style="margin: 0 0 8px 0; color: var(--accent-secondary); font-size: 0.95rem; text-transform: uppercase;">Indicaciones Médicas</h4>
          <p style="margin: 0; padding: 10px; background: rgba(255,255,255,0.02); border: 1px solid var(--border-color); border-radius: var(--radius-sm); font-size: 0.88rem; color: var(--text-muted); min-height: 40px; white-space: pre-wrap;">${order.notes || 'Ninguna indicación adicional'}</p>
        </div>

        <div style="display: flex; align-items: center; gap: 10px; font-size: 0.9rem;">
          <strong>Estado de la Orden:</strong>
          <span style="padding: 4px 10px; border-radius: 4px; font-weight: 600; font-size: 0.8rem; ${statusBadgeStyle}">${statusText}</span>
        </div>
      </div>
      <div class="modal-footer" style="border-top: 1px solid var(--border-color); padding-top: 15px; display: flex; justify-content: flex-end; gap: 10px;">
        <button class="btn btn-secondary" id="btn-cancel-order-modal">Cerrar</button>
        ${actionButtonHtml}
      </div>
    </div>
  `;

  const closeBtn = modal.querySelector('#btn-close-order-modal');
  const cancelBtn = modal.querySelector('#btn-cancel-order-modal');
  const actionBtn = modal.querySelector('#btn-modal-action');

  const closeModal = () => { modal.style.display = 'none'; };
  if (closeBtn) closeBtn.onclick = closeModal;
  if (cancelBtn) cancelBtn.onclick = closeModal;

  if (actionBtn) {
    actionBtn.onclick = async () => {
      if (order.stage === 'procesar') {
        const stateObj = getAppState();
        const pObj = stateObj.patients.find(p => p.id === patientObj.id);
        const sObj = pObj.localLabs.find(s => s.id === order.id);
        if (sObj) {
          sObj.stage = 'ingresar_resultados';
          await saveAppState(stateObj);
          alert("¡La orden ha sido marcada como PROCESANDO!\n\nAhora puede ingresar los resultados clínicos de los estudios.");
          
          order.stage = 'ingresar_resultados';
          closeModal();
          openOrderDetailsModal(order, patientObj);
          
          renderLaboratoristaDashboard(document.getElementById('app'));
        }
      } else if (order.stage === 'ingresar_resultados') {
        closeModal();
        openResultsModal(order, patientObj);
      } else if (order.stage === 'completado') {
        closeModal();
        showLocalLabReportPrintWindow(order, patientObj);
      }
    };
  }
}

// --- MODAL DE CARGA DE RESULTADOS ESCANEADOS (DOCUMENTO PDF / IMAGEN) ---
export function openResultsModal(study, customPatient, onSaveCallback) {
  const resultsModal = document.getElementById('results-entry-modal');
  const resultsTitle = document.getElementById('results-modal-title');
  const resultsBody = document.getElementById('results-modal-body');
  const btnCloseResults = document.getElementById('btn-close-results');
  const btnCancelResults = document.getElementById('btn-cancel-results');
  const resultsForm = document.getElementById('results-entry-form');

  if (!resultsModal || !resultsBody) return;

  const stateObj = getAppState();
  const doctorName = study.doctorName || (customPatient && customPatient.assignedDoctorName) || 'Dr. Carlos Montenegro';
  let doctorUser = (stateObj.users || []).find(u => u.name && u.name.toLowerCase() === doctorName.toLowerCase());
  if (!doctorUser) doctorUser = (stateObj.users || []).find(u => u.role && u.role.toLowerCase().includes('medico'));
  const doctorPhone = (doctorUser && (doctorUser.phone || doctorUser.telephone)) || '5555-0000';

  resultsTitle.innerHTML = `📁 Carga de Resultados Escaneados: <span style="color: var(--accent-primary);">${study.name}</span>`;

  let selectedFileData = study.documentUrl || null;
  let selectedFileName = study.fileName || '';
  let selectedFileType = study.fileType || '';
  let selectedFileSize = study.fileSize || 0;

  const studiesBadges = (study.studyNames && study.studyNames.length > 0)
    ? study.studyNames.map(s => `<span style="background: rgba(37, 99, 235, 0.12); color: var(--accent-primary); border: 1px solid rgba(37, 99, 235, 0.3); padding: 4px 10px; border-radius: 12px; font-size: 0.8rem; font-weight: 600;">🧪 ${s}</span>`).join(' ')
    : `<span style="background: rgba(37, 99, 235, 0.12); color: var(--accent-primary); border: 1px solid rgba(37, 99, 235, 0.3); padding: 4px 10px; border-radius: 12px; font-size: 0.8rem; font-weight: 600;">🧪 ${study.name}</span>`;

  resultsBody.innerHTML = `
    <!-- Tarjeta Informativa del Paciente y Solicitud -->
    <div style="background: rgba(255,255,255,0.02); border: 1px solid var(--border-color); border-radius: var(--radius-sm, 6px); padding: 14px; margin-bottom: 1.25rem;">
      <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(200px, 1fr)); gap: 10px; font-size: 0.88rem;">
        <div>
          <span style="color: var(--text-muted); font-size: 0.75rem; text-transform: uppercase;">Paciente:</span>
          <div style="font-weight: 700; color: var(--text-primary); font-size: 1rem;">${customPatient ? customPatient.name : 'Paciente'}</div>
        </div>
        <div>
          <span style="color: var(--text-muted); font-size: 0.75rem; text-transform: uppercase;">No. Orden / Expediente:</span>
          <div style="font-family: monospace; color: var(--accent-primary); font-weight: 600;">#${study.id}</div>
        </div>
        <div>
          <span style="color: var(--text-muted); font-size: 0.75rem; text-transform: uppercase;">Médico Asignado:</span>
          <div style="color: var(--text-primary); font-weight: 600;">👨‍⚕️ ${doctorName} <span style="font-size: 0.78rem; color: var(--text-muted);">(${doctorPhone})</span></div>
        </div>
      </div>
      <div style="margin-top: 10px; border-top: 1px dashed var(--border-color); padding-top: 8px;">
        <span style="color: var(--text-muted); font-size: 0.75rem; text-transform: uppercase; display: block; margin-bottom: 6px;">Estudios Incluidos en esta Orden:</span>
        <div style="display: flex; flex-wrap: wrap; gap: 6px;">
          ${studiesBadges}
        </div>
      </div>
    </div>

    <!-- Instrucciones Importantes -->
    <div style="background: rgba(0, 242, 254, 0.05); border-left: 4px solid var(--accent-primary); border-radius: 4px; padding: 10px 14px; margin-bottom: 1.25rem; font-size: 0.85rem; color: var(--text-primary);">
      ℹ️ <strong>Carga de Resultados Oficiales:</strong> Suba el documento escaneado (PDF o Imagen JPG/PNG). No es necesario ingresar parámetros manuales. El documento se asociará inmediatamente al historial del paciente, facturación y se enviará por WhatsApp al médico asignado.
    </div>

    <!-- Área de Dropzone / Carga de Archivo -->
    <div id="lab-dropzone" style="border: 2px dashed var(--accent-primary); border-radius: 8px; padding: 25px 20px; text-align: center; cursor: pointer; transition: all 0.3s; background: rgba(0, 242, 254, 0.02); margin-bottom: 1.25rem;">
      <input type="file" id="lab-scan-file-input" accept="application/pdf,image/jpeg,image/png,image/webp" style="display: none;">
      <div id="dropzone-empty-view" style="${selectedFileData ? 'display: none;' : ''}">
        <span style="font-size: 2.8rem; display: block; margin-bottom: 8px;">🖨️📄</span>
        <strong style="color: var(--text-primary); font-size: 1rem; display: block; margin-bottom: 4px;">Haga clic o arrastre aquí el documento escaneado</strong>
        <span style="color: var(--text-muted); font-size: 0.82rem;">Formatos aceptados: PDF, JPG, PNG, WEBP (hasta 15 MB)</span>
      </div>

      <div id="dropzone-preview-view" style="${selectedFileData ? '' : 'display: none;'} text-align: center;">
        <div style="display: flex; align-items: center; justify-content: center; gap: 12px; margin-bottom: 10px; flex-wrap: wrap;">
          <span style="font-size: 2rem;" id="dropzone-file-icon">📄</span>
          <div style="text-align: left;">
            <strong id="dropzone-filename" style="color: var(--accent-primary); font-size: 0.95rem; display: block;">${selectedFileName || 'Documento cargado'}</strong>
            <span id="dropzone-filesize" style="font-size: 0.8rem; color: var(--text-muted);">${selectedFileSize ? (selectedFileSize / 1024).toFixed(1) + ' KB' : ''}</span>
          </div>
          <button type="button" id="btn-change-scan-file" class="btn btn-secondary btn-small" style="font-size: 0.78rem; padding: 4px 10px; margin-left: 10px;">🔄 Cambiar Archivo</button>
        </div>
        <div id="dropzone-inline-preview" style="max-height: 250px; overflow: hidden; border-radius: 6px; border: 1px solid var(--border-color); margin-top: 8px; background: rgba(0,0,0,0.2);">
          <!-- Vista previa condicional -->
        </div>
      </div>
    </div>

    <!-- Notas Adicionales -->
    <div style="margin-bottom: 1rem;">
      <label style="display: block; font-size: 0.82rem; font-weight: 600; color: var(--text-muted); text-transform: uppercase; margin-bottom: 4px;">Observaciones / Notas del Laboratorio (Opcional):</label>
      <textarea id="lab-scan-notes" rows="2" placeholder="Ej. Muestra recibida en condiciones óptimas. Análisis validado y sellado." style="width: 100%; padding: 8px 12px; background: var(--bg-card, #1f2937); border: 1px solid var(--border-color); color: var(--text-primary); border-radius: 4px; font-size: 0.85rem; resize: vertical;">${study.notes || ''}</textarea>
    </div>

    <!-- Aviso de Notificación WhatsApp -->
    <div style="background: rgba(37, 211, 102, 0.08); border: 1px solid rgba(37, 211, 102, 0.3); border-radius: 6px; padding: 10px 14px; font-size: 0.85rem; color: var(--text-primary); display: flex; align-items: center; gap: 10px;">
      <span style="font-size: 1.5rem;">📲</span>
      <div>
        <strong style="color: #25D366;">Notificación Automática por WhatsApp:</strong>
        <div style="font-size: 0.78rem; color: var(--text-muted); margin-top: 2px;">
          Al guardar, se enviará el PDF oficial de resultados a <strong>${doctorName}</strong> al número <strong>${doctorPhone}</strong>.
        </div>
      </div>
    </div>
  `;

  // Bind Dropzone y file picker
  const dropzone = resultsBody.querySelector('#lab-dropzone');
  const fileInput = resultsBody.querySelector('#lab-scan-file-input');
  const emptyView = resultsBody.querySelector('#dropzone-empty-view');
  const previewView = resultsBody.querySelector('#dropzone-preview-view');
  const fileNameEl = resultsBody.querySelector('#dropzone-filename');
  const fileSizeEl = resultsBody.querySelector('#dropzone-filesize');
  const fileIconEl = resultsBody.querySelector('#dropzone-file-icon');
  const inlinePreview = resultsBody.querySelector('#dropzone-inline-preview');
  const changeBtn = resultsBody.querySelector('#btn-change-scan-file');

  function renderInlinePreview(dataUrl, fileType, fileName) {
    if (!dataUrl) {
      inlinePreview.innerHTML = '';
      return;
    }
    const isPdf = String(fileType).includes('pdf') || String(fileName).toLowerCase().endsWith('.pdf');
    if (isPdf) {
      fileIconEl.textContent = '📄';
      inlinePreview.innerHTML = `
        <div style="padding: 15px; text-align: center; background: rgba(37, 99, 235, 0.05);">
          <span style="font-size: 2rem;">📑</span>
          <div style="font-weight: 600; color: var(--accent-primary); margin: 6px 0;">Documento PDF Listo para Procesar</div>
          <button type="button" class="btn btn-secondary btn-small" id="btn-quick-preview-pdf" style="font-size: 0.75rem;">👁️ Vista Previa del PDF</button>
        </div>
      `;
      const quickBtn = inlinePreview.querySelector('#btn-quick-preview-pdf');
      if (quickBtn) {
        quickBtn.onclick = (e) => {
          e.stopPropagation();
          openDocumentViewerModal(`Vista Previa: ${fileName}`, dataUrl, fileName);
        };
      }
    } else {
      fileIconEl.textContent = '🖼️';
      inlinePreview.innerHTML = `<img src="${dataUrl}" style="max-height: 220px; max-width: 100%; object-fit: contain; display: block; margin: 0 auto; border-radius: 4px;">`;
    }
  }

  if (selectedFileData) {
    renderInlinePreview(selectedFileData, selectedFileType, selectedFileName);
  }

  dropzone.onclick = (e) => {
    if (e.target.id === 'btn-change-scan-file' || e.target.id === 'btn-quick-preview-pdf') return;
    fileInput.click();
  };

  if (changeBtn) {
    changeBtn.onclick = (e) => {
      e.stopPropagation();
      fileInput.click();
    };
  }

  dropzone.ondragover = (e) => {
    e.preventDefault();
    dropzone.style.background = 'rgba(0, 242, 254, 0.1)';
    dropzone.style.borderColor = 'var(--accent-secondary)';
  };

  dropzone.ondragleave = (e) => {
    e.preventDefault();
    dropzone.style.background = 'rgba(0, 242, 254, 0.02)';
    dropzone.style.borderColor = 'var(--accent-primary)';
  };

  dropzone.ondrop = (e) => {
    e.preventDefault();
    dropzone.style.background = 'rgba(0, 242, 254, 0.02)';
    dropzone.style.borderColor = 'var(--accent-primary)';
    if (e.dataTransfer.files && e.dataTransfer.files.length > 0) {
      handleFileSelected(e.dataTransfer.files[0]);
    }
  };

  fileInput.onchange = () => {
    if (fileInput.files && fileInput.files.length > 0) {
      handleFileSelected(fileInput.files[0]);
    }
  };

  function handleFileSelected(file) {
    if (!file) return;
    selectedFileName = file.name;
    selectedFileType = file.type || (file.name.toLowerCase().endsWith('.pdf') ? 'application/pdf' : 'image/jpeg');
    selectedFileSize = file.size;

    const reader = new FileReader();
    reader.onload = (re) => {
      selectedFileData = re.target.result;
      emptyView.style.display = 'none';
      previewView.style.display = 'block';
      fileNameEl.textContent = file.name;
      fileSizeEl.textContent = (file.size / 1024 > 1024) 
        ? (file.size / (1024 * 1024)).toFixed(2) + ' MB' 
        : (file.size / 1024).toFixed(1) + ' KB';
      renderInlinePreview(selectedFileData, selectedFileType, selectedFileName);
    };
    reader.readAsDataURL(file);
  }

  resultsModal.style.display = 'flex';

  resultsForm.onsubmit = async (e) => {
    e.preventDefault();

    if (!selectedFileData) {
      alert("⚠️ Por favor, seleccione o arrastre el documento escaneado (PDF o imagen) con los resultados antes de continuar.");
      return;
    }

    if (!customPatient) {
      alert("Error: No se pudo identificar el paciente.");
      return;
    }

    const submitBtn = resultsForm.querySelector('button[type="submit"]');
    const originalText = submitBtn ? submitBtn.innerHTML : 'Guardar Resultados';
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.innerHTML = '⏳ Guardando y Enviando...';
    }

    try {
      const stateObj = getAppState();
      const pObj = stateObj.patients.find(p => p.id === customPatient.id);
      if (!pObj) {
        alert("Error: Paciente no encontrado.");
        if (submitBtn) { submitBtn.disabled = false; submitBtn.innerHTML = originalText; }
        return;
      }

      const sObj = (pObj.localLabs || []).find(s => s.id === study.id);
      const notesVal = resultsBody.querySelector('#lab-scan-notes') ? resultsBody.querySelector('#lab-scan-notes').value.trim() : '';

      if (sObj) {
        sObj.documentUrl = selectedFileData;
        sObj.fileName = selectedFileName;
        sObj.fileType = selectedFileType;
        sObj.fileSize = selectedFileSize;
        sObj.uploadDate = new Date().toISOString();
        sObj.completedAt = new Date().toISOString();
        sObj.stage = 'completado';
        sObj.status = 'Completado';
        sObj.notes = notesVal;

        // Limpiar parámetros para no dejar datos residuales viejos
        sObj.parameters = [];

        try { syncPatientBilling(pObj, stateObj); } catch(e){}
      }

      // Enviar resultados vía WhatsApp al médico asignado de forma única e inmediata al grabar resultados
      try {
        const sendRes = await sendLabResultsToDoctor(doctorName, doctorPhone, customPatient.name, sObj || study, {
          documentUrl: selectedFileData,
          fileName: selectedFileName,
          fileType: selectedFileType,
          notes: notesVal
        });
        if (sendRes && sendRes.success && sObj) {
          sObj.whatsappSentToDoctor = true;
          sObj.whatsappSentAt = new Date().toISOString();
        }
      } catch (waErr) {
        console.warn("Aviso al enviar WhatsApp de resultados:", waErr);
      }

      // Guardar de inmediato paciente en Firestore y sincronizar estado global
      pObj.updatedAt = new Date().toISOString();
      await savePatientToFirestore(pObj, { throwOnError: true });
      await saveAppState(stateObj);

      alert(`✅ ¡Resultados escaneados guardados exitosamente!\n\nLa orden #${study.id} se ha marcado como COMPLETADA.\nLos resultados ya están disponibles en el expediente del paciente, facturación e historial clínico, y se notificó al médico asignado (${doctorName}).`);

      resultsModal.style.display = 'none';

      if (typeof onSaveCallback === 'function') {
        onSaveCallback();
      } else {
        const roleLower = String(stateObj.currentUser && stateObj.currentUser.role || '').toLowerCase();
        if (roleLower.includes('laboratorista') || roleLower.includes('laboratorio')) {
          renderLaboratoristaDashboard(document.getElementById('app'));
        }
      }
    } catch (err) {
      console.error("Error al guardar resultados de laboratorio:", err);
      alert("Error al guardar resultados: " + err.message);
    } finally {
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.innerHTML = originalText;
      }
    }
  };

  const hideResults = () => { resultsModal.style.display = 'none'; };
  if (btnCloseResults) btnCloseResults.onclick = hideResults;
  if (btnCancelResults) btnCancelResults.onclick = hideResults;
}
