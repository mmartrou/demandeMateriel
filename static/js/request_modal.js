// Logique de la modale d'édition de demande (partagée par requests, calendar, mes_tps,
// planning_editor). Les valeurs fournies par Flask viennent de window.APP_CONFIG,
// déclaré dans templates/base.html.
// --- Shared state (shared with host page via window) ---
window.allRequests = window.allRequests || [];
window.modifiedRequests = window.modifiedRequests || new Map();

let originalRequestData = {};
let currentRelatedList = []; // demandes liées (même enseignant + même nom), dans le délai de dépôt, hors la demande en cours d'édition

function autoResize(el) {
    el.style.height = 'auto';
    el.style.height = el.scrollHeight + 'px';
}

// Jinja2-injected role context
const isTeacherMode = window.APP_CONFIG.userMode === 'teacher';
const myTeacherId = window.APP_CONFIG.myTeacherId;

// Nombre de jours ouvrés requis avant une demande (configurable dans /admin/working-days)
// Valeur par défaut en attendant la réponse de l'API.
window.deadlineWorkingDays = window.deadlineWorkingDays || 2;
if (!window._deadlineWorkingDaysFetched) {
    window._deadlineWorkingDaysFetched = true;
    fetch('/api/deadline-config')
        .then(r => r.json())
        .then(data => {
            if (data && Number.isFinite(data.deadline_working_days)) {
                window.deadlineWorkingDays = data.deadline_working_days;
            }
        })
        .catch(() => {}); // garde la valeur par défaut (2) en cas d'échec
}

// --- Utilities ---
function escapeHtml(value) {
    return String(value ?? '')
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#39;');
}

function sanitizeImageUrl(url) {
    const value = String(url ?? '').trim();
    if (!value) return '';
    if (value.startsWith('http://') || value.startsWith('https://') || value.startsWith('/static/')) return value;
    return '';
}

// --- Durée personnalisée (générée depuis la base de données) ---
const DUREES_PAR_NIVEAU = window.APP_CONFIG.dureesParNiveau;
function dureeParNiveau(niveau) { return DUREES_PAR_NIVEAU[niveau] || 85; }
// Nombre de groupes par défaut selon le niveau (réglé dans /admin/niveaux)
function groupesParNiveau(niveau) {
    const g = window.APP_CONFIG.groupesParNiveau[niveau];
    return g === undefined ? 1 : g;
}
// Parse le nombre de groupes en préservant 0 comme valeur valide (contrairement à `parseInt(x) || 1`)
function parseGroupCount(value) {
    const n = parseInt(value, 10);
    return Number.isFinite(n) && n >= 0 ? n : 1;
}
function setCustomDurationInputs(prefix, minutes) {
    document.getElementById(prefix + '_h').value = Math.floor(minutes / 60);
    document.getElementById(prefix + '_m').value = minutes % 60;
}
function getCustomDurationValue(prefix) {
    const niveau = document.getElementById('editClassName').value;
    const h = parseInt(document.getElementById(prefix + '_h').value) || 0;
    const m = parseInt(document.getElementById(prefix + '_m').value) || 0;
    const minutes = h * 60 + m;
    // On ne renvoie une durée personnalisée que si elle diffère de la durée par défaut du niveau
    return (minutes !== dureeParNiveau(niveau)) ? minutes : null;
}
document.addEventListener('DOMContentLoaded', function() {
    document.getElementById('editClassName').addEventListener('change', function() {
        setCustomDurationInputs('editCustomDuration', dureeParNiveau(this.value));
        const qtyField = document.getElementById('editQuantity');
        if (qtyField) qtyField.value = groupesParNiveau(this.value);
        // Les TP de la base sont classés par niveau : la liste doit suivre le niveau choisi.
        const teacherField = document.getElementById('editTeacher');
        if (teacherField) loadDraftTpOptions(teacherField.value, this.value);
        refreshReplacedTpPicker();
    });
    document.getElementById('editDate').addEventListener('change', updateBulkEditAvailability);
    document.getElementById('editAllRelated').addEventListener('change', toggleAllRelatedCheckboxes);
});

function libelleEcartJours(ecart) {
    if (ecart === 0) return 'le même jour';
    if (ecart === 1) return 'le lendemain';
    if (ecart > 1) return `${ecart} jours après`;
    if (ecart <= -1) return `${-ecart} jours avant`;
}

// Construit la liste à cocher des demandes liées, une case par TP (voir currentRelatedList).
function renderRelatedRequestsList() {
    const listEl = document.getElementById('relatedRequestsList');
    if (!listEl) return;
    listEl.innerHTML = '';
    const sorted = [...currentRelatedList].sort((a, b) =>
        (a.request_date || '').localeCompare(b.request_date || '')
        || (parseHoraireToMinutes(a.horaire) ?? 9999) - (parseHoraireToMinutes(b.horaire) ?? 9999)
    );
    const dateDemande = document.getElementById('editDate').value;
    sorted.forEach(r => {
        const ymd = formatDateToYMD(r.request_date);
        const ecartJoursDemandeEtDemandeLiee = Math.round((new Date(ymd) - new Date(dateDemande)) / 86400000); // 24 x 60 x 60 x 1000 = 86 400 000 (nombre de ms dans un jour)
        const dateLabel = ymd ? ymd.split('-').reverse().join('/') : (r.request_date || '');
        const horaireLabel = r.horaire ? ` — ${r.horaire}` : '';
        const wrapper = document.createElement('div');
        wrapper.className = 'form-check';
        wrapper.innerHTML = `
            <input class="form-check-input related-request-checkbox" type="checkbox" value="${r.id}" id="relatedReq${r.id}">
            <label class="form-check-label" for="relatedReq${r.id}">${escapeHtml(`${dateLabel}${horaireLabel} (${libelleEcartJours(ecartJoursDemandeEtDemandeLiee)})`)}</label>
        `;
        listEl.appendChild(wrapper);
    });
    listEl.querySelectorAll('.related-request-checkbox').forEach(cb => {
        cb.addEventListener('change', syncMasterRelatedCheckbox);
    });
}

// Coche/décoche toutes les demandes liées quand on (dé)coche la case principale.
function toggleAllRelatedCheckboxes() {
    const master = document.getElementById('editAllRelated');
    if (!master) return;
    document.querySelectorAll('.related-request-checkbox:not(:disabled)').forEach(cb => { cb.checked = master.checked; });
}

// Reflète l'état des cases individuelles sur la case principale (cochée/indéterminée/décochée).
function syncMasterRelatedCheckbox() {
    const master = document.getElementById('editAllRelated');
    if (!master) return;
    const children = Array.from(document.querySelectorAll('.related-request-checkbox'));
    const checkedCount = children.filter(cb => cb.checked).length;
    master.checked = children.length > 0 && checkedCount === children.length;
    master.indeterminate = checkedCount > 0 && checkedCount < children.length;
}

// Un changement de date ne doit jamais s'appliquer aux autres demandes liées (ex: un TP reporté
// à un autre jour ne concerne que ce TP) : on désactive la sélection des demandes liées dès
// que la date diffère de la date d'origine.
function updateBulkEditAvailability() {
    const relatedInfo = document.getElementById('relatedRequestsInfo');
    const bulkCb = document.getElementById('editAllRelated');
    const dateField = document.getElementById('editDate');
    const listEl = document.getElementById('relatedRequestsList');
    if (!relatedInfo || !bulkCb || !dateField) return;

    const dateChanged = dateField.value !== (originalRequestData.request_date || '');
    const requestName = document.getElementById('editRequestId')?.getAttribute('data-request-name') || '';
    const childCheckboxes = listEl ? listEl.querySelectorAll('.related-request-checkbox') : [];

    if (currentRelatedList.length > 0 && dateChanged) {
        childCheckboxes.forEach(cb => { cb.checked = false; cb.disabled = true; });
        bulkCb.checked = false; bulkCb.disabled = true; bulkCb.indeterminate = false;
        relatedInfo.textContent = `La date a été modifiée : ce changement ne s'appliquera qu'à ce TP, pas aux ${currentRelatedList.length} demande(s) liée(s) (même enseignant + même nom "${requestName}").`;
        relatedInfo.className = 'text-warning fw-bold';
    } else if (currentRelatedList.length > 0) {
        childCheckboxes.forEach(cb => { cb.disabled = false; });
        bulkCb.disabled = false;
        relatedInfo.textContent = `${currentRelatedList.length} demande(s) liée(s) disponible(s) dans le délai de dépôt (même enseignant + même nom "${requestName}"). Cochez celles à modifier aussi.`;
        relatedInfo.className = 'text-info fw-bold';
    } else {
        bulkCb.checked = false; bulkCb.disabled = true; bulkCb.indeterminate = false;
        relatedInfo.textContent = 'Aucune autre demande liée dans le délai de dépôt. Seule cette demande sera modifiée.';
        relatedInfo.className = 'text-muted';
    }
}

function formatDateToYMD(dateString) {
    if (!dateString) return '';
    const date = new Date(dateString);
    if (isNaN(date)) return '';
    return date.toISOString().slice(0, 10);
}

function generateDiffDisplay(originalText, newText) {
    const safeOrig = escapeHtml(originalText ?? '');
    const safeNew  = escapeHtml(newText ?? '');
    if (safeOrig === safeNew) return safeNew;

    const origWords = safeOrig.split(/(\s+)/);
    const newWords  = safeNew.split(/(\s+)/);
    let result = '', i = 0, j = 0;

    while (i < origWords.length || j < newWords.length) {
        if (i >= origWords.length) {
            while (j < newWords.length) {
                result += newWords[j].trim() ? `<span class="text-addition">${newWords[j]}</span>` : newWords[j];
                j++;
            }
        } else if (j >= newWords.length) {
            while (i < origWords.length) {
                result += origWords[i].trim() ? `<span class="text-deletion">${origWords[i]}</span>` : origWords[i];
                i++;
            }
        } else if (origWords[i] === newWords[j]) {
            result += origWords[i]; i++; j++;
        } else {
            let foundInNew = -1, foundInOrig = -1;
            for (let k = j + 1; k < Math.min(newWords.length, j + 5); k++) {
                if (origWords[i] === newWords[k]) { foundInNew = k; break; }
            }
            for (let k = i + 1; k < Math.min(origWords.length, i + 5); k++) {
                if (newWords[j] === origWords[k]) { foundInOrig = k; break; }
            }
            if (foundInNew !== -1 && (foundInOrig === -1 || foundInNew - j < foundInOrig - i)) {
                for (let k = j; k < foundInNew; k++) {
                    result += newWords[k].trim() ? `<span class="text-addition">${newWords[k]}</span>` : newWords[k];
                }
                result += origWords[i]; i++; j = foundInNew + 1;
            } else if (foundInOrig !== -1) {
                for (let k = i; k < foundInOrig; k++) {
                    result += origWords[k].trim() ? `<span class="text-deletion">${origWords[k]}</span>` : origWords[k];
                }
                result += newWords[j]; i = foundInOrig + 1; j++;
            } else {
                result += origWords[i].trim() ? `<span class="text-deletion">${origWords[i]}</span>` : origWords[i];
                result += newWords[j].trim()  ? `<span class="text-addition">${newWords[j]}</span>`  : newWords[j];
                i++; j++;
            }
        }
    }
    return result;
}

// --- Edit permission ---
// Le délai de dépôt (jours ouvrés avant la date de la demande) est une propriété de la date
// elle-même, indépendante du rôle de qui édite : admin/labo ont le droit de forcer la
// modification d'une demande déjà trop proche (voir getEditBlockReason ci-dessous), mais ça
// ne veut pas dire qu'une AUTRE demande liée déjà passée mérite d'être proposée pour un
// changement groupé (voir son usage dans editRequest() et saveRequestChanges()).
// nowInSchoolTimezone()/deadlineMoment()/isBeforeDepositDeadline() (couperet à l'heure limite de l'établissement,
// voir deadline_utils._deadline_moment() côté serveur) sont définies dans static/js/main.js.
function respectsDepositDeadline(requestDateRaw) {
    if (!requestDateRaw) return true;
    try {
        let requestDate;
        const dateStr = requestDateRaw.toString();
        if (dateStr.includes('GMT') || dateStr.includes(',')) {
            requestDate = new Date(dateStr);
        } else if (dateStr.includes('/')) {
            const parts = dateStr.split('/');
            requestDate = new Date(`${parts[2]}-${parts[1].padStart(2,'0')}-${parts[0].padStart(2,'0')}T00:00:00`);
        } else {
            requestDate = new Date(dateStr + 'T00:00:00');
        }
        if (isNaN(requestDate.getTime())) return true;

        // requestDate n'a pas de fuseau propre (chaîne d'origine sans heure/offset réels) :
        // ses composantes locales représentent déjà telles quelles le jour visé.
        const targetUtcDate = _utcCalendarDate(requestDate.getFullYear(), requestDate.getMonth() + 1, requestDate.getDate());
        return isBeforeDepositDeadline(targetUtcDate, window.deadlineWorkingDays);
    } catch (e) {
        return true;
    }
}

// Retourne null si l'édition est possible, sinon une raison : 'not_owner' ou 'deadline'
function getEditBlockReason(request) {
    if (['admin', 'labo'].includes(window.APP_CONFIG.userMode)) return null;
    if (isTeacherMode && myTeacherId) {
        // Le remplaçant d'un cours a les mêmes droits que le titulaire
        const isOwner = parseInt(request.teacher_id) === parseInt(myTeacherId);
        const isSubstitute = request.substitute_teacher_id != null && parseInt(request.substitute_teacher_id) === parseInt(myTeacherId);
        if (!isOwner && !isSubstitute) return 'not_owner';
    }
    if (!request.request_date) return null;
    return respectsDepositDeadline(request.request_date) ? null : 'deadline';
}

function canEditRequest(request) {
    return getEditBlockReason(request) === null;
}

function getEditBlockMessage(request) {
    const reason = getEditBlockReason(request);
    if (reason === 'not_owner') return 'modification impossible - vous n\'êtes pas à l\'origine de cette demande';
    if (reason === 'deadline') return `modification impossible - moins de ${window.deadlineWorkingDays} jour(s) ouvré(s)`;
    return '';
}

// --- Modal display helpers ---
function clearModalBackdrops() {
    document.querySelectorAll('.modal-backdrop').forEach(b => b.remove());
    document.body.classList.remove('modal-open');
    document.body.style.overflow = '';
    document.body.style.paddingRight = '';
}

window.emergencyUnblock = function() {
    clearModalBackdrops();
    document.querySelectorAll('.modal.show').forEach(modal => {
        const instance = bootstrap.Modal.getInstance(modal);
        if (instance) instance.hide();
    });
};

function resetEditForm() {
    try {
        clearModalBackdrops();
        document.querySelectorAll('#editRequestModal input, #editRequestModal select, #editRequestModal textarea')
            .forEach(el => { if (el) el.disabled = false; });
        const saveBtn = document.querySelector('#editRequestModal .btn-primary');
        if (saveBtn) saveBtn.style.display = '';
        const info = document.querySelector('#editRequestModal .readonly-info-message');
        if (info) info.remove();
        const title = document.querySelector('#editRequestModal .modal-title');
        if (title) title.textContent = '✏️ Modifier la demande';
    } catch (e) {
        clearModalBackdrops();
    }
}

function showRequestInReadOnlyMode(request) {
    setupReplacingSection(false);
    populateEditForm(request);
    const pickerSection = document.getElementById('draftTpPickerSection');
    if (pickerSection) pickerSection.style.display = 'none';
    document.querySelectorAll('#editRequestModal input, #editRequestModal select, #editRequestModal textarea')
        .forEach(el => { el.disabled = true; });
    const saveBtn = document.querySelector('#editRequestModal .btn-primary');
    if (saveBtn) saveBtn.style.display = 'none';

    const modalBody = document.querySelector('#editRequestModal .modal-body');
    if (!modalBody.querySelector('.readonly-info-message')) {
        const msg = document.createElement('div');
        msg.className = 'readonly-info-message alert alert-info mb-3';
        msg.innerHTML = `<i class="fas fa-info-circle"></i> Cette demande ne peut plus être modifiée car elle est programmée dans moins de ${window.deadlineWorkingDays} jour(s) ouvré(s).`;
        modalBody.insertBefore(msg, modalBody.firstChild);
    }
    const title = document.querySelector('#editRequestModal .modal-title');
    if (title) title.textContent = 'Visualisation de la demande';
    document.getElementById('editRequestModal').setAttribute('data-readonly', 'true');

    const el = document.getElementById('editRequestModal');
    (bootstrap.Modal.getInstance(el) || new bootstrap.Modal(el)).show();
}

// --- Remplaçant ---
let substituteCandidatesPromise = null;
function getSubstituteCandidates() {
    if (!substituteCandidatesPromise) {
        substituteCandidatesPromise = fetch('/api/substitute-candidates')
            .then(r => r.ok ? r.json() : [])
            .catch(() => []);
    }
    return substituteCandidatesPromise;
}

// Remplit la liste « Remplacé par » (tous les enseignants sauf le titulaire du cours) et sélectionne le remplaçant actuel.
// Le remplaçant actuel est toujours présent dans la liste, même si le chargement des enseignants échoue :
// sinon l'enregistrement le retirerait sans que l'utilisateur l'ait demandé.
function fillSubstituteSelect(titularId, selectedId, selectedName) {
    const sel = document.getElementById('editSubstitute');
    if (!sel) return Promise.resolve();
    const selected = selectedId != null ? String(selectedId) : '';
    const render = (list) => {
        const teachers = list.filter(t => String(t.id) !== String(titularId));
        if (selected && !teachers.some(t => String(t.id) === selected)) {
            teachers.push({ id: selected, name: selectedName || ('Enseignant ' + selected) });
        }
        sel.innerHTML = '<option value="">— Pas de remplaçant —</option>' +
            teachers.map(t => `<option value="${escapeHtml(String(t.id))}">${escapeHtml(t.name)}</option>`).join('');
        sel.value = selected;
    };
    render([]);   // sélection immédiate, avant l'arrivée de la liste complète
    return getSubstituteCandidates().then(render);
}

// --- « Je remplace un enseignant absent » (création d'une demande par un enseignant) ---
let replacementTeachersPromise = null;
function getReplacementTeachers() {
    if (!replacementTeachersPromise) {
        replacementTeachersPromise = fetch('/api/replacement-teachers')
            .then(r => r.ok ? r.json() : [])
            .catch(() => []);
    }
    return replacementTeachersPromise;
}

// Affiche (ou masque) la case « Je remplace… » : seulement en création, pour un enseignant connecté.
// Admin et labo choisissent directement l'enseignant et son remplaçant avec les deux listes.
function setupReplacingSection(creating) {
    const section = document.getElementById('editReplacingSection');
    const checkbox = document.getElementById('editReplacing');
    if (!section || !checkbox) return;
    checkbox.checked = false;
    section.style.display = (creating && isTeacherMode && myTeacherId) ? '' : 'none';
    updateReplacingState();
    refreshReplacedTpPicker();
}

function updateReplacingState() {
    const checked = !!document.getElementById('editReplacing')?.checked;
    const container = document.getElementById('editReplacedContainer');
    const replaced = document.getElementById('editReplacedTeacher');
    const substituteRow = document.getElementById('editSubstituteSection');
    if (container) container.style.display = checked ? '' : 'none';
    if (substituteRow) substituteRow.style.display = checked ? 'none' : '';   // on ne peut pas être à la fois remplaçant et remplacé
    if (replaced) {
        if (checked) replaced.setAttribute('required', 'required'); else { replaced.removeAttribute('required'); replaced.value = ''; }
    }
    if (checked && replaced && replaced.options.length <= 1) {
        getReplacementTeachers().then(list => {
            replaced.innerHTML = '<option value="">Sélectionner l\'enseignant absent</option>' +
                list.map(t => `<option value="${escapeHtml(String(t.id))}">${escapeHtml(t.name)}</option>`).join('');
        });
    }
}

document.addEventListener('DOMContentLoaded', () => {
    document.getElementById('editReplacing')?.addEventListener('change', () => { updateReplacingState(); refreshReplacedTpPicker(); });
    document.getElementById('editReplacedTeacher')?.addEventListener('change', refreshReplacedTpPicker);
    // Changer de titulaire change la liste des remplaçants possibles (le titulaire ne peut pas se remplacer lui-même)
    document.getElementById('editTeacher')?.addEventListener('change', function() {
        const current = document.getElementById('editSubstitute')?.value || null;
        fillSubstituteSelect(this.value, current, null);
        // les TPs proposés sont ceux du titulaire choisi
        if (document.getElementById('draftTpPickerSection')?.style.display !== 'none') {
            loadDraftTpOptions(this.value, document.getElementById('editClassName').value);
        }
    });
});

function getSubstituteValue() {
    const v = document.getElementById('editSubstitute')?.value;
    return v ? parseInt(v, 10) : null;
}

// --- Form population ---
function populateEditForm(request) {
    const isAbsent     = request.selected_materials === 'Absent'                  && request.material_description === 'Enseignant absent';
    const isNoMaterial = request.selected_materials === 'Pas besoin de matériel'  && request.material_description === 'Cours théorique sans matériel';
    const isExamMode   = request.selected_materials === 'Examen'                  && request.material_description === "Surveillance d'examen";

    const set = (id, val) => { const el = document.getElementById(id); if (el) el.value = val; };
    const chk = (id, val) => { const el = document.getElementById(id); if (el) el.checked = val; };

    set('editRequestId', request.id);
    // Un remplaçant ne voit que lui-même dans la liste des enseignants : on ajoute le titulaire du cours
    const teacherSelect = document.getElementById('editTeacher');
    if (teacherSelect && request.teacher_id != null
        && !Array.from(teacherSelect.options).some(o => String(o.value) === String(request.teacher_id))) {
        const opt = document.createElement('option');
        opt.value = request.teacher_id;
        opt.textContent = request.teacher_name || ('Enseignant ' + request.teacher_id);
        teacherSelect.appendChild(opt);
    }
    set('editTeacher', request.teacher_id);
    fillSubstituteSelect(request.teacher_id, request.substitute_teacher_id, request.substitute_name);
    set('editRequestName', request.request_name || '');
    set('editDate', formatDateToYMD(request.request_date));
    set('editHoraire', request.horaire || '');
    set('editClassName', request.class_name || '');
    chk('editAbsent', isAbsent);
    chk('editNoMaterial', isNoMaterial);
    chk('editExamMode', isExamMode);
    chk('editLabTest', !!request.is_lab_test);

    const hasCustomDuration = request.custom_duration !== null && request.custom_duration !== undefined;
    setCustomDurationInputs('editCustomDuration', hasCustomDuration ? request.custom_duration : dureeParNiveau(request.class_name || ''));

    const rawQty = request.group_count ?? request.quantity ?? 1;
    const qty = Number.isFinite(Number(rawQty)) && Number(rawQty) >= 0 ? Math.trunc(Number(rawQty)) : 1;
    set('editQuantity', String(qty));
    set('editComputersNeeded', request.computers_needed || 0);
    set('editMaterialProf', request.material_prof || '');
    set('editNotes', request.notes || '');
    const roomTypeEl = document.getElementById('editRoomType');
    if (roomTypeEl) roomTypeEl.value = request.room_type || 'Mixte';
    set('editLaboObservations', request.labo_observations || '');
    chk('editLaboObservationsOnly', false);   // par défaut : observations communes à toutes les séances du TP

    const prepBtn = document.getElementById('modalPreparedBtn');
    if (prepBtn) {
        prepBtn.textContent = request.prepared ? '↩ Non préparée' : '✅ Marquer préparée';
        prepBtn.className   = request.prepared ? 'btn btn-outline-secondary' : 'btn btn-success';
    }

    parseAndSetSpecificMaterials(request.selected_materials || '');

    const auMoinsUneCaseMaterielCochee = document.querySelector('input[name="editMaterials"]:checked');
    if (!auMoinsUneCaseMaterielCochee) {
        const cb = document.getElementById('editAucunMaterielSalle');
        if (cb) cb.checked = true;
    }

    const imageSection = document.getElementById('editImageSection');
    if (imageSection) {
        const safe = request.image_url && request.image_url.trim() ? sanitizeImageUrl(request.image_url) : '';
        const previewHtml = safe
            ? `<div class="mb-2 text-center">
                <img src="${safe}" alt="Image de la demande" class="img-thumbnail"
                     style="max-width:120px;max-height:120px;cursor:pointer;"
                     onclick="showImageModal('${safe}', 'Demande #${request.id} - ${escapeHtml(request.teacher_name || '')}')">
                <div><small class="text-muted">Cliquez pour agrandir</small></div>
              </div>`
            : '';
        imageSection.innerHTML = `
            ${previewHtml}
            <label class="form-label">📷 Image</label>
            <input type="file" class="form-control" id="editImageUpload" accept="image/*">
            <input type="hidden" id="editImageUrl" value="${safe}">
            <div id="editImageStatus" class="mt-1"></div>`;
        document.getElementById('editImageUpload').addEventListener('change', handleEditImageUpload);
    }
}

function handleEditImageUpload() {
    const file = this.files[0];
    if (!file) return;
    const status = document.getElementById('editImageStatus');
    status.innerHTML = '<span class="text-info">⏳ Upload en cours...</span>';
    const formData = new FormData();
    formData.append('image', file);
    fetch('/api/upload-image', { method: 'POST', body: formData })
        .then(r => r.json())
        .then(data => {
            if (data.success && data.image_url) {
                document.getElementById('editImageUrl').value = data.image_url;
                status.innerHTML = '<span class="text-success">✅ Image uploadée</span>';
                const section = document.getElementById('editImageSection');
                const oldPreview = section.querySelector('.text-center');
                if (oldPreview) {
                    oldPreview.innerHTML = `<img src="${data.image_url}" class="img-thumbnail" style="max-width:120px;max-height:120px;">`;
                } else {
                    section.insertAdjacentHTML('afterbegin', `<div class="mb-2 text-center"><img src="${data.image_url}" class="img-thumbnail" style="max-width:120px;max-height:120px;"></div>`);
                }
            } else {
                status.innerHTML = `<span class="text-danger">❌ ${data.error || 'Erreur'}</span>`;
            }
        })
        .catch(() => { status.innerHTML = '<span class="text-danger">❌ Erreur réseau</span>'; });
}

// --- Cours réguliers (brouillon) : remplacer par un TP de la base de l'enseignant ---
function loadDraftTpOptions(teacherId, level, suffix = '') {
    const select = document.getElementById('draftTpSelect' + suffix);
    if (!select) return;
    const extra = document.getElementById('draftTpExtra' + suffix);
    if (extra) extra.innerHTML = '';   // la liste change avec l'enseignant / le niveau
    if (!teacherId || !level) {
        select.innerHTML = '<option value="">Choisissez d\'abord un niveau</option>';
        return;
    }
    select.innerHTML = '<option value="">Chargement...</option>';
    const params = `teacher_id=${teacherId}&level=${encodeURIComponent(level || '')}`;
    Promise.all([
        fetch(`/api/tp-templates?${params}`).then(r => r.json()),
        // Un problème de dossiers ne doit pas empêcher de choisir un TP : liste simple en secours.
        fetch(`/api/tp-chapters?${params}`).then(r => r.ok ? r.json() : []).catch(() => []),
    ])
        .then(([templates, chapters]) => {
            if (!Array.isArray(templates) || templates.length === 0) {
                select.innerHTML = '<option value="">Aucun TP enregistré pour ce niveau</option>';
                return;
            }
            select.innerHTML = '<option value="">-- Choisir un TP --</option>';
            appendTpOptions(select, Array.isArray(chapters) ? chapters : [], templates, t => new Option(t.request_name, t.id));
        })
        .catch(() => {
            select.innerHTML = '<option value="">Erreur de chargement</option>';
        });
}

// Remplacement (création) : second menu avec les TPs (et dossiers) de l'enseignant remplacé.
// Visible seulement quand « Je remplace un enseignant absent » est coché et qu'un enseignant est choisi.
function refreshReplacedTpPicker() {
    const block = document.getElementById('draftTpReplacedBlock');
    if (!block) return;
    const replacing = !!document.getElementById('editReplacing')?.checked;
    const replacedSel = document.getElementById('editReplacedTeacher');
    const replacedId = replacing && replacedSel ? replacedSel.value : '';
    if (!replacedId) { block.style.display = 'none'; return; }
    block.style.display = '';
    document.getElementById('draftTpReplacedName').textContent = replacedSel.selectedOptions[0]?.text || '';
    loadDraftTpOptions(replacedId, document.getElementById('editClassName').value, 'Replaced');
}

// « + Ajouter un autre TP dans ce cours » : plusieurs TPs faits dans le même cours (même salle) sont
// regroupés en une seule demande, sans créer de nouveau TP (voir combineTpTemplates dans main.js).
function addDraftTpPicker(suffix = '') {
    const first = document.getElementById('draftTpSelect' + suffix);
    const extra = document.getElementById('draftTpExtra' + suffix);
    if (first && extra) addTpPickerRow(extra, first, () => {}).focus();
}

function applyTpTemplateToDraft() {
    const replacedVisible = document.getElementById('draftTpReplacedBlock')?.style.display !== 'none';
    const ids = [document.getElementById('draftTpSelect'), ...document.querySelectorAll('#draftTpExtra select'),
                 ...(replacedVisible ? [document.getElementById('draftTpSelectReplaced'), ...document.querySelectorAll('#draftTpExtraReplaced select')] : [])]
        .map(sel => sel && sel.value)
        .filter(Boolean);
    if (!ids.length) {
        showErrorToast('Choisissez un TP dans la liste.');
        return;
    }
    Promise.all(ids.map(id => fetch(`/api/tp-templates/${id}`).then(r => {
        if (!r.ok) throw new Error('TP introuvable');
        return r.json();
    })))
        .then(tps => {
            const tp = combineTpTemplates(tps);
            // Champs qui appartiennent au créneau et non au TP : on les conserve tels quels,
            // sinon appliquer un TP sur une demande existante effacerait le travail du labo.
            const prepBtnActuel = document.getElementById('modalPreparedBtn');
            const merged = {
                id: document.getElementById('editRequestId').value,
                teacher_id: document.getElementById('editTeacher').value,
                request_date: document.getElementById('editDate').value,
                horaire: document.getElementById('editHoraire').value,
                class_name: document.getElementById('editClassName').value,
                custom_duration: getCustomDurationValue('editCustomDuration'),
                is_lab_test: !!document.getElementById('editLabTest')?.checked,
                labo_observations: document.getElementById('editLaboObservations')?.value || '',
                // le remplaçant choisi dans la fenêtre fait partie du créneau, pas du TP : il est conservé
                substitute_teacher_id: getSubstituteValue(),
                substitute_name: document.getElementById('editSubstitute')?.selectedOptions[0]?.text || '',
                prepared: prepBtnActuel ? prepBtnActuel.classList.contains('btn-outline-secondary') : false,
                request_name: tp.request_name || '',
                material_description: tp.material_description || '',
                selected_materials: tp.selected_materials || '',
                material_prof: tp.material_prof || '',
                computers_needed: tp.computers_needed || 0,
                group_count: tp.group_count ?? 1,
                notes: tp.notes || '',
                image_url: tp.image_url || '',
                room_type: tp.room_type || 'Mixte'
            };
            populateEditForm(merged);
            toggleEditSpecialModes();
            showSuccessToast(`TP "${tp.request_name}" appliqué — vérifiez puis enregistrez.`);
        })
        .catch(err => showErrorToast('Erreur lors du chargement du TP : ' + err.message));
}

function parseAndSetSpecificMaterials(selectedMaterials) {
    document.querySelectorAll('input[name="editMaterials"]').forEach(cb => { cb.checked = false; });
    const specificMap = {
        'Éviers': 'editEviers', 'Hotte': 'editHotte', 'Bancs optiques': 'editBancsOptiques',
        'Obscurité totale': 'editObscuriteTotale', 'Becs électriques': 'editBecsElectriques',
        'Support de filtration': 'editSupportFiltration', 'Imprimante': 'editImprimante',
        'Pas de matériel spécifique à la salle': 'editAucunMaterielSalle'
    };
    const remaining = [];
    if (selectedMaterials && selectedMaterials.trim()) {
        selectedMaterials.split('\n').map(l => l.replace(/^-\s*/, '').trim()).forEach(mat => {
            let matched = false;
            for (const [name, id] of Object.entries(specificMap)) {
                if (mat.toLowerCase().includes(name.toLowerCase()) || mat === name) {
                    const cb = document.getElementById(id);
                    if (cb) cb.checked = true;
                    matched = true; break;
                }
            }
            if (!matched && mat) remaining.push(mat);
        });
    }
    const desc = document.getElementById('editMaterialDescription');
    if (desc) desc.value = remaining.join('\n');
}

// --- Open modal ---
function editRequest(requestOrId) {
    // Si l'appelant a déjà les données de la demande (ex: double-clic sur une ligne
    // déjà chargée), on évite l'aller-retour réseau et on ouvre la modale immédiatement.
    const openWith = (request) => {
            if (!canEditRequest(request)) {
                showRequestInReadOnlyMode(request);
                return;
            }
            originalRequestData = {
                request_name: request.request_name || '',
                class_name: request.class_name || '',
                material_description: request.material_description || '',
                material_prof: request.material_prof || '',
                notes: request.notes || '',
                horaire: request.horaire || '',
                request_date: formatDateToYMD(request.request_date),
                group_count: Number(request.group_count ?? request.quantity ?? 1),
                computers_needed: request.computers_needed || 0,
                selected_materials: request.selected_materials || '',
                custom_duration: request.custom_duration ?? null,
                is_lab_test: !!request.is_lab_test,
                image_url: request.image_url || '',
                room_type: request.room_type || 'Mixte',
                labo_observations: request.labo_observations || '',
                substitute_teacher_id: request.substitute_teacher_id ?? null
            };

            const modalEl = document.getElementById('editRequestModal');
            if (modalEl.getAttribute('data-readonly') === 'true') resetEditForm();
            modalEl.removeAttribute('data-readonly');

            setupReplacingSection(false);
            populateEditForm(request);

            // Le sélecteur reste disponible même si un TP est déjà affecté :
            // il sert aussi à remplacer un TP par un autre de la base de l'enseignant.
            const pickerSection = document.getElementById('draftTpPickerSection');
            if (pickerSection) {
                pickerSection.style.display = '';
                const pickerLabel = document.getElementById('draftTpLabel');
                if (pickerLabel) pickerLabel.textContent = 'Remplacer ce TP par un TP de votre base ?';
                loadDraftTpOptions(request.teacher_id, request.class_name);
            }

            const saveBtn = document.querySelector('#editRequestModal .btn-primary');
            if (saveBtn) { saveBtn.disabled = false; saveBtn.style.display = ''; }
            const deleteBtn = document.getElementById('deleteRequestBtn');
            if (deleteBtn) deleteBtn.style.display = '';

            const idField = document.getElementById('editRequestId');
            if (idField) {
                idField.setAttribute('data-teacher-id', request.teacher_id);
                idField.setAttribute('data-request-name', request.request_name || '');
            }

            const isAbsent     = request.selected_materials === 'Absent'                 && request.material_description === 'Enseignant absent';
            const isNoMaterial = request.selected_materials === 'Pas besoin de matériel' && request.material_description === 'Cours théorique sans matériel';
            const isExamMode   = request.selected_materials === 'Examen'                 && request.material_description === "Surveillance d'examen";

            currentRelatedList = [];
            if (window.allRequests && request.request_name) {
                // Une demande déjà passée (délai de dépôt non respecté) n'a aucun intérêt à être
                // proposée pour une modification groupée ; la demande en cours d'édition
                // elle-même est exclue puisqu'elle est de toute façon toujours sauvegardée.
                currentRelatedList = window.allRequests.filter(r =>
                    r.teacher_id === request.teacher_id && r.request_name === request.request_name && r.request_name
                    && String(r.id) !== String(request.id) && respectsDepositDeadline(r.request_date)
                );
            }
            const bulkCbReset = document.getElementById('editAllRelated');
            if (bulkCbReset) { bulkCbReset.checked = false; bulkCbReset.indeterminate = false; }
            renderRelatedRequestsList();
            updateBulkEditAvailability();

            const descField = document.getElementById('editMaterialDescription');
            if (!descField) throw new Error('Champ description du matériel manquant');
            if (isAbsent || isNoMaterial || isExamMode) {
                descField.value = '';
            } else {
                let mat = request.material_description || '';
                if (mat.startsWith('Matériel requis: ')) mat = mat.substring('Matériel requis: '.length);
                descField.value = mat;
            }

            toggleEditSpecialModes();
            (bootstrap.Modal.getInstance(modalEl) || new bootstrap.Modal(modalEl)).show();
    };

    if (requestOrId && typeof requestOrId === 'object') {
        openWith(requestOrId);
        return;
    }

    const cached = window.allRequests && window.allRequests.find(r => String(r.id) === String(requestOrId));
    if (cached) {
        openWith(cached);
        return;
    }

    fetch(`/api/requests/${requestOrId}`)
        .then(r => r.json())
        .then(openWith)
        .catch(err => {
            console.error('Error loading request:', err);
            showErrorToast('Erreur lors du chargement de la demande: ' + err.message);
        });
}

// --- Save ---
function normalizeDateStr(dateStr) {
    if (!dateStr) return dateStr;
    const s = String(dateStr);
    if (s.includes('GMT') || (s.includes(',') && s.length > 10)) return new Date(s).toISOString().split('T')[0];
    if (s.includes('/')) {
        const p = s.split('/');
        if (p.length === 3) return `${p[2]}-${p[1].padStart(2,'0')}-${p[0].padStart(2,'0')}`;
    }
    return s.split('T')[0];
}

async function saveRequestDirect(reqId, data) {
    const response = await fetch(`/api/requests/${reqId}`, {
        method: 'PUT',
        headers: {'Content-Type': 'application/json'},
        body: JSON.stringify(data)
    });
    const result = await response.json();
    if (!response.ok) throw new Error(result.error || 'Erreur serveur');
    return true;
}

function calculateRequestChanges(requestId, newData) {
    const changes = {};
    for (const field of ['request_name', 'class_name', 'material_description', 'material_prof', 'notes', 'horaire', 'request_date', 'image_url']) {
        const orig = originalRequestData[field] || '';
        const next = newData[field] || '';
        if (orig !== next) changes[field] = { original: orig, new: next, diff: generateDiffDisplay(orig, next) };
    }
    const origMat = originalRequestData.selected_materials || '';
    const nextMat = newData.selected_materials || '';
    if (origMat !== nextMat) changes.selected_materials = { original: origMat, new: nextMat, diff: generateDiffDisplay(origMat, nextMat) };
    if (originalRequestData.group_count !== newData.group_count) {
        changes.group_count = { original: originalRequestData.group_count ?? 1, new: newData.group_count ?? 1,
            diff: `${originalRequestData.group_count ?? 1} → ${newData.group_count ?? 1}` };
    }
    if (originalRequestData.computers_needed !== newData.computers_needed) {
        changes.computers_needed = { original: originalRequestData.computers_needed, new: newData.computers_needed,
            diff: `${originalRequestData.computers_needed} → ${newData.computers_needed}` };
    }
    if ((originalRequestData.substitute_teacher_id ?? null) !== (newData.substitute_teacher_id ?? null)) {
        const nameOf = (id) => {
            if (id == null) return 'aucun';
            const opt = Array.from(document.querySelectorAll('#editSubstitute option')).find(o => String(o.value) === String(id));
            return opt ? opt.textContent : String(id);
        };
        changes.substitute_teacher_id = { original: originalRequestData.substitute_teacher_id ?? null, new: newData.substitute_teacher_id ?? null,
            diff: `Remplaçant : ${nameOf(originalRequestData.substitute_teacher_id)} → ${nameOf(newData.substitute_teacher_id)}` };
    }
    if ((originalRequestData.custom_duration ?? null) !== (newData.custom_duration ?? null)) {
        changes.custom_duration = { original: originalRequestData.custom_duration, new: newData.custom_duration,
            diff: `${originalRequestData.custom_duration ?? '—'} → ${newData.custom_duration ?? '—'}` };
    }
    if (!!originalRequestData.is_lab_test !== !!newData.is_lab_test) {
        changes.is_lab_test = { original: !!originalRequestData.is_lab_test, new: !!newData.is_lab_test,
            diff: `${originalRequestData.is_lab_test ? 'Test au labo' : 'Cours normal'} → ${newData.is_lab_test ? 'Test au labo' : 'Cours normal'}` };
    }
    if ((originalRequestData.room_type || 'Mixte') !== (newData.room_type || 'Mixte')) {
        changes.room_type = { original: originalRequestData.room_type || 'Mixte', new: newData.room_type || 'Mixte',
            diff: `${originalRequestData.room_type || 'Mixte'} → ${newData.room_type || 'Mixte'}` };
    }
    if ((originalRequestData.labo_observations || '') !== (newData.labo_observations || '')) {
        changes.labo_observations = { original: originalRequestData.labo_observations || '', new: newData.labo_observations || '',
            diff: generateDiffDisplay(originalRequestData.labo_observations || '', newData.labo_observations || '') };
    }
    if (Object.keys(changes).length > 0) window.modifiedRequests.set(requestId, changes);
    else window.modifiedRequests.delete(requestId);
    return changes;
}

// options.silent : enregistrement fait juste avant de marquer la demande préparée (togglePreparedFromModal) ;
// la modale reste ouverte et aucun message n'est affiché en cas de succès. Renvoie une promesse
// (résolue une fois l'enregistrement terminé), ou null si le formulaire est invalide.
function saveRequestChanges(options = {}) {
    const silent = !!options.silent;
    const requestId  = document.getElementById('editRequestId').value;
    const isAbsent   = document.getElementById('editAbsent').checked;
    const isNoMat    = document.getElementById('editNoMaterial').checked;
    const isExam     = document.getElementById('editExamMode').checked;
    const selectedRelatedIds = Array.from(document.querySelectorAll('.related-request-checkbox:checked')).map(cb => cb.value);

    const currentData = {
        request_name:      document.getElementById('editRequestName').value,
        horaire:           document.getElementById('editHoraire').value,
        request_date:      document.getElementById('editDate').value,
        class_name:        document.getElementById('editClassName').value,
        group_count:       parseGroupCount(document.getElementById('editQuantity').value),
        computers_needed:  parseInt(document.getElementById('editComputersNeeded').value, 10) || 0,
        material_prof:     document.getElementById('editMaterialProf').value,
        notes:              document.getElementById('editNotes').value,
        custom_duration:    getCustomDurationValue('editCustomDuration'),
        is_lab_test:        document.getElementById('editLabTest').checked,
        image_url:          document.getElementById('editImageUrl')?.value || '',
        room_type:          document.getElementById('editRoomType')?.value || 'Mixte',
        labo_observations:  document.getElementById('editLaboObservations')?.value || '',
        substitute_teacher_id: getSubstituteValue()
    };

    const formData = {
        teacher_id:       parseInt(document.getElementById('editTeacher').value, 10),
        request_name:     currentData.request_name,
        request_date:     document.getElementById('editDate').value,
        horaire:          currentData.horaire,
        class_name:       currentData.class_name,
        group_count:      currentData.group_count,
        computers_needed: currentData.computers_needed,
        material_prof:    currentData.material_prof,
        notes:            currentData.notes,
        custom_duration:  currentData.custom_duration,
        is_lab_test:      currentData.is_lab_test,
        image_url:        currentData.image_url,
        room_type:        currentData.room_type,
        labo_observations: currentData.labo_observations,
        substitute_teacher_id: currentData.substitute_teacher_id
    };

    if (isAbsent) {
        formData.selected_materials = 'Absent';
        formData.material_description = 'Enseignant absent';
    } else if (isNoMat) {
        formData.selected_materials = 'Pas besoin de matériel';
        formData.material_description = 'Cours théorique sans matériel';
    } else if (isExam) {
        formData.selected_materials = 'Examen';
        formData.material_description = "Surveillance d'examen";
    } else {
        const checkedMaterials = document.querySelectorAll('input[name="editMaterials"]:checked');
        if (checkedMaterials.length === 0) {
            showErrorToast('Veuillez cocher au moins une option dans "Matériel peu mobile à avoir dans la salle" (ou "Pas de matériel spécifique à la salle").');
            return null;
        }
        const specific = Array.from(checkedMaterials).map(cb => cb.value);
        const freeText = document.getElementById('editMaterialDescription').value;
        let allMats = [...specific];
        if (freeText && freeText.trim()) allMats.push(freeText.trim());
        formData.selected_materials = allMats.length ? '- ' + allMats.join('\n- ') : '';
        formData.material_description = freeText && freeText.trim()
            ? `Matériel requis: ${freeText.trim()}`
            : 'Cours sans matériel spécifique';
    }

    currentData.selected_materials  = formData.selected_materials;
    currentData.material_description = formData.material_description;

    const isCreating = !requestId;
    // Création en tant que remplaçant : la demande est au nom de l'enseignant absent, le serveur en fait
    // de la personne connectée le remplaçant.
    if (isCreating && document.getElementById('editReplacing')?.checked) {
        const replacedId = document.getElementById('editReplacedTeacher')?.value;
        if (!replacedId) {
            showErrorToast("Veuillez choisir l'enseignant que vous remplacez.");
            return null;
        }
        formData.replacement_mode = true;
        formData.replacement_teacher_id = parseInt(replacedId, 10);
        delete formData.substitute_teacher_id;
    }
    const changes = calculateRequestChanges(requestId, currentData);
    if (!isCreating && Object.keys(changes).length === 0) {
        if (silent) return Promise.resolve();
        showSuccessToast('Aucune modification détectée');
        const modalEl = document.getElementById('editRequestModal');
        (bootstrap.Modal.getInstance(modalEl) || new bootstrap.Modal(modalEl)).hide();
        return Promise.resolve();
    }

    // Si seule la note interne du labo a changé, on le signale au serveur pour qu'il
    // ne réinitialise pas le statut "préparée" (voir saveRequestDirect / api_update_request).
    const changedFieldNames = Object.keys(changes);
    formData.labo_observations_only = changedFieldNames.length === 1 && changedFieldNames[0] === 'labo_observations';
    // Les observations labo modifiées sont reportées sur toutes les séances du même TP (même enseignant,
    // même nom), sauf si la case « Pour cette demande seulement » est cochée.
    formData.labo_observations_this_only = !!document.getElementById('editLaboObservationsOnly')?.checked;
    // Idem pour le remplaçant : changer seulement de remplaçant ne modifie pas le matériel demandé, donc la
    // demande reste préparée (et la modification reste possible après le délai de dépôt).
    formData.substitute_only = changedFieldNames.length === 1 && changedFieldNames[0] === 'substitute_teacher_id';

    let savePromise;
    let relatedCount = 1;
    let effectiveBulkEdit = false;

    if (isCreating) {
        const createData = {
            ...formData,
            days_horaires: [{ date: formData.request_date, horaires: [formData.horaire || ''] }]
        };
        savePromise = fetch('/api/requests', {
            method: 'POST',
            headers: {'Content-Type': 'application/json'},
            body: JSON.stringify(createData)
        }).then(r => r.json()).then(result => {
            if (result.error) throw new Error(result.error);
        });
    } else {
        // Un changement de date ne s'applique jamais aux autres demandes liées (filet de sécurité :
        // les cases sont normalement déjà décochées/désactivées par updateBulkEditAvailability()).
        effectiveBulkEdit = selectedRelatedIds.length > 0 && !changes.request_date;

        if (effectiveBulkEdit) {
            if (!window.allRequests || window.allRequests.length === 0) {
                savePromise = saveRequestDirect(requestId, formData);
            } else {
                // La demande en cours d'édition reste toujours incluse, en plus des demandes
                // liées explicitement cochées par l'utilisateur.
                const related = window.allRequests.filter(r =>
                    String(r.id) === String(requestId) || selectedRelatedIds.includes(String(r.id))
                );
                relatedCount = related.length;
                const changedFields = Object.fromEntries(Object.entries(changes).map(([k, v]) => [k, v.new]));
                savePromise = Promise.all(related.map(r => saveRequestDirect(r.id, Object.assign({
                    teacher_id: r.teacher_id, request_date: normalizeDateStr(r.request_date),
                    class_name: r.class_name, horaire: r.horaire || '',
                    material_description: r.material_description || '', selected_materials: r.selected_materials || '',
                    computers_needed: r.computers_needed || 0, notes: r.notes || '',
                    group_count: r.group_count ?? 1, material_prof: r.material_prof || '',
                    request_name: r.request_name || '', is_lab_test: !!r.is_lab_test,
                    labo_observations_only: formData.labo_observations_only,
                    labo_observations_this_only: formData.labo_observations_this_only,
                    substitute_only: formData.substitute_only
                }, changedFields))));
            }
        } else {
            savePromise = saveRequestDirect(requestId, formData);
        }
    }

    if (silent) {
        // Les modifications sont enregistrées : elles deviennent la nouvelle référence de la modale.
        return savePromise.then(() => {
            Object.assign(originalRequestData, currentData);
            window.modifiedRequests.delete(requestId);
        });
    }

    return savePromise.then(() => {
        const modalEl = document.getElementById('editRequestModal');
        let modal = bootstrap.Modal.getInstance(modalEl);
        if (modal) modal.hide(); else { modal = new bootstrap.Modal(modalEl); modal.hide(); }
        setTimeout(() => {
            modalEl.classList.remove('show');
            document.body.classList.remove('modal-open');
            const bd = document.querySelector('.modal-backdrop');
            if (bd) bd.remove();
        }, 100);

        if (typeof loadRequests === 'function') loadRequests();
        showSuccessToast(isCreating ? 'Demande créée avec succès' : effectiveBulkEdit ? `${relatedCount} demandes modifiées avec succès` : 'Demande modifiée avec succès');
    }).catch(err => {
        console.error('Error:', err);
        showErrorToast('Erreur lors de la sauvegarde: ' + err.message);
    });
}

// --- Delete ---
function deleteRequest() {
    const requestId = document.getElementById('editRequestId').value;
    const teacherName = document.getElementById('editTeacher').selectedOptions[0].text;
    const className = document.getElementById('editClassName').value;
    const date = document.getElementById('editDate').value;

    if (!confirm(`⚠️ Êtes-vous sûr de vouloir supprimer cette demande ?\n\nEnseignant: ${teacherName}\nClasse: ${className}\nDate: ${date}\n\nCette action est irréversible !`)) return;

    fetch(`/api/requests/${requestId}`, { method: 'DELETE' })
        .then(r => r.json())
        .then(data => {
            if (data.error) throw new Error(data.error);
            const modalEl = document.getElementById('editRequestModal');
            const modal = bootstrap.Modal.getInstance(modalEl);
            if (modal) modal.hide();
            if (typeof loadRequests === 'function') loadRequests();
            showSuccessToast('Demande supprimée avec succès');
        })
        .catch(err => showErrorToast('Erreur lors de la suppression: ' + err.message));
}

// --- Prepared toggle ---
function formatDateHoraireFr(dateStr, horaire) {
    const d = new Date(formatDateToYMD(dateStr) + 'T00:00:00');
    const label = isNaN(d) ? dateStr : d.toLocaleDateString('fr-FR', { weekday: 'long', day: 'numeric', month: 'long' });
    return horaire ? `${label} (${horaire})` : label;
}

// Bascule le statut "préparée" d'une demande. Quand on la marque comme préparée (pas quand on
// la démarque), le matériel préparé l'est en général pour toutes les séances du même TP (même
// enseignant + même nom) : on propose de les marquer aussi. Utilisé à la fois par la modale
// d'édition (togglePreparedFromModal) et par le bouton de la page "Voir les demandes".
function togglePreparedWithRelated(requestId) {
    const req = window.allRequests?.find(r => r.id === requestId);
    const willBePrepared = !(req && req.prepared);

    let relatedIds = [];
    if (willBePrepared && req && req.request_name && window.allRequests) {
        relatedIds = window.allRequests
            .filter(r => r.id !== requestId && r.teacher_id === req.teacher_id && r.request_name === req.request_name && !r.prepared)
            .map(r => r.id);
    }

    let applyToRelated = false;
    if (relatedIds.length > 0) {
        const list = relatedIds
            .map(id => window.allRequests.find(r => r.id === id))
            .filter(Boolean)
            .map(r => `- ${formatDateHoraireFr(r.request_date, r.horaire)}`)
            .join('\n');
        applyToRelated = confirm(
            `Voulez-vous aussi marquer comme préparées les autres séances du TP "${req.request_name}" ?\n\n${list}`
        );
    }

    const idsToToggle = [requestId, ...(applyToRelated ? relatedIds : [])];

    // Valeur explicite (et non simple bascule) : un enregistrement juste avant peut déjà avoir changé le statut.
    return Promise.all(idsToToggle.map(id => fetch(`/api/requests/${id}/toggle-prepared`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ prepared: willBePrepared })
    }).then(r => r.json())))
        .then(results => {
            const err = results.find(r => r.error);
            if (err) throw new Error(err.error);
            idsToToggle.forEach(id => {
                const r = window.allRequests?.find(x => x.id === id);
                if (r) r.prepared = willBePrepared;
            });
            return { willBePrepared, idsToToggle };
        });
}

function togglePreparedFromModal() {
    const requestId = parseInt(document.getElementById('editRequestId').value);
    if (!requestId) return;
    const btn = document.getElementById('modalPreparedBtn');

    // Les modifications faites dans la modale (remarques, observations...) sont enregistrées d'abord,
    // sinon elles seraient perdues. Rien à enregistrer si la modale est en lecture seule.
    const saveBtn = document.querySelector('#editRequestModal .modal-footer .btn-primary');
    const editable = saveBtn && saveBtn.style.display !== 'none';
    const saving = editable ? saveRequestChanges({ silent: true }) : Promise.resolve();
    if (!saving) return;   // formulaire invalide : le message d'erreur est déjà affiché

    let saveFailed = false;
    saving
        .catch(err => { saveFailed = true; throw err; })
        .then(() => togglePreparedWithRelated(requestId))
        .then(({ willBePrepared, idsToToggle }) => {
            if (btn) {
                btn.textContent = willBePrepared ? '↩ Non préparée' : '✅ Marquer préparée';
                btn.className   = willBePrepared ? 'btn btn-outline-secondary' : 'btn btn-success';
            }
            if (typeof window.onPreparedToggled === 'function') window.onPreparedToggled(requestId, willBePrepared);
            if (typeof loadRequests === 'function') loadRequests();
            // Marquée préparée = le travail sur ce TP est fini : on ferme la modale.
            // (Démarquer la laisse ouverte : on va sans doute y retravailler.)
            if (willBePrepared) {
                const modalEl = document.getElementById('editRequestModal');
                (bootstrap.Modal.getInstance(modalEl) || new bootstrap.Modal(modalEl)).hide();
            }
            showSuccessToast(idsToToggle.length > 1 ? `${idsToToggle.length} demandes marquées comme préparées`
                : willBePrepared ? 'Demande marquée comme préparée' : 'Statut mis à jour avec succès');
        })
        .catch(err => showErrorToast(saveFailed
            ? 'Erreur lors de la sauvegarde des modifications : ' + err.message
            : 'Erreur lors de la mise à jour du statut'));
}

// --- Special modes toggle ---
function toggleEditSpecialModes() {
    const isAbsent   = document.getElementById('editAbsent').checked;
    const isNoMat    = document.getElementById('editNoMaterial').checked;
    const isExam     = document.getElementById('editExamMode').checked;

    const hide = isAbsent || isNoMat || isExam;
    // Un cours sans matériel de labo peut quand même demander des ordinateurs et des groupes :
    // seule cette section reste visible dans ce mode-là.
    const sansMaterielSeul = isNoMat && !isAbsent && !isExam;

    ['editMaterialSection', 'editMaterialProfSection', 'editMaterialCheckboxSection'].forEach(id => {
        const el = document.getElementById(id);
        // '' plutôt que 'block' : laisse le CSS d'origine s'appliquer (les .row Bootstrap sont en flex)
        if (el) el.style.display = hide ? 'none' : '';
    });

    const quantitySection = document.getElementById('editQuantitySection');
    if (quantitySection) {
        quantitySection.style.display = (hide && !sansMaterielSeul) ? 'none' : '';
    }
    const desc = document.getElementById('editMaterialDescription');
    if (desc) {
        if (hide) desc.removeAttribute('required'); else desc.setAttribute('required', 'required');
    }

    // Enforce only one checkbox active at a time
    if ([isAbsent, isNoMat, isExam].filter(Boolean).length > 1) {
        const active = document.activeElement;
        if (active === document.getElementById('editAbsent')) {
            document.getElementById('editNoMaterial').checked = false;
            document.getElementById('editExamMode').checked = false;
        } else if (active === document.getElementById('editNoMaterial')) {
            document.getElementById('editAbsent').checked = false;
            document.getElementById('editExamMode').checked = false;
        } else if (active === document.getElementById('editExamMode')) {
            document.getElementById('editAbsent').checked = false;
            document.getElementById('editNoMaterial').checked = false;
        }
    }
}

// --- Image modal ---
function showImageModal(imageUrl, title) {
    let imageModal = document.getElementById('imageModal');
    if (!imageModal) {
        imageModal = document.createElement('div');
        imageModal.id = 'imageModal';
        imageModal.className = 'modal fade';
        imageModal.innerHTML = `<div class="modal-dialog modal-lg"><div class="modal-content">
            <div class="modal-header"><h5 class="modal-title" id="imageModalTitle">Image</h5>
            <button type="button" class="btn-close" data-bs-dismiss="modal"></button></div>
            <div class="modal-body text-center"><img id="imageModalImg" src="" alt="Image" class="img-fluid"></div>
        </div></div>`;
        document.body.appendChild(imageModal);
    }
    document.getElementById('imageModalTitle').textContent = title || 'Image';
    document.getElementById('imageModalImg').src = imageUrl;
    const modal = new bootstrap.Modal(imageModal);
    modal.show();
    imageModal.removeAttribute('aria-hidden');
}

// --- Checkbox event listeners ---
document.addEventListener('DOMContentLoaded', function() {
    ['editAbsent', 'editNoMaterial', 'editExamMode'].forEach(id => {
        const el = document.getElementById(id);
        if (el) el.addEventListener('change', toggleEditSpecialModes);
    });

    // "Pas de matériel spécifique à la salle" est exclusif des autres cases du matériel peu mobile
    const editAucunMaterielSalle = document.getElementById('editAucunMaterielSalle');
    const editAutresMaterielsSalle = document.querySelectorAll('input[name="editMaterials"]:not(#editAucunMaterielSalle)');
    if (editAucunMaterielSalle) {
        editAucunMaterielSalle.addEventListener('change', function() {
            if (this.checked) {
                editAutresMaterielsSalle.forEach(cb => { cb.checked = false; });
            }
        });
        editAutresMaterielsSalle.forEach(cb => {
            cb.addEventListener('change', function() {
                if (this.checked) {
                    editAucunMaterielSalle.checked = false;
                }
            });
        });
    }
});

document.getElementById('editRequestModal')?.addEventListener('shown.bs.modal', () => {
    ['editMaterialDescription', 'editMaterialProf', 'editNotes', 'editLaboObservations'].forEach(id => {
        const el = document.getElementById(id);
        if (el) autoResize(el);
    });
});
