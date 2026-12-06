// Script de la page requests (extrait de templates/requests.html).
function setCookie(name, value, days = 30) {
    const expires = new Date();
    expires.setTime(expires.getTime() + (days * 24 * 60 * 60 * 1000));
    document.cookie = `${name}=${value};expires=${expires.toUTCString()};path=/`;
}

function getCookie(name) {
    const nameEQ = name + "=";
    const ca = document.cookie.split(';');
    for(let i = 0; i < ca.length; i++) {
        let c = ca[i];
        while (c.charAt(0) === ' ') c = c.substring(1, c.length);
        if (c.indexOf(nameEQ) === 0) return c.substring(nameEQ.length, c.length);
    }
    return null;
}

function enhanceRequestDisplay(request, fieldName, originalValue) {
    // Vérifier d'abord les modifications locales (pour l'affichage immédiat après édition)
    const requestChanges = window.modifiedRequests.get(request.id.toString());
    
    if (requestChanges && requestChanges[fieldName]) {
        // Cette demande a été modifiée dans ce champ localement
        return `<div class="modified-field recently-modified">${requestChanges[fieldName].diff}</div>`;
    }
    
    // Aucune modification, affichage normal
    return originalValue;
}

function initializeFilters() {
    // Définir automatiquement la date de début à aujourd'hui
    const today = new Date().toISOString().split('T')[0];
    document.getElementById('filterStartDate').value = today;
    
    // Restaurer l'enseignant depuis le cookie, ou pré-sélectionner l'enseignant connecté
    const savedTeacher = getCookie('selectedTeacher');
    const teacherSelect = document.getElementById('filterTeacher');
    if (savedTeacher) {
        teacherSelect.value = savedTeacher;
        console.log(`🍪 Enseignant restauré depuis le cookie: ${savedTeacher}`);
    } else if (isTeacherMode && myTeacherId) {
        teacherSelect.value = myTeacherId;
    }
    
    console.log(`📅 Date par défaut définie: ${today}`);
}

document.addEventListener('DOMContentLoaded', function() {
    initializeFilters();
    loadRequests();
});

function loadRequests() {
    const loadingIndicator = document.getElementById('loadingIndicator');
    const tableBody = document.getElementById('requestsTableBody');
    const noResults = document.getElementById('noResults');

    // Vider puis repeupler le tableau réduit temporairement la hauteur de la page, ce qui
    // fait remonter le scroll du navigateur pendant le chargement : on le restaure une fois
    // le tableau repeuplé (voir le .finally() en bas de la chaîne de promesses).
    const scrollY = window.scrollY;

    // Show loading
    loadingIndicator.classList.remove('d-none');
    tableBody.innerHTML = '';
    noResults.classList.add('d-none');
    
    // Get filter values
    const teacherId = document.getElementById('filterTeacher').value;
    const startDate = document.getElementById('filterStartDate').value;
    const endDate = document.getElementById('filterEndDate').value;
    const statusFilter = document.getElementById('filterStatus').value;
    
    // Sauvegarder l'enseignant sélectionné dans un cookie
    if (teacherId) {
        setCookie('selectedTeacher', teacherId);
        console.log(`🍪 Enseignant sauvegardé dans le cookie: ${teacherId}`);
    }
    
    // Build query string
    const params = new URLSearchParams();
    if (teacherId) params.append('teacher_id', teacherId);
    if (startDate) params.append('start_date', startDate);
    if (endDate) params.append('end_date', endDate);
    
    // Fetch requests
    fetch(`/api/requests?${params.toString()}`, { cache: 'no-store' })
        .then(response => response.json())
        .then(requests => {
            loadingIndicator.classList.add('d-none');
            
            // Debug: afficher les valeurs group_count reçues
            console.log(`📦 Nombre total de demandes reçues: ${requests.length}`);
            const nonOneGroupCount = requests.filter(r => r.group_count && r.group_count !== 1);
            if (nonOneGroupCount.length > 0) {
                console.log(`📊 Demandes avec group_count ≠ 1:`, nonOneGroupCount.map(r => ({ id: r.id, group_count: r.group_count, quantity: r.quantity })));
            }
            
            // Stocker toutes les demandes pour pouvoir trouver les demandes liées
            window.allRequests = requests;
            
            if (requests.length === 0) {
                noResults.classList.remove('d-none');
                return;
            }
            
            // Filter by status if needed
            let filteredRequests = requests;
            if (statusFilter) {
                filteredRequests = requests.filter(request => {
                    switch(statusFilter) {
                        case 'prepared': return request.prepared === true;
                        case 'not-prepared': return request.prepared === false || !request.prepared;
                        case 'modified': return request.modified === true;
                        default: return true;
                    }
                });
            }
            
            // Populate table
            filteredRequests.forEach(request => {
                const row = document.createElement('tr');
                
                // Debug pour voir les valeurs reçues
                if (request.group_count !== undefined && request.group_count !== 1) {
                    console.log(`Request #${request.id}: group_count=${request.group_count}, quantity=${request.quantity}`);
                }
                
                // Vérifier si l'édition est possible (délai 2 jours ouvrés)
                const canEdit = canEditRequest(request);
                row.style.cursor = canEdit ? 'pointer' : 'not-allowed';
                
                // Toujours permettre le double-clic pour ouvrir la modale (en lecture seule si nécessaire)
                row.addEventListener('dblclick', () => editRequest(request));
                
                if (canEdit) {
                    row.title = 'Double-cliquez pour modifier';
                } else {
                    row.title = `Double-cliquez pour visualiser (${getEditBlockMessage(request)})`;
                    row.style.opacity = '0.7';
                }
                
                const statusBadge = getStatusBadge(request);
                const preparedButton = getPreparedButton(request);
                const confirmDraftButton = getConfirmDraftButton(request);
                
                // Trouver les autres demandes du même enseignant avec le même nom
                const relatedRequests = window.allRequests.filter(r => 
                    r.teacher_id === request.teacher_id && 
                    r.request_name === request.request_name && 
                    r.request_name && // Seulement si le nom existe
                    r.id !== request.id // Exclure la demande actuelle
                );
                
                // Créer la liste des autres horaires
                let otherSchedules = '';
                if (relatedRequests.length > 0) {
                    const schedules = relatedRequests.map(r => 
                        `${formatDate(r.request_date)} à ${escapeHtml(r.horaire || 'non spécifié')}`
                    ).join(', ');
                    otherSchedules = `<br><small class="text-muted">📅 Autres horaires: ${schedules}</small>`;
                }

                const safeRequestName = escapeHtml(request.request_name || '');
                const safeHoraire = escapeHtml(request.horaire || '-');
                const safeClassName = escapeHtml(request.class_name || '');
                const safeMaterialDescription = escapeHtml(request.material_description || '');
                const safeMaterialProf = escapeHtml(request.material_prof || '');
                const safeNotes = escapeHtml(request.notes || '');
                const safeTeacherName = escapeHtml(request.teacher_name || '');
                let replacementLine = '';
                if (request.substitute_teacher_id != null) {
                    const iAmSubstitute = myTeacherId && parseInt(request.substitute_teacher_id) === parseInt(myTeacherId);
                    replacementLine = `<div class="small text-success">🔁 ${iAmSubstitute ? 'Vous remplacez ce cours' : 'Remplacé par ' + escapeHtml(request.substitute_name || '')}</div>`;
                }
                
                // Améliorer l'affichage avec les modifications si elles existent
                const displayRequestName = enhanceRequestDisplay(request, 'request_name', 
                    safeRequestName
                        ? `<span class="badge bg-primary">${safeRequestName}</span>`
                        : '<em class="text-muted">Sans nom</em>');
                
                const displayHoraire = enhanceRequestDisplay(request, 'horaire', 
                    `<span class="badge bg-success">${safeHoraire}</span>`);
                
                const displayClassName = enhanceRequestDisplay(request, 'class_name', 
                    `<span class="badge bg-info">${safeClassName}</span>`);
                
                // Afficher group_count (nombre de groupes), pas quantity
                const groupCountValue = request.group_count !== undefined && request.group_count !== null ? request.group_count : 1;
                
                // Debug: log si group_count != 1
                if (groupCountValue !== 1) {
                    console.log(`🔍 Affichage demande #${request.id}: group_count=${request.group_count}, groupCountValue=${groupCountValue}, quantity=${request.quantity}`);
                }
                
                const displayQuantity = enhanceRequestDisplay(request, 'group_count', 
                    `<span class="badge bg-secondary">${groupCountValue}</span>`);
                
                const displayComputersNeeded = enhanceRequestDisplay(request, 'computers_needed', 
                    `<span class="badge bg-warning">${request.computers_needed || 0}</span>`);
                
                const displayMaterialDescription = enhanceRequestDisplay(request, 'material_description', 
                    `<span style="white-space: pre-wrap;">${safeMaterialDescription}</span>`);
                
                const displayMaterialProf = enhanceRequestDisplay(request, 'material_prof', 
                    safeMaterialProf
                        ? `<small class="text-muted" style="white-space: pre-wrap;">${safeMaterialProf}</small>`
                        : '<small class="text-muted"><em>Aucun</em></small>');
                
                const displayNotes = enhanceRequestDisplay(request, 'notes', 
                    safeNotes
                        ? `<span style="white-space: pre-wrap;">${safeNotes}</span>`
                        : '<em class="text-muted">Aucune</em>');

                // Gestion de l'affichage de l'image
                let displayImage = '<em class="text-muted">Aucune</em>';
                const safeImageUrl = sanitizeImageUrl(request.image_url);
                if (safeImageUrl) {
                    const encodedImageUrl = encodeURIComponent(safeImageUrl);
                    const encodedImageTitle = encodeURIComponent(`Demande #${request.id} - ${request.teacher_name || ''}`);
                    displayImage = `
                        <img src="${safeImageUrl}" 
                             alt="Image de la demande" 
                             class="img-thumbnail" 
                             style="max-width: 50px; max-height: 50px; cursor: pointer;"
                             onclick="showImageModal(decodeURIComponent('${encodedImageUrl}'), decodeURIComponent('${encodedImageTitle}'))"
                             title="Cliquez pour agrandir">
                    `;
                }

                // Vérifier si la demande peut être modifiée
                const canEditRow = canEditRequest(request);
                const rowStyle = canEditRow ? 'cursor: pointer;' : 'cursor: pointer; opacity: 0.7;';
                const tooltip = canEditRow ? 'Double-cliquez pour modifier' : `Double-cliquez pour visualiser (${getEditBlockMessage(request)})`;
                
                row.innerHTML = `
                    <td>${request.id}</td>
                    <td><div class="fw-bold">${safeTeacherName || '<em class="text-muted">Nom manquant</em>'}</div>${replacementLine}</td>
                    <td>${displayRequestName}</td>
                    <td class="text-center">${(request.labo_observations || '').trim() ? '<span title="Observation labo">✅</span>' : ''}</td>
                    <td>${formatDate(request.request_date)}${otherSchedules}</td>
                    <td>${displayHoraire}</td>
                    <td>${displayClassName}</td>
                    <td>${displayQuantity}</td>
                    <td>${displayComputersNeeded}</td>
                    <!-- <td>${displayMaterialDescription}</td> -->
                    <!-- <td>${displayMaterialProf}</td> -->
                    <!-- <td>${displayNotes}</td> -->
                    <!-- <td>${displayImage}</td> -->
                    <td>${statusBadge}</td>
                    <td>
                        ${preparedButton}
                        ${confirmDraftButton ? `<br class="d-block d-sm-none">${confirmDraftButton}` : ''}
                    </td>
                    <td><small class="text-muted">${formatDateTime(request.created_at)}</small></td>
                `;
                
                // Ajouter le style et le double-clic à la ligne
                row.style.cssText = rowStyle;
                row.title = tooltip;
                row.addEventListener('dblclick', () => editRequest(request));
                
                tableBody.appendChild(row);
            });

            // Auto-open a specific request if the URL contains ?open=<id>
            // (e.g. redirected from the planning editor via double-click)
            const urlOpenId = parseInt(new URLSearchParams(window.location.search).get('open'));
            if (urlOpenId && !window._autoOpenDone) {
                window._autoOpenDone = true;
                window.history.replaceState({}, '', window.location.pathname);
                editRequest(urlOpenId);
            }
        })
        .catch(error => {
            console.error('Error:', error);
            loadingIndicator.classList.add('d-none');
            showErrorToast('Erreur lors du chargement des demandes');
        })
        .finally(() => {
            requestAnimationFrame(() => window.scrollTo(0, scrollY));
        });
}

function exportRequests() {
    // Get filter values
    const teacherId = document.getElementById('filterTeacher').value;
    const startDate = document.getElementById('filterStartDate').value;
    const endDate = document.getElementById('filterEndDate').value;
    
    // Build query string
    const params = new URLSearchParams();
    if (teacherId) params.append('teacher_id', teacherId);
    if (startDate) params.append('start_date', startDate);
    if (endDate) params.append('end_date', endDate);
    
    // Open export URL
    window.open(`/export/csv?${params.toString()}`, '_blank');
    showSuccessToast('Export CSV en cours...');
}

function formatDate(dateString) {
    const date = new Date(dateString);
    const day = date.getDate().toString().padStart(2, '0');
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const year = date.getFullYear();
    return `${day}/${month}/${year}`;
}

function formatDateTime(dateTimeString) {
    const date = new Date(dateTimeString);
    const day = date.getDate().toString().padStart(2, '0');
    const month = (date.getMonth() + 1).toString().padStart(2, '0');
    const year = date.getFullYear();
    const hours = date.getHours().toString().padStart(2, '0');
    const minutes = date.getMinutes().toString().padStart(2, '0');
    return `${day}/${month}/${year} ${hours}:${minutes}`;
}

function getStatusBadge(request) {
    let badges = [];
    if (request.is_draft) {
        badges.push('<span class="badge" style="background-color:#adb5bd;">⏳ Cours régulier à vérifier</span>');
    }
    if (request.is_lab_test) {
        badges.push('<span class="badge" style="background-color:#fd7e14;">🧪 Test labo</span>');
    }
    if (request.prepared) {
        badges.push('<span class="badge bg-success">✅ Préparée</span>');
    } else {
        badges.push('<span class="badge bg-light text-dark">⏳ Non préparée</span>');
    }
    return badges.join(' ');
}

function getPreparedButton(request) {
    const buttonClass = request.prepared ? 'btn-outline-success' : 'btn-outline-secondary';
    const buttonText = request.prepared ? '✅ Préparée' : '⏳ Marquer préparée';
    return `<button class="btn btn-sm ${buttonClass}" onclick="togglePrepared(${request.id}); event.stopPropagation();">${buttonText}</button>`;
}

function getConfirmDraftButton(request) {
    if (!request.is_draft) return '';
    return `<button class="btn btn-sm btn-outline-dark" title="Confirmer que ce cours régulier n'a pas besoin de matériel (ou ouvrez-le pour en ajouter)" onclick="confirmDraftRequest(${request.id}); event.stopPropagation();">✅ Confirmer</button>`;
}

function confirmDraftRequest(requestId) {
    fetch(`/api/requests/${requestId}/confirm-draft`, { method: 'POST' })
        .then(r => { if (!r.ok) return r.json().then(e => { throw new Error(e.error); }); return r.json(); })
        .then(() => {
            showSuccessToast('Cours confirmé');
            loadRequests();
        })
        .catch(err => showErrorToast('Erreur : ' + err.message));
}

function togglePrepared(requestId) {
    togglePreparedWithRelated(requestId)
        .then(({ idsToToggle }) => {
            loadRequests();
            showSuccessToast(idsToToggle.length > 1 ? `${idsToToggle.length} demandes marquées comme préparées` : 'Statut mis à jour avec succès');
        })
        .catch(error => {
            console.error('Error:', error);
            showErrorToast('Erreur lors de la mise à jour du statut');
        });
}
