// ========================================================
// MOTOR DE ESCALAS, JORNADAS, CÁLCULO DE PONTO E RECESSO
// B2 Energia Solar & LB Blocos Leves — Fuso de Brasília
// ========================================================

const NOMES_DIAS_CURTOS = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];
const NOMES_DIAS_COMPLETOS = ['Domingo', 'Segunda-feira', 'Terça-feira', 'Quarta-feira', 'Quinta-feira', 'Sexta-feira', 'Sábado'];

function normalizarEmpresa(emp) {
    const s = String(emp || '').trim().toLowerCase();
    if (!s) return 'B2 Energia Solar';
    if (s.includes('lb') || s.includes('bloco')) return 'LB Blocos Leves';
    if (s.includes('b2') || s.includes('solar')) return 'B2 Energia Solar';
    return String(emp).trim();
}

function parseHoraMin(hhmm) {
    if (!hhmm || typeof hhmm !== 'string' || !hhmm.includes(':')) return null;
    const parts = hhmm.trim().split(':').map(Number);
    if (parts.length < 2 || Number.isNaN(parts[0]) || Number.isNaN(parts[1])) return null;
    return parts[0] * 60 + parts[1];
}

function formatMinHHMM(mins) {
    if (mins === null || mins === undefined || mins <= 0) return '--:--';
    const hh = String(Math.floor(mins / 60)).padStart(2, '0');
    const mm = String(mins % 60).padStart(2, '0');
    return `${hh}:${mm}`;
}

function formatMinHoras(mins) {
    if (!mins || mins <= 0) return '0h00';
    const hh = Math.floor(mins / 60);
    const mm = String(mins % 60).padStart(2, '0');
    return `${hh}h${mm}`;
}

function formatSaldoMin(mins) {
    if (!mins || mins === 0) return '0h00';
    const sig = mins < 0 ? '-' : '+';
    const abs = Math.abs(mins);
    const hh = Math.floor(abs / 60);
    const mm = String(abs % 60).padStart(2, '0');
    return `${sig}${hh}h${mm}`;
}

function addDaysISO(iso, days) {
    const dt = new Date(`${iso}T12:00:00`);
    dt.setDate(dt.getDate() + (Number(days) || 0));
    const y = dt.getFullYear();
    const m = String(dt.getMonth() + 1).padStart(2, '0');
    const d = String(dt.getDate()).padStart(2, '0');
    return `${y}-${m}-${d}`;
}

function getDiaSemanaISO(dataISO) {
    return new Date(`${dataISO}T12:00:00`).getDay(); // 0=Dom .. 6=Sáb
}

function obterFeriadoNacional(dataISO) {
    if (!dataISO || dataISO.length < 10) return null;
    const mmdd = dataISO.slice(5, 10);
    const fixos = {
        '01-01': 'Feriado Nacional (Confraternização Universal)',
        '04-21': 'Feriado Nacional (Tiradentes)',
        '05-01': 'Feriado Nacional (Dia do Trabalho)',
        '09-07': 'Feriado Nacional (Independência do Brasil)',
        '10-12': 'Feriado Nacional (Nossa Senhora Aparecida)',
        '11-02': 'Feriado Nacional (Finados)',
        '11-15': 'Feriado Nacional (Proclamação da República)',
        '11-20': 'Feriado Nacional (Dia da Consciência Negra)',
        '12-25': 'Feriado Nacional (Natal)'
    };
    return fixos[mmdd] || null;
}

function criarDiasPadrao5x2({ segQuiEnt, segQuiSai, sexEnt, sexSai, intIni = '12:00', intFim = '13:00', intMin = 60 }) {
    const segQui = { trabalha: true, entrada: segQuiEnt, saida: segQuiSai, intervalo_inicio: intIni, intervalo_fim: intFim, intervalo_minutos: intMin };
    const sex = { trabalha: true, entrada: sexEnt, saida: sexSai, intervalo_inicio: intIni, intervalo_fim: intFim, intervalo_minutos: intMin };
    const folga = { trabalha: false, entrada: '', saida: '', intervalo_inicio: '', intervalo_fim: '', intervalo_minutos: 0 };
    return {
        '0': { ...folga },
        '1': { ...segQui },
        '2': { ...segQui },
        '3': { ...segQui },
        '4': { ...segQui },
        '5': { ...sex },
        '6': { ...folga }
    };
}

function getDefaultEscalas() {
    return [
        {
            id: 'esc_legado_padrao',
            nome: 'Jornada Anterior Padrão (44h — até 15/12/2026)',
            descricao: 'Escala histórica preservada para cálculos anteriores a 16/12/2026.',
            escopo: 'geral',
            empresa: 'Todas',
            escala_tipo: '5x2',
            vigencia_inicio: '2020-01-01',
            vigencia_fim: '2026-12-15',
            carga_horaria_semanal: 44,
            dias_semana: criarDiasPadrao5x2({
                segQuiEnt: '08:00', segQuiSai: '18:00',
                sexEnt: '08:00', sexSai: '17:00',
                intIni: '12:00', intFim: '13:00', intMin: 60
            }),
            ativa: true,
            sistema_padrao: true,
            criado_por: 'Sistema',
            criado_em: '09/12/2026 00:00'
        },
        {
            id: 'esc_b2_42h_2026',
            nome: 'B2 Energia Solar — 42h Semanais (5x2)',
            descricao: 'Seg a Qui 08h00 às 17h30 | Sex 08h00 às 17h00 | 1h almoço | Sáb e Dom descanso.',
            escopo: 'empresa',
            empresa: 'B2 Energia Solar',
            escala_tipo: '5x2',
            vigencia_inicio: '2026-12-16',
            vigencia_fim: null,
            carga_horaria_semanal: 42,
            dias_semana: criarDiasPadrao5x2({
                segQuiEnt: '08:00', segQuiSai: '17:30',
                sexEnt: '08:00', sexSai: '17:00',
                intIni: '12:00', intFim: '13:00', intMin: 60
            }),
            ativa: true,
            sistema_padrao: true,
            criado_por: 'Sistema',
            criado_em: '09/12/2026 00:00'
        },
        {
            id: 'esc_lb_44h_2026',
            nome: 'LB Blocos Leves — 44h Semanais (5x2)',
            descricao: 'Seg a Qui 07h00 às 17h00 | Sex 07h00 às 16h00 | 1h almoço | Sáb e Dom descanso.',
            escopo: 'empresa',
            empresa: 'LB Blocos Leves',
            escala_tipo: '5x2',
            vigencia_inicio: '2026-12-16',
            vigencia_fim: null,
            carga_horaria_semanal: 44,
            dias_semana: criarDiasPadrao5x2({
                segQuiEnt: '07:00', segQuiSai: '17:00',
                sexEnt: '07:00', sexSai: '16:00',
                intIni: '12:00', intFim: '13:00', intMin: 60
            }),
            ativa: true,
            sistema_padrao: true,
            criado_por: 'Sistema',
            criado_em: '09/12/2026 00:00'
        }
    ];
}

function calcularMinutosDiaConfig(diaCfg) {
    if (!diaCfg || !diaCfg.trabalha) return 0;
    const ent = parseHoraMin(diaCfg.entrada);
    const sai = parseHoraMin(diaCfg.saida);
    if (ent === null || sai === null || sai <= ent) return 0;
    let bruta = sai - ent;

    let intervalo = Number(diaCfg.intervalo_minutos);
    if (Number.isNaN(intervalo) || intervalo < 0) intervalo = 0;
    if (intervalo === 0 && diaCfg.intervalo_inicio && diaCfg.intervalo_fim) {
        const i1 = parseHoraMin(diaCfg.intervalo_inicio);
        const i2 = parseHoraMin(diaCfg.intervalo_fim);
        if (i1 !== null && i2 !== null && i2 > i1) intervalo = i2 - i1;
    }
    return Math.max(0, bruta - intervalo);
}

function calcularCargaEscala(diasSemana) {
    const ds = diasSemana || {};
    let minutosSemanais = 0;
    const diasDetalhes = {};
    for (let d = 0; d <= 6; d++) {
        const key = String(d);
        const cfg = ds[key] || { trabalha: false };
        const min = calcularMinutosDiaConfig(cfg);
        minutosSemanais += min;
        diasDetalhes[key] = {
            dia: d,
            nome: NOMES_DIAS_CURTOS[d],
            trabalha: Boolean(cfg.trabalha),
            minutos: min,
            horasFormatada: formatMinHoras(min)
        };
    }
    const horasSemanais = Math.round((minutosSemanais / 60) * 100) / 100;
    return { minutosSemanais, horasSemanais, diasDetalhes };
}

function verificarDivergenciaCarga(cargaConfigurada, diasSemana) {
    const calc = calcularCargaEscala(diasSemana);
    const conf = Number(cargaConfigurada);
    if (Number.isNaN(conf) || conf <= 0) {
        return {
            divergente: false,
            calculadaHoras: calc.horasSemanais,
            configuradaHoras: calc.horasSemanais,
            diferencaHoras: 0,
            mensagem: null
        };
    }
    const diff = Math.round((calc.horasSemanais - conf) * 100) / 100;
    const divergente = Math.abs(diff) > 0.02;
    return {
        divergente,
        calculadaHoras: calc.horasSemanais,
        configuradaHoras: conf,
        diferencaHoras: diff,
        mensagem: divergente
            ? `Atenção: os horários informados somam ${calc.horasSemanais}h semanais (descontando intervalos), mas a carga horária semanal configurada é ${conf}h (diferença de ${diff > 0 ? '+' : ''}${diff}h).`
            : null
    };
}

function ensureEscalasPadrao(data) {
    if (!Array.isArray(data.escalas)) data.escalas = [];
    if (!Array.isArray(data.atribuicoes_escalas)) data.atribuicoes_escalas = [];
    if (!Array.isArray(data.historico_escalas)) data.historico_escalas = [];
    if (!Array.isArray(data.recessos)) data.recessos = [];

    const defaults = getDefaultEscalas();
    let changed = false;
    for (const def of defaults) {
        if (!data.escalas.some(e => e.id === def.id)) {
            data.escalas.push(def);
            changed = true;
        }
    }
    return changed;
}

function isSemAlmoco(colab) {
    if (!colab) return false;
    if (typeof colab.sem_almoco === 'boolean') return colab.sem_almoco;
    return /estagi[aá]ri/i.test(colab.cargo || '');
}

function dataDentroVigencia(dataISO, inicio, fim) {
    if (inicio && dataISO < inicio) return false;
    if (fim && dataISO > fim) return false;
    return true;
}

function resolverEscalaColaborador(data, colab, dataISO) {
    const escalas = (data.escalas || []).filter(e => e.ativa !== false);
    const atribuicoes = (data.atribuicoes_escalas || []).filter(a => a.ativa !== false);
    const empNorm = normalizarEmpresa(colab?.empresa);
    const diaSemanaNum = getDiaSemanaISO(dataISO);

    const escalaById = new Map(escalas.map(e => [e.id, e]));

    // 1. Prioridade máxima: atribuição individual vigente para o colaborador
    const indivAtribs = atribuicoes
        .filter(a =>
            a.tipo === 'colaborador' &&
            a.colaborador_id === colab?.id &&
            dataDentroVigencia(dataISO, a.vigencia_inicio, a.vigencia_fim) &&
            escalaById.has(a.escala_id)
        )
        .sort((a, b) => {
            const cmp = String(b.vigencia_inicio || '').localeCompare(String(a.vigencia_inicio || ''));
            if (cmp !== 0) return cmp;
            return String(b.criado_em_iso || b.criado_em || '').localeCompare(String(a.criado_em_iso || a.criado_em || ''));
        });

    let escalaEscolhida = null;
    let origem = 'geral';
    let vigenciaInicioEfetiva = null;

    if (indivAtribs.length > 0) {
        escalaEscolhida = escalaById.get(indivAtribs[0].escala_id);
        origem = 'individual';
        vigenciaInicioEfetiva = indivAtribs[0].vigencia_inicio || escalaEscolhida.vigencia_inicio;
    }

    // 2. Atribuição por empresa vigente
    if (!escalaEscolhida) {
        const empAtribs = atribuicoes
            .filter(a =>
                a.tipo === 'empresa' &&
                (normalizarEmpresa(a.empresa) === empNorm || a.empresa === 'Todas') &&
                dataDentroVigencia(dataISO, a.vigencia_inicio, a.vigencia_fim) &&
                escalaById.has(a.escala_id)
            )
            .sort((a, b) => {
                const cmp = String(b.vigencia_inicio || '').localeCompare(String(a.vigencia_inicio || ''));
                if (cmp !== 0) return cmp;
                return String(b.criado_em_iso || b.criado_em || '').localeCompare(String(a.criado_em_iso || a.criado_em || ''));
            });
        if (empAtribs.length > 0) {
            escalaEscolhida = escalaById.get(empAtribs[0].escala_id);
            origem = 'empresa';
            vigenciaInicioEfetiva = empAtribs[0].vigencia_inicio || escalaEscolhida.vigencia_inicio;
        }
    }

    // 3. Escala de empresa diretamente cadastrada com vigência cobrindo dataISO
    if (!escalaEscolhida) {
        const empEscalas = escalas
            .filter(e =>
                e.escopo === 'empresa' &&
                normalizarEmpresa(e.empresa) === empNorm &&
                dataDentroVigencia(dataISO, e.vigencia_inicio, e.vigencia_fim)
            )
            .sort((a, b) => String(b.vigencia_inicio || '').localeCompare(String(a.vigencia_inicio || '')));
        if (empEscalas.length > 0) {
            escalaEscolhida = empEscalas[0];
            origem = 'empresa';
            vigenciaInicioEfetiva = escalaEscolhida.vigencia_inicio;
        }
    }

    // 4. Escala geral (incluindo legado até 15/12/2026)
    if (!escalaEscolhida) {
        const gerais = escalas
            .filter(e =>
                e.escopo === 'geral' &&
                dataDentroVigencia(dataISO, e.vigencia_inicio, e.vigencia_fim)
            )
            .sort((a, b) => String(b.vigencia_inicio || '').localeCompare(String(a.vigencia_inicio || '')));
        if (gerais.length > 0) {
            escalaEscolhida = gerais[0];
            origem = 'geral';
            vigenciaInicioEfetiva = escalaEscolhida.vigencia_inicio;
        }
    }

    // Fallback absoluto caso todas escalas tenham sido desativadas
    if (!escalaEscolhida) {
        escalaEscolhida = getDefaultEscalas()[0];
        origem = 'geral';
        vigenciaInicioEfetiva = escalaEscolhida.vigencia_inicio;
    }

    const diaConfigRaw = (escalaEscolhida.dias_semana && escalaEscolhida.dias_semana[String(diaSemanaNum)]) || { trabalha: false };
    const colabSemAlmoco = isSemAlmoco(colab);

    // Preserva estagiários (sem almoço) quando não há escala individual explícita
    if (colabSemAlmoco && origem !== 'individual') {
        const trabalha = diaSemanaNum >= 1 && diaSemanaNum <= 5;
        const metaEstagio = trabalha ? Math.round(((Number(colab?.carga_horaria) || 30) / 5) * 60) : 0;
        const entEst = colab?.horario_trabalho?.segunda_a_quinta?.entrada || '08:00';
        const saiEst = colab?.horario_trabalho?.segunda_a_quinta?.saida_final || '14:00';
        return {
            escala: {
                id: 'estagio_padrao',
                nome: `Jornada Estágio (${Number(colab?.carga_horaria) || 30}h Semanais)`,
                escala_tipo: '5x2',
                carga_horaria_semanal: Number(colab?.carga_horaria) || 30,
                vigencia_inicio: '2020-01-01'
            },
            origem: 'estagio',
            vigencia_inicio: '2020-01-01',
            diaConfig: trabalha
                ? { trabalha: true, entrada: entEst, saida: saiEst, intervalo_inicio: '', intervalo_fim: '', intervalo_minutos: 0 }
                : { trabalha: false, entrada: '', saida: '', intervalo_inicio: '', intervalo_fim: '', intervalo_minutos: 0 },
            metaMinutos: metaEstagio,
            isDiaUtilEscala: trabalha,
            semAlmoco: true
        };
    }

    const metaMinutos = calcularMinutosDiaConfig(diaConfigRaw);
    return {
        escala: escalaEscolhida,
        origem,
        vigencia_inicio: vigenciaInicioEfetiva,
        diaConfig: diaConfigRaw,
        metaMinutos,
        isDiaUtilEscala: Boolean(diaConfigRaw.trabalha),
        semAlmoco: Number(diaConfigRaw.intervalo_minutos || 0) === 0
    };
}

function verificarRecessoAtivo(data, colab, dataISO) {
    if (!colab || !dataISO) return null;
    const empNorm = normalizarEmpresa(colab.empresa);
    const ativos = (data.recessos || []).filter(r => r.status !== 'cancelado');
    for (const r of ativos) {
        if (!r.data_inicio || !r.data_fim) continue;
        if (dataISO < r.data_inicio || dataISO > r.data_fim) continue;

        const aplica =
            r.escopo === 'ambas' ||
            (r.escopo === 'empresa' && normalizarEmpresa(r.empresa) === empNorm) ||
            (Array.isArray(r.colaborador_ids) && r.colaborador_ids.includes(colab.id));

        if (aplica) {
            return {
                id: r.id,
                nome: r.nome || 'RECESSO DE FIM DE ANO',
                cor: r.cor || '#7c3aed',
                categoria: r.categoria || 'Ocorrência administrativa',
                modalidade: r.modalidade || 'remunerado',
                data_inicio: r.data_inicio,
                data_fim: r.data_fim,
                observacoes: r.observacoes || ''
            };
        }
    }
    return null;
}

function verificarAtestadoAprovado(data, colab, dataISO) {
    if (!colab || !dataISO) return null;
    const lista = (data.atestados || []).filter(a => {
        const st = String(a.status || '').toLowerCase();
        return a.colaborador_id === colab.id && (st === 'aprovado' || st === 'aprovada');
    });
    for (const a of lista) {
        if (!a.data_inicio) continue;
        const dias = Math.max(1, parseInt(a.dias) || 1);
        const fim = addDaysISO(a.data_inicio, dias - 1);
        if (dataISO >= a.data_inicio && dataISO <= fim) {
            return { id: a.id, data_inicio: a.data_inicio, data_fim: fim, dias, motivo: a.motivo || 'Atestado Médico' };
        }
    }
    return null;
}

function calcularDiaCompleto(data, colab, dataISO, pontosDia, feriasInfo) {
    const diaSemanaNum = getDiaSemanaISO(dataISO);
    const diaSemana = NOMES_DIAS_CURTOS[diaSemanaNum];
    const resolved = resolverEscalaColaborador(data, colab, dataISO);
    const feriadoNome = obterFeriadoNacional(dataISO);
    const recesso = verificarRecessoAtivo(data, colab, dataISO);
    const atestado = verificarAtestadoAprovado(data, colab, dataISO);
    const emFerias = Boolean(feriasInfo && feriasInfo.emFerias);

    const isDescansoSemanal = !resolved.isDiaUtilEscala;
    const isFeriado = Boolean(feriadoNome);
    const isDiaUtil = resolved.isDiaUtilEscala && !isFeriado && !emFerias && !recesso && !atestado;

    const getP = (tipo) => (pontosDia || []).find(p => p.tipo === tipo);
    const pEntrada = getP('entrada');
    const pSaidaAlmoco = getP('saida_almoco');
    const pRetornoAlmoco = getP('retorno_almoco');
    const pSaidaFinal = getP('saida_final');

    const entrada = pEntrada ? pEntrada.horario.slice(0, 5) : '--:--';
    const saidaAlmoco = pSaidaAlmoco ? pSaidaAlmoco.horario.slice(0, 5) : '--:--';
    const retornoAlmoco = pRetornoAlmoco ? pRetornoAlmoco.horario.slice(0, 5) : '--:--';
    const saidaFinal = pSaidaFinal ? pSaidaFinal.horario.slice(0, 5) : '--:--';

    let minutosTrabalhados = 0;
    if (pEntrada && pSaidaFinal) {
        const eMin = parseHoraMin(entrada);
        const sMin = parseHoraMin(saidaFinal);
        if (eMin !== null && sMin !== null && sMin > eMin) {
            let bruta = sMin - eMin;
            if (!resolved.semAlmoco) {
                if (pSaidaAlmoco && pRetornoAlmoco) {
                    const a1 = parseHoraMin(saidaAlmoco);
                    const a2 = parseHoraMin(retornoAlmoco);
                    if (a1 !== null && a2 !== null && a2 > a1) {
                        bruta -= (a2 - a1);
                    }
                } else {
                    bruta -= (Number(resolved.diaConfig.intervalo_minutos) || 60);
                }
            }
            minutosTrabalhados = Math.max(0, bruta);
        }
    }

    let metaPrevista = 0;
    let extra50Min = 0;
    let extra100Min = 0;
    let debitoMin = 0;
    let saldoMin = 0;
    let atrasoMin = 0;
    let saidaAntecipadaMin = 0;
    let falta = false;
    let situacao = 'Sem Registro';
    let tag = null;

    if (recesso) {
        tag = {
            nome: recesso.nome || 'RECESSO DE FIM DE ANO',
            cor: recesso.cor || '#7c3aed',
            categoria: recesso.categoria || 'Ocorrência administrativa',
            modalidade: recesso.modalidade || 'remunerado'
        };
        if (recesso.modalidade === 'banco_horas' && resolved.isDiaUtilEscala && !isFeriado) {
            metaPrevista = resolved.metaMinutos;
            debitoMin = resolved.metaMinutos;
            saldoMin = -resolved.metaMinutos;
            situacao = 'RECESSO DE FIM DE ANO (Compensado Banco de Horas)';
        } else {
            // Recesso remunerado: não exige ponto, não gera falta, atraso, saída antecipada, débito nem hora extra fictícia
            metaPrevista = 0;
            debitoMin = 0;
            saldoMin = 0;
            extra50Min = 0;
            extra100Min = 0;
            situacao = 'RECESSO DE FIM DE ANO';
        }
    } else if (emFerias) {
        situacao = 'Férias';
    } else if (atestado) {
        situacao = `Atestado Médico (${atestado.motivo})`;
    } else if (isFeriado) {
        situacao = feriadoNome;
        if (minutosTrabalhados > 0) {
            extra100Min = minutosTrabalhados;
            saldoMin = extra100Min;
            situacao = `${feriadoNome} (+${formatMinHoras(extra100Min)} extra 100%)`;
        }
    } else if (isDescansoSemanal) {
        situacao = diaSemanaNum === 0 ? 'DSR / Domingo' : (diaSemanaNum === 6 ? 'Sábado Compensado' : 'Descanso Semanal');
        if (minutosTrabalhados > 0) {
            extra100Min = minutosTrabalhados;
            saldoMin = extra100Min;
            situacao = `Extra 100% (+${formatMinHoras(extra100Min)})`;
        }
    } else {
        // Dia útil normal conforme escala vigente
        metaPrevista = resolved.metaMinutos;

        if (pEntrada && resolved.diaConfig.entrada) {
            const eReal = parseHoraMin(entrada);
            const ePrev = parseHoraMin(resolved.diaConfig.entrada);
            if (eReal !== null && ePrev !== null && eReal > ePrev + 10) {
                atrasoMin = eReal - ePrev;
            }
        }
        if (pSaidaFinal && resolved.diaConfig.saida) {
            const sReal = parseHoraMin(saidaFinal);
            const sPrev = parseHoraMin(resolved.diaConfig.saida);
            if (sReal !== null && sPrev !== null && sReal < sPrev - 10) {
                saidaAntecipadaMin = sPrev - sReal;
            }
        }

        if (minutosTrabalhados > 0) {
            if (minutosTrabalhados > metaPrevista) {
                extra50Min = minutosTrabalhados - metaPrevista;
                saldoMin = extra50Min;
                situacao = `Jornada Normal (+${formatMinHoras(extra50Min)} extra 50%)`;
            } else if (minutosTrabalhados < metaPrevista) {
                debitoMin = metaPrevista - minutosTrabalhados;
                saldoMin = -debitoMin;
                situacao = `Jornada Incompleta (-${formatMinHoras(debitoMin)})`;
            } else {
                situacao = 'Jornada Normal Cumprida';
            }
        } else {
            falta = true;
            debitoMin = metaPrevista;
            saldoMin = -debitoMin;
            situacao = 'Falta / Sem Marcação';
        }
    }

    return {
        dataISO,
        diaSemanaNum,
        diaSemana,
        escalaId: resolved.escala.id,
        escalaNome: resolved.escala.nome,
        escalaCargaSemanal: resolved.escala.carga_horaria_semanal,
        origemEscala: resolved.origem,
        horarioPrevisto: resolved.diaConfig,
        semAlmoco: resolved.semAlmoco,
        isDiaUtil,
        isDescansoSemanal,
        isFeriado,
        feriadoNome,
        emFerias,
        recesso,
        atestado,
        tag,
        entrada,
        saidaAlmoco,
        retornoAlmoco,
        saidaFinal,
        minutosTrabalhados,
        metaPrevista,
        atrasoMin,
        saidaAntecipadaMin,
        extra50Min,
        extra100Min,
        debitoMin,
        saldoMin,
        falta,
        situacao
    };
}

module.exports = {
    NOMES_DIAS_CURTOS,
    NOMES_DIAS_COMPLETOS,
    normalizarEmpresa,
    parseHoraMin,
    formatMinHHMM,
    formatMinHoras,
    formatSaldoMin,
    addDaysISO,
    getDiaSemanaISO,
    obterFeriadoNacional,
    getDefaultEscalas,
    calcularMinutosDiaConfig,
    calcularCargaEscala,
    verificarDivergenciaCarga,
    ensureEscalasPadrao,
    isSemAlmoco,
    resolverEscalaColaborador,
    verificarRecessoAtivo,
    verificarAtestadoAprovado,
    calcularDiaCompleto
};
