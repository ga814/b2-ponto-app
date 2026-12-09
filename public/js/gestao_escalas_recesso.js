// ============================================================================
// B2 PONTO — GESTÃO DE ESCALAS E JORNADAS, RECESSO DE FIM DE ANO & PRIVACIDADE
// ============================================================================

(function () {
    // 1. Interceptor global de fetch para enviar Bearer token automaticamente em /api/*
    const _origFetch = window.fetch.bind(window);
    window.fetch = function (input, init = {}) {
        const url = typeof input === 'string' ? input : (input && input.url ? input.url : '');
        if (url.startsWith('/api/') && !url.startsWith('/api/auth/login')) {
            const token = localStorage.getItem('b2_ponto_token');
            if (token) {
                const headers = new Headers(init.headers || (typeof input !== 'string' ? input.headers : undefined) || {});
                if (!headers.has('Authorization')) {
                    headers.set('Authorization', 'Bearer ' + token);
                }
                init = { ...init, headers };
            }
        }
        return _origFetch(input, init);
    };
})();

const DIAS_SEMANA_LABELS = [
    { key: '1', label: 'Segunda-feira' },
    { key: '2', label: 'Terça-feira' },
    { key: '3', label: 'Quarta-feira' },
    { key: '4', label: 'Quinta-feira' },
    { key: '5', label: 'Sexta-feira' },
    { key: '6', label: 'Sábado' },
    { key: '0', label: 'Domingo' }
];

let cacheEscalasRh = [];
let cacheAtribuicoesRh = [];
let cacheRecessosRh = [];
let cacheColabsAtivosGestao = [];

function formatDataBRLocal(iso) {
    if (!iso || typeof iso !== 'string') return '--/--/----';
    const p = iso.split('-');
    return p.length === 3 ? `${p[2]}/${p[1]}/${p[0]}` : iso;
}

function parseHHMMToMin(v) {
    if (!v || !v.includes(':')) return null;
    const [h, m] = v.split(':').map(Number);
    if (Number.isNaN(h) || Number.isNaN(m)) return null;
    return h * 60 + m;
}

async function garantirColaboradoresCache() {
    try {
        const res = await fetch('/api/colaboradores');
        const list = await res.json();
        if (Array.isArray(list)) {
            cacheColabsAtivosGestao = list.filter(c => c.ativo !== false);
        }
    } catch (e) {}
    return cacheColabsAtivosGestao;
}

// ============================================================================
// MÓDULO 1: GESTÃO DE ESCALAS E JORNADAS (ADMIN)
// ============================================================================
async function carregarEscalasRh() {
    const empFiltro = document.getElementById('filtroEscalaEmpresa')?.value || 'todas';
    const incluirInativas = document.getElementById('chkEscalaInativas')?.checked ? '1' : '0';
    const listEl = document.getElementById('listaEscalasRh');
    const atribEl = document.getElementById('listaAtribuicoesEscalaRh');
    if (listEl) listEl.innerHTML = '<p class="text-slate-400 text-xs text-center py-4">Carregando escalas...</p>';

    await garantirColaboradoresCache();
    preencherCheckboxesColabsEscala();

    try {
        const res = await fetch(`/api/escalas?empresa=${encodeURIComponent(empFiltro)}&incluir_inativas=${incluirInativas}`);
        const data = await res.json();
        if (!res.ok) throw new Error(data.error || 'Erro ao carregar escalas');

        cacheEscalasRh = data.escalas || [];
        cacheAtribuicoesRh = data.atribuicoes || [];

        const selAplicar = document.getElementById('selectEscalaAplicar');
        if (selAplicar) {
            const ativas = cacheEscalasRh.filter(e => e.ativa !== false);
            selAplicar.innerHTML = ativas.map(e =>
                `<option value="${e.id}">${e.nome} (${e.carga_horaria_semanal}h/sem · ${e.empresa})</option>`
            ).join('');
        }

        if (listEl) {
            if (cacheEscalasRh.length === 0) {
                listEl.innerHTML = '<p class="text-slate-400 text-xs text-center py-6">Nenhuma escala encontrada para o filtro selecionado.</p>';
            } else {
                listEl.innerHTML = cacheEscalasRh.map(e => {
                    const badgeMap = {
                        vigente: '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300 border border-emerald-500/40">Vigente</span>',
                        futura: '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-sky-500/20 text-sky-300 border border-sky-500/40">Futura</span>',
                        encerrada: '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-600/40 text-slate-300 border border-slate-500/40">Encerrada</span>',
                        inativa: '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/20 text-rose-300 border border-rose-500/40">Inativa</span>'
                    };
                    const seg = e.dias_semana?.['1'];
                    const sex = e.dias_semana?.['5'];
                    const resumoDias = seg?.trabalha
                        ? `Seg–Qui: ${seg.entrada}–${seg.saida} (Int. ${seg.intervalo_minutos || 0}m) | Sex: ${sex?.trabalha ? `${sex.entrada}–${sex.saida}` : 'Folga'}`
                        : 'Escala personalizada por dia';

                    return `
                        <div class="bg-slate-900/90 border border-slate-700 rounded-2xl p-4 space-y-2.5">
                            <div class="flex flex-wrap items-start justify-between gap-2">
                                <div>
                                    <div class="flex flex-wrap items-center gap-2">
                                        <h4 class="font-bold text-white text-sm">${e.nome}</h4>
                                        ${badgeMap[e.status_vigencia] || ''}
                                        <span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-orange-500/15 text-orange-300 border border-orange-500/30">${e.empresa || 'Todas'}</span>
                                        <span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-800 text-slate-200 border border-slate-600">${e.carga_horaria_semanal}h/sem (${e.escala_tipo || '5x2'})</span>
                                    </div>
                                    <p class="text-[11px] text-slate-400 mt-1">${resumoDias}</p>
                                    <p class="text-[10px] text-slate-400 mt-0.5">
                                        Vigência: <strong class="text-slate-200">${formatDataBRLocal(e.vigencia_inicio)}</strong>${e.vigencia_fim ? ` até <strong class="text-slate-200">${formatDataBRLocal(e.vigencia_fim)}</strong>` : ' em diante'}
                                        · Calculado: <strong class="text-emerald-400">${e.carga_calculada_horas}h/sem</strong>
                                    </p>
                                </div>
                                <div class="flex flex-wrap items-center gap-1.5">
                                    <button onclick="abrirFormEscala('${e.id}')" class="px-2.5 py-1.5 bg-slate-800 hover:bg-slate-700 border border-slate-600 text-white rounded-lg text-[11px] font-bold">Editar</button>
                                    <button onclick="duplicarEscalaRh('${e.id}')" class="px-2.5 py-1.5 bg-sky-500/15 hover:bg-sky-500/25 border border-sky-500/40 text-sky-300 rounded-lg text-[11px] font-bold">Duplicar</button>
                                    <button onclick="alternarStatusEscalaRh('${e.id}', ${e.ativa === false ? 'true' : 'false'})" class="px-2.5 py-1.5 ${e.ativa === false ? 'bg-emerald-500/15 text-emerald-300 border-emerald-500/40' : 'bg-rose-500/15 text-rose-300 border-rose-500/40'} border rounded-lg text-[11px] font-bold">${e.ativa === false ? 'Reativar' : 'Desativar'}</button>
                                </div>
                            </div>
                        </div>
                    `;
                }).join('');
            }
        }

        if (atribEl) {
            if (cacheAtribuicoesRh.length === 0) {
                atribEl.innerHTML = '<p class="text-slate-400 text-xs text-center py-3">Nenhuma atribuição individual/coletiva extra cadastrada (as escalas padrão por empresa já estão ativas automaticamente).</p>';
            } else {
                atribEl.innerHTML = cacheAtribuicoesRh.map(a => `
                    <div class="p-3 bg-slate-900 border border-slate-700/80 rounded-xl flex flex-wrap items-center justify-between gap-2 text-xs">
                        <div>
                            <strong class="text-white">${a.tipo === 'colaborador' ? `👤 ${a.colaborador_nome}` : `🏢 ${a.empresa}`}</strong>
                            <span class="text-slate-400 block text-[11px]">Escala: <strong class="text-orange-300">${a.escala_nome}</strong> · Vigência: ${formatDataBRLocal(a.vigencia_inicio)}${a.vigencia_fim ? ' até ' + formatDataBRLocal(a.vigencia_fim) : ' em diante'}</span>
                        </div>
                        <span class="px-2 py-0.5 rounded-full text-[10px] font-bold ${a.status_vigencia === 'futura' ? 'bg-sky-500/20 text-sky-300' : 'bg-emerald-500/20 text-emerald-300'}">${a.status_vigencia}</span>
                    </div>
                `).join('');
            }
        }

        carregarHistoricoEscalasRh();
        if (window.lucide) lucide.createIcons();
    } catch (e) {
        if (listEl) listEl.innerHTML = `<p class="text-rose-400 text-xs text-center py-4">Erro: ${e.message}</p>`;
    }
}

function renderTabelaDiasFormEscala(diasObj) {
    const tbody = document.getElementById('tbodyFormEscalaDias');
    if (!tbody) return;
    tbody.innerHTML = DIAS_SEMANA_LABELS.map(d => {
        const cfg = (diasObj && diasObj[d.key]) || { trabalha: false, entrada: '08:00', saida: '17:30', intervalo_inicio: '12:00', intervalo_fim: '13:00', intervalo_minutos: 60 };
        return `
            <tr class="border-b border-slate-700/60">
                <td class="p-2 font-bold text-slate-200">${d.label}</td>
                <td class="p-2 text-center">
                    <input type="checkbox" id="escDiaTrab_${d.key}" ${cfg.trabalha ? 'checked' : ''} onchange="recalcularCargaFormEscala()" class="w-4 h-4 accent-orange-500">
                </td>
                <td class="p-2"><input type="time" id="escDiaEnt_${d.key}" value="${cfg.entrada || '08:00'}" onchange="recalcularCargaFormEscala()" class="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-white text-xs w-24"></td>
                <td class="p-2"><input type="time" id="escDiaSai_${d.key}" value="${cfg.saida || '17:30'}" onchange="recalcularCargaFormEscala()" class="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-white text-xs w-24"></td>
                <td class="p-2"><input type="time" id="escDiaIntIni_${d.key}" value="${cfg.intervalo_inicio || '12:00'}" onchange="recalcularCargaFormEscala()" class="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-white text-xs w-24"></td>
                <td class="p-2"><input type="time" id="escDiaIntFim_${d.key}" value="${cfg.intervalo_fim || '13:00'}" onchange="recalcularCargaFormEscala()" class="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-white text-xs w-24"></td>
                <td class="p-2"><input type="number" min="0" max="240" id="escDiaIntMin_${d.key}" value="${cfg.intervalo_minutos ?? 60}" onchange="recalcularCargaFormEscala()" class="bg-slate-950 border border-slate-700 rounded-lg px-2 py-1 text-white text-xs w-16 text-center"></td>
                <td class="p-2 text-center font-mono text-emerald-400 font-bold" id="escDiaTotal_${d.key}">0h00</td>
            </tr>
        `;
    }).join('');
    recalcularCargaFormEscala();
}

function coletarDiasFormEscala() {
    const dias = {};
    for (const d of DIAS_SEMANA_LABELS) {
        const trab = Boolean(document.getElementById(`escDiaTrab_${d.key}`)?.checked);
        dias[d.key] = {
            trabalha: trab,
            entrada: trab ? (document.getElementById(`escDiaEnt_${d.key}`)?.value || '08:00') : '',
            saida: trab ? (document.getElementById(`escDiaSai_${d.key}`)?.value || '17:30') : '',
            intervalo_inicio: trab ? (document.getElementById(`escDiaIntIni_${d.key}`)?.value || '') : '',
            intervalo_fim: trab ? (document.getElementById(`escDiaIntFim_${d.key}`)?.value || '') : '',
            intervalo_minutos: trab ? (parseInt(document.getElementById(`escDiaIntMin_${d.key}`)?.value) || 0) : 0
        };
    }
    return dias;
}

function recalcularCargaFormEscala() {
    const dias = coletarDiasFormEscala();
    let totalMin = 0;
    for (const d of DIAS_SEMANA_LABELS) {
        const cfg = dias[d.key];
        let minDia = 0;
        if (cfg.trabalha) {
            const e = parseHHMMToMin(cfg.entrada);
            const s = parseHHMMToMin(cfg.saida);
            if (e !== null && s !== null && s > e) {
                minDia = Math.max(0, (s - e) - (cfg.intervalo_minutos || 0));
            }
        }
        totalMin += minDia;
        const el = document.getElementById(`escDiaTotal_${d.key}`);
        if (el) {
            const hh = Math.floor(minDia / 60);
            const mm = String(minDia % 60).padStart(2, '0');
            el.innerText = cfg.trabalha ? `${hh}h${mm}` : 'Folga';
        }
    }
    const calcHoras = Math.round((totalMin / 60) * 100) / 100;
    const elCalc = document.getElementById('escCargaCalculadaTxt');
    if (elCalc) elCalc.innerText = `${calcHoras}h/semana`;

    const conf = parseFloat(document.getElementById('escCargaSemanal')?.value || '0');
    const aviso = document.getElementById('escAvisoDivergencia');
    if (aviso) {
        if (conf > 0 && Math.abs(calcHoras - conf) > 0.02) {
            aviso.classList.remove('hidden');
            aviso.innerText = `⚠️ Divergência detectada: os horários somam ${calcHoras}h/semana, mas a carga configurada é ${conf}h/semana.`;
        } else {
            aviso.classList.add('hidden');
        }
    }
}

function abrirFormEscala(escalaId = null) {
    const box = document.getElementById('boxFormEscalaRh');
    if (!box) return;
    box.classList.remove('hidden');

    const esc = escalaId ? cacheEscalasRh.find(e => e.id === escalaId) : null;
    document.getElementById('escEditId').value = esc ? esc.id : '';
    document.getElementById('escFormTitulo').innerText = esc ? `Editar Escala: ${esc.nome}` : 'Nova Escala de Trabalho';
    document.getElementById('escNome').value = esc ? esc.nome : '';
    document.getElementById('escDescricao').value = esc ? (esc.descricao || '') : '';
    document.getElementById('escEscopo').value = esc ? (esc.escopo || 'empresa') : 'empresa';
    document.getElementById('escEmpresa').value = esc ? (esc.empresa || 'B2 Energia Solar') : 'B2 Energia Solar';
    document.getElementById('escTipo').value = esc ? (esc.escala_tipo || '5x2') : '5x2';
    document.getElementById('escCargaSemanal').value = esc ? (esc.carga_horaria_semanal || 42) : 42;
    document.getElementById('escVigenciaInicio').value = esc ? (esc.vigencia_inicio || '2026-12-16') : '2026-12-16';
    document.getElementById('escVigenciaFim').value = esc ? (esc.vigencia_fim || '') : '';

    const defaultDias = {
        '1': { trabalha: true, entrada: '08:00', saida: '17:30', intervalo_inicio: '12:00', intervalo_fim: '13:00', intervalo_minutos: 60 },
        '2': { trabalha: true, entrada: '08:00', saida: '17:30', intervalo_inicio: '12:00', intervalo_fim: '13:00', intervalo_minutos: 60 },
        '3': { trabalha: true, entrada: '08:00', saida: '17:30', intervalo_inicio: '12:00', intervalo_fim: '13:00', intervalo_minutos: 60 },
        '4': { trabalha: true, entrada: '08:00', saida: '17:30', intervalo_inicio: '12:00', intervalo_fim: '13:00', intervalo_minutos: 60 },
        '5': { trabalha: true, entrada: '08:00', saida: '17:00', intervalo_inicio: '12:00', intervalo_fim: '13:00', intervalo_minutos: 60 },
        '6': { trabalha: false },
        '0': { trabalha: false }
    };
    renderTabelaDiasFormEscala(esc ? esc.dias_semana : defaultDias);
    box.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
}

function fecharFormEscala() {
    document.getElementById('boxFormEscalaRh')?.classList.add('hidden');
}

async function salvarEscalaRh(e, confirmarDivergencia = false) {
    if (e && e.preventDefault) e.preventDefault();
    const id = document.getElementById('escEditId').value;
    const payload = {
        nome: document.getElementById('escNome').value.trim(),
        descricao: document.getElementById('escDescricao').value.trim(),
        escopo: document.getElementById('escEscopo').value,
        empresa: document.getElementById('escEmpresa').value,
        escala_tipo: document.getElementById('escTipo').value,
        carga_horaria_semanal: parseFloat(document.getElementById('escCargaSemanal').value),
        vigencia_inicio: document.getElementById('escVigenciaInicio').value,
        vigencia_fim: document.getElementById('escVigenciaFim').value || null,
        dias_semana: coletarDiasFormEscala(),
        confirmar_divergencia: confirmarDivergencia
    };

    try {
        const res = await fetch(id ? `/api/escalas/${id}` : '/api/escalas', {
            method: id ? 'PUT' : 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify(payload)
        });
        const data = await res.json();
        if (res.status === 409 && data.requer_confirmacao) {
            if (confirm(`${data.error}\n\nDeseja salvar mesmo com essa divergência?`)) {
                return salvarEscalaRh(null, true);
            }
            return;
        }
        if (!res.ok) return alert(data.error || 'Erro ao salvar escala.');
        alert(`✅ ${data.mensagem}`);
        fecharFormEscala();
        carregarEscalasRh();
    } catch (err) {
        alert('Erro de conexão ao salvar escala.');
    }
}

async function duplicarEscalaRh(id) {
    if (!confirm('Deseja duplicar esta escala?')) return;
    const res = await fetch(`/api/escalas/${id}/duplicar`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
    const data = await res.json();
    if (res.ok) { alert('✅ ' + data.mensagem); carregarEscalasRh(); }
    else alert(data.error || 'Erro ao duplicar escala.');
}

async function alternarStatusEscalaRh(id, ativa) {
    if (!confirm(ativa ? 'Deseja reativar esta escala?' : 'Deseja desativar esta escala? Registros anteriores não serão alterados.')) return;
    const res = await fetch(`/api/escalas/${id}/status`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ ativa })
    });
    const data = await res.json();
    if (res.ok) { alert('✅ ' + data.mensagem); carregarEscalasRh(); }
    else alert(data.error || 'Erro ao alterar status da escala.');
}

function preencherCheckboxesColabsEscala() {
    const boxEsc = document.getElementById('boxColabsAplicarEscala');
    const boxRec = document.getElementById('boxColabsRecesso');
    const html = cacheColabsAtivosGestao.map(c => `
        <label class="flex items-center gap-2 p-1.5 rounded-lg hover:bg-slate-800 cursor-pointer text-xs text-slate-200">
            <input type="checkbox" value="${c.id}" class="w-3.5 h-3.5 accent-orange-500">
            <span class="truncate">${c.nome} <span class="text-[10px] text-slate-400">(${c.empresa})</span></span>
        </label>
    `).join('');
    if (boxEsc) boxEsc.innerHTML = html;
    if (boxRec) boxRec.innerHTML = html;
}

function toggleTipoAplicacaoEscala() {
    const tipo = document.getElementById('selectTipoAplicarEscala')?.value || 'empresa';
    document.getElementById('wrapAplicarEmpresaEscala')?.classList.toggle('hidden', tipo !== 'empresa');
    document.getElementById('wrapAplicarColabsEscala')?.classList.toggle('hidden', tipo === 'empresa');
}

async function aplicarEscalaRh(e) {
    e.preventDefault();
    const escala_id = document.getElementById('selectEscalaAplicar').value;
    const tipo = document.getElementById('selectTipoAplicarEscala').value;
    const empresa = document.getElementById('selectEmpresaAplicarEscala').value;
    const vigencia_inicio = document.getElementById('inputVigenciaAplicarEscala').value;
    const vigencia_fim = document.getElementById('inputVigenciaFimAplicarEscala').value || null;
    const colaborador_ids = Array.from(document.querySelectorAll('#boxColabsAplicarEscala input[type="checkbox"]:checked')).map(i => i.value);

    if (!vigencia_inicio) return alert('Informe a data de início da vigência.');
    if (tipo !== 'empresa' && colaborador_ids.length === 0) return alert('Selecione ao menos um colaborador.');
    if (!confirm(`Confirmar aplicação da escala a partir de ${formatDataBRLocal(vigencia_inicio)}? Registros anteriores não serão alterados.`)) return;

    const res = await fetch('/api/escalas/aplicar', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ escala_id, tipo, empresa, colaborador_ids, vigencia_inicio, vigencia_fim })
    });
    const data = await res.json();
    if (!res.ok) return alert(data.error || 'Erro ao aplicar escala.');
    alert('✅ ' + data.mensagem);
    carregarEscalasRh();
}

async function carregarHistoricoEscalasRh() {
    const el = document.getElementById('listaHistoricoEscalasRh');
    if (!el) return;
    try {
        const res = await fetch('/api/escalas/historico');
        const list = await res.json();
        if (!Array.isArray(list) || list.length === 0) {
            el.innerHTML = '<p class="text-slate-400 text-xs text-center py-3">Nenhuma alteração registrada ainda.</p>';
            return;
        }
        el.innerHTML = list.slice(0, 30).map(h => `
            <div class="p-3 bg-slate-900 border border-slate-700/70 rounded-xl text-[11px] space-y-1">
                <div class="flex justify-between gap-2">
                    <strong class="text-white uppercase">${h.acao}</strong>
                    <span class="text-slate-400">${h.data_hora} · por <strong class="text-orange-300">${h.admin_nome}</strong></span>
                </div>
                <div class="text-slate-300">
                    ${h.escala_anterior ? `Anterior: <span class="text-slate-400">${h.escala_anterior.nome}</span> → ` : ''}
                    Nova: <strong class="text-emerald-300">${h.nova_escala?.nome || '-'}</strong>
                    ${h.vigencia_inicio ? ` · Vigência: <strong>${formatDataBRLocal(h.vigencia_inicio)}</strong>` : ''}
                </div>
                ${(h.colaboradores_afetados && h.colaboradores_afetados.length > 0)
                    ? `<div class="text-[10px] text-slate-400">Afetados (${h.colaboradores_afetados.length}): ${h.colaboradores_afetados.map(c => c.nome).slice(0, 5).join(', ')}${h.colaboradores_afetados.length > 5 ? '...' : ''}</div>`
                    : ''}
            </div>
        `).join('');
    } catch (e) {}
}

// ============================================================================
// MÓDULO 2: TAG RECESSO DE FIM DE ANO (ROXO)
// ============================================================================
function toggleEscopoRecesso() {
    const esc = document.getElementById('selectEscopoRecesso')?.value || 'ambas';
    document.getElementById('wrapRecessoEmpresa')?.classList.toggle('hidden', esc !== 'empresa');
    document.getElementById('wrapRecessoColabs')?.classList.toggle('hidden', esc !== 'colaborador');
}

async function carregarRecessosRh() {
    const listEl = document.getElementById('listaRecessosRh');
    await garantirColaboradoresCache();
    preencherCheckboxesColabsEscala();
    if (listEl) listEl.innerHTML = '<p class="text-slate-400 text-xs text-center py-4">Carregando lançamentos de recesso...</p>';
    try {
        const res = await fetch('/api/recessos');
        const list = await res.json();
        cacheRecessosRh = Array.isArray(list) ? list : [];
        if (listEl) {
            if (cacheRecessosRh.length === 0) {
                listEl.innerHTML = '<p class="text-slate-400 text-xs text-center py-6">Nenhum lançamento de RECESSO DE FIM DE ANO cadastrado.</p>';
            } else {
                listEl.innerHTML = cacheRecessosRh.map(r => `
                    <div class="p-4 bg-slate-900 border ${r.status === 'cancelado' ? 'border-slate-700 opacity-60' : 'border-purple-500/40'} rounded-2xl flex flex-wrap items-start justify-between gap-3">
                        <div class="space-y-1">
                            <div class="flex flex-wrap items-center gap-2">
                                <span class="px-2.5 py-0.5 rounded-full text-[10px] font-black uppercase bg-purple-700 text-white border border-purple-500">RECESSO DE FIM DE ANO</span>
                                <span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-slate-800 text-slate-300">${r.modalidade === 'banco_horas' ? 'Compensado Banco de Horas' : 'Remunerado'}</span>
                                ${r.status === 'cancelado' ? '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-rose-500/20 text-rose-300">Cancelado</span>' : '<span class="px-2 py-0.5 rounded-full text-[10px] font-bold bg-emerald-500/20 text-emerald-300">Ativo</span>'}
                            </div>
                            <p class="text-xs text-white font-bold">📅 ${formatDataBRLocal(r.data_inicio)} até ${formatDataBRLocal(r.data_fim)} · ${r.empresa}</p>
                            <p class="text-[11px] text-slate-400">Colaboradores (${(r.colaboradores_nomes || []).length}): ${(r.colaboradores_nomes || []).slice(0, 6).join(', ')}${(r.colaboradores_nomes || []).length > 6 ? '...' : ''}</p>
                            ${r.observacoes ? `<p class="text-[11px] text-purple-200/80">Obs: ${r.observacoes}</p>` : ''}
                        </div>
                        ${r.status !== 'cancelado' ? `
                            <div class="flex items-center gap-1.5">
                                <button onclick="cancelarRecessoRh('${r.id}')" class="px-3 py-1.5 bg-rose-500/15 hover:bg-rose-500/25 border border-rose-500/40 text-rose-300 rounded-lg text-[11px] font-bold">Cancelar</button>
                            </div>
                        ` : ''}
                    </div>
                `).join('');
            }
        }
    } catch (e) {
        if (listEl) listEl.innerHTML = '<p class="text-rose-400 text-xs text-center py-4">Erro ao carregar recessos.</p>';
    }
}

async function salvarRecessoRh(e) {
    e.preventDefault();
    const escopo = document.getElementById('selectEscopoRecesso').value;
    const empresa = document.getElementById('selectEmpresaRecesso').value;
    const data_inicio = document.getElementById('inputRecessoInicio').value;
    const data_fim = document.getElementById('inputRecessoFim').value;
    const modalidade = document.getElementById('selectModalidadeRecesso').value;
    const observacoes = document.getElementById('inputRecessoObs').value.trim();
    const colaborador_ids = Array.from(document.querySelectorAll('#boxColabsRecesso input[type="checkbox"]:checked')).map(i => i.value);

    if (!data_inicio || !data_fim) return alert('Informe data inicial e final.');
    if (escopo === 'colaborador' && colaborador_ids.length === 0) return alert('Selecione ao menos um colaborador.');
    if (!confirm(`Confirmar lançamento de RECESSO DE FIM DE ANO de ${formatDataBRLocal(data_inicio)} até ${formatDataBRLocal(data_fim)}?`)) return;

    const res = await fetch('/api/recessos', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ escopo, empresa, colaborador_ids, data_inicio, data_fim, modalidade, observacoes })
    });
    const data = await res.json();
    if (!res.ok) return alert(data.error || 'Erro ao lançar recesso.');
    alert('✅ ' + data.mensagem);
    document.getElementById('inputRecessoObs').value = '';
    carregarRecessosRh();
}

async function cancelarRecessoRh(id) {
    if (!confirm('Deseja cancelar este lançamento de RECESSO DE FIM DE ANO?')) return;
    const res = await fetch(`/api/recessos/${id}/cancelar`, { method: 'POST' });
    const data = await res.json();
    if (res.ok) { alert('✅ ' + data.mensagem); carregarRecessosRh(); }
    else alert(data.error || 'Erro ao cancelar recesso.');
}

// ============================================================================
// MÓDULO 3: CONSULTA SOMENTE-LEITURA DA ESCALA DO COLABORADOR
// ============================================================================
async function carregarMinhaEscalaColaborador() {
    if (typeof currentUser === 'undefined' || !currentUser) return;
    const card = document.getElementById('cardMinhaEscalaColab');
    if (!card) return;
    try {
        const res = await fetch(`/api/colaborador/${currentUser.id}/minha-escala`);
        if (!res.ok) return;
        const data = await res.json();
        const atual = data.escalaAtual;
        const prox = (data.proximasAlteracoes && data.proximasAlteracoes[0]) || null;
        const seg = atual.dias_semana?.['1'];
        const sex = atual.dias_semana?.['5'];
        const horarioTxt = seg?.trabalha
            ? `Seg–Qui: ${seg.entrada} às ${seg.saida} · Sex: ${sex?.trabalha ? `${sex.entrada} às ${sex.saida}` : 'Folga'} (${atual.carga_horaria_semanal}h/sem)`
            : `${atual.carga_horaria_semanal}h/sem`;

        card.classList.remove('hidden');
        card.innerHTML = `
            <div class="flex flex-wrap items-center justify-between gap-2">
                <div>
                    <span class="text-[10px] font-bold uppercase tracking-wider text-orange-400 block">Minha Jornada Vigente (${data.colaborador.empresa})</span>
                    <strong class="text-xs text-white block mt-0.5">${atual.nome}</strong>
                    <span class="text-[11px] text-slate-300 block">${horarioTxt}</span>
                </div>
                ${prox ? `
                    <div class="px-3 py-1.5 rounded-xl bg-sky-700 border border-sky-500 text-[10px] text-white">
                        <strong class="block text-white">📅 Nova escala a partir de ${formatDataBRLocal(prox.vigencia_inicio)}:</strong>
                        <span class="text-sky-100">${prox.escala.nome} (${prox.escala.carga_horaria_semanal}h/sem)</span>
                    </div>
                ` : ''}
            </div>
        `;
    } catch (e) {}
}

// ============================================================================
// MÓDULO 4: VINCULAÇÃO DE DOCUMENTOS ÓRFÃOS (LGPD)
// ============================================================================
async function vincularDocumentoOrfaoRh(tipo, id) {
    await garantirColaboradoresCache();
    const opcoes = cacheColabsAtivosGestao.map((c, idx) => `${idx + 1}. ${c.nome} (${c.empresa})`).join('\n');
    const escolha = prompt(`Digite o número do colaborador destinatário para vincular este documento:\n\n${opcoes}`);
    const idx = parseInt(escolha) - 1;
    if (Number.isNaN(idx) || !cacheColabsAtivosGestao[idx]) return;
    const colab = cacheColabsAtivosGestao[idx];
    const res = await fetch(`/api/rh/documento/${tipo}/${id}/vincular`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ colaborador_id: colab.id })
    });
    const data = await res.json();
    if (res.ok) {
        alert('✅ ' + data.mensagem);
        if (typeof carregarDocumentosAnexadosRh === 'function') carregarDocumentosAnexadosRh();
    } else {
        alert(data.error || 'Erro ao vincular documento.');
    }
}
