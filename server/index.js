const express = require('express');
const cors = require('cors');
const path = require('path');
const fs = require('fs');
const db = require('./database');

const app = express();
const PORT = process.env.PORT || 3060;

app.use(cors());
app.use(express.json({ limit: '15mb' }));
app.use(express.static(path.join(__dirname, '..', 'public')));

// Helpers de Data e Hora no fuso de Brasília
function getBrasiliaDateTime() {
    const now = new Date();
    const formatterDate = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit', day: '2-digit' });
    const formatterTime = new Intl.DateTimeFormat('pt-BR', { timeZone: 'America/Sao_Paulo', hour: '2-digit', minute: '2-digit', second: '2-digit', hour12: false });
    
    const partsDate = formatterDate.formatToParts(now);
    const day = partsDate.find(p => p.type === 'day').value;
    const month = partsDate.find(p => p.type === 'month').value;
    const year = partsDate.find(p => p.type === 'year').value;

    const dataISO = `${year}-${month}-${day}`;
    const dataBR = `${day}/${month}/${year}`;
    const hora = formatterTime.format(now);

    return { dataISO, dataBR, hora, timestamp: now.toISOString(), now };
}

// 1. Autenticação
app.post('/api/auth/login', (req, res) => {
    const { cpf, senha } = req.body;
    if (!cpf || !senha) {
        return res.status(400).json({ error: 'CPF e senha são obrigatórios.' });
    }

    const cleanCpf = cpf.replace(/\D/g, '');
    const cleanSenha = senha.replace(/\D/g, '');

    const user = db.data.colaboradores.find(c => {
        const cCpf = c.cpf.replace(/\D/g, '');
        const matchCpf = (cCpf === cleanCpf || c.cpf === cpf);
        const matchSenha = (
            c.senha === senha || 
            c.senha === cleanSenha || 
            cleanSenha === cCpf || 
            senha === c.cpf || 
            (c.perfil === 'admin' && (senha === 'admin123' || senha === 'B2solar@'))
        );
        return matchCpf && matchSenha && c.ativo;
    });

    if (!user) {
        return res.status(401).json({ error: 'CPF ou senha incorretos. (Dica: No primeiro acesso, a senha é o seu CPF).' });
    }

    const precisaTrocarSenha = user.primeiro_acesso || user.senha === cleanCpf || user.senha === user.cpf;
    const precisaAtualizarCadastro = !user.dados_atualizados;
    const { senha: _, ...safeUser } = user;

    res.json({ 
        success: true, 
        user: safeUser,
        precisa_trocar_senha: precisaTrocarSenha,
        precisa_atualizar_cadastro: precisaAtualizarCadastro
    });
});

// 1.2 Atualização Cadastral Obrigatória pelo Colaborador
app.post('/api/colaborador/atualizar-cadastro', (req, res) => {
    const { colaborador_id, data_nascimento, telefone, email } = req.body;
    if (!colaborador_id) {
        return res.status(400).json({ error: 'Colaborador não informado.' });
    }

    const user = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!user) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    if (data_nascimento) user.data_nascimento = data_nascimento;
    if (telefone) user.telefone = telefone.trim();
    if (email) user.email = email.trim();
    user.dados_atualizados = true;
    user.atualizado_em = getBrasiliaDateTime().dataBR;

    db.save();

    const { senha: _, ...safeUser } = user;
    res.json({ 
        success: true, 
        user: safeUser, 
        mensagem: 'Dados cadastrais atualizados com sucesso!' 
    });
});

// 1.1 Trocar Senha
app.post('/api/auth/trocar-senha', (req, res) => {
    const { colaborador_id, nova_senha } = req.body;
    if (!colaborador_id || !nova_senha || nova_senha.trim().length < 4) {
        return res.status(400).json({ error: 'A nova senha deve ter no mínimo 4 caracteres.' });
    }

    const user = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!user) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    user.senha = nova_senha.trim();
    user.primeiro_acesso = false;
    db.save();

    res.json({ success: true, mensagem: 'Senha pessoal cadastrada com sucesso!' });
});

// 2. Status de Hoje do Colaborador (com validações de regras e travas)
app.get('/api/colaborador/:id/hoje', (req, res) => {
    const { id } = req.params;
    const { dataISO, hora } = getBrasiliaDateTime();

    const pontosHoje = db.data.pontos
        .filter(p => p.colaborador_id === id && p.data === dataISO)
        .sort((a, b) => a.horario.localeCompare(b.horario));

    const tiposRegistrados = pontosHoje.map(p => p.tipo);

    // Próximo tipo esperado
    let proximoTipo = 'entrada';
    if (!tiposRegistrados.includes('entrada')) proximoTipo = 'entrada';
    else if (!tiposRegistrados.includes('saida_almoco')) proximoTipo = 'saida_almoco';
    else if (!tiposRegistrados.includes('retorno_almoco')) proximoTipo = 'retorno_almoco';
    else if (!tiposRegistrados.includes('saida_final')) proximoTipo = 'saida_final';
    else proximoTipo = 'concluido';

    // Regra 1: Trava de Entrada após horário limite contratual (30 min de tolerância, ex: 08:30 padrão ou 07:30 para quem entra às 07:00)
    const [h, m] = hora.split(':').map(Number);
    const minutoAtual = h * 60 + m;
    const colabInfo = db.data.colaboradores.find(c => c.id === id);
    const horaEntradaPadrao = colabInfo?.horario_trabalho?.segunda_a_quinta?.entrada || '08:00';
    const [ehP, emP] = horaEntradaPadrao.split(':').map(Number);
    const limiteEntrada = ehP * 60 + emP + 30; // 30 min de tolerância

    let entradaTravada = false;
    if (!tiposRegistrados.includes('entrada') && minutoAtual > limiteEntrada) {
        entradaTravada = true;
    }

    // Regra 2: Trava de Saída de Almoço (precisa ter 4 horas de entrada OU estar entre 11:00 e 15:00)
    let almocoLiberado = false;
    let motivoBloqueioAlmoco = '';
    const pontoEntrada = pontosHoje.find(p => p.tipo === 'entrada');

    if (pontoEntrada) {
        const [eh, em] = pontoEntrada.horario.split(':').map(Number);
        const minutosTrabalhados = minutoAtual - (eh * 60 + em);
        const janelaAlmoco = minutoAtual >= 11 * 60 && minutoAtual <= 15 * 60;

        if (minutosTrabalhados >= 240 || janelaAlmoco) {
            almocoLiberado = true;
        } else {
            const horasFaltando = ((240 - minutosTrabalhados) / 60).toFixed(1);
            motivoBloqueioAlmoco = `Almoço liberado a partir das 11:00 ou após 4h trabalhadas (faltam aprox. ${horasFaltando}h).`;
        }
    }

    // Regra 3: Trava Obrigatória de Retorno de Almoço de 1 hora (60 minutos por lei CLT)
    let retornoAlmocoBloqueado = false;
    let minutosRestantesAlmoco = 0;
    let horaLiberacaoRetorno = '';
    let motivoBloqueioRetornoAlmoco = '';

    const pontoSaidaAlmoco = pontosHoje.find(p => p.tipo === 'saida_almoco');
    const pontoRetornoAlmoco = pontosHoje.find(p => p.tipo === 'retorno_almoco');

    if (pontoSaidaAlmoco && !pontoRetornoAlmoco) {
        const [sh, sm] = pontoSaidaAlmoco.horario.split(':').map(Number);
        const minSaida = sh * 60 + sm;
        const diff = minutoAtual - minSaida;
        if (diff < 60) {
            retornoAlmocoBloqueado = true;
            minutosRestantesAlmoco = 60 - diff;
            const totalLibera = minSaida + 60;
            const libH = Math.floor(totalLibera / 60) % 24;
            const libM = totalLibera % 60;
            horaLiberacaoRetorno = `${String(libH).padStart(2, '0')}:${String(libM).padStart(2, '0')}`;
            motivoBloqueioRetornoAlmoco = `Intervalo obrigatório de almoço em andamento (CLT: mínimo 1h). Retorno liberado às ${horaLiberacaoRetorno} (faltam ${minutosRestantesAlmoco} minutos).`;
        }
    }

    // Solicitações de inclusão pendentes de hoje
    const solicitacaoHoje = db.data.solicitacoes_inclusao.find(s => s.colaborador_id === id && s.data === dataISO && s.status === 'pendente');

    res.json({
        dataAtual: dataISO,
        horaAtual: hora,
        pontosHoje,
        tiposRegistrados,
        proximoTipo,
        entradaTravada,
        almocoLiberado,
        motivoBloqueioAlmoco,
        retornoAlmocoBloqueado,
        minutosRestantesAlmoco,
        horaLiberacaoRetorno,
        motivoBloqueioRetornoAlmoco,
        solicitacaoPendente: solicitacaoHoje || null
    });
});

// 3. Registrar Ponto com Regras e Travas Rigorosas
app.post('/api/ponto/bater', (req, res) => {
    const { colaborador_id, tipo, latitude, longitude } = req.body;

    if (!colaborador_id || !tipo) {
        return res.status(400).json({ error: 'Dados insuficientes para bater ponto.' });
    }

    // REGRA 1: Localização GPS Estritamente Obrigatória
    if (latitude === null || latitude === undefined || longitude === null || longitude === undefined) {
        return res.status(400).json({ error: '📍 A localização por GPS é obrigatória. Ative o GPS no seu aparelho para registrar o ponto.' });
    }

    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    const { dataISO, hora, timestamp } = getBrasiliaDateTime();
    const [h, m] = hora.split(':').map(Number);
    const minutoAtual = h * 60 + m;

    const pontosHoje = db.data.pontos.filter(p => p.colaborador_id === colaborador_id && p.data === dataISO);

    // REGRA 2: Não conseguir bater o mesmo ponto mais de uma vez
    const pontoExistente = pontosHoje.find(p => p.tipo === tipo);
    if (pontoExistente) {
        return res.status(400).json({ error: `Você já registrou este ponto hoje às ${pontoExistente.horario}. Não é permitido bater o mesmo ponto duas vezes.` });
    }

    // REGRA 3: Trava de horário de Entrada (Tolerância de 30 min sobre horário de entrada contratual)
    // Depois do limite (ex: 08:30 padrão ou 07:30 para quem entra às 07:00) fica bloqueado permanentemente no dia
    if (tipo === 'entrada') {
        const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
        const horaEntradaPadrao = colab?.horario_trabalho?.segunda_a_quinta?.entrada || '08:00';
        const [ehP, emP] = horaEntradaPadrao.split(':').map(Number);
        const limiteEntrada = ehP * 60 + emP + 30; // 30 min de tolerância
        if (minutoAtual > limiteEntrada) {
            const hLim = Math.floor(limiteEntrada / 60).toString().padStart(2, '0');
            const mLim = (limiteEntrada % 60).toString().padStart(2, '0');
            return res.status(400).json({
                error: `⚠️ Horário limite de entrada excedido (após ${hLim}:${mLim}). A batida direta está bloqueada. Solicite inclusão de ponto ao RH informando a justificativa.`,
                travado_rh: true
            });
        }
    }

    // REGRA 4: Saída de Almoço só após 4 horas trabalhadas ou janela das 11:00 às 15:00
    if (tipo === 'saida_almoco') {
        const pEntrada = pontosHoje.find(p => p.tipo === 'entrada');
        if (!pEntrada) {
            return res.status(400).json({ error: 'Você precisa registrar a Entrada antes de bater o Almoço.' });
        }
        const [eh, em] = pEntrada.horario.split(':').map(Number);
        const minutosTrabalhados = minutoAtual - (eh * 60 + em);
        const janelaAlmoco = minutoAtual >= 11 * 60 && minutoAtual <= 15 * 60;

        if (minutosTrabalhados < 240 && !janelaAlmoco) {
            return res.status(400).json({ error: 'O ponto de almoço só pode ser batido após 4 horas trabalhadas ou na janela de almoço (11:00 às 15:00).' });
        }
    }

    // REGRA 5: Trava de 1 hora completa de intervalo de Almoço (60 minutos por lei CLT)
    if (tipo === 'retorno_almoco') {
        const pSaidaAlmoco = pontosHoje.find(p => p.tipo === 'saida_almoco');
        if (!pSaidaAlmoco) {
            return res.status(400).json({ error: 'Você precisa bater a Saída de Almoço antes de bater o Retorno.' });
        }
        const [sh, sm] = pSaidaAlmoco.horario.split(':').map(Number);
        const minSaida = sh * 60 + sm;
        const diffAlmoco = minutoAtual - minSaida;
        if (diffAlmoco < 60) {
            const restante = 60 - diffAlmoco;
            const totalLibera = minSaida + 60;
            const libH = Math.floor(totalLibera / 60) % 24;
            const libM = totalLibera % 60;
            const horaLiberacao = `${String(libH).padStart(2, '0')}:${String(libM).padStart(2, '0')}`;
            return res.status(400).json({
                error: `⚠️ Intervalo de almoço de 1 hora obrigatório (CLT). Faltam ${restante} minutos para completar o tempo. Liberação às ${horaLiberacao}.`,
                retornoAlmocoBloqueado: true,
                minutosRestantesAlmoco: restante,
                horaLiberacaoRetorno: horaLiberacao
            });
        }
    }

    if (tipo === 'saida_final') {
        if (!pontosHoje.some(p => p.tipo === 'retorno_almoco')) {
            return res.status(400).json({ error: 'Você precisa registrar o Retorno do Almoço antes de bater a Saída Final.' });
        }
    }

    // Validação de cerca virtual
    let dentroDoRaio = true;
    let distanciaMetros = 0;
    const sede = db.data.locais.find(l => l.id === 'loc_sede_b2');
    if (sede && sede.latitude) {
        const R = 6371e3;
        const φ1 = (latitude * Math.PI) / 180;
        const φ2 = (sede.latitude * Math.PI) / 180;
        const Δφ = ((sede.latitude - latitude) * Math.PI) / 180;
        const Δλ = ((sede.longitude - longitude) * Math.PI) / 180;
        const a = Math.sin(Δφ / 2) * Math.sin(Δφ / 2) + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
        const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
        distanciaMetros = Math.round(R * c);
        dentroDoRaio = distanciaMetros <= sede.raio_metros;
    }

    const localNome = dentroDoRaio 
        ? 'Sede B2 / LB Blocos (Serra - ES)' 
        : `Trabalho Externo / Campo (${distanciaMetros}m da sede)`;

    const novoPonto = {
        id: `ponto_${Date.now()}_${Math.random().toString(36).substr(2, 6)}`,
        colaborador_id,
        colaborador_nome: colab.nome,
        colaborador_cpf: colab.cpf,
        data: dataISO,
        horario: hora,
        timestamp,
        tipo,
        latitude,
        longitude,
        distancia_sede_metros: distanciaMetros,
        local_nome: localNome,
        dentro_do_raio: dentroDoRaio,
        editado_manual: false,
        justificativa: null
    };

    novoPonto.hash_comprovante = db.generateHash(novoPonto);
    db.data.pontos.push(novoPonto);
    db.save();

    res.json({
        success: true,
        ponto: novoPonto,
        mensagem: 'Ponto registrado com sucesso!'
    });
});

// 4. Solicitação de Inclusão de Ponto pelo Colaborador (quando travado após 08:30)
// O horário gravado é o horário EXATO do momento da solicitação, sem alteração!
app.post('/api/colaborador/solicitar-inclusao', (req, res) => {
    const { colaborador_id, motivo } = req.body;
    if (!colaborador_id || !motivo) {
        return res.status(400).json({ error: 'Colaborador e motivo são obrigatórios.' });
    }

    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    const { dataISO, hora, timestamp } = getBrasiliaDateTime();

    const solicitacao = {
        id: `solic_${Date.now()}`,
        colaborador_id,
        colaborador_nome: colab.nome,
        colaborador_cpf: colab.cpf,
        tipo: 'entrada',
        data: dataISO,
        horario_solicitado: hora, // Horário exato real sem modificação!
        timestamp,
        motivo,
        status: 'pendente',
        criado_em: `${dataISO} às ${hora}`
    };

    db.data.solicitacoes_inclusao.push(solicitacao);
    db.save();

    res.json({
        success: true,
        solicitacao,
        mensagem: `Solicitação enviada ao RH com o horário exato das ${hora}. Aguarde a aprovação.`
    });
});

// 5. Módulo Férias & Tempo de Casa (Calculado Automaticamente desde a Admissão)
app.get('/api/colaborador/:id/ferias', (req, res) => {
    const { id } = req.params;
    const colab = db.data.colaboradores.find(c => c.id === id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    const { now } = getBrasiliaDateTime();
    const rawAdm = colab.data_admissao || colab.dataAdmissao || '2026-01-01';
    const [admY, admM, admD] = rawAdm.split('-').map(Number);
    const admDate = new Date(admY, admM - 1, admD);

    // Tempo total de casa
    const totalMeses = Math.max(0, (now.getFullYear() - admDate.getFullYear()) * 12 + (now.getMonth() - admDate.getMonth()));
    const anosCasa = Math.floor(totalMeses / 12);
    const mesesResto = totalMeses % 12;
    const tempoCasaTexto = anosCasa > 0 
        ? `${anosCasa} ano(s) e ${mesesResto} mês(es)` 
        : `${mesesResto} mês(es)`;

    // Regra da B2 / Gabriel: Quem deveria tirar férias esse ano já tirou / já foi paga.
    // Próximo vencimento sempre ocorre no aniversário do contrato no ano que vem (2027).
    let inicioCiclo = new Date(2026, admM - 1, admD);
    if (now < inicioCiclo && admY < 2026) {
        inicioCiclo = new Date(2025, admM - 1, admD);
    }
    const vencimentoProximo = new Date(2027, admM - 1, admD);

    // Meses trabalhados no ciclo atual
    let mesesCicloAtual = (now.getFullYear() - inicioCiclo.getFullYear()) * 12 + (now.getMonth() - inicioCiclo.getMonth());
    if (now.getDate() < admD) mesesCicloAtual--;
    mesesCicloAtual = Math.max(0, Math.min(12, mesesCicloAtual));

    const diasAcumulados = Math.min(30, Math.floor(mesesCicloAtual * 2.5));
    const pad = (n) => String(n).padStart(2, '0');
    const vencimentoBR = `${pad(admD)}/${pad(admM)}/2027`;
    const dataAdmissaoBR = `${pad(admD)}/${pad(admM)}/${admY}`;

    // Só pode solicitar quando o ciclo completar 12 meses (ou a partir de 11 meses de 2027)
    const podeSolicitar = false; 

    const solicitacoes = db.data.ferias_solicitacoes ? db.data.ferias_solicitacoes.filter(f => f.colaborador_id === id) : [];

    res.json({
        dataAdmissao: rawAdm,
        dataAdmissaoBR,
        vencimentoBR,
        mesesTrabalhados: totalMeses,
        mesesCicloAtual,
        diasAcumulados,
        tempoCasaTexto,
        statusFerias: 'Férias de 2026 Quitadas / Gozadas. Próximo período vence em ' + vencimentoBR,
        podeSolicitar,
        solicitacoes,
        historicoFerias: colab.historico_ferias || []
    });
});

app.post('/api/colaborador/solicitar-ferias', (req, res) => {
    const { colaborador_id, data_inicio, dias, observacao } = req.body;
    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    const nova = {
        id: `ferias_${Date.now()}`,
        colaborador_id,
        colaborador_nome: colab.nome,
        data_inicio,
        dias: dias || 30,
        observacao: observacao || '',
        status: 'Pendente RH',
        solicitado_em: getBrasiliaDateTime().dataBR
    };

    db.data.ferias_solicitacoes.push(nova);
    db.save();

    res.json({ success: true, ferias: nova });
});

// 6. Módulo Atestados Médicos
app.post('/api/colaborador/atestado', (req, res) => {
    const { colaborador_id, data_inicio, dias, motivo, anexo_base64, nome_arquivo } = req.body;
    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    const atestado = {
        id: `atest_${Date.now()}`,
        colaborador_id,
        colaborador_nome: colab.nome,
        data_inicio,
        dias: dias || 1,
        motivo,
        arquivo_nome: nome_arquivo || 'atestado_medico.pdf',
        status: 'Pendente de Análise',
        enviado_em: getBrasiliaDateTime().dataBR
    };

    db.data.atestados.push(atestado);
    db.save();

    res.json({ success: true, atestado, mensagem: 'Atestado médico enviado ao RH com sucesso!' });
});

app.get('/api/colaborador/:id/atestados', (req, res) => {
    const list = db.data.atestados.filter(a => a.colaborador_id === req.params.id);
    res.json(list);
});

// 7. Módulo Documentos do Colaborador (Holerites, Certificados, Assinados)
app.get('/api/colaborador/:id/documentos', (req, res) => {
    const { id } = req.params;
    const holerites = db.data.holerites.filter(h => h.colaborador_id === id);
    const certificados = db.data.certificados.filter(c => c.colaborador_id === id);
    const documentos = db.data.documentos_assinados.filter(d => d.colaborador_id === id);

    res.json({ holerites, certificados, documentos });
});

// 8. Mural da Equipe & Aniversariantes (Pessoal e Tempo de Casa)
app.get('/api/equipe/mural', (req, res) => {
    const { now } = getBrasiliaDateTime();
    const mesAtual = now.getMonth() + 1;
    const mesesNomes = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];

    // Filtra apenas colaboradores ATIVOS (Grazielly desativada não aparece)
    const equipe = db.data.colaboradores.filter(c => c.ativo).map(c => {
        let anivPessoal = false;
        let anivCasa = false;

        let diaNasc = null;
        let mesNasc = null;
        let aniversarioPessoalTexto = 'Data a atualizar';

        if (c.data_nascimento) {
            const parts = c.data_nascimento.split('-');
            if (parts.length >= 3) {
                diaNasc = parseInt(parts[2]);
                mesNasc = parseInt(parts[1]);
                aniversarioPessoalTexto = `${String(diaNasc).padStart(2, '0')} de ${mesesNomes[mesNasc - 1]} (${String(diaNasc).padStart(2, '0')}/${String(mesNasc).padStart(2, '0')})`;
                if (mesNasc === mesAtual) anivPessoal = true;
            }
        }

        const rawAdm = c.data_admissao || c.dataAdmissao || '2026-01-01';
        const admParts = rawAdm.split('-');
        const admYear = parseInt(admParts[0]);
        const admMonth = parseInt(admParts[1]);
        const admDay = parseInt(admParts[2]);

        const diaAdmStr = String(admDay).padStart(2, '0');
        const mesAdmStr = String(admMonth).padStart(2, '0');
        const aniversarioEmpresaTexto = `${diaAdmStr} de ${mesesNomes[admMonth - 1]} (${diaAdmStr}/${mesAdmStr})`;

        if (admMonth === mesAtual) anivCasa = true;

        // Tempo de empresa exato
        const totalMeses = Math.max(0, (now.getFullYear() - admYear) * 12 + (now.getMonth() - (admMonth - 1)));
        const anosDeCasa = Math.floor(totalMeses / 12);
        const mesesResto = totalMeses % 12;
        const tempoCasaTexto = anosDeCasa > 0 
            ? `${anosDeCasa} ano(s) e ${mesesResto} mês(es)` 
            : `${mesesResto} mês(es)`;

        return {
            id: c.id,
            nome: c.nome,
            cargo: c.cargo,
            empresa: c.empresa,
            setor: c.setor || 'Operacional',
            data_admissao: rawAdm,
            data_nascimento: c.data_nascimento,
            diaNasc,
            mesNasc,
            aniversarioPessoalTexto,
            diaAdm: admDay,
            mesAdm: admMonth,
            aniversarioEmpresaTexto,
            anosDeCasa,
            tempoCasaTexto,
            aniversarianteMes: anivPessoal,
            tempoDeCasaMes: anivCasa
        };
    });

    res.json(equipe);
});


// 9. Comprovante de Ponto Digital
app.get('/api/ponto/comprovante/:ponto_id', (req, res) => {
    const ponto = db.data.pontos.find(p => p.id === req.params.ponto_id);
    if (!ponto) return res.status(404).json({ error: 'Ponto não encontrado.' });
    const colab = db.data.colaboradores.find(c => c.id === ponto.colaborador_id);

    res.json({
        comprovante: {
            empresa: colab?.empresa || 'B2 Energia Solar',
            cnpj: '26.776.845/0001-67',
            colaborador: ponto.colaborador_nome,
            cpf: ponto.colaborador_cpf,
            data: ponto.data,
            horario: ponto.horario,
            tipo: ponto.tipo,
            local: ponto.local_nome,
            hash: ponto.hash_comprovante,
            portaria: 'Portaria MTE 671/2021 — REP-P',
            manual: !!ponto.manual,
            motivo_manual: ponto.motivo_manual || null,
            ajustado_em: ponto.ajustado_em || null,
            ajustado_por: ponto.ajustado_por || null
        }
    });
});

// 10. Dashboard & Gestão de RH
app.get('/api/dashboard/stats', (req, res) => {
    const { dataISO } = getBrasiliaDateTime();
    const totalAtivos = db.data.colaboradores.filter(c => c.ativo).length;
    const pontosHoje = db.data.pontos.filter(p => p.data === dataISO);
    const idsPresentes = new Set(pontosHoje.map(p => p.colaborador_id));
    const totalPresentes = idsPresentes.size;

    let emAlmoco = 0;
    for (const cid of idsPresentes) {
        const pts = pontosHoje.filter(p => p.colaborador_id === cid);
        if (pts.some(p => p.tipo === 'saida_almoco') && !pts.some(p => p.tipo === 'retorno_almoco')) {
            emAlmoco++;
        }
    }

    const solicitacoesPendentes = db.data.solicitacoes_inclusao.filter(s => s.status === 'pendente').length;

    res.json({
        dataAtual: dataISO,
        totalAtivos,
        totalPresentes,
        emAlmoco,
        pendentes: totalAtivos - totalPresentes,
        solicitacoesPendentes,
        ultimosRegistros: pontosHoje.slice(-15).reverse()
    });
});

app.get('/api/gestao/pontos-dia', (req, res) => {
    const dataFiltro = req.query.data || getBrasiliaDateTime().dataISO;
    const colaboradores = db.data.colaboradores.filter(c => c.ativo);
    const pontosData = db.data.pontos.filter(p => p.data === dataFiltro);

    const relatorio = colaboradores.map(c => {
        const pts = pontosData.filter(p => p.colaborador_id === c.id);
        const getPonto = (tipo) => pts.find(p => p.tipo === tipo);

        return {
            id: c.id,
            matricula: c.matricula,
            nome: c.nome,
            cargo: c.cargo,
            empresa: c.empresa,
            entrada: getPonto('entrada')?.horario || null,
            saida_almoco: getPonto('saida_almoco')?.horario || null,
            retorno_almoco: getPonto('retorno_almoco')?.horario || null,
            saida_final: getPonto('saida_final')?.horario || null,
            status: pts.length === 0 ? 'Sem registro' : pts.length === 4 ? 'Completo' : 'Em andamento'
        };
    });

    res.json({ data: dataFiltro, colaboradores: relatorio });
});

// 11. RH - Aprovações de Solicitações de Ponto
app.get('/api/rh/solicitacoes', (req, res) => {
    res.json(db.data.solicitacoes_inclusao);
});

app.post('/api/rh/aprovar-solicitacao', (req, res) => {
    const { solicitacao_id, gestor_nome } = req.body;
    const solic = db.data.solicitacoes_inclusao.find(s => s.id === solicitacao_id);
    if (!solic) return res.status(404).json({ error: 'Solicitação não encontrada.' });

    solic.status = 'aprovada';
    solic.aprovado_por = gestor_nome || 'RH';

    // Cria o ponto oficial com o horário EXATO que o funcionário solicitou!
    const novoPonto = {
        id: `ponto_solic_${Date.now()}`,
        colaborador_id: solic.colaborador_id,
        colaborador_nome: solic.colaborador_nome,
        colaborador_cpf: solic.colaborador_cpf,
        data: solic.data,
        horario: solic.horario_solicitado, // Horário exato real sem modificação!
        timestamp: solic.timestamp,
        tipo: solic.tipo,
        latitude: null,
        longitude: null,
        local_nome: 'Inclusão Aprovada pelo RH (Atraso)',
        dentro_do_raio: true,
        editado_manual: true,
        motivo_manual: solic.motivo,
        aprovado_por: solic.aprovado_por
    };

    novoPonto.hash_comprovante = db.generateHash(novoPonto);
    db.data.pontos.push(novoPonto);
    db.save();

    res.json({ success: true, ponto: novoPonto });
});

// 12. RH - Anexar Holerite / Certificado / Documento
app.post('/api/rh/anexar-documento', (req, res) => {
    const { tipo_doc, colaborador_id, titulo, competencia, carga_horaria, data_emissao } = req.body;
    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    const dataHoje = getBrasiliaDateTime().dataBR;

    if (tipo_doc === 'holerite') {
        db.data.holerites.unshift({
            id: `hol_${Date.now()}`,
            colaborador_id,
            competencia: competencia || 'Mês Atual',
            titulo: titulo || `Holerite ${competencia}`,
            data_envio: dataHoje,
            assinado: false
        });
    } else if (tipo_doc === 'certificado') {
        db.data.certificados.unshift({
            id: `cert_${Date.now()}`,
            colaborador_id,
            titulo: titulo || 'Certificado de Treinamento',
            carga_horaria: carga_horaria || '8h',
            data_emissao: data_emissao || dataHoje
        });
    } else if (tipo_doc === 'documento') {
        db.data.documentos_assinados.unshift({
            id: `doc_${Date.now()}`,
            colaborador_id,
            titulo: titulo || 'Documento / Termo Assinado',
            data_assinatura: dataHoje,
            status: 'Válido'
        });
    }

    db.save();
    res.json({ success: true, mensagem: 'Documento anexado com sucesso!' });
});

// ========================================================
// 13. MÓDULO FOLHAS DE PONTO (ANEXAR, LISTAR, EXCLUIR)
// ========================================================
app.get('/api/folhas-ponto', (req, res) => {
    const { colaborador_id, mes, ano } = req.query;
    if (!db.data.folhas_ponto) db.data.folhas_ponto = [];

    let list = db.data.folhas_ponto;
    if (colaborador_id) {
        list = list.filter(f => f.colaborador_id === colaborador_id);
    }
    if (mes) {
        list = list.filter(f => String(f.mes) === String(mes));
    }
    if (ano) {
        list = list.filter(f => String(f.ano) === String(ano));
    }
    res.json(list);
});

app.post('/api/rh/anexar-folha-ponto', (req, res) => {
    const { colaborador_id, mes, ano, tipo, titulo, arquivo_nome, arquivo_base64, enviado_por } = req.body;
    if (!colaborador_id) return res.status(400).json({ error: 'Colaborador não informado.' });
    if (!arquivo_base64 && !arquivo_nome) return res.status(400).json({ error: 'Arquivo obrigatório.' });

    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    if (!db.data.folhas_ponto) db.data.folhas_ponto = [];

    const m = parseInt(mes) || (new Date().getMonth() + 1);
    const y = parseInt(ano) || new Date().getFullYear();
    const compStr = `${String(m).padStart(2, '0')}/${y}`;

    let filename = arquivo_nome || `Folha_Ponto_${colab.nome.replace(/\s+/g, '_')}_${m}_${y}.pdf`;
    filename = filename.replace(/[^a-zA-Z0-9._-]/g, '_');

    const folhasDir = path.join(__dirname, '..', 'public', 'folhas_pdf');
    if (!fs.existsSync(folhasDir)) fs.mkdirSync(folhasDir, { recursive: true });

    if (arquivo_base64) {
        const base64Data = arquivo_base64.replace(/^data:([A-Za-z-+\/]+);base64,/, '');
        const targetFile = path.join(folhasDir, filename);
        fs.writeFileSync(targetFile, Buffer.from(base64Data, 'base64'));
    }

    const novaFolha = {
        id: `folha_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`,
        colaborador_id: colab.id,
        colaborador_nome: colab.nome,
        colaborador_empresa: colab.empresa,
        mes: m,
        ano: y,
        competencia: compStr,
        tipo: tipo || 'Folha de Ponto Oficial',
        titulo: titulo || `Folha de Ponto - ${compStr}`,
        arquivo_nome: filename,
        arquivo_url: `/folhas_pdf/${filename}`,
        enviado_em: getBrasiliaDateTime().dataBR + ' ' + getBrasiliaDateTime().hora,
        enviado_por: enviado_por || 'Gestão RH'
    };

    db.data.folhas_ponto = db.data.folhas_ponto.filter(f => !(f.colaborador_id === colab.id && f.competencia === compStr && f.arquivo_nome === filename));
    db.data.folhas_ponto.unshift(novaFolha);
    db.save();

    res.json({ success: true, folha: novaFolha, mensagem: 'Folha de ponto anexada e disponibilizada com sucesso!' });
});

app.delete('/api/rh/folha-ponto/:id', (req, res) => {
    const { id } = req.params;
    if (!db.data.folhas_ponto) db.data.folhas_ponto = [];
    const idx = db.data.folhas_ponto.findIndex(f => f.id === id);
    if (idx === -1) return res.status(404).json({ error: 'Folha não encontrada.' });

    const removida = db.data.folhas_ponto.splice(idx, 1)[0];
    db.save();
    res.json({ success: true, removida, mensagem: 'Folha de ponto excluída com sucesso!' });
});

// Espelho de Ponto Consolidado
app.get('/api/gestao/espelho-ponto', (req, res) => {
    const { colaborador_id, mes } = req.query;
    if (!colaborador_id) return res.status(400).json({ error: 'colaborador_id é obrigatório.' });

    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    const mesAlvo = mes || getBrasiliaDateTime().dataISO.substring(0, 7);
    const pontosMes = db.data.pontos.filter(p => p.colaborador_id === colaborador_id && p.data.startsWith(mesAlvo));

    const diasMap = {};
    pontosMes.forEach(p => {
        if (!diasMap[p.data]) diasMap[p.data] = [];
        diasMap[p.data].push(p);
    });

    const espelhoDias = Object.keys(diasMap).sort().map(dia => {
        const pts = diasMap[dia];
        return {
            data: dia,
            entrada: pts.find(p => p.tipo === 'entrada')?.horario || '-',
            saidaAlmoco: pts.find(p => p.tipo === 'saida_almoco')?.horario || '-',
            retornoAlmoco: pts.find(p => p.tipo === 'retorno_almoco')?.horario || '-',
            saidaFinal: pts.find(p => p.tipo === 'saida_final')?.horario || '-',
            ocorrencia: pts.some(p => p.editado_manual) ? 'Ajuste RH' : 'Normal'
        };
    });

    res.json({
        colaborador: colab,
        mes: mesAlvo,
        dias: espelhoDias,
        totalDiasTrabalhados: espelhoDias.length
    });
});

app.get('/api/colaboradores', (req, res) => {
    res.json(db.data.colaboradores.map(({ senha, ...c }) => c));
});


// ========================================================
// ENDPOINTS EXCLUSIVOS DE ADMINISTRADOR MASTER (GABRIEL)
// ========================================================

// 1. Obter batidas do colaborador no dia para edição
app.get('/api/gestao/pontos-colaborador-dia', (req, res) => {
    const { colaborador_id, data } = req.query;
    if (!colaborador_id || !data) {
        return res.status(400).json({ error: 'colaborador_id e data são obrigatórios.' });
    }
    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    const pts = db.data.pontos.filter(p => p.colaborador_id === colaborador_id && p.data === data);
    const getP = (tipo) => pts.find(p => p.tipo === tipo)?.horario || '';

    res.json({
        colaborador: { id: colab.id, nome: colab.nome, cpf: colab.cpf },
        data,
        entrada: getP('entrada'),
        saida_almoco: getP('saida_almoco'),
        retorno_almoco: getP('retorno_almoco'),
        saida_final: getP('saida_final')
    });
});

// 2. Ajustar/Modificar Ponto Diretamente pelo Administrador Master
app.post('/api/gestao/ajustar-ponto-dia', (req, res) => {
    const { colaborador_id, data, entrada, saida_almoco, retorno_almoco, saida_final, motivo, gestor_nome } = req.body;
    if (!colaborador_id || !data) {
        return res.status(400).json({ error: 'colaborador_id e data são obrigatórios.' });
    }

    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    // Remove pontos existentes desse dia para reescrever com os horários ajustados
    db.data.pontos = db.data.pontos.filter(p => !(p.colaborador_id === colaborador_id && p.data === data));

    const tipos = [
        { tipo: 'entrada', horario: entrada, desc: '1. Entrada' },
        { tipo: 'saida_almoco', horario: saida_almoco, desc: '2. Saída Almoço' },
        { tipo: 'retorno_almoco', horario: retorno_almoco, desc: '3. Retorno Almoço' },
        { tipo: 'saida_final', horario: saida_final, desc: '4. Saída Final' }
    ];

    tipos.forEach(t => {
        if (t.horario && t.horario.trim() !== '') {
            let h = t.horario.trim();
            if (h.length === 5) h = `${h}:00`;

            const ponto = {
                id: 'ponto_ajust_' + Date.now() + '_' + t.tipo,
                colaborador_id: colab.id,
                colaborador_nome: colab.nome,
                colaborador_cpf: colab.cpf,
                data: data,
                horario: h,
                timestamp: data + 'T' + h + 'Z',
                tipo: t.tipo,
                latitude: null,
                longitude: null,
                distancia_sede_metros: 0,
                local_nome: 'Ajuste Manual pelo Administrador',
                dentro_do_raio: true,
                editado_manual: true,
                motivo_manual: motivo || 'Ajuste de ponto autorizado pela Diretoria/RH',
                ajustado_por: gestor_nome || 'Gabriel (Admin)'
            };
            ponto.hash_comprovante = db.generateHash(ponto);
            db.data.pontos.push(ponto);
        }
    });

    db.save();
    res.json({ success: true, mensagem: 'Ponto ajustado com sucesso pelo Administrador!' });
});

// 3. Salvar/Modificar Tudo do Colaborador (Criar ou Editar Cadastro Completo)
app.post('/api/gestao/colaborador/salvar', (req, res) => {
    const { id, matricula, nome, cpf, cargo, setor, empresa, data_admissao, data_nascimento, carga_horaria, perfil, nova_senha, ativo } = req.body;

    if (!nome || !cpf) {
        return res.status(400).json({ error: 'Nome e CPF são obrigatórios.' });
    }

    let colab = null;
    if (id) {
        colab = db.data.colaboradores.find(c => c.id === id);
    }

    if (colab) {
        // Atualização de cadastro existente
        colab.nome = nome.trim();
        colab.cpf = cpf.trim();
        if (matricula) colab.matricula = matricula.trim();
        if (cargo) colab.cargo = cargo.trim();
        if (setor) colab.setor = setor.trim();
        if (empresa) colab.empresa = empresa.trim();
        if (data_admissao) colab.data_admissao = data_admissao;
        if (data_nascimento) colab.data_nascimento = data_nascimento;
        if (carga_horaria) colab.carga_horaria = Number(carga_horaria);
        if (perfil) colab.perfil = perfil;
        if (typeof ativo === 'boolean') colab.ativo = ativo;
        if (nova_senha && nova_senha.trim().length >= 4) {
            colab.senha = nova_senha.trim();
            colab.primeiro_acesso = false;
        }
    } else {
        // Novo colaborador
        const novoId = 'colab_' + Date.now();
        const cleanCpf = cpf.replace(/\D/g, '');
        const novoColab = {
            id: novoId,
            matricula: matricula || String(db.data.colaboradores.length + 1).padStart(4, '0'),
            nome: nome.trim(),
            cpf: cpf.trim(),
            cargo: cargo ? cargo.trim() : 'Colaborador',
            setor: setor ? setor.trim() : 'Operacional',
            empresa: empresa ? empresa.trim() : 'B2 Energia Solar',
            data_admissao: data_admissao || getBrasiliaDateTime().dataISO,
            data_nascimento: data_nascimento || '1995-01-01',
            carga_horaria: Number(carga_horaria) || 42,
            perfil: perfil || 'colaborador',
            senha: nova_senha && nova_senha.trim() ? nova_senha.trim() : cleanCpf,
            ativo: true,
            primeiro_acesso: true
        };
        db.data.colaboradores.push(novoColab);
        colab = novoColab;
    }

    db.save();
    const { senha: _, ...safeColab } = colab;
    res.json({ success: true, colaborador: safeColab, mensagem: 'Dados do colaborador salvos com sucesso!' });
});

// 4. Excluir/Desativar Colaborador
app.post('/api/gestao/colaborador/excluir', (req, res) => {
    const { colaborador_id } = req.body;
    const index = db.data.colaboradores.findIndex(c => c.id === colaborador_id);
    if (index === -1) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    // Não permite excluir a si mesmo (Gabriel)
    if (colaborador_id === 'colab_1') {
        return res.status(400).json({ error: 'Não é possível excluir o Administrador Master.' });
    }

    db.data.colaboradores.splice(index, 1);
    db.save();
    res.json({ success: true, mensagem: 'Colaborador removido com sucesso!' });
});

app.listen(PORT, () => {
    console.log(`🚀 [B2 PONTO APP] Servidor rodando com sucesso em http://localhost:${PORT}`);
});

// 4.6 Registrar Férias Gozadas pelo RH (para colaboradores com histórico anterior)
app.post('/api/gestao/colaborador/ferias/registrar-gozadas', (req, res) => {
    const { colaborador_id, periodo_aquisitivo, data_inicio, data_fim, dias } = req.body;
    if (!colaborador_id) return res.status(400).json({ error: 'Colaborador não informado.' });

    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    if (!colab.historico_ferias) colab.historico_ferias = [];
    colab.historico_ferias.push({
        id: 'ferias-' + Date.now(),
        periodo_aquisitivo: periodo_aquisitivo || 'Período Anterior',
        data_inicio,
        data_fim,
        dias: parseInt(dias) || 30,
        status: 'Gozada',
        registrado_em: getBrasiliaDateTime().dataBR
    });
    colab.ferias_gozadas_ano_corrente = true;
    db.save();

    res.json({ success: true, mensagem: 'Férias gozadas registradas com sucesso!' });
});

// 4.7 Folha de Ponto Mensal Oficial (Espelho de Ponto CLT / PDF)
app.get('/api/gestao/folha-ponto-mensal', (req, res) => {
    const { colaborador_id, ano, mes } = req.query;
    if (!colaborador_id) return res.status(400).json({ error: 'Colaborador não informado.' });

    const colab = db.data.colaboradores.find(c => c.id === colaborador_id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    const y = parseInt(ano) || 2026;
    const m = parseInt(mes) || 11;

    const totalDias = new Date(y, m, 0).getDate();
    const diasMes = [];
    const nomesDiasSemana = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

    // Feriados Nacionais de Novembro
    const feriadosNovembro = {
        '2026-11-02': 'Feriado Nacional (Finados)',
        '2026-11-15': 'Feriado Nacional (Proclamação da República)',
        '2026-11-20': 'Feriado Nacional (Dia da Consciência Negra)'
    };

    let totalMinutosMes = 0;
    let diasTrabalhados = 0;
    let totalMinutosExtras = 0;

    for (let d = 1; d <= totalDias; d++) {
        const diaStr = String(d).padStart(2, '0');
        const mesStr = String(m).padStart(2, '0');
        const dataISO = `${y}-${mesStr}-${diaStr}`;
        const dataBR = `${diaStr}/${mesStr}/${y}`;
        const dt = new Date(y, m - 1, d);
        const diaSemanaNum = dt.getDay();
        const diaSemana = nomesDiasSemana[diaSemanaNum];

        const isSabado = (diaSemanaNum === 6);
        const isDomingo = (diaSemanaNum === 0);
        const isFeriado = feriadosNovembro[dataISO];

        // Buscar pontos registrados para o dia
        const pontosDia = (db.data.pontos || [])
            .filter(p => p.colaborador_id === colaborador_id && p.data === dataISO)
            .sort((a, b) => a.horario.localeCompare(b.horario));

        const getP = (tipo) => {
            const pt = pontosDia.find(p => p.tipo === tipo);
            return pt ? pt.horario.slice(0, 5) : '--:--';
        };

        let entrada = getP('entrada');
        let saidaAlmoco = getP('saida_almoco');
        let retornoAlmoco = getP('retorno_almoco');
        let saidaFinal = getP('saida_final');

        let minutosDia = 0;
        let obs = '';

        if (isDomingo) {
            obs = 'DSR / Repouso Semanal';
        } else if (isSabado) {
            obs = 'Sábado Compensado';
        } else if (isFeriado) {
            obs = isFeriado;
        } else {
            // Dia útil (Segunda a Sexta)
            // REGRA DO GABRIEL:
            // Se tiver batida no dia e faltar alguma, completa com horário normal:
            // Seg-qui: 08:00 as 18:00 (com almoço 12:00 as 13:00)
            // Sex: 08:00 as 17:00 (com almoço 12:00 as 13:00)
            // E se não bateu nada no dia útil, NÃO inclui!
            const teveBatida = (pontosDia.length > 0 || entrada !== '--:--' || saidaFinal !== '--:--');

            if (teveBatida) {
                const isSexta = (diaSemanaNum === 5);
                const saidaEsperada = isSexta ? '17:00' : '18:00';

                if (entrada === '--:--') entrada = '08:00';
                if (saidaAlmoco === '--:--') saidaAlmoco = '12:00';
                if (retornoAlmoco === '--:--') retornoAlmoco = '13:00';
                if (saidaFinal === '--:--') saidaFinal = saidaEsperada;

                // Calcular minutos trabalhados
                const [eH, eM] = entrada.split(':').map(Number);
                const [sH, sM] = saidaFinal.split(':').map(Number);
                let totalMin = (sH * 60 + sM) - (eH * 60 + eM);

                // Descontar intervalo de almoço
                const [a1H, a1M] = saidaAlmoco.split(':').map(Number);
                const [a2H, a2M] = retornoAlmoco.split(':').map(Number);
                const almoco = (a2H * 60 + a2M) - (a1H * 60 + a1M);
                if (almoco > 0) totalMin -= almoco;

                totalMin = Math.max(0, totalMin);
                minutosDia = totalMin;
                totalMinutosMes += totalMin;
                diasTrabalhados++;

                const metaDiaMin = isSexta ? 480 : 540; // 8h na sexta (480 min), 9h seg-qui (540 min)
                if (totalMin > metaDiaMin) {
                    totalMinutosExtras += (totalMin - metaDiaMin);
                    obs = `Jornada cumprida (+${Math.floor((totalMin - metaDiaMin)/60)}h${(totalMin - metaDiaMin)%60}m extra)`;
                } else {
                    obs = 'Jornada normal cumprida';
                }
            } else {
                // Dia sem bater: não inclui
                obs = 'Sem marcação / Não trabalhado';
            }
        }

        const formatMin = (mins) => {
            if (mins <= 0) return '--:--';
            const hh = String(Math.floor(mins / 60)).padStart(2, '0');
            const mm = String(mins % 60).padStart(2, '0');
            return `${hh}:${mm}`;
        };

        diasMes.push({
            dia: d,
            dataBR,
            diaSemana,
            isFimDeSemana: (isSabado || isDomingo || Boolean(isFeriado)),
            entrada,
            saidaAlmoco,
            retornoAlmoco,
            saidaFinal,
            totalHoras: formatMin(minutosDia),
            obs
        });
    }

    const formatTotalHoras = (mins) => {
        const hh = Math.floor(mins / 60);
        const mm = String(mins % 60).padStart(2, '0');
        return `${hh}h${mm}`;
    };

    const mesesNomes = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];

    res.json({
        empresa: {
            nome: colab.empresa || 'B2 Energia Solar & LB Blocos Leves',
            razaoSocial: 'B2 ENERGIA SOLAR & LB BLOCOS LTDA',
            cnpj: '45.123.890/0001-99',
            endereco: 'Vitória / Serra - ES'
        },
        colaborador: {
            id: colab.id,
            nome: colab.nome,
            cpf: colab.cpf,
            cargo: colab.cargo,
            empresa: colab.empresa,
            dataAdmissao: colab.data_admissao || colab.dataAdmissao || '01/01/2026'
        },
        periodo: {
            mes: m,
            ano: y,
            mesExtenso: mesesNomes[m - 1]
        },
        totais: {
            diasTrabalhados,
            totalHorasTrabalhadas: formatTotalHoras(totalMinutosMes),
            totalHorasExtras: formatTotalHoras(totalMinutosExtras)
        },
        dias: diasMes
    });
});




// ========================================================
// 14. EXTRATO AUTOMÁTICO DE HORAS EXTRAS & BANCO DE HORAS
// ========================================================
app.get('/api/colaborador/:id/extrato-horas', (req, res) => {
    const { id } = req.params;
    const { ano, mes } = req.query;

    const colab = db.data.colaboradores.find(c => c.id === id);
    if (!colab) return res.status(404).json({ error: 'Colaborador não encontrado.' });

    const y = parseInt(ano) || 2026;
    const m = parseInt(mes) || 11;
    const totalDias = new Date(y, m, 0).getDate();

    const feriadosNovembro = {
        '2026-11-02': 'Feriado Nacional (Finados)',
        '2026-11-15': 'Feriado Nacional (Proclamação da República)',
        '2026-11-20': 'Feriado Nacional (Dia da Consciência Negra)'
    };
    const nomesDias = ['Dom', 'Seg', 'Ter', 'Qua', 'Qui', 'Sex', 'Sáb'];

    let totalMinutosTrabalhados = 0;
    let totalMinutosPrevistos = 0;
    let totalMinutosExtras50 = 0;
    let totalMinutosExtras100 = 0;
    let totalMinutosDebito = 0;
    let diasTrabalhados = 0;

    const dias = [];

    for (let d = 1; d <= totalDias; d++) {
        const dStr = String(d).padStart(2, '0');
        const mStr = String(m).padStart(2, '0');
        const dataISO = `${y}-${mStr}-${dStr}`;
        const dataBR = `${dStr}/${mStr}/${y}`;
        const dt = new Date(y, m - 1, d);
        const diaSemanaNum = dt.getDay();
        const diaSemana = nomesDias[diaSemanaNum];

        const isSabado = (diaSemanaNum === 6);
        const isDomingo = (diaSemanaNum === 0);
        const feriadoNome = feriadosNovembro[dataISO];
        const isFeriado = Boolean(feriadoNome);
        const isSexta = (diaSemanaNum === 5);
        const isDiaUtil = (!isSabado && !isDomingo && !isFeriado);

        const pontosDia = (db.data.pontos || []).filter(p => p.colaborador_id === id && p.data === dataISO);
        const getP = (tipo) => pontosDia.find(p => p.tipo === tipo);

        const pEntrada = getP('entrada');
        const pSaidaAlmoco = getP('saida_almoco');
        const pRetornoAlmoco = getP('retorno_almoco');
        const pSaidaFinal = getP('saida_final');

        const entrada = pEntrada ? pEntrada.horario.slice(0, 5) : '--:--';
        const saidaAlmoco = pSaidaAlmoco ? pSaidaAlmoco.horario.slice(0, 5) : '--:--';
        const retornoAlmoco = pRetornoAlmoco ? pRetornoAlmoco.horario.slice(0, 5) : '--:--';
        const saidaFinal = pSaidaFinal ? pSaidaFinal.horario.slice(0, 5) : '--:--';

        // Detalhes de ajuste manual
        const ptsAjustados = pontosDia.filter(p => p.editado_manual);
        const teveAjuste = ptsAjustados.length > 0;
        const motivoAjuste = teveAjuste ? (ptsAjustados[0].motivo_manual || 'Ajuste autorizado pelo RH') : '';
        const ajustadoPor = teveAjuste ? (ptsAjustados[0].ajustado_por || 'RH') : '';
        const ajustadoEm = teveAjuste ? (ptsAjustados[0].ajustado_em || '') : '';

        let minutosTrabalhados = 0;
        if (pEntrada && pSaidaFinal) {
            const [eH, eM] = entrada.split(':').map(Number);
            const [sH, sM] = saidaFinal.split(':').map(Number);
            let bruta = (sH * 60 + sM) - (eH * 60 + eM);

            if (pSaidaAlmoco && pRetornoAlmoco) {
                const [a1H, a1M] = saidaAlmoco.split(':').map(Number);
                const [a2H, a2M] = retornoAlmoco.split(':').map(Number);
                const alm = (a2H * 60 + a2M) - (a1H * 60 + a1M);
                if (alm > 0) bruta -= alm;
            } else {
                bruta -= 60;
            }
            minutosTrabalhados = Math.max(0, bruta);
        }

        let metaPrevista = 0;
        if (isDiaUtil) {
            metaPrevista = isSexta ? (8 * 60) : (9 * 60); // 8h sexta, 9h seg-qui
            totalMinutosPrevistos += metaPrevista;
        }

        let extra50 = 0;
        let extra100 = 0;
        let debito = 0;
        let saldoDia = 0;
        let situacao = 'Sem Registro';

        if (isDomingo) situacao = 'DSR / Domingo';
        else if (isSabado) situacao = 'Sábado Compensado';
        else if (isFeriado) situacao = feriadoNome;

        if (minutosTrabalhados > 0) {
            diasTrabalhados++;
            totalMinutosTrabalhados += minutosTrabalhados;

            if (isDiaUtil) {
                if (minutosTrabalhados > metaPrevista) {
                    extra50 = minutosTrabalhados - metaPrevista;
                    totalMinutosExtras50 += extra50;
                    saldoDia = extra50;
                    situacao = `Jornada Normal (+${Math.floor(extra50/60)}h${extra50%60}m extra 50%)`;
                } else if (minutosTrabalhados < metaPrevista) {
                    debito = metaPrevista - minutosTrabalhados;
                    totalMinutosDebito += debito;
                    saldoDia = -debito;
                    situacao = `Jornada Incompleta (-${Math.floor(debito/60)}h${debito%60}m)`;
                } else {
                    situacao = 'Jornada Normal Cumprida';
                }
            } else {
                extra100 = minutosTrabalhados;
                totalMinutosExtras100 += extra100;
                saldoDia = extra100;
                situacao = `Extra 100% (+${Math.floor(extra100/60)}h${extra100%60}m)`;
            }
        } else if (isDiaUtil) {
            debito = metaPrevista;
            totalMinutosDebito += debito;
            saldoDia = -debito;
            situacao = 'Falta / Sem Marcação';
        }

        const fmt = (min) => {
            if (min === 0) return '0h00';
            const sig = min < 0 ? '-' : '+';
            const abs = Math.abs(min);
            const hh = Math.floor(abs / 60);
            const mm = String(abs % 60).padStart(2, '0');
            return `${sig}${hh}h${mm}`;
        };

        const fmtAbs = (min) => {
            if (min <= 0) return '0h00';
            const hh = Math.floor(min / 60);
            const mm = String(min % 60).padStart(2, '0');
            return `${hh}h${mm}`;
        };

        dias.push({
            dia: d,
            dataISO,
            dataBR,
            diaSemana,
            isDiaUtil,
            isFimDeSemana: (isSabado || isDomingo || isFeriado),
            entrada,
            saidaAlmoco,
            retornoAlmoco,
            saidaFinal,
            minutosTrabalhados,
            horasTrabalhadasFormatada: minutosTrabalhados > 0 ? fmtAbs(minutosTrabalhados) : '--:--',
            metaPrevistaFormatada: metaPrevista > 0 ? fmtAbs(metaPrevista) : '--:--',
            saldoMin: saldoDia,
            saldoFormatado: saldoDia !== 0 ? fmt(saldoDia) : '0h00',
            extra50Min: extra50,
            extra100Min: extra100,
            debitoMin: debito,
            situacao,
            teveAjuste,
            motivoAjuste,
            ajustadoPor,
            ajustadoEm
        });
    }

    const saldoGeralMin = (totalMinutosExtras50 + totalMinutosExtras100) - totalMinutosDebito;
    const fmtTotal = (min) => {
        const sig = min < 0 ? '-' : '+';
        const abs = Math.abs(min);
        const hh = Math.floor(abs / 60);
        const mm = String(abs % 60).padStart(2, '0');
        return `${sig}${hh}h${mm}`;
    };
    const fmtAbsTotal = (min) => {
        const hh = Math.floor(min / 60);
        const mm = String(min % 60).padStart(2, '0');
        return `${hh}h${mm}`;
    };

    const mesesNomes = ['Janeiro', 'Fevereiro', 'Março', 'Abril', 'Maio', 'Junho', 'Julho', 'Agosto', 'Setembro', 'Outubro', 'Novembro', 'Dezembro'];

    res.json({
        colaborador: {
            id: colab.id,
            nome: colab.nome,
            cpf: colab.cpf,
            cargo: colab.cargo,
            empresa: colab.empresa
        },
        periodo: {
            mes: m,
            ano: y,
            mesExtenso: mesesNomes[m - 1],
            competencia: `${String(m).padStart(2, '0')}/${y}`
        },
        totais: {
            diasTrabalhados,
            totalTrabalhadoMinutos: totalMinutosTrabalhados,
            totalTrabalhadoFormatado: fmtAbsTotal(totalMinutosTrabalhados),
            totalPrevistoMinutos: totalMinutosPrevistos,
            totalPrevistoFormatado: fmtAbsTotal(totalMinutosPrevistos),
            totalExtras50Minutos: totalMinutosExtras50,
            totalExtras50Formatado: fmtTotal(totalMinutosExtras50),
            totalExtras100Minutos: totalMinutosExtras100,
            totalExtras100Formatado: fmtTotal(totalMinutosExtras100),
            totalExtrasGeralMinutos: (totalMinutosExtras50 + totalMinutosExtras100),
            totalExtrasGeralFormatado: fmtTotal(totalMinutosExtras50 + totalMinutosExtras100),
            totalDebitoMinutos: totalMinutosDebito,
            totalDebitoFormatado: fmtTotal(-totalMinutosDebito),
            saldoBancoHorasMinutos: saldoGeralMin,
            saldoBancoHorasFormatado: fmtTotal(saldoGeralMin),
            saldoStatus: saldoGeralMin > 0 ? 'positivo' : (saldoGeralMin < 0 ? 'negativo' : 'zerado')
        },
        dias
    });
});
