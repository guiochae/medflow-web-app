import { getAppState, saveAppState, saveToFirestore, saveCatalogDirectly, saveCatalogsAtomic, backfillEmployeeCodes, removeFromFirestore, purgeAndSanitizePayrolls, reconcileAndRecoverLiquidaciones, isEmployeeResignedOrLiquidated, parsePayrollMonth, isPermanentlyExcludedEmployeeCode } from '../main.js';
import { simulateOnPurchaseCreated, simulateOnPayrollGenerated } from '../utils/cloud_functions.js';
import { notifyEmployeeWelcome } from '../utils/whatsapp.js';
import { renderRrhhAsistencia } from './attendanceManager.js';
import { renderRrhhReportes } from './attendanceReports.js';
import { renderReportesTab } from './reportesAdmin.js';
import { renderRrhhEnfermeria, syncEmployeeWithNursingRosters, isActiveRosterNurse } from './enfermeriaDepartment.js';
import { detectSingleFaceAndDescriptor, captureCompressedFaceThumbnail, loadFaceModels } from '../utils/faceAttendance.js';
import { db, saveStateToLocalCache, savePatientToFirestore } from '../firebase.js';
import { doc, setDoc, deleteDoc } from 'firebase/firestore';
import * as XLSX from 'xlsx';
import logoUrl from '../assets/logo.jpg';
import { openDocumentViewerModal as openLabDocumentViewerModal } from './laboratorio.js';
import { syncPatientBilling } from './preconsulta.js';
import { ensureKardexPEPS, consumeStockPEPS } from './farmacia.js';

let activeAdminTab = 'caja'; // 'caja', 'contabilidad', 'compras', 'rrhh'
let activeCajaSubTab = 'cobros'; // 'cobros', 'cxp', 'nominas'
let activeContabilidadSubTab = 'diario'; // 'diario', 'impuestos'
let activeRrhhSubTab = 'empleados'; // 'empleados', 'asistencia', 'reportes', 'nomina'
let activeRrhhReportSubTab = 'diario'; // 'diario', 'mensual', 'anual', 'empleado'
let activeNominaSubTab = 'planilla'; // 'planilla', 'anticipos', 'liquidaciones'
let anticipoFilterMonth = 'todos';
let editingEmployeeId = null;
const curMonthNames = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
const nowInit = new Date();
let selectedPayrollMonth = `${curMonthNames[nowInit.getMonth()]} ${nowInit.getFullYear()}`;

// Variables temporales para el creador de compras
let tempPurchaseItems = [];

// Pre-selección de paciente para caja (útil al redireccionar)
let preSelectedPatientId = null;

export function setPreSelectedPatient(patientId) {
  preSelectedPatientId = patientId;
  activeAdminTab = 'caja';
  activeCajaSubTab = 'cobros';
}

export function renderAdministracion(container) {
  const state = getAppState();
  const currentUser = state.currentUser;

  // 1. Validar Control de Acceso (RBAC Granular)
  const roleLower = String(currentUser && currentUser.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const nameLower = String(currentUser && currentUser.name || '').toLowerCase();
  const userId = String(currentUser && currentUser.id || '').toLowerCase();

  const isFullAdmin = roleLower.includes('administrador') || 
                      roleLower.includes('admin') || 
                      roleLower.includes('medico 1') || 
                      roleLower.includes('medico_1') || 
                      roleLower.includes('medico1') || 
                      roleLower.includes('atribuciones administrador') || 
                      userId === 'u-med-1' || 
                      nameLower.includes('administrador');

  const isRecepcionista = roleLower.includes('recepcionista');
  const isNurse = roleLower.includes('enfermero') || 
                  roleLower.includes('enfermera') || 
                  roleLower.includes('enfermeria') || 
                  roleLower.startsWith('enf') || 
                  nameLower.startsWith('enf.');

  // Si no es admin, recepcionista ni enfermero, acceso denegado
  if (!isFullAdmin && !isRecepcionista && !isNurse) {
    container.innerHTML = `
      <div class="glass-card" style="text-align: center; padding: 4rem 2rem; max-width: 600px; margin: 3rem auto; border-top: 4px solid var(--accent-danger);">
        <span style="font-size: 3rem;">⚠️</span>
        <h2 style="color: var(--accent-danger); margin-top: 1rem; font-family: var(--font-heading);">Acceso Denegado</h2>
        <p style="color: var(--text-muted); margin-top: 0.5rem; line-height: 1.5;">
          No tiene los permisos requeridos para ingresar al módulo de Administración.
          Este módulo está restringido.
        </p>
      </div>
    `;
    return;
  }

  // Inicializar colecciones de administración si no existen en el estado
  state.administracion_compras = state.administracion_compras || [];
  state.administracion_contabilidad = state.administracion_contabilidad || [];
  state.administracion_rrhh = state.administracion_rrhh || [];
  state.administracion_caja = state.administracion_caja || [];
  state.administracion_bancos = state.administracion_bancos || [];
  state.administracion_liquidaciones = state.administracion_liquidaciones || [];

  // Filtrar de forma retroactiva partidas mock previas de Q250,000.00
  if (state.administracion_contabilidad && Array.isArray(state.administracion_contabilidad)) {
    const prevLength = state.administracion_contabilidad.length;
    state.administracion_contabilidad = state.administracion_contabilidad.filter(entry => 
      !(entry.concept && entry.concept.includes('Capital Social S.A.') && entry.totalDebits === 250000.00)
    );
    if (state.administracion_contabilidad.length !== prevLength) {
      saveAppState(state);
    }
  }

  // Si es Rol Enfermero (y no admin general), enfocar exclusivamente en Recursos Humanos / Depto. Enfermería
  if (isNurse && !isFullAdmin) {
    activeAdminTab = 'rrhh';
    activeRrhhSubTab = 'enfermeria';
  }

  // 2. Renderizar Estructura del Módulo
  const headerRightHtml = (isNurse && !isFullAdmin) ? `
    <div style="background: rgba(2, 132, 199, 0.12); padding: 8px 16px; border-radius: 20px; border: 1px solid rgba(2, 132, 199, 0.3); font-size: 0.85rem; color: #38bdf8; font-weight: 600; display: flex; align-items: center; gap: 8px;">
      <span>👩‍⚕️</span> Depto. Enfermería (Roles de Turno y Permisos)
    </div>
  ` : `
    <div style="background: rgba(255,255,255,0.03); padding: 8px 16px; border-radius: 20px; border: 1px solid var(--border-color); font-size: 0.85rem; font-family: var(--font-mono);">
      Cuenta Principal: <strong style="color: var(--accent-success);">Q${parseFloat(calculateAccountBalance(state, 'Caja y Bancos')).toFixed(2)}</strong>
    </div>
  `;

  const tabsContainerHtml = (isNurse && !isFullAdmin) ? `
    <!-- Pestañas Principales del Módulo (Vista Enfermería) -->
    <div class="tabs-container" style="display: flex; gap: 10px; border-bottom: 1px solid var(--border-color); padding-bottom: 1px; margin-bottom: 1.5rem; overflow-x: auto;">
      <button class="tab-btn active" id="admin-tab-rrhh">👩‍⚕️ Recursos Humanos (Depto. Enfermería)</button>
    </div>
  ` : `
    <!-- Pestañas Principales del Módulo -->
    <div class="tabs-container" style="display: flex; gap: 10px; border-bottom: 1px solid var(--border-color); padding-bottom: 1px; margin-bottom: 1.5rem; overflow-x: auto;">
      <button class="tab-btn ${activeAdminTab === 'caja' ? 'active' : ''}" id="admin-tab-caja">💳 Facturación y Caja</button>
      <button class="tab-btn ${activeAdminTab === 'contabilidad' ? 'active' : ''}" id="admin-tab-contabilidad">📊 Contabilidad</button>
      <button class="tab-btn ${activeAdminTab === 'compras' ? 'active' : ''}" id="admin-tab-compras">🛒 Compras</button>
      <button class="tab-btn ${activeAdminTab === 'rrhh' ? 'active' : ''}" id="admin-tab-rrhh">👥 Recursos Humanos</button>
      <button class="tab-btn ${activeAdminTab === 'medicos' ? 'active' : ''}" id="admin-tab-medicos">🩺 Médicos Externos</button>
      <button class="tab-btn ${activeAdminTab === 'activos_fijos' ? 'active' : ''}" id="admin-tab-activos-fijos">🏷️ Activos Fijos</button>
      <button class="tab-btn ${activeAdminTab === 'reportes' ? 'active' : ''}" id="admin-tab-reportes">📈 Reportes y Analítica</button>
    </div>
  `;

  container.innerHTML = `
    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 2rem;">
      <div>
        <h1 style="font-family: var(--font-heading); color: var(--accent-primary); margin: 0;">🏢 Panel de Administración</h1>
        <p style="color: var(--text-muted); font-size: 0.9rem; margin-top: 0.25rem;">${isNurse && !isFullAdmin ? 'Gestión de roles de turno, cambios de turno y solicitudes de permisos de enfermería.' : 'Gestión financiera, contable, compras y recursos humanos (NIIF Guatemala).'}</p>
      </div>
      ${headerRightHtml}
    </div>

    ${tabsContainerHtml}

    <div id="admin-module-content">
      <!-- Se inyecta según pestaña activa -->
    </div>
  `;

  // Bind Pestañas Principales de forma segura
  const bindAdminTab = (id, tabName) => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener('click', () => {
        activeAdminTab = tabName;
        renderAdminContent(state);
      });
    }
  };

  bindAdminTab('admin-tab-caja', 'caja');
  bindAdminTab('admin-tab-contabilidad', 'contabilidad');
  bindAdminTab('admin-tab-compras', 'compras');
  bindAdminTab('admin-tab-rrhh', 'rrhh');
  bindAdminTab('admin-tab-medicos', 'medicos');
  bindAdminTab('admin-tab-activos-fijos', 'activos_fijos');
  bindAdminTab('admin-tab-reportes', 'reportes');

  // Cargar contenido
  renderAdminContent(state);
}

function renderAdminContent(state) {
  const contentArea = document.getElementById('admin-module-content');
  if (!contentArea) return;

  const currentUser = state.currentUser;
  const roleLower = String(currentUser && currentUser.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const userId = String(currentUser && currentUser.id || '').toLowerCase();
  const isFullAdmin = roleLower.includes('administrador') || 
                      roleLower.includes('admin') || 
                      roleLower.includes('medico 1') || 
                      roleLower.includes('medico_1') || 
                      roleLower.includes('medico1') || 
                      roleLower.includes('atribuciones administrador') || 
                      userId === 'u-med-1' || 
                      String(currentUser && currentUser.name || '').toLowerCase().includes('administrador');
  const isNurse = roleLower.includes('enfermero') || 
                  roleLower.includes('enfermera') || 
                  roleLower.includes('enfermeria') || 
                  roleLower.startsWith('enf');

  if (isNurse && !isFullAdmin) {
    activeAdminTab = 'rrhh';
  }

  // Actualizar clases de botones
  document.querySelectorAll('.tabs-container .tab-btn').forEach(btn => {
    if (btn.id === `admin-tab-${activeAdminTab}`) {
      btn.classList.add('active');
    } else {
      btn.classList.remove('active');
    }
  });

  if (activeAdminTab === 'caja') {
    renderCajaTab(contentArea, state);
  } else if (activeAdminTab === 'contabilidad') {
    renderContabilidadTab(contentArea, state);
  } else if (activeAdminTab === 'compras') {
    renderComprasTab(contentArea, state);
  } else if (activeAdminTab === 'rrhh') {
    renderRrhhTab(contentArea, state);
  } else if (activeAdminTab === 'medicos') {
    renderExternalDoctorsTab(contentArea, state);
  } else if (activeAdminTab === 'activos_fijos') {
    renderActivosFijosTab(contentArea, state);
  } else if (activeAdminTab === 'reportes') {
    renderReportesTab(contentArea, state);
  }
}

// ==========================================
// 💳 SUBMÓDULO: FACTURACIÓN Y CAJA
// ==========================================
function renderCajaTab(container, state) {
  container.innerHTML = `
    <!-- Sub-Pestañas de Caja -->
    <div style="display: flex; gap: 10px; margin-bottom: 1.25rem; font-size: 0.85rem;">
      <button class="btn ${activeCajaSubTab === 'cobros' ? 'btn-primary' : 'btn-secondary'}" id="caja-subtab-cobros" style="padding: 6px 12px;">💸 Cobros a Pacientes</button>
      <button class="btn ${activeCajaSubTab === 'cxp' ? 'btn-primary' : 'btn-secondary'}" id="caja-subtab-cxp" style="padding: 6px 12px;">📊 Cuentas por Pagar (Proveedores)</button>
      <button class="btn ${activeCajaSubTab === 'nominas' ? 'btn-primary' : 'btn-secondary'}" id="caja-subtab-nominas" style="padding: 6px 12px;">🏦 Nóminas por Pagar</button>
    </div>

    <div id="caja-subtab-content">
      <!-- Se inyecta según sub-pestaña activa -->
    </div>
  `;

  document.getElementById('caja-subtab-cobros').addEventListener('click', () => { activeCajaSubTab = 'cobros'; renderCajaTab(container, state); });
  document.getElementById('caja-subtab-cxp').addEventListener('click', () => { activeCajaSubTab = 'cxp'; renderCajaTab(container, state); });
  document.getElementById('caja-subtab-nominas').addEventListener('click', () => { activeCajaSubTab = 'nominas'; renderCajaTab(container, state); });

  const subArea = document.getElementById('caja-subtab-content');

  if (activeCajaSubTab === 'cobros') {
    renderCajaCobros(subArea, state);
  } else if (activeCajaSubTab === 'cxp') {
    renderCajaCxp(subArea, state);
  } else if (activeCajaSubTab === 'nominas') {
    renderCajaNominas(subArea, state);
  }
}

// 1. Cobros a Pacientes
function renderCajaCobros(container, state) {
  // Sincronizar todos los servicios de pacientes (consultas, laboratorios, imagenología, recetas) sin precio por defecto
  const patientsList = state.patients || [];
  patientsList.forEach(p => {
    try {
      syncPatientBilling(p, state);
    } catch(e) {
      console.warn("syncPatientBilling error:", e);
    }
  });
  
  // Buscar pacientes con cuentas pendientes
  const patientsWithPending = patientsList.filter(p => 
    p.billingHistory && p.billingHistory.some(b => b.status === 'Pendiente')
  );

  let selectedPatient = null;
  if (preSelectedPatientId) {
    selectedPatient = patientsList.find(p => p.id === preSelectedPatientId);
    preSelectedPatientId = null; // Limpiar después de usar
  }

  container.innerHTML = `
    <div style="display: grid; grid-template-columns: 0.9fr 1.1fr; gap: 20px; align-items: start;">
      
      <!-- Columna Izquierda: Listado de Pacientes con Cargos -->
      <div class="glass-card" style="padding: 1.25rem;">
        <h3 style="font-size: 1rem; color: var(--accent-primary); margin-bottom: 0.75rem;">Cuentas Pendientes</h3>
        
        <!-- Barra de Búsqueda de Pacientes -->
        <div style="margin-bottom: 12px;">
          <input type="text" id="caja-patient-search" placeholder="🔍 Buscar paciente..." style="
            width: 100%;
            padding: 8px 12px;
            font-size: 0.82rem;
            border: 1px solid var(--border-color);
            border-radius: 6px;
            background: var(--bg-card);
            color: var(--text-primary);
          ">
        </div>

        <div style="max-height: 400px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px;">
          ${patientsWithPending.length === 0 
            ? `<div style="text-align: center; color: var(--text-muted); font-style: italic; padding: 20px 0; font-size: 0.85rem;">No hay cuentas pendientes en este momento.</div>`
            : patientsWithPending.map(p => {
                const pendingBills = (p.billingHistory || []).filter(b => b.status === 'Pendiente');
                const pendingCount = pendingBills.length;
                const unpricedCount = pendingBills
                  .flatMap(b => b.details || [])
                  .filter(d => !(parseFloat(d.amount) > 0)).length;

                return `
                  <div class="patient-caja-card" data-id="${p.id}" style="
                    padding: 10px 12px;
                    border: 1px solid var(--border-color);
                    border-radius: 6px;
                    background: rgba(255,255,255,0.02);
                    cursor: pointer;
                    display: flex;
                    justify-content: space-between;
                    align-items: center;
                    font-size: 0.85rem;
                    transition: all 0.2s;
                  ">
                    <div>
                      <strong>${p.name}</strong><br>
                      <span style="font-size: 0.72rem; color: var(--text-muted);">Exp: ${p.id}</span>
                    </div>
                    <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 3px;">
                      <span style="background: var(--accent-danger); color: white; font-size: 0.72rem; padding: 2px 8px; border-radius: 10px; font-weight: bold;">
                        ${pendingCount} cuenta(s)
                      </span>
                      ${unpricedCount > 0 ? `
                        <span style="background: rgba(239, 68, 68, 0.2); color: #f87171; border: 1px solid rgba(239, 68, 68, 0.4); font-size: 0.68rem; padding: 1px 6px; border-radius: 6px; font-weight: bold;">
                          ${unpricedCount} sin precio
                        </span>
                      ` : ''}
                    </div>
                  </div>
                `;
              }).join('')
          }
        </div>
      </div>

      <!-- Columna Derecha: Detalle de Cuenta y Factura -->
      <div id="caja-billing-detail-area">
        <div class="glass-card" style="text-align: center; padding: 4rem 1rem; color: var(--text-muted); font-style: italic; font-size: 0.85rem;">
          👈 Selecciona un paciente de la lista para gestionar sus cobros y emitir la factura.
        </div>
      </div>

    </div>
  `;

  // Bind Búsqueda de Pacientes
  const searchInput = container.querySelector('#caja-patient-search');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      const q = e.target.value.toLowerCase().trim();
      container.querySelectorAll('.patient-caja-card').forEach(card => {
        const text = card.textContent.toLowerCase();
        if (text.includes(q)) {
          card.style.display = 'flex';
        } else {
          card.style.display = 'none';
        }
      });
    });
  }

  const bindPatientClicks = () => {
    container.querySelectorAll('.patient-caja-card').forEach(card => {
      card.addEventListener('click', (e) => {
        const id = e.currentTarget.getAttribute('data-id');
        const pObj = patientsList.find(p => p.id === id);
        
        container.querySelectorAll('.patient-caja-card').forEach(c => {
          c.style.background = 'rgba(255,255,255,0.02)';
          c.style.borderColor = 'var(--border-color)';
        });
        e.currentTarget.style.background = 'rgba(0, 242, 254, 0.05)';
        e.currentTarget.style.borderColor = 'var(--accent-primary)';

        loadPatientBillingDetails(pObj, state);
      });
    });
  };

  bindPatientClicks();

  if (selectedPatient) {
    const cardEl = container.querySelector(`.patient-caja-card[data-id="${selectedPatient.id}"]`);
    if (cardEl) {
      cardEl.click();
    } else {
      loadPatientBillingDetails(selectedPatient, state);
    }
  }
}

function loadPatientBillingDetails(patient, state) {
  const detailArea = document.getElementById('caja-billing-detail-area');
  if (!detailArea) return;

  // Sincronizar todos los servicios pendientes de los diferentes módulos sin precio
  try {
    syncPatientBilling(patient, state);
  } catch(e) {}

  const pendingBills = (patient.billingHistory || []).filter(b => b.status === 'Pendiente');

  if (pendingBills.length === 0) {
    detailArea.innerHTML = `
      <div class="glass-card" style="padding: 1.25rem; text-align: center;">
        <span style="font-size: 2rem;">✅</span>
        <h3 style="color: var(--accent-success); margin-top: 8px;">Cuenta Solvente</h3>
        <p style="font-size: 0.82rem; color: var(--text-muted); margin-top: 4px;">El paciente ${patient.name} no registra saldos pendientes.</p>
      </div>
    `;
    return;
  }

  state.external_doctors = state.external_doctors || [];
  
  // Inicializar médicos externos de prueba si está vacío para que el selector siempre tenga opciones
  if (state.external_doctors.length === 0) {
    state.external_doctors = [
      { id: 'ext-doc-1', name: 'Dr. Fernando Morales', specialty: 'Cardiología', colegiado: '12450', phone: '50244556677', nit: '8451240-3', billingName: 'Fernando Morales S.A.', rateType: 'fixed', rateValue: 450 },
      { id: 'ext-doc-2', name: 'Dra. Laura Méndez', specialty: 'Traumatología', colegiado: '15890', phone: '50255667788', nit: '9562310-K', billingName: 'Laura Méndez Servicios Médicos', rateType: 'percentage', rateValue: 300 }
    ];
    saveAppState(state);
  }

  // Consolidar todos los cargos de TODAS las facturas pendientes
  let tempBillItems = [];
  pendingBills.forEach(bill => {
    (bill.details || []).forEach((item, idx) => {
      const amt = (item && item.amount !== undefined && !isNaN(item.amount)) ? parseFloat(item.amount) : 0;
      tempBillItems.push({
        id: bill.id + '-' + idx,
        billId: bill.id,
        description: typeof item === 'string' ? item : (item.description || item.name || 'Servicio Médico'),
        amount: amt,
        type: item.scenario ? (item.scenario === 1 ? 'interconsulta' : 'cuenta_ajena') : 'hospital',
        doctorId: item.externalDoctorId || '',
        medicationId: item.medicationId || null,
        presentation: item.presentation || null,
        presentationFactor: item.presentationFactor || null,
        quantity: item.quantity || null,
        unitsToDeduct: item.unitsToDeduct || null,
        serviceType: item.serviceType || null
      });
    });
  });

  // Si no hay cargos preexistentes en las facturas, agregar una fila vacía sin precio
  if (tempBillItems.length === 0) {
    tempBillItems.push({
      id: 'default-' + Date.now(),
      billId: pendingBills[0].id,
      description: 'Consulta General',
      amount: 0.00,
      type: 'hospital',
      doctorId: ''
    });
  }

  const completedLabsWithDoc = (patient.localLabs || []).filter(l => l.documentUrl || l.stage === 'completado');

  detailArea.innerHTML = `
    <div class="glass-card" style="padding: 1.25rem; max-width: 100%;">
      <div style="border-bottom: 1px solid var(--border-color); padding-bottom: 10px; margin-bottom: 12px;">
        <span style="font-size: 0.72rem; color: var(--accent-primary); font-weight: bold; text-transform: uppercase;">PROCESAR COBRO MULTI-ESCENARIO (SPLIT BILLING)</span>
        <h3 style="margin: 4px 0 0 0; font-family: var(--font-heading); color: var(--text-primary); font-size: 1.15rem;">${patient.name}</h3>
        <span style="font-size: 0.75rem; color: var(--text-muted); font-weight: bold;">Cuentas unificadas: ${pendingBills.length} cobro(s) pendiente(s)</span>
      </div>

      ${completedLabsWithDoc.length > 0 ? `
        <div style="background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(16, 185, 129, 0.3); border-radius: 6px; padding: 10px 14px; margin-bottom: 12px; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;">
          <div>
            <div style="display: flex; align-items: center; gap: 6px;">
              <span style="font-size: 1.1rem;">🔬📑</span>
              <strong style="color: #10b981; font-size: 0.85rem;">Resultados de Laboratorio Escaneados Disponibles (${completedLabsWithDoc.length})</strong>
            </div>
            <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 2px;">
              Documentos oficiales cargados para verificación contable y entrega al paciente: ${completedLabsWithDoc.map(l => l.name).join(', ')}
            </div>
          </div>
          <div style="display: flex; gap: 6px; flex-wrap: wrap;">
            ${completedLabsWithDoc.map(lab => `
              <button type="button" class="btn btn-primary btn-small btn-view-caja-lab" data-labid="${lab.id}" style="font-size: 0.75rem; padding: 4px 10px; background: #10b981; border: none; color: white; border-radius: 4px; cursor: pointer; font-weight: 600;">
                📄 Ver ${lab.name} (PDF)
              </button>
            `).join('')}
          </div>
        </div>
      ` : ''}

      <!-- Asistente de edición de cargos y consolidación de cuenta -->
      <div style="background: rgba(0,0,0,0.15); border-radius: 6px; padding: 12px; border: 1px dashed var(--border-color); margin-bottom: 12px;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 8px;">
          <h4 style="margin: 0; font-size: 0.82rem; color: var(--accent-primary);">Consolidación de Cuenta (Colocar Precios a Servicios):</h4>
          <button type="button" class="btn btn-secondary btn-small" id="caja-btn-add-line" style="font-size: 0.72rem; padding: 3px 8px;">➕ Agregar Cargo</button>
        </div>
        
        <div style="max-height: 250px; overflow-y: auto; margin-bottom: 10px;">
          <table style="width: 100%; border-collapse: collapse; font-size: 0.78rem;">
            <thead>
              <tr style="border-bottom: 1px solid var(--border-color); color: var(--text-muted); text-align: left;">
                <th style="padding: 4px 0;">Concepto / Descripción del Servicio</th>
                <th style="padding: 4px 0; width: 130px;">Tipo Cargo</th>
                <th style="padding: 4px 0; width: 140px;">Médico Ext.</th>
                <th style="padding: 4px 0; width: 90px; text-align: right;">Precio (Q)</th>
                <th style="padding: 4px 0; text-align: center; width: 30px;"></th>
              </tr>
            </thead>
            <tbody id="caja-edit-bill-body">
              <!-- Inyectado dinámicamente -->
            </tbody>
          </table>
        </div>

        <div style="border-top: 1px solid rgba(255,255,255,0.06); padding-top: 8px;">
          <button type="button" class="btn btn-secondary" id="caja-btn-save-draft" style="width: 100%; padding: 7px; font-size: 0.82rem; font-weight: 600; border: 1px solid #38bdf8; color: #38bdf8; display: flex; align-items: center; justify-content: center; gap: 6px;">
            <span>💾</span> Guardar Precios y Consolidar Cuenta Pendiente
          </button>
        </div>
      </div>

      <!-- Subtotales y Totales de Cuenta -->
      <div style="background: rgba(255,255,255,0.01); border: 1px solid var(--border-color); border-radius: 6px; padding: 10px; margin-bottom: 15px; font-size: 0.8rem; display: flex; flex-direction: column; gap: 4px;">
        <div style="display: flex; justify-content: space-between; color: var(--text-muted);">
          <span>Facturación Hospital (FEL):</span>
          <strong style="color: var(--text-primary);" id="caja-subtotal-hospital">Q0.00</strong>
        </div>
        <div style="display: flex; justify-content: space-between; color: var(--text-muted);">
          <span>Honorarios por Cuenta Ajena (Pasivo):</span>
          <strong style="color: var(--text-primary);" id="caja-subtotal-cuenta-ajena">Q0.00</strong>
        </div>
        <div style="display: flex; justify-content: space-between; font-weight: bold; font-size: 0.95rem; border-top: 1px dashed var(--border-color); padding-top: 6px; margin-top: 4px;">
          <span>TOTAL A COBRAR EN VENTANILLA:</span>
          <strong style="color: var(--accent-secondary);" id="caja-grand-total">Q0.00</strong>
        </div>
      </div>

      <form id="caja-pay-patient-form">
        <div class="form-group" style="margin-bottom: 12px;">
          <label style="font-size: 0.8rem;">Método de Pago Recibido</label>
          <select id="caja-payment-method" required style="width: 100%; padding: 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
            <option value="Efectivo">💵 Efectivo</option>
            <option value="Tarjeta">💳 Tarjeta de Crédito/Débito</option>
            <option value="Cheque">🏦 Cheque Bancario</option>
          </select>
        </div>

        <div class="form-row" style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 15px;">
          <div class="form-group">
            <label style="font-size: 0.8rem;">NIT de Facturación</label>
            <input type="text" id="caja-nit" value="CF" placeholder="C/F o NIT" style="width: 100%; padding: 6px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.8rem;">
          </div>
          <div class="form-group">
            <label style="font-size: 0.8rem;">Nombre de Facturación</label>
            <input type="text" id="caja-factura-nombre" value="${patient.name}" style="width: 100%; padding: 6px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.8rem;">
          </div>
        </div>

        <button type="submit" class="btn btn-success" style="width: 100%; padding: 10px; font-weight: 600; font-size: 0.9rem;">
          🛒 Procesar Split Billing y Emitir Documentos
        </button>
      </form>
    </div>
  `;

  // Helper para repoblar la tabla
  const repopulateEditTable = () => {
    const tbody = document.getElementById('caja-edit-bill-body');
    if (!tbody) return;

    tbody.innerHTML = '';
    
    let subtotalHospital = 0;
    let subtotalCuentaAjena = 0;

    tempBillItems.forEach((item, idx) => {
      // Sumar a subtotales
      if (item.type === 'cuenta_ajena') {
        subtotalCuentaAjena += item.amount;
      } else {
        subtotalHospital += item.amount;
      }

      const isUnpriced = (item.amount === 0);
      const tr = document.createElement('tr');
      tr.style.borderBottom = '1px solid rgba(255,255,255,0.02)';
      tr.innerHTML = `
        <td style="padding: 4px 0;">
          <input type="text" class="row-desc" value="${item.description}" style="width: 95%; padding: 4px; font-size: 0.75rem; border: 1px solid var(--border-color); border-radius: 3px; background: var(--bg-card); color: var(--text-primary);">
          ${isUnpriced ? `<div style="font-size: 0.68rem; color: #f87171; font-weight: bold; margin-top: 2px;">⚠️ Sin precio asignado</div>` : ''}
        </td>
        <td style="padding: 4px 0;">
          <select class="row-type" style="width: 95%; padding: 4px; font-size: 0.72rem; border: 1px solid var(--border-color); border-radius: 3px; background: var(--bg-card); color: var(--text-primary);">
            <option value="hospital" ${item.type === 'hospital' ? 'selected' : ''}>Gasto Hospitalario</option>
            <option value="interconsulta" ${item.type === 'interconsulta' ? 'selected' : ''}>Interconsulta (Esc. 1)</option>
            <option value="cuenta_ajena" ${item.type === 'cuenta_ajena' ? 'selected' : ''}>Cuenta Ajena (Esc. 2)</option>
          </select>
        </td>
        <td style="padding: 4px 0;">
          <select class="row-doctor" style="width: 95%; padding: 4px; font-size: 0.72rem; border: 1px solid var(--border-color); border-radius: 3px; background: #1f2937; color: #ffffff;">
            <option value="" style="background: #1f2937; color: #ffffff;">No aplica (Hospitalario)</option>
            ${state.external_doctors.map(d => `<option value="${d.id}" ${item.doctorId === d.id ? 'selected' : ''} style="background: #1f2937; color: #ffffff;">${d.name}</option>`).join('')}
          </select>
        </td>
        <td style="padding: 4px 0;">
          <input type="number" class="row-amount" value="${item.amount > 0 ? item.amount.toFixed(2) : ''}" min="0.00" step="1.00" placeholder="0.00" style="width: 85px; text-align: right; padding: 4px; font-size: 0.75rem; border: 1px solid ${item.amount > 0 ? 'var(--border-color)' : '#f87171'}; border-radius: 3px; background: var(--bg-card); color: var(--text-primary);" title="Colocar precio del servicio">
        </td>
        <td style="padding: 4px 0; text-align: center;">
          <button type="button" class="btn-remove-row" data-idx="${idx}" style="background: none; border: none; color: var(--accent-danger); cursor: pointer;" title="Eliminar servicio">❌</button>
        </td>
      `;

      // Eventos de cambios en tiempo real en la fila
      tr.querySelector('.row-desc').addEventListener('input', (e) => {
        item.description = e.target.value;
      });

      tr.querySelector('.row-type').addEventListener('change', (e) => {
        item.type = e.target.value;
        const docSelect = tr.querySelector('.row-doctor');
        if (item.type === 'hospital') {
          docSelect.value = '';
          item.doctorId = '';
        }
        recalculateAndRepopulate();
      });

      tr.querySelector('.row-doctor').addEventListener('change', (e) => {
        item.doctorId = e.target.value;
        const typeSelect = tr.querySelector('.row-type');
        if (item.doctorId) {
          // Si seleccionan un médico externo y el tipo de cargo era hospitalario, cambiar a interconsulta por defecto
          if (item.type === 'hospital') {
            item.type = 'interconsulta';
            typeSelect.value = 'interconsulta';
          }
        } else {
          // Si quitan el médico, cambiar a hospitalario
          item.type = 'hospital';
          typeSelect.value = 'hospital';
        }
        recalculateAndRepopulate();
      });

      tr.querySelector('.row-amount').addEventListener('change', (e) => {
        item.amount = parseFloat(e.target.value) || 0;
        recalculateAndRepopulate();
      });

      tr.querySelector('.btn-remove-row').addEventListener('click', () => {
        tempBillItems.splice(idx, 1);
        repopulateEditTable();
      });

      tbody.appendChild(tr);
    });

    // Actualizar subtotales y totales en la UI
    document.getElementById('caja-subtotal-hospital').textContent = `Q${subtotalHospital.toFixed(2)}`;
    document.getElementById('caja-subtotal-cuenta-ajena').textContent = `Q${subtotalCuentaAjena.toFixed(2)}`;
    document.getElementById('caja-grand-total').textContent = `Q${(subtotalHospital + subtotalCuentaAjena).toFixed(2)}`;
  };

  const recalculateAndRepopulate = () => {
    let subtotalHospital = 0;
    let subtotalCuentaAjena = 0;
    tempBillItems.forEach(item => {
      if (item.type === 'cuenta_ajena') subtotalCuentaAjena += item.amount;
      else subtotalHospital += item.amount;
    });
    document.getElementById('caja-subtotal-hospital').textContent = `Q${subtotalHospital.toFixed(2)}`;
    document.getElementById('caja-subtotal-cuenta-ajena').textContent = `Q${subtotalCuentaAjena.toFixed(2)}`;
    document.getElementById('caja-grand-total').textContent = `Q${(subtotalHospital + subtotalCuentaAjena).toFixed(2)}`;
  };

  // Bind botón agregar cargo (sin precio por defecto para colocarlo en caja)
  document.getElementById('caja-btn-add-line').addEventListener('click', () => {
    tempBillItems.push({
      id: 'new-' + Date.now(),
      billId: pendingBills[0].id,
      description: 'Nuevo Servicio Médico',
      amount: 0.00,
      type: 'hospital',
      doctorId: ''
    });
    repopulateEditTable();
  });

  // Bind botón guardar precios y consolidar cuenta pendiente
  const btnSaveDraft = document.getElementById('caja-btn-save-draft');
  if (btnSaveDraft) {
    btnSaveDraft.addEventListener('click', async () => {
      const liveState = getAppState();
      const patientObj = (liveState.patients || []).find(p => p && p.id === patient.id);
      if (!patientObj) return;

      const primaryBill = (patientObj.billingHistory || []).find(b => b.id === pendingBills[0].id);
      if (!primaryBill) return;

      // Consolidar todos los cargos en la cuenta principal con los precios colocados
      primaryBill.details = tempBillItems.map(i => ({
        description: i.description,
        amount: parseFloat(i.amount) || 0,
        externalDoctorId: i.doctorId || null,
        scenario: i.type === 'hospital' ? null : (i.type === 'interconsulta' ? 1 : 2)
      }));

      const grandTotal = primaryBill.details.reduce((sum, i) => sum + (parseFloat(i.amount) || 0), 0);
      primaryBill.total = grandTotal;
      primaryBill.status = 'Pendiente';

      // Liquidar facturas secundarias si habían varias pendientes para unificarlas todas en la principal
      pendingBills.forEach(b => {
        if (b.id !== primaryBill.id) {
          const other = (patientObj.billingHistory || []).find(x => x.id === b.id);
          if (other) {
            other.status = 'Pagado';
            other.details = [];
            other.total = 0;
            other.concept = `(Consolidado en ${primaryBill.id})`;
          }
        }
      });

      patientObj.updatedAt = new Date().toISOString();
      try {
        await savePatientToFirestore(patientObj, { throwOnError: true });
        await saveAppState(liveState, { immediate: true });
        alert(`✅ ¡Cuenta consolidada con éxito!\n\nSe han fijado los precios para los ${primaryBill.details.length} servicios de ${patient.name}.\nTotal actual de la cuenta: Q${grandTotal.toFixed(2)}.`);
        loadPatientBillingDetails(patientObj, liveState);
      } catch (err) {
        alert(`❌ Error al guardar la consolidación de cuenta: ${err.message || err}`);
      }
    });
  }

  // Carga inicial
  repopulateEditTable();

  // Bind ver documentos escaneados de laboratorio en caja
  detailArea.querySelectorAll('.btn-view-caja-lab').forEach(btn => {
    btn.addEventListener('click', () => {
      const labId = btn.getAttribute('data-labid');
      const targetLab = completedLabsWithDoc.find(x => x.id === labId);
      if (targetLab && targetLab.documentUrl) {
        openLabDocumentViewerModal(`Resultados de Laboratorio: ${patient.name} - ${targetLab.name}`, targetLab.documentUrl, targetLab.fileName, { order: targetLab, patient });
      }
    });
  });

  // Bind Submit Procesar Cobro
  document.getElementById('caja-pay-patient-form').addEventListener('submit', async (e) => {
    e.preventDefault();

    if (tempBillItems.length === 0) {
      alert("La factura no tiene cargos registrados.");
      return;
    }

    // Validar selección de médicos para cargos externos
    const missingDoctor = tempBillItems.some(i => i.type !== 'hospital' && !i.doctorId);
    if (missingDoctor) {
      alert("⚠️ Debe seleccionar el médico externo responsable para todas las interconsultas y cuentas ajenas.");
      return;
    }

    const method = document.getElementById('caja-payment-method').value;
    const nit = document.getElementById('caja-nit').value;
    const billName = document.getElementById('caja-factura-nombre').value;

    const liveState = getAppState();
    const patientObj = (liveState.patients || []).find(p => p && p.id === patient.id);
    if (!patientObj) {
      alert("❌ No se encontró el paciente en la base de datos.");
      return;
    }
    const primaryBill = (patientObj.billingHistory || []).find(b => b.id === pendingBills[0].id);
    if (!primaryBill) {
      alert("❌ No se encontró la cuenta pendiente.");
      return;
    }

    // 1. Guardar cambios consolidados en la primera factura del paciente
    primaryBill.details = tempBillItems.map(i => ({
      description: i.description,
      amount: i.amount,
      externalDoctorId: i.doctorId || null,
      scenario: i.type === 'hospital' ? null : (i.type === 'interconsulta' ? 1 : 2),
      medicationId: i.medicationId || null,
      presentation: i.presentation || null,
      presentationFactor: i.presentationFactor || null,
      quantity: i.quantity || null,
      unitsToDeduct: i.unitsToDeduct || null,
      serviceType: i.serviceType || (typeof i.description === 'string' && i.description.toLowerCase().includes('medicamento') ? 'farmacia' : null)
    }));

    let hospitalTotal = 0;
    let doctorsTotal = 0;
    tempBillItems.forEach(i => {
      if (i.type === 'cuenta_ajena') doctorsTotal += i.amount;
      else hospitalTotal += i.amount;
    });

    const grandTotal = hospitalTotal + doctorsTotal;
    primaryBill.total = grandTotal;
    primaryBill.status = 'Pagado';
    primaryBill.paymentMethod = method;
    primaryBill.nit = nit;
    primaryBill.invoiceName = billName;
    primaryBill.invoiceNumber = 'FACT-' + Math.floor(100000 + Math.random() * 900000);

    // Descuento estricto de inventario en Farmacia al confirmar el cobro/facturación (Fórmula: Cantidad vendida × Equivalencia de la presentación)
    let medsModified = false;
    ensureKardexPEPS(state);
    primaryBill.details.forEach(detail => {
      const isFarmacia = detail.serviceType === 'farmacia' || 
        (typeof detail.description === 'string' && (detail.description.toLowerCase().includes('medicamento') || detail.description.toLowerCase().includes('receta')));
      
      if (isFarmacia) {
        let med = null;
        if (detail.medicationId) {
          med = (state.medications || []).find(m => m.id === detail.medicationId);
        }
        if (!med && detail.description) {
          const descLower = detail.description.toLowerCase();
          med = (state.medications || []).find(m => m.name && descLower.includes(m.name.toLowerCase()));
        }

        if (med) {
          const factor = detail.presentationFactor || 1;
          const qty = detail.quantity || 1;
          const unitsToDeduct = detail.unitsToDeduct || (qty * factor);

          med.stock = Math.max(0, (med.stock !== undefined ? parseInt(med.stock) : 0) - unitsToDeduct);
          medsModified = true;

          try {
            consumeStockPEPS(state, med.id, unitsToDeduct, `Facturación Caja - ${patient.name}`, primaryBill.invoiceNumber);
          } catch (e) {
            console.warn("PEPS consumption on cashier payment:", e);
          }
        }
      }
    });

    if (medsModified) {
      saveCatalogDirectly('medications', state.medications);
    }

    // 2. Marcar las otras facturas pendientes como 'Pagado' vacías para liquidarlas por completo
    pendingBills.forEach(b => {
      if (b.id !== primaryBill.id) {
        const otherBill = patientObj.billingHistory.find(x => x.id === b.id);
        if (otherBill) {
          otherBill.status = 'Pagado';
          otherBill.details = [];
          otherBill.total = 0;
          otherBill.paymentMethod = method;
          otherBill.nit = nit;
          otherBill.invoiceName = billName;
          otherBill.invoiceNumber = primaryBill.invoiceNumber;
        }
      }
    });

    // 3. Generar Deudas en Cuentas por Pagar (AP) para Médicos Externos de forma automática
    state.accounts_payable = state.accounts_payable || [];
    tempBillItems.forEach(item => {
      if (item.type !== 'hospital') {
        const docObj = state.external_doctors.find(d => d.id === item.doctorId);
        const apEntry = {
          id: 'AP-EXT-' + Date.now() + '-' + Math.floor(Math.random() * 100),
          doctorId: item.doctorId,
          doctorName: docObj.name,
          nit: docObj.nit,
          dateCreated: new Date().toISOString(),
          concept: item.type === 'interconsulta' 
            ? `Interconsulta - Paciente: ${patient.name} (${item.description})`
            : `Cobro por Cuenta Ajena - Paciente: ${patient.name} (${item.description})`,
          patientId: patient.id,
          patientName: patient.name,
          amount: item.amount,
          status: 'Pendiente',
          scenario: item.type === 'interconsulta' ? 1 : 2,
          paymentRef: ''
        };
        state.accounts_payable.unshift(apEntry);
      }
    });

    // 4. Generar Partida Contable en Libro Diario (NIIF Guatemala) - Sin descuentos ni retenciones
    const hospitalBeforeTax = hospitalTotal / 1.12;
    const ivaDebit = hospitalTotal - hospitalBeforeTax;

    const journalEntry = {
      id: 'PART-COBRO-SPLIT-' + Date.now(),
      date: new Date().toISOString(),
      concept: `Cobro Hospitalario y Honorarios Cuenta Ajena - Fac Hospital: ${primaryBill.invoiceNumber} (Paciente: ${patient.name})`,
      totalDebits: grandTotal,
      totalCredits: grandTotal,
      details: [
        { account: 'Caja y Bancos', type: 'Debe', amount: grandTotal }
      ]
    };

    if (hospitalBeforeTax > 0) {
      journalEntry.details.push({ account: 'Ingresos Hospitalarios', type: 'Haber', amount: hospitalBeforeTax });
      journalEntry.details.push({ account: 'IVA por Pagar (Débito Fiscal)', type: 'Haber', amount: ivaDebit });
    }

    if (doctorsTotal > 0) {
      journalEntry.details.push({ account: 'Acreedores Varios', type: 'Haber', amount: doctorsTotal });
    }

    liveState.administracion_contabilidad = liveState.administracion_contabilidad || [];
    liveState.administracion_contabilidad.unshift(journalEntry);
    liveState.accounts_payable = liveState.accounts_payable || state.accounts_payable || [];
    patientObj.updatedAt = new Date().toISOString();

    try {
      await savePatientToFirestore(patientObj, { throwOnError: true });
      await saveAppState(liveState, { immediate: true });
    } catch (err) {
      alert(`❌ Error al guardar el cobro en la base de datos: ${err.message || err}`);
      return;
    }

    alert(`✅ Cobro unificado de ${pendingBills.length} cuentas procesado con éxito.
- Factura FEL Hospitalaria emitida: ${primaryBill.invoiceNumber} por Q${hospitalTotal.toFixed(2)}.
- Recibos por Honorarios por Cuenta Ajena: Q${doctorsTotal.toFixed(2)}.
- Registradas las deudas correspondientes en Cuentas por Pagar (AP) a los médicos.`);
    
    // Recargar vista
    renderAdministracion(document.getElementById('module-container'));
  });
}

// 2. Cuentas por Pagar (Proveedores)
function renderCajaCxp(container, state) {
  const pendingCxp = (state.administracion_caja || []).filter(c => c.type === 'cuentas_por_pagar' && c.status === 'Pendiente');

  container.innerHTML = `
    <div class="glass-card" style="padding: 1.25rem;">
      <h3 style="font-size: 1rem; color: var(--accent-primary); margin-bottom: 1rem;">Cuentas por Pagar a Proveedores (Compras al Crédito)</h3>

      <div style="overflow-x: auto;">
        <table style="width: 100%; border-collapse: collapse; font-size: 0.85rem;">
          <thead>
            <tr style="border-bottom: 2px solid var(--border-color); text-align: left; color: var(--text-muted);">
              <th style="padding: 8px;">Fecha</th>
              <th style="padding: 8px;">Detalle / Concepto</th>
              <th style="padding: 8px; text-align: right;">Total</th>
              <th style="padding: 8px; text-align: center;">Estado</th>
              <th style="padding: 8px; text-align: center;">Acción</th>
            </tr>
          </thead>
          <tbody>
            ${pendingCxp.length === 0 
              ? `<tr><td colspan="5" style="text-align: center; padding: 20px; color: var(--text-muted); font-style: italic;">No hay cuentas por pagar pendientes.</td></tr>`
              : pendingCxp.map(c => `
                  <tr style="border-bottom: 1px solid rgba(255,255,255,0.03);">
                    <td style="padding: 8px;">${new Date(c.date).toLocaleDateString('es-GT')}</td>
                    <td style="padding: 8px;"><strong>${c.concept}</strong></td>
                    <td style="padding: 8px; text-align: right; font-weight: bold; color: var(--accent-danger);">Q${parseFloat(c.amount).toFixed(2)}</td>
                    <td style="padding: 8px; text-align: center;"><span style="background: rgba(239,68,68,0.15); color: #ef4444; padding: 2px 6px; border-radius: 4px; font-size: 0.72rem; font-weight: bold;">Pendiente</span></td>
                    <td style="padding: 8px; text-align: center;">
                      <button class="btn btn-success btn-small btn-pay-cxp" data-id="${c.id}" style="font-size: 0.75rem; padding: 4px 8px; background: var(--accent-success); border: none;">Pagar Factura</button>
                    </td>
                  </tr>
                `).join('')
            }
          </tbody>
        </table>
      </div>
    </div>
  `;

  // Bind Pay Button clicks
  container.querySelectorAll('.btn-pay-cxp').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const id = e.target.getAttribute('data-id');
      const item = state.administracion_caja.find(c => c.id === id);

      if (confirm(`¿Confirma el pago de la cuenta de proveedores por valor de Q${parseFloat(item.amount).toFixed(2)}?`)) {
        // 1. Cambiar estado a Pagado
        item.status = 'Pagado';
        item.paymentDate = new Date().toISOString();

        // 2. Registrar Partida de Pago (Debe: Cuentas por Pagar / Haber: Caja y Bancos)
        const journalEntry = {
          id: 'PART-PAGO-CXP-' + Date.now(),
          date: new Date().toISOString(),
          concept: `Pago de Cuenta por Pagar - ${item.concept}`,
          totalDebits: item.amount,
          totalCredits: item.amount,
          details: [
            { account: 'Cuentas por Pagar (Proveedores)', type: 'Debe', amount: item.amount },
            { account: 'Caja y Bancos', type: 'Haber', amount: item.amount }
          ]
        };

        state.administracion_contabilidad.unshift(journalEntry);
        saveAppState(state);

        alert("✅ Pago registrado con éxito y partida contable de egreso generada.");
        renderCajaTab(document.getElementById('caja-subtab-content').parentNode, state);
      }
    });
  });
}

// 3. Nóminas por Pagar
function renderCajaNominas(container, state) {
  const pendingPayroll = (state.administracion_caja || []).filter(c => c.type === 'nomina' && c.status === 'Pendiente');

  container.innerHTML = `
    <div class="glass-card" style="padding: 1.25rem;">
      <h3 style="font-size: 1rem; color: var(--accent-primary); margin-bottom: 1rem;">Nóminas Mensuales por Liquidar (Sueldo Neto de Empleados)</h3>

      <div style="overflow-x: auto;">
        <table style="width: 100%; border-collapse: collapse; font-size: 0.85rem;">
          <thead>
            <tr style="border-bottom: 2px solid var(--border-color); text-align: left; color: var(--text-muted);">
              <th style="padding: 8px;">Fecha Provisión</th>
              <th style="padding: 8px;">Concepto / Empleado</th>
              <th style="padding: 8px; text-align: right;">Sueldo Neto</th>
              <th style="padding: 8px; text-align: center;">Estado</th>
              <th style="padding: 8px; text-align: center;">Acción</th>
            </tr>
          </thead>
          <tbody>
            ${pendingPayroll.length === 0 
              ? `<tr><td colspan="5" style="text-align: center; padding: 20px; color: var(--text-muted); font-style: italic;">No hay nóminas pendientes de pago.</td></tr>`
              : pendingPayroll.map(p => `
                  <tr style="border-bottom: 1px solid rgba(255,255,255,0.03);">
                    <td style="padding: 8px;">${new Date(p.date).toLocaleDateString('es-GT')}</td>
                    <td style="padding: 8px;"><strong>${p.concept}</strong></td>
                    <td style="padding: 8px; text-align: right; font-weight: bold; color: var(--accent-primary);">Q${parseFloat(p.amount).toFixed(2)}</td>
                    <td style="padding: 8px; text-align: center;"><span style="background: rgba(239,68,68,0.15); color: #ef4444; padding: 2px 6px; border-radius: 4px; font-size: 0.72rem; font-weight: bold;">Pendiente</span></td>
                    <td style="padding: 8px; text-align: center;">
                      <button class="btn btn-primary btn-small btn-pay-nomina" data-id="${p.id}" style="font-size: 0.75rem; padding: 4px 8px; background: var(--accent-primary); border: none;">Emitir Cheque</button>
                    </td>
                  </tr>
                `).join('')
            }
          </tbody>
        </table>
      </div>
    </div>
  `;

  // Bind Pay Nomina clicks
  container.querySelectorAll('.btn-pay-nomina').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const id = e.target.getAttribute('data-id');
      const item = state.administracion_caja.find(c => c.id === id);

      if (confirm(`¿Autoriza la emisión de cheque y transferencia para liquidar el sueldo neto por valor de Q${parseFloat(item.amount).toFixed(2)}?`)) {
        // 1. Cambiar estado a Pagado
        item.status = 'Pagado';
        item.paymentDate = new Date().toISOString();

        // 2. Registrar Partida de Pago de Sueldo (Debe: Cuentas por Pagar Nómina / Haber: Caja y Bancos)
        const journalEntry = {
          id: 'PART-PAGO-NOMINA-' + Date.now(),
          date: new Date().toISOString(),
          concept: `Emisión de Cheque y Transferencia Sueldo - ${item.concept}`,
          totalDebits: item.amount,
          totalCredits: item.amount,
          details: [
            { account: 'Cuentas por Pagar (Nómina Neta)', type: 'Debe', amount: item.amount },
            { account: 'Caja y Bancos', type: 'Haber', amount: item.amount }
          ]
        };

        state.administracion_contabilidad.unshift(journalEntry);
        saveAppState(state);

        alert("✅ Sueldo pagado exitosamente. Partida de egreso agregada al Libro Diario.");
        renderCajaTab(document.getElementById('caja-subtab-content').parentNode, state);
      }
    });
  });
}

// ==========================================
// 📊 SUBMÓDULO: CONTABILIDAD (NIIF GUATEMALA)
// ==========================================
function renderContabilidadTab(container, state) {
  // Calcular saldos de cuentas principales
  const balanceCaja = calculateAccountBalance(state, 'Caja y Bancos');
  const balanceInventario = calculateAccountBalance(state, 'Inventario de Mercaderías');
  const balanceCxp = calculateAccountBalance(state, 'Cuentas por Pagar (Proveedores)');
  const balanceCxpNomina = calculateAccountBalance(state, 'Cuentas por Pagar (Nómina Neta)');
  const balanceCapital = calculateAccountBalance(state, 'Capital Autorizado');
  const balanceIgssLaboral = calculateAccountBalance(state, 'Retenciones por Pagar (IGSS Laboral)');
  const balanceIgssPatronal = calculateAccountBalance(state, 'Retenciones por Pagar (IGSS Patronal)');
  const balanceIngresosServicios = calculateAccountBalance(state, 'Ingresos por Servicios Médicos');
  const balanceIngresosMeds = calculateAccountBalance(state, 'Ingresos por Venta de Medicamentos');
  const balanceGastoSalarios = calculateAccountBalance(state, 'Gastos de Administración (Sueldos)');
  const balanceGastoBono = calculateAccountBalance(state, 'Gastos de Administración (Bonificación Incentivo)');
  const balanceGastoIgss = calculateAccountBalance(state, 'Gastos de Administración (Cuota Patronal IGSS)');
  const balanceIvaPagar = calculateAccountBalance(state, 'IVA por Pagar (Débito Fiscal)');
  const balanceIvaCobrar = calculateAccountBalance(state, 'IVA por Cobrar (Crédito Fiscal)');

  container.innerHTML = `
    <!-- Tarjetas de Balance General Rápido -->
    <div style="display: grid; grid-template-columns: repeat(4, 1fr); gap: 15px; margin-bottom: 1.5rem;">
      <div class="glass-card" style="padding: 1rem; border-left: 4px solid var(--accent-primary);">
        <span style="font-size: 0.72rem; color: var(--text-muted); font-weight: bold; text-transform: uppercase;">Activos (Caja/Inventario)</span>
        <h3 style="margin: 4px 0 0 0; color: var(--accent-primary); font-size: 1.3rem;">Q${parseFloat(balanceCaja + balanceInventario + balanceIvaCobrar).toFixed(2)}</h3>
      </div>
      <div class="glass-card" style="padding: 1rem; border-left: 4px solid var(--accent-danger);">
        <span style="font-size: 0.72rem; color: var(--text-muted); font-weight: bold; text-transform: uppercase;">Pasivos (Deudas/Retenciones)</span>
        <h3 style="margin: 4px 0 0 0; color: #ef4444; font-size: 1.3rem;">Q${parseFloat(balanceCxp + balanceCxpNomina + balanceIgssLaboral + balanceIgssPatronal + balanceIvaPagar).toFixed(2)}</h3>
      </div>
      <div class="glass-card" style="padding: 1rem; border-left: 4px solid var(--accent-secondary);">
        <span style="font-size: 0.72rem; color: var(--text-muted); font-weight: bold; text-transform: uppercase;">Ingresos Totales</span>
        <h3 style="margin: 4px 0 0 0; color: var(--accent-secondary); font-size: 1.3rem;">Q${parseFloat(balanceIngresosServicios + balanceIngresosMeds).toFixed(2)}</h3>
      </div>
      <div class="glass-card" style="padding: 1rem; border-left: 4px solid #f59e0b;">
        <span style="font-size: 0.72rem; color: var(--text-muted); font-weight: bold; text-transform: uppercase;">Gastos Acumulados</span>
        <h3 style="margin: 4px 0 0 0; color: #f59e0b; font-size: 1.3rem;">Q${parseFloat(balanceGastoSalarios + balanceGastoBono + balanceGastoIgss).toFixed(2)}</h3>
      </div>
    </div>

    <!-- Sub-Tabs de Contabilidad -->
    <div style="display: flex; gap: 10px; margin-bottom: 1.25rem; font-size: 0.85rem;">
      <button class="btn ${activeContabilidadSubTab === 'diario' ? 'btn-primary' : 'btn-secondary'}" id="contabilidad-subtab-diario" style="padding: 6px 12px;">📖 Libro Diario</button>
      <button class="btn ${activeContabilidadSubTab === 'bancos' ? 'btn-primary' : 'btn-secondary'}" id="contabilidad-subtab-bancos" style="padding: 6px 12px;">🏦 Bancos y Cuentas</button>
      <button class="btn ${activeContabilidadSubTab === 'impuestos' ? 'btn-primary' : 'btn-secondary'}" id="contabilidad-subtab-impuestos" style="padding: 6px 12px;">🇬🇹 Impuestos e IGSS (SAT)</button>
    </div>

    <div id="contabilidad-subtab-content">
      <!-- Se inyecta -->
    </div>
  `;

  document.getElementById('contabilidad-subtab-diario').addEventListener('click', () => { activeContabilidadSubTab = 'diario'; renderContabilidadTab(container, state); });
  document.getElementById('contabilidad-subtab-bancos').addEventListener('click', () => { activeContabilidadSubTab = 'bancos'; renderContabilidadTab(container, state); });
  document.getElementById('contabilidad-subtab-impuestos').addEventListener('click', () => { activeContabilidadSubTab = 'impuestos'; renderContabilidadTab(container, state); });

  const subArea = document.getElementById('contabilidad-subtab-content');

  if (activeContabilidadSubTab === 'diario') {
    renderLibroDiario(subArea, state);
  } else if (activeContabilidadSubTab === 'bancos') {
    renderBancosConciliacion(subArea, state);
  } else if (activeContabilidadSubTab === 'impuestos') {
    renderImpuestosSAT(subArea, state);
  }
}

// Libro Diario
function renderLibroDiario(container, state) {
  const entries = state.administracion_contabilidad || [];

  container.innerHTML = `
    <div class="glass-card" style="padding: 1.25rem;">
      <h3 style="font-size: 1rem; color: var(--accent-primary); margin-bottom: 1rem;">Libro Diario de Partidas Dobles (NIIF)</h3>

      <div style="max-height: 450px; overflow-y: auto; display: flex; flex-direction: column; gap: 12px;">
        ${entries.length === 0 
          ? `<div style="text-align: center; color: var(--text-muted); font-style: italic; padding: 20px 0;">No hay partidas contables registradas aún.</div>`
          : entries.map(e => `
              <div style="border: 1px solid var(--border-color); border-radius: 6px; background: rgba(255,255,255,0.01); padding: 12px;">
                <div style="display: flex; justify-content: space-between; font-size: 0.75rem; border-bottom: 1px solid var(--border-color); padding-bottom: 6px; margin-bottom: 8px;">
                  <span style="color: var(--accent-primary); font-weight: bold;">📝 Partida Ref: ${e.id}</span>
                  <span style="color: var(--text-muted); font-family: var(--font-mono);">${new Date(e.date).toLocaleString('es-GT')}</span>
                </div>
                
                <p style="margin: 0 0 10px 0; font-size: 0.85rem; font-weight: bold; color: var(--text-primary);">${e.concept}</p>
                
                <table style="width: 100%; border-collapse: collapse; font-size: 0.8rem; margin-bottom: 8px;">
                  <thead>
                    <tr style="color: var(--text-muted); border-bottom: 1px dashed var(--border-color); text-align: left;">
                      <th style="padding: 4px 0;">Cuenta Contable</th>
                      <th style="padding: 4px 0; text-align: right; width: 100px;">Debe</th>
                      <th style="padding: 4px 0; text-align: right; width: 100px;">Haber</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${e.details.map(d => `
                      <tr>
                        <td style="padding: 4px 0; ${d.type === 'Haber' ? 'padding-left: 20px; color: var(--text-muted);' : 'color: var(--text-primary);'}">
                          ${d.type === 'Haber' ? '➡️ ' : ''}${d.account}
                        </td>
                        <td style="padding: 4px 0; text-align: right; font-family: var(--font-mono);">
                          ${d.type === 'Debe' ? `Q${parseFloat(d.amount).toFixed(2)}` : ''}
                        </td>
                        <td style="padding: 4px 0; text-align: right; font-family: var(--font-mono);">
                          ${d.type === 'Haber' ? `Q${parseFloat(d.amount).toFixed(2)}` : ''}
                        </td>
                      </tr>
                    `).join('')}
                    <tr style="border-top: 1px double var(--border-color); font-weight: bold;">
                      <td style="padding: 6px 0; text-align: right;">Totales de Partida:</td>
                      <td style="padding: 6px 0; text-align: right; font-family: var(--font-mono); color: var(--accent-secondary);">Q${parseFloat(e.totalDebits).toFixed(2)}</td>
                      <td style="padding: 6px 0; text-align: right; font-family: var(--font-mono); color: var(--accent-secondary);">Q${parseFloat(e.totalCredits).toFixed(2)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            `).join('')
        }
      </div>
    </div>
  `;
}

// Impuestos SAT e IGSS
function renderImpuestosSAT(container, state) {
  // Cuentas de IVA
  const ivaPagar = calculateAccountBalance(state, 'IVA por Pagar (Débito Fiscal)');
  const ivaCobrar = calculateAccountBalance(state, 'IVA por Cobrar (Crédito Fiscal)');
  const ivaNeto = ivaPagar - ivaCobrar;

  // Cuentas de Ingresos y Gastos para Proyección ISR/ISO
  const ingresosTotales = calculateAccountBalance(state, 'Ingresos por Servicios Médicos') + calculateAccountBalance(state, 'Ingresos por Venta de Medicamentos');
  
  // Proyección de ISR (Régimen Opcional Simplificado de Guatemala)
  // 5% sobre ingresos gravados menores a Q30,000 mensuales, y 7% sobre el excedente (con importe fijo de Q1,500)
  let isrProyectado = 0;
  if (ingresosTotales > 0) {
    if (ingresosTotales <= 30000) {
      isrProyectado = ingresosTotales * 0.05;
    } else {
      isrProyectado = 1500 + (ingresosTotales - 30000) * 0.07;
    }
  }

  // Impuesto de Solidaridad (ISO - 1% sobre ingresos brutos)
  const isoProyectado = ingresosTotales * 0.01;

  // IGSS Retenciones
  const igssLaboral = calculateAccountBalance(state, 'Retenciones por Pagar (IGSS Laboral)');
  const igssPatronal = calculateAccountBalance(state, 'Retenciones por Pagar (IGSS Patronal)');

  container.innerHTML = `
    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 20px;">
      
      <!-- Impuestos SAT (IVA, ISR, ISO) -->
      <div class="glass-card" style="padding: 1.25rem;">
        <h3 style="font-size: 1rem; color: var(--accent-primary); margin-bottom: 1rem; border-bottom: 2px solid var(--accent-primary); padding-bottom: 6px;">Proyección de Impuestos SAT (Guatemala)</h3>
        
        <div style="display: flex; flex-direction: column; gap: 15px;">
          <!-- IVA -->
          <div style="background: rgba(255,255,255,0.01); border: 1px solid var(--border-color); border-radius: 6px; padding: 12px;">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
              <strong>Impuesto al Valor Agregado (IVA)</strong>
              <span style="font-size: 0.72rem; font-weight: bold; background: rgba(0,242,254,0.1); color: var(--accent-primary); padding: 2px 6px; border-radius: 4px;">Mensual (12%)</span>
            </div>
            <div style="font-size: 0.8rem; color: var(--text-muted); display: grid; grid-template-columns: 1.3fr 0.7fr; gap: 4px; border-bottom: 1px dashed var(--border-color); padding-bottom: 6px; margin-bottom: 6px;">
              <span>IVA Débito Fiscal (Cobrado a Pacientes):</span>
              <span style="text-align: right; color: var(--text-primary);">Q${ivaPagar.toFixed(2)}</span>
              <span>IVA Crédito Fiscal (Pagado en Compras):</span>
              <span style="text-align: right; color: var(--text-primary);">-Q${ivaCobrar.toFixed(2)}</span>
            </div>
            <div style="display: flex; justify-content: space-between; font-weight: bold; font-size: 0.85rem;">
              <span>IVA Neto a Pagar a SAT:</span>
              <span style="color: ${ivaNeto >= 0 ? 'var(--accent-secondary)' : 'var(--accent-success)'};">
                ${ivaNeto >= 0 ? `Q${ivaNeto.toFixed(2)}` : `Q${Math.abs(ivaNeto).toFixed(2)} (Crédito a Favor)`}
              </span>
            </div>
          </div>

          <!-- ISR -->
          <div style="background: rgba(255,255,255,0.01); border: 1px solid var(--border-color); border-radius: 6px; padding: 12px;">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
              <strong>Impuesto Sobre la Renta (ISR)</strong>
              <span style="font-size: 0.72rem; font-weight: bold; background: rgba(245,158,11,0.1); color: #f59e0b; padding: 2px 6px; border-radius: 4px;">Régimen Simplificado</span>
            </div>
            <p style="font-size: 0.75rem; color: var(--text-muted); margin: 0 0 8px 0;">Cálculo estimado en base a ingresos de servicios y venta de medicamentos (5% sobre los primeros Q30k, 7% sobre el excedente).</p>
            <div style="display: flex; justify-content: space-between; font-weight: bold; font-size: 0.85rem; border-top: 1px dashed var(--border-color); padding-top: 6px;">
              <span>ISR Estimado a Pagar SAT:</span>
              <span style="color: #f59e0b;">Q${isrProyectado.toFixed(2)}</span>
            </div>
          </div>

          <!-- ISO -->
          <div style="background: rgba(255,255,255,0.01); border: 1px solid var(--border-color); border-radius: 6px; padding: 12px;">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px;">
              <strong>Impuesto de Solidaridad (ISO)</strong>
              <span style="font-size: 0.72rem; font-weight: bold; background: rgba(239,68,68,0.1); color: #ef4444; padding: 2px 6px; border-radius: 4px;">Mensual (1%)</span>
            </div>
            <p style="font-size: 0.75rem; color: var(--text-muted); margin: 0 0 8px 0;">Estimación correspondiente al 1% de los ingresos acumulados del periodo fiscal actual.</p>
            <div style="display: flex; justify-content: space-between; font-weight: bold; font-size: 0.85rem; border-top: 1px dashed var(--border-color); padding-top: 6px;">
              <span>ISO Estimado a Pagar SAT:</span>
              <span style="color: #ef4444;">Q${isoProyectado.toFixed(2)}</span>
            </div>
          </div>
        </div>
      </div>

      <!-- Seguridad Social (IGSS) -->
      <div class="glass-card" style="padding: 1.25rem;">
        <h3 style="font-size: 1rem; color: var(--accent-primary); margin-bottom: 1rem; border-bottom: 2px solid var(--accent-primary); padding-bottom: 6px;">Cuota de Seguridad Social (IGSS)</h3>
        
        <div style="background: rgba(255,255,255,0.01); border: 1px solid var(--border-color); border-radius: 6px; padding: 12px; height: calc(100% - 40px); box-sizing: border-box; display: flex; flex-direction: column; justify-content: space-between;">
          <div>
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px;">
              <strong>Planilla de Previsión Social IGSS</strong>
              <span style="font-size: 0.72rem; font-weight: bold; background: rgba(34,197,94,0.1); color: #22c55e; padding: 2px 6px; border-radius: 4px;">Cuota Mensual</span>
            </div>
            
            <div style="font-size: 0.8rem; color: var(--text-muted); display: flex; flex-direction: column; gap: 8px;">
              <div style="display: flex; justify-content: space-between; border-bottom: 1px dashed var(--border-color); padding-bottom: 6px;">
                <span>IGSS Retención Laboral (4.83%):</span>
                <strong style="color: var(--text-primary);">Q${igssLaboral.toFixed(2)}</strong>
              </div>
              <div style="display: flex; justify-content: space-between; border-bottom: 1px dashed var(--border-color); padding-bottom: 6px;">
                <span>IGSS Provisión Patronal (10.67%):</span>
                <strong style="color: var(--text-primary);">Q${igssPatronal.toFixed(2)}</strong>
              </div>
            </div>
            
            <p style="font-size: 0.72rem; color: var(--text-muted); line-height: 1.4; margin-top: 15px; font-style: italic;">
              * La retención laboral del 4.83% es descontada automáticamente del sueldo neto del empleado. La cuota patronal del 10.67% corre a cuenta de la clínica hospitalaria.
            </p>
          </div>

          <div style="display: flex; justify-content: space-between; font-weight: bold; font-size: 0.95rem; background: rgba(0,0,0,0.15); padding: 12px; border-radius: 4px; border: 1px solid var(--border-color); margin-top: 20px;">
            <span>Total a Liquidar IGSS:</span>
            <span style="color: #22c55e;">Q${(igssLaboral + igssPatronal).toFixed(2)}</span>
          </div>
        </div>
      </div>

    </div>
  `;
}

function calculateAccountBalance(state, accountName) {
  let balance = 0;
  const entries = state.administracion_contabilidad || [];

  entries.forEach(e => {
    (e.details || []).forEach(d => {
      if (d.account === accountName) {
        if (d.type === 'Debe') {
          balance += parseFloat(d.amount) || 0;
        } else if (d.type === 'Haber') {
          balance -= parseFloat(d.amount) || 0;
        }
      }
    });
  });

  // Las cuentas de pasivos, patrimonio e ingresos tienen naturaleza acreedora (Haber aumenta, Debe disminuye)
  // Multiplicamos por -1 para mostrarlas con saldo positivo
  const creditNatureAccounts = [
    'Capital Autorizado',
    'Cuentas por Pagar (Proveedores)',
    'Cuentas por Pagar (Nómina Neta)',
    'Retenciones por Pagar (IGSS Laboral)',
    'Retenciones por Pagar (IGSS Patronal)',
    'IVA por Pagar (Débito Fiscal)',
    'Ingresos por Servicios Médicos',
    'Ingresos por Venta de Medicamentos'
  ];

  if (creditNatureAccounts.includes(accountName)) {
    balance = balance * -1;
  }

  return Math.max(0, balance);
}

// ==========================================
// 🛒 SUBMÓDULO: COMPRAS
// ==========================================
function renderComprasTab(container, state) {
  container.innerHTML = `
    <div style="display: grid; grid-template-columns: 1.1fr 0.9fr; gap: 20px; align-items: start;">
      
      <!-- Columna Izquierda: Formulario de Registro de Compras -->
      <div class="glass-card" style="padding: 1.25rem;">
        <h3 style="font-size: 1rem; color: var(--accent-primary); margin-bottom: 1rem;">Registrar Factura de Compra</h3>
        
        <form id="admin-purchase-form" style="display: flex; flex-direction: column; gap: 12px;">
          <div class="form-row" style="display: grid; grid-template-columns: 1.2fr 0.8fr; gap: 10px;">
            <div class="form-group">
              <label>Proveedor</label>
              <input type="text" id="p-provider" required placeholder="Nombre de la distribuidora o farmacéutica">
            </div>
            <div class="form-group">
              <label>No. Factura</label>
              <input type="text" id="p-invoice-num" required placeholder="E-XXXXXXX">
            </div>
          </div>

          <div class="form-row" style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
            <div class="form-group">
              <label>Fecha de Compra</label>
              <input type="date" id="p-date" required value="${new Date().toISOString().substring(0, 10)}">
            </div>
            <div class="form-group">
              <label>Tipo de Compra</label>
              <select id="p-type" required>
                <option value="contado">💵 Contado (Pago inmediato)</option>
                <option value="credito">💳 Crédito (Cuenta por pagar)</option>
              </select>
            </div>
          </div>

          <!-- Asistente para agregar artículos a la factura -->
          <div style="border: 1px dashed var(--border-color); border-radius: 6px; padding: 12px; background: rgba(0,0,0,0.15);">
            <h4 style="margin: 0 0 8px 0; font-size: 0.82rem; color: var(--accent-primary);">Detalle de Artículos / Insumos:</h4>
            <div style="display: flex; flex-direction: column; gap: 8px;">
              <div style="display: flex; gap: 8px;">
                <input type="text" id="p-item-name" placeholder="Nombre del medicamento o material" style="flex: 2; padding: 6px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.8rem;">
                <select id="p-item-category" style="flex: 1.2; padding: 6px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.8rem;">
                  <option value="Medicamentos">💊 Medicamentos</option>
                  <option value="Material Médico Quirúrgico">🩹 Material Médico</option>
                  <option value="Otros">📦 Otros Gastos</option>
                </select>
              </div>
              <div style="display: flex; gap: 8px; align-items: center;">
                <input type="number" id="p-item-qty" placeholder="Cant" min="1" step="1" value="10" style="width: 70px; padding: 6px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.8rem;">
                <input type="number" id="p-item-price" placeholder="P. Unit" min="0.01" step="0.01" value="15.00" style="flex: 1; padding: 6px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.8rem;">
                <button type="button" class="btn btn-secondary btn-small" id="btn-add-purchase-item" style="font-size: 0.75rem; padding: 6px 12px;">➕ Añadir</button>
              </div>
            </div>

            <!-- Listado temporal de artículos añadidos -->
            <div id="p-temp-items-list" style="margin-top: 10px; max-height: 120px; overflow-y: auto; display: flex; flex-direction: column; gap: 4px; font-size: 0.78rem;">
              <!-- Se inyectan -->
            </div>
          </div>

          <div style="display: flex; justify-content: space-between; align-items: center; background: rgba(0,0,0,0.2); padding: 10px; border-radius: 4px; border: 1px solid var(--border-color);">
            <span>TOTAL FACTURADO:</span>
            <strong id="purchase-grand-total" style="color: var(--accent-secondary); font-size: 1.15rem;">Q0.00</strong>
          </div>

          <button type="submit" class="btn btn-primary" style="width: 100%; padding: 10px; font-weight: 600; font-size: 0.9rem;">
            📥 Registrar Compra
          </button>
        </form>
      </div>

      <!-- Columna Derecha: Listado Histórico de Compras -->
      <div class="glass-card" style="padding: 1.25rem;">
        <h3 style="font-size: 1rem; color: var(--accent-primary); margin-bottom: 1rem;">Historial de Compras</h3>
        <div style="max-height: 440px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px;">
          ${(state.administracion_compras || []).length === 0 
            ? `<div style="text-align: center; color: var(--text-muted); font-style: italic; padding: 20px 0; font-size: 0.85rem;">No hay registros de compras.</div>`
            : state.administracion_compras.map(p => `
                <div style="border: 1px solid var(--border-color); border-radius: 6px; background: rgba(255,255,255,0.01); padding: 10px; font-size: 0.82rem;">
                  <div style="display: flex; justify-content: space-between; border-bottom: 1px dashed var(--border-color); padding-bottom: 4px; margin-bottom: 4px; font-size: 0.72rem; color: var(--text-muted);">
                    <span>Fac: ${p.invoiceNumber} | ${p.type.toUpperCase()}</span>
                    <span>📅 ${new Date(p.date).toLocaleDateString('es-GT')}</span>
                  </div>
                  <strong>${p.provider}</strong><br>
                  <span style="font-size: 0.75rem; color: var(--text-muted);">${p.items.map(i => `${i.name} (x${i.qty})`).join(', ')}</span>
                  <div style="text-align: right; font-weight: bold; color: var(--accent-secondary); margin-top: 4px; font-size: 0.85rem;">Q${parseFloat(p.total).toFixed(2)}</div>
                </div>
              `).join('')
          }
        </div>
      </div>

    </div>
  `;

  // Bind Item Adding Action
  const btnAddItem = document.getElementById('btn-add-purchase-item');
  const itemNameInput = document.getElementById('p-item-name');
  const itemCatInput = document.getElementById('p-item-category');
  const itemQtyInput = document.getElementById('p-item-qty');
  const itemPriceInput = document.getElementById('p-item-price');
  const tempContainer = document.getElementById('p-temp-items-list');
  const grandTotalText = document.getElementById('purchase-grand-total');

  const updatePurchaseItemsUi = () => {
    tempContainer.innerHTML = '';
    let total = 0;
    
    tempPurchaseItems.forEach((item, idx) => {
      const subtotal = item.qty * item.price;
      total += subtotal;

      const itemDiv = document.createElement('div');
      itemDiv.style.display = 'flex';
      itemDiv.style.justify = 'space-between';
      itemDiv.style.alignItems = 'center';
      itemDiv.style.background = 'rgba(255,255,255,0.02)';
      itemDiv.style.padding = '4px 8px';
      itemDiv.style.borderRadius = '4px';
      itemDiv.style.border = '1px solid var(--border-color)';
      itemDiv.innerHTML = `
        <span><strong>${item.name}</strong> (${item.category}) | ${item.qty} uds x Q${item.price.toFixed(2)}</span>
        <div>
          <span style="font-weight: bold; margin-right: 8px;">Q${subtotal.toFixed(2)}</span>
          <button type="button" class="btn-remove-p-item" data-idx="${idx}" style="background: none; border: none; color: var(--accent-danger); cursor: pointer; font-weight: bold; font-size: 0.85rem;">❌</button>
        </div>
      `;

      itemDiv.querySelector('.btn-remove-p-item').addEventListener('click', () => {
        tempPurchaseItems.splice(idx, 1);
        updatePurchaseItemsUi();
      });

      tempContainer.appendChild(itemDiv);
    });

    grandTotalText.textContent = `Q${total.toFixed(2)}`;
  };

  btnAddItem.addEventListener('click', () => {
    const name = itemNameInput.value.trim();
    const cat = itemCatInput.value;
    const qty = parseInt(itemQtyInput.value) || 0;
    const price = parseFloat(itemPriceInput.value) || 0;

    if (!name) {
      alert("Ingrese el nombre del artículo.");
      return;
    }
    if (qty <= 0 || price <= 0) {
      alert("Cantidad y precio unitario deben ser mayores a cero.");
      return;
    }

    tempPurchaseItems.push({
      id: 'it-' + Date.now() + '-' + Math.floor(Math.random() * 1000),
      name: name,
      category: cat,
      qty: qty,
      price: price
    });

    itemNameInput.value = '';
    itemQtyInput.value = '10';
    itemPriceInput.value = '15.00';
    itemNameInput.focus();

    updatePurchaseItemsUi();
  });

  // Bind Submit Purchase Form
  document.getElementById('admin-purchase-form').addEventListener('submit', (e) => {
    e.preventDefault();

    if (tempPurchaseItems.length === 0) {
      alert("Debe agregar al menos un artículo a la factura de compra.");
      return;
    }

    const provider = document.getElementById('p-provider').value;
    const invoiceNum = document.getElementById('p-invoice-num').value;
    const date = document.getElementById('p-date').value;
    const type = document.getElementById('p-type').value;

    let total = 0;
    tempPurchaseItems.forEach(i => total += (i.qty * i.price));

    const newPurchase = {
      id: 'PUR-' + Date.now(),
      provider: provider,
      invoiceNumber: invoiceNum,
      date: date,
      type: type,
      items: tempPurchaseItems,
      total: total
    };

    state.administracion_compras.unshift(newPurchase);

    // Ejecutar Cloud Function local para integración en segundo plano
    const stockUpdated = simulateOnPurchaseCreated(newPurchase, state);

    saveAppState(state);

    alert(`✅ Factura de compra registrada con éxito. Se actualizó el Libro Diario y ${stockUpdated ? 'el stock en Farmacia.' : 'el inventario local.'}`);
    
    // Limpiar variables temporales y recargar pestaña
    tempPurchaseItems = [];
    renderComprasTab(container, state);
  });
}

// ==========================================
// 👥 SUBMÓDULO: RECURSOS HUMANOS (RRHH)
// ==========================================
function renderRrhhTab(container, state) {
  state = getAppState() || state;
  state.administracion_employees = state.administracion_employees || [];
  state.administracion_asistencias = state.administracion_asistencias || [];
  state.administracion_asistencias_audit = state.administracion_asistencias_audit || [];

  // Asegurar que todos los colaboradores existentes tengan asignado su código correlativo
  backfillEmployeeCodes(state);

  const currentUser = state.currentUser;
  const roleLower = String(currentUser && currentUser.role || '').toLowerCase().normalize("NFD").replace(/[\u0300-\u036f]/g, "");
  const nameLower = String(currentUser && currentUser.name || '').toLowerCase();
  const userId = String(currentUser && currentUser.id || '').toLowerCase();

  const isFullAdmin = roleLower.includes('administrador') || 
                      roleLower.includes('admin') || 
                      roleLower.includes('medico 1') || 
                      roleLower.includes('medico_1') || 
                      roleLower.includes('medico1') || 
                      roleLower.includes('atribuciones administrador') || 
                      userId === 'u-med-1' || 
                      nameLower.includes('administrador');

  const isNurse = roleLower.includes('enfermero') || 
                  roleLower.includes('enfermera') || 
                  roleLower.includes('enfermeria') || 
                  roleLower.startsWith('enf') || 
                  nameLower.startsWith('enf.');

  // Si es enfermero y no es administrador general, restringir a Depto. Enfermería o Asistencia
  if (isNurse && !isFullAdmin) {
    if (activeRrhhSubTab !== 'enfermeria' && activeRrhhSubTab !== 'asistencia') {
      activeRrhhSubTab = 'enfermeria';
    }
  }

  const subTabsHtml = (isNurse && !isFullAdmin) ? `
    <!-- Sub-Pestañas de RRHH para Enfermería -->
    <div style="display: flex; gap: 10px; margin-bottom: 1.25rem; font-size: 0.85rem; overflow-x: auto; padding-bottom: 4px;">
      <button class="btn ${activeRrhhSubTab === 'enfermeria' ? 'btn-primary' : 'btn-secondary'}" id="rrhh-subtab-enfermeria" style="padding: 6px 14px;">👩‍⚕️ Depto. Enfermería</button>
      <button class="btn ${activeRrhhSubTab === 'asistencia' ? 'btn-primary' : 'btn-secondary'}" id="rrhh-subtab-asistencia" style="padding: 6px 14px;">🕒 Control de Asistencia</button>
    </div>
  ` : `
    <!-- Sub-Pestañas de RRHH Completas -->
    <div style="display: flex; gap: 10px; margin-bottom: 1.25rem; font-size: 0.85rem; overflow-x: auto; padding-bottom: 4px;">
      <button class="btn ${activeRrhhSubTab === 'empleados' ? 'btn-primary' : 'btn-secondary'}" id="rrhh-subtab-empleados" style="padding: 6px 14px;">👔 Gestión de Empleados</button>
      <button class="btn ${activeRrhhSubTab === 'enfermeria' ? 'btn-primary' : 'btn-secondary'}" id="rrhh-subtab-enfermeria" style="padding: 6px 14px;">👩‍⚕️ Depto. Enfermería</button>
      <button class="btn ${activeRrhhSubTab === 'asistencia' ? 'btn-primary' : 'btn-secondary'}" id="rrhh-subtab-asistencia" style="padding: 6px 14px;">🕒 Control de Asistencia</button>
      <button class="btn ${activeRrhhSubTab === 'reportes' ? 'btn-primary' : 'btn-secondary'}" id="rrhh-subtab-reportes" style="padding: 6px 14px;">📊 Reportes de Asistencia</button>
      <button class="btn ${activeRrhhSubTab === 'nomina' ? 'btn-primary' : 'btn-secondary'}" id="rrhh-subtab-nomina" style="padding: 6px 14px;">🏦 Nómina Mensual</button>
    </div>
  `;

  container.innerHTML = `
    ${subTabsHtml}

    <div id="rrhh-subtab-content">
      <!-- Se inyecta según sub-pestaña activa -->
    </div>
  `;

  const bindRrhhSubTab = (id, subTabName) => {
    const el = document.getElementById(id);
    if (el) {
      el.addEventListener('click', () => {
        activeRrhhSubTab = subTabName;
        renderRrhhTab(container, state);
      });
    }
  };

  bindRrhhSubTab('rrhh-subtab-empleados', 'empleados');
  bindRrhhSubTab('rrhh-subtab-enfermeria', 'enfermeria');
  bindRrhhSubTab('rrhh-subtab-asistencia', 'asistencia');
  bindRrhhSubTab('rrhh-subtab-reportes', 'reportes');
  bindRrhhSubTab('rrhh-subtab-nomina', 'nomina');

  const subArea = document.getElementById('rrhh-subtab-content');

  if (activeRrhhSubTab === 'empleados' && (!isNurse || isFullAdmin)) {
    renderRrhhEmpleados(subArea, state);
  } else if (activeRrhhSubTab === 'enfermeria') {
    renderRrhhEnfermeria(subArea, state);
  } else if (activeRrhhSubTab === 'asistencia') {
    renderRrhhAsistencia(subArea, state);
  } else if (activeRrhhSubTab === 'reportes' && (!isNurse || isFullAdmin)) {
    renderRrhhReportes(subArea, state);
  } else if (activeRrhhSubTab === 'nomina' && (!isNurse || isFullAdmin)) {
    renderRrhhNomina(subArea, state);
  } else {
    // Default seguro para rol enfermero
    renderRrhhEnfermeria(subArea, state);
  }
}

// Notificación flotante (Toast) visible para confirmaciones y errores de base de datos en Administración / RRHH
function showAdminToast(message, type = 'success', durationMs = 4200) {
  if (typeof document === 'undefined') return;
  let toast = document.getElementById('admin-floating-toast');
  if (!toast) {
    toast = document.createElement('div');
    toast.id = 'admin-floating-toast';
    toast.style.cssText = 'position: fixed; bottom: 24px; right: 24px; z-index: 999999; padding: 12px 18px; border-radius: 10px; font-size: 0.86rem; font-weight: 700; color: #ffffff; box-shadow: 0 12px 30px rgba(0,0,0,0.38); transition: opacity 0.25s ease, transform 0.25s ease; pointer-events: none; max-width: 460px; line-height: 1.4; white-space: pre-line;';
    document.body.appendChild(toast);
  }
  const bg = type === 'error' ? '#dc2626' : type === 'warning' ? '#d97706' : type === 'info' ? '#0284c7' : '#16a34a';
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

/**
 * Ejecuta de forma ATÓMICA el guardado de empleados y la sincronización automática
 * con el Rol de Turnos de Enfermería dentro de un único WriteBatch de Firestore.
 * Espera confirmación real de la base de datos ANTES de actualizar el estado en memoria.
 */
async function persistEmployeesWithRosterSync(liveState, nextEmployees, changeEvent) {
  const workingEmployees = JSON.parse(JSON.stringify(nextEmployees || []));
  const workingRoles = JSON.parse(JSON.stringify(liveState.administracion_enfermeria_roles || []));

  const rosterSync = syncEmployeeWithNursingRosters(workingEmployees, workingRoles, changeEvent);

  const catalogsToCommit = {
    administracion_employees: workingEmployees
  };
  if (rosterSync.changed) {
    catalogsToCommit.administracion_enfermeria_roles = rosterSync.roles;
  }

  // Escritura atómica confirmada en Firestore (si falla, lanza error y NO altera liveState)
  await saveCatalogsAtomic(catalogsToCommit);

  // Confirmado por Firestore: actualizar estado en memoria
  liveState.administracion_employees = workingEmployees;
  if (rosterSync.changed) {
    liveState.administracion_enfermeria_roles = rosterSync.roles;
  }

  return { ok: true, rosterSync };
}

// Empleados y Recomendador de Contrataciones
function renderRrhhEmpleados(container, state) {
  // Usar siempre el estado más reciente en memoria
  const freshState = getAppState();
  if (freshState) state = freshState;

  // Asegurar que todos los colaboradores tengan su código correlativo asignado
  backfillEmployeeCodes(state);

  // Calcular balance actual en Caja y Bancos para alimentar el algoritmo recomendador
  const cashBalance = calculateAccountBalance(state, 'Caja y Bancos');
  
  // Calcular promedios de utilidad neta para validación financiera extra (ingresos vs gastos contables)
  const totalIncome = calculateAccountBalance(state, 'Ingresos por Servicios Médicos') + calculateAccountBalance(state, 'Ingresos por Venta de Medicamentos');
  const totalExpense = calculateAccountBalance(state, 'Gastos de Administración (Sueldos)') + calculateAccountBalance(state, 'Gastos de Administración (Bonificación Incentivo)') + calculateAccountBalance(state, 'Gastos de Administración (Cuota Patronal IGSS)');
  const utilityBalance = totalIncome - totalExpense;

  const isEditing = editingEmployeeId !== null;
  const editingEmp = isEditing ? (state.administracion_employees || []).find(e => e.id === editingEmployeeId) : null;

  container.innerHTML = `
    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 20px; align-items: start;">
      
      <!-- Registrar / Modificar Empleado -->
      <div class="glass-card" style="padding: 1.25rem;">
        <h3 style="font-size: 1rem; color: var(--accent-primary); margin-bottom: 1rem; font-family: var(--font-heading);">
          ${isEditing ? '✏️ Modificar Colaborador' : '📝 Registrar Nuevo Colaborador'}
        </h3>
        
        <form id="admin-employee-form" style="display: flex; flex-direction: column; gap: 12px;">
          <div class="form-group">
            <label>Nombre Completo *</label>
            <input type="text" id="e-name" required placeholder="Nombre y Apellidos del empleado" value="${editingEmp ? editingEmp.name : ''}">
          </div>

          <div class="form-row" style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
            <div class="form-group">
              <label>Puesto / Cargo *</label>
              <input type="text" id="e-position" required placeholder="Médico, Enfermero, Recepcionista..." value="${editingEmp ? editingEmp.position : ''}">
            </div>
            <div class="form-group">
              <label>Departamento / Servicio *</label>
              <select id="e-department" required style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px;">
                <option value="" disabled ${!editingEmp || !editingEmp.department ? 'selected' : ''}>-- Seleccione Departamento --</option>
                <option value="Enfermería" ${editingEmp && editingEmp.department === 'Enfermería' ? 'selected' : ''}>Departamento de Enfermería</option>
                <option value="Hospitalización" ${editingEmp && editingEmp.department === 'Hospitalización' ? 'selected' : ''}>Hospitalización / Encamamiento</option>
                <option value="Emergencias" ${editingEmp && editingEmp.department === 'Emergencias' ? 'selected' : ''}>Emergencias y Observación</option>
                <option value="Farmacia" ${editingEmp && editingEmp.department === 'Farmacia' ? 'selected' : ''}>Farmacia e Inventarios</option>
                <option value="Quirófano" ${editingEmp && editingEmp.department === 'Quirófano' ? 'selected' : ''}>Quirófano y Cirugía</option>
                <option value="Laboratorio" ${editingEmp && editingEmp.department === 'Laboratorio' ? 'selected' : ''}>Laboratorio Clínico</option>
                <option value="Imagenología" ${editingEmp && editingEmp.department === 'Imagenología' ? 'selected' : ''}>Imagenología y Rayos X</option>
                <option value="Consulta Externa" ${editingEmp && editingEmp.department === 'Consulta Externa' ? 'selected' : ''}>Consulta Externa</option>
                <option value="Administración" ${editingEmp && editingEmp.department === 'Administración' ? 'selected' : ''}>Administración y Caja</option>
                <option value="Lavandería" ${editingEmp && editingEmp.department === 'Lavandería' ? 'selected' : ''}>Lavandería</option>
                <option value="Limpieza y Mantenimiento" ${editingEmp && editingEmp.department === 'Limpieza y Mantenimiento' ? 'selected' : ''}>Limpieza y Mantenimiento</option>
                <option value="Mantenimiento" ${editingEmp && editingEmp.department === 'Mantenimiento' ? 'selected' : ''}>Mantenimiento y Servicios</option>
              </select>
            </div>
          </div>

          <div class="form-row" style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
            <div class="form-group">
              <label>Turno / Horario *</label>
              <select id="e-shift" required style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px;">
                <option value="Matutino (07:00 - 13:00)">Matutino (07:00 - 13:00)</option>
                <option value="Vespertino (13:00 - 19:00)">Vespertino (13:00 - 19:00)</option>
                <option value="Nocturno (19:00 - 07:00)">Nocturno (19:00 - 07:00)</option>
                <option value="Mixto (07:00 - 19:00)">Mixto (07:00 - 19:00)</option>
                <option value="8 Horas (07:00 - 16:00)">8 Horas (07:00 - 16:00)</option>
                <option value="18 Horas (19:00 - 13:00)">18 Horas (19:00 - 13:00)</option>
                <option value="24 Horas (07:00 - 07:00)">24 Horas (07:00 - 07:00)</option>
                <option value="Rotativo (Rol de Turnos)">Rotativo (Según Rol de Turnos)</option>
              </select>
            </div>
            <div class="form-group">
              <label>Número de WhatsApp (E.164) *</label>
              <input type="text" id="e-whatsapp" required placeholder="+502 5555-1234 o 50255551234" value="${editingEmp ? (editingEmp.whatsapp_number || editingEmp.phone || '') : '+502 '}">
            </div>
          </div>

          <div class="form-row" style="display: grid; grid-template-columns: ${isEditing ? '1fr 1fr 0.8fr' : '1.2fr 0.8fr'}; gap: 10px;">
            <div class="form-group">
              <label>Salario Propuesto Mensual (Q) *</label>
              <input type="number" id="e-salary" required min="0.01" step="any" value="${editingEmp ? editingEmp.salary : '4500.00'}">
            </div>
            <div class="form-group">
              <label>Fecha de Contratación *</label>
              <input type="date" id="e-date" required value="${editingEmp && editingEmp.hireDate ? editingEmp.hireDate.substring(0, 10) : new Date().toISOString().substring(0, 10)}">
            </div>
            ${isEditing ? `
              <div class="form-group">
                <label>Estado Laboral *</label>
                <select id="e-status" required style="width: 100%; padding: 8px; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px;">
                  <option value="Activo" ${!editingEmp || editingEmp.status !== 'Inactivo' ? 'selected' : ''}>Activo</option>
                  <option value="Inactivo" ${editingEmp && editingEmp.status === 'Inactivo' ? 'selected' : ''}>Inactivo (Baja)</option>
                </select>
              </div>
            ` : ''}
          </div>

          <!-- Widget Algoritmo Recomendador -->
          <div style="background: rgba(255,255,255,0.02); border: 1px solid var(--border-color); border-radius: 6px; padding: 12px;">
            <h4 style="margin: 0 0 8px 0; font-size: 0.82rem; color: var(--text-muted);">Recomendador Financiero de Viabilidad</h4>
            
            <div style="font-size: 0.78rem; color: var(--text-muted); display: grid; grid-template-columns: 1.4fr 0.6fr; gap: 6px; margin-bottom: 8px;">
              <span>Salario Base Propuesto:</span>
              <span style="text-align: right;" id="rec-base-salary">Q0.00</span>
              <span style="font-weight: bold; color: var(--text-primary);">Costo Total de Contratación:</span>
              <span style="text-align: right; font-weight: bold; color: var(--text-primary);" id="rec-total-cost">Q0.00</span>
            </div>

            <div style="display: flex; justify-content: space-between; align-items: center; border-top: 1px dashed var(--border-color); padding-top: 8px; margin-top: 8px;">
              <span style="font-size: 0.82rem; font-weight: 500;">Estado de Viabilidad:</span>
              <span id="rec-verdict-badge" style="padding: 4px 10px; border-radius: 12px; font-size: 0.72rem; font-weight: bold; color: white;">Calculando...</span>
            </div>
          </div>

          <div style="display: flex; gap: 10px;">
            <button type="submit" class="btn btn-primary" style="flex: 1; padding: 10px; font-weight: 600; font-size: 0.9rem;">
              ${isEditing ? '💾 Guardar Cambios' : '📝 Contratar Empleado'}
            </button>
            ${isEditing ? `
              <button type="button" id="btn-cancel-employee-edit" class="btn btn-secondary" style="padding: 10px; font-weight: 600; font-size: 0.9rem;">
                Cancelar
              </button>
            ` : ''}
          </div>
        </form>
      </div>

      <!-- Listado de Colaboradores Registrados -->
      <div class="glass-card" style="padding: 1.25rem;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem; flex-wrap: wrap; gap: 8px;">
          <h3 style="font-size: 1rem; color: var(--accent-primary); margin: 0; font-family: var(--font-heading);">Colaboradores Activos</h3>
          <div style="display: flex; gap: 6px; align-items: center;">
            <button class="btn btn-secondary btn-small" id="btn-sync-all-codes" style="font-size: 0.72rem; padding: 3px 8px; color: var(--accent-primary);" title="Sincronizar y auto-asignar códigos correlativos a todo el personal">🔄 Sincronizar Códigos</button>
            <span style="font-size: 0.75rem; background: rgba(0,242,254,0.1); color: var(--accent-primary); padding: 2px 8px; border-radius: 10px; font-weight: bold;">
              ${(state.administracion_employees || []).length} Registrados
            </span>
          </div>
        </div>
        
        <div style="max-height: 480px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px;">
          ${(state.administracion_employees || []).length === 0 
            ? `<div style="text-align: center; color: var(--text-muted); font-style: italic; padding: 20px 0; font-size: 0.85rem;">No se registran colaboradores activos.</div>`
            : state.administracion_employees.map(e => `
                <div style="border: 1px solid var(--border-color); border-radius: 6px; background: rgba(255,255,255,0.01); padding: 10px; font-size: 0.82rem; display: flex; justify-content: space-between; align-items: flex-start; gap: 10px;">
                  <div style="flex: 1; display: flex; gap: 10px; align-items: flex-start;">
                    ${e.face_photo 
                      ? `<img src="${e.face_photo}" style="width: 44px; height: 44px; border-radius: 50%; object-fit: cover; border: 2px solid #00f2fe; margin-top: 2px; flex-shrink: 0; box-shadow: 0 0 10px rgba(0,242,254,0.3);" alt="Foto Facial">` 
                      : `<div style="width: 44px; height: 44px; border-radius: 50%; background: rgba(0,242,254,0.08); color: #00f2fe; display: flex; align-items: center; justify-content: center; font-size: 1.2rem; flex-shrink: 0; margin-top: 2px; border: 1px dashed rgba(0,242,254,0.3);">👤</div>`}
                    <div style="flex: 1;">
                      <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                        <span style="background: rgba(0, 242, 254, 0.15); color: var(--accent-primary); padding: 1px 6px; border-radius: 4px; font-family: monospace; font-weight: bold; font-size: 0.75rem;">
                          ${e.employee_code || 'EMP-S/C'}
                        </span>
                        <strong style="font-size: 0.88rem; color: var(--text-primary);">${e.name}</strong>
                        ${e.status === 'Inactivo'
                          ? `<span style="background: rgba(239,68,68,0.18); color: #f87171; padding: 1px 6px; border-radius: 4px; font-size: 0.68rem; font-weight: 700;">🔴 Inactivo</span>`
                          : `<span style="background: rgba(34,197,94,0.14); color: #4ade80; padding: 1px 6px; border-radius: 4px; font-size: 0.68rem; font-weight: 700;">🟢 Activo</span>`}
                        ${isActiveRosterNurse(e)
                          ? `<span style="background: rgba(14,165,233,0.16); color: #38bdf8; padding: 1px 6px; border-radius: 4px; font-size: 0.68rem; font-weight: 700;" title="Sincronizado automáticamente con el Rol de Turnos de Enfermería">📅 En Rol de Turnos</span>`
                          : ''}
                        ${e.face_descriptor ? `<span style="background: rgba(34,197,94,0.15); color: #22c55e; padding: 1px 6px; border-radius: 4px; font-size: 0.7rem; font-weight: 600;">👤 Rostro Enrolado</span>` : `<span style="background: rgba(239,68,68,0.1); color: #f87171; padding: 1px 6px; border-radius: 4px; font-size: 0.7rem;">⚠️ Sin Rostro</span>`}
                      </div>
                      <span style="font-size: 0.75rem; color: var(--text-muted); display: block; margin-top: 3px;">
                        ${e.position} &bull; <strong style="color: #cbd5e1;">${e.department || 'General'}</strong> &bull; Turno: ${e.shift || 'Matutino'}
                        ${isDoctorOrPhysician(e) ? `<span style="margin-left: 6px; background: rgba(59,130,246,0.15); color: #60a5fa; padding: 1px 6px; border-radius: 4px; font-size: 0.7rem; font-weight: 500;">🩺 Honorarios Médicos (Exento de Nómina)</span>` : `<span style="margin-left: 6px; background: rgba(34,197,94,0.15); color: #4ade80; padding: 1px 6px; border-radius: 4px; font-size: 0.7rem; font-weight: 500;">💼 En Planilla Mensual</span>`}
                      </span>
                      <span style="font-size: 0.73rem; color: var(--accent-secondary); display: block; margin-top: 2px;">
                        📱 WhatsApp: ${e.whatsapp_number || e.phone || 'No asignado'} &bull; Sueldo: Q${parseFloat(e.salary).toFixed(2)}
                      </span>
                      <div style="display: flex; gap: 6px; margin-top: 5px; font-size: 0.7rem;">
                        <span style="background: rgba(239,68,68,0.1); color: #ef4444; padding: 1px 6px; border-radius: 4px;">Faltas: ${e.absences || 0}</span>
                        <span style="background: rgba(245,158,11,0.1); color: #f59e0b; padding: 1px 6px; border-radius: 4px;">Amonestaciones: ${e.warnings || 0}</span>
                      </div>
                    </div>
                  </div>

                  <div style="display: flex; flex-direction: column; gap: 4px; min-width: 110px;">
                    <button class="btn btn-secondary btn-small btn-enroll-face" data-id="${e.id}" style="font-size: 0.7rem; padding: 2px 4px; color: #00f2fe;" title="Enrolar o actualizar rostro con cámara">📸 ${e.face_descriptor ? 'Rostro OK' : 'Enrolar'}</button>
                    <button class="btn btn-secondary btn-small btn-edit-emp" data-id="${e.id}" style="font-size: 0.7rem; padding: 2px 4px;">✏️ Editar</button>
                    <button class="btn btn-secondary btn-small btn-resend-whatsapp" data-id="${e.id}" style="font-size: 0.7rem; padding: 2px 4px; color: #22c55e;">📲 Enviar Código</button>
                    <button class="btn btn-secondary btn-small btn-add-absence" data-id="${e.id}" style="font-size: 0.7rem; padding: 2px 4px;">➕ Falta</button>
                    <button class="btn btn-secondary btn-small btn-add-warning" data-id="${e.id}" style="font-size: 0.7rem; padding: 2px 4px;">⚠️ Amonestar</button>
                    ${e.resignationDoc ? `
                      <button class="btn btn-secondary btn-small btn-view-emp-resignation" data-id="${e.id}" style="font-size: 0.7rem; padding: 2px 4px; color: #38bdf8; border-color: rgba(56,189,248,0.3);" title="Ver Carta de Renuncia">📄 Doc. Renuncia</button>
                    ` : ''}
                    <button class="btn btn-small btn-fire-emp" data-id="${e.id}" style="font-size: 0.7rem; padding: 2px 4px; background: rgba(239,68,68,0.15); color: #ef4444; border: 1px solid rgba(239,68,68,0.3);">Dar de Baja</button>
                  </div>
                </div>
              `).join('')
          }
        </div>
      </div>

    </div>
  `;

  // Algoritmo recomendador
  const salaryInput = document.getElementById('e-salary');
  const baseSalaryText = document.getElementById('rec-base-salary');
  const totalCostText = document.getElementById('rec-total-cost');
  const badge = document.getElementById('rec-verdict-badge');

  const executeRecommendationAlgorithm = () => {
    const salary = parseFloat(salaryInput.value) || 0;
    const totalCost = salary;

    baseSalaryText.textContent = `Q${salary.toFixed(2)}`;
    totalCostText.textContent = `Q${totalCost.toFixed(2)}`;

    const availableFunds = (cashBalance * 0.6) + (utilityBalance * 0.4);

    if (availableFunds > (totalCost * 3.5)) {
      badge.textContent = 'VIABLE';
      badge.style.background = '#22c55e';
    } else if (availableFunds >= (totalCost * 1.5)) {
      badge.textContent = 'AJUSTADO';
      badge.style.background = '#f59e0b';
    } else {
      badge.textContent = 'RIESGO DE SOBREGUIRO';
      badge.style.background = '#ef4444';
    }
  };

  // Configuración de Horarios / Turnos aplicables según Departamento
  const deptSelect = document.getElementById('e-department');
  const shiftSelect = document.getElementById('e-shift');

  const nursingShifts = [
    { value: 'Matutino (07:00 - 13:00)', label: 'Matutino (07:00 - 13:00)', short: 'Matutino' },
    { value: 'Vespertino (13:00 - 19:00)', label: 'Vespertino (13:00 - 19:00)', short: 'Vespertino' },
    { value: 'Nocturno (19:00 - 07:00)', label: 'Nocturno (19:00 - 07:00)', short: 'Nocturno' },
    { value: 'Mixto (07:00 - 19:00)', label: 'Mixto (07:00 - 19:00)', short: 'Mixto' },
    { value: '8 Horas (07:00 - 16:00)', label: '8 Horas (07:00 - 16:00)', short: '8 Horas' },
    { value: '18 Horas (19:00 - 13:00)', label: '18 Horas (19:00 - 13:00)', short: '18 Horas' },
    { value: '24 Horas (07:00 - 07:00)', label: '24 Horas (07:00 - 07:00)', short: '24 Horas' },
    { value: 'Rotativo (Rol de Turnos)', label: 'Rotativo (Según Rol de Turnos)', short: 'Rotativo' }
  ];

  const generalShifts = [
    { value: 'Matutino (07:00 - 15:00)', label: 'Matutino (07:00 - 15:00)', short: 'Matutino' },
    { value: 'Vespertino (13:00 - 21:00)', label: 'Vespertino (13:00 - 21:00)', short: 'Vespertino' },
    { value: 'Nocturno (19:00 - 07:00)', label: 'Nocturno (19:00 - 07:00)', short: 'Nocturno' },
    { value: 'Mixto (08:00 - 17:00)', label: 'Mixto (08:00 - 17:00)', short: 'Mixto' },
    { value: 'Jornada 24 Horas (07:00 - 07:00)', label: 'Jornada 24 Horas (07:00 - 07:00)', short: '24 Horas' }
  ];

  const updateShiftOptions = (preferredVal) => {
    if (!deptSelect || !shiftSelect) return;
    const isNursing = /enfermer/i.test(deptSelect.value) || deptSelect.value === 'Enfermería';
    const list = isNursing ? nursingShifts : generalShifts;
    const currentVal = preferredVal || (editingEmp ? editingEmp.shift : '') || shiftSelect.value || '';

    shiftSelect.innerHTML = list.map(s => {
      const isSelected = (
        s.value === currentVal ||
        s.short.toLowerCase() === currentVal.toLowerCase() ||
        (currentVal && currentVal.toLowerCase().startsWith(s.short.toLowerCase())) ||
        (currentVal && s.value.toLowerCase().startsWith(currentVal.toLowerCase()))
      );
      return `<option value="${s.value}" ${isSelected ? 'selected' : ''}>${s.label}</option>`;
    }).join('');
  };

  if (deptSelect && shiftSelect) {
    deptSelect.addEventListener('change', () => updateShiftOptions());
    updateShiftOptions(editingEmp ? editingEmp.shift : null);
  }

  salaryInput.addEventListener('input', executeRecommendationAlgorithm);
  executeRecommendationAlgorithm();

  // Submit Empleado Form (CREATE / UPDATE con persistencia atómica confirmada y sincronización automática con Rol de Turnos)
  const empForm = document.getElementById('admin-employee-form');
  empForm.addEventListener('submit', async (e) => {
    e.preventDefault();

    const submitBtn = empForm.querySelector('button[type="submit"]');
    const originalBtnText = submitBtn ? submitBtn.textContent : '';
    if (submitBtn) {
      submitBtn.disabled = true;
      submitBtn.textContent = '⏳ Guardando en base de datos...';
    }

    try {
      const liveState = getAppState();
      const currentList = Array.isArray(liveState.administracion_employees) ? liveState.administracion_employees : [];

      const name = document.getElementById('e-name').value.trim();
      const pos = document.getElementById('e-position').value.trim();
      const dept = document.getElementById('e-department').value;
      const shift = document.getElementById('e-shift').value;
      const whatsapp = document.getElementById('e-whatsapp').value.trim();
      const salary = parseFloat(salaryInput.value) || 0;
      const hireDate = document.getElementById('e-date').value;
      const statusEl = document.getElementById('e-status');
      const statusVal = statusEl ? statusEl.value : 'Activo';

      if (!name || !pos || !dept) {
        throw new Error('Complete los campos obligatorios: Nombre, Puesto y Departamento.');
      }

      // Formatear WhatsApp a formato limpio E.164
      let cleanPhone = whatsapp.replace(/[^0-9+]/g, '');
      if (!cleanPhone.startsWith('+')) {
        if (cleanPhone.length === 8) {
          cleanPhone = '+502' + cleanPhone;
        } else if (!cleanPhone.startsWith('502')) {
          cleanPhone = '+502' + cleanPhone;
        } else {
          cleanPhone = '+' + cleanPhone;
        }
      }

      const nextEmployees = JSON.parse(JSON.stringify(currentList));

      if (isEditing) {
        const targetIdx = nextEmployees.findIndex(x => x && x.id === editingEmployeeId);
        if (targetIdx === -1) {
          throw new Error('No se encontró el colaborador seleccionado para actualizar.');
        }

        const prevEmpSnapshot = JSON.parse(JSON.stringify(nextEmployees[targetIdx]));
        const updatedEmp = {
          ...nextEmployees[targetIdx],
          name,
          position: pos,
          department: dept,
          specialty: dept,
          shift,
          whatsapp_number: cleanPhone,
          phone: cleanPhone,
          salary,
          hireDate,
          status: statusVal,
          updatedAt: new Date().toISOString()
        };

        if (statusVal === 'Inactivo' && !updatedEmp.exitDate) {
          updatedEmp.exitDate = new Date().toISOString().substring(0, 10);
        } else if (statusVal === 'Activo') {
          delete updatedEmp.exitDate;
          delete updatedEmp.exitReason;
        }

        nextEmployees[targetIdx] = updatedEmp;

        // Guardado ATÓMICO (Empleados + Rol de Turnos) esperando confirmación real de Firestore
        const { rosterSync } = await persistEmployeesWithRosterSync(liveState, nextEmployees, {
          action: 'UPDATE',
          prevEmployee: prevEmpSnapshot,
          nextEmployee: updatedEmp
        });

        // Limpiar posibles documentos individuales legados DESPUÉS de confirmar el catálogo autoritativo
        try {
          if (editingEmployeeId) deleteDoc(doc(db, 'multimedica', editingEmployeeId)).catch(() => {});
          if (updatedEmp.employee_code) deleteDoc(doc(db, 'multimedica', updatedEmp.employee_code)).catch(() => {});
        } catch (_) {}

        editingEmployeeId = null;
        renderRrhhEmpleados(container, liveState);

        const syncLine = rosterSync && rosterSync.summary ? `\n📅 ${rosterSync.summary}` : '';
        showAdminToast(`✅ Colaborador ${name} actualizado permanentemente.${syncLine}`, 'success', 4800);
      } else {
        // Calcular siguiente código correlativo EMP-001, EMP-002, ...
        let maxSeq = 0;
        nextEmployees.forEach(emp => {
          if (emp && emp.employee_code && /^EMP-\d+$/i.test(emp.employee_code)) {
            const num = parseInt(emp.employee_code.replace(/^EMP-/i, ''), 10);
            if (!isNaN(num) && num > maxSeq) maxSeq = num;
          }
        });
        maxSeq++;
        const employeeCode = `EMP-${String(maxSeq).padStart(3, '0')}`;

        const newEmp = {
          id: 'emp-' + Date.now(),
          employee_code: employeeCode,
          name,
          position: pos,
          department: dept,
          specialty: dept,
          shift,
          whatsapp_number: cleanPhone,
          phone: cleanPhone,
          salary,
          hireDate,
          absences: 0,
          warnings: 0,
          status: 'Activo',
          createdAt: new Date().toISOString(),
          updatedAt: new Date().toISOString()
        };

        nextEmployees.push(newEmp);

        // Guardado ATÓMICO (Empleados + Rol de Turnos) esperando confirmación real de Firestore
        const { rosterSync } = await persistEmployeesWithRosterSync(liveState, nextEmployees, {
          action: 'CREATE',
          prevEmployee: null,
          nextEmployee: newEmp
        });

        // Disparar notificación vía WhatsApp Bridge de forma asíncrona tras confirmar guardado
        notifyEmployeeWelcome(newEmp);

        renderRrhhEmpleados(container, liveState);

        const syncLine = rosterSync && rosterSync.summary ? `\n📅 ${rosterSync.summary}` : '';
        showAdminToast(`✅ Colaborador ${name} guardado (${employeeCode}).${syncLine}`, 'success', 5200);
      }
    } catch (err) {
      console.error('[RRHH Empleados] Error persistiendo colaborador en Firestore:', err);
      const errMsg = (err && err.message) ? err.message : String(err);
      showAdminToast(`❌ Error al guardar en base de datos:\n${errMsg}`, 'error', 6500);
      alert(`❌ No se pudieron guardar los cambios en la base de datos.\n\nDetalle técnico: ${errMsg}\n\nVerifique su conexión a internet e intente nuevamente.`);
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = originalBtnText;
      }
    }
  });

  const btnCancel = document.getElementById('btn-cancel-employee-edit');
  if (btnCancel) {
    btnCancel.addEventListener('click', () => {
      editingEmployeeId = null;
      renderRrhhEmpleados(container, getAppState());
    });
  }

  const btnSyncCodes = document.getElementById('btn-sync-all-codes');
  if (btnSyncCodes) {
    btnSyncCodes.addEventListener('click', async () => {
      btnSyncCodes.disabled = true;
      btnSyncCodes.textContent = '⏳ Sincronizando...';
      try {
        const liveState = getAppState();
        const workingState = { administracion_employees: JSON.parse(JSON.stringify(liveState.administracion_employees || [])) };
        backfillEmployeeCodes(workingState);
        await saveCatalogsAtomic({ administracion_employees: workingState.administracion_employees });
        liveState.administracion_employees = workingState.administracion_employees;
        showAdminToast(`✅ Códigos sincronizados permanentemente (${liveState.administracion_employees.length} colaboradores).`, 'success');
        renderRrhhEmpleados(container, liveState);
      } catch (err) {
        console.error('[RRHH] Error sincronizando códigos:', err);
        showAdminToast(`❌ Error al sincronizar códigos: ${err.message || err}`, 'error', 6000);
        alert(`❌ No se pudieron guardar los códigos en la base de datos.\n\nDetalle: ${err.message || err}`);
        btnSyncCodes.disabled = false;
        btnSyncCodes.textContent = '🔄 Sincronizar Códigos';
      }
    });
  }

  container.querySelectorAll('.btn-enroll-face').forEach(btn => {
    btn.addEventListener('click', () => {
      const liveState = getAppState();
      const id = btn.getAttribute('data-id');
      const emp = (liveState.administracion_employees || []).find(e => e.id === id);
      if (emp) {
        openFaceEnrollmentModal(emp, liveState, () => {
          renderRrhhEmpleados(container, getAppState());
        });
      }
    });
  });

  container.querySelectorAll('.btn-edit-emp').forEach(btn => {
    btn.addEventListener('click', () => {
      editingEmployeeId = btn.getAttribute('data-id');
      renderRrhhEmpleados(container, getAppState());
    });
  });

  // Reenviar Código por WhatsApp
  container.querySelectorAll('.btn-resend-whatsapp').forEach(btn => {
    btn.addEventListener('click', () => {
      const liveState = getAppState();
      const id = btn.getAttribute('data-id');
      const emp = (liveState.administracion_employees || []).find(e => e.id === id);
      if (emp) {
        notifyEmployeeWelcome(emp);
        showAdminToast(`📲 Reenvío de código ${emp.employee_code} enviado a ${emp.name}.`, 'info');
      }
    });
  });

  container.querySelectorAll('.btn-add-absence').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-id');
      const liveState = getAppState();
      const nextEmployees = JSON.parse(JSON.stringify(liveState.administracion_employees || []));
      const emp = nextEmployees.find(e => e && e.id === id);
      if (!emp) return;

      btn.disabled = true;
      try {
        emp.absences = (emp.absences || 0) + 1;
        emp.updatedAt = new Date().toISOString();
        await saveCatalogsAtomic({ administracion_employees: nextEmployees });
        liveState.administracion_employees = nextEmployees;
        showAdminToast(`✅ Falta registrada permanentemente para ${emp.name} (Total: ${emp.absences}).`, 'success');
        renderRrhhEmpleados(container, liveState);
      } catch (err) {
        console.error('[RRHH] Error registrando falta:', err);
        showAdminToast(`❌ Error al guardar falta: ${err.message || err}`, 'error', 6000);
        alert(`❌ No se pudo guardar la falta en la base de datos.\n\nDetalle: ${err.message || err}`);
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll('.btn-add-warning').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-id');
      const liveState = getAppState();
      const nextEmployees = JSON.parse(JSON.stringify(liveState.administracion_employees || []));
      const emp = nextEmployees.find(e => e && e.id === id);
      if (!emp) return;

      btn.disabled = true;
      try {
        emp.warnings = (emp.warnings || 0) + 1;
        emp.updatedAt = new Date().toISOString();
        await saveCatalogsAtomic({ administracion_employees: nextEmployees });
        liveState.administracion_employees = nextEmployees;
        showAdminToast(`⚠️ Amonestación guardada permanentemente para ${emp.name} (Total: ${emp.warnings}).`, 'warning');
        renderRrhhEmpleados(container, liveState);
      } catch (err) {
        console.error('[RRHH] Error registrando amonestación:', err);
        showAdminToast(`❌ Error al guardar amonestación: ${err.message || err}`, 'error', 6000);
        alert(`❌ No se pudo guardar la amonestación en la base de datos.\n\nDetalle: ${err.message || err}`);
        btn.disabled = false;
      }
    });
  });

  container.querySelectorAll('.btn-view-emp-resignation').forEach(btn => {
    btn.addEventListener('click', () => {
      const liveState = getAppState();
      const id = btn.getAttribute('data-id');
      const emp = (liveState.administracion_employees || []).find(e => e.id === id);
      if (emp && emp.resignationDoc) {
        openDocumentViewerModal(emp.resignationDoc);
      }
    });
  });

  container.querySelectorAll('.btn-fire-emp').forEach(btn => {
    btn.addEventListener('click', async () => {
      const id = btn.getAttribute('data-id');
      const liveState = getAppState();
      const emp = (liveState.administracion_employees || []).find(e => e && e.id === id);
      if (!emp) return;

      const isNurseEmp = isActiveRosterNurse(emp);
      const extraMsg = isNurseEmp
        ? '\n\n📅 Al pertenecer a Enfermería, también será removido automáticamente de asignaciones futuras en el Rol de Turnos (preservando intacto su historial de turnos ya cumplidos).'
        : '';

      if (!confirm(`¿Confirma dar de baja y eliminar al empleado ${emp.name}? Esta acción lo retirará de la Gestión de Empleados y de la Nómina.${extraMsg}`)) {
        return;
      }

      const prevText = btn.textContent;
      btn.disabled = true;
      btn.textContent = '⏳ Eliminando...';

      try {
        const empSnapshot = JSON.parse(JSON.stringify(emp));
        const nextEmployees = JSON.parse(JSON.stringify(liveState.administracion_employees || [])).filter(e => e && e.id !== id);

        // 1. Confirmar atómicamente en Firestore (Empleados + Rol de Turnos) ANTES de limpiar documentos legados
        const { rosterSync } = await persistEmployeesWithRosterSync(liveState, nextEmployees, {
          action: 'DELETE',
          prevEmployee: empSnapshot,
          nextEmployee: null
        });

        // 2. Solo tras confirmación exitosa, limpiar posibles documentos individuales legados en segundo plano
        try {
          deleteDoc(doc(db, 'multimedica', id)).catch(() => {});
          if (empSnapshot.employee_code) deleteDoc(doc(db, 'multimedica', empSnapshot.employee_code)).catch(() => {});
          removeFromFirestore('administracion_employees', id).catch(() => {});
        } catch (_) {}

        if (editingEmployeeId === id) {
          editingEmployeeId = null;
        }

        renderRrhhEmpleados(container, liveState);

        const syncLine = rosterSync && rosterSync.summary ? `\n📅 ${rosterSync.summary}` : '';
        showAdminToast(`✅ Colaborador ${empSnapshot.name} dado de baja permanentemente.${syncLine}`, 'success', 5200);
      } catch (err) {
        console.error('[RRHH Empleados] Error eliminando colaborador en Firestore:', err);
        const errMsg = (err && err.message) ? err.message : String(err);
        showAdminToast(`❌ Error al eliminar colaborador:\n${errMsg}`, 'error', 6500);
        alert(`❌ No se pudo eliminar el colaborador de la base de datos.\n\nDetalle técnico: ${errMsg}\n\nEl registro permanece intacto. Intente nuevamente.`);
        btn.disabled = false;
        btn.textContent = prevText;
      }
    });
  });

  // Escuchar cambios en tiempo real desde otras estaciones sin interrumpir si el usuario está escribiendo
  if (typeof window !== 'undefined' && !window._rrhhEmployeesSyncBound) {
    window._rrhhEmployeesSyncBound = true;
    window.addEventListener('employees-changed', () => {
      const subArea = document.getElementById('rrhh-subtab-content');
      const formEl = document.getElementById('admin-employee-form');
      if (!subArea || !formEl) return;
      const activeEl = document.activeElement;
      const isEditingField = activeEl && formEl.contains(activeEl) && ['INPUT', 'SELECT', 'TEXTAREA'].includes(activeEl.tagName);
      if (!isEditingField && editingEmployeeId === null) {
        renderRrhhEmpleados(subArea, getAppState());
      }
    });
  }
}

let enrollmentVideoStream = null;
let enrollmentLoopId = null;

/**
 * Modal interactivo para enrolar rostro con cámara en RRHH (Captura Instantánea)
 */
function openFaceEnrollmentModal(emp, state, onComplete) {
  let modal = document.getElementById('face-enroll-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'face-enroll-modal';
    modal.style.position = 'fixed';
    modal.style.inset = '0';
    modal.style.background = 'rgba(0,0,0,0.85)';
    modal.style.zIndex = '99999';
    modal.style.display = 'flex';
    modal.style.alignItems = 'center';
    modal.style.justifyContent = 'center';
    modal.style.padding = '15px';
    document.body.appendChild(modal);
  }

  modal.innerHTML = `
    <div style="background: #0f172a; border: 1px solid rgba(0,242,254,0.3); border-radius: 16px; width: 100%; max-width: 480px; padding: 20px; box-shadow: 0 25px 50px rgba(0,0,0,0.8); position: relative; color: #fff; font-family: system-ui, -apple-system, sans-serif;">
      
      <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; border-bottom: 1px solid rgba(255,255,255,0.1); padding-bottom: 8px;">
        <div>
          <h2 style="margin: 0; font-size: 1.1rem; color: #00f2fe; display: flex; align-items: center; gap: 8px;">
            <span>📸</span> Enrolamiento Biométrico Facial
          </h2>
          <div style="font-size: 0.78rem; color: #94a3b8; margin-top: 2px;">
            Colaborador: <strong style="color: #fff;">${emp.name}</strong> (${emp.employee_code || 'EMP-S/C'})
          </div>
        </div>
        <button id="btn-close-face-enroll" style="background: transparent; border: none; color: #94a3b8; font-size: 1.4rem; cursor: pointer;">✕</button>
      </div>

      <!-- Visor de Cámara con Guía -->
      <div style="position: relative; width: 100%; aspect-ratio: 4/3; background: #000; border-radius: 12px; overflow: hidden; margin-bottom: 12px; display: flex; align-items: center; justify-content: center; border: 2px solid rgba(0,242,254,0.2);">
        <video id="face-enroll-video" autoplay playsinline muted style="width: 100%; height: 100%; object-fit: cover; transform: scaleX(-1);"></video>
        <div id="face-enroll-guide" style="position: absolute; width: 55%; height: 75%; border: 2px dashed #00f2fe; border-radius: 50%; pointer-events: none; box-shadow: 0 0 20px rgba(0,242,254,0.2); transition: border-color 0.2s, box-shadow 0.2s;"></div>
        <div id="face-enroll-loading" style="position: absolute; inset: 0; background: rgba(15,23,42,0.9); display: flex; flex-direction: column; align-items: center; justify-content: center; gap: 8px;">
          <div style="width: 35px; height: 35px; border: 3px solid rgba(0,242,254,0.2); border-top: 3px solid #00f2fe; border-radius: 50%; animation: spin 1s linear infinite;"></div>
          <span style="font-size: 0.82rem; color: #94a3b8;">Iniciando cámara frontal...</span>
        </div>
      </div>

      <!-- Estado de Detección -->
      <div id="face-enroll-status" style="font-size: 0.85rem; color: #cbd5e1; text-align: center; margin-bottom: 12px; min-height: 22px; font-weight: 500;">
        Centra el rostro del empleado dentro del óvalo
      </div>

      <!-- Botón de Captura Inmediata -->
      <div style="display: flex; gap: 10px;">
        <button id="btn-capture-face-enroll" style="flex: 1; background: linear-gradient(135deg, #16a34a, #22c55e); color: #fff; font-weight: 700; padding: 13px; border: none; border-radius: 10px; font-size: 0.95rem; cursor: pointer; display: flex; align-items: center; justify-content: center; gap: 8px; box-shadow: 0 4px 15px rgba(34,197,94,0.3); transition: all 0.2s;">
          <span>📸</span> Capturar y Registrar Rostro
        </button>
      </div>

      ${emp.face_descriptor ? `
        <div style="margin-top: 10px; text-align: center;">
          <button id="btn-remove-face-enroll" style="background: transparent; border: none; color: #ef4444; font-size: 0.75rem; text-decoration: underline; cursor: pointer;">
            🗑️ Eliminar datos biométricos actuales de este empleado
          </button>
        </div>
      ` : ''}

    </div>
  `;

  modal.style.display = 'flex';

  const videoEl = document.getElementById('face-enroll-video');
  const loadingEl = document.getElementById('face-enroll-loading');
  const statusEl = document.getElementById('face-enroll-status');
  const guideEl = document.getElementById('face-enroll-guide');
  const btnCapture = document.getElementById('btn-capture-face-enroll');
  const btnClose = document.getElementById('btn-close-face-enroll');
  const btnRemove = document.getElementById('btn-remove-face-enroll');

  let liveFaceDescriptor = null;
  let liveFaceBox = null;
  let isCapturing = false;

  const cleanup = () => {
    if (enrollmentLoopId) {
      clearInterval(enrollmentLoopId);
      enrollmentLoopId = null;
    }
    if (enrollmentVideoStream) {
      enrollmentVideoStream.getTracks().forEach(t => t.stop());
      enrollmentVideoStream = null;
    }
    modal.style.display = 'none';
  };

  btnClose.addEventListener('click', cleanup);

  if (btnRemove) {
    btnRemove.addEventListener('click', async () => {
      if (confirm(`¿Deseas eliminar el registro biométrico facial de ${emp.name}?`)) {
        btnRemove.disabled = true;
        try {
          const liveState = getAppState();
          const nextEmployees = JSON.parse(JSON.stringify(liveState.administracion_employees || []));
          const target = nextEmployees.find(x => x && x.id === emp.id);
          if (target) {
            delete target.face_descriptor;
            delete target.face_photo;
            delete target.face_enrolled_at;
            target.updatedAt = new Date().toISOString();
          }
          await saveCatalogsAtomic({ administracion_employees: nextEmployees });
          liveState.administracion_employees = nextEmployees;
          delete emp.face_descriptor;
          delete emp.face_photo;
          delete emp.face_enrolled_at;
          showAdminToast(`🗑️ Datos biométricos de ${emp.name} eliminados permanentemente.`, 'success');
          cleanup();
          if (onComplete) onComplete();
        } catch (err) {
          console.error('[RRHH] Error eliminando biometría facial:', err);
          showAdminToast(`❌ Error al eliminar biometría: ${err.message || err}`, 'error', 6000);
          alert(`❌ No se pudieron eliminar los datos biométricos en la base de datos.\n\nDetalle: ${err.message || err}`);
          btnRemove.disabled = false;
        }
      }
    });
  }

  // Iniciar cámara y bucle de pre-extracción en tiempo real
  (async () => {
    try {
      loadFaceModels().catch(() => {});
      const stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 640 }, height: { ideal: 480 }, facingMode: 'user' }
      });
      enrollmentVideoStream = stream;
      videoEl.srcObject = stream;
      await videoEl.play();
      if (loadingEl) loadingEl.style.display = 'none';

      // Bucle de detección en tiempo real (~160ms) para que al hacer clic la respuesta sea INMEDIATA (0 ms)
      enrollmentLoopId = setInterval(async () => {
        if (isCapturing || !videoEl || videoEl.paused || videoEl.ended) return;
        try {
          const detection = await detectSingleFaceAndDescriptor(videoEl, { inputSize: 224, scoreThreshold: 0.4 });
          if (detection) {
            liveFaceDescriptor = Array.from(detection.descriptor);
            liveFaceBox = detection.detection.box;
            if (guideEl) {
              guideEl.style.borderColor = '#22c55e';
              guideEl.style.boxShadow = '0 0 25px rgba(34, 197, 94, 0.6)';
            }
            if (statusEl && !isCapturing) {
              statusEl.innerHTML = '<span style="color: #22c55e; font-weight: 700;">🟢 Rostro detectado &bull; ¡Listo para capturar!</span>';
            }
          } else {
            if (guideEl && !liveFaceDescriptor) {
              guideEl.style.borderColor = '#00f2fe';
              guideEl.style.boxShadow = '0 0 15px rgba(0, 242, 254, 0.2)';
            }
          }
        } catch (errLoop) {}
      }, 160);

    } catch (err) {
      if (loadingEl) {
        loadingEl.innerHTML = `
          <div style="font-size: 1.8rem; color: #ef4444; margin-bottom: 4px;">⚠️</div>
          <span style="font-size: 0.82rem; color: #fca5a5; text-align: center; padding: 0 10px;">
            Error accediendo a la cámara: ${err.message || 'Permiso denegado'}
          </span>
        `;
      }
    }
  })();

  // Acción de Captura INMEDIATA
  btnCapture.addEventListener('click', async () => {
    if (isCapturing) return;
    isCapturing = true;
    btnCapture.disabled = true;

    try {
      // 1. Tomar miniatura fotográfica de alta velocidad
      const photoThumbnail = captureCompressedFaceThumbnail(videoEl, liveFaceBox);

      // 2. Si no había descriptor en caché, intentar extracción rápida de 200ms
      let descriptorToSave = liveFaceDescriptor;
      if (!descriptorToSave || descriptorToSave.length !== 128) {
        const quickDetection = await detectSingleFaceAndDescriptor(videoEl, { inputSize: 224, scoreThreshold: 0.4 }).catch(() => null);
        if (quickDetection) {
          descriptorToSave = Array.from(quickDetection.descriptor);
        }
      }

      // 3. Persistir atómicamente en Firestore antes de cerrar el modal
      const liveState = getAppState();
      const nextEmployees = JSON.parse(JSON.stringify(liveState.administracion_employees || []));
      const target = nextEmployees.find(x => x && x.id === emp.id);
      if (target) {
        target.face_photo = photoThumbnail;
        if (descriptorToSave && descriptorToSave.length === 128) {
          target.face_descriptor = descriptorToSave;
        }
        target.face_enrolled_at = new Date().toISOString();
        target.updatedAt = new Date().toISOString();
      }
      await saveCatalogsAtomic({ administracion_employees: nextEmployees });
      liveState.administracion_employees = nextEmployees;

      emp.face_photo = photoThumbnail;
      if (descriptorToSave && descriptorToSave.length === 128) {
        emp.face_descriptor = descriptorToSave;
      }
      emp.face_enrolled_at = new Date().toISOString();

      // 4. Retroalimentación visual y sonora confirmada
      if (guideEl) guideEl.style.borderColor = '#22c55e';
      if (statusEl) {
        statusEl.innerHTML = `<span style="color: #22c55e; font-weight: 800; font-size: 0.95rem;">✅ ¡Foto y Rostro de ${emp.name} Guardados en Base de Datos!</span>`;
      }
      playAttendanceFeedbackSound('success');
      showAdminToast(`✅ Rostro de ${emp.name} guardado permanentemente.`, 'success');

      // Cerrar modal rápidamente en 500ms
      setTimeout(() => {
        cleanup();
        if (onComplete) onComplete();
      }, 500);

    } catch (err) {
      console.error('Error al capturar rostro:', err);
      if (statusEl) statusEl.textContent = 'Error: ' + (err.message || err);
      btnCapture.disabled = false;
      isCapturing = false;
    }
  });
}

// Vista Preliminar e Impresión de Nómina
export function showPayrollPrintPreview(payroll, state, initialMode = 'all') {
  const modal = document.getElementById('prescription-print-modal');
  const modalTitle = modal ? modal.querySelector('.modal-header h2') : null;
  const previewContainer = document.getElementById('prescription-preview-content');
  const printActionBtn = document.getElementById('btn-print-action');

  if (!modal || !previewContainer || !printActionBtn) return;

  if (modalTitle) {
    modalTitle.textContent = "Vista Preliminar de Impresión: Nómina y Vouchers de Pago";
  }
  printActionBtn.innerHTML = '<span>🖨️</span> Imprimir Documento';

  const clinic = state.clinicInfo || {};
  const logoUrl = 'assets/logo-Db6-vjaU.jpg';
  const dateFormatted = payroll.date ? new Date(payroll.date).toLocaleDateString('es-GT', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
  }) : new Date().toLocaleDateString('es-GT', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
  });

  // Calcular totales
  const totalGross = payroll.totalGross || 0;
  const totalDiscounts = payroll.totalDiscounts || 0;
  const totalNet = payroll.totalNet || 0;
  let totalAnticipos = payroll.totalAnticipos || 0;
  let totalOtherDiscounts = payroll.totalOtherDiscounts || 0;

  if (!payroll.totalAnticipos) {
    (payroll.employees || []).forEach(e => {
      totalAnticipos += (parseFloat(e.anticipos) || 0);
    });
  }

  // Generar filas de la tabla general
  const rowsHtml = (payroll.employees || []).map(emp => {
    const anticipos = parseFloat(emp.anticipos || 0);
    const otherDisc = parseFloat(emp.discount || 0);
    return `
    <tr style="border-bottom: 1px solid #ddd;">
      <td style="padding: 8px; border: 1px solid #ddd; text-align: left;"><strong>${emp.name}</strong></td>
      <td style="padding: 8px; border: 1px solid #ddd; text-align: left; color: #555;">${emp.position}</td>
      <td style="padding: 8px; border: 1px solid #ddd; text-align: right; font-family: monospace;">Q${parseFloat(emp.salary).toFixed(2)}</td>
      <td style="padding: 8px; border: 1px solid #ddd; text-align: right; font-family: monospace; color: #ea580c;">Q${anticipos.toFixed(2)}</td>
      <td style="padding: 8px; border: 1px solid #ddd; text-align: right; font-family: monospace; color: #c00;">Q${otherDisc.toFixed(2)}</td>
      <td style="padding: 8px; border: 1px solid #ddd; text-align: right; font-family: monospace; font-weight: bold;">Q${parseFloat(emp.netSalary).toFixed(2)}</td>
    </tr>
  `}).join('');

  // Agrupar empleados de 6 en 6 exactamente para los vouchers individuales (2 columnas x 3 filas por página)
  const payslipsHtmlChunks = [];
  const chunkSize = 6;
  for (let i = 0; i < (payroll.employees || []).length; i += chunkSize) {
    const chunk = payroll.employees.slice(i, i + chunkSize);
    const chunkHtml = chunk.map(emp => {
      const empCode = emp.employee_code || (state.administracion_employees && state.administracion_employees.find(x => x.id === emp.id)?.employee_code) || 'EMP-S/C';
      return `
        <div class="payroll-voucher-card">
          <div>
            <!-- Encabezado del Voucher -->
            <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1.5px solid #0f172a; padding-bottom: 3px; margin-bottom: 4px;">
              <div style="display: flex; align-items: center; gap: 4px;">
                <strong style="font-size: 0.76rem; text-transform: uppercase; letter-spacing: 0.3px; color: #0f172a;">${clinic.name || 'LUGAMED'}</strong>
              </div>
              <span style="font-size: 0.6rem; font-weight: bold; background: #f1f5f9; border: 1px solid #cbd5e1; color: #0f172a; padding: 1px 5px; border-radius: 3px; letter-spacing: 0.3px;">COMPROBANTE DE PAGO</span>
            </div>

            <!-- Datos del Colaborador y Período -->
            <div style="display: flex; justify-content: space-between; align-items: flex-start; gap: 4px; line-height: 1.25; margin-bottom: 4px; font-size: 0.65rem;">
              <div>
                <div><strong>Colaborador:</strong> <span style="font-weight: 700; color: #000;">${emp.name}</span></div>
                <div style="color: #334155;"><strong>Cargo:</strong> ${emp.position} &bull; <strong>Cód:</strong> <span style="font-family: monospace; font-weight: bold;">${empCode}</span></div>
              </div>
              <div style="text-align: right; font-size: 0.62rem; color: #475569; white-space: nowrap;">
                <div><strong>Período:</strong> ${payroll.month}</div>
                <div><strong>Fecha:</strong> ${dateFormatted.split(',')[0]}</div>
                <div style="font-family: monospace;">REC-${payroll.id.substring(8, 14)}-${emp.id.substring(4, 8)}</div>
              </div>
            </div>

            <!-- Tabla de Montos de Liquidación -->
            <table style="width: 100%; border-collapse: collapse; font-size: 0.65rem; margin-bottom: 3px; color: #000;">
              <thead>
                <tr style="border-top: 1px solid #e2e8f0; border-bottom: 1px solid #0f172a; font-size: 0.58rem; text-transform: uppercase; background: #f8fafc;">
                  <th style="padding: 2px 4px; text-align: left;">Concepto</th>
                  <th style="padding: 2px 4px; text-align: right;">Monto (Q)</th>
                </tr>
              </thead>
              <tbody>
                <tr>
                  <td style="padding: 2px 4px; border-bottom: 1px dashed #e2e8f0;">Sueldo Base / Devengado</td>
                  <td style="padding: 2px 4px; text-align: right; font-family: monospace; border-bottom: 1px dashed #e2e8f0;">Q${parseFloat(emp.salary).toFixed(2)}</td>
                </tr>
                ${(parseFloat(emp.anticipos) || 0) > 0 ? `
                  <tr style="color: #c2410c;">
                    <td style="padding: 2px 4px; border-bottom: 1px dashed #e2e8f0;">(-) Anticipos de Sueldo</td>
                    <td style="padding: 2px 4px; text-align: right; font-family: monospace; border-bottom: 1px dashed #e2e8f0;">- Q${parseFloat(emp.anticipos).toFixed(2)}</td>
                  </tr>
                ` : ''}
                ${(parseFloat(emp.discount) || 0) > 0 ? `
                  <tr style="color: #b91c1c;">
                    <td style="padding: 2px 4px; border-bottom: 1px dashed #e2e8f0;">(-) Otras Deducciones</td>
                    <td style="padding: 2px 4px; text-align: right; font-family: monospace; border-bottom: 1px dashed #e2e8f0;">- Q${parseFloat(emp.discount).toFixed(2)}</td>
                  </tr>
                ` : ''}
                <tr style="background: #f0fdf4; font-weight: bold; border-top: 1.5px solid #0f172a; border-bottom: 1px solid #0f172a;">
                  <td style="padding: 2px 4px; text-transform: uppercase; color: #15803d;">LÍQUIDO A RECIBIR (CHEQUE)</td>
                  <td style="padding: 2px 4px; text-align: right; font-family: monospace; font-size: 0.74rem; color: #15803d;">Q${parseFloat(emp.netSalary).toFixed(2)}</td>
                </tr>
              </tbody>
            </table>
          </div>

          <!-- Declaración de Recibo de Cheque y Firmas -->
          <div style="margin-top: 2px;">
            <div style="font-size: 0.55rem; color: #475569; text-align: justify; line-height: 1.1; margin-bottom: 4px;">
              Recibí a mi entera conformidad cheque/pago por la cantidad líquida descrita en concepto de sueldo correspondiente al período indicado${(parseFloat(emp.anticipos) || 0) > 0 ? ' (habiendo sido deducido el anticipo de sueldo otorgado)' : ''}.
            </div>
            
            <div style="display: grid; grid-template-columns: 1.2fr 0.8fr; gap: 8px; align-items: flex-end; margin-top: 8px;">
              <div style="text-align: center;">
                <div style="border-top: 1px solid #0f172a; width: 92%; margin: 0 auto 2px auto;"></div>
                <span style="font-size: 0.56rem; font-weight: bold; color: #0f172a; text-transform: uppercase; display: block;">Firma de Conforme (Empleado)</span>
              </div>
              <div style="text-align: center;">
                <div style="border-top: 1px solid #0f172a; width: 92%; margin: 0 auto 2px auto;"></div>
                <span style="font-size: 0.56rem; font-weight: bold; color: #0f172a; text-transform: uppercase; display: block;">DPI / No. Cheque</span>
              </div>
            </div>
          </div>
        </div>
      `;
    }).join('');

    payslipsHtmlChunks.push(`
      <div class="payroll-payslips-page">
        ${chunkHtml}
      </div>
    `);
  }

  previewContainer.innerHTML = `
    <!-- Barra de Selección de Impresión -->
    <div class="no-print" style="display: flex; justify-content: space-between; align-items: center; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 10px 14px; margin-bottom: 1.5rem; flex-wrap: wrap; gap: 10px;">
      <div style="font-size: 0.85rem; font-weight: 600; color: #1e293b; display: flex; align-items: center; gap: 6px;">
        <span>🖨️</span> <span>Modo de Impresión / PDF:</span>
      </div>
      <div style="display: flex; gap: 8px;">
        <button type="button" class="btn btn-small btn-mode-toggle" id="btn-print-mode-all" style="font-size: 0.75rem; padding: 4px 10px; background: #0284c7; color: white; font-weight: 600;">📑 Todo (Planilla + Vouchers)</button>
        <button type="button" class="btn btn-small btn-mode-toggle" id="btn-print-mode-vouchers" style="font-size: 0.75rem; padding: 4px 10px; background: #f1f5f9; color: #334155; border: 1px solid #cbd5e1;">🎟️ Solo Vouchers (6 por hoja)</button>
        <button type="button" class="btn btn-small btn-mode-toggle" id="btn-print-mode-master" style="font-size: 0.75rem; padding: 4px 10px; background: #f1f5f9; color: #334155; border: 1px solid #cbd5e1;">📊 Solo Planilla Resumen</button>
      </div>
    </div>

    <!-- Hoja de Nómina General de Resumen -->
    <div class="payroll-master-sheet prescription-preview-box">
      <table style="width: 100%; border-collapse: collapse; background: transparent;">
        <thead>
          <tr>
            <td style="border: none; padding: 0 0 15px 0;">
              <div class="prescription-preview-header" style="display: flex; justify-content: space-between; border-bottom: 2px solid #333; padding-bottom: 1rem; margin-bottom: 1rem;">
                <div style="display: flex; align-items: center; gap: 12px; text-align: left;">
                  ${clinic.logoData 
                    ? `<img src="${clinic.logoData}" style="max-height: 96px; max-width: 240px; object-fit: contain; border-radius: 4px;">` 
                    : `<img src="${logoUrl}" style="max-height: 96px; max-width: 240px; object-fit: contain; border-radius: 4px;">`}
                  <div>
                    <div class="prescription-preview-logo" style="margin: 0; font-size: 1.25rem;">${clinic.name}</div>
                    <div style="font-size: 0.85rem; font-weight: 600; color: #555; margin-top: 4px;">Atención Médica y Hospitalaria</div>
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
                <div style="text-align: center; margin: 1rem 0; padding: 6px; background-color: #f4f6f8; border-radius: 6px; border: 1px solid #ddd;">
                  <h3 style="font-family: var(--font-heading); margin: 0; color: #000; font-size: 1.15rem; letter-spacing: 0.5px; text-transform: uppercase;">Nómina de Empleados</h3>
                </div>

                <!-- Detalles del período y emisión -->
                <div class="prescription-preview-patient-info" style="display: flex; justify-content: space-between; margin-bottom: 1.5rem; font-size: 0.9rem; border-bottom: 1px solid #eee; padding-bottom: 8px;">
                  <div>
                    <strong>Mes / Período:</strong> ${payroll.month}<br>
                    <strong>Fecha de Emisión:</strong> ${dateFormatted}
                  </div>
                  <div style="text-align: right;">
                    <strong>ID Planilla:</strong> ${payroll.id}<br>
                    <strong>Estado:</strong> Cerrada y Liquidada
                  </div>
                </div>

                <!-- Tabla de Empleados y montos -->
                <table style="width: 100%; border-collapse: collapse; margin-top: 1rem; font-size: 0.85rem;">
                  <thead>
                    <tr style="background-color: #f4f6f8; border-top: 1px solid #ddd; border-bottom: 2px solid #ddd;">
                      <th style="padding: 8px; border: 1px solid #ddd; text-align: left;">Nombre Colaborador</th>
                      <th style="padding: 8px; border: 1px solid #ddd; text-align: left;">Puesto</th>
                      <th style="padding: 8px; border: 1px solid #ddd; text-align: right;">Sueldo Base</th>
                      <th style="padding: 8px; border: 1px solid #ddd; text-align: right;">(-) Anticipos</th>
                      <th style="padding: 8px; border: 1px solid #ddd; text-align: right;">(-) Otros Desc.</th>
                      <th style="padding: 8px; border: 1px solid #ddd; text-align: right;">Neto Recibido</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${rowsHtml}
                    <!-- Fila de Totales -->
                    <tr style="background-color: #fafafa; font-weight: bold; border-top: 2px solid #333; border-bottom: 2px solid #333;">
                      <td colspan="2" style="padding: 10px; border: 1px solid #ddd; text-align: left; text-transform: uppercase;">Total General</td>
                      <td style="padding: 10px; border: 1px solid #ddd; text-align: right; font-family: monospace;">Q${totalGross.toFixed(2)}</td>
                      <td style="padding: 10px; border: 1px solid #ddd; text-align: right; font-family: monospace; color: #ea580c;">Q${totalAnticipos.toFixed(2)}</td>
                      <td style="padding: 10px; border: 1px solid #ddd; text-align: right; font-family: monospace; color: #c00;">Q${(totalDiscounts >= totalAnticipos ? totalDiscounts - totalAnticipos : totalOtherDiscounts).toFixed(2)}</td>
                      <td style="padding: 10px; border: 1px solid #ddd; text-align: right; font-family: monospace; color: var(--accent-success);">Q${totalNet.toFixed(2)}</td>
                    </tr>
                  </tbody>
                </table>
              </div>
            </td>
          </tr>
        </tbody>
        <tfoot>
          <tr>
            <td style="border: none; padding: 50px 0 10px 0;">
              <!-- Firmas de Autorización -->
              <div style="display: flex; justify-content: space-around; width: 100%; margin-top: 2rem;">
                <div style="text-align: center; width: 40%;">
                  <div style="border-top: 1px solid #333; width: 80%; margin: 0 auto 5px auto;"></div>
                  <div style="font-size: 0.8rem; font-weight: 600; color: #111;">Firma de Elaborado por</div>
                  <div style="font-size: 0.7rem; color: #666;">Dpto. Recursos Humanos</div>
                </div>
                <div style="text-align: center; width: 40%;">
                  <div style="border-top: 1px solid #333; width: 80%; margin: 0 auto 5px auto;"></div>
                  <div style="font-size: 0.8rem; font-weight: 600; color: #111;">Firma de Autorizado por</div>
                  <div style="font-size: 0.7rem; color: #666;">Dirección General / Administración</div>
                </div>
              </div>
              <div class="prescription-page-counter-print" style="margin-top: 20px; text-align: center;"></div>
            </td>
          </tr>
        </tfoot>
      </table>
    </div>

    <!-- Hojas de Vouchers de Cheques (6 por página física) -->
    ${payslipsHtmlChunks.join('')}
  `;

  // Controladores de modo de impresión
  const btnModeAll = document.getElementById('btn-print-mode-all');
  const btnModeVouchers = document.getElementById('btn-print-mode-vouchers');
  const btnModeMaster = document.getElementById('btn-print-mode-master');

  const updatePrintMode = (mode) => {
    previewContainer.classList.remove('print-only-vouchers', 'print-only-master');
    const masterElem = previewContainer.querySelector('.payroll-master-sheet');
    const vouchersElems = previewContainer.querySelectorAll('.payroll-payslips-page');

    [btnModeAll, btnModeVouchers, btnModeMaster].forEach(b => {
      if (b) {
        b.style.background = '#f1f5f9';
        b.style.color = '#334155';
      }
    });

    if (mode === 'vouchers') {
      previewContainer.classList.add('print-only-vouchers');
      if (masterElem) masterElem.style.display = 'none';
      vouchersElems.forEach(v => v.style.display = 'grid');
      if (btnModeVouchers) {
        btnModeVouchers.style.background = '#0284c7';
        btnModeVouchers.style.color = '#ffffff';
      }
    } else if (mode === 'master') {
      previewContainer.classList.add('print-only-master');
      if (masterElem) masterElem.style.display = 'block';
      vouchersElems.forEach(v => v.style.display = 'none');
      if (btnModeMaster) {
        btnModeMaster.style.background = '#0284c7';
        btnModeMaster.style.color = '#ffffff';
      }
    } else {
      if (masterElem) masterElem.style.display = 'block';
      vouchersElems.forEach(v => v.style.display = 'grid');
      if (btnModeAll) {
        btnModeAll.style.background = '#0284c7';
        btnModeAll.style.color = '#ffffff';
      }
    }
  };

  if (btnModeAll) btnModeAll.onclick = () => updatePrintMode('all');
  if (btnModeVouchers) btnModeVouchers.onclick = () => updatePrintMode('vouchers');
  if (btnModeMaster) btnModeMaster.onclick = () => updatePrintMode('master');

  // Inicializar en el modo solicitado ('all', 'vouchers', 'master')
  updatePrintMode(initialMode || 'all');

  printActionBtn.onclick = () => {
    window.print();
  };

  modal.style.display = "flex";
}

// Vista Preliminar e Impresión de Vale de Anticipo de Sueldo
export function showAnticipoPrintVoucher(anticipo, state) {
  const modal = document.getElementById('prescription-print-modal');
  const modalTitle = modal ? modal.querySelector('.modal-header h2') : null;
  const previewContainer = document.getElementById('prescription-preview-content');
  const printActionBtn = document.getElementById('btn-print-action');

  if (!modal || !previewContainer || !printActionBtn) return;

  if (modalTitle) {
    modalTitle.textContent = "Comprobante / Vale de Anticipo de Sueldo";
  }
  printActionBtn.innerHTML = '<span>🖨️</span> Imprimir Comprobante';

  const clinic = state.clinicInfo || {};
  const logoUrl = 'assets/logo-Db6-vjaU.jpg';
  const dateFormatted = anticipo.date ? new Date(anticipo.date).toLocaleDateString('es-GT', {
    day: '2-digit', month: '2-digit', year: 'numeric'
  }) : new Date().toLocaleDateString('es-GT');

  const amountNum = parseFloat(anticipo.amount) || 0;

  previewContainer.className = 'prescription-preview-box';
  previewContainer.innerHTML = `
    <div style="max-width: 680px; margin: 0 auto; background: #ffffff; color: #0f172a; padding: 24px; border: 2px dashed #334155; border-radius: 8px; font-family: -apple-system, BlinkMacSystemFont, 'Segoe UI', Roboto, sans-serif;">
      
      <!-- Encabezado de la Clínica -->
      <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #0f172a; padding-bottom: 12px; margin-bottom: 14px;">
        <div style="display: flex; align-items: center; gap: 12px;">
          ${clinic.logoData 
            ? `<img src="${clinic.logoData}" style="max-height: 60px; max-width: 160px; object-fit: contain;">` 
            : `<img src="${logoUrl}" style="max-height: 60px; max-width: 160px; object-fit: contain;">`}
          <div>
            <div style="font-weight: 800; font-size: 1.15rem; text-transform: uppercase; color: #0f172a; line-height: 1.1;">${clinic.name || 'LUGAMED 2.0'}</div>
            <div style="font-size: 0.75rem; color: #475569; margin-top: 2px;">Atención Médica y Hospitalaria &bull; Recursos Humanos</div>
          </div>
        </div>
        <div style="text-align: right;">
          <div style="background: #f1f5f9; border: 1.5px solid #0f172a; border-radius: 4px; padding: 4px 10px; font-family: monospace; font-weight: 800; font-size: 0.88rem; color: #0f172a; letter-spacing: 0.5px;">
            VALE No. ${anticipo.id ? anticipo.id.replace('ANT-', '') : Date.now()}
          </div>
          <div style="font-size: 0.72rem; color: #64748b; margin-top: 4px;">Fecha: <strong>${dateFormatted}</strong></div>
        </div>
      </div>

      <!-- Título del Documento -->
      <div style="text-align: center; margin-bottom: 16px; background: #f8fafc; border: 1px solid #e2e8f0; border-radius: 6px; padding: 6px;">
        <h3 style="margin: 0; font-size: 1.05rem; font-weight: 800; text-transform: uppercase; letter-spacing: 0.5px; color: #0f172a;">
          Vale de Anticipo de Sueldo
        </h3>
        <span style="font-size: 0.72rem; color: #64748b;">(Deducción directa en Nómina Mensual de ${anticipo.month})</span>
      </div>

      <!-- Datos del Colaborador -->
      <div style="background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 6px; padding: 12px; margin-bottom: 16px; font-size: 0.8rem; line-height: 1.45;">
        <div style="display: grid; grid-template-columns: 1.2fr 0.8fr; gap: 10px;">
          <div>
            <div><strong>Colaborador:</strong> <span style="font-weight: 700; color: #000;">${anticipo.employeeName}</span></div>
            <div><strong>Puesto / Cargo:</strong> ${anticipo.employeePosition}</div>
            <div><strong>Código de Empleado:</strong> <span style="font-family: monospace; font-weight: bold;">${anticipo.employeeCode || 'EMP-S/C'}</span></div>
          </div>
          <div>
            <div><strong>Mes de Nómina a Descontar:</strong> <strong style="color: #0284c7;">${anticipo.month}</strong></div>
            <div><strong>Forma de Entrega:</strong> ${anticipo.paymentMethod}</div>
            ${anticipo.reference ? `<div><strong>No. Referencia / Cheque:</strong> <span style="font-family: monospace;">${anticipo.reference}</span></div>` : ''}
          </div>
        </div>
      </div>

      <!-- Recuadro del Monto del Anticipo -->
      <div style="background: #fff7ed; border: 2px solid #ea580c; border-radius: 6px; padding: 14px; text-align: center; margin-bottom: 16px;">
        <div style="font-size: 0.72rem; text-transform: uppercase; letter-spacing: 0.5px; color: #9a3412; font-weight: 700;">
          VALOR DEL ANTICIPO ENTREGADO
        </div>
        <div style="font-size: 1.75rem; font-weight: 900; color: #c2410c; font-family: monospace; margin: 4px 0;">
          Q${amountNum.toFixed(2)}
        </div>
        <div style="font-size: 0.78rem; color: #475569; font-style: italic;">
          Motivo / Concepto: ${anticipo.reason || 'Anticipo quincenal de sueldo'}
        </div>
      </div>

      <!-- Declaración de Aceptación y Descuento -->
      <div style="background: #f1f5f9; border-left: 4px solid #0f172a; padding: 10px 12px; font-size: 0.74rem; color: #334155; line-height: 1.4; text-align: justify; margin-bottom: 24px;">
        Hago constar que recibí a mi entera satisfacción de la administración de <strong>${clinic.name || 'LUGAMED'}</strong> la cantidad líquida de <strong>Q${amountNum.toFixed(2)}</strong> en concepto de <strong>ANTICIPO A CUENTA DE MI SALARIO</strong>. Autorizo expresa e irrevocablemente a que dicha suma sea descontada en su totalidad del pago de la nómina de sueldos correspondiente al período de <strong>${anticipo.month}</strong>.
      </div>

      <!-- Firmas -->
      <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 30px; margin-top: 30px;">
        <div style="text-align: center;">
          <div style="border-top: 1.5px solid #0f172a; width: 85%; margin: 0 auto 4px auto;"></div>
          <strong style="font-size: 0.75rem; display: block; color: #0f172a; text-transform: uppercase;">Entregado / Autorizado por</strong>
          <span style="font-size: 0.68rem; color: #64748b;">Dpto. Recursos Humanos / Caja</span>
        </div>
        <div style="text-align: center;">
          <div style="border-top: 1.5px solid #0f172a; width: 85%; margin: 0 auto 4px auto;"></div>
          <strong style="font-size: 0.75rem; display: block; color: #0f172a; text-transform: uppercase;">Recibí Conforme (Firma)</strong>
          <span style="font-size: 0.68rem; color: #64748b;">${anticipo.employeeName}</span><br>
          <span style="font-size: 0.65rem; color: #94a3b8;">DPI / Cód: ${anticipo.employeeCode || 'S/C'}</span>
        </div>
      </div>

    </div>
  `;

  printActionBtn.onclick = () => {
    window.print();
  };

  modal.style.display = "flex";
}

export function isDoctorOrPhysician(emp) {
  if (!emp) return false;
  if (emp.isDoctor === true || emp.role === 'doctor' || emp.role === 'medico') return true;

  const normalize = (str) => String(str || '')
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .trim();

  const name = normalize(emp.name);
  const pos = normalize(emp.position);

  // Check name prefix/content for medical titles
  if (
    /^dr\b|^dra\b|^dr\.|^dra\./i.test(name) ||
    name.includes('dr.') || name.includes('dra.') ||
    name.includes('doctor ') || name.includes('doctora ') ||
    name.includes('medico ') || name.includes('medica ')
  ) {
    return true;
  }

  // Non-medical support staff whitelist override if specifically tagged
  const isSupportStaff = /^(enfermer|auxiliar|tecnic|recepcion|secretari|limpieza|mantenimiento|cajer|contador|asistente|conserje|guardia|chofer|bodeguer|farmaceutic)/i.test(pos);
  if (isSupportStaff) {
    return false;
  }

  // Check positions for doctor / medical specialties
  const doctorKeywords = [
    'medic', 'doct', 'cirujan', 'especialista', 'pediatr', 'ginecolog', 'obstetr',
    'anestesi', 'traumatolog', 'cardiolog', 'dermatolog', 'oftalmolog',
    'urolog', 'neurolog', 'radiolog', 'residente', 'interconsultor', 'oncolog',
    'nefrolog', 'psiquiatr', 'gastroenterolog', 'neumolog', 'endocrinolog',
    'patolog', 'otorrino', 'fisiatra', 'reumatolog', 'intensivista'
  ];

  if (doctorKeywords.some(kw => pos.includes(kw))) {
    return true;
  }

  return false;
}

// Planilla / Nómina Mensual & Liquidaciones
function renderRrhhNomina(container, state) {
  // Asegurar recuperación de finiquitos y depuración automática de nóminas archivadas existentes
  reconcileAndRecoverLiquidaciones(state);
  purgeAndSanitizePayrolls(state);
  state.administracion_liquidaciones = state.administracion_liquidaciones || [];
  state.administracion_anticipos = state.administracion_anticipos || [];

  if (activeNominaSubTab === 'anticipos') {
    renderRrhhAnticipos(container, state);
    return;
  }
  if (activeNominaSubTab === 'liquidaciones') {
    renderRrhhLiquidaciones(container, state);
    return;
  }

  // En la nómina únicamente figuran los colaboradores registrados y activos del submódulo de Gestión de Empleados
  // Se excluyen directivos de sistema, médicos/especialistas (liquidación por honorarios)
  // Y SE EXCLUYEN colaboradores que hayan renunciado, recibido finiquito o hayan sido dados de baja
  const employees = (state.administracion_employees || []).filter(e => {
    if (!e || e.status !== 'Activo') return false;
    const nameLower = String(e.name || '').toLowerCase();
    const idLower = String(e.id || '').toLowerCase();
    if (nameLower.includes('antigravity') || nameLower === 'administrador maestro' || idLower === 'admin' || idLower === 'u-admin') {
      return false;
    }
    if (isDoctorOrPhysician(e)) {
      return false;
    }
    if (isPermanentlyExcludedEmployeeCode(e.employee_code)) {
      return false;
    }
    if (isEmployeeResignedOrLiquidated(e, selectedPayrollMonth, state)) {
      return false;
    }
    return true;
  });
  
  state.administracion_nominas = state.administracion_nominas || [];

  const parts = selectedPayrollMonth.split(' ');
  const monthName = parts[0].toLowerCase();
  const year = parseInt(parts[1], 10) || 2026;
  
  const monthMap = {
    enero: 0, febrero: 1, marzo: 2, abril: 3, mayo: 4, junio: 5,
    julio: 6, agosto: 7, septiembre: 8, octubre: 9, noviembre: 10, diciembre: 11
  };
  const monthIndex = monthMap[monthName] !== undefined ? monthMap[monthName] : 10;
  const totalDays = new Date(year, monthIndex + 1, 0).getDate();

  // Helper para obtener el sueldo prorrateado si ingresó a trabajar a mitad del mes
  const getProratedSalary = (emp) => {
    let baseSalary = emp.salary || 0;
    if (emp.hireDate) {
      const hireDate = new Date(emp.hireDate);
      const hireYear = hireDate.getUTCFullYear();
      const hireMonth = hireDate.getUTCMonth();
      const hireDay = hireDate.getUTCDate();
      
      if (hireYear === year && hireMonth === monthIndex) {
        const daysWorked = totalDays - hireDay + 1;
        return (baseSalary / totalDays) * daysWorked;
      }
    }
    return baseSalary;
  };

  // Helper para sumar anticipos de un colaborador para un mes específico
  const getEmployeeAnticiposForMonth = (empId, targetMonth) => {
    return (state.administracion_anticipos || [])
      .filter(a => {
        if (!a || a.status === 'Anulado') return false;
        if (a.employeeId !== empId) return false;
        return a.month && a.month.trim().toLowerCase() === targetMonth.trim().toLowerCase();
      })
      .reduce((sum, a) => sum + (parseFloat(a.amount) || 0), 0);
  };

  // Ordenar nóminas en orden cronológico descendente (el mes más reciente al principio)
  const monthOrderMap = {
    enero: 1, febrero: 2, marzo: 3, abril: 4, mayo: 5, junio: 6,
    julio: 7, agosto: 8, septiembre: 9, octubre: 10, noviembre: 11, diciembre: 12
  };
  const parsePayrollMonth = (monthStr) => {
    if (!monthStr) return { year: 0, month: 0 };
    const p = String(monthStr).trim().toLowerCase().split(/\s+/);
    const m = monthOrderMap[p[0]] || 0;
    const y = parseInt(p[1], 10) || 0;
    return { year: y, month: m };
  };

  const sortedNominas = [...state.administracion_nominas].sort((a, b) => {
    const pA = parsePayrollMonth(a.month);
    const pB = parsePayrollMonth(b.month);
    if (pA.year !== pB.year) return pB.year - pA.year;
    if (pA.month !== pB.month) return pB.month - pA.month;
    const dateA = a.date ? new Date(a.date).getTime() : 0;
    const dateB = b.date ? new Date(b.date).getTime() : 0;
    return dateB - dateA;
  });

  // Verificar si la nómina del mes actual ya fue generada y archivada
  const existingPayroll = sortedNominas.find(n => {
    if (!n || !n.month) return false;
    return n.month.trim().toLowerCase() === selectedPayrollMonth.trim().toLowerCase();
  });

  // Si ya fue cerrada, mostrar la lista de empleados guardada en la nómina para reflejar montos y descuentos archivados
  const displayEmployees = (existingPayroll && Array.isArray(existingPayroll.employees) && existingPayroll.employees.length > 0)
    ? existingPayroll.employees
    : employees;

  container.innerHTML = `
    <!-- Barra Superior de Sub-Pestañas de Nómina -->
    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1.25rem; flex-wrap: wrap; gap: 10px; border-bottom: 1px solid var(--border-color); padding-bottom: 8px;">
      <div style="display: flex; gap: 8px; flex-wrap: wrap;">
        <button class="btn ${activeNominaSubTab === 'planilla' ? 'btn-primary' : 'btn-secondary'}" id="nomina-tab-btn-planilla" style="padding: 6px 14px; font-size: 0.85rem;">
          🏦 Planilla Mensual Ordinaria
        </button>
        <button class="btn ${activeNominaSubTab === 'anticipos' ? 'btn-primary' : 'btn-secondary'}" id="nomina-tab-btn-anticipos" style="padding: 6px 14px; font-size: 0.85rem;">
          💵 Anticipos de Sueldo
        </button>
        <button class="btn ${activeNominaSubTab === 'liquidaciones' ? 'btn-primary' : 'btn-secondary'}" id="nomina-tab-btn-liquidaciones" style="padding: 6px 14px; font-size: 0.85rem;">
          📜 Liquidación / Finiquito (Días Trabajados)
        </button>
      </div>
      <div style="display: flex; gap: 12px; font-size: 0.8rem; color: var(--text-muted); align-items: center; flex-wrap: wrap;">
        <span>Anticipos: <strong style="color: #f59e0b;">${(state.administracion_anticipos || []).length}</strong></span>
        <span>Liquidaciones: <strong style="color: var(--accent-secondary);">${(state.administracion_liquidaciones || []).length}</strong></span>
      </div>
    </div>

    <div style="display: grid; grid-template-columns: 1.2fr 0.8fr; gap: 20px; align-items: start;">
      
      <!-- Creador de Nómina -->
      <div class="glass-card" style="padding: 1.25rem;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 0.75rem; flex-wrap: wrap; gap: 8px;">
          <div>
            <h3 style="font-size: 1.05rem; color: var(--accent-primary); margin: 0; font-weight: 700;">Planilla de Sueldos Mensual</h3>
            <p style="margin: 2px 0 0 0; font-size: 0.75rem; color: var(--text-muted);">
              ${existingPayroll ? `Nómina cerrada de <strong style="color: var(--accent-secondary);">${selectedPayrollMonth}</strong> (${existingPayroll.employees.length} colaboradores)` : `Cálculo y deducción de anticipos para <strong style="color: var(--accent-secondary);">${selectedPayrollMonth}</strong>`}
            </p>
          </div>
          <div style="display: flex; gap: 8px; align-items: center; flex-wrap: wrap;">
            <select id="payroll-month" class="form-control" style="padding: 5px 8px; font-size: 0.85rem; font-weight: 600;">
              <option value="Enero 2026" ${selectedPayrollMonth === 'Enero 2026' ? 'selected' : ''}>Enero 2026</option>
              <option value="Febrero 2026" ${selectedPayrollMonth === 'Febrero 2026' ? 'selected' : ''}>Febrero 2026</option>
              <option value="Marzo 2026" ${selectedPayrollMonth === 'Marzo 2026' ? 'selected' : ''}>Marzo 2026</option>
              <option value="Abril 2026" ${selectedPayrollMonth === 'Abril 2026' ? 'selected' : ''}>Abril 2026</option>
              <option value="Mayo 2026" ${selectedPayrollMonth === 'Mayo 2026' ? 'selected' : ''}>Mayo 2026</option>
              <option value="Junio 2026" ${selectedPayrollMonth === 'Junio 2026' ? 'selected' : ''}>Junio 2026</option>
              <option value="Julio 2026" ${selectedPayrollMonth === 'Julio 2026' ? 'selected' : ''}>Julio 2026</option>
              <option value="Agosto 2026" ${selectedPayrollMonth === 'Agosto 2026' ? 'selected' : ''}>Agosto 2026</option>
              <option value="Septiembre 2026" ${selectedPayrollMonth === 'Septiembre 2026' ? 'selected' : ''}>Septiembre 2026</option>
              <option value="Octubre 2026" ${selectedPayrollMonth === 'Octubre 2026' ? 'selected' : ''}>Octubre 2026</option>
              <option value="Noviembre 2026" ${selectedPayrollMonth === 'Noviembre 2026' ? 'selected' : ''}>Noviembre 2026</option>
              <option value="Diciembre 2026" ${selectedPayrollMonth === 'Diciembre 2026' ? 'selected' : ''}>Diciembre 2026</option>
            </select>
            <button class="btn btn-secondary btn-small" id="btn-quick-anticipos" style="padding: 5px 10px; font-size: 0.82rem; display: inline-flex; align-items: center; gap: 5px;" title="Ver y generar anticipos de sueldo">
              <span>💵</span> <span>Anticipos</span>
            </button>
            ${existingPayroll ? `
              <button class="btn btn-primary btn-small btn-open-payroll-modal" data-id="${existingPayroll.id}" style="padding: 6px 14px; font-size: 0.85rem; font-weight: 600; background: linear-gradient(135deg, #0284c7, #0369a1); border: 1px solid #38bdf8; display: inline-flex; align-items: center; gap: 6px; box-shadow: 0 2px 6px rgba(2, 132, 199, 0.35);">
                <span>👁️</span> <span>Ver e Imprimir Nómina</span>
              </button>
              <button class="btn btn-secondary btn-small btn-open-vouchers-modal" data-id="${existingPayroll.id}" style="padding: 6px 12px; font-size: 0.85rem; display: inline-flex; align-items: center; gap: 5px;">
                <span>🎟️</span> <span>Vouchers</span>
              </button>
              <button class="btn btn-secondary btn-small" id="btn-reprocess-payroll" style="padding: 5px 8px; font-size: 0.78rem; opacity: 0.85;" title="Recalcular con las modificaciones actuales">
                <span>🔄</span> <span>Recalcular</span>
              </button>
            ` : `
              <button class="btn btn-secondary btn-small" id="btn-preview-draft-payroll" style="padding: 6px 12px; font-size: 0.85rem; display: inline-flex; align-items: center; gap: 5px;">
                <span>👁️</span> <span>Vista Previa</span>
              </button>
              <button class="btn btn-primary btn-small" id="btn-generate-payroll" style="padding: 6px 14px; font-size: 0.85rem; font-weight: 600; display: inline-flex; align-items: center; gap: 6px;">
                <span>⚙️</span> <span>Procesar Planilla</span>
              </button>
            `}
          </div>
        </div>

        ${existingPayroll ? `
          <div style="background: linear-gradient(135deg, rgba(16, 185, 129, 0.15), rgba(6, 182, 212, 0.12)); border: 1.5px solid #10b981; border-radius: 8px; padding: 12px 16px; margin-bottom: 1rem; display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 10px; box-shadow: 0 2px 8px rgba(16, 185, 129, 0.15);">
            <div style="display: flex; align-items: center; gap: 12px;">
              <span style="font-size: 1.6rem;">✅</span>
              <div>
                <div style="font-weight: 700; color: #10b981; font-size: 0.95rem;">
                  Nómina de ${selectedPayrollMonth} Emitida y Cerrada
                </div>
                <div style="font-size: 0.78rem; color: var(--text-muted); margin-top: 2px;">
                  Fecha de Emisión: <strong>${new Date(existingPayroll.date).toLocaleDateString('es-GT', { day: '2-digit', month: 'short', year: 'numeric' })}</strong> &bull; Total Neto: <strong style="color: var(--accent-secondary); font-family: var(--font-mono); font-size: 0.95rem;">Q${parseFloat(existingPayroll.totalNet).toFixed(2)}</strong> &bull; <strong>${(existingPayroll.employees || []).length}</strong> colaboradores incluidos
                </div>
              </div>
            </div>
            <div style="display: flex; gap: 8px; align-items: center;">
              <button class="btn btn-primary btn-small btn-open-payroll-modal" data-id="${existingPayroll.id}" style="font-size: 0.85rem; padding: 6px 14px; font-weight: 600; display: inline-flex; align-items: center; gap: 6px;">
                <span>👁️</span> <span>Ver e Imprimir Planilla</span>
              </button>
              <button class="btn btn-secondary btn-small btn-open-vouchers-modal" data-id="${existingPayroll.id}" style="font-size: 0.85rem; padding: 6px 12px; display: inline-flex; align-items: center; gap: 5px;">
                <span>🎟️</span> <span>Vouchers (6 por hoja)</span>
              </button>
            </div>
          </div>
        ` : ''}

        <div style="background: rgba(0, 242, 254, 0.05); border: 1px solid rgba(0, 242, 254, 0.2); border-radius: 6px; padding: 8px 12px; margin-bottom: 1rem; font-size: 0.78rem; color: var(--text-muted); display: flex; align-items: center; gap: 8px;">
          <span style="font-size: 1rem;">🩺</span>
          <span><strong>Filtro y Deducciones:</strong> Médicos excluidos (honorarios por procedimiento). Los <strong>anticipos otorgados</strong> para el mes se descuentan automáticamente antes del neto a pagar.</span>
        </div>

        <div style="overflow-x: auto;">
          <table style="width: 100%; border-collapse: collapse; font-size: 0.8rem;">
            <thead>
              <tr style="border-bottom: 2px solid var(--border-color); text-align: left; color: var(--text-muted);">
                <th style="padding: 6px;">Nombre</th>
                <th style="padding: 6px;">Puesto</th>
                <th style="padding: 6px; text-align: right;">Sueldo Base</th>
                <th style="padding: 6px; text-align: right; width: 105px;">(-) Anticipos</th>
                <th style="padding: 6px; text-align: right; width: 105px;">(-) Otros Desc.</th>
                <th style="padding: 6px; text-align: right; width: 100px;">Total Deducc.</th>
                <th style="padding: 6px; text-align: right;">Neto a Pagar</th>
              </tr>
            </thead>
            <tbody>
              ${displayEmployees.length === 0 
                ? `<tr><td colspan="7" style="text-align: center; padding: 20px; color: var(--text-muted); font-style: italic;">No hay colaboradores activos para liquidar nómina.</td></tr>`
                : displayEmployees.map(emp => {
                    const proratedSalary = emp.salary !== undefined ? parseFloat(emp.salary) : getProratedSalary(emp);
                    const empAnticipos = emp.anticipos !== undefined 
                      ? parseFloat(emp.anticipos || 0) 
                      : getEmployeeAnticiposForMonth(emp.id, selectedPayrollMonth);
                    const otherDiscount = emp.discount !== undefined ? parseFloat(emp.discount || 0) : 0;
                    const totalDisc = empAnticipos + otherDiscount;
                    const net = emp.netSalary !== undefined ? parseFloat(emp.netSalary) : Math.max(0, proratedSalary - totalDisc);

                    return `
                      <tr style="border-bottom: 1px solid rgba(255,255,255,0.03);">
                        <td style="padding: 6px;">
                          <strong>${emp.name}</strong>
                          <div style="font-size: 0.7rem; color: var(--text-muted); font-family: var(--font-mono);">${emp.employee_code || ''}</div>
                        </td>
                        <td style="padding: 6px; color: var(--text-muted);">${emp.position}</td>
                        <td style="padding: 6px; text-align: right; font-family: var(--font-mono);">Q${proratedSalary.toFixed(2)}</td>
                        <td style="padding: 6px; text-align: right;">
                          ${empAnticipos > 0 
                            ? `<span class="badge" title="Anticipo quincenal registrado para descontar este mes" style="background: rgba(245, 158, 11, 0.15); color: #f59e0b; border: 1px solid #f59e0b; font-family: var(--font-mono); font-weight: bold; padding: 2px 6px; border-radius: 4px; font-size: 0.78rem;">Q${empAnticipos.toFixed(2)}</span>`
                            : `<span style="color: var(--text-muted); font-family: var(--font-mono); font-size: 0.78rem;">Q0.00</span>`
                          }
                        </td>
                        <td style="padding: 6px; text-align: right;">
                          <input type="number" min="0" value="${otherDiscount.toFixed(2)}" step="any" class="payroll-discount-input" data-id="${emp.id}" style="width: 85px; padding: 4px; border: 1px solid var(--border-color); border-radius: 4px; background: rgba(0,0,0,0.2); color: var(--text-primary); text-align: right;">
                        </td>
                        <td style="padding: 6px; text-align: right; font-family: var(--font-mono); color: #ef4444;" class="row-total-disc" data-id="${emp.id}">
                          Q${totalDisc.toFixed(2)}
                        </td>
                        <td style="padding: 6px; text-align: right; font-family: var(--font-mono); font-weight: bold; color: var(--accent-secondary);" class="row-net-pay" data-id="${emp.id}">
                          Q${net.toFixed(2)}
                        </td>
                      </tr>
                    `;
                  }).join('')
              }
            </tbody>
          </table>
        </div>
      </div>

      <!-- Historial de Planillas Generadas -->
      <div class="glass-card" style="padding: 1.25rem;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem; flex-wrap: wrap; gap: 8px;">
          <div>
            <h3 style="font-size: 1rem; color: var(--accent-primary); margin: 0; font-weight: 700;">Nóminas Cerradas y Emitidas</h3>
            <span style="font-size: 0.72rem; color: var(--text-muted);">${sortedNominas.length} nóminas archivadas (más recientes arriba)</span>
          </div>
          <button class="btn btn-secondary btn-small" id="btn-purge-nominas" style="font-size: 0.72rem; padding: 3px 8px; color: #38bdf8; border-color: rgba(56,189,248,0.3);" title="Depurar médicos y colaboradores con finiquito de nóminas archivadas">🧹 Depurar Nóminas</button>
        </div>
        
        <div style="max-height: 480px; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; padding-right: 2px;">
          ${sortedNominas.length === 0 
            ? `<div style="text-align: center; color: var(--text-muted); font-style: italic; padding: 20px 0; font-size: 0.85rem;">No se registran nóminas archivadas.</div>`
            : sortedNominas.map(n => {
                const isCurrentSelected = n.month && n.month.trim().toLowerCase() === selectedPayrollMonth.trim().toLowerCase();
                return `
                  <div style="border: ${isCurrentSelected ? '1.5px solid var(--accent-secondary)' : '1px solid var(--border-color)'}; border-radius: 8px; background: ${isCurrentSelected ? 'rgba(0, 242, 254, 0.06)' : 'rgba(255,255,255,0.01)'}; padding: 10px 12px; font-size: 0.82rem; transition: all 0.2s ease;">
                    <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px dashed var(--border-color); padding-bottom: 4px; margin-bottom: 6px; font-size: 0.72rem; color: var(--text-muted);">
                      <div style="display: flex; align-items: center; gap: 6px;">
                        <strong style="color: ${isCurrentSelected ? 'var(--accent-secondary)' : 'inherit'};">NÓMINA MÓDULO</strong>
                        ${isCurrentSelected ? '<span style="background: rgba(0, 242, 254, 0.2); color: #38bdf8; font-size: 0.65rem; padding: 1px 6px; border-radius: 3px; font-weight: bold;">SELECCIONADO</span>' : ''}
                      </div>
                      <span>📅 Emitida: ${new Date(n.date).toLocaleDateString('es-GT', { day: '2-digit', month: '2-digit', year: 'numeric' })}</span>
                    </div>
                    <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;">
                      <div>
                        <span style="font-weight: 700; font-size: 0.95rem; color: var(--text-primary);">${n.month}</span><br>
                        <span style="font-size: 0.75rem; color: var(--text-muted);">${(n.employees || []).length} colaboradores incluidos</span>
                      </div>
                      <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                        <strong style="color: var(--accent-secondary); font-size: 0.95rem; font-family: var(--font-mono); margin-right: 4px;">Q${parseFloat(n.totalNet).toFixed(2)}</strong>
                        <button class="btn btn-primary btn-small btn-print-payroll" data-id="${n.id}" style="padding: 4px 10px; font-size: 0.75rem; font-weight: 600; display: inline-flex; align-items: center; gap: 4px;" title="Ver e Imprimir Nómina y Vouchers">
                          <span>👁️</span> <span>Ver / Imprimir</span>
                        </button>
                        <button class="btn btn-secondary btn-small btn-vouchers-payroll" data-id="${n.id}" style="padding: 4px 8px; font-size: 0.75rem; display: inline-flex; align-items: center; gap: 3px;" title="Imprimir Comprobantes de Pago (Vouchers)">
                          <span>🎟️</span> <span>Vouchers</span>
                        </button>
                        <button class="btn btn-danger btn-small btn-delete-payroll" data-id="${n.id}" style="padding: 4px 7px; font-size: 0.75rem;" title="Eliminar Nómina">
                          <span>🗑️</span>
                        </button>
                      </div>
                    </div>
                  </div>
                `;
              }).join('')
          }
        </div>
      </div>

    </div>
  `;

  // Bind Subtab Navigation
  const btnTabPlanilla = document.getElementById('nomina-tab-btn-planilla');
  const btnTabAnticipos = document.getElementById('nomina-tab-btn-anticipos');
  const btnTabLiquidaciones = document.getElementById('nomina-tab-btn-liquidaciones');
  if (btnTabPlanilla) btnTabPlanilla.addEventListener('click', () => { activeNominaSubTab = 'planilla'; renderRrhhNomina(container, state); });
  if (btnTabAnticipos) btnTabAnticipos.addEventListener('click', () => { activeNominaSubTab = 'anticipos'; renderRrhhNomina(container, state); });
  if (btnTabLiquidaciones) btnTabLiquidaciones.addEventListener('click', () => { activeNominaSubTab = 'liquidaciones'; renderRrhhNomina(container, state); });

  // Botón directo a anticipos
  const btnQuickAnticipos = document.getElementById('btn-quick-anticipos');
  if (btnQuickAnticipos) {
    btnQuickAnticipos.addEventListener('click', () => {
      activeNominaSubTab = 'anticipos';
      renderRrhhNomina(container, state);
    });
  }

  // Listener para cambio de mes seleccionado
  const monthSelect = document.getElementById('payroll-month');
  if (monthSelect) {
    monthSelect.addEventListener('change', () => {
      selectedPayrollMonth = monthSelect.value;
      renderRrhhNomina(container, state);
    });
  }

  // Bind Purge / Sanitize Nóminas Click
  const btnPurge = document.getElementById('btn-purge-nominas');
  if (btnPurge) {
    btnPurge.addEventListener('click', async () => {
      reconcileAndRecoverLiquidaciones(state);
      const result = purgeAndSanitizePayrolls(state);
      await saveAppState(state);
      if (result.purgedCount > 0) {
        alert(`✅ Depuración completada con éxito.\n\nSe depuraron ${result.purgedCount} registros de personal médico / colaboradores con finiquito de las nóminas archivadas (incluyendo el mes de Octubre), y se recalcularon los totales y partidas contables.`);
      } else {
        alert("ℹ️ Las nóminas archivadas ya se encuentran 100% depuradas y al día (no contienen médicos ni colaboradores con finiquito o dados de baja).");
      }
      renderRrhhNomina(container, state);
    });
  }

  // Dynamic change calculation for discount inputs
  const discountInputs = container.querySelectorAll('.payroll-discount-input');
  discountInputs.forEach(input => {
    input.addEventListener('input', () => {
      const empId = input.dataset.id;
      const emp = displayEmployees.find(e => e.id === empId) || employees.find(e => e.id === empId);
      if (emp) {
        const proratedSalary = emp.salary !== undefined ? parseFloat(emp.salary) : getProratedSalary(emp);
        const empAnticipos = emp.anticipos !== undefined 
          ? parseFloat(emp.anticipos || 0) 
          : getEmployeeAnticiposForMonth(emp.id, selectedPayrollMonth);
        const otherVal = parseFloat(input.value) || 0;
        const totalDisc = empAnticipos + otherVal;
        const net = Math.max(0, proratedSalary - totalDisc);

        const discCell = container.querySelector(`.row-total-disc[data-id="${empId}"]`);
        if (discCell) discCell.textContent = `Q${totalDisc.toFixed(2)}`;

        const netCell = container.querySelector(`.row-net-pay[data-id="${empId}"]`);
        if (netCell) netCell.textContent = `Q${net.toFixed(2)}`;
      }
    });
  });

  // Helper para abrir la modal de impresión
  const openPayrollModal = (payrollId, mode = 'all') => {
    const payroll = (state.administracion_nominas || []).find(n => n.id === payrollId);
    if (payroll) {
      showPayrollPrintPreview(payroll, state, mode);
    }
  };

  // Botones para ver e imprimir nómina completa (hoja maestra + vouchers)
  container.querySelectorAll('.btn-print-payroll, .btn-open-payroll-modal').forEach(btn => {
    btn.addEventListener('click', () => {
      const payrollId = btn.dataset.id;
      openPayrollModal(payrollId, 'all');
    });
  });

  // Botones para ver e imprimir específicamente vouchers individuales
  container.querySelectorAll('.btn-vouchers-payroll, .btn-open-vouchers-modal').forEach(btn => {
    btn.addEventListener('click', () => {
      const payrollId = btn.dataset.id;
      openPayrollModal(payrollId, 'vouchers');
    });
  });

  // Botón para vista previa de borrador (meses no generados aún)
  const btnPreviewDraft = document.getElementById('btn-preview-draft-payroll');
  if (btnPreviewDraft) {
    btnPreviewDraft.addEventListener('click', () => {
      const eligibleEmployees = employees.filter(emp => 
        !isPermanentlyExcludedEmployeeCode(emp.employee_code) &&
        !isEmployeeResignedOrLiquidated(emp, selectedPayrollMonth, state)
      );

      if (eligibleEmployees.length === 0) {
        alert("No hay colaboradores activos en el listado para calcular la nómina.");
        return;
      }

      let totalGross = 0;
      let totalAnticipos = 0;
      let totalOtherDiscounts = 0;
      let totalDiscounts = 0;
      let totalNet = 0;

      const payrollEmployees = eligibleEmployees.map(emp => {
        const proratedSalary = getProratedSalary(emp);
        const empAnticipos = getEmployeeAnticiposForMonth(emp.id, selectedPayrollMonth);
        const inputDisc = container.querySelector(`.payroll-discount-input[data-id="${emp.id}"]`);
        const otherDiscount = inputDisc ? (parseFloat(inputDisc.value) || 0) : 0;
        const totalDisc = empAnticipos + otherDiscount;
        const net = Math.max(0, proratedSalary - totalDisc);

        totalGross += proratedSalary;
        totalAnticipos += empAnticipos;
        totalOtherDiscounts += otherDiscount;
        totalDiscounts += totalDisc;
        totalNet += net;

        return {
          id: emp.id,
          employee_code: emp.employee_code || 'EMP-S/C',
          name: emp.name,
          position: emp.position,
          salary: proratedSalary,
          bonus: 0,
          igssLaboral: 0,
          anticipos: empAnticipos,
          discount: otherDiscount,
          totalDiscounts: totalDisc,
          netSalary: net
        };
      });

      const draftPayroll = {
        id: 'BORRADOR-' + Date.now(),
        date: new Date().toISOString(),
        month: selectedPayrollMonth + ' (Borrador)',
        employees: payrollEmployees,
        totalGross: totalGross,
        totalAnticipos: totalAnticipos,
        totalOtherDiscounts: totalOtherDiscounts,
        totalDiscounts: totalDiscounts,
        totalNet: totalNet
      };

      showPayrollPrintPreview(draftPayroll, state, 'all');
    });
  }

  // Botón para recalcular nómina ya archivada
  const btnReprocess = document.getElementById('btn-reprocess-payroll');
  if (btnReprocess) {
    btnReprocess.addEventListener('click', async () => {
      if (!confirm(`¿Desea recalcular y actualizar la nómina archivada de ${selectedPayrollMonth} con los colaboradores, anticipos y descuentos actuales? Se actualizará el registro y los comprobantes de pago.`)) {
        return;
      }

      // Eliminar nómina anterior y sus asientos
      const targetMonth = selectedPayrollMonth.trim().toLowerCase();
      state.administracion_nominas = (state.administracion_nominas || []).filter(n => {
        if (n.month && n.month.trim().toLowerCase() === targetMonth) return false;
        return true;
      });
      state.administracion_caja = (state.administracion_caja || []).filter(c => {
        return !(c.type === 'nomina' && c.concept && c.concept.toLowerCase().includes(targetMonth));
      });
      state.administracion_contabilidad = (state.administracion_contabilidad || []).filter(entry => 
        !(entry.concept && entry.concept.toLowerCase().includes(targetMonth))
      );

      const eligibleEmployees = employees.filter(emp => 
        !isPermanentlyExcludedEmployeeCode(emp.employee_code) &&
        !isEmployeeResignedOrLiquidated(emp, selectedPayrollMonth, state)
      );

      if (eligibleEmployees.length === 0) {
        alert("No hay colaboradores activos en el listado para calcular la nómina.");
        return;
      }

      let totalGross = 0;
      let totalAnticipos = 0;
      let totalOtherDiscounts = 0;
      let totalDiscounts = 0;
      let totalNet = 0;

      const payrollEmployees = eligibleEmployees.map(emp => {
        const proratedSalary = getProratedSalary(emp);
        const empAnticipos = getEmployeeAnticiposForMonth(emp.id, selectedPayrollMonth);
        const inputDisc = container.querySelector(`.payroll-discount-input[data-id="${emp.id}"]`);
        const otherDiscount = inputDisc ? (parseFloat(inputDisc.value) || 0) : 0;
        const totalDisc = empAnticipos + otherDiscount;
        const net = Math.max(0, proratedSalary - totalDisc);

        totalGross += proratedSalary;
        totalAnticipos += empAnticipos;
        totalOtherDiscounts += otherDiscount;
        totalDiscounts += totalDisc;
        totalNet += net;

        return {
          id: emp.id,
          employee_code: emp.employee_code || 'EMP-S/C',
          name: emp.name,
          position: emp.position,
          salary: proratedSalary,
          bonus: 0,
          igssLaboral: 0,
          anticipos: empAnticipos,
          discount: otherDiscount,
          totalDiscounts: totalDisc,
          netSalary: net
        };
      });

      const newPayroll = {
        id: 'PAYROLL-' + Date.now(),
        date: new Date().toISOString(),
        month: selectedPayrollMonth,
        employees: payrollEmployees,
        totalGross: totalGross,
        totalAnticipos: totalAnticipos,
        totalOtherDiscounts: totalOtherDiscounts,
        totalDiscounts: totalDiscounts,
        totalNet: totalNet
      };

      state.administracion_nominas.unshift(newPayroll);

      // Actualizar estado de los anticipos de este mes a 'Descontado'
      (state.administracion_anticipos || []).forEach(a => {
        if (a && a.month && a.month.trim().toLowerCase() === selectedPayrollMonth.trim().toLowerCase() && a.status !== 'Anulado') {
          a.status = 'Descontado';
          a.payrollId = newPayroll.id;
          a.discountedAt = new Date().toISOString();
        }
      });

      simulateOnPayrollGenerated(newPayroll, state);
      await saveCatalogDirectly('administracion_nominas', state.administracion_nominas);
      await saveAppState(state, { immediate: true });
      renderRrhhNomina(container, state);
      showPayrollPrintPreview(newPayroll, state, 'all');
    });
  }

  // Bind Delete Payroll Click
  const deleteBtns = container.querySelectorAll('.btn-delete-payroll');
  deleteBtns.forEach(btn => {
    btn.addEventListener('click', async () => {
      const payrollId = btn.dataset.id;
      const payroll = state.administracion_nominas.find(n => n.id === payrollId);
      if (payroll) {
        if (confirm(`¿Confirma eliminar permanentemente la nómina de ${payroll.month}? Esta acción también anulará los pagos de caja y asientos contables asociados.`)) {
          const targetMonth = String(payroll.month || '').trim().toLowerCase();
          state.administracion_nominas = (state.administracion_nominas || []).filter(n => {
            if (n.id === payrollId) return false;
            if (targetMonth && n.month && n.month.trim().toLowerCase() === targetMonth) return false;
            return true;
          });
          state.administracion_caja = (state.administracion_caja || []).filter(c => c.refId !== payrollId);
          state.administracion_contabilidad = (state.administracion_contabilidad || []).filter(entry => 
            !(entry.concept && entry.concept.includes(`Periodo: ${payroll.month}`))
          );
          // Revertir anticipos descontados para que queden pendientes nuevamente
          (state.administracion_anticipos || []).forEach(a => {
            if (a && a.payrollId === payrollId) {
              a.status = 'Pendiente';
              a.payrollId = null;
              delete a.discountedAt;
            }
          });
          try {
            if (payrollId) deleteDoc(doc(db, 'multimedica', payrollId)).catch(() => {});
          } catch (_) {}
          await removeFromFirestore('administracion_nominas', payrollId);
          await saveCatalogDirectly('administracion_nominas', state.administracion_nominas);
          await saveAppState(state, { immediate: true });
          renderRrhhNomina(container, state);
          alert(`Nómina de ${payroll.month} eliminada correctamente.`);
        }
      }
    });
  });

  // Bind Generate Payroll Click
  const btnGen = document.getElementById('btn-generate-payroll');
  if (btnGen) {
    btnGen.addEventListener('click', async () => {
      const month = document.getElementById('payroll-month').value;

      // Filtrar estrictamente solo colaboradores activos que no hayan renunciado ni tengan finiquito
      const eligibleEmployees = employees.filter(emp => 
        !isPermanentlyExcludedEmployeeCode(emp.employee_code) &&
        !isEmployeeResignedOrLiquidated(emp, month, state)
      );

      if (eligibleEmployees.length === 0) {
        alert("No hay colaboradores activos en el listado para calcular la nómina.");
        return;
      }

      // Verificar que la nómina de este mes no se haya generado ya
      const alreadyExists = state.administracion_nominas.some(n => 
        n.month && n.month.trim().toLowerCase() === month.trim().toLowerCase()
      );
      if (alreadyExists) {
        alert(`La nómina de ${month} ya ha sido generada y cerrada previamente.`);
        return;
      }

      let totalGross = 0;
      let totalAnticipos = 0;
      let totalOtherDiscounts = 0;
      let totalDiscounts = 0;
      let totalNet = 0;

      const payrollEmployees = eligibleEmployees.map(emp => {
        const proratedSalary = getProratedSalary(emp);
        const empAnticipos = getEmployeeAnticiposForMonth(emp.id, month);
        const inputDisc = container.querySelector(`.payroll-discount-input[data-id="${emp.id}"]`);
        const otherDiscount = inputDisc ? (parseFloat(inputDisc.value) || 0) : 0;
        const totalDisc = empAnticipos + otherDiscount;
        const net = Math.max(0, proratedSalary - totalDisc);

        totalGross += proratedSalary;
        totalAnticipos += empAnticipos;
        totalOtherDiscounts += otherDiscount;
        totalDiscounts += totalDisc;
        totalNet += net;

        return {
          id: emp.id,
          employee_code: emp.employee_code || 'EMP-S/C',
          name: emp.name,
          position: emp.position,
          salary: proratedSalary,
          bonus: 0,
          igssLaboral: 0,
          anticipos: empAnticipos,
          discount: otherDiscount,
          totalDiscounts: totalDisc,
          netSalary: net
        };
      });

      const newPayroll = {
        id: 'PAYROLL-' + Date.now(),
        date: new Date().toISOString(),
        month: month,
        employees: payrollEmployees,
        totalGross: totalGross,
        totalAnticipos: totalAnticipos,
        totalOtherDiscounts: totalOtherDiscounts,
        totalDiscounts: totalDiscounts,
        totalNet: totalNet
      };

      state.administracion_nominas.unshift(newPayroll);

      // Actualizar estado de los anticipos de este mes a 'Descontado'
      (state.administracion_anticipos || []).forEach(a => {
        if (a && a.month && a.month.trim().toLowerCase() === month.trim().toLowerCase() && a.status !== 'Anulado') {
          a.status = 'Descontado';
          a.payrollId = newPayroll.id;
          a.discountedAt = new Date().toISOString();
        }
      });

      // Ejecutar provisión en segundo plano
      simulateOnPayrollGenerated(newPayroll, state);

      await saveCatalogDirectly('administracion_nominas', state.administracion_nominas);
      await saveAppState(state, { immediate: true });

      renderRrhhNomina(container, state);

      // Auto-abrir inmediatamente la vista preliminar para imprimir y revisar
      showPayrollPrintPreview(newPayroll, state, 'all');
    });
  }
}

// ==========================================
// 💵 SUB-SECCIÓN: ANTICIPOS DE SUELDO / ADELANTOS QUINCENALES
// ==========================================
function renderRrhhAnticipos(container, state) {
  state.administracion_anticipos = state.administracion_anticipos || [];
  state.administracion_employees = state.administracion_employees || [];

  const candidateEmployees = state.administracion_employees.filter(e => {
    if (!e || e.status !== 'Activo') return false;
    const nameLower = String(e.name || '').toLowerCase();
    const idLower = String(e.id || '').toLowerCase();
    if (nameLower.includes('antigravity') || nameLower === 'administrador maestro' || idLower === 'admin' || idLower === 'u-admin') {
      return false;
    }
    if (isDoctorOrPhysician(e)) {
      return false;
    }
    return true;
  });

  // Filtrado de anticipos
  const filteredAnticipos = (state.administracion_anticipos || []).filter(a => {
    if (!a) return false;
    if (anticipoFilterMonth && anticipoFilterMonth !== 'todos') {
      return a.month && a.month.trim().toLowerCase() === anticipoFilterMonth.trim().toLowerCase();
    }
    return true;
  });

  // Calcular estadísticas de anticipos
  let totalAnticiposAmt = 0;
  let totalPendientesAmt = 0;
  let countPendientes = 0;
  let totalDescontadosAmt = 0;
  let countDescontados = 0;

  filteredAnticipos.forEach(a => {
    const amt = parseFloat(a.amount) || 0;
    totalAnticiposAmt += amt;
    if (a.status === 'Descontado') {
      totalDescontadosAmt += amt;
      countDescontados++;
    } else {
      totalPendientesAmt += amt;
      countPendientes++;
    }
  });

  container.innerHTML = `
    <!-- Barra Superior de Sub-Pestañas de Nómina -->
    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1.25rem; flex-wrap: wrap; gap: 10px; border-bottom: 1px solid var(--border-color); padding-bottom: 8px;">
      <div style="display: flex; gap: 8px; flex-wrap: wrap;">
        <button class="btn ${activeNominaSubTab === 'planilla' ? 'btn-primary' : 'btn-secondary'}" id="nomina-tab-btn-planilla" style="padding: 6px 14px; font-size: 0.85rem;">
          🏦 Planilla Mensual Ordinaria
        </button>
        <button class="btn ${activeNominaSubTab === 'anticipos' ? 'btn-primary' : 'btn-secondary'}" id="nomina-tab-btn-anticipos" style="padding: 6px 14px; font-size: 0.85rem;">
          💵 Anticipos de Sueldo
        </button>
        <button class="btn ${activeNominaSubTab === 'liquidaciones' ? 'btn-primary' : 'btn-secondary'}" id="nomina-tab-btn-liquidaciones" style="padding: 6px 14px; font-size: 0.85rem;">
          📜 Liquidación / Finiquito (Días Trabajados)
        </button>
      </div>
      <div style="display: flex; gap: 12px; font-size: 0.8rem; color: var(--text-muted); align-items: center; flex-wrap: wrap;">
        <span>Anticipos Registrados: <strong style="color: #f59e0b;">${state.administracion_anticipos.length}</strong></span>
        <span>Liquidaciones: <strong style="color: var(--accent-secondary);">${(state.administracion_liquidaciones || []).length}</strong></span>
      </div>
    </div>

    <div style="display: grid; grid-template-columns: 1.1fr 0.9fr; gap: 20px; align-items: start;">
      
      <!-- Formulario para Registrar Anticipo -->
      <div class="glass-card" style="padding: 1.25rem;">
        <div style="margin-bottom: 1rem;">
          <h3 style="font-size: 1.05rem; color: var(--accent-primary); margin: 0; font-weight: 700;">
            💵 Registrar Anticipo de Sueldo
          </h3>
          <p style="margin: 3px 0 0 0; color: var(--text-muted); font-size: 0.78rem;">
            Emite un adelanto de salario. El monto se restará automáticamente en la nómina mensual del período seleccionado y registrará el egreso correspondiente en caja y contabilidad.
          </p>
        </div>

        <form id="form-create-anticipo" style="display: flex; flex-direction: column; gap: 12px;">
          
          <!-- Seleccionar Colaborador -->
          <div class="form-group">
            <label style="font-weight: 600; font-size: 0.82rem; color: var(--text-primary); margin-bottom: 4px; display: block;">
              Colaborador *
            </label>
            <select id="anticipo-emp-select" class="form-control" required style="width: 100%; padding: 8px; font-size: 0.85rem; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px;">
              <option value="">-- Seleccionar colaborador activo --</option>
              ${candidateEmployees.map(e => `
                <option value="${e.id}" data-salary="${e.salary || 0}" data-code="${e.employee_code || ''}" data-name="${e.name}" data-pos="${e.position}">
                  ${e.name} (${e.employee_code || 'EMP-S/C'}) - ${e.position} [Sueldo: Q${parseFloat(e.salary || 0).toFixed(2)}]
                </option>
              `).join('')}
            </select>
          </div>

          <!-- Tarjeta informativa del colaborador seleccionado -->
          <div id="anticipo-emp-info-card" style="display: none; background: rgba(0, 242, 254, 0.05); border: 1px solid rgba(0, 242, 254, 0.2); border-radius: 6px; padding: 10px 14px; font-size: 0.8rem;">
            <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;">
              <div>
                <div style="color: var(--text-muted); font-size: 0.72rem;">Sueldo Base Mensual:</div>
                <strong style="font-family: var(--font-mono); color: var(--text-primary); font-size: 0.95rem;" id="card-emp-salary">Q0.00</strong>
              </div>
              <div>
                <div style="color: var(--text-muted); font-size: 0.72rem;">Anticipos este mes:</div>
                <strong style="font-family: var(--font-mono); color: #f59e0b; font-size: 0.95rem;" id="card-emp-anticipos-month">Q0.00</strong>
              </div>
              <div>
                <div style="color: var(--text-muted); font-size: 0.72rem;">Disponible de Sueldo:</div>
                <strong style="font-family: var(--font-mono); color: var(--accent-secondary); font-size: 0.95rem;" id="card-emp-available">Q0.00</strong>
              </div>
            </div>
          </div>

          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
            <!-- Mes de Nómina a Descontar -->
            <div class="form-group">
              <label style="font-weight: 600; font-size: 0.82rem; color: var(--text-primary); margin-bottom: 4px; display: block;">
                Mes de Nómina a Descontar *
              </label>
              <select id="anticipo-month-select" class="form-control" required style="width: 100%; padding: 8px; font-size: 0.85rem; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px;">
                <option value="Enero 2026" ${selectedPayrollMonth === 'Enero 2026' ? 'selected' : ''}>Enero 2026</option>
                <option value="Febrero 2026" ${selectedPayrollMonth === 'Febrero 2026' ? 'selected' : ''}>Febrero 2026</option>
                <option value="Marzo 2026" ${selectedPayrollMonth === 'Marzo 2026' ? 'selected' : ''}>Marzo 2026</option>
                <option value="Abril 2026" ${selectedPayrollMonth === 'Abril 2026' ? 'selected' : ''}>Abril 2026</option>
                <option value="Mayo 2026" ${selectedPayrollMonth === 'Mayo 2026' ? 'selected' : ''}>Mayo 2026</option>
                <option value="Junio 2026" ${selectedPayrollMonth === 'Junio 2026' ? 'selected' : ''}>Junio 2026</option>
                <option value="Julio 2026" ${selectedPayrollMonth === 'Julio 2026' ? 'selected' : ''}>Julio 2026</option>
                <option value="Agosto 2026" ${selectedPayrollMonth === 'Agosto 2026' ? 'selected' : ''}>Agosto 2026</option>
                <option value="Septiembre 2026" ${selectedPayrollMonth === 'Septiembre 2026' ? 'selected' : ''}>Septiembre 2026</option>
                <option value="Octubre 2026" ${selectedPayrollMonth === 'Octubre 2026' ? 'selected' : ''}>Octubre 2026</option>
                <option value="Noviembre 2026" ${selectedPayrollMonth === 'Noviembre 2026' ? 'selected' : ''}>Noviembre 2026</option>
                <option value="Diciembre 2026" ${selectedPayrollMonth === 'Diciembre 2026' ? 'selected' : ''}>Diciembre 2026</option>
              </select>
            </div>

            <!-- Fecha de Entrega -->
            <div class="form-group">
              <label style="font-weight: 600; font-size: 0.82rem; color: var(--text-primary); margin-bottom: 4px; display: block;">
                Fecha de Entrega *
              </label>
              <input type="date" id="anticipo-date" class="form-control" required value="${new Date().toISOString().substring(0, 10)}" style="width: 100%; padding: 8px; font-size: 0.85rem; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px;">
            </div>
          </div>

          <!-- Monto del Anticipo -->
          <div class="form-group">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 4px;">
              <label style="font-weight: 600; font-size: 0.82rem; color: var(--text-primary); margin: 0;">
                Monto del Anticipo (Q) *
              </label>
              <div style="display: flex; gap: 4px;">
                <button type="button" class="btn btn-secondary btn-small btn-preset-amt" data-amt="500" style="padding: 2px 8px; font-size: 0.72rem;">Q500</button>
                <button type="button" class="btn btn-secondary btn-small btn-preset-amt" data-amt="1000" style="padding: 2px 8px; font-size: 0.72rem;">Q1,000</button>
                <button type="button" class="btn btn-secondary btn-small btn-preset-amt" data-amt="50%" style="padding: 2px 8px; font-size: 0.72rem;" title="50% del sueldo del colaborador">50% Sueldo</button>
              </div>
            </div>
            <input type="number" id="anticipo-amount" min="1" step="any" placeholder="0.00" required class="form-control" style="width: 100%; padding: 8px; font-size: 1.05rem; font-family: var(--font-mono); font-weight: bold; color: #f59e0b; background: var(--bg-card); border: 1px solid var(--border-color); border-radius: 4px;">
          </div>

          <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px;">
            <!-- Forma de Entrega -->
            <div class="form-group">
              <label style="font-weight: 600; font-size: 0.82rem; color: var(--text-primary); margin-bottom: 4px; display: block;">
                Forma de Entrega / Pago *
              </label>
              <select id="anticipo-payment-method" class="form-control" required style="width: 100%; padding: 8px; font-size: 0.85rem; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px;">
                <option value="Efectivo" selected>💵 Efectivo (Caja Chica)</option>
                <option value="Transferencia Bancaria">🏦 Transferencia Bancaria</option>
                <option value="Cheque">📜 Cheque</option>
              </select>
            </div>

            <!-- No. Referencia -->
            <div class="form-group">
              <label style="font-weight: 600; font-size: 0.82rem; color: var(--text-primary); margin-bottom: 4px; display: block;">
                No. Referencia / Cheque / Boleta
              </label>
              <input type="text" id="anticipo-reference" class="form-control" placeholder="Ej. CH-1029, Transf #8410" style="width: 100%; padding: 8px; font-size: 0.85rem; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px;">
            </div>
          </div>

          <!-- Motivo / Observación -->
          <div class="form-group">
            <label style="font-weight: 600; font-size: 0.82rem; color: var(--text-primary); margin-bottom: 4px; display: block;">
              Motivo / Observación
            </label>
            <input type="text" id="anticipo-reason" class="form-control" value="Anticipo quincenal de sueldo" placeholder="Concepto o motivo del anticipo" style="width: 100%; padding: 8px; font-size: 0.85rem; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px;">
          </div>

          <button type="submit" class="btn btn-primary" style="padding: 10px; font-weight: 700; font-size: 0.92rem; margin-top: 6px; display: flex; align-items: center; justify-content: center; gap: 8px; background: linear-gradient(135deg, #0284c7, #0369a1); border: 1px solid #38bdf8;">
            <span>💵</span> Registrar Anticipo y Emitir Vale
          </button>
        </form>
      </div>

      <!-- Historial de Anticipos Registrados -->
      <div class="glass-card" style="padding: 1.25rem;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem; flex-wrap: wrap; gap: 8px;">
          <div>
            <h3 style="font-size: 1rem; color: var(--accent-primary); margin: 0; font-weight: 700;">Historial de Anticipos</h3>
            <span style="font-size: 0.72rem; color: var(--text-muted);">${filteredAnticipos.length} registrados (${countPendientes} pendientes)</span>
          </div>
          <div style="display: flex; gap: 6px; align-items: center;">
            <select id="filter-anticipos-month" class="form-control" style="padding: 3px 8px; font-size: 0.78rem;">
              <option value="todos" ${anticipoFilterMonth === 'todos' ? 'selected' : ''}>Todos los meses</option>
              <option value="Enero 2026" ${anticipoFilterMonth === 'Enero 2026' ? 'selected' : ''}>Enero 2026</option>
              <option value="Febrero 2026" ${anticipoFilterMonth === 'Febrero 2026' ? 'selected' : ''}>Febrero 2026</option>
              <option value="Marzo 2026" ${anticipoFilterMonth === 'Marzo 2026' ? 'selected' : ''}>Marzo 2026</option>
              <option value="Abril 2026" ${anticipoFilterMonth === 'Abril 2026' ? 'selected' : ''}>Abril 2026</option>
              <option value="Mayo 2026" ${anticipoFilterMonth === 'Mayo 2026' ? 'selected' : ''}>Mayo 2026</option>
              <option value="Junio 2026" ${anticipoFilterMonth === 'Junio 2026' ? 'selected' : ''}>Junio 2026</option>
              <option value="Julio 2026" ${anticipoFilterMonth === 'Julio 2026' ? 'selected' : ''}>Julio 2026</option>
              <option value="Agosto 2026" ${anticipoFilterMonth === 'Agosto 2026' ? 'selected' : ''}>Agosto 2026</option>
              <option value="Septiembre 2026" ${anticipoFilterMonth === 'Septiembre 2026' ? 'selected' : ''}>Septiembre 2026</option>
              <option value="Octubre 2026" ${anticipoFilterMonth === 'Octubre 2026' ? 'selected' : ''}>Octubre 2026</option>
              <option value="Noviembre 2026" ${anticipoFilterMonth === 'Noviembre 2026' ? 'selected' : ''}>Noviembre 2026</option>
              <option value="Diciembre 2026" ${anticipoFilterMonth === 'Diciembre 2026' ? 'selected' : ''}>Diciembre 2026</option>
            </select>
          </div>
        </div>

        <!-- Resumen Rápido de Montos -->
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 8px; margin-bottom: 12px;">
          <div style="background: rgba(245, 158, 11, 0.08); border: 1px solid rgba(245, 158, 11, 0.25); border-radius: 6px; padding: 8px 10px; text-align: center;">
            <div style="font-size: 0.7rem; color: #f59e0b; font-weight: 600;">🟡 PENDIENTES DE DESCUENTO</div>
            <div style="font-size: 1.05rem; font-weight: 800; font-family: var(--font-mono); color: #f59e0b; margin-top: 2px;">Q${totalPendientesAmt.toFixed(2)}</div>
            <div style="font-size: 0.68rem; color: var(--text-muted);">${countPendientes} anticipos</div>
          </div>
          <div style="background: rgba(16, 185, 129, 0.08); border: 1px solid rgba(16, 185, 129, 0.25); border-radius: 6px; padding: 8px 10px; text-align: center;">
            <div style="font-size: 0.7rem; color: #10b981; font-weight: 600;">✅ DESCONTADOS EN NÓMINA</div>
            <div style="font-size: 1.05rem; font-weight: 800; font-family: var(--font-mono); color: #10b981; margin-top: 2px;">Q${totalDescontadosAmt.toFixed(2)}</div>
            <div style="font-size: 0.68rem; color: var(--text-muted);">${countDescontados} anticipos</div>
          </div>
        </div>

        <!-- Lista de Tarjetas de Anticipos -->
        <div style="max-height: 440px; overflow-y: auto; display: flex; flex-direction: column; gap: 10px; padding-right: 2px;">
          ${filteredAnticipos.length === 0
            ? `<div style="text-align: center; color: var(--text-muted); font-style: italic; padding: 25px 0; font-size: 0.85rem;">No se registran anticipos para el filtro seleccionado.</div>`
            : filteredAnticipos.map(a => `
                <div style="border: 1px solid var(--border-color); border-radius: 8px; background: rgba(255,255,255,0.01); padding: 10px 12px; font-size: 0.82rem;">
                  <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 1px dashed var(--border-color); padding-bottom: 4px; margin-bottom: 6px; font-size: 0.72rem; color: var(--text-muted);">
                    <div>
                      <span style="font-family: monospace; font-weight: bold; color: var(--text-primary);">${a.id}</span>
                      &bull; <span>📅 ${new Date(a.date).toLocaleDateString('es-GT', { day: '2-digit', month: '2-digit', year: 'numeric' })}</span>
                    </div>
                    <div>
                      ${a.status === 'Descontado' 
                        ? `<span style="background: rgba(16, 185, 129, 0.15); color: #10b981; border: 1px solid #10b981; padding: 1px 6px; border-radius: 3px; font-weight: bold; font-size: 0.68rem;">✅ DESCONTADO EN NÓMINA</span>`
                        : `<span style="background: rgba(245, 158, 11, 0.15); color: #f59e0b; border: 1px solid #f59e0b; padding: 1px 6px; border-radius: 3px; font-weight: bold; font-size: 0.68rem;">🟡 PENDIENTE</span>`
                      }
                    </div>
                  </div>
                  <div style="display: flex; justify-content: space-between; align-items: center; flex-wrap: wrap; gap: 8px;">
                    <div>
                      <span style="font-weight: 700; font-size: 0.92rem; color: var(--text-primary);">${a.employeeName}</span><br>
                      <span style="font-size: 0.75rem; color: var(--text-muted);">${a.employeePosition} &bull; Cód: ${a.employeeCode || 'S/C'}</span>
                      <div style="font-size: 0.72rem; color: var(--text-muted); margin-top: 3px;">
                        A descontar en Nómina: <strong style="color: #0284c7;">${a.month}</strong> &bull; Vía: <strong>${a.paymentMethod}</strong>
                        ${a.reference ? ` &bull; Ref: <span style="font-family: monospace;">${a.reference}</span>` : ''}
                      </div>
                      ${a.reason ? `<div style="font-size: 0.72rem; color: #94a3b8; font-style: italic; margin-top: 2px;">Motivo: ${a.reason}</div>` : ''}
                    </div>
                    <div style="display: flex; align-items: center; gap: 6px; flex-wrap: wrap;">
                      <strong style="color: #f59e0b; font-size: 1.15rem; font-family: var(--font-mono); margin-right: 6px;">Q${parseFloat(a.amount).toFixed(2)}</strong>
                      <button class="btn btn-secondary btn-small btn-print-anticipo-voucher" data-id="${a.id}" style="padding: 4px 10px; font-size: 0.75rem; display: inline-flex; align-items: center; gap: 4px;" title="Imprimir Vale de Anticipo">
                        <span>🖨️</span> <span>Vale</span>
                      </button>
                      ${a.status !== 'Descontado' ? `
                        <button class="btn btn-danger btn-small btn-delete-anticipo" data-id="${a.id}" style="padding: 4px 8px; font-size: 0.75rem;" title="Eliminar / Anular Anticipo">
                          <span>🗑️</span>
                        </button>
                      ` : ''}
                    </div>
                  </div>
                </div>
              `).join('')
          }
        </div>
      </div>

    </div>
  `;

  // Bind Subtab Navigation
  const btnTabPlanilla = document.getElementById('nomina-tab-btn-planilla');
  const btnTabAnticipos = document.getElementById('nomina-tab-btn-anticipos');
  const btnTabLiquidaciones = document.getElementById('nomina-tab-btn-liquidaciones');
  if (btnTabPlanilla) btnTabPlanilla.addEventListener('click', () => { activeNominaSubTab = 'planilla'; renderRrhhNomina(container, state); });
  if (btnTabAnticipos) btnTabAnticipos.addEventListener('click', () => { activeNominaSubTab = 'anticipos'; renderRrhhNomina(container, state); });
  if (btnTabLiquidaciones) btnTabLiquidaciones.addEventListener('click', () => { activeNominaSubTab = 'liquidaciones'; renderRrhhNomina(container, state); });

  // Filter change
  const filterMonthSelect = document.getElementById('filter-anticipos-month');
  if (filterMonthSelect) {
    filterMonthSelect.addEventListener('change', () => {
      anticipoFilterMonth = filterMonthSelect.value;
      renderRrhhAnticipos(container, state);
    });
  }

  // Preset Amount Buttons
  const presetBtns = container.querySelectorAll('.btn-preset-amt');
  presetBtns.forEach(btn => {
    btn.addEventListener('click', () => {
      const val = btn.dataset.amt;
      const amtInput = document.getElementById('anticipo-amount');
      const empSelect = document.getElementById('anticipo-emp-select');
      const selectedOption = empSelect ? empSelect.options[empSelect.selectedIndex] : null;
      const empSalary = selectedOption ? (parseFloat(selectedOption.dataset.salary) || 0) : 0;

      if (val === '50%') {
        if (empSalary > 0) {
          amtInput.value = (empSalary / 2).toFixed(2);
        } else {
          amtInput.value = '1000.00';
        }
      } else {
        amtInput.value = parseFloat(val).toFixed(2);
      }
    });
  });

  // Dynamic Employee Card Info
  const empSelect = document.getElementById('anticipo-emp-select');
  const monthSelect = document.getElementById('anticipo-month-select');
  const updateEmpCard = () => {
    const card = document.getElementById('anticipo-emp-info-card');
    if (!card || !empSelect) return;
    const selectedOption = empSelect.options[empSelect.selectedIndex];
    if (!selectedOption || !empSelect.value) {
      card.style.display = 'none';
      return;
    }
    const empId = empSelect.value;
    const salary = parseFloat(selectedOption.dataset.salary) || 0;
    const month = monthSelect ? monthSelect.value : selectedPayrollMonth;
    const existingAnticipos = (state.administracion_anticipos || [])
      .filter(a => a.employeeId === empId && a.month && a.month.trim().toLowerCase() === month.trim().toLowerCase() && a.status !== 'Anulado')
      .reduce((sum, a) => sum + (parseFloat(a.amount) || 0), 0);
    const available = Math.max(0, salary - existingAnticipos);

    document.getElementById('card-emp-salary').textContent = `Q${salary.toFixed(2)}`;
    document.getElementById('card-emp-anticipos-month').textContent = `Q${existingAnticipos.toFixed(2)}`;
    document.getElementById('card-emp-available').textContent = `Q${available.toFixed(2)}`;
    card.style.display = 'block';
  };
  if (empSelect) empSelect.addEventListener('change', updateEmpCard);
  if (monthSelect) monthSelect.addEventListener('change', updateEmpCard);

  // Form submit
  const formCreate = document.getElementById('form-create-anticipo');
  if (formCreate) {
    formCreate.addEventListener('submit', async (e) => {
      e.preventDefault();
      const empId = empSelect.value;
      if (!empId) {
        alert("Por favor seleccione un colaborador.");
        return;
      }
      const selectedOption = empSelect.options[empSelect.selectedIndex];
      const empSalary = parseFloat(selectedOption.dataset.salary) || 0;
      const empName = selectedOption.dataset.name;
      const empPos = selectedOption.dataset.pos;
      const empCode = selectedOption.dataset.code;

      const month = document.getElementById('anticipo-month-select').value;
      const date = document.getElementById('anticipo-date').value;
      const amount = parseFloat(document.getElementById('anticipo-amount').value) || 0;
      const paymentMethod = document.getElementById('anticipo-payment-method').value;
      const reference = document.getElementById('anticipo-reference').value.trim();
      const reason = document.getElementById('anticipo-reason').value.trim() || 'Anticipo quincenal de sueldo';

      if (amount <= 0) {
        alert("El monto del anticipo debe ser mayor a Q0.00.");
        return;
      }

      // Advertencia si el anticipo supera el sueldo base mensual
      if (empSalary > 0 && amount > empSalary) {
        if (!confirm(`⚠️ Atención: El monto solicitado (Q${amount.toFixed(2)}) supera el sueldo base mensual del colaborador (Q${empSalary.toFixed(2)}). ¿Desea proceder de todos modos?`)) {
          return;
        }
      }

      const newAnticipo = {
        id: 'ANT-' + Date.now(),
        date: date,
        employeeId: empId,
        employeeCode: empCode || 'EMP-S/C',
        employeeName: empName,
        employeePosition: empPos,
        salary: empSalary,
        month: month,
        amount: amount,
        paymentMethod: paymentMethod,
        reference: reference,
        reason: reason,
        status: 'Pendiente',
        payrollId: null,
        createdAt: new Date().toISOString()
      };

      state.administracion_anticipos = state.administracion_anticipos || [];
      state.administracion_anticipos.unshift(newAnticipo);

      // Registrar egreso en Caja
      state.administracion_caja = state.administracion_caja || [];
      state.administracion_caja.unshift({
        id: 'CAJA-' + Date.now(),
        date: date,
        type: 'egreso',
        category: 'Sueldos y Salarios',
        concept: `Anticipo de Sueldo - ${empName} (Nómina: ${month}) - Ref: ${reference || 'S/N'}`,
        amount: amount,
        paymentMethod: paymentMethod,
        refId: newAnticipo.id
      });

      // Registrar asiento en Contabilidad
      state.administracion_contabilidad = state.administracion_contabilidad || [];
      state.administracion_contabilidad.unshift({
        id: 'ACC-' + Date.now(),
        date: date,
        type: 'egreso',
        concept: `Anticipo de Sueldo - ${empName} (Período: ${month})`,
        amount: amount,
        account: '1105 - Anticipos a Personal',
        paymentMethod: paymentMethod,
        refId: newAnticipo.id
      });

      await saveCatalogDirectly('administracion_anticipos', state.administracion_anticipos);
      await saveAppState(state, { immediate: true });
      renderRrhhAnticipos(container, state);

      // Abrir vale de anticipo para imprimir
      showAnticipoPrintVoucher(newAnticipo, state);
    });
  }

  // Print voucher button
  container.querySelectorAll('.btn-print-anticipo-voucher').forEach(btn => {
    btn.addEventListener('click', () => {
      const antId = btn.dataset.id;
      const ant = (state.administracion_anticipos || []).find(a => a.id === antId);
      if (ant) {
        showAnticipoPrintVoucher(ant, state);
      }
    });
  });

  // Delete anticipo button
  container.querySelectorAll('.btn-delete-anticipo').forEach(btn => {
    btn.addEventListener('click', async () => {
      const antId = btn.dataset.id;
      const ant = (state.administracion_anticipos || []).find(a => a.id === antId);
      if (!ant) return;

      if (ant.status === 'Descontado') {
        alert("Este anticipo ya fue descontado en una nómina cerrada. Para modificarlo o eliminarlo, primero recalcule o elimine la nómina correspondiente.");
        return;
      }

      if (confirm(`¿Confirma anular y eliminar el anticipo de Q${parseFloat(ant.amount).toFixed(2)} de ${ant.employeeName}? Se anulará también el egreso en caja y contabilidad.`)) {
        state.administracion_anticipos = (state.administracion_anticipos || []).filter(a => a.id !== antId);
        state.administracion_caja = (state.administracion_caja || []).filter(c => c.refId !== antId);
        state.administracion_contabilidad = (state.administracion_contabilidad || []).filter(entry => entry.refId !== antId);
        try {
          if (antId) deleteDoc(doc(db, 'multimedica', antId)).catch(() => {});
        } catch (_) {}
        await removeFromFirestore('administracion_anticipos', antId);
        await saveCatalogDirectly('administracion_anticipos', state.administracion_anticipos);
        await saveAppState(state, { immediate: true });
        renderRrhhAnticipos(container, state);
        alert("Anticipo anulado correctamente.");
      }
    });
  });
}

// ==========================================
// 📜 SUB-SECCIÓN: FINIQUITOS Y LIQUIDACIÓN LABORAL (DÍAS TRABAJADOS)
// ==========================================
function renderRrhhLiquidaciones(container, state) {
  reconcileAndRecoverLiquidaciones(state);
  state.administracion_liquidaciones = state.administracion_liquidaciones || [];
  state.administracion_employees = state.administracion_employees || [];

  let tempResignationDoc = null;

  // Empleados disponibles para liquidación (activos y registrados, excluyendo admin y médicos externos/honorarios)
  const candidateEmployees = state.administracion_employees.filter(e => {
    if (!e) return false;
    const nameLower = String(e.name || '').toLowerCase();
    const idLower = String(e.id || '').toLowerCase();
    if (nameLower.includes('antigravity') || nameLower === 'administrador maestro' || idLower === 'admin' || idLower === 'u-admin') {
      return false;
    }
    if (isDoctorOrPhysician(e)) {
      return false;
    }
    return true;
  });

  const todayStr = new Date().toISOString().substring(0, 10);
  const now = new Date();
  const currentYear = now.getFullYear();
  const currentMonthIdx = now.getMonth();
  const daysInCurMonth = new Date(currentYear, currentMonthIdx + 1, 0).getDate();
  const currentDayNum = now.getDate();

  const monthNames = ['Enero', 'Febrero', 'Marzo', 'Abril', 'Mayo', 'Junio', 'Julio', 'Agosto', 'Septiembre', 'Octubre', 'Noviembre', 'Diciembre'];
  const curMonthName = `${monthNames[currentMonthIdx]} ${currentYear}`;

  container.innerHTML = `
    <!-- Barra Superior de Sub-Pestañas de Nómina -->
    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1.25rem; flex-wrap: wrap; gap: 10px; border-bottom: 1px solid var(--border-color); padding-bottom: 8px;">
      <div style="display: flex; gap: 8px; flex-wrap: wrap;">
        <button class="btn ${activeNominaSubTab === 'planilla' ? 'btn-primary' : 'btn-secondary'}" id="nomina-tab-btn-planilla" style="padding: 6px 14px; font-size: 0.85rem;">
          🏦 Planilla Mensual Ordinaria
        </button>
        <button class="btn ${activeNominaSubTab === 'anticipos' ? 'btn-primary' : 'btn-secondary'}" id="nomina-tab-btn-anticipos" style="padding: 6px 14px; font-size: 0.85rem;">
          💵 Anticipos de Sueldo
        </button>
        <button class="btn ${activeNominaSubTab === 'liquidaciones' ? 'btn-primary' : 'btn-secondary'}" id="nomina-tab-btn-liquidaciones" style="padding: 6px 14px; font-size: 0.85rem;">
          📜 Liquidación / Finiquito (Días Trabajados)
        </button>
      </div>
      <div style="font-size: 0.8rem; color: var(--text-muted);">
        Total Liquidaciones Procesadas: <strong style="color: var(--accent-secondary);">${state.administracion_liquidaciones.length}</strong>
      </div>
    </div>

    <div style="display: grid; grid-template-columns: 1.15fr 0.85fr; gap: 20px; align-items: start;">
      
      <!-- Formulario / Calculadora de Liquidación -->
      <div class="glass-card" style="padding: 1.25rem;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem;">
          <div>
            <h3 style="font-size: 1rem; color: var(--accent-primary); margin: 0; font-family: var(--font-heading);">
              🧮 Cálculo de Liquidación por Días Trabajados
            </h3>
            <p style="margin: 2px 0 0 0; color: var(--text-muted); font-size: 0.78rem;">
              Cálculo proporcional de salario por días laborados en el mes corriente (por despido o renuncia).
            </p>
          </div>
        </div>

        <form id="form-liquidate-employee" style="display: flex; flex-direction: column; gap: 12px;">
          
          <!-- Seleccionar Empleado -->
          <div class="form-group">
            <label style="font-weight: 600; font-size: 0.82rem; color: var(--text-primary);">Seleccionar Colaborador *</label>
            <select id="liq-emp-select" class="form-control" required style="width: 100%; padding: 8px; font-size: 0.85rem; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px;">
              <option value="">-- Seleccionar colaborador a liquidar --</option>
              ${candidateEmployees.map(e => `
                <option value="${e.id}" data-salary="${e.salary || 0}" data-hdate="${e.hireDate || ''}" data-pos="${e.position || ''}" data-dept="${e.department || ''}" data-code="${e.employee_code || ''}" data-status="${e.status || 'Activo'}">
                  ${e.name} (${e.employee_code || 'EMP-S/C'}) - ${e.position} [Sueldo: Q${parseFloat(e.salary || 0).toFixed(2)}] ${e.status !== 'Activo' ? `(${e.status})` : ''}
                </option>
              `).join('')}
            </select>
          </div>

          <!-- Ficha de Datos Rápidos del Empleado Seleccionado -->
          <div id="liq-emp-details-card" style="display: none; background: rgba(0, 242, 254, 0.04); border: 1px solid rgba(0, 242, 254, 0.25); border-radius: 6px; padding: 10px; font-size: 0.78rem;">
            <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 6px; color: var(--text-muted);">
              <div>Código: <strong id="card-emp-code" style="color: var(--accent-primary); font-family: monospace;">-</strong></div>
              <div>Puesto: <strong id="card-emp-pos" style="color: var(--text-primary);">-</strong></div>
              <div>Departamento: <strong id="card-emp-dept" style="color: var(--text-primary);">-</strong></div>
              <div>Fecha Ingreso: <strong id="card-emp-hdate" style="color: var(--text-primary);">-</strong></div>
            </div>
          </div>

          <div class="form-row" style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
            <!-- Motivo de Liquidación -->
            <div class="form-group">
              <label style="font-size: 0.82rem;">Motivo de Salida / Baja *</label>
              <select id="liq-reason" class="form-control" required style="width: 100%; padding: 8px; font-size: 0.85rem; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px;">
                <option value="Renuncia Voluntaria" selected>Renuncia Voluntaria</option>
                <option value="Despido (Rescisión Patronal)">Despido (Rescisión Patronal)</option>
                <option value="Despido Justificado">Despido Justificado</option>
                <option value="Fin de Contrato de Trabajo">Fin de Contrato de Trabajo</option>
                <option value="Mutuo Acuerdo">Mutuo Acuerdo</option>
              </select>
            </div>

            <!-- Fecha de Egreso / Último día laborado -->
            <div class="form-group">
              <label style="font-size: 0.82rem;">Fecha de Baja (Último Día Laborado) *</label>
              <input type="date" id="liq-exit-date" required value="${todayStr}" class="form-control" style="width: 100%; padding: 8px; font-size: 0.85rem; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px;">
            </div>
          </div>

          <!-- Sección para Adjuntar Carta / Documento de Renuncia -->
          <div id="liq-resignation-doc-container" style="background: rgba(2, 132, 199, 0.06); border: 1px dashed rgba(2, 132, 199, 0.4); border-radius: 6px; padding: 12px; margin-top: 2px; transition: all 0.2s;">
            <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 6px; flex-wrap: wrap; gap: 4px;">
              <label style="font-size: 0.82rem; font-weight: bold; color: var(--accent-primary); display: flex; align-items: center; gap: 6px; margin: 0;">
                <span>📄</span> Carta / Documento de Renuncia (PDF o Imagen)
              </label>
              <span id="liq-doc-optional-badge" style="font-size: 0.7rem; color: #38bdf8; background: rgba(56,189,248,0.12); padding: 2px 8px; border-radius: 4px; font-weight: 600;">
                ⚡ Carta de Renuncia Adjunta
              </span>
            </div>

            <input type="file" id="liq-resignation-file-input" accept="application/pdf,image/png,image/jpeg,image/jpg" style="display: none;">
            
            <div id="liq-resignation-dropzone" style="border: 2px dashed rgba(255,255,255,0.15); border-radius: 6px; padding: 14px; text-align: center; cursor: pointer; transition: all 0.2s; background: rgba(0,0,0,0.15);">
              <div id="liq-file-placeholder" style="display: flex; flex-direction: column; align-items: center; gap: 4px;">
                <span style="font-size: 1.6rem;">📤</span>
                <span style="font-size: 0.82rem; color: var(--text-primary); font-weight: 600;">Haz clic aquí para seleccionar o arrastrar la carta de renuncia</span>
                <span style="font-size: 0.72rem; color: var(--text-muted);">Formatos admitidos: PDF, JPG, PNG (hasta 8MB)</span>
              </div>

              <!-- Vista previa de archivo cargado -->
              <div id="liq-file-preview-card" style="display: none; align-items: center; justify-content: space-between; gap: 10px; background: rgba(255,255,255,0.05); padding: 8px 12px; border-radius: 6px; border: 1px solid rgba(0,242,254,0.3);">
                <div style="display: flex; align-items: center; gap: 10px; overflow: hidden; text-align: left;">
                  <span id="liq-file-preview-icon" style="font-size: 1.5rem; flex-shrink: 0;">📄</span>
                  <div style="overflow: hidden;">
                    <div id="liq-file-preview-name" style="font-weight: bold; font-size: 0.82rem; color: #fff; text-overflow: ellipsis; white-space: nowrap; overflow: hidden;">archivo.pdf</div>
                    <div id="liq-file-preview-size" style="font-size: 0.7rem; color: var(--text-muted);">120 KB</div>
                  </div>
                </div>
                <div style="display: flex; gap: 6px; flex-shrink: 0;">
                  <button type="button" class="btn btn-secondary btn-small" id="btn-preview-uploaded-doc" style="padding: 3px 8px; font-size: 0.75rem;">👁️ Ver Doc</button>
                  <button type="button" class="btn btn-danger btn-small" id="btn-remove-uploaded-doc" style="padding: 3px 8px; font-size: 0.75rem;">🗑️ Quitar</button>
                </div>
              </div>
            </div>
          </div>

          <!-- Días Laborados y Sueldo Base -->
          <div class="form-row" style="display: grid; grid-template-columns: 1.1fr 0.9fr 1fr; gap: 10px;">
            <div class="form-group">
              <label style="font-size: 0.82rem;">Sueldo Base Mensual (Q)</label>
              <input type="number" id="liq-base-salary" min="0" step="any" readonly value="0.00" style="width: 100%; padding: 8px; font-size: 0.85rem; background: rgba(0,0,0,0.3); color: var(--accent-primary); border: 1px solid var(--border-color); border-radius: 4px; font-weight: bold; font-family: monospace;">
            </div>
            <div class="form-group">
              <label style="font-size: 0.82rem;">Días del Mes</label>
              <input type="number" id="liq-month-days" readonly value="${daysInCurMonth}" style="width: 100%; padding: 8px; font-size: 0.85rem; background: rgba(0,0,0,0.3); color: var(--text-muted); border: 1px solid var(--border-color); border-radius: 4px; font-family: monospace; text-align: center;">
            </div>
            <div class="form-group">
              <label style="font-size: 0.82rem;">Días Laborados *</label>
              <input type="number" id="liq-days-worked" required min="1" max="31" value="${currentDayNum}" style="width: 100%; padding: 8px; font-size: 0.85rem; background: var(--bg-card); color: var(--accent-secondary); border: 1px solid var(--border-color); border-radius: 4px; font-weight: bold; font-family: monospace; text-align: center;">
            </div>
          </div>

          <!-- Bonificación Proporcional y Deducciones -->
          <div class="form-row" style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
            <div class="form-group">
              <label style="font-size: 0.82rem;">Bonificación Incentivo Proporcional (Q)</label>
              <input type="number" id="liq-bonus-prop" min="0" step="any" value="0.00" style="width: 100%; padding: 8px; font-size: 0.85rem; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px; font-family: monospace;">
              <span style="font-size: 0.7rem; color: var(--text-muted);">Dec. 37-2001 prorrateado (Opcional)</span>
            </div>
            <div class="form-group">
              <label style="font-size: 0.82rem;">Descuentos / Deducciones (Q)</label>
              <input type="number" id="liq-deductions" min="0" step="any" value="0.00" style="width: 100%; padding: 8px; font-size: 0.85rem; background: var(--bg-card); color: #f87171; border: 1px solid var(--border-color); border-radius: 4px; font-family: monospace;">
              <span style="font-size: 0.7rem; color: var(--text-muted);">Anticipos, deudas o faltas</span>
            </div>
          </div>

          <!-- Observaciones / Comentarios -->
          <div class="form-group">
            <label style="font-size: 0.82rem;">Observaciones / Entrega de Puesto</label>
            <textarea id="liq-notes" rows="2" placeholder="Motivo de la baja, entrega de llaves/uniforme, notas de finiquito..." style="width: 100%; padding: 8px; font-size: 0.82rem; background: var(--bg-card); color: var(--text-primary); border: 1px solid var(--border-color); border-radius: 4px;"></textarea>
          </div>

          <!-- Opciones adicionales -->
          <div style="display: flex; align-items: center; gap: 8px; background: rgba(255,255,255,0.02); padding: 8px 10px; border-radius: 4px; border: 1px solid var(--border-color);">
            <input type="checkbox" id="liq-deactivate-chk" checked style="width: 16px; height: 16px; cursor: pointer;">
            <label for="liq-deactivate-chk" style="font-size: 0.78rem; cursor: pointer; color: var(--text-primary); margin: 0;">
              <strong>Dar de baja al colaborador en el sistema</strong> (Cambia su estado a <em>Inactivo</em> y lo excluye automáticamente de futuras nóminas).
            </label>
          </div>

          <!-- Resumen de Liquidación en Vivo -->
          <div style="background: rgba(34, 197, 94, 0.05); border: 1px solid rgba(34, 197, 94, 0.3); border-radius: 8px; padding: 12px;">
            <div style="font-size: 0.78rem; color: var(--text-muted); display: grid; grid-template-columns: 1.4fr 0.6fr; gap: 6px; margin-bottom: 6px;">
              <span>Salario Diario Calculado:</span>
              <span style="text-align: right; font-family: monospace;" id="summary-daily-sal">Q0.00 / día</span>
              
              <span>Importe Días Laborados (<span id="summary-days-count">${currentDayNum}</span> días):</span>
              <span style="text-align: right; font-family: monospace;" id="summary-worked-subtotal">Q0.00</span>

              <span>(+) Bonificación Proporcional:</span>
              <span style="text-align: right; font-family: monospace; color: #4ade80;" id="summary-bonus-prop">Q0.00</span>

              <span>(-) Deducciones / Descuentos:</span>
              <span style="text-align: right; font-family: monospace; color: #f87171;" id="summary-deductions">- Q0.00</span>
            </div>

            <div style="display: flex; justify-content: space-between; align-items: center; border-top: 1px dashed rgba(34, 197, 94, 0.4); padding-top: 8px; margin-top: 6px;">
              <span style="font-size: 0.88rem; font-weight: bold; color: var(--text-primary);">TOTAL LÍQUIDO A PAGAR (FINIQUITO):</span>
              <strong style="font-size: 1.15rem; color: var(--accent-success); font-family: monospace;" id="summary-total-liquid">Q0.00</strong>
            </div>
          </div>

          <!-- Botones de Acción -->
          <div style="display: flex; gap: 10px; margin-top: 4px;">
            <button type="submit" class="btn btn-primary" style="flex: 1; padding: 10px; font-weight: 700; font-size: 0.9rem; display: flex; align-items: center; justify-content: center; gap: 8px;">
              <span>💾</span> Procesar Liquidación y Generar Finiquito
            </button>
          </div>

        </form>
      </div>

      <!-- Historial de Finiquitos / Liquidaciones Emitidas -->
      <div class="glass-card" style="padding: 1.25rem;">
        <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1rem; flex-wrap: wrap; gap: 8px;">
          <h3 style="font-size: 1rem; color: var(--accent-primary); margin: 0; font-family: var(--font-heading);">
            📜 Historial de Finiquitos Emitidos
          </h3>
          <div style="display: flex; align-items: center; gap: 8px;">
            <span style="font-size: 0.72rem; background: rgba(0, 242, 254, 0.1); color: var(--accent-primary); padding: 2px 8px; border-radius: 10px; font-weight: bold;">
              ${state.administracion_liquidaciones.length} Registros
            </span>
            <button type="button" class="btn btn-secondary btn-small" id="btn-sync-finiquitos" style="padding: 2px 8px; font-size: 0.72rem; display: flex; align-items: center; gap: 4px;" title="Verificar y sincronizar finiquitos">
              <span>🔄</span> Sincronizar
            </button>
          </div>
        </div>

        <div style="max-height: 520px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px;">
          ${state.administracion_liquidaciones.length === 0
            ? `<div style="text-align: center; color: var(--text-muted); font-style: italic; padding: 30px 10px; font-size: 0.85rem;">
                 No se registran finiquitos o liquidaciones laborales emitidas.
               </div>`
            : state.administracion_liquidaciones.map(liq => `
                <div style="border: 1px solid var(--border-color); border-radius: 8px; background: rgba(255,255,255,0.01); padding: 12px; font-size: 0.82rem;">
                  <div style="display: flex; justify-content: space-between; border-bottom: 1px dashed var(--border-color); padding-bottom: 4px; margin-bottom: 6px; font-size: 0.72rem; color: var(--text-muted);">
                    <div>
                      <strong style="color: var(--accent-primary); font-family: monospace;">${liq.id}</strong>
                      <span style="margin-left: 6px; background: rgba(239, 68, 68, 0.12); color: #f87171; padding: 1px 6px; border-radius: 3px; font-weight: 600;">${liq.reason || 'Baja'}</span>
                    </div>
                    <span>📅 Salida: ${liq.exitDate || new Date(liq.createdAt).toLocaleDateString('es-GT')}</span>
                  </div>

                  <div style="display: flex; justify-content: space-between; align-items: center; gap: 10px;">
                    <div>
                      <strong style="font-size: 0.9rem; color: var(--text-primary);">${liq.employeeName}</strong>
                      <div style="font-size: 0.75rem; color: var(--text-muted); margin-top: 2px;">
                        ${liq.employeePosition} &bull; Cód: <span style="font-family: monospace;">${liq.employeeCode}</span>
                      </div>
                      <div style="font-size: 0.73rem; color: var(--accent-secondary); margin-top: 2px;">
                        Días liquidados: <strong>${liq.daysWorked} días</strong> (${liq.monthName || ''})
                      </div>
                    </div>

                    <div style="display: flex; flex-direction: column; align-items: flex-end; gap: 6px;">
                      <strong style="color: var(--accent-success); font-size: 1.05rem; font-family: monospace;">
                        Q${parseFloat(liq.netAmount || 0).toFixed(2)}
                      </strong>
                      <div style="display: flex; gap: 4px; flex-wrap: wrap; justify-content: flex-end;">
                        ${liq.resignationDoc ? `
                          <button class="btn btn-secondary btn-small btn-view-resignation-doc" data-id="${liq.id}" style="padding: 3px 8px; font-size: 0.74rem; color: #38bdf8; border-color: rgba(56,189,248,0.3);" title="Ver Carta de Renuncia Adjunta (${liq.resignationDoc.name || 'Doc'})">
                            📎 Carta Renuncia
                          </button>
                        ` : ''}
                        <button class="btn btn-secondary btn-small btn-print-liq" data-id="${liq.id}" style="padding: 3px 8px; font-size: 0.74rem;" title="Imprimir Recibo de Finiquito Oficial">
                          🖨️ Finiquito
                        </button>
                        <button class="btn btn-danger btn-small btn-delete-liq" data-id="${liq.id}" style="padding: 3px 6px; font-size: 0.74rem;" title="Anular Liquidación">
                          🗑️
                        </button>
                      </div>
                    </div>
                  </div>
                </div>
              `).join('')
          }
        </div>
      </div>

    </div>
  `;

  // Bind Subtab Navigation
  const btnTabPlanilla = document.getElementById('nomina-tab-btn-planilla');
  const btnTabAnticipos = document.getElementById('nomina-tab-btn-anticipos');
  const btnTabLiquidaciones = document.getElementById('nomina-tab-btn-liquidaciones');
  if (btnTabPlanilla) btnTabPlanilla.addEventListener('click', () => { activeNominaSubTab = 'planilla'; renderRrhhNomina(container, state); });
  if (btnTabAnticipos) btnTabAnticipos.addEventListener('click', () => { activeNominaSubTab = 'anticipos'; renderRrhhNomina(container, state); });
  if (btnTabLiquidaciones) btnTabLiquidaciones.addEventListener('click', () => { activeNominaSubTab = 'liquidaciones'; renderRrhhNomina(container, state); });

  // Elementos del formulario interactivo
  const empSelect = document.getElementById('liq-emp-select');
  const detailsCard = document.getElementById('liq-emp-details-card');
  const cardCode = document.getElementById('card-emp-code');
  const cardPos = document.getElementById('card-emp-pos');
  const cardDept = document.getElementById('card-emp-dept');
  const cardHdate = document.getElementById('card-emp-hdate');

  const reasonSelect = document.getElementById('liq-reason');
  const docContainer = document.getElementById('liq-resignation-doc-container');
  const docBadge = document.getElementById('liq-doc-optional-badge');

  const baseSalaryInput = document.getElementById('liq-base-salary');
  const monthDaysInput = document.getElementById('liq-month-days');
  const daysWorkedInput = document.getElementById('liq-days-worked');
  const bonusPropInput = document.getElementById('liq-bonus-prop');
  const deductionsInput = document.getElementById('liq-deductions');
  const exitDateInput = document.getElementById('liq-exit-date');

  const summaryDailySal = document.getElementById('summary-daily-sal');
  const summaryDaysCount = document.getElementById('summary-days-count');
  const summaryWorkedSubtotal = document.getElementById('summary-worked-subtotal');
  const summaryBonusProp = document.getElementById('summary-bonus-prop');
  const summaryDeductions = document.getElementById('summary-deductions');
  const summaryTotalLiquid = document.getElementById('summary-total-liquid');

  // Elementos de Carga de Documento de Renuncia
  const fileInput = document.getElementById('liq-resignation-file-input');
  const dropzone = document.getElementById('liq-resignation-dropzone');
  const placeholder = document.getElementById('liq-file-placeholder');
  const previewCard = document.getElementById('liq-file-preview-card');
  const previewName = document.getElementById('liq-file-preview-name');
  const previewSize = document.getElementById('liq-file-preview-size');
  const previewIcon = document.getElementById('liq-file-preview-icon');
  const btnPreviewUploaded = document.getElementById('btn-preview-uploaded-doc');
  const btnRemoveUploaded = document.getElementById('btn-remove-uploaded-doc');

  // Dinámica de Motivo de Salida
  if (reasonSelect) {
    reasonSelect.addEventListener('change', () => {
      const isResignation = reasonSelect.value === 'Renuncia Voluntaria';
      if (docContainer) {
        if (isResignation) {
          docContainer.style.background = 'rgba(2, 132, 199, 0.08)';
          docContainer.style.borderColor = 'var(--accent-primary)';
          if (docBadge) {
            docBadge.textContent = '⚡ Carta de Renuncia Obligatoria / Adjunta';
            docBadge.style.color = '#38bdf8';
          }
        } else {
          docContainer.style.background = 'rgba(255, 255, 255, 0.02)';
          docContainer.style.borderColor = 'rgba(255, 255, 255, 0.15)';
          if (docBadge) {
            docBadge.textContent = 'Opcional (Documento de Rescisión)';
            docBadge.style.color = 'var(--text-muted)';
          }
        }
      }
    });
  }

  // Carga de Archivo (PDF o Imagen)
  if (dropzone && fileInput) {
    dropzone.addEventListener('click', (e) => {
      if (e.target === btnPreviewUploaded || e.target === btnRemoveUploaded || btnPreviewUploaded?.contains(e.target) || btnRemoveUploaded?.contains(e.target)) return;
      fileInput.click();
    });

    dropzone.addEventListener('dragover', (e) => {
      e.preventDefault();
      dropzone.style.borderColor = 'var(--accent-primary)';
      dropzone.style.background = 'rgba(0, 242, 254, 0.1)';
    });

    dropzone.addEventListener('dragleave', () => {
      dropzone.style.borderColor = 'rgba(255,255,255,0.15)';
      dropzone.style.background = 'rgba(0,0,0,0.15)';
    });

    dropzone.addEventListener('drop', (e) => {
      e.preventDefault();
      dropzone.style.borderColor = 'rgba(255,255,255,0.15)';
      dropzone.style.background = 'rgba(0,0,0,0.15)';
      if (e.dataTransfer && e.dataTransfer.files && e.dataTransfer.files[0]) {
        handleResignationFile(e.dataTransfer.files[0]);
      }
    });

    fileInput.addEventListener('change', (e) => {
      if (e.target.files && e.target.files[0]) {
        handleResignationFile(e.target.files[0]);
      }
    });
  }

  const handleResignationFile = (file) => {
    if (!file) return;

    if (file.size > 8 * 1024 * 1024) {
      alert("El archivo seleccionado supera el límite de 8MB. Por favor suba un documento más liviano.");
      if (fileInput) fileInput.value = '';
      return;
    }

    const isPdf = file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
    const isImg = file.type.startsWith('image/') || /\.(jpg|jpeg|png|webp)$/i.test(file.name);

    if (!isPdf && !isImg) {
      alert("Formato no compatible. Por favor suba un archivo PDF o una imagen (JPG, PNG).");
      if (fileInput) fileInput.value = '';
      return;
    }

    const reader = new FileReader();
    reader.onload = (event) => {
      tempResignationDoc = {
        name: file.name,
        type: isPdf ? 'pdf' : 'image',
        mimeType: file.type || (isPdf ? 'application/pdf' : 'image/jpeg'),
        size: (file.size / 1024).toFixed(1) + ' KB',
        dataUrl: event.target.result,
        uploadedAt: new Date().toISOString()
      };

      if (placeholder) placeholder.style.display = 'none';
      if (previewCard) previewCard.style.display = 'flex';
      if (previewName) previewName.textContent = file.name;
      if (previewSize) previewSize.textContent = tempResignationDoc.size;
      if (previewIcon) previewIcon.textContent = isPdf ? '📕' : '🖼️';
    };
    reader.readAsDataURL(file);
  };

  if (btnRemoveUploaded) {
    btnRemoveUploaded.addEventListener('click', (e) => {
      e.stopPropagation();
      tempResignationDoc = null;
      if (fileInput) fileInput.value = '';
      if (previewCard) previewCard.style.display = 'none';
      if (placeholder) placeholder.style.display = 'flex';
    });
  }

  if (btnPreviewUploaded) {
    btnPreviewUploaded.addEventListener('click', (e) => {
      e.stopPropagation();
      if (tempResignationDoc) {
        openDocumentViewerModal(tempResignationDoc);
      }
    });
  }

  // Función de cálculo reactivo en tiempo real
  const recalculateLiquidation = () => {
    const baseSalary = parseFloat(baseSalaryInput.value) || 0;
    const daysInMonth = parseInt(monthDaysInput.value) || 30;
    const daysWorked = parseInt(daysWorkedInput.value) || 0;
    const bonusProp = parseFloat(bonusPropInput.value) || 0;
    const deductions = parseFloat(deductionsInput.value) || 0;

    const dailySalary = daysInMonth > 0 ? (baseSalary / daysInMonth) : 0;
    const workedSubtotal = dailySalary * daysWorked;
    const netAmount = Math.max(0, workedSubtotal + bonusProp - deductions);

    if (summaryDailySal) summaryDailySal.textContent = `Q${dailySalary.toFixed(2)} / día`;
    if (summaryDaysCount) summaryDaysCount.textContent = daysWorked;
    if (summaryWorkedSubtotal) summaryWorkedSubtotal.textContent = `Q${workedSubtotal.toFixed(2)}`;
    if (summaryBonusProp) summaryBonusProp.textContent = `Q${bonusProp.toFixed(2)}`;
    if (summaryDeductions) summaryDeductions.textContent = `- Q${deductions.toFixed(2)}`;
    if (summaryTotalLiquid) summaryTotalLiquid.textContent = `Q${netAmount.toFixed(2)}`;
  };

  // Evento Cambio de Colaborador
  if (empSelect) {
    empSelect.addEventListener('change', () => {
      const opt = empSelect.options[empSelect.selectedIndex];
      if (opt && opt.value) {
        const salary = parseFloat(opt.getAttribute('data-salary')) || 0;
        const hdate = opt.getAttribute('data-hdate') || 'N/D';
        const pos = opt.getAttribute('data-pos') || 'Colaborador';
        const dept = opt.getAttribute('data-dept') || 'General';
        const code = opt.getAttribute('data-code') || 'EMP-S/C';

        baseSalaryInput.value = salary.toFixed(2);
        if (cardCode) cardCode.textContent = code;
        if (cardPos) cardPos.textContent = pos;
        if (cardDept) cardDept.textContent = dept;
        if (cardHdate) cardHdate.textContent = hdate ? new Date(hdate + 'T00:00:00').toLocaleDateString('es-GT') : 'N/D';
        if (detailsCard) detailsCard.style.display = 'block';

        // Auto-calcular bonificación proporcional
        const daysInMonth = parseInt(monthDaysInput.value) || 30;
        const daysWorked = parseInt(daysWorkedInput.value) || 1;
        bonusPropInput.value = ((250 / daysInMonth) * daysWorked).toFixed(2);

        recalculateLiquidation();
      } else {
        baseSalaryInput.value = '0.00';
        if (detailsCard) detailsCard.style.display = 'none';
        bonusPropInput.value = '0.00';
        recalculateLiquidation();
      }
    });
  }

  // Evento Cambio de Fecha de Salida
  if (exitDateInput) {
    exitDateInput.addEventListener('change', () => {
      if (exitDateInput.value) {
        const exitD = new Date(exitDateInput.value + 'T00:00:00');
        const daysInM = new Date(exitD.getFullYear(), exitD.getMonth() + 1, 0).getDate();
        const exitDay = exitD.getDate();

        monthDaysInput.value = daysInM;
        daysWorkedInput.value = exitDay;
        daysWorkedInput.max = daysInM;

        bonusPropInput.value = ((250 / daysInM) * exitDay).toFixed(2);
        recalculateLiquidation();
      }
    });
  }

  // Eventos de entrada interactiva para recálculo instantáneo
  [daysWorkedInput, bonusPropInput, deductionsInput].forEach(inp => {
    if (inp) {
      inp.addEventListener('input', recalculateLiquidation);
    }
  });

  // Submit del Formulario de Liquidación
  const form = document.getElementById('form-liquidate-employee');
  if (form) {
    form.addEventListener('submit', async (e) => {
      e.preventDefault();

      const empId = empSelect.value;
      const emp = state.administracion_employees.find(x => x.id === empId);
      if (!emp) {
        alert("Por favor seleccione un colaborador válido a liquidar.");
        return;
      }

      const exitDateVal = exitDateInput.value;
      const reasonVal = document.getElementById('liq-reason').value;
      const daysWorked = parseInt(daysWorkedInput.value) || 0;
      const daysInMonth = parseInt(monthDaysInput.value) || 30;
      const baseSalary = parseFloat(baseSalaryInput.value) || 0;
      const bonusProp = parseFloat(bonusPropInput.value) || 0;
      const deductions = parseFloat(deductionsInput.value) || 0;
      const notes = document.getElementById('liq-notes').value.trim();
      const autoDeactivate = document.getElementById('liq-deactivate-chk').checked;

      if (daysWorked <= 0 || daysWorked > daysInMonth) {
        alert(`Los días trabajados deben ser entre 1 y ${daysInMonth}.`);
        return;
      }

      const dailySalary = daysInMonth > 0 ? (baseSalary / daysInMonth) : 0;
      const workedDaysAmount = dailySalary * daysWorked;
      const netAmount = Math.max(0, workedDaysAmount + bonusProp - deductions);

      const exitD = new Date(exitDateVal + 'T00:00:00');
      const monthName = `${monthNames[exitD.getMonth()]} ${exitD.getFullYear()}`;

      if (reasonVal === 'Renuncia Voluntaria' && !tempResignationDoc) {
        if (!confirm(`⚠️ Atención: No se ha adjuntado la Carta de Renuncia (PDF o Imagen) para ${emp.name}.\n\n¿Desea continuar y procesar el finiquito de todas formas sin adjuntar el documento?`)) {
          return;
        }
      }

      if (!confirm(`¿Confirma procesar la liquidación laboral de ${emp.name} por Q${netAmount.toFixed(2)} correspondientes a ${daysWorked} días trabajados en ${monthName}?`)) {
        return;
      }

      // 1. Crear registro de liquidación
      const newLiq = {
        id: 'LIQ-' + Date.now(),
        employeeId: emp.id,
        employeeCode: emp.employee_code || 'EMP-S/C',
        employeeName: emp.name,
        employeePosition: emp.position || 'Colaborador',
        employeeDepartment: emp.department || 'General',
        hireDate: emp.hireDate || '',
        exitDate: exitDateVal,
        reason: reasonVal,
        monthName: monthName,
        baseSalary: baseSalary,
        daysInMonth: daysInMonth,
        daysWorked: daysWorked,
        dailySalary: dailySalary,
        workedDaysAmount: workedDaysAmount,
        proportionalBonus: bonusProp,
        deductions: deductions,
        netAmount: netAmount,
        notes: notes,
        resignationDoc: tempResignationDoc || null,
        autoDeactivate: autoDeactivate,
        createdAt: new Date().toISOString(),
        status: 'Liquidado'
      };

      state.administracion_liquidaciones.unshift(newLiq);

      // 2. Dar de baja al empleado en la nómina, colaboradores y sincronizar Rol de Turnos de Enfermería
      const prevEmpLiq = JSON.parse(JSON.stringify(emp));
      emp.status = 'Inactivo';
      emp.exitDate = exitDateVal;
      emp.exitReason = reasonVal;
      emp.exitNotes = notes;
      if (tempResignationDoc) {
        emp.resignationDoc = tempResignationDoc;
      }
      emp.liquidatedAt = newLiq.createdAt;
      emp.updatedAt = new Date().toISOString();

      // Sincronizar automáticamente la baja en el Rol de Turnos de Enfermería (preservando historial pasado)
      const liqRosterSync = syncEmployeeWithNursingRosters(
        state.administracion_employees,
        state.administracion_enfermeria_roles,
        {
          action: 'UPDATE',
          prevEmployee: prevEmpLiq,
          nextEmployee: emp,
          effectiveDate: exitDateVal
        }
      );

      // Guardado atómico de Empleados + Liquidaciones (+ Rol de Turnos si aplica)
      try {
        const liqAtomicPayload = {
          administracion_employees: state.administracion_employees,
          administracion_liquidaciones: state.administracion_liquidaciones
        };
        if (liqRosterSync.changed) {
          liqAtomicPayload.administracion_enfermeria_roles = liqRosterSync.roles;
        }
        await saveCatalogsAtomic(liqAtomicPayload);
      } catch (atomicErr) {
        console.error('[RRHH Liquidaciones] Error guardando baja atómicamente:', atomicErr);
        showAdminToast(`❌ Error al guardar liquidación en base de datos: ${atomicErr.message || atomicErr}`, 'error', 6500);
        alert(`❌ Error al guardar la liquidación en Firestore: ${atomicErr.message || atomicErr}`);
        return;
      }

      // Depurar inmediatamente nóminas archivadas para excluirlo de la planilla de este mes y posteriores
      purgeAndSanitizePayrolls(state);

      // 3. Registrar egreso en Caja y Bancos
      state.administracion_caja.unshift({
        id: 'CAJA-LIQ-' + Date.now(),
        date: new Date().toISOString(),
        type: 'Egreso',
        category: 'Liquidación Laboral',
        concept: `Liquidación laboral (${reasonVal}) - ${emp.name} (${daysWorked} días en ${monthName})`,
        amount: netAmount,
        method: 'Efectivo / Cheque',
        refId: newLiq.id,
        status: 'Pagado'
      });

      // 4. Asiento contable de partida doble
      state.administracion_contabilidad.unshift({
        id: 'CONT-LIQ-' + Date.now(),
        date: new Date().toISOString(),
        concept: `Partida de liquidación laboral (${reasonVal}): ${emp.name} - ${daysWorked} días (${monthName})`,
        type: 'Diario',
        totalDebits: netAmount,
        totalCredits: netAmount,
        entries: [
          { account: 'Gastos de Administración (Sueldos)', debit: netAmount, credit: 0 },
          { account: 'Caja y Bancos', debit: 0, credit: netAmount }
        ]
      });

      await saveAppState(state);
      try {
        await saveToFirestore('catalog_administracion_liquidaciones', 'catalog_administracion_liquidaciones', {
          items: state.administracion_liquidaciones
        });
        await saveToFirestore('administracion_liquidaciones', newLiq.id, newLiq);
        localStorage.setItem('medflow_liquidaciones', JSON.stringify(state.administracion_liquidaciones));
      } catch (fsErr) {
        console.warn("Direct Firestore save error for liquidacion:", fsErr);
      }

      alert(`✅ Liquidación laboral de ${emp.name} procesada exitosamente por un total de Q${netAmount.toFixed(2)}.`);

      // Abrir automáticamente vista de impresión del Finiquito Oficial
      showLiquidationPrintPreview(newLiq, state);

      // Re-renderizar
      renderRrhhLiquidaciones(container, state);
    });
  }

  // Bind Botón Sincronizar / Verificar Finiquitos
  const btnSync = container.querySelector('#btn-sync-finiquitos');
  if (btnSync) {
    btnSync.addEventListener('click', async () => {
      reconcileAndRecoverLiquidaciones(state);
      await saveAppState(state);
      try {
        await saveToFirestore('catalog_administracion_liquidaciones', 'catalog_administracion_liquidaciones', {
          items: state.administracion_liquidaciones
        });
      } catch (e) {}
      alert(`🔄 Sincronización completa: ${state.administracion_liquidaciones.length} finiquitos registrados.`);
      renderRrhhLiquidaciones(container, state);
    });
  }

  // Bind Botones Ver Carta de Renuncia Adjunta
  container.querySelectorAll('.btn-view-resignation-doc').forEach(btn => {
    btn.addEventListener('click', () => {
      const liqId = btn.getAttribute('data-id');
      const liq = state.administracion_liquidaciones.find(x => x.id === liqId);
      if (liq && liq.resignationDoc) {
        openDocumentViewerModal(liq.resignationDoc);
      }
    });
  });

  // Bind Botones Imprimir Finiquito del Historial
  container.querySelectorAll('.btn-print-liq').forEach(btn => {
    btn.addEventListener('click', () => {
      const liqId = btn.getAttribute('data-id');
      const liq = state.administracion_liquidaciones.find(x => x.id === liqId);
      if (liq) {
        showLiquidationPrintPreview(liq, state);
      }
    });
  });

  // Bind Botones Eliminar / Anular Finiquito
  container.querySelectorAll('.btn-delete-liq').forEach(btn => {
    btn.addEventListener('click', async () => {
      const liqId = btn.getAttribute('data-id');
      const liq = state.administracion_liquidaciones.find(x => x.id === liqId);
      if (liq) {
        if (confirm(`¿Confirma anular y eliminar permanentemente la liquidación de ${liq.employeeName}? Esta acción anulará el asiento contable, el registro de caja y restaurará el estado activo del colaborador si fue dado de baja.`)) {
          // 1. Eliminar liquidación
          state.administracion_liquidaciones = state.administracion_liquidaciones.filter(x => x.id !== liqId);

          // 2. Eliminar de caja
          state.administracion_caja = (state.administracion_caja || []).filter(c => c.refId !== liqId);

          // 3. Eliminar de contabilidad
          state.administracion_contabilidad = (state.administracion_contabilidad || []).filter(entry => 
            !(entry.concept && entry.concept.includes(liq.id)) &&
            !(entry.concept && entry.concept.includes(`liquidación laboral`) && entry.concept.includes(liq.employeeName))
          );

          // 4. Restaurar estado de empleado si fue desactivado
          if (liq.autoDeactivate && liq.employeeId) {
            const emp = state.administracion_employees.find(e => e.id === liq.employeeId);
            if (emp) {
              emp.status = 'Activo';
              delete emp.exitDate;
              delete emp.exitReason;
              delete emp.exitNotes;
              delete emp.resignationDoc;
              delete emp.liquidatedAt;
            }
          }

          await saveAppState(state);
          try {
            await saveToFirestore('catalog_administracion_liquidaciones', 'catalog_administracion_liquidaciones', {
              items: state.administracion_liquidaciones
            });
            await removeFromFirestore('administracion_liquidaciones', liqId);
            localStorage.setItem('medflow_liquidaciones', JSON.stringify(state.administracion_liquidaciones));
          } catch (fsErr) {
            console.warn("Direct Firestore delete error for liquidacion:", fsErr);
          }
          alert(`Liquidación de ${liq.employeeName} anulada correctamente.`);
          renderRrhhLiquidaciones(container, state);
        }
      }
    });
  });
}

// ==========================================
// 👁️ VISOR MODAL DE DOCUMENTOS DE RENUNCIA (PDF O IMAGEN)
// ==========================================
export function openDocumentViewerModal(docObj) {
  if (!docObj || !docObj.dataUrl) {
    alert("No hay documento disponible para visualizar.");
    return;
  }

  let modal = document.getElementById('resignation-doc-viewer-modal');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'resignation-doc-viewer-modal';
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

  const isPdf = docObj.type === 'pdf' || (docObj.name && docObj.name.toLowerCase().endsWith('.pdf')) || (docObj.dataUrl && docObj.dataUrl.startsWith('data:application/pdf'));

  modal.innerHTML = `
    <div style="background: #0f172a; border: 1px solid rgba(0,242,254,0.3); border-radius: 12px; width: 100%; max-width: 850px; max-height: 90vh; display: flex; flex-direction: column; overflow: hidden; box-shadow: 0 25px 50px rgba(0,0,0,0.8); color: #fff; font-family: system-ui, -apple-system, sans-serif;">
      
      <!-- Modal Header -->
      <div style="display: flex; justify-content: space-between; align-items: center; padding: 12px 18px; border-bottom: 1px solid rgba(255,255,255,0.1); background: rgba(15,23,42,0.95);">
        <div style="display: flex; align-items: center; gap: 8px;">
          <span style="font-size: 1.3rem;">${isPdf ? '📕' : '🖼️'}</span>
          <div>
            <h3 style="margin: 0; font-size: 1rem; color: var(--accent-primary);">${docObj.name || 'Carta de Renuncia'}</h3>
            <span style="font-size: 0.72rem; color: var(--text-muted);">${docObj.size || ''} &bull; Documento Adjunto de Renuncia</span>
          </div>
        </div>
        <div style="display: flex; align-items: center; gap: 8px;">
          <a href="${docObj.dataUrl}" download="${docObj.name || 'carta_renuncia'}" class="btn btn-secondary btn-small" style="padding: 4px 10px; font-size: 0.75rem; text-decoration: none; color: #38bdf8; border-color: rgba(56,189,248,0.3);">
            ⬇️ Descargar
          </a>
          <button id="btn-close-doc-viewer" style="background: transparent; border: none; color: #94a3b8; font-size: 1.4rem; cursor: pointer; line-height: 1;">✕</button>
        </div>
      </div>

      <!-- Modal Body (Viewer) -->
      <div style="flex: 1; padding: 15px; overflow-y: auto; display: flex; align-items: center; justify-content: center; background: #000; min-height: 380px;">
        ${isPdf 
          ? `<iframe src="${docObj.dataUrl}" style="width: 100%; height: 68vh; border: none; border-radius: 6px; background: #fff;"></iframe>`
          : `<img src="${docObj.dataUrl}" style="max-width: 100%; max-height: 70vh; object-fit: contain; border-radius: 6px; box-shadow: 0 4px 20px rgba(0,0,0,0.5);" alt="Documento de Renuncia">`
        }
      </div>

      <!-- Modal Footer -->
      <div style="padding: 10px 18px; border-top: 1px solid rgba(255,255,255,0.1); display: flex; justify-content: flex-end; background: rgba(15,23,42,0.95);">
        <button id="btn-close-doc-viewer-btn" class="btn btn-secondary btn-small" style="padding: 6px 14px;">Cerrar</button>
      </div>

    </div>
  `;

  modal.style.display = 'flex';

  const closeFn = () => { modal.style.display = 'none'; };
  const btnClose = document.getElementById('btn-close-doc-viewer');
  const btnClose2 = document.getElementById('btn-close-doc-viewer-btn');
  if (btnClose) btnClose.addEventListener('click', closeFn);
  if (btnClose2) btnClose2.addEventListener('click', closeFn);
}

// ==========================================
// 🖨️ VISTA PREVIA E IMPRESIÓN DE FINIQUITO OFICIAL
// ==========================================
export function showLiquidationPrintPreview(liq, state) {
  const modal = document.getElementById('prescription-print-modal');
  const modalTitle = modal ? modal.querySelector('.modal-header h2') : null;
  const previewContainer = document.getElementById('prescription-preview-content');
  const printActionBtn = document.getElementById('btn-print-action');

  if (!modal || !previewContainer || !printActionBtn) return;

  if (modalTitle) {
    modalTitle.textContent = `Finiquito y Liquidación Laboral: ${liq.employeeName}`;
  }
  printActionBtn.innerHTML = '<span>🖨️</span> Imprimir Finiquito Oficial';

  const clinic = state.clinicInfo || {
    name: 'HOSPITAL PRIVADO MULTIMÉDICA SAYAXCHÉ',
    address: 'Barrio El Centro, Sayaxché, Petén, Guatemala',
    phone: '(502) 7928-0000 / 5555-1234',
    email: 'contacto@multimedicasayaxche.com'
  };

  const printDate = new Date().toLocaleString('es-GT', {
    day: '2-digit', month: '2-digit', year: 'numeric', hour: '2-digit', minute: '2-digit'
  });

  const exitDateFormatted = liq.exitDate ? new Date(liq.exitDate + 'T00:00:00').toLocaleDateString('es-GT', { day: '2-digit', month: '2-digit', year: 'numeric' }) : 'N/D';
  const hireDateFormatted = liq.hireDate ? new Date(liq.hireDate + 'T00:00:00').toLocaleDateString('es-GT', { day: '2-digit', month: '2-digit', year: 'numeric' }) : 'N/D';

  previewContainer.innerHTML = `
    <div class="prescription-preview-box" style="background: #fff; color: #000; padding: 28px; font-family: Arial, sans-serif; max-width: 750px; margin: 0 auto; box-shadow: 0 0 10px rgba(0,0,0,0.15);">
      
      <!-- Encabezado Oficial con Logo -->
      <div style="display: flex; justify-content: space-between; align-items: center; border-bottom: 2px solid #0f172a; padding-bottom: 12px; margin-bottom: 15px;">
        <div style="display: flex; align-items: center; gap: 14px;">
          ${clinic.logoData 
            ? `<img src="${clinic.logoData}" style="max-height: 70px; max-width: 150px; object-fit: contain;">`
            : `<img src="${logoUrl}" style="max-height: 70px; max-width: 150px; object-fit: contain;">`}
          <div>
            <h2 style="margin: 0; font-size: 1.1rem; color: #0f172a; text-transform: uppercase;">${clinic.name || 'HOSPITAL PRIVADO MULTIMÉDICA SAYAXCHÉ'}</h2>
            <div style="font-size: 0.78rem; font-weight: bold; color: #0284c7;">DEPARTAMENTO DE RECURSOS HUMANOS Y ADMINISTRACIÓN</div>
            <div style="font-size: 0.72rem; color: #64748b;">${clinic.address} | Tel: ${clinic.phone}</div>
          </div>
        </div>
        <div style="text-align: right; font-size: 0.72rem; color: #475569;">
          <strong>No. Comprobante:</strong><br>
          <span style="font-family: monospace; font-size: 0.85rem; font-weight: bold; color: #0f172a;">${liq.id || 'LIQ-' + Date.now()}</span><br>
          <span>Emisión: ${printDate}</span>
        </div>
      </div>

      <!-- Título del Documento -->
      <div style="text-align: center; margin-bottom: 15px; padding: 6px; background-color: #f1f5f9; border: 1px solid #cbd5e1; border-radius: 4px;">
        <h3 style="margin: 0; font-size: 1.05rem; color: #0f172a; text-transform: uppercase; letter-spacing: 0.5px;">
          RECIBO DE FINIQUITO Y LIQUIDACIÓN LABORAL
        </h3>
        <div style="font-size: 0.8rem; color: #475569; margin-top: 2px;">
          Liquidación de Días Trabajados del Mes Corriente (${liq.monthName || 'Mes Actual'})
        </div>
      </div>

      <!-- Datos del Colaborador -->
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 14px; font-size: 0.78rem;">
        <tbody>
          <tr>
            <td style="padding: 4px 8px; border: 1px solid #cbd5e1; background: #f8fafc; width: 22%; font-weight: bold;">Colaborador:</td>
            <td style="padding: 4px 8px; border: 1px solid #cbd5e1; width: 44%; font-weight: bold; color: #0f172a;">${liq.employeeName}</td>
            <td style="padding: 4px 8px; border: 1px solid #cbd5e1; background: #f8fafc; width: 16%; font-weight: bold;">Código:</td>
            <td style="padding: 4px 8px; border: 1px solid #cbd5e1; width: 18%; font-family: monospace; font-weight: bold;">${liq.employeeCode || 'EMP-S/C'}</td>
          </tr>
          <tr>
            <td style="padding: 4px 8px; border: 1px solid #cbd5e1; background: #f8fafc; font-weight: bold;">Puesto / Cargo:</td>
            <td style="padding: 4px 8px; border: 1px solid #cbd5e1;">${liq.employeePosition || 'Colaborador'}</td>
            <td style="padding: 4px 8px; border: 1px solid #cbd5e1; background: #f8fafc; font-weight: bold;">Departamento:</td>
            <td style="padding: 4px 8px; border: 1px solid #cbd5e1;">${liq.employeeDepartment || 'General'}</td>
          </tr>
          <tr>
            <td style="padding: 4px 8px; border: 1px solid #cbd5e1; background: #f8fafc; font-weight: bold;">Fecha de Ingreso:</td>
            <td style="padding: 4px 8px; border: 1px solid #cbd5e1;">${hireDateFormatted}</td>
            <td style="padding: 4px 8px; border: 1px solid #cbd5e1; background: #f8fafc; font-weight: bold;">Fecha de Salida:</td>
            <td style="padding: 4px 8px; border: 1px solid #cbd5e1; font-weight: bold; color: #b91c1c;">${exitDateFormatted}</td>
          </tr>
          <tr>
            <td style="padding: 4px 8px; border: 1px solid #cbd5e1; background: #f8fafc; font-weight: bold;">Motivo de Salida:</td>
            <td colspan="3" style="padding: 4px 8px; border: 1px solid #cbd5e1; font-weight: 600; color: #0f172a;">
              ${liq.reason || 'Liquidación por Días Trabajados'} ${liq.notes ? ` &bull; <span style="font-weight: normal; color: #475569;">(${liq.notes})</span>` : ''}
              ${liq.resignationDoc ? `<div style="margin-top: 4px; font-size: 0.72rem; color: #0284c7; font-weight: bold;">📎 Carta de Renuncia Adjunta en Archivo: ${liq.resignationDoc.name || 'Documento'} (${liq.resignationDoc.size || ''})</div>` : ''}
            </td>
          </tr>
        </tbody>
      </table>

      <!-- Desglose de Cálculo de Liquidación -->
      <table style="width: 100%; border-collapse: collapse; margin-bottom: 14px; font-size: 0.8rem;">
        <thead>
          <tr style="background: #0f172a; color: #fff; text-transform: uppercase; font-size: 0.72rem;">
            <th style="padding: 6px 10px; text-align: left; border: 1px solid #0f172a;">Concepto / Detalle del Cálculo</th>
            <th style="padding: 6px 10px; text-align: center; border: 1px solid #0f172a; width: 120px;">Días / Base</th>
            <th style="padding: 6px 10px; text-align: right; border: 1px solid #0f172a; width: 140px;">Monto (Q)</th>
          </tr>
        </thead>
        <tbody>
          <tr>
            <td style="padding: 6px 10px; border: 1px solid #cbd5e1;">
              <strong>Sueldo Base Mensual Ordinario</strong>
              <div style="font-size: 0.7rem; color: #64748b;">Salario diario calculado: Q${parseFloat(liq.dailySalary || 0).toFixed(2)} / día (base ${liq.daysInMonth || 30} días)</div>
            </td>
            <td style="padding: 6px 10px; border: 1px solid #cbd5e1; text-align: center; font-family: monospace;">${liq.daysInMonth || 30} días</td>
            <td style="padding: 6px 10px; border: 1px solid #cbd5e1; text-align: right; font-family: monospace;">Q${parseFloat(liq.baseSalary || 0).toFixed(2)}</td>
          </tr>
          <tr style="background: #f8fafc;">
            <td style="padding: 6px 10px; border: 1px solid #cbd5e1;">
              <strong>Días efectivamente laborados en el mes corriente</strong>
              <div style="font-size: 0.7rem; color: #64748b;">Período laborado en ${liq.monthName || 'mes actual'}: ${liq.daysWorked} días</div>
            </td>
            <td style="padding: 6px 10px; border: 1px solid #cbd5e1; text-align: center; font-family: monospace; font-weight: bold; color: #0284c7;">${liq.daysWorked} días</td>
            <td style="padding: 6px 10px; border: 1px solid #cbd5e1; text-align: right; font-family: monospace; font-weight: bold; color: #0f172a;">Q${parseFloat(liq.workedDaysAmount || 0).toFixed(2)}</td>
          </tr>
          ${parseFloat(liq.proportionalBonus || 0) > 0 ? `
            <tr>
              <td style="padding: 6px 10px; border: 1px solid #cbd5e1;">
                <strong>Bonificación Incentivo Proporcional (Decreto 37-2001)</strong>
                <div style="font-size: 0.7rem; color: #64748b;">Proporcional a ${liq.daysWorked} días trabajados</div>
              </td>
              <td style="padding: 6px 10px; border: 1px solid #cbd5e1; text-align: center; font-family: monospace;">${liq.daysWorked} días</td>
              <td style="padding: 6px 10px; border: 1px solid #cbd5e1; text-align: right; font-family: monospace; color: #16a34a;">Q${parseFloat(liq.proportionalBonus).toFixed(2)}</td>
            </tr>
          ` : ''}
          ${parseFloat(liq.deductions || 0) > 0 ? `
            <tr>
              <td style="padding: 6px 10px; border: 1px solid #cbd5e1; color: #b91c1c;">
                <strong>(-) Deducciones / Descuentos Autorizados</strong>
                <div style="font-size: 0.7rem; color: #b91c1c;">Anticipos u otros descuentos aplicables</div>
              </td>
              <td style="padding: 6px 10px; border: 1px solid #cbd5e1; text-align: center; font-family: monospace; color: #b91c1c;">-</td>
              <td style="padding: 6px 10px; border: 1px solid #cbd5e1; text-align: right; font-family: monospace; color: #b91c1c;">- Q${parseFloat(liq.deductions).toFixed(2)}</td>
            </tr>
          ` : ''}
          <tr style="background: #f0fdf4; border-top: 2px solid #0f172a; font-weight: bold; font-size: 0.88rem;">
            <td colspan="2" style="padding: 8px 10px; border: 1px solid #0f172a; text-align: right; text-transform: uppercase; color: #15803d;">
              TOTAL LÍQUIDO A PAGAR (FINIQUITO):
            </td>
            <td style="padding: 8px 10px; border: 1px solid #0f172a; text-align: right; font-family: monospace; font-size: 0.95rem; color: #15803d;">
              Q${parseFloat(liq.netAmount || 0).toFixed(2)}
            </td>
          </tr>
        </tbody>
      </table>

      <!-- Cláusula de Finiquito y Descargo Laboral -->
      <div style="margin-top: 14px; padding: 10px 12px; background: #f8fafc; border: 1px solid #cbd5e1; border-radius: 4px; font-size: 0.72rem; color: #334155; line-height: 1.35; text-align: justify;">
        <strong>DECLARACIÓN Y FINIQUITO:</strong>
        Por medio del presente documento, yo <strong>${liq.employeeName}</strong>, con <strong>Código ${liq.employeeCode || 'EMP-S/C'}</strong>, declaro que he recibido a mi entera satisfacción de parte de <strong>${clinic.name || 'HOSPITAL PRIVADO MULTIMÉDICA SAYAXCHÉ'}</strong> la suma de <strong>Q${parseFloat(liq.netAmount || 0).toFixed(2)}</strong>, correspondiente a la liquidación de los días efectivamente trabajados en el presente mes (${liq.monthName || ''}) con motivo de mi egreso por <strong>${liq.reason || 'Baja Laboral'}</strong>. Declaro libre y expresamente que no se me adeuda cantidad alguna por concepto de salarios ordinarios del período laborado, extendiendo a la institución el más amplio, total y formal <strong>FINIQUITO LABORAL</strong> respecto a los conceptos aquí detallados.
      </div>

      <!-- Firmas de Responsabilidad -->
      <div style="margin-top: 50px; display: grid; grid-template-columns: 1fr 1fr; gap: 40px; text-align: center; font-size: 0.74rem; color: #1e293b; page-break-inside: avoid;">
        <div>
          <div style="border-top: 1.5px solid #0f172a; width: 80%; margin: 0 auto 5px auto;"></div>
          <strong>${liq.employeeName}</strong><br>
          <span>Firma del Trabajador (Conforme)</span><br>
          <span style="font-size: 0.7rem; color: #64748b;">DPI / CUI: ___________________________</span>
        </div>
        <div>
          <div style="border-top: 1.5px solid #0f172a; width: 80%; margin: 0 auto 5px auto;"></div>
          <strong>Recursos Humanos / Administración</strong><br>
          <span>Hospital Privado Multimédica Sayaxché</span><br>
          <span style="font-size: 0.7rem; color: #64748b;">Vo.Bo. y Sello Institucional</span>
        </div>
      </div>

    </div>
  `;

  printActionBtn.onclick = () => window.print();
  modal.style.display = 'flex';
}

export function renderBancosConciliacion(container, state) {
  const accounts = state.administracion_bancos || [];

  // Helper para calcular saldo actual de una cuenta bancaria
  const getAccountCalculatedBalance = (acc) => {
    let balance = parseFloat(acc.initialBalance) || 0;
    (acc.transactions || []).forEach(tx => {
      if (tx.type === 'Deposito') {
        balance += parseFloat(tx.amount) || 0;
      } else if (tx.type === 'Transferencia' || tx.type === 'Retiro') {
        balance -= parseFloat(tx.amount) || 0;
      }
    });
    return balance;
  };

  container.innerHTML = `
    <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 20px; align-items: start;">
      
      <!-- Cuentas Bancarias y Apertura -->
      <div style="display: flex; flex-direction: column; gap: 20px;">
        
        <!-- Formulario Apertura de Cuenta -->
        <div class="glass-card" style="padding: 1.25rem;">
          <h3 style="font-size: 1.05rem; color: var(--accent-primary); margin-bottom: 1rem; font-family: var(--font-heading);">🏦 Apertura de Cuenta Bancaria</h3>
          <form id="bank-account-form" style="display: flex; flex-direction: column; gap: 12px;">
            <div class="form-row" style="display: grid; grid-template-columns: 1.2fr 0.8fr; gap: 10px;">
              <div class="form-group">
                <label>Nombre del Banco</label>
                <input type="text" id="b-bank-name" required placeholder="Banco Industrial, Banrural, BAC...">
              </div>
              <div class="form-group">
                <label>Tipo de Cuenta</label>
                <select id="b-acc-type" required style="width:100%; padding:8px; background:var(--bg-card); color:var(--text-primary); border:1px solid var(--border-color); border-radius:4px;">
                  <option value="Monetaria">Monetaria</option>
                  <option value="Ahorro">Ahorro</option>
                </select>
              </div>
            </div>

            <div class="form-row" style="display: grid; grid-template-columns: 1.2fr 0.8fr; gap: 10px;">
              <div class="form-group">
                <label>Número de Cuenta</label>
                <input type="text" id="b-acc-num" required placeholder="XXXX-XXXX-XXXX">
              </div>
              <div class="form-group">
                <label>Saldo Inicial (Q)</label>
                <input type="number" id="b-initial-balance" required min="0.00" step="100.00" value="0.00">
              </div>
            </div>

            <button type="submit" class="btn btn-primary" style="width: 100%; padding: 8px;">
              ✨ Aperturar Cuenta
            </button>
          </form>
        </div>

        <!-- Formulario Registrar Depósito / Transferencia -->
        <div class="glass-card" style="padding: 1.25rem;">
          <h3 style="font-size: 1.05rem; color: var(--accent-primary); margin-bottom: 1rem; font-family: var(--font-heading);">💸 Transacciones Bancarias (Depósitos / Retiros)</h3>
          <form id="bank-transaction-form" style="display: flex; flex-direction: column; gap: 12px;">
            <div class="form-row" style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
              <div class="form-group">
                <label>Tipo de Transacción</label>
                <select id="tx-type" required style="width:100%; padding:8px; background:var(--bg-card); color:var(--text-primary); border:1px solid var(--border-color); border-radius:4px;">
                  <option value="Deposito">📥 Depósito / Ingreso</option>
                  <option value="Transferencia">📤 Transferencia / Retiro</option>
                </select>
              </div>
              <div class="form-group">
                <label>Cuenta de Origen/Destino</label>
                <select id="tx-account-id" required style="width:100%; padding:8px; background:var(--bg-card); color:var(--text-primary); border:1px solid var(--border-color); border-radius:4px;">
                  ${accounts.length === 0 
                    ? `<option value="" disabled selected>Debe aperturar una cuenta primero</option>` 
                    : accounts.map(a => `<option value="${a.id}">${a.bankName} - ${a.number}</option>`).join('')
                  }
                </select>
              </div>
            </div>

            <div class="form-row" style="display: grid; grid-template-columns: 0.8fr 1.2fr; gap: 10px;">
              <div class="form-group">
                <label>Monto (Q)</label>
                <input type="number" id="tx-amount" required min="0.01" step="0.01" value="100.00">
              </div>
              <div class="form-group">
                <label>Contrapartida Contable (Contra-cuenta)</label>
                <select id="tx-contra-account" required style="width:100%; padding:8px; background:var(--bg-card); color:var(--text-primary); border:1px solid var(--border-color); border-radius:4px;">
                  <option value="Capital Autorizado">Capital Autorizado / Aporte de Socios</option>
                  <option value="Gastos Financieros (Comisiones)">Gastos Financieros (Comisiones Bancarias)</option>
                  <option value="Servicios de Agua/Luz/Internet">Servicios de Agua/Luz/Internet</option>
                  <option value="Otros Ingresos">Otros Ingresos / Rendimientos</option>
                  <option value="Cuentas por Pagar (Proveedores)">Cuentas por Pagar (Proveedores)</option>
                </select>
              </div>
            </div>

            <div class="form-group">
              <label>Concepto / Descripción</label>
              <input type="text" id="tx-concept" required placeholder="Ej. Aporte capital inicial, Pago de internet, Comisión mensual...">
            </div>

            <button type="submit" class="btn btn-success" style="width: 100%; padding: 8px;" ${accounts.length === 0 ? 'disabled' : ''}>
              📥 Registrar Transacción Bancaria
            </button>
          </form>
        </div>

      </div>

      <!-- Resumen y Saldos de Cuentas -->
      <div class="glass-card" style="padding: 1.25rem;">
        <h3 style="font-size: 1.05rem; color: var(--accent-primary); margin-bottom: 1rem; font-family: var(--font-heading);">📊 Resumen de Saldos Bancarios</h3>
        
        <div style="overflow-x: auto; margin-bottom: 1.5rem;">
          <table style="width: 100%; border-collapse: collapse; font-size: 0.82rem;">
            <thead>
              <tr style="border-bottom: 2px solid var(--border-color); text-align: left; color: var(--text-muted);">
                <th style="padding: 6px;">Banco / Cuenta</th>
                <th style="padding: 6px; text-align: right;">Inicial</th>
                <th style="padding: 6px; text-align: right;">Saldos</th>
                <th style="padding: 6px; text-align: right;">Saldo Actual</th>
              </tr>
            </thead>
            <tbody>
              ${accounts.length === 0 
                ? `<tr><td colspan="4" style="text-align: center; padding: 20px; color: var(--text-muted); font-style: italic;">No hay cuentas registradas.</td></tr>`
                : accounts.map(a => {
                    const currentBal = getAccountCalculatedBalance(a);
                    let depositsSum = 0;
                    let withdrawalsSum = 0;
                    (a.transactions || []).forEach(tx => {
                      if (tx.type === 'Deposito') depositsSum += tx.amount;
                      else withdrawalsSum += tx.amount;
                    });
                    return `
                      <tr style="border-bottom: 1px solid rgba(255,255,255,0.03);">
                        <td style="padding: 6px;">
                          <strong>${a.bankName}</strong><br>
                          <span style="font-size: 0.72rem; color: var(--text-muted);">${a.type} No. ${a.number}</span>
                        </td>
                        <td style="padding: 6px; text-align: right; font-family: var(--font-mono);">Q${parseFloat(a.initialBalance).toFixed(2)}</td>
                        <td style="padding: 6px; text-align: right; font-size: 0.72rem; color: var(--text-muted); line-height: 1.3;">
                          <span style="color: var(--accent-success);">+Q${depositsSum.toFixed(2)}</span><br>
                          <span style="color: var(--accent-danger);">-Q${withdrawalsSum.toFixed(2)}</span>
                        </td>
                        <td style="padding: 6px; text-align: right; font-family: var(--font-mono); font-weight: bold; color: var(--accent-secondary);">Q${currentBal.toFixed(2)}</td>
                      </tr>
                    `;
                  }).join('')
              }
            </tbody>
          </table>
        </div>

        <h3 style="font-size: 1.05rem; color: var(--accent-primary); margin-bottom: 0.75rem; font-family: var(--font-heading);">📋 Historial Reciente de Operaciones</h3>
        <div style="max-height: 220px; overflow-y: auto; font-size: 0.78rem; display: flex; flex-direction: column; gap: 6px;">
          ${accounts.flatMap(a => (a.transactions || []).map(tx => ({ ...tx, bankName: a.bankName, number: a.number }))).length === 0
            ? `<div style="text-align: center; color: var(--text-muted); font-style: italic; padding: 10px 0;">No hay transacciones registradas.</div>`
            : accounts.flatMap(a => (a.transactions || []).map(tx => ({ ...tx, bankName: a.bankName, number: a.number })))
                .sort((x, y) => new Date(y.date) - new Date(x.date))
                .slice(0, 10)
                .map(tx => `
                  <div style="background: rgba(255,255,255,0.02); padding: 8px; border-radius: 4px; border: 1px solid var(--border-color); display: flex; justify-content: space-between; align-items: center;">
                    <div>
                      <strong>${tx.bankName} (${tx.number.slice(-4)})</strong>: ${tx.concept}<br>
                      <span style="font-size: 0.7rem; color: var(--text-muted);">${new Date(tx.date).toLocaleString('es-GT')} | Contrapartida: ${tx.contraAccount}</span>
                    </div>
                    <strong style="color: ${tx.type === 'Deposito' ? 'var(--accent-success)' : 'var(--accent-danger)'};">
                      ${tx.type === 'Deposito' ? '+' : '-'}Q${parseFloat(tx.amount).toFixed(2)}
                    </strong>
                  </div>
                `).join('')
          }
        </div>

      </div>

    </div>
  `;

  // Bind Submit Bank Account Form
  const accountForm = document.getElementById('bank-account-form');
  if (accountForm) {
    accountForm.addEventListener('submit', (e) => {
      e.preventDefault();
      
      const bankName = document.getElementById('b-bank-name').value;
      const type = document.getElementById('b-acc-type').value;
      const number = document.getElementById('b-acc-num').value;
      const initialBalance = parseFloat(document.getElementById('b-initial-balance').value) || 0;

      // Validar si ya existe el número de cuenta
      if (accounts.some(a => a.number === number)) {
        alert("⚠️ Ya existe una cuenta bancaria registrada con ese número.");
        return;
      }

      const newAccount = {
        id: 'bank-acc-' + Date.now(),
        bankName,
        type,
        number,
        initialBalance,
        transactions: []
      };

      state.administracion_bancos.push(newAccount);

      // Si tiene saldo inicial, generar la partida contable de apertura
      if (initialBalance > 0) {
        const journalEntry = {
          id: 'PART-APERTURA-' + Date.now(),
          date: new Date().toISOString(),
          concept: `Partida de Apertura - Creación de cuenta ${type} en ${bankName} No. ${number}`,
          totalDebits: initialBalance,
          totalCredits: initialBalance,
          details: [
            { account: 'Caja y Bancos', type: 'Debe', amount: initialBalance },
            { account: 'Capital Autorizado', type: 'Haber', amount: initialBalance }
          ]
        };
        state.administracion_contabilidad.unshift(journalEntry);
      }

      saveAppState(state);
      alert(`✅ Cuenta bancaria aperturada con éxito en ${bankName}.`);
      renderBancosConciliacion(container, state);
    });
  }

  // Bind Submit Bank Transaction Form
  const transactionForm = document.getElementById('bank-transaction-form');
  if (transactionForm) {
    transactionForm.addEventListener('submit', (e) => {
      e.preventDefault();

      const type = document.getElementById('tx-type').value;
      const accountId = document.getElementById('tx-account-id').value;
      const amount = parseFloat(document.getElementById('tx-amount').value) || 0;
      const contraAccount = document.getElementById('tx-contra-account').value;
      const concept = document.getElementById('tx-concept').value;

      if (!accountId) {
        alert("Debe seleccionar una cuenta bancaria.");
        return;
      }
      if (amount <= 0) {
        alert("El monto de la transacción debe ser mayor a cero.");
        return;
      }

      const selectedAcc = state.administracion_bancos.find(a => a.id === accountId);
      
      // Si es un retiro/transferencia, verificar que haya fondos suficientes
      if (type === 'Transferencia') {
        const currentBal = getAccountCalculatedBalance(selectedAcc);
        if (amount > currentBal) {
          alert(`⚠️ Saldo insuficiente en la cuenta bancaria. Saldo actual: Q${currentBal.toFixed(2)}.`);
          return;
        }
      }

      const newTx = {
        id: 'tx-bank-' + Date.now(),
        date: new Date().toISOString(),
        type,
        amount,
        contraAccount,
        concept
      };

      selectedAcc.transactions = selectedAcc.transactions || [];
      selectedAcc.transactions.unshift(newTx);

      // Registrar partida contable de partida doble
      const journalEntry = {
        id: 'PART-TX-BANCO-' + Date.now(),
        date: new Date().toISOString(),
        concept: `${type === 'Deposito' ? 'Depósito Bancario' : 'Transferencia Bancaria'} - ${concept} (Cuenta No: ${selectedAcc.number})`,
        totalDebits: amount,
        totalCredits: amount,
        details: []
      };

      if (type === 'Deposito') {
        journalEntry.details.push({ account: 'Caja y Bancos', type: 'Debe', amount });
        journalEntry.details.push({ account: contraAccount, type: 'Haber', amount });
      } else {
        journalEntry.details.push({ account: contraAccount, type: 'Debe', amount });
        journalEntry.details.push({ account: 'Caja y Bancos', type: 'Haber', amount });
      }

      state.administracion_contabilidad.unshift(journalEntry);
      
      saveAppState(state);
      alert("✅ Transacción bancaria registrada exitosamente y partida de diario generada.");
      renderBancosConciliacion(container, state);
    });
  }
}

export function renderExternalDoctorsTab(container, state) {
  state.external_doctors = state.external_doctors || [];
  state.accounts_payable = state.accounts_payable || [];

  const pendingAp = state.accounts_payable.filter(ap => ap.status === 'Pendiente');

  container.innerHTML = `
    <div style="display: grid; grid-template-columns: 0.9fr 1.1fr; gap: 20px; align-items: start;">
      
      <!-- Panel Izquierdo: Gestión de Médicos Externos -->
      <div style="display: flex; flex-direction: column; gap: 20px;">
        
        <!-- Formulario CRUD Registrar Médico -->
        <div class="glass-card" style="padding: 1.25rem;">
          <h3 style="font-size: 1.05rem; color: var(--accent-primary); margin-bottom: 1rem; font-family: var(--font-heading);" id="crud-med-title">🩺 Registrar Médico Externo</h3>
          <form id="external-doctor-form" style="display: flex; flex-direction: column; gap: 12px;">
            <input type="hidden" id="d-id" value="">
            
            <div class="form-row" style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
              <div class="form-group">
                <label>Nombre Completo</label>
                <input type="text" id="d-name" required placeholder="Dr. Nombre Apellido">
              </div>
              <div class="form-group">
                <label>Especialidad</label>
                <input type="text" id="d-specialty" required placeholder="Cardiología, Traumatología...">
              </div>
            </div>

            <div class="form-row" style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
              <div class="form-group">
                <label>No. Colegiado</label>
                <input type="text" id="d-colegiado" required placeholder="Ej. 12450">
              </div>
              <div class="form-group">
                <label>Teléfono</label>
                <input type="text" id="d-phone" required placeholder="502XXXX-XXXX">
              </div>
            </div>

            <div class="form-row" style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px;">
              <div class="form-group">
                <label>NIT Facturación</label>
                <input type="text" id="d-nit" required placeholder="Ej. 8451240-3">
              </div>
              <div class="form-group">
                <label>Nombre Fiscal</label>
                <input type="text" id="d-billing-name" required placeholder="Nombre o Razón Social">
              </div>
            </div>

            <div class="form-row" style="display: grid; grid-template-columns: 1.2fr 0.8fr; gap: 10px;">
              <div class="form-group">
                <label>Esquema de Cobro (Sugerido)</label>
                <select id="d-rate-type" required style="width:100%; padding:8px; background:var(--bg-card); color:var(--text-primary); border:1px solid var(--border-color); border-radius:4px;">
                  <option value="fixed">Tarifa Fija por Interconsulta</option>
                  <option value="percentage">Monto Variable por Procedimiento</option>
                </select>
              </div>
              <div class="form-group">
                <label>Valor Tarifa (Q)</label>
                <input type="number" id="d-rate-value" required min="0.00" step="50.00" value="450.00">
              </div>
            </div>

            <div style="display: flex; gap: 10px;">
              <button type="submit" class="btn btn-primary" style="flex: 2; padding: 8px;">
                💾 Guardar Médico
              </button>
              <button type="button" class="btn btn-secondary" id="btn-cancel-edit" style="flex: 1; padding: 8px; display: none;">
                Cancelar
              </button>
            </div>
          </form>
        </div>

        <!-- Listado de Médicos Externos -->
        <div class="glass-card" style="padding: 1.25rem;">
          <h3 style="font-size: 1.05rem; color: var(--accent-primary); margin-bottom: 1rem; font-family: var(--font-heading);">📋 Médicos Registrados</h3>
          
          <div style="max-height: 280px; overflow-y: auto; display: flex; flex-direction: column; gap: 8px;">
            ${state.external_doctors.length === 0 
              ? `<div style="text-align: center; color: var(--text-muted); font-style: italic; padding: 20px 0; font-size: 0.85rem;">No hay médicos externos registrados.</div>`
              : state.external_doctors.map(d => `
                  <div style="border: 1px solid var(--border-color); border-radius: 6px; background: rgba(255,255,255,0.01); padding: 10px; display: flex; justify-content: space-between; align-items: center; font-size: 0.82rem;">
                    <div>
                      <strong>${d.name}</strong><br>
                      <span style="font-size: 0.75rem; color: var(--text-muted);">${d.specialty} | Col: ${d.colegiado} | NIT: ${d.nit}</span><br>
                      <span style="font-size: 0.72rem; color: var(--accent-primary);">Tarifa: Q${parseFloat(d.rateValue).toFixed(2)} (${d.rateType === 'fixed' ? 'Fija' : 'Variable'})</span>
                    </div>
                    <div style="display: flex; gap: 6px;">
                      <button class="btn btn-secondary btn-small btn-edit-doc" data-id="${d.id}" style="padding: 2px 6px; font-size: 0.72rem;">✏️</button>
                      <button class="btn btn-secondary btn-small btn-delete-doc" data-id="${d.id}" style="padding: 2px 6px; font-size: 0.72rem; color: var(--accent-danger);">❌</button>
                    </div>
                  </div>
                `).join('')
            }
          </div>
        </div>

      </div>

      <!-- Panel Derecho: Cuentas por Pagar (AP) a Médicos Externos -->
      <div class="glass-card" style="padding: 1.25rem;">
        <h3 style="font-size: 1.05rem; color: var(--accent-primary); margin-bottom: 1rem; font-family: var(--font-heading);">💳 Cuentas por Pagar (Honorarios Médicos)</h3>
        
        <div style="overflow-x: auto;">
          <table style="width: 100%; border-collapse: collapse; font-size: 0.8rem;">
            <thead>
              <tr style="border-bottom: 2px solid var(--border-color); text-align: left; color: var(--text-muted);">
                <th style="padding: 6px;">Médico / Concepto</th>
                <th style="padding: 6px;">Escenario</th>
                <th style="padding: 6px; text-align: right;">Monto</th>
                <th style="padding: 6px; text-align: center;">Acción</th>
              </tr>
            </thead>
            <tbody>
              ${pendingAp.length === 0 
                ? `<tr><td colspan="4" style="text-align: center; padding: 20px; color: var(--text-muted); font-style: italic;">No hay honorarios pendientes de liquidación.</td></tr>`
                : pendingAp.map(ap => `
                    <tr style="border-bottom: 1px solid rgba(255,255,255,0.03);">
                      <td style="padding: 6px;">
                        <strong>${ap.doctorName}</strong><br>
                        <span style="font-size: 0.72rem; color: var(--text-muted);">${ap.concept}</span><br>
                        <span style="font-size: 0.7rem; color: var(--text-muted);">Fec: ${new Date(ap.dateCreated).toLocaleDateString('es-GT')}</span>
                      </td>
                      <td style="padding: 6px; vertical-align: middle;">
                        <span style="padding: 2px 6px; border-radius: 4px; font-size: 0.68rem; font-weight: bold; 
                          background: ${ap.scenario === 1 ? 'rgba(0, 242, 254, 0.1)' : 'rgba(34, 197, 94, 0.1)'}; 
                          color: ${ap.scenario === 1 ? 'var(--accent-primary)' : 'var(--accent-success)'};">
                          ${ap.scenario === 1 ? 'Interconsulta (Gasto)' : 'Cuenta Ajena (Pasivo)'}
                        </span>
                      </td>
                      <td style="padding: 6px; text-align: right; font-family: var(--font-mono); font-weight: bold; color: var(--text-primary); vertical-align: middle;">
                        Q${parseFloat(ap.amount).toFixed(2)}
                      </td>
                      <td style="padding: 6px; text-align: center; vertical-align: middle;">
                        <button class="btn btn-success btn-small btn-pay-doctor-honorarios" data-id="${ap.id}" style="font-size: 0.72rem; padding: 4px 6px;">Pagar</button>
                      </td>
                    </tr>
                  `).join('')
              }
            </tbody>
          </table>
        </div>
      </div>

    </div>
  `;

  // Bind Submit CRUD Médico
  const form = document.getElementById('external-doctor-form');
  const dIdInput = document.getElementById('d-id');
  const dNameInput = document.getElementById('d-name');
  const dSpecInput = document.getElementById('d-specialty');
  const dColInput = document.getElementById('d-colegiado');
  const dPhoneInput = document.getElementById('d-phone');
  const dNitInput = document.getElementById('d-nit');
  const dBillNameInput = document.getElementById('d-billing-name');
  const dRateTypeInput = document.getElementById('d-rate-type');
  const dRateValInput = document.getElementById('d-rate-value');
  const cancelEditBtn = document.getElementById('btn-cancel-edit');
  const crudTitle = document.getElementById('crud-med-title');

  form.addEventListener('submit', (e) => {
    e.preventDefault();
    
    const id = dIdInput.value;
    const name = dNameInput.value.trim();
    const specialty = dSpecInput.value.trim();
    const colegiado = dColInput.value.trim();
    const phone = dPhoneInput.value.trim();
    const nit = dNitInput.value.trim();
    const billingName = dBillNameInput.value.trim();
    const rateType = dRateTypeInput.value;
    const rateValue = parseFloat(dRateValInput.value) || 0;

    if (id) {
      // Editar
      const docObj = state.external_doctors.find(d => d.id === id);
      docObj.name = name;
      docObj.specialty = specialty;
      docObj.colegiado = colegiado;
      docObj.phone = phone;
      docObj.nit = nit;
      docObj.billingName = billingName;
      docObj.rateType = rateType;
      docObj.rateValue = rateValue;
      alert(`✅ Médico ${name} actualizado.`);
    } else {
      // Registrar nuevo
      const newDoc = {
        id: 'ext-doc-' + Date.now(),
        name,
        specialty,
        colegiado,
        phone,
        nit,
        billingName,
        rateType,
        rateValue,
        dateCreated: new Date().toISOString()
      };
      state.external_doctors.push(newDoc);
      alert(`✅ Médico ${name} registrado.`);
    }

    saveAppState(state);
    renderExternalDoctorsTab(container, state);
  });

  // Cancelar Edición
  cancelEditBtn.addEventListener('click', () => {
    form.reset();
    dIdInput.value = '';
    cancelEditBtn.style.display = 'none';
    crudTitle.textContent = '🩺 Registrar Médico Externo';
  });

  // Bind Editar Médico
  container.querySelectorAll('.btn-edit-doc').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-id');
      const d = state.external_doctors.find(x => x.id === id);

      dIdInput.value = d.id;
      dNameInput.value = d.name;
      dSpecInput.value = d.specialty;
      dColInput.value = d.colegiado;
      dPhoneInput.value = d.phone;
      dNitInput.value = d.nit;
      dBillNameInput.value = d.billingName;
      dRateTypeInput.value = d.rateType;
      dRateValInput.value = d.rateValue;

      cancelEditBtn.style.display = 'inline-block';
      crudTitle.textContent = '✏️ Editar Médico Externo';
      dNameInput.focus();
    });
  });

  // Bind Eliminar Médico
  container.querySelectorAll('.btn-delete-doc').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-id');
      const d = state.external_doctors.find(x => x.id === id);
      if (confirm(`¿Confirma eliminar el perfil del médico externo ${d.name}?`)) {
        state.external_doctors = state.external_doctors.filter(x => x.id !== id);
        saveAppState(state);
        renderExternalDoctorsTab(container, state);
      }
    });
  });

  // Bind Pagar Honorarios (AP) - Sin retenciones ni descuentos contables
  container.querySelectorAll('.btn-pay-doctor-honorarios').forEach(btn => {
    btn.addEventListener('click', (e) => {
      const id = btn.getAttribute('data-id');
      const ap = state.accounts_payable.find(x => x.id === id);

      const checkRef = prompt(`Ingrese número de cheque o transferencia para el pago de Q${parseFloat(ap.amount).toFixed(2)} al médico ${ap.doctorName}:`, 'CH-');
      if (checkRef === null || checkRef.trim() === '') return;

      // 1. Marcar como Pagado
      ap.status = 'Pagado';
      ap.paymentRef = checkRef;
      ap.datePaid = new Date().toISOString();

      // 2. Generar partida contable en Libro Diario
      const journalEntry = {
        id: 'PART-PAGO-HONORARIOS-' + Date.now(),
        date: new Date().toISOString(),
        concept: `Pago de Honorarios Médicos (${ap.scenario === 1 ? 'Gasto Interconsulta' : 'Liquidación Pasivo Cuenta Ajena'}) - Dr. ${ap.doctorName} (Ref: ${checkRef})`,
        totalDebits: ap.amount,
        totalCredits: ap.amount,
        details: []
      };

      if (ap.scenario === 1) {
        // Escenario 1: Gasto de Honorarios Profesionales
        journalEntry.details.push({ account: 'Gastos por Honorarios Profesionales', type: 'Debe', amount: ap.amount });
      } else {
        // Escenario 2: Liquidación de Pasivo (Acreedores Varios)
        journalEntry.details.push({ account: 'Acreedores Varios', type: 'Debe', amount: ap.amount });
      }
      journalEntry.details.push({ account: 'Caja y Bancos', type: 'Haber', amount: ap.amount });

      state.administracion_contabilidad.unshift(journalEntry);
      
      saveAppState(state);
      alert(`✅ Honorarios médicos pagados exitosamente. Registro de cheque ${checkRef} guardado y partida doble creada.`);
      renderExternalDoctorsTab(container, state);
    });
  });
}

// =========================================================================
// 🏷️ SUBMÓDULO: INVENTARIO DE ACTIVOS FIJOS Y CONTROL PATRIMONIAL
// =========================================================================

function ensureActivosFijos(state) {
  state.administracion_activos_fijos = state.administracion_activos_fijos || [];
  if (state.administracion_activos_fijos.length === 0) {
    state.administracion_activos_fijos = [
      {
        id: 'AF-QUI-001',
        codigoActivo: 'AF-QUI-001',
        nombre: 'Máquina de Anestesia y Monitor Multiparámetro',
        categoria: 'Equipo Médico y Quirúrgico',
        marca: 'Mindray',
        modelo: 'WATO EX-35 Pro',
        serie: 'SN-MN-984201',
        oficinaServicio: 'Quirófano 1 (Centro Quirúrgico)',
        responsable: 'Dr. Alejandro Morales',
        cargoResponsable: 'Jefe de Quirófano y Anestesiología',
        fechaAdquisicion: '2024-03-15',
        valorAdquisicion: 145000.00,
        proveedor: 'Medik Instruments Guatemala S.A.',
        facturaCompra: 'FAC-77491',
        estadoFisico: 'Excelente / Operativo',
        vidaUtilAnios: 5,
        frecuenciaMantenimiento: 'Semestral',
        proximoMantenimiento: '2026-10-15',
        observaciones: 'Incluye vaporizador de Sevoflurano e Isoflurano, mangueras corrugadas y sensor de O2 certificado.',
        historialMovimientos: [
          {
            fecha: '2024-03-15T09:00:00.000Z',
            deResponsable: 'Almacén Central',
            aResponsable: 'Dr. Alejandro Morales',
            deUbicacion: 'Recepción Técnica',
            aUbicacion: 'Quirófano 1 (Centro Quirúrgico)',
            motivo: 'Alta y asignación inicial de equipo nuevo',
            usuario: 'Administrador Maestro'
          }
        ],
        activo: true
      },
      {
        id: 'AF-IMG-002',
        codigoActivo: 'AF-IMG-002',
        nombre: 'Ultrasonido Doppler Color 4D Estacionario',
        categoria: 'Equipo de Diagnóstico e Imagenología',
        marca: 'GE Healthcare',
        modelo: 'Voluson E8 Expert',
        serie: 'SN-GE-448109',
        oficinaServicio: 'Imagenología y Ultrasonido',
        responsable: 'Dra. Patricia Lima',
        cargoResponsable: 'Especialista en Radiología e Imágenes',
        fechaAdquisicion: '2024-06-20',
        valorAdquisicion: 210000.00,
        proveedor: 'Equipos Médicos del Norte S.A.',
        facturaCompra: 'FAC-88102',
        estadoFisico: 'Bueno / Operativo',
        vidaUtilAnios: 5,
        frecuenciaMantenimiento: 'Semestral',
        proximoMantenimiento: '2026-12-20',
        observaciones: 'Cuenta con 3 transductores (Convexo, Endovaginal y Lineal vascular). Calibración biomédica al día.',
        historialMovimientos: [
          {
            fecha: '2024-06-20T11:30:00.000Z',
            deResponsable: 'Almacén Central',
            aResponsable: 'Dra. Patricia Lima',
            deUbicacion: 'Recepción Técnica',
            aUbicacion: 'Imagenología y Ultrasonido',
            motivo: 'Asignación de equipo para diagnóstico prenatal y vascular',
            usuario: 'Administrador Maestro'
          }
        ],
        activo: true
      },
      {
        id: 'AF-ENC-003',
        codigoActivo: 'AF-ENC-003',
        nombre: 'Cama Hospitalaria Eléctrica de 4 Posiciones con Barandales',
        categoria: 'Mobiliario Hospitalario y Clínico',
        marca: 'Paramount Bed',
        modelo: 'A5 Series Med',
        serie: 'SN-PB-302194',
        oficinaServicio: 'Encamamiento Piso 2 (Habitación 201)',
        responsable: 'Licda. Elena Méndez',
        cargoResponsable: 'Jefa de Enfermería Hospitalaria',
        fechaAdquisicion: '2024-01-10',
        valorAdquisicion: 18500.00,
        proveedor: 'Distribuidora Hospitalaria Sayaxché',
        facturaCompra: 'FAC-10294',
        estadoFisico: 'Excelente / Operativo',
        vidaUtilAnios: 10,
        frecuenciaMantenimiento: 'Anual',
        proximoMantenimiento: '2027-01-10',
        observaciones: 'Incluye colchón antiescaras viscoelástico con forro impermeable antibacteriano.',
        historialMovimientos: [
          {
            fecha: '2024-01-10T14:00:00.000Z',
            deResponsable: 'Almacén Central',
            aResponsable: 'Licda. Elena Méndez',
            deUbicacion: 'Almacén General',
            aUbicacion: 'Encamamiento Piso 2 (Habitación 201)',
            motivo: 'Equipamiento de suite de encamamiento',
            usuario: 'Administrador Maestro'
          }
        ],
        activo: true
      },
      {
        id: 'AF-LAB-004',
        codigoActivo: 'AF-LAB-004',
        nombre: 'Analizador Hematológico Automatizado de 5 Diferenciales',
        categoria: 'Equipo de Diagnóstico e Imagenología',
        marca: 'Sysmex',
        modelo: 'XN-350 Compact',
        serie: 'SN-SX-771802',
        oficinaServicio: 'Laboratorio Clínico y Banco de Sangre',
        responsable: 'Lic. Roberto Alvarado',
        cargoResponsable: 'Químico Biólogo / Jefe de Laboratorio',
        fechaAdquisicion: '2024-08-05',
        valorAdquisicion: 88000.00,
        proveedor: 'Diagnóstica de Centroamérica S.A.',
        facturaCompra: 'FAC-93402',
        estadoFisico: 'Excelente / Operativo',
        vidaUtilAnios: 5,
        frecuenciaMantenimiento: 'Trimestral',
        proximoMantenimiento: '2026-11-05',
        observaciones: 'Equipo para hemogramas completos con tecnología de citometría de flujo fluorescente.',
        historialMovimientos: [
          {
            fecha: '2024-08-05T10:00:00.000Z',
            deResponsable: 'Almacén Central',
            aResponsable: 'Lic. Roberto Alvarado',
            deUbicacion: 'Recepción Técnica',
            aUbicacion: 'Laboratorio Clínico y Banco de Sangre',
            motivo: 'Instalación y validación técnica',
            usuario: 'Administrador Maestro'
          }
        ],
        activo: true
      },
      {
        id: 'AF-ADM-005',
        codigoActivo: 'AF-ADM-005',
        nombre: 'Servidor Principal de Base de Datos y Computadora Central',
        categoria: 'Equipo de Cómputo y Telecomunicaciones',
        marca: 'Dell',
        modelo: 'PowerEdge T350 Xeon 32GB',
        serie: 'SN-DL-552093',
        oficinaServicio: 'Dirección Médica y Administrativa',
        responsable: 'Ing. David Robles',
        cargoResponsable: 'Encargado de Sistemas e Informática',
        fechaAdquisicion: '2025-02-12',
        valorAdquisicion: 32500.00,
        proveedor: 'Tech Solutions Guatemala',
        facturaCompra: 'FAC-66190',
        estadoFisico: 'Excelente / Operativo',
        vidaUtilAnios: 5,
        frecuenciaMantenimiento: 'Trimestral',
        proximoMantenimiento: '2026-11-12',
        observaciones: 'Servidor con respaldo UPS APC 2200VA y almacenamiento en arreglo RAID-10 para alta disponibilidad.',
        historialMovimientos: [
          {
            fecha: '2025-02-12T16:00:00.000Z',
            deResponsable: 'Proveedor Tech',
            aResponsable: 'Ing. David Robles',
            deUbicacion: 'Data Center',
            aUbicacion: 'Dirección Médica y Administrativa',
            motivo: 'Puesta en marcha del nodo hospitalario LUGAMED',
            usuario: 'Administrador Maestro'
          }
        ],
        activo: true
      },
      {
        id: 'AF-EME-006',
        codigoActivo: 'AF-EME-006',
        nombre: 'Desfibrilador Bifásico con Marcapasos Externo y ECG',
        categoria: 'Equipo Médico y Quirúrgico',
        marca: 'Zoll',
        modelo: 'R Series Plus',
        serie: 'SN-ZL-110482',
        oficinaServicio: 'Emergencias y Sala de Observación',
        responsable: 'Dr. Fernando Quiñónez',
        cargoResponsable: 'Médico Coordinador de Emergencias',
        fechaAdquisicion: '2024-05-18',
        valorAdquisicion: 62000.00,
        proveedor: 'CardioTech Guatemala',
        facturaCompra: 'FAC-55280',
        estadoFisico: 'Bueno / Operativo',
        vidaUtilAnios: 5,
        frecuenciaMantenimiento: 'Semestral',
        proximoMantenimiento: '2026-11-18',
        observaciones: 'Carro de paro cardiopulmonar en shock room. Baterías de litio sustituidas en último mantenimiento.',
        historialMovimientos: [
          {
            fecha: '2024-05-18T08:00:00.000Z',
            deResponsable: 'Almacén Central',
            aResponsable: 'Dr. Fernando Quiñónez',
            deUbicacion: 'Recepción Técnica',
            aUbicacion: 'Emergencias y Sala de Observación',
            motivo: 'Asignación inmediata a sala de choque',
            usuario: 'Administrador Maestro'
          }
        ],
        activo: true
      }
    ];
    saveAppState(state);
  }
}

// Cálculo contable de depreciación en línea recta (Normativa NIIF / SAT Guatemala)
function calculateDepreciationAndBookValue(activo) {
  const cost = parseFloat(activo.valorAdquisicion) || 0;
  const usefulYears = Math.max(1, parseInt(activo.vidaUtilAnios) || 5);
  const totalMonths = usefulYears * 12;
  
  const acqDate = new Date(activo.fechaAdquisicion || Date.now());
  const now = new Date();
  
  let monthsElapsed = (now.getFullYear() - acqDate.getFullYear()) * 12 + (now.getMonth() - acqDate.getMonth());
  if (monthsElapsed < 0) monthsElapsed = 0;
  
  const monthlyDep = cost / totalMonths;
  const accDep = Math.min(cost, monthsElapsed * monthlyDep);
  const bookVal = Math.max(0, cost - accDep);
  const depPct = ((accDep / Math.max(1, cost)) * 100).toFixed(1);

  return {
    costo: cost,
    mesesTranscurridos: monthsElapsed,
    depreciacionAcumulada: parseFloat(accDep.toFixed(2)),
    valorEnLibros: parseFloat(bookVal.toFixed(2)),
    porcentajeDepreciado: depPct
  };
}

// Variables de estado para filtros de Activos Fijos
let afSearchQuery = '';
let afCategoryFilter = 'all';
let afLocationFilter = 'all';
let afConditionFilter = 'all';

function renderActivosFijosTab(container, state) {
  ensureActivosFijos(state);
  const activosList = (state.administracion_activos_fijos || []).filter(a => a.activo !== false);

  // 1. Métricas / KPIs del Patrimonio
  const totalActivos = activosList.length;
  let totalAdquisicion = 0;
  let totalValorLibros = 0;
  let operativosCount = 0;
  let mantenimientoCount = 0;

  activosList.forEach(a => {
    const calc = calculateDepreciationAndBookValue(a);
    totalAdquisicion += calc.costo;
    totalValorLibros += calc.valorEnLibros;
    const cond = String(a.estadoFisico || '').toLowerCase();
    if (cond.includes('excelente') || cond.includes('bueno')) {
      operativosCount++;
    } else {
      mantenimientoCount++;
    }
  });

  // 2. Extraer listas únicas para los selectores de filtro
  const categories = [...new Set(activosList.map(a => a.categoria).filter(Boolean))];
  const locations = [...new Set(activosList.map(a => a.oficinaServicio).filter(Boolean))];

  // 3. Filtrar lista según controles
  const filteredList = activosList.filter(a => {
    const q = afSearchQuery.toLowerCase().trim();
    const matchText = !q || 
      (a.codigoActivo && a.codigoActivo.toLowerCase().includes(q)) ||
      (a.nombre && a.nombre.toLowerCase().includes(q)) ||
      (a.marca && a.marca.toLowerCase().includes(q)) ||
      (a.modelo && a.modelo.toLowerCase().includes(q)) ||
      (a.serie && a.serie.toLowerCase().includes(q)) ||
      (a.responsable && a.responsable.toLowerCase().includes(q)) ||
      (a.oficinaServicio && a.oficinaServicio.toLowerCase().includes(q));

    const matchCat = afCategoryFilter === 'all' || a.categoria === afCategoryFilter;
    const matchLoc = afLocationFilter === 'all' || a.oficinaServicio === afLocationFilter;
    const matchCond = afConditionFilter === 'all' || (a.estadoFisico && a.estadoFisico.includes(afConditionFilter));

    return matchText && matchCat && matchLoc && matchCond;
  });

  container.innerHTML = `
    <!-- Header del Submódulo -->
    <div style="display: flex; justify-content: space-between; align-items: center; margin-bottom: 1.5rem; flex-wrap: wrap; gap: 12px;">
      <div>
        <h2 style="font-family: var(--font-heading); color: var(--accent-primary); margin: 0; font-size: 1.35rem; display: flex; align-items: center; gap: 8px;">
          <span>🏷️</span> Inventario de Activos Fijos y Control Patrimonial
        </h2>
        <p style="color: var(--text-muted); font-size: 0.85rem; margin: 4px 0 0 0;">
          Gestión de bienes institucionales, codificación manual, asignación de custodia y emisión de tarjetas de responsabilidad (HMM-ADM-TAR-01).
        </p>
      </div>
      <div style="display: flex; gap: 8px; flex-wrap: wrap;">
        <button class="btn btn-primary" id="btn-new-activo-fijo" style="display: flex; align-items: center; gap: 6px; font-size: 0.85rem;">
          <span>➕</span> Registrar Activo Fijo
        </button>
        <button class="btn btn-secondary" id="btn-print-consolidated-card" style="display: flex; align-items: center; gap: 6px; font-size: 0.85rem;">
          <span>📄</span> Tarjeta por Custodio / Servicio
        </button>
        <button class="btn btn-secondary" id="btn-print-general-af-report" style="display: flex; align-items: center; gap: 6px; font-size: 0.85rem;">
          <span>🖨️</span> Reporte de Inventario
        </button>
      </div>
    </div>

    <!-- KPI Summary Cards -->
    <div style="display: grid; grid-template-columns: repeat(auto-fit, minmax(210px, 1fr)); gap: 15px; margin-bottom: 1.5rem;">
      <div class="glass-card" style="padding: 1.1rem; border-top: 3px solid var(--accent-primary); background: rgba(30, 41, 59, 0.4);">
        <span style="font-size: 0.78rem; color: var(--text-muted); text-transform: uppercase; font-weight: 600;">Total Activos Registrados</span>
        <strong style="font-size: 1.8rem; color: var(--text-primary); display: block; margin: 4px 0;" id="kpi-af-total-count">${totalActivos}</strong>
        <span style="font-size: 0.72rem; color: var(--text-muted);">Bienes en catálogo patrimonial</span>
      </div>

      <div class="glass-card" style="padding: 1.1rem; border-top: 3px solid #38bdf8; background: rgba(30, 41, 59, 0.4);">
        <span style="font-size: 0.78rem; color: var(--text-muted); text-transform: uppercase; font-weight: 600;">Valor Total Adquisición</span>
        <strong style="font-size: 1.5rem; color: #38bdf8; display: block; margin: 4px 0;">Q${totalAdquisicion.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
        <span style="font-size: 0.72rem; color: var(--text-muted);">Costo histórico en libros</span>
      </div>

      <div class="glass-card" style="padding: 1.1rem; border-top: 3px solid #10b981; background: rgba(30, 41, 59, 0.4);">
        <span style="font-size: 0.78rem; color: var(--text-muted); text-transform: uppercase; font-weight: 600;">Valor Neto en Libros</span>
        <strong style="font-size: 1.5rem; color: #10b981; display: block; margin: 4px 0;">Q${totalValorLibros.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong>
        <span style="font-size: 0.72rem; color: #10b981;">Con depreciación acumulada</span>
      </div>

      <div class="glass-card" style="padding: 1.1rem; border-top: 3px solid #f59e0b; background: rgba(30, 41, 59, 0.4);">
        <span style="font-size: 0.78rem; color: var(--text-muted); text-transform: uppercase; font-weight: 600;">Estado Operativo</span>
        <div style="display: flex; gap: 12px; align-items: baseline; margin: 4px 0;">
          <strong style="font-size: 1.4rem; color: #10b981;">${operativosCount}</strong> <span style="font-size: 0.75rem; color: var(--text-muted);">Operativos</span>
          <strong style="font-size: 1.4rem; color: #f59e0b;">${mantenimientoCount}</strong> <span style="font-size: 0.75rem; color: var(--text-muted);">Revisión</span>
        </div>
        <span style="font-size: 0.72rem; color: var(--text-muted);">Disponibilidad hospitalaria</span>
      </div>
    </div>

    <!-- Barra de Búsqueda y Filtros Múltiples -->
    <div class="glass-card" style="padding: 1rem; margin-bottom: 1.5rem; background: rgba(0,0,0,0.2);">
      <div style="display: grid; grid-template-columns: 2fr 1fr 1fr 1fr; gap: 10px; align-items: center;">
        <div style="position: relative;">
          <input type="text" id="af-search-input" value="${afSearchQuery}" placeholder="🔍 Buscar por código manual, nombre, serie, marca, custodio o servicio..." style="
            width: 100%;
            padding: 8px 12px;
            border-radius: 6px;
            border: 1px solid var(--border-color);
            background: var(--bg-card);
            color: var(--text-primary);
            font-size: 0.85rem;
          ">
        </div>

        <div>
          <select id="af-category-select" style="width: 100%; padding: 8px; border-radius: 6px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.82rem;">
            <option value="all">📁 Todas las Categorías</option>
            ${categories.map(c => `<option value="${c}" ${afCategoryFilter === c ? 'selected' : ''}>${c}</option>`).join('')}
          </select>
        </div>

        <div>
          <select id="af-location-select" style="width: 100%; padding: 8px; border-radius: 6px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.82rem;">
            <option value="all">📍 Todas las Oficinas / Servicios</option>
            ${locations.map(l => `<option value="${l}" ${afLocationFilter === l ? 'selected' : ''}>${l}</option>`).join('')}
          </select>
        </div>

        <div>
          <select id="af-condition-select" style="width: 100%; padding: 8px; border-radius: 6px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.82rem;">
            <option value="all" ${afConditionFilter === 'all' ? 'selected' : ''}>🩺 Todo Estado Físico</option>
            <option value="Excelente" ${afConditionFilter === 'Excelente' ? 'selected' : ''}>Excelente / Operativo</option>
            <option value="Bueno" ${afConditionFilter === 'Bueno' ? 'selected' : ''}>Bueno / Operativo</option>
            <option value="Regular" ${afConditionFilter === 'Regular' ? 'selected' : ''}>Regular / Mantenimiento</option>
            <option value="Malo" ${afConditionFilter === 'Malo' ? 'selected' : ''}>Malo / Fuera de Servicio</option>
          </select>
        </div>
      </div>
    </div>

    <!-- Tabla Principal de Activos Fijos -->
    <div style="overflow-x: auto; border: 1px solid var(--border-color); border-radius: 8px; background: rgba(0,0,0,0.15);">
      <table style="width: 100%; border-collapse: collapse; text-align: left; font-size: 0.82rem;" id="table-activos-fijos">
        <thead>
          <tr style="background: rgba(255,255,255,0.03); border-bottom: 2px solid var(--border-color); color: var(--text-muted);">
            <th style="padding: 10px;">Código (Manual)</th>
            <th style="padding: 10px;">Activo / Descripción</th>
            <th style="padding: 10px;">Categoría</th>
            <th style="padding: 10px;">Oficina / Servicio</th>
            <th style="padding: 10px;">Responsable / Custodio</th>
            <th style="padding: 10px; text-align: right;">Costo (Q)</th>
            <th style="padding: 10px; text-align: right;">Valor Libros</th>
            <th style="padding: 10px; text-align: center;">Estado Físico</th>
            <th style="padding: 10px; text-align: center; width: 140px;">Acciones</th>
          </tr>
        </thead>
        <tbody id="activos-fijos-tbody">
          ${filteredList.length === 0 ? `
            <tr>
              <td colspan="9" style="padding: 30px; text-align: center; color: var(--text-muted); font-style: italic;">
                No se encontraron activos fijos con los criterios de búsqueda seleccionados.
              </td>
            </tr>
          ` : filteredList.map(a => {
            const dep = calculateDepreciationAndBookValue(a);
            let condColor = '#10b981';
            let condBg = 'rgba(16, 185, 129, 0.12)';
            if (a.estadoFisico && a.estadoFisico.includes('Regular')) {
              condColor = '#f59e0b';
              condBg = 'rgba(245, 158, 11, 0.12)';
            } else if (a.estadoFisico && a.estadoFisico.includes('Malo')) {
              condColor = '#ef4444';
              condBg = 'rgba(239, 68, 68, 0.12)';
            }

            return `
              <tr style="border-bottom: 1px solid var(--border-color); transition: background-color 0.15s;">
                <td style="padding: 10px; font-family: var(--font-mono); font-weight: bold; color: var(--accent-primary);">
                  ${a.codigoActivo || a.id}
                </td>
                <td style="padding: 10px;">
                  <strong style="color: var(--text-primary); font-size: 0.85rem;">${a.nombre}</strong><br>
                  <span style="font-size: 0.72rem; color: var(--text-muted);">
                    ${a.marca ? `Marca: ${a.marca}` : ''} ${a.modelo ? `| Mod: ${a.modelo}` : ''} ${a.serie ? `| S/N: ${a.serie}` : ''}
                  </span>
                </td>
                <td style="padding: 10px; color: var(--text-muted); font-size: 0.78rem;">
                  ${a.categoria || 'Equipo General'}
                </td>
                <td style="padding: 10px;">
                  <span style="font-weight: 600; color: #38bdf8;">📍 ${a.oficinaServicio || 'Almacén Central'}</span>
                </td>
                <td style="padding: 10px;">
                  <strong style="color: var(--text-primary);">${a.responsable || 'Sin Asignar'}</strong><br>
                  <span style="font-size: 0.7rem; color: var(--text-muted);">${a.cargoResponsable || ''}</span>
                </td>
                <td style="padding: 10px; text-align: right; color: var(--text-muted);">
                  Q${dep.costo.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}
                </td>
                <td style="padding: 10px; text-align: right; font-weight: bold; color: #10b981;">
                  Q${dep.valorEnLibros.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}<br>
                  <span style="font-size: 0.68rem; color: var(--text-muted);">(-${dep.porcentajeDepreciado}%)</span>
                </td>
                <td style="padding: 10px; text-align: center;">
                  <span style="background: ${condBg}; color: ${condColor}; padding: 3px 8px; border-radius: 4px; font-size: 0.72rem; font-weight: bold; white-space: nowrap;">
                    ${a.estadoFisico || 'Operativo'}
                  </span>
                </td>
                <td style="padding: 10px; text-align: center;">
                  <div style="display: flex; gap: 4px; justify-content: center; flex-wrap: wrap;">
                    <button class="btn btn-secondary btn-small btn-print-af-tarjeta" data-id="${a.id}" title="Imprimir Tarjeta de Responsabilidad (HMM-ADM-TAR-01)" style="padding: 3px 6px; font-size: 0.72rem;">
                      📄 Tarjeta
                    </button>
                    <button class="btn btn-secondary btn-small btn-print-af-label" data-id="${a.id}" title="Imprimir Viñeta / Código de Activo" style="padding: 3px 6px; font-size: 0.72rem;">
                      🏷️
                    </button>
                    <button class="btn btn-secondary btn-small btn-transfer-af" data-id="${a.id}" title="Reasignar Custodio o Trasladar Ubicación" style="padding: 3px 6px; font-size: 0.72rem;">
                      🔄
                    </button>
                    <button class="btn btn-secondary btn-small btn-edit-af" data-id="${a.id}" title="Editar Información del Activo" style="padding: 3px 6px; font-size: 0.72rem;">
                      ✏️
                    </button>
                    <button class="btn btn-danger btn-small btn-delete-af" data-id="${a.id}" title="Dar de Baja o Eliminar Activo" style="padding: 3px 6px; font-size: 0.72rem;">
                      🗑️
                    </button>
                  </div>
                </td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    </div>
  `;

  // Bind Eventos de Filtros y Búsqueda
  const searchInput = container.querySelector('#af-search-input');
  if (searchInput) {
    searchInput.addEventListener('input', (e) => {
      afSearchQuery = e.target.value;
      renderActivosFijosTab(container, state);
      // Restaurar foco al final del input
      const newInp = container.querySelector('#af-search-input');
      if (newInp) {
        newInp.focus();
        newInp.setSelectionRange(newInp.value.length, newInp.value.length);
      }
    });
  }

  const catSelect = container.querySelector('#af-category-select');
  if (catSelect) {
    catSelect.addEventListener('change', (e) => {
      afCategoryFilter = e.target.value;
      renderActivosFijosTab(container, state);
    });
  }

  const locSelect = container.querySelector('#af-location-select');
  if (locSelect) {
    locSelect.addEventListener('change', (e) => {
      afLocationFilter = e.target.value;
      renderActivosFijosTab(container, state);
    });
  }

  const condSelect = container.querySelector('#af-condition-select');
  if (condSelect) {
    condSelect.addEventListener('change', (e) => {
      afConditionFilter = e.target.value;
      renderActivosFijosTab(container, state);
    });
  }

  // Bind Botón Nuevo Activo Fijo
  const btnNew = container.querySelector('#btn-new-activo-fijo');
  if (btnNew) {
    btnNew.addEventListener('click', () => {
      showActivoFijoModal(null, container, state);
    });
  }

  // Bind Botón Tarjeta Consolidada
  const btnConsolidated = container.querySelector('#btn-print-consolidated-card');
  if (btnConsolidated) {
    btnConsolidated.addEventListener('click', () => {
      showResponsabilidadConsolidadaModal(container, state);
    });
  }

  // Bind Botón Reporte General
  const btnGeneralReport = container.querySelector('#btn-print-general-af-report');
  if (btnGeneralReport) {
    btnGeneralReport.addEventListener('click', () => {
      printReporteGeneralActivosFijos(filteredList, {
        categoria: afCategoryFilter,
        ubicacion: afLocationFilter,
        condicion: afConditionFilter
      }, state.clinicInfo);
    });
  }

  // Bind Acciones en Filas de la Tabla
  container.querySelectorAll('.btn-print-af-tarjeta').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-id');
      const activo = state.administracion_activos_fijos.find(a => a.id === id);
      if (activo) printTarjetaResponsabilidadIndividual(activo, state.clinicInfo);
    });
  });

  container.querySelectorAll('.btn-print-af-label').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-id');
      const activo = state.administracion_activos_fijos.find(a => a.id === id);
      if (activo) printEtiquetaActivoFijo(activo, state.clinicInfo);
    });
  });

  container.querySelectorAll('.btn-transfer-af').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-id');
      showTrasladoActivoModal(id, container, state);
    });
  });

  container.querySelectorAll('.btn-edit-af').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-id');
      showActivoFijoModal(id, container, state);
    });
  });

  container.querySelectorAll('.btn-delete-af').forEach(btn => {
    btn.addEventListener('click', () => {
      const id = btn.getAttribute('data-id');
      const activo = state.administracion_activos_fijos.find(a => a.id === id);
      if (!activo) return;

      const reason = prompt(`⚠️ DAR DE BAJA ACTIVO FIJO (${activo.codigoActivo}):\nIngrese el motivo de la baja (ej. Desgaste cumplido, obsolescencia, daño irreparable o descarte):`);
      if (reason === null || reason.trim() === '') return;

      if (confirm(`¿Confirma procesar la baja del activo fijo "${activo.nombre}" (Código: ${activo.codigoActivo})?`)) {
        activo.activo = false;
        activo.estadoFisico = 'Dado de Baja / Descarte';
        activo.bajaInfo = {
          fecha: new Date().toISOString(),
          motivo: reason.trim(),
          autorizadoPor: state.currentUser?.name || 'Administrador Maestro'
        };
        saveAppState(state);
        alert(`✅ Activo fijo ${activo.codigoActivo} dado de baja exitosamente.`);
        renderActivosFijosTab(container, state);
      }
    });
  });
}

// Modal para Alta y Edición de Activo Fijo (Código Manual, Responsable, Servicio, etc.)
function showActivoFijoModal(activoId = null, mainContainer, state) {
  const isEdit = !!activoId;
  const activo = isEdit ? state.administracion_activos_fijos.find(a => a.id === activoId) : null;

  let modal = document.getElementById('modal-activo-fijo-crud');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'modal-activo-fijo-crud';
    modal.className = 'modal-overlay';
    modal.style.cssText = 'position: fixed; inset: 0; background: rgba(0,0,0,0.85); display: flex; align-items: center; justify-content: center; z-index: 9999; backdrop-filter: blur(5px); padding: 15px;';
    document.body.appendChild(modal);
  }

  // Lista de empleados registrados para autocompletar responsables
  const employees = state.administracion_employees || [];
  const empOptions = employees.map(e => `<option value="${e.name}">${e.name} (${e.role || e.department || 'Personal'})</option>`).join('');

  modal.innerHTML = `
    <div class="glass-card modal-card" style="max-width: 680px; width: 100%; max-height: 92vh; overflow-y: auto; padding: 1.75rem; border-top: 4px solid var(--accent-primary); border-radius: 8px;">
      <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 1.25rem;">
        <div>
          <h3 style="color: var(--accent-primary); margin: 0; font-size: 1.2rem;">
            ${isEdit ? '✏️ Modificar Ficha de Activo Fijo' : '➕ Registrar Nuevo Activo Fijo Patrimonial'}
          </h3>
          <p style="color: var(--text-muted); font-size: 0.82rem; margin: 4px 0 0 0;">
            Hospital Privado Multimédica Sayaxché | Ingrese el código manual y datos de asignación.
          </p>
        </div>
        <button type="button" id="btn-close-af-modal" style="background: none; border: none; font-size: 1.4rem; color: var(--text-muted); cursor: pointer;">&times;</button>
      </div>

      <form id="form-activo-fijo" style="display: flex; flex-direction: column; gap: 12px;">
        
        <!-- Código Manual y Categoría -->
        <div style="display: grid; grid-template-columns: 1fr 1.2fr; gap: 12px;">
          <div class="form-group" style="margin: 0;">
            <label style="font-size: 0.82rem; font-weight: bold; color: var(--accent-primary);">Código del Activo (Manual) *:</label>
            <input type="text" id="af-input-codigo" value="${activo ? (activo.codigoActivo || activo.id) : ''}" placeholder="Ej. AF-MED-007, AF-QUI-012" required style="
              width: 100%;
              padding: 8px 10px;
              border-radius: 4px;
              border: 1.5px solid var(--accent-primary);
              background: var(--bg-card);
              color: var(--text-primary);
              font-family: var(--font-mono);
              font-weight: bold;
              font-size: 0.9rem;
            ">
          </div>

          <div class="form-group" style="margin: 0;">
            <label style="font-size: 0.82rem; font-weight: bold;">Categoría del Bien *:</label>
            <select id="af-input-categoria" required style="width: 100%; padding: 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
              <option value="Equipo Médico y Quirúrgico" ${activo?.categoria === 'Equipo Médico y Quirúrgico' ? 'selected' : ''}>Equipo Médico y Quirúrgico</option>
              <option value="Equipo de Diagnóstico e Imagenología" ${activo?.categoria === 'Equipo de Diagnóstico e Imagenología' ? 'selected' : ''}>Equipo de Diagnóstico e Imagenología</option>
              <option value="Mobiliario Hospitalario y Clínico" ${activo?.categoria === 'Mobiliario Hospitalario y Clínico' ? 'selected' : ''}>Mobiliario Hospitalario y Clínico</option>
              <option value="Mobiliario y Equipo de Oficina" ${activo?.categoria === 'Mobiliario y Equipo de Oficina' ? 'selected' : ''}>Mobiliario y Equipo de Oficina</option>
              <option value="Equipo de Cómputo y Telecomunicaciones" ${activo?.categoria === 'Equipo de Cómputo y Telecomunicaciones' ? 'selected' : ''}>Equipo de Cómputo y Telecomunicaciones</option>
              <option value="Instrumental Quirúrgico Especializado" ${activo?.categoria === 'Instrumental Quirúrgico Especializado' ? 'selected' : ''}>Instrumental Quirúrgico Especializado</option>
              <option value="Equipo Electromecánico e Infraestructura" ${activo?.categoria === 'Equipo Electromecánico e Infraestructura' ? 'selected' : ''}>Equipo Electromecánico e Infraestructura</option>
              <option value="Vehículos y Transporte (Ambulancias)" ${activo?.categoria === 'Vehículos y Transporte (Ambulancias)' ? 'selected' : ''}>Vehículos y Transporte (Ambulancias)</option>
            </select>
          </div>
        </div>

        <!-- Nombre / Descripción del Activo -->
        <div class="form-group" style="margin: 0;">
          <label style="font-size: 0.82rem; font-weight: bold;">Descripción / Nombre del Activo *:</label>
          <input type="text" id="af-input-nombre" value="${activo ? activo.nombre : ''}" placeholder="Ej. Monitor de Signos Vitales Multiparámetro con ECG y PNI" required style="width: 100%; padding: 8px 10px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.88rem;">
        </div>

        <!-- Marca, Modelo y Serie -->
        <div style="display: grid; grid-template-columns: 1fr 1fr 1.2fr; gap: 10px;">
          <div class="form-group" style="margin: 0;">
            <label style="font-size: 0.82rem; font-weight: bold;">Marca:</label>
            <input type="text" id="af-input-marca" value="${activo?.marca || ''}" placeholder="Ej. Mindray, GE, Dell" style="width: 100%; padding: 7px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
          </div>
          <div class="form-group" style="margin: 0;">
            <label style="font-size: 0.82rem; font-weight: bold;">Modelo:</label>
            <input type="text" id="af-input-modelo" value="${activo?.modelo || ''}" placeholder="Ej. uMEC12, OptiPlex" style="width: 100%; padding: 7px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
          </div>
          <div class="form-group" style="margin: 0;">
            <label style="font-size: 0.82rem; font-weight: bold;">Número de Serie / Placa:</label>
            <input type="text" id="af-input-serie" value="${activo?.serie || ''}" placeholder="Ej. SN-8849204" style="width: 100%; padding: 7px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem; font-family: var(--font-mono);">
          </div>
        </div>

        <!-- Ubicación / Servicio y Responsable / Custodio -->
        <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 12px; background: rgba(0, 242, 254, 0.02); border: 1px solid rgba(0, 242, 254, 0.15); padding: 10px; border-radius: 6px;">
          <div class="form-group" style="margin: 0;">
            <label style="font-size: 0.82rem; font-weight: bold; color: #38bdf8;">Oficina / Servicio Ubicado *:</label>
            <input type="text" id="af-input-ubicacion" value="${activo?.oficinaServicio || 'Quirófano 1 (Centro Quirúrgico)'}" list="list-servicios-hospital" placeholder="Seleccione o escriba..." required style="width: 100%; padding: 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
            <datalist id="list-servicios-hospital">
              <option value="Dirección Médica y Administrativa">
              <option value="Recepción y Caja Principal">
              <option value="Consulta Externa (Clínica 1)">
              <option value="Consulta Externa (Clínica 2)">
              <option value="Encamamiento Piso 2 (Habitaciones)">
              <option value="Emergencias y Sala de Observación">
              <option value="Quirófano 1 (Centro Quirúrgico)">
              <option value="Quirófano 2 (Centro Quirúrgico)">
              <option value="Unidad de Cuidados Intensivos (UCI)">
              <option value="Laboratorio Clínico y Banco de Sangre">
              <option value="Imagenología y Ultrasonido">
              <option value="Farmacia Hospitalaria y Almacén General">
              <option value="Central de Esterilización (CEyE)">
              <option value="Mantenimiento e Informática">
            </datalist>
          </div>

          <div class="form-group" style="margin: 0;">
            <label style="font-size: 0.82rem; font-weight: bold; color: #38bdf8;">Responsable / Custodio Asignado *:</label>
            <input type="text" id="af-input-responsable" value="${activo?.responsable || ''}" list="list-empleados-hospital" placeholder="Nombre del custodio..." required style="width: 100%; padding: 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
            <datalist id="list-empleados-hospital">
              ${empOptions}
              <option value="Dr. Alejandro Morales">
              <option value="Dra. Patricia Lima">
              <option value="Licda. Elena Méndez">
              <option value="Lic. Roberto Alvarado">
              <option value="Ing. David Robles">
              <option value="Dr. Fernando Quiñónez">
              <option value="Administrador Maestro">
            </datalist>
          </div>

          <div class="form-group" style="margin: 0; grid-column: span 2;">
            <label style="font-size: 0.82rem; font-weight: bold;">Cargo / Puesto del Responsable:</label>
            <input type="text" id="af-input-cargo" value="${activo?.cargoResponsable || ''}" placeholder="Ej. Jefe de Quirófano, Enfermera Jefe, Químico Biólogo" style="width: 100%; padding: 7px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
          </div>
        </div>

        <!-- Adquisición, Costo y Factura -->
        <div style="display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 10px;">
          <div class="form-group" style="margin: 0;">
            <label style="font-size: 0.82rem; font-weight: bold;">Fecha de Adquisición *:</label>
            <input type="date" id="af-input-fecha" value="${activo?.fechaAdquisicion || new Date().toISOString().substring(0, 10)}" required style="width: 100%; padding: 7px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
          </div>

          <div class="form-group" style="margin: 0;">
            <label style="font-size: 0.82rem; font-weight: bold;">Costo / Valor Adquisición (Q) *:</label>
            <input type="number" step="0.01" id="af-input-costo" value="${activo?.valorAdquisicion || ''}" placeholder="0.00" required style="width: 100%; padding: 7px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem; font-weight: bold;">
          </div>

          <div class="form-group" style="margin: 0;">
            <label style="font-size: 0.82rem; font-weight: bold;">Vida Útil Estimada (Años):</label>
            <input type="number" id="af-input-vida" value="${activo?.vidaUtilAnios || 5}" min="1" max="50" required style="width: 100%; padding: 7px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
          </div>
        </div>

        <!-- Proveedor y Factura -->
        <div style="display: grid; grid-template-columns: 1.2fr 1fr; gap: 10px;">
          <div class="form-group" style="margin: 0;">
            <label style="font-size: 0.82rem; font-weight: bold;">Proveedor / Casa Comercial:</label>
            <input type="text" id="af-input-proveedor" value="${activo?.proveedor || ''}" placeholder="Ej. Medik Instruments Guatemala" style="width: 100%; padding: 7px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
          </div>

          <div class="form-group" style="margin: 0;">
            <label style="font-size: 0.82rem; font-weight: bold;">No. Factura / Documento:</label>
            <input type="text" id="af-input-factura" value="${activo?.facturaCompra || ''}" placeholder="Ej. FAC-77491" style="width: 100%; padding: 7px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
          </div>
        </div>

        <!-- Estado Físico y Mantenimiento -->
        <div style="display: grid; grid-template-columns: 1fr 1fr 1fr; gap: 10px;">
          <div class="form-group" style="margin: 0;">
            <label style="font-size: 0.82rem; font-weight: bold;">Estado Físico / Condición *:</label>
            <select id="af-input-estado" required style="width: 100%; padding: 7px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
              <option value="Excelente / Operativo" ${activo?.estadoFisico === 'Excelente / Operativo' ? 'selected' : ''}>Excelente / Operativo</option>
              <option value="Bueno / Operativo" ${activo?.estadoFisico === 'Bueno / Operativo' ? 'selected' : ''}>Bueno / Operativo</option>
              <option value="Regular / Requiere Mantenimiento" ${activo?.estadoFisico === 'Regular / Requiere Mantenimiento' ? 'selected' : ''}>Regular / Requiere Mantenimiento</option>
              <option value="Malo / Fuera de Servicio" ${activo?.estadoFisico === 'Malo / Fuera de Servicio' ? 'selected' : ''}>Malo / Fuera de Servicio</option>
            </select>
          </div>

          <div class="form-group" style="margin: 0;">
            <label style="font-size: 0.82rem; font-weight: bold;">Ciclo de Mantenimiento:</label>
            <select id="af-input-ciclo-mantenimiento" style="width: 100%; padding: 7px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
              <option value="Trimestral" ${activo?.frecuenciaMantenimiento === 'Trimestral' ? 'selected' : ''}>Trimestral</option>
              <option value="Semestral" ${activo?.frecuenciaMantenimiento === 'Semestral' ? 'selected' : ''}>Semestral</option>
              <option value="Anual" ${activo?.frecuenciaMantenimiento === 'Anual' ? 'selected' : ''}>Anual</option>
              <option value="N/A" ${activo?.frecuenciaMantenimiento === 'N/A' ? 'selected' : ''}>No Aplica</option>
            </select>
          </div>

          <div class="form-group" style="margin: 0;">
            <label style="font-size: 0.82rem; font-weight: bold;">Próximo Mantenimiento:</label>
            <input type="date" id="af-input-prox-mantenimiento" value="${activo?.proximoMantenimiento || ''}" style="width: 100%; padding: 7px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
          </div>
        </div>

        <!-- Observaciones -->
        <div class="form-group" style="margin: 0;">
          <label style="font-size: 0.82rem; font-weight: bold;">Observaciones / Accesorios / Garantía:</label>
          <textarea id="af-input-obs" rows="2" placeholder="Detalles de accesorios incluidos, certificaciones biomédicas o números de contrato..." style="width: 100%; padding: 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">${activo?.observaciones || ''}</textarea>
        </div>

        <!-- Botones de Acción -->
        <div style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px; border-top: 1px solid var(--border-color); padding-top: 12px;">
          <button type="button" class="btn btn-secondary" id="btn-cancel-af-modal">Cancelar</button>
          <button type="submit" class="btn btn-primary" style="font-weight: bold;">
            ${isEdit ? '💾 Guardar Cambios' : '✅ Registrar Activo Fijo'}
          </button>
        </div>
      </form>
    </div>
  `;

  modal.style.display = 'flex';

  const close = () => { modal.style.display = 'none'; };
  modal.querySelector('#btn-close-af-modal').addEventListener('click', close);
  modal.querySelector('#btn-cancel-af-modal').addEventListener('click', close);

  modal.querySelector('#form-activo-fijo').addEventListener('submit', (e) => {
    e.preventDefault();
    const codigoVal = modal.querySelector('#af-input-codigo').value.trim().toUpperCase();
    if (!codigoVal) {
      alert("Por favor ingrese el código manual del activo fijo.");
      return;
    }

    // Validar unicidad del código manual si es nuevo o si cambió
    const existingCode = state.administracion_activos_fijos.find(a => 
      (a.codigoActivo === codigoVal || a.id === codigoVal) && a.id !== activoId && a.activo !== false
    );
    if (existingCode) {
      alert(`❌ Ya existe un activo fijo registrado con el código "${codigoVal}" (${existingCode.nombre}). Ingrese un código único.`);
      return;
    }

    const nombreVal = modal.querySelector('#af-input-nombre').value.trim();
    const categoriaVal = modal.querySelector('#af-input-categoria').value;
    const marcaVal = modal.querySelector('#af-input-marca').value.trim();
    const modeloVal = modal.querySelector('#af-input-modelo').value.trim();
    const serieVal = modal.querySelector('#af-input-serie').value.trim();
    const ubicacionVal = modal.querySelector('#af-input-ubicacion').value.trim();
    const responsableVal = modal.querySelector('#af-input-responsable').value.trim();
    const cargoVal = modal.querySelector('#af-input-cargo').value.trim();
    const fechaVal = modal.querySelector('#af-input-fecha').value;
    const costoVal = parseFloat(modal.querySelector('#af-input-costo').value) || 0;
    const vidaVal = parseInt(modal.querySelector('#af-input-vida').value) || 5;
    const proveedorVal = modal.querySelector('#af-input-proveedor').value.trim();
    const facturaVal = modal.querySelector('#af-input-factura').value.trim();
    const estadoVal = modal.querySelector('#af-input-estado').value;
    const cicloVal = modal.querySelector('#af-input-ciclo-mantenimiento').value;
    const proxMantVal = modal.querySelector('#af-input-prox-mantenimiento').value;
    const obsVal = modal.querySelector('#af-input-obs').value.trim();

    if (isEdit && activo) {
      // Registrar en historial si cambió de responsable o ubicación
      if (activo.responsable !== responsableVal || activo.oficinaServicio !== ubicacionVal) {
        activo.historialMovimientos = activo.historialMovimientos || [];
        activo.historialMovimientos.push({
          fecha: new Date().toISOString(),
          deResponsable: activo.responsable || 'Sin Asignar',
          aResponsable: responsableVal,
          deUbicacion: activo.oficinaServicio || 'Sin Ubicación',
          aUbicacion: ubicacionVal,
          motivo: 'Actualización en ficha de activo fijo',
          usuario: state.currentUser?.name || 'Administrador'
        });
      }

      activo.codigoActivo = codigoVal;
      activo.nombre = nombreVal;
      activo.categoria = categoriaVal;
      activo.marca = marcaVal;
      activo.modelo = modeloVal;
      activo.serie = serieVal;
      activo.oficinaServicio = ubicacionVal;
      activo.responsable = responsableVal;
      activo.cargoResponsable = cargoVal;
      activo.fechaAdquisicion = fechaVal;
      activo.valorAdquisicion = costoVal;
      activo.vidaUtilAnios = vidaVal;
      activo.proveedor = proveedorVal;
      activo.facturaCompra = facturaVal;
      activo.estadoFisico = estadoVal;
      activo.frecuenciaMantenimiento = cicloVal;
      activo.proximoMantenimiento = proxMantVal;
      activo.observaciones = obsVal;

      alert(`✅ Activo fijo "${codigoVal}" actualizado exitosamente.`);
    } else {
      const newActivo = {
        id: codigoVal,
        codigoActivo: codigoVal,
        nombre: nombreVal,
        categoria: categoriaVal,
        marca: marcaVal,
        modelo: modeloVal,
        serie: serieVal,
        oficinaServicio: ubicacionVal,
        responsable: responsableVal,
        cargoResponsable: cargoVal,
        fechaAdquisicion: fechaVal,
        valorAdquisicion: costoVal,
        vidaUtilAnios: vidaVal,
        proveedor: proveedorVal,
        facturaCompra: facturaVal,
        estadoFisico: estadoVal,
        frecuenciaMantenimiento: cicloVal,
        proximoMantenimiento: proxMantVal,
        observaciones: obsVal,
        historialMovimientos: [
          {
            fecha: new Date().toISOString(),
            deResponsable: 'Recepción / Alta',
            aResponsable: responsableVal,
            deUbicacion: 'Almacén Central',
            aUbicacion: ubicacionVal,
            motivo: 'Registro y asignación inicial de bien',
            usuario: state.currentUser?.name || 'Administrador'
          }
        ],
        activo: true
      };

      state.administracion_activos_fijos.push(newActivo);
      alert(`🎉 Activo fijo "${codigoVal} - ${nombreVal}" registrado exitosamente.`);
    }

    saveAppState(state);
    close();
    renderActivosFijosTab(mainContainer, state);
  });
}

// Modal de Traslado / Reasignación de Custodio y Ubicación
function showTrasladoActivoModal(activoId, mainContainer, state) {
  const activo = state.administracion_activos_fijos.find(a => a.id === activoId);
  if (!activo) return;

  let modal = document.getElementById('modal-traslado-af');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'modal-traslado-af';
    modal.className = 'modal-overlay';
    modal.style.cssText = 'position: fixed; inset: 0; background: rgba(0,0,0,0.85); display: flex; align-items: center; justify-content: center; z-index: 9999; backdrop-filter: blur(5px); padding: 15px;';
    document.body.appendChild(modal);
  }

  const employees = state.administracion_employees || [];
  const empOptions = employees.map(e => `<option value="${e.name}">${e.name} (${e.role || 'Personal'})</option>`).join('');

  modal.innerHTML = `
    <div class="glass-card modal-card" style="max-width: 550px; width: 100%; padding: 1.75rem; border-top: 4px solid #38bdf8; border-radius: 8px;">
      <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 1rem;">
        <div>
          <h3 style="color: #38bdf8; margin: 0; font-size: 1.15rem;">
            🔄 Reasignación de Custodio / Traslado de Activo Fijo
          </h3>
          <p style="color: var(--text-muted); font-size: 0.82rem; margin: 4px 0 0 0;">
            Activo: <strong>${activo.codigoActivo}</strong> - ${activo.nombre}
          </p>
        </div>
        <button type="button" id="btn-close-traslado-modal" style="background: none; border: none; font-size: 1.4rem; color: var(--text-muted); cursor: pointer;">&times;</button>
      </div>

      <div style="background: rgba(255,255,255,0.02); border: 1px solid var(--border-color); padding: 10px; border-radius: 6px; margin-bottom: 1rem; font-size: 0.82rem;">
        <div><strong>Custodio Actual:</strong> ${activo.responsable} (${activo.cargoResponsable || 'N/D'})</div>
        <div style="margin-top: 4px;"><strong>Ubicación Actual:</strong> 📍 ${activo.oficinaServicio}</div>
      </div>

      <form id="form-traslado-af" style="display: flex; flex-direction: column; gap: 10px;">
        <div class="form-group" style="margin: 0;">
          <label style="font-size: 0.82rem; font-weight: bold; color: #38bdf8;">Nuevo Responsable / Custodio *:</label>
          <input type="text" id="af-tras-nuevo-resp" list="list-emp-traslado" value="${activo.responsable}" required style="width: 100%; padding: 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
          <datalist id="list-emp-traslado">
            ${empOptions}
            <option value="Dr. Alejandro Morales">
            <option value="Dra. Patricia Lima">
            <option value="Licda. Elena Méndez">
            <option value="Lic. Roberto Alvarado">
            <option value="Ing. David Robles">
            <option value="Dr. Fernando Quiñónez">
          </datalist>
        </div>

        <div class="form-group" style="margin: 0;">
          <label style="font-size: 0.82rem; font-weight: bold; color: #38bdf8;">Nueva Oficina / Servicio Ubicado *:</label>
          <input type="text" id="af-tras-nueva-ubic" list="list-serv-traslado" value="${activo.oficinaServicio}" required style="width: 100%; padding: 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
          <datalist id="list-serv-traslado">
            <option value="Dirección Médica y Administrativa">
            <option value="Recepción y Caja Principal">
            <option value="Consulta Externa (Clínica 1)">
            <option value="Encamamiento Piso 2 (Habitaciones)">
            <option value="Emergencias y Sala de Observación">
            <option value="Quirófano 1 (Centro Quirúrgico)">
            <option value="Quirófano 2 (Centro Quirúrgico)">
            <option value="Unidad de Cuidados Intensivos (UCI)">
            <option value="Laboratorio Clínico y Banco de Sangre">
            <option value="Imagenología y Ultrasonido">
            <option value="Farmacia Hospitalaria y Almacén General">
            <option value="Central de Esterilización (CEyE)">
            <option value="Mantenimiento e Informática">
          </datalist>
        </div>

        <div class="form-group" style="margin: 0;">
          <label style="font-size: 0.82rem; font-weight: bold;">Motivo del Traslado / Reasignación *:</label>
          <textarea id="af-tras-motivo" rows="2" required placeholder="Indique la causa del traslado (ej. Cambio de turno, reubicación de área, renovación de equipo)..." style="width: 100%; padding: 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">Reasignación formal de custodia y traslado físico por requerimiento operativo.</textarea>
        </div>

        <div style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px;">
          <button type="button" class="btn btn-secondary" id="btn-cancel-traslado">Cancelar</button>
          <button type="submit" class="btn btn-primary" style="background: #38bdf8; color: #000; font-weight: bold; border: none;">
            🔄 Confirmar y Registrar Traslado
          </button>
        </div>
      </form>
    </div>
  `;

  modal.style.display = 'flex';

  const close = () => { modal.style.display = 'none'; };
  modal.querySelector('#btn-close-traslado-modal').addEventListener('click', close);
  modal.querySelector('#btn-cancel-traslado').addEventListener('click', close);

  modal.querySelector('#form-traslado-af').addEventListener('submit', (e) => {
    e.preventDefault();
    const newResp = modal.querySelector('#af-tras-nuevo-resp').value.trim();
    const newUbic = modal.querySelector('#af-tras-nueva-ubic').value.trim();
    const motivo = modal.querySelector('#af-tras-motivo').value.trim();

    activo.historialMovimientos = activo.historialMovimientos || [];
    activo.historialMovimientos.push({
      fecha: new Date().toISOString(),
      deResponsable: activo.responsable || 'Sin Asignar',
      aResponsable: newResp,
      deUbicacion: activo.oficinaServicio || 'Sin Ubicación',
      aUbicacion: newUbic,
      motivo,
      usuario: state.currentUser?.name || 'Administrador'
    });

    activo.responsable = newResp;
    activo.oficinaServicio = newUbic;

    saveAppState(state);
    close();
    alert(`🎉 Traslado registrado exitosamente. Custodio actual: ${newResp} | Ubicación: ${newUbic}.`);
    renderActivosFijosTab(mainContainer, state);
  });
}

// Modal para emitir Tarjeta de Responsabilidad Consolidada (por empleado o servicio)
function showResponsabilidadConsolidadaModal(mainContainer, state) {
  const activosList = (state.administracion_activos_fijos || []).filter(a => a.activo !== false);
  const responsables = [...new Set(activosList.map(a => a.responsable).filter(Boolean))];
  const ubicaciones = [...new Set(activosList.map(a => a.oficinaServicio).filter(Boolean))];

  let modal = document.getElementById('modal-consolidada-af');
  if (!modal) {
    modal = document.createElement('div');
    modal.id = 'modal-consolidada-af';
    modal.className = 'modal-overlay';
    modal.style.cssText = 'position: fixed; inset: 0; background: rgba(0,0,0,0.85); display: flex; align-items: center; justify-content: center; z-index: 9999; backdrop-filter: blur(5px); padding: 15px;';
    document.body.appendChild(modal);
  }

  modal.innerHTML = `
    <div class="glass-card modal-card" style="max-width: 520px; width: 100%; padding: 1.75rem; border-top: 4px solid var(--accent-primary); border-radius: 8px;">
      <div style="display: flex; justify-content: space-between; align-items: flex-start; margin-bottom: 1rem;">
        <div>
          <h3 style="color: var(--accent-primary); margin: 0; font-size: 1.15rem;">
            📄 Generar Tarjeta de Responsabilidad Consolidada
          </h3>
          <p style="color: var(--text-muted); font-size: 0.82rem; margin: 4px 0 0 0;">
            Seleccione si desea agrupar por Custodio (Persona) o por Oficina/Servicio.
          </p>
        </div>
        <button type="button" id="btn-close-cons-modal" style="background: none; border: none; font-size: 1.4rem; color: var(--text-muted); cursor: pointer;">&times;</button>
      </div>

      <form id="form-consolidada-af" style="display: flex; flex-direction: column; gap: 12px;">
        <div class="form-group" style="margin: 0;">
          <label style="font-size: 0.82rem; font-weight: bold;">Criterio de Agrupación:</label>
          <select id="cons-criterio" style="width: 100%; padding: 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
            <option value="responsable">👤 Por Custodio / Empleado Responsable</option>
            <option value="servicio">📍 Por Oficina / Servicio Hospitalario</option>
          </select>
        </div>

        <div class="form-group" id="group-select-resp" style="margin: 0;">
          <label style="font-size: 0.82rem; font-weight: bold;">Seleccione Custodio Responsable:</label>
          <select id="cons-select-responsable" style="width: 100%; padding: 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
            ${responsables.map(r => {
              const count = activosList.filter(a => a.responsable === r).length;
              return `<option value="${r}">${r} (${count} activos asignados)</option>`;
            }).join('')}
          </select>
        </div>

        <div class="form-group" id="group-select-serv" style="margin: 0; display: none;">
          <label style="font-size: 0.82rem; font-weight: bold;">Seleccione Oficina / Servicio:</label>
          <select id="cons-select-servicio" style="width: 100%; padding: 8px; border-radius: 4px; border: 1px solid var(--border-color); background: var(--bg-card); color: var(--text-primary); font-size: 0.85rem;">
            ${ubicaciones.map(u => {
              const count = activosList.filter(a => a.oficinaServicio === u).length;
              return `<option value="${u}">${u} (${count} activos)</option>`;
            }).join('')}
          </select>
        </div>

        <div style="display: flex; justify-content: flex-end; gap: 8px; margin-top: 10px;">
          <button type="button" class="btn btn-secondary" id="btn-cancel-cons">Cancelar</button>
          <button type="submit" class="btn btn-primary" style="font-weight: bold;">
            🖨️ Imprimir Tarjeta de Responsabilidad
          </button>
        </div>
      </form>
    </div>
  `;

  modal.style.display = 'flex';

  const close = () => { modal.style.display = 'none'; };
  modal.querySelector('#btn-close-cons-modal').addEventListener('click', close);
  modal.querySelector('#btn-cancel-cons').addEventListener('click', close);

  const critSelect = modal.querySelector('#cons-criterio');
  const grpResp = modal.querySelector('#group-select-resp');
  const grpServ = modal.querySelector('#group-select-serv');

  critSelect.addEventListener('change', () => {
    if (critSelect.value === 'responsable') {
      grpResp.style.display = 'block';
      grpServ.style.display = 'none';
    } else {
      grpResp.style.display = 'none';
      grpServ.style.display = 'block';
    }
  });

  modal.querySelector('#form-consolidada-af').addEventListener('submit', (e) => {
    e.preventDefault();
    if (critSelect.value === 'responsable') {
      const respName = modal.querySelector('#cons-select-responsable').value;
      const filtered = activosList.filter(a => a.responsable === respName);
      printTarjetaResponsabilidadConsolidada(respName, 'Todas las ubicaciones asignadas', filtered, state.clinicInfo);
    } else {
      const servName = modal.querySelector('#cons-select-servicio').value;
      const filtered = activosList.filter(a => a.oficinaServicio === servName);
      printTarjetaResponsabilidadConsolidada('Jefatura / Personal del Servicio', servName, filtered, state.clinicInfo);
    }
    close();
  });
}

// =========================================================================
// 🖨️ GENERADORES DE REPORTES Y TARJETAS DE RESPONSABILIDAD (ACTIVOS FIJOS)
// =========================================================================

// 1. Tarjeta de Responsabilidad Individual (HMM-ADM-TAR-01)
export function printTarjetaResponsabilidadIndividual(activo, clinic = {}) {
  const dep = calculateDepreciationAndBookValue(activo);
  const w = window.open('', '_blank');
  if (!w) {
    alert("Por favor habilite las ventanas emergentes en su navegador para imprimir.");
    return;
  }

  w.document.write(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8">
      <title>Tarjeta de Responsabilidad de Activo Fijo - ${activo.codigoActivo}</title>
      <style>
        body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; color: #111; margin: 30px; line-height: 1.4; }
        .header-table { width: 100%; border-bottom: 2px solid #1e3a8a; padding-bottom: 10px; margin-bottom: 15px; }
        .title-box { text-align: center; background: #f8fafc; border: 1px solid #cbd5e1; padding: 10px; border-radius: 4px; margin-bottom: 15px; }
        .title-box h2 { margin: 0; font-size: 1.2rem; color: #1e3a8a; text-transform: uppercase; }
        .doc-code { font-size: 0.8rem; font-weight: bold; color: #64748b; margin-top: 3px; }
        .data-table { width: 100%; border-collapse: collapse; margin-bottom: 15px; font-size: 0.85rem; }
        .data-table th, .data-table td { border: 1px solid #cbd5e1; padding: 7px 10px; text-align: left; }
        .data-table th { background: #f1f5f9; font-weight: bold; width: 30%; }
        .legal-clause { background: #fffbeb; border: 1px solid #fef3c7; border-left: 4px solid #f59e0b; padding: 10px 14px; font-size: 0.8rem; text-align: justify; margin: 15px 0; color: #92400e; border-radius: 3px; }
        .signatures { display: flex; justify-content: space-between; margin-top: 50px; padding: 0 20px; }
        .sig-box { text-align: center; width: 28%; }
        .sig-line { border-top: 1px solid #111; margin-bottom: 5px; }
        @media print { .no-print { display: none; } }
      </style>
    </head>
    <body>
      <table class="header-table">
        <tr>
          <td>
            <h1 style="margin: 0; font-size: 1.25rem; color: #1e3a8a;">${clinic.name || 'HOSPITAL PRIVADO MULTIMÉDICA SAYAXCHÉ'}</h1>
            <div style="font-size: 0.82rem; color: #64748b;">Departamento de Administración, Contabilidad y Control Patrimonial</div>
          </td>
          <td style="text-align: right; font-size: 0.8rem; color: #334155;">
            📍 Sayaxché, Petén, Guatemala<br>
            📞 PBX: 2200-0000 | ✉️ administracion@lugamed.gt
          </td>
        </tr>
      </table>

      <div class="title-box">
        <h2>Ficha de Asignación y Tarjeta de Responsabilidad de Activo Fijo</h2>
        <div class="doc-code">CÓDIGO DOCUMENTAL: HMM-ADM-TAR-01 (VERSIÓN 5.0) | SISTEMA LUGAMED</div>
      </div>

      <table class="data-table">
        <tr>
          <th>Código del Activo (Manual):</th>
          <td style="font-family: monospace; font-size: 1rem; font-weight: bold; color: #1e3a8a;">${activo.codigoActivo || activo.id}</td>
        </tr>
        <tr>
          <th>Descripción / Nombre del Bien:</th>
          <td><strong>${activo.nombre}</strong></td>
        </tr>
        <tr>
          <th>Categoría Patrimonial:</th>
          <td>${activo.categoria || 'Equipo General'}</td>
        </tr>
        <tr>
          <th>Marca / Modelo / Serie:</th>
          <td>${activo.marca || 'N/D'} / ${activo.modelo || 'N/D'} / <span style="font-family: monospace; font-weight: bold;">${activo.serie || 'N/D'}</span></td>
        </tr>
        <tr>
          <th>Oficina / Servicio Ubicado:</th>
          <td style="font-weight: bold; color: #0284c7;">📍 ${activo.oficinaServicio || 'Almacén Central'}</td>
        </tr>
        <tr>
          <th>Custodio / Responsable Asignado:</th>
          <td><strong>${activo.responsable}</strong> ${activo.cargoResponsable ? `(${activo.cargoResponsable})` : ''}</td>
        </tr>
        <tr>
          <th>Fecha y Factura de Compra:</th>
          <td>${activo.fechaAdquisicion || 'N/D'} | Fac: ${activo.facturaCompra || 'N/D'} (Prov: ${activo.proveedor || 'N/D'})</td>
        </tr>
        <tr>
          <th>Valor Histórico de Adquisición:</th>
          <td><strong>Q ${dep.costo.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</strong></td>
        </tr>
        <tr>
          <th>Depreciación Acumulada / Libros:</th>
          <td>Depreciado: <strong>Q ${dep.depreciacionAcumulada.toLocaleString('es-GT', { minimumFractionDigits: 2 })}</strong> (-${dep.porcentajeDepreciado}%) | Valor Neto en Libros: <strong style="color: #16a34a;">Q ${dep.valorEnLibros.toLocaleString('es-GT', { minimumFractionDigits: 2 })}</strong></td>
        </tr>
        <tr>
          <th>Estado Físico y Mantenimiento:</th>
          <td><strong>${activo.estadoFisico || 'Operativo'}</strong> | Calibración: ${activo.frecuenciaMantenimiento || 'N/A'} (Próx: ${activo.proximoMantenimiento || 'N/D'})</td>
        </tr>
        <tr>
          <th>Observaciones y Accesorios:</th>
          <td>${activo.observaciones || 'Ninguna'}</td>
        </tr>
      </table>

      <div class="legal-clause">
        <strong>CLÁUSULA DE RESPONSABILIDAD Y CUSTODIA PATRIMONIAL:</strong><br>
        El firmante abajo consignado declara recibir formalmente bajo su custodia, guarda y conservación el activo fijo anteriormente detallado, el cual es propiedad exclusiva del Hospital Privado Multimédica Sayaxché. Se compromete a destinarlo únicamente a las labores institucionales asignadas, mantenerlo en óptimas condiciones de funcionamiento, reportar de inmediato cualquier desperfecto o mantenimiento preventivo, y responder ante cualquier extravío o daño derivado de negligencia o mal uso según el reglamento interno de trabajo.
      </div>

      <div class="signatures">
        <div class="sig-box">
          <div class="sig-line"></div>
          <strong style="font-size: 0.82rem;">${activo.responsable}</strong><br>
          <span style="font-size: 0.75rem; color: #555;">Custodio Responsable<br>Firma y DPI</span>
        </div>
        <div class="sig-box">
          <div class="sig-line"></div>
          <strong style="font-size: 0.82rem;">Encargado de Activos Fijos</strong><br>
          <span style="font-size: 0.75rem; color: #555;">Control Patrimonial<br>Hospital Multimédica</span>
        </div>
        <div class="sig-box">
          <div class="sig-line"></div>
          <strong style="font-size: 0.82rem;">Gerencia Administrativa</strong><br>
          <span style="font-size: 0.75rem; color: #555;">Visto Bueno y Autorización<br>Dirección General</span>
        </div>
      </div>

      <div class="no-print" style="text-align: center; margin-top: 35px;">
        <button onclick="window.print()" style="padding: 10px 22px; font-size: 1rem; background: #1e3a8a; color: white; border: none; border-radius: 4px; cursor: pointer; font-weight: bold;">
          🖨️ Imprimir Tarjeta de Responsabilidad
        </button>
      </div>
      <script>window.onload = function(){ window.print(); };</script>
    </body>
    </html>
  `);
  w.document.close();
}

// 2. Tarjeta de Responsabilidad Consolidada (Grupo de Activos por Custodio o Servicio)
export function printTarjetaResponsabilidadConsolidada(responsableName, locationName, activosList, clinic = {}) {
  const w = window.open('', '_blank');
  if (!w) {
    alert("Por favor habilite las ventanas emergentes en su navegador para imprimir.");
    return;
  }

  let totalCosto = 0;
  let totalLibros = 0;

  const rows = activosList.map((a, idx) => {
    const dep = calculateDepreciationAndBookValue(a);
    totalCosto += dep.costo;
    totalLibros += dep.valorEnLibros;

    return `
      <tr>
        <td style="text-align: center; font-weight: bold;">${idx + 1}</td>
        <td style="font-family: monospace; font-weight: bold; color: #1e3a8a;">${a.codigoActivo || a.id}</td>
        <td>
          <strong>${a.nombre}</strong><br>
          <span style="font-size: 0.72rem; color: #555;">${a.marca || ''} ${a.modelo ? `Mod: ${a.modelo}` : ''} ${a.serie ? `S/N: ${a.serie}` : ''}</span>
        </td>
        <td>${a.oficinaServicio || locationName}</td>
        <td>${a.estadoFisico || 'Operativo'}</td>
        <td style="text-align: right;">Q ${dep.costo.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
        <td style="text-align: right; font-weight: bold; color: #16a34a;">Q ${dep.valorEnLibros.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
      </tr>
    `;
  }).join('');

  w.document.write(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8">
      <title>Tarjeta Consolidada de Responsabilidad Patrimonial</title>
      <style>
        body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; color: #111; margin: 25px; font-size: 0.85rem; line-height: 1.35; }
        .header-table { width: 100%; border-bottom: 2px solid #1e3a8a; padding-bottom: 8px; margin-bottom: 12px; }
        .title-box { text-align: center; background: #f8fafc; border: 1px solid #cbd5e1; padding: 8px; border-radius: 4px; margin-bottom: 12px; }
        .title-box h2 { margin: 0; font-size: 1.15rem; color: #1e3a8a; text-transform: uppercase; }
        table.inventory-table { width: 100%; border-collapse: collapse; margin-bottom: 12px; font-size: 0.8rem; }
        table.inventory-table th, table.inventory-table td { border: 1px solid #cbd5e1; padding: 6px 8px; text-align: left; }
        table.inventory-table th { background: #f1f5f9; font-weight: bold; }
        .total-row td { background: #f8fafc; font-weight: bold; border-top: 2px solid #334155; }
        .legal-box { background: #fffbeb; border: 1px solid #fef3c7; border-left: 4px solid #f59e0b; padding: 8px 12px; font-size: 0.78rem; text-align: justify; margin: 12px 0; color: #92400e; }
        .signatures { display: flex; justify-content: space-between; margin-top: 45px; padding: 0 30px; }
        .sig-box { text-align: center; width: 35%; }
        .sig-line { border-top: 1px solid #111; margin-bottom: 4px; }
        @media print { .no-print { display: none; } }
      </style>
    </head>
    <body>
      <table class="header-table">
        <tr>
          <td>
            <h1 style="margin: 0; font-size: 1.2rem; color: #1e3a8a;">${clinic.name || 'HOSPITAL PRIVADO MULTIMÉDICA SAYAXCHÉ'}</h1>
            <div style="font-size: 0.8rem; color: #64748b;">Control de Activos Fijos y Tarjeta de Custodia Colectiva</div>
          </td>
          <td style="text-align: right; font-size: 0.78rem; color: #334155;">
            Sayaxché, Petén, Guatemala<br>Fecha: ${new Date().toLocaleDateString('es-GT')}
          </td>
        </tr>
      </table>

      <div class="title-box">
        <h2>Tarjeta de Responsabilidad y Custodia Patrimonial Colectiva</h2>
        <div style="font-size: 0.8rem; color: #64748b;">HMM-ADM-TAR-01 (CONSOLIDADA) | SISTEMA LUGAMED</div>
      </div>

      <div style="display: grid; grid-template-columns: 1fr 1fr; gap: 10px; margin-bottom: 12px; font-size: 0.85rem; background: #f8fafc; padding: 8px 12px; border-radius: 4px; border: 1px solid #e2e8f0;">
        <div><strong>Custodio Responsable:</strong> ${responsableName}</div>
        <div><strong>Oficina / Servicio:</strong> ${locationName}</div>
        <div><strong>Total de Bienes Asignados:</strong> ${activosList.length} ítems</div>
        <div><strong>Fecha de Emisión:</strong> ${new Date().toLocaleString('es-GT')}</div>
      </div>

      <table class="inventory-table">
        <thead>
          <tr>
            <th style="width: 25px; text-align: center;">No.</th>
            <th>Código Manual</th>
            <th>Descripción del Activo</th>
            <th>Ubicación</th>
            <th>Estado</th>
            <th style="text-align: right;">Costo Adquisición</th>
            <th style="text-align: right;">Valor en Libros</th>
          </tr>
        </thead>
        <tbody>
          ${rows}
          <tr class="total-row">
            <td colspan="5" style="text-align: right;">TOTAL GENERAL ASIGNADO:</td>
            <td style="text-align: right;">Q ${totalCosto.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
            <td style="text-align: right; color: #16a34a;">Q ${totalLibros.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
          </tr>
        </tbody>
      </table>

      <div class="legal-box">
        <strong>COMPROMISO DE CUSTODIA Y BUEN USO:</strong> Por medio de la presente, el responsable firma de recibido conforme de los ${activosList.length} activos fijos detallados anteriormente, asumiendo la guarda, cuidado y correcta utilización institucional de cada bien, obligándose a responder por los mismos hasta la entrega formal o descargo debidamente autorizado.
      </div>

      <div class="signatures">
        <div class="sig-box">
          <div class="sig-line"></div>
          <strong>${responsableName}</strong><br>
          <span style="font-size: 0.75rem; color: #555;">Firma del Custodio Responsable</span>
        </div>
        <div class="sig-box">
          <div class="sig-line"></div>
          <strong>Encargado de Activos Fijos y Gerencia</strong><br>
          <span style="font-size: 0.75rem; color: #555;">Firma y Sello de Autorización</span>
        </div>
      </div>

      <div class="no-print" style="text-align: center; margin-top: 30px;">
        <button onclick="window.print()" style="padding: 8px 20px; font-size: 0.95rem; background: #1e3a8a; color: white; border: none; border-radius: 4px; cursor: pointer; font-weight: bold;">
          🖨️ Imprimir Tarjeta Consolidada
        </button>
      </div>
      <script>window.onload = function(){ window.print(); };</script>
    </body>
    </html>
  `);
  w.document.close();
}

// 3. Reporte General de Inventario de Activos Fijos
export function printReporteGeneralActivosFijos(activosList, filters = {}, clinic = {}) {
  const w = window.open('', '_blank');
  if (!w) {
    alert("Por favor habilite las ventanas emergentes en su navegador para imprimir.");
    return;
  }

  let totalCosto = 0;
  let totalDep = 0;
  let totalLibros = 0;

  const rows = activosList.map((a, idx) => {
    const dep = calculateDepreciationAndBookValue(a);
    totalCosto += dep.costo;
    totalDep += dep.depreciacionAcumulada;
    totalLibros += dep.valorEnLibros;

    return `
      <tr>
        <td style="text-align: center;">${idx + 1}</td>
        <td style="font-family: monospace; font-weight: bold; color: #1e3a8a;">${a.codigoActivo || a.id}</td>
        <td>
          <strong>${a.nombre}</strong><br>
          <span style="font-size: 0.7rem; color: #555;">${a.marca || ''} ${a.modelo ? `Mod: ${a.modelo}` : ''} ${a.serie ? `S/N: ${a.serie}` : ''}</span>
        </td>
        <td>${a.categoria || ''}</td>
        <td>${a.oficinaServicio || ''}</td>
        <td>${a.responsable || ''}</td>
        <td style="text-align: center;">${a.fechaAdquisicion || ''}</td>
        <td style="text-align: right;">Q ${dep.costo.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
        <td style="text-align: right; color: #dc2626;">Q ${dep.depreciacionAcumulada.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
        <td style="text-align: right; font-weight: bold; color: #16a34a;">Q ${dep.valorEnLibros.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
        <td style="text-align: center; font-size: 0.75rem;">${a.estadoFisico || 'Operativo'}</td>
      </tr>
    `;
  }).join('');

  w.document.write(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8">
      <title>Reporte General de Inventario de Activos Fijos</title>
      <style>
        body { font-family: 'Helvetica Neue', Helvetica, Arial, sans-serif; color: #111; margin: 25px; font-size: 0.8rem; line-height: 1.35; }
        .header-table { width: 100%; border-bottom: 2px solid #1e3a8a; padding-bottom: 8px; margin-bottom: 12px; }
        .title-box { text-align: center; background: #f8fafc; border: 1px solid #cbd5e1; padding: 8px; border-radius: 4px; margin-bottom: 12px; }
        .title-box h2 { margin: 0; font-size: 1.2rem; color: #1e3a8a; text-transform: uppercase; }
        .summary-kpis { display: flex; justify-content: space-around; background: #f1f5f9; border: 1px solid #cbd5e1; padding: 8px; border-radius: 4px; margin-bottom: 12px; font-size: 0.82rem; }
        table.inventory-table { width: 100%; border-collapse: collapse; font-size: 0.75rem; margin-bottom: 15px; }
        table.inventory-table th, table.inventory-table td { border: 1px solid #cbd5e1; padding: 5px 6px; text-align: left; }
        table.inventory-table th { background: #e2e8f0; font-weight: bold; color: #1e293b; }
        .total-row td { background: #f8fafc; font-weight: bold; border-top: 2px solid #334155; }
        .signatures { display: flex; justify-content: space-between; margin-top: 45px; padding: 0 30px; }
        .sig-box { text-align: center; width: 28%; }
        .sig-line { border-top: 1px solid #111; margin-bottom: 4px; }
        @media print { .no-print { display: none; } }
      </style>
    </head>
    <body>
      <table class="header-table">
        <tr>
          <td>
            <h1 style="margin: 0; font-size: 1.2rem; color: #1e3a8a;">${clinic.name || 'HOSPITAL PRIVADO MULTIMÉDICA SAYAXCHÉ'}</h1>
            <div style="font-size: 0.8rem; color: #64748b;">Departamento de Contabilidad y Control Patrimonial</div>
          </td>
          <td style="text-align: right; font-size: 0.78rem; color: #334155;">
            📍 Sayaxché, Petén, Guatemala<br>
            Fecha de Generación: ${new Date().toLocaleString('es-GT')}
          </td>
        </tr>
      </table>

      <div class="title-box">
        <h2>Informe Consolidado de Inventario de Activos Fijos</h2>
        <div style="font-size: 0.78rem; color: #64748b;">REPORTE CONTABLE Y AUDITORÍA PATRIMONIAL | SISTEMA LUGAMED</div>
      </div>

      <div class="summary-kpis">
        <div><strong>Total Activos:</strong> ${activosList.length}</div>
        <div><strong>Valor Histórico Adquisición:</strong> Q ${totalCosto.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
        <div><strong>Depreciación Acumulada:</strong> Q ${totalDep.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</div>
        <div><strong>Valor Neto en Libros:</strong> <span style="color: #16a34a; font-weight: bold;">Q ${totalLibros.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</span></div>
      </div>

      <table class="inventory-table">
        <thead>
          <tr>
            <th style="width: 20px; text-align: center;">No.</th>
            <th>Código</th>
            <th>Descripción / Marca / Serie</th>
            <th>Categoría</th>
            <th>Ubicación</th>
            <th>Custodio</th>
            <th style="text-align: center;">Fecha Adq.</th>
            <th style="text-align: right;">Costo (Q)</th>
            <th style="text-align: right;">Depreciación</th>
            <th style="text-align: right;">Valor Libros</th>
            <th style="text-align: center;">Estado</th>
          </tr>
        </thead>
        <tbody>
          ${rows}
          <tr class="total-row">
            <td colspan="7" style="text-align: right;">TOTALES DEL PATRIMONIO:</td>
            <td style="text-align: right;">Q ${totalCosto.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
            <td style="text-align: right; color: #dc2626;">Q ${totalDep.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
            <td style="text-align: right; color: #16a34a;">Q ${totalLibros.toLocaleString('es-GT', { minimumFractionDigits: 2, maximumFractionDigits: 2 })}</td>
            <td></td>
          </tr>
        </tbody>
      </table>

      <div class="signatures">
        <div class="sig-box">
          <div class="sig-line"></div>
          <strong>Encargado de Activos Fijos</strong><br>
          <span style="font-size: 0.72rem; color: #555;">Inventario Físico</span>
        </div>
        <div class="sig-box">
          <div class="sig-line"></div>
          <strong>Contador General</strong><br>
          <span style="font-size: 0.72rem; color: #555;">Revisión y Depreciaciones</span>
        </div>
        <div class="sig-box">
          <div class="sig-line"></div>
          <strong>Gerencia Administrativa</strong><br>
          <span style="font-size: 0.72rem; color: #555;">Auditoría y Aprobación</span>
        </div>
      </div>

      <div class="no-print" style="text-align: center; margin-top: 30px;">
        <button onclick="window.print()" style="padding: 8px 20px; font-size: 0.95rem; background: #1e3a8a; color: white; border: none; border-radius: 4px; cursor: pointer; font-weight: bold;">
          🖨️ Imprimir Reporte de Inventario
        </button>
      </div>
      <script>window.onload = function(){ window.print(); };</script>
    </body>
    </html>
  `);
  w.document.close();
}

// 4. Etiqueta / Viñeta Adhesiva de Identificación Física de Activo Fijo
export function printEtiquetaActivoFijo(activo, clinic = {}) {
  const w = window.open('', '_blank');
  if (!w) {
    alert("Por favor habilite las ventanas emergentes en su navegador para imprimir.");
    return;
  }

  w.document.write(`
    <!DOCTYPE html>
    <html lang="es">
    <head>
      <meta charset="UTF-8">
      <title>Etiqueta de Activo Fijo - ${activo.codigoActivo}</title>
      <style>
        @page { size: 60mm 35mm; margin: 0; }
        body { font-family: 'Courier New', monospace; font-size: 9px; margin: 3px; padding: 4px; border: 1.5px solid #000; border-radius: 4px; color: #000; }
        .hdr { font-weight: bold; font-size: 10px; border-bottom: 1px solid #000; text-align: center; padding-bottom: 2px; margin-bottom: 3px; text-transform: uppercase; }
        .barcode { text-align: center; font-size: 14px; letter-spacing: 2px; font-weight: bold; margin-top: 4px; }
        .code-display { font-size: 12px; font-weight: bold; text-align: center; margin-top: 1px; color: #000; }
      </style>
    </head>
    <body>
      <div class="hdr">MULTIMÉDICA SAYAXCHÉ</div>
      <div><strong>ACTIVO:</strong> ${activo.nombre.slice(0, 30)}</div>
      <div><strong>SERIE:</strong> ${activo.serie || 'N/D'} | <strong>MARCA:</strong> ${activo.marca || 'N/D'}</div>
      <div><strong>UBIC:</strong> ${activo.oficinaServicio.slice(0, 24)}</div>
      <div><strong>CUSTODIO:</strong> ${activo.responsable.slice(0, 24)}</div>
      <div class="barcode">||| | |||| | || |||| | |||</div>
      <div class="code-display">${activo.codigoActivo || activo.id}</div>
      <script>window.onload = function(){ window.print(); };</script>
    </body>
    </html>
  `);
  w.document.close();
}

