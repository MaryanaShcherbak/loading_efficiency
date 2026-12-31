let allRoutes = [];
let sortState = { key: null, dir: null }; // dir: 'asc' | 'desc' | null
const ROUTE_COLOR_META = {
  red:    { label: 'Червоний (статус)',         order: 1, dotClass: 'dot-red' },
  orange: { label: 'Помаранчевий (модиф. гр.)', order: 2, dotClass: 'dot-orange' },
  yellow: { label: 'Жовтий (позаплановий)',     order: 3, dotClass: 'dot-yellow' },
  green:  { label: 'Зелений (довозне авто)',    order: 4, dotClass: 'dot-green' },
  none:   { label: 'Без кольору',               order: 5, dotClass: 'dot-none' }
};
// Формат columnFilters: { [colKey]: { text: string, selected: Set<string> | null } }
let columnFilters = {};
let activeFilterColKey = null;
// Скрытые колонки и ручные правки "Місто приїзду" (сохраняются в браузере)
let hiddenColumns = new Set(JSON.parse(localStorage.getItem('hiddenColumns_v1') || '[]'));
let customDestCities = JSON.parse(localStorage.getItem('customDestCities_v1') || '{}');

function saveHiddenColumns() {
  localStorage.setItem('hiddenColumns_v1', JSON.stringify(Array.from(hiddenColumns)));
}

function applyCustomCitiesToRoutes(routes) {
  routes.forEach(r => {
    if (r.number && customDestCities[r.number] !== undefined) {
      r.destinationCity = customDestCities[r.number];
      r._destEdited = true;
    }
  });
}
function applyAmountsToRoutes(routes) {
  routes.forEach(r => {
    let total = 0;
    const bySeg = {};

    (r.scans || []).forEach(sc => {
      const amt = Number(sc.amount) || 0;
      if (!amt) return;
      total += amt;

      const seq = parseInt(sc.segmentSequence, 10);
      if (!isNaN(seq) && seq >= 1) {
        bySeg[seq] = (bySeg[seq] || 0) + amt;
      }
    });

    r.totalAmount = total > 0 ? total : null;
    for (const [seq, val] of Object.entries(bySeg)) {
      r[`amount${seq}`] = val;
    }
  });
}
window.addEventListener('DOMContentLoaded', () => {
  const yesterday = new Date();
  yesterday.setDate(yesterday.getDate() - 1);

  const fpConfig = {
    locale: 'uk',
    dateFormat: 'Y-m-d',   // значение для сервера (YYYY-MM-DD)
    altInput: true,
    altFormat: 'd.m.Y',    // отображение для пользователя (dd.mm.yyyy)
    defaultDate: yesterday,
    allowInput: true
  };

  flatpickr('#dateFrom', fpConfig);
  flatpickr('#dateTo', fpConfig);

  renderTable();
  const tableWrap = document.querySelector('.table-wrapper');
  if (tableWrap) {
    tableWrap.addEventListener('scroll', () => {
      // Когда до низа таблицы остаётся меньше 250px — подгружаем следующую пачку
      const distanceToBottom = tableWrap.scrollHeight - tableWrap.scrollTop - tableWrap.clientHeight;
      if (distanceToBottom < 250 && currentRenderedCount < currentFilteredRows.length) {
        appendNextRowsBatch();
      }
    });
  }
  checkServerStatus();
  setInterval(checkServerStatus, 5000);
});

document.addEventListener('click', () => {
  closeExcelFilterMenu();
  closeColumnsMenu();
});
function fmtWeight(val) {
  if (val === null || val === undefined || val === '') return '—';
  const num = Number(val);
  if (isNaN(num)) return String(val);
  return Math.round(num).toLocaleString('uk-UA');
}

function fmtFactDep(dtStr, row, idx) {
  const text = fmtTime(dtStr, row);
  if (text === '—') return text;

  const dev = row[`dev${idx}`];
  if (dev !== null && dev !== undefined) {
    if (dev > 0) return `<span class="val-late">${text}</span>`;
    return `<span class="val-early">${text}</span>`;
  }

  // Запасное сравнение строк дат, если dev не посчитан
  const sched = row[`schedDep${idx}`];
  if (sched && dtStr && !sched.startsWith('1900-01-01')) {
    return dtStr > sched
      ? `<span class="val-late">${text}</span>`
      : `<span class="val-early">${text}</span>`;
  }
  return text;
}

function startEditDestCity(event, tdEl, routeNumber) {
  event.stopPropagation();
  if (tdEl.querySelector('input')) return;

  const route = allRoutes.find(r => r.number === routeNumber);
  if (!route) return;

  const currentVal = route.destinationCity || '';
  const input = document.createElement('input');
  input.type = 'text';
  input.className = 'inline-edit-input';
  input.value = currentVal === '—' ? '' : currentVal;

  let isFinished = false;

  const commit = () => {
    if (isFinished) return;
    isFinished = true;

    const newVal = input.value.trim();
    const displayVal = newVal || '—';

    if (displayVal !== currentVal) {
      route.destinationCity = displayVal;
      route._destEdited = true;
      customDestCities[routeNumber] = displayVal;
      localStorage.setItem('customDestCities_v1', JSON.stringify(customDestCities));
      tdEl.classList.add('edited-mark'); // ставим оранжевую полоску слева
    }

    // Обновляем только эту ячейку без перерисовки всей таблицы и сброса скролла
    tdEl.innerText = displayVal;
  };

  const cancel = () => {
    if (isFinished) return;
    isFinished = true;
    tdEl.innerText = currentVal || '—';
  };

  input.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      commit();
    } else if (e.key === 'Escape') {
      e.preventDefault();
      cancel();
    }
  });

  input.addEventListener('blur', commit);
  input.addEventListener('click', e => e.stopPropagation());
  input.addEventListener('dblclick', e => e.stopPropagation());

  tdEl.innerHTML = '';
  tdEl.appendChild(input);
  input.focus();
  input.select();
}

function closeColumnsMenu() {
  const menu = document.getElementById('columnsMenu');
  if (menu) menu.style.display = 'none';
}
// Массовое выделение/снятие галочек зажатой кнопкой мыши (drag-to-toggle)
let isDragChecking = false;
let dragCheckTargetState = true;
let dragCheckMode = null; // 'columns' | 'excel'

document.addEventListener('mouseup', () => {
  isDragChecking = false;
  dragCheckMode = null;
});

function initDragCheckboxes(containerId, mode) {
  const container = document.getElementById(containerId);
  if (!container) return;

  container.onmousedown = (e) => {
    if (e.button !== 0) return;
    const item = e.target.closest('.excel-option-item');
    if (!item) return;

    const cb = item.querySelector('input[type="checkbox"]');
    if (!cb) return;

    e.preventDefault();
    isDragChecking = true;
    dragCheckMode = mode;
    dragCheckTargetState = !cb.checked;

    applyDragStateToItem(cb, dragCheckTargetState, mode);
  };

  container.onmouseover = (e) => {
    if (!isDragChecking || dragCheckMode !== mode) return;
    const item = e.target.closest('.excel-option-item');
    if (!item) return;

    const cb = item.querySelector('input[type="checkbox"]');
    if (!cb || cb.checked === dragCheckTargetState) return;

    applyDragStateToItem(cb, dragCheckTargetState, mode);
  };
}

function applyDragStateToItem(cb, state, mode) {
  cb.checked = state;
}
function applyColumnsVisibility() {
  const cbs = document.querySelectorAll('#columnsOptionsList input[type="checkbox"]');
  cbs.forEach(cb => {
    const colKey = cb.getAttribute('data-col-key');
    if (!colKey) return;
    if (cb.checked) {
      hiddenColumns.delete(colKey);
    } else {
      hiddenColumns.add(colKey);
    }
  });
  saveHiddenColumns();
  closeColumnsMenu();
  renderTable();
}

function toggleAllColumnsVisibility(showAll) {
  document.querySelectorAll('#columnsOptionsList .excel-option-item').forEach(item => {
    if (item.style.display !== 'none') {
      const cb = item.querySelector('input[type="checkbox"]');
      if (cb) cb.checked = showAll;
    }
  });
}

function resetColumnsVisibility() {
  hiddenColumns.clear();
  saveHiddenColumns();
  closeColumnsMenu();
  renderTable();
}
function openColumnsMenu(event) {
  event.stopPropagation();
  closeExcelFilterMenu();
  const menu = document.getElementById('columnsMenu');
  if (!menu) return;

  if (menu.style.display === 'flex') {
    closeColumnsMenu();
    return;
  }

  const allCols = buildDynamicColumns(getActiveNodeCount(), true);
  const listEl = document.getElementById('columnsOptionsList');
  document.getElementById('colSearchInput').value = '';

  listEl.innerHTML = allCols.map(c => {
    const isVisible = !hiddenColumns.has(c.key);
    return `
      <label class="excel-option-item" data-col-title="${c.title.toLowerCase()}">
        <input type="checkbox" data-col-key="${c.key}" ${isVisible ? 'checked' : ''} onclick="return false;">
        <span class="excel-option-text">${c.title}</span>
      </label>
    `;
  }).join('');

  initDragCheckboxes('columnsOptionsList', 'columns');

  const rect = event.currentTarget.getBoundingClientRect();
  menu.style.display = 'flex';

  const topPos = Math.max(8, rect.bottom + 4);
  const availHeight = window.innerHeight - topPos - 12;
  menu.style.maxHeight = `${Math.max(200, availHeight)}px`;

  const menuWidth = menu.offsetWidth || 285;
  const leftPos = Math.min(rect.left, window.innerWidth - menuWidth - 8);
  menu.style.left = `${Math.max(8, leftPos)}px`;
  menu.style.top = `${topPos}px`;

  document.getElementById('colSearchInput').focus();
}

function filterColumnsChecklist() {
  const q = document.getElementById('colSearchInput').value.trim().toLowerCase();
  document.querySelectorAll('#columnsOptionsList .excel-option-item').forEach(item => {
    const title = item.getAttribute('data-col-title') || '';
    item.style.display = !q || title.includes(q) ? 'flex' : 'none';
  });
}

function toggleSort(colKey) {
  if (sortState.key !== colKey) {
    sortState = { key: colKey, dir: 'asc' };
  } else if (sortState.dir === 'asc') {
    sortState.dir = 'desc';
  } else {
    sortState = { key: null, dir: null };
  }
  renderTable();
}

function closeExcelFilterMenu() {
  const menu = document.getElementById('excelFilterMenu');
  if (menu) menu.style.display = 'none';
  activeFilterColKey = null;
}

function getDisplayCellValue(col, row) {
  const val = col.tableVal ? col.tableVal(row) : col.raw(row);
  if (val === null || val === undefined || val === '') return '(Порожньо)';
  return String(val);
}

function openExcelFilterMenu(event, colKey) {
  event.stopPropagation();
  closeColumnsMenu();
  const menu = document.getElementById('excelFilterMenu');
  if (!menu) return;

  if (activeFilterColKey === colKey && menu.style.display === 'flex') {
    closeExcelFilterMenu();
    return;
  }

  activeFilterColKey = colKey;
  const cols = buildDynamicColumns(getActiveNodeCount(), true);
  const col = cols.find(c => c.key === colKey);
  if (!col) return;

  const counts = new Map();
  allRoutes.forEach(r => {
    const labels = col.filterValues
      ? col.filterValues(r)
      : [getDisplayCellValue(col, r)];
    labels.forEach(label => {
      counts.set(label, (counts.get(label) || 0) + 1);
    });
  });

  const uniqueValues = Array.from(counts.keys()).sort((a, b) => {
    if (a === '(Порожньо)') return 1;
    if (b === '(Порожньо)') return -1;
    return a.localeCompare(b, 'uk', { numeric: true });
  });

  const existing = columnFilters[colKey] || { text: '', selected: null };
  const colorSection = document.getElementById('excelColorSection');
  const colorListEl = document.getElementById('excelColorList');
  if (colorSection && colorListEl) {
    if (col.cellBg) {
      const colorCounts = { red: 0, orange: 0, yellow: 0, green: 0, none: 0 };
      allRoutes.forEach(r => {
        const ck = col.cellBg(r) || 'none';
        colorCounts[ck] = (colorCounts[ck] || 0) + 1;
      });

      const existingColors = existing.colors || null; // Set или null (все выбраны)
      colorListEl.innerHTML = Object.entries(ROUTE_COLOR_META).map(([cKey, meta]) => {
        const isChecked = existingColors === null || existingColors.has(cKey);
        return `
          <label class="excel-option-item">
            <input type="checkbox" class="excel-color-cb" value="${cKey}" ${isChecked ? 'checked' : ''}>
            <span class="color-dot ${meta.dotClass}"></span>
            <span class="excel-option-text">${meta.label}</span>
            <span class="excel-option-count">(${colorCounts[cKey] || 0})</span>
          </label>
        `;
      }).join('');
      colorSection.style.display = 'flex';
    } else {
      colorListEl.innerHTML = '';
      colorSection.style.display = 'none';
    }
  }
  const searchInput = document.getElementById('excelSearchInput');
  searchInput.value = existing.text || '';

  const hintEl = document.getElementById('excelFilterHint');
  hintEl.innerText = col.num
    ? 'Підказка: введіть текст або >30, <0, >=100, =0'
    : 'Підказка: введіть частину тексту або оберіть зі списку';

  const listEl = document.getElementById('excelOptionsList');
  listEl.innerHTML = uniqueValues.map(val => {
    const isChecked = existing.selected === null || existing.selected.has(val);
    const safeVal = val.replace(/"/g, '&quot;');
    return `
      <label class="excel-option-item" data-val="${safeVal.toLowerCase()}">
        <input type="checkbox" value="${safeVal}" ${isChecked ? 'checked' : ''} onclick="return false;">
        <span class="excel-option-text" title="${safeVal}">${val}</span>
        <span class="excel-option-count">(${counts.get(val)})</span>
      </label>
    `;
  }).join('');

  initDragCheckboxes('excelOptionsList', 'excel');

  const rect = event.currentTarget.getBoundingClientRect();
  menu.style.display = 'flex';

  const topPos = Math.max(8, rect.bottom + 4);
  const availHeight = window.innerHeight - topPos - 12;
  menu.style.maxHeight = `${Math.max(200, availHeight)}px`;

  const menuWidth = menu.offsetWidth || 265;
  const leftPos = Math.min(rect.left, window.innerWidth - menuWidth - 8);
  menu.style.left = `${Math.max(8, leftPos)}px`;
  menu.style.top = `${topPos}px`;

  filterExcelChecklist();
  searchInput.focus();
}

function filterExcelChecklist() {
  const q = document.getElementById('excelSearchInput').value.trim().toLowerCase();
  const isOperator = /^(>=|<=|>|<|=)\s*-?\d/.test(q);
  const items = document.querySelectorAll('#excelOptionsList .excel-option-item');

  items.forEach(item => {
    if (!q || isOperator) {
      item.style.display = 'flex';
    } else {
      const val = item.getAttribute('data-val') || '';
      item.style.display = val.includes(q) ? 'flex' : 'none';
    }
  });
}

function toggleAllExcelCheckboxes(checked) {
  const items = document.querySelectorAll('#excelOptionsList .excel-option-item');
  items.forEach(item => {
    if (item.style.display !== 'none') {
      const cb = item.querySelector('input[type="checkbox"]');
      if (cb) cb.checked = checked;
    }
  });
}

function applyCurrentExcelFilter() {
  if (!activeFilterColKey) return;
  const text = document.getElementById('excelSearchInput').value.trim();

  const allCbs = Array.from(document.querySelectorAll('#excelOptionsList input[type="checkbox"]'));
  const checkedCbs = allCbs.filter(cb => cb.checked);
  const selectedSet = (checkedCbs.length === allCbs.length)
    ? null
    : new Set(checkedCbs.map(cb => cb.value));

  const allColorCbs = Array.from(document.querySelectorAll('#excelColorList input.excel-color-cb'));
  const checkedColorCbs = allColorCbs.filter(cb => cb.checked);
  const selectedColors = (allColorCbs.length === 0 || checkedColorCbs.length === allColorCbs.length)
    ? null
    : new Set(checkedColorCbs.map(cb => cb.value));

  if (!text && selectedSet === null && selectedColors === null) {
    delete columnFilters[activeFilterColKey];
  } else {
    columnFilters[activeFilterColKey] = {
      text,
      selected: selectedSet,
      colors: selectedColors
    };
  }

  closeExcelFilterMenu();
  renderTable();
}

function sortByColumnColor() {
  if (!activeFilterColKey) return;
  // Переключаем специальный режим сортировки по цвету: 'color_asc' (цветные сверху) / 'color_desc'
  if (sortState.key === activeFilterColKey && sortState.dir === 'color_asc') {
    sortState = { key: activeFilterColKey, dir: 'color_desc' };
  } else {
    sortState = { key: activeFilterColKey, dir: 'color_asc' };
  }
  closeExcelFilterMenu();
  renderTable();
}

function clearCurrentExcelFilter() {
  if (!activeFilterColKey) return;
  delete columnFilters[activeFilterColKey];
  closeExcelFilterMenu();
  renderTable();
}

function resetColumnFilters() {
  columnFilters = {};
  sortState = { key: null, dir: null };
  closeExcelFilterMenu();
  renderTable();
}


function matchSingleColumn(col, row, filterObj) {
  if (!filterObj) return true;

  // --- НОВЫЙ БЛОК: проверка фильтра по цвету ячейки ---
  if (filterObj.colors && col.cellBg) {
    const rowColor = col.cellBg(row) || 'none';
    if (!filterObj.colors.has(rowColor)) return false;
  }
  // ----------------------------------------------------
  if (filterObj.selected !== null && filterObj.selected !== undefined) {
    if (col.filterValues) {
      const labels = col.filterValues(row);
      if (!labels.some(lbl => filterObj.selected.has(lbl))) return false;
    } else {
      const label = getDisplayCellValue(col, row);
      if (!filterObj.selected.has(label)) return false;
    }
  }

  const q = filterObj.text;
  if (!q) return true;

  if (col.filterValues) {
    const labels = col.filterValues(row);
    return labels.some(lbl => String(lbl).toLowerCase().includes(q.toLowerCase()));
  }

  const valToTest = col.sortVal ? col.sortVal(row) : (col.tableVal ? col.tableVal(row) : col.raw(row));
  if (valToTest === null || valToTest === undefined || valToTest === '') return false;

  if (col.num && typeof valToTest === 'number') {
    const matchOp = q.match(/^(>=|<=|>|<|=)\s*(-?\d+(?:[.,]\d+)?)$/);
    if (matchOp) {
      const op = matchOp[1];
      const target = parseFloat(matchOp[2].replace(',', '.'));
      if (op === '>') return valToTest > target;
      if (op === '<') return valToTest < target;
      if (op === '>=') return valToTest >= target;
      if (op === '<=') return valToTest <= target;
      if (op === '=') return valToTest === target;
    }
  }

  return String(valToTest).toLowerCase().includes(q.toLowerCase());
}

let nodeCountTimer = null;

function scheduleNodeCountRender() {
  clearTimeout(nodeCountTimer);
  nodeCountTimer = setTimeout(() => {
    renderTable();
  }, 700); // перерисовка через 0.7 сек после последнего клика
}

function changeNodeCount(delta) {
  const inp = document.getElementById('nodeCountInput');
  let val = parseInt(inp.value, 10) || 5;
  val = Math.min(12, Math.max(2, val + delta));
  inp.value = val;
  scheduleNodeCountRender();
}

function getActiveNodeCount() {
  const inp = document.getElementById('nodeCountInput');
  return Math.min(12, Math.max(2, parseInt(inp.value, 10) || 5));
}

async function uploadExcelFiles() {
  const routesInput = document.getElementById('excelRoutesFile');
  const scansInput = document.getElementById('excelScansFile');
  const statusMsg = document.getElementById('statusMsg');

  if (!routesInput.files || routesInput.files.length === 0) {
    alert('Оберіть хоча б один файл з рейсами (.xlsx)');
    return;
  }

  const formData = new FormData();
  for (const file of routesInput.files) {
    formData.append('routes_file', file);
  }
  if (scansInput.files && scansInput.files.length > 0) {
    for (const file of scansInput.files) {
      formData.append('scans_file', file);
    }
  }

  formData.append('date_from', document.getElementById('dateFrom').value);
  formData.append('date_to', document.getElementById('dateTo').value);
  formData.append('origin_frd', document.getElementById('originFrd').value.trim());
  formData.append('origin_code', document.getElementById('originCode').value.trim());
  formData.append('delivery_type', document.getElementById('deliveryType').value);
  formData.append('route_number', document.getElementById('routeNumber').value.trim());

  const totalFilesCount = routesInput.files.length + (scansInput.files ? scansInput.files.length : 0);
  statusMsg.innerText = `Обробка Excel файлів (${totalFilesCount} шт.)...`;
  statusMsg.style.color = '#f59e0b';

  try {
    const res = await fetch('http://127.0.0.1:5000/api/upload_excel', {
      method: 'POST',
      body: formData
    });
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Помилка обробки файлів');

    allRoutes = data.routes || [];
    yellowDopkaHistoryRef = null;
    remoteDopkaHistorySet = new Set();
    applyCustomCitiesToRoutes(allRoutes);
    applyAmountsToRoutes(allRoutes);
    columnFilters = {};
    sortState = { key: null, dir: null };

    if (data.maxSegments) {
      document.getElementById('nodeCountInput').value = Math.min(12, Math.max(2, data.maxSegments));
    }

    renderTable();
    checkPrevWeekDopkasInDwh();
    statusMsg.innerText = `Завантажено з ${totalFilesCount} файлів: ${allRoutes.length} рейсів (макс. вузлів: ${data.maxSegments || 2})`;
    statusMsg.style.color = '#4ade80';
  } catch (err) {
    statusMsg.innerText = 'Помилка: ' + err.message;
    statusMsg.style.color = '#ef4444';
  }
}

async function fetchRoutes() {
  const dateFrom = document.getElementById('dateFrom').value;
  const dateTo = document.getElementById('dateTo').value;
  const originFrd = document.getElementById('originFrd').value.trim();
  const originCode = document.getElementById('originCode').value.trim();
  const deliveryType = document.getElementById('deliveryType').value;
  const routeNumber = document.getElementById('routeNumber').value.trim();
  const statusMsg = document.getElementById('statusMsg');

  if (!dateFrom || !dateTo) {
    alert('Оберіть діапазон дат');
    return;
  }

  statusMsg.innerText = 'Завантаження даних з DWH...';
  statusMsg.style.color = '#38bdf8';

  const url = new URL('http://127.0.0.1:5000/api/routes');
  url.searchParams.append('date_from', dateFrom);
  url.searchParams.append('date_to', dateTo);
  if (originFrd) url.searchParams.append('origin_frd', originFrd);
  if (originCode) url.searchParams.append('origin_code', originCode);
  if (deliveryType) url.searchParams.append('delivery_type', deliveryType);
  if (routeNumber) url.searchParams.append('route_number', routeNumber);

  try {
    const res = await fetch(url);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || 'Помилка сервера');

    allRoutes = data.routes || [];
    yellowDopkaHistoryRef = null;
    remoteDopkaHistorySet = new Set();
    applyCustomCitiesToRoutes(allRoutes);
    applyAmountsToRoutes(allRoutes);
    if (data.maxSegments) {
      document.getElementById('nodeCountInput').value = Math.min(12, Math.max(2, data.maxSegments));
    }

    renderTable();
    checkPrevWeekDopkasInDwh();
    statusMsg.innerText = `Завантажено рейсів: ${allRoutes.length} (макс. вузлів: ${data.maxSegments || 2})`;
    statusMsg.style.color = '#4ade80';
  } catch (err) {
    statusMsg.innerText = 'Помилка: ' + err.message;
    statusMsg.style.color = '#ef4444';
  }
}

function getFilteredRoutes() {
  const cols = buildDynamicColumns(getActiveNodeCount());
  const colMap = Object.fromEntries(cols.map(c => [c.key, c]));

  let result = allRoutes.filter(r => {
    for (const [key, filterObj] of Object.entries(columnFilters)) {
      const col = colMap[key];
      if (!col) continue;
      if (!matchSingleColumn(col, r, filterObj)) return false;
    }
    return true;
  });

  if (sortState.key && sortState.dir) {
    const col = colMap[sortState.key];
    if (col) {
      if ((sortState.dir === 'color_asc' || sortState.dir === 'color_desc') && col.cellBg) {
        const mult = sortState.dir === 'color_asc' ? 1 : -1;
        result = [...result].sort((a, b) => {
          const ca = ROUTE_COLOR_META[col.cellBg(a) || 'none']?.order ?? 99;
          const cb = ROUTE_COLOR_META[col.cellBg(b) || 'none']?.order ?? 99;
          if (ca !== cb) return (ca - cb) * mult;
          return String(col.raw(a) || '').localeCompare(String(col.raw(b) || ''), 'uk', { numeric: true });
        });
      } else {
        const mult = sortState.dir === 'asc' ? 1 : -1;
        result = [...result].sort((a, b) => {
          const va = col.sortVal ? col.sortVal(a) : (col.tableVal ? col.tableVal(a) : col.raw(a));
          const vb = col.sortVal ? col.sortVal(b) : (col.tableVal ? col.tableVal(b) : col.raw(b));

          if (va === null || va === undefined || va === '') return 1;
          if (vb === null || vb === undefined || vb === '') return -1;

          if (typeof va === 'number' && typeof vb === 'number') {
            return (va - vb) * mult;
          }
          return String(va).localeCompare(String(vb), 'uk', { numeric: true }) * mult;
        });
      }
    }
  }

  return result;
}

function isLogisticViewEnabled() {
  const cb = document.getElementById('logisticTimeToggle');
  return cb ? cb.checked : false;
}

function toDisplayDtStr(dtStr, row) {
  if (!dtStr || dtStr.startsWith('1900-01-01')) return dtStr;
  if (!isLogisticViewEnabled()) return dtStr;

  const isIntercity = row && (row.isIntercity || row.deliveryTypeId === 2 || row.deliveryType === 'Міжрегіональна');
  if (!isIntercity) return dtStr;

  const hour = parseInt(dtStr.slice(11, 13), 10);
  if (!isNaN(hour) && hour < 12) {
    const yyyy = parseInt(dtStr.slice(0, 4), 10);
    const mm = parseInt(dtStr.slice(5, 7), 10) - 1;
    const dd = parseInt(dtStr.slice(8, 10), 10);
    const d = new Date(Date.UTC(yyyy, mm, dd));
    d.setUTCDate(d.getUTCDate() - 1);

    const newY = d.getUTCFullYear();
    const newM = String(d.getUTCMonth() + 1).padStart(2, '0');
    const newD = String(d.getUTCDate()).padStart(2, '0');
    return `${newY}-${newM}-${newD}${dtStr.slice(10)}`;
  }
  return dtStr;
}

function fmtTime(dtStr, row = null) {
  if (!dtStr || dtStr.startsWith('1900-01-01')) return '—';
  const target = row ? toDisplayDtStr(dtStr, row) : dtStr;
  const mm = target.slice(5, 7);
  const dd = target.slice(8, 10);
  const hhmm = target.slice(11, 16);
  return `${dd}.${mm} ${hhmm}`;
}

function fmtDiff(val) {
  if (val === null || val === undefined) return '—';
  const formatted = formatMinutesHHMM(val, true);
  if (val > 0) return `<span class="val-late">${formatted}</span>`;
  if (val < 0) return `<span class="val-early">${formatted}</span>`;
  return `<span>00:00</span>`;
}

function formatMinutesHHMM(val, showPlus = false) {
  if (val === null || val === undefined || isNaN(val)) return '—';
  const sign = val < 0 ? '-' : (val > 0 && showPlus ? '+' : '');
  const absMins = Math.abs(Math.round(val));
  const hours = Math.floor(absMins / 60);
  const mins = absMins % 60;
  const hh = String(hours).padStart(2, '0');
  const mm = String(mins).padStart(2, '0');
  return `${sign}${hh}:${mm}`;
}

function getStatusBadge(st) {
  const map = {
    'Доставлений': 'st-delivered',
    'Виконується': 'st-active',
    'Спланований': 'st-planned',
    'Створений': 'st-created',
    'Скасований': 'st-canceled'
  };
  return `<span class="badge ${map[st] || 'st-planned'}">${st}</span>`;
}
let yellowDopkaHistorySet = new Set();
let yellowDopkaHistoryRef = null;
let remoteDopkaHistorySet = new Set();

function isDopkaReason(reasonStr) {
  const reason = String(reasonStr || '').trim().toLowerCase();
  return reason.includes('допка') || reason.includes('extra vehicle');
}

function isDopkaYellow(r) {
  if (getRouteBgColor(r) !== 'yellow') return false;
  return isDopkaReason(r.creationReason || r.reason);
}
function getRoutePrimaryDtStr(r) {
  const candidates = [
    r.s1ScheduledDeparture,
    r.s2ScheduledDeparture,
    Array.isArray(r.segments) && r.segments[0] ? r.segments[0].scheduledDeparture : null,
    Array.isArray(r.segments) && r.segments[1] ? r.segments[1].scheduledDeparture : null
  ];

  for (const dt of candidates) {
    const s = String(dt || '').trim();
    if (s && s !== '—' && !s.startsWith('1900-01-01')) {
      return s;
    }
  }
  return null;
}
function getRouteEffectiveDay(r) {
  const s = getRoutePrimaryDtStr(r);
  if (!s) return null;

  const yyyy = parseInt(s.slice(0, 4), 10);
  const mm = parseInt(s.slice(5, 7), 10);
  const dd = parseInt(s.slice(8, 10), 10);
  if ([yyyy, mm, dd].some(Number.isNaN)) return null;

  const d = new Date(Date.UTC(yyyy, mm - 1, dd));
  const isIntercity = Boolean(
    r.isIntercity || r.deliveryTypeId === 2 || r.deliveryType === 'Міжрегіональна'
  );
  const hour = parseInt(s.slice(11, 13), 10);

  if (isIntercity && !Number.isNaN(hour) && hour < 12) {
    d.setUTCDate(d.getUTCDate() - 1);
  }

  return d.toISOString().slice(0, 10);
}
function getRouteTimeHHMM(r) {
  const s = getRoutePrimaryDtStr(r);
  if (!s) return null;
  const match = s.match(/(\d{2}:\d{2})/);
  return match ? match[1] : null;
}

function shiftIsoDay(dayStr, deltaDays) {
  const [y, m, d] = dayStr.split('-').map(Number);
  const dt = new Date(Date.UTC(y, m - 1, d));
  dt.setUTCDate(dt.getUTCDate() + deltaDays);
  return dt.toISOString().slice(0, 10);
}

function buildDopkaKey(originCity, destinationCity, hhmm, day) {
  return `${originCity.toLowerCase()}\u0000${destinationCity.toLowerCase()}\u0000${hhmm}\u0000${day}`;
}

function ensureYellowHistoryIndex() {
  if (yellowDopkaHistoryRef === allRoutes) return;

  const set = new Set();
  for (const r of allRoutes) {
    if (!isDopkaYellow(r)) continue;

    const orig = String(r.originCity || '').trim();
    const dest = String(r.destinationCity || '').trim();
    const hhmm = getRouteTimeHHMM(r);
    const day = getRouteEffectiveDay(r);

    if (!orig || !dest || !hhmm || !day) continue;
    set.add(buildDopkaKey(orig, dest, hhmm, day));
  }

  yellowDopkaHistorySet = set;
  yellowDopkaHistoryRef = allRoutes;
}

function getRouteFontColor(r) {
  if (!isDopkaYellow(r)) return null;

  const orig = String(r.originCity || '').trim();
  const dest = String(r.destinationCity || '').trim();
  const hhmm = getRouteTimeHHMM(r);
  const day = getRouteEffectiveDay(r);

  if (!orig || !dest || !hhmm || !day) return null;

  ensureYellowHistoryIndex();
  const prevWeekDay = shiftIsoDay(day, -7);
  const key = buildDopkaKey(orig, dest, hhmm, prevWeekDay);
  return (yellowDopkaHistorySet.has(key) || remoteDopkaHistorySet.has(key)) ? 'red' : null;
}
async function checkPrevWeekDopkasInDwh() {
  const routesSnapshot = allRoutes;
  if (!routesSnapshot || routesSnapshot.length === 0) return;

  // Ищем только те жёлтые допки, которые ещё НЕ покрашены в красный
  const prevDays = [];
  for (const r of routesSnapshot) {
    if (!isDopkaYellow(r)) continue;
    if (getRouteFontColor(r) === 'red') continue;

    const day = getRouteEffectiveDay(r);
    if (day) prevDays.push(shiftIsoDay(day, -7));
  }

  if (prevDays.length === 0) return;

  prevDays.sort();
  const minPrevDay = prevDays[0];
  const maxPrevDay = prevDays[prevDays.length - 1];

  try {
    const res = await fetch('http://127.0.0.1:5000/api/check_prev_dopkas', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ date_from: minPrevDay, date_to: maxPrevDay })
    });
    if (!res.ok) return;

    const data = await res.json();
    // Если пользователь уже успел загрузить другие данные — выходим
    if (allRoutes !== routesSnapshot) return;

    const dopkas = data.dopkas || [];
    let added = 0;

    for (const d of dopkas) {
      const orig = String(d.originCity || '').trim();
      const dest = String(d.destinationCity || '').trim();
      const hhmm = getRouteTimeHHMM(d);
      const day = getRouteEffectiveDay(d);
      if (!orig || !dest || !hhmm || !day) continue;

      const key = buildDopkaKey(orig, dest, hhmm, day);
      if (!remoteDopkaHistorySet.has(key)) {
        remoteDopkaHistorySet.add(key);
        added++;
      }
    }

    if (added > 0) {
      renderTable();
    }
  } catch (err) {
    // Тихо пропускаем, если нет подключения к DWH (например, работа с Excel без VPN)
    console.warn('Перевірка допок минулого тижня в DWH пропущена:', err.message);
  }
}
function getRouteBgColor(r) {
  const status = String(r.status || '').trim().toLowerCase();
  const isNotPlanned = String(r.planned || '').trim().toLowerCase() === 'ні';
  const reason = String(r.creationReason || '').trim().toLowerCase();

  // 1. Красный: Статус рейса Скасований / Спланований / Створений
  if (['скасований', 'скасовано', 'спланований', 'сплановано', 'створений', 'створено'].includes(status)) {
    return 'red';
  }

  // 2. Зелёный: Неплановый + Причина створення содержит 'довозне авто'
  if (isNotPlanned && reason.includes('довозне авто')) {
    return 'green';
  }

  // 3. Оранжевый (Модифікація графіку): Неплановый + Перецеп / заміщення / Перегруз / Schedule
  if (
    isNotPlanned &&
    (reason.includes('schedule') ||
     reason.includes('заміщення') ||
     reason.includes('перецеп') ||
     reason.includes('перегруз'))
  ) {
    return 'orange';
  }

  // 4. Жёлтый: только Неплановый + Причина створення содержит 'допка' или 'extra vehicle'
  if (isNotPlanned && isDopkaReason(reason)) {
    return 'yellow';
  }

  return null;
}
function getRouteDepartureRegions(r) {
  const isIntercity = Boolean(
    r.isIntercity || r.deliveryTypeId === 2 || r.deliveryType === 'Міжрегіональна'
  );

  // Для Регіональна, Локальна, Адресна — только первый регион
  if (!isIntercity || !Array.isArray(r.segments) || r.segments.length === 0) {
    const val = r.originFRD;
    return [val && val !== '—' ? String(val).trim() : '(Порожньо)'];
  }

  // Для Міжрегіональна — собираем группы регионов подряд без дублей
  const groups = [];
  const pushRegion = (reg) => {
    const clean = String(reg || '').trim();
    if (!clean || clean === '—') return;
    if (groups.length === 0 || groups[groups.length - 1] !== clean) {
      groups.push(clean);
    }
  };

  r.segments.forEach(s => {
    pushRegion(s.originFRD);
    pushRegion(s.destinationFRD);
  });

  if (groups.length === 0) {
    const val = r.originFRD;
    return [val && val !== '—' ? String(val).trim() : '(Порожньо)'];
  }

  // Отбрасываем последнюю группу (если групп больше одной)
  if (groups.length > 1) {
    groups.pop();
  }

  // Возвращаем уникальные регионы выезда (чтобы не дублировать счётчик в фильтре)
  return Array.from(new Set(groups));
}
function buildDynamicColumns(nodeCount, includeHidden = false) {
  const cols = [
    { key: 'deliveryType', title: 'Тип доставки', render: r => r.deliveryType || '—', raw: r => r.deliveryType },
    {
      key: 'originFRD',
      title: 'Регіон виїзду',
      calc: true,
      filterValues: r => getRouteDepartureRegions(r),
      render: r => r.originFRD,
      raw: r => r.originFRD
    },
    { key: 'originCity', title: 'Місто виїзду', calc: true, render: r => r.originCity, raw: r => r.originCity },
    { key: 'destinationCity', title: 'Місто приїзду',calc: true,editableDest: true,render: r => r.destinationCity || '—', raw: r => r.destinationCity},
    { key: 'number', title: 'Рейс', render: r => `<b>${r.number}</b>`, raw: r => r.number },
    { key: 'routeScheduleCode', title: 'Графік', render: r => r.routeScheduleCode || '—', raw: r => r.routeScheduleCode },
    { key: 'status', title: 'Статус рейсу', calc: true, render: r => getStatusBadge(r.status), raw: r => r.status },
    { key: 'creationReason', title: 'Причина створення', render: r => r.creationReason || '—', raw: r => r.creationReason },
    {
      key: 'route',
      title: 'Маршрут',
      cellBg: r => getRouteBgColor(r),
      fontColor: r => getRouteFontColor(r),
      render: r => r.route || '—',
      raw: r => r.route
    },
    { key: 'isDeadline', title: 'Дедлайн', render: r => r.isDeadline || '—', raw: r => r.isDeadline }
  ];

  for (let i = 1; i <= nodeCount; i++) {
    cols.push(
      {
        key: `schedDep${i}`,
        title: `Графік виїзду ${i}`,
        groupStart: i === 1,
        render: r => fmtTime(r[`schedDep${i}`], r),
        tableVal: r => toDisplayDtStr(r[`schedDep${i}`], r),
        raw: r => r[`schedDep${i}`]
      },
        {
        key: `actDep${i}`,
        title: `Факт виїзду ${i}`,
        render: r => fmtFactDep(r[`actDep${i}`], r, i),
        tableVal: r => toDisplayDtStr(r[`actDep${i}`], r),
        raw: r => r[`actDep${i}`]
        }
    );
  }

    cols.push({
    key: 'totalWeight',
    title: 'Вага',
    num: true,
    calc: true,
    groupStart: true,
    render: r => `<b>${fmtWeight(r.totalWeight)}</b>`,
    raw: r => (r.totalWeight !== null && r.totalWeight !== undefined ? Math.round(r.totalWeight) : '')
    });
    for (let i = 1; i <= nodeCount; i++) {
    cols.push({
        key: `weight${i}`,
        title: `Вага ${i}`,
        num: true,
        calc: true,
        render: r => fmtWeight(r[`weight${i}`]),
        raw: r => (r[`weight${i}`] !== null && r[`weight${i}`] !== undefined ? Math.round(r[`weight${i}`]) : '')
    });
    }   
    cols.push({
      key: 'totalAmount',
      title: 'К-ть ШК',
      num: true,
      calc: true,
      groupStart: true,
      render: r => `<b>${fmtWeight(r.totalAmount)}</b>`,
      raw: r => (r.totalAmount !== null && r.totalAmount !== undefined ? Math.round(r.totalAmount) : '')
    });

    for (let i = 1; i <= nodeCount; i++) {
      cols.push({
        key: `amount${i}`,
        title: `К-ть ШК ${i}`,
        num: true,
        calc: true,
        render: r => fmtWeight(r[`amount${i}`]),
        raw: r => (r[`amount${i}`] !== null && r[`amount${i}`] !== undefined ? Math.round(r[`amount${i}`]) : '')
      });
    }

  cols.push(
    { key: 'scheduledVehicleType', title: 'Тип ТЗ План', groupStart: true, render: r => r.scheduledVehicleType || '—', raw: r => r.scheduledVehicleType },
    { key: 'actualVehicleType', title: 'Тип ТЗ Факт', render: r => r.actualVehicleType || '—', raw: r => r.actualVehicleType },
    { key: 'routeScheduleNote', title: 'Наряд', render: r => r.routeScheduleNote || '—', raw: r => r.routeScheduleNote },
    { key: 'scanNumbersStr', title: 'Відомості', render: r => `<span title="${r.scanNumbersStr}">${r.scansCount > 0 ? `${r.scansCount} шт.` : '—'}</span>`, raw: r => r.scanNumbersStr },
    { key: 'routeScheduleNumber', title: 'Цифра DAX', render: r => r.routeScheduleNumber || '—', raw: r => r.routeScheduleNumber },
    { key: 'isHiredCar', title: 'Найм', render: r => r.isHiredCar || '—', raw: r => r.isHiredCar },
    { key: 'vehicle', title: 'Номер ТЗ', render: r => r.vehicle || '—', raw: r => r.vehicle },
    { key: 'partner', title: 'Партнер', render: r => r.partner || '—', raw: r => r.partner },
    { key: 'loadPct', title: '%', num: true, calc: true, render: r => `<span class="${r.loadPct < 50 ? 'val-warn' : ''}">${r.loadPct}%</span>`, raw: r => r.loadPct },
    { key: 'capacity', title: 'Місткість', num: true, render: r => fmtWeight(r.capacity), raw: r => r.capacity },
    { key: 'mileage', title: 'Км', num: true, calc: true, render: r => r.mileage, raw: r => r.mileage },
    { key: 'loadingType', title: 'Тип завантаження', render: r => r.loadingType || '—', raw: r => r.loadingType },
    { key: 'expenseType', title: 'Тип витрат', render: r => r.expenseType || '—', raw: r => r.expenseType }
  );

  for (let i = 1; i <= nodeCount; i++) {
    cols.push({
      key: `dev${i}`, title: `Відхилення ${i}`, num: true, calc: true, groupStart: i === 1,
      render: r => fmtDiff(r[`dev${i}`]),
      sortVal: r => r[`dev${i}`],
      raw: r => formatMinutesHHMM(r[`dev${i}`], true)
    });
  }

  for (let i = 1; i <= nodeCount; i++) {
    cols.push({
      key: `loadEnd${i}`,
      title: `Сегмент ${i}`,
      groupStart: i === 1,
      render: r => fmtTime(r[`loadEnd${i}`], r),
      tableVal: r => toDisplayDtStr(r[`loadEnd${i}`], r),
      raw: r => r[`loadEnd${i}`]
    });
  }

  for (let i = 1; i <= nodeCount; i++) {
    cols.push({
      key: `idle${i}`, title: `Простой ${i}`, num: true, calc: true, groupStart: i === 1,
      render: r => fmtDiff(r[`idle${i}`]),
      sortVal: r => r[`idle${i}`],
      raw: r => formatMinutesHHMM(r[`idle${i}`], true)
    });
  }

  cols.push(
    { key: 'note', title: 'Коментар диспетчера', groupStart: true, render: r => r.note || '—', raw: r => r.note },
    { key: 'containersStr', title: 'Контейнери', groupStart: true, render: r => r.containersStr || '—', raw: r => r.containersStr },
    { key: 'containerTypesStr', title: 'Тип контейнера', render: r => r.containerTypesStr || '—', raw: r => r.containerTypesStr },
    { key: 'bdfNumbersStr', title: 'Відомість БДФ', render: r => r.bdfNumbersStr || '—', raw: r => r.bdfNumbersStr }
  );
  return includeHidden ? cols : cols.filter(c => !hiddenColumns.has(c.key));
}
const ROWS_BATCH_SIZE = 200; // сколько строк подгружать за один раз
let currentFilteredRows = [];
let currentRenderedCount = 0;

function buildRowsHtml(rowsSlice, startIdx, cols) {
  return rowsSlice.map((r, offset) => {
    const idx = startIdx + offset;
    return `
      <tr class="data-row" ondblclick="openRouteDetails(${idx})" title="Подвійний клік для перегляду деталей рейсу">
        ${cols.map(c => {
          const bgKey = c.cellBg ? c.cellBg(r) : null;
          const fontKey = c.fontColor ? c.fontColor(r) : null;
          const extraCls = [
            c.groupStart ? 'seg-group' : '',
            bgKey ? `cell-bg-${bgKey}` : '',
            fontKey ? `cell-font-${fontKey}` : ''
          ].filter(Boolean).join(' ');

          if (c.editableDest) {
            const safeNum = String(r.number || '').replace(/'/g, "\\'");
            const editedCls = r._destEdited ? 'edited-mark' : '';
            return `<td class="editable-cell ${editedCls} ${extraCls}" onclick="startEditDestCity(event, this, '${safeNum}')" ondblclick="event.stopPropagation()" title="Натисніть, щоб змінити місто приїзду">${c.render(r)}</td>`;
          }
          return `<td class="${extraCls}">${c.render(r)}</td>`;
        }).join('')}
      </tr>
    `;
  }).join('');
}

function appendNextRowsBatch() {
  if (currentRenderedCount >= currentFilteredRows.length) return;

  const tbody = document.getElementById('tableBody');
  const oldSentinel = document.getElementById('loadMoreRow');
  if (oldSentinel) oldSentinel.remove();

  const cols = buildDynamicColumns(getActiveNodeCount());
  const nextSlice = currentFilteredRows.slice(
    currentRenderedCount,
    currentRenderedCount + ROWS_BATCH_SIZE
  );

  const html = buildRowsHtml(nextSlice, currentRenderedCount, cols);
  tbody.insertAdjacentHTML('beforeend', html);
  currentRenderedCount += nextSlice.length;

  // Если остались ещё строки — добавляем компактную плашку-индикатор внизу
  if (currentRenderedCount < currentFilteredRows.length) {
    const remaining = currentFilteredRows.length - currentRenderedCount;
    const moreHtml = `
      <tr id="loadMoreRow">
        <td colspan="${cols.length}" style="text-align:center; padding: 10px; color: var(--accent); background: #162032; cursor: pointer;" onclick="appendNextRowsBatch()">
          Показано <b>${currentRenderedCount}</b> із <b>${currentFilteredRows.length}</b> рейсів — прокрутіть нижче або натисніть сюди, щоб завантажити ще (${Math.min(ROWS_BATCH_SIZE, remaining)} шт.)
        </td>
      </tr>
    `;
    tbody.insertAdjacentHTML('beforeend', moreHtml);
  }
}
function renderTable() {
  const rows = getFilteredRoutes();
  const nodeCount = getActiveNodeCount();
  const cols = buildDynamicColumns(nodeCount);

  const thead = document.getElementById('tableHead');
  const tbody = document.getElementById('tableBody');

  const titlesHtml = cols.map(c => {
    let arrow = '';
    if (sortState.key === c.key && sortState.dir) {
      const icon = sortState.dir.startsWith('color')
        ? '🎨'
        : (sortState.dir === 'asc' ? '▲' : '▼');
      arrow = `<span class="sort-icon">${icon}</span>`;
    }
    return `<th class="sortable ${c.calc ? 'calc-col' : ''} ${c.groupStart ? 'seg-group' : ''}" onclick="toggleSort('${c.key}')">${c.title}${arrow}</th>`;
  }).join('');

  const filtersHtml = cols.map(c => {
    const f = columnFilters[c.key];
    let btnText = 'Усі';
    if (f) {
      const parts = [];
      if (f.colors) parts.push(`Кольори: ${f.colors.size}`);
      if (f.text) parts.push(f.text);
      if (f.selected) parts.push(`Обрано: ${f.selected.size}`);
      if (parts.length) btnText = parts.join(' | ');
    }
    return `<th class="${c.groupStart ? 'seg-group' : ''}">
      <button type="button" class="col-filter-btn ${f ? 'active-filter' : ''}" onclick="openExcelFilterMenu(event, '${c.key}')">
        <span class="col-filter-label">${btnText}</span>
        <span>▾</span>
      </button>
    </th>`;
  }).join('');

  thead.innerHTML = `<tr>${titlesHtml}</tr><tr class="filter-row">${filtersHtml}</tr>`;

  // Обновление KPI
  document.getElementById('kpiCount').innerText = rows.length;
  const sumW = rows.reduce((acc, r) => acc + (r.totalWeight || 0), 0);
  document.getElementById('kpiWeight').innerText = Math.round(sumW).toLocaleString('uk-UA');

  const validLoads = rows.filter(r => r.loadPct > 0);
  const avgLoad = validLoads.length ? (validLoads.reduce((a, r) => a + r.loadPct, 0) / validLoads.length).toFixed(1) : 0;
  document.getElementById('kpiLoadPct').innerText = `${avgLoad}%`;

  const sumKm = rows.reduce((acc, r) => acc + (r.mileage || 0), 0);
  document.getElementById('kpiMileage').innerText = Math.round(sumKm).toLocaleString('uk-UA');

  const lateCnt = rows.filter(r => r.dev1 !== null && r.dev1 > 0).length;
  document.getElementById('kpiLateCount').innerText = lateCnt;

  const validIdles = rows.filter(r => r.idle1 !== null && r.idle1 >= 0);
  const avgIdle = validIdles.length ? Math.round(validIdles.reduce((a, r) => a + r.idle1, 0) / validIdles.length) : 0;
  document.getElementById('kpiAvgIdle').innerText = formatMinutesHHMM(avgIdle, false);

  currentFilteredRows = rows;
  currentRenderedCount = 0;

  const tableWrap = document.querySelector('.table-wrapper');
  if (tableWrap) tableWrap.scrollTop = 0;

  if (rows.length === 0) {
    tbody.innerHTML = `<tr><td colspan="${cols.length}" style="text-align:center; padding: 25px; color: var(--text-muted);">Немає даних для відображення</td></tr>`;
    return;
  }

  tbody.innerHTML = '';
  appendNextRowsBatch();
}

function openRouteDetails(filteredIdx) {
  const r = currentFilteredRows[filteredIdx];
  if (!r) return;

  document.getElementById('modalTitle').innerText = `Рейс ${r.number} (${r.route || ''}) — ${r.status}`;

  const segHtml = (r.segments || []).map(s => `
    <tr>
      <td><b>${s.segment}</b></td>
      <td>${s.originCode} (${s.originCity}) → ${s.destinationCode} (${s.destinationCity})</td>
      <td>${fmtTime(s.scheduledDeparture, r)}</td>
      <td>${fmtTime(s.actualDeparture, r)}</td>
      <td>${fmtTime(s.scheduledArrival, r)}</td>
      <td>${fmtTime(s.actualArrival, r)}</td>
      <td>${s.mileage !== null && s.mileage !== undefined ? Number(s.mileage).toFixed(1) : '0.0'} км</td>
    </tr>
  `).join('');

  const scanHtml = (r.scans || []).map(sc => `
    <tr>
      <td>${sc.segmentSequence}</td>
      <td><b>${sc.scanNumber}</b></td>
      <td>${sc.whCreat} → ${sc.whRec}</td>
      <td>${fmtTime(sc.dateTime, r)}</td>
      <td>${fmtTime(sc.dateTimeEnd, r)}</td>
      <td>${sc.weight ?? 0} кг</td>
      <td>${sc.amount ?? 0}</td>
      <td>${sc.containers || '—'}</td>
      <td>${sc.containerTypes || '—'}</td>
      <td>${sc.bdfNumbers || '—'}</td>
    </tr>
  `).join('');

  document.getElementById('modalContent').innerHTML = `
    <div>
      <div class="sub-title">Сегменти рейсу (${r.segments.length})</div>
      <table>
        <thead>
          <tr>
            <th>№</th><th>Напрямок</th><th>Гр. виїзду</th><th>Факт виїзду</th><th>Гр. приїзду</th><th>Факт приїзду</th><th>Пробіг</th>
          </tr>
        </thead>
        <tbody>${segHtml || '<tr><td colspan="7">Немає даних</td></tr>'}</tbody>
      </table>
    </div>
    <div>
      <div class="sub-title">Відомості завантаження (${r.scans.length})</div>
      <table>
        <thead>
          <tr>
            <th>Сегм.</th><th>№ Відомості</th><th>Склад Відпр. → Отрим.</th><th>Створено</th><th>Закінчення завант.</th><th>Вага</th><th>ШК</th><th>Контейнер</th><th>Тип контейнера</th><th>Відомість БДФ</th>
          </tr>
        </thead>
        <tbody>${scanHtml || '<tr><td colspan="10">Відомості відсутні</td></tr>'}</tbody>
      </table>
    </div>
  `;

  document.getElementById('detailModal').style.display = 'flex';
}

function closeModal() {
  document.getElementById('detailModal').style.display = 'none';
}

function openHelpModal() {
  document.getElementById('helpModal').style.display = 'flex';
}

function closeHelpModal() {
  document.getElementById('helpModal').style.display = 'none';
}

async function exportExcel() {
  const rows = getFilteredRoutes();
  if (!rows.length) {
    alert('Немає даних для експорту');
    return;
  }

  const statusMsg = document.getElementById('statusMsg');
  const prevText = statusMsg.innerText;
  const prevColor = statusMsg.style.color;
  statusMsg.innerText = 'Формування Excel файлу...';
  statusMsg.style.color = '#38bdf8';

  // Берём только видимые колонки (не скрытые через 👁 Колонки)
  const cols = buildDynamicColumns(getActiveNodeCount(), false);
  const headers = cols.map(c => c.title);

  const exportRows = rows.map(r =>
    cols.map(c => {
      // Для дат учитываем переключатель "Логістична доба", если есть tableVal
      let val = c.raw(r);
      if (val === null || val === undefined) val = '';
      return {
        val: val,
        bg: c.cellBg ? c.cellBg(r) : null,
        fontColor: c.fontColor ? c.fontColor(r) : null
      };
    })
  );

  const dateFrom = document.getElementById('dateFrom').value || 'export';
  const filename = `routes_efficiency_${dateFrom}.xlsx`;

  try {
    const res = await fetch('http://127.0.0.1:5000/api/export_excel', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ headers, rows: exportRows, filename })
    });

    if (!res.ok) {
      const errData = await res.json().catch(() => ({}));
      throw new Error(errData.error || 'Помилка формування Excel');
    }

    const blob = await res.blob();
    const link = document.createElement('a');
    link.href = URL.createObjectURL(blob);
    link.download = filename;
    link.click();
    URL.revokeObjectURL(link.href);

    statusMsg.innerText = prevText;
    statusMsg.style.color = prevColor;
  } catch (err) {
    statusMsg.innerText = 'Помилка експорту: ' + err.message;
    statusMsg.style.color = '#ef4444';
  }
}
async function checkServerStatus() {
  const badge = document.getElementById('serverStatusBadge');
  if (!badge) return;

  try {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), 2000);

    const res = await fetch('http://127.0.0.1:5000/api/ping', {
      signal: controller.signal
    });
    clearTimeout(timer);

    if (res.ok) {
      badge.classList.remove('server-offline');
      badge.classList.add('server-online');
      badge.innerHTML = 'Сервер запущено';
      return;
    }
  } catch (e) {
    // Сервер не отвечает
  }

  badge.classList.remove('server-online');
  badge.classList.add('server-offline');
  badge.innerHTML = 'Перед початком роботи<br>запустіть сервер';
}