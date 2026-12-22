import { getAppState, saveAppState, saveCatalogDirectly, saveCatalogsAtomic, getActivePatientId, setActivePatientId } from '../main.js';
import { savePatientToFirestore } from '../firebase.js';
import { showAdmissionReportsModal, generateAndPrintAdmissionReports } from './admissionReports.js';

function enrichMedication(m) {
  if (!m) return null;
  const precio = parseFloat(m.price || m.precio_presentacion || 50.0);
  const presNorm = String(m.presentation || '').toLowerCase();
  const nameNorm = String(m.name || '').toLowerCase();
  
  const unidades = m.unidades_por_presentacion !== undefined 
    ? parseInt(m.unidades_por_presentacion) 
    : (presNorm.includes('jarabe') || presNorm.includes('solucion') || presNorm.includes('suspension') || presNorm.includes('frasco') || presNorm.includes('gotero') || nameNorm.includes('jarabe')
        ? 100 
        : (presNorm.includes('ampolla') || presNorm.includes('inyeccion') || nameNorm.includes('ampolla') ? 1 : 30));
        
  const unidadDispensable = m.unidad_dispensable || 
    (presNorm.includes('jarabe') || presNorm.includes('solucion') || presNorm.includes('suspension') || presNorm.includes('frasco') || presNorm.includes('gotero') || nameNorm.includes('jarabe')
      ? 'ml' 
      : (presNorm.includes('ampolla') || presNorm.includes('inyeccion') || nameNorm.includes('ampolla') ? 'Ampolla' : 'Tableta'));

  const esFrac = m.es_fraccionable !== undefined 
    ? !!m.es_fraccionable 
    : (m.permite_dosis !== undefined 
        ? !!m.permite_dosis 
        : (presNorm.includes('jarabe') || presNorm.includes('gotas') || presNorm.includes('ampolla') || presNorm.includes('solucion') || presNorm.includes('suspension') || presNorm.includes('crema') || presNorm.includes('frasco') || presNorm.includes('gotero') ||
           nameNorm.includes('jarabe') || nameNorm.includes('gotas') || nameNorm.includes('ampolla') || nameNorm.includes('solucion') || nameNorm.includes('suspension') || nameNorm.includes('crema')));
           
  const unidadMedida = m.unidad_medida_dosis || (presNorm.includes('jarabe') || presNorm.includes('solucion') || presNorm.includes('suspension') || presNorm.includes('frasco') || presNorm.includes('gotero') ? 'ml' : 'mg');
  const dosisTotal = parseFloat(m.dosis_total_presentacion || (unidadMedida === 'ml' ? 100 : 500));

  return {
    ...m,
    price: precio,
    precio_presentacion: precio,
    unidades_por_presentacion: unidades,
    unidad_dispensable: unidadDispensable,
    precio_unitario: parseFloat((precio / unidades).toFixed(4)),
    es_fraccionable: esFrac,
    permite_dosis: esFrac,
    dosis_total_presentacion: dosisTotal,
    unidad_medida_dosis: unidadMedida
  };
}

function formatStockFriendly(stock, factor, presentacion = 'Caja', unidadDispensable = 'Tableta') {
  const stockVal = parseInt(stock) || 0;
  const factorVal = Math.max(1, parseInt(factor) || 1);
  const pres = presentacion || 'Caja';
  const unit = unidadDispensable || 'Tableta';

  if (factorVal <= 1) {
    return `${stockVal} ${unit}(s)`;
  }

  const completePacks = Math.floor(stockVal / factorVal);
  const remainingUnits = stockVal % factorVal;

  let text = `${stockVal} ${unit}(s)`;
  if (completePacks > 0 && remainingUnits > 0) {
    text += ` (${completePacks} ${pres}(s) y ${remainingUnits} ${unit}(s))`;
  } else if (completePacks > 0 && remainingUnits === 0) {
    text += ` (${completePacks} ${pres}(s) completa(s))`;
  } else {
    text += ` (0 ${pres}(s) completa(s))`;
  }
  return text;
}

// Lista temporal de órdenes para la evolución médica en curso
let tempMeds = [];
let tempLabs = [];
let tempImgs = [];

// Vista activa dentro de la pestaña del paciente encamado ('evolucion', 'enfermeria', 'signos', 'cuenta')
let activeTab = 'evolucion';
// Control para mostrar explícitamente el tablero general de camas ocupadas
let forceBedsOverview = false;

function calcPatientAgeDisplay(birthdate) {
  if (!birthdate) return 'N/D';
  const dob = new Date(birthdate);
  if (isNaN(dob.getTime())) return 'N/D';
  return `${Math.abs(new Date(Date.now() - dob.getTime()).getUTCFullYear() - 1970)} años`;
}

function buildOccupiedBedsSectionHtml(state) {
  const activeHosps = (state.encamamiento || [])
    .filter(h => h && h.status === 'Activo')
    .sort((a, b) => String(a.roomName || '').localeCompare(String(b.roomName || ''), 'es', { numeric: true }));

  const allRooms = getHospitalRooms(state);
  const normalizedRoomNames = [];
  const seenRoomNorm = new Set();
  allRooms.forEach(r => {
    const norm = String(r.name || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    if (norm && !seenRoomNorm.has(norm)) {
      seenRoomNorm.add(norm);
      normalizedRoomNames.push(r.name);
    }
  });
  const totalBeds = Math.max(normalizedRoomNames.length, 6);
  const occupiedCount = activeHosps.length;
  const availableCount = Math.max(0, totalBeds - occupiedCount);

  const occupiedNormNames = new Set(
    activeHosps.map(h => String(h.roomName || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim())
  );
  const freeRooms = normalizedRoomNames.filter(rName => {
    const norm = String(rName || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
    return !occupiedNormNames.has(norm);
  });

  return `
    <div class="glass-card" style="padding: 1.25rem; border-top: 3px solid var(--accent-primary);">
      <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; margin-bottom: 1rem; padding-bottom: 0.75rem; border-bottom: 1px solid var(--border-color);">
        <div>
          <h2 style="margin: 0; font-family: var(--font-heading); font-size: 1.2rem; color: var(--text-primary); display: flex; align-items: center; gap: 8px;">
            <span>🛏️</span> Camas Ocupadas en Encamamiento
          </h2>
          <p style="margin: 3px 0 0 0; font-size: 0.8rem; color: var(--text-muted);">
            Haz clic en cualquier recuadro para abrir el expediente completo del paciente hospitalizado.
          </p>
        </div>
        <div style="display: flex; align-items: center; gap: 8px; flex-wrap: wrap;">
          <span style="background: rgba(2, 132, 199, 0.14); color: #0284c7; border: 1px solid rgba(2, 132, 199, 0.35); padding: 4px 10px; border-radius: 999px; font-size: 0.78rem; font-weight: 700;">
            🛌 ${occupiedCount} Ocupada${occupiedCount === 1 ? '' : 's'}
          </span>
          <span style="background: rgba(16, 185, 129, 0.14); color: #059669; border: 1px solid rgba(16, 185, 129, 0.35); padding: 4px 10px; border-radius: 999px; font-size: 0.78rem; font-weight: 700;">
            ✅ ${availableCount} Disponible${availableCount === 1 ? '' : 's'}
          </span>
          <button class="btn btn-primary btn-small" id="btn-dashboard-new-admission" style="font-size: 0.78rem; padding: 6px 12px;">
            ➕ Nuevo Ingreso
          </button>
        </div>
      </div>

      ${occupiedCount === 0 ? `
        <div style="text-align: center; padding: 2.25rem 1.25rem; background: rgba(16, 185, 129, 0.06); border: 1px dashed rgba(16, 185, 129, 0.45); border-radius: var(--radius-sm);">
          <div style="font-size: 2.5rem; margin-bottom: 0.5rem;">✅</div>
          <h3 style="margin: 0; color: #059669; font-family: var(--font-heading); font-size: 1.05rem;">
            Todas las habitaciones se encuentran disponibles
          </h3>
          <p style="margin: 6px auto 14px auto; font-size: 0.84rem; color: var(--text-muted); max-width: 440px;">
            Actualmente no hay camas ocupadas en el área de encamamiento.
          </p>
          <div style="display: flex; flex-wrap: wrap; justify-content: center; gap: 6px; margin-bottom: 14px;">
            ${freeRooms.map(rName => `
              <span style="background: rgba(16, 185, 129, 0.12); color: #047857; border: 1px solid rgba(16, 185, 129, 0.3); padding: 4px 10px; border-radius: 6px; font-size: 0.76rem; font-weight: 700;">
                🟢 ${rName} — Libre
              </span>
            `).join('')}
          </div>
        </div>
      ` : `
        <div style="display: grid; grid-template-columns: repeat(auto-fill, minmax(275px, 1fr)); gap: 1rem;">
          ${activeHosps.map(hosp => {
            const pObj = (state.patients || []).find(p => p.id === hosp.patientId) || {};
            const pName = pObj.name || hosp.patientName || 'Paciente';
            const ageText = calcPatientAgeDisplay(pObj.birthdate || pObj.birthDate);
            const genderText = pObj.gender || pObj.sex || '';
            const dpiText = pObj.dpi || 'N/D';
            const daysIn = Math.max(1, Math.ceil((Date.now() - new Date(hosp.admissionDate).getTime()) / (1000 * 60 * 60 * 24)));
            const admFormatted = hosp.admissionDate
              ? new Date(hosp.admissionDate).toLocaleString('es-GT', { dateStyle: 'short', timeStyle: 'short' })
              : 'N/D';

            return `
              <div class="occupied-bed-card" data-patient-id="${hosp.patientId}" style="
                background: var(--bg-card);
                border: 1px solid var(--border-color);
                border-top: 4px solid #0284c7;
                border-radius: var(--radius-sm);
                padding: 1rem;
                display: flex;
                flex-direction: column;
                gap: 8px;
                cursor: pointer;
                box-shadow: var(--shadow-sm);
                transition: transform 0.18s ease, box-shadow 0.18s ease, border-color 0.18s ease;
              ">
                <div style="display: flex; justify-content: space-between; align-items: center; gap: 6px;">
                  <span style="background: linear-gradient(135deg, #1e3a8a, #0284c7); color: #ffffff; padding: 3px 9px; border-radius: 6px; font-size: 0.75rem; font-weight: 800; letter-spacing: 0.2px;">
                    🛌 ${hosp.roomName || 'Habitación'}
                  </span>
                  <span style="background: rgba(245, 158, 11, 0.16); color: #b45309; border: 1px solid rgba(245, 158, 11, 0.4); padding: 2px 8px; border-radius: 999px; font-size: 0.7rem; font-weight: 800;">
                    Día ${daysIn}
                  </span>
                </div>

                <div>
                  <div style="font-size: 0.98rem; font-weight: 800; color: var(--text-primary); line-height: 1.25;">
                    ${pName}
                  </div>
                  <div style="font-size: 0.74rem; color: var(--text-muted); margin-top: 2px;">
                    ${ageText}${genderText ? ` &bull; ${genderText}` : ''} &bull; DPI: ${dpiText}
                  </div>
                </div>

                <div style="background: rgba(2, 132, 199, 0.06); border: 1px solid rgba(2, 132, 199, 0.18); border-radius: 6px; padding: 7px 9px; font-size: 0.78rem; line-height: 1.35;">
                  <div style="color: var(--text-muted); font-size: 0.68rem; font-weight: 700; text-transform: uppercase;">🩺 Diagnóstico de Ingreso</div>
                  <div style="color: var(--text-primary); font-weight: 700; margin-top: 2px;">${hosp.admissionReason || 'No especificado'}</div>
                </div>

                <div style="display: flex; flex-direction: column; gap: 3px; font-size: 0.76rem; color: var(--text-muted);">
                  <div>👨‍⚕️ <strong>Médico:</strong> <span style="color: var(--text-primary);">${hosp.doctorName || 'No asignado'}</span></div>
                  <div>📅 <strong>Ingreso:</strong> <span style="color: var(--text-primary);">${admFormatted}</span></div>
                  <div>🥦 <strong>Dieta:</strong> <span style="color: var(--accent-primary); font-weight: 600;">${hosp.dietType || 'No especificada'}</span></div>
                  ${hosp.responsibleFamilyName ? `
                    <div>📞 <strong>Familiar:</strong> <span style="color: var(--text-primary);">${hosp.responsibleFamilyName}${hosp.responsibleFamilyPhone ? ` (${hosp.responsibleFamilyPhone})` : ''}</span></div>
                  ` : ''}
                </div>

                <div style="margin-top: auto; padding-top: 8px; border-top: 1px dashed var(--border-color); display: flex; justify-content: flex-end;">
                  <button type="button" class="btn btn-secondary btn-small btn-open-bed-patient" data-patient-id="${hosp.patientId}" style="font-size: 0.74rem; padding: 4px 10px; width: 100%; justify-content: center;">
                    📂 Abrir Expediente Hospitalario
                  </button>
                </div>
              </div>
            `;
          }).join('')}
        </div>

        ${freeRooms.length > 0 ? `
          <div style="margin-top: 1rem; padding-top: 0.75rem; border-top: 1px dashed var(--border-color); display: flex; flex-wrap: wrap; align-items: center; gap: 6px;">
            <span style="font-size: 0.75rem; font-weight: 700; color: var(--text-muted);">Habitaciones libres:</span>
            ${freeRooms.map(rName => `
              <span style="background: rgba(16, 185, 129, 0.12); color: #047857; border: 1px solid rgba(16, 185, 129, 0.3); padding: 2px 8px; border-radius: 5px; font-size: 0.72rem; font-weight: 700;">
                🟢 ${rName}
              </span>
            `).join('')}
          </div>
        ` : ''}
      `}
    </div>
  `;
}

function bindOccupiedBedsSectionEvents(dashboardArea) {
  if (!dashboardArea) return;
  const btnNewAdm = dashboardArea.querySelector('#btn-dashboard-new-admission');
  if (btnNewAdm) {
    btnNewAdm.addEventListener('click', () => {
      forceBedsOverview = false;
      renderAdmissionForm();
    });
  }

  dashboardArea.querySelectorAll('.occupied-bed-card').forEach(card => {
    card.addEventListener('mouseenter', () => {
      card.style.transform = 'translateY(-2px)';
      card.style.boxShadow = 'var(--shadow-md)';
      card.style.borderColor = '#0284c7';
    });
    card.addEventListener('mouseleave', () => {
      card.style.transform = 'none';
      card.style.boxShadow = 'var(--shadow-sm)';
      card.style.borderColor = 'var(--border-color)';
    });
    card.addEventListener('click', () => {
      const pId = card.getAttribute('data-patient-id');
      if (pId) {
        forceBedsOverview = false;
        setActivePatientId(pId);
        renderHospPatientList();
        renderHospitalizationDashboard();
      }
    });
  });
}

export function renderEncamamiento(container) {
  const state = getAppState();
  const currentUser = state.currentUser;

  // 1. Validar Control de Acceso (RBAC)
  const roleLower = String(currentUser && currentUser.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const nameLower = String(currentUser && currentUser.name || '').toLowerCase();
  
  const isDoctor = roleLower.includes('medico') || roleLower.includes('medica') || roleLower.includes('doctor') || nameLower.startsWith('dr.') || nameLower.startsWith('dra.');
  const isNurse = roleLower.includes('enfermero') || roleLower.includes('enfermera') || roleLower.includes('enfermeria') || roleLower.startsWith('enf') || nameLower.startsWith('enf.');
  const isAuthorized = roleLower.includes('administrador') ||
                       roleLower.includes('admin') ||
                       isDoctor ||
                       isNurse;

  if (!isAuthorized) {
    container.innerHTML = `
      <div class="glass-card" style="text-align: center; padding: 4rem 2rem; max-width: 600px; margin: 3rem auto; border-top: 4px solid var(--accent-danger);">
        <span style="font-size: 3rem;">⚠️</span>
        <h2 style="color: var(--accent-danger); margin-top: 1rem; font-family: var(--font-heading);">Acceso Denegado</h2>
        <p style="color: var(--text-muted); margin-top: 0.5rem; line-height: 1.5;">
          No tiene los permisos requeridos para ingresar al módulo de Encamamiento.
          Este módulo está restringido para Administradores, Personal Médico y de Enfermería.
        </p>
      </div>
    `;
    return;
  }

  // 2. Renderizar Estructura del Módulo (Doble columna: lateral y panel principal)
  const activeBedsCount = (state.encamamiento || []).filter(h => h && h.status === 'Activo').length;
  container.innerHTML = `
    <div class="module-header">
      <div class="module-title">
        <h1>🛌 Encamamiento y Hospitalización</h1>
        <p>Control de ingresos, evoluciones médicas, notas de enfermería y liquidación de pacientes hospitalizados.</p>
      </div>
      <div style="display: flex; gap: 8px; align-items: center;">
        <button class="btn btn-secondary btn-small" id="btn-view-occupied-beds-board" style="font-size: 0.82rem; padding: 8px 14px; display: inline-flex; align-items: center; gap: 6px;">
          🛏️ Panel de Camas Ocupadas (<strong id="header-occupied-beds-count">${activeBedsCount}</strong>)
        </button>
      </div>
    </div>

    <div class="grid-prescription">
      <!-- Columna Principal (Dashboard de Encamamiento) -->
      <div id="hosp-dashboard-area">
        <!-- Se llena con renderHospitalizationDashboard() -->
      </div>
      
      <!-- Barra lateral de Pacientes Encamados -->
      <div class="glass-card search-sidebar">
        <h3>Pacientes Hospitalizados</h3>
        <div class="form-group" style="margin-top: 5px; margin-bottom: 10px;">
          <select id="hosp-sidebar-filter" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); outline: none; font-size: 0.85rem;">
            <option value="activos">Mostrar: Hospitalizados Activos</option>
            <option value="todos">Mostrar: Todos los Pacientes</option>
          </select>
        </div>
        <div class="form-group" style="margin-bottom: 10px;">
          <input type="text" id="hosp-patient-search" placeholder="🔍 Buscar paciente...">
        </div>
        <ul class="patient-list" id="hosp-patient-list" style="max-height: 250px; overflow-y: auto; margin-bottom: 1rem;">
          <!-- Pacientes cargados aquí -->
        </ul>

        <button class="btn btn-primary" id="btn-trigger-new-admission" style="width: 100%; display: flex; align-items: center; justify-content: center; gap: 8px; font-size: 0.85rem; padding: 10px;">
          <span>➕</span> Registrar Ingreso Hospitalario
        </button>
      </div>
    </div>
  `;

  // Bind Header & Sidebar Events
  const btnBedsBoard = document.getElementById('btn-view-occupied-beds-board');
  if (btnBedsBoard) {
    btnBedsBoard.addEventListener('click', () => {
      forceBedsOverview = true;
      renderHospitalizationDashboard();
    });
  }

  const searchInput = document.getElementById('hosp-patient-search');
  const filterSelect = document.getElementById('hosp-sidebar-filter');
  
  if (searchInput) searchInput.addEventListener('input', () => renderHospPatientList());
  if (filterSelect) filterSelect.addEventListener('change', () => renderHospPatientList());

  document.getElementById('btn-trigger-new-admission').addEventListener('click', () => {
    forceBedsOverview = false;
    renderAdmissionForm();
  });

  // Escuchar cambios en tiempo real de encamamiento desde Firestore
  if (typeof window !== 'undefined' && !window._encamamientoSyncListenerAttached) {
    window._encamamientoSyncListenerAttached = true;
    window.addEventListener('encamamiento-changed', () => {
      const dash = document.getElementById('hosp-dashboard-area');
      if (!dash) return;
      const latestState = getAppState();
      const countEl = document.getElementById('header-occupied-beds-count');
      if (countEl) {
        countEl.textContent = String((latestState.encamamiento || []).filter(h => h && h.status === 'Activo').length);
      }
      renderHospPatientList();
      // Si el usuario está viendo el panel de camas (no llenando un formulario), refrescar en tiempo real
      const activeForm = dash.querySelector('#hosp-admission-form, #hosp-discharge-form, #hosp-evolution-form, #hosp-nursing-form, #hosp-vitals-form');
      if (!activeForm) {
        renderHospitalizationDashboard();
      }
    });
  }

  // Si el paciente activo global no está hospitalizado, abrir directo en el tablero visual de camas ocupadas
  const currentActiveId = getActivePatientId();
  const isCurrentActiveHosp = currentActiveId && (state.encamamiento || []).some(h => h && h.patientId === currentActiveId && h.status === 'Activo');
  if (!isCurrentActiveHosp) {
    forceBedsOverview = true;
  }

  renderHospPatientList();
  renderHospitalizationDashboard();
}

// 3. Renderizar listado de pacientes en la barra lateral
function renderHospPatientList() {
  const state = getAppState();
  const listContainer = document.getElementById('hosp-patient-list');
  const filterVal = document.getElementById('hosp-sidebar-filter')?.value || 'activos';
  const query = document.getElementById('hosp-patient-search')?.value.toLowerCase() || '';

  if (!listContainer) return;
  listContainer.innerHTML = '';

  let basePatients = state.patients || [];

  // Filtrar médicos según asignaciones si no son administradores
  const currentUser = state.currentUser;
  const roleNorm = String(currentUser && currentUser.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const isDoctor = roleNorm.startsWith('medico');
  const isOnlyDoctorRestricted = isDoctor && !roleNorm.includes('administrador') && roleNorm !== 'medico 1';

  // Si se elije mostrar solo Hospitalizados Activos
  if (filterVal === 'activos') {
    const activeHospIds = (state.encamamiento || [])
      .filter(h => h.status === 'Activo')
      .map(h => h.patientId);
    
    basePatients = basePatients.filter(p => activeHospIds.includes(p.id));
  }

  // Filtrar si el médico solo tiene acceso a sus pacientes asignados
  if (isOnlyDoctorRestricted) {
    basePatients = basePatients.filter(p => 
      p.assignedDoctorId === currentUser.id || 
      p.assignedDoctorName === currentUser.name
    );
  }

  // Filtrar por término de búsqueda
  const filtered = basePatients.filter(p => {
    const nameVal = p.name ? String(p.name).toLowerCase() : '';
    const telVal = p.telephone ? String(p.telephone) : '';
    return nameVal.includes(query) || telVal.includes(query);
  });

  if (filtered.length === 0) {
    listContainer.innerHTML = '<li style="padding: 10px; color: var(--text-muted); font-size: 0.85rem; text-align: center;">No se encontraron pacientes</li>';
    return;
  }

  const activeId = getActivePatientId();

  filtered.forEach(p => {
    const li = document.createElement('li');
    li.className = `patient-item ${p.id === activeId ? 'selected' : ''}`;
    
    const isActiveHosp = (state.encamamiento || []).some(h => h.patientId === p.id && h.status === 'Activo');
    const statusDot = isActiveHosp 
      ? '<span style="width: 8px; height: 8px; border-radius: 50%; background: #4caf50; display: inline-block; margin-right: 5px;" title="Hospitalizado"></span>' 
      : '<span style="width: 8px; height: 8px; border-radius: 50%; background: rgba(255,255,255,0.15); display: inline-block; margin-right: 5px;" title="No hospitalizado"></span>';

    li.innerHTML = `
      <div style="display: flex; align-items: center; justify-content: space-between; width: 100%;">
        <div class="patient-item-name" style="display: flex; align-items: center;">${statusDot} ${p.name}</div>
        <span style="font-size: 0.72rem; opacity: 0.7;">${p.telephone ? p.telephone : ''}</span>
      </div>
    `;

    li.addEventListener('click', () => {
      forceBedsOverview = false;
      setActivePatientId(p.id);
      renderHospPatientList();
      renderHospitalizationDashboard();
    });

    listContainer.appendChild(li);
  });
}

// 4. Renderizar panel principal del dashboard
function renderHospitalizationDashboard() {
  const state = getAppState();
  const dashboardArea = document.getElementById('hosp-dashboard-area');
  if (!dashboardArea) return;

  const countEl = document.getElementById('header-occupied-beds-count');
  const activeBedsCount = (state.encamamiento || []).filter(h => h && h.status === 'Activo').length;
  if (countEl) countEl.textContent = String(activeBedsCount);

  const activeId = getActivePatientId();
  const patient = (state.patients || []).find(p => p.id === activeId);

  if (forceBedsOverview || !patient) {
    dashboardArea.innerHTML = buildOccupiedBedsSectionHtml(state);
    bindOccupiedBedsSectionEvents(dashboardArea);
    return;
  }

  // Buscar si tiene hospitalización activa
  const activeHosp = (state.encamamiento || []).find(h => h.patientId === patient.id && h.status === 'Activo');

  if (!activeHosp) {
    const pastHosps = (state.encamamiento || [])
      .filter(h => h && h.patientId === patient.id && h.status !== 'Activo')
      .sort((a, b) => new Date(b.dischargeDate || b.admissionDate || 0) - new Date(a.dischargeDate || a.admissionDate || 0));

    // Si el paciente seleccionado no está hospitalizado, mostrar tarjeta de ingreso + historial de egresos (si existe) + tablero de camas ocupadas
    dashboardArea.innerHTML = `
      <div style="display: flex; flex-direction: column; gap: 1.25rem;">
        <div class="glass-card" style="padding: 1.5rem; border-top: 3px solid var(--accent-secondary); display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 12px;">
          <div style="display: flex; align-items: center; gap: 12px;">
            <span style="font-size: 2.2rem;">🏥</span>
            <div>
              <h2 style="margin: 0; font-family: var(--font-heading); color: var(--text-primary); font-size: 1.2rem;">${patient.name}</h2>
              <p style="color: var(--text-muted); margin: 3px 0 0 0; font-size: 0.84rem;">
                Este paciente no tiene una hospitalización activa en este momento.${pastHosps.length > 0 ? ` (${pastHosps.length} egreso(s) guardado(s) en historial)` : ''}
              </p>
            </div>
          </div>
          <button class="btn btn-success" id="btn-start-admission-direct">
            🛌 Iniciar Ingreso Hospitalario
          </button>
        </div>

        ${pastHosps.length > 0 ? `
          <div class="glass-card" style="padding: 1.25rem; border-left: 4px solid #10b981;">
            <h3 style="margin: 0 0 10px 0; font-size: 1rem; color: #10b981;">📜 Historial de Hospitalizaciones y Altas (${pastHosps.length})</h3>
            <div style="display: flex; flex-direction: column; gap: 10px;">
              ${pastHosps.map(ep => `
                <div style="background: rgba(255,255,255,0.02); border: 1px solid var(--border-color); border-radius: 6px; padding: 10px 12px; font-size: 0.82rem;">
                  <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 6px; margin-bottom: 5px;">
                    <strong>🛌 ${ep.roomName || 'Habitación'} &bull; Dr. ${ep.doctorName || 'Médico'}</strong>
                    <span style="background: rgba(16,185,129,0.16); color: #10b981; padding: 2px 8px; border-radius: 999px; font-size: 0.7rem; font-weight: 700;">✅ ${ep.status || 'Finalizado'}</span>
                  </div>
                  <div style="font-size: 0.76rem; color: var(--text-muted); margin-bottom: 5px;">
                    📅 <strong>Ingreso:</strong> ${ep.admissionDate ? new Date(ep.admissionDate).toLocaleString('es-GT') : 'N/D'} &bull;
                    🏁 <strong>Alta:</strong> ${ep.dischargeDate ? new Date(ep.dischargeDate).toLocaleString('es-GT') : 'N/D'}
                  </div>
                  <div><strong>Diagnóstico:</strong> ${ep.admissionReason || 'N/D'}</div>
                  ${ep.epicrisis ? `<div style="margin-top: 4px; color: var(--text-muted);"><strong>Epicrisis de Egreso:</strong> ${ep.epicrisis}</div>` : ''}
                </div>
              `).join('')}
            </div>
          </div>
        ` : ''}

        ${buildOccupiedBedsSectionHtml(state)}
      </div>
    `;

    document.getElementById('btn-start-admission-direct').addEventListener('click', () => {
      renderAdmissionForm(patient.id);
    });
    bindOccupiedBedsSectionEvents(dashboardArea);
    return;
  }

  // Si está hospitalizado, renderizar panel de seguimiento
  const dob = new Date(patient.birthdate);
  const age = isNaN(dob.getTime()) ? 'N/D' : Math.abs(new Date(Date.now() - dob.getTime()).getUTCFullYear() - 1970);
  const daysIn = Math.max(1, Math.ceil((Date.now() - new Date(activeHosp.admissionDate).getTime()) / (1000 * 60 * 60 * 24)));

  dashboardArea.innerHTML = `
    <!-- Ficha del Paciente Encamado -->
    <div class="patient-top-banner glass-card" style="margin-bottom: 1.5rem; padding: 1.25rem; border-left: 4px solid var(--accent-secondary);">
      <div style="display: flex; justify-content: space-between; align-items: flex-start; flex-wrap: wrap; gap: 10px; width: 100%;">
        <div>
          <span class="status-badge" style="background: rgba(37,99,235,0.15); color: var(--accent-primary); font-size: 0.72rem; padding: 3px 8px; border-radius: 4px; font-weight: bold; margin-bottom: 5px; display: inline-block;">🛌 HOSPITALIZADO - DÍA ${daysIn}</span>
          <h2 style="margin: 0; color: var(--text-primary); font-family: var(--font-heading); font-size: 1.4rem;">${patient.name}</h2>
          <div style="font-size: 0.85rem; color: var(--text-muted); margin-top: 5px; display: flex; gap: 15px; flex-wrap: wrap;">
            <span><strong>DPI:</strong> ${patient.dpi || 'N/A'}</span>
            <span><strong>Edad:</strong> ${age} años</span>
            <span><strong>Habitación:</strong> ${activeHosp.roomName || 'General'}</span>
            <span><strong>Ingreso:</strong> ${new Date(activeHosp.admissionDate).toLocaleString('es-GT')}</span>
            <span><strong>🥦 Dieta:</strong> <strong style="color: var(--accent-primary);">${activeHosp.dietType || 'No especificada'}</strong></span>
          </div>
        </div>
        <div style="display: flex; gap: 8px; flex-wrap: wrap;">
          <button class="btn btn-secondary btn-small" id="btn-back-to-occupied-beds" style="display: flex; align-items: center; gap: 6px;">← Camas Ocupadas (${activeBedsCount})</button>
          <button class="btn btn-secondary btn-small" id="btn-print-hosp-file" style="display: flex; align-items: center; gap: 6px;">🖨️ Reportes de Ingreso</button>
          <button class="btn btn-danger btn-small" id="btn-trigger-discharge" style="background: var(--accent-danger); border: none;">🏥 Alta Médica</button>
        </div>
      </div>
    </div>

    <!-- Menú de Pestañas del Paciente Encamado -->
    <div class="tab-menu" style="margin-bottom: 1.5rem; display: flex; gap: 5px; border-bottom: 1px solid var(--border-color); padding-bottom: 5px;">
      <button class="tab-btn ${activeTab === 'evolucion' ? 'active' : ''}" data-hoptab="evolucion">📋 Evolución Médica</button>
      <button class="tab-btn ${activeTab === 'enfermeria' ? 'active' : ''}" data-hoptab="enfermeria">🫁 Notas de Enfermería</button>
      <button class="tab-btn ${activeTab === 'signos' ? 'active' : ''}" data-hoptab="signos">📊 Signos Vitales</button>
      <button class="tab-btn ${activeTab === 'cuenta' ? 'active' : ''}" data-hoptab="cuenta">💳 Desglose y Cargos</button>
    </div>

    <!-- Contenido de la pestaña activa -->
    <div id="hosp-tab-content-area"></div>
  `;

  // Bind Header actions
  document.getElementById('btn-back-to-occupied-beds').addEventListener('click', () => {
    forceBedsOverview = true;
    renderHospitalizationDashboard();
  });
  document.getElementById('btn-print-hosp-file').addEventListener('click', () => showAdmissionReportsModal(activeHosp, patient, 'encamamiento'));
  document.getElementById('btn-trigger-discharge').addEventListener('click', () => renderDischargeForm(activeHosp, patient));

  // Bind Tabs Navigation
  document.querySelectorAll('[data-hoptab]').forEach(btn => {
    btn.addEventListener('click', (e) => {
      activeTab = e.target.getAttribute('data-hoptab');
      renderHospitalizationDashboard();
    });
  });

  renderActiveTabContent(activeHosp, patient);
}

// 5. Renderizar contenido de la pestaña seleccionada
function renderActiveTabContent(activeHosp, patient) {
  const contentArea = document.getElementById('hosp-tab-content-area');
  if (!contentArea) return;

  const state = getAppState();
  const currentUser = state.currentUser;

  if (activeTab === 'evolucion') {
    // Pestaña Evolución Médica
    contentArea.innerHTML = `
      <div style="display: grid; grid-template-columns: 1.3fr 1fr; gap: 1.5rem; flex-wrap: wrap;">
        <!-- Columna Izquierda: Órdenes de Ingreso y Formulario de Evolución -->
        <div style="display: flex; flex-direction: column; gap: 1.5rem;">
          
          <!-- Card de Órdenes e Indicaciones de Ingreso -->
          <div class="glass-card" style="padding: 1.25rem; border-left: 4px solid var(--accent-secondary);">
            <h3 style="margin-bottom: 8px; color: var(--accent-secondary); font-family: var(--font-heading); font-size: 1.1rem;">📋 Datos Clínicos y Órdenes de Ingreso</h3>
            <div style="display: flex; flex-direction: column; gap: 8px; font-size: 0.85rem; color: var(--text-primary);">
              <div><strong>🥦 Dieta Actual:</strong> <span style="color: var(--accent-primary); font-weight: bold; font-size: 0.9rem;">${activeHosp.dietType || 'No especificada'}</span></div>
              <div><strong>🩺 Diagnóstico de Ingreso:</strong> <span style="color: var(--text-primary); font-weight: 600;">${activeHosp.admissionReason}</span></div>
              ${activeHosp.chiefComplaint ? `
                <div style="background: rgba(255,255,255,0.015); border: 1px solid var(--border-color); padding: 8px 10px; border-radius: var(--radius-sm);">
                  <strong>📜 Motivo de Consulta e Historia:</strong>
                  <p style="white-space: pre-wrap; font-size: 0.82rem; margin: 3px 0 0 0; color: var(--text-muted); line-height: 1.35;">${activeHosp.chiefComplaint}</p>
                </div>
              ` : ''}
              ${activeHosp.physicalExam ? `
                <div style="background: rgba(255,255,255,0.015); border: 1px solid var(--border-color); padding: 8px 10px; border-radius: var(--radius-sm);">
                  <strong>🩺 Examen Físico al Ingreso:</strong>
                  <p style="white-space: pre-wrap; font-size: 0.82rem; margin: 3px 0 0 0; color: var(--text-muted); line-height: 1.35;">${activeHosp.physicalExam}</p>
                </div>
              ` : ''}
              <div style="margin-top: 2px; background: rgba(255,255,255,0.01); border: 1px solid var(--border-color); padding: 10px; border-radius: var(--radius-sm);">
                <strong>📋 Órdenes Iniciales:</strong>
                <p style="white-space: pre-wrap; font-family: monospace; font-size: 0.82rem; margin: 4px 0 0 0; color: var(--text-muted); line-height: 1.4;">${activeHosp.admissionOrders || 'Ninguna registrada'}</p>
                ${activeHosp.specialIndications && activeHosp.specialIndications.length > 0 ? `
                  <div style="margin-top: 8px; border-top: 1px dashed var(--border-color); padding-top: 8px;">
                    <strong>📢 Indicaciones Especiales:</strong>
                    <ul style="margin: 4px 0 0 0; padding-left: 15px; font-size: 0.8rem; color: var(--accent-primary);">
                      ${activeHosp.specialIndications.map(ind => `<li>✅ ${ind}</li>`).join('')}
                    </ul>
                  </div>
                ` : ''}
              </div>
            </div>
          </div>

          <!-- Formulario para agregar evolución -->
          <div class="glass-card" style="padding: 1.25rem;">
            <h3 style="margin-bottom: 10px; color: var(--accent-primary);">Añadir Evolución Médica</h3>
            <form id="hosp-evolution-form" style="display: flex; flex-direction: column; gap: 12px;">
              <div class="form-group">
                <label>Médico que registra</label>
                <select id="hosp-evo-doctor" required style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
                  <!-- Se llena con médicos -->
                </select>
              </div>
              <div class="form-group">
                <label>Nota de Evolución Médica</label>
                <textarea id="hosp-evo-note" required rows="4" placeholder="Escriba el seguimiento clínico, evolución y estado general del paciente..." style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); resize: vertical;"></textarea>
              </div>
              <div class="form-group">
                <label>Actualizar Tipo de Dieta</label>
                <select id="hosp-evo-diet" required style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
                  <option value="Dieta Libre / Normal" ${activeHosp.dietType === 'Dieta Libre / Normal' ? 'selected' : ''}>Dieta Libre / Normal</option>
                  <option value="Dieta Blanda" ${activeHosp.dietType === 'Dieta Blanda' ? 'selected' : ''}>Dieta Blanda</option>
                  <option value="Dieta Líquida Clara" ${activeHosp.dietType === 'Dieta Líquida Clara' ? 'selected' : ''}>Dieta Líquida Clara</option>
                  <option value="Dieta Líquida Completa" ${activeHosp.dietType === 'Dieta Líquida Completa' ? 'selected' : ''}>Dieta Líquida Completa</option>
                  <option value="Dieta Hiposódica" ${activeHosp.dietType === 'Dieta Hiposódica' ? 'selected' : ''}>Dieta Hiposódica</option>
                  <option value="Dieta Diabética" ${activeHosp.dietType === 'Dieta Diabética' ? 'selected' : ''}>Dieta Diabética</option>
                  <option value="Dieta Blanda Química" ${activeHosp.dietType === 'Dieta Blanda Química' ? 'selected' : ''}>Dieta Blanda Química</option>
                  <option value="NPO (Nada por boca)" ${activeHosp.dietType === 'NPO (Nada por boca)' ? 'selected' : ''}>NPO (Nada por boca)</option>
                  <option value="Dieta Especial" ${activeHosp.dietType === 'Dieta Especial' ? 'selected' : ''}>Dieta Especial</option>
                </select>
              </div>
              
              <div style="border-top: 1px dashed var(--border-color); padding-top: 10px; margin-top: 5px;">
                <h4 style="color: var(--accent-secondary); margin-bottom: 8px; font-size: 0.95rem;">Órdenes Médicas Integradas</h4>
                
                <!-- Tabs internas para órdenes -->
                <div style="display: flex; gap: 5px; margin-bottom: 10px;">
                  <button type="button" class="btn btn-secondary btn-small" id="btn-ord-meds" style="padding: 4px 8px; font-size: 0.75rem;">💊 Recetar Medicamentos</button>
                  <button type="button" class="btn btn-secondary btn-small" id="btn-ord-labs" style="padding: 4px 8px; font-size: 0.75rem;">🔬 Exámenes de Laboratorio</button>
                  <button type="button" class="btn btn-secondary btn-small" id="btn-ord-imgs" style="padding: 4px 8px; font-size: 0.75rem;">🖼️ Estudios de Imagen</button>
                </div>

                <!-- Lista de órdenes cargadas a esta evolución -->
                <div id="hosp-temp-orders-list" style="margin-bottom: 10px; font-size: 0.85rem; background: rgba(255,255,255,0.02); padding: 8px; border-radius: 4px; border: 1px dashed var(--border-color);">
                  Ninguna orden integrada agregada para esta evolución.
                </div>
              </div>

              <button type="submit" class="btn btn-success" style="width: 100%; padding: 10px;">💾 Guardar Nota de Evolución</button>
            </form>
          </div>
        </div>

        <!-- Historial de evoluciones -->
        <div class="glass-card" style="padding: 1.25rem; display: flex; flex-direction: column; gap: 10px; max-height: 450px; overflow-y: auto;">
          <h3 style="margin-bottom: 5px; color: var(--text-primary);">Historial Clínico de Estancia</h3>
          <div id="hosp-evolutions-history-list" style="display: flex; flex-direction: column; gap: 12px;">
            <!-- Renderizado dinámico -->
          </div>
        </div>
      </div>
    `;

    // Cargar médicos del sistema en el dropdown
    const doctorSelect = document.getElementById('hosp-evo-doctor');
    const doctors = state.users.filter(u => {
      const r = String(u.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
      return r === 'medico' || r === 'medico 1' || r === 'medico 2' || r === 'medico 3';
    });
    if (doctorSelect) {
      doctorSelect.innerHTML = doctors.map(d => `<option value="${d.id}" ${d.name === activeHosp.doctorName ? 'selected' : ''}>${d.name}</option>`).join('');
    }

    // Bind sub-order triggers
    document.getElementById('btn-ord-meds').addEventListener('click', () => showMedsOrderModal(patient));
    document.getElementById('btn-ord-labs').addEventListener('click', () => showLabsOrderModal());
    document.getElementById('btn-ord-imgs').addEventListener('click', () => showImgsOrderModal());

    // Bind evolution form submit
    document.getElementById('hosp-evolution-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const docId = document.getElementById('hosp-evo-doctor').value;
      const docObj = state.users.find(u => u.id === docId);
      const noteVal = document.getElementById('hosp-evo-note').value;
      const dietVal = document.getElementById('hosp-evo-diet').value.trim();

      if (dietVal) {
        activeHosp.dietType = dietVal;
      }

      const evolutionRecord = {
        id: 'evo-' + Date.now(),
        date: new Date().toISOString(),
        doctorName: docObj.name,
        doctorId: docObj.id,
        note: noteVal,
        dietType: dietVal || activeHosp.dietType || '',
        medications: [...tempMeds],
        laboratoryTests: [...tempLabs],
        imagingStudies: [...tempImgs]
      };

      // 1. Buscar siempre la referencia fresca en memoria (evita referencias obsoletas tras onSnapshot)
      const liveState = getAppState();
      const nextEnc = JSON.parse(JSON.stringify(liveState.encamamiento || []));
      const targetHosp = nextEnc.find(h => h && h.id === activeHosp.id);
      const targetPatient = (liveState.patients || []).find(p => p && p.id === patient.id);

      if (targetHosp) {
        if (dietVal) targetHosp.dietType = dietVal;
        targetHosp.evolutions = targetHosp.evolutions || [];
        targetHosp.evolutions.push(evolutionRecord);
      }

      // 2. Migrar medicamentos a Recetario y Farmacia
      if (tempMeds.length > 0 && targetPatient) {
        const recipeId = 'r-' + Date.now();
        const hospRecipe = {
          id: recipeId,
          date: new Date().toISOString(),
          doctorName: docObj.name,
          doctorLicense: docObj.license || '12345',
          doctorPhone: docObj.telephone || '2200-0000',
          medicines: tempMeds.map(m => ({
            name: m.name,
            presentation: m.presentation || 'N/A',
            price: parseFloat(m.price),
            quantity: parseInt(m.qty),
            dosage: m.dosage
          })),
          indications: `Medicación Hospitalización: ${noteVal}`,
          billId: 'HOSP-BILL-' + activeHosp.id,
          dispenseStatus: 'Pendiente',
          isHospitalization: true
        };
        targetPatient.prescriptions = targetPatient.prescriptions || [];
        targetPatient.prescriptions.unshift(hospRecipe);
        
        if (targetHosp) {
          targetHosp.consumedMedicines = targetHosp.consumedMedicines || [];
          targetHosp.consumedMedicines.push(...tempMeds);
        }
      }

      // 3. Migrar laboratorio a órdenes locales
      if (tempLabs.length > 0 && targetPatient) {
        tempLabs.forEach(lab => {
          const labId = 'lab-order-' + Date.now() + '-' + Math.floor(Math.random() * 1000);
          const labOrder = {
            id: labId,
            date: new Date().toISOString(),
            name: lab.name,
            price: parseFloat(lab.price),
            doctorName: docObj.name,
            billId: 'HOSP-BILL-' + activeHosp.id,
            stage: 'procesar',
            isHospitalization: true
          };
          targetPatient.localLabs = targetPatient.localLabs || [];
          targetPatient.localLabs.unshift(labOrder);
          
          if (targetHosp) {
            targetHosp.consumedLabs = targetHosp.consumedLabs || [];
            targetHosp.consumedLabs.push(lab);
          }
        });
      }

      // 4. Migrar imagenología a órdenes de estudio
      if (tempImgs.length > 0 && targetPatient) {
        const imgId = 'o-' + Date.now();
        const imgOrder = {
          id: imgId,
          date: new Date().toISOString(),
          doctorName: docObj.name,
          doctorLicense: docObj.license || 'N/A',
          studies: tempImgs.map(i => ({ name: i.name, type: 'imaging', notes: noteVal })),
          generalNotes: `Estudio Hospitalización: ${noteVal}`,
          isHospitalization: true
        };
        targetPatient.studyOrders = targetPatient.studyOrders || [];
        targetPatient.studyOrders.unshift(imgOrder);

        if (targetHosp) {
          targetHosp.consumedImaging = targetHosp.consumedImaging || [];
          targetHosp.consumedImaging.push(...tempImgs);
        }
      }

      // Guardar atómicamente en Firestore
      try {
        await saveCatalogsAtomic({ encamamiento: nextEnc });
        liveState.encamamiento = nextEnc;
        if (targetPatient && (tempMeds.length > 0 || tempLabs.length > 0 || tempImgs.length > 0)) {
          targetPatient.updatedAt = new Date().toISOString();
          await savePatientToFirestore(targetPatient);
        }
      } catch (err) {
        console.error('[Encamamiento] Error guardando evolución:', err);
        alert(`❌ No se pudo guardar la evolución en la base de datos: ${err.message || err}`);
        return;
      }

      // Limpiar temporales
      tempMeds = [];
      tempLabs = [];
      tempImgs = [];

      alert("Evolución médica y órdenes integradas creadas exitosamente.");
      renderHospitalizationDashboard();
    });

    renderTempOrdersList();
    renderEvolutionsHistory(activeHosp);

  } else if (activeTab === 'enfermeria') {
    // Pestaña Enfermería
    const nurses = state.users.filter(u => {
      const r = String(u.role || '').toLowerCase();
      return r.includes('enfermera') || r.includes('enfermero');
    });
    const defaultNurseName = nurses.length > 0 ? nurses[0].name : (currentUser ? currentUser.name : 'Enfermero de Turno');

    contentArea.innerHTML = `
      <div style="display: grid; grid-template-columns: 1.3fr 1fr; gap: 1.5rem; flex-wrap: wrap;">
        <!-- Formulario para agregar nota de enfermería -->
        <div class="glass-card" style="padding: 1.25rem;">
          <h3 style="margin-bottom: 10px; color: var(--accent-success);">Registrar Nota de Enfermería</h3>
          <form id="hosp-nursing-form" style="display: flex; flex-direction: column; gap: 12px;">
            <div class="form-group">
              <label>Personal de Enfermería</label>
              <input type="text" id="hosp-nurse-name" required value="${defaultNurseName}" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>
            <div class="form-group">
              <label>Nota de Enfermería (Seguimiento, cuidados, medicamentos administrados...)</label>
              <textarea id="hosp-nurse-note" required rows="6" placeholder="Escriba las observaciones de enfermería..." style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); resize: vertical;"></textarea>
            </div>
            <button type="submit" class="btn btn-success" style="width: 100%; padding: 10px;">💾 Guardar Nota de Enfermería</button>
          </form>
        </div>

        <!-- Historial de notas de enfermería -->
        <div class="glass-card" style="padding: 1.25rem; display: flex; flex-direction: column; gap: 10px; max-height: 450px; overflow-y: auto;">
          <h3 style="margin-bottom: 5px; color: var(--text-primary);">Historial de Notas de Enfermería</h3>
          <div id="hosp-nursing-history-list" style="display: flex; flex-direction: column; gap: 12px;">
            <!-- Renderizado dinámico -->
          </div>
        </div>
      </div>
    `;

    // Bind nursing form submit
    document.getElementById('hosp-nursing-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const nurseName = document.getElementById('hosp-nurse-name').value;
      const noteVal = document.getElementById('hosp-nurse-note').value;

      const nursingRecord = {
        id: 'nurse-' + Date.now(),
        date: new Date().toISOString(),
        nurseName: nurseName,
        note: noteVal
      };

      const liveState = getAppState();
      const nextEnc = JSON.parse(JSON.stringify(liveState.encamamiento || []));
      const targetHosp = nextEnc.find(h => h && h.id === activeHosp.id);
      if (targetHosp) {
        targetHosp.nursingNotes = targetHosp.nursingNotes || [];
        targetHosp.nursingNotes.push(nursingRecord);
      }

      try {
        await saveCatalogsAtomic({ encamamiento: nextEnc });
        liveState.encamamiento = nextEnc;
        alert("Nota de enfermería registrada exitosamente.");
        renderHospitalizationDashboard();
      } catch (err) {
        console.error('[Encamamiento] Error guardando nota de enfermería:', err);
        alert(`❌ No se pudo guardar la nota de enfermería: ${err.message || err}`);
      }
    });

    renderNursingHistory(activeHosp);

  } else if (activeTab === 'signos') {
    // Pestaña Signos Vitales
    contentArea.innerHTML = `
      <div style="display: grid; grid-template-columns: 1.2fr 1fr; gap: 1.5rem; flex-wrap: wrap;">
        <!-- Formulario Signos Vitales -->
        <div class="glass-card" style="padding: 1.25rem;">
          <h3 style="margin-bottom: 10px; color: var(--accent-primary);">Tomar Nuevas Lecturas</h3>
          <form id="hosp-vitals-form" style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
            <div class="form-group">
              <label>Temperatura (°C)</label>
              <input type="number" step="0.1" id="h-temp" required placeholder="Ej. 36.5" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>
            <div class="form-group" style="display: flex; gap: 5px; flex-direction: row; align-items: flex-end;">
              <div style="flex: 1;">
                <label>P.A. Sistólica</label>
                <input type="number" id="h-bp-sys" required placeholder="120" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
              </div>
              <div style="flex: 1;">
                <label>P.A. Diastólica</label>
                <input type="number" id="h-bp-dia" required placeholder="80" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
              </div>
            </div>
            <div class="form-group">
              <label>Frec. Cardíaca (LPM)</label>
              <input type="number" id="h-hr" required placeholder="75" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>
            <div class="form-group">
              <label>Frec. Respiratoria (RPM)</label>
              <input type="number" id="h-rr" required placeholder="16" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>
            <div class="form-group">
              <label>Saturación Oxígeno (%)</label>
              <input type="number" id="h-ox" required placeholder="98" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>
            <div class="form-group">
              <label>Glucosa Capilar (mg/dL)</label>
              <input type="number" id="h-glu" placeholder="95" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>
            <div class="form-group">
              <label>Peso (kg)</label>
              <input type="number" step="0.1" id="h-weight" placeholder="70.5" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>
            <div class="form-group">
              <label>Talla / Estatura (m)</label>
              <input type="number" step="0.01" id="h-height" placeholder="1.70" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>
            <button type="submit" class="btn btn-success" style="grid-column: 1/-1; padding: 10px; margin-top: 5px;">💾 Registrar Signos Vitales</button>
          </form>
        </div>

        <!-- Historial de signos vitales -->
        <div class="glass-card" style="padding: 1.25rem; display: flex; flex-direction: column; gap: 10px; max-height: 450px; overflow-y: auto;">
          <h3 style="margin-bottom: 5px; color: var(--text-primary);">Mediciones de Signos Vitales</h3>
          <div id="hosp-vitals-history-table">
            <!-- Renderizado dinámico -->
          </div>
        </div>
      </div>
    `;

    // Cargar últimas lecturas si existen en el paciente
    const lastV = patient.vitalSigns && patient.vitalSigns.length > 0 ? patient.vitalSigns[0] : null;
    if (lastV) {
      document.getElementById('h-temp').value = lastV.temp || '';
      document.getElementById('h-bp-sys').value = lastV.bp_systolic || '';
      document.getElementById('h-bp-dia').value = lastV.bp_diastolic || '';
      document.getElementById('h-hr').value = lastV.heart_rate || '';
      document.getElementById('h-rr').value = lastV.resp_rate || '';
      document.getElementById('h-ox').value = lastV.oxygen || '';
      document.getElementById('h-glu').value = lastV.glucose || '';
      document.getElementById('h-weight').value = lastV.weight || '';
      document.getElementById('h-height').value = lastV.height || '';
    }

    // Bind vitals form submit
    document.getElementById('hosp-vitals-form').addEventListener('submit', async (e) => {
      e.preventDefault();
      const t = parseFloat(document.getElementById('h-temp').value);
      const sys = parseInt(document.getElementById('h-bp-sys').value);
      const dia = parseInt(document.getElementById('h-bp-dia').value);
      const hr = parseInt(document.getElementById('h-hr').value);
      const rr = parseInt(document.getElementById('h-rr').value);
      const ox = parseInt(document.getElementById('h-ox').value);
      const glu = document.getElementById('h-glu').value ? parseInt(document.getElementById('h-glu').value) : null;
      const w = document.getElementById('h-weight').value ? parseFloat(document.getElementById('h-weight').value) : null;
      const ht = document.getElementById('h-height').value ? parseFloat(document.getElementById('h-height').value) : null;

      let bmi = null;
      if (w && ht && ht > 0) {
        bmi = parseFloat((w / (ht * ht)).toFixed(2));
      }

      const vitalsObj = {
        date: new Date().toISOString(),
        temp: t,
        bp_systolic: sys,
        bp_diastolic: dia,
        heart_rate: hr,
        resp_rate: rr,
        oxygen: ox,
        glucose: glu,
        weight: w,
        height: ht,
        bmi: bmi
      };

      const liveState = getAppState();
      const targetPatient = (liveState.patients || []).find(p => p && p.id === patient.id);
      if (targetPatient) {
        targetPatient.vitalSigns = targetPatient.vitalSigns || [];
        targetPatient.vitalSigns.unshift(vitalsObj);
        targetPatient.updatedAt = new Date().toISOString();
        try {
          await savePatientToFirestore(targetPatient);
          saveAppState(liveState);
          alert("Signos vitales registrados exitosamente.");
          renderHospitalizationDashboard();
        } catch (err) {
          alert(`❌ Error al guardar signos vitales: ${err.message || err}`);
        }
      }
    });

    renderVitalsHistoryTable(patient);

  } else if (activeTab === 'cuenta') {
    // Pestaña Desglose de Gastos
    const daysIn = Math.max(1, Math.ceil((Date.now() - new Date(activeHosp.admissionDate).getTime()) / (1000 * 60 * 60 * 24)));
    const roomRate = getRoomRatePrice(activeHosp.roomRateId, state);
    const roomTotal = daysIn * roomRate;

    const medsTotal = (activeHosp.consumedMedicines || []).reduce((acc, m) => acc + (m.costo_calculado !== undefined ? parseFloat(m.costo_calculado) : (parseFloat(m.price) * parseInt(m.qty))), 0);
    const labsTotal = (activeHosp.consumedLabs || []).reduce((acc, l) => acc + parseFloat(l.price), 0);
    const imgsTotal = (activeHosp.consumedImaging || []).reduce((acc, i) => acc + parseFloat(i.price), 0);

    const grandTotal = roomTotal + medsTotal + labsTotal + imgsTotal;

    contentArea.innerHTML = `
      <div class="glass-card" style="padding: 1.5rem; border-top: 3px solid var(--accent-success);">
        <h3 style="margin-bottom: 1.25rem; color: var(--accent-success);">Pre-factura / Cuenta Acumulada</h3>
        
        <table style="width: 100%; border-collapse: collapse; margin-bottom: 1.5rem; font-size: 0.9rem;">
          <thead>
            <tr style="border-bottom: 2px solid var(--border-color); color: var(--text-muted); font-size: 0.85rem; text-align: left;">
              <th style="padding: 8px;">Concepto</th>
              <th style="padding: 8px; text-align: center;">Cantidad</th>
              <th style="padding: 8px; text-align: right;">Precio Unitario</th>
              <th style="padding: 8px; text-align: right;">Total</th>
            </tr>
          </thead>
          <tbody>
            <!-- Cargo de habitación -->
            <tr style="border-bottom: 1px solid var(--border-color);">
              <td style="padding: 10px 8px;">Hospitalización - Habitación / Cama (${activeHosp.roomName || 'General'})</td>
              <td style="padding: 10px 8px; text-align: center;">${daysIn} días</td>
              <td style="padding: 10px 8px; text-align: right;">Q${roomRate.toFixed(2)}</td>
              <td style="padding: 10px 8px; text-align: right; font-weight: bold;">Q${roomTotal.toFixed(2)}</td>
            </tr>

            <!-- Medicamentos despachados -->
            ${(activeHosp.consumedMedicines || []).map(m => {
              const displayQtyText = m.tipoPrescripcion === 'dosis' 
                ? `${m.cantidad_o_dosis} dosis`
                : (m.tipoPrescripcion === 'unidad' ? `${m.cantidad_o_dosis} uds` : `${m.qty} cajas`);
              const totalCost = m.costo_calculado !== undefined ? parseFloat(m.costo_calculado) : (parseFloat(m.price) * parseInt(m.qty));
              return `
                <tr style="border-bottom: 1px solid var(--border-color); font-size: 0.85rem; color: var(--text-muted);">
                  <td style="padding: 8px 8px 8px 20px;">💊 ${m.name} (${m.presentation || 'N/A'}) ${m.tipoPrescripcion ? `[${m.tipoPrescripcion === 'presentacion' ? 'Caja' : (m.tipoPrescripcion === 'unidad' ? 'Unidad' : 'Dosis')}]` : ''}</td>
                  <td style="padding: 8px; text-align: center;">${displayQtyText}</td>
                  <td style="padding: 8px; text-align: right;">Q${parseFloat(m.price).toFixed(2)}</td>
                  <td style="padding: 8px; text-align: right;">Q${totalCost.toFixed(2)}</td>
                </tr>
              `;
            }).join('')}
            ${medsTotal > 0 ? `
              <tr style="border-bottom: 1px solid var(--border-color); font-weight: 500;">
                <td colspan="3" style="padding: 10px 8px; text-align: right; color: var(--accent-primary);">Subtotal Medicación:</td>
                <td style="padding: 10px 8px; text-align: right; color: var(--accent-primary);">Q${medsTotal.toFixed(2)}</td>
              </tr>
            ` : ''}

            <!-- Laboratorios procesados -->
            ${(activeHosp.consumedLabs || []).map(l => `
              <tr style="border-bottom: 1px solid var(--border-color); font-size: 0.85rem; color: var(--text-muted);">
                <td style="padding: 8px 8px 8px 20px;">🔬 Examen: ${l.name}</td>
                <td style="padding: 8px; text-align: center;">1</td>
                <td style="padding: 8px; text-align: right;">Q${parseFloat(l.price).toFixed(2)}</td>
                <td style="padding: 8px; text-align: right;">Q${parseFloat(l.price).toFixed(2)}</td>
              </tr>
            `).join('')}
            ${labsTotal > 0 ? `
              <tr style="border-bottom: 1px solid var(--border-color); font-weight: 500;">
                <td colspan="3" style="padding: 10px 8px; text-align: right; color: var(--accent-secondary);">Subtotal Laboratorios:</td>
                <td style="padding: 10px 8px; text-align: right; color: var(--accent-secondary);">Q${labsTotal.toFixed(2)}</td>
              </tr>
            ` : ''}

            <!-- Imagenología procesada -->
            ${(activeHosp.consumedImaging || []).map(i => `
              <tr style="border-bottom: 1px solid var(--border-color); font-size: 0.85rem; color: var(--text-muted);">
                <td style="padding: 8px 8px 8px 20px;">🖼️ Estudio: ${i.name}</td>
                <td style="padding: 8px; text-align: center;">1</td>
                <td style="padding: 8px; text-align: right;">Q${parseFloat(i.price).toFixed(2)}</td>
                <td style="padding: 8px; text-align: right;">Q${parseFloat(i.price).toFixed(2)}</td>
              </tr>
            `).join('')}
            ${imgsTotal > 0 ? `
              <tr style="border-bottom: 1px solid var(--border-color); font-weight: 500;">
                <td colspan="3" style="padding: 10px 8px; text-align: right; color: var(--accent-success);">Subtotal Imagenología:</td>
                <td style="padding: 10px 8px; text-align: right; color: var(--accent-success);">Q${imgsTotal.toFixed(2)}</td>
              </tr>
            ` : ''}

            <!-- Fila del Total General -->
            <tr style="font-size: 1.15rem; font-weight: 800; border-top: 2px solid var(--border-color);">
              <td colspan="3" style="padding: 15px 8px; text-align: right; color: var(--text-primary);">Total Acumulado a la Fecha:</td>
              <td style="padding: 15px 8px; text-align: right; color: var(--accent-success);">Q${grandTotal.toFixed(2)}</td>
            </tr>
          </tbody>
        </table>
      </div>
    `;
  }
}

// Obtener o inicializar las 6 habitaciones estándar de encamamiento
export function getHospitalRooms(state) {
  const defaultRooms = [
    { id: 'hab-1', name: 'Habitación 1', price: 0 },
    { id: 'hab-2', name: 'Habitación 2', price: 0 },
    { id: 'hab-3', name: 'Habitación 3', price: 0 },
    { id: 'hab-4', name: 'Habitación 4', price: 0 },
    { id: 'hab-5', name: 'Habitación 5', price: 0 },
    { id: 'hab-6', name: 'Habitación 6', price: 0 }
  ];

  if (!state.roomRates || state.roomRates.length === 0) {
    state.roomRates = defaultRooms;
    saveAppState(state);
    return defaultRooms;
  }

  // Asegurar que las 6 habitaciones estándar existan en el estado
  defaultRooms.forEach(dr => {
    if (!state.roomRates.some(r => r.name && r.name.toLowerCase().trim() === dr.name.toLowerCase().trim())) {
      state.roomRates.push(dr);
    }
  });

  return state.roomRates;
}

// Renderizar formulario de ingreso hospitalario
export function renderAdmissionForm(targetPatientId = null, prefilledData = null) {
  const state = getAppState();
  const dashboardArea = document.getElementById('hosp-dashboard-area');
  if (!dashboardArea) return;

  dashboardArea.innerHTML = `
    <div class="glass-card" style="padding: 1.5rem; border-top: 3px solid var(--accent-primary);">
      <h3 style="margin-bottom: 1.25rem; color: var(--accent-primary); display: flex; align-items: center; gap: 8px;">
        <span>🛌</span> Registrar Ingreso Hospitalario (Encamamiento)
      </h3>
      <form id="hosp-admission-form" style="display: flex; flex-direction: column; gap: 15px;">
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 15px; flex-wrap: wrap;">
          <div class="form-group">
            <label>Paciente</label>
            <select id="adm-patient" required style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
              <!-- Se inyectan pacientes -->
            </select>
          </div>
          <div class="form-group">
            <label>Origen de Ingreso</label>
            <select id="adm-origin" required style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
              <option value="Emergencia">Emergencia</option>
              <option value="Consulta">Consulta Externa</option>
              <option value="Quirófano">Quirófano / Cirugía</option>
            </select>
          </div>
          <div class="form-group">
            <label>Médico Tratante / que ingresa</label>
            <select id="adm-doctor" required style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
              <!-- Se inyectan médicos -->
            </select>
          </div>
          <div class="form-group">
            <label>Habitación Asignada (6 Disponibles)</label>
            <select id="adm-room" required style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
              <!-- Se inyectan las 6 habitaciones con estado de ocupación -->
            </select>
          </div>
          <div class="form-group">
            <label>Familiar Responsable (Nombre Completo)</label>
            <input type="text" id="adm-fam-name" required placeholder="Ej. Lidia Xol" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
          </div>
          <div class="form-group">
            <label>Teléfono de Familiar Responsable</label>
            <input type="tel" id="adm-fam-phone" required placeholder="Ej. 5555-1234" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
          </div>
          <div class="form-group" style="grid-column: 1 / -1;">
            <label>Tipo de Dieta al Ingreso</label>
            <select id="adm-diet-type" required style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
              <option value="Dieta Libre / Normal">Dieta Libre / Normal</option>
              <option value="Dieta Blanda">Dieta Blanda</option>
              <option value="Dieta Líquida Clara">Dieta Líquida Clara</option>
              <option value="Dieta Líquida Completa">Dieta Líquida Completa</option>
              <option value="Dieta Hiposódica">Dieta Hiposódica</option>
              <option value="Dieta Diabética">Dieta Diabética</option>
              <option value="Dieta Blanda Química">Dieta Blanda Química</option>
              <option value="NPO (Nada por boca)">NPO (Nada por boca)</option>
              <option value="Dieta Especial">Dieta Especial</option>
            </select>
          </div>
        </div>

        <!-- Sección de Motivo de Consulta e Historia de la Enfermedad Actual -->
        <div class="form-group">
          <label style="color: var(--accent-primary); font-weight: bold;">Motivo de Consulta e Historia de la Enfermedad Actual</label>
          <textarea id="adm-chief-complaint" required rows="3" placeholder="Describa el motivo de consulta principal, tiempo de evolución, sintomatología y antecedentes relevantes para el ingreso..." style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); resize: vertical;"></textarea>
        </div>

        <!-- Diagnóstico Presuntivo de Ingreso -->
        <div class="form-group">
          <label style="color: var(--accent-primary); font-weight: bold;">Diagnóstico de Ingreso / Razón de Hospitalización</label>
          <input type="text" id="adm-reason" required placeholder="Ej. Neumonía adquirida en la comunidad / Colecistitis aguda / Apendicitis en estudio..." style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
        </div>

        <!-- Sección de Examen Físico al Ingreso -->
        <div class="form-group">
          <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
            <label style="color: var(--accent-secondary); font-weight: bold; margin: 0;">Examen Físico al Ingreso</label>
            <div style="display: flex; gap: 5px;">
              <button type="button" class="btn btn-secondary btn-small" id="btn-adm-phys-template" style="padding: 2px 8px; font-size: 0.72rem;">✨ Plantilla Estándar</button>
            </div>
          </div>
          <textarea id="adm-physical-exam" required rows="5" placeholder="Aspecto General: Estado general, nivel de conciencia, orientación...\nCabeza y Cuello: Normocéfalo, pupilas, mucosas, tiroides, adenopatías...\nTórax y Pulmones: Movimientos respiratorios, murmullo vesicular, ruidos agregados...\nCardiovascular: Ruidos cardíacos rítmicos, soplos...\nAbdomen: RHA presentes, blando, depresible, puntos dolorosos, visceromegalias...\nExtremidades: Simetría, tono, pulsos periféricos, edemas...\nNeurológico: Glasgow, funciones superiores, reflejos osteotendinosos..." style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); resize: vertical; font-size: 0.85rem; line-height: 1.4;"></textarea>
        </div>

        <!-- Sección de Órdenes Médicas Segmentadas -->
        <div style="border-top: 1px dashed var(--border-color); padding-top: 10px; margin-top: 5px; display: flex; flex-direction: column; gap: 12px;">
          <h4 style="color: var(--accent-secondary); margin-bottom: 0px; font-size: 0.95rem;">Órdenes Médicas al Ingreso</h4>
          
          <div class="form-group" style="margin-bottom: 0;">
            <label style="font-size: 0.85rem; color: var(--text-muted); margin-bottom: 4px;">1. Infusiones / Soluciones</label>
            <textarea id="adm-orders-infusions" placeholder="Escriba las indicaciones de soluciones intravenosas, goteo, etc..." rows="2" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); resize: vertical; font-size: 0.85rem;"></textarea>
          </div>

          <div class="form-group" style="margin-bottom: 0;">
            <label style="font-size: 0.85rem; color: var(--text-muted); margin-bottom: 4px;">2. Medicamentos</label>
            <textarea id="adm-orders-meds" placeholder="Escriba los medicamentos, dosis, vía de administración y frecuencia..." rows="2" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); resize: vertical; font-size: 0.85rem;"></textarea>
          </div>

          <div class="form-group" style="margin-bottom: 0;">
            <label style="font-size: 0.85rem; color: var(--text-muted); margin-bottom: 4px;">3. Laboratorios y Estudios</label>
            <textarea id="adm-orders-labs" placeholder="Escriba los exámenes de laboratorio y estudios diagnósticos solicitados..." rows="2" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); resize: vertical; font-size: 0.85rem;"></textarea>
          </div>
        </div>

        <!-- Sección de Indicaciones Especiales -->
        <div style="border-top: 1px dashed var(--border-color); padding-top: 10px; margin-top: 5px; margin-bottom: 5px;">
          <h4 style="color: var(--accent-secondary); margin-bottom: 8px; font-size: 0.95rem;">Indicaciones Especiales</h4>
          <div style="display: flex; flex-direction: column; gap: 8px; padding-left: 5px;">
            <label style="display: flex; align-items: center; gap: 10px; cursor: pointer; text-transform: none; color: var(--text-primary); font-size: 0.88rem;">
              <input type="checkbox" class="adm-special-ind" value="Plan Educacional" style="width: 16px; height: 16px; margin: 0; cursor: pointer;"> Plan Educacional
            </label>
            <label style="display: flex; align-items: center; gap: 10px; cursor: pointer; text-transform: none; color: var(--text-primary); font-size: 0.88rem;">
              <input type="checkbox" class="adm-special-ind" value="Curva de temperatura y P.A. cada 4 horas" style="width: 16px; height: 16px; margin: 0; cursor: pointer;"> Curva de temperatura y P.A. cada 4 horas
            </label>
            <label style="display: flex; align-items: center; gap: 10px; cursor: pointer; text-transform: none; color: var(--text-primary); font-size: 0.88rem;">
              <input type="checkbox" class="adm-special-ind" value="Canalización vía periférica" style="width: 16px; height: 16px; margin: 0; cursor: pointer;"> Canalización vía periférica
            </label>
            <label style="display: flex; align-items: center; gap: 10px; cursor: pointer; text-transform: none; color: var(--text-primary); font-size: 0.88rem;">
              <input type="checkbox" class="adm-special-ind" value="Cuidados del Paciente" style="width: 16px; height: 16px; margin: 0; cursor: pointer;"> Cuidados del Paciente
            </label>
            <label style="display: flex; align-items: center; gap: 10px; cursor: pointer; text-transform: none; color: var(--text-primary); font-size: 0.88rem;">
              <input type="checkbox" class="adm-special-ind" value="Reportar Cambios Stat" style="width: 16px; height: 16px; margin: 0; cursor: pointer;"> Reportar Cambios Stat
            </label>
          </div>
        </div>

        <!-- Sección de Signos Vitales -->
        <div style="border-top: 1px dashed var(--border-color); padding-top: 10px; margin-top: 5px;">
          <h4 style="color: var(--accent-secondary); margin-bottom: 10px;">Signos Vitales al Ingreso (Actualización Obligatoria)</h4>
          <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(130px, 1fr)); gap: 10px;">
            <div class="form-group">
              <label>Temperatura (°C)</label>
              <input type="number" step="0.1" id="adm-vit-temp" required placeholder="36.5" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>
            <div class="form-group">
              <label>P.A. Sistólica</label>
              <input type="number" id="adm-vit-bpsys" required placeholder="120" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>
            <div class="form-group">
              <label>P.A. Diastólica</label>
              <input type="number" id="adm-vit-bpdia" required placeholder="80" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>
            <div class="form-group">
              <label>F.C. (LPM)</label>
              <input type="number" id="adm-vit-hr" required placeholder="75" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>
            <div class="form-group">
              <label>F.R. (RPM)</label>
              <input type="number" id="adm-vit-rr" required placeholder="16" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>
            <div class="form-group">
              <label>SPO2 (%)</label>
              <input type="number" id="adm-vit-ox" required placeholder="98" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>
            <div class="form-group">
              <label>Glucosa (mg/dL)</label>
              <input type="number" id="adm-vit-glu" placeholder="95" style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary);">
            </div>
          </div>
        </div>

        <div style="display: flex; gap: 10px; justify-content: flex-end; margin-top: 10px;">
          <button type="button" class="btn btn-secondary" id="btn-cancel-admission">Cancelar</button>
          <button type="submit" class="btn btn-success">🛌 Completar Ingreso</button>
        </div>
      </form>
    </div>
  `;

  // Poblar pacientes dropdown
  const patientSelect = document.getElementById('adm-patient');
  if (patientSelect) {
    const activeHospIds = (state.encamamiento || []).filter(h => h.status === 'Activo').map(h => h.patientId);
    // Filtrar los pacientes que ya están hospitalizados
    const freePatients = state.patients.filter(p => !activeHospIds.includes(p.id));
    
    patientSelect.innerHTML = freePatients.map(p => `<option value="${p.id}" ${p.id === targetPatientId ? 'selected' : ''}>${p.name}</option>`).join('');
    if (freePatients.length === 0 && !targetPatientId) {
      patientSelect.innerHTML = '<option value="">-- No hay pacientes disponibles (Todos hospitalizados) --</option>';
    }
  }

  // Poblar médicos dropdown
  const doctorSelect = document.getElementById('adm-doctor');
  const doctors = state.users.filter(u => {
    const r = String(u.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
    return r === 'medico' || r === 'medico 1' || r === 'medico 2' || r === 'medico 3';
  });
  if (doctorSelect) {
    doctorSelect.innerHTML = doctors.map(d => `<option value="${d.id}">${d.name}</option>`).join('');
  }

  // Poblar habitaciones dropdown (6 habitaciones disponibles, normalizando acentos para evitar duplicados como Habitacion 1 vs Habitación 1)
  const roomSelect = document.getElementById('adm-room');
  const rooms = getHospitalRooms(state);
  const normRoom = (s) => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').trim();
  const activeHosps = (state.encamamiento || []).filter(h => h && h.status === 'Activo');
  const occupiedRoomNames = new Set(activeHosps.map(h => normRoom(h.roomName)));

  if (roomSelect) {
    roomSelect.innerHTML = rooms.map(r => {
      const isOccupied = occupiedRoomNames.has(normRoom(r.name));
      return `<option value="${r.id}" ${isOccupied ? 'disabled style="color:var(--text-muted); font-style:italic;"' : ''}>${r.name} ${isOccupied ? '(Ocupada ❌)' : '(Disponible 🟢)'}</option>`;
    }).join('');
  }

  // Bind Plantilla Estándar de Examen Físico
  const btnPhysTemplate = document.getElementById('btn-adm-phys-template');
  if (btnPhysTemplate) {
    btnPhysTemplate.addEventListener('click', () => {
      const template = `Aspecto General: Paciente consciente, orientado en tiempo, espacio y persona, normolíneo, estado general conservado.\nCabeza y Cuello: Normocéfalo, pupilas isocóricas fotorreactivas, escleras anictéricas, mucosas orales húmedas, cuello simétrico, sin adenopatías ni ingurgitación yugular.\nTórax y Pulmones: Simétrico, adecuada expansibilidad, campos pulmonares bien ventilados con murmullo vesicular presente bilateral, sin estertores ni sibilancias.\nCardiovascular: Ruidos cardíacos rítmicos y sincrónicos con el pulso periférico, sin soplos ni ruidos agregados.\nAbdomen: Blando, depresible, no doloroso a la palpación superficial ni profunda, ruidos hidroaéreos presentes normoactivos, sin visceromegalias ni signos de irritación peritoneal.\nExtremidades: Simétricas, eutróficas, pulsos periféricos distales presentes, llenado capilar < 2 segundos, sin edema ni cianosis.\nNeurológico: Escala de Glasgow 15/15, sin focalización motora ni sensitiva, reflejos osteotendinosos conservados.`;
      const physInput = document.getElementById('adm-physical-exam');
      if (physInput) {
        physInput.value = template;
      }
    });
  }

  // Pre-rellenar campos si se pasa prefilledData (ej. traslado desde Emergencias)
  if (prefilledData) {
    if (prefilledData.origin && document.getElementById('adm-origin')) {
      document.getElementById('adm-origin').value = prefilledData.origin;
    }
    if (prefilledData.chiefComplaint && document.getElementById('adm-chief-complaint')) {
      document.getElementById('adm-chief-complaint').value = prefilledData.chiefComplaint;
    } else if (prefilledData.reason && document.getElementById('adm-chief-complaint')) {
      document.getElementById('adm-chief-complaint').value = prefilledData.reason;
    }
    if (prefilledData.admissionReason && document.getElementById('adm-reason')) {
      document.getElementById('adm-reason').value = prefilledData.admissionReason;
    } else if (prefilledData.reason && document.getElementById('adm-reason')) {
      document.getElementById('adm-reason').value = prefilledData.reason.split('\n')[0];
    }
    if (prefilledData.physicalExam && document.getElementById('adm-physical-exam')) {
      document.getElementById('adm-physical-exam').value = prefilledData.physicalExam;
    }
    if (prefilledData.vitals) {
      const v = prefilledData.vitals;
      if (v.temp && document.getElementById('adm-vit-temp')) document.getElementById('adm-vit-temp').value = v.temp;
      if (v.bp_systolic && document.getElementById('adm-vit-bpsys')) document.getElementById('adm-vit-bpsys').value = v.bp_systolic;
      if (v.bp_diastolic && document.getElementById('adm-vit-bpdia')) document.getElementById('adm-vit-bpdia').value = v.bp_diastolic;
      if (v.heart_rate && document.getElementById('adm-vit-hr')) document.getElementById('adm-vit-hr').value = v.heart_rate;
      if (v.resp_rate && document.getElementById('adm-vit-rr')) document.getElementById('adm-vit-rr').value = v.resp_rate;
      if (v.oxygen && document.getElementById('adm-vit-ox')) document.getElementById('adm-vit-ox').value = v.oxygen;
      if (v.glucose && document.getElementById('adm-vit-glu')) document.getElementById('adm-vit-glu').value = v.glucose;
    }
    if (prefilledData.medsOrders && document.getElementById('adm-orders-meds')) {
      document.getElementById('adm-orders-meds').value = prefilledData.medsOrders;
    }
  }

  // Bind Form Cancel
  document.getElementById('btn-cancel-admission').addEventListener('click', () => {
    renderHospitalizationDashboard();
  });

  // Bind Form Submit
  document.getElementById('hosp-admission-form').addEventListener('submit', async (e) => {
    e.preventDefault();
    const pId = document.getElementById('adm-patient').value;
    if (!pId) {
      alert("Seleccione un paciente para el ingreso.");
      return;
    }

    const patientObj = state.patients.find(p => p.id === pId);
    const origin = document.getElementById('adm-origin').value;
    const docId = document.getElementById('adm-doctor').value;
    const docObj = state.users.find(u => u.id === docId);
    
    const roomEl = document.getElementById('adm-room');
    const roomRateId = roomEl.value;
    const roomName = roomEl.options[roomEl.selectedIndex].text.split(' (')[0];

    const famName = document.getElementById('adm-fam-name').value;
    const famPhone = document.getElementById('adm-fam-phone').value;
    const chiefComplaint = document.getElementById('adm-chief-complaint').value.trim();
    const reason = document.getElementById('adm-reason').value.trim();
    const physicalExam = document.getElementById('adm-physical-exam').value.trim();
    const dietType = document.getElementById('adm-diet-type').value.trim();
    
    const infusionsVal = document.getElementById('adm-orders-infusions').value.trim();
    const medsVal = document.getElementById('adm-orders-meds').value.trim();
    const labsVal = document.getElementById('adm-orders-labs').value.trim();
    
    const admissionOrders = `💉 Infusiones/Soluciones:\n${infusionsVal || 'Ninguna'}\n\n💊 Medicamentos:\n${medsVal || 'Ninguno'}\n\n🔬 Laboratorios/Estudios:\n${labsVal || 'Ninguno'}`;
    const specialIndications = Array.from(document.querySelectorAll('.adm-special-ind:checked')).map(cb => cb.value);

    // Tomar signos vitales al ingreso
    const t = parseFloat(document.getElementById('adm-vit-temp').value);
    const sys = parseInt(document.getElementById('adm-vit-bpsys').value);
    const dia = parseInt(document.getElementById('adm-vit-bpdia').value);
    const hr = parseInt(document.getElementById('adm-vit-hr').value);
    const rr = parseInt(document.getElementById('adm-vit-rr').value);
    const ox = parseInt(document.getElementById('adm-vit-ox').value);
    const glu = document.getElementById('adm-vit-glu').value ? parseInt(document.getElementById('adm-vit-glu').value) : null;

    const vitalsObj = {
      date: new Date().toISOString(),
      temp: t,
      bp_systolic: sys,
      bp_diastolic: dia,
      heart_rate: hr,
      resp_rate: rr,
      oxygen: ox,
      glucose: glu,
      weight: patientObj.weight || 70.0,
      height: patientObj.height || 1.70,
      bmi: patientObj.bmi || 24.2
    };

    // Crear expediente de Encamamiento
    const hospId = 'hosp-' + Date.now();
    const hospitalizationRecord = {
      id: hospId,
      patientId: pId,
      patientName: patientObj.name,
      origin: origin,
      doctorName: docObj ? docObj.name : 'Médico Tratante',
      doctorId: docObj ? docObj.id : null,
      roomRateId: roomRateId,
      roomName: roomName,
      responsibleFamilyName: famName,
      responsibleFamilyPhone: famPhone,
      chiefComplaint: chiefComplaint,
      admissionReason: reason,
      physicalExam: physicalExam,
      dietType: dietType,
      admissionOrders: admissionOrders,
      specialIndications: specialIndications,
      admissionDate: new Date().toISOString(),
      dischargeDate: null,
      status: 'Activo',
      initialVitals: vitalsObj,
      evolutions: [],
      nursingNotes: [],
      consumedMedicines: prefilledData && prefilledData.consumedMedicines ? prefilledData.consumedMedicines : [],
      consumedLabs: prefilledData && prefilledData.consumedLabs ? prefilledData.consumedLabs : [],
      consumedImaging: prefilledData && prefilledData.consumedImaging ? prefilledData.consumedImaging : []
    };

    const liveState = getAppState();
    const freshPatient = (liveState.patients || []).find(p => p && p.id === pId) || patientObj;
    const nextEnc = JSON.parse(JSON.stringify(liveState.encamamiento || []));
    nextEnc.unshift(hospitalizationRecord);

    try {
      await saveCatalogsAtomic({ encamamiento: nextEnc });
      liveState.encamamiento = nextEnc;
      if (freshPatient) {
        freshPatient.vitalSigns = freshPatient.vitalSigns || [];
        freshPatient.vitalSigns.unshift(vitalsObj);
        freshPatient.updatedAt = new Date().toISOString();
        await savePatientToFirestore(freshPatient);
      }
      forceBedsOverview = false;
      setActivePatientId(pId);
      alert(`✅ Ingreso hospitalario completado y guardado en la nube para ${freshPatient.name} en ${roomName}.`);
      renderEncamamiento(document.getElementById('module-container'));
    } catch (err) {
      console.error('[Encamamiento] Error guardando ingreso:', err);
      alert(`❌ No se pudo guardar el ingreso en la base de datos: ${err.message || err}`);
    }
  });
}

// 6. Renderizar formulario de Alta Médica y checkout
function renderDischargeForm(activeHosp, patient) {
  const state = getAppState();
  const currentUser = state.currentUser;

  // Validar que el usuario que da de alta sea el Médico Tratante asignado o Administrador / Médico 1
  const roleNorm = String(currentUser?.role || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  const isAdminOrMed1 = roleNorm.includes('admin') || roleNorm.includes('medico 1') || roleNorm.includes('medico_1') || roleNorm.includes('medico1') || currentUser?.id === 'Admin' || currentUser?.id === 'u-med-1';
  const normDoc = s => String(s || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\./g, '').replace(/\s+/g, ' ').trim();
  const isAssignedDoctor = (currentUser?.id && activeHosp.doctorId && currentUser.id === activeHosp.doctorId) || (normDoc(currentUser?.name) && normDoc(currentUser?.name) === normDoc(activeHosp.doctorName));

  if (!isAdminOrMed1 && !isAssignedDoctor) {
    alert(`❌ ACCESO DENEGADO:\nEl alta médica solo puede ser autorizada por el médico tratante asignado (${activeHosp.doctorName}) o por Administración.`);
    return;
  }

  const dashboardArea = document.getElementById('hosp-dashboard-area');
  if (!dashboardArea) return;

  const daysIn = Math.max(1, Math.ceil((Date.now() - new Date(activeHosp.admissionDate).getTime()) / (1000 * 60 * 60 * 24)));
  const roomRate = getRoomRatePrice(activeHosp.roomRateId, state);
  const roomTotal = daysIn * roomRate;

  const medsTotal = (activeHosp.consumedMedicines || []).reduce((acc, m) => acc + (m.costo_calculado !== undefined ? parseFloat(m.costo_calculado) : (parseFloat(m.price) * parseInt(m.qty))), 0);
  const labsTotal = (activeHosp.consumedLabs || []).reduce((acc, l) => acc + parseFloat(l.price), 0);
  const imgsTotal = (activeHosp.consumedImaging || []).reduce((acc, i) => acc + parseFloat(i.price), 0);

  const grandTotal = roomTotal + medsTotal + labsTotal + imgsTotal;

  dashboardArea.innerHTML = `
    <div class="glass-card" style="padding: 1.5rem; border-top: 3px solid var(--accent-danger);">
      <h3 style="color: var(--accent-danger); margin-bottom: 1.25rem;">Autorizar Alta Médica</h3>
      <p style="font-size: 0.9rem; color: var(--text-muted); line-height: 1.4; margin-bottom: 1.5rem;">
        Al guardar el alta, el estado de la hospitalización pasará a ser "Finalizado", la cama/habitación se liberará y todos los gastos acumulados se migrarán automáticamente a la **Facturación Final** del paciente en la Preconsulta.
      </p>

      <form id="hosp-discharge-form" style="display: flex; flex-direction: column; gap: 15px;">
        <div class="form-group">
          <label>Nota / Epicrisis de Egreso (Resumen de alta)</label>
          <textarea id="dis-epicrisis" required rows="4" placeholder="Escriba las conclusiones clínicas de la hospitalización, recomendaciones de egreso y medicación para el hogar..." style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); resize: vertical;"></textarea>
        </div>

        <div style="background: rgba(0,0,0,0.15); padding: 12px; border-radius: 4px; border: 1px solid var(--border-color); font-size: 0.9rem;">
          <h4 style="margin-bottom: 5px; color: var(--text-primary);">Detalle de Liquidación:</h4>
          <ul style="list-style: none; padding-left: 0; display: flex; flex-direction: column; gap: 4px;">
            <li>🏨 <strong>Hospitalización (${daysIn} días):</strong> Q${roomTotal.toFixed(2)}</li>
            ${medsTotal > 0 ? `<li>💊 <strong>Medicamentos de estancia:</strong> Q${medsTotal.toFixed(2)}</li>` : ''}
            ${labsTotal > 0 ? `<li>🔬 <strong>Exámenes de laboratorio:</strong> Q${labsTotal.toFixed(2)}</li>` : ''}
            ${imgsTotal > 0 ? `<li>🖼️ <strong>Estudios de imagenología:</strong> Q${imgsTotal.toFixed(2)}</li>` : ''}
            <li style="border-top: 1px dashed var(--border-color); padding-top: 8px; margin-top: 4px; font-size: 1.05rem; font-weight: bold; color: var(--accent-success);">
              💰 Total a Facturar en Caja: Q${grandTotal.toFixed(2)}
            </li>
          </ul>
        </div>

        <div style="display: flex; gap: 10px; justify-content: flex-end;">
          <button type="button" class="btn btn-secondary" id="btn-cancel-discharge">Volver al Dashboard</button>
          <button type="submit" class="btn btn-danger" style="background: var(--accent-danger); border: none;">💾 Procesar Alta y Liquidación</button>
        </div>
      </form>
    </div>
  `;

  // Cancel discharge
  document.getElementById('btn-cancel-discharge').addEventListener('click', () => {
    renderHospitalizationDashboard();
  });

  // Submit discharge (operando siempre sobre referencias frescas + persistencia atómica confirmada)
  const dischargeForm = document.getElementById('hosp-discharge-form');
  dischargeForm.addEventListener('submit', async (e) => {
    e.preventDefault();
    const epicrisisVal = document.getElementById('dis-epicrisis').value.trim();
    const submitBtn = dischargeForm.querySelector('button[type="submit"]');
    const origBtnText = submitBtn ? submitBtn.textContent : '';
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = '⏳ Guardando alta y liberando habitación...';
    }

    try {
      const liveState = getAppState();
      const nowIso = new Date().toISOString();
      const nextEncamamiento = JSON.parse(JSON.stringify(liveState.encamamiento || []));

      // Localizar SIEMPRE el registro fresco por ID en el estado actual (evita referencias huérfanas tras onSnapshot)
      const targetHosp = nextEncamamiento.find(h => h && h.id === activeHosp.id);
      if (!targetHosp) {
        throw new Error('No se encontró el registro de hospitalización en la base de datos actual.');
      }

      // 1. Marcar expediente como finalizado (y cerrar cualquier duplicado activo del mismo paciente)
      const dischargedByName = liveState.currentUser?.name || 'Médico Tratante';
      targetHosp.status = 'Finalizado';
      targetHosp.dischargeDate = nowIso;
      targetHosp.epicrisis = epicrisisVal;
      targetHosp.dischargedBy = dischargedByName;
      targetHosp.updatedAt = nowIso;

      nextEncamamiento.forEach(h => {
        if (h && h.id !== targetHosp.id && h.patientId === patient.id && h.status === 'Activo') {
          h.status = 'Finalizado';
          h.dischargeDate = nowIso;
          h.epicrisis = h.epicrisis || epicrisisVal;
          h.dischargedBy = dischargedByName;
          h.updatedAt = nowIso;
        }
      });

      // 2. Compilar listado de desglose de factura desde el registro fresco
      const details = [
        { description: `Hospitalización - Estancia (${daysIn} días a Q${roomRate}/día) - Hab. ${targetHosp.roomName}`, amount: roomTotal }
      ];

      if (targetHosp.consumedMedicines && targetHosp.consumedMedicines.length > 0) {
        targetHosp.consumedMedicines.forEach(m => {
          const amt = m.costo_calculado !== undefined ? parseFloat(m.costo_calculado) : (parseFloat(m.price) * parseInt(m.qty));
          const displayQty = m.tipoPrescripcion === 'dosis' 
            ? `${m.cantidad_o_dosis} dosis`
            : (m.tipoPrescripcion === 'unidad' ? `${m.cantidad_o_dosis} uds` : `${m.qty} cajas`);
          details.push({ description: `Hospitalización - Med: ${m.name} (Cant: ${displayQty})`, amount: amt });
        });
      }

      if (targetHosp.consumedLabs && targetHosp.consumedLabs.length > 0) {
        targetHosp.consumedLabs.forEach(l => {
          details.push({ description: `Hospitalización - Lab: ${l.name}`, amount: parseFloat(l.price) });
        });
      }

      if (targetHosp.consumedImaging && targetHosp.consumedImaging.length > 0) {
        targetHosp.consumedImaging.forEach(i => {
          details.push({ description: `Hospitalización - Imagen: ${i.name}`, amount: parseFloat(i.price) });
        });
      }

      // 3. Crear pre-factura pendiente y grabar el expediente completo en el historial permanente del paciente
      const newBill = {
        id: 'FAC-HOSP-' + Date.now(),
        date: nowIso,
        concept: `Hospitalización y Encamamiento - Alta Médica (Exp. ${targetHosp.id})`,
        details: details,
        diagnosis: targetHosp.admissionReason,
        total: grandTotal,
        status: 'Pendiente'
      };

      const patientObj = (liveState.patients || []).find(p => p && p.id === patient.id);
      if (patientObj) {
        patientObj.billingHistory = patientObj.billingHistory || [];
        const billExists = patientObj.billingHistory.some(b => b && b.concept && b.concept.includes(targetHosp.id));
        if (!billExists) {
          patientObj.billingHistory.unshift(newBill);
        }

        // Guardar copia permanente del episodio de hospitalización y epicrisis en el historial del paciente
        patientObj.hospitalizationHistory = patientObj.hospitalizationHistory || [];
        const histIdx = patientObj.hospitalizationHistory.findIndex(x => x && x.id === targetHosp.id);
        const historySummary = {
          id: targetHosp.id,
          roomName: targetHosp.roomName || 'Habitación',
          doctorName: targetHosp.doctorName || 'Médico Tratante',
          admissionDate: targetHosp.admissionDate,
          dischargeDate: nowIso,
          daysIn,
          admissionReason: targetHosp.admissionReason || '',
          epicrisis: epicrisisVal,
          dischargedBy: dischargedByName,
          evolutionsCount: (targetHosp.evolutions || []).length,
          nursingNotesCount: (targetHosp.nursingNotes || []).length,
          totalBilled: grandTotal,
          status: 'Finalizado'
        };
        if (histIdx >= 0) {
          patientObj.hospitalizationHistory[histIdx] = historySummary;
        } else {
          patientObj.hospitalizationHistory.unshift(historySummary);
        }
        patientObj.updatedAt = nowIso;
      }

      // 4. Confirmar escritura ATÓMICA en Firestore (encamamiento v2 + historial del paciente) ANTES de refrescar UI
      await saveCatalogsAtomic({ encamamiento: nextEncamamiento });
      liveState.encamamiento = nextEncamamiento;

      if (patientObj) {
        await savePatientToFirestore(patientObj);
      }

      forceBedsOverview = true;
      setActivePatientId(null);
      alert(`✅ Alta autorizada para ${patient.name}.\n\nLa ${targetHosp.roomName || 'habitación'} fue liberada permanentemente, el historial del paciente quedó guardado y la pre-factura por Q${grandTotal.toFixed(2)} fue enviada a Facturación.`);
      renderEncamamiento(document.getElementById('module-container'));
    } catch (err) {
      console.error('[Encamamiento] Error procesando Alta Médica:', err);
      alert(`❌ No se pudo completar el Alta Médica en la base de datos.\n\nDetalle técnico: ${err.message || err}\n\nVerifique su conexión e intente nuevamente.`);
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = origBtnText;
      }
    }
  });
}

// 7. Modales de selección de órdenes integradas (Meds, Labs, Imgs)
function showMedsOrderModal(patient) {
  const state = getAppState();
  const modal = document.getElementById('checklist-modal');
  if (!modal) return;

  const modalBody = document.getElementById('checklist-modal-body') || modal.querySelector('.modal-body');
  const modalHeader = modal.querySelector('.modal-header h2') || modal.querySelector('h2');
  if (!modalBody) return;

  if (modalHeader) modalHeader.textContent = "Recetar Medicamento - Encamamiento";

  hideChecklistDefaultElements(modal);

  // We set the modal width to be larger for the split view
  const modalContentEl = modal.querySelector('.modal-content');
  if (modalContentEl) {
    modalContentEl.style.maxWidth = '850px';
    modalContentEl.style.width = '95%';
  }

  // Construct a split layout
  modalBody.innerHTML = `
    <div style="display: grid; grid-template-columns: 1.1fr 0.9fr; gap: 20px; min-height: 380px; align-items: start;">
      <!-- Left Column: Search & List -->
      <div style="border-right: 1px solid var(--border-color); padding-right: 15px;">
        <div style="margin-bottom: 12px;">
          <label style="display: block; font-weight: bold; margin-bottom: 5px; font-size: 0.85rem;">Buscar Medicamento</label>
          <input type="text" id="hosp-med-search" placeholder="Escriba nombre o principio activo..." style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
        </div>
        <div id="hosp-meds-list-container" style="max-height: 280px; overflow-y: auto; display: flex; flex-direction: column; gap: 6px; padding-right: 5px;">
          <!-- Injected List -->
        </div>
      </div>

      <!-- Right Column: Prescription Form and Preview -->
      <div id="hosp-prescription-form-area" style="display: flex; flex-direction: column; gap: 12px;">
        <div style="text-align: center; color: var(--text-muted); padding: 4rem 1rem; font-style: italic; font-size: 0.9rem;">
          👈 Seleccione un medicamento del listado para configurar su prescripción.
        </div>
      </div>
    </div>
  `;

  let selectedMed = null;

  const updateFormArea = () => {
    const area = document.getElementById('hosp-prescription-form-area');
    if (!area) return;

    if (!selectedMed) {
      area.innerHTML = `
        <div style="text-align: center; color: var(--text-muted); padding: 4rem 1rem; font-style: italic; font-size: 0.9rem;">
          👈 Seleccione un medicamento del listado para configurar su prescripción.
        </div>
      `;
      return;
    }

    const m = enrichMedication(selectedMed);
    const stockFriendly = formatStockFriendly(m.stock, m.unidades_por_presentacion, m.presentation, m.unidad_dispensable);

    // Options for Prescription Type
    let typeOptions = `
      <option value="presentacion">Presentación Completa (${m.presentation || 'Caja'}) - Q${m.precio_presentacion.toFixed(2)}</option>
      <option value="unidad">Unidad Individual (${m.unidad_dispensable || 'Tableta'}) - Q${m.precio_unitario.toFixed(2)} c/u</option>
    `;

    if (m.es_fraccionable) {
      typeOptions += `
        <option value="dosis">Dosis Específica (${m.unidad_medida_dosis})</option>
      `;
    }

    area.innerHTML = `
      <div style="background: rgba(255,255,255,0.01); border: 1px solid var(--border-color); border-radius: 6px; padding: 12px; font-size: 0.85rem;">
        <h4 style="margin: 0 0 10px 0; color: var(--accent-primary); font-size: 0.92rem;">${m.name}</h4>
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 10px; opacity: 0.8; font-size: 0.78rem;">
          <div>📦 Lote: <strong>${m.lote || 'N/A'}</strong></div>
          <div>🩺 Stock: <strong>${stockFriendly}</strong></div>
          <div>📑 Unidades/${m.presentation || 'Caja'}: <strong>${m.unidades_por_presentacion} uds</strong></div>
          <div>📏 Dosis/${m.presentation || 'Caja'}: <strong>${m.dosis_total_presentacion} ${m.unidad_medida_dosis}</strong></div>
        </div>

        <div class="form-group" style="margin-bottom: 10px;">
          <label style="display: block; font-weight: bold; margin-bottom: 3px; font-size: 0.8rem;">Tipo de Despacho</label>
          <select id="presc-type-select" style="width: 100%; padding: 6px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); outline: none;">
            ${typeOptions}
          </select>
        </div>

        <div id="presc-conditional-container" style="margin-bottom: 10px;">
          <!-- Injected fields -->
        </div>

        <div class="form-group" style="margin-bottom: 10px;">
          <label style="display: block; font-weight: bold; margin-bottom: 3px; font-size: 0.8rem;">Frecuencia y Duración (Dosificación)</label>
          <input type="text" id="presc-dose-text" placeholder="Ej. Tomar 1 tableta cada 8 horas por 5 días" style="width: 100%; padding: 6px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
        </div>

        <div style="background: rgba(0, 242, 254, 0.05); border: 1px solid rgba(0, 242, 254, 0.15); border-radius: 6px; padding: 10px; display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px;">
          <span style="font-weight: 500; font-size: 0.8rem; color: var(--accent-primary);">Costo Calculado (Pre-factura):</span>
          <strong id="presc-cost-preview" style="font-size: 1.1rem; color: var(--accent-primary);">Q0.00</strong>
        </div>

        <button type="button" class="btn btn-success" id="btn-save-hosp-presc" style="width: 100%; padding: 8px; font-weight: bold;">💾 Agregar Medicación</button>
      </div>
    `;

    const typeSelect = document.getElementById('presc-type-select');
    const condContainer = document.getElementById('presc-conditional-container');
    const costPreview = document.getElementById('presc-cost-preview');
    const saveBtn = document.getElementById('btn-save-hosp-presc');

    const updateConditionalFields = () => {
      const type = typeSelect.value;
      if (type === 'presentacion') {
        const availableCajas = Math.floor(m.stock / m.unidades_por_presentacion);
        condContainer.innerHTML = `
          <label style="display: block; font-weight: bold; margin-bottom: 3px; font-size: 0.8rem;">Cantidad (Presentación Completa)</label>
          <input type="number" id="presc-qty-val" value="1" min="1" max="${availableCajas || 1}" style="width: 100%; padding: 6px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
        `;
      } else if (type === 'unidad') {
        condContainer.innerHTML = `
          <label style="display: block; font-weight: bold; margin-bottom: 3px; font-size: 0.8rem;">Cantidad (Unidades Individuales)</label>
          <input type="number" id="presc-qty-val" value="1" min="1" max="${m.stock}" style="width: 100%; padding: 6px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
        `;
      } else if (type === 'dosis') {
        condContainer.innerHTML = `
          <label style="display: block; font-weight: bold; margin-bottom: 3px; font-size: 0.8rem;">Dosis Específica Prescrita (${m.unidad_medida_dosis})</label>
          <input type="number" id="presc-qty-val" value="" min="0.1" max="${m.stock}" step="any" placeholder="Dosis (Máx: ${m.stock} ${m.unidad_medida_dosis})" style="width: 100%; padding: 6px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
        `;
      }

      // Event listener for cost updates
      const qtyInput = document.getElementById('presc-qty-val');
      const recalcCost = () => {
        const type = typeSelect.value;
        const val = parseFloat(qtyInput.value) || 0;
        let cost = 0;

        if (type === 'presentacion') {
          cost = val * m.precio_presentacion;
        } else if (type === 'unidad') {
          cost = val * m.precio_unitario;
        } else if (type === 'dosis') {
          cost = val * (m.precio_presentacion / m.dosis_total_presentacion);
        }

        costPreview.textContent = `Q${cost.toFixed(2)}`;
      };

      qtyInput.addEventListener('input', recalcCost);
      recalcCost();
    };

    typeSelect.addEventListener('change', updateConditionalFields);
    updateConditionalFields();

    saveBtn.onclick = () => {
      const type = typeSelect.value;
      const valInput = document.getElementById('presc-qty-val');
      const val = parseFloat(valInput.value);
      const doseText = document.getElementById('presc-dose-text').value.trim() || 'Según indicación';

      if (!val || val <= 0) {
        alert("Por favor ingrese una cantidad o dosis válida.");
        return;
      }

      // Validation bounds
      if (type === 'presentacion') {
        const unitsNeeded = val * m.unidades_por_presentacion;
        if (unitsNeeded > m.stock) {
          const availableCajas = Math.floor(m.stock / m.unidades_por_presentacion);
          alert(`No hay suficiente stock. Stock disponible: ${availableCajas} cajas (${m.stock} unidades).`);
          return;
        }
      } else if (type === 'unidad') {
        if (val > m.stock) {
          alert(`No hay suficiente stock. Stock disponible: ${m.stock} unidades.`);
          return;
        }
      } else if (type === 'dosis') {
        if (val > m.stock) {
          alert(`No hay suficiente stock en volumen/dosis. Stock disponible: ${m.stock} unidades/ml.`);
          return;
        }
      }

      // Compute final cost
      let finalCost = 0;
      let qtyToRecord = 1;
      let displayPresentation = m.presentation || 'N/A';

      if (type === 'presentacion') {
        finalCost = val * m.precio_presentacion;
        qtyToRecord = val * m.unidades_por_presentacion;
      } else if (type === 'unidad') {
        finalCost = val * m.precio_unitario;
        qtyToRecord = val;
        displayPresentation = `Unidad (${m.presentation || 'N/A'})`;
      } else if (type === 'dosis') {
        finalCost = val * (m.precio_presentacion / m.dosis_total_presentacion);
        qtyToRecord = val;
        displayPresentation = `Dosis fracc. (${m.presentation || 'N/A'})`;
      }

      const prescriptionItem = {
        id: m.id,
        name: m.name,
        presentation: displayPresentation,
        price: finalCost / (qtyToRecord || 1), // Calculated price unit
        qty: qtyToRecord,
        dosage: `${doseText} (${type === 'presentacion' ? `${val} ${m.presentation || 'caja'}(s)` : (type === 'unidad' ? `${val} ${m.unidad_dispensable || 'unidad'}(s)` : `${val} ${m.unidad_medida_dosis}`)})`,
        tipoPrescripcion: type,
        cantidad_o_dosis: val,
        costo_calculado: finalCost,
        fecha_hora: new Date().toISOString(),
        medico_id: state.currentUser?.id || 'u-1',
        estado_cobro: 'Pendiente'
      };

      tempMeds.push(prescriptionItem);
      alert(`Agregado a la orden: ${m.name} (${type === 'presentacion' ? `${val} cajas` : (type === 'unidad' ? `${val} uds` : `${val} ${m.unidad_medida_dosis}`)})`);
      renderTempOrdersList();
      
      // Clear selection
      selectedMed = null;
      updateFormArea();
    };
  };

  const filterContainer = () => {
    const q = document.getElementById('hosp-med-search').value.toLowerCase();
    const medsList = state.medications || [];
    const container = document.getElementById('hosp-meds-list-container');
    if (!container) return;

    container.innerHTML = medsList.filter(m => m.name.toLowerCase().includes(q) || (m.generic && m.generic.toLowerCase().includes(q)))
      .map(m => {
        return `
          <div class="hosp-med-item-card" data-id="${m.id}" style="
            display: flex; 
            justify-content: space-between; 
            align-items: center; 
            padding: 8px 10px; 
            background: rgba(255,255,255,0.02); 
            border-radius: 4px; 
            border: 1px solid var(--border-color); 
            font-size: 0.82rem;
            cursor: pointer;
            transition: all 0.2s;
          ">
            <div>
              <strong>${m.name}</strong> (${m.presentation || 'N/A'})<br>
              <span style="font-size: 0.72rem; color: var(--text-muted);">Stock: ${m.stock} | Precio: Q${parseFloat(m.price).toFixed(2)}</span>
            </div>
            <span style="font-size: 1.1rem; color: var(--accent-primary); font-weight: bold;">➔</span>
          </div>
        `;
      }).join('');

    // Bind selection clicks
    container.querySelectorAll('.hosp-med-item-card').forEach(card => {
      card.addEventListener('click', (e) => {
        const cardEl = e.currentTarget;
        const id = cardEl.getAttribute('data-id');
        selectedMed = medsList.find(x => x.id === id);

        // Highlight active card
        container.querySelectorAll('.hosp-med-item-card').forEach(c => {
          c.style.background = 'rgba(255,255,255,0.02)';
          c.style.borderColor = 'var(--border-color)';
        });
        cardEl.style.background = 'rgba(0, 242, 254, 0.05)';
        cardEl.style.borderColor = 'var(--accent-primary)';

        updateFormArea();
      });
    });
  };

  document.getElementById('hosp-med-search').addEventListener('input', filterContainer);
  filterContainer();
}

function showLabsOrderModal() {
  const state = getAppState();
  const modal = document.getElementById('checklist-modal');
  if (!modal) return;

  const modalBody = document.getElementById('checklist-modal-body') || modal.querySelector('.modal-body');
  const modalHeader = modal.querySelector('.modal-header h2') || modal.querySelector('h2');
  if (!modalBody) return;

  if (modalHeader) modalHeader.textContent = "Exámenes de Laboratorio Clínico";

  hideChecklistDefaultElements(modal);

  modalBody.innerHTML = `
    <div style="margin-bottom: 10px;">
      <input type="text" id="hosp-lab-search" placeholder="Buscar examen..." style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
    </div>
    <div id="hosp-labs-list-container" style="max-height: 300px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px;">
      <!-- Se inyecta laboratorio -->
    </div>
  `;

  modal.style.display = 'flex';

  const filterContainer = () => {
    const q = document.getElementById('hosp-lab-search').value.toLowerCase();
    const labsList = state.laboratoryTests || [];
    const container = document.getElementById('hosp-labs-list-container');
    if (!container) return;

    container.innerHTML = labsList.filter(l => l.name.toLowerCase().includes(q) || (l.category && l.category.toLowerCase().includes(q)))
      .map(l => `
        <div style="display: flex; justify-content: space-between; align-items: center; padding: 10px; background: rgba(255,255,255,0.02); border-radius: 4px; border: 1px solid var(--border-color); font-size: 0.85rem;">
          <div>
            <strong>${l.name}</strong><br>
            <span style="font-size: 0.75rem; color: var(--text-muted);">Categoría: ${l.category || 'General'} | Precio: Q${parseFloat(l.price).toFixed(2)}</span>
          </div>
          <button class="btn btn-success btn-small btn-add-lab-hosp" data-id="${l.id}">Agregar</button>
        </div>
      `).join('');

    container.querySelectorAll('.btn-add-lab-hosp').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const id = e.target.getAttribute('data-id');
        const l = labsList.find(x => x.id === id);

        tempLabs.push({
          id: l.id,
          name: l.name,
          price: parseFloat(l.price)
        });

        alert(`Agregado: ${l.name}`);
        renderTempOrdersList();
      });
    });
  };

  document.getElementById('hosp-lab-search').addEventListener('input', filterContainer);
  filterContainer();
}

function showImgsOrderModal() {
  const state = getAppState();
  const modal = document.getElementById('checklist-modal');
  if (!modal) return;

  const modalBody = document.getElementById('checklist-modal-body') || modal.querySelector('.modal-body');
  const modalHeader = modal.querySelector('.modal-header h2') || modal.querySelector('h2');
  if (!modalBody) return;

  if (modalHeader) modalHeader.textContent = "Estudios de Imagenología Diagnóstica";

  hideChecklistDefaultElements(modal);

  modalBody.innerHTML = `
    <div style="margin-bottom: 10px;">
      <input type="text" id="hosp-img-search" placeholder="Buscar estudio..." style="width: 100%; padding: 8px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
    </div>
    <div id="hosp-imgs-list-container" style="max-height: 300px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px;">
      <!-- Se inyecta imagenologia -->
    </div>
  `;

  modal.style.display = 'flex';

  const filterContainer = () => {
    const q = document.getElementById('hosp-img-search').value.toLowerCase();
    const imgsList = state.imagingStudies || [];
    const container = document.getElementById('hosp-imgs-list-container');
    if (!container) return;

    container.innerHTML = imgsList.filter(i => i.name.toLowerCase().includes(q) || (i.category && i.category.toLowerCase().includes(q)))
      .map(i => `
        <div style="display: flex; justify-content: space-between; align-items: center; padding: 10px; background: rgba(255,255,255,0.02); border-radius: 4px; border: 1px solid var(--border-color); font-size: 0.85rem;">
          <div>
            <strong>${i.name}</strong><br>
            <span style="font-size: 0.75rem; color: var(--text-muted);">Categoría: ${i.category || 'General'} | Precio: Q${parseFloat(i.price).toFixed(2)}</span>
          </div>
          <button class="btn btn-success btn-small btn-add-img-hosp" data-id="${i.id}">Agregar</button>
        </div>
      `).join('');

    container.querySelectorAll('.btn-add-img-hosp').forEach(btn => {
      btn.addEventListener('click', (e) => {
        const id = e.target.getAttribute('data-id');
        const img = imgsList.find(x => x.id === id);

        tempImgs.push({
          id: img.id,
          name: img.name,
          price: parseFloat(img.price)
        });

        alert(`Agregado: ${img.name}`);
        renderTempOrdersList();
      });
    });
  };

  document.getElementById('hosp-img-search').addEventListener('input', filterContainer);
  filterContainer();
}

// 8. Helpers para renderizado interno de listas en el dashboard
function renderTempOrdersList() {
  const container = document.getElementById('hosp-temp-orders-list');
  if (!container) return;

  if (tempMeds.length === 0 && tempLabs.length === 0 && tempImgs.length === 0) {
    container.innerHTML = 'Ninguna orden integrada agregada para esta evolución.';
    return;
  }

  container.innerHTML = `
    <ul style="list-style: square; padding-left: 15px; margin: 0; display: flex; flex-direction: column; gap: 4px;">
      ${tempMeds.map(m => `<li>💊 <strong>Med:</strong> ${m.name} (Cant: ${m.qty}, Dosis: ${m.dosage}) <span style="color: #f43f5e; cursor:pointer;" onclick="window.removeTempHospOrder('med', '${m.id}')">❌</span></li>`).join('')}
      ${tempLabs.map(l => `<li>🔬 <strong>Lab:</strong> ${l.name} (Q${parseFloat(l.price).toFixed(2)}) <span style="color: #f43f5e; cursor:pointer;" onclick="window.removeTempHospOrder('lab', '${l.id}')">❌</span></li>`).join('')}
      ${tempImgs.map(i => `<li>🖼️ <strong>Imagen:</strong> ${i.name} (Q${parseFloat(i.price).toFixed(2)}) <span style="color: #f43f5e; cursor:pointer;" onclick="window.removeTempHospOrder('img', '${i.id}')">❌</span></li>`).join('')}
    </ul>
  `;

  // Bind removal global function for easier reference inside inline elements
  window.removeTempHospOrder = (type, id) => {
    if (type === 'med') tempMeds = tempMeds.filter(m => m.id !== id);
    else if (type === 'lab') tempLabs = tempLabs.filter(l => l.id !== id);
    else if (type === 'img') tempImgs = tempImgs.filter(i => i.id !== id);
    renderTempOrdersList();
  };
}

function renderEvolutionsHistory(activeHosp) {
  const container = document.getElementById('hosp-evolutions-history-list');
  if (!container) return;

  const evos = activeHosp.evolutions || [];
  if (evos.length === 0) {
    container.innerHTML = '<div style="text-align: center; color: var(--text-muted); font-size: 0.85rem; padding: 20px 0;">No se registran evoluciones médicas todavía.</div>';
    return;
  }

  container.innerHTML = evos.slice().reverse().map(e => {
    const formattedDate = new Date(e.date).toLocaleString('es-GT');
    return `
      <div style="background: rgba(255,255,255,0.02); padding: 10px 12px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); border-left: 3px solid var(--accent-primary);">
        <div style="font-size: 0.72rem; color: var(--accent-primary); font-weight: bold; margin-bottom: 4px;">📅 ${formattedDate} | Dr. ${e.doctorName}</div>
        <p style="font-size: 0.85rem; color: var(--text-muted); white-space: pre-wrap; line-height: 1.4; margin: 0 0 8px 0;">${e.note}</p>
        
        ${e.dietType ? `
          <div style="font-size: 0.75rem; background: rgba(0, 242, 254, 0.04); border: 1px solid rgba(0, 242, 254, 0.15); padding: 5px 8px; border-radius: 4px; margin-bottom: 6px; color: var(--accent-primary); display: inline-block;">
            🥦 Dieta indicada: <strong>${e.dietType}</strong>
          </div>
        ` : ''}

        <!-- Detalles de recetas/laboratorio ordenados -->
        ${e.medications && e.medications.length > 0 ? `
          <div style="font-size: 0.75rem; background: rgba(0,0,0,0.1); padding: 6px; border-radius: 4px; margin-top: 4px;">
            <strong>💊 Medicamentos:</strong>
            ${e.medications.map(m => `<br>• ${m.name} - Cant: ${m.qty} - Dosis: ${m.dosage}`).join('')}
          </div>
        ` : ''}

        ${e.laboratoryTests && e.laboratoryTests.length > 0 ? `
          <div style="font-size: 0.75rem; background: rgba(0,0,0,0.1); padding: 6px; border-radius: 4px; margin-top: 4px;">
            <strong>🔬 Laboratorios indicados:</strong> ${e.laboratoryTests.map(l => l.name).join(', ')}
          </div>
        ` : ''}

        ${e.imagingStudies && e.imagingStudies.length > 0 ? `
          <div style="font-size: 0.75rem; background: rgba(0,0,0,0.1); padding: 6px; border-radius: 4px; margin-top: 4px;">
            <strong>🖼️ Estudios de imagenología:</strong> ${e.imagingStudies.map(i => i.name).join(', ')}
          </div>
        ` : ''}
      </div>
    `;
  }).join('');
}

function renderNursingHistory(activeHosp) {
  const container = document.getElementById('hosp-nursing-history-list');
  if (!container) return;

  const notes = activeHosp.nursingNotes || [];
  if (notes.length === 0) {
    container.innerHTML = '<div style="text-align: center; color: var(--text-muted); font-size: 0.85rem; padding: 20px 0;">No se registran notas de enfermería todavía.</div>';
    return;
  }

  container.innerHTML = notes.slice().reverse().map(n => {
    const formattedDate = new Date(n.date).toLocaleString('es-GT');
    return `
      <div style="background: rgba(255,255,255,0.02); padding: 10px 12px; border-radius: var(--radius-sm); border: 1px solid var(--border-color); border-left: 3px solid var(--accent-success);">
        <div style="font-size: 0.72rem; color: var(--accent-success); font-weight: bold; margin-bottom: 4px;">📅 ${formattedDate} | Enf. ${n.nurseName}</div>
        <p style="font-size: 0.85rem; color: var(--text-muted); white-space: pre-wrap; line-height: 1.4; margin: 0;">${n.note}</p>
      </div>
    `;
  }).join('');
}

function renderVitalsHistoryTable(patient) {
  const container = document.getElementById('hosp-vitals-history-table');
  if (!container) return;

  const vitals = patient.vitalSigns || [];
  if (vitals.length === 0) {
    container.innerHTML = '<div style="text-align: center; color: var(--text-muted); font-size: 0.85rem; padding: 20px 0;">No se registran signos vitales.</div>';
    return;
  }

  container.innerHTML = `
    <table style="width: 100%; border-collapse: collapse; font-size: 0.8rem;">
      <thead>
        <tr style="border-bottom: 2px solid var(--border-color); color: var(--text-muted); font-weight: bold; text-align: left;">
          <th style="padding: 6px;">Fecha</th>
          <th style="padding: 6px;">T(°C)</th>
          <th style="padding: 6px;">P.A.</th>
          <th style="padding: 6px;">F.C.</th>
          <th style="padding: 6px;">SPO2</th>
          <th style="padding: 6px;">Glucosa</th>
        </tr>
      </thead>
      <tbody>
        ${vitals.slice(0, 10).map(v => `
          <tr style="border-bottom: 1px solid var(--border-color);">
            <td style="padding: 8px 6px;">${new Date(v.date).toLocaleDateString()} ${new Date(v.date).toLocaleTimeString('es-GT', {hour: '2-digit', minute:'2-digit'})}</td>
            <td style="padding: 8px 6px; font-weight:500;">${v.temp}°C</td>
            <td style="padding: 8px 6px;">${v.bp_systolic || '-'}/${v.bp_diastolic || '-'}</td>
            <td style="padding: 8px 6px;">${v.heart_rate || '-'} bpm</td>
            <td style="padding: 8px 6px; color:var(--accent-primary); font-weight:500;">${v.oxygen || '-'}%</td>
            <td style="padding: 8px 6px;">${v.glucose || '-'} mg/dL</td>
          </tr>
        `).join('')}
      </tbody>
    </table>
  `;
}

// 9. Funciones de ayuda matemática y búsquedas
function getRoomRatePrice(rateId, state) {
  return 0.00;
}

// 10. Función para impresión de la Hoja de Hospitalización (Expediente Clínico de Encamamiento)
export function printHospitalizationRecord(hosp, patient) {
  showAdmissionReportsModal(hosp, patient, 'encamamiento');
}


function hideChecklistDefaultElements(modal) {
  if (!modal) return;

  const defaultSearch = document.getElementById('checklist-search-input');
  if (defaultSearch) defaultSearch.style.display = 'none';

  const rightSide = modal.querySelector('.checklist-right-side');
  if (rightSide) rightSide.style.display = 'none';

  const layout = modal.querySelector('.checklist-modal-layout');
  if (layout) {
    layout.style.gridTemplateColumns = '1fr';
  }

  const leftSide = modal.querySelector('.checklist-left-side');
  if (leftSide) {
    leftSide.style.borderRight = 'none';
    leftSide.style.paddingRight = '0';
  }

  const btnSubmit = document.getElementById('btn-submit-checklist');
  if (btnSubmit) btnSubmit.style.display = 'none';

  const btnCancel = document.getElementById('btn-cancel-checklist');
  if (btnCancel) {
    btnCancel.textContent = 'Cerrar y Regresar';
  }

  // Bind close buttons to restore and close
  const btnClose = document.getElementById('btn-close-checklist');
  if (btnClose) {
    btnClose.onclick = () => {
      restoreChecklistModal();
      modal.style.display = 'none';
    };
  }

  if (btnCancel) {
    btnCancel.onclick = () => {
      restoreChecklistModal();
      modal.style.display = 'none';
    };
  }
}

function restoreChecklistModal() {
  const modal = document.getElementById('checklist-modal');
  if (!modal) return;

  const defaultSearch = document.getElementById('checklist-search-input');
  if (defaultSearch) defaultSearch.style.display = 'block';

  const rightSide = modal.querySelector('.checklist-right-side');
  if (rightSide) rightSide.style.display = 'flex';

  const layout = modal.querySelector('.checklist-modal-layout');
  if (layout) {
    layout.style.gridTemplateColumns = '1.3fr 0.7fr';
  }

  const leftSide = modal.querySelector('.checklist-left-side');
  if (leftSide) {
    leftSide.style.borderRight = '1px solid var(--border-color)';
    leftSide.style.paddingRight = '20px';
  }

  const btnSubmit = document.getElementById('btn-submit-checklist');
  if (btnSubmit) btnSubmit.style.display = 'inline-block';

  const btnCancel = document.getElementById('btn-cancel-checklist');
  if (btnCancel) {
    btnCancel.textContent = 'Cancelar';
  }

  // Restore default close button bindings
  const btnClose = document.getElementById('btn-close-checklist');
  if (btnClose) {
    btnClose.onclick = () => { modal.style.display = 'none'; };
  }
  if (btnCancel) {
    btnCancel.onclick = () => { modal.style.display = 'none'; };
  }
}
